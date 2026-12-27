/**
 * LOCMAF の購読テストで共有する CMAF Header、CMSF catalog、LOCMAF Object の fixture
 *
 * 高レベル MediaSubscriber と devtools Subscriber のテストが、実際に buildCmafHeader で
 * 作った Header と LOCMAF codec で作った Object を使えるようにまとめる。ファイル名を
 * `*.test.ts` にしないため、テストとしても配布物としても扱われない。
 */

import { buildCmafHeader } from "../cmaf";
import { encodeInlineInitData, type CmsfCatalog, type CmsfCatalogTrack } from "../cmsf";
import {
  GroupState,
  buildLocmafChunkFromSample,
  createLocmafSampleTimingState,
  encodeDeltaObject,
  encodeFullObject,
  encodeObject,
  type CmafTrackInfo,
  type LocmafChunk,
} from "../locmaf";
import { MSF_VERSION } from "../msf";

/** LOCMAF 映像の track timescale (マイクロ秒) */
export const LOCMAF_VIDEO_TIMESCALE = 1_000_000;

/** LOCMAF 映像の sample duration (マイクロ秒) */
export const LOCMAF_VIDEO_SAMPLE_DURATION = 33_333;

/** LOCMAF 音声の track timescale (Hz) */
export const LOCMAF_AUDIO_TIMESCALE = 48_000;

/** LOCMAF 音声の sample duration (track timescale 単位。AAC-LC / Opus の 1 frame 相当) */
export const LOCMAF_AUDIO_SAMPLE_DURATION = 1_024;

/**
 * テスト用の LOCMAF 映像 fixture
 */
export interface LocmafVideoFixture {
  readonly catalog: CmsfCatalog;
  readonly track: CmsfCatalogTrack;
  readonly headerBytes: Uint8Array;
  readonly trackInfo: CmafTrackInfo;
  /** keyframe の full header Object */
  readonly firstPayload: Uint8Array;
  /** 同じ Group の delta header Object */
  readonly secondPayload: Uint8Array;
  /**
   * 同じ Group の非キーフレームを運ぶ full header Object
   *
   * rawBoxes の後に続く full header が位置判定で欠落扱いにならないことを確認する。
   */
  readonly nonKeyFullPayload: Uint8Array;
  readonly firstSample: Uint8Array;
  readonly secondSample: Uint8Array;
}

/**
 * テスト用の LOCMAF 音声 fixture
 */
export interface LocmafAudioFixture {
  readonly catalog: CmsfCatalog;
  readonly track: CmsfCatalogTrack;
  readonly headerBytes: Uint8Array;
  readonly trackInfo: CmafTrackInfo;
  readonly payload: Uint8Array;
  readonly sample: Uint8Array;
}

/**
 * テスト用の LOCMAF 映像 track を作る
 */
export function makeLocmafVideoTrack(overrides?: Partial<CmsfCatalogTrack>): CmsfCatalogTrack {
  return {
    name: "video",
    packaging: "locmaf",
    isLive: true,
    role: "video",
    codec: "av01.0.04M.08",
    width: 640,
    height: 480,
    framerate: 30,
    bitrate: 1_000_000,
    packagingMetadata: "version=0.4",
    initRef: "init-video",
    ...overrides,
  };
}

/**
 * テスト用の LOCMAF 音声 track を作る
 */
export function makeLocmafAudioTrack(
  codec: "opus" | "aac" = "opus",
  overrides?: Partial<CmsfCatalogTrack>,
): CmsfCatalogTrack {
  return {
    name: "audio",
    packaging: "locmaf",
    isLive: true,
    role: "audio",
    codec: codec === "aac" ? "mp4a.40.2" : "opus",
    bitrate: 64_000,
    samplerate: 48_000,
    channelConfig: "2",
    packagingMetadata: "version=0.4",
    initRef: "init-audio",
    ...overrides,
  };
}

/**
 * AV1 映像の CMAF Header と LOCMAF Object を作る
 */
export function makeLocmafVideoFixture(): LocmafVideoFixture {
  const firstSample = Uint8Array.of(0xaa, 0xbb, 0xcc);
  const secondSample = Uint8Array.of(0xdd, 0xee);
  const header = buildCmafHeader({
    trackId: 1,
    timescale: LOCMAF_VIDEO_TIMESCALE,
    track: { kind: "video", codec: "av01.0.04M.08", width: 640, height: 480 },
  });
  const track = makeLocmafVideoTrack();
  const catalog: CmsfCatalog = {
    version: MSF_VERSION,
    tracks: [track],
    initDataList: [{ id: "init-video", type: "inline", data: encodeInlineInitData(header.bytes) }],
  };
  const trackInfo = header.trackInfo;
  const firstChunk = buildLocmafChunkFromSample(
    {
      data: firstSample,
      type: "key",
      timestamp: 0,
      duration: LOCMAF_VIDEO_SAMPLE_DURATION,
    },
    createLocmafSampleTimingState(),
    { trackInfo, defaultDuration: LOCMAF_VIDEO_SAMPLE_DURATION },
  );
  const firstEncoded = encodeFullObject(firstChunk.chunk, new GroupState(), trackInfo);
  const secondChunk = buildLocmafChunkFromSample(
    {
      data: secondSample,
      type: "delta",
      timestamp: LOCMAF_VIDEO_SAMPLE_DURATION,
      duration: LOCMAF_VIDEO_SAMPLE_DURATION,
    },
    firstChunk.nextState,
    { trackInfo, defaultDuration: LOCMAF_VIDEO_SAMPLE_DURATION },
  );
  const secondEncoded = encodeDeltaObject(secondChunk.chunk, firstEncoded.nextState, trackInfo);
  const nonKeyFullChunk = buildLocmafChunkFromSample(
    {
      data: Uint8Array.of(0xcc, 0xdd),
      type: "delta",
      timestamp: 0,
      duration: LOCMAF_VIDEO_SAMPLE_DURATION,
    },
    createLocmafSampleTimingState(),
    { trackInfo, defaultDuration: LOCMAF_VIDEO_SAMPLE_DURATION },
  );
  const nonKeyFullEncoded = encodeFullObject(nonKeyFullChunk.chunk, new GroupState(), trackInfo);
  return {
    catalog,
    track,
    headerBytes: header.bytes,
    trackInfo,
    firstPayload: encodeObject(firstEncoded.object),
    secondPayload: encodeObject(secondEncoded.object),
    nonKeyFullPayload: encodeObject(nonKeyFullEncoded.object),
    firstSample,
    secondSample,
  };
}

/**
 * Opus または AAC-LC 音声の CMAF Header と LOCMAF Object を作る
 */
export function makeLocmafAudioFixture(codec: "opus" | "aac" = "opus"): LocmafAudioFixture {
  const sample = Uint8Array.of(0x11, 0x22, 0x33);
  const codecString = codec === "aac" ? "mp4a.40.2" : "opus";
  const header = buildCmafHeader({
    trackId: 2,
    timescale: LOCMAF_AUDIO_TIMESCALE,
    track: {
      kind: "audio",
      codec: codecString,
      sampleRate: 48_000,
      channelCount: 2,
    },
  });
  const track = makeLocmafAudioTrack(codec);
  const catalog: CmsfCatalog = {
    version: MSF_VERSION,
    tracks: [track],
    initDataList: [{ id: "init-audio", type: "inline", data: encodeInlineInitData(header.bytes) }],
  };
  const trackInfo = header.trackInfo;
  const chunk = buildLocmafChunkFromSample(
    {
      data: sample,
      type: "key",
      timestamp: 0,
      duration: LOCMAF_AUDIO_SAMPLE_DURATION,
    },
    createLocmafSampleTimingState(),
    { trackInfo, defaultDuration: LOCMAF_AUDIO_SAMPLE_DURATION },
  );
  const encoded = encodeFullObject(chunk.chunk, new GroupState(), trackInfo);
  return {
    catalog,
    track,
    headerBytes: header.bytes,
    trackInfo,
    payload: encodeObject(encoded.object),
    sample,
  };
}

/**
 * 映像と音声の LOCMAF fixture を 1 つの CMSF catalog にまとめる
 */
export function makeLocmafMediaFixtures(audioCodec: "opus" | "aac" = "opus"): {
  readonly catalog: CmsfCatalog;
  readonly video: LocmafVideoFixture;
  readonly audio: LocmafAudioFixture;
} {
  const video = makeLocmafVideoFixture();
  const audio = makeLocmafAudioFixture(audioCodec);
  const initDataList = [
    ...(video.catalog.initDataList ?? []),
    ...(audio.catalog.initDataList ?? []),
  ];
  const catalog: CmsfCatalog = {
    version: MSF_VERSION,
    tracks: [video.track, audio.track],
    initDataList,
  };
  return { catalog, video, audio };
}

/**
 * テスト用の rawBoxes Object の payload を作る
 *
 * LOCMAF の rawBoxes は ISO BMFF box の列を運び、sample を含む chunk をそのまま運ぶことも
 * できる (draft-einarsson-moq-locmaf-02 §8.4 / §9 / §9.4)。ここでは高レベル API の
 * 再生処理が rawBoxes から sample を抽出しないことを確認するため、1 つの free box だけを
 * 持ち sample を含まない rawBoxes を使う。
 */
export function makeLocmafRawBoxesPayload(): Uint8Array {
  return encodeObject({
    kind: "rawBoxes",
    rawBoxes: Uint8Array.of(0x00, 0x00, 0x00, 0x08, 0x66, 0x72, 0x65, 0x65),
  });
}

/**
 * テスト用のイベントのみの full header Object の payload を作る
 *
 * draft-einarsson-moq-locmaf-02 §14 の event-only chunk は `trunSampleCount` が 0 で
 * sample を持たない。rawBoxes ではない通常の Object で再生非対応を通知しないことを
 * 確認するために使う。
 */
export function makeLocmafEventOnlyPayload(trackInfo: CmafTrackInfo): Uint8Array {
  const chunk: LocmafChunk = {
    sampleCount: 0,
    baseMediaDecodeTime: 0n,
    sequenceNumber: 0,
    sampleDescriptionIndex: 1,
    sampleDurations: [],
    sampleSizes: [],
    sampleFlags: [],
    compositionTimeOffsets: [],
    genBoxes: [],
    mdatPayload: new Uint8Array(0),
  };
  return encodeObject(encodeFullObject(chunk, new GroupState(), trackInfo).object);
}
