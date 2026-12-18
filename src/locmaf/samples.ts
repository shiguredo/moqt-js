/**
 * エンコード済みの 1 sample から LOCMAF の effective chunk を作る
 *
 * LOCMAF Publisher が WebCodecs などのエンコーダー出力を CMAF の sample として
 * 扱うための補助機能である。moof は生成せず、LOCMAF の full / delta header を
 * 適用する前の 1 sample 分の effective 値だけを作る。
 *
 * 時刻と duration は track の timescale の単位で渡す。CMAF Header の
 * mdhd.timescale が 1,000,000 なら、WebCodecs のマイクロ秒をそのまま渡せる。
 * この関数は draft-einarsson-moq-locmaf-02 ではなく ISOBMFF の sample flags と
 * 一般的な CMAF sample の構成に基づく。仕様の改訂で sample の扱いが変わる可能性がある。
 */

import { MAX_MDAT_PAYLOAD } from "./constants";
import { LocmafError } from "./errors";
import { isProtectedTrack, validateCmafTrackInfo } from "./track";
import type { CmafTrackInfo, LocmafCenc, LocmafChunk } from "./types";

/** 映像の同期 sample (キーフレーム) の sample flags */
const VIDEO_KEY_SAMPLE_FLAGS = 0x0200_0000;
/** 映像の非同期 sample (差分フレーム) の sample flags */
const VIDEO_DELTA_SAMPLE_FLAGS = 0x0101_0000;

/**
 * track ごとの sample 時刻と sequence number の状態
 */
export interface LocmafSampleTimingState {
  /** 最初の sample の presentation timestamp。まだ sample が無いときは null */
  readonly originTimestamp: number | null;
  /** 次の sample の decode time (track timescale 単位) */
  readonly nextDecodeTime: number;
  /** 次の Object の mfhd sequence_number */
  readonly sequenceNumber: number;
}

/**
 * エンコーダーが出力した 1 sample
 */
export interface LocmafSampleInput {
  /** sample のデータ (mdat payload と同じ) */
  data: Uint8Array;
  /** キーフレームか差分フレームか */
  type: "key" | "delta";
  /** presentation timestamp (track timescale 単位) */
  timestamp: number;
  /** sample の duration (track timescale 単位)。不明なら null */
  duration: number | null;
  /** CENC の per-sample 情報。保護された track では必須 */
  cenc?: LocmafSampleCencInput;
}

/**
 * 1 sample の CENC 情報
 *
 * 保護された track の sample を暗号化したときに、その per-sample IV を渡す。
 * publisher が full-sample 暗号化を行う場合は IV だけを指定する。
 */
export interface LocmafSampleCencInput {
  /** per-sample IV (8 バイトまたは 16 バイト)。track の tenc の既定値と長さを合わせる */
  readonly iv: Uint8Array;
}

/**
 * sample から effective chunk を作るための設定
 */
export interface LocmafSampleBuildOptions {
  /** 対象 track の CMAF Header 情報 */
  trackInfo: CmafTrackInfo;
  /** duration が null のときに使う duration (track timescale 単位) */
  defaultDuration: number;
  /** 映像キーフレームの sample flags。省略時は 0x02000000 */
  keySampleFlags?: number;
  /** 映像差分フレームの sample flags。省略時は 0x01010000 */
  deltaSampleFlags?: number;
}

/**
 * sample 1 件から作った chunk と次の時刻状態
 */
export interface LocmafSampleBuildResult {
  /** 1 sample の effective chunk */
  chunk: LocmafChunk;
  /** 次の sample を作るための状態 */
  nextState: LocmafSampleTimingState;
}

/**
 * 0〜2^32-1 の整数であることを確認する
 */
function assertUint32(value: number, context: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new LocmafError(
      `invalid LOCMAF sample ${context}: expected an integer in 0-4294967295, got ${value}`,
    );
  }
}

/**
 * 0〜2^32-1 の整数を読み取る
 */
function requireUint32(value: number | null, fallback: number, context: string): number {
  const resolved = value ?? fallback;
  assertUint32(resolved, context);
  return resolved;
}

/**
 * 新しい時刻状態を作る
 *
 * @param sequenceNumber - 最初の Object の mfhd sequence_number。通常は 0
 */
export function createLocmafSampleTimingState(sequenceNumber = 0): LocmafSampleTimingState {
  assertUint32(sequenceNumber, "sequenceNumber");
  return { originTimestamp: null, nextDecodeTime: 0, sequenceNumber };
}

/**
 * エンコード済みの 1 sample から effective chunk を作る
 *
 * 1 sample の chunk を作り、sample flags と composition time offset を付ける。
 * decode time は track の先頭を 0 とし、sample duration の累積で進める。映像で
 * B-frame がある場合は、presentation timestamp と decode time の差を signed の
 * composition time offset として運ぶ。呼び出し側は、得られた chunk を
 * `encodeFullObject` / `encodeDeltaObject` に渡す。
 *
 * この関数は state を変更せず、成功時の次の状態を nextState で返す。
 *
 * @throws LocmafError CmafTrackInfo、状態、sample の値が範囲外の場合
 */
export function buildLocmafChunkFromSample(
  sample: LocmafSampleInput,
  state: LocmafSampleTimingState,
  options: LocmafSampleBuildOptions,
): LocmafSampleBuildResult {
  validateCmafTrackInfo(options.trackInfo);
  if (state.originTimestamp !== null && !Number.isSafeInteger(state.originTimestamp)) {
    throw new LocmafError(
      `invalid LOCMAF sample state: originTimestamp must be a safe integer, got ${state.originTimestamp}`,
    );
  }
  if (!Number.isSafeInteger(state.nextDecodeTime) || state.nextDecodeTime < 0) {
    throw new LocmafError(
      `invalid LOCMAF sample state: nextDecodeTime must be a non-negative safe integer, got ${state.nextDecodeTime}`,
    );
  }
  assertUint32(state.sequenceNumber, "state sequenceNumber");
  if (!Number.isSafeInteger(sample.timestamp)) {
    throw new LocmafError(
      `invalid LOCMAF sample: timestamp must be a safe integer, got ${sample.timestamp}`,
    );
  }
  if (!Number.isSafeInteger(options.defaultDuration)) {
    throw new LocmafError(
      `invalid LOCMAF sample: defaultDuration must be a safe integer, got ${options.defaultDuration}`,
    );
  }
  const duration = requireUint32(sample.duration, options.defaultDuration, "duration");
  if (sample.data.length > MAX_MDAT_PAYLOAD) {
    throw new LocmafError(
      `invalid LOCMAF sample: data length ${sample.data.length} exceeds ${MAX_MDAT_PAYLOAD}`,
    );
  }
  const cenc = resolveSampleCenc(sample, options.trackInfo);

  const originTimestamp = state.originTimestamp ?? sample.timestamp;
  const presentationTime = sample.timestamp - originTimestamp;
  const decodeTime = state.nextDecodeTime;
  const compositionTimeOffset = presentationTime - decodeTime;
  if (compositionTimeOffset < -0x8000_0000 || compositionTimeOffset > 0x7fff_ffff) {
    throw new LocmafError(
      `invalid LOCMAF sample: compositionTimeOffset ${compositionTimeOffset} does not fit in int32 for timestamp ${sample.timestamp} and decodeTime ${decodeTime}`,
    );
  }
  const keySampleFlags =
    options.keySampleFlags ?? (options.trackInfo.isVideo ? VIDEO_KEY_SAMPLE_FLAGS : 0);
  const deltaSampleFlags =
    options.deltaSampleFlags ?? (options.trackInfo.isVideo ? VIDEO_DELTA_SAMPLE_FLAGS : 0);
  assertUint32(keySampleFlags, "keySampleFlags");
  assertUint32(deltaSampleFlags, "deltaSampleFlags");
  const sampleFlags = sample.type === "key" ? keySampleFlags : deltaSampleFlags;
  const nextDecodeTime = decodeTime + duration;
  if (!Number.isSafeInteger(nextDecodeTime) || nextDecodeTime < 0) {
    throw new LocmafError(
      `invalid LOCMAF sample: nextDecodeTime ${nextDecodeTime} exceeds the safe integer range`,
    );
  }

  const chunk: LocmafChunk = {
    sampleCount: 1,
    baseMediaDecodeTime: BigInt(decodeTime),
    sequenceNumber: state.sequenceNumber,
    sampleDescriptionIndex: 1,
    sampleDurations: [duration],
    sampleSizes: [sample.data.length],
    sampleFlags: [sampleFlags],
    compositionTimeOffsets: [compositionTimeOffset],
    genBoxes: [],
    mdatPayload: sample.data,
    ...(cenc === undefined ? {} : { cenc }),
  };
  const nextState: LocmafSampleTimingState = {
    originTimestamp,
    nextDecodeTime,
    sequenceNumber: (state.sequenceNumber + 1) >>> 0,
  };
  return { chunk, nextState };
}

/**
 * sample の CENC 情報を chunk の cenc へ変換する
 *
 * 保護された track で per-sample IV を使う場合、sample に IV が無ければ再構成できない
 * (§13.1, §15.8)。tenc の既定 IV サイズと sample の IV の長さが一致しない場合も拒否する。
 * 保護されていない track に CENC 情報が付いている場合は拒否する。
 */
function resolveSampleCenc(
  sample: LocmafSampleInput,
  trackInfo: CmafTrackInfo,
): LocmafCenc | undefined {
  const protectedTrack = isProtectedTrack(trackInfo);
  const defaultIvSize = protectedTrack ? (trackInfo.tenc?.defaultPerSampleIvSize ?? 0) : 0;
  if (sample.cenc === undefined) {
    if (protectedTrack && defaultIvSize > 0) {
      throw new LocmafError(
        `invalid LOCMAF sample: protected track requires CENC information with per-sample IV size ${defaultIvSize}`,
      );
    }
    return undefined;
  }
  if (!protectedTrack) {
    throw new LocmafError(
      "invalid LOCMAF sample: CENC information is not allowed on an unprotected track",
    );
  }
  if (sample.cenc.iv.length !== defaultIvSize) {
    throw new LocmafError(
      `invalid LOCMAF sample: CENC IV length ${sample.cenc.iv.length} does not match tenc default_Per_Sample_IV_Size ${defaultIvSize}`,
    );
  }
  if (defaultIvSize !== 8 && defaultIvSize !== 16) {
    throw new LocmafError(
      `invalid LOCMAF sample: CENC per-sample IV size must be 8 or 16, got ${defaultIvSize}`,
    );
  }
  return {
    perSampleIvSize: defaultIvSize,
    initializationVectors: sample.cenc.iv.slice(),
  };
}
