/**
 * LOCMAF chunk から WebCodecs の frame interface 向けの sample 情報を取り出す
 *
 * draft-einarsson-moq-locmaf-02 §16 (Frame Interfaces) に従い、CMAF chunk の mdat を
 * sample 単位に分け、decode time と composition time offset から presentation time を、
 * sample flags から key/delta を求める。CENC の per-sample metadata も sample ごとに取り
 * 出す。CMAF Header から得た CmafTrackInfo を呼び出し側が渡す。
 *
 * LOCMAF の各 sample は track timescale 単位の時刻を持つ。WebCodecs の timestamp と
 * duration はマイクロ秒なので、ここで換算する。composition time offset が 0 でない
 * B-frame も含め、presentation time で返す。
 *
 * 仕様の節番号・field の意味は将来の版で変わる可能性がある。
 */

import type { CencSubsample } from "../cenc";
import {
  LocmafError,
  type CmafTrackInfo,
  type LocmafCenc,
  type LocmafChunk,
  type LocmafSubsampleMap,
} from "../locmaf";

/**
 * sample_flags の sample_is_non_sync_sample (bit 16)
 *
 * ISO/IEC 14496-12 §8.8.3.1 の sample_flags は 32 bit 全体を運ぶ。keyframe でない
 * sample はこのビットが 1 になり、sync sample では 0 になる。LOCMAF の sample flags は
 * このビットを含む完全な 32 bit 値である (draft-einarsson-moq-locmaf-02 §10.2)。
 */
const SAMPLE_IS_NON_SYNC_SAMPLE = 0x0001_0000;

/** マイクロ秒へ換算する前の track timescale の上限 (mdhd.timescale は u32) */
const MAX_TIMESCALE = 0xffff_ffff;

/** WebCodecs の timestamp に収められる整数の上限 (Number.MAX_SAFE_INTEGER) */
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/** WebCodecs の timestamp に収められる整数の下限 (Number.MIN_SAFE_INTEGER) */
const MIN_SAFE_INTEGER_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

/**
 * LOCMAF の 1 sample に付く CENC の per-sample 情報
 *
 * full-sample 暗号化の sample では `subsamples` を省略する。subsample 暗号化では
 * clear / protected の並びを sample ごとに取り出して渡す。per-sample IV を持たない
 * 保護方式 (constant IV を使う cbcs) では `iv` を省略する。
 */
export interface LocmafFrameCenc {
  /** tenc と chunk が示す per-sample IV のサイズ (バイト) */
  readonly perSampleIvSize: number;
  /** この sample の per-sample IV。per-sample IV を持たない場合は省略する */
  readonly iv?: Uint8Array;
  /** subsample 暗号化の範囲。full-sample 暗号化の場合は省略する */
  readonly subsamples?: readonly CencSubsample[];
}

/**
 * LOCMAF の 1 sample を WebCodecs の frame interface へ渡すための情報
 */
export interface LocmafFrame {
  /** sample データ。入力の mdat payload の一部を参照する */
  readonly data: Uint8Array;
  /** presentation time (マイクロ秒)。decode time + composition time offset */
  readonly timestamp: number;
  /** sample の duration (マイクロ秒) */
  readonly duration: number;
  /** 映像の sync sample か。音声の sample は常に true */
  readonly isKeyFrame: boolean;
  /** CENC の per-sample 情報。保護されていない sample や CENC metadata が無い場合は省略する */
  readonly cenc?: LocmafFrameCenc;
}

/**
 * track timescale 単位の時刻をマイクロ秒へ換算する
 *
 * LOC の toDecoderMicroseconds と同じく、整数で割って
 * 端数を切り捨てる。負の時刻は 0 方向へ切り捨てる。WebCodecs の timestamp は number
 * なので、安全な整数の範囲を超える場合は LocmafError にする。
 */
function ticksToMicroseconds(ticks: bigint, timescale: number): number {
  if (!Number.isInteger(timescale) || timescale <= 0 || timescale > MAX_TIMESCALE) {
    throw new LocmafError(
      `invalid LOCMAF track timescale: expected an integer in 1-${MAX_TIMESCALE}, got ${timescale}`,
    );
  }
  const micros = (ticks * 1_000_000n) / BigInt(timescale);
  if (micros > MAX_SAFE_INTEGER_BIGINT || micros < MIN_SAFE_INTEGER_BIGINT) {
    throw new LocmafError(
      `LOCMAF sample timestamp out of range for WebCodecs: ${ticks} at timescale ${timescale} is outside the safe integer microsecond range`,
    );
  }
  return Number(micros);
}

/**
 * sample ごとの値が非負の safe integer であることを検証する
 */
function requireNonNegativeInteger(value: number, context: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new LocmafError(
      `invalid LOCMAF chunk ${context}: expected a non-negative safe integer, got ${value}`,
    );
  }
  return value;
}

/**
 * composition time offset が符号付き 32 bit の整数であることを検証する
 */
function requireCompositionTimeOffset(value: number, index: number): number {
  if (!Number.isInteger(value) || value < -0x8000_0000 || value > 0x7fff_ffff) {
    throw new LocmafError(
      `invalid LOCMAF chunk compositionTimeOffsets[${index}]: expected a signed 32-bit integer, got ${value}`,
    );
  }
  return value;
}

/**
 * chunk のサンプル配列が sampleCount と一致することを検証する
 */
function validateSampleArrays(chunk: LocmafChunk): void {
  const n = chunk.sampleCount;
  if (!Number.isInteger(n) || n < 0) {
    throw new LocmafError(
      `invalid LOCMAF chunk sampleCount: expected a non-negative integer, got ${n}`,
    );
  }
  for (const [name, length] of [
    ["sampleDurations", chunk.sampleDurations.length],
    ["sampleSizes", chunk.sampleSizes.length],
    ["sampleFlags", chunk.sampleFlags.length],
    ["compositionTimeOffsets", chunk.compositionTimeOffsets.length],
  ] as const) {
    if (length !== n) {
      throw new LocmafError(
        `invalid LOCMAF chunk ${name}: length ${length} does not match sampleCount ${n}`,
      );
    }
  }
  let sizeSum = 0;
  for (const size of chunk.sampleSizes) {
    requireNonNegativeInteger(size, "sampleSizes");
    if (sizeSum > Number.MAX_SAFE_INTEGER - size) {
      throw new LocmafError(
        "invalid LOCMAF chunk: sum of sampleSizes exceeds the safe integer range",
      );
    }
    sizeSum += size;
  }
  for (const duration of chunk.sampleDurations) {
    requireNonNegativeInteger(duration, "sampleDurations");
  }
  for (const flags of chunk.sampleFlags) {
    requireNonNegativeInteger(flags, "sampleFlags");
  }
  for (let index = 0; index < chunk.compositionTimeOffsets.length; index++) {
    const offset = chunk.compositionTimeOffsets[index];
    if (offset === undefined) {
      throw new LocmafError(
        `invalid LOCMAF chunk compositionTimeOffsets[${index}]: value is missing`,
      );
    }
    requireCompositionTimeOffset(offset, index);
  }
  if (sizeSum !== chunk.mdatPayload.length) {
    throw new LocmafError(
      `invalid LOCMAF chunk: sum of sampleSizes ${sizeSum} does not match mdat payload length ${chunk.mdatPayload.length}`,
    );
  }
}

/**
 * CENC の subsample map を sample ごとの区間に分ける
 *
 * LocmafSubsampleMap は全 sample 分の subsample を sample 順に平坦化している。
 * counts[i] が sample i の subsample 数であり、clear / protected の配列を先頭から
 * 消費していく。flatIndex を呼び出し側がサンプルを進めるたびに更新する。
 */
function subsamplesForSample(
  map: LocmafSubsampleMap,
  sampleIndex: number,
  flatIndex: number,
): { subsamples: CencSubsample[]; nextFlatIndex: number } {
  const count = map.counts[sampleIndex];
  if (count === undefined || !Number.isInteger(count) || count < 0) {
    throw new LocmafError(
      `invalid LOCMAF chunk subsampleMap.counts[${sampleIndex}]: expected a non-negative integer, got ${String(count)}`,
    );
  }
  const subsamples: CencSubsample[] = [];
  let nextFlatIndex = flatIndex;
  for (let index = 0; index < count; index++) {
    const clearBytes = map.bytesOfClearData[nextFlatIndex];
    const protectedBytes = map.bytesOfProtectedData[nextFlatIndex];
    if (
      clearBytes === undefined ||
      protectedBytes === undefined ||
      !Number.isSafeInteger(clearBytes) ||
      clearBytes < 0 ||
      !Number.isSafeInteger(protectedBytes) ||
      protectedBytes < 0
    ) {
      throw new LocmafError(
        `invalid LOCMAF chunk subsampleMap[${nextFlatIndex}]: expected non-negative safe integers for clear and protected bytes`,
      );
    }
    subsamples.push({ clearBytes, protectedBytes });
    nextFlatIndex++;
  }
  return { subsamples, nextFlatIndex };
}

/**
 * CENC metadata の配列長と per-sample IV の範囲を先に検証する
 *
 * LocmafChunk は LOCMAF codec が検証済みの値を渡す契約だが、この module の入力は
 * 呼び出し側が組み立てることもできるため、index 参照の前提をここで確かめる。
 */
function validateCencMetadata(chunk: LocmafChunk, cenc: LocmafCenc): void {
  const n = chunk.sampleCount;
  const ivSize = cenc.perSampleIvSize;
  if (ivSize !== 0 && ivSize !== 8 && ivSize !== 16) {
    throw new LocmafError(
      `invalid LOCMAF chunk cenc.perSampleIvSize: expected 0, 8, or 16, got ${ivSize}`,
    );
  }
  if (cenc.initializationVectors.length !== n * ivSize) {
    throw new LocmafError(
      `invalid LOCMAF chunk cenc.initializationVectors: length ${cenc.initializationVectors.length} does not match sampleCount ${n} * perSampleIvSize ${ivSize}`,
    );
  }
  const map = cenc.subsampleMap;
  if (map === undefined) {
    return;
  }
  if (map.counts.length !== n) {
    throw new LocmafError(
      `invalid LOCMAF chunk cenc.subsampleMap.counts: length ${map.counts.length} does not match sampleCount ${n}`,
    );
  }
  let totalSubsamples = 0;
  for (const count of map.counts) {
    requireNonNegativeInteger(count, "cenc.subsampleMap.counts");
    totalSubsamples += count;
  }
  if (
    map.bytesOfClearData.length !== totalSubsamples ||
    map.bytesOfProtectedData.length !== totalSubsamples
  ) {
    throw new LocmafError(
      `invalid LOCMAF chunk cenc.subsampleMap: clear/protected byte arrays must have ${totalSubsamples} entries, got ${map.bytesOfClearData.length}/${map.bytesOfProtectedData.length}`,
    );
  }
}

/**
 * LOCMAF chunk から sample ごとの frame 情報を取り出す
 *
 * sample の data は入力 chunk の mdatPayload の一部を参照する (コピーしない)。呼び出し側が
 * sample を復号器へ渡す間は、元の chunk の payload を保持すること。
 *
 * presentation time は decode time に composition time offset を加えた時刻を track
 * timescale からマイクロ秒へ換算する (draft-einarsson-moq-locmaf-02 §16)。key/delta は
 * 映像では sample_flags の sample_is_non_sync_sample で決め、音声では常に key とする。
 * sample flags が 0 の映像 sample は非同期ビットが立っていないため key になる。
 *
 * @param chunk - LOCMAF codec が復元した chunk
 * @param trackInfo - CMAF Header から取り出した track 情報
 * @returns sample 順の frame 情報。sampleCount が 0 なら空配列
 * @throws LocmafError trackInfo と chunk の値が一致しない、または範囲外のとき
 */
export function extractLocmafFrames(chunk: LocmafChunk, trackInfo: CmafTrackInfo): LocmafFrame[] {
  validateSampleArrays(chunk);
  if (chunk.baseMediaDecodeTime < 0n) {
    throw new LocmafError(
      `invalid LOCMAF chunk baseMediaDecodeTime: expected a non-negative integer, got ${chunk.baseMediaDecodeTime}`,
    );
  }
  const cenc = chunk.cenc;
  if (cenc !== undefined) {
    validateCencMetadata(chunk, cenc);
  }

  const frames: LocmafFrame[] = [];
  let mdatOffset = 0;
  let decodeTime = chunk.baseMediaDecodeTime;
  let flatSubsampleIndex = 0;
  for (let index = 0; index < chunk.sampleCount; index++) {
    const durationTicks = chunk.sampleDurations[index] ?? 0;
    const size = chunk.sampleSizes[index] ?? 0;
    const flags = chunk.sampleFlags[index] ?? 0;
    const compositionTimeOffset = chunk.compositionTimeOffsets[index] ?? 0;
    const presentationTicks = decodeTime + BigInt(compositionTimeOffset);
    const data = chunk.mdatPayload.subarray(mdatOffset, mdatOffset + size);
    mdatOffset += size;
    decodeTime += BigInt(durationTicks);

    let frameCenc: LocmafFrameCenc | undefined;
    if (cenc !== undefined) {
      let iv: Uint8Array | undefined;
      if (cenc.perSampleIvSize > 0) {
        const ivStart = index * cenc.perSampleIvSize;
        iv = cenc.initializationVectors.subarray(ivStart, ivStart + cenc.perSampleIvSize);
      }
      let subsamples: CencSubsample[] | undefined;
      if (cenc.subsampleMap !== undefined) {
        const extracted = subsamplesForSample(cenc.subsampleMap, index, flatSubsampleIndex);
        flatSubsampleIndex = extracted.nextFlatIndex;
        if (extracted.subsamples.length > 0) {
          subsamples = extracted.subsamples;
        }
      }
      frameCenc = {
        perSampleIvSize: cenc.perSampleIvSize,
        ...(iv === undefined ? {} : { iv }),
        ...(subsamples === undefined ? {} : { subsamples }),
      };
    }

    frames.push({
      data,
      timestamp: ticksToMicroseconds(presentationTicks, trackInfo.timescale),
      duration: ticksToMicroseconds(BigInt(durationTicks), trackInfo.timescale),
      isKeyFrame: trackInfo.isVideo ? (flags & SAMPLE_IS_NON_SYNC_SAMPLE) === 0 : true,
      ...(frameCenc === undefined ? {} : { cenc: frameCenc }),
    });
  }
  return frames;
}
