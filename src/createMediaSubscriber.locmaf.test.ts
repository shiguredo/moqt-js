/**
 * MediaSubscriber の LOCMAF 再生の単体テスト
 *
 * CMSF catalog の locmaf track を CMAF Header の設定で構成し、LOCMAF の key / delta
 * Object と音声 Object を sample に戻して既存の復号へ渡せることを確認する。Node には
 * WebCodecs が無いため、configure と decode の境界だけを記録用の実装に置き換える。
 */

import { assert, test } from "vite-plus/test";

import { MediaSubscriberImpl } from "./createMediaSubscriber";
import type { CmsfCatalog } from "./cmsf";
import type { MediaSubscriberCatalog, MediaSubscriberTrack } from "./codec/types";
import type { LocmafTrackPlayback } from "./mediaSubscriber/locmafPlayback";
import type { VideoDecodeOrder } from "./videoDecodeOrder";
import { ObjectStatus } from "./message";
import { withAudioDecoder, withVideoDecoder } from "./testSupport/helpers";
import { createTestSubscriber } from "./testSupport/mediaSubscriberTestSupport";
import {
  LOCMAF_VIDEO_SAMPLE_DURATION,
  makeLocmafAudioFixture,
  makeLocmafEventOnlyPayload,
  makeLocmafMediaFixtures,
  makeLocmafRawBoxesPayload,
} from "./testSupport/locmafFixtures";
import {
  LOCMAF_CLEARKEY_KEY_HEX,
  makeLocmafProtectedMediaFixtures,
} from "./testSupport/locmafProtectedFixtures";

/** 記録した映像の復号呼び出し */
interface RecordedVideoDecode {
  readonly data: Uint8Array;
  readonly type: "key" | "delta";
  readonly timestamp: number;
}

/** 記録した音声の復号呼び出し */
interface RecordedAudioDecode {
  readonly data: Uint8Array;
  readonly type: "key" | "delta";
  readonly timestamp: number | null;
}

/** 映像の復号器へ渡す呼び出しを受け取る最小の記録用オブジェクト */
interface RecordingVideoDecoder {
  decode(data: Uint8Array, type: "key" | "delta", timestamp: number): void;
}

/** 音声の復号器へ渡す呼び出しを受け取る最小の記録用オブジェクト */
interface RecordingAudioDecoder {
  decode(data: Uint8Array, type: "key" | "delta", timestamp: number | null): void;
}

/**
 * MediaSubscriberImpl の内部状態へ触るテスト用の制御口
 */
interface LocmafSubscriberControl {
  receivedCatalog: MediaSubscriberCatalog | null;
  audioTrackInfo: MediaSubscriberTrack | null;
  videoTrackInfo: MediaSubscriberTrack | null;
  sessionGeneration: number;
  audioInitialConfigPending: boolean;
  videoInitialConfigPending: boolean;
  audioDecoderConfigured: boolean;
  videoDecoderConfigured: boolean;
  audioDecoder: RecordingAudioDecoder | null;
  videoDecoder: RecordingVideoDecoder | null;
  audioLocmaf: LocmafTrackPlayback | null;
  videoLocmaf: LocmafTrackPlayback | null;
  audioDecodeOrder: unknown;
  videoDecodeOrder: VideoDecodeOrder;
  videoDecoderReconfiguring: boolean;
  videoConfigObject: object | null;
  locmafAudioDecodeChain: Promise<void>;
  locmafVideoDecodeChain: Promise<void>;
  extractTrackInfo(): void;
  setupDecoders(startGeneration: number): Promise<void>;
  applyInitialAudioConfig(): Promise<void>;
  applyInitialVideoConfig(): Promise<void>;
  handleVideoObject(obj: {
    groupId: bigint;
    objectId: bigint;
    status: number;
    payload: Uint8Array;
  }): void;
  receiveAudioObject(
    obj: { groupId: bigint; objectId: bigint; status: number; payload: Uint8Array },
    delivery: "subgroup" | "datagram",
  ): void;
  decodeLocmafAudioObject(
    obj: { groupId: bigint; objectId: bigint; status: number; payload: Uint8Array },
    delivery: "subgroup" | "datagram",
    arrivalWallClockMs: number,
  ): void;
}

/**
 * LOCMAF の構成を済ませたテスト用の購読を作る
 *
 * CMSF catalog を設定して extractTrackInfo を呼び、WebCodecs の境界を記録用の
 * クラスに置き換えて setupDecoders まで進める。
 */
async function setupLocmafSubscriber(
  catalog: CmsfCatalog,
  options: { readonly audio: boolean; readonly video: boolean },
  extraOptions?: { readonly clearKeys?: Readonly<Record<string, string>> },
): Promise<{
  readonly subscriber: MediaSubscriberImpl;
  readonly control: LocmafSubscriberControl;
  readonly videoConfigs: VideoDecoderConfig[];
  readonly audioConfigs: AudioDecoderConfig[];
  readonly errors: Error[];
}> {
  const { subscriber, errors } = createTestSubscriber({
    ...(options.audio ? { audio: {} } : {}),
    ...(options.video ? { video: {} } : {}),
    ...(extraOptions?.clearKeys === undefined ? {} : { clearKeys: extraOptions.clearKeys }),
    useWorker: false,
  });
  const control = subscriber as unknown as LocmafSubscriberControl;
  control.receivedCatalog = catalog;
  control.extractTrackInfo();

  const videoConfigs: VideoDecoderConfig[] = [];
  const audioConfigs: AudioDecoderConfig[] = [];
  const fakeVideoDecoder = class {
    readonly state = "configured";
    static async isConfigSupported(): Promise<{ supported: boolean }> {
      return { supported: true };
    }
    configure(config: VideoDecoderConfig): void {
      videoConfigs.push(config);
    }
  };
  const fakeAudioDecoder = class {
    readonly state = "configured";
    configure(config: AudioDecoderConfig): void {
      audioConfigs.push(config);
    }
  };

  await withVideoDecoder(fakeVideoDecoder, async () => {
    await withAudioDecoder(fakeAudioDecoder, async () => {
      await control.setupDecoders(control.sessionGeneration);
    });
  });
  return { subscriber, control, videoConfigs, audioConfigs, errors };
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

test("setupDecoders: CMSF catalog の LOCMAF 映像と Opus 音声を CMAF Header の設定で構成する", async () => {
  const { catalog, video } = makeLocmafMediaFixtures("opus");
  const { control, videoConfigs, audioConfigs } = await setupLocmafSubscriber(catalog, {
    audio: true,
    video: true,
  });

  assert.equal(control.audioTrackInfo?.packaging, "locmaf");
  assert.equal(control.videoTrackInfo?.packaging, "locmaf");
  assert.isNotNull(control.audioLocmaf);
  assert.isNotNull(control.videoLocmaf);
  assert.isTrue(control.audioDecoderConfigured);
  assert.isTrue(control.videoDecoderConfigured);
  assert.isNull(control.audioDecodeOrder);

  assert.equal(videoConfigs.length, 1);
  assert.equal(videoConfigs[0]?.codec, video.track.codec);
  assert.equal(videoConfigs[0]?.codedWidth, 640);
  assert.equal(videoConfigs[0]?.codedHeight, 480);
  assert.isUndefined(videoConfigs[0]?.description);
  assert.equal(audioConfigs.length, 1);
  assert.equal(audioConfigs[0]?.codec, "opus");
  assert.equal(audioConfigs[0]?.sampleRate, 48_000);
  assert.equal(audioConfigs[0]?.numberOfChannels, 2);
  assert.isUndefined(audioConfigs[0]?.description);

  // 初期 configure で LOC の Track Property を読み直して再構成しない
  await control.applyInitialAudioConfig();
  await control.applyInitialVideoConfig();
  assert.equal(videoConfigs.length, 1);
  assert.equal(audioConfigs.length, 1);
});

test("setupDecoders: LOCMAF の AAC 音声は CMAF Header の AudioSpecificConfig を description に渡す", async () => {
  const audio = makeLocmafAudioFixture("aac");
  const { control, audioConfigs } = await setupLocmafSubscriber(audio.catalog, {
    audio: true,
    video: false,
  });
  assert.isNotNull(control.audioLocmaf);
  assert.equal(audioConfigs.length, 1);
  assert.equal(audioConfigs[0]?.codec, "mp4a.40.2");
  assert.equal(audioConfigs[0]?.sampleRate, 48_000);
  assert.equal(audioConfigs[0]?.numberOfChannels, 2);
  const description = audioConfigs[0]?.description;
  assert.instanceOf(description, Uint8Array);
  if (description instanceof Uint8Array) {
    assert.isAbove(description.length, 0);
  }
});

test("handleVideoObject: LOCMAF の key / delta Object から sample を復号器へ渡す", async () => {
  const { catalog, video } = makeLocmafMediaFixtures("opus");
  const { subscriber, control } = await setupLocmafSubscriber(catalog, {
    audio: true,
    video: true,
  });
  const decoded: RecordedVideoDecode[] = [];
  control.videoDecoder = {
    decode(data, type, timestamp) {
      decoded.push({ data: new Uint8Array(data), type, timestamp });
    },
  };
  control.videoDecoderConfigured = true;

  control.handleVideoObject({
    groupId: 1n,
    objectId: 0n,
    status: ObjectStatus.NORMAL,
    payload: video.firstPayload,
  });
  control.handleVideoObject({
    groupId: 1n,
    objectId: 1n,
    status: ObjectStatus.NORMAL,
    payload: video.secondPayload,
  });
  await control.locmafVideoDecodeChain;

  assert.equal(decoded.length, 2);
  assert.deepEqual(decoded[0]?.data, video.firstSample);
  assert.equal(decoded[0]?.type, "key");
  assert.deepEqual(decoded[1]?.data, video.secondSample);
  assert.equal(decoded[1]?.type, "delta");
  assert.equal(
    (decoded[1]?.timestamp ?? 0) - (decoded[0]?.timestamp ?? 0),
    LOCMAF_VIDEO_SAMPLE_DURATION,
  );
  const stats = subscriber.getStats().video;
  assert.equal(stats?.framesReceived, 2);
  assert.equal(stats?.keyFramesReceived, 1);
  assert.equal(stats?.bytesReceived, video.firstPayload.length + video.secondPayload.length);
});

test("receiveAudioObject: LOCMAF の音声 Object から sample を復号器へ渡す", async () => {
  const { catalog, audio } = makeLocmafMediaFixtures("opus");
  const { subscriber, control } = await setupLocmafSubscriber(catalog, {
    audio: true,
    video: true,
  });
  const decoded: RecordedAudioDecode[] = [];
  control.audioDecoder = {
    decode(data, type, timestamp) {
      decoded.push({ data: new Uint8Array(data), type, timestamp });
    },
  };
  control.audioDecoderConfigured = true;

  control.receiveAudioObject(
    {
      groupId: 1n,
      objectId: 0n,
      status: ObjectStatus.NORMAL,
      payload: audio.payload,
    },
    "subgroup",
  );
  await control.locmafAudioDecodeChain;

  assert.equal(decoded.length, 1);
  assert.deepEqual(decoded[0]?.data, audio.sample);
  assert.equal(decoded[0]?.type, "key");
  assert.isNumber(decoded[0]?.timestamp);
  const stats = subscriber.getStats().audio;
  assert.equal(stats?.framesReceived, 1);
  assert.equal(stats?.subgroupFramesReceived, 1);
  assert.equal(stats?.datagramFramesReceived, 0);
  assert.equal(stats?.bytesReceived, audio.payload.length);
});

test("setupDecoders: ClearKey で保護された LOCMAF 映像と音声を CMAF Header と ClearKey で構成する", async () => {
  const protectedFixtures = await makeLocmafProtectedMediaFixtures();
  const { control, videoConfigs, audioConfigs } = await setupLocmafSubscriber(
    protectedFixtures.catalog,
    { audio: true, video: true },
    { clearKeys: protectedFixtures.clearKeys },
  );

  assert.isNotNull(control.audioLocmaf);
  assert.isNotNull(control.videoLocmaf);
  assert.isTrue(control.audioLocmaf?.isEncrypted === true);
  assert.isTrue(control.videoLocmaf?.isEncrypted === true);
  assert.equal(videoConfigs[0]?.codec, "av01.0.04M.08");
  assert.equal(audioConfigs[0]?.codec, "opus");
  assert.isUndefined(videoConfigs[0]?.description);
  assert.isUndefined(audioConfigs[0]?.description);
});

test("handleVideoObject: ClearKey で保護された LOCMAF 映像を復号して sample を復号器へ渡す", async () => {
  const protectedFixtures = await makeLocmafProtectedMediaFixtures();
  const { control } = await setupLocmafSubscriber(
    protectedFixtures.catalog,
    { audio: true, video: true },
    { clearKeys: protectedFixtures.clearKeys },
  );
  const decoded: RecordedVideoDecode[] = [];
  control.videoDecoder = {
    decode(data, type, timestamp) {
      decoded.push({ data: new Uint8Array(data), type, timestamp });
    },
  };
  control.videoDecoderConfigured = true;
  const { video } = protectedFixtures;

  control.handleVideoObject({
    groupId: 1n,
    objectId: 0n,
    status: ObjectStatus.NORMAL,
    payload: video.firstPayload,
  });
  control.handleVideoObject({
    groupId: 1n,
    objectId: 1n,
    status: ObjectStatus.NORMAL,
    payload: video.secondPayload,
  });
  await control.locmafVideoDecodeChain;

  assert.equal(decoded.length, 2);
  assert.deepEqual(decoded[0]?.data, video.firstPlaintext);
  assert.equal(decoded[0]?.type, "key");
  assert.deepEqual(decoded[1]?.data, video.secondPlaintext);
  assert.equal(decoded[1]?.type, "delta");
});

test("receiveAudioObject: ClearKey で保護された LOCMAF 音声を復号して sample を復号器へ渡す", async () => {
  const protectedFixtures = await makeLocmafProtectedMediaFixtures();
  const { control } = await setupLocmafSubscriber(
    protectedFixtures.catalog,
    { audio: true, video: true },
    { clearKeys: protectedFixtures.clearKeys },
  );
  const decoded: RecordedAudioDecode[] = [];
  control.audioDecoder = {
    decode(data, type, timestamp) {
      decoded.push({ data: new Uint8Array(data), type, timestamp });
    },
  };
  control.audioDecoderConfigured = true;
  const { audio } = protectedFixtures;

  control.receiveAudioObject(
    {
      groupId: 1n,
      objectId: 0n,
      status: ObjectStatus.NORMAL,
      payload: audio.payload,
    },
    "subgroup",
  );
  await control.locmafAudioDecodeChain;

  assert.equal(decoded.length, 1);
  assert.deepEqual(decoded[0]?.data, audio.plaintext);
  assert.equal(decoded[0]?.type, "key");
});

test("setupDecoders: 保護された LOCMAF track で ClearKey が不足していると開始を拒否する", async () => {
  const protectedFixtures = await makeLocmafProtectedMediaFixtures();
  const error = await captureRejectedError(() =>
    setupLocmafSubscriber(protectedFixtures.catalog, { audio: true, video: true }),
  );
  assert.include(error.message, "requires a ClearKey for KID");
  assert.notInclude(error.message, LOCMAF_CLEARKEY_KEY_HEX);
});

/**
 * 高レベル API は rawBoxes から sample を抽出できない。新たに受理した rawBoxes を
 * `onError` で 1 回通知し、映像の位置判定は rawBoxes を欠落扱いしないことを確認する。
 */
test("handleVideoObject: rawBoxes は再生非対応を 1 回通知し、位置を更新して非キーの full header から再生を続ける", async () => {
  const { catalog, video } = makeLocmafMediaFixtures("opus");
  const { subscriber, control, errors } = await setupLocmafSubscriber(catalog, {
    audio: false,
    video: true,
  });
  const decoded: RecordedVideoDecode[] = [];
  control.videoDecoder = {
    decode(data, type, timestamp) {
      decoded.push({ data: new Uint8Array(data), type, timestamp });
    },
  };
  control.videoDecoderConfigured = true;

  control.handleVideoObject({
    groupId: 1n,
    objectId: 0n,
    status: ObjectStatus.NORMAL,
    payload: video.firstPayload,
  });
  control.handleVideoObject({
    groupId: 1n,
    objectId: 1n,
    status: ObjectStatus.NORMAL,
    payload: makeLocmafRawBoxesPayload(),
  });
  control.handleVideoObject({
    groupId: 1n,
    objectId: 2n,
    status: ObjectStatus.NORMAL,
    payload: video.nonKeyFullPayload,
  });
  await control.locmafVideoDecodeChain;

  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.message, "LOCMAF rawBoxes playback is not supported");
  // rawBoxes はフレームを作らず、その後の非キーの full header は欠落扱いにならずに復号される
  assert.equal(decoded.length, 2);
  assert.deepEqual(decoded[0]?.data, video.firstSample);
  assert.equal(decoded[0]?.type, "key");
  assert.deepEqual(decoded[1]?.data, Uint8Array.of(0xcc, 0xdd));
  assert.equal(decoded[1]?.type, "delta");
  const stats = subscriber.getStats().video;
  assert.equal(stats?.framesReceived, 2);
  assert.equal(stats?.missingReferenceFramesDropped, 0);
});

/**
 * 重複・遅着・キャッシュヒットは新しい受理ではないため、rawBoxes の通知を繰り返さない。
 * 映像では最初のキーフレームの後に rawBoxes を挟み、キャッシュヒットは
 * キーフレーム待ちの新しい Group で同じ Object の実体を再投入して確かめる。
 */
test("handleVideoObject: rawBoxes の重複・遅着・キャッシュヒットでは再通知しない", async () => {
  const { catalog, video } = makeLocmafMediaFixtures("opus");
  const { control, errors } = await setupLocmafSubscriber(catalog, {
    audio: false,
    video: true,
  });
  const decoded: RecordedVideoDecode[] = [];
  control.videoDecoder = {
    decode(data, type, timestamp) {
      decoded.push({ data: new Uint8Array(data), type, timestamp });
    },
  };
  control.videoDecoderConfigured = true;
  const rawBoxesPayload = makeLocmafRawBoxesPayload();

  control.handleVideoObject({
    groupId: 1n,
    objectId: 0n,
    status: ObjectStatus.NORMAL,
    payload: video.firstPayload,
  });
  control.handleVideoObject({
    groupId: 1n,
    objectId: 1n,
    status: ObjectStatus.NORMAL,
    payload: rawBoxesPayload,
  });
  assert.equal(errors.length, 1);

  // 同じ位置の別 Object は重複として捨てられ、通知しない
  control.handleVideoObject({
    groupId: 1n,
    objectId: 1n,
    status: ObjectStatus.NORMAL,
    payload: rawBoxesPayload,
  });
  // 復号済みの位置より前の Object は遅着として捨てられ、通知しない
  control.handleVideoObject({
    groupId: 1n,
    objectId: 0n,
    status: ObjectStatus.NORMAL,
    payload: rawBoxesPayload,
  });
  assert.equal(errors.length, 1);

  // キーフレーム待ちの新しい Group では、同じ Object の実体の 2 回目がキャッシュヒットになる。
  // 1 回目だけを新たに受理した rawBoxes として通知する
  const rawBoxes = {
    groupId: 2n,
    objectId: 0n,
    status: ObjectStatus.NORMAL,
    payload: rawBoxesPayload,
  };
  control.handleVideoObject(rawBoxes);
  control.handleVideoObject(rawBoxes);
  await control.locmafVideoDecodeChain;

  assert.equal(errors.length, 2);
  for (const error of errors) {
    assert.equal(error.message, "LOCMAF rawBoxes playback is not supported");
  }
  // rawBoxes からはフレームを作らない
  assert.equal(decoded.length, 1);
});

/**
 * rawBoxes は sample を抽出しないため、キーフレームとしても扱わない。Group が rawBoxes で
 * 始まった場合、続く非キーの full header は参照のない delta として欠落扱いになる。
 */
test("handleVideoObject: rawBoxes はキーフレームとして扱わず、続く非キーの full header は欠落扱いになる", async () => {
  const { catalog, video } = makeLocmafMediaFixtures("opus");
  const { subscriber, control, errors } = await setupLocmafSubscriber(catalog, {
    audio: false,
    video: true,
  });
  const decoded: RecordedVideoDecode[] = [];
  control.videoDecoder = {
    decode(data, type, timestamp) {
      decoded.push({ data: new Uint8Array(data), type, timestamp });
    },
  };
  control.videoDecoderConfigured = true;

  control.handleVideoObject({
    groupId: 1n,
    objectId: 0n,
    status: ObjectStatus.NORMAL,
    payload: makeLocmafRawBoxesPayload(),
  });
  control.handleVideoObject({
    groupId: 1n,
    objectId: 1n,
    status: ObjectStatus.NORMAL,
    payload: video.nonKeyFullPayload,
  });
  await control.locmafVideoDecodeChain;

  assert.equal(errors.length, 1);
  // rawBoxes がキーフレームとして扱われていれば次の非キー full が復号されるため、
  // 欠落扱いになって復号されないことを確認する
  assert.equal(decoded.length, 0);
  assert.equal(subscriber.getStats().video?.missingReferenceFramesDropped, 1);
});

/**
 * rawBoxes は参照状態を破棄する。直後の delta header は適用されず、その後に独立して
 * 再生できる full header が届いたら復号を再開する。missing reference は既存どおり
 * 通知せず、rawBoxes の非対応通知だけを残す。
 */
test("handleVideoObject: rawBoxes の直後の delta は適用せず、次の独立した full header から復帰する", async () => {
  const { catalog, video } = makeLocmafMediaFixtures("opus");
  const { subscriber, control, errors } = await setupLocmafSubscriber(catalog, {
    audio: false,
    video: true,
  });
  const decoded: RecordedVideoDecode[] = [];
  control.videoDecoder = {
    decode(data, type, timestamp) {
      decoded.push({ data: new Uint8Array(data), type, timestamp });
    },
  };
  control.videoDecoderConfigured = true;

  control.handleVideoObject({
    groupId: 1n,
    objectId: 0n,
    status: ObjectStatus.NORMAL,
    payload: video.firstPayload,
  });
  control.handleVideoObject({
    groupId: 1n,
    objectId: 1n,
    status: ObjectStatus.NORMAL,
    payload: makeLocmafRawBoxesPayload(),
  });
  // rawBoxes が参照状態を破棄したため、直前の full header を基準にした delta は適用されない
  control.handleVideoObject({
    groupId: 1n,
    objectId: 2n,
    status: ObjectStatus.NORMAL,
    payload: video.secondPayload,
  });
  await control.locmafVideoDecodeChain;
  assert.equal(decoded.length, 1);

  // 次の Group のキーフレームを運ぶ full header から再生を再開する
  control.handleVideoObject({
    groupId: 2n,
    objectId: 0n,
    status: ObjectStatus.NORMAL,
    payload: video.firstPayload,
  });
  await control.locmafVideoDecodeChain;

  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.message, "LOCMAF rawBoxes playback is not supported");
  assert.equal(decoded.length, 2);
  assert.deepEqual(decoded[0]?.data, video.firstSample);
  assert.equal(decoded[0]?.type, "key");
  assert.deepEqual(decoded[1]?.data, video.firstSample);
  assert.equal(decoded[1]?.type, "key");
  assert.equal(subscriber.getStats().video?.framesReceived, 2);
});

/**
 * 音声でも、新たに受理した rawBoxes ごとに通知し、重複と遅着では再通知しない。
 * rawBoxes からは sample を作らない。
 */
test("receiveAudioObject: rawBoxes は新たに受理した Object ごとに通知し、重複と遅着では再通知しない", async () => {
  const { catalog } = makeLocmafMediaFixtures("opus");
  const { subscriber, control, errors } = await setupLocmafSubscriber(catalog, {
    audio: true,
    video: false,
  });
  const decoded: RecordedAudioDecode[] = [];
  control.audioDecoder = {
    decode(data, type, timestamp) {
      decoded.push({ data: new Uint8Array(data), type, timestamp });
    },
  };
  control.audioDecoderConfigured = true;
  const rawBoxesPayload = makeLocmafRawBoxesPayload();

  control.receiveAudioObject(
    { groupId: 1n, objectId: 2n, status: ObjectStatus.NORMAL, payload: rawBoxesPayload },
    "subgroup",
  );
  control.receiveAudioObject(
    { groupId: 1n, objectId: 3n, status: ObjectStatus.NORMAL, payload: rawBoxesPayload },
    "subgroup",
  );
  assert.equal(errors.length, 2);

  // 同じ位置を再度届けた重複は、再生アダプターへ渡る前に捨てられる
  control.receiveAudioObject(
    { groupId: 1n, objectId: 3n, status: ObjectStatus.NORMAL, payload: rawBoxesPayload },
    "subgroup",
  );
  // 受理した位置より前の Object は、再生アダプターが遅着として無視する
  control.receiveAudioObject(
    { groupId: 1n, objectId: 1n, status: ObjectStatus.NORMAL, payload: rawBoxesPayload },
    "subgroup",
  );
  await control.locmafAudioDecodeChain;

  assert.equal(errors.length, 2);
  for (const error of errors) {
    assert.equal(error.message, "LOCMAF rawBoxes playback is not supported");
  }
  assert.equal(decoded.length, 0);
  assert.equal(subscriber.getStats().audio?.framesReceived, 0);
});

/**
 * 通常の Object に sample が無い場合 (event-only) と、payload の無いステータスは
 * rawBoxes ではない。再生非対応の通知をしない。
 */
test("handleVideoObject: イベントのみの Object と空のステータスでは通知しない", async () => {
  const { catalog, video } = makeLocmafMediaFixtures("opus");
  const { control, errors } = await setupLocmafSubscriber(catalog, {
    audio: false,
    video: true,
  });
  const decoded: RecordedVideoDecode[] = [];
  control.videoDecoder = {
    decode(data, type, timestamp) {
      decoded.push({ data: new Uint8Array(data), type, timestamp });
    },
  };
  control.videoDecoderConfigured = true;

  control.handleVideoObject({
    groupId: 1n,
    objectId: 0n,
    status: ObjectStatus.NORMAL,
    payload: video.firstPayload,
  });
  control.handleVideoObject({
    groupId: 1n,
    objectId: 1n,
    status: ObjectStatus.NORMAL,
    payload: makeLocmafEventOnlyPayload(video.trackInfo),
  });
  control.handleVideoObject({
    groupId: 1n,
    objectId: 2n,
    status: ObjectStatus.END_OF_GROUP,
    payload: new Uint8Array(0),
  });
  await control.locmafVideoDecodeChain;

  assert.equal(errors.length, 0);
  assert.equal(decoded.length, 1);
});

/**
 * 重複除去と遅着判定を通った後、同じ Object の実体が再生処理へ再投入されて
 * キャッシュヒットになった場合も、rawBoxes の通知を繰り返さない。
 */
test("decodeLocmafAudioObject: 同じ rawBoxes Object のキャッシュヒットでは再通知しない", async () => {
  const { catalog } = makeLocmafMediaFixtures("opus");
  const { control, errors } = await setupLocmafSubscriber(catalog, {
    audio: true,
    video: false,
  });
  const decoded: RecordedAudioDecode[] = [];
  control.audioDecoder = {
    decode(data, type, timestamp) {
      decoded.push({ data: new Uint8Array(data), type, timestamp });
    },
  };
  control.audioDecoderConfigured = true;
  const rawBoxes = {
    groupId: 1n,
    objectId: 0n,
    status: ObjectStatus.NORMAL,
    payload: makeLocmafRawBoxesPayload(),
  };
  const arrivalWallClockMs = performance.timeOrigin + performance.now();

  control.decodeLocmafAudioObject(rawBoxes, "subgroup", arrivalWallClockMs);
  assert.equal(errors.length, 1);
  control.decodeLocmafAudioObject(rawBoxes, "subgroup", arrivalWallClockMs);
  await control.locmafAudioDecodeChain;

  // 2 回目の呼び出しはキャッシュヒットであり、新しい受理ではない
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.message, "LOCMAF rawBoxes playback is not supported");
  assert.equal(decoded.length, 0);
});

test("receiveAudioObject: イベントのみの Object と空のステータスでは通知しない", async () => {
  const { catalog, audio } = makeLocmafMediaFixtures("opus");
  const { control, errors } = await setupLocmafSubscriber(catalog, {
    audio: true,
    video: false,
  });
  const decoded: RecordedAudioDecode[] = [];
  control.audioDecoder = {
    decode(data, type, timestamp) {
      decoded.push({ data: new Uint8Array(data), type, timestamp });
    },
  };
  control.audioDecoderConfigured = true;

  control.receiveAudioObject(
    {
      groupId: 1n,
      objectId: 0n,
      status: ObjectStatus.NORMAL,
      payload: makeLocmafEventOnlyPayload(audio.trackInfo),
    },
    "subgroup",
  );
  control.receiveAudioObject(
    { groupId: 1n, objectId: 1n, status: ObjectStatus.END_OF_GROUP, payload: new Uint8Array(0) },
    "subgroup",
  );
  await control.locmafAudioDecodeChain;

  assert.equal(errors.length, 0);
  assert.equal(decoded.length, 0);
});
