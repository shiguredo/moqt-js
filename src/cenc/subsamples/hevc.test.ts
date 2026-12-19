/**
 * H.265 / HEVC の CENC (cenc) 用 subsample 範囲生成の単体テスト
 *
 * 合成した hvcC、SPS / PPS、slice header を使い、NAL の長さフィールド、NAL unit
 * header、parameter set、SEI、slice header が clear になり、slice data だけが
 * protected になることを確認する。実エンコーダーや実ブラウザーは使わず、仕様に
 * 沿って組み立てた bitstream だけで検証する。
 *
 * 仕様根拠: ISO/IEC 23001-7:2023 §9.5.2.2、ITU-T H.265 (09/2023) §7.3.6.1、
 * ISO/IEC 14496-15 §8.3.3.1。
 */

import { test, assert } from "vite-plus/test";
import type { CencSubsample } from "../ctr";
import { HevcSubsampleMapper } from "./hevc";

/** 合成 bitstream を MSB first で書く bit writer */
class BitWriter {
  /** 書き込んだビット列 */
  private readonly bits: number[] = [];

  /** 1 ビット書く */
  writeBit(bit: boolean | number): void {
    this.bits.push(bit === true || bit === 1 ? 1 : 0);
  }

  /** 上位ビットから count ビット書く */
  writeBits(value: number, count: number): void {
    for (let index = count - 1; index >= 0; index--) {
      this.writeBit(Math.floor(value / 2 ** index) % 2);
    }
  }

  /** unsigned exp-Golomb (ue(v)) を書く */
  writeUnsignedExpGolomb(value: number): void {
    const codeNum = value + 1;
    let bitLength = 1;
    while (2 ** bitLength <= codeNum) {
      bitLength++;
    }
    for (let index = 0; index < bitLength - 1; index++) {
      this.writeBit(0);
    }
    this.writeBits(codeNum, bitLength);
  }

  /** signed exp-Golomb (se(v)) を書く */
  writeSignedExpGolomb(value: number): void {
    this.writeUnsignedExpGolomb(value > 0 ? value * 2 - 1 : -value * 2);
  }

  /** byte_alignment() (または rbsp_trailing_bits()) を書く */
  writeByteAlignment(): void {
    this.writeBit(1);
    while (this.bits.length % 8 !== 0) {
      this.writeBit(0);
    }
  }

  /** バイト列へ変換する */
  toBytes(): Uint8Array {
    if (this.bits.length % 8 !== 0) {
      throw new Error(`bit writer is not byte aligned: ${this.bits.length} bits`);
    }
    const bytes = new Uint8Array(this.bits.length / 8);
    for (let index = 0; index < this.bits.length; index++) {
      if (this.bits[index] === 1) {
        const byteIndex = Math.floor(index / 8);
        bytes[byteIndex] = (bytes[byteIndex] ?? 0) | (1 << (7 - (index % 8)));
      }
    }
    return bytes;
  }
}

/** 複数のバイト列を連結する */
function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let totalLength = 0;
  for (const part of parts) {
    totalLength += part.length;
  }
  const output = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

/**
 * RBSP へ emulation_prevention_three_byte を挿入して EBSP にする
 *
 * ITU-T H.265 §7.3.1.1 の逆変換であり、00 00 の後に 0x00〜0x03 が続く場合に 0x03 を
 * 挟む。生成側の変換として使い、テストでは入力の NAL unit を実エンコーダーと同じ
 * エスケープ処理にする。
 */
function escapeRbsp(rbsp: Uint8Array): Uint8Array {
  const output: number[] = [];
  let zeroCount = 0;
  for (const byte of rbsp) {
    if (zeroCount >= 2 && byte <= 0x03) {
      output.push(0x03);
      zeroCount = 0;
    }
    output.push(byte);
    zeroCount = byte === 0 ? zeroCount + 1 : 0;
  }
  return Uint8Array.from(output);
}

/**
 * 指定した長さの slice data を作る
 *
 * emulation prevention byte が挿入されないよう、0x80〜0xbf の範囲のバイトで埋める。
 */
function buildSliceData(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index++) {
    bytes[index] = 0x80 + (index % 0x40);
  }
  return bytes;
}

/**
 * HEVC の NAL unit を組み立てる
 *
 * 2 バイトの NAL unit header と、エスケープした RBSP を連結する。
 */
function buildNalUnit(
  nalUnitType: number,
  rbsp: Uint8Array,
  options: { readonly layerId?: number; readonly temporalIdPlus1?: number } = {},
): Uint8Array {
  const layerId = options.layerId ?? 0;
  const temporalIdPlus1 = options.temporalIdPlus1 ?? 1;
  const firstByte = ((nalUnitType & 0x3f) << 1) | ((layerId >> 5) & 0x01);
  const secondByte = ((layerId & 0x1f) << 3) | (temporalIdPlus1 & 0x07);
  return concatBytes([Uint8Array.from([firstByte, secondByte]), escapeRbsp(rbsp)]);
}

/**
 * 長さ前置の NAL unit 列を sample として組み立てる
 */
function buildSample(nalUnits: readonly Uint8Array[], lengthSize: number): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const nalUnit of nalUnits) {
    const lengthField = new Uint8Array(lengthSize);
    let remaining = nalUnit.length;
    for (let index = lengthSize - 1; index >= 0; index--) {
      lengthField[index] = remaining % 256;
      remaining = Math.floor(remaining / 256);
    }
    if (remaining !== 0) {
      throw new Error(`NAL unit length ${nalUnit.length} does not fit in ${lengthSize} bytes`);
    }
    parts.push(lengthField, nalUnit);
  }
  return concatBytes(parts);
}

/** 合成 hvcC の NAL unit array */
interface HvcCNalUnitArrayInput {
  /** 配列の NAL_unit_type */
  readonly nalUnitType: number;
  /** 配列に含める NAL unit */
  readonly nalUnits: readonly Uint8Array[];
}

/**
 * 合成 hvcC (HEVCDecoderConfigurationRecord) を組み立てる
 *
 * 固定部の 23 バイトのうち、解析に使う configurationVersion、lengthSizeMinusOne、
 * numOfArrays と、それらしい profile / level を設定する。NAL unit array は
 * array_completeness を 1 にして詰める。
 */
function buildHvcC(arrays: readonly HvcCNalUnitArrayInput[], lengthSizeMinusOne = 3): Uint8Array {
  const header = new Uint8Array(23);
  header[0] = 1;
  header[1] = 0x01;
  header[2] = 0x60;
  header[12] = 93;
  header[13] = 0xf0;
  header[15] = 0xfc;
  header[16] = 0xfd;
  header[17] = 0xf8;
  header[18] = 0xf8;
  header[21] = (1 << 3) | (1 << 2) | (lengthSizeMinusOne & 0x03);
  header[22] = arrays.length;
  const parts: Uint8Array[] = [header];
  for (const array of arrays) {
    const arrayHeader = new Uint8Array(3);
    arrayHeader[0] = 0x80 | (array.nalUnitType & 0x3f);
    arrayHeader[1] = Math.floor(array.nalUnits.length / 256) & 0xff;
    arrayHeader[2] = array.nalUnits.length % 256;
    parts.push(arrayHeader);
    for (const nalUnit of array.nalUnits) {
      if (nalUnit.length > 0xffff) {
        throw new Error(`NAL unit length ${nalUnit.length} does not fit in hvcC`);
      }
      const lengthField = new Uint8Array(2);
      lengthField[0] = Math.floor(nalUnit.length / 256) & 0xff;
      lengthField[1] = nalUnit.length % 256;
      parts.push(lengthField, nalUnit);
    }
  }
  return concatBytes(parts);
}

/** SPS の合成オプション */
interface SpsRbspOptions {
  /** sps_max_sub_layers_minus1 (既定は 0) */
  readonly maxSubLayersMinus1?: number;
  /** 未対応 extension の拒否を確認するための指定 */
  readonly extension?: "none" | "scc";
}

/** PPS の合成オプション */
interface PpsRbspOptions {
  /** dependent_slice_segments_enabled_flag */
  readonly dependentSliceSegmentsEnabledFlag?: boolean;
  /** output_flag_present_flag */
  readonly outputFlagPresentFlag?: boolean;
  /** num_extra_slice_header_bits */
  readonly numExtraSliceHeaderBits?: number;
  /** pps_slice_chroma_qp_offsets_present_flag */
  readonly sliceChromaQpOffsetsPresentFlag?: boolean;
  /** weighted_pred_flag */
  readonly weightedPredFlag?: boolean;
  /** entropy_coding_sync_enabled_flag */
  readonly entropyCodingSyncEnabledFlag?: boolean;
  /** pps_loop_filter_across_slices_enabled_flag */
  readonly loopFilterAcrossSlicesEnabledFlag?: boolean;
  /** deblocking_filter_control_present_flag */
  readonly deblockingFilterControlPresentFlag?: boolean;
  /** deblocking_filter_override_enabled_flag */
  readonly deblockingFilterOverrideEnabledFlag?: boolean;
  /** pps_deblocking_filter_disabled_flag */
  readonly deblockingFilterDisabledFlag?: boolean;
  /** lists_modification_present_flag */
  readonly listsModificationPresentFlag?: boolean;
  /** slice_segment_header_extension_present_flag */
  readonly sliceSegmentHeaderExtensionPresentFlag?: boolean;
  /** PPS extension の指定 */
  readonly extension?: "none" | "range-chroma-qp-offset-list" | "scc";
}

/**
 * profile_tier_level() を書く
 *
 * maxNumSubLayersMinus1 は常に 0 のため、sub_layer_* は書かない。general の
 * profile 情報は合計 88 bit、level は 8 bit である。
 */
function writeProfileTierLevel(writer: BitWriter): void {
  writer.writeBits(0, 2);
  writer.writeBits(0, 1);
  writer.writeBits(1, 5);
  writer.writeBits(0x60000000, 32);
  writer.writeBits(0b1011, 4);
  writer.writeBits(0, 44);
  writer.writeBits(93, 8);
}

/**
 * hrd_parameters(1, 0) を書く
 *
 * nal と vcl の両方の HRD を有効にし、sublayer は maxNumSubLayersMinus1 = 0 の
 * 1 つだけ書く。SPS の VUI の解析が HRD を正しく読み飛ばせることを確認する。
 */
function writeHrdParameters(writer: BitWriter): void {
  writer.writeBit(1);
  writer.writeBit(1);
  writer.writeBit(0);
  writer.writeBits(0, 4);
  writer.writeBits(0, 4);
  writer.writeBits(0, 5);
  writer.writeBits(0, 5);
  writer.writeBits(0, 5);
  writer.writeBit(1);
  writer.writeUnsignedExpGolomb(1);
  writer.writeUnsignedExpGolomb(0);
  writer.writeUnsignedExpGolomb(0);
  writer.writeUnsignedExpGolomb(0);
  writer.writeBit(1);
  writer.writeUnsignedExpGolomb(0);
  writer.writeUnsignedExpGolomb(0);
  writer.writeBit(1);
}

/**
 * vui_parameters() を書く
 *
 * 実際のエンコーダーの SPS と同様に、aspect ratio、colour description、
 * default display window、timing info、HRD、bitstream restriction を含める。
 */
function writeVuiParameters(writer: BitWriter): void {
  writer.writeBit(1);
  writer.writeBits(255, 8);
  writer.writeBits(1, 16);
  writer.writeBits(1, 16);
  writer.writeBit(1);
  writer.writeBit(1);
  writer.writeBit(1);
  writer.writeBits(5, 3);
  writer.writeBit(0);
  writer.writeBit(1);
  writer.writeBits(1, 8);
  writer.writeBits(1, 8);
  writer.writeBits(1, 8);
  writer.writeBit(1);
  writer.writeUnsignedExpGolomb(0);
  writer.writeUnsignedExpGolomb(0);
  writer.writeBit(0);
  writer.writeBit(0);
  writer.writeBit(0);
  writer.writeBit(1);
  writer.writeUnsignedExpGolomb(0);
  writer.writeUnsignedExpGolomb(0);
  writer.writeUnsignedExpGolomb(0);
  writer.writeUnsignedExpGolomb(0);
  writer.writeBit(1);
  writer.writeBits(1001, 32);
  writer.writeBits(30000, 32);
  writer.writeBit(0);
  writer.writeBit(1);
  writeHrdParameters(writer);
  writer.writeBit(1);
  writer.writeBit(1);
  writer.writeBit(1);
  writer.writeBit(0);
  writer.writeUnsignedExpGolomb(0);
  writer.writeUnsignedExpGolomb(2);
  writer.writeUnsignedExpGolomb(1);
  writer.writeUnsignedExpGolomb(15);
  writer.writeUnsignedExpGolomb(15);
}

/**
 * 合成 SPS の RBSP を組み立てる
 *
 * Main profile、4:2:0、128x128、min CB 8、CTB 64 (PicSizeInCtbsY = 4) とする。
 * short-term RPS は 1 つで、2 枚の負の参照画像を両方使用する。VUI には timing info と
 * HRD を含める。
 */
function buildSpsRbsp(options: SpsRbspOptions = {}): Uint8Array {
  const writer = new BitWriter();
  // sps_video_parameter_set_id = 0、sps_max_sub_layers_minus1
  writer.writeBits(0, 4);
  writer.writeBits(options.maxSubLayersMinus1 ?? 0, 3);
  // sps_temporal_id_nesting_flag = 1
  writer.writeBit(1);
  writeProfileTierLevel(writer);
  // sps_seq_parameter_set_id = 0、chroma_format_idc = 1 (4:2:0)
  writer.writeUnsignedExpGolomb(0);
  writer.writeUnsignedExpGolomb(1);
  // pic_width_in_luma_samples = 128、pic_height_in_luma_samples = 128
  writer.writeUnsignedExpGolomb(128);
  writer.writeUnsignedExpGolomb(128);
  // conformance_window_flag = 0
  writer.writeBit(0);
  // bit_depth_luma_minus8 = 0、bit_depth_chroma_minus8 = 0
  writer.writeUnsignedExpGolomb(0);
  writer.writeUnsignedExpGolomb(0);
  // log2_max_pic_order_cnt_lsb_minus4 = 0 (slice_pic_order_cnt_lsb は 4 bit)
  writer.writeUnsignedExpGolomb(0);
  // sps_sub_layer_ordering_info_present_flag = 1
  writer.writeBit(1);
  // sps_max_dec_pic_buffering_minus1[0]、sps_max_num_reorder_pics[0]、
  // sps_max_latency_increase_plus1[0]
  writer.writeUnsignedExpGolomb(4);
  writer.writeUnsignedExpGolomb(0);
  writer.writeUnsignedExpGolomb(0);
  // log2_min_luma_coding_block_size_minus3 = 0、log2_diff_max_min_luma_coding_block_size = 3
  writer.writeUnsignedExpGolomb(0);
  writer.writeUnsignedExpGolomb(3);
  // log2_min_luma_transform_block_size_minus2 = 0、
  // log2_diff_max_min_luma_transform_block_size = 0
  writer.writeUnsignedExpGolomb(0);
  writer.writeUnsignedExpGolomb(0);
  // max_transform_hierarchy_depth_inter = 0、max_transform_hierarchy_depth_intra = 0
  writer.writeUnsignedExpGolomb(0);
  writer.writeUnsignedExpGolomb(0);
  // scaling_list_enabled_flag = 0
  writer.writeBit(0);
  // amp_enabled_flag = 1、sample_adaptive_offset_enabled_flag = 1
  writer.writeBit(1);
  writer.writeBit(1);
  // pcm_enabled_flag = 0
  writer.writeBit(0);
  // num_short_term_ref_pic_sets = 1
  writer.writeUnsignedExpGolomb(1);
  // st_ref_pic_set(0): 負の参照画像 2 枚 (正の参照画像 0 枚) を両方使用する
  writer.writeUnsignedExpGolomb(2);
  writer.writeUnsignedExpGolomb(0);
  for (let index = 0; index < 2; index++) {
    writer.writeUnsignedExpGolomb(0);
    writer.writeBit(1);
  }
  // long_term_ref_pics_present_flag = 0
  writer.writeBit(0);
  // sps_temporal_mvp_enabled_flag = 1、strong_intra_smoothing_enabled_flag = 1
  writer.writeBit(1);
  writer.writeBit(1);
  // vui_parameters_present_flag = 1
  writer.writeBit(1);
  writeVuiParameters(writer);
  const extension = options.extension ?? "none";
  if (extension === "scc") {
    // sps_extension_present_flag = 1、sps_scc_extension_flag = 1
    writer.writeBit(1);
    writer.writeBit(0);
    writer.writeBit(0);
    writer.writeBit(0);
    writer.writeBit(1);
    writer.writeBits(0, 4);
  } else {
    // sps_extension_present_flag = 0
    writer.writeBit(0);
  }
  writer.writeByteAlignment();
  return writer.toBytes();
}

/**
 * 合成 PPS の RBSP を組み立てる
 *
 * 既定では slice header に追加のフィールドを持たない最小限の PPS とする。
 * テストごとに必要な flag だけを有効にする。
 */
function buildPpsRbsp(options: PpsRbspOptions = {}): Uint8Array {
  const writer = new BitWriter();
  // pps_pic_parameter_set_id = 0、pps_seq_parameter_set_id = 0
  writer.writeUnsignedExpGolomb(0);
  writer.writeUnsignedExpGolomb(0);
  // dependent_slice_segments_enabled_flag、output_flag_present_flag、
  // num_extra_slice_header_bits
  writer.writeBit(options.dependentSliceSegmentsEnabledFlag ?? false);
  writer.writeBit(options.outputFlagPresentFlag ?? false);
  writer.writeBits(options.numExtraSliceHeaderBits ?? 0, 3);
  // sign_data_hiding_enabled_flag = 1、cabac_init_present_flag = 0
  writer.writeBit(1);
  writer.writeBit(0);
  // num_ref_idx_l0_default_active_minus1 = 0、
  // num_ref_idx_l1_default_active_minus1 = 0
  writer.writeUnsignedExpGolomb(0);
  writer.writeUnsignedExpGolomb(0);
  // init_qp_minus26 = 0
  writer.writeSignedExpGolomb(0);
  // constrained_intra_pred_flag = 0、transform_skip_enabled_flag = 0、
  // cu_qp_delta_enabled_flag = 0
  writer.writeBit(0);
  writer.writeBit(0);
  writer.writeBit(0);
  // pps_cb_qp_offset = 0、pps_cr_qp_offset = 0
  writer.writeSignedExpGolomb(0);
  writer.writeSignedExpGolomb(0);
  // pps_slice_chroma_qp_offsets_present_flag、weighted_pred_flag
  writer.writeBit(options.sliceChromaQpOffsetsPresentFlag ?? false);
  writer.writeBit(options.weightedPredFlag ?? false);
  // weighted_bipred_flag = 0、transquant_bypass_enabled_flag = 0、
  // tiles_enabled_flag = 0
  writer.writeBit(0);
  writer.writeBit(0);
  writer.writeBit(0);
  // entropy_coding_sync_enabled_flag、pps_loop_filter_across_slices_enabled_flag
  writer.writeBit(options.entropyCodingSyncEnabledFlag ?? false);
  writer.writeBit(options.loopFilterAcrossSlicesEnabledFlag ?? false);
  // deblocking_filter_control_present_flag とその配下のフィールド
  const deblockingFilterControlPresentFlag = options.deblockingFilterControlPresentFlag ?? false;
  writer.writeBit(deblockingFilterControlPresentFlag);
  if (deblockingFilterControlPresentFlag) {
    writer.writeBit(options.deblockingFilterOverrideEnabledFlag ?? false);
    const deblockingFilterDisabledFlag = options.deblockingFilterDisabledFlag ?? false;
    writer.writeBit(deblockingFilterDisabledFlag);
    if (!deblockingFilterDisabledFlag) {
      // pps_beta_offset_div2 = -2、pps_tc_offset_div2 = 3
      writer.writeSignedExpGolomb(-2);
      writer.writeSignedExpGolomb(3);
    }
  }
  // pps_scaling_list_data_present_flag = 0
  writer.writeBit(0);
  // lists_modification_present_flag
  writer.writeBit(options.listsModificationPresentFlag ?? false);
  // log2_parallel_merge_level_minus2 = 0
  writer.writeUnsignedExpGolomb(0);
  // slice_segment_header_extension_present_flag
  writer.writeBit(options.sliceSegmentHeaderExtensionPresentFlag ?? false);
  const extension = options.extension ?? "none";
  if (extension === "range-chroma-qp-offset-list") {
    // pps_extension_present_flag = 1、pps_range_extension_flag = 1
    writer.writeBit(1);
    writer.writeBit(1);
    writer.writeBit(0);
    writer.writeBit(0);
    writer.writeBit(0);
    writer.writeBits(0, 4);
    // pps_range_extension(): transform_skip_enabled_flag = 0 なので
    // log2_max_transform_skip_block_size_minus2 はない
    // cross_component_prediction_enabled_flag = 0、
    // chroma_qp_offset_list_enabled_flag = 1
    writer.writeBit(0);
    writer.writeBit(1);
    // diff_cu_chroma_qp_offset_depth = 0、chroma_qp_offset_list_len_minus1 = 0、
    // cb_qp_offset_list[0] = 0、cr_qp_offset_list[0] = 1
    writer.writeUnsignedExpGolomb(0);
    writer.writeUnsignedExpGolomb(0);
    writer.writeSignedExpGolomb(0);
    writer.writeSignedExpGolomb(1);
    // log2_sao_offset_scale_luma = 0、log2_sao_offset_scale_chroma = 0
    writer.writeUnsignedExpGolomb(0);
    writer.writeUnsignedExpGolomb(0);
  } else if (extension === "scc") {
    // pps_extension_present_flag = 1、pps_scc_extension_flag = 1
    writer.writeBit(1);
    writer.writeBit(0);
    writer.writeBit(0);
    writer.writeBit(0);
    writer.writeBit(1);
    writer.writeBits(0, 4);
  } else {
    // pps_extension_present_flag = 0
    writer.writeBit(0);
  }
  writer.writeByteAlignment();
  return writer.toBytes();
}

/** 合成 VPS のオプション */
interface VpsRbspOptions {
  /** vps_max_layers_minus1 (既定は 0) */
  readonly maxLayersMinus1?: number;
  /** vps_max_sub_layers_minus1 (既定は 0) */
  readonly maxSubLayersMinus1?: number;
  /** vps_reserved_0xffff_16bits (既定は 0xffff) */
  readonly reserved?: number;
}

/**
 * 合成 VPS の RBSP を組み立てる
 *
 * 単一レイヤーの最小限の VPS として、VPS の header と profile_tier_level、sub-layer
 * ordering、layer set、timing info、extension flag を書く。HEVC の VPS を実際に
 * 解析する処理ではないが、単一レイヤーの判定に必要な先頭 32 bit を含む形にする。
 */
function buildVpsRbsp(options: VpsRbspOptions = {}): Uint8Array {
  const writer = new BitWriter();
  // vps_video_parameter_set_id = 0、vps_base_layer_internal_flag = 1、
  // vps_base_layer_available_flag = 1、vps_max_layers_minus1
  writer.writeBits(0, 4);
  writer.writeBit(1);
  writer.writeBit(1);
  writer.writeBits(options.maxLayersMinus1 ?? 0, 6);
  // vps_max_sub_layers_minus1、vps_temporal_id_nesting_flag、
  // vps_reserved_0xffff_16bits
  writer.writeBits(options.maxSubLayersMinus1 ?? 0, 3);
  writer.writeBit(1);
  writer.writeBits(options.reserved ?? 0xffff, 16);
  writeProfileTierLevel(writer);
  // vps_sub_layer_ordering_info_present_flag = 1 と sub-layer ordering の値
  writer.writeBit(1);
  writer.writeUnsignedExpGolomb(4);
  writer.writeUnsignedExpGolomb(0);
  writer.writeUnsignedExpGolomb(0);
  // vps_max_layer_id = 0、vps_num_layer_sets_minus1 = 0
  writer.writeBits(0, 6);
  writer.writeUnsignedExpGolomb(0);
  // vps_timing_info_present_flag = 0、vps_extension_flag = 0
  writer.writeBit(0);
  writer.writeBit(0);
  writer.writeByteAlignment();
  return writer.toBytes();
}

/**
 * 既定の SPS / PPS と VPS から NAL unit と hvcC を組み立てる
 */
function buildParameterSets(
  options: {
    readonly vpsRbsp?: Uint8Array;
    readonly spsRbsp?: Uint8Array;
    readonly ppsRbsp?: Uint8Array;
    readonly lengthSizeMinusOne?: number;
  } = {},
): {
  readonly vpsNal: Uint8Array;
  readonly spsNal: Uint8Array;
  readonly ppsNal: Uint8Array;
  readonly hvcC: Uint8Array;
} {
  const vpsNal = buildNalUnit(32, options.vpsRbsp ?? buildVpsRbsp());
  const spsNal = buildNalUnit(33, options.spsRbsp ?? buildSpsRbsp());
  const ppsNal = buildNalUnit(34, options.ppsRbsp ?? buildPpsRbsp());
  const hvcC = buildHvcC(
    [
      { nalUnitType: 32, nalUnits: [vpsNal] },
      { nalUnitType: 33, nalUnits: [spsNal] },
      { nalUnitType: 34, nalUnits: [ppsNal] },
    ],
    options.lengthSizeMinusOne ?? 3,
  );
  return { vpsNal, spsNal, ppsNal, hvcC };
}

/** IDR slice header の合成オプション */
interface IdrSliceHeaderOptions {
  /** slice_sao_luma_flag */
  readonly saoLumaFlag?: boolean;
  /** slice_sao_chroma_flag */
  readonly saoChromaFlag?: boolean;
  /** slice_qp_delta */
  readonly sliceQpDelta?: number;
  /** slice_segment_header_extension_present_flag (PPS 側の値と合わせる) */
  readonly sliceSegmentHeaderExtensionPresentFlag?: boolean;
  /** slice_segment_header_extension_data_byte */
  readonly extensionData?: Uint8Array;
}

/**
 * 最初の IDR slice (IDR_W_RADL) の slice header を組み立てる
 *
 * 既定の PPS に合わせ、num_extra_slice_header_bits、output_flag_present_flag、
 * slice_chroma_qp_offsets_present_flag、deblocking_filter_override_enabled_flag、
 * pps_loop_filter_across_slices_enabled_flag、entropy_coding_sync_enabled_flag が
 * すべて 0 である前提で書く。
 */
function buildIdrSliceHeaderRbsp(options: IdrSliceHeaderOptions = {}): Uint8Array {
  const writer = new BitWriter();
  writer.writeBit(1);
  writer.writeBit(0);
  writer.writeUnsignedExpGolomb(0);
  writer.writeUnsignedExpGolomb(2);
  writer.writeBit(options.saoLumaFlag ?? true);
  writer.writeBit(options.saoChromaFlag ?? true);
  writer.writeSignedExpGolomb(options.sliceQpDelta ?? 0);
  if (options.sliceSegmentHeaderExtensionPresentFlag === true) {
    const extensionData = options.extensionData ?? new Uint8Array(0);
    writer.writeUnsignedExpGolomb(extensionData.length);
    for (const byte of extensionData) {
      writer.writeBits(byte, 8);
    }
  }
  writer.writeByteAlignment();
  return writer.toBytes();
}

/**
 * dependent slice segment の IDR slice header を組み立てる
 *
 * dependent_slice_segments_enabled_flag = 1 の PPS と、PicSizeInCtbsY = 4 の SPS を
 * 前提にする。slice_segment_address は 2 ビットである。
 */
function buildDependentIdrSliceHeaderRbsp(sliceSegmentAddress: number): Uint8Array {
  const writer = new BitWriter();
  writer.writeBit(0);
  writer.writeBit(0);
  writer.writeUnsignedExpGolomb(0);
  writer.writeBit(1);
  writer.writeBits(sliceSegmentAddress, 2);
  writer.writeByteAlignment();
  return writer.toBytes();
}

/** subsample が sample 全体を隙間なく覆い、値域が senc のフィールドに収まることを確認する */
function assertCoversSample(subsamples: readonly CencSubsample[], sample: Uint8Array): void {
  let total = 0;
  for (const [index, subsample] of subsamples.entries()) {
    assert.isAtLeast(
      subsample.clearBytes,
      0,
      `subsample ${index} の clearBytes が 0 以上であること`,
    );
    assert.isAtMost(
      subsample.clearBytes,
      0xffff,
      `subsample ${index} の clearBytes が 65535 以下であること`,
    );
    assert.isAtLeast(
      subsample.protectedBytes,
      0,
      `subsample ${index} の protectedBytes が 0 以上であること`,
    );
    assert.isAtMost(
      subsample.protectedBytes,
      0xffff_fff0,
      `subsample ${index} の protectedBytes が 4294967280 以下であること`,
    );
    assert.equal(
      subsample.protectedBytes % 16,
      0,
      `subsample ${index} の protectedBytes が 16 の倍数であること`,
    );
    assert.isFalse(
      subsample.clearBytes === 0 && subsample.protectedBytes === 0,
      `subsample ${index} の clearBytes と protectedBytes が同時に 0 でないこと`,
    );
    total += subsample.clearBytes + subsample.protectedBytes;
  }
  assert.equal(total, sample.length, "subsample の合計が sample 全体を覆うこと");
}

test("IDR の単一 VCL NAL で slice data を 16 バイト単位で protected にし、端数を clear に回す", () => {
  // hvcC の VPS / SPS / PPS から Main profile の slice header を解析できる状態を作る
  const { hvcC } = buildParameterSets();
  const mapper = new HevcSubsampleMapper({ description: hvcC });

  // IDR の slice header には SAO の 2 フラグと slice_qp_delta を含める
  const sliceHeader = buildIdrSliceHeaderRbsp({
    saoLumaFlag: true,
    saoChromaFlag: true,
    sliceQpDelta: 7,
  });
  // slice data は 18 バイトとし、16 バイトを protected、残りの 2 バイトを clear に回す
  const sliceData = buildSliceData(18);
  const nalUnit = buildNalUnit(19, concatBytes([sliceHeader, sliceData]));
  const sample = buildSample([nalUnit], 4);

  // NAL の長さフィールド 4 バイト、NAL unit header 2 バイト、slice header (escaped)、
  // slice data の順に並ぶ。slice data の先頭 16 バイトだけが protected になり、
  // 後ろの 2 バイトは clear のみの範囲になる
  const expectedHeaderLength = escapeRbsp(sliceHeader).length;
  const subsamples = mapper.subsamples(sample);
  assert.deepEqual(subsamples, [
    {
      clearBytes: 4 + 2 + expectedHeaderLength,
      protectedBytes: 16,
    },
    {
      clearBytes: 2,
      protectedBytes: 0,
    },
  ]);
  assertCoversSample(subsamples, sample);
});

test("非 VCL NAL と VCL NAL が混在する sample で clear 範囲をまとめ、端数と末尾の非 VCL NAL を clear にする", () => {
  // VPS / SPS / PPS と SEI を hvcC から組み立て、同じ NAL を sample の先頭にも置く
  const { vpsNal, spsNal, ppsNal, hvcC } = buildParameterSets();
  const mapper = new HevcSubsampleMapper({ description: hvcC });
  const prefixSeiNal = buildNalUnit(39, Uint8Array.from([0x05, 0x01, 0x00]));
  const suffixSeiNal = buildNalUnit(40, Uint8Array.from([0x05, 0x01, 0x00]));
  const sliceHeader = buildIdrSliceHeaderRbsp({
    saoLumaFlag: true,
    saoChromaFlag: true,
    sliceQpDelta: 7,
  });
  const sliceData = buildSliceData(18);
  const vclNal = buildNalUnit(19, concatBytes([sliceHeader, sliceData]));
  const sample = buildSample([vpsNal, spsNal, ppsNal, prefixSeiNal, vclNal, suffixSeiNal], 4);

  // VCL より前の非 VCL NAL は、VCL の clear 部分と合わせて 1 つの clear 範囲になる。
  // slice data の端数 2 バイトは protected の後ろに置けないので、VCL より後の SEI と
  // 合わせて次の clear のみの範囲になる
  const leadingClearBytes =
    4 +
    vpsNal.length +
    (4 + spsNal.length) +
    (4 + ppsNal.length) +
    (4 + prefixSeiNal.length) +
    (4 + 2 + escapeRbsp(sliceHeader).length);
  const trailingClearBytes = 2 + (4 + suffixSeiNal.length);
  const subsamples = mapper.subsamples(sample);
  assert.deepEqual(subsamples, [
    {
      clearBytes: leadingClearBytes,
      protectedBytes: 16,
    },
    {
      clearBytes: trailingClearBytes,
      protectedBytes: 0,
    },
  ]);
  assertCoversSample(subsamples, sample);
});

test("VCL NAL の無い sample や slice data が 16 バイト未満の VCL NAL は clear のみの subsample を返す", () => {
  const { hvcC } = buildParameterSets();
  const mapper = new HevcSubsampleMapper({ description: hvcC });

  // VCL NAL が無い sample は暗号化するバイトが無いので、全体を clear として返す
  const seiNal = buildNalUnit(39, Uint8Array.from([0x05, 0x01, 0x00]));
  const seiOnlySample = buildSample([seiNal], 4);
  const seiOnlySubsamples = mapper.subsamples(seiOnlySample);
  assert.deepEqual(seiOnlySubsamples, [{ clearBytes: seiOnlySample.length, protectedBytes: 0 }]);
  assertCoversSample(seiOnlySubsamples, seiOnlySample);

  // slice header までで NAL が終わる VCL NAL も、protected が 0 になる
  const headerOnlyNal = buildNalUnit(19, buildIdrSliceHeaderRbsp());
  const headerOnlySample = buildSample([headerOnlyNal], 4);
  const headerOnlySubsamples = mapper.subsamples(headerOnlySample);
  assert.deepEqual(headerOnlySubsamples, [
    { clearBytes: headerOnlySample.length, protectedBytes: 0 },
  ]);
  assertCoversSample(headerOnlySubsamples, headerOnlySample);

  // slice data が 16 バイト未満の VCL NAL は protected が 0 になるので、NAL 全体が clear になる
  const shortDataNal = buildNalUnit(
    19,
    concatBytes([buildIdrSliceHeaderRbsp(), buildSliceData(15)]),
  );
  const shortDataSample = buildSample([shortDataNal], 4);
  const shortDataSubsamples = mapper.subsamples(shortDataSample);
  assert.deepEqual(shortDataSubsamples, [
    { clearBytes: shortDataSample.length, protectedBytes: 0 },
  ]);
  assertCoversSample(shortDataSubsamples, shortDataSample);

  // 空の sample は映像 sample として不正なので拒否する
  assert.throws(() => mapper.subsamples(new Uint8Array(0)), /sample is empty/);
});

test("hvcC の lengthSizeMinusOne に従って NAL unit の長さフィールドを読む", () => {
  // lengthSizeMinusOne = 1 なので NAL unit の長さフィールドは 2 バイトになる
  const { hvcC } = buildParameterSets({ lengthSizeMinusOne: 1 });
  const mapper = new HevcSubsampleMapper({ description: hvcC });
  const sliceHeader = buildIdrSliceHeaderRbsp();
  // slice data は 20 バイトとし、16 バイトを protected、残りの 4 バイトを clear に回す
  const sliceData = buildSliceData(20);
  const nalUnit = buildNalUnit(19, concatBytes([sliceHeader, sliceData]));
  const sample = buildSample([nalUnit], 2);

  const subsamples = mapper.subsamples(sample);
  assert.deepEqual(subsamples, [
    {
      clearBytes: 2 + 2 + escapeRbsp(sliceHeader).length,
      protectedBytes: 16,
    },
    {
      clearBytes: 4,
      protectedBytes: 0,
    },
  ]);
  assertCoversSample(subsamples, sample);
});

test("P slice の RPS・参照リスト変更・重み付き予測・entry point を含む slice header の長さを求める", () => {
  // slice header の多くの条件分岐を通る P slice を解析できることを確認する
  const ppsRbsp = buildPpsRbsp({
    outputFlagPresentFlag: true,
    numExtraSliceHeaderBits: 2,
    sliceChromaQpOffsetsPresentFlag: true,
    weightedPredFlag: true,
    entropyCodingSyncEnabledFlag: true,
    loopFilterAcrossSlicesEnabledFlag: true,
    deblockingFilterControlPresentFlag: true,
    deblockingFilterOverrideEnabledFlag: true,
    deblockingFilterDisabledFlag: false,
    listsModificationPresentFlag: true,
    extension: "range-chroma-qp-offset-list",
  });
  const { hvcC } = buildParameterSets({ ppsRbsp });
  const mapper = new HevcSubsampleMapper({ description: hvcC });

  const writer = new BitWriter();
  // first_slice_segment_in_pic_flag = 1
  writer.writeBit(1);
  // slice_pic_parameter_set_id = 0
  writer.writeUnsignedExpGolomb(0);
  // slice_reserved_flag[0..1] (num_extra_slice_header_bits = 2)
  writer.writeBits(0b01, 2);
  // slice_type = P (1)
  writer.writeUnsignedExpGolomb(1);
  // pic_output_flag = 1 (output_flag_present_flag = 1)
  writer.writeBit(1);
  // slice_pic_order_cnt_lsb (4 bit)
  writer.writeBits(5, 4);
  // short_term_ref_pic_set_sps_flag = 1 (SPS の RPS 0 を使う。候補は 1 つなので idx はない)
  writer.writeBit(1);
  // slice_temporal_mvp_enabled_flag = 1 (sps_temporal_mvp_enabled_flag = 1)
  writer.writeBit(1);
  // slice_sao_luma_flag = 1、slice_sao_chroma_flag = 1
  writer.writeBit(1);
  writer.writeBit(1);
  // num_ref_idx_active_override_flag = 1
  writer.writeBit(1);
  // num_ref_idx_l0_active_minus1 = 1
  writer.writeUnsignedExpGolomb(1);
  // ref_pic_list_modification_flag_l0 = 1 (NumPicTotalCurr = 2)
  writer.writeBit(1);
  // list_entry_l0[0..1] (ceil(log2(2)) = 1 bit)
  writer.writeBits(1, 1);
  writer.writeBits(0, 1);
  // collocated_ref_idx (slice_temporal_mvp_enabled_flag = 1、l0 active minus1 = 1)
  writer.writeUnsignedExpGolomb(2);
  // luma_log2_weight_denom
  writer.writeUnsignedExpGolomb(7);
  // delta_chroma_log2_weight_denom
  writer.writeSignedExpGolomb(-1);
  // luma_weight_l0_flag[0..1] = 1, 0
  writer.writeBit(1);
  writer.writeBit(0);
  // chroma_weight_l0_flag[0..1] = 0, 1
  writer.writeBit(0);
  writer.writeBit(1);
  // delta_luma_weight_l0[0]、luma_offset_l0[0]
  writer.writeSignedExpGolomb(-1);
  writer.writeSignedExpGolomb(0);
  // delta_chroma_weight_l0[1][0]、delta_chroma_offset_l0[1][0]
  writer.writeSignedExpGolomb(0);
  writer.writeSignedExpGolomb(0);
  // delta_chroma_weight_l0[1][1]、delta_chroma_offset_l0[1][1]
  writer.writeSignedExpGolomb(0);
  writer.writeSignedExpGolomb(0);
  // five_minus_max_num_merge_cand
  writer.writeUnsignedExpGolomb(2);
  // slice_qp_delta
  writer.writeSignedExpGolomb(-3);
  // slice_cb_qp_offset、slice_cr_qp_offset
  writer.writeSignedExpGolomb(0);
  writer.writeSignedExpGolomb(1);
  // cu_chroma_qp_offset_enabled_flag
  writer.writeBit(1);
  // deblocking_filter_override_flag = 1
  writer.writeBit(1);
  // slice_deblocking_filter_disabled_flag = 0
  writer.writeBit(0);
  // slice_beta_offset_div2、slice_tc_offset_div2
  writer.writeSignedExpGolomb(-1);
  writer.writeSignedExpGolomb(1);
  // slice_loop_filter_across_slices_enabled_flag = 1
  writer.writeBit(1);
  // num_entry_point_offsets = 1、offset_len_minus1 = 7 (8 bit)、
  // entry_point_offset_minus1[0] = 0x42
  writer.writeUnsignedExpGolomb(1);
  writer.writeUnsignedExpGolomb(7);
  writer.writeBits(0x42, 8);
  writer.writeByteAlignment();
  const sliceHeader = writer.toBytes();

  // slice data は 20 バイトとし、16 バイトを protected、残りの 4 バイトを clear に回す
  const sliceData = buildSliceData(20);
  const nalUnit = buildNalUnit(1, concatBytes([sliceHeader, sliceData]));
  const sample = buildSample([nalUnit], 4);
  const subsamples = mapper.subsamples(sample);
  assert.deepEqual(subsamples, [
    {
      clearBytes: 4 + 2 + escapeRbsp(sliceHeader).length,
      protectedBytes: 16,
    },
    {
      clearBytes: 4,
      protectedBytes: 0,
    },
  ]);
  assertCoversSample(subsamples, sample);
});

test("slice header 内の予測 RPS と参照リスト変更を解析する", () => {
  // short_term_ref_pic_set_sps_flag = 0 として slice header 内で RPS を予測し、
  // 導出した RPS の used 数で参照リスト変更の有無を判定できることを確認する
  const ppsRbsp = buildPpsRbsp({ listsModificationPresentFlag: true });
  const { hvcC } = buildParameterSets({ ppsRbsp });
  const mapper = new HevcSubsampleMapper({ description: hvcC });
  const writer = new BitWriter();
  // first_slice_segment_in_pic_flag = 1
  writer.writeBit(1);
  // slice_pic_parameter_set_id = 0
  writer.writeUnsignedExpGolomb(0);
  // slice_type = P (1)
  writer.writeUnsignedExpGolomb(1);
  // slice_pic_order_cnt_lsb (4 bit)
  writer.writeBits(0, 4);
  // short_term_ref_pic_set_sps_flag = 0 とし、SPS の RPS 0 から予測する
  writer.writeBit(0);
  // inter_ref_pic_set_prediction_flag = 1
  writer.writeBit(1);
  // delta_idx_minus1 = 0 (SPS の RPS 0 を参照)
  writer.writeUnsignedExpGolomb(0);
  // delta_rps_sign = 0
  writer.writeBit(0);
  // abs_delta_rps_minus1 = 0 (deltaRps = +1)
  writer.writeUnsignedExpGolomb(0);
  // NumDeltaPocs[0] = 2 なので used_by_curr_pic_flag は 3 つ
  writer.writeBit(1);
  writer.writeBit(1);
  writer.writeBit(1);
  // slice_temporal_mvp_enabled_flag = 0
  writer.writeBit(0);
  // slice_sao_luma_flag = 0、slice_sao_chroma_flag = 0
  writer.writeBit(0);
  writer.writeBit(0);
  // num_ref_idx_active_override_flag = 0
  writer.writeBit(0);
  // 導出した RPS の used 数は 2 なので、参照リスト変更のフラグを読む
  writer.writeBit(0);
  // five_minus_max_num_merge_cand
  writer.writeUnsignedExpGolomb(0);
  // slice_qp_delta
  writer.writeSignedExpGolomb(0);
  writer.writeByteAlignment();
  const sliceHeader = writer.toBytes();
  // slice data は 16 バイトちょうどにして、protected の端数が出ないケースを確認する
  const sliceData = buildSliceData(16);
  const nalUnit = buildNalUnit(1, concatBytes([sliceHeader, sliceData]));
  const sample = buildSample([nalUnit], 4);
  const subsamples = mapper.subsamples(sample);
  assert.deepEqual(subsamples, [
    {
      clearBytes: 4 + 2 + escapeRbsp(sliceHeader).length,
      protectedBytes: 16,
    },
  ]);
  assertCoversSample(subsamples, sample);
});

test("dependent slice segment を含む複数 VCL NAL の境界を求める", () => {
  // dependent_slice_segments_enabled_flag を有効にした PPS を使う
  const ppsRbsp = buildPpsRbsp({ dependentSliceSegmentsEnabledFlag: true });
  const { hvcC } = buildParameterSets({ ppsRbsp });
  const mapper = new HevcSubsampleMapper({ description: hvcC });

  // 1 つ目は最初の slice、2 つ目は dependent slice segment にする
  const firstHeader = buildIdrSliceHeaderRbsp({
    saoLumaFlag: true,
    saoChromaFlag: true,
    sliceQpDelta: 0,
  });
  // 1 つ目は 20 バイト、2 つ目は 18 バイトにして、端数が次の clear にまとまることを見る
  const firstData = buildSliceData(20);
  const firstNal = buildNalUnit(19, concatBytes([firstHeader, firstData]));
  const dependentHeader = buildDependentIdrSliceHeaderRbsp(2);
  const dependentData = buildSliceData(18);
  const dependentNal = buildNalUnit(19, concatBytes([dependentHeader, dependentData]));
  const sample = buildSample([firstNal, dependentNal], 4);

  // VCL ごとに NAL の長さフィールド、NAL unit header、slice header が clear、slice data の
  // 先頭 16 バイトが protected になる。1 つ目の端数 4 バイトは 2 つ目の clear にまとまり、
  // 2 つ目の端数 2 バイトは末尾の clear のみの範囲になる
  const subsamples = mapper.subsamples(sample);
  assert.deepEqual(subsamples, [
    {
      clearBytes: 4 + 2 + escapeRbsp(firstHeader).length,
      protectedBytes: 16,
    },
    {
      clearBytes: 4 + 4 + 2 + escapeRbsp(dependentHeader).length,
      protectedBytes: 16,
    },
    {
      clearBytes: 2,
      protectedBytes: 0,
    },
  ]);
  assertCoversSample(subsamples, sample);
});

test("slice header 内の emulation prevention byte を clear に含めて EBSP 上の長さを返す", () => {
  // slice_segment_header_extension_data_byte に 00 00 00 03 を含め、slice header の
  // 内部に emulation prevention byte が入るケースを作る
  const ppsRbsp = buildPpsRbsp({ sliceSegmentHeaderExtensionPresentFlag: true });
  const { hvcC } = buildParameterSets({ ppsRbsp });
  const mapper = new HevcSubsampleMapper({ description: hvcC });
  const extensionData = Uint8Array.from([0x00, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00]);
  const sliceHeader = buildIdrSliceHeaderRbsp({
    saoLumaFlag: false,
    saoChromaFlag: false,
    sliceQpDelta: 0,
    sliceSegmentHeaderExtensionPresentFlag: true,
    extensionData,
  });
  const escapedHeader = escapeRbsp(sliceHeader);

  // slice header の RBSP は 10 バイトで、内部に 2 個の emulation prevention byte が入る
  assert.equal(sliceHeader.length, 10);
  assert.equal(escapedHeader.length - sliceHeader.length, 2);

  const sliceData = buildSliceData(16);
  const nalUnit = buildNalUnit(19, concatBytes([sliceHeader, sliceData]));
  const sample = buildSample([nalUnit], 4);
  const subsamples = mapper.subsamples(sample);
  assert.deepEqual(subsamples, [
    {
      clearBytes: 4 + 2 + escapedHeader.length,
      protectedBytes: 16,
    },
  ]);
  assertCoversSample(subsamples, sample);
});

test("65535 バイトを超える clear 範囲を BytesOfClearData の上限で分割する", () => {
  // 70000 バイトの SEI NAL を先頭に置き、clear 範囲が 16 bit に収まらないようにする
  const { hvcC } = buildParameterSets();
  const mapper = new HevcSubsampleMapper({ description: hvcC });
  const largeSeiNal = new Uint8Array(70_000);
  largeSeiNal[0] = 0x4e;
  largeSeiNal[1] = 0x01;
  largeSeiNal.fill(0xaa, 2);
  const sliceHeader = buildIdrSliceHeaderRbsp();
  const sliceData = buildSliceData(16);
  const vclNal = buildNalUnit(19, concatBytes([sliceHeader, sliceData]));
  const sample = buildSample([largeSeiNal, vclNal], 4);

  const leadingClearBytes = 4 + largeSeiNal.length + (4 + 2 + escapeRbsp(sliceHeader).length);
  assert.isAbove(leadingClearBytes, 0xffff);
  const subsamples = mapper.subsamples(sample);
  assert.deepEqual(subsamples, [
    { clearBytes: 0xffff, protectedBytes: 0 },
    {
      clearBytes: leadingClearBytes - 0xffff,
      protectedBytes: 16,
    },
  ]);
  assertCoversSample(subsamples, sample);
});

test("hvcC の不正・未対応形式を拒否する", () => {
  const vpsNal = buildNalUnit(32, buildVpsRbsp());
  const spsNal = buildNalUnit(33, buildSpsRbsp());
  const ppsNal = buildNalUnit(34, buildPpsRbsp());

  // description が無い場合は hvcC を解析できない
  assert.throws(
    () => new HevcSubsampleMapper({}),
    /invalid HEVC decoder configuration: description is required/,
  );

  // lengthSizeMinusOne = 2 の 3 バイト長は予約されている
  assert.throws(
    () =>
      new HevcSubsampleMapper({
        description: buildHvcC(
          [
            { nalUnitType: 32, nalUnits: [vpsNal] },
            { nalUnitType: 33, nalUnits: [spsNal] },
            { nalUnitType: 34, nalUnits: [ppsNal] },
          ],
          2,
        ),
      }),
    /lengthSizeMinusOne 2 is reserved/,
  );

  // PPS が無い場合は slice header を解析できない
  assert.throws(
    () =>
      new HevcSubsampleMapper({
        description: buildHvcC([
          { nalUnitType: 32, nalUnits: [vpsNal] },
          { nalUnitType: 33, nalUnits: [spsNal] },
        ]),
      }),
    /no PPS NAL unit is present/,
  );

  // screen content coding 拡張は slice header の構文を変えるため未対応にする
  const sccSpsNal = buildNalUnit(33, buildSpsRbsp({ extension: "scc" }));
  assert.throws(
    () =>
      new HevcSubsampleMapper({
        description: buildHvcC([
          { nalUnitType: 32, nalUnits: [vpsNal] },
          { nalUnitType: 33, nalUnits: [sccSpsNal] },
          { nalUnitType: 34, nalUnits: [ppsNal] },
        ]),
      }),
    /screen content coding extension is not supported/,
  );

  // PPS の screen content coding 拡張も未対応にする
  const sccPpsNal = buildNalUnit(34, buildPpsRbsp({ extension: "scc" }));
  assert.throws(
    () =>
      new HevcSubsampleMapper({
        description: buildHvcC([
          { nalUnitType: 32, nalUnits: [vpsNal] },
          { nalUnitType: 33, nalUnits: [spsNal] },
          { nalUnitType: 34, nalUnits: [sccPpsNal] },
        ]),
      }),
    /screen content coding extension is not supported/,
  );

  // VPS が複数レイヤーを示す場合は単一レイヤーとして扱えない
  const multilayerVpsNal = buildNalUnit(32, buildVpsRbsp({ maxLayersMinus1: 1 }));
  assert.throws(
    () =>
      new HevcSubsampleMapper({
        description: buildHvcC([
          { nalUnitType: 32, nalUnits: [multilayerVpsNal] },
          { nalUnitType: 33, nalUnits: [spsNal] },
          { nalUnitType: 34, nalUnits: [ppsNal] },
        ]),
      }),
    /vps_max_layers_minus1 1 is not supported/,
  );
});

// VPS / SPS の sub-layer 数と予約ビットは、slice header を解析する前に検証する。
test("VPS / SPS の sub-layer 数と予約ビットが不正な hvcC を拒否する", () => {
  assert.throws(
    () =>
      new HevcSubsampleMapper({
        description: buildParameterSets({ vpsRbsp: buildVpsRbsp({ reserved: 0x1234 }) }).hvcC,
      }),
    /vps_reserved_0xffff_16bits must be 0xffff, got 0x1234/,
  );
  assert.throws(
    () =>
      new HevcSubsampleMapper({
        description: buildParameterSets({
          vpsRbsp: buildVpsRbsp({ maxSubLayersMinus1: 7 }),
        }).hvcC,
      }),
    /vps_max_sub_layers_minus1 7 is outside the supported range 0\.\.6/,
  );
  assert.throws(
    () =>
      new HevcSubsampleMapper({
        description: buildParameterSets({
          spsRbsp: buildSpsRbsp({ maxSubLayersMinus1: 7 }),
        }).hvcC,
      }),
    /sps_max_sub_layers_minus1 7 is outside the supported range 0\.\.6/,
  );
});

test("sample の未対応 NAL や不正な長さ・slice header を拒否する", () => {
  const { hvcC } = buildParameterSets();
  const mapper = new HevcSubsampleMapper({ description: hvcC });
  const sliceHeader = buildIdrSliceHeaderRbsp();
  const sliceData = buildSliceData(16);
  const nalUnit = buildNalUnit(19, concatBytes([sliceHeader, sliceData]));
  const sample = buildSample([nalUnit], 4);

  // NAL の長さが sample の残りバイト数を超える場合は拒否する
  const tooLongSample = Uint8Array.from(sample);
  tooLongSample[3] = (tooLongSample[3] ?? 0) + 1;
  assert.throws(() => mapper.subsamples(tooLongSample), /exceeds the remaining/);

  // NAL の長さフィールド自体が途中で切れている場合は拒否する
  const truncatedLengthSample = concatBytes([sample, Uint8Array.from([0x00, 0x01])]);
  assert.throws(() => mapper.subsamples(truncatedLengthSample), /truncated NAL unit length field/);

  // 長さ 0 の NAL は 2 バイトの NAL unit header すら持たない
  assert.throws(
    () => mapper.subsamples(Uint8Array.from([0x00, 0x00, 0x00, 0x00])),
    /smaller than the 2-byte NAL unit header/,
  );

  // hvcC に無い PPS を参照する slice は拒否する
  const unknownPpsWriter = new BitWriter();
  unknownPpsWriter.writeBit(1);
  unknownPpsWriter.writeBit(0);
  unknownPpsWriter.writeUnsignedExpGolomb(1);
  unknownPpsWriter.writeByteAlignment();
  const unknownPpsNal = buildNalUnit(19, unknownPpsWriter.toBytes());
  assert.throws(
    () => mapper.subsamples(buildSample([unknownPpsNal], 4)),
    /slice_pic_parameter_set_id 1 is not defined/,
  );

  // slice header が途中で終わる VCL NAL は拒否する
  const headerOnlyNal = Uint8Array.from([0x26, 0x01]);
  assert.throws(() => mapper.subsamples(buildSample([headerOnlyNal], 4)), /unexpected end of data/);

  // 単一レイヤー以外の NAL は拒否する
  const multilayerNal = buildNalUnit(19, concatBytes([sliceHeader, sliceData]), {
    layerId: 1,
  });
  assert.throws(
    () => mapper.subsamples(buildSample([multilayerNal], 4)),
    /nuh_layer_id 1 is not supported/,
  );

  // VCL NAL の予約された NAL_unit_type は slice header の構文が確定しないため拒否する
  const reservedVclNal = buildNalUnit(10, Uint8Array.from([0x00]));
  assert.throws(
    () => mapper.subsamples(buildSample([reservedVclNal], 4)),
    /reserved VCL NAL unit type 10 is not supported/,
  );
});
