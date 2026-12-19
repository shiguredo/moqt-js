/**
 * AV1 の CENC (cenc scheme) subsample 範囲生成の単体テスト
 *
 * AV1 Codec ISO Media File Format Binding v1.3.0 §2.4 (AV1 Sample Format) と §4.1
 * (General Subsample Encryption constraints) に基づき、OBU header / obu_size /
 * sequence header / frame header が clear、decode_tile の末尾 16 バイト境界の範囲だけが
 * protected になることを検証する。
 *
 * 合成した OBU と frame header で、OBU_FRAME と OBU_TILE_GROUP、単一 tile と複数 tile、
 * 16 バイト未満の tile、OBU の切り詰め、未対応の構文を確認する。あわせて、実際の
 * WebCodecs AV1 encoder が出力した chunk を先頭から順に解析し、sample 間の状態保持と
 * in-band sequence header の扱いを固定する。
 */

import { test, assert } from "vite-plus/test";
import type { CencSubsample } from "../ctr";
import { Av1SubsampleMapper } from "./av1";

/** 合成する sample の tile の位置 (sample 先頭からのバイト位置) */
interface TilePlacement {
  readonly start: number;
  readonly size: number;
}

/** 合成した sample と、その中に置いた tile の位置 */
interface BuiltSample {
  readonly bytes: Uint8Array;
  readonly tiles: readonly TilePlacement[];
}

/** MSB 先頭のビット列を書き出す */
class BitWriter {
  private readonly bits: number[] = [];

  /** n ビットの符号なし整数を書き出す */
  writeBits(value: number, count: number): void {
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`invalid bit value: ${value}`);
    }
    if (!Number.isInteger(count) || count < 0 || count > 32) {
      throw new Error(`invalid bit count: ${count}`);
    }
    if (count > 0 && value >= 2 ** count) {
      throw new Error(`bit value ${value} does not fit in ${count} bits`);
    }
    for (let index = count - 1; index >= 0; index--) {
      this.bits.push(Math.floor(value / 2 ** index) % 2);
    }
  }

  /** 0 ビットでバイト境界へ揃える */
  alignToByte(): void {
    while (this.bits.length % 8 !== 0) {
      this.bits.push(0);
    }
  }

  /** trailing_one_bit と 0 ビットでバイト境界へ揃える */
  trailingBits(): void {
    this.bits.push(1);
    this.alignToByte();
  }

  /** 書き出したビット列をバイト列にする */
  toBytes(): Uint8Array {
    if (this.bits.length % 8 !== 0) {
      throw new Error(`bit writer is not byte aligned: ${this.bits.length} bits`);
    }
    const bytes = new Uint8Array(this.bits.length / 8);
    for (let byteIndex = 0; byteIndex < bytes.length; byteIndex++) {
      let value = 0;
      for (let bitIndex = 0; bitIndex < 8; bitIndex++) {
        value = value * 2 + (this.bits[byteIndex * 8 + bitIndex] ?? 0);
      }
      bytes[byteIndex] = value;
    }
    return bytes;
  }
}

/** 16 進文字列をバイト列へ変換する (WebCodecs の出力を固定するため) */
function decodeHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) {
    throw new Error(`hex string must have an even length: ${hex.length}`);
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) {
    const byte = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
    if (Number.isNaN(byte)) {
      throw new Error(`invalid hex string: ${hex}`);
    }
    bytes[index] = byte;
  }
  return bytes;
}

/** 複数のバイト列を連結する */
function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) {
    total += part.length;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

/** leb128 を符号化する */
function encodeLeb128(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`invalid leb128 value: ${value}`);
  }
  const bytes: number[] = [];
  let current = value;
  do {
    let byte = current % 128;
    current = Math.floor(current / 128);
    if (current > 0) {
      byte |= 0x80;
    }
    bytes.push(byte);
  } while (current > 0);
  return new Uint8Array(bytes);
}

/** le(n) を符号化する */
function encodeLe(value: number, byteCount: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`invalid le value: ${value}`);
  }
  const bytes = new Uint8Array(byteCount);
  let current = value;
  for (let index = 0; index < byteCount; index++) {
    bytes[index] = current % 256;
    current = Math.floor(current / 256);
  }
  if (current !== 0) {
    throw new Error(`le value ${value} does not fit in ${byteCount} bytes`);
  }
  return bytes;
}

/** OBU header と obu_size を付けた OBU を組み立てる */
function buildObu(
  type: number,
  payload: Uint8Array,
  options?: { readonly hasSizeField?: boolean; readonly temporalId?: number },
): Uint8Array {
  const hasSizeField = options?.hasSizeField ?? true;
  const temporalId = options?.temporalId ?? 0;
  const extensionFlag = temporalId !== 0;
  const headerByte = (type << 3) | (extensionFlag ? 0x04 : 0) | (hasSizeField ? 0x02 : 0);
  const parts: Uint8Array[] = [new Uint8Array([headerByte])];
  if (extensionFlag) {
    // temporal_id は 3 ビット、spatial_id は 0、reserved は 0 にする
    parts.push(new Uint8Array([temporalId << 5]));
  }
  if (hasSizeField) {
    parts.push(encodeLeb128(payload.length));
  }
  parts.push(payload);
  return concatBytes(...parts);
}

/** 空の payload を持つ OBU_TEMPORAL_DELIMITER を組み立てる */
function temporalDelimiterObu(): Uint8Array {
  return buildObu(2, new Uint8Array(0));
}

/**
 * テスト用の sequence header OBU を組み立てる
 *
 * 160x64 ではなく 160x96、64x64 superblock、Main profile、8 bit、4:2:0、order hint なし、
 * CDEF / loop restoration / film grain なしの構成にする。tile info は sbCols=3、sbRows=2 に
 * なるので、uniform tile spacing で 2 列 (tileColsLog2=1) と 2 行 (tileRowsLog2=1) まで扱える。
 */
function sequenceHeaderObu(): Uint8Array {
  const writer = new BitWriter();
  writer.writeBits(0, 3); // seq_profile = 0 (Main)
  writer.writeBits(0, 1); // still_picture = 0
  writer.writeBits(0, 1); // reduced_still_picture_header = 0
  writer.writeBits(0, 1); // timing_info_present_flag = 0
  writer.writeBits(0, 1); // initial_display_delay_present_flag = 0
  writer.writeBits(0, 5); // operating_points_cnt_minus_1 = 0
  writer.writeBits(0, 12); // operating_point_idc[0] = 0
  writer.writeBits(4, 5); // seq_level_idx[0] = 4
  writer.writeBits(7, 4); // frame_width_bits_minus_1 = 7 (8 bit)
  writer.writeBits(6, 4); // frame_height_bits_minus_1 = 6 (7 bit)
  writer.writeBits(159, 8); // max_frame_width_minus_1 = 159 (160 画素)
  writer.writeBits(95, 7); // max_frame_height_minus_1 = 95 (96 画素)
  writer.writeBits(0, 1); // frame_id_numbers_present_flag = 0
  writer.writeBits(0, 1); // use_128x128_superblock = 0
  writer.writeBits(0, 1); // enable_filter_intra = 0
  writer.writeBits(0, 1); // enable_intra_edge_filter = 0
  writer.writeBits(0, 1); // enable_interintra_compound = 0
  writer.writeBits(0, 1); // enable_masked_compound = 0
  writer.writeBits(0, 1); // enable_warped_motion = 0
  writer.writeBits(0, 1); // enable_dual_filter = 0
  writer.writeBits(0, 1); // enable_order_hint = 0
  writer.writeBits(1, 1); // seq_choose_screen_content_tools = 1
  writer.writeBits(1, 1); // seq_choose_integer_mv = 1
  writer.writeBits(0, 1); // enable_superres = 0
  writer.writeBits(0, 1); // enable_cdef = 0
  writer.writeBits(0, 1); // enable_restoration = 0
  writer.writeBits(0, 1); // color_config.high_bitdepth = 0
  writer.writeBits(0, 1); // color_config.mono_chrome = 0
  writer.writeBits(0, 1); // color_config.color_description_present_flag = 0
  writer.writeBits(0, 1); // color_config.color_range = 0
  writer.writeBits(0, 2); // color_config.chroma_sample_position = 0
  writer.writeBits(0, 1); // color_config.separate_uv_delta_q = 0
  writer.writeBits(0, 1); // film_grain_params_present = 0
  writer.trailingBits();
  return buildObu(1, writer.toBytes());
}

/** ns(n) の値を書き出す (§4.10.7) */
function writeNs(writer: BitWriter, value: number, count: number): void {
  if (!Number.isInteger(count) || count < 1 || value < 0 || value >= count) {
    throw new Error(`invalid ns(${count}) value: ${value}`);
  }
  const width = Math.floor(Math.log2(count)) + 1;
  const threshold = 2 ** width - count;
  if (value < threshold) {
    writer.writeBits(value, width - 1);
    return;
  }
  const total = value + threshold;
  writer.writeBits(Math.floor(total / 2), width - 1);
  writer.writeBits(total % 2, 1);
}

/**
 * 160x96 の sample に対する tile_info() を書き出す
 *
 * nonUniformTileSpacing が false の場合は uniform_tile_spacing_flag=1 で、tileColsLog2 と
 * tileRowsLog2 から列数と行数を決める。true の場合は uniform_tile_spacing_flag=0 の
 * 検証用に固定の 2x2 layout (列幅 2 SB と 1 SB、行高 1 SB と 1 SB) を書く。
 */
function writeTileInfo(
  writer: BitWriter,
  tileColsLog2: number,
  tileRowsLog2: number,
  nonUniformTileSpacing = false,
): void {
  if (tileColsLog2 < 0 || tileColsLog2 > 1 || tileRowsLog2 < 0 || tileRowsLog2 > 1) {
    throw new Error(
      `unsupported test tile layout: columns log2 ${tileColsLog2}, rows log2 ${tileRowsLog2}`,
    );
  }
  if (nonUniformTileSpacing) {
    if (tileColsLog2 !== 1 || tileRowsLog2 !== 1) {
      throw new Error(
        `non-uniform test layout requires 2x2 tiles, got ${tileColsLog2} and ${tileRowsLog2}`,
      );
    }
    writer.writeBits(0, 1); // uniform_tile_spacing_flag = 0
    // 列は 2 SB と 1 SB の幅にする。1 列目は readNs(min(3, 64)) = readNs(3)、
    // 2 列目は readNs(min(1, 64)) = readNs(1) で、和が sbCols=3 になる
    writeNs(writer, 1, 3);
    writeNs(writer, 0, 1);
    // 行は 1 SB と 1 SB の高さにする。minLog2Tiles=0 なので maxTileHeightSb=3 になり、
    // 1 行目は readNs(min(2, 3)) = readNs(2)、2 行目は readNs(min(1, 3)) = readNs(1) になる
    writeNs(writer, 0, 2);
    writeNs(writer, 0, 1);
    // TileCols=2、TileRows=2 なので TileColsLog2=1、TileRowsLog2=1 になる
    writer.writeBits(0, 2); // context_update_tile_id
    writer.writeBits(0, 2); // tile_size_bytes_minus_1 = 0 (1 バイト)
    return;
  }
  writer.writeBits(1, 1); // uniform_tile_spacing_flag = 1
  // sbCols=3 では minLog2TileCols=0、maxLog2TileCols=2 になる
  let currentColsLog2 = 0;
  while (currentColsLog2 < 2) {
    if (currentColsLog2 < tileColsLog2) {
      writer.writeBits(1, 1); // increment_tile_cols_log2 = 1
      currentColsLog2++;
    } else {
      writer.writeBits(0, 1); // increment_tile_cols_log2 = 0
      break;
    }
  }
  // sbRows=2 では minLog2TileRows=0、maxLog2TileRows=1 になる
  let currentRowsLog2 = 0;
  while (currentRowsLog2 < 1) {
    if (currentRowsLog2 < tileRowsLog2) {
      writer.writeBits(1, 1); // increment_tile_rows_log2 = 1
      currentRowsLog2++;
    } else {
      writer.writeBits(0, 1); // increment_tile_rows_log2 = 0
      break;
    }
  }
  if (tileColsLog2 > 0 || tileRowsLog2 > 0) {
    writer.writeBits(0, tileColsLog2 + tileRowsLog2); // context_update_tile_id
    writer.writeBits(0, 2); // tile_size_bytes_minus_1 = 0 (1 バイト)
  }
}

/**
 * 量子化以降の frame header を書き出す
 *
 * base_q_idx=0、segmentation なし、CodedLossless=1 にして、loop filter / CDEF / loop
 * restoration / TX mode のフィールドは存在しない状態にする。global motion は inter frame で
 * 全参照を IDENTITY にする。
 */
function writeLosslessFrameHeaderTail(writer: BitWriter, frameIsIntra: boolean): void {
  writer.writeBits(0, 8); // quantization_params.base_q_idx = 0
  writer.writeBits(0, 1); // DeltaQYDc.delta_coded = 0
  writer.writeBits(0, 1); // DeltaQUDc.delta_coded = 0
  writer.writeBits(0, 1); // DeltaQUAc.delta_coded = 0
  writer.writeBits(0, 1); // using_qmatrix = 0
  writer.writeBits(0, 1); // segmentation_enabled = 0
  // base_q_idx=0 なので delta_q_present は存在せず、delta_lf も存在しない
  // CodedLossless=1 なので loop_filter_params / cdef_params / lr_params / read_tx_mode は
  // 存在しない
  if (!frameIsIntra) {
    writer.writeBits(0, 1); // reference_select = 0
  }
  // reference_select=0 なので skip_mode_present は存在しない
  // enable_warped_motion=0 なので allow_warped_motion は存在しない
  writer.writeBits(0, 1); // reduced_tx_set = 0
  if (!frameIsIntra) {
    for (let ref = 0; ref < 7; ref++) {
      writer.writeBits(0, 1); // global_motion.is_global = 0
    }
  }
  // film_grain_params_present=0 なので film_grain_params は存在しない
}

/** key frame の frame header を書き出す */
function writeKeyFrameHeader(
  writer: BitWriter,
  tileColsLog2: number,
  tileRowsLog2: number,
  nonUniformTileSpacing = false,
): void {
  writer.writeBits(0, 1); // show_existing_frame = 0
  writer.writeBits(0, 2); // frame_type = KEY_FRAME
  writer.writeBits(1, 1); // show_frame = 1
  // frame_type=KEY_FRAME かつ show_frame=1 なので error_resilient_mode は 1 (ビットなし)
  writer.writeBits(0, 1); // disable_cdf_update = 0
  writer.writeBits(0, 1); // allow_screen_content_tools = 0
  // allow_screen_content_tools=0 なので force_integer_mv はビットなし
  // frame_id_numbers_present_flag=0 なので current_frame_id はビットなし
  writer.writeBits(0, 1); // frame_size_override_flag = 0
  // OrderHintBits=0 なので order_hint はビットなし
  // FrameIsIntra なので primary_ref_frame はビットなし (PRIMARY_REF_NONE)
  // decoder_model_info_present_flag=0 なので buffer_removal_time はビットなし
  // KEY_FRAME かつ show_frame=1 なので refresh_frame_flags はビットなし (ALL_FRAMES)
  // FrameIsIntra なので ref_order_hint はビットなし
  // frame_size(override=0) は最大の 160x96 を使う。enable_superres=0 なのでビットなし
  writer.writeBits(0, 1); // render_and_frame_size_different = 0
  // allow_screen_content_tools=0 なので allow_intrabc はビットなし
  writer.writeBits(0, 1); // disable_frame_end_update_cdf = 0
  writeTileInfo(writer, tileColsLog2, tileRowsLog2, nonUniformTileSpacing);
  writeLosslessFrameHeaderTail(writer, true);
}

/** inter frame の frame header を書き出す */
function writeInterFrameHeader(
  writer: BitWriter,
  tileColsLog2: number,
  tileRowsLog2: number,
  useFrameSizeWithRefs: boolean,
  nonUniformTileSpacing = false,
): void {
  writer.writeBits(0, 1); // show_existing_frame = 0
  writer.writeBits(1, 2); // frame_type = INTER_FRAME
  writer.writeBits(1, 1); // show_frame = 1
  writer.writeBits(0, 1); // error_resilient_mode = 0
  writer.writeBits(0, 1); // disable_cdf_update = 0
  writer.writeBits(0, 1); // allow_screen_content_tools = 0
  writer.writeBits(useFrameSizeWithRefs ? 1 : 0, 1); // frame_size_override_flag
  // OrderHintBits=0 なので order_hint はビットなし
  writer.writeBits(7, 3); // primary_ref_frame = PRIMARY_REF_NONE
  // decoder_model_info_present_flag=0 なので buffer_removal_time はビットなし
  writer.writeBits(0x01, 8); // refresh_frame_flags = 0x01 (slot 0 だけ更新)
  // error_resilient_mode=0 なので ref_order_hint はビットなし
  // enable_order_hint=0 なので frame_refs_short_signaling はビットなし
  for (let ref = 0; ref < 7; ref++) {
    writer.writeBits(0, 3); // ref_frame_idx[ref] = 0
  }
  if (useFrameSizeWithRefs) {
    writer.writeBits(1, 1); // found_ref[0] = 1 (slot 0 の寸法を引き継ぐ)
    // enable_superres=0 なので use_superres はビットなし
  } else {
    // frame_size(override=0) は最大の 160x96 を使う。enable_superres=0 なのでビットなし
    writer.writeBits(0, 1); // render_and_frame_size_different = 0
  }
  // allow_screen_content_tools=0 なので force_integer_mv は 0 になり、allow_high_precision_mv を読む
  writer.writeBits(0, 1); // allow_high_precision_mv = 0
  writer.writeBits(1, 1); // is_filter_switchable = 1
  writer.writeBits(0, 1); // is_motion_mode_switchable = 0
  // enable_ref_frame_mvs=0 なので use_ref_frame_mvs はビットなし
  writer.writeBits(0, 1); // disable_frame_end_update_cdf = 0
  writeTileInfo(writer, tileColsLog2, tileRowsLog2, nonUniformTileSpacing);
  writeLosslessFrameHeaderTail(writer, false);
}

/** tile のダミーデータを作る */
function createTileData(size: number, seed: number): Uint8Array {
  const data = new Uint8Array(size);
  for (let index = 0; index < size; index++) {
    data[index] = (seed + index * 7) & 0xff;
  }
  return data;
}

/**
 * tile group の tile 列を組み立てる
 *
 * 最後の tile 以外には tile_size_minus_1 のサイズフィールドを置き、最後の tile は残りの
 * バイトをすべて使う。
 */
function buildTileData(
  tileSizes: readonly number[],
  tileSizeBytes: number,
): { readonly bytes: Uint8Array; readonly offsets: readonly number[] } {
  if (tileSizes.length === 0) {
    throw new Error("tile group must contain at least one tile");
  }
  const parts: Uint8Array[] = [];
  const offsets: number[] = [];
  let offset = 0;
  for (let index = 0; index < tileSizes.length; index++) {
    const size = tileSizes[index];
    if (size === undefined || size <= 0) {
      throw new Error(`invalid test tile size at index ${index}: ${String(size)}`);
    }
    if (index < tileSizes.length - 1) {
      const sizeField = encodeLe(size - 1, tileSizeBytes);
      parts.push(sizeField);
      offset += sizeField.length;
    }
    offsets.push(offset);
    const data = createTileData(size, index + 1);
    parts.push(data);
    offset += data.length;
  }
  return { bytes: concatBytes(...parts), offsets };
}

/** tile group のヘッダを書き出す */
function writeTileGroupHeader(
  writer: BitWriter,
  tileColsLog2: number,
  tileRowsLog2: number,
  numTiles: number,
  insideFrameObu: boolean,
  tileGroupStart: number,
  tileGroupEnd: number,
): void {
  if (numTiles > 1) {
    if (insideFrameObu) {
      writer.writeBits(0, 1); // OBU_FRAME では tile_start_and_end_present_flag は 0 固定
    } else if (tileGroupStart === 0 && tileGroupEnd === numTiles - 1) {
      writer.writeBits(0, 1); // 全 tile を含むので tg_start / tg_end は送らない
    } else {
      writer.writeBits(1, 1); // tile_start_and_end_present_flag = 1
      const tileBits = tileColsLog2 + tileRowsLog2;
      writer.writeBits(tileGroupStart, tileBits);
      writer.writeBits(tileGroupEnd, tileBits);
    }
  }
  writer.alignToByte();
}

/** OBU_FRAME を組み立てる */
function buildFrameObu(
  frameType: "key" | "inter",
  tileColsLog2: number,
  tileRowsLog2: number,
  tileSizes: readonly number[],
  useFrameSizeWithRefs: boolean,
  options?: {
    readonly nonUniformTileSpacing?: boolean;
    readonly hasSizeField?: boolean;
  },
): { readonly bytes: Uint8Array; readonly tiles: readonly TilePlacement[] } {
  const numTiles = (1 << tileColsLog2) * (1 << tileRowsLog2);
  if (tileSizes.length !== numTiles) {
    throw new Error(`tile count ${tileSizes.length} does not match layout ${numTiles}`);
  }
  const headerWriter = new BitWriter();
  const nonUniformTileSpacing = options?.nonUniformTileSpacing ?? false;
  if (frameType === "key") {
    writeKeyFrameHeader(headerWriter, tileColsLog2, tileRowsLog2, nonUniformTileSpacing);
  } else {
    writeInterFrameHeader(
      headerWriter,
      tileColsLog2,
      tileRowsLog2,
      useFrameSizeWithRefs,
      nonUniformTileSpacing,
    );
  }
  headerWriter.alignToByte();
  const headerBytes = headerWriter.toBytes();
  const tileGroupHeaderWriter = new BitWriter();
  writeTileGroupHeader(
    tileGroupHeaderWriter,
    tileColsLog2,
    tileRowsLog2,
    numTiles,
    true,
    0,
    numTiles - 1,
  );
  const tileGroupHeaderBytes = tileGroupHeaderWriter.toBytes();
  const tileData = buildTileData(tileSizes, 1);
  const payload = concatBytes(headerBytes, tileGroupHeaderBytes, tileData.bytes);
  const bytes = buildObu(6, payload, { hasSizeField: options?.hasSizeField ?? true });
  const overhead = bytes.length - payload.length;
  const tiles = tileData.offsets.map((offset, index) => ({
    start: overhead + headerBytes.length + tileGroupHeaderBytes.length + offset,
    size: tileSizes[index] ?? 0,
  }));
  return { bytes, tiles };
}

/** key frame の frame header OBU の payload を組み立てる */
function buildKeyFrameHeaderPayload(
  tileColsLog2: number,
  tileRowsLog2: number,
  nonUniformTileSpacing = false,
): Uint8Array {
  const writer = new BitWriter();
  writeKeyFrameHeader(writer, tileColsLog2, tileRowsLog2, nonUniformTileSpacing);
  writer.trailingBits();
  return writer.toBytes();
}

/** OBU_FRAME_HEADER を組み立てる */
function buildFrameHeaderObu(
  tileColsLog2: number,
  tileRowsLog2: number,
  nonUniformTileSpacing = false,
): Uint8Array {
  return buildObu(3, buildKeyFrameHeaderPayload(tileColsLog2, tileRowsLog2, nonUniformTileSpacing));
}

/** OBU_TILE_GROUP を組み立てる */
function buildTileGroupObu(
  tileColsLog2: number,
  tileRowsLog2: number,
  tileSizes: readonly number[],
  tileGroupStart: number,
  tileGroupEnd: number,
): { readonly bytes: Uint8Array; readonly tiles: readonly TilePlacement[] } {
  const numTiles = (1 << tileColsLog2) * (1 << tileRowsLog2);
  const expectedCount = tileGroupEnd - tileGroupStart + 1;
  if (tileSizes.length !== expectedCount) {
    throw new Error(
      `tile count ${tileSizes.length} does not match range ${tileGroupStart}-${tileGroupEnd}`,
    );
  }
  if (tileGroupStart < 0 || tileGroupEnd >= numTiles) {
    throw new Error(`invalid tile group range ${tileGroupStart}-${tileGroupEnd}`);
  }
  const headerWriter = new BitWriter();
  writeTileGroupHeader(
    headerWriter,
    tileColsLog2,
    tileRowsLog2,
    numTiles,
    false,
    tileGroupStart,
    tileGroupEnd,
  );
  const headerBytes = headerWriter.toBytes();
  const tileData = buildTileData(tileSizes, 1);
  const payload = concatBytes(headerBytes, tileData.bytes);
  const bytes = buildObu(4, payload);
  const overhead = bytes.length - payload.length;
  const tiles = tileData.offsets.map((offset, index) => ({
    start: overhead + headerBytes.length + offset,
    size: tileSizes[index] ?? 0,
  }));
  return { bytes, tiles };
}

/** key frame を OBU_FRAME で運ぶ sample を組み立てる */
function buildKeyFrameObuSample(options: {
  readonly tileColsLog2: number;
  readonly tileRowsLog2: number;
  readonly tileSizes: readonly number[];
  readonly includeTemporalDelimiter?: boolean;
  readonly includeSequenceHeader?: boolean;
  readonly nonUniformTileSpacing?: boolean;
  readonly hasSizeField?: boolean;
}): BuiltSample {
  const parts: Uint8Array[] = [];
  let offset = 0;
  const tiles: TilePlacement[] = [];
  if (options.includeTemporalDelimiter ?? true) {
    const temporalDelimiter = temporalDelimiterObu();
    parts.push(temporalDelimiter);
    offset += temporalDelimiter.length;
  }
  if (options.includeSequenceHeader ?? true) {
    const sequenceHeader = sequenceHeaderObu();
    parts.push(sequenceHeader);
    offset += sequenceHeader.length;
  }
  const frame = buildFrameObu(
    "key",
    options.tileColsLog2,
    options.tileRowsLog2,
    options.tileSizes,
    false,
    {
      nonUniformTileSpacing: options.nonUniformTileSpacing ?? false,
      hasSizeField: options.hasSizeField ?? true,
    },
  );
  const frameStart = offset;
  parts.push(frame.bytes);
  for (const tile of frame.tiles) {
    tiles.push({ start: frameStart + tile.start, size: tile.size });
  }
  return { bytes: concatBytes(...parts), tiles };
}

/** inter frame を OBU_FRAME で運ぶ sample を組み立てる (in-band sequence header なし) */
function buildInterFrameObuSample(options: {
  readonly tileColsLog2: number;
  readonly tileRowsLog2: number;
  readonly tileSizes: readonly number[];
  readonly useFrameSizeWithRefs?: boolean;
  readonly nonUniformTileSpacing?: boolean;
}): BuiltSample {
  const temporalDelimiter = temporalDelimiterObu();
  const frame = buildFrameObu(
    "inter",
    options.tileColsLog2,
    options.tileRowsLog2,
    options.tileSizes,
    options.useFrameSizeWithRefs ?? false,
    { nonUniformTileSpacing: options.nonUniformTileSpacing ?? false },
  );
  const tiles = frame.tiles.map((tile) => ({
    start: temporalDelimiter.length + tile.start,
    size: tile.size,
  }));
  return { bytes: concatBytes(temporalDelimiter, frame.bytes), tiles };
}

/** key frame を OBU_FRAME_HEADER と複数の OBU_TILE_GROUP で運ぶ sample を組み立てる */
function buildKeyFrameTileGroupSample(
  tileColsLog2: number,
  tileRowsLog2: number,
  groups: readonly {
    readonly tileGroupStart: number;
    readonly tileGroupEnd: number;
    readonly tileSizes: readonly number[];
  }[],
): BuiltSample {
  const parts: Uint8Array[] = [];
  let offset = 0;
  const tiles: TilePlacement[] = [];
  const temporalDelimiter = temporalDelimiterObu();
  parts.push(temporalDelimiter);
  offset += temporalDelimiter.length;
  const sequenceHeader = sequenceHeaderObu();
  parts.push(sequenceHeader);
  offset += sequenceHeader.length;
  const frameHeader = buildFrameHeaderObu(tileColsLog2, tileRowsLog2);
  parts.push(frameHeader);
  offset += frameHeader.length;
  for (const group of groups) {
    const tileGroup = buildTileGroupObu(
      tileColsLog2,
      tileRowsLog2,
      group.tileSizes,
      group.tileGroupStart,
      group.tileGroupEnd,
    );
    const groupStart = offset;
    parts.push(tileGroup.bytes);
    for (const tile of tileGroup.tiles) {
      tiles.push({ start: groupStart + tile.start, size: tile.size });
    }
    offset += tileGroup.bytes.length;
  }
  return { bytes: concatBytes(...parts), tiles };
}

/**
 * tile の位置から期待される subsample を組み立てる
 *
 * cenc では decode_tile の末尾に揃えた 16 バイトの倍数だけを protected にし、その手前の
 * 端数と 16 バイト未満の tile は clear にする。protected 範囲の間の clear は次の
 * subsample の clearBytes にまとめ、最後に残る clear は protectedBytes=0 の subsample に
 * する。
 */
function expectedSubsamples(
  sampleLength: number,
  tiles: readonly TilePlacement[],
): CencSubsample[] {
  const subsamples: CencSubsample[] = [];
  let cursor = 0;
  for (const tile of tiles) {
    const protectedBytes = Math.floor(tile.size / 16) * 16;
    if (protectedBytes === 0) {
      continue;
    }
    const protectedStart = tile.start + tile.size - protectedBytes;
    subsamples.push({
      clearBytes: protectedStart - cursor,
      protectedBytes,
    });
    cursor = tile.start + tile.size;
  }
  if (subsamples.length === 0) {
    return [{ clearBytes: sampleLength, protectedBytes: 0 }];
  }
  if (cursor < sampleLength) {
    subsamples.push({ clearBytes: sampleLength - cursor, protectedBytes: 0 });
  }
  return subsamples;
}

/** subsample が sample 全体を隙間なく覆うことを確認する */
function assertCoversSample(subsamples: readonly CencSubsample[], sample: Uint8Array): void {
  let total = 0;
  for (const [index, subsample] of subsamples.entries()) {
    assert.isTrue(
      Number.isInteger(subsample.clearBytes) && subsample.clearBytes >= 0,
      `subsample ${index} の clearBytes が非負の整数であること`,
    );
    assert.isTrue(
      Number.isInteger(subsample.protectedBytes) && subsample.protectedBytes >= 0,
      `subsample ${index} の protectedBytes が非負の整数であること`,
    );
    assert.isTrue(
      subsample.protectedBytes % 16 === 0,
      `subsample ${index} の protectedBytes が 16 の倍数であること`,
    );
    total += subsample.clearBytes + subsample.protectedBytes;
  }
  assert.equal(total, sample.length, "subsample の合計が sample 長と一致すること");
}

/**
 * Chromium の WebCodecs AV1 エンコーダーが出力した keyframe の chunk
 *
 * Chromium 160 の VideoEncoder を av01.0.04M.08、64x64、200 kbps、30 fps で設定し、
 * 単純なカラーパターンの 4 フレームをエンコードしたときの先頭 chunk (key) である。
 * in-band の sequence header を含み、OBU_FRAME 1 つで tile を運ぶ。
 */
const WEBCODECS_KEY_HEX =
  "12000a0c00000002afff803440434061329c02104a00082082100020dd2c2af2cc2949d4d9f053b714704255d6b619397cbbf3ad7ad8c8e19297d7e2f166a700fb52dcd1c9bf83c0def5d4522abfb5c6598ef012b8cff801dc046bded002a78b4e16fd42127246b26526198ed11eaff245f7c11713d0bdebf924d3fc8b592bacbda81ac5ec554f627a1eb74e373f291ac8a01bea7558adac79f8f5130bcce0e31d01a1deae01001f239c11b50edaff72f8ccaf8acf088b8a8eee8290f444abcba4feaf5300aa81c697df0d0b099989dd8de506c2c8d16a8c78fe18c5d1098968417f1f985f46d8d1a0953b50d4ccf66fa2168208bff711496124a0ae758576e53f0a81a4c2cde22e33b63c3923a4100bef40f50ce9869f720a7b38fe0cfb7f3bde3f6755c3bb164e429ab9634fe33c";

/** Chromium の WebCodecs AV1 エンコーダーが出力した 1 つ目の delta frame の chunk */
const WEBCODECS_DELTA_1_HEX =
  "120032ab0130c040fdf865943c0200010000000000000010410409040200b1a7fd4131f0ec438d87d7066d912c95b1c86023637259dc31a5df5a11db93820ddf5d68c70cb0a2d27c1eb1f8b6bc5fc9a5285d7f1fca22c9182973ae289ce95c0e705dba155d51746c32cde4dbcfdd8013197dd0c1d5584f5a32bc954f30d35533e458ae0c9efbba24219dbcb51fcb0cc39b1a41d25a9fb257388de364f82dfafab11c8a8a030ed5c6961f2f5538ae2960";

/** Chromium の WebCodecs AV1 エンコーダーが出力した 2 つ目の delta frame の chunk */
const WEBCODECS_DELTA_2_HEX =
  "120032b2013000857df865cc3403e501f280000000000012492489040200b1dc03d75c0b33f8400d69d4d895f9e15b2d5cb989791510ab5c214bedfc3af8a57a3aeb87663d20805f96f52494d9474950489e72cb390edbf869a00c6f68df52bd1464c5c1991aa28805c93f2affe5a4466fddeab0609f13d269ff26f941148ae3ec9889039a6ac8f9796780f7074b4d870fd40623ec2c049650d504ca1ddb1bc74b8c4eb276fbc81c99534be83338394aa182d052577040";

/** Chromium の WebCodecs AV1 エンコーダーが出力した 3 つ目の delta frame の chunk */
const WEBCODECS_DELTA_3_HEX =
  "1200326d300109fdf865c03c03e401f200000000000012492489040200ae9794fb79b63fd7f83df2c095c7370a3109843e8287608c2caa387c2316f64aa5c332dcd36fd0c1d4d2e64c5845e86b2746f6c6c6baf46ecb2e0e37101ebe78efd4f1dcd8d4bf944b28db3b146448f13f65132b";

test("Av1SubsampleMapper: OBU_FRAME の単一 tile は decode_tile の末尾の 16 バイト境界を protected にする", () => {
  const sample = buildKeyFrameObuSample({
    tileColsLog2: 0,
    tileRowsLog2: 0,
    tileSizes: [40],
  });
  const mapper = new Av1SubsampleMapper();
  const subsamples = mapper.subsamples(sample.bytes);
  assertCoversSample(subsamples, sample.bytes);
  assert.deepEqual(subsamples, expectedSubsamples(sample.bytes.length, sample.tiles));
  // 40 バイトの tile は先頭 8 バイトが clear、末尾 32 バイトが protected になる
  assert.equal(subsamples.length, 1, "単一 tile なので subsample は 1 つであること");
  assert.equal(subsamples[0]?.protectedBytes, 32, "protected が末尾 32 バイトであること");
  assert.equal(
    subsamples[0]?.clearBytes,
    sample.bytes.length - 32,
    "protected より前のすべてのバイトが clear であること",
  );
});

test("Av1SubsampleMapper: OBU_FRAME の複数 tile は tile ごとに subsample を作る", () => {
  const sample = buildKeyFrameObuSample({
    tileColsLog2: 1,
    tileRowsLog2: 1,
    tileSizes: [16, 17, 31, 48],
  });
  const mapper = new Av1SubsampleMapper();
  const subsamples = mapper.subsamples(sample.bytes);
  assertCoversSample(subsamples, sample.bytes);
  assert.deepEqual(subsamples, expectedSubsamples(sample.bytes.length, sample.tiles));
  assert.equal(subsamples.length, 4, "4 tile それぞれに subsample ができること");
  assert.deepEqual(
    subsamples.map((subsample) => subsample.protectedBytes),
    [16, 16, 16, 48],
    "tile の末尾 16 バイト倍数が tile ごとに protected になること",
  );
  // tile 0 の protected の直後から tile 1 の protected までには、tile 1 のサイズフィールド
  // 1 バイトと tile 1 の clear な先頭 1 バイトがある
  assert.equal(
    subsamples[1]?.clearBytes,
    2,
    "tile 1 の前の clear がサイズフィールドと端数であること",
  );
  // tile 2 のサイズフィールド 1 バイトと tile 2 の clear な先頭 15 バイトがある
  assert.equal(
    subsamples[2]?.clearBytes,
    16,
    "tile 2 の前の clear がサイズフィールドと端数であること",
  );
  // tile 3 は最後の tile なのでサイズフィールドを持たず、先頭も 16 バイト境界なので clear は 0
  assert.equal(subsamples[3]?.clearBytes, 0, "tile 3 の直前の clear がないこと");
});

test("Av1SubsampleMapper: 非 uniform な tile spacing でも tile ごとの subsample を作る", () => {
  const sample = buildKeyFrameObuSample({
    tileColsLog2: 1,
    tileRowsLog2: 1,
    tileSizes: [16, 17, 31, 48],
    nonUniformTileSpacing: true,
  });
  const subsamples = new Av1SubsampleMapper().subsamples(sample.bytes);
  assertCoversSample(subsamples, sample.bytes);
  assert.deepEqual(subsamples, expectedSubsamples(sample.bytes.length, sample.tiles));
  assert.deepEqual(
    subsamples.map((subsample) => subsample.protectedBytes),
    [16, 16, 16, 48],
    "uniform tile spacing と同じく tile ごとの末尾が protected になること",
  );
});

test("Av1SubsampleMapper: 最後の OBU が obu_has_size_field=0 でも解析する", () => {
  const sample = buildKeyFrameObuSample({
    tileColsLog2: 0,
    tileRowsLog2: 0,
    tileSizes: [40],
    hasSizeField: false,
  });
  const sizedSample = buildKeyFrameObuSample({
    tileColsLog2: 0,
    tileRowsLog2: 0,
    tileSizes: [40],
  });
  // 最後の OBU_FRAME から obu_size の 1 バイトが無くなるので、sample は 1 バイト短くなる
  assert.equal(
    sample.bytes.length,
    sizedSample.bytes.length - 1,
    "obu_has_size_field=0 の OBU は obu_size を持たないこと",
  );
  const subsamples = new Av1SubsampleMapper().subsamples(sample.bytes);
  assertCoversSample(subsamples, sample.bytes);
  assert.deepEqual(subsamples, expectedSubsamples(sample.bytes.length, sample.tiles));
  assert.equal(
    subsamples[0]?.protectedBytes,
    32,
    "obu_size が無くても tile の末尾 32 バイトが protected になること",
  );
});

test("Av1SubsampleMapper: metadata / padding / redundant frame header は clear のままにする", () => {
  // metadata と padding を frame の前に置いても、その全体が clear に含まれる
  const frame = buildFrameObu("key", 0, 0, [40], false);
  const metadata = buildObu(5, new Uint8Array([0x01, 0x02, 0x03, 0x04]));
  const padding = buildObu(15, new Uint8Array([0x00, 0x00, 0x00, 0x00]));
  const prefix = concatBytes(temporalDelimiterObu(), sequenceHeaderObu(), metadata, padding);
  const bytes = concatBytes(prefix, frame.bytes);
  const tiles = frame.tiles.map((tile) => ({
    start: prefix.length + tile.start,
    size: tile.size,
  }));
  const subsamples = new Av1SubsampleMapper().subsamples(bytes);
  assertCoversSample(subsamples, bytes);
  assert.deepEqual(subsamples, expectedSubsamples(bytes.length, tiles));
  assert.equal(
    subsamples[0]?.clearBytes,
    (tiles[0]?.start ?? 0) + 8,
    "metadata と padding を含む protected 前のすべてのバイトが clear であること",
  );

  // redundant frame header は frame header のコピーを payload に持ち、pending な frame の
  // 途中に置かれても clear のまま扱われる
  const frameHeader = buildFrameHeaderObu(0, 0);
  const redundant = buildObu(7, buildKeyFrameHeaderPayload(0, 0));
  const tileGroup = buildTileGroupObu(0, 0, [40], 0, 0);
  const redundantPrefix = concatBytes(
    temporalDelimiterObu(),
    sequenceHeaderObu(),
    frameHeader,
    redundant,
  );
  const redundantBytes = concatBytes(redundantPrefix, tileGroup.bytes);
  const redundantTiles = tileGroup.tiles.map((tile) => ({
    start: redundantPrefix.length + tile.start,
    size: tile.size,
  }));
  const redundantSubsamples = new Av1SubsampleMapper().subsamples(redundantBytes);
  assertCoversSample(redundantSubsamples, redundantBytes);
  assert.deepEqual(redundantSubsamples, expectedSubsamples(redundantBytes.length, redundantTiles));
  assert.equal(
    redundantSubsamples[0]?.clearBytes,
    (redundantTiles[0]?.start ?? 0) + 8,
    "redundant frame header を含む protected 前のすべてのバイトが clear であること",
  );
});

test("Av1SubsampleMapper: senc の上限を超える clear を複数の subsample に分割する", () => {
  // 70,000 バイトの metadata を frame の前に、70,000 バイトの padding を frame の後ろに置く。
  // どちらの OBU も senc の BytesOfClearData (16 bit) の上限を超えるので、clear だけの
  // subsample に分割される。
  const metadata = buildObu(5, new Uint8Array(70_000));
  const padding = buildObu(15, new Uint8Array(70_000));
  const frame = buildFrameObu("key", 0, 0, [40], false);
  const prefix = concatBytes(temporalDelimiterObu(), sequenceHeaderObu(), metadata);
  const bytes = concatBytes(prefix, frame.bytes, padding);
  const tiles = frame.tiles.map((tile) => ({
    start: prefix.length + tile.start,
    size: tile.size,
  }));
  const tile = tiles[0];
  assert.isDefined(tile, "sample に 1 tile が置かれていること");
  // tile は 40 バイトなので、先頭 8 バイトが clear、末尾 32 バイトが protected になる
  const clearBeforeProtected = (tile?.start ?? 0) + 8;
  const protectedEnd = (tile?.start ?? 0) + (tile?.size ?? 0);
  const trailingClear = bytes.length - protectedEnd;
  const expected: CencSubsample[] = [];
  let remainingClear = clearBeforeProtected;
  while (remainingClear > 0xffff) {
    expected.push({ clearBytes: 0xffff, protectedBytes: 0 });
    remainingClear -= 0xffff;
  }
  expected.push({ clearBytes: remainingClear, protectedBytes: 32 });
  let remainingTrailing = trailingClear;
  while (remainingTrailing > 0xffff) {
    expected.push({ clearBytes: 0xffff, protectedBytes: 0 });
    remainingTrailing -= 0xffff;
  }
  if (remainingTrailing > 0) {
    expected.push({ clearBytes: remainingTrailing, protectedBytes: 0 });
  }
  const subsamples = new Av1SubsampleMapper().subsamples(bytes);
  assertCoversSample(subsamples, bytes);
  assert.deepEqual(subsamples, expected);
  for (const [index, subsample] of subsamples.entries()) {
    assert.isTrue(
      subsample.clearBytes <= 0xffff,
      `${index} 番目の clearBytes が senc の 16 bit に収まること`,
    );
  }
  assert.equal(
    subsamples.filter((subsample) => subsample.protectedBytes > 0).length,
    1,
    "protected な tile は 1 つだけであること",
  );
});

test("Av1SubsampleMapper: 16 バイト未満の tile は clear にする", () => {
  // 単一 tile が 15 バイトの場合は protected 範囲が存在せず、sample 全体が clear になる
  const shortTileSample = buildKeyFrameObuSample({
    tileColsLog2: 0,
    tileRowsLog2: 0,
    tileSizes: [15],
  });
  const shortTileSubsamples = new Av1SubsampleMapper().subsamples(shortTileSample.bytes);
  assert.deepEqual(
    shortTileSubsamples,
    [{ clearBytes: shortTileSample.bytes.length, protectedBytes: 0 }],
    "16 バイト未満の tile だけの sample は全体が clear になること",
  );
  assertCoversSample(shortTileSubsamples, shortTileSample.bytes);

  // 1 つ目が 40 バイト、2 つ目が 10 バイトの場合は、2 つ目の tile を末尾の clear に含める
  const mixedSample = buildKeyFrameObuSample({
    tileColsLog2: 1,
    tileRowsLog2: 0,
    tileSizes: [40, 10],
  });
  const mixedSubsamples = new Av1SubsampleMapper().subsamples(mixedSample.bytes);
  assertCoversSample(mixedSubsamples, mixedSample.bytes);
  assert.deepEqual(
    mixedSubsamples,
    expectedSubsamples(mixedSample.bytes.length, mixedSample.tiles),
  );
  assert.equal(mixedSubsamples.length, 2, "protected な tile と末尾 clear の 2 つになること");
  assert.equal(
    mixedSubsamples[0]?.protectedBytes,
    32,
    "1 つ目の tile の末尾 32 バイトが protected であること",
  );
  assert.equal(mixedSubsamples[1]?.protectedBytes, 0, "末尾の 10 バイトが protected でないこと");
  assert.equal(
    mixedSubsamples[1]?.clearBytes,
    10,
    "16 バイト未満の tile が末尾の clear になること",
  );
});

test("Av1SubsampleMapper: OBU_TILE_GROUP の 1 つの tile group で複数 tile を扱う", () => {
  const sample = buildKeyFrameTileGroupSample(1, 0, [
    { tileGroupStart: 0, tileGroupEnd: 1, tileSizes: [40, 50] },
  ]);
  const subsamples = new Av1SubsampleMapper().subsamples(sample.bytes);
  assertCoversSample(subsamples, sample.bytes);
  assert.deepEqual(subsamples, expectedSubsamples(sample.bytes.length, sample.tiles));
  assert.equal(subsamples.length, 2, "2 tile それぞれに subsample ができること");
  assert.deepEqual(
    subsamples.map((subsample) => subsample.protectedBytes),
    [32, 48],
    "OBU_TILE_GROUP でも tile ごとの末尾が protected になること",
  );
  // 最後の tile はサイズフィールドを持たないが、先頭 2 バイトが clear なので clearBytes は 2 になる
  assert.equal(subsamples[1]?.clearBytes, 2, "最後の tile の clear な先頭だけが clear になること");
  // frame header が OBU_TILE_GROUP と別の OBU になっていても、frame header は clear である
  assert.equal(sample.tiles.length, 2, "sample に 2 tile が置かれていること");
});

test("Av1SubsampleMapper: 分割した OBU_TILE_GROUP を tg_start と tg_end でつなぐ", () => {
  const sample = buildKeyFrameTileGroupSample(1, 0, [
    { tileGroupStart: 0, tileGroupEnd: 0, tileSizes: [40] },
    { tileGroupStart: 1, tileGroupEnd: 1, tileSizes: [20] },
  ]);
  const subsamples = new Av1SubsampleMapper().subsamples(sample.bytes);
  assertCoversSample(subsamples, sample.bytes);
  assert.deepEqual(subsamples, expectedSubsamples(sample.bytes.length, sample.tiles));
  assert.equal(subsamples.length, 2, "2 つの tile group の tile ごとに subsample ができること");
  assert.deepEqual(
    subsamples.map((subsample) => subsample.protectedBytes),
    [32, 16],
    "1 つ目の group の tile は 32 バイト、2 つ目の group の tile は 16 バイトが protected になること",
  );
  // 2 つ目の tile group は 1 tile だけなので tile size フィールドを持たない。
  // clear には 2 つ目の tile group OBU の header / obu_size / tile group header の 3 バイトと、
  // tile の clear な先頭 4 バイトが含まれる
  assert.equal(
    subsamples[1]?.clearBytes,
    7,
    "2 つ目の tile group の OBU header と tile の clear な先頭が clear になること",
  );
});

test("Av1SubsampleMapper: in-band の sequence header と delta frame を sample 間で状態を保持して解析する", () => {
  const keySample = buildKeyFrameObuSample({
    tileColsLog2: 0,
    tileRowsLog2: 0,
    tileSizes: [40],
  });
  const deltaSample = buildInterFrameObuSample({
    tileColsLog2: 0,
    tileRowsLog2: 0,
    tileSizes: [50],
  });
  const mapper = new Av1SubsampleMapper();
  const keySubsamples = mapper.subsamples(keySample.bytes);
  assert.deepEqual(keySubsamples, expectedSubsamples(keySample.bytes.length, keySample.tiles));
  // delta sample には sequence header が無いが、key sample の in-band sequence header と
  // 参照フレームの状態を保持しているので解析できる
  const deltaSubsamples = mapper.subsamples(deltaSample.bytes);
  assertCoversSample(deltaSubsamples, deltaSample.bytes);
  assert.deepEqual(
    deltaSubsamples,
    expectedSubsamples(deltaSample.bytes.length, deltaSample.tiles),
  );
  assert.equal(
    deltaSubsamples[0]?.protectedBytes,
    48,
    "delta frame の tile も末尾 48 バイトが protected になること",
  );

  // frame_size_with_refs を使う delta frame も、参照フレームの寸法を保持して解析できる
  const referenceSizeSample = buildInterFrameObuSample({
    tileColsLog2: 0,
    tileRowsLog2: 0,
    tileSizes: [20],
    useFrameSizeWithRefs: true,
  });
  const referenceSizeSubsamples = mapper.subsamples(referenceSizeSample.bytes);
  assertCoversSample(referenceSizeSubsamples, referenceSizeSample.bytes);
  assert.deepEqual(
    referenceSizeSubsamples,
    expectedSubsamples(referenceSizeSample.bytes.length, referenceSizeSample.tiles),
  );
  assert.equal(
    referenceSizeSubsamples[0]?.protectedBytes,
    16,
    "frame_size_with_refs の tile も 16 バイトが protected になること",
  );
});

test("Av1SubsampleMapper: 解析に失敗した sample の状態をコミットしない", () => {
  const keySample = buildKeyFrameObuSample({
    tileColsLog2: 0,
    tileRowsLog2: 0,
    tileSizes: [40],
  });
  const deltaSample = buildInterFrameObuSample({
    tileColsLog2: 0,
    tileRowsLog2: 0,
    tileSizes: [50],
  });
  const mapper = new Av1SubsampleMapper();
  mapper.subsamples(keySample.bytes);

  // tile group が壊れた key sample を渡す。frame header の解析までは成功し、参照フレームを
  // 初期化する処理も通るが、tile のサイズが残りのバイト数を超えるので Error になる
  const brokenKeySample = buildKeyFrameObuSample({
    tileColsLog2: 1,
    tileRowsLog2: 0,
    tileSizes: [40, 50],
  });
  const brokenBytes = brokenKeySample.bytes.slice();
  const sizeFieldOffset = (brokenKeySample.tiles[0]?.start ?? 0) - 1;
  brokenBytes[sizeFieldOffset] = 0xff;
  assert.throws(
    () => mapper.subsamples(brokenBytes),
    /tile 0 size 256 exceeds remaining tile group bytes/,
    "壊れた tile のサイズフィールドは Error になること",
  );
  // 失敗した sample の状態をコミットしていないので、直前の key sample の状態で delta を解析できる
  const deltaSubsamples = mapper.subsamples(deltaSample.bytes);
  assertCoversSample(deltaSubsamples, deltaSample.bytes);
  assert.deepEqual(
    deltaSubsamples,
    expectedSubsamples(deltaSample.bytes.length, deltaSample.tiles),
  );
});

test("Av1SubsampleMapper: description の av1C に sequence header がある場合に frame だけの sample を解析する", () => {
  const frameOnlySample = buildKeyFrameObuSample({
    tileColsLog2: 0,
    tileRowsLog2: 0,
    tileSizes: [40],
    includeSequenceHeader: false,
  });
  // av1C の固定部 4 バイト (marker=1、version=1) に configOBUs として sequence header を置く
  const description = concatBytes(new Uint8Array([0x81, 0x00, 0x00, 0x00]), sequenceHeaderObu());
  const describedMapper = new Av1SubsampleMapper({ description });
  const subsamples = describedMapper.subsamples(frameOnlySample.bytes);
  assertCoversSample(subsamples, frameOnlySample.bytes);
  assert.deepEqual(
    subsamples,
    expectedSubsamples(frameOnlySample.bytes.length, frameOnlySample.tiles),
  );
  // description が無ければ in-band sequence header が無い frame は解析できない
  assert.throws(
    () => new Av1SubsampleMapper().subsamples(frameOnlySample.bytes),
    /sequence header is required before a frame header/,
    "description と in-band sequence header のどちらも無い frame は Error になること",
  );
});

test("Av1SubsampleMapper: 不正な OBU header と壊れた leb128 を拒否する", () => {
  // obu_forbidden_bit = 1
  assert.throws(
    () => new Av1SubsampleMapper().subsamples(new Uint8Array([0x80])),
    /forbidden bit must be 0/,
    "obu_forbidden_bit が 1 の OBU を拒否すること",
  );
  // obu_reserved_1bit = 1
  assert.throws(
    () => new Av1SubsampleMapper().subsamples(new Uint8Array([0x01])),
    /obu_reserved_1bit must be 0/,
    "obu_reserved_1bit が 1 の OBU を拒否すること",
  );
  // obu_size の leb128 が途中で終わる
  assert.throws(
    () => new Av1SubsampleMapper().subsamples(new Uint8Array([0x32, 0x80])),
    /unexpected end of sample/,
    "leb128 の obu_size が切り詰められた OBU を拒否すること",
  );
  // obu_size が sample の残りのバイト数を超える
  assert.throws(
    () => new Av1SubsampleMapper().subsamples(new Uint8Array([0x32, 0x05, 0x00])),
    /obu_size 5 exceeds remaining sample bytes 1/,
    "obu_size が sample の残りバイト数を超える OBU を拒否すること",
  );
  // leb128 が 8 バイトを超えて継続する
  assert.throws(
    () =>
      new Av1SubsampleMapper().subsamples(
        new Uint8Array([0x32, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80]),
      ),
    /leb128 value uses more than 8 bytes/,
    "8 バイトを超える leb128 の OBU を拒否すること",
  );
});

test("Av1SubsampleMapper: 切り詰めた sequence header / frame header / tile group を拒否する", () => {
  // sequence header の payload が途中で終わる
  assert.throws(
    () => new Av1SubsampleMapper().subsamples(new Uint8Array([0x0a, 0x02, 0x00, 0x00])),
    /unexpected end of payload/,
    "切り詰めた sequence header を拒否すること",
  );
  // frame header の payload が途中で終わる
  const truncatedFrameSample = concatBytes(
    sequenceHeaderObu(),
    buildObu(6, new Uint8Array([0x00])),
  );
  assert.throws(
    () => new Av1SubsampleMapper().subsamples(truncatedFrameSample),
    /unexpected end of payload/,
    "切り詰めた frame header を拒否すること",
  );
  // tile 0 のサイズフィールドが残りの tile group のバイト数を超える
  const sample = buildKeyFrameObuSample({
    tileColsLog2: 1,
    tileRowsLog2: 0,
    tileSizes: [40, 50],
  });
  const corrupted = sample.bytes.slice();
  corrupted[(sample.tiles[0]?.start ?? 0) - 1] = 0xff;
  assert.throws(
    () => new Av1SubsampleMapper().subsamples(corrupted),
    /tile 0 size 256 exceeds remaining tile group bytes/,
    "tile のサイズが tile group の残りバイト数を超える場合を拒否すること",
  );
});

test("Av1SubsampleMapper: sequence header の無い frame header と不完全な frame を拒否する", () => {
  // in-band sequence header がない frame だけの sample
  const frameOnlySample = buildKeyFrameObuSample({
    tileColsLog2: 0,
    tileRowsLog2: 0,
    tileSizes: [40],
    includeSequenceHeader: false,
  });
  assert.throws(
    () => new Av1SubsampleMapper().subsamples(frameOnlySample.bytes),
    /sequence header is required before a frame header/,
    "sequence header の無い frame を拒否すること",
  );
  // frame header の後に tile group が無い sample
  const incompleteSample = concatBytes(
    temporalDelimiterObu(),
    sequenceHeaderObu(),
    buildFrameHeaderObu(0, 0),
  );
  assert.throws(
    () => new Av1SubsampleMapper().subsamples(incompleteSample),
    /frame is incomplete at end of sample/,
    "tile group が無い frame を拒否すること",
  );
  // frame header より前に OBU_TILE_GROUP がある sample
  const tileGroupWithoutHeader = concatBytes(sequenceHeaderObu(), buildObu(4, new Uint8Array(0)));
  assert.throws(
    () => new Av1SubsampleMapper().subsamples(tileGroupWithoutHeader),
    /tile group appears without a frame header/,
    "frame header の無い OBU_TILE_GROUP を拒否すること",
  );
});

test("Av1SubsampleMapper: 未対応の OBU_TILE_LIST と scalability を拒否する", () => {
  // ISOBMFF の AV1 sample では OBU_TILE_LIST を使わない
  assert.throws(
    () => new Av1SubsampleMapper().subsamples(buildObu(8, new Uint8Array([0x00]))),
    /OBU_TILE_LIST is not allowed in ISOBMFF AV1 samples/,
    "OBU_TILE_LIST を拒否すること",
  );
  // 非ゼロの temporal_id を持つ OBU は scalability として扱う
  assert.throws(
    () => new Av1SubsampleMapper().subsamples(buildObu(2, new Uint8Array(0), { temporalId: 1 })),
    /unsupported scalability temporal_id 1 and spatial_id 0/,
    "temporal_id が非ゼロの OBU を拒否すること",
  );
  // 予約された OBU 種別は解析できないので拒否する
  assert.throws(
    () => new Av1SubsampleMapper().subsamples(buildObu(0, new Uint8Array(0))),
    /unsupported OBU_RESERVED_0/,
    "予約された OBU 種別を拒否すること",
  );
});

test("Av1SubsampleMapper: WebCodecs の AV1 出力を in-band sequence header から解析する", () => {
  // Chromium の WebCodecs AV1 エンコーダーが出力した chunk を、key から順に同じ mapper へ
  // 渡す。delta frame の chunk には sequence header が含まれないが、key sample の
  // sequence header と参照フレームの状態を保持しているので解析できる。
  const mapper = new Av1SubsampleMapper();
  // clearBytes は OBU header / obu_size / sequence header / frame header の合計で、
  // protectedBytes は単一 tile の decode_tile の末尾の 16 バイト倍数である
  const expected = [
    { hex: WEBCODECS_KEY_HEX, clearBytes: 31, protectedBytes: 272 },
    { hex: WEBCODECS_DELTA_1_HEX, clearBytes: 32, protectedBytes: 144 },
    { hex: WEBCODECS_DELTA_2_HEX, clearBytes: 39, protectedBytes: 144 },
    { hex: WEBCODECS_DELTA_3_HEX, clearBytes: 33, protectedBytes: 80 },
  ];
  for (const [index, entry] of expected.entries()) {
    const sample = decodeHex(entry.hex);
    const subsamples = mapper.subsamples(sample);
    assertCoversSample(subsamples, sample);
    assert.equal(subsamples.length, 1, `${index} 番目の chunk は単一 tile であること`);
    assert.deepEqual(
      subsamples,
      [{ clearBytes: entry.clearBytes, protectedBytes: entry.protectedBytes }],
      `${index} 番目の chunk の clear / protected の範囲が一致すること`,
    );
  }
  // delta frame だけを新しい mapper に渡すと、in-band sequence header が無いので拒否される
  assert.throws(
    () => new Av1SubsampleMapper().subsamples(decodeHex(WEBCODECS_DELTA_1_HEX)),
    /sequence header is required before a frame header/,
    "sequence header の無い delta frame を単体で解析しないこと",
  );
});

// 空の sample は映像 sample として不正なので、mapper の契約どおり Error にする。
test("Av1SubsampleMapper: 空の sample を拒否する", () => {
  const mapper = new Av1SubsampleMapper();
  assert.throws(
    () => mapper.subsamples(new Uint8Array(0)),
    /sample is empty/,
    "空の sample を拒否すること",
  );
});
