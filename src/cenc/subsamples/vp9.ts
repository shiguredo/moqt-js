/**
 * VP9 の CENC (cenc scheme) 向け subsample 範囲生成
 *
 * 1 sample の VP9 bitstream を解析し、CENC の subsample 暗号化で clear に保つ
 * 範囲と protected にする範囲を返す。VP9 の binding は uncompressed header を
 * clear にし、encrypted bytes の前に置く unencrypted bytes を調整して block
 * alignment を取ることを求める。この実装は各 frame の uncompressed header を
 * 16 バイト境界まで clear にし、残りの protected を 16 バイトの倍数に切り下げて
 * 端数を clear に回す。
 *
 * 仕様根拠:
 * - VP Codec ISO Media File Format Binding v1.0 (2017-03-31) Common Encryption:
 *   VP9 は subsample 暗号化を使い、uncompressed header を clear にする。block
 *   alignment は encrypted bytes の前の unencrypted bytes を調整して取る。
 *   superframe では各 frame の uncompressed header と superframe index を clear に
 *   し、各 frame の encrypted bytes の開始を 16 バイト境界に揃える。
 * - VP9 Bitstream & Decoding Process Specification v0.7 §6.2
 *   (uncompressed_header()): frame marker から header_size_in_bytes までの
 *   uncompressed header の構文。§6.2.5 に frame_size_with_refs()、§6.2.13 に
 *   tile_info() がある。
 * - 同 §B.2 / §B.3 / §B.4 (Superframes): superframe index の構文と、最後の
 *   バイトから superframe を判定する方法。
 * - 同 §9.2.3 (exit_bool): 単一 frame の最終バイトが superframe marker に
 *   ならないよう padding を入れる適合要件。§B.4 の NOTE にも同じ要件がある。
 * - ISO/IEC 23001-7:2023 9.5.1 (Subsample encryption definition): SENC map は
 *   clear と protected の組で sample 全体を覆う。BytesOfProtectedData を 16 バイトの
 *   倍数にすることを SHOULD とする。
 *
 * 仕様の節番号や表現、block alignment の解釈は改訂で変わる可能性がある。
 * VP9 の frame は 16 バイト境界に満たない場合もあり、その場合は frame 全体を
 * clear にする。protected 長は 16 バイトの倍数に切り下げ、端数は clear にする。
 */

import type { CencSubsample } from "../ctr";
import type { CencSubsampleMapper } from "./types";

/** VP9 の frame marker (VP9 Bitstream v0.7 §6.2) */
const FRAME_MARKER = 0b10;

/** key frame と intra_only frame の frame sync code (VP9 Bitstream v0.7 §6.2.1) */
const FRAME_SYNC_CODE = 0x498342;

/** frame_type のうち key frame を表す値 */
const KEY_FRAME = 0;

/** RGB (sRGB) の color_space 値 (VP9 Bitstream v0.7 §6.2.2) */
const COLOR_SPACE_RGB = 7;

/** 参照 frame slot の数 (VP9 Bitstream v0.7 §6.2) */
const REFERENCE_FRAME_COUNT = 8;

/** inter frame が指定する参照 frame の数 (VP9 Bitstream v0.7 §6.2.5) */
const REFERENCE_FRAMES_PER_FRAME = 3;

/** key frame が更新する全参照 frame slot の refresh_frame_flags */
const KEY_FRAME_REFRESH_FLAGS = 0xff;

/** block alignment の単位 (バイト) */
const BLOCK_ALIGNMENT = 16;

/** segmentation params の feature ごとのデータビット数 (VP9 Bitstream v0.7 §6.2.11) */
const SEGMENTATION_FEATURE_BITS = [8, 6, 2, 0] as const;

/** segmentation params の feature ごとの符号ビットの有無 (VP9 Bitstream v0.7 §6.2.11) */
const SEGMENTATION_FEATURE_SIGNED = [true, true, false, false] as const;

/** segmentation の tree probability の数 */
const SEGMENTATION_TREE_PROBABILITY_COUNT = 7;

/** segmentation の prediction probability の数 */
const SEGMENTATION_PREDICTION_PROBABILITY_COUNT = 3;

/** segmentation の segment 数 */
const SEGMENT_COUNT = 8;

/** segmentation の feature 数 */
const SEGMENTATION_FEATURE_COUNT = 4;

/** loop filter の reference delta の数 (VP9 Bitstream v0.7 §6.2.8) */
const LOOP_FILTER_REFERENCE_DELTA_COUNT = 4;

/** loop filter の mode delta の数 (VP9 Bitstream v0.7 §6.2.8) */
const LOOP_FILTER_MODE_DELTA_COUNT = 2;

/** tile_cols_log2 の上限 (VP9 Bitstream v0.7 §7.2.11) */
const MAX_TILE_COLS_LOG2 = 6;

/** tile の最大幅 (64x64 ブロック数、VP9 Bitstream v0.7 §6.2.14) */
const MAX_TILE_WIDTH_IN_SB64 = 64;

/** tile の最小幅 (64x64 ブロック数、VP9 Bitstream v0.7 §6.2.14) */
const MIN_TILE_WIDTH_IN_SB64 = 4;

/** 64x64 ブロック 1 個の luma サンプル数 */
const SB64_SIZE = 64;

/** superframe marker (VP9 Bitstream v0.7 §B.2.2) */
const SUPERFRAME_MARKER = 0b110;

/** superframe の最終バイトから superframe marker を取り出すマスク */
const SUPERFRAME_MARKER_MASK = 0b1110_0000;

/** superframe の最終バイトで superframe marker と比較する値 (上位 3 bit) */
const SUPERFRAME_MARKER_PATTERN = SUPERFRAME_MARKER << 5;

/** 1 frame の大きさ (luma サンプル) */
interface Vp9FrameDimensions {
  readonly width: number;
  readonly height: number;
}

/** frame が更新する参照 frame slot と、そのとき記録する frame の大きさ */
interface Vp9ReferenceUpdate {
  readonly refreshFrameFlags: number;
  readonly dimensions: Vp9FrameDimensions;
}

/** 解析済みの 1 frame */
interface ParsedVp9Frame {
  /** sample 先頭からの frame の開始位置 (バイト) */
  readonly frameStart: number;
  /** frame の大きさ (バイト) */
  readonly frameSize: number;
  /** uncompressed header の大きさ (バイト、末尾の padding bit を含む) */
  readonly uncompressedHeaderBytes: number;
  /** payload を持たない show_existing_frame か */
  readonly showExistingFrame: boolean;
  /** 参照 frame slot の更新。show_existing_frame では undefined */
  readonly referenceUpdate: Vp9ReferenceUpdate | undefined;
}

/** superframe index から得た frame の配置 */
interface Vp9FrameLayout {
  readonly start: number;
  readonly size: number;
}

/** superframe index の解析結果 */
interface Vp9SuperframeLayout {
  readonly frames: readonly Vp9FrameLayout[];
}

/** 参照 frame slot ごとの frame の大きさ。未初期化の slot は undefined */
type Vp9ReferenceFrameSizes = (Vp9FrameDimensions | undefined)[];

/** 1 sample の解析結果 */
interface ParsedVp9Sample {
  readonly frames: readonly ParsedVp9Frame[];
  readonly nextReferenceFrameSizes: Vp9ReferenceFrameSizes;
}

/**
 * VP9 の sample を CENC の subsample 範囲へ変換する mapper
 *
 * 1 つのインスタンスを 1 つの track (同じ符号化ストリーム) に対応させる。参照
 * frame の大きさは sample をまたいで追跡するため、異なる track や先頭の異なる
 * ストリームでインスタンスを共有してはならない。key frame は全参照 frame slot を
 * 更新するので、新しい key frame から始まるストリームなら同じインスタンスを
 * 継続して使える。
 *
 * 解析に失敗した sample では参照 frame slot を変更しない。呼び出し側は Error を
 * 受け取ったら不正な CENC metadata を作らず、その sample を送らないこと。
 */
export class Vp9SubsampleMapper implements CencSubsampleMapper {
  /** 参照 frame slot ごとの frame の大きさ。VP9 の参照は decode 順に更新される */
  private referenceFrameSizes: Vp9ReferenceFrameSizes = Array.from(
    { length: REFERENCE_FRAME_COUNT },
    () => undefined,
  );

  /**
   * 1 sample の subsample 範囲を返す
   *
   * 単一 frame と superframe の両方を扱う。各 frame について、uncompressed header を
   * 16 バイト境界へ切り上げた範囲を clear にし、frame の末尾までのうち 16 バイトの
   * 倍数の部分を protected、端数を clear にする。superframe index は clear にする。
   * show_existing_frame、16 バイト境界まで切り上げた clear が frame 全体に届く frame、
   * protected が 16 バイトに満たない frame は全体を clear にする。
   *
   * @throws Error 空の sample、frame marker や sync code の不一致、切り詰め、
   *   壊れた superframe index、未初期化の参照 frame を参照する frame などのとき
   */
  subsamples(sample: Uint8Array): readonly CencSubsample[] {
    // 参照 frame slot の更新は、sample 全体の解析と範囲生成が成功してから確定する。
    const parsed = parseVp9Sample(sample, this.referenceFrameSizes);
    const subsamples = buildCencSubsamples(parsed.frames, sample.length);
    this.referenceFrameSizes = parsed.nextReferenceFrameSizes;
    return subsamples;
  }
}

/**
 * VP9 の sample を解析する
 *
 * 解析中は参照 frame slot の複製を更新し、失敗時は呼び出し側の状態を変えない。
 * 単一 frame の sample は、superframe index を持たない 1 frame として扱う。
 */
function parseVp9Sample(
  sample: Uint8Array,
  referenceFrameSizes: readonly (Vp9FrameDimensions | undefined)[],
): ParsedVp9Sample {
  if (sample.length === 0) {
    throw new Error("invalid VP9 sample: sample is empty");
  }

  const superframeLayout = parseVp9SuperframeLayout(sample);
  const frameLayouts: readonly Vp9FrameLayout[] =
    superframeLayout === undefined ? [{ start: 0, size: sample.length }] : superframeLayout.frames;
  const nextReferenceFrameSizes: Vp9ReferenceFrameSizes = referenceFrameSizes.slice();
  const frames: ParsedVp9Frame[] = [];

  for (const [frameIndex, frameLayout] of frameLayouts.entries()) {
    const frame = parseVp9Frame(
      sample,
      frameLayout.start,
      frameLayout.size,
      frameIndex,
      nextReferenceFrameSizes,
    );
    applyReferenceFrameUpdate(nextReferenceFrameSizes, frame);
    frames.push(frame);
  }

  return {
    frames,
    nextReferenceFrameSizes,
  };
}

/**
 * superframe ならその frame 配置を返し、superframe でなければ undefined を返す
 *
 * VP9 Bitstream v0.7 §B.4 は、最後のバイトの superframe_marker と index の先頭
 * バイトの一致で superframe を判定する。仕様は §B.4 の NOTE と §9.2.3 (exit_bool)
 * で、単一 frame の最終バイトが superframe marker (上位 3 bit が 0b110) に
 * ならないことを bitstream の適合要件としている (encoder は byte 境界の padding で
 * 最終バイトを marker 以外にする)。そのため、marker に一致する最終バイトを持つ
 * sample は、たとえ index が壊れていても正当な単一 frame ではない。この実装は
 * §B.4 の「一致しなければ単一 frame」という分岐に従わず、壊れた superframe として
 * Error にする。壊れた superframe を単一 frame として読み直すと、後続 frame の
 * uncompressed header を protected に含む CENC 範囲を作ってしまうため、
 * fail-closed にする。
 */
function parseVp9SuperframeLayout(sample: Uint8Array): Vp9SuperframeLayout | undefined {
  const finalByte = sample[sample.length - 1];
  if (finalByte === undefined) {
    throw new Error("invalid VP9 sample: sample is empty");
  }
  if ((finalByte & SUPERFRAME_MARKER_MASK) !== SUPERFRAME_MARKER_PATTERN) {
    return undefined;
  }

  const framesInSuperframe = (finalByte & 0x07) + 1;
  const bytesPerFrameSize = ((finalByte >> 3) & 0x03) + 1;
  const indexSize = 2 + framesInSuperframe * bytesPerFrameSize;
  if (sample.length < indexSize) {
    throw new Error(
      `invalid VP9 sample: superframe index size ${indexSize} exceeds sample length ${sample.length}`,
    );
  }

  const indexStart = sample.length - indexSize;
  const leadingMarker = sample[indexStart];
  if (leadingMarker === undefined) {
    throw new Error(
      `invalid VP9 sample: superframe index at offset ${indexStart} is missing the leading marker`,
    );
  }
  if (leadingMarker !== finalByte) {
    throw new Error(
      `invalid VP9 sample: superframe index marker mismatch: leading marker ${formatByte(leadingMarker)} at offset ${indexStart} does not match final marker ${formatByte(finalByte)}`,
    );
  }

  const frames: Vp9FrameLayout[] = [];
  let cursor = indexStart + 1;
  let frameStart = 0;
  for (let frameIndex = 0; frameIndex < framesInSuperframe; frameIndex++) {
    let frameSize = 0;
    for (let byteIndex = 0; byteIndex < bytesPerFrameSize; byteIndex++) {
      const byte = sample[cursor];
      if (byte === undefined) {
        throw new Error(`invalid VP9 sample: superframe index is truncated at offset ${cursor}`);
      }
      // superframe index の frame_sizes は little-endian (VP9 Bitstream v0.7 §B.2.1)
      frameSize += byte * 2 ** (8 * byteIndex);
      cursor++;
    }
    if (frameSize === 0) {
      throw new Error(`invalid VP9 sample: superframe frame ${frameIndex} has size 0`);
    }
    frames.push({ start: frameStart, size: frameSize });
    frameStart += frameSize;
    if (frameStart > sample.length) {
      throw new Error(
        `invalid VP9 sample: superframe frame sizes exceed sample length ${sample.length} at frame ${frameIndex}`,
      );
    }
  }

  if (frameStart + indexSize !== sample.length) {
    throw new Error(
      `invalid VP9 sample: superframe frame sizes total ${frameStart} plus index size ${indexSize} does not match sample length ${sample.length}`,
    );
  }
  return { frames };
}

/**
 * 1 frame の uncompressed header を解析する
 *
 * VP9 Bitstream v0.7 §6.2 の uncompressed_header() を、header_size_in_bytes と
 * 末尾の padding bit まで読み進める。uncompressed header の長さは frame ごとに
 * 異なり、以降のフィールドを読まないと分からないため、tile_info() の幅計算まで
 * 含めて解析する。compressed header と tile data の中身は読まない。
 */
function parseVp9Frame(
  sample: Uint8Array,
  frameStart: number,
  frameSize: number,
  frameIndex: number,
  referenceFrameSizes: readonly (Vp9FrameDimensions | undefined)[],
): ParsedVp9Frame {
  const reader = new Vp9BitReader(
    sample,
    frameStart,
    frameStart + frameSize,
    `frame ${frameIndex}`,
  );

  const frameMarker = reader.readBits(2);
  if (frameMarker !== FRAME_MARKER) {
    throw invalidVp9Frame(
      frameIndex,
      `frame marker must be 0b10, got 0b${frameMarker.toString(2).padStart(2, "0")}`,
    );
  }

  const profile = readProfile(reader, frameIndex);
  const showExistingFrame = reader.readBit() === 1;
  if (showExistingFrame) {
    // show_existing_frame() は frame_to_show_map_idx の後で終わり、payload を持たない。
    reader.readBits(3);
    consumeTrailingZeroBits(reader, frameIndex);
    const uncompressedHeaderBytes = reader.bytesRead;
    for (const byte of sample.subarray(
      frameStart + uncompressedHeaderBytes,
      frameStart + frameSize,
    )) {
      if (byte !== 0) {
        throw invalidVp9Frame(
          frameIndex,
          "show_existing_frame must not have a payload: found a non-zero byte after the uncompressed header",
        );
      }
    }
    return {
      frameStart,
      frameSize,
      uncompressedHeaderBytes,
      showExistingFrame: true,
      referenceUpdate: undefined,
    };
  }

  // frame_type (0 = KEY_FRAME、1 = INTER_FRAME)、show_frame、error_resilient_mode
  const frameType = reader.readBit();
  const showFrame = reader.readBit() === 1;
  const errorResilientMode = reader.readBit() === 1;

  let dimensions: Vp9FrameDimensions;
  let refreshFrameFlags: number;
  if (frameType === KEY_FRAME) {
    verifyFrameSyncCode(reader, frameIndex);
    readColorConfig(reader, profile, frameIndex);
    dimensions = readFrameSize(reader);
    readRenderSize(reader);
    refreshFrameFlags = KEY_FRAME_REFRESH_FLAGS;
  } else {
    // show_frame が 0 のときだけ intra_only が存在する (VP9 Bitstream v0.7 §6.2)
    const intraOnly = showFrame ? false : reader.readBit() === 1;
    // reset_frame_context は error_resilient_mode が 0 のときだけ存在する
    if (!errorResilientMode) {
      reader.readBits(2);
    }
    if (intraOnly) {
      verifyFrameSyncCode(reader, frameIndex);
      // profile 0 の intra_only frame は color_config() を持たず、既定の 4:2:0 8 bit になる
      if (profile > 0) {
        readColorConfig(reader, profile, frameIndex);
      }
      refreshFrameFlags = reader.readBits(8);
      dimensions = readFrameSize(reader);
      readRenderSize(reader);
    } else {
      refreshFrameFlags = reader.readBits(8);

      const referenceFrameIndices: number[] = [];
      for (let index = 0; index < REFERENCE_FRAMES_PER_FRAME; index++) {
        referenceFrameIndices.push(reader.readBits(3));
        // ref_frame_sign_bias。subsample 範囲には影響しない
        reader.readBit();
      }
      dimensions = readFrameSizeWithRefs(
        reader,
        referenceFrameSizes,
        referenceFrameIndices,
        frameIndex,
      );
      // allow_high_precision_mv
      reader.readBit();
      readInterpolationFilter(reader);
    }
  }

  if (!errorResilientMode) {
    // refresh_frame_context と frame_parallel_decoding_mode
    reader.readBit();
    reader.readBit();
  }
  // frame_context_idx
  reader.readBits(2);

  readLoopFilterParams(reader);
  readQuantizationParams(reader);
  readSegmentationParams(reader, frameIndex);
  readTileInfo(reader, dimensions.width, frameIndex);

  const compressedHeaderSize = reader.readBits(16);
  if (compressedHeaderSize === 0) {
    throw invalidVp9Frame(frameIndex, "header_size_in_bytes must be greater than 0");
  }
  consumeTrailingZeroBits(reader, frameIndex);
  const uncompressedHeaderBytes = reader.bytesRead;
  if (uncompressedHeaderBytes + compressedHeaderSize > frameSize) {
    throw invalidVp9Frame(
      frameIndex,
      `header_size_in_bytes ${compressedHeaderSize} exceeds the ${frameSize - uncompressedHeaderBytes} bytes after the uncompressed header`,
    );
  }

  return {
    frameStart,
    frameSize,
    uncompressedHeaderBytes,
    showExistingFrame: false,
    referenceUpdate: { refreshFrameFlags, dimensions },
  };
}

/**
 * profile を読む (VP9 Bitstream v0.7 §6.2)
 *
 * profile 3 のときだけ reserved_zero が存在する。0 以外なら未対応の形式として
 * Error にする。
 */
function readProfile(reader: Vp9BitReader, frameIndex: number): number {
  const profileLowBit = reader.readBit();
  const profileHighBit = reader.readBit();
  const profile = (profileHighBit << 1) + profileLowBit;
  if (profile === 3) {
    const reservedZero = reader.readBit();
    if (reservedZero !== 0) {
      throw invalidVp9Frame(frameIndex, "profile 3 reserved_zero must be 0, got 1");
    }
  }
  return profile;
}

/**
 * frame sync code を検証する (VP9 Bitstream v0.7 §6.2.1)
 */
function verifyFrameSyncCode(reader: Vp9BitReader, frameIndex: number): void {
  const syncCode = reader.readBits(24);
  if (syncCode !== FRAME_SYNC_CODE) {
    throw invalidVp9Frame(
      frameIndex,
      `frame sync code must be 0x${FRAME_SYNC_CODE.toString(16)}, got 0x${syncCode.toString(16).padStart(6, "0")}`,
    );
  }
}

/**
 * color_config() を読む (VP9 Bitstream v0.7 §6.2.2)
 *
 * 範囲の計算には使わないが、後続のフィールド位置を決めるために全部読む。
 * reserved_zero が 0 でない場合と、profile と矛盾する色形式は Error にする。
 */
function readColorConfig(reader: Vp9BitReader, profile: number, frameIndex: number): void {
  if (profile >= 2) {
    // ten_or_twelve_bit
    reader.readBit();
  }
  const colorSpace = reader.readBits(3);
  if (colorSpace === COLOR_SPACE_RGB) {
    // RGB は profile 1 と 3 でだけ使える
    if (profile !== 1 && profile !== 3) {
      throw invalidVp9Frame(frameIndex, `RGB color space is not allowed in profile ${profile}`);
    }
    readReservedZero(reader, frameIndex, "color_config");
    return;
  }

  // color_range
  reader.readBit();
  if (profile === 1 || profile === 3) {
    const subsamplingX = reader.readBit();
    const subsamplingY = reader.readBit();
    readReservedZero(reader, frameIndex, "color_config");
    if (subsamplingX === 1 && subsamplingY === 1) {
      throw invalidVp9Frame(
        frameIndex,
        `4:2:0 chroma subsampling is not allowed in profile ${profile}`,
      );
    }
  }
}

/**
 * reserved_zero の 1 bit を読み、0 でなければ Error にする
 */
function readReservedZero(reader: Vp9BitReader, frameIndex: number, field: string): void {
  const reservedZero = reader.readBit();
  if (reservedZero !== 0) {
    throw invalidVp9Frame(frameIndex, `${field} reserved_zero must be 0, got 1`);
  }
}

/**
 * frame_size() を読む (VP9 Bitstream v0.7 §6.2.3)
 */
function readFrameSize(reader: Vp9BitReader): Vp9FrameDimensions {
  const width = reader.readBits(16) + 1;
  const height = reader.readBits(16) + 1;
  return { width, height };
}

/**
 * render_size() を読む (VP9 Bitstream v0.7 §6.2.4)
 *
 * render size は表示用の値であり、tile_info() の計算には使わない。
 */
function readRenderSize(reader: Vp9BitReader): void {
  if (reader.readBit() === 1) {
    reader.readBits(16);
    reader.readBits(16);
  }
}

/**
 * frame_size_with_refs() を読み、frame の大きさを返す (VP9 Bitstream v0.7 §6.2.5)
 *
 * found_ref が 1 になった参照 frame slot の大きさを使う。後続の frame の
 * tile_info() を正しく読むために、参照 frame の大きさを sample をまたいで
 * 追跡している。参照先が未初期化なら Error にする。
 */
function readFrameSizeWithRefs(
  reader: Vp9BitReader,
  referenceFrameSizes: readonly (Vp9FrameDimensions | undefined)[],
  referenceFrameIndices: readonly number[],
  frameIndex: number,
): Vp9FrameDimensions {
  let dimensions: Vp9FrameDimensions | undefined;
  for (const [index, referenceFrameIndex] of referenceFrameIndices.entries()) {
    if (reader.readBit() === 0) {
      continue;
    }
    const referenceDimensions = referenceFrameSizes[referenceFrameIndex];
    if (referenceDimensions === undefined) {
      throw invalidVp9Frame(
        frameIndex,
        `found_ref at index ${index} refers to uninitialized reference frame slot ${referenceFrameIndex}`,
      );
    }
    dimensions = referenceDimensions;
    break;
  }
  dimensions ??= readFrameSize(reader);
  readRenderSize(reader);
  return dimensions;
}

/**
 * interpolation_filter() を読む (VP9 Bitstream v0.7 §6.2.7)
 */
function readInterpolationFilter(reader: Vp9BitReader): void {
  if (reader.readBit() === 0) {
    // 固定の補間フィルタ種別
    reader.readBits(2);
  }
}

/**
 * loop_filter_params() を読む (VP9 Bitstream v0.7 §6.2.8)
 */
function readLoopFilterParams(reader: Vp9BitReader): void {
  // loop_filter_level と loop_filter_sharpness
  reader.readBits(6);
  reader.readBits(3);
  if (reader.readBit() === 0) {
    // loop_filter_delta_enabled が 0
    return;
  }
  if (reader.readBit() === 0) {
    // loop_filter_delta_update が 0
    return;
  }
  for (let index = 0; index < LOOP_FILTER_REFERENCE_DELTA_COUNT; index++) {
    if (reader.readBit() === 1) {
      readSignedLiteral(reader, 6);
    }
  }
  for (let index = 0; index < LOOP_FILTER_MODE_DELTA_COUNT; index++) {
    if (reader.readBit() === 1) {
      readSignedLiteral(reader, 6);
    }
  }
}

/**
 * quantization_params() を読む (VP9 Bitstream v0.7 §6.2.9 / §6.2.10)
 */
function readQuantizationParams(reader: Vp9BitReader): void {
  // base_q_idx
  reader.readBits(8);
  // delta_q_y_dc、delta_q_uv_dc、delta_q_uv_ac
  for (let index = 0; index < 3; index++) {
    if (reader.readBit() === 1) {
      readSignedLiteral(reader, 4);
    }
  }
}

/**
 * 符号付きのリテラルを読む
 *
 * VP9 の signed literal は magnitude のビット列の後に sign の 1 bit が続く。
 */
function readSignedLiteral(reader: Vp9BitReader, magnitudeBits: number): void {
  reader.readBits(magnitudeBits);
  // sign
  reader.readBit();
}

/**
 * segmentation_params() を読む (VP9 Bitstream v0.7 §6.2.11)
 */
function readSegmentationParams(reader: Vp9BitReader, frameIndex: number): void {
  if (reader.readBit() === 0) {
    // segmentation_enabled が 0
    return;
  }
  if (reader.readBit() === 1) {
    // segmentation_update_map が 1
    for (let index = 0; index < SEGMENTATION_TREE_PROBABILITY_COUNT; index++) {
      readProbability(reader);
    }
    if (reader.readBit() === 1) {
      // segmentation_temporal_update が 1
      for (let index = 0; index < SEGMENTATION_PREDICTION_PROBABILITY_COUNT; index++) {
        readProbability(reader);
      }
    }
  }
  if (reader.readBit() === 0) {
    // segmentation_update_data が 0
    return;
  }

  const absoluteOrDeltaUpdate = reader.readBit();
  for (let segment = 0; segment < SEGMENT_COUNT; segment++) {
    for (let feature = 0; feature < SEGMENTATION_FEATURE_COUNT; feature++) {
      if (reader.readBit() === 0) {
        // feature_enabled が 0
        continue;
      }
      const featureBits = SEGMENTATION_FEATURE_BITS[feature];
      const featureSigned = SEGMENTATION_FEATURE_SIGNED[feature];
      if (featureBits === undefined || featureSigned === undefined) {
        throw new Error(
          `internal VP9 parser error: segmentation feature index ${feature} is out of range`,
        );
      }
      if (featureBits > 0) {
        reader.readBits(featureBits);
      }
      if (featureSigned) {
        const sign = reader.readBit();
        // VP9 Bitstream v0.7 §7.2.9: abs_or_delta_update が 1 なら sign は 0
        if (absoluteOrDeltaUpdate === 1 && sign !== 0) {
          throw invalidVp9Frame(
            frameIndex,
            "segmentation feature sign must be 0 when segmentation_abs_or_delta_update is 1",
          );
        }
      }
    }
  }
}

/**
 * 確率の値 (prob_coded と 8 bit の値) を読む (VP9 Bitstream v0.7 §6.2.12)
 */
function readProbability(reader: Vp9BitReader): void {
  if (reader.readBit() === 1) {
    reader.readBits(8);
  }
}

/**
 * tile_info() を読む (VP9 Bitstream v0.7 §6.2.13 / §6.2.14)
 *
 * tile_cols_log2 のビット数は frame の幅から決まる。frame_size_with_refs() で
 * 参照 frame の幅を使う場合も正しく読めるよう、inter frame の幅を追跡している。
 */
function readTileInfo(reader: Vp9BitReader, frameWidth: number, frameIndex: number): void {
  const sb64Cols = Math.ceil(frameWidth / SB64_SIZE);
  const minLog2TileCols = calculateMinLog2TileCols(sb64Cols);
  const maxLog2TileCols = calculateMaxLog2TileCols(sb64Cols);
  const maxAdditionalBits = maxLog2TileCols - minLog2TileCols;
  let tileColsLog2 = minLog2TileCols;
  for (let index = 0; index < maxAdditionalBits; index++) {
    if (reader.readBit() === 0) {
      break;
    }
    tileColsLog2++;
  }
  if (tileColsLog2 > MAX_TILE_COLS_LOG2) {
    throw invalidVp9Frame(
      frameIndex,
      `tile_cols_log2 must be at most ${MAX_TILE_COLS_LOG2}, got ${tileColsLog2}`,
    );
  }

  // tile_rows_log2 は 1 bit (0) または 2 bit (10 / 11) で 0..2 を表す
  if (reader.readBit() === 1) {
    reader.readBit();
  }
}

/**
 * tile_cols_log2 の最小値を計算する (VP9 Bitstream v0.7 §6.2.14)
 */
function calculateMinLog2TileCols(sb64Cols: number): number {
  let minLog2TileCols = 0;
  while (MAX_TILE_WIDTH_IN_SB64 << minLog2TileCols < sb64Cols) {
    minLog2TileCols++;
  }
  return minLog2TileCols;
}

/**
 * tile_cols_log2 の最大値を計算する (VP9 Bitstream v0.7 §6.2.14)
 */
function calculateMaxLog2TileCols(sb64Cols: number): number {
  let maxLog2TileCols = 1;
  while (sb64Cols >> maxLog2TileCols >= MIN_TILE_WIDTH_IN_SB64) {
    maxLog2TileCols++;
  }
  return maxLog2TileCols - 1;
}

/**
 * uncompressed header の末尾の padding bit を読み、すべて 0 であることを確認する
 *
 * uncompressed header は header_size_in_bytes の後、バイト境界まで 0 で埋められる
 * (VP9 Bitstream v0.7 §6.2)。ここで読んだ padding を含めたバイト数が uncompressed
 * header の大きさになる。
 */
function consumeTrailingZeroBits(reader: Vp9BitReader, frameIndex: number): void {
  const paddingBits = (8 - (reader.bitOffset % 8)) % 8;
  if (paddingBits === 0) {
    return;
  }
  const padding = reader.readBits(paddingBits);
  if (padding !== 0) {
    throw invalidVp9Frame(
      frameIndex,
      `trailing bits after the uncompressed header must be zero, got 0b${padding.toString(2).padStart(paddingBits, "0")}`,
    );
  }
}

/**
 * 解析済みの frame で参照 frame slot を更新する
 *
 * refresh_frame_flags の bit i が立っている slot i に、この frame の大きさを
 * 記録する (VP9 Bitstream v0.7 §8.10 の参照 frame 更新)。show_existing_frame は
 * 更新を持たない。
 */
function applyReferenceFrameUpdate(
  referenceFrameSizes: Vp9ReferenceFrameSizes,
  frame: ParsedVp9Frame,
): void {
  const update = frame.referenceUpdate;
  if (update === undefined) {
    return;
  }
  for (let slot = 0; slot < REFERENCE_FRAME_COUNT; slot++) {
    if ((update.refreshFrameFlags & (1 << slot)) !== 0) {
      referenceFrameSizes[slot] = update.dimensions;
    }
  }
}

/**
 * 解析済みの frame から CENC の subsample 範囲を組み立てる
 *
 * 各 frame の clear 範囲は frame の先頭から uncompressed header を 16 バイト境界へ
 * 切り上げた位置まで、protected 範囲はその位置から 16 バイトの倍数に切り下げた長さと
 * する。protected の後ろの端数 (0..15 バイト) は clear にする。clear が frame 全体に
 * 届く frame、protected が 16 バイトに満たない frame、show_existing_frame は全体を
 * clear にする。superframe index は最後の frame の後ろに clear として残り、protected
 * の後ろの clear は次の protected の clear または最後の clear にまとめる。
 *
 * protected 範囲が 1 つも無い sample は sample 全体を clear とする。
 */
function buildCencSubsamples(
  frames: readonly ParsedVp9Frame[],
  sampleLength: number,
): readonly CencSubsample[] {
  const subsamples: CencSubsample[] = [];
  // 直前に出力した protected 範囲の終端。ここから次の protected までのバイトは clear になる。
  let coveredBytes = 0;
  for (const frame of frames) {
    if (frame.showExistingFrame) {
      // payload を持たないので保護するバイトが無い。次の protected までの clear に入る。
      continue;
    }
    const alignedHeaderBytes = alignUpToBlock(frame.uncompressedHeaderBytes);
    if (alignedHeaderBytes >= frame.frameSize) {
      // frame が 16 バイト境界に満たないので、frame 全体を clear にする。
      continue;
    }
    const protectedStart = frame.frameStart + alignedHeaderBytes;
    const rawProtectedBytes = frame.frameStart + frame.frameSize - protectedStart;
    const alignedProtectedBytes = alignDownToBlock(rawProtectedBytes);
    if (alignedProtectedBytes === 0) {
      // protected が 16 バイトに満たないので、端数も含めて frame 全体を clear にする。
      continue;
    }
    const protectedEnd = protectedStart + alignedProtectedBytes;
    if (protectedStart < coveredBytes) {
      throw new Error(
        "internal VP9 subsample error: protected range starts before the bytes already covered",
      );
    }
    subsamples.push({
      clearBytes: protectedStart - coveredBytes,
      protectedBytes: alignedProtectedBytes,
    });
    coveredBytes = protectedEnd;
  }

  if (coveredBytes < sampleLength) {
    // 先頭の clear だけ、または最後の protected の後ろの clear
    // (protected の端数と superframe index を含む)
    subsamples.push({ clearBytes: sampleLength - coveredBytes, protectedBytes: 0 });
  }
  if (subsamples.length === 0) {
    throw new Error("internal VP9 subsample error: failed to cover a non-empty sample");
  }
  return subsamples;
}

/**
 * バイト数を 16 バイト境界へ切り上げる
 */
function alignUpToBlock(byteLength: number): number {
  const remainder = byteLength % BLOCK_ALIGNMENT;
  return remainder === 0 ? byteLength : byteLength + (BLOCK_ALIGNMENT - remainder);
}

/**
 * バイト数を 16 バイト境界へ切り下げる
 */
function alignDownToBlock(byteLength: number): number {
  return byteLength - (byteLength % BLOCK_ALIGNMENT);
}

/**
 * 1 バイトを 16 進数で表す (エラーメッセージ用)
 */
function formatByte(value: number): string {
  return `0x${value.toString(16).padStart(2, "0")}`;
}

/**
 * frame 単位の解析エラーを作る
 */
function invalidVp9Frame(frameIndex: number, detail: string): Error {
  return new Error(`invalid VP9 sample: frame ${frameIndex}: ${detail}`);
}

/**
 * VP9 の uncompressed header を MSB 優先で読む bit reader
 *
 * 入力の sample 全体を共有し、frame の範囲 [startOffset, endOffset) を超えて
 * 読もうとしたら Error にする。frame の境界をまたいで次の frame のバイトを
 * 読まないことが、壊れた frame を検出するために重要である。
 */
class Vp9BitReader {
  private readonly data: Uint8Array;
  private readonly startOffset: number;
  private readonly endOffset: number;
  private readonly label: string;
  private bitPosition = 0;

  constructor(data: Uint8Array, startOffset: number, endOffset: number, label: string) {
    this.data = data;
    this.startOffset = startOffset;
    this.endOffset = endOffset;
    this.label = label;
  }

  /** frame 先頭からの読み取り位置 (bit) */
  get bitOffset(): number {
    return this.bitPosition;
  }

  /** 読み取ったビット数を含むバイト数 (端数は切り上げ) */
  get bytesRead(): number {
    return Math.ceil(this.bitPosition / 8);
  }

  /** frame のビット長 */
  private get bitLength(): number {
    return (this.endOffset - this.startOffset) * 8;
  }

  /**
   * count ビットを読み、符号なし整数として返す
   *
   * 読み取り位置が frame の末尾を超える場合は、切り詰めとして Error にする。
   */
  readBits(count: number): number {
    if (!Number.isInteger(count) || count < 0 || count > 32) {
      throw new Error(`internal VP9 bit reader error: invalid bit count ${count}`);
    }
    if (this.bitPosition + count > this.bitLength) {
      throw new Error(
        `invalid VP9 sample: ${this.label} uncompressed header is truncated: reading ${count} bits at bit offset ${this.bitPosition} of ${this.bitLength}`,
      );
    }
    let value = 0;
    for (let index = 0; index < count; index++) {
      const absoluteBit = this.startOffset * 8 + this.bitPosition + index;
      const byte = this.data[absoluteBit >> 3];
      if (byte === undefined) {
        throw new Error(
          `invalid VP9 sample: ${this.label} uncompressed header is truncated at byte offset ${absoluteBit >> 3}`,
        );
      }
      const bit = (byte >> (7 - (absoluteBit & 7))) & 1;
      value = value * 2 + bit;
    }
    this.bitPosition += count;
    return value;
  }

  /** 1 bit を読み、0 または 1 を返す */
  readBit(): number {
    return this.readBits(1);
  }
}
