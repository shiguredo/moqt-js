/**
 * VP9 の CENC subsample 範囲生成の単体テスト
 *
 * VP9 Bitstream & Decoding Process Specification v0.7 §6.2 の uncompressed header と
 * §B の superframe を組み立てた合成 sample で、clear / protected の境界、参照 frame
 * サイズの追跡、superframe index の扱い、不正入力の拒否を固定する。加えて、
 * Chromium の WebCodecs VP9 encoder が実際に出力した key frame と delta frame も
 * 固定し、合成した sample だけでは検出しにくいフィールド位置の誤りを確認する。
 */

import { assert, test } from "vite-plus/test";
import type { CencSubsample } from "../ctr";
import { Vp9SubsampleMapper } from "./vp9";

/** key frame と intra_only frame の frame sync code (VP9 Bitstream v0.7 §6.2.1) */
const FRAME_SYNC_CODE = 0x498342;

/** segmentation の feature ごとのデータビット数 (VP9 Bitstream v0.7 §6.2.11) */
const SEGMENTATION_FEATURE_BITS = [8, 6, 2, 0] as const;

/** segmentation の feature 数 */
const SEGMENTATION_FEATURE_COUNT = 4;

/** segmentation の segment 数 */
const SEGMENTATION_SEGMENT_COUNT = 8;

/**
 * VP9 の bit 列を組み立てるテスト用 writer
 *
 * VP9 の f(n) と同じく MSB 優先で書き込む。合成 frame の各フィールドを仕様の順に
 * 書くために使い、parser が読む位置と一致するバイト列を作る。
 */
class BitWriter {
  private readonly bits: number[] = [];

  /** value の下位 bitCount ビットを MSB 優先で書き込む */
  writeBits(value: number, bitCount: number): void {
    for (let index = bitCount - 1; index >= 0; index--) {
      this.bits.push((value >>> index) & 1);
    }
  }

  /** 1 bit を書き込む */
  writeBit(value: boolean): void {
    this.bits.push(value ? 1 : 0);
  }

  /** バイト境界まで 0 で埋める */
  alignToByte(): void {
    while (this.bits.length % 8 !== 0) {
      this.bits.push(0);
    }
  }

  /** 書き込んだ bit 列をバイト列にする */
  toBytes(): Uint8Array {
    const bytes = new Uint8Array(Math.ceil(this.bits.length / 8));
    for (let index = 0; index < this.bits.length; index++) {
      if (this.bits[index] !== 1) {
        continue;
      }
      const byteIndex = index >> 3;
      bytes[byteIndex] = (bytes[byteIndex] ?? 0) | (1 << (7 - (index & 7)));
    }
    return bytes;
  }
}

/** 合成 frame と、その uncompressed header 長 */
interface SyntheticFrame {
  /** frame 全体のバイト列 */
  readonly bytes: Uint8Array;
  /** uncompressed header のバイト数 (padding bit を含む) */
  readonly headerBytes: number;
}

/** 色設定を組み立てるための値 (VP9 Bitstream v0.7 §6.2.2) */
interface ColorConfigOptions {
  readonly colorSpace?: number;
  readonly colorRange?: boolean;
  readonly subsamplingX?: boolean;
  readonly subsamplingY?: boolean;
  readonly tenOrTwelveBit?: boolean;
}

/** すべての frame に共通する合成条件 */
interface SharedFrameOptions extends ColorConfigOptions {
  readonly profile?: number;
  readonly width: number;
  readonly height: number;
  readonly showFrame?: boolean;
  readonly errorResilientMode?: boolean;
  readonly renderSize?: boolean;
  readonly extended?: boolean;
  readonly tileColsLog2?: number;
  readonly tileRowsLog2?: number;
  readonly compressedHeaderSize?: number;
  readonly payloadBytes?: number;
}

/** inter frame の合成条件 */
interface InterFrameOptions extends SharedFrameOptions {
  readonly referenceFrameIndices?: readonly [number, number, number];
  readonly foundRefIndex?: number;
  readonly refreshFrameFlags?: number;
  readonly interpolationFilterSwitchable?: boolean;
}

/** intra_only frame の合成条件 */
interface IntraOnlyFrameOptions extends SharedFrameOptions {
  readonly refreshFrameFlags?: number;
}

/** show_existing_frame の合成条件 */
interface ShowExistingFrameOptions {
  readonly profile?: number;
  readonly frameToShowMapIndex?: number;
}

/**
 * VP9 の profile を書く (VP9 Bitstream v0.7 §6.2)
 *
 * profile_low_bit、profile_high_bit の順に書き、profile 3 では reserved_zero を
 * 0 として書く。
 */
function writeProfile(writer: BitWriter, profile: number): void {
  if (!Number.isInteger(profile) || profile < 0 || profile > 3) {
    throw new Error(`test builder: invalid profile ${profile}`);
  }
  writer.writeBit((profile & 0b01) === 0b01);
  writer.writeBit((profile & 0b10) === 0b10);
  if (profile === 3) {
    writer.writeBit(false);
  }
}

/**
 * color_config() を書く (VP9 Bitstream v0.7 §6.2.2)
 *
 * profile 0 と 2 は 4:2:0 固定、profile 1 と 3 は subsampling の 2 bit を持つ。
 * 既定では BT.709 の 4:4:4、limited range を書く。
 */
function writeColorConfig(writer: BitWriter, profile: number, options: ColorConfigOptions): void {
  if (profile >= 2) {
    writer.writeBit(options.tenOrTwelveBit ?? false);
  }
  const colorSpace = options.colorSpace ?? 2;
  writer.writeBits(colorSpace, 3);
  if (colorSpace === 7) {
    // RGB は profile 1 と 3 でだけ使える。profile 1 と 3 は reserved_zero を 1 bit 持つ。
    if (profile !== 1 && profile !== 3) {
      throw new Error(`test builder: RGB color space requires profile 1 or 3, got ${profile}`);
    }
    writer.writeBit(false);
    return;
  }
  writer.writeBit(options.colorRange ?? false);
  if (profile === 1 || profile === 3) {
    writer.writeBit(options.subsamplingX ?? false);
    writer.writeBit(options.subsamplingY ?? false);
    writer.writeBit(false);
  }
}

/**
 * render_size() を書く (VP9 Bitstream v0.7 §6.2.4)
 */
function writeRenderSize(writer: BitWriter, present: boolean, width: number, height: number): void {
  writer.writeBit(present);
  if (present) {
    writer.writeBits(width - 1, 16);
    writer.writeBits(height - 1, 16);
  }
}

/**
 * tile_info() を書く (VP9 Bitstream v0.7 §6.2.13)
 *
 * tile_cols_log2 は width から求まる最小値から最大値までの範囲で、最大値へ向かう
 * ビット列を書く。tileColsLog2 を省略すると最小値 (最小のビット数) を書く。
 */
function writeTileInfo(
  writer: BitWriter,
  width: number,
  tileColsLog2: number | undefined,
  tileRowsLog2: number,
): void {
  const sb64Cols = Math.ceil(width / 64);
  let minLog2TileCols = 0;
  while (64 << minLog2TileCols < sb64Cols) {
    minLog2TileCols++;
  }
  let maxLog2TileCols = 1;
  while (sb64Cols >> maxLog2TileCols >= 4) {
    maxLog2TileCols++;
  }
  maxLog2TileCols -= 1;

  const resolvedTileColsLog2 = tileColsLog2 ?? minLog2TileCols;
  if (resolvedTileColsLog2 < minLog2TileCols || resolvedTileColsLog2 > maxLog2TileCols) {
    throw new Error(
      `test builder: tileColsLog2 ${resolvedTileColsLog2} is out of range ${minLog2TileCols}..${maxLog2TileCols} for width ${width}`,
    );
  }
  let remainingSteps = resolvedTileColsLog2 - minLog2TileCols;
  for (let index = 0; index < maxLog2TileCols - minLog2TileCols; index++) {
    if (remainingSteps > 0) {
      writer.writeBit(true);
      remainingSteps--;
    } else {
      writer.writeBit(false);
      break;
    }
  }

  if (tileRowsLog2 === 0) {
    writer.writeBit(false);
  } else if (tileRowsLog2 === 1) {
    writer.writeBit(true);
    writer.writeBit(false);
  } else if (tileRowsLog2 === 2) {
    writer.writeBit(true);
    writer.writeBit(true);
  } else {
    throw new Error(`test builder: invalid tileRowsLog2 ${tileRowsLog2}`);
  }
}

/**
 * loop_filter_params() を書く (VP9 Bitstream v0.7 §6.2.8)
 *
 * extended が true のときだけ delta_enabled と delta_update を立て、reference delta
 * と mode delta の更新を混在させる。
 */
function writeLoopFilterParams(writer: BitWriter, extended: boolean): void {
  writer.writeBits(extended ? 0b001010 : 0, 6);
  writer.writeBits(extended ? 0b010 : 0, 3);
  writer.writeBit(extended);
  if (!extended) {
    return;
  }
  writer.writeBit(true);
  for (let index = 0; index < 4; index++) {
    const update = index === 0 || index === 3;
    writer.writeBit(update);
    if (update) {
      writer.writeBits(index + 1, 6);
      writer.writeBit(index === 3);
    }
  }
  for (let index = 0; index < 2; index++) {
    const update = index === 0;
    writer.writeBit(update);
    if (update) {
      writer.writeBits(2, 6);
      writer.writeBit(true);
    }
  }
}

/**
 * quantization_params() を書く (VP9 Bitstream v0.7 §6.2.9 / §6.2.10)
 */
function writeQuantizationParams(writer: BitWriter, extended: boolean): void {
  writer.writeBits(extended ? 20 : 0, 8);
  for (let index = 0; index < 3; index++) {
    writer.writeBit(extended);
    if (extended) {
      writer.writeBits(index + 1, 4);
      writer.writeBit(index === 1);
    }
  }
}

/**
 * prob_coded と確率の値を書く (VP9 Bitstream v0.7 §6.2.12)
 */
function writeProbability(writer: BitWriter, coded: boolean): void {
  writer.writeBit(coded);
  if (coded) {
    writer.writeBits(200, 8);
  }
}

/**
 * segmentation_params() を書く (VP9 Bitstream v0.7 §6.2.11)
 *
 * extended が true のとき、update_map (tree probability と prediction probability)
 * と update_data (4 種類の feature を segment 0 だけ有効) を書く。
 */
function writeSegmentationParams(writer: BitWriter, extended: boolean): void {
  writer.writeBit(extended);
  if (!extended) {
    return;
  }
  writer.writeBit(true);
  for (let index = 0; index < 7; index++) {
    writeProbability(writer, index % 2 === 0);
  }
  writer.writeBit(true);
  for (let index = 0; index < 3; index++) {
    writeProbability(writer, index === 0);
  }
  writer.writeBit(true);
  writer.writeBit(false);
  for (let segment = 0; segment < SEGMENTATION_SEGMENT_COUNT; segment++) {
    for (let feature = 0; feature < SEGMENTATION_FEATURE_COUNT; feature++) {
      const enabled = segment === 0;
      writer.writeBit(enabled);
      if (!enabled) {
        continue;
      }
      const featureBits = SEGMENTATION_FEATURE_BITS[feature] ?? 0;
      if (featureBits > 0) {
        writer.writeBits(1, featureBits);
      }
      if (feature < 2) {
        writer.writeBit(feature === 1);
      }
    }
  }
}

/**
 * uncompressed header の共通の後半を書く
 *
 * refresh_frame_context 以降から header_size_in_bytes と末尾の padding bit までを
 * VP9 Bitstream v0.7 §6.2 の順に書く。padding まで書いた時点でバイト境界に揃う。
 */
function writeFrameHeaderTail(
  writer: BitWriter,
  options: {
    readonly width: number;
    readonly errorResilientMode: boolean;
    readonly extended: boolean;
    readonly tileColsLog2: number | undefined;
    readonly tileRowsLog2: number;
    readonly compressedHeaderSize: number;
  },
): void {
  if (!options.errorResilientMode) {
    writer.writeBit(false);
    writer.writeBit(false);
  }
  writer.writeBits(0, 2);
  writeLoopFilterParams(writer, options.extended);
  writeQuantizationParams(writer, options.extended);
  writeSegmentationParams(writer, options.extended);
  writeTileInfo(writer, options.width, options.tileColsLog2, options.tileRowsLog2);
  writer.writeBits(options.compressedHeaderSize, 16);
  writer.alignToByte();
}

/**
 * 合成 frame のバイト列を作る
 *
 * header の後ろに compressed header (0x5a) と tile data (0xa5) を続ける。
 * compressed header の中身は parser が読まないため、長さだけが重要である。
 */
function buildSyntheticFrame(
  headerBytes: Uint8Array,
  compressedHeaderSize: number,
  payloadBytes: number,
): SyntheticFrame {
  const bytes = new Uint8Array(headerBytes.length + compressedHeaderSize + payloadBytes);
  bytes.set(headerBytes, 0);
  bytes.fill(0x5a, headerBytes.length, headerBytes.length + compressedHeaderSize);
  bytes.fill(0xa5, headerBytes.length + compressedHeaderSize);
  return { bytes, headerBytes: headerBytes.length };
}

/**
 * key frame を組み立てる
 */
function buildKeyFrame(options: SharedFrameOptions): SyntheticFrame {
  const writer = new BitWriter();
  const profile = options.profile ?? 0;
  const errorResilientMode = options.errorResilientMode ?? false;
  const compressedHeaderSize = options.compressedHeaderSize ?? 1;

  writer.writeBits(0b10, 2);
  writeProfile(writer, profile);
  writer.writeBit(false);
  writer.writeBit(false);
  writer.writeBit(options.showFrame ?? true);
  writer.writeBit(errorResilientMode);
  writer.writeBits(FRAME_SYNC_CODE, 24);
  writeColorConfig(writer, profile, options);
  writer.writeBits(options.width - 1, 16);
  writer.writeBits(options.height - 1, 16);
  writeRenderSize(writer, options.renderSize ?? false, options.width, options.height);
  // key frame の refresh_frame_flags は 0xff に固定なので書かない。
  writeFrameHeaderTail(writer, {
    width: options.width,
    errorResilientMode,
    extended: options.extended ?? false,
    tileColsLog2: options.tileColsLog2,
    tileRowsLog2: options.tileRowsLog2 ?? 0,
    compressedHeaderSize,
  });
  return buildSyntheticFrame(writer.toBytes(), compressedHeaderSize, options.payloadBytes ?? 0);
}

/**
 * inter frame (intra_only ではない frame) を組み立てる
 *
 * foundRefIndex を省略すると found_ref を 3 つとも 0 にして inline の frame_size を
 * 書く。foundRefIndex を指定すると、その位置まで found_ref を 0 で書いてから 1 を
 * 書き、frame_size を書かない。width と height は inline の場合の frame_size、または
 * found_ref で参照する frame と同じ大きさでなければならない。
 */
function buildInterFrame(options: InterFrameOptions): SyntheticFrame {
  const writer = new BitWriter();
  const profile = options.profile ?? 0;
  const showFrame = options.showFrame ?? true;
  const errorResilientMode = options.errorResilientMode ?? false;
  const compressedHeaderSize = options.compressedHeaderSize ?? 1;
  const referenceFrameIndices = options.referenceFrameIndices ?? [0, 0, 0];

  writer.writeBits(0b10, 2);
  writeProfile(writer, profile);
  writer.writeBit(false);
  writer.writeBit(true);
  writer.writeBit(showFrame);
  writer.writeBit(errorResilientMode);
  if (!showFrame) {
    writer.writeBit(false);
  }
  if (!errorResilientMode) {
    writer.writeBits(0, 2);
  }
  writer.writeBits(options.refreshFrameFlags ?? 0, 8);
  for (const referenceFrameIndex of referenceFrameIndices) {
    writer.writeBits(referenceFrameIndex, 3);
    writer.writeBit(false);
  }

  const foundRefIndex = options.foundRefIndex;
  if (foundRefIndex === undefined) {
    writer.writeBit(false);
    writer.writeBit(false);
    writer.writeBit(false);
    writer.writeBits(options.width - 1, 16);
    writer.writeBits(options.height - 1, 16);
  } else {
    if (foundRefIndex < 0 || foundRefIndex > 2) {
      throw new Error(`test builder: invalid foundRefIndex ${foundRefIndex}`);
    }
    for (let index = 0; index <= foundRefIndex; index++) {
      writer.writeBit(index === foundRefIndex);
    }
  }
  writeRenderSize(writer, options.renderSize ?? false, options.width, options.height);
  writer.writeBit(false);
  if (options.interpolationFilterSwitchable ?? true) {
    writer.writeBit(true);
  } else {
    writer.writeBit(false);
    writer.writeBits(0, 2);
  }
  writeFrameHeaderTail(writer, {
    width: options.width,
    errorResilientMode,
    extended: options.extended ?? false,
    tileColsLog2: options.tileColsLog2,
    tileRowsLog2: options.tileRowsLog2 ?? 0,
    compressedHeaderSize,
  });
  return buildSyntheticFrame(writer.toBytes(), compressedHeaderSize, options.payloadBytes ?? 0);
}

/**
 * intra_only frame (show_frame が 0 の inter frame) を組み立てる
 */
function buildIntraOnlyFrame(options: IntraOnlyFrameOptions): SyntheticFrame {
  const writer = new BitWriter();
  const profile = options.profile ?? 0;
  const errorResilientMode = options.errorResilientMode ?? false;
  const compressedHeaderSize = options.compressedHeaderSize ?? 1;

  writer.writeBits(0b10, 2);
  writeProfile(writer, profile);
  writer.writeBit(false);
  writer.writeBit(true);
  writer.writeBit(false);
  writer.writeBit(errorResilientMode);
  writer.writeBit(true);
  if (!errorResilientMode) {
    writer.writeBits(0, 2);
  }
  writer.writeBits(FRAME_SYNC_CODE, 24);
  if (profile > 0) {
    writeColorConfig(writer, profile, options);
  }
  writer.writeBits(options.refreshFrameFlags ?? 0x01, 8);
  writer.writeBits(options.width - 1, 16);
  writer.writeBits(options.height - 1, 16);
  writeRenderSize(writer, options.renderSize ?? false, options.width, options.height);
  writeFrameHeaderTail(writer, {
    width: options.width,
    errorResilientMode,
    extended: options.extended ?? false,
    tileColsLog2: options.tileColsLog2,
    tileRowsLog2: options.tileRowsLog2 ?? 0,
    compressedHeaderSize,
  });
  return buildSyntheticFrame(writer.toBytes(), compressedHeaderSize, options.payloadBytes ?? 0);
}

/**
 * show_existing_frame を組み立てる
 *
 * show_existing_frame は frame_to_show_map_idx の後で終わり、compressed header も
 * payload も持たない。frame の大きさは uncompressed header のバイト数だけになる。
 */
function buildShowExistingFrame(options: ShowExistingFrameOptions): SyntheticFrame {
  const writer = new BitWriter();
  writer.writeBits(0b10, 2);
  writeProfile(writer, options.profile ?? 0);
  writer.writeBit(true);
  writer.writeBits(options.frameToShowMapIndex ?? 0, 3);
  writer.alignToByte();
  const bytes = writer.toBytes();
  return { bytes, headerBytes: bytes.length };
}

/**
 * superframe を組み立てる
 *
 * VP9 Bitstream v0.7 §B.2 のとおり、frame を連結した後ろに marker、frame サイズの
 * little-endian 配列、marker を置く。bytesPerFrameSize を省略すると、最大の frame
 * サイズを表せる最小のバイト数にする。
 */
function buildSuperframe(
  frames: readonly Uint8Array[],
  bytesPerFrameSizeOption?: number,
): Uint8Array {
  if (frames.length === 0 || frames.length > 8) {
    throw new Error(`test builder: invalid superframe frame count ${frames.length}`);
  }
  const maximumFrameSize = Math.max(...frames.map((frame) => frame.length));
  let minimumBytesPerFrameSize = 1;
  while (minimumBytesPerFrameSize < 4 && maximumFrameSize >= 2 ** (8 * minimumBytesPerFrameSize)) {
    minimumBytesPerFrameSize++;
  }
  const bytesPerFrameSize = bytesPerFrameSizeOption ?? minimumBytesPerFrameSize;
  if (!Number.isInteger(bytesPerFrameSize) || bytesPerFrameSize < 1 || bytesPerFrameSize > 4) {
    throw new Error(`test builder: invalid bytes per frame size ${bytesPerFrameSize}`);
  }
  if (maximumFrameSize >= 2 ** (8 * bytesPerFrameSize)) {
    throw new Error(
      `test builder: frame size ${maximumFrameSize} does not fit in ${bytesPerFrameSize} bytes`,
    );
  }

  const marker = 0xc0 | ((bytesPerFrameSize - 1) << 3) | (frames.length - 1);
  let totalFrameBytes = 0;
  for (const frame of frames) {
    totalFrameBytes += frame.length;
  }
  const indexSize = 2 + frames.length * bytesPerFrameSize;
  const superframe = new Uint8Array(totalFrameBytes + indexSize);
  let cursor = 0;
  for (const frame of frames) {
    superframe.set(frame, cursor);
    cursor += frame.length;
  }
  superframe[cursor] = marker;
  cursor++;
  for (const frame of frames) {
    let frameSize = frame.length;
    for (let byteIndex = 0; byteIndex < bytesPerFrameSize; byteIndex++) {
      superframe[cursor] = frameSize & 0xff;
      frameSize = Math.floor(frameSize / 256);
      cursor++;
    }
  }
  superframe[cursor] = marker;
  return superframe;
}

/** base64 の文字列をバイト列へ変換する */
function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * subsample 範囲が期待値と一致し、sample 全体を隙間なく覆うことを検証する
 */
function assertSubsamples(
  sample: Uint8Array,
  subsamples: readonly CencSubsample[],
  expected: readonly CencSubsample[],
  message: string,
): void {
  assert.deepEqual(subsamples, expected, `${message}: subsample 範囲が期待値と一致すること`);
  let coveredBytes = 0;
  for (const [index, subsample] of subsamples.entries()) {
    assert.isTrue(
      Number.isInteger(subsample.clearBytes) && subsample.clearBytes >= 0,
      `${message}: subsample ${index} の clearBytes が非負の整数であること`,
    );
    assert.isTrue(
      Number.isInteger(subsample.protectedBytes) && subsample.protectedBytes >= 0,
      `${message}: subsample ${index} の protectedBytes が非負の整数であること`,
    );
    assert.isFalse(
      subsample.clearBytes === 0 && subsample.protectedBytes === 0,
      `${message}: subsample ${index} の clear と protected が両方 0 でないこと`,
    );
    assert.equal(
      subsample.protectedBytes % 16,
      0,
      `${message}: subsample ${index} の protectedBytes が 16 の倍数であること`,
    );
    coveredBytes += subsample.clearBytes + subsample.protectedBytes;
  }
  assert.equal(
    coveredBytes,
    sample.length,
    `${message}: clear と protected の合計が sample 長と一致すること`,
  );
}

test("key frame は uncompressed header を 16 バイト境界まで clear にし、protected を 16 バイトの倍数に切り下げる", () => {
  // 1280x720 の profile 0 key frame の uncompressed header は 15 バイトになる。
  // clear は 16 バイトへ切り上がり、compressed header 1 バイトと tile data 20 バイトの
  // うち、先頭の 1 バイトも clear に含まれる。残りの 20 バイトは protected 20 バイトに
  // ならないため 16 バイトへ切り下げ、後ろの 4 バイトを clear にする。
  const frame = buildKeyFrame({ width: 1280, height: 720, payloadBytes: 20 });
  assert.equal(
    frame.headerBytes,
    15,
    "合成した key frame の uncompressed header が 15 バイトであること",
  );
  const mapper = new Vp9SubsampleMapper();
  const subsamples = mapper.subsamples(frame.bytes);
  assertSubsamples(
    frame.bytes,
    subsamples,
    [
      { clearBytes: 16, protectedBytes: 16 },
      { clearBytes: 4, protectedBytes: 0 },
    ],
    "key frame",
  );
});

test("16 バイト境界に届かない frame は全体を clear にする", () => {
  // header 15 バイトに compressed header 1 バイトを足した 16 バイトの frame。
  // 切り上げた clear の 16 バイトが frame 全体に届くため protected は無い。
  const frame = buildKeyFrame({ width: 1280, height: 720, payloadBytes: 0 });
  assert.equal(frame.bytes.length, 16, "合成した frame が 16 バイトであること");
  const mapper = new Vp9SubsampleMapper();
  const subsamples = mapper.subsamples(frame.bytes);
  assertSubsamples(
    frame.bytes,
    subsamples,
    [{ clearBytes: 16, protectedBytes: 0 }],
    "16 バイトの frame",
  );
});

test("protected が 16 バイトに満たない frame は全体を clear にする", () => {
  // header 15 バイト + compressed header 1 バイト + tile data 1 バイトの 17 バイト。
  // clear は 16 バイトで、残りの 1 バイトは 16 バイトの倍数へ切り下げると 0 になる。
  // protected にするバイトが無いので frame 全体を clear にする。
  const frame = buildKeyFrame({ width: 1280, height: 720, payloadBytes: 1 });
  assert.equal(frame.bytes.length, 17, "合成した frame が 17 バイトであること");
  const mapper = new Vp9SubsampleMapper();
  const subsamples = mapper.subsamples(frame.bytes);
  assertSubsamples(
    frame.bytes,
    subsamples,
    [{ clearBytes: 17, protectedBytes: 0 }],
    "protected が 16 バイトに満たない frame",
  );
});

test("uncompressed header が 16 バイトを超える frame は次の 16 バイト境界まで clear にし、protected を 16 バイトの倍数にする", () => {
  // render_size、loop filter の delta、quantization の delta、segmentation、
  // tile_rows をすべて含む key frame を作る。header 長は 37 バイトなので clear は
  // 48 バイトへ切り上がる。tile data 40 バイトを足した 78 バイトの frame では、
  // 残りの 30 バイトを 16 バイトへ切り下げ、後ろの 14 バイトを clear にする。
  const frame = buildKeyFrame({
    width: 1280,
    height: 720,
    renderSize: true,
    extended: true,
    tileRowsLog2: 2,
    payloadBytes: 40,
  });
  assert.equal(
    frame.headerBytes,
    37,
    "合成した extended key frame の uncompressed header が 37 バイトであること",
  );
  assert.equal(frame.bytes.length, 78, "合成した extended key frame が 78 バイトであること");
  const mapper = new Vp9SubsampleMapper();
  const subsamples = mapper.subsamples(frame.bytes);
  assertSubsamples(
    frame.bytes,
    subsamples,
    [
      { clearBytes: 48, protectedBytes: 16 },
      { clearBytes: 14, protectedBytes: 0 },
    ],
    "extended key frame",
  );
});

test("12 bit の profile 2 key frame の color_config を解析する", () => {
  // profile 2 は ten_or_twelve_bit の 1 bit を color_config() の先頭に持ち、その後に
  // color_space と color_range が続く。ten_or_twelve_bit が 1 の 12 bit key frame でも
  // header 長 15 バイトから clear 16 バイトを求め、残りの 20 バイトを 16 バイトへ
  // 切り下げて protected、後ろの 4 バイトを clear にする。
  const frame = buildKeyFrame({
    profile: 2,
    tenOrTwelveBit: true,
    width: 1280,
    height: 720,
    payloadBytes: 20,
  });
  assert.equal(frame.headerBytes, 15, "合成した profile 2 key frame の header 長");
  const mapper = new Vp9SubsampleMapper();
  const subsamples = mapper.subsamples(frame.bytes);
  assertSubsamples(
    frame.bytes,
    subsamples,
    [
      { clearBytes: 16, protectedBytes: 16 },
      { clearBytes: 4, protectedBytes: 0 },
    ],
    "profile 2 key frame",
  );
});

test("inter frame は found_ref で参照した frame の大きさを tile_info の計算に使う", () => {
  // 幅 4096 の key frame が参照 frame slot を埋める。inter frame は slot 0 を
  // found_ref で参照し、uncompressed header に frame_size を持たない。tile_info の
  // tile_cols_log2 は幅 4096 から計算され、最大 4 bit を読む。inter frame の
  // header は 11 バイト、frame は 32 バイトで、clear 16 バイトの後の 16 バイトが
  // protected になる。slot 0 の大きさを追跡していなければ、この bit 列を正しく
  // 読めない。
  const keyFrame = buildKeyFrame({ width: 4096, height: 720, tileColsLog2: 4, payloadBytes: 20 });
  const interFrame = buildInterFrame({
    width: 4096,
    height: 720,
    foundRefIndex: 0,
    referenceFrameIndices: [0, 0, 0],
    tileColsLog2: 4,
    payloadBytes: 20,
  });
  const mapper = new Vp9SubsampleMapper();
  mapper.subsamples(keyFrame.bytes);
  const subsamples = mapper.subsamples(interFrame.bytes);
  assert.equal(interFrame.headerBytes, 11, "合成した found_ref inter frame の header 長");
  assert.equal(interFrame.bytes.length, 32, "合成した found_ref inter frame の長さ");
  assertSubsamples(
    interFrame.bytes,
    subsamples,
    [{ clearBytes: 16, protectedBytes: 16 }],
    "found_ref の inter frame",
  );
});

test("inter frame の inline frame_size と refresh_frame_flags を参照 frame の大きさへ反映する", () => {
  // key frame は 1280x720。次の inter frame は inline の frame_size で 4096x720 を持ち、
  // refresh_frame_flags 0x01 で slot 0 を更新する。最後の inter frame は slot 0 を
  // found_ref で参照するので、4096 幅の tile_info を読まなければならない。最後の
  // inter frame は header 11 バイト、frame 52 バイトで、clear 16 バイトの後の
  // 36 バイトを 16 バイトの倍数の 32 バイトへ切り下げ、後ろの 4 バイトを clear にする。
  const keyFrame = buildKeyFrame({ width: 1280, height: 720, payloadBytes: 16 });
  const updateFrame = buildInterFrame({
    width: 4096,
    height: 720,
    refreshFrameFlags: 0x01,
    tileColsLog2: 4,
    payloadBytes: 16,
  });
  const foundRefFrame = buildInterFrame({
    width: 4096,
    height: 720,
    foundRefIndex: 0,
    referenceFrameIndices: [0, 0, 0],
    refreshFrameFlags: 0,
    tileColsLog2: 4,
    payloadBytes: 40,
  });
  const mapper = new Vp9SubsampleMapper();
  mapper.subsamples(keyFrame.bytes);
  mapper.subsamples(updateFrame.bytes);
  const subsamples = mapper.subsamples(foundRefFrame.bytes);
  assert.equal(foundRefFrame.headerBytes, 11, "合成した found_ref inter frame の header 長");
  assert.equal(foundRefFrame.bytes.length, 52, "合成した found_ref inter frame の長さ");
  assertSubsamples(
    foundRefFrame.bytes,
    subsamples,
    [
      { clearBytes: 16, protectedBytes: 32 },
      { clearBytes: 4, protectedBytes: 0 },
    ],
    "inline 更新後の found_ref",
  );
});

test("intra_only frame は profile 0 と profile 1 のどちらも解析する", () => {
  // intra_only frame は show_frame が 0 の inter frame で、frame_type の後ろに
  // intra_only bit、reset_frame_context、sync code が続く。profile 1 では
  // color_config() も読む。profile 0 は header 15 バイト、profile 1 は header 16 バイトに
  // なり、どちらも clear 16 バイトの後ろの 20 / 21 バイトを protected 16 バイトへ
  // 切り下げ、端数を clear にする。
  for (const profile of [0, 1]) {
    const frame = buildIntraOnlyFrame({
      profile,
      width: 1280,
      height: 720,
      refreshFrameFlags: 0x01,
      payloadBytes: 20,
    });
    const mapper = new Vp9SubsampleMapper();
    const subsamples = mapper.subsamples(frame.bytes);
    const remainderBytes = profile === 0 ? 4 : 5;
    assertSubsamples(
      frame.bytes,
      subsamples,
      [
        { clearBytes: 16, protectedBytes: 16 },
        { clearBytes: remainderBytes, protectedBytes: 0 },
      ],
      `intra_only profile ${profile}`,
    );
  }
});

test("show_existing_frame は payload を持たないので sample 全体を clear にする", () => {
  // show_existing_frame は frame_marker、profile、show_existing_frame、index だけで
  // 終わり、profile 0 では 1 バイト、profile 3 では reserved_zero を含めて 2 バイトに
  // なる。payload が無いので frame 全体を clear にする。
  for (const profile of [0, 3]) {
    const frame = buildShowExistingFrame({ profile, frameToShowMapIndex: 2 });
    assert.isAtMost(frame.bytes.length, 2, `show_existing profile ${profile} の frame 長`);
    const mapper = new Vp9SubsampleMapper();
    const subsamples = mapper.subsamples(frame.bytes);
    assertSubsamples(
      frame.bytes,
      subsamples,
      [{ clearBytes: frame.bytes.length, protectedBytes: 0 }],
      `show_existing frame profile ${profile}`,
    );
  }
});

test("superframe は各 frame の header を frame 先頭基準の 16 バイト境界まで clear にし、protected の端数と index を clear にする", () => {
  // frame 0 は key frame、frame 1 は表示しない altref (show_frame が 0 の inter frame)、
  // frame 2 は表示する inter frame である。frame 1 は frame 0 を、frame 2 は frame 1 が
  // 更新する slot 1 を found_ref で参照する。tile data を 300 バイトにして frame サイズを
  // 255 より大きくし、superframe index の frame size を 2 バイト (little-endian) にする。
  // frame 1 と frame 2 の先頭は 16 の倍数ではないため、protected 開始は sample 先頭基準の
  // 16 バイト境界には揃わないが、各 frame の先頭から 16 バイト境界に揃う。
  // protected 長は 16 バイトの倍数へ切り下げ、端数と superframe index は次の clear に
  // まとめる。
  //
  // frame 0 (key frame) は 316 バイト (header 15 + compressed 1 + tile 300)。
  // clear 16 バイト、生の protected 300 バイトを 288 バイトへ切り下げ、端数 12。
  // frame 1 (altref) は 312 バイト (header 11 + compressed 1 + tile 300)。
  // frame 先頭 316 から clear 16 バイト、生の protected 296 バイトを 288 バイトへ
  // 切り下げ、端数 8。前の端数 12 と合わせた clear は 28。
  // frame 2 (displayed) は 311 バイト (header 10 + compressed 1 + tile 300)。
  // frame 先頭 628 から clear 16 バイト、生の protected 295 バイトを 288 バイトへ
  // 切り下げ、端数 7。前の端数 8 と合わせた clear は 24。
  // superframe index は 8 バイトで、最後の端数 7 と合わせた末尾の clear は 15。
  const keyFrame = buildKeyFrame({ width: 1280, height: 720, payloadBytes: 300 });
  const altrefFrame = buildInterFrame({
    width: 1280,
    height: 720,
    showFrame: false,
    foundRefIndex: 0,
    referenceFrameIndices: [0, 0, 0],
    refreshFrameFlags: 0x02,
    interpolationFilterSwitchable: false,
    payloadBytes: 300,
  });
  const displayedFrame = buildInterFrame({
    width: 1280,
    height: 720,
    foundRefIndex: 0,
    referenceFrameIndices: [1, 0, 0],
    refreshFrameFlags: 0,
    payloadBytes: 300,
  });
  const superframe = buildSuperframe([keyFrame.bytes, altrefFrame.bytes, displayedFrame.bytes]);
  assert.equal(
    (superframe[superframe.length - 1] ?? 0) & 0b1110_0000,
    0b1100_0000,
    "superframe の最終バイトが superframe marker を持つこと",
  );
  assert.equal(
    superframe.length,
    keyFrame.bytes.length + altrefFrame.bytes.length + displayedFrame.bytes.length + 8,
    "index が 8 バイトであること",
  );

  const mapper = new Vp9SubsampleMapper();
  const subsamples = mapper.subsamples(superframe);
  assertSubsamples(
    superframe,
    subsamples,
    [
      { clearBytes: 16, protectedBytes: 288 },
      { clearBytes: 28, protectedBytes: 288 },
      { clearBytes: 24, protectedBytes: 288 },
      { clearBytes: 15, protectedBytes: 0 },
    ],
    "altref を含む 3 frame の superframe",
  );
});

test("superframe 内の show_existing_frame、protected の端数、superframe index は clear にする", () => {
  // frame 0 は key frame、frame 1 は show_existing_frame。frame 1 は payload が無いので
  // frame 全体が clear になり、続く superframe index (2 バイトの marker + 1 バイト x 2 frame)
  // も clear になる。key frame は clear 16 バイト、protected 16 バイト、端数 4 バイトで、
  // この端数と frame 1 (1 バイト)、index (4 バイト) を合わせた 9 バイトが最後の clear に
  // まとまる。
  const keyFrame = buildKeyFrame({ width: 1280, height: 720, payloadBytes: 20 });
  const showExistingFrame = buildShowExistingFrame({ profile: 0, frameToShowMapIndex: 0 });
  const superframe = buildSuperframe([keyFrame.bytes, showExistingFrame.bytes]);
  const indexSize = 2 + 2 * 1;
  const keyRemainderBytes = 4;
  const mapper = new Vp9SubsampleMapper();
  const subsamples = mapper.subsamples(superframe);
  assertSubsamples(
    superframe,
    subsamples,
    [
      { clearBytes: 16, protectedBytes: 16 },
      {
        clearBytes: showExistingFrame.bytes.length + indexSize + keyRemainderBytes,
        protectedBytes: 0,
      },
    ],
    "show_existing_frame を含む superframe",
  );
});

test("WebCodecs の VP9 encoder が出力した key frame と delta frame を解析する", () => {
  // Chromium の WebCodecs VideoEncoder (codec "vp09.00.10.08"、64x64、latencyMode
  // "quality") が出力した key frame と、その後に続く delta frame を base64 で固定した。
  // 実際の encoder は found_ref、tile_info、loop filter、quantization、segmentation を
  // 実データで書くため、合成 frame だけでは抜けるフィールド位置の誤りを検出できる。
  // key frame は clear 32 バイト、protected 64 バイト (16 の倍数) になる。delta frame は
  // clear 16 バイトの後ろの生の protected が 110 / 109 バイトで、16 の倍数の 96 バイトへ
  // 切り下げ、端数の 14 / 13 バイトを clear にする。
  const keyFrame = decodeBase64(
    "gkmDQlAD8AP2BjgkHBg6AAAgQABrQ///moD/JHTOJ3yG0H6SYjO7od0LQ7ZLUAgrj2hv/+yocVPnPBk8rauoGdnb6yvcdi+q3cOhouyTY7mmJX///83X/////bwg56pA",
  );
  const firstDeltaFrame = decodeBase64(
    "hgBAkpwoSCAAA3AAABYt////YaH////YaH////YaH////YaH////YaH//+w0P//9hof//7DQ////7DQ///2Gh///sND///YaH////YaH//+w0P//9hof//7DQ/////vFP//+8U///7xT/+7O////+cP///5w////nD//8qgA",
  );
  const secondDeltaFrame = decodeBase64(
    "hgBAkpwoSYAAA3AAABYt////PKH////PKH////PKH////PKH////PKH//+eUP//88of//55Q////55Q///zyh///nlD///PKH////PKH//+eUP//88of//55Q/////fG///743///fG//3tv////hV///+FX///4Vf/+CkA=",
  );
  const mapper = new Vp9SubsampleMapper();
  assertSubsamples(
    keyFrame,
    mapper.subsamples(keyFrame),
    [{ clearBytes: 32, protectedBytes: 64 }],
    "WebCodecs の key frame",
  );
  assertSubsamples(
    firstDeltaFrame,
    mapper.subsamples(firstDeltaFrame),
    [
      { clearBytes: 16, protectedBytes: 96 },
      { clearBytes: 14, protectedBytes: 0 },
    ],
    "WebCodecs の 1 つ目の delta frame",
  );
  assertSubsamples(
    secondDeltaFrame,
    mapper.subsamples(secondDeltaFrame),
    [
      { clearBytes: 16, protectedBytes: 96 },
      { clearBytes: 13, protectedBytes: 0 },
    ],
    "WebCodecs の 2 つ目の delta frame",
  );

  // 実際の delta frame 2 つを superframe にまとめた場合も、各 frame の header と
  // superframe index が clear になり、frame をまたいで参照 frame を更新できる。
  // frame 0 の protected 96 バイトの後ろの端数 14 バイトは、frame 1 の clear 16 バイトと
  // 合わせて 30 バイトの clear になる。frame 1 の端数 13 バイトは index 4 バイトと
  // 合わせて末尾の clear 17 バイトになる。
  const superframe = buildSuperframe([firstDeltaFrame, secondDeltaFrame]);
  const superframeMapper = new Vp9SubsampleMapper();
  superframeMapper.subsamples(keyFrame);
  assertSubsamples(
    superframe,
    superframeMapper.subsamples(superframe),
    [
      { clearBytes: 16, protectedBytes: 96 },
      { clearBytes: 30, protectedBytes: 96 },
      { clearBytes: 17, protectedBytes: 0 },
    ],
    "WebCodecs の delta frame 2 つの superframe",
  );
});

test("空の sample、frame marker の不一致、切り詰めを Error で拒否する", () => {
  // 空の sample は VP9 frame を持たないので拒否する。
  assert.throws(
    () => new Vp9SubsampleMapper().subsamples(new Uint8Array(0)),
    /invalid VP9 sample: sample is empty/,
  );

  // frame marker が 0b10 でない sample は拒否する。最終バイトが superframe marker に
  // 見えないよう、先頭 2 bit だけを壊した短い sample にする。
  assert.throws(
    () => new Vp9SubsampleMapper().subsamples(new Uint8Array([0x00, 0x01, 0x02])),
    /frame marker must be 0b10/,
  );

  // frame sync code の途中で切れた sample は切り詰めとして拒否する。
  assert.throws(
    () => new Vp9SubsampleMapper().subsamples(new Uint8Array([0x82, 0x49, 0x83])),
    /truncated/,
  );

  // compressed header の長さが frame の残りバイト数を超える場合も拒否する。
  const longCompressedHeader = buildKeyFrame({
    width: 1280,
    height: 720,
    compressedHeaderSize: 8,
    payloadBytes: 0,
  });
  const truncatedCompressedHeader = longCompressedHeader.bytes.subarray(
    0,
    longCompressedHeader.headerBytes + 3,
  );
  assert.throws(
    () => new Vp9SubsampleMapper().subsamples(truncatedCompressedHeader),
    /header_size_in_bytes 8 exceeds the 3 bytes after the uncompressed header/,
  );

  // header_size_in_bytes は 1 以上でなければならない。
  const zeroCompressedHeader = buildKeyFrame({
    width: 1280,
    height: 720,
    compressedHeaderSize: 0,
    payloadBytes: 4,
  });
  assert.throws(
    () => new Vp9SubsampleMapper().subsamples(zeroCompressedHeader.bytes),
    /header_size_in_bytes must be greater than 0/,
  );

  // show_existing_frame は payload を持たないため、header の後ろに非ゼロのバイトが
  // ある sample は拒否する。
  const showExistingFrame = buildShowExistingFrame({ profile: 0, frameToShowMapIndex: 0 });
  const showExistingWithPayload = new Uint8Array(showExistingFrame.bytes.length + 1);
  showExistingWithPayload.set(showExistingFrame.bytes, 0);
  showExistingWithPayload[showExistingWithPayload.length - 1] = 0x01;
  assert.throws(
    () => new Vp9SubsampleMapper().subsamples(showExistingWithPayload),
    /show_existing_frame must not have a payload/,
  );
});

test("壊れた superframe index を Error で拒否する", () => {
  // 正常な 2 frame の superframe を作り、index の各部位を壊した sample を用意する。
  const keyFrame = buildKeyFrame({ width: 1280, height: 720, payloadBytes: 20 });
  const interFrame = buildInterFrame({
    width: 1280,
    height: 720,
    foundRefIndex: 0,
    payloadBytes: 20,
  });
  const validSuperframe = buildSuperframe([keyFrame.bytes, interFrame.bytes]);
  const indexSize = 2 + 2 * 1;
  const indexStart = validSuperframe.length - indexSize;

  // index 先頭の marker が最終バイトと一致しない場合は拒否する。
  const leadingMarkerMismatch = validSuperframe.slice();
  leadingMarkerMismatch[indexStart] = (leadingMarkerMismatch[indexStart] ?? 0) ^ 0xff;
  assert.throws(
    () => new Vp9SubsampleMapper().subsamples(leadingMarkerMismatch),
    /superframe index marker mismatch/,
  );

  // frame サイズの合計が sample 長と一致しない場合は拒否する。
  const frameSizeSumMismatch = validSuperframe.slice();
  frameSizeSumMismatch[indexStart + 1] = (frameSizeSumMismatch[indexStart + 1] ?? 0) + 1;
  assert.throws(
    () => new Vp9SubsampleMapper().subsamples(frameSizeSumMismatch),
    /does not match sample length/,
  );

  // frame サイズが 0 の frame を含む場合は拒否する。
  const zeroFrameSize = validSuperframe.slice();
  zeroFrameSize[indexStart + 1] = 0;
  assert.throws(
    () => new Vp9SubsampleMapper().subsamples(zeroFrameSize),
    /superframe frame 0 has size 0/,
  );

  // marker が指す superframe index の大きさが sample 長を超える場合は拒否する。
  // 0xde は superframe marker (0b110) と 7 frame x 4 バイトの frame size を持つ。
  assert.throws(
    () => new Vp9SubsampleMapper().subsamples(new Uint8Array([0x82, 0xde])),
    /superframe index size 30 exceeds sample length 2/,
  );

  // 単一 frame の最後のバイトが superframe marker に見える sample は、VP9
  // Bitstream v0.7 §B.4 の NOTE と §9.2.3 (exit_bool) の適合要件に反するため
  // 正当な単一 frame ではない。壊れた superframe として拒否し、単一 frame として
  // 読み直さない。
  const corruptedFinalMarker = keyFrame.bytes.slice();
  corruptedFinalMarker[corruptedFinalMarker.length - 1] = 0xc0;
  assert.throws(
    () => new Vp9SubsampleMapper().subsamples(corruptedFinalMarker),
    /superframe index marker mismatch/,
  );
});

test("未初期化の参照 frame を参照する inter frame を Error で拒否する", () => {
  // 先頭から inter frame を渡すと、参照 frame slot の大きさが分からないため拒否する。
  const interFrame = buildInterFrame({
    width: 1280,
    height: 720,
    foundRefIndex: 0,
    referenceFrameIndices: [0, 0, 0],
    payloadBytes: 40,
  });
  const mapper = new Vp9SubsampleMapper();
  assert.throws(
    () => mapper.subsamples(interFrame.bytes),
    /found_ref at index 0 refers to uninitialized reference frame slot 0/,
  );

  // 失敗した解析は参照 frame slot を初期化しない。key frame を渡せば同じ inter frame を
  // 解析できるようになり、key frame の大きさ (1280x720) が使われる。
  const keyFrame = buildKeyFrame({ width: 1280, height: 720, payloadBytes: 16 });
  mapper.subsamples(keyFrame.bytes);
  const subsamples = mapper.subsamples(interFrame.bytes);
  // inter frame は header 10 バイト、frame 51 バイト。clear 16 バイトの後ろの
  // 35 バイトを 32 バイトへ切り下げ、端数 3 バイトを clear にする。
  assertSubsamples(
    interFrame.bytes,
    subsamples,
    [
      { clearBytes: 16, protectedBytes: 32 },
      { clearBytes: 3, protectedBytes: 0 },
    ],
    "key frame の後の inter frame",
  );
});
