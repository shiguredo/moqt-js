/**
 * LOCMAF track 再生アダプターの単体テスト
 *
 * CMSF catalog の inline CMAF Header から、映像・音声の LOCMAF track を初期化し、
 * 実際に LOCMAF としてエンコードした Object を既存の再生経路向けに変換できることを
 * 確認する。保護された track の鍵解決は、CMAF Header の tenc 既定値と CMSF catalog の
 * contentProtections を直接組み合わせて検証する。
 */

import { assert, test } from "vite-plus/test";
import { buildCmafHeader, parseCmafPlaybackHeader, type CmafPlaybackProtection } from "../cmaf";
import {
  CMSF_CLEARKEY_SYSTEM_ID,
  encodeInlineInitData,
  type CmsfCatalog,
  type CmsfCatalogTrack,
  type CmsfContentProtection,
} from "../cmsf";
import type { MoqtObject } from "../dataStream";
import { ObjectStatus } from "../message";
import {
  GroupState,
  LocmafMissingReferenceError,
  buildLocmafChunkFromSample,
  createLocmafSampleTimingState,
  encodeDeltaObject,
  encodeFullObject,
  encodeObject,
  type CmafTrackInfo,
  type LocmafSampleInput,
} from "../locmaf";
import { MSF_VERSION } from "../msf";
import { encodeProperties, MOQTPropertyId } from "../properties";
import type { LocmafFrame } from "./locmafFrames";
import {
  LocmafTrackPlayback,
  LocmafWallClockMapper,
  resolveLocmafClearKey,
} from "./locmafPlayback";

/** テスト用の ClearKey の KID (UUID 表記) */
const KEY_ID_UUID = "01234567-89ab-cdef-0123-456789abcdef";

/** テスト用の ClearKey の KID (32 桁の 16 進数) */
const KEY_ID_HEX = "0123456789abcdef0123456789abcdef";

/** テスト用の AES-128 content key */
const KEY_HEX = "000102030405060708090a0b0c0d0e0f";

/** テスト用の Widevine の systemID (ClearKey ではない保護の例) */
const WIDEVINE_SYSTEM_ID = "edef8ba9-79d6-4ace-a3c8-27dcd51d21ed";

/** テスト用の CMAF Header の timescale */
const VIDEO_TIMESCALE = 1_000_000;

/** テスト用の映像 sample duration (マイクロ秒) */
const VIDEO_SAMPLE_DURATION = 33_333;

/**
 * テスト用の映像 track を組み立てる
 */
function makeVideoTrack(overrides?: Partial<CmsfCatalogTrack>): CmsfCatalogTrack {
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
 * テスト用の音声 track を組み立てる
 */
function makeAudioTrack(overrides?: Partial<CmsfCatalogTrack>): CmsfCatalogTrack {
  return {
    name: "audio",
    packaging: "locmaf",
    isLive: true,
    role: "audio",
    codec: "opus",
    bitrate: 64_000,
    samplerate: 48_000,
    channelConfig: "2",
    packagingMetadata: "version=0.4",
    initRef: "init-audio",
    ...overrides,
  };
}

/**
 * CMAF Header を inline init data として持つ CMSF catalog を作る
 */
function makeCatalog(track: CmsfCatalogTrack, headerBytes: Uint8Array): CmsfCatalog {
  const initID = track.initRef ?? "init";
  return {
    version: MSF_VERSION,
    tracks: [track],
    initDataList: [{ id: initID, type: "inline", data: encodeInlineInitData(headerBytes) }],
  };
}

/**
 * CMSF catalog の初期化データを参照するための initDataList を作る
 *
 * 保護情報だけを検証するテストで、CMAF Header の中身を必要としないときに使う。
 */
function makeDummyInitDataList(): CmsfCatalog["initDataList"] {
  return [{ id: "init-video", type: "inline", data: "AAAA" }];
}

/**
 * テスト用の受信 LOCMAF Object を作る
 */
function makeObject(
  groupId: bigint,
  objectId: bigint,
  payload: Uint8Array,
  properties?: Uint8Array,
): MoqtObject {
  return {
    groupId,
    objectId,
    status: ObjectStatus.NORMAL,
    payload,
    ...(properties === undefined ? {} : { properties }),
  };
}

/**
 * frame 配列の先頭を取り出す
 */
function firstFrame(frames: readonly LocmafFrame[]): LocmafFrame {
  const frame = frames[0];
  if (frame === undefined) {
    throw new Error("expected at least one LOCMAF frame");
  }
  return frame;
}

/**
 * AV1 の unprotected な LOCMAF 映像 Object を 2 つ作る
 *
 * 1 つ目は keyframe の full header、2 つ目は delta の差分オブジェクトである。
 * 同じ Group の delta chain になるよう GroupState と timing state を更新しながら
 * エンコードする。
 */
function makeAv1Objects(trackInfo: CmafTrackInfo): { first: Uint8Array; second: Uint8Array } {
  const timing = createLocmafSampleTimingState();
  const firstChunk = buildLocmafChunkFromSample(
    {
      data: new Uint8Array([0xaa, 0xbb, 0xcc]),
      type: "key",
      timestamp: 0,
      duration: VIDEO_SAMPLE_DURATION,
    },
    timing,
    { trackInfo, defaultDuration: VIDEO_SAMPLE_DURATION },
  );
  const firstEncoded = encodeFullObject(firstChunk.chunk, new GroupState(), trackInfo);
  const secondChunk = buildLocmafChunkFromSample(
    {
      data: new Uint8Array([0xdd, 0xee]),
      type: "delta",
      timestamp: VIDEO_SAMPLE_DURATION,
      duration: VIDEO_SAMPLE_DURATION,
    },
    firstChunk.nextState,
    { trackInfo, defaultDuration: VIDEO_SAMPLE_DURATION },
  );
  const secondEncoded = encodeDeltaObject(secondChunk.chunk, firstEncoded.nextState, trackInfo);
  return {
    first: encodeObject(firstEncoded.object),
    second: encodeObject(secondEncoded.object),
  };
}

/**
 * 保護された VP9 のサンプルに付ける subsample map を作る
 *
 * clear の内訳を variant で変える。前の Object の参照状態のまま次の delta を適用すると、
 * clear と protected の合計がサンプル長と一致しなくなる。
 */
function makeProtectedSubsampleMap(
  sampleLength: number,
  variant: number,
): { counts: number[]; bytesOfClearData: number[]; bytesOfProtectedData: number[] } {
  const clear = variant === 0 ? [16, 16] : variant === 1 ? [16, 17] : [16, 31];
  const first = clear[0] ?? 16;
  const second = clear[1] ?? 16;
  return {
    counts: [2],
    bytesOfClearData: [first, second],
    bytesOfProtectedData: [sampleLength - first - second, 0],
  };
}

/**
 * 保護された VP9 の LOCMAF 映像 Object を 3 つ作る
 *
 * 1 つ目は keyframe の full header、2 つ目と 3 つ目は delta である。3 つ目は 2 つ目を
 * 基準にした差分なので、2 つ目を飛ばして 3 つ目を適用すると参照状態がずれる。
 */
function makeProtectedVp9Objects(trackInfo: CmafTrackInfo): {
  first: Uint8Array;
  second: Uint8Array;
  third: Uint8Array;
} {
  const timing = createLocmafSampleTimingState();
  const makeSample = (
    length: number,
    type: "key" | "delta",
    timestamp: number,
    variant: number,
  ): LocmafSampleInput => ({
    data: new Uint8Array(length).fill(0xab),
    type,
    timestamp,
    duration: VIDEO_SAMPLE_DURATION,
    cenc: {
      iv: new Uint8Array(8).fill(variant + 1),
      subsampleMap: makeProtectedSubsampleMap(length, variant),
    },
  });
  const firstChunk = buildLocmafChunkFromSample(makeSample(100, "key", 0, 0), timing, {
    trackInfo,
    defaultDuration: VIDEO_SAMPLE_DURATION,
  });
  const firstEncoded = encodeFullObject(firstChunk.chunk, new GroupState(), trackInfo);
  const secondChunk = buildLocmafChunkFromSample(
    makeSample(120, "delta", VIDEO_SAMPLE_DURATION, 1),
    firstChunk.nextState,
    { trackInfo, defaultDuration: VIDEO_SAMPLE_DURATION },
  );
  const secondEncoded = encodeDeltaObject(secondChunk.chunk, firstEncoded.nextState, trackInfo);
  const thirdChunk = buildLocmafChunkFromSample(
    makeSample(140, "delta", VIDEO_SAMPLE_DURATION * 2, 2),
    secondChunk.nextState,
    { trackInfo, defaultDuration: VIDEO_SAMPLE_DURATION },
  );
  const thirdEncoded = encodeDeltaObject(thirdChunk.chunk, secondEncoded.nextState, trackInfo);
  return {
    first: encodeObject(firstEncoded.object),
    second: encodeObject(secondEncoded.object),
    third: encodeObject(thirdEncoded.object),
  };
}

/**
 * 保護された VP9 の LOCMAF 再生アダプターを作る
 */
async function makeProtectedVp9Playback(): Promise<{
  adapter: LocmafTrackPlayback;
  trackInfo: CmafTrackInfo;
}> {
  const header = buildCmafHeader({
    trackId: 1,
    timescale: VIDEO_TIMESCALE,
    track: { kind: "video", codec: "vp09.00.10.08", width: 640, height: 360 },
    protection: {
      scheme: "cenc",
      defaultKID: hexToBytes(KEY_ID_HEX),
      defaultPerSampleIvSize: 8,
    },
  });
  const playbackHeader = parseCmafPlaybackHeader(header.bytes);
  const track = makeVideoTrack({
    codec: "vp09.00.10.08",
    width: 640,
    height: 360,
    contentProtectionRefIDs: ["1"],
  });
  const catalog: CmsfCatalog = {
    version: MSF_VERSION,
    tracks: [track],
    initDataList: [{ id: "init-video", type: "inline", data: encodeInlineInitData(header.bytes) }],
    contentProtections: [makeClearKeyProtection()],
  };
  const adapter = await LocmafTrackPlayback.create(catalog, track, {
    clearKeys: { [KEY_ID_UUID]: KEY_HEX },
  });
  return { adapter, trackInfo: playbackHeader.trackInfo };
}

/**
 * 音声の unprotected な LOCMAF Object を 1 つ作る
 */
function makeOpusObject(trackInfo: CmafTrackInfo): Uint8Array {
  const chunk = buildLocmafChunkFromSample(
    {
      data: new Uint8Array([0x11, 0x22, 0x33]),
      type: "key",
      timestamp: 0,
      duration: 1_024,
    },
    createLocmafSampleTimingState(),
    { trackInfo, defaultDuration: 1_024 },
  );
  const encoded = encodeFullObject(chunk.chunk, new GroupState(), trackInfo);
  return encodeObject(encoded.object);
}

/**
 * テスト用の CENC 保護情報を作る
 */
function makeProtection(overrides?: Partial<CmafPlaybackProtection>): CmafPlaybackProtection {
  return {
    schemeType: "cenc",
    defaultIsProtected: true,
    defaultPerSampleIvSize: 8,
    defaultKID: hexToBytes(KEY_ID_HEX),
    defaultCryptByteBlock: 0,
    defaultSkipByteBlock: 0,
    ...overrides,
  };
}

/**
 * テスト用の ClearKey の contentProtection を作る
 */
function makeClearKeyProtection(overrides?: Partial<CmsfContentProtection>): CmsfContentProtection {
  return {
    refID: "1",
    defaultKID: [KEY_ID_UUID],
    scheme: "cenc",
    drmSystem: { systemID: CMSF_CLEARKEY_SYSTEM_ID },
    ...overrides,
  };
}

/**
 * テスト用の保護された映像 track を作る
 */
function makeProtectedCatalog(
  contentProtections: CmsfContentProtection[],
  options: {
    readonly trackOverrides?: Partial<CmsfCatalogTrack>;
    readonly withRefIDs?: boolean;
  } = {},
): { catalog: CmsfCatalog; track: CmsfCatalogTrack } {
  const track = makeVideoTrack({
    ...(options.withRefIDs === false ? {} : { contentProtectionRefIDs: ["1"] }),
    ...options.trackOverrides,
  });
  return {
    catalog: {
      version: MSF_VERSION,
      tracks: [track],
      initDataList: makeDummyInitDataList(),
      contentProtections,
    },
    track,
  };
}

/**
 * 16 進文字列をバイト列へ変換する (固定値のテストデータ用)
 */
function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/**
 * 非同期処理の例外を捕捉して返す
 */
async function captureRejectedError(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
    assert.fail(`expected an Error instance, got ${typeof error}`);
  }
  throw new Error("expected the promise to reject");
}

test("LocmafTrackPlayback.create: unprotected な AV1 track を CMSF catalog から初期化する", async () => {
  const header = buildCmafHeader({
    trackId: 1,
    timescale: VIDEO_TIMESCALE,
    track: { kind: "video", codec: "av01.0.04M.08", width: 640, height: 480 },
  });
  const track = makeVideoTrack();
  const catalog = makeCatalog(track, header.bytes);
  const adapter = await LocmafTrackPlayback.create(catalog, track);

  assert.equal(adapter.trackInfo.timescale, VIDEO_TIMESCALE);
  assert.isTrue(adapter.trackInfo.isVideo);
  assert.equal(adapter.codec.sampleEntryType, "av01");
  assert.isUndefined(adapter.protection);
  assert.isFalse(adapter.isEncrypted);
});

test("LocmafTrackPlayback.receiveObject: 映像 Object を sample に戻し、key/delta と時刻を返す", async () => {
  const header = buildCmafHeader({
    trackId: 1,
    timescale: VIDEO_TIMESCALE,
    track: { kind: "video", codec: "av01.0.04M.08", width: 640, height: 480 },
  });
  const playbackHeader = parseCmafPlaybackHeader(header.bytes);
  const track = makeVideoTrack();
  const catalog = makeCatalog(track, header.bytes);
  const adapter = await LocmafTrackPlayback.create(catalog, track);
  const payloads = makeAv1Objects(playbackHeader.trackInfo);

  // アダプターは Object の Properties を変更しない
  const originalProperties = Uint8Array.of(0x20, 0x01);
  const firstObject = makeObject(1n, 0n, payloads.first, originalProperties);
  const firstResult = adapter.receiveObject(firstObject);
  const firstFrames = firstResult.frames;
  assert.isFalse(firstResult.rawBoxesAccepted);
  assert.lengthOf(firstFrames, 1);
  const firstFrameInfo = firstFrame(firstFrames);
  assert.deepEqual(firstFrameInfo.data, new Uint8Array([0xaa, 0xbb, 0xcc]));
  assert.equal(firstFrameInfo.timestamp, 0);
  assert.equal(firstFrameInfo.duration, VIDEO_SAMPLE_DURATION);
  assert.isTrue(firstFrameInfo.isKeyFrame);
  assert.strictEqual(firstObject.properties, originalProperties);

  // 同じ受信 Object の変換結果は再利用され、受信状態を二重に進めない
  const cachedResult = adapter.receiveObject(firstObject);
  assert.strictEqual(cachedResult.frames, firstFrames);
  // キャッシュヒットは新しい受理ではない
  assert.isFalse(cachedResult.rawBoxesAccepted);

  const secondObject = makeObject(1n, 1n, payloads.second);
  const secondFrames = adapter.receiveObject(secondObject).frames;
  assert.lengthOf(secondFrames, 1);
  const secondFrameInfo = firstFrame(secondFrames);
  assert.deepEqual(secondFrameInfo.data, new Uint8Array([0xdd, 0xee]));
  assert.equal(secondFrameInfo.timestamp, VIDEO_SAMPLE_DURATION);
  assert.isFalse(secondFrameInfo.isKeyFrame);
});

test("LocmafTrackPlayback.receiveObject: 音声 Object は元の Property を保ち、sample を key として扱う", async () => {
  const header = buildCmafHeader({
    trackId: 2,
    timescale: 48_000,
    track: { kind: "audio", codec: "opus", sampleRate: 48_000, channelCount: 2 },
  });
  const playbackHeader = parseCmafPlaybackHeader(header.bytes);
  const track = makeAudioTrack();
  const catalog = makeCatalog(track, header.bytes);
  const adapter = await LocmafTrackPlayback.create(catalog, track);
  const payload = makeOpusObject(playbackHeader.trackInfo);
  const originalProperties = Uint8Array.of(0x20, 0x01);
  const object = makeObject(2n, 0n, payload, originalProperties);
  const frames = adapter.receiveObject(object).frames;

  assert.lengthOf(frames, 1);
  const frame = firstFrame(frames);
  assert.deepEqual(frame.data, new Uint8Array([0x11, 0x22, 0x33]));
  assert.equal(frame.timestamp, 0);
  // 48,000 Hz の 1,024 sample は 21,333.33... マイクロ秒
  assert.equal(frame.duration, 21_333);
  assert.isTrue(frame.isKeyFrame);
  assert.strictEqual(object.properties, originalProperties);
});

test("LocmafTrackPlayback.receiveObject: 新たに受理した rawBoxes を rawBoxesAccepted で伝え、キャッシュヒットでは false にする", async () => {
  const header = buildCmafHeader({
    trackId: 1,
    timescale: VIDEO_TIMESCALE,
    track: { kind: "video", codec: "av01.0.04M.08", width: 640, height: 480 },
  });
  const track = makeVideoTrack();
  const catalog = makeCatalog(track, header.bytes);
  const adapter = await LocmafTrackPlayback.create(catalog, track);
  const rawBoxesPayload = encodeObject({
    kind: "rawBoxes",
    rawBoxes: Uint8Array.of(0x00, 0x00, 0x00, 0x08, 0x66, 0x72, 0x65, 0x65),
  });
  const rawBoxes = makeObject(1n, 0n, rawBoxesPayload);

  // 新たに受理した rawBoxes はフレームを返さず、受理したことを別に伝える
  const first = adapter.receiveObject(rawBoxes);
  assert.lengthOf(first.frames, 0);
  assert.isTrue(first.rawBoxesAccepted);

  // 同じ Object のキャッシュヒットは新しい受理ではない
  const cached = adapter.receiveObject(rawBoxes);
  assert.lengthOf(cached.frames, 0);
  assert.isFalse(cached.rawBoxesAccepted);

  // 別の位置の rawBoxes は新たに受理する
  const next = adapter.receiveObject(makeObject(1n, 1n, rawBoxesPayload));
  assert.lengthOf(next.frames, 0);
  assert.isTrue(next.rawBoxesAccepted);

  // NORMAL 以外のステータスは payload が rawBoxes でも受信処理に入らない
  const ended = adapter.receiveObject({
    ...makeObject(1n, 2n, rawBoxesPayload),
    status: ObjectStatus.END_OF_GROUP,
  });
  assert.lengthOf(ended.frames, 0);
  assert.isFalse(ended.rawBoxesAccepted);

  // NORMAL でも payload が空なら rawBoxes として受理しない
  const empty = adapter.receiveObject(makeObject(1n, 3n, new Uint8Array(0)));
  assert.lengthOf(empty.frames, 0);
  assert.isFalse(empty.rawBoxesAccepted);
});

test("LocmafTrackPlayback.dataForFrame: 平文 track の sample data をそのまま返す", async () => {
  const header = buildCmafHeader({
    trackId: 1,
    timescale: VIDEO_TIMESCALE,
    track: { kind: "video", codec: "av01.0.04M.08", width: 640, height: 480 },
  });
  const playbackHeader = parseCmafPlaybackHeader(header.bytes);
  const track = makeVideoTrack();
  const catalog = makeCatalog(track, header.bytes);
  const adapter = await LocmafTrackPlayback.create(catalog, track);
  const payloads = makeAv1Objects(playbackHeader.trackInfo);
  const frames = adapter.receiveObject(makeObject(1n, 0n, payloads.first)).frames;
  const frame = firstFrame(frames);
  assert.deepEqual(await adapter.dataForFrame(frame), new Uint8Array([0xaa, 0xbb, 0xcc]));
});

test("LocmafTrackPlayback.receiveObject: 参照のない Group の delta Object を LocmafMissingReferenceError で拒否し、full header で復帰する", async () => {
  const header = buildCmafHeader({
    trackId: 1,
    timescale: VIDEO_TIMESCALE,
    track: { kind: "video", codec: "av01.0.04M.08", width: 640, height: 480 },
  });
  const playbackHeader = parseCmafPlaybackHeader(header.bytes);
  const track = makeVideoTrack();
  const catalog = makeCatalog(track, header.bytes);
  const adapter = await LocmafTrackPlayback.create(catalog, track);
  const payloads = makeAv1Objects(playbackHeader.trackInfo);

  // Group の途中から購読した場合、最初の Object は delta header であり得る。
  let thrown: unknown;
  try {
    adapter.receiveObject(makeObject(1n, 1n, payloads.second));
  } catch (error) {
    thrown = error;
  }
  assert.instanceOf(thrown, LocmafMissingReferenceError);

  // 解析に失敗した Group の状態は破棄され、次の full header から再開できる。
  const frames = adapter.receiveObject(makeObject(1n, 0n, payloads.first)).frames;
  assert.lengthOf(frames, 1);
  assert.isTrue(firstFrame(frames).isKeyFrame);
});

test("LocmafTrackPlayback.receiveObject: Group 内で Object が欠けた delta を拒否し、full header で復帰する", async () => {
  const { adapter, trackInfo } = await makeProtectedVp9Playback();
  const payloads = makeProtectedVp9Objects(trackInfo);

  // Object 0 (full header) は受信できた
  const firstFrames = adapter.receiveObject(makeObject(1n, 0n, payloads.first)).frames;
  assert.lengthOf(firstFrames, 1);

  // Object 1 が届かず、Object 1 を基準にした delta の Object 2 が届いた。
  // そのまま適用すると参照状態がずれるため、missing reference として拒否する
  let thrown: unknown;
  try {
    adapter.receiveObject(makeObject(1n, 2n, payloads.third));
  } catch (error) {
    thrown = error;
  }
  assert.instanceOf(thrown, LocmafMissingReferenceError);

  // 欠落を検出した Group の参照状態は破棄済みなので、遅れて届いた Object 1 も適用しない
  let delayed: unknown;
  try {
    adapter.receiveObject(makeObject(1n, 1n, payloads.second));
  } catch (error) {
    delayed = error;
  }
  assert.instanceOf(delayed, LocmafMissingReferenceError);

  // 次の Group の full header から復帰できる
  const recovered = adapter.receiveObject(makeObject(2n, 0n, payloads.first)).frames;
  assert.lengthOf(recovered, 1);
  assert.isTrue(firstFrame(recovered).isKeyFrame);
});

test("LocmafTrackPlayback.receiveObject: Prior Object ID Gap が示す欠けは連続として delta を適用する", async () => {
  const { adapter, trackInfo } = await makeProtectedVp9Playback();
  const payloads = makeProtectedVp9Objects(trackInfo);
  adapter.receiveObject(makeObject(1n, 0n, payloads.first));

  // Object 1 と 2 は存在しない。Object 3 は Object 0 の次に存在する delta である
  const properties = encodeProperties([{ id: MOQTPropertyId.PRIOR_OBJECT_ID_GAP, value: 2n }]);
  const frames = adapter.receiveObject(makeObject(1n, 3n, payloads.second, properties)).frames;
  assert.lengthOf(frames, 1);
  assert.isFalse(firstFrame(frames).isKeyFrame);
});

test("LocmafTrackPlayback.receiveObject: 欠落後の full header は参照状態を確立し直す", async () => {
  const { adapter, trackInfo } = await makeProtectedVp9Playback();
  const payloads = makeProtectedVp9Objects(trackInfo);
  adapter.receiveObject(makeObject(1n, 0n, payloads.first));

  // Object 1 を飛ばして、同じ Group の Object 2 として full header が届いた場合
  const frames = adapter.receiveObject(makeObject(1n, 2n, payloads.first)).frames;
  assert.lengthOf(frames, 1);
  assert.isTrue(firstFrame(frames).isKeyFrame);
});

test("LocmafWallClockMapper: 音声と映像で共有するオフセットでメディア時刻を壁時計へ写す", () => {
  const mapper = new LocmafWallClockMapper();
  assert.equal(mapper.toWallClockMicros(1_000_000, 5_000_000), 5_000_000);
  // 2 つ目の sample は到着時刻がずれても、最初に決めたオフセットを共有する
  assert.equal(mapper.toWallClockMicros(1_033_333, 5_100_000), 5_033_333);
  mapper.reset();
  assert.equal(mapper.toWallClockMicros(2_000_000, 9_000_000), 9_000_000);
});

// WebCodecs の timestamp は整数のマイクロ秒であり、小数の timestamp を復号へ渡すと
// 復号器の出力と対応表の入力記録が一致しなくなる (整数へ丸める必要がある)。
// 到着壁時計の小数部を含むオフセットでも、写した結果が整数になることを固定する。
test("LocmafWallClockMapper: 写した壁時計は整数のマイクロ秒になる", () => {
  const mapper = new LocmafWallClockMapper();
  const arrival = 1_780_000_000_123_456.8;
  const first = mapper.toWallClockMicros(1_000_000, arrival);
  assert.isTrue(Number.isInteger(first), "最初の写像が整数であること");
  assert.equal(first, 1_780_000_000_123_457);

  // オフセットが小数を持つため、2 つ目の media 時刻でも結果が整数であること
  const second = mapper.toWallClockMicros(1_033_333, arrival);
  assert.isTrue(Number.isInteger(second), "2 つ目の写像が整数であること");
  assert.equal(second, 1_780_000_000_156_790);
});

test("LocmafTrackPlayback.create: catalog codec と CMAF Header の sample entry が不一致なら拒否する", async () => {
  const header = buildCmafHeader({
    trackId: 1,
    timescale: VIDEO_TIMESCALE,
    track: { kind: "video", codec: "vp09.00.10.08", width: 640, height: 480 },
  });
  const track = makeVideoTrack({ codec: "av01.0.04M.08" });
  const catalog = makeCatalog(track, header.bytes);
  const error = await captureRejectedError(() => LocmafTrackPlayback.create(catalog, track));
  assert.include(error.message, "does not match catalog codec");
});

test("resolveLocmafClearKey: ClearKey cenc の保護情報から鍵を解決する", async () => {
  const { catalog, track } = makeProtectedCatalog([makeClearKeyProtection()]);
  const key = await resolveLocmafClearKey(catalog, track, makeProtection(), {
    [KEY_ID_UUID]: KEY_HEX,
  });
  assert.isNotNull(key);
  if (key !== null) {
    assert.equal(key.algorithm.name, "AES-CTR");
  }
});

test("resolveLocmafClearKey: 保護されていない track は鍵を要求しない", async () => {
  const { catalog, track } = makeProtectedCatalog([], { withRefIDs: false });
  const key = await resolveLocmafClearKey(catalog, track, undefined, undefined);
  assert.isNull(key);
});

test("resolveLocmafClearKey: 保護の有無が catalog と CMAF Header で食い違う場合に拒否する", async () => {
  const { catalog, track } = makeProtectedCatalog([makeClearKeyProtection()]);
  const unprotectedError = await captureRejectedError(() =>
    resolveLocmafClearKey(catalog, track, undefined, undefined),
  );
  assert.include(unprotectedError.message, "catalog contentProtectionRefIDs signals protection");

  const { catalog: catalogWithoutRefs, track: trackWithoutRefs } = makeProtectedCatalog(
    [makeClearKeyProtection()],
    { withRefIDs: false },
  );
  const protectedError = await captureRejectedError(() =>
    resolveLocmafClearKey(catalogWithoutRefs, trackWithoutRefs, makeProtection(), {
      [KEY_ID_UUID]: KEY_HEX,
    }),
  );
  assert.include(protectedError.message, "requires contentProtectionRefIDs");
});

test("resolveLocmafClearKey: cenc 以外の scheme、ClearKey 以外の DRM、KID 不一致を拒否する", async () => {
  const cbcsProtection = makeProtection({
    schemeType: "cbcs",
    defaultPerSampleIvSize: 0,
  });
  const { catalog: cbcsCatalog, track: cbcsTrack } = makeProtectedCatalog([
    makeClearKeyProtection({ scheme: "cbcs" }),
  ]);
  const cbcsError = await captureRejectedError(() =>
    resolveLocmafClearKey(cbcsCatalog, cbcsTrack, cbcsProtection, {
      [KEY_ID_UUID]: KEY_HEX,
    }),
  );
  assert.include(cbcsError.message, "unsupported LOCMAF protection scheme 'cbcs'");

  // §5.4: W3C EME の Common System ID は ClearKey の DRM System ID ではない
  const { catalog: commonSystemIdCatalog, track: commonSystemIdTrack } = makeProtectedCatalog([
    makeClearKeyProtection({
      drmSystem: { systemID: "1077efec-c0b2-4d02-ace3-3c1e52e2fb4b" },
    }),
  ]);
  const commonSystemIdError = await captureRejectedError(() =>
    resolveLocmafClearKey(commonSystemIdCatalog, commonSystemIdTrack, makeProtection(), {
      [KEY_ID_UUID]: KEY_HEX,
    }),
  );
  assert.include(commonSystemIdError.message, "ClearKey is required");

  const { catalog: widevineCatalog, track: widevineTrack } = makeProtectedCatalog([
    makeClearKeyProtection({
      drmSystem: { systemID: WIDEVINE_SYSTEM_ID },
    }),
  ]);
  const widevineError = await captureRejectedError(() =>
    resolveLocmafClearKey(widevineCatalog, widevineTrack, makeProtection(), {
      [KEY_ID_UUID]: KEY_HEX,
    }),
  );
  assert.include(widevineError.message, "ClearKey is required");

  const { catalog: mismatchCatalog, track: mismatchTrack } = makeProtectedCatalog([
    makeClearKeyProtection({ scheme: "cbcs" }),
  ]);
  const schemeMismatchError = await captureRejectedError(() =>
    resolveLocmafClearKey(mismatchCatalog, mismatchTrack, makeProtection(), {
      [KEY_ID_UUID]: KEY_HEX,
    }),
  );
  assert.include(schemeMismatchError.message, "does not match CMAF Header scheme");

  const otherKeyID = "fedcba9876543210fedcba9876543210";
  const { catalog: kidMismatchCatalog, track: kidMismatchTrack } = makeProtectedCatalog([
    makeClearKeyProtection({
      defaultKID: ["aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"],
    }),
  ]);
  const kidMismatchError = await captureRejectedError(() =>
    resolveLocmafClearKey(kidMismatchCatalog, kidMismatchTrack, makeProtection(), {
      [otherKeyID]: KEY_HEX,
    }),
  );
  assert.include(kidMismatchError.message, "is not listed in the ClearKey contentProtection");
});

test("resolveLocmafClearKey: 鍵が指定されていない場合に拒否し、鍵の値をメッセージへ含めない", async () => {
  const { catalog, track } = makeProtectedCatalog([makeClearKeyProtection()]);
  const missingError = await captureRejectedError(() =>
    resolveLocmafClearKey(catalog, track, makeProtection(), undefined),
  );
  assert.include(missingError.message, `requires a ClearKey for KID ${KEY_ID_HEX}`);
  assert.notInclude(missingError.message, KEY_HEX);
});
