/**
 * H.265 / HEVC の CENC (cenc) 用 subsample 範囲生成
 *
 * NAL structured video の CENC 要件に従い、NAL の長さフィールド、2 バイトの NAL unit
 * header、parameter set や SEI などの非 VCL NAL、および VCL NAL の slice segment header
 * を clear にし、VCL NAL の slice data だけを protected にする subsample 範囲を返す。
 * protected の長さは 16 バイトの倍数に切り下げ、端数は次の clear に回す。
 *
 * 仕様根拠:
 * - ISO/IEC 23001-7:2023 §9.4.1 (NAL structured video は subsample 暗号化を使う)
 * - ISO/IEC 23001-7:2023 §9.5.1 (subsample の定義。cenc では保護データの長さを 16 バイトの
 *   倍数に調整することが推奨される)
 * - ISO/IEC 23001-7:2023 §9.5.2.2 (NAL structured video の subsample 暗号化。slice data
 *   だけを保護し、slice header、NAL のサイズと型、その他の NAL は暗号化しない)
 * - ISO/IEC 14496-15 §8.3.3.1 (HEVCDecoderConfigurationRecord)
 * - ITU-T H.265 (09/2023) §7.3.1.1 / §7.3.1.2 (NAL unit と NAL unit header)
 * - ITU-T H.265 (09/2023) §7.3.2.1 / §7.3.2.2 / §7.3.2.3 (VPS / SPS / PPS)
 * - ITU-T H.265 (09/2023) §7.3.3 (profile_tier_level)
 * - ITU-T H.265 (09/2023) §7.3.6.1 (slice_segment_header)
 * - ITU-T H.265 (09/2023) §7.3.7 (st_ref_pic_set)
 * - ITU-T H.265 (09/2023) §7.3.2.11 / §7.3.2.12 (rbsp_trailing_bits / byte_alignment)
 *
 * 単一レイヤーの HEVC だけを扱う。SPS / PPS の構文解析は単一レイヤーの slice segment
 * header の長さを求めるために必要な範囲まで行い、slice data の復号は行わない。仕様は
 * 改訂される可能性があるため、節番号や構文は利用時に最新版を確認すること。
 */

import type { CencSubsample } from "../ctr";
import type { CencSubsampleMapper, CencSubsampleMapperConfig } from "./types";

/** hvcC の固定部の長さ (configurationVersion から numOfArrays まで) */
const HEVC_DECODER_CONFIGURATION_HEADER_LENGTH = 23;

/** HEVC の NAL unit header の長さ (バイト) */
const HEVC_NAL_UNIT_HEADER_LENGTH = 2;

/** HEVC の VPS の NAL_unit_type */
const HEVC_NAL_UNIT_TYPE_VPS = 32;

/** HEVC の SPS の NAL_unit_type */
const HEVC_NAL_UNIT_TYPE_SPS = 33;

/** HEVC の PPS の NAL_unit_type */
const HEVC_NAL_UNIT_TYPE_PPS = 34;

/** HEVC の IDR_W_RADL の NAL_unit_type */
const HEVC_NAL_UNIT_TYPE_IDR_W_RADL = 19;

/** HEVC の IDR_N_LP の NAL_unit_type */
const HEVC_NAL_UNIT_TYPE_IDR_N_LP = 20;

/** HEVC の IRAP VCL NAL の NAL_unit_type の下限 (BLA_W_LP) */
const HEVC_IRAP_NAL_UNIT_TYPE_MIN = 16;

/** HEVC の IRAP VCL NAL の NAL_unit_type の上限 (RSV_IRAP_VCL23) */
const HEVC_IRAP_NAL_UNIT_TYPE_MAX = 23;

/** HEVC の VCL NAL の NAL_unit_type の上限 (RSV_VCL31) */
const HEVC_VCL_NAL_UNIT_TYPE_MAX = 31;

/** HEVC の VCL NAL のうち slice segment として解析できる最大の NAL_unit_type (CRA_NUT) */
const HEVC_SUPPORTED_VCL_NAL_UNIT_TYPE_MAX = 21;

/** num_short_term_ref_pic_sets の上限 (ITU-T H.265 §7.4.3.2.1) */
const HEVC_MAX_SHORT_TERM_REF_PIC_SETS = 64;

/** num_long_term_ref_pics_sps の上限 (ITU-T H.265 §7.4.3.2.1) */
const HEVC_MAX_LONG_TERM_REF_PICS_SPS = 32;

/** short-term RPS の負の参照画像数の上限として扱う値 */
const HEVC_MAX_SHORT_TERM_REF_PIC_SET_PICTURES = 16;

/** short-term RPS のエントリ数の上限として扱う値 */
const HEVC_MAX_SHORT_TERM_REF_PIC_SET_ENTRIES = 32;

/** slice header の long-term 参照画像数の上限として扱う値 */
const HEVC_MAX_LONG_TERM_REF_PICS = 32;

/** slice_segment_header_extension_length の上限 (ITU-T H.265 §7.4.7.1) */
const HEVC_MAX_SLICE_SEGMENT_HEADER_EXTENSION_LENGTH = 256;

/** senc の BytesOfClearData (16 bit) に収まる 1 subsample あたりの clear バイト数 */
const MAX_CENC_CLEAR_BYTES = 0xffff;

/** cenc の protected 範囲を揃えるブロック長 (ISO/IEC 23001-7 §9.5.1) */
const CENC_PROTECTED_ALIGNMENT_BYTES = 16;

/**
 * senc の BytesOfProtectedData (32 bit) に収まり、16 バイトの倍数である最大の
 * 1 subsample あたりの protected バイト数
 */
const MAX_CENC_PROTECTED_BYTES = 0xffff_fff0;

/** hvcC の NAL unit array */
interface HevcNalUnitArray {
  /** array の NAL_unit_type */
  readonly nalUnitType: number;
  /** NAL unit のバイト列 (2 バイトの NAL unit header を含む) */
  readonly nalUnits: readonly Uint8Array[];
}

/** 検証済みの HEVCDecoderConfigurationRecord (hvcC) */
interface ParsedHevcDecoderConfigurationRecord {
  /** NAL unit の長さフィールドのバイト数 (1、2、4 のいずれか) */
  readonly lengthSize: number;
  /** NAL unit array */
  readonly nalUnitArrays: readonly HevcNalUnitArray[];
}

/** HEVC の NAL unit header から取り出した情報 */
interface HevcNalUnitHeader {
  /** NAL_unit_type (6 bit) */
  readonly nalUnitType: number;
  /** nuh_layer_id (6 bit) */
  readonly nuhLayerId: number;
}

/** HEVC の VPS から取り出した情報 */
interface HevcVps {
  /** vps_video_parameter_set_id */
  readonly vpsId: number;
}

/**
 * HEVC の short-term reference picture set (RPS)
 *
 * ITU-T H.265 §7.3.7 の st_ref_pic_set() から導出した値を持つ。各配列の長さが
 * NumNegativePics / NumPositivePics に相当し、両者の合計が NumDeltaPocs になる。
 */
interface HevcShortTermRefPicSet {
  /** 負の POC 差分 (DeltaPocS0) */
  readonly deltaPocS0: readonly number[];
  /** DeltaPocS0 の各画像が現在の画像から参照されるか (UsedByCurrPicS0) */
  readonly usedByCurrPicS0: readonly boolean[];
  /** 正の POC 差分 (DeltaPocS1) */
  readonly deltaPocS1: readonly number[];
  /** DeltaPocS1 の各画像が現在の画像から参照されるか (UsedByCurrPicS1) */
  readonly usedByCurrPicS1: readonly boolean[];
}

/** slice segment header の解析に必要な SPS の情報 */
interface HevcSps {
  /** sps_seq_parameter_set_id */
  readonly spsId: number;
  /** sps_video_parameter_set_id */
  readonly vpsId: number;
  /** separate_colour_plane_flag */
  readonly separateColourPlaneFlag: boolean;
  /** ChromaArrayType (separate_colour_plane_flag が 1 のときは 0) */
  readonly chromaArrayType: number;
  /** slice_pic_order_cnt_lsb のビット数 (log2_max_pic_order_cnt_lsb_minus4 + 4) */
  readonly slicePicOrderCntLsbBits: number;
  /** 画像全体の CTB 数 (PicSizeInCtbsY) */
  readonly picSizeInCtbsY: number;
  /** SPS に含まれる short-term RPS */
  readonly shortTermRefPicSets: readonly HevcShortTermRefPicSet[];
  /** long_term_ref_pics_present_flag */
  readonly longTermRefPicsPresentFlag: boolean;
  /** num_long_term_ref_pics_sps */
  readonly numLongTermRefPicsSps: number;
  /** used_by_curr_pic_lt_sps_flag */
  readonly usedByCurrPicLtSpsFlags: readonly boolean[];
  /** sample_adaptive_offset_enabled_flag */
  readonly sampleAdaptiveOffsetEnabledFlag: boolean;
  /** sps_temporal_mvp_enabled_flag */
  readonly temporalMvpEnabledFlag: boolean;
}

/** slice segment header の解析に必要な PPS の情報 */
interface HevcPps {
  /** pps_pic_parameter_set_id */
  readonly ppsId: number;
  /** pps_seq_parameter_set_id */
  readonly spsId: number;
  /** dependent_slice_segments_enabled_flag */
  readonly dependentSliceSegmentsEnabledFlag: boolean;
  /** output_flag_present_flag */
  readonly outputFlagPresentFlag: boolean;
  /** num_extra_slice_header_bits */
  readonly numExtraSliceHeaderBits: number;
  /** cabac_init_present_flag */
  readonly cabacInitPresentFlag: boolean;
  /** num_ref_idx_l0_default_active_minus1 */
  readonly numRefIdxL0DefaultActiveMinus1: number;
  /** num_ref_idx_l1_default_active_minus1 */
  readonly numRefIdxL1DefaultActiveMinus1: number;
  /** pps_slice_chroma_qp_offsets_present_flag */
  readonly sliceChromaQpOffsetsPresentFlag: boolean;
  /** weighted_pred_flag */
  readonly weightedPredFlag: boolean;
  /** weighted_bipred_flag */
  readonly weightedBipredFlag: boolean;
  /** tiles_enabled_flag */
  readonly tilesEnabledFlag: boolean;
  /** entropy_coding_sync_enabled_flag */
  readonly entropyCodingSyncEnabledFlag: boolean;
  /** pps_loop_filter_across_slices_enabled_flag */
  readonly loopFilterAcrossSlicesEnabledFlag: boolean;
  /** deblocking_filter_override_enabled_flag */
  readonly deblockingFilterOverrideEnabledFlag: boolean;
  /** pps_deblocking_filter_disabled_flag (未指定のときは 0) */
  readonly deblockingFilterDisabledFlag: boolean;
  /** lists_modification_present_flag */
  readonly listsModificationPresentFlag: boolean;
  /** slice_segment_header_extension_present_flag */
  readonly sliceSegmentHeaderExtensionPresentFlag: boolean;
  /** chroma_qp_offset_list_enabled_flag (pps_range_extension 由来) */
  readonly chromaQpOffsetListEnabledFlag: boolean;
}

/** 検証済みの hvcC から取り出した parameter set */
interface HevcParameterSets {
  /** NAL unit の長さフィールドのバイト数 */
  readonly lengthSize: number;
  /** SPS を sps_seq_parameter_set_id で引く map */
  readonly spsById: ReadonlyMap<number, HevcSps>;
  /** PPS を pps_pic_parameter_set_id で引く map */
  readonly ppsById: ReadonlyMap<number, HevcPps>;
}

/** 非 IDR slice の参照画像情報 */
interface HevcSliceReferenceInfo {
  /** short-term RPS。IDR 以外では必ず決まる */
  readonly shortTermRefPicSet: HevcShortTermRefPicSet;
  /** used_by_curr_pic_lt_flag が 1 の long-term 参照画像の数 */
  readonly usedByCurrPicLtCount: number;
  /** slice_temporal_mvp_enabled_flag */
  readonly sliceTemporalMvpEnabledFlag: boolean;
}

/** slice header の解析エラーメッセージの接頭辞 */
const SLICE_HEADER_CONTEXT = "invalid HEVC slice segment header";

/** SPS の解析エラーメッセージの接頭辞 */
const SPS_CONTEXT = "invalid HEVC SPS";

/** PPS の解析エラーメッセージの接頭辞 */
const PPS_CONTEXT = "invalid HEVC PPS";

/** VPS の解析エラーメッセージの接頭辞 */
const VPS_CONTEXT = "invalid HEVC VPS";

/** hvcC の解析エラーメッセージの接頭辞 */
const DECODER_CONFIGURATION_CONTEXT = "invalid HEVC decoder configuration";

/**
 * EBSP (emulation prevention byte を含む byte stream) を RBSP として読む bit reader
 *
 * ITU-T H.265 §7.3.1.1 に従い、00 00 03 の 03 (emulation_prevention_three_byte) を
 * 読み飛ばしながらビットを読む。slice header の長さを求める際には、読み終わった位置の
 * 元の EBSP 上のバイト位置 (rawByteOffset) が必要になるため、EPB を除去したバッファを
 * 別に作らず、元のバイト列をそのままたどる。
 */
class EbspBitReader {
  /** 読み込み対象の EBSP */
  private readonly data: Uint8Array;
  /** エラーメッセージに含めるコンテキスト */
  private readonly context: string;
  /** 次に読む EBSP 上のバイト位置 */
  private rawOffset = 0;
  /** 現在読んでいる RBSP のバイト */
  private currentByte = 0;
  /** currentByte に残っている未読ビット数 */
  private bitsRemaining = 0;
  /** RBSP 上で連続する 0x00 バイトの数 */
  private zeroCount = 0;
  /** これまでに読んだ RBSP のビット数 */
  private consumedBits = 0;

  constructor(data: Uint8Array, context: string) {
    this.data = data;
    this.context = context;
  }

  /** 読み終わった時点の EBSP 上のバイト位置 (先頭からの長さ) */
  get rawByteOffset(): number {
    return this.rawOffset;
  }

  /** 1 ビット読む */
  readBit(): number {
    if (this.bitsRemaining === 0) {
      this.loadNextByte();
    }
    this.bitsRemaining--;
    this.consumedBits++;
    return (this.currentByte >> this.bitsRemaining) & 0x01;
  }

  /** count ビット (0〜32) を読む */
  readBits(count: number): number {
    if (!Number.isInteger(count) || count < 0 || count > 32) {
      throw new Error(
        `${this.context}: readBits count ${count} is outside the supported range 0..32`,
      );
    }
    let value = 0;
    for (let index = 0; index < count; index++) {
      value = value * 2 + this.readBit();
    }
    return value;
  }

  /** count ビット読み飛ばす */
  skipBits(count: number): void {
    if (!Number.isInteger(count) || count < 0) {
      throw new Error(`${this.context}: skipBits count ${count} is negative`);
    }
    for (let index = 0; index < count; index++) {
      this.readBit();
    }
  }

  /** unsigned exp-Golomb (ue(v)) を読む */
  readUnsignedExpGolomb(): number {
    let leadingZeroBits = 0;
    while (this.readBit() === 0) {
      leadingZeroBits++;
      if (leadingZeroBits > 31) {
        throw new Error(
          `${this.context}: Exp-Golomb code has more than 31 leading zero bits at bit ${this.consumedBits}`,
        );
      }
    }
    let suffix = 0;
    for (let index = 0; index < leadingZeroBits; index++) {
      suffix = suffix * 2 + this.readBit();
    }
    return 2 ** leadingZeroBits - 1 + suffix;
  }

  /** signed exp-Golomb (se(v)) を読む */
  readSignedExpGolomb(): number {
    const codeNum = this.readUnsignedExpGolomb();
    if (codeNum === 0) {
      return 0;
    }
    if (codeNum % 2 === 1) {
      return (codeNum + 1) / 2;
    }
    return -(codeNum / 2);
  }

  /**
   * byte_alignment() を読む (ITU-T H.265 §7.3.2.12)
   *
   * 1 ビットの 1 と、バイト境界までの 0 を読み、値が仕様どおりかを確認する。
   */
  readByteAlignment(): void {
    const alignmentBit = this.readBit();
    if (alignmentBit !== 1) {
      throw new Error(
        `${this.context}: alignment_bit_equal_to_one is ${alignmentBit}, expected 1 at bit ${this.consumedBits - 1}`,
      );
    }
    while (this.bitsRemaining !== 0) {
      const paddingBit = this.readBit();
      if (paddingBit !== 0) {
        throw new Error(
          `${this.context}: alignment_bit_equal_to_zero is ${paddingBit}, expected 0 at bit ${this.consumedBits - 1}`,
        );
      }
    }
  }

  /**
   * more_rbsp_data() (ITU-T H.265 §7.4.2.1)
   *
   * 現在位置より後に rbsp_trailing_bits() 以外のデータが残っているかを返す。
   * rbsp_trailing_bits() は 1 の stop bit と、バイト境界までの 0 の列なので、
   * 残りのビット列がその形だけなら false になる。
   */
  hasMoreRbspData(): boolean {
    const remainingBits: number[] = [];
    for (let bit = this.bitsRemaining - 1; bit >= 0; bit--) {
      remainingBits.push((this.currentByte >> bit) & 0x01);
    }
    let zeroCount = this.zeroCount;
    for (let offset = this.rawOffset; offset < this.data.length; offset++) {
      const byte = this.data[offset] ?? 0;
      if (zeroCount >= 2 && byte === 0x03) {
        zeroCount = 0;
        continue;
      }
      zeroCount = byte === 0 ? zeroCount + 1 : 0;
      for (let bit = 7; bit >= 0; bit--) {
        remainingBits.push((byte >> bit) & 0x01);
      }
    }
    const firstBit = remainingBits[0];
    if (firstBit === undefined) {
      return false;
    }
    if (firstBit !== 1) {
      return true;
    }
    for (let index = 1; index < remainingBits.length; index++) {
      if (remainingBits[index] !== 0) {
        return true;
      }
    }
    return false;
  }

  /** 次の RBSP バイトを読む。emulation_prevention_three_byte は読み飛ばす */
  private loadNextByte(): void {
    while (this.rawOffset < this.data.length) {
      const byte = this.data[this.rawOffset] ?? 0;
      this.rawOffset++;
      if (this.zeroCount >= 2 && byte === 0x03) {
        // ITU-T H.265 §7.3.1.1: 00 00 03 の 03 は RBSP に含まれない
        this.zeroCount = 0;
        continue;
      }
      this.zeroCount = byte === 0 ? this.zeroCount + 1 : 0;
      this.currentByte = byte;
      this.bitsRemaining = 8;
      return;
    }
    throw new Error(
      `${this.context}: unexpected end of data after ${this.consumedBits} bits in ${this.data.length} bytes`,
    );
  }
}

/** バイト列から 16 bit の big-endian 整数を読む */
function readUint16(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

/** バイト列から指定バイト長の big-endian 整数を読む */
function readUintBigEndian(bytes: Uint8Array, offset: number, byteLength: number): number {
  let value = 0;
  for (let index = 0; index < byteLength; index++) {
    value = value * 256 + (bytes[offset + index] ?? 0);
  }
  return value;
}

/**
 * value 以上になる最小の 2 のべき乗の指数を返す (ceil(log2(value)))
 *
 * value が 1 のときは 0 を返す。slice_segment_address や RPS の index のビット数を
 * 求めるために使う。value は 1 以上 2^32 以下であることを前提とする。
 */
function ceilLog2(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 0x1_0000_0000) {
    throw new Error(
      `invalid HEVC bit width request: ceilLog2 value ${value} is outside 1..4294967296`,
    );
  }
  if (value === 1) {
    return 0;
  }
  return 32 - Math.clz32(value - 1);
}

/**
 * hvcC (HEVCDecoderConfigurationRecord) を解析する
 *
 * ISO/IEC 14496-15 §8.3.3.1 の構文に従い、configurationVersion、lengthSizeMinusOne、
 * NAL unit array を読む。lengthSizeMinusOne は 0 (1 バイト)、1 (2 バイト)、3 (4 バイト)
 * を受け付け、予約値の 2 (3 バイト) は拒否する。
 */
function parseHevcDecoderConfigurationRecord(
  description: Uint8Array,
): ParsedHevcDecoderConfigurationRecord {
  if (description.length < HEVC_DECODER_CONFIGURATION_HEADER_LENGTH) {
    throw new Error(
      `${DECODER_CONFIGURATION_CONTEXT}: expected at least ${HEVC_DECODER_CONFIGURATION_HEADER_LENGTH} bytes, got ${description.length}`,
    );
  }
  const configurationVersion = description[0] ?? 0;
  if (configurationVersion !== 1) {
    throw new Error(
      `${DECODER_CONFIGURATION_CONTEXT}: configurationVersion ${configurationVersion} is not supported; expected 1`,
    );
  }
  const lengthSizeMinusOne = (description[21] ?? 0) & 0x03;
  if (lengthSizeMinusOne === 2) {
    throw new Error(
      `${DECODER_CONFIGURATION_CONTEXT}: lengthSizeMinusOne 2 is reserved; expected 0, 1, or 3`,
    );
  }
  const lengthSize = lengthSizeMinusOne + 1;
  const numOfArrays = description[22] ?? 0;
  const nalUnitArrays: HevcNalUnitArray[] = [];
  let offset = HEVC_DECODER_CONFIGURATION_HEADER_LENGTH;
  for (let arrayIndex = 0; arrayIndex < numOfArrays; arrayIndex++) {
    if (description.length - offset < 3) {
      throw new Error(
        `${DECODER_CONFIGURATION_CONTEXT}: truncated NAL unit array header at offset ${offset}; ${description.length - offset} bytes remain`,
      );
    }
    const arrayHeader = description[offset] ?? 0;
    const nalUnitType = arrayHeader & 0x3f;
    const numNalus = readUint16(description, offset + 1);
    offset += 3;
    const nalUnits: Uint8Array[] = [];
    for (let nalIndex = 0; nalIndex < numNalus; nalIndex++) {
      if (description.length - offset < 2) {
        throw new Error(
          `${DECODER_CONFIGURATION_CONTEXT}: truncated NAL unit length at offset ${offset} in array ${arrayIndex}`,
        );
      }
      const nalUnitLength = readUint16(description, offset);
      offset += 2;
      if (nalUnitLength < HEVC_NAL_UNIT_HEADER_LENGTH) {
        throw new Error(
          `${DECODER_CONFIGURATION_CONTEXT}: NAL unit length ${nalUnitLength} in array ${arrayIndex} is smaller than the 2-byte NAL unit header`,
        );
      }
      if (nalUnitLength > description.length - offset) {
        throw new Error(
          `${DECODER_CONFIGURATION_CONTEXT}: NAL unit length ${nalUnitLength} in array ${arrayIndex} exceeds the remaining ${description.length - offset} bytes`,
        );
      }
      nalUnits.push(description.subarray(offset, offset + nalUnitLength));
      offset += nalUnitLength;
    }
    nalUnitArrays.push({ nalUnitType, nalUnits });
  }
  if (offset !== description.length) {
    throw new Error(
      `${DECODER_CONFIGURATION_CONTEXT}: ${description.length - offset} trailing bytes after ${numOfArrays} NAL unit arrays`,
    );
  }
  return { lengthSize, nalUnitArrays };
}

/**
 * NAL unit header を解析して検証する (ITU-T H.265 §7.3.1.2)
 *
 * forbidden_zero_bit が 0 であること、nuh_temporal_id_plus1 が 0 でないことを確認する。
 * nuh_layer_id は単一レイヤーの判定に使うため呼び出し側へ返す。
 */
function parseNalUnitHeader(nalUnit: Uint8Array, context: string): HevcNalUnitHeader {
  if (nalUnit.length < HEVC_NAL_UNIT_HEADER_LENGTH) {
    throw new Error(
      `${context}: NAL unit is ${nalUnit.length} bytes; expected at least the 2-byte NAL unit header`,
    );
  }
  const firstByte = nalUnit[0] ?? 0;
  const secondByte = nalUnit[1] ?? 0;
  const forbiddenZeroBit = (firstByte >> 7) & 0x01;
  if (forbiddenZeroBit !== 0) {
    throw new Error(`${context}: forbidden_zero_bit is ${forbiddenZeroBit}, expected 0`);
  }
  const nalUnitType = (firstByte >> 1) & 0x3f;
  const nuhLayerId = ((firstByte & 0x01) << 5) | ((secondByte >> 3) & 0x1f);
  const nuhTemporalIdPlus1 = secondByte & 0x07;
  if (nuhTemporalIdPlus1 === 0) {
    throw new Error(`${context}: nuh_temporal_id_plus1 is 0, expected a value from 1 to 7`);
  }
  return { nalUnitType, nuhLayerId };
}

/**
 * VPS から単一レイヤーであることを確認する
 *
 * slice header の解析では VPS の値は使わないが、複数レイヤーのストリームは未対応のため
 * vps_max_layers_minus1 を確認して fail-closed にする。
 */
function parseVpsNalUnit(payload: Uint8Array): HevcVps {
  const reader = new EbspBitReader(payload, VPS_CONTEXT);
  const vpsId = reader.readBits(4);
  reader.skipBits(1);
  reader.skipBits(1);
  const maxLayersMinus1 = reader.readBits(6);
  if (maxLayersMinus1 !== 0) {
    throw new Error(
      `${VPS_CONTEXT}: vps_max_layers_minus1 ${maxLayersMinus1} is not supported; only single-layer HEVC is supported`,
    );
  }
  const maxSubLayersMinus1 = reader.readBits(3);
  if (maxSubLayersMinus1 > 6) {
    throw new Error(
      `${VPS_CONTEXT}: vps_max_sub_layers_minus1 ${maxSubLayersMinus1} is outside the supported range 0..6`,
    );
  }
  reader.skipBits(1);
  const reserved = reader.readBits(16);
  if (reserved !== 0xffff) {
    throw new Error(
      `${VPS_CONTEXT}: vps_reserved_0xffff_16bits must be 0xffff, got 0x${reserved.toString(16)}`,
    );
  }
  return { vpsId };
}

/**
 * SPS の profile_tier_level() を読み飛ばす (ITU-T H.265 §7.3.3)
 *
 * general / sub_layer の profile 情報は、条件分岐はあるが合計ビット数は常に 88 bit で
 * ある。そのためプロファイルごとの constraint flag の内訳は読まずに同じ長さを進める。
 */
function skipProfileTierLevel(reader: EbspBitReader, maxNumSubLayersMinus1: number): void {
  const profileTierLevelBits = 88;
  reader.skipBits(profileTierLevelBits);
  reader.skipBits(8);
  const subLayerProfilePresentFlags: boolean[] = [];
  const subLayerLevelPresentFlags: boolean[] = [];
  for (let index = 0; index < maxNumSubLayersMinus1; index++) {
    subLayerProfilePresentFlags.push(reader.readBit() === 1);
    subLayerLevelPresentFlags.push(reader.readBit() === 1);
  }
  if (maxNumSubLayersMinus1 > 0) {
    for (let index = maxNumSubLayersMinus1; index < 8; index++) {
      reader.skipBits(2);
    }
  }
  for (let index = 0; index < maxNumSubLayersMinus1; index++) {
    if (subLayerProfilePresentFlags[index] === true) {
      reader.skipBits(profileTierLevelBits);
    }
    if (subLayerLevelPresentFlags[index] === true) {
      reader.skipBits(8);
    }
  }
}

/**
 * scaling_list_data() を読み飛ばす (ITU-T H.265 §7.3.4)
 */
function skipScalingListData(reader: EbspBitReader): void {
  for (let sizeId = 0; sizeId < 4; sizeId++) {
    const matrixStep = sizeId === 3 ? 3 : 1;
    for (let matrixId = 0; matrixId < 6; matrixId += matrixStep) {
      const scalingListPredModeFlag = reader.readBit() === 1;
      if (!scalingListPredModeFlag) {
        reader.readUnsignedExpGolomb();
        continue;
      }
      const coefNum = Math.min(64, 2 ** (4 + (sizeId << 1)));
      if (sizeId > 1) {
        reader.readSignedExpGolomb();
      }
      for (let index = 0; index < coefNum; index++) {
        reader.readSignedExpGolomb();
      }
    }
  }
}

/**
 * sub_layer_hrd_parameters() を読み飛ばす (ITU-T H.265 §E.2.3)
 */
function skipSubLayerHrdParameters(
  reader: EbspBitReader,
  cpbCntMinus1: number,
  subPicHrdParamsPresentFlag: boolean,
): void {
  for (let index = 0; index <= cpbCntMinus1; index++) {
    reader.readUnsignedExpGolomb();
    reader.readUnsignedExpGolomb();
    if (subPicHrdParamsPresentFlag) {
      reader.readUnsignedExpGolomb();
      reader.readUnsignedExpGolomb();
    }
    reader.skipBits(1);
  }
}

/**
 * hrd_parameters() を読み飛ばす (ITU-T H.265 §E.2.2)
 */
function skipHrdParameters(
  reader: EbspBitReader,
  commonInfPresentFlag: boolean,
  maxNumSubLayersMinus1: number,
): void {
  let nalHrdParametersPresentFlag = false;
  let vclHrdParametersPresentFlag = false;
  let subPicHrdParamsPresentFlag = false;
  if (commonInfPresentFlag) {
    nalHrdParametersPresentFlag = reader.readBit() === 1;
    vclHrdParametersPresentFlag = reader.readBit() === 1;
    if (nalHrdParametersPresentFlag || vclHrdParametersPresentFlag) {
      subPicHrdParamsPresentFlag = reader.readBit() === 1;
      if (subPicHrdParamsPresentFlag) {
        reader.skipBits(8);
        reader.skipBits(5);
        reader.skipBits(1);
        reader.skipBits(5);
      }
      reader.skipBits(4);
      reader.skipBits(4);
      if (subPicHrdParamsPresentFlag) {
        reader.skipBits(4);
      }
      reader.skipBits(5);
      reader.skipBits(5);
      reader.skipBits(5);
    }
  }
  for (let index = 0; index <= maxNumSubLayersMinus1; index++) {
    const fixedPicRateGeneralFlag = reader.readBit() === 1;
    let fixedPicRateWithinCvsFlag = true;
    if (!fixedPicRateGeneralFlag) {
      fixedPicRateWithinCvsFlag = reader.readBit() === 1;
    }
    let lowDelayHrdFlag = false;
    if (fixedPicRateWithinCvsFlag) {
      reader.readUnsignedExpGolomb();
    } else {
      lowDelayHrdFlag = reader.readBit() === 1;
    }
    let cpbCntMinus1 = 0;
    if (!lowDelayHrdFlag) {
      cpbCntMinus1 = reader.readUnsignedExpGolomb();
      if (cpbCntMinus1 > 31) {
        throw new Error(
          `${SPS_CONTEXT}: cpb_cnt_minus1 ${cpbCntMinus1} is outside the supported range 0..31`,
        );
      }
    }
    if (nalHrdParametersPresentFlag) {
      skipSubLayerHrdParameters(reader, cpbCntMinus1, subPicHrdParamsPresentFlag);
    }
    if (vclHrdParametersPresentFlag) {
      skipSubLayerHrdParameters(reader, cpbCntMinus1, subPicHrdParamsPresentFlag);
    }
  }
}

/**
 * vui_parameters() を読み飛ばす (ITU-T H.265 §E.2.1)
 */
function skipVuiParameters(reader: EbspBitReader, maxNumSubLayersMinus1: number): void {
  const aspectRatioInfoPresentFlag = reader.readBit() === 1;
  if (aspectRatioInfoPresentFlag) {
    const aspectRatioIdc = reader.readBits(8);
    if (aspectRatioIdc === 255) {
      reader.skipBits(16);
      reader.skipBits(16);
    }
  }
  const overscanInfoPresentFlag = reader.readBit() === 1;
  if (overscanInfoPresentFlag) {
    reader.skipBits(1);
  }
  const videoSignalTypePresentFlag = reader.readBit() === 1;
  if (videoSignalTypePresentFlag) {
    reader.skipBits(3);
    reader.skipBits(1);
    const colourDescriptionPresentFlag = reader.readBit() === 1;
    if (colourDescriptionPresentFlag) {
      reader.skipBits(8);
      reader.skipBits(8);
      reader.skipBits(8);
    }
  }
  const chromaLocInfoPresentFlag = reader.readBit() === 1;
  if (chromaLocInfoPresentFlag) {
    reader.readUnsignedExpGolomb();
    reader.readUnsignedExpGolomb();
  }
  reader.skipBits(3);
  const defaultDisplayWindowFlag = reader.readBit() === 1;
  if (defaultDisplayWindowFlag) {
    reader.readUnsignedExpGolomb();
    reader.readUnsignedExpGolomb();
    reader.readUnsignedExpGolomb();
    reader.readUnsignedExpGolomb();
  }
  const vuiTimingInfoPresentFlag = reader.readBit() === 1;
  if (vuiTimingInfoPresentFlag) {
    reader.skipBits(32);
    reader.skipBits(32);
    const vuiPocProportionalToTimingFlag = reader.readBit() === 1;
    if (vuiPocProportionalToTimingFlag) {
      reader.readUnsignedExpGolomb();
    }
    const vuiHrdParametersPresentFlag = reader.readBit() === 1;
    if (vuiHrdParametersPresentFlag) {
      skipHrdParameters(reader, true, maxNumSubLayersMinus1);
    }
  }
  const bitstreamRestrictionFlag = reader.readBit() === 1;
  if (bitstreamRestrictionFlag) {
    reader.skipBits(3);
    reader.readUnsignedExpGolomb();
    reader.readUnsignedExpGolomb();
    reader.readUnsignedExpGolomb();
    reader.readUnsignedExpGolomb();
    reader.readUnsignedExpGolomb();
  }
}

/**
 * st_ref_pic_set() を解析して導出する (ITU-T H.265 §7.3.7 / §7.4.8)
 *
 * SPS 内の候補 RPS の解析と、slice header 内の現在の画像の RPS の解析の両方で使う。
 * `stRpsIdx` が `numShortTermRefPicSets` と等しい場合は slice header 内の呼び出しと
 * みなし、inter_ref_pic_set_prediction_flag が 1 のときに delta_idx_minus1 を読む。
 */
function parseShortTermRefPicSet(
  reader: EbspBitReader,
  stRpsIdx: number,
  numShortTermRefPicSets: number,
  previousSets: readonly HevcShortTermRefPicSet[],
  context: string,
): HevcShortTermRefPicSet {
  let interRefPicSetPredictionFlag = false;
  if (stRpsIdx !== 0) {
    interRefPicSetPredictionFlag = reader.readBit() === 1;
  }
  if (!interRefPicSetPredictionFlag) {
    const numNegativePics = reader.readUnsignedExpGolomb();
    const numPositivePics = reader.readUnsignedExpGolomb();
    if (
      numNegativePics > HEVC_MAX_SHORT_TERM_REF_PIC_SET_PICTURES ||
      numPositivePics > HEVC_MAX_SHORT_TERM_REF_PIC_SET_PICTURES ||
      numNegativePics + numPositivePics > HEVC_MAX_SHORT_TERM_REF_PIC_SET_ENTRIES
    ) {
      throw new Error(
        `${context}: short-term reference picture set ${stRpsIdx} has ${numNegativePics} negative and ${numPositivePics} positive pictures; expected at most ${HEVC_MAX_SHORT_TERM_REF_PIC_SET_ENTRIES} pictures`,
      );
    }
    const deltaPocS0: number[] = [];
    const usedByCurrPicS0: boolean[] = [];
    let deltaPoc = 0;
    for (let index = 0; index < numNegativePics; index++) {
      const deltaPocS0Minus1 = reader.readUnsignedExpGolomb();
      deltaPoc -= deltaPocS0Minus1 + 1;
      deltaPocS0.push(deltaPoc);
      usedByCurrPicS0.push(reader.readBit() === 1);
    }
    const deltaPocS1: number[] = [];
    const usedByCurrPicS1: boolean[] = [];
    deltaPoc = 0;
    for (let index = 0; index < numPositivePics; index++) {
      const deltaPocS1Minus1 = reader.readUnsignedExpGolomb();
      deltaPoc += deltaPocS1Minus1 + 1;
      deltaPocS1.push(deltaPoc);
      usedByCurrPicS1.push(reader.readBit() === 1);
    }
    return { deltaPocS0, usedByCurrPicS0, deltaPocS1, usedByCurrPicS1 };
  }
  let referenceIndex = stRpsIdx - 1;
  if (stRpsIdx === numShortTermRefPicSets) {
    const deltaIdxMinus1 = reader.readUnsignedExpGolomb();
    if (deltaIdxMinus1 >= stRpsIdx) {
      throw new Error(
        `${context}: delta_idx_minus1 ${deltaIdxMinus1} is not smaller than stRpsIdx ${stRpsIdx}`,
      );
    }
    referenceIndex = stRpsIdx - (deltaIdxMinus1 + 1);
  }
  const reference = previousSets[referenceIndex];
  if (reference === undefined) {
    throw new Error(
      `${context}: short-term reference picture set ${stRpsIdx} refers to undefined set ${referenceIndex}`,
    );
  }
  const deltaRpsSign = reader.readBit() === 1;
  const absDeltaRpsMinus1 = reader.readUnsignedExpGolomb();
  const deltaRps = (deltaRpsSign ? -1 : 1) * (absDeltaRpsMinus1 + 1);
  const numNegativePics = reference.deltaPocS0.length;
  const numPositivePics = reference.deltaPocS1.length;
  const numDeltaPocs = numNegativePics + numPositivePics;
  if (numDeltaPocs > HEVC_MAX_SHORT_TERM_REF_PIC_SET_ENTRIES) {
    throw new Error(
      `${context}: short-term reference picture set ${referenceIndex} has ${numDeltaPocs} pictures; expected at most ${HEVC_MAX_SHORT_TERM_REF_PIC_SET_ENTRIES}`,
    );
  }
  const usedByCurrPic: boolean[] = [];
  const useDeltaFlag: boolean[] = [];
  for (let index = 0; index <= numDeltaPocs; index++) {
    const used = reader.readBit() === 1;
    usedByCurrPic.push(used);
    useDeltaFlag.push(used ? true : reader.readBit() === 1);
  }
  // ITU-T H.265 (7-61): 負の POC 差分を、元の RPS の正の側から順に並べ直す
  const deltaPocS0: number[] = [];
  const usedByCurrPicS0: boolean[] = [];
  for (let index = numPositivePics - 1; index >= 0; index--) {
    const sourceIndex = numNegativePics + index;
    const dPoc = (reference.deltaPocS1[index] ?? 0) + deltaRps;
    if (dPoc < 0 && useDeltaFlag[sourceIndex] === true) {
      deltaPocS0.push(dPoc);
      usedByCurrPicS0.push(usedByCurrPic[sourceIndex] === true);
    }
  }
  if (deltaRps < 0 && useDeltaFlag[numDeltaPocs] === true) {
    deltaPocS0.push(deltaRps);
    usedByCurrPicS0.push(usedByCurrPic[numDeltaPocs] === true);
  }
  for (let index = 0; index < numNegativePics; index++) {
    const dPoc = (reference.deltaPocS0[index] ?? 0) + deltaRps;
    if (dPoc < 0 && useDeltaFlag[index] === true) {
      deltaPocS0.push(dPoc);
      usedByCurrPicS0.push(usedByCurrPic[index] === true);
    }
  }
  // ITU-T H.265 (7-62): 正の POC 差分も同様に並べ直す
  const deltaPocS1: number[] = [];
  const usedByCurrPicS1: boolean[] = [];
  for (let index = numNegativePics - 1; index >= 0; index--) {
    const dPoc = (reference.deltaPocS0[index] ?? 0) + deltaRps;
    if (dPoc > 0 && useDeltaFlag[index] === true) {
      deltaPocS1.push(dPoc);
      usedByCurrPicS1.push(usedByCurrPic[index] === true);
    }
  }
  if (deltaRps > 0 && useDeltaFlag[numDeltaPocs] === true) {
    deltaPocS1.push(deltaRps);
    usedByCurrPicS1.push(usedByCurrPic[numDeltaPocs] === true);
  }
  for (let index = 0; index < numPositivePics; index++) {
    const sourceIndex = numNegativePics + index;
    const dPoc = (reference.deltaPocS1[index] ?? 0) + deltaRps;
    if (dPoc > 0 && useDeltaFlag[sourceIndex] === true) {
      deltaPocS1.push(dPoc);
      usedByCurrPicS1.push(usedByCurrPic[sourceIndex] === true);
    }
  }
  if (deltaPocS0.length + deltaPocS1.length > HEVC_MAX_SHORT_TERM_REF_PIC_SET_ENTRIES) {
    throw new Error(
      `${context}: predicted short-term reference picture set ${stRpsIdx} has ${deltaPocS0.length + deltaPocS1.length} pictures; expected at most ${HEVC_MAX_SHORT_TERM_REF_PIC_SET_ENTRIES}`,
    );
  }
  return { deltaPocS0, usedByCurrPicS0, deltaPocS1, usedByCurrPicS1 };
}

/**
 * SPS の extension を読み、未対応の拡張を拒否する
 *
 * range extension (ITU-T H.265 §7.3.2.2.2) は slice header の構文を変えないため読む。
 * multilayer / 3D / screen content coding の extension は slice header の構文を変える
 * ため、フラグを検出した時点で Error にする。
 */
function skipSpsExtension(reader: EbspBitReader): void {
  // ITU-T H.265 (09/2023) §7.3.2.2.1: sps_extension_present_flag は
  // more_rbsp_data() が真のときだけ存在する。VUI の直後が trailing bits だけの
  // 正当な SPS では、このフラグを読んではならない。
  if (!reader.hasMoreRbspData()) {
    return;
  }
  const extensionPresentFlag = reader.readBit() === 1;
  if (!extensionPresentFlag) {
    return;
  }
  const rangeExtensionFlag = reader.readBit() === 1;
  const multilayerExtensionFlag = reader.readBit() === 1;
  const threeDExtensionFlag = reader.readBit() === 1;
  const sccExtensionFlag = reader.readBit() === 1;
  const extension4bits = reader.readBits(4);
  if (multilayerExtensionFlag) {
    throw new Error(`${SPS_CONTEXT}: multilayer extension is not supported`);
  }
  if (threeDExtensionFlag) {
    throw new Error(`${SPS_CONTEXT}: 3D extension is not supported`);
  }
  if (sccExtensionFlag) {
    throw new Error(`${SPS_CONTEXT}: screen content coding extension is not supported`);
  }
  if (extension4bits !== 0) {
    throw new Error(`${SPS_CONTEXT}: unknown extension bits ${extension4bits} are not supported`);
  }
  if (rangeExtensionFlag) {
    // sps_range_extension() は 9 bit のフラグからなる
    reader.skipBits(9);
  }
}

/**
 * SPS の coding block size と画像サイズから PicSizeInCtbsY を求める
 *
 * slice_segment_address のビット数を決める値であり、仕様外の値で誤った境界を出さないよう
 * ここで検証する。
 */
function derivePicSizeInCtbsY(
  log2MinLumaCodingBlockSizeMinus3: number,
  log2DiffMaxMinLumaCodingBlockSize: number,
  picWidthInLumaSamples: number,
  picHeightInLumaSamples: number,
): number {
  if (log2MinLumaCodingBlockSizeMinus3 > 3 || log2DiffMaxMinLumaCodingBlockSize > 3) {
    throw new Error(
      `${SPS_CONTEXT}: coding block size parameters ${log2MinLumaCodingBlockSizeMinus3} and ${log2DiffMaxMinLumaCodingBlockSize} are outside the supported range 0..3`,
    );
  }
  const minCbLog2SizeY = log2MinLumaCodingBlockSizeMinus3 + 3;
  const ctbLog2SizeY = minCbLog2SizeY + log2DiffMaxMinLumaCodingBlockSize;
  if (ctbLog2SizeY < 4 || ctbLog2SizeY > 6) {
    throw new Error(
      `${SPS_CONTEXT}: CtbLog2SizeY ${ctbLog2SizeY} is outside the supported range 4..6`,
    );
  }
  const minCbSizeY = 2 ** minCbLog2SizeY;
  if (
    picWidthInLumaSamples === 0 ||
    picHeightInLumaSamples === 0 ||
    picWidthInLumaSamples % minCbSizeY !== 0 ||
    picHeightInLumaSamples % minCbSizeY !== 0
  ) {
    throw new Error(
      `${SPS_CONTEXT}: picture size ${picWidthInLumaSamples}x${picHeightInLumaSamples} is not a non-zero multiple of MinCbSizeY ${minCbSizeY}`,
    );
  }
  const ctbSizeY = 2 ** ctbLog2SizeY;
  const picWidthInCtbsY = Math.ceil(picWidthInLumaSamples / ctbSizeY);
  const picHeightInCtbsY = Math.ceil(picHeightInLumaSamples / ctbSizeY);
  const picSizeInCtbsY = picWidthInCtbsY * picHeightInCtbsY;
  if (!Number.isSafeInteger(picSizeInCtbsY) || picSizeInCtbsY > 0xffff_ffff) {
    throw new Error(
      `${SPS_CONTEXT}: PicSizeInCtbsY ${picSizeInCtbsY} is outside the supported range 1..4294967295`,
    );
  }
  return picSizeInCtbsY;
}

/**
 * SPS (seq_parameter_set_rbsp) を解析する
 *
 * slice segment header の解析に必要な項目と、単一レイヤーで扱えるかを判断するための
 * extension flag を読む。multilayer / 3D / screen content coding の extension は
 * slice header の構文を変えるため、検出した時点で Error にする。
 */
function parseSpsNalUnit(payload: Uint8Array): HevcSps {
  const reader = new EbspBitReader(payload, SPS_CONTEXT);
  const vpsId = reader.readBits(4);
  const maxSubLayersMinus1 = reader.readBits(3);
  if (maxSubLayersMinus1 > 6) {
    throw new Error(
      `${SPS_CONTEXT}: sps_max_sub_layers_minus1 ${maxSubLayersMinus1} is outside the supported range 0..6`,
    );
  }
  reader.skipBits(1);
  skipProfileTierLevel(reader, maxSubLayersMinus1);
  const spsId = reader.readUnsignedExpGolomb();
  if (spsId > 15) {
    throw new Error(`${SPS_CONTEXT}: sps_seq_parameter_set_id ${spsId} is outside the range 0..15`);
  }
  const chromaFormatIdc = reader.readUnsignedExpGolomb();
  if (chromaFormatIdc > 3) {
    throw new Error(
      `${SPS_CONTEXT}: chroma_format_idc ${chromaFormatIdc} is outside the range 0..3`,
    );
  }
  let separateColourPlaneFlag = false;
  if (chromaFormatIdc === 3) {
    separateColourPlaneFlag = reader.readBit() === 1;
  }
  const picWidthInLumaSamples = reader.readUnsignedExpGolomb();
  const picHeightInLumaSamples = reader.readUnsignedExpGolomb();
  const conformanceWindowFlag = reader.readBit() === 1;
  if (conformanceWindowFlag) {
    reader.readUnsignedExpGolomb();
    reader.readUnsignedExpGolomb();
    reader.readUnsignedExpGolomb();
    reader.readUnsignedExpGolomb();
  }
  reader.readUnsignedExpGolomb();
  reader.readUnsignedExpGolomb();
  const log2MaxPicOrderCntLsbMinus4 = reader.readUnsignedExpGolomb();
  if (log2MaxPicOrderCntLsbMinus4 > 12) {
    throw new Error(
      `${SPS_CONTEXT}: log2_max_pic_order_cnt_lsb_minus4 ${log2MaxPicOrderCntLsbMinus4} is outside the range 0..12`,
    );
  }
  const subLayerOrderingInfoPresentFlag = reader.readBit() === 1;
  const orderingStart = subLayerOrderingInfoPresentFlag ? 0 : maxSubLayersMinus1;
  for (let index = orderingStart; index <= maxSubLayersMinus1; index++) {
    reader.readUnsignedExpGolomb();
    reader.readUnsignedExpGolomb();
    reader.readUnsignedExpGolomb();
  }
  const log2MinLumaCodingBlockSizeMinus3 = reader.readUnsignedExpGolomb();
  const log2DiffMaxMinLumaCodingBlockSize = reader.readUnsignedExpGolomb();
  reader.readUnsignedExpGolomb();
  reader.readUnsignedExpGolomb();
  reader.readUnsignedExpGolomb();
  reader.readUnsignedExpGolomb();
  const scalingListEnabledFlag = reader.readBit() === 1;
  if (scalingListEnabledFlag) {
    const scalingListDataPresentFlag = reader.readBit() === 1;
    if (scalingListDataPresentFlag) {
      skipScalingListData(reader);
    }
  }
  reader.skipBits(1);
  const sampleAdaptiveOffsetEnabledFlag = reader.readBit() === 1;
  const pcmEnabledFlag = reader.readBit() === 1;
  if (pcmEnabledFlag) {
    reader.skipBits(4);
    reader.skipBits(4);
    reader.readUnsignedExpGolomb();
    reader.readUnsignedExpGolomb();
    reader.skipBits(1);
  }
  const numShortTermRefPicSets = reader.readUnsignedExpGolomb();
  if (numShortTermRefPicSets > HEVC_MAX_SHORT_TERM_REF_PIC_SETS) {
    throw new Error(
      `${SPS_CONTEXT}: num_short_term_ref_pic_sets ${numShortTermRefPicSets} exceeds ${HEVC_MAX_SHORT_TERM_REF_PIC_SETS}`,
    );
  }
  const shortTermRefPicSets: HevcShortTermRefPicSet[] = [];
  for (let index = 0; index < numShortTermRefPicSets; index++) {
    shortTermRefPicSets.push(
      parseShortTermRefPicSet(
        reader,
        index,
        numShortTermRefPicSets,
        shortTermRefPicSets,
        SPS_CONTEXT,
      ),
    );
  }
  const longTermRefPicsPresentFlag = reader.readBit() === 1;
  let numLongTermRefPicsSps = 0;
  const usedByCurrPicLtSpsFlags: boolean[] = [];
  if (longTermRefPicsPresentFlag) {
    numLongTermRefPicsSps = reader.readUnsignedExpGolomb();
    if (numLongTermRefPicsSps > HEVC_MAX_LONG_TERM_REF_PICS_SPS) {
      throw new Error(
        `${SPS_CONTEXT}: num_long_term_ref_pics_sps ${numLongTermRefPicsSps} exceeds ${HEVC_MAX_LONG_TERM_REF_PICS_SPS}`,
      );
    }
    for (let index = 0; index < numLongTermRefPicsSps; index++) {
      reader.skipBits(log2MaxPicOrderCntLsbMinus4 + 4);
      usedByCurrPicLtSpsFlags.push(reader.readBit() === 1);
    }
  }
  const temporalMvpEnabledFlag = reader.readBit() === 1;
  reader.skipBits(1);
  const vuiParametersPresentFlag = reader.readBit() === 1;
  if (vuiParametersPresentFlag) {
    skipVuiParameters(reader, maxSubLayersMinus1);
  }
  skipSpsExtension(reader);
  const picSizeInCtbsY = derivePicSizeInCtbsY(
    log2MinLumaCodingBlockSizeMinus3,
    log2DiffMaxMinLumaCodingBlockSize,
    picWidthInLumaSamples,
    picHeightInLumaSamples,
  );
  return {
    spsId,
    vpsId,
    separateColourPlaneFlag,
    chromaArrayType: separateColourPlaneFlag ? 0 : chromaFormatIdc,
    slicePicOrderCntLsbBits: log2MaxPicOrderCntLsbMinus4 + 4,
    picSizeInCtbsY,
    shortTermRefPicSets,
    longTermRefPicsPresentFlag,
    numLongTermRefPicsSps,
    usedByCurrPicLtSpsFlags,
    sampleAdaptiveOffsetEnabledFlag,
    temporalMvpEnabledFlag,
  };
}

/**
 * PPS (pic_parameter_set_rbsp) を解析する
 *
 * slice header の構文を決める flag を読む。PPS の range extension は読むが、
 * multilayer / 3D / screen content coding extension は未対応のため Error にする。
 */
function parsePpsNalUnit(payload: Uint8Array): HevcPps {
  const reader = new EbspBitReader(payload, PPS_CONTEXT);
  const ppsId = reader.readUnsignedExpGolomb();
  if (ppsId > 63) {
    throw new Error(`${PPS_CONTEXT}: pps_pic_parameter_set_id ${ppsId} is outside the range 0..63`);
  }
  const spsId = reader.readUnsignedExpGolomb();
  if (spsId > 15) {
    throw new Error(`${PPS_CONTEXT}: pps_seq_parameter_set_id ${spsId} is outside the range 0..15`);
  }
  const dependentSliceSegmentsEnabledFlag = reader.readBit() === 1;
  const outputFlagPresentFlag = reader.readBit() === 1;
  const numExtraSliceHeaderBits = reader.readBits(3);
  reader.skipBits(1);
  const cabacInitPresentFlag = reader.readBit() === 1;
  const numRefIdxL0DefaultActiveMinus1 = reader.readUnsignedExpGolomb();
  if (numRefIdxL0DefaultActiveMinus1 > 14) {
    throw new Error(
      `${PPS_CONTEXT}: num_ref_idx_l0_default_active_minus1 ${numRefIdxL0DefaultActiveMinus1} is outside the range 0..14`,
    );
  }
  const numRefIdxL1DefaultActiveMinus1 = reader.readUnsignedExpGolomb();
  if (numRefIdxL1DefaultActiveMinus1 > 14) {
    throw new Error(
      `${PPS_CONTEXT}: num_ref_idx_l1_default_active_minus1 ${numRefIdxL1DefaultActiveMinus1} is outside the range 0..14`,
    );
  }
  reader.readSignedExpGolomb();
  reader.skipBits(1);
  const transformSkipEnabledFlag = reader.readBit() === 1;
  const cuQpDeltaEnabledFlag = reader.readBit() === 1;
  if (cuQpDeltaEnabledFlag) {
    reader.readUnsignedExpGolomb();
  }
  reader.readSignedExpGolomb();
  reader.readSignedExpGolomb();
  const sliceChromaQpOffsetsPresentFlag = reader.readBit() === 1;
  const weightedPredFlag = reader.readBit() === 1;
  const weightedBipredFlag = reader.readBit() === 1;
  reader.skipBits(1);
  const tilesEnabledFlag = reader.readBit() === 1;
  const entropyCodingSyncEnabledFlag = reader.readBit() === 1;
  if (tilesEnabledFlag) {
    const numTileColumnsMinus1 = reader.readUnsignedExpGolomb();
    const numTileRowsMinus1 = reader.readUnsignedExpGolomb();
    const uniformSpacingFlag = reader.readBit() === 1;
    if (!uniformSpacingFlag) {
      for (let index = 0; index < numTileColumnsMinus1; index++) {
        reader.readUnsignedExpGolomb();
      }
      for (let index = 0; index < numTileRowsMinus1; index++) {
        reader.readUnsignedExpGolomb();
      }
    }
    reader.skipBits(1);
  }
  const loopFilterAcrossSlicesEnabledFlag = reader.readBit() === 1;
  const deblockingFilterControlPresentFlag = reader.readBit() === 1;
  let deblockingFilterOverrideEnabledFlag = false;
  let deblockingFilterDisabledFlag = false;
  if (deblockingFilterControlPresentFlag) {
    deblockingFilterOverrideEnabledFlag = reader.readBit() === 1;
    deblockingFilterDisabledFlag = reader.readBit() === 1;
    if (!deblockingFilterDisabledFlag) {
      reader.readSignedExpGolomb();
      reader.readSignedExpGolomb();
    }
  }
  const scalingListDataPresentFlag = reader.readBit() === 1;
  if (scalingListDataPresentFlag) {
    skipScalingListData(reader);
  }
  const listsModificationPresentFlag = reader.readBit() === 1;
  reader.readUnsignedExpGolomb();
  const sliceSegmentHeaderExtensionPresentFlag = reader.readBit() === 1;
  let rangeExtensionFlag = false;
  const extensionPresentFlag = reader.readBit() === 1;
  if (extensionPresentFlag) {
    rangeExtensionFlag = reader.readBit() === 1;
    const multilayerExtensionFlag = reader.readBit() === 1;
    const threeDExtensionFlag = reader.readBit() === 1;
    const sccExtensionFlag = reader.readBit() === 1;
    const extension4bits = reader.readBits(4);
    if (multilayerExtensionFlag) {
      throw new Error(`${PPS_CONTEXT}: multilayer extension is not supported`);
    }
    if (threeDExtensionFlag) {
      throw new Error(`${PPS_CONTEXT}: 3D extension is not supported`);
    }
    if (sccExtensionFlag) {
      throw new Error(`${PPS_CONTEXT}: screen content coding extension is not supported`);
    }
    if (extension4bits !== 0) {
      throw new Error(`${PPS_CONTEXT}: unknown extension bits ${extension4bits} are not supported`);
    }
  }
  let chromaQpOffsetListEnabledFlag = false;
  if (rangeExtensionFlag) {
    if (transformSkipEnabledFlag) {
      reader.readUnsignedExpGolomb();
    }
    reader.skipBits(1);
    chromaQpOffsetListEnabledFlag = reader.readBit() === 1;
    if (chromaQpOffsetListEnabledFlag) {
      reader.readUnsignedExpGolomb();
      const chromaQpOffsetListLenMinus1 = reader.readUnsignedExpGolomb();
      if (chromaQpOffsetListLenMinus1 > 5) {
        throw new Error(
          `${PPS_CONTEXT}: chroma_qp_offset_list_len_minus1 ${chromaQpOffsetListLenMinus1} is outside the supported range 0..5`,
        );
      }
      for (let index = 0; index <= chromaQpOffsetListLenMinus1; index++) {
        reader.readSignedExpGolomb();
        reader.readSignedExpGolomb();
      }
    }
    reader.readUnsignedExpGolomb();
    reader.readUnsignedExpGolomb();
  }
  return {
    ppsId,
    spsId,
    dependentSliceSegmentsEnabledFlag,
    outputFlagPresentFlag,
    numExtraSliceHeaderBits,
    cabacInitPresentFlag,
    numRefIdxL0DefaultActiveMinus1,
    numRefIdxL1DefaultActiveMinus1,
    sliceChromaQpOffsetsPresentFlag,
    weightedPredFlag,
    weightedBipredFlag,
    tilesEnabledFlag,
    entropyCodingSyncEnabledFlag,
    loopFilterAcrossSlicesEnabledFlag,
    deblockingFilterOverrideEnabledFlag,
    deblockingFilterDisabledFlag,
    listsModificationPresentFlag,
    sliceSegmentHeaderExtensionPresentFlag,
    chromaQpOffsetListEnabledFlag,
  };
}

/**
 * hvcC から parameter set を読み込み、単一レイヤーの slice header 解析に使える状態にする
 *
 * VPS / SPS / PPS は hvcC に含まれるものを使う。サンプル内で parameter set が更新される
 * ストリームには対応しない。重複した ID や、参照先が欠けている parameter set は拒否する。
 */
function parseHevcParameterSets(description: Uint8Array): HevcParameterSets {
  const record = parseHevcDecoderConfigurationRecord(description);
  const vpsById = new Map<number, HevcVps>();
  const spsById = new Map<number, HevcSps>();
  const ppsById = new Map<number, HevcPps>();
  for (const array of record.nalUnitArrays) {
    for (const nalUnit of array.nalUnits) {
      const header = parseNalUnitHeader(nalUnit, DECODER_CONFIGURATION_CONTEXT);
      if (header.nuhLayerId !== 0) {
        throw new Error(
          `${DECODER_CONFIGURATION_CONTEXT}: nuh_layer_id ${header.nuhLayerId} is not supported; only single-layer HEVC is supported`,
        );
      }
      if (header.nalUnitType !== array.nalUnitType) {
        throw new Error(
          `${DECODER_CONFIGURATION_CONTEXT}: NAL unit type ${header.nalUnitType} does not match NAL unit array type ${array.nalUnitType}`,
        );
      }
      const payload = nalUnit.subarray(HEVC_NAL_UNIT_HEADER_LENGTH);
      if (header.nalUnitType === HEVC_NAL_UNIT_TYPE_VPS) {
        const vps = parseVpsNalUnit(payload);
        if (vpsById.has(vps.vpsId)) {
          throw new Error(
            `${DECODER_CONFIGURATION_CONTEXT}: duplicate VPS id ${vps.vpsId} in hvcC`,
          );
        }
        vpsById.set(vps.vpsId, vps);
      } else if (header.nalUnitType === HEVC_NAL_UNIT_TYPE_SPS) {
        const sps = parseSpsNalUnit(payload);
        if (spsById.has(sps.spsId)) {
          throw new Error(
            `${DECODER_CONFIGURATION_CONTEXT}: duplicate SPS id ${sps.spsId} in hvcC`,
          );
        }
        spsById.set(sps.spsId, sps);
      } else if (header.nalUnitType === HEVC_NAL_UNIT_TYPE_PPS) {
        const pps = parsePpsNalUnit(payload);
        if (ppsById.has(pps.ppsId)) {
          throw new Error(
            `${DECODER_CONFIGURATION_CONTEXT}: duplicate PPS id ${pps.ppsId} in hvcC`,
          );
        }
        ppsById.set(pps.ppsId, pps);
      }
    }
  }
  if (vpsById.size === 0) {
    throw new Error(`${DECODER_CONFIGURATION_CONTEXT}: no VPS NAL unit is present`);
  }
  if (spsById.size === 0) {
    throw new Error(`${DECODER_CONFIGURATION_CONTEXT}: no SPS NAL unit is present`);
  }
  if (ppsById.size === 0) {
    throw new Error(`${DECODER_CONFIGURATION_CONTEXT}: no PPS NAL unit is present`);
  }
  for (const sps of spsById.values()) {
    if (!vpsById.has(sps.vpsId)) {
      throw new Error(
        `${DECODER_CONFIGURATION_CONTEXT}: SPS ${sps.spsId} refers to VPS ${sps.vpsId}, which is not present`,
      );
    }
  }
  for (const pps of ppsById.values()) {
    if (!spsById.has(pps.spsId)) {
      throw new Error(
        `${DECODER_CONFIGURATION_CONTEXT}: PPS ${pps.ppsId} refers to SPS ${pps.spsId}, which is not present`,
      );
    }
  }
  return { lengthSize: record.lengthSize, spsById, ppsById };
}

/**
 * 非 IDR slice の参照画像情報 (POC、RPS、long-term 参照、temporal MVP) を読む
 */
function parseSliceReferenceInfo(reader: EbspBitReader, sps: HevcSps): HevcSliceReferenceInfo {
  reader.skipBits(sps.slicePicOrderCntLsbBits);
  const shortTermRefPicSetSpsFlag = reader.readBit() === 1;
  let shortTermRefPicSet: HevcShortTermRefPicSet;
  if (!shortTermRefPicSetSpsFlag) {
    shortTermRefPicSet = parseShortTermRefPicSet(
      reader,
      sps.shortTermRefPicSets.length,
      sps.shortTermRefPicSets.length,
      sps.shortTermRefPicSets,
      SLICE_HEADER_CONTEXT,
    );
  } else {
    const numShortTermRefPicSets = sps.shortTermRefPicSets.length;
    if (numShortTermRefPicSets === 0) {
      throw new Error(
        `${SLICE_HEADER_CONTEXT}: short_term_ref_pic_set_sps_flag is 1 but the SPS has no short-term reference picture set`,
      );
    }
    let shortTermRefPicSetIdx = 0;
    if (numShortTermRefPicSets > 1) {
      shortTermRefPicSetIdx = reader.readBits(ceilLog2(numShortTermRefPicSets));
      if (shortTermRefPicSetIdx >= numShortTermRefPicSets) {
        throw new Error(
          `${SLICE_HEADER_CONTEXT}: short_term_ref_pic_set_idx ${shortTermRefPicSetIdx} is outside the range 0..${numShortTermRefPicSets - 1}`,
        );
      }
    }
    const selectedSet = sps.shortTermRefPicSets[shortTermRefPicSetIdx];
    if (selectedSet === undefined) {
      throw new Error(
        `${SLICE_HEADER_CONTEXT}: short_term_ref_pic_set_idx ${shortTermRefPicSetIdx} is not defined in the SPS`,
      );
    }
    shortTermRefPicSet = selectedSet;
  }
  let usedByCurrPicLtCount = 0;
  if (sps.longTermRefPicsPresentFlag) {
    let numLongTermSps = 0;
    if (sps.numLongTermRefPicsSps > 0) {
      numLongTermSps = reader.readUnsignedExpGolomb();
      if (numLongTermSps > sps.numLongTermRefPicsSps) {
        throw new Error(
          `${SLICE_HEADER_CONTEXT}: num_long_term_sps ${numLongTermSps} exceeds num_long_term_ref_pics_sps ${sps.numLongTermRefPicsSps}`,
        );
      }
    }
    const numLongTermPics = reader.readUnsignedExpGolomb();
    if (numLongTermSps + numLongTermPics > HEVC_MAX_LONG_TERM_REF_PICS) {
      throw new Error(
        `${SLICE_HEADER_CONTEXT}: num_long_term_sps + num_long_term_pics ${numLongTermSps + numLongTermPics} exceeds ${HEVC_MAX_LONG_TERM_REF_PICS}`,
      );
    }
    for (let index = 0; index < numLongTermSps + numLongTermPics; index++) {
      if (index < numLongTermSps) {
        let ltIdxSps = 0;
        if (sps.numLongTermRefPicsSps > 1) {
          ltIdxSps = reader.readBits(ceilLog2(sps.numLongTermRefPicsSps));
          if (ltIdxSps >= sps.numLongTermRefPicsSps) {
            throw new Error(
              `${SLICE_HEADER_CONTEXT}: lt_idx_sps ${ltIdxSps} is outside the range 0..${sps.numLongTermRefPicsSps - 1}`,
            );
          }
        }
        if (sps.usedByCurrPicLtSpsFlags[ltIdxSps] === true) {
          usedByCurrPicLtCount++;
        }
      } else {
        reader.skipBits(sps.slicePicOrderCntLsbBits);
        if (reader.readBit() === 1) {
          usedByCurrPicLtCount++;
        }
      }
      if (reader.readBit() === 1) {
        reader.readUnsignedExpGolomb();
      }
    }
  }
  let sliceTemporalMvpEnabledFlag = false;
  if (sps.temporalMvpEnabledFlag) {
    sliceTemporalMvpEnabledFlag = reader.readBit() === 1;
  }
  return { shortTermRefPicSet, usedByCurrPicLtCount, sliceTemporalMvpEnabledFlag };
}

/**
 * pred_weight_table() の 1 つの参照リスト分を読み飛ばす (ITU-T H.265 §7.3.6.3)
 */
function skipPredictionWeightTablePart(
  reader: EbspBitReader,
  numRefIdxActiveMinus1: number,
  chromaArrayType: number,
): void {
  const lumaWeightFlags: boolean[] = [];
  for (let index = 0; index <= numRefIdxActiveMinus1; index++) {
    lumaWeightFlags.push(reader.readBit() === 1);
  }
  const chromaWeightFlags: boolean[] = [];
  if (chromaArrayType !== 0) {
    for (let index = 0; index <= numRefIdxActiveMinus1; index++) {
      chromaWeightFlags.push(reader.readBit() === 1);
    }
  }
  for (let index = 0; index <= numRefIdxActiveMinus1; index++) {
    if (lumaWeightFlags[index] === true) {
      reader.readSignedExpGolomb();
      reader.readSignedExpGolomb();
    }
    if (chromaWeightFlags[index] === true) {
      for (let component = 0; component < 2; component++) {
        reader.readSignedExpGolomb();
        reader.readSignedExpGolomb();
      }
    }
  }
}

/**
 * pred_weight_table() を読み飛ばす (ITU-T H.265 §7.3.6.3)
 *
 * 単一レイヤーで pps_curr_pic_ref_enabled_flag が 0 のため、参照リストの各要素に
 * luma_weight_flag / chroma_weight_flag が存在する。
 */
function skipPredictionWeightTable(
  reader: EbspBitReader,
  isBSlice: boolean,
  chromaArrayType: number,
  numRefIdxL0ActiveMinus1: number,
  numRefIdxL1ActiveMinus1: number,
): void {
  reader.readUnsignedExpGolomb();
  if (chromaArrayType !== 0) {
    reader.readSignedExpGolomb();
  }
  skipPredictionWeightTablePart(reader, numRefIdxL0ActiveMinus1, chromaArrayType);
  if (isBSlice) {
    skipPredictionWeightTablePart(reader, numRefIdxL1ActiveMinus1, chromaArrayType);
  }
}

/**
 * P / B slice の参照リストに関する header を読み飛ばす
 *
 * num_ref_idx_active_override_flag から five_minus_max_num_merge_cand までを読む。
 */
function skipInterSliceSegmentHeader(
  reader: EbspBitReader,
  sps: HevcSps,
  pps: HevcPps,
  sliceType: number,
  sliceTemporalMvpEnabledFlag: boolean,
  shortTermRefPicSet: HevcShortTermRefPicSet | undefined,
  usedByCurrPicLtCount: number,
): void {
  const isBSlice = sliceType === 0;
  let numRefIdxL0ActiveMinus1 = pps.numRefIdxL0DefaultActiveMinus1;
  let numRefIdxL1ActiveMinus1 = pps.numRefIdxL1DefaultActiveMinus1;
  const numRefIdxActiveOverrideFlag = reader.readBit() === 1;
  if (numRefIdxActiveOverrideFlag) {
    numRefIdxL0ActiveMinus1 = reader.readUnsignedExpGolomb();
    if (numRefIdxL0ActiveMinus1 > 14) {
      throw new Error(
        `${SLICE_HEADER_CONTEXT}: num_ref_idx_l0_active_minus1 ${numRefIdxL0ActiveMinus1} is outside the range 0..14`,
      );
    }
    if (isBSlice) {
      numRefIdxL1ActiveMinus1 = reader.readUnsignedExpGolomb();
      if (numRefIdxL1ActiveMinus1 > 14) {
        throw new Error(
          `${SLICE_HEADER_CONTEXT}: num_ref_idx_l1_active_minus1 ${numRefIdxL1ActiveMinus1} is outside the range 0..14`,
        );
      }
    }
  }
  let numPicTotalCurr = usedByCurrPicLtCount;
  if (shortTermRefPicSet !== undefined) {
    for (const used of shortTermRefPicSet.usedByCurrPicS0) {
      if (used) {
        numPicTotalCurr++;
      }
    }
    for (const used of shortTermRefPicSet.usedByCurrPicS1) {
      if (used) {
        numPicTotalCurr++;
      }
    }
  }
  if (pps.listsModificationPresentFlag && numPicTotalCurr > 1) {
    const listEntryBits = ceilLog2(numPicTotalCurr);
    if (reader.readBit() === 1) {
      for (let index = 0; index <= numRefIdxL0ActiveMinus1; index++) {
        const listEntry = reader.readBits(listEntryBits);
        if (listEntry >= numPicTotalCurr) {
          throw new Error(
            `${SLICE_HEADER_CONTEXT}: list_entry_l0[${index}] ${listEntry} is outside the range 0..${numPicTotalCurr - 1}`,
          );
        }
      }
    }
    if (isBSlice && reader.readBit() === 1) {
      for (let index = 0; index <= numRefIdxL1ActiveMinus1; index++) {
        const listEntry = reader.readBits(listEntryBits);
        if (listEntry >= numPicTotalCurr) {
          throw new Error(
            `${SLICE_HEADER_CONTEXT}: list_entry_l1[${index}] ${listEntry} is outside the range 0..${numPicTotalCurr - 1}`,
          );
        }
      }
    }
  }
  if (isBSlice) {
    reader.skipBits(1);
  }
  if (pps.cabacInitPresentFlag) {
    reader.skipBits(1);
  }
  if (sliceTemporalMvpEnabledFlag) {
    let collocatedFromL0Flag = true;
    if (isBSlice) {
      collocatedFromL0Flag = reader.readBit() === 1;
    }
    if (
      (collocatedFromL0Flag && numRefIdxL0ActiveMinus1 > 0) ||
      (!collocatedFromL0Flag && numRefIdxL1ActiveMinus1 > 0)
    ) {
      reader.readUnsignedExpGolomb();
    }
  }
  if ((pps.weightedPredFlag && sliceType === 1) || (pps.weightedBipredFlag && isBSlice)) {
    skipPredictionWeightTable(
      reader,
      isBSlice,
      sps.chromaArrayType,
      numRefIdxL0ActiveMinus1,
      numRefIdxL1ActiveMinus1,
    );
  }
  reader.readUnsignedExpGolomb();
  // screen content coding 拡張は拒否しているため motion_vector_resolution_control_idc は 0 で、
  // use_integer_mv_flag は存在しない
}

/**
 * 独立 slice segment の header を読み飛ばす
 */
function skipIndependentSliceSegmentHeader(
  reader: EbspBitReader,
  sps: HevcSps,
  pps: HevcPps,
  nalUnitType: number,
): void {
  reader.skipBits(pps.numExtraSliceHeaderBits);
  const sliceType = reader.readUnsignedExpGolomb();
  if (sliceType > 2) {
    throw new Error(
      `${SLICE_HEADER_CONTEXT}: slice_type ${sliceType} is not supported; expected 0, 1, or 2`,
    );
  }
  if (pps.outputFlagPresentFlag) {
    reader.skipBits(1);
  }
  if (sps.separateColourPlaneFlag) {
    reader.skipBits(2);
  }
  let shortTermRefPicSet: HevcShortTermRefPicSet | undefined;
  let usedByCurrPicLtCount = 0;
  let sliceTemporalMvpEnabledFlag = false;
  if (
    nalUnitType !== HEVC_NAL_UNIT_TYPE_IDR_W_RADL &&
    nalUnitType !== HEVC_NAL_UNIT_TYPE_IDR_N_LP
  ) {
    const referenceInfo = parseSliceReferenceInfo(reader, sps);
    shortTermRefPicSet = referenceInfo.shortTermRefPicSet;
    usedByCurrPicLtCount = referenceInfo.usedByCurrPicLtCount;
    sliceTemporalMvpEnabledFlag = referenceInfo.sliceTemporalMvpEnabledFlag;
  }
  let sliceSaoLumaFlag = false;
  let sliceSaoChromaFlag = false;
  if (sps.sampleAdaptiveOffsetEnabledFlag) {
    sliceSaoLumaFlag = reader.readBit() === 1;
    if (sps.chromaArrayType !== 0) {
      sliceSaoChromaFlag = reader.readBit() === 1;
    }
  }
  if (sliceType === 0 || sliceType === 1) {
    skipInterSliceSegmentHeader(
      reader,
      sps,
      pps,
      sliceType,
      sliceTemporalMvpEnabledFlag,
      shortTermRefPicSet,
      usedByCurrPicLtCount,
    );
  }
  reader.readSignedExpGolomb();
  if (pps.sliceChromaQpOffsetsPresentFlag) {
    reader.readSignedExpGolomb();
    reader.readSignedExpGolomb();
  }
  // PPS の screen content coding 拡張は拒否しているため slice_act_* は存在しない
  if (pps.chromaQpOffsetListEnabledFlag) {
    reader.skipBits(1);
  }
  let deblockingFilterOverrideFlag = false;
  if (pps.deblockingFilterOverrideEnabledFlag) {
    deblockingFilterOverrideFlag = reader.readBit() === 1;
  }
  let sliceDeblockingFilterDisabledFlag = pps.deblockingFilterDisabledFlag;
  if (deblockingFilterOverrideFlag) {
    sliceDeblockingFilterDisabledFlag = reader.readBit() === 1;
    if (!sliceDeblockingFilterDisabledFlag) {
      reader.readSignedExpGolomb();
      reader.readSignedExpGolomb();
    }
  }
  if (
    pps.loopFilterAcrossSlicesEnabledFlag &&
    (sliceSaoLumaFlag || sliceSaoChromaFlag || !sliceDeblockingFilterDisabledFlag)
  ) {
    reader.skipBits(1);
  }
}

/**
 * slice segment header のうち、dependent slice segment にも共通する末尾を読む
 *
 * entry point、slice_segment_header_extension、byte_alignment からなる。
 */
function skipSliceSegmentHeaderTail(reader: EbspBitReader, pps: HevcPps): void {
  if (pps.tilesEnabledFlag || pps.entropyCodingSyncEnabledFlag) {
    const numEntryPointOffsets = reader.readUnsignedExpGolomb();
    if (numEntryPointOffsets > 0) {
      const offsetLenMinus1 = reader.readUnsignedExpGolomb();
      if (offsetLenMinus1 > 31) {
        throw new Error(
          `${SLICE_HEADER_CONTEXT}: offset_len_minus1 ${offsetLenMinus1} is outside the supported range 0..31`,
        );
      }
      for (let index = 0; index < numEntryPointOffsets; index++) {
        reader.readBits(offsetLenMinus1 + 1);
      }
    }
  }
  if (pps.sliceSegmentHeaderExtensionPresentFlag) {
    const extensionLength = reader.readUnsignedExpGolomb();
    if (extensionLength > HEVC_MAX_SLICE_SEGMENT_HEADER_EXTENSION_LENGTH) {
      throw new Error(
        `${SLICE_HEADER_CONTEXT}: slice_segment_header_extension_length ${extensionLength} exceeds ${HEVC_MAX_SLICE_SEGMENT_HEADER_EXTENSION_LENGTH}`,
      );
    }
    reader.skipBits(extensionLength * 8);
  }
  reader.readByteAlignment();
}

/**
 * VCL NAL の slice segment header の長さを NAL unit payload の EBSP 上のバイト数で返す
 *
 * `nalPayload` は 2 バイトの NAL unit header を除いた残りである。slice segment header の
 * 解析は RBSP 上で行い、emulation prevention byte を含む元の EBSP 上の読み終わり位置を
 * そのまま返す。
 */
function parseSliceHeaderLength(
  nalPayload: Uint8Array,
  nalUnitType: number,
  spsById: ReadonlyMap<number, HevcSps>,
  ppsById: ReadonlyMap<number, HevcPps>,
): number {
  const reader = new EbspBitReader(nalPayload, SLICE_HEADER_CONTEXT);
  const firstSliceSegmentInPicFlag = reader.readBit() === 1;
  if (nalUnitType >= HEVC_IRAP_NAL_UNIT_TYPE_MIN && nalUnitType <= HEVC_IRAP_NAL_UNIT_TYPE_MAX) {
    reader.skipBits(1);
  }
  const ppsId = reader.readUnsignedExpGolomb();
  const pps = ppsById.get(ppsId);
  if (pps === undefined) {
    throw new Error(
      `${SLICE_HEADER_CONTEXT}: slice_pic_parameter_set_id ${ppsId} is not defined in the HEVC decoder configuration`,
    );
  }
  const sps = spsById.get(pps.spsId);
  if (sps === undefined) {
    throw new Error(
      `${SLICE_HEADER_CONTEXT}: PPS ${ppsId} refers to SPS ${pps.spsId}, which is not defined in the HEVC decoder configuration`,
    );
  }
  let dependentSliceSegmentFlag = false;
  if (!firstSliceSegmentInPicFlag) {
    if (pps.dependentSliceSegmentsEnabledFlag) {
      dependentSliceSegmentFlag = reader.readBit() === 1;
    }
    const addressBits = ceilLog2(sps.picSizeInCtbsY);
    const sliceSegmentAddress = reader.readBits(addressBits);
    if (sliceSegmentAddress >= sps.picSizeInCtbsY) {
      throw new Error(
        `${SLICE_HEADER_CONTEXT}: slice_segment_address ${sliceSegmentAddress} is outside the range 0..${sps.picSizeInCtbsY - 1}`,
      );
    }
  }
  if (!dependentSliceSegmentFlag) {
    skipIndependentSliceSegmentHeader(reader, sps, pps, nalUnitType);
  }
  skipSliceSegmentHeaderTail(reader, pps);
  return reader.rawByteOffset;
}

/**
 * sample の NAL unit が単一レイヤーの VCL NAL として解析できるか判定する
 *
 * VCL NAL のうち予約された NAL_unit_type (10..15、22..31) は slice segment header の構文が
 * 確定しないため fail-closed にする。
 */
function isSupportedVclNalUnitType(nalUnitType: number): boolean {
  if (nalUnitType <= 9) {
    return true;
  }
  return (
    nalUnitType >= HEVC_IRAP_NAL_UNIT_TYPE_MIN &&
    nalUnitType <= HEVC_SUPPORTED_VCL_NAL_UNIT_TYPE_MAX
  );
}

/**
 * H.265 / HEVC の sample から CENC の subsample 範囲を生成する mapper
 *
 * hvcC の description をコンストラクタで受け取り、VPS / SPS / PPS を解析して保持する。
 * `subsamples` は NAL unit を順に解析し、非 VCL NAL と NAL の長さフィールド、VCL NAL の
 * NAL unit header と slice segment header を clear、slice data を protected とする。
 * slice data の protected 範囲は 16 バイトの倍数に切り下げ、端数は次の clear にまとめる。
 * 連続する clear バイトは 1 つの clear 範囲にまとめ、`senc` の BytesOfClearData (16 bit)
 * と BytesOfProtectedData (32 bit) に収まるよう範囲を分割する。
 */
export class HevcSubsampleMapper implements CencSubsampleMapper {
  /** NAL unit の長さフィールドのバイト数 */
  private readonly lengthSize: number;
  /** hvcC から読み込んだ SPS */
  private readonly spsById: ReadonlyMap<number, HevcSps>;
  /** hvcC から読み込んだ PPS */
  private readonly ppsById: ReadonlyMap<number, HevcPps>;

  /**
   * hvcC を解析して mapper を作る
   *
   * @param config - hvcC (HEVCDecoderConfigurationRecord) の description を含む設定
   * @throws description が無い、hvcC が不正、または未対応の HEVC 機能を含む場合
   */
  constructor(config: CencSubsampleMapperConfig) {
    const description = config.description;
    if (description === undefined) {
      throw new Error(
        `${DECODER_CONFIGURATION_CONTEXT}: description is required for HEVC subsample mapping`,
      );
    }
    const parameterSets = parseHevcParameterSets(description);
    this.lengthSize = parameterSets.lengthSize;
    this.spsById = parameterSets.spsById;
    this.ppsById = parameterSets.ppsById;
  }

  /**
   * 1 sample の subsample 範囲を返す
   *
   * sample は hvcC の lengthSizeMinusOne に従う長さ前置の NAL unit 列である。sample 全体を
   * 隙間なく覆う clear / protected の組を返す。保護するバイトが無い sample では clear だけの
   * 範囲を返す。VCL NAL の protected 範囲は slice data の先頭から始め、長さを 16 バイトの
   * 倍数に切り下げる。切り下げた端数は次の clear にまとめる。空の sample は Error にする。
   *
   * @param sample - 符号化された 1 sample のバイト列
   * @throws NAL unit の長さが不正、空の sample、または slice segment header を解析できない場合
   */
  subsamples(sample: Uint8Array): readonly CencSubsample[] {
    if (sample.length === 0) {
      throw new Error("invalid HEVC sample: sample is empty");
    }
    const subsamples: CencSubsample[] = [];
    let pendingClearBytes = 0;
    const appendSubsample = (clearBytes: number, protectedBytes: number): void => {
      if (clearBytes === 0 && protectedBytes === 0) {
        return;
      }
      let remainingClearBytes = clearBytes;
      while (remainingClearBytes > MAX_CENC_CLEAR_BYTES) {
        subsamples.push({ clearBytes: MAX_CENC_CLEAR_BYTES, protectedBytes: 0 });
        remainingClearBytes -= MAX_CENC_CLEAR_BYTES;
      }
      let remainingProtectedBytes = protectedBytes;
      if (remainingProtectedBytes === 0) {
        subsamples.push({ clearBytes: remainingClearBytes, protectedBytes: 0 });
        return;
      }
      // protectedBytes は 16 バイトの倍数であり、分割上限も 16 バイトの倍数なので、
      // 分割後の各 protected 範囲も 16 バイトの倍数になる
      const firstProtectedBytes = Math.min(remainingProtectedBytes, MAX_CENC_PROTECTED_BYTES);
      subsamples.push({
        clearBytes: remainingClearBytes,
        protectedBytes: firstProtectedBytes,
      });
      remainingProtectedBytes -= firstProtectedBytes;
      while (remainingProtectedBytes > 0) {
        const protectedBytesChunk = Math.min(remainingProtectedBytes, MAX_CENC_PROTECTED_BYTES);
        subsamples.push({ clearBytes: 0, protectedBytes: protectedBytesChunk });
        remainingProtectedBytes -= protectedBytesChunk;
      }
    };
    const addRange = (clearBytes: number, protectedBytes: number): void => {
      pendingClearBytes += clearBytes;
      if (protectedBytes === 0) {
        return;
      }
      appendSubsample(pendingClearBytes, protectedBytes);
      pendingClearBytes = 0;
    };

    let offset = 0;
    while (offset < sample.length) {
      if (sample.length - offset < this.lengthSize) {
        throw new Error(
          `invalid HEVC sample: truncated NAL unit length field at offset ${offset}; ${sample.length - offset} bytes remain but ${this.lengthSize} bytes are required`,
        );
      }
      const nalUnitLength = readUintBigEndian(sample, offset, this.lengthSize);
      const nalUnitStart = offset + this.lengthSize;
      if (nalUnitLength < HEVC_NAL_UNIT_HEADER_LENGTH) {
        throw new Error(
          `invalid HEVC sample: NAL unit length ${nalUnitLength} at offset ${offset} is smaller than the 2-byte NAL unit header`,
        );
      }
      if (nalUnitLength > sample.length - nalUnitStart) {
        throw new Error(
          `invalid HEVC sample: NAL unit length ${nalUnitLength} at offset ${offset} exceeds the remaining ${sample.length - nalUnitStart} bytes`,
        );
      }
      const nalUnit = sample.subarray(nalUnitStart, nalUnitStart + nalUnitLength);
      offset = nalUnitStart + nalUnitLength;
      const header = parseNalUnitHeader(nalUnit, "invalid HEVC sample");
      if (header.nuhLayerId !== 0) {
        throw new Error(
          `invalid HEVC sample: nuh_layer_id ${header.nuhLayerId} is not supported; only single-layer HEVC is supported`,
        );
      }
      if (header.nalUnitType <= HEVC_VCL_NAL_UNIT_TYPE_MAX) {
        if (!isSupportedVclNalUnitType(header.nalUnitType)) {
          throw new Error(
            `invalid HEVC sample: reserved VCL NAL unit type ${header.nalUnitType} is not supported`,
          );
        }
        const sliceHeaderBytes = parseSliceHeaderLength(
          nalUnit.subarray(HEVC_NAL_UNIT_HEADER_LENGTH),
          header.nalUnitType,
          this.spsById,
          this.ppsById,
        );
        const clearPrefixBytes = this.lengthSize + HEVC_NAL_UNIT_HEADER_LENGTH + sliceHeaderBytes;
        const sliceDataBytes = nalUnitLength - HEVC_NAL_UNIT_HEADER_LENGTH - sliceHeaderBytes;
        const protectedBytes = sliceDataBytes - (sliceDataBytes % CENC_PROTECTED_ALIGNMENT_BYTES);
        const trailingClearBytes = sliceDataBytes - protectedBytes;
        addRange(clearPrefixBytes, protectedBytes);
        // 16 バイトに満たない端数は protected の後ろに続く clear として次の範囲へまとめる
        pendingClearBytes += trailingClearBytes;
      } else {
        addRange(this.lengthSize + nalUnitLength, 0);
      }
    }
    if (pendingClearBytes > 0) {
      appendSubsample(pendingClearBytes, 0);
    }
    return subsamples;
  }
}
