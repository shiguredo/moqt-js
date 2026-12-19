/**
 * AV1 の CENC (cenc scheme) subsample 範囲生成
 *
 * AV1 Codec ISO Media File Format Binding v1.3.0 §2.4 (AV1 Sample Format) と
 * §4.1 (General Subsample Encryption constraints) に基づき、1 sample の OBU 列から
 * clear / protected の範囲を求める。cenc では decode_tile の末尾に揃えた 16 バイトの
 * 倍数だけを protected にし、decode_tile の先頭の端数と 16 バイト未満の tile は clear に
 * する。OBU header、obu_size、sequence header、frame header、tile group header、
 * tile size field、metadata、padding などはすべて clear になる。
 *
 * bitstream の解析は AV1 Bitstream & Decoding Process Specification Version 1.0.0 with
 * Errata 1 の §4.10.5 (leb128)、§5.3 (OBU)、§5.5 (sequence header)、§5.9.2
 * (uncompressed header)、§5.9.15 (tile info)、§5.10 (frame OBU)、§5.11.1 (tile group
 * OBU)、§7.8 (set frame refs) に従う。参照実装のコードは流用せず、仕様の syntax から
 * 実装した。
 *
 * 実際の WebCodecs AV1 encoder (Chromium) の出力では sequence header が keyframe の
 * sample にのみ含まれる。そのため mapper は sequence header と参照フレームの状態を
 * sample 間で保持し、sample をデコード順に渡す前提で解析する。解析に失敗した sample の
 * 状態は次回へ持ち越さない。
 *
 * 仕様の節番号や暗号化範囲の規則は改訂で変わる可能性がある。
 */

import type { CencSubsample } from "../ctr";
import type { CencSubsampleMapper, CencSubsampleMapperConfig } from "./types";

/** OBU の種別 (AV1 Bitstream Specification §6.2.2) */
const OBU_SEQUENCE_HEADER = 1;
const OBU_TEMPORAL_DELIMITER = 2;
const OBU_FRAME_HEADER = 3;
const OBU_TILE_GROUP = 4;
const OBU_METADATA = 5;
const OBU_FRAME = 6;
const OBU_REDUNDANT_FRAME_HEADER = 7;
const OBU_TILE_LIST = 8;
const OBU_PADDING = 15;

/** 参照フレームの数 (NUM_REF_FRAMES) */
const NUM_REF_FRAMES = 8;

/** 1 つの inter frame が参照するフレームの数 (REFS_PER_FRAME) */
const REFS_PER_FRAME = 7;

/** intra frame を含む参照フレーム種別の数 (TOTAL_REFS_PER_FRAME) */
const TOTAL_REFS_PER_FRAME = 8;

/** primary_ref_frame が参照フレームを持たないことを表す値 (PRIMARY_REF_NONE) */
const PRIMARY_REF_NONE = 7;

/** すべての参照フレームスロットを更新する refresh_frame_flags */
const ALL_FRAMES = (1 << NUM_REF_FRAMES) - 1;

/** frame_type の値 (§6.8.2) */
const KEY_FRAME = 0;
const INTER_FRAME = 1;
const INTRA_ONLY_FRAME = 2;
const SWITCH_FRAME = 3;

/** screen content tools と integer MV を bitstream で選ぶことを表す値 */
const SELECT_SCREEN_CONTENT_TOOLS = 2;
const SELECT_INTEGER_MV = 2;

/** segmentation の定数 (§5.9.14) */
const MAX_SEGMENTS = 8;
const SEG_LVL_MAX = 8;
const SEGMENTATION_FEATURE_BITS = [8, 6, 6, 6, 6, 3, 0, 0] as const;
const SEGMENTATION_FEATURE_SIGNED = [true, true, true, true, true, false, false, false] as const;
const SEGMENTATION_FEATURE_MAX = [255, 63, 63, 63, 63, 7, 0, 0] as const;

/** tile の定数 (§3) */
const MAX_TILE_WIDTH = 4096;
const MAX_TILE_AREA = 4096 * 2304;
const MAX_TILE_COLS = 64;
const MAX_TILE_ROWS = 64;

/** global motion の定数 (§3 と §5.9.25) */
const GM_ABS_TRANS_BITS = 12;
const GM_ABS_TRANS_ONLY_BITS = 9;
const GM_ABS_ALPHA_BITS = 12;
const TRANSLATION = 1;
const ROTZOOM = 2;
const AFFINE = 3;

/** color config で比較する色情報の値 (§6.4.2) */
const CP_BT_709 = 1;
const TC_SRGB = 13;
const MC_IDENTITY = 0;

/** cenc で protected 範囲の長さを揃える 16 バイトブロック */
const PROTECTED_BLOCK_SIZE = 16;

/** senc の BytesOfClearData (16 bit) に収まる 1 subsample あたりの clear バイト数 */
const MAX_CENC_CLEAR_BYTES = 0xffff;

/**
 * senc の BytesOfProtectedData (32 bit) に収まる 1 subsample あたりの protected バイト数
 *
 * cenc では BytesOfProtectedData が 16 バイトの倍数でなければならないため、
 * 0xffffffff 以下で最大の 16 バイト倍数である 0xfffffff0 を上限にする。
 */
const MAX_CENC_PROTECTED_BYTES = 0xffff_fff0;

/** 1 つの protected 範囲 (sample 内のバイト位置) */
interface Av1ProtectedRange {
  readonly start: number;
  readonly end: number;
}

/** tile 配置の情報 (§5.9.15 と §5.11.1) */
interface Av1TileLayout {
  readonly tileCols: number;
  readonly tileRows: number;
  readonly tileColsLog2: number;
  readonly tileRowsLog2: number;
  readonly tileSizeBytes: number;
  readonly numTiles: number;
}

/** フレームの寸法 (§5.9.5 から §5.9.9) */
interface Av1FrameDimensions {
  readonly frameWidth: number;
  readonly frameHeight: number;
  readonly upscaledWidth: number;
  readonly renderWidth: number;
  readonly renderHeight: number;
  readonly miCols: number;
  readonly miRows: number;
}

/**
 * segmentation のうち、CodedLossless の判定に使う SEG_LVL_ALT_Q の状態
 *
 * 参照フレームに保存して primary_ref_frame から読み戻す必要があるのは、bit の
 * 消費と CodedLossless の判定に使う AltQ だけである。ほかの feature は bit を
 * 読むだけで、後続の解析に影響しない。
 */
interface Av1SegmentationState {
  readonly altQEnabled: readonly boolean[];
  readonly altQData: readonly number[];
}

/** 解析済みの sequence header のうち、frame header の解析に必要な値 */
interface Av1SequenceState {
  readonly reducedStillPictureHeader: boolean;
  readonly decoderModelInfoPresent: boolean;
  readonly equalPictureInterval: boolean;
  readonly framePresentationTimeLength: number;
  readonly bufferRemovalTimeLength: number;
  readonly operatingPointsCountMinus1: number;
  readonly operatingPointIdc: readonly number[];
  readonly decoderModelPresentForThisOp: readonly boolean[];
  readonly frameIdNumbersPresent: boolean;
  readonly frameIdLength: number;
  readonly deltaFrameIdLength: number;
  readonly frameWidthBits: number;
  readonly frameHeightBits: number;
  readonly maxFrameWidth: number;
  readonly maxFrameHeight: number;
  readonly use128x128Superblock: boolean;
  readonly enableOrderHint: boolean;
  readonly orderHintBits: number;
  readonly enableRefFrameMvs: boolean;
  readonly enableWarpedMotion: boolean;
  readonly enableSuperres: boolean;
  readonly enableCdef: boolean;
  readonly enableRestoration: boolean;
  readonly filmGrainParamsPresent: boolean;
  readonly seqForceScreenContentTools: number;
  readonly seqForceIntegerMv: number;
  readonly numPlanes: number;
  readonly monoChrome: boolean;
  readonly subsamplingX: boolean;
  readonly subsamplingY: boolean;
  readonly separateUvDeltaQ: boolean;
}

/** 参照フレーム 1 つ分の状態 (§7.20) */
interface Av1ReferenceFrame {
  readonly valid: boolean;
  readonly frameType: number;
  readonly orderHint: number;
  readonly upscaledWidth: number;
  readonly frameHeight: number;
  readonly renderWidth: number;
  readonly renderHeight: number;
  readonly segmentation: Av1SegmentationState;
}

/** 解析済みの frame header */
interface Av1FrameHeader {
  readonly showExistingFrame: boolean;
  readonly frameToShowMapIdx: number;
  readonly frameType: number;
  readonly showFrame: boolean;
  readonly showableFrame: boolean;
  readonly errorResilientMode: boolean;
  readonly refreshFrameFlags: number;
  readonly orderHint: number;
  readonly upscaledWidth: number;
  readonly frameHeight: number;
  readonly renderWidth: number;
  readonly renderHeight: number;
  /** tile を持たない show_existing_frame では null になる */
  readonly tileLayout: Av1TileLayout | null;
  readonly segmentation: Av1SegmentationState;
}

/** tile group を待っているフレーム */
interface Av1PendingFrame {
  readonly header: Av1FrameHeader;
  nextTile: number;
}

/** mapper が sample 間で保持する解析状態 */
interface Av1ParserState {
  sequence: Av1SequenceState | null;
  readonly refs: Av1ReferenceFrame[];
  pending: Av1PendingFrame | null;
}

/** frame header の前半で読み取る値 */
interface Av1FramePreamble {
  readonly frameType: number;
  readonly frameIsIntra: boolean;
  readonly showFrame: boolean;
  readonly showableFrame: boolean;
  readonly errorResilientMode: boolean;
  readonly disableCdfUpdate: boolean;
  readonly allowScreenContentTools: boolean;
  readonly forceIntegerMv: number;
  readonly frameSizeOverrideFlag: boolean;
  readonly orderHint: number;
  readonly primaryRefFrame: number;
  readonly refreshFrameFlags: number;
}

/** frame header の前半の解析結果 */
type Av1FramePreambleResult =
  | { readonly showExistingFrame: true; readonly header: Av1FrameHeader }
  | { readonly showExistingFrame: false; readonly preamble: Av1FramePreamble };

/** inter frame の参照フレームと寸法 */
interface Av1InterFrameReferenceInfo {
  readonly refFrameIdx: readonly number[];
  readonly dimensions: Av1FrameDimensions;
  readonly allowHighPrecisionMv: boolean;
}

/** 何も参照しない frame の ref_frame_idx の代わり */
const NO_REF_FRAME_INDICES: readonly number[] = [];

/** Math.FloorLog2 の実装 (§4.7) */
function floorLog2(value: number): number {
  let result = 0;
  let current = value;
  while (current > 1) {
    current = Math.floor(current / 2);
    result++;
  }
  return result;
}

/** Clip3 の実装 (§4.7) */
function clip3(minValue: number, maxValue: number, value: number): number {
  if (value < minValue) {
    return minValue;
  }
  if (value > maxValue) {
    return maxValue;
  }
  return value;
}

/** sample から 1 バイトを読み取る */
function requireSampleByte(sample: Uint8Array, offset: number, label: string): number {
  const value = sample[offset];
  if (value === undefined) {
    throw new Error(`${label}: unexpected end of sample at byte ${offset}`);
  }
  return value;
}

/** little-endian の leb128 をバイト列から読み取る (§4.10.5) */
function readLeb128FromBytes(
  bytes: Uint8Array,
  offset: number,
  label: string,
): { readonly value: number; readonly nextOffset: number } {
  let value = 0;
  let position = offset;
  for (let index = 0; index < 8; index++) {
    const byte = requireSampleByte(bytes, position, label);
    position++;
    value += (byte & 0x7f) * 2 ** (7 * index);
    if ((byte & 0x80) === 0) {
      if (value > 0xffff_ffff) {
        throw new Error(`${label}: leb128 value ${value} exceeds 32 bits`);
      }
      return { value, nextOffset: position };
    }
  }
  throw new Error(`${label}: leb128 value uses more than 8 bytes`);
}

/** 参照フレームを範囲付きで取得する */
function requireReferenceFrame(
  refs: readonly Av1ReferenceFrame[],
  slot: number,
): Av1ReferenceFrame {
  const reference = refs[slot];
  if (reference === undefined) {
    throw new Error(`invalid AV1 reference frame slot: ${slot}`);
  }
  return reference;
}

/** ref_frame_idx の要素を範囲付きで取得する */
function requireFrameIndex(refFrameIdx: readonly number[], index: number, label: string): number {
  const slot = refFrameIdx[index];
  if (slot === undefined) {
    throw new Error(`${label}: ref_frame_idx[${index}] is missing`);
  }
  return slot;
}

/** empty の segmentation 状態を作る */
function createEmptySegmentation(): Av1SegmentationState {
  return {
    altQEnabled: [false, false, false, false, false, false, false, false],
    altQData: [0, 0, 0, 0, 0, 0, 0, 0],
  };
}

/** 初期状態の参照フレームを作る */
function createEmptyReferenceFrame(): Av1ReferenceFrame {
  return {
    valid: false,
    frameType: KEY_FRAME,
    orderHint: 0,
    upscaledWidth: 0,
    frameHeight: 0,
    renderWidth: 0,
    renderHeight: 0,
    segmentation: createEmptySegmentation(),
  };
}

/** 初期状態の parser state を作る */
function createInitialParserState(): Av1ParserState {
  return {
    sequence: null,
    refs: [
      createEmptyReferenceFrame(),
      createEmptyReferenceFrame(),
      createEmptyReferenceFrame(),
      createEmptyReferenceFrame(),
      createEmptyReferenceFrame(),
      createEmptyReferenceFrame(),
      createEmptyReferenceFrame(),
      createEmptyReferenceFrame(),
    ],
    pending: null,
  };
}

/** 成功時のコミット用に状態を複製する */
function cloneParserState(state: Av1ParserState): Av1ParserState {
  return {
    sequence: state.sequence,
    refs: state.refs.slice(),
    pending:
      state.pending === null
        ? null
        : { header: state.pending.header, nextTile: state.pending.nextTile },
  };
}

/**
 * AV1 の OBU payload を MSB 先頭のビット列として読み取る
 *
 * 範囲外の読み取りや、spec が定める値と異なる reserved / trailing bit は Error にする。
 */
class Av1BitReader {
  private bitPosition = 0;
  private readonly bytes: Uint8Array;
  private readonly label: string;

  constructor(bytes: Uint8Array, label: string) {
    this.bytes = bytes;
    this.label = label;
  }

  /** 現在のビット位置 */
  get position(): number {
    return this.bitPosition;
  }

  /** 残りのビット数 */
  get remainingBits(): number {
    return this.bytes.length * 8 - this.bitPosition;
  }

  /** バイト境界にいるときの現在のバイト位置 */
  get bytePosition(): number {
    if (this.bitPosition % 8 !== 0) {
      throw new Error(`${this.label}: bit position ${this.bitPosition} is not byte aligned`);
    }
    return this.bitPosition / 8;
  }

  /** バイト境界にいるときの残りのバイト数 */
  get remainingBytes(): number {
    if (this.bitPosition % 8 !== 0) {
      throw new Error(`${this.label}: bit position ${this.bitPosition} is not byte aligned`);
    }
    return this.remainingBits / 8;
  }

  /** 1 ビットを読み取る */
  readBit(): number {
    return this.readBits(1);
  }

  /** n ビットの符号なし整数を読み取る (§4.10.2) */
  readBits(count: number): number {
    if (!Number.isInteger(count) || count < 0 || count > 32) {
      throw new Error(`${this.label}: invalid bit count ${count}`);
    }
    if (this.bitPosition + count > this.bytes.length * 8) {
      throw new Error(
        `${this.label}: unexpected end of payload: tried to read ${count} bits, only ${this.remainingBits} remain`,
      );
    }
    let value = 0;
    for (let index = 0; index < count; index++) {
      const byte = this.bytes[this.bitPosition >> 3];
      if (byte === undefined) {
        throw new Error(`${this.label}: unexpected end of payload at bit ${this.bitPosition}`);
      }
      const shift = 7 - (this.bitPosition & 7);
      value = value * 2 + ((byte >> shift) & 1);
      this.bitPosition++;
    }
    return value;
  }

  /** n ビットを読み飛ばす */
  skipBits(count: number): void {
    if (!Number.isInteger(count) || count < 0) {
      throw new Error(`${this.label}: invalid skip bit count ${count}`);
    }
    if (this.bitPosition + count > this.bytes.length * 8) {
      throw new Error(
        `${this.label}: unexpected end of payload: tried to skip ${count} bits, only ${this.remainingBits} remain`,
      );
    }
    this.bitPosition += count;
  }

  /** uvlc() を読み取る (§4.10.3) */
  readUvlc(): number {
    let leadingZeros = 0;
    while (this.readBit() === 0) {
      leadingZeros++;
    }
    if (leadingZeros >= 32) {
      return 2 ** 32 - 1;
    }
    return 2 ** leadingZeros - 1 + this.readBits(leadingZeros);
  }

  /** su(n) を読み取る (§4.10.6) */
  readSu(count: number): number {
    if (count < 1 || count > 32) {
      throw new Error(`${this.label}: invalid signed bit count ${count}`);
    }
    const value = this.readBits(count);
    const signMask = 2 ** (count - 1);
    if (value >= signMask) {
      return value - 2 * signMask;
    }
    return value;
  }

  /** ns(n) を読み取る (§4.10.7) */
  readNs(count: number): number {
    if (!Number.isInteger(count) || count < 1) {
      throw new Error(`${this.label}: invalid non-symmetric count ${count}`);
    }
    const width = floorLog2(count) + 1;
    const threshold = 2 ** width - count;
    const value = this.readBits(width - 1);
    if (value < threshold) {
      return value;
    }
    const extraBit = this.readBit();
    return value * 2 - threshold + extraBit;
  }

  /** le(n) を読み取る (§4.10.4) */
  readLe(byteCount: number): number {
    if (!Number.isInteger(byteCount) || byteCount < 1 || byteCount > 4) {
      throw new Error(`${this.label}: invalid le byte count ${byteCount}`);
    }
    if (this.bitPosition % 8 !== 0) {
      throw new Error(`${this.label}: le(${byteCount}) requires byte alignment`);
    }
    let value = 0;
    for (let index = 0; index < byteCount; index++) {
      value += this.readBits(8) * 2 ** (8 * index);
    }
    return value;
  }

  /** byte_alignment() を読み取る (§5.3.5) */
  alignToByte(): void {
    while (this.bitPosition % 8 !== 0) {
      if (this.readBit() !== 0) {
        throw new Error(`${this.label}: byte alignment must be zero`);
      }
    }
  }

  /** trailing_bits() を検証する (§5.3.4) */
  validateTrailingBits(): void {
    if (this.remainingBits <= 0) {
      throw new Error(`${this.label}: missing trailing bits`);
    }
    if (this.readBit() !== 1) {
      throw new Error(`${this.label}: trailing one bit must be 1`);
    }
    while (this.remainingBits > 0) {
      if (this.readBit() !== 0) {
        throw new Error(`${this.label}: trailing zero bit must be 0`);
      }
    }
  }
}

/** timing_info() を読み取る (§5.5.3) */
function readTimingInfo(reader: Av1BitReader): { readonly equalPictureInterval: boolean } {
  reader.skipBits(32);
  reader.skipBits(32);
  const equalPictureInterval = reader.readBit() === 1;
  if (equalPictureInterval) {
    reader.readUvlc();
  }
  return { equalPictureInterval };
}

/** decoder_model_info() を読み取る (§5.5.4) */
function readDecoderModelInfo(reader: Av1BitReader): {
  readonly bufferDelayLength: number;
  readonly bufferRemovalTimeLength: number;
  readonly framePresentationTimeLength: number;
} {
  const bufferDelayLength = reader.readBits(5) + 1;
  reader.skipBits(32);
  const bufferRemovalTimeLength = reader.readBits(5) + 1;
  const framePresentationTimeLength = reader.readBits(5) + 1;
  return { bufferDelayLength, bufferRemovalTimeLength, framePresentationTimeLength };
}

/** color_config() を読み取る (§5.5.2) */
function readColorConfig(
  reader: Av1BitReader,
  profile: number,
  label: string,
): {
  readonly numPlanes: number;
  readonly monoChrome: boolean;
  readonly subsamplingX: boolean;
  readonly subsamplingY: boolean;
  readonly separateUvDeltaQ: boolean;
} {
  const highBitdepth = reader.readBit() === 1;
  let bitDepth = 8;
  if (profile === 2 && highBitdepth) {
    const twelveBit = reader.readBit() === 1;
    bitDepth = twelveBit ? 12 : 10;
  } else if (profile <= 2) {
    bitDepth = highBitdepth ? 10 : 8;
  } else {
    throw new Error(`${label}: unsupported seq_profile ${profile}`);
  }
  let monoChrome = false;
  if (profile !== 1) {
    monoChrome = reader.readBit() === 1;
  }
  const colorDescriptionPresent = reader.readBit() === 1;
  let colorPrimaries = 2;
  let transferCharacteristics = 2;
  let matrixCoefficients = 2;
  if (colorDescriptionPresent) {
    colorPrimaries = reader.readBits(8);
    transferCharacteristics = reader.readBits(8);
    matrixCoefficients = reader.readBits(8);
  }
  if (monoChrome) {
    // mono_chrome では color_range だけを読み、separate_uv_delta_q は 0 になる
    reader.skipBits(1);
    return {
      numPlanes: 1,
      monoChrome: true,
      subsamplingX: true,
      subsamplingY: true,
      separateUvDeltaQ: false,
    };
  }
  let subsamplingX = false;
  let subsamplingY = false;
  if (
    colorPrimaries === CP_BT_709 &&
    transferCharacteristics === TC_SRGB &&
    matrixCoefficients === MC_IDENTITY
  ) {
    // この組み合わせでは color_range と chroma_sample_position を送らない
  } else {
    reader.skipBits(1);
    if (profile === 0) {
      subsamplingX = true;
      subsamplingY = true;
    } else if (profile === 1) {
      subsamplingX = false;
      subsamplingY = false;
    } else if (bitDepth === 12) {
      subsamplingX = reader.readBit() === 1;
      if (subsamplingX) {
        subsamplingY = reader.readBit() === 1;
      }
    } else {
      subsamplingX = true;
      subsamplingY = false;
    }
    if (subsamplingX && subsamplingY) {
      reader.skipBits(2);
    }
  }
  const separateUvDeltaQ = reader.readBit() === 1;
  return {
    numPlanes: monoChrome ? 1 : 3,
    monoChrome,
    subsamplingX,
    subsamplingY,
    separateUvDeltaQ,
  };
}

/** sequence_header_obu() を読み取る (§5.5.1) */
function readSequenceHeader(reader: Av1BitReader, label: string): Av1SequenceState {
  const profile = reader.readBits(3);
  if (profile > 2) {
    throw new Error(`${label}: unsupported seq_profile ${profile}`);
  }
  reader.skipBits(1);
  const reducedStillPictureHeader = reader.readBit() === 1;
  let decoderModelInfoPresent = false;
  let equalPictureInterval = false;
  let framePresentationTimeLength = 0;
  let bufferRemovalTimeLength = 0;
  let bufferDelayLength = 0;
  let operatingPointsCountMinus1 = 0;
  let operatingPointIdc: readonly number[] = [0];
  let decoderModelPresentForThisOp: readonly boolean[] = [false];
  let seqForceScreenContentTools = SELECT_SCREEN_CONTENT_TOOLS;
  let seqForceIntegerMv = SELECT_INTEGER_MV;
  let enableOrderHint = false;
  let orderHintBits = 0;
  let enableRefFrameMvs = false;
  let enableWarpedMotion = false;

  if (reducedStillPictureHeader) {
    reader.skipBits(5);
  } else {
    const timingInfoPresent = reader.readBit() === 1;
    if (timingInfoPresent) {
      const timingInfo = readTimingInfo(reader);
      equalPictureInterval = timingInfo.equalPictureInterval;
      decoderModelInfoPresent = reader.readBit() === 1;
      if (decoderModelInfoPresent) {
        const decoderModelInfo = readDecoderModelInfo(reader);
        bufferDelayLength = decoderModelInfo.bufferDelayLength;
        bufferRemovalTimeLength = decoderModelInfo.bufferRemovalTimeLength;
        framePresentationTimeLength = decoderModelInfo.framePresentationTimeLength;
      }
    }
    const initialDisplayDelayPresent = reader.readBit() === 1;
    operatingPointsCountMinus1 = reader.readBits(5);
    const operatingPointIdcValues: number[] = [];
    const decoderModelPresentValues: boolean[] = [];
    for (let opNum = 0; opNum <= operatingPointsCountMinus1; opNum++) {
      operatingPointIdcValues.push(reader.readBits(12));
      const seqLevelIdx = reader.readBits(5);
      if (seqLevelIdx > 7) {
        reader.skipBits(1);
      }
      let decoderModelPresent = false;
      if (decoderModelInfoPresent) {
        decoderModelPresent = reader.readBit() === 1;
        if (decoderModelPresent) {
          // operating_parameters_info() の残り (decoder_buffer_delay と encoder_buffer_delay)
          reader.skipBits(bufferDelayLength * 2 + 1);
        }
      }
      decoderModelPresentValues.push(decoderModelPresent);
      if (initialDisplayDelayPresent) {
        const initialDisplayDelayPresentForThisOp = reader.readBit() === 1;
        if (initialDisplayDelayPresentForThisOp) {
          reader.skipBits(4);
        }
      }
    }
    operatingPointIdc = operatingPointIdcValues;
    decoderModelPresentForThisOp = decoderModelPresentValues;
  }

  const frameWidthBits = reader.readBits(4) + 1;
  const frameHeightBits = reader.readBits(4) + 1;
  const maxFrameWidth = reader.readBits(frameWidthBits) + 1;
  const maxFrameHeight = reader.readBits(frameHeightBits) + 1;
  let frameIdNumbersPresent = false;
  if (!reducedStillPictureHeader) {
    frameIdNumbersPresent = reader.readBit() === 1;
  }
  let frameIdLength = 0;
  let deltaFrameIdLength = 0;
  if (frameIdNumbersPresent) {
    const deltaFrameIdLengthMinus2 = reader.readBits(4);
    const additionalFrameIdLengthMinus1 = reader.readBits(3);
    deltaFrameIdLength = deltaFrameIdLengthMinus2 + 2;
    frameIdLength = additionalFrameIdLengthMinus1 + deltaFrameIdLengthMinus2 + 3;
    if (frameIdLength > 16) {
      throw new Error(`${label}: frame_id_length ${frameIdLength} exceeds 16`);
    }
  }
  const use128x128Superblock = reader.readBit() === 1;
  reader.skipBits(1);
  reader.skipBits(1);

  if (!reducedStillPictureHeader) {
    reader.skipBits(2);
    enableWarpedMotion = reader.readBit() === 1;
    reader.skipBits(1);
    enableOrderHint = reader.readBit() === 1;
    if (enableOrderHint) {
      reader.skipBits(1);
      enableRefFrameMvs = reader.readBit() === 1;
    }
    const seqChooseScreenContentTools = reader.readBit() === 1;
    if (seqChooseScreenContentTools) {
      seqForceScreenContentTools = SELECT_SCREEN_CONTENT_TOOLS;
    } else {
      seqForceScreenContentTools = reader.readBit();
    }
    if (seqForceScreenContentTools > 0) {
      const seqChooseIntegerMv = reader.readBit() === 1;
      if (seqChooseIntegerMv) {
        seqForceIntegerMv = SELECT_INTEGER_MV;
      } else {
        seqForceIntegerMv = reader.readBit();
      }
    }
    if (enableOrderHint) {
      orderHintBits = reader.readBits(3) + 1;
    }
  }
  const enableSuperres = reader.readBit() === 1;
  const enableCdef = reader.readBit() === 1;
  const enableRestoration = reader.readBit() === 1;
  const colorConfig = readColorConfig(reader, profile, label);
  const filmGrainParamsPresent = reader.readBit() === 1;
  return {
    reducedStillPictureHeader,
    decoderModelInfoPresent,
    equalPictureInterval,
    framePresentationTimeLength,
    bufferRemovalTimeLength,
    operatingPointsCountMinus1,
    operatingPointIdc,
    decoderModelPresentForThisOp,
    frameIdNumbersPresent,
    frameIdLength,
    deltaFrameIdLength,
    frameWidthBits,
    frameHeightBits,
    maxFrameWidth,
    maxFrameHeight,
    use128x128Superblock,
    enableOrderHint,
    orderHintBits,
    enableRefFrameMvs,
    enableWarpedMotion,
    enableSuperres,
    enableCdef,
    enableRestoration,
    filmGrainParamsPresent,
    seqForceScreenContentTools,
    seqForceIntegerMv,
    numPlanes: colorConfig.numPlanes,
    monoChrome: colorConfig.monoChrome,
    subsamplingX: colorConfig.subsamplingX,
    subsamplingY: colorConfig.subsamplingY,
    separateUvDeltaQ: colorConfig.separateUvDeltaQ,
  };
}

/** get_relative_dist() を計算する (§5.9.3) */
function getRelativeDist(sequence: Av1SequenceState, a: number, b: number): number {
  if (!sequence.enableOrderHint) {
    return 0;
  }
  const half = 1 << (sequence.orderHintBits - 1);
  const difference = a - b;
  return (difference & (half - 1)) - (difference & half);
}

/** frame_size_override_flag を読み取る (§5.9.2) */
function readFrameSizeOverrideFlag(
  reader: Av1BitReader,
  sequence: Av1SequenceState,
  frameType: number,
): boolean {
  if (frameType === SWITCH_FRAME) {
    return true;
  }
  if (sequence.reducedStillPictureHeader) {
    return false;
  }
  return reader.readBit() === 1;
}

/** allow_screen_content_tools を読み取る (§5.9.2) */
function readAllowScreenContentTools(reader: Av1BitReader, sequence: Av1SequenceState): boolean {
  if (sequence.seqForceScreenContentTools === SELECT_SCREEN_CONTENT_TOOLS) {
    return reader.readBit() === 1;
  }
  return sequence.seqForceScreenContentTools !== 0;
}

/** force_integer_mv を読み取る (§5.9.2) */
function readForceIntegerMv(
  reader: Av1BitReader,
  sequence: Av1SequenceState,
  allowScreenContentTools: boolean,
): number {
  if (!allowScreenContentTools) {
    return 0;
  }
  if (sequence.seqForceIntegerMv === SELECT_INTEGER_MV) {
    return reader.readBit();
  }
  return sequence.seqForceIntegerMv;
}

/** buffer_removal_time のフィールドを読み飛ばす (§5.9.2) */
function readBufferRemovalTimes(reader: Av1BitReader, sequence: Av1SequenceState): void {
  const bufferRemovalTimePresent = reader.readBit() === 1;
  if (!bufferRemovalTimePresent) {
    return;
  }
  for (let opNum = 0; opNum <= sequence.operatingPointsCountMinus1; opNum++) {
    if (!(sequence.decoderModelPresentForThisOp[opNum] ?? false)) {
      continue;
    }
    const operatingPointIdc = sequence.operatingPointIdc[opNum] ?? 0;
    // 非ゼロの temporal_id / spatial_id は scalability として拒否しているため 0 で判定する
    const inTemporalLayer = (operatingPointIdc & 1) === 1;
    const inSpatialLayer = ((operatingPointIdc >> 8) & 1) === 1;
    if (operatingPointIdc === 0 || (inTemporalLayer && inSpatialLayer)) {
      reader.skipBits(sequence.bufferRemovalTimeLength);
    }
  }
}

/** key frame の先頭で参照フレームの order hint を初期化する (§5.9.2) */
function resetReferenceFrameOrderHints(refs: Av1ReferenceFrame[]): void {
  for (let index = 0; index < NUM_REF_FRAMES; index++) {
    const reference = requireReferenceFrame(refs, index);
    refs[index] = { ...reference, valid: false, orderHint: 0 };
  }
}

/** ref_order_hint[] を読み取って参照フレームへ反映する (§5.9.2) */
function readReferenceOrderHints(
  reader: Av1BitReader,
  sequence: Av1SequenceState,
  refs: Av1ReferenceFrame[],
): void {
  for (let index = 0; index < NUM_REF_FRAMES; index++) {
    const orderHint = reader.readBits(sequence.orderHintBits);
    const reference = requireReferenceFrame(refs, index);
    const valid = orderHint === reference.orderHint ? reference.valid : false;
    refs[index] = { ...reference, orderHint, valid };
  }
}

/** frame header の前半を読み取る (§5.9.2) */
function readFrameHeaderPreamble(
  reader: Av1BitReader,
  sequence: Av1SequenceState,
  refs: Av1ReferenceFrame[],
  label: string,
): Av1FramePreambleResult {
  let frameType = KEY_FRAME;
  let frameIsIntra = true;
  let showFrame = true;
  let showableFrame = false;
  let errorResilientMode = true;

  if (!sequence.reducedStillPictureHeader) {
    const showExistingFrame = reader.readBit() === 1;
    if (showExistingFrame) {
      const frameToShowMapIdx = reader.readBits(3);
      if (sequence.decoderModelInfoPresent && !sequence.equalPictureInterval) {
        reader.skipBits(sequence.framePresentationTimeLength);
      }
      if (sequence.frameIdNumbersPresent) {
        reader.skipBits(sequence.frameIdLength);
      }
      const reference = requireReferenceFrame(refs, frameToShowMapIdx);
      if (!reference.valid) {
        throw new Error(
          `${label}: show_existing_frame refers to unavailable reference frame slot ${frameToShowMapIdx}`,
        );
      }
      return {
        showExistingFrame: true,
        header: {
          showExistingFrame: true,
          frameToShowMapIdx,
          frameType: reference.frameType,
          showFrame: true,
          showableFrame: false,
          errorResilientMode: false,
          refreshFrameFlags: reference.frameType === KEY_FRAME ? ALL_FRAMES : 0,
          orderHint: reference.orderHint,
          upscaledWidth: reference.upscaledWidth,
          frameHeight: reference.frameHeight,
          renderWidth: reference.renderWidth,
          renderHeight: reference.renderHeight,
          tileLayout: null,
          segmentation: reference.segmentation,
        },
      };
    }
    frameType = reader.readBits(2);
    if (frameType > SWITCH_FRAME) {
      throw new Error(`${label}: invalid frame_type ${frameType}`);
    }
    frameIsIntra = frameType === KEY_FRAME || frameType === INTRA_ONLY_FRAME;
    showFrame = reader.readBit() === 1;
    if (showFrame && sequence.decoderModelInfoPresent && !sequence.equalPictureInterval) {
      reader.skipBits(sequence.framePresentationTimeLength);
    }
    if (showFrame) {
      showableFrame = frameType !== KEY_FRAME;
    } else {
      showableFrame = reader.readBit() === 1;
    }
    if (frameType === SWITCH_FRAME || (frameType === KEY_FRAME && showFrame)) {
      errorResilientMode = true;
    } else {
      errorResilientMode = reader.readBit() === 1;
    }
  }

  if (frameType === KEY_FRAME && showFrame) {
    resetReferenceFrameOrderHints(refs);
  }
  const disableCdfUpdate = reader.readBit() === 1;
  const allowScreenContentTools = readAllowScreenContentTools(reader, sequence);
  let forceIntegerMv = readForceIntegerMv(reader, sequence, allowScreenContentTools);
  if (frameIsIntra) {
    forceIntegerMv = 1;
  }
  if (sequence.frameIdNumbersPresent) {
    reader.skipBits(sequence.frameIdLength);
  }
  const frameSizeOverrideFlag = readFrameSizeOverrideFlag(reader, sequence, frameType);
  const orderHint = sequence.orderHintBits === 0 ? 0 : reader.readBits(sequence.orderHintBits);
  let primaryRefFrame = PRIMARY_REF_NONE;
  if (!frameIsIntra && !errorResilientMode) {
    primaryRefFrame = reader.readBits(3);
  }
  if (sequence.decoderModelInfoPresent) {
    readBufferRemovalTimes(reader, sequence);
  }
  let refreshFrameFlags = 0;
  if (frameType === SWITCH_FRAME || (frameType === KEY_FRAME && showFrame)) {
    refreshFrameFlags = ALL_FRAMES;
  } else {
    refreshFrameFlags = reader.readBits(8);
  }
  if (!frameIsIntra || refreshFrameFlags !== ALL_FRAMES) {
    if (errorResilientMode && sequence.enableOrderHint) {
      readReferenceOrderHints(reader, sequence, refs);
    }
  }
  return {
    showExistingFrame: false,
    preamble: {
      frameType,
      frameIsIntra,
      showFrame,
      showableFrame,
      errorResilientMode,
      disableCdfUpdate,
      allowScreenContentTools,
      forceIntegerMv,
      frameSizeOverrideFlag,
      orderHint,
      primaryRefFrame,
      refreshFrameFlags,
    },
  };
}

/** superres_params() を読み取り、coded width と upscaled width を返す (§5.9.8) */
function readSuperresParams(
  reader: Av1BitReader,
  sequence: Av1SequenceState,
  frameWidth: number,
): { readonly frameWidth: number; readonly upscaledWidth: number } {
  const useSuperres = sequence.enableSuperres ? reader.readBit() === 1 : false;
  let superresDenom = 8;
  if (useSuperres) {
    superresDenom = reader.readBits(3) + 9;
  }
  const upscaledWidth = frameWidth;
  const scaledWidth = Math.floor(
    (upscaledWidth * 8 + Math.floor(superresDenom / 2)) / superresDenom,
  );
  return { frameWidth: scaledWidth, upscaledWidth };
}

/** compute_image_size() を計算する (§5.9.9) */
function computeImageDimensions(
  frameWidth: number,
  frameHeight: number,
): { readonly miCols: number; readonly miRows: number } {
  return {
    miCols: 2 * Math.floor((frameWidth + 7) / 8),
    miRows: 2 * Math.floor((frameHeight + 7) / 8),
  };
}

/** frame_size() を読み取る (§5.9.5) */
function readFrameSize(
  reader: Av1BitReader,
  sequence: Av1SequenceState,
  frameSizeOverrideFlag: boolean,
  label: string,
): Av1FrameDimensions {
  let frameWidth: number;
  let frameHeight: number;
  if (frameSizeOverrideFlag) {
    frameWidth = reader.readBits(sequence.frameWidthBits) + 1;
    frameHeight = reader.readBits(sequence.frameHeightBits) + 1;
    if (frameWidth > sequence.maxFrameWidth || frameHeight > sequence.maxFrameHeight) {
      throw new Error(
        `${label}: frame size ${frameWidth}x${frameHeight} exceeds sequence maximum ${sequence.maxFrameWidth}x${sequence.maxFrameHeight}`,
      );
    }
  } else {
    frameWidth = sequence.maxFrameWidth;
    frameHeight = sequence.maxFrameHeight;
  }
  const superres = readSuperresParams(reader, sequence, frameWidth);
  const image = computeImageDimensions(superres.frameWidth, frameHeight);
  return {
    frameWidth: superres.frameWidth,
    frameHeight,
    upscaledWidth: superres.upscaledWidth,
    renderWidth: 0,
    renderHeight: 0,
    miCols: image.miCols,
    miRows: image.miRows,
  };
}

/** render_size() を読み取る (§5.9.6) */
function readRenderSize(
  reader: Av1BitReader,
  upscaledWidth: number,
  frameHeight: number,
): { readonly renderWidth: number; readonly renderHeight: number } {
  const renderAndFrameSizeDifferent = reader.readBit() === 1;
  if (!renderAndFrameSizeDifferent) {
    return { renderWidth: upscaledWidth, renderHeight: frameHeight };
  }
  return {
    renderWidth: reader.readBits(16) + 1,
    renderHeight: reader.readBits(16) + 1,
  };
}

/** frame_size_with_refs() を読み取る (§5.9.7) */
function readFrameSizeWithRefs(
  reader: Av1BitReader,
  sequence: Av1SequenceState,
  refs: readonly Av1ReferenceFrame[],
  refFrameIdx: readonly number[],
  label: string,
): Av1FrameDimensions {
  let foundRef = false;
  let frameWidth = 0;
  let frameHeight = 0;
  let upscaledWidth = 0;
  let renderWidth = 0;
  let renderHeight = 0;
  for (let index = 0; index < REFS_PER_FRAME; index++) {
    if (reader.readBit() === 0) {
      continue;
    }
    const slot = requireFrameIndex(refFrameIdx, index, label);
    const reference = requireReferenceFrame(refs, slot);
    upscaledWidth = reference.upscaledWidth;
    frameWidth = upscaledWidth;
    frameHeight = reference.frameHeight;
    renderWidth = reference.renderWidth;
    renderHeight = reference.renderHeight;
    foundRef = true;
    break;
  }
  if (!foundRef) {
    const size = readFrameSize(reader, sequence, true, label);
    const render = readRenderSize(reader, size.upscaledWidth, size.frameHeight);
    return { ...size, ...render };
  }
  const superres = readSuperresParams(reader, sequence, frameWidth);
  const image = computeImageDimensions(superres.frameWidth, frameHeight);
  return {
    frameWidth: superres.frameWidth,
    frameHeight,
    upscaledWidth: superres.upscaledWidth,
    renderWidth,
    renderHeight,
    miCols: image.miCols,
    miRows: image.miRows,
  };
}

/**
 * set_frame_refs() を計算する (§7.8)
 *
 * last_frame_idx と gold_frame_idx から残りの参照フレームを order hint に基づいて
 * 決める。算出した全スロットが有効であることを確認する。
 */
function computeFrameRefs(
  sequence: Av1SequenceState,
  refs: readonly Av1ReferenceFrame[],
  lastFrameIdx: number,
  goldFrameIdx: number,
  orderHint: number,
  label: string,
): number[] {
  const lastReference = requireReferenceFrame(refs, lastFrameIdx);
  const goldReference = requireReferenceFrame(refs, goldFrameIdx);
  if (!lastReference.valid || !goldReference.valid) {
    throw new Error(
      `${label}: frame_refs_short_signaling refers to unavailable reference frame slots ${lastFrameIdx} and ${goldFrameIdx}`,
    );
  }
  const refFrameIdx: number[] = [-1, -1, -1, -1, -1, -1, -1];
  refFrameIdx[0] = lastFrameIdx;
  refFrameIdx[3] = goldFrameIdx;
  const usedFrame = [false, false, false, false, false, false, false, false];
  usedFrame[lastFrameIdx] = true;
  usedFrame[goldFrameIdx] = true;
  const curFrameHint = 1 << (sequence.orderHintBits - 1);
  const shiftedOrderHints: number[] = [];
  for (let index = 0; index < NUM_REF_FRAMES; index++) {
    shiftedOrderHints.push(
      curFrameHint +
        getRelativeDist(sequence, requireReferenceFrame(refs, index).orderHint, orderHint),
    );
  }
  const lastOrderHint = shiftedOrderHints[lastFrameIdx] ?? 0;
  const goldOrderHint = shiftedOrderHints[goldFrameIdx] ?? 0;
  if (lastOrderHint >= curFrameHint || goldOrderHint >= curFrameHint) {
    throw new Error(
      `${label}: frame_refs_short_signaling requires backward reference frames, got last ${lastOrderHint} and gold ${goldOrderHint} for current hint ${curFrameHint}`,
    );
  }
  const findLatestBackward = (): number => {
    let result = -1;
    let latestOrderHint = 0;
    for (let index = 0; index < NUM_REF_FRAMES; index++) {
      const hint = shiftedOrderHints[index] ?? 0;
      if (
        !(usedFrame[index] ?? false) &&
        hint >= curFrameHint &&
        (result < 0 || hint >= latestOrderHint)
      ) {
        result = index;
        latestOrderHint = hint;
      }
    }
    return result;
  };
  const findEarliestBackward = (): number => {
    let result = -1;
    let earliestOrderHint = 0;
    for (let index = 0; index < NUM_REF_FRAMES; index++) {
      const hint = shiftedOrderHints[index] ?? 0;
      if (
        !(usedFrame[index] ?? false) &&
        hint >= curFrameHint &&
        (result < 0 || hint < earliestOrderHint)
      ) {
        result = index;
        earliestOrderHint = hint;
      }
    }
    return result;
  };
  const findLatestForward = (): number => {
    let result = -1;
    let latestOrderHint = 0;
    for (let index = 0; index < NUM_REF_FRAMES; index++) {
      const hint = shiftedOrderHints[index] ?? 0;
      if (
        !(usedFrame[index] ?? false) &&
        hint < curFrameHint &&
        (result < 0 || hint >= latestOrderHint)
      ) {
        result = index;
        latestOrderHint = hint;
      }
    }
    return result;
  };
  const altref = findLatestBackward();
  if (altref >= 0) {
    refFrameIdx[6] = altref;
    usedFrame[altref] = true;
  }
  const bwdref = findEarliestBackward();
  if (bwdref >= 0) {
    refFrameIdx[4] = bwdref;
    usedFrame[bwdref] = true;
  }
  const altref2 = findEarliestBackward();
  if (altref2 >= 0) {
    refFrameIdx[5] = altref2;
    usedFrame[altref2] = true;
  }
  for (const refFrame of [1, 2, 4, 5, 6]) {
    if ((refFrameIdx[refFrame] ?? -1) >= 0) {
      continue;
    }
    const forward = findLatestForward();
    if (forward >= 0) {
      refFrameIdx[refFrame] = forward;
      usedFrame[forward] = true;
    }
  }
  let earliest = -1;
  let earliestOrderHint = 0;
  for (let index = 0; index < NUM_REF_FRAMES; index++) {
    const hint = shiftedOrderHints[index] ?? 0;
    if (earliest < 0 || hint < earliestOrderHint) {
      earliest = index;
      earliestOrderHint = hint;
    }
  }
  for (let index = 0; index < REFS_PER_FRAME; index++) {
    if ((refFrameIdx[index] ?? -1) < 0) {
      refFrameIdx[index] = earliest;
    }
  }
  for (let index = 0; index < REFS_PER_FRAME; index++) {
    const slot = refFrameIdx[index];
    if (slot === undefined || !requireReferenceFrame(refs, slot).valid) {
      throw new Error(
        `${label}: frame_refs_short_signaling selected unavailable reference frame slot ${String(slot)}`,
      );
    }
  }
  return refFrameIdx;
}

/** inter frame の参照フレームインデックスと寸法を読み取る (§5.9.2) */
function readInterFrameReferenceInfo(
  reader: Av1BitReader,
  sequence: Av1SequenceState,
  refs: Av1ReferenceFrame[],
  frameSizeOverrideFlag: boolean,
  errorResilientMode: boolean,
  orderHint: number,
  forceIntegerMv: number,
  label: string,
): Av1InterFrameReferenceInfo {
  let frameRefsShortSignaling = false;
  let refFrameIdx: readonly number[] = NO_REF_FRAME_INDICES;
  if (sequence.enableOrderHint) {
    frameRefsShortSignaling = reader.readBit() === 1;
    if (frameRefsShortSignaling) {
      const lastFrameIdx = reader.readBits(3);
      const goldFrameIdx = reader.readBits(3);
      refFrameIdx = computeFrameRefs(sequence, refs, lastFrameIdx, goldFrameIdx, orderHint, label);
    }
  }
  if (!frameRefsShortSignaling) {
    const explicitIndices: number[] = [];
    for (let index = 0; index < REFS_PER_FRAME; index++) {
      explicitIndices.push(reader.readBits(3));
      if (sequence.frameIdNumbersPresent) {
        reader.skipBits(sequence.deltaFrameIdLength);
      }
    }
    refFrameIdx = explicitIndices;
  } else {
    for (let index = 0; index < REFS_PER_FRAME; index++) {
      if (sequence.frameIdNumbersPresent) {
        reader.skipBits(sequence.deltaFrameIdLength);
      }
    }
  }
  for (let index = 0; index < REFS_PER_FRAME; index++) {
    const slot = requireFrameIndex(refFrameIdx, index, label);
    if (!requireReferenceFrame(refs, slot).valid) {
      throw new Error(
        `${label}: ref_frame_idx[${index}] refers to unavailable reference frame slot ${slot}`,
      );
    }
  }
  let dimensions: Av1FrameDimensions;
  if (frameSizeOverrideFlag && !errorResilientMode) {
    dimensions = readFrameSizeWithRefs(reader, sequence, refs, refFrameIdx, label);
  } else {
    const size = readFrameSize(reader, sequence, frameSizeOverrideFlag, label);
    const render = readRenderSize(reader, size.upscaledWidth, size.frameHeight);
    dimensions = { ...size, ...render };
  }
  let allowHighPrecisionMv = false;
  if (forceIntegerMv === 0) {
    allowHighPrecisionMv = reader.readBit() === 1;
  }
  const isFilterSwitchable = reader.readBit() === 1;
  if (!isFilterSwitchable) {
    reader.skipBits(2);
  }
  reader.skipBits(1);
  if (!errorResilientMode && sequence.enableRefFrameMvs) {
    reader.skipBits(1);
  }
  return { refFrameIdx, dimensions, allowHighPrecisionMv };
}

/** tile_info() の tile_log2() を計算する (§5.9.16) */
function tileLog2(blockSize: number, target: number): number {
  let value = 0;
  while (blockSize << value < target) {
    value++;
  }
  return value;
}

/** tile_info() を読み取る (§5.9.15) */
function readTileInfo(
  reader: Av1BitReader,
  sequence: Av1SequenceState,
  frameWidth: number,
  frameHeight: number,
  label: string,
): Av1TileLayout {
  const dimensions = computeImageDimensions(frameWidth, frameHeight);
  const sbCols = sequence.use128x128Superblock
    ? (dimensions.miCols + 31) >> 5
    : (dimensions.miCols + 15) >> 4;
  const sbRows = sequence.use128x128Superblock
    ? (dimensions.miRows + 31) >> 5
    : (dimensions.miRows + 15) >> 4;
  if (sbCols <= 0 || sbRows <= 0) {
    throw new Error(
      `${label}: invalid tile geometry ${sbCols}x${sbRows} for frame ${frameWidth}x${frameHeight}`,
    );
  }
  const sbShift = sequence.use128x128Superblock ? 5 : 4;
  const sbSize = sbShift + 2;
  const maxTileWidthSb = MAX_TILE_WIDTH >> sbSize;
  let maxTileAreaSb = MAX_TILE_AREA >> (2 * sbSize);
  const minLog2TileCols = tileLog2(maxTileWidthSb, sbCols);
  const maxLog2TileCols = tileLog2(1, Math.min(sbCols, MAX_TILE_COLS));
  const maxLog2TileRows = tileLog2(1, Math.min(sbRows, MAX_TILE_ROWS));
  const minLog2Tiles = Math.max(minLog2TileCols, tileLog2(maxTileAreaSb, sbRows * sbCols));
  const uniformTileSpacingFlag = reader.readBit() === 1;
  let tileCols = 0;
  let tileRows = 0;
  let tileColsLog2 = 0;
  let tileRowsLog2 = 0;
  if (uniformTileSpacingFlag) {
    tileColsLog2 = minLog2TileCols;
    while (tileColsLog2 < maxLog2TileCols) {
      if (reader.readBit() === 0) {
        break;
      }
      tileColsLog2++;
    }
    const tileWidthSb = (sbCols + (1 << tileColsLog2) - 1) >> tileColsLog2;
    for (let startSb = 0; startSb < sbCols; startSb += tileWidthSb) {
      tileCols++;
    }
    const minLog2TileRows = Math.max(minLog2Tiles - tileColsLog2, 0);
    tileRowsLog2 = minLog2TileRows;
    while (tileRowsLog2 < maxLog2TileRows) {
      if (reader.readBit() === 0) {
        break;
      }
      tileRowsLog2++;
    }
    const tileHeightSb = (sbRows + (1 << tileRowsLog2) - 1) >> tileRowsLog2;
    for (let startSb = 0; startSb < sbRows; startSb += tileHeightSb) {
      tileRows++;
    }
  } else {
    let widestTileSb = 0;
    let startSb = 0;
    for (; startSb < sbCols; tileCols++) {
      const maxWidth = Math.min(sbCols - startSb, maxTileWidthSb);
      const widthInSbsMinus1 = reader.readNs(maxWidth);
      const sizeSb = widthInSbsMinus1 + 1;
      widestTileSb = Math.max(sizeSb, widestTileSb);
      startSb += sizeSb;
    }
    tileColsLog2 = tileLog2(1, tileCols);
    if (minLog2Tiles > 0) {
      maxTileAreaSb = (sbRows * sbCols) >> (minLog2Tiles + 1);
    } else {
      maxTileAreaSb = sbRows * sbCols;
    }
    const maxTileHeightSb = Math.max(Math.floor(maxTileAreaSb / widestTileSb), 1);
    startSb = 0;
    for (; startSb < sbRows; tileRows++) {
      const maxHeight = Math.min(sbRows - startSb, maxTileHeightSb);
      const heightInSbsMinus1 = reader.readNs(maxHeight);
      const sizeSb = heightInSbsMinus1 + 1;
      startSb += sizeSb;
    }
    tileRowsLog2 = tileLog2(1, tileRows);
  }
  if (tileCols <= 0 || tileRows <= 0) {
    throw new Error(`${label}: invalid tile count ${tileCols}x${tileRows}`);
  }
  if (tileCols > MAX_TILE_COLS || tileRows > MAX_TILE_ROWS) {
    throw new Error(
      `${label}: tile count ${tileCols}x${tileRows} exceeds limit ${MAX_TILE_COLS}x${MAX_TILE_ROWS}`,
    );
  }
  let tileSizeBytes = 0;
  if (tileColsLog2 > 0 || tileRowsLog2 > 0) {
    reader.skipBits(tileRowsLog2 + tileColsLog2);
    tileSizeBytes = reader.readBits(2) + 1;
  }
  const numTiles = tileCols * tileRows;
  if (numTiles <= 0 || numTiles > MAX_TILE_COLS * MAX_TILE_ROWS) {
    throw new Error(`${label}: invalid tile count ${numTiles}`);
  }
  return {
    tileCols,
    tileRows,
    tileColsLog2,
    tileRowsLog2,
    tileSizeBytes,
    numTiles,
  };
}

/** quantization_params() を読み取る (§5.9.12) */
function readQuantizationParams(
  reader: Av1BitReader,
  sequence: Av1SequenceState,
): {
  readonly baseQIdx: number;
  readonly deltaQYDc: number;
  readonly deltaQUDc: number;
  readonly deltaQUAc: number;
  readonly deltaQVDc: number;
  readonly deltaQVAc: number;
} {
  const readDeltaQ = (): number => {
    if (reader.readBit() === 0) {
      return 0;
    }
    return reader.readSu(7);
  };
  const baseQIdx = reader.readBits(8);
  const deltaQYDc = readDeltaQ();
  let deltaQUDc = 0;
  let deltaQUAc = 0;
  let deltaQVDc = 0;
  let deltaQVAc = 0;
  if (sequence.numPlanes > 1) {
    let diffUvDelta = false;
    if (sequence.separateUvDeltaQ) {
      diffUvDelta = reader.readBit() === 1;
    }
    deltaQUDc = readDeltaQ();
    deltaQUAc = readDeltaQ();
    if (diffUvDelta) {
      deltaQVDc = readDeltaQ();
      deltaQVAc = readDeltaQ();
    } else {
      deltaQVDc = deltaQUDc;
      deltaQVAc = deltaQUAc;
    }
  }
  const usingQmatrix = reader.readBit() === 1;
  if (usingQmatrix) {
    reader.skipBits(4);
    reader.skipBits(4);
    if (sequence.separateUvDeltaQ) {
      reader.skipBits(4);
    }
  }
  return { baseQIdx, deltaQYDc, deltaQUDc, deltaQUAc, deltaQVDc, deltaQVAc };
}

/** segmentation_params() を読み取る (§5.9.14) */
function readSegmentationParams(
  reader: Av1BitReader,
  primaryRefFrame: number,
  current: Av1SegmentationState,
): Av1SegmentationState {
  const segmentationEnabled = reader.readBit() === 1;
  if (!segmentationEnabled) {
    return createEmptySegmentation();
  }
  let segmentationUpdateData = true;
  if (primaryRefFrame !== PRIMARY_REF_NONE) {
    const segmentationUpdateMap = reader.readBit() === 1;
    if (segmentationUpdateMap) {
      reader.skipBits(1);
    }
    segmentationUpdateData = reader.readBit() === 1;
  }
  if (!segmentationUpdateData) {
    return current;
  }
  const altQEnabled = current.altQEnabled.slice();
  const altQData = current.altQData.slice();
  for (let segmentId = 0; segmentId < MAX_SEGMENTS; segmentId++) {
    for (let feature = 0; feature < SEG_LVL_MAX; feature++) {
      const featureEnabled = reader.readBit() === 1;
      let featureValue = 0;
      if (featureEnabled) {
        const bits = SEGMENTATION_FEATURE_BITS[feature] ?? 0;
        const limit = SEGMENTATION_FEATURE_MAX[feature] ?? 0;
        if (bits > 0) {
          if (SEGMENTATION_FEATURE_SIGNED[feature] ?? false) {
            featureValue = clip3(-limit, limit, reader.readSu(1 + bits));
          } else {
            featureValue = clip3(0, limit, reader.readBits(bits));
          }
        }
      }
      if (feature === 0) {
        altQEnabled[segmentId] = featureEnabled;
        altQData[segmentId] = featureValue;
      }
    }
  }
  return { altQEnabled, altQData };
}

/** delta_q_params() を読み取り、delta_q_present を返す (§5.9.17) */
function readDeltaQParams(reader: Av1BitReader, baseQIdx: number): boolean {
  let deltaQPresent = false;
  if (baseQIdx > 0) {
    deltaQPresent = reader.readBit() === 1;
  }
  if (deltaQPresent) {
    reader.skipBits(2);
  }
  return deltaQPresent;
}

/** delta_lf_params() を読み取る (§5.9.18) */
function readDeltaLfParams(
  reader: Av1BitReader,
  deltaQPresent: boolean,
  allowIntrabc: boolean,
): void {
  if (!deltaQPresent) {
    return;
  }
  let deltaLfPresent = false;
  if (!allowIntrabc) {
    deltaLfPresent = reader.readBit() === 1;
  }
  if (deltaLfPresent) {
    reader.skipBits(2);
    reader.skipBits(1);
  }
}

/** CodedLossless を判定する (§5.9.2) */
function computeCodedLossless(
  segmentation: Av1SegmentationState,
  quantization: {
    readonly baseQIdx: number;
    readonly deltaQYDc: number;
    readonly deltaQUDc: number;
    readonly deltaQUAc: number;
    readonly deltaQVDc: number;
    readonly deltaQVAc: number;
  },
): boolean {
  if (
    quantization.deltaQYDc !== 0 ||
    quantization.deltaQUDc !== 0 ||
    quantization.deltaQUAc !== 0 ||
    quantization.deltaQVDc !== 0 ||
    quantization.deltaQVAc !== 0
  ) {
    return false;
  }
  for (let segmentId = 0; segmentId < MAX_SEGMENTS; segmentId++) {
    let qindex = quantization.baseQIdx;
    if (segmentation.altQEnabled[segmentId] ?? false) {
      const data = segmentation.altQData[segmentId] ?? 0;
      qindex = clip3(0, 255, quantization.baseQIdx + data);
    }
    if (qindex !== 0) {
      return false;
    }
  }
  return true;
}

/** loop_filter_params() を読み取る (§5.9.11) */
function readLoopFilterParams(
  reader: Av1BitReader,
  sequence: Av1SequenceState,
  codedLossless: boolean,
  allowIntrabc: boolean,
): void {
  if (codedLossless || allowIntrabc) {
    return;
  }
  const level0 = reader.readBits(6);
  const level1 = reader.readBits(6);
  if (sequence.numPlanes > 1 && (level0 !== 0 || level1 !== 0)) {
    reader.skipBits(6);
    reader.skipBits(6);
  }
  reader.skipBits(3);
  const deltaEnabled = reader.readBit() === 1;
  if (!deltaEnabled) {
    return;
  }
  const deltaUpdate = reader.readBit() === 1;
  if (!deltaUpdate) {
    return;
  }
  for (let index = 0; index < TOTAL_REFS_PER_FRAME; index++) {
    if (reader.readBit() === 1) {
      reader.skipBits(7);
    }
  }
  for (let index = 0; index < 2; index++) {
    if (reader.readBit() === 1) {
      reader.skipBits(7);
    }
  }
}

/** cdef_params() を読み取る (§5.9.19) */
function readCdefParams(
  reader: Av1BitReader,
  sequence: Av1SequenceState,
  codedLossless: boolean,
  allowIntrabc: boolean,
): void {
  if (codedLossless || allowIntrabc || !sequence.enableCdef) {
    return;
  }
  reader.skipBits(2);
  const cdefBits = reader.readBits(2);
  for (let index = 0; index < 1 << cdefBits; index++) {
    reader.skipBits(4);
    reader.skipBits(2);
    if (sequence.numPlanes > 1) {
      reader.skipBits(4);
      reader.skipBits(2);
    }
  }
}

/** lr_params() を読み取る (§5.9.20) */
function readLoopRestorationParams(
  reader: Av1BitReader,
  sequence: Av1SequenceState,
  allLossless: boolean,
  allowIntrabc: boolean,
): void {
  if (allLossless || allowIntrabc || !sequence.enableRestoration) {
    return;
  }
  let usesLr = false;
  let usesChromaLr = false;
  for (let plane = 0; plane < sequence.numPlanes; plane++) {
    const lrType = reader.readBits(2);
    if (lrType !== 0) {
      usesLr = true;
      if (plane > 0) {
        usesChromaLr = true;
      }
    }
  }
  if (!usesLr) {
    return;
  }
  if (sequence.use128x128Superblock) {
    reader.skipBits(1);
  } else {
    const lrUnitShift = reader.readBit() === 1;
    if (lrUnitShift) {
      reader.skipBits(1);
    }
  }
  if (sequence.subsamplingX && sequence.subsamplingY && usesChromaLr) {
    reader.skipBits(1);
  }
}

/** read_tx_mode() を読み取る (§5.9.21) */
function readTxMode(reader: Av1BitReader, codedLossless: boolean): void {
  if (!codedLossless) {
    reader.skipBits(1);
  }
}

/** skip_mode_params() を読み取る (§5.9.22) */
function readSkipModeParams(
  reader: Av1BitReader,
  sequence: Av1SequenceState,
  refs: readonly Av1ReferenceFrame[],
  refFrameIdx: readonly number[],
  frameIsIntra: boolean,
  referenceSelect: boolean,
  orderHint: number,
): void {
  if (frameIsIntra || !referenceSelect || !sequence.enableOrderHint) {
    return;
  }
  let forwardIdx = -1;
  let forwardHint = 0;
  let backwardIdx = -1;
  let backwardHint = 0;
  for (let index = 0; index < REFS_PER_FRAME; index++) {
    const slot = refFrameIdx[index];
    if (slot === undefined) {
      continue;
    }
    const refHint = requireReferenceFrame(refs, slot).orderHint;
    const relativeToCurrent = getRelativeDist(sequence, refHint, orderHint);
    if (relativeToCurrent < 0) {
      if (forwardIdx < 0 || getRelativeDist(sequence, refHint, forwardHint) > 0) {
        forwardIdx = index;
        forwardHint = refHint;
      }
    } else if (relativeToCurrent > 0) {
      if (backwardIdx < 0 || getRelativeDist(sequence, refHint, backwardHint) < 0) {
        backwardIdx = index;
        backwardHint = refHint;
      }
    }
  }
  let skipModeAllowed = false;
  if (forwardIdx < 0) {
    skipModeAllowed = false;
  } else if (backwardIdx >= 0) {
    skipModeAllowed = true;
  } else {
    let secondForwardIdx = -1;
    let secondForwardHint = 0;
    for (let index = 0; index < REFS_PER_FRAME; index++) {
      const slot = refFrameIdx[index];
      if (slot === undefined) {
        continue;
      }
      const refHint = requireReferenceFrame(refs, slot).orderHint;
      if (getRelativeDist(sequence, refHint, forwardHint) < 0) {
        if (secondForwardIdx < 0 || getRelativeDist(sequence, refHint, secondForwardHint) > 0) {
          secondForwardIdx = index;
          secondForwardHint = refHint;
        }
      }
    }
    skipModeAllowed = secondForwardIdx >= 0;
  }
  if (skipModeAllowed) {
    reader.skipBits(1);
  }
}

/** decode_subexp() のビット消費を読み取る (§5.9.28) */
function skipDecodeSubexp(reader: Av1BitReader, numSyms: number, label: string): void {
  let i = 0;
  let mk = 0;
  const k = 3;
  for (let guard = 0; guard < 32; guard++) {
    const b2 = i > 0 ? k + i - 1 : k;
    const a = 1 << b2;
    if (numSyms <= mk + 3 * a) {
      reader.readNs(numSyms - mk);
      return;
    }
    const subexpMoreBits = reader.readBit() === 1;
    if (subexpMoreBits) {
      i++;
      mk += a;
    } else {
      reader.skipBits(b2);
      return;
    }
  }
  throw new Error(`${label}: global motion subexponential decoding did not terminate`);
}

/** read_global_param() のビット消費を読み取る (§5.9.25) */
function skipGlobalParam(
  reader: Av1BitReader,
  type: number,
  index: number,
  allowHighPrecisionMv: boolean,
  label: string,
): void {
  let absBits = GM_ABS_ALPHA_BITS;
  if (index < 2) {
    if (type === TRANSLATION) {
      absBits = GM_ABS_TRANS_ONLY_BITS - (allowHighPrecisionMv ? 0 : 1);
    } else {
      absBits = GM_ABS_TRANS_BITS;
    }
  }
  const mx = 1 << absBits;
  skipDecodeSubexp(reader, 2 * mx + 1, label);
}

/** global_motion_params() を読み取る (§5.9.24) */
function readGlobalMotionParams(
  reader: Av1BitReader,
  frameIsIntra: boolean,
  allowHighPrecisionMv: boolean,
  label: string,
): void {
  if (frameIsIntra) {
    return;
  }
  for (let ref = 0; ref < REFS_PER_FRAME; ref++) {
    const isGlobal = reader.readBit() === 1;
    let type = 0;
    if (isGlobal) {
      const isRotZoom = reader.readBit() === 1;
      if (isRotZoom) {
        type = ROTZOOM;
      } else {
        const isTranslation = reader.readBit() === 1;
        type = isTranslation ? TRANSLATION : AFFINE;
      }
    }
    if (type >= ROTZOOM) {
      skipGlobalParam(reader, type, 2, allowHighPrecisionMv, label);
      skipGlobalParam(reader, type, 3, allowHighPrecisionMv, label);
      if (type === AFFINE) {
        skipGlobalParam(reader, type, 4, allowHighPrecisionMv, label);
        skipGlobalParam(reader, type, 5, allowHighPrecisionMv, label);
      }
    }
    if (type >= TRANSLATION) {
      skipGlobalParam(reader, type, 0, allowHighPrecisionMv, label);
      skipGlobalParam(reader, type, 1, allowHighPrecisionMv, label);
    }
  }
}

/** film_grain_params() を読み取る (§5.9.30) */
function readFilmGrainParams(
  reader: Av1BitReader,
  sequence: Av1SequenceState,
  frameType: number,
  showFrame: boolean,
  showableFrame: boolean,
): void {
  if (!sequence.filmGrainParamsPresent || (!showFrame && !showableFrame)) {
    return;
  }
  if (reader.readBit() === 0) {
    return;
  }
  reader.skipBits(16);
  let updateGrain = true;
  if (frameType === INTER_FRAME) {
    updateGrain = reader.readBit() === 1;
  }
  if (!updateGrain) {
    reader.skipBits(3);
    return;
  }
  const numYPoints = reader.readBits(4);
  reader.skipBits(16 * numYPoints);
  let chromaScalingFromLuma = false;
  if (!sequence.monoChrome) {
    chromaScalingFromLuma = reader.readBit() === 1;
  }
  let numCbPoints = 0;
  let numCrPoints = 0;
  const chromaPointsOmitted =
    sequence.monoChrome ||
    chromaScalingFromLuma ||
    (sequence.subsamplingX && sequence.subsamplingY && numYPoints === 0);
  if (!chromaPointsOmitted) {
    numCbPoints = reader.readBits(4);
    reader.skipBits(16 * numCbPoints);
    numCrPoints = reader.readBits(4);
    reader.skipBits(16 * numCrPoints);
  }
  reader.skipBits(2);
  const arCoeffLag = reader.readBits(2);
  const numPosLuma = 2 * arCoeffLag * (arCoeffLag + 1);
  const numPosChroma = numYPoints > 0 ? numPosLuma + 1 : numPosLuma;
  if (numYPoints > 0) {
    reader.skipBits(8 * numPosLuma);
  }
  if (chromaScalingFromLuma || numCbPoints > 0) {
    reader.skipBits(8 * numPosChroma);
  }
  if (chromaScalingFromLuma || numCrPoints > 0) {
    reader.skipBits(8 * numPosChroma);
  }
  reader.skipBits(2);
  reader.skipBits(2);
  if (numCbPoints > 0) {
    reader.skipBits(8 + 8 + 9);
  }
  if (numCrPoints > 0) {
    reader.skipBits(8 + 8 + 9);
  }
  reader.skipBits(1);
  reader.skipBits(1);
}

/** frame header 全体を読み取る (§5.9.2) */
function readFrameHeader(
  reader: Av1BitReader,
  state: Av1ParserState,
  label: string,
): Av1FrameHeader {
  const sequence = state.sequence;
  if (sequence === null) {
    throw new Error(`${label}: sequence header is required before a frame header`);
  }
  const refs = state.refs;
  const preambleResult = readFrameHeaderPreamble(reader, sequence, refs, label);
  if (preambleResult.showExistingFrame) {
    return preambleResult.header;
  }
  const preamble = preambleResult.preamble;
  let dimensions: Av1FrameDimensions;
  let allowHighPrecisionMv = false;
  let allowIntrabc = false;
  let refFrameIdx: readonly number[] = NO_REF_FRAME_INDICES;
  if (preamble.frameIsIntra) {
    dimensions = readFrameSize(reader, sequence, preamble.frameSizeOverrideFlag, label);
    const render = readRenderSize(reader, dimensions.upscaledWidth, dimensions.frameHeight);
    dimensions = { ...dimensions, ...render };
    if (preamble.allowScreenContentTools && dimensions.upscaledWidth === dimensions.frameWidth) {
      allowIntrabc = reader.readBit() === 1;
    }
  } else {
    const referenceInfo = readInterFrameReferenceInfo(
      reader,
      sequence,
      refs,
      preamble.frameSizeOverrideFlag,
      preamble.errorResilientMode,
      preamble.orderHint,
      preamble.forceIntegerMv,
      label,
    );
    refFrameIdx = referenceInfo.refFrameIdx;
    dimensions = referenceInfo.dimensions;
    allowHighPrecisionMv = referenceInfo.allowHighPrecisionMv;
  }
  if (!sequence.reducedStillPictureHeader && !preamble.disableCdfUpdate) {
    reader.skipBits(1);
  }
  let segmentation = createEmptySegmentation();
  if (preamble.primaryRefFrame !== PRIMARY_REF_NONE) {
    const primarySlot = requireFrameIndex(refFrameIdx, preamble.primaryRefFrame, label);
    segmentation = requireReferenceFrame(refs, primarySlot).segmentation;
  }
  const tileLayout = readTileInfo(
    reader,
    sequence,
    dimensions.frameWidth,
    dimensions.frameHeight,
    label,
  );
  const quantization = readQuantizationParams(reader, sequence);
  segmentation = readSegmentationParams(reader, preamble.primaryRefFrame, segmentation);
  const deltaQPresent = readDeltaQParams(reader, quantization.baseQIdx);
  readDeltaLfParams(reader, deltaQPresent, allowIntrabc);
  const codedLossless = computeCodedLossless(segmentation, quantization);
  const allLossless = codedLossless && dimensions.frameWidth === dimensions.upscaledWidth;
  readLoopFilterParams(reader, sequence, codedLossless, allowIntrabc);
  readCdefParams(reader, sequence, codedLossless, allowIntrabc);
  readLoopRestorationParams(reader, sequence, allLossless, allowIntrabc);
  readTxMode(reader, codedLossless);
  const referenceSelect = preamble.frameIsIntra ? false : reader.readBit() === 1;
  readSkipModeParams(
    reader,
    sequence,
    refs,
    refFrameIdx,
    preamble.frameIsIntra,
    referenceSelect,
    preamble.orderHint,
  );
  if (!preamble.frameIsIntra && !preamble.errorResilientMode && sequence.enableWarpedMotion) {
    reader.skipBits(1);
  }
  reader.skipBits(1);
  readGlobalMotionParams(reader, preamble.frameIsIntra, allowHighPrecisionMv, label);
  readFilmGrainParams(
    reader,
    sequence,
    preamble.frameType,
    preamble.showFrame,
    preamble.showableFrame,
  );
  return {
    showExistingFrame: false,
    frameToShowMapIdx: 0,
    frameType: preamble.frameType,
    showFrame: preamble.showFrame,
    showableFrame: preamble.showableFrame,
    errorResilientMode: preamble.errorResilientMode,
    refreshFrameFlags: preamble.refreshFrameFlags,
    orderHint: preamble.orderHint,
    upscaledWidth: dimensions.upscaledWidth,
    frameHeight: dimensions.frameHeight,
    renderWidth: dimensions.renderWidth,
    renderHeight: dimensions.renderHeight,
    tileLayout,
    segmentation,
  };
}

/** 1 つの tile の範囲を記録する */
function recordTileProtectedRange(
  ranges: Av1ProtectedRange[],
  tileStart: number,
  tileSize: number,
): void {
  const protectedBytes = Math.floor(tileSize / PROTECTED_BLOCK_SIZE) * PROTECTED_BLOCK_SIZE;
  if (protectedBytes === 0) {
    return;
  }
  ranges.push({
    start: tileStart + tileSize - protectedBytes,
    end: tileStart + tileSize,
  });
}

/** tile_group_obu() を読み取る (§5.11.1) */
function readTileGroup(
  reader: Av1BitReader,
  pending: Av1PendingFrame,
  payloadStart: number,
  ranges: Av1ProtectedRange[],
  insideFrameObu: boolean,
  label: string,
): void {
  const tileLayout = pending.header.tileLayout;
  if (tileLayout === null) {
    throw new Error(`${label}: tile group is not allowed for a frame without tiles`);
  }
  const numTiles = tileLayout.numTiles;
  let tileStartAndEndPresent = false;
  if (numTiles > 1) {
    tileStartAndEndPresent = reader.readBit() === 1;
    if (insideFrameObu && tileStartAndEndPresent) {
      throw new Error(`${label}: tile_start_and_end_present_flag must be 0 in OBU_FRAME`);
    }
  }
  let tileGroupStart = 0;
  let tileGroupEnd = numTiles - 1;
  if (numTiles > 1 && tileStartAndEndPresent) {
    const tileBits = tileLayout.tileColsLog2 + tileLayout.tileRowsLog2;
    tileGroupStart = reader.readBits(tileBits);
    tileGroupEnd = reader.readBits(tileBits);
  }
  reader.alignToByte();
  if (tileGroupEnd < tileGroupStart) {
    throw new Error(`${label}: tg_end ${tileGroupEnd} is less than tg_start ${tileGroupStart}`);
  }
  if (tileGroupEnd >= numTiles) {
    throw new Error(`${label}: tg_end ${tileGroupEnd} exceeds tile count ${numTiles}`);
  }
  if (tileGroupStart !== pending.nextTile) {
    throw new Error(
      `${label}: tg_start ${tileGroupStart} does not match expected tile ${pending.nextTile}`,
    );
  }
  let remainingBytes = reader.remainingBytes;
  for (let tileNum = tileGroupStart; tileNum <= tileGroupEnd; tileNum++) {
    const lastTile = tileNum === tileGroupEnd;
    let tileSize = remainingBytes;
    if (!lastTile) {
      if (tileLayout.tileSizeBytes === 0) {
        throw new Error(`${label}: tile size field is unavailable for multiple tiles`);
      }
      if (remainingBytes < tileLayout.tileSizeBytes) {
        throw new Error(
          `${label}: truncated tile size for tile ${tileNum}: expected ${tileLayout.tileSizeBytes} bytes, got ${remainingBytes}`,
        );
      }
      const tileSizeMinus1 = reader.readLe(tileLayout.tileSizeBytes);
      tileSize = tileSizeMinus1 + 1;
      const availableForTile = remainingBytes - tileLayout.tileSizeBytes;
      if (tileSize > availableForTile) {
        throw new Error(
          `${label}: tile ${tileNum} size ${tileSize} exceeds remaining tile group bytes ${availableForTile}`,
        );
      }
      remainingBytes = availableForTile - tileSize;
    } else {
      remainingBytes = 0;
    }
    if (tileSize <= 0) {
      throw new Error(`${label}: tile ${tileNum} has zero size`);
    }
    const tileStart = payloadStart + reader.bytePosition;
    recordTileProtectedRange(ranges, tileStart, tileSize);
    reader.skipBits(tileSize * 8);
  }
  pending.nextTile = tileGroupEnd + 1;
}

/** フレームの復号完了時の参照フレーム更新を行う (§7.4 と §7.20) */
function completeFrame(state: Av1ParserState, header: Av1FrameHeader): void {
  if (header.showExistingFrame && header.frameType !== KEY_FRAME) {
    return;
  }
  for (let index = 0; index < NUM_REF_FRAMES; index++) {
    if (((header.refreshFrameFlags >> index) & 1) === 0) {
      continue;
    }
    state.refs[index] = {
      valid: true,
      frameType: header.frameType,
      orderHint: header.orderHint,
      upscaledWidth: header.upscaledWidth,
      frameHeight: header.frameHeight,
      renderWidth: header.renderWidth,
      renderHeight: header.renderHeight,
      segmentation: header.segmentation,
    };
  }
}

/** OBU header と obu_size を読み取った結果 */
interface Av1ObuLocation {
  readonly type: number;
  readonly hasSizeField: boolean;
  readonly payloadStart: number;
  readonly payloadEnd: number;
  readonly nextOffset: number;
}

/** OBU header と obu_size を読み取る (§5.3.1 と §5.3.2) */
function readObuLocation(sample: Uint8Array, offset: number): Av1ObuLocation {
  const label = `invalid AV1 OBU at sample offset ${offset}`;
  const headerByte = requireSampleByte(sample, offset, label);
  const forbiddenBit = (headerByte >> 7) & 1;
  const type = (headerByte >> 3) & 0x0f;
  const extensionFlag = (headerByte >> 2) & 1;
  const hasSizeField = ((headerByte >> 1) & 1) === 1;
  const reservedBit = headerByte & 1;
  if (forbiddenBit !== 0) {
    throw new Error(`${label}: forbidden bit must be 0`);
  }
  if (reservedBit !== 0) {
    throw new Error(`${label}: obu_reserved_1bit must be 0`);
  }
  let position = offset + 1;
  if (extensionFlag === 1) {
    const extensionByte = requireSampleByte(sample, position, label);
    position++;
    const temporalId = (extensionByte >> 5) & 0x07;
    const spatialId = (extensionByte >> 3) & 0x03;
    const extensionReserved = extensionByte & 0x07;
    if (extensionReserved !== 0) {
      throw new Error(`${label}: obu_extension_header reserved bits are ${extensionReserved}`);
    }
    if (temporalId !== 0 || spatialId !== 0) {
      throw new Error(
        `${label}: unsupported scalability temporal_id ${temporalId} and spatial_id ${spatialId}`,
      );
    }
  }
  if (!hasSizeField) {
    return {
      type,
      hasSizeField: false,
      payloadStart: position,
      payloadEnd: sample.length,
      nextOffset: sample.length,
    };
  }
  const leb128 = readLeb128FromBytes(sample, position, label);
  const payloadStart = leb128.nextOffset;
  const availableBytes = sample.length - payloadStart;
  if (leb128.value > availableBytes) {
    throw new Error(
      `${label}: obu_size ${leb128.value} exceeds remaining sample bytes ${availableBytes}`,
    );
  }
  return {
    type,
    hasSizeField: true,
    payloadStart,
    payloadEnd: payloadStart + leb128.value,
    nextOffset: payloadStart + leb128.value,
  };
}

/** OBU の種別名を返す */
function obuTypeName(type: number): string {
  switch (type) {
    case OBU_SEQUENCE_HEADER:
      return "OBU_SEQUENCE_HEADER";
    case OBU_TEMPORAL_DELIMITER:
      return "OBU_TEMPORAL_DELIMITER";
    case OBU_FRAME_HEADER:
      return "OBU_FRAME_HEADER";
    case OBU_TILE_GROUP:
      return "OBU_TILE_GROUP";
    case OBU_METADATA:
      return "OBU_METADATA";
    case OBU_FRAME:
      return "OBU_FRAME";
    case OBU_REDUNDANT_FRAME_HEADER:
      return "OBU_REDUNDANT_FRAME_HEADER";
    case OBU_TILE_LIST:
      return "OBU_TILE_LIST";
    case OBU_PADDING:
      return "OBU_PADDING";
    default:
      return `OBU_RESERVED_${type}`;
  }
}

/** 1 つの OBU を解析し、次の OBU の位置を返す */
function parseObu(
  sample: Uint8Array,
  state: Av1ParserState,
  offset: number,
  ranges: Av1ProtectedRange[],
): number {
  const label = `invalid AV1 OBU at sample offset ${offset}`;
  const obu = readObuLocation(sample, offset);
  const payload = sample.subarray(obu.payloadStart, obu.payloadEnd);
  switch (obu.type) {
    case OBU_SEQUENCE_HEADER: {
      if (state.pending !== null) {
        throw new Error(`${label}: sequence header appears while a frame is pending`);
      }
      const sequenceLabel = `invalid AV1 sequence header OBU at sample offset ${offset}`;
      if (payload.length === 0) {
        throw new Error(`${sequenceLabel}: payload is empty`);
      }
      const reader = new Av1BitReader(payload, sequenceLabel);
      state.sequence = readSequenceHeader(reader, sequenceLabel);
      reader.validateTrailingBits();
      break;
    }
    case OBU_TEMPORAL_DELIMITER: {
      if (state.pending !== null) {
        throw new Error(`${label}: temporal delimiter appears while a frame is pending`);
      }
      break;
    }
    case OBU_FRAME_HEADER: {
      if (state.pending !== null) {
        throw new Error(`${label}: frame header appears while a frame is pending`);
      }
      const frameHeaderLabel = `invalid AV1 frame header OBU at sample offset ${offset}`;
      const reader = new Av1BitReader(payload, frameHeaderLabel);
      const header = readFrameHeader(reader, state, frameHeaderLabel);
      reader.validateTrailingBits();
      if (header.showExistingFrame) {
        completeFrame(state, header);
      } else {
        state.pending = { header, nextTile: 0 };
      }
      break;
    }
    case OBU_REDUNDANT_FRAME_HEADER: {
      if (state.pending === null) {
        throw new Error(`${label}: redundant frame header appears without a pending frame`);
      }
      break;
    }
    case OBU_TILE_GROUP: {
      if (state.pending === null) {
        throw new Error(`${label}: tile group appears without a frame header`);
      }
      const pending = state.pending;
      const tileGroupLabel = `invalid AV1 tile group OBU at sample offset ${offset}`;
      const reader = new Av1BitReader(payload, tileGroupLabel);
      readTileGroup(reader, pending, obu.payloadStart, ranges, false, tileGroupLabel);
      if (reader.remainingBits !== 0) {
        throw new Error(`${tileGroupLabel}: tile group did not consume the entire payload`);
      }
      const tileLayout = pending.header.tileLayout;
      if (tileLayout === null) {
        throw new Error(`${tileGroupLabel}: frame has no tile layout`);
      }
      if (pending.nextTile === tileLayout.numTiles) {
        completeFrame(state, pending.header);
        state.pending = null;
      }
      break;
    }
    case OBU_FRAME: {
      if (state.pending !== null) {
        throw new Error(`${label}: OBU_FRAME appears while a frame is pending`);
      }
      const frameLabel = `invalid AV1 frame OBU at sample offset ${offset}`;
      const reader = new Av1BitReader(payload, frameLabel);
      const header = readFrameHeader(reader, state, frameLabel);
      if (header.showExistingFrame) {
        throw new Error(`${frameLabel}: show_existing_frame must be 0 in OBU_FRAME`);
      }
      reader.alignToByte();
      const pending: Av1PendingFrame = { header, nextTile: 0 };
      state.pending = pending;
      readTileGroup(reader, pending, obu.payloadStart, ranges, true, frameLabel);
      if (reader.remainingBits !== 0) {
        throw new Error(`${frameLabel}: OBU_FRAME did not consume the entire payload`);
      }
      const tileLayout = header.tileLayout;
      if (tileLayout === null || pending.nextTile !== tileLayout.numTiles) {
        throw new Error(`${frameLabel}: OBU_FRAME tile group did not cover all tiles`);
      }
      completeFrame(state, header);
      state.pending = null;
      break;
    }
    case OBU_METADATA:
    case OBU_PADDING:
      break;
    case OBU_TILE_LIST:
      throw new Error(`${label}: OBU_TILE_LIST is not allowed in ISOBMFF AV1 samples`);
    default:
      throw new Error(`${label}: unsupported ${obuTypeName(obu.type)} (obu_type ${obu.type})`);
  }
  return obu.nextOffset;
}

/** sample 全体を解析し、protected 範囲を返す */
function parseSample(sample: Uint8Array, state: Av1ParserState): Av1ProtectedRange[] {
  if (sample.length === 0) {
    throw new Error("invalid AV1 sample: sample is empty");
  }
  const ranges: Av1ProtectedRange[] = [];
  let offset = 0;
  while (offset < sample.length) {
    offset = parseObu(sample, state, offset, ranges);
  }
  if (state.pending !== null) {
    const tileLayout = state.pending.header.tileLayout;
    const numTiles = tileLayout === null ? 0 : tileLayout.numTiles;
    throw new Error(
      `invalid AV1 sample: frame is incomplete at end of sample (${state.pending.nextTile} of ${numTiles} tiles decoded)`,
    );
  }
  return ranges;
}

/** AV1CodecConfigurationRecord (av1C の box payload) の configOBUs を解析する */
function parseAv1ConfigDescription(description: Uint8Array, state: Av1ParserState): void {
  if (description.length < 4) {
    throw new Error(
      `invalid AV1 av1C description: expected at least 4 bytes, got ${description.length}`,
    );
  }
  const firstByte = requireSampleByte(description, 0, "invalid AV1 av1C description");
  const marker = (firstByte >> 7) & 1;
  const version = firstByte & 0x7f;
  if (marker !== 1) {
    throw new Error("invalid AV1 av1C description: marker bit must be 1");
  }
  if (version !== 1) {
    throw new Error(
      `invalid AV1 av1C description: version ${version} is not supported, expected 1`,
    );
  }
  let offset = 4;
  let sequenceHeaderSeen = false;
  let obuIndex = 0;
  while (offset < description.length) {
    const label = `invalid AV1 av1C description OBU at offset ${offset}`;
    const obu = readObuLocation(description, offset);
    if (!obu.hasSizeField) {
      throw new Error(`${label}: configOBUs must set obu_has_size_field to 1`);
    }
    const payload = description.subarray(obu.payloadStart, obu.payloadEnd);
    if (obu.type === OBU_SEQUENCE_HEADER) {
      if (sequenceHeaderSeen || obuIndex !== 0) {
        throw new Error(
          `${label}: sequence header must be the only sequence header and the first OBU`,
        );
      }
      const sequenceLabel = `invalid AV1 sequence header in av1C description OBU at offset ${offset}`;
      if (payload.length === 0) {
        throw new Error(`${sequenceLabel}: payload is empty`);
      }
      const reader = new Av1BitReader(payload, sequenceLabel);
      state.sequence = readSequenceHeader(reader, sequenceLabel);
      reader.validateTrailingBits();
      sequenceHeaderSeen = true;
    } else if (obu.type !== OBU_METADATA && obu.type !== OBU_PADDING) {
      throw new Error(`${label}: unsupported ${obuTypeName(obu.type)} in configOBUs`);
    }
    offset = obu.nextOffset;
    obuIndex++;
  }
}

/**
 * 1 つの clear / protected の組を senc のフィールド長に収まる subsample へ分割する
 *
 * BytesOfClearData は 16 bit、BytesOfProtectedData は 32 bit なので、収まらない
 * 場合は複数の subsample に分ける。AV1 ISOBMFF Binding §4.1 の NOTE も、大きな
 * unprotected OBU を protected 0 の複数の subsample に分けることを認めている。
 */
function appendSubsample(
  subsamples: CencSubsample[],
  clearBytes: number,
  protectedBytes: number,
): void {
  if (clearBytes === 0 && protectedBytes === 0) {
    return;
  }
  let remainingClear = clearBytes;
  while (remainingClear > MAX_CENC_CLEAR_BYTES) {
    subsamples.push({ clearBytes: MAX_CENC_CLEAR_BYTES, protectedBytes: 0 });
    remainingClear -= MAX_CENC_CLEAR_BYTES;
  }
  let remainingProtected = protectedBytes;
  if (remainingProtected === 0) {
    subsamples.push({ clearBytes: remainingClear, protectedBytes: 0 });
    return;
  }
  const firstProtected = Math.min(remainingProtected, MAX_CENC_PROTECTED_BYTES);
  subsamples.push({ clearBytes: remainingClear, protectedBytes: firstProtected });
  remainingProtected -= firstProtected;
  while (remainingProtected > 0) {
    const protectedChunk = Math.min(remainingProtected, MAX_CENC_PROTECTED_BYTES);
    subsamples.push({ clearBytes: 0, protectedBytes: protectedChunk });
    remainingProtected -= protectedChunk;
  }
}

/** protected 範囲から sample 全体を覆う subsample を組み立てる */
function buildSubsamples(
  sampleLength: number,
  ranges: readonly Av1ProtectedRange[],
): CencSubsample[] {
  const subsamples: CencSubsample[] = [];
  let cursor = 0;
  for (const range of ranges) {
    const clearBytes = range.start - cursor;
    const protectedBytes = range.end - range.start;
    if (clearBytes < 0 || protectedBytes <= 0 || range.end > sampleLength) {
      throw new Error(
        `invalid AV1 protected range: start ${range.start}, end ${range.end} for sample length ${sampleLength}`,
      );
    }
    appendSubsample(subsamples, clearBytes, protectedBytes);
    cursor = range.end;
  }
  if (cursor < sampleLength) {
    appendSubsample(subsamples, sampleLength - cursor, 0);
  }
  if (subsamples.length === 0 && sampleLength > 0) {
    throw new Error(`invalid AV1 sample: failed to cover ${sampleLength} bytes with subsamples`);
  }
  return subsamples;
}

/**
 * AV1 の 1 sample から CENC の subsample 範囲を作る mapper
 *
 * sample はデコード順に `subsamples` へ渡す。mapper は sequence header と参照
 * フレームの状態を保持し、失敗した sample の状態はコミットしない。
 */
export class Av1SubsampleMapper implements CencSubsampleMapper {
  private state: Av1ParserState;

  /**
   * @param config - `description` に AV1CodecConfigurationRecord (av1C の box header を
   *   含まない payload) を持つ設定。省略できる
   * @throws description が av1C として解析できない場合
   */
  constructor(config?: CencSubsampleMapperConfig) {
    this.state = createInitialParserState();
    if (config?.description !== undefined) {
      parseAv1ConfigDescription(config.description, this.state);
    }
  }

  /**
   * 1 sample の subsample 範囲を返す
   *
   * @param sample - 符号化された 1 sample のバイト列
   * @returns sample 全体を覆う clear / protected の組
   * @throws AV1 bitstream が解析できない場合、または未対応の構文を含む場合
   */
  subsamples(sample: Uint8Array): readonly CencSubsample[] {
    const workingState = cloneParserState(this.state);
    const ranges = parseSample(sample, workingState);
    // 範囲の組み立てに失敗した sample では、解析で進めた状態を確定させない
    const subsamples = buildSubsamples(sample.length, ranges);
    this.state = workingState;
    return subsamples;
  }
}
