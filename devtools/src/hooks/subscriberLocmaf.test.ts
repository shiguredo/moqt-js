/**
 * Subscriber の LOCMAF 再生の補助の単体テスト
 *
 * Node には WebCodecs が無いため、復号の境界 (VideoDecoder / AudioDecoder /
 * EncodedVideoChunk / EncodedAudioChunk) だけを記録用の実装に置き換える。実際の
 * LOCMAF の catalog・CMAF Header・Object はテスト用 fixture で作り、復号器へ渡す
 * sample・時刻・順序と、ClearKey の経路を固定する。
 */

import { test, assert } from "vite-plus/test";
import {
  createMediaPlayout,
  type MoqtObject,
  type MediaPlayoutAudioDecodeInput,
  type MediaPlayoutVideoDecodeInput,
} from "moqt-js";
import { ObjectStatus } from "../../../src/message";
import { DecoderWrapper } from "../utils/DecoderWrapper";
import { AudioDecoderWrapper } from "../../../src/codec/AudioDecoder";
import { createSubscriberInstance } from "../signals/subscriber";
import { PlayoutTimingStats } from "../utils/playoutTimingStats";
import { VideoDecodeOrder } from "../../../src/videoDecodeOrder";
import { LocmafWallClockMapper } from "../../../src/mediaSubscriber/locmafPlayback";
import { buildCmafHeader } from "../../../src/cmaf";
import { encodeInlineInitData, type CmsfCatalog, type CmsfCatalogTrack } from "../../../src/cmsf";
import { MSF_VERSION, createCatalog } from "moqt-js";
import {
  GroupState,
  encodeFullObject,
  encodeObject,
  type CmafTrackInfo,
  type LocmafChunk,
} from "../../../src/locmaf";
import { concatUint8Arrays } from "../../../src/testSupport/helpers";
import {
  LOCMAF_VIDEO_SAMPLE_DURATION,
  LOCMAF_VIDEO_TIMESCALE,
  makeLocmafAudioFixture,
  makeLocmafMediaFixtures,
  makeLocmafRawBoxesPayload,
} from "../../../src/testSupport/locmafFixtures";
import {
  LOCMAF_CLEARKEY_KEY_HEX,
  LOCMAF_CLEARKEY_KEY_ID_UUID,
  makeLocmafProtectedMediaFixtures,
} from "../../../src/testSupport/locmafProtectedFixtures";
import {
  withAudioDecoder,
  withEncodedAudioChunk,
  withVideoDecoder,
} from "../../../src/testSupport/helpers";
import { SubscriberAudioStop } from "./subscriberAudioStop";
import {
  buildLocmafAudioDecoderConfig,
  buildLocmafVideoDecoderConfig,
  createLocmafPlayback,
  decodeLocmafAudioObject,
  decodeLocmafVideoObject,
  requireCmsfCatalog,
} from "./subscriberLocmaf";
import { resolveSubscriberClearKeys } from "./useSubscriber";

/** 置き換えた VideoDecoder が観測した chunk */
interface ObservedVideoChunk {
  readonly type: "key" | "delta";
  readonly timestamp: number;
  readonly data: Uint8Array;
}

/** 置き換えた AudioDecoder が観測した chunk */
interface ObservedAudioChunk {
  readonly type: "key" | "delta";
  readonly timestamp: number;
  readonly data: Uint8Array;
}

/** 置き換える EncodedVideoChunk の init */
interface ObservedVideoChunkInit {
  readonly type: "key" | "delta";
  readonly timestamp: number;
  readonly duration?: number;
  readonly data: ArrayBufferView | ArrayBuffer;
}

/** 置き換える EncodedAudioChunk の init */
interface ObservedAudioChunkInit {
  readonly type: "key" | "delta";
  readonly timestamp: number;
  readonly duration?: number;
  readonly data: ArrayBufferView | ArrayBuffer;
}

/** テスト用のバイト列のビューを作る */
function toBytes(data: ArrayBufferView | ArrayBuffer): Uint8Array {
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data);
}

/** 置き換える EncodedVideoChunk を作る */
function createObservedEncodedVideoChunk(): unknown {
  return class {
    readonly type: "key" | "delta";
    readonly timestamp: number;
    readonly duration: number | null;
    readonly data: Uint8Array;
    readonly byteLength: number;

    constructor(init: ObservedVideoChunkInit) {
      this.type = init.type;
      this.timestamp = init.timestamp;
      this.duration = init.duration ?? null;
      this.data = Uint8Array.from(toBytes(init.data));
      this.byteLength = this.data.byteLength;
    }
  };
}

/** 置き換える EncodedAudioChunk を作る */
function createObservedEncodedAudioChunk(): unknown {
  return class {
    readonly type: "key" | "delta";
    readonly timestamp: number;
    readonly duration: number | null;
    readonly data: Uint8Array;
    readonly byteLength: number;

    constructor(init: ObservedAudioChunkInit) {
      this.type = init.type;
      this.timestamp = init.timestamp;
      this.duration = init.duration ?? null;
      this.data = Uint8Array.from(toBytes(init.data));
      this.byteLength = this.data.byteLength;
    }
  };
}

/** 置き換える VideoDecoder を作る */
function createObservedVideoDecoder(
  decoded: ObservedVideoChunk[],
  configured: VideoDecoderConfig[],
): unknown {
  return class {
    readonly state = "configured";

    static async isConfigSupported(): Promise<{ supported: boolean }> {
      return { supported: true };
    }

    configure(config: VideoDecoderConfig): void {
      configured.push(config);
    }

    decode(chunk: ObservedVideoChunk): void {
      decoded.push({
        type: chunk.type,
        timestamp: chunk.timestamp,
        data: Uint8Array.from(chunk.data),
      });
    }

    close(): void {}
  };
}

/** 置き換える AudioDecoder を作る */
function createObservedAudioDecoder(
  decoded: ObservedAudioChunk[],
  configured: AudioDecoderConfig[],
): unknown {
  return class {
    readonly state = "configured";

    configure(config: AudioDecoderConfig): void {
      configured.push(config);
    }

    decode(chunk: ObservedAudioChunk): void {
      decoded.push({
        type: chunk.type,
        timestamp: chunk.timestamp,
        data: Uint8Array.from(chunk.data),
      });
    }

    close(): void {}
  };
}

/** globalThis.EncodedVideoChunk を置き換えてテスト本体を実行する */
async function withEncodedVideoChunk(
  replacement: unknown,
  run: () => Promise<void>,
): Promise<void> {
  const target = globalThis as unknown as { EncodedVideoChunk?: unknown };
  const original = target.EncodedVideoChunk;
  target.EncodedVideoChunk = replacement;
  try {
    await run();
  } finally {
    target.EncodedVideoChunk = original;
  }
}

/** 配列の先頭を取り出す (空のときはテストを失敗させる) */
function first<T>(items: readonly T[], message: string): T {
  const value = items[0];
  if (value === undefined) {
    assert.fail(message);
  }
  return value;
}

/** 非同期処理の例外を捕捉して返す */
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

/** テスト用の受信 Object を作る */
function makeObject(groupId: bigint, objectId: bigint, payload: Uint8Array): MoqtObject {
  return { groupId, objectId, status: ObjectStatus.NORMAL, payload };
}

/**
 * 複数 sample を持つ LOCMAF 映像の Object を作る
 *
 * 1 つの Object に key と delta の 2 sample を入れ、複数 sample を順に復号する
 * 経路を検証する。
 */
function makeMultiSampleVideoObject(trackInfo: CmafTrackInfo): {
  payload: Uint8Array;
  samples: readonly Uint8Array[];
} {
  const samples = [Uint8Array.of(0x01, 0x02, 0x03), Uint8Array.of(0x04, 0x05)];
  const firstSample = first(samples, "multi-sample の 1 つ目の sample が無い");
  const secondSample = samples[1];
  if (secondSample === undefined) {
    assert.fail("multi-sample の 2 つ目の sample が無い");
  }
  const chunk: LocmafChunk = {
    sampleCount: 2,
    baseMediaDecodeTime: 0n,
    sequenceNumber: 0,
    sampleDescriptionIndex: 1,
    sampleDurations: [LOCMAF_VIDEO_SAMPLE_DURATION, LOCMAF_VIDEO_SAMPLE_DURATION],
    sampleSizes: [firstSample.length, secondSample.length],
    sampleFlags: [0x0200_0000, 0x0101_0000],
    compositionTimeOffsets: [0, 0],
    genBoxes: [],
    mdatPayload: concatUint8Arrays([firstSample, secondSample]),
  };
  const encoded = encodeFullObject(chunk, new GroupState(), trackInfo);
  return { payload: encodeObject(encoded.object), samples };
}

/** テスト用の HEVCDecoderConfigurationRecord (hvcC) を作る */
function makeHevcHvcC(): Uint8Array {
  const arrays = [
    { type: 32, nal: [0x40, 0x01, 0x0c, 0x01] },
    { type: 33, nal: [0x42, 0x01, 0x01, 0x01] },
    { type: 34, nal: [0x44, 0x01, 0xc1, 0x72] },
  ];
  const bytes: number[] = [
    0x01,
    0x01,
    0x60,
    0x00,
    0x00,
    0x00,
    0xb0,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    93,
    0xf0,
    0x00,
    0xfc,
    0xfd,
    0xf8,
    0xf8,
    0x00,
    0x00,
    0x03,
    arrays.length,
  ];
  for (const array of arrays) {
    bytes.push(0x80 | array.type, 0x00, 0x01, 0x00, array.nal.length, ...array.nal);
  }
  return Uint8Array.from(bytes);
}

/** H.265 の CMAF Header を持つ LOCMAF の映像 catalog を作る */
function makeHevcVideoCatalog(): { catalog: CmsfCatalog; track: CmsfCatalogTrack } {
  const description = makeHevcHvcC();
  const header = buildCmafHeader({
    trackId: 1,
    timescale: LOCMAF_VIDEO_TIMESCALE,
    track: {
      kind: "video",
      codec: "hvc1.1.6.L93.B0",
      width: 640,
      height: 480,
      description,
    },
  });
  const track: CmsfCatalogTrack = {
    name: "video",
    packaging: "locmaf",
    isLive: true,
    role: "video",
    codec: "hvc1.1.6.L93.B0",
    width: 640,
    height: 480,
    framerate: 30,
    bitrate: 1_000_000,
    packagingMetadata: "version=0.4",
    initRef: "init-video",
  };
  return {
    catalog: {
      version: MSF_VERSION,
      tracks: [track],
      initDataList: [
        { id: "init-video", type: "inline", data: encodeInlineInitData(header.bytes) },
      ],
    },
    track,
  };
}

test("createLocmafPlayback: LOCMAF track を CMSF catalog から初期化し、MSF catalog は拒否する", async () => {
  const { catalog, video } = makeLocmafMediaFixtures("opus");
  const playback = await createLocmafPlayback(catalog, video.track, {});
  assert.isFalse(playback.isEncrypted);
  assert.equal(playback.codec.sampleEntryType, "av01");

  // CMSF の拡張を持たない MSF catalog は LOCMAF を再生できない
  const msfCatalog = createCatalog([
    {
      name: "video",
      packaging: "loc",
      isLive: true,
      role: "video",
      codec: "vp8",
      bitrate: 1_000_000,
      framerate: 30,
    },
  ]);
  assert.throws(() => requireCmsfCatalog(msfCatalog), /LOCMAF playback requires a CMSF catalog/);
});

test("buildLocmafVideoDecoderConfig: catalog の完全な codec と CMAF Header の description を渡す", async () => {
  // H.265 の CMAF Header は hvcC を description として持つ
  const { catalog, track } = makeHevcVideoCatalog();
  const playback = await createLocmafPlayback(catalog, track, {});
  const config = buildLocmafVideoDecoderConfig(playback, track);
  assert.equal(config.codec, "hvc1.1.6.L93.B0");
  assert.equal(config.codedWidth, 640);
  assert.equal(config.codedHeight, 480);
  assert.deepEqual(config.description, makeHevcHvcC());
  assert.deepEqual(config.description, playback.codec.description);

  // description を持たない AV1 の track では description を載せない
  const media = makeLocmafMediaFixtures("opus");
  const av1Playback = await createLocmafPlayback(media.catalog, media.video.track, {});
  assert.isUndefined(buildLocmafVideoDecoderConfig(av1Playback, media.video.track).description);
});

test("buildLocmafAudioDecoderConfig: Opus は description なし、AAC は AudioSpecificConfig を渡す", async () => {
  const opus = makeLocmafMediaFixtures("opus");
  const opusPlayback = await createLocmafPlayback(opus.catalog, opus.audio.track, {});
  const opusConfig = buildLocmafAudioDecoderConfig(opusPlayback, opus.audio.track, 48_000, 2);
  assert.equal(opusConfig.codec, "opus");
  assert.equal(opusConfig.sampleRate, 48_000);
  assert.equal(opusConfig.numberOfChannels, 2);
  assert.isUndefined(opusConfig.description);

  const aac = makeLocmafAudioFixture("aac");
  const aacPlayback = await createLocmafPlayback(aac.catalog, aac.track, {});
  const aacConfig = buildLocmafAudioDecoderConfig(aacPlayback, aac.track, 48_000, 2);
  assert.equal(aacConfig.codec, "mp4a.40.2");
  assert.equal(aacConfig.description, aacPlayback.codec.description);
  assert.instanceOf(aacConfig.description, Uint8Array);
});

test("decodeLocmafVideoObject: key / delta の 2 sample を順に復号し、壁時計の入力記録を作る", async () => {
  const { catalog, video } = makeLocmafMediaFixtures("opus");
  const playback = await createLocmafPlayback(catalog, video.track, {});
  const decoded: ObservedVideoChunk[] = [];
  const configured: VideoDecoderConfig[] = [];
  const decoder = new DecoderWrapper(false, {
    output: () => {},
    error: () => {},
  });
  const instance = createSubscriberInstance("locmaf-video-key-delta");
  const playoutTiming = new PlayoutTimingStats();
  const decodeOrder = new VideoDecodeOrder();
  const timeline = new LocmafWallClockMapper();
  const receivedAtMs = 1_000;
  const admittedInputs: Array<MediaPlayoutVideoDecodeInput | null> = [];
  const playout = createMediaPlayout({
    video: {
      output: {
        presentationLatencyTicks: 0,
        isAvailable: () => true,
        present: () => true,
      },
      admit: (input) => {
        admittedInputs.push(input);
        return false;
      },
    },
    jitterBuffer: false,
  });

  await withVideoDecoder(createObservedVideoDecoder(decoded, configured), async () => {
    await withEncodedVideoChunk(createObservedEncodedVideoChunk(), async () => {
      await decoder.configure(buildLocmafVideoDecoderConfig(playback, video.track));
      for (const [index, payload] of [video.firstPayload, video.secondPayload].entries()) {
        await decodeLocmafVideoObject({
          instance,
          received: { object: makeObject(1n, BigInt(index), payload), receivedAtMs },
          playback,
          decoder,
          decodeOrder,
          timeline,
          playout,
          playoutTiming,
          preDecodeKeyFrame: index === 0,
          timelineTimestamp: null,
          isCurrent: () => true,
        });
      }
    });
  });

  assert.lengthOf(decoded, 2);
  assert.deepEqual(decoded[0]?.data, video.firstSample);
  assert.equal(decoded[0]?.type, "key");
  assert.deepEqual(decoded[1]?.data, video.secondSample);
  assert.equal(decoded[1]?.type, "delta");
  assert.equal(
    (decoded[1]?.timestamp ?? 0) - (decoded[0]?.timestamp ?? 0),
    LOCMAF_VIDEO_SAMPLE_DURATION,
  );
  assert.equal(instance.chunksCreated.value, 2);
  assert.equal(instance.chunksDecoded.value, 2);
  assert.equal(instance.keyFramesDecoded.value, 1);

  // playout の入力記録は sample ごとに wallClock と Object の位置を持つ
  for (const chunk of decoded) {
    playout.pushVideo({
      timestamp: chunk.timestamp,
      close: () => {},
    } as unknown as VideoFrame);
  }
  assert.lengthOf(admittedInputs, 2);
  const firstInput = admittedInputs[0];
  const secondInput = admittedInputs[1];
  assert.isNotNull(firstInput);
  assert.isNotNull(secondInput);
  if (firstInput === null || firstInput === undefined) {
    assert.fail("1 つ目の入力記録が無い");
  }
  assert.equal(firstInput.timestampKind, "wallClock");
  assert.deepEqual(firstInput.location, { group: 1n, object: 0n });
  assert.isTrue(firstInput.keyframe);
  assert.equal(firstInput.arrivalMs, receivedAtMs);
  if (secondInput === null || secondInput === undefined) {
    assert.fail("2 つ目の入力記録が無い");
  }
  assert.equal(secondInput.timestampKind, "wallClock");
  assert.deepEqual(secondInput.location, { group: 1n, object: 1n });
  assert.isFalse(secondInput.keyframe);
});

test("decodeLocmafVideoObject: 1 Object の複数 sample を順に復号する", async () => {
  const { catalog, video } = makeLocmafMediaFixtures("opus");
  const playback = await createLocmafPlayback(catalog, video.track, {});
  const multi = makeMultiSampleVideoObject(video.trackInfo);
  const decoded: ObservedVideoChunk[] = [];
  const decoder = new DecoderWrapper(false, {
    output: () => {},
    error: () => {},
  });
  const instance = createSubscriberInstance("locmaf-video-multi-sample");
  const playoutTiming = new PlayoutTimingStats();

  await withVideoDecoder(createObservedVideoDecoder(decoded, []), async () => {
    await withEncodedVideoChunk(createObservedEncodedVideoChunk(), async () => {
      await decoder.configure(buildLocmafVideoDecoderConfig(playback, video.track));
      await decodeLocmafVideoObject({
        instance,
        received: { object: makeObject(1n, 0n, multi.payload), receivedAtMs: 100 },
        playback,
        decoder,
        decodeOrder: new VideoDecodeOrder(),
        timeline: new LocmafWallClockMapper(),
        playout: null,
        playoutTiming,
        preDecodeKeyFrame: true,
        timelineTimestamp: null,
        isCurrent: () => true,
      });
    });
  });

  assert.lengthOf(decoded, 2);
  assert.equal(decoded[0]?.type, "key");
  assert.deepEqual(decoded[0]?.data, multi.samples[0]);
  assert.equal(decoded[1]?.type, "delta");
  assert.deepEqual(decoded[1]?.data, multi.samples[1]);
  assert.equal(
    (decoded[1]?.timestamp ?? 0) - (decoded[0]?.timestamp ?? 0),
    LOCMAF_VIDEO_SAMPLE_DURATION,
  );
  assert.equal(instance.chunksCreated.value, 2);
  assert.equal(instance.chunksDecoded.value, 2);
});

test("decodeLocmafVideoObject: sample の無い Object はチャンクを作らず位置の連続性だけを進める", async () => {
  const { catalog, video } = makeLocmafMediaFixtures("opus");
  const playback = await createLocmafPlayback(catalog, video.track, {});
  const decoded: ObservedVideoChunk[] = [];
  const decoder = new DecoderWrapper(false, {
    output: () => {},
    error: () => {},
  });
  const instance = createSubscriberInstance("locmaf-video-no-samples");
  const decodeOrder = new VideoDecodeOrder();
  const timeline = new LocmafWallClockMapper();

  await withVideoDecoder(createObservedVideoDecoder(decoded, []), async () => {
    await withEncodedVideoChunk(createObservedEncodedVideoChunk(), async () => {
      await decoder.configure(buildLocmafVideoDecoderConfig(playback, video.track));
      const decode = async (
        objectId: bigint,
        payload: Uint8Array,
        preDecodeKeyFrame: boolean,
      ): Promise<void> => {
        await decodeLocmafVideoObject({
          instance,
          received: { object: makeObject(1n, objectId, payload), receivedAtMs: 100 },
          playback,
          decoder,
          decodeOrder,
          timeline,
          playout: null,
          playoutTiming: new PlayoutTimingStats(),
          preDecodeKeyFrame,
          timelineTimestamp: null,
          isCurrent: () => true,
        });
      };

      // key (0) の後、sample の無い Object (1) を挟み、delta (2) が復号できることを見る
      await decode(0n, video.firstPayload, true);
      await decode(1n, new Uint8Array(0), false);
      await decode(2n, video.secondPayload, false);
    });
  });

  assert.lengthOf(decoded, 2);
  assert.equal(decoded[0]?.type, "key");
  assert.equal(decoded[1]?.type, "delta");
  assert.deepEqual(decoded[1]?.data, video.secondSample);
  assert.equal(instance.chunksCreated.value, 2);
  assert.equal(instance.chunksDecoded.value, 2);
});

test("decodeLocmafVideoObject: 参照のない先着 delta は静かに捨て、他の解析エラーは投げる", async () => {
  const { catalog, video } = makeLocmafMediaFixtures("opus");
  const playback = await createLocmafPlayback(catalog, video.track, {});
  const decoded: ObservedVideoChunk[] = [];
  const decoder = new DecoderWrapper(false, {
    output: () => {},
    error: () => {},
  });
  const instance = createSubscriberInstance("locmaf-video-missing-reference");

  await withVideoDecoder(createObservedVideoDecoder(decoded, []), async () => {
    await withEncodedVideoChunk(createObservedEncodedVideoChunk(), async () => {
      await decoder.configure(buildLocmafVideoDecoderConfig(playback, video.track));
      const options = {
        instance,
        playback,
        decoder,
        decodeOrder: new VideoDecodeOrder(),
        timeline: new LocmafWallClockMapper(),
        playout: null,
        playoutTiming: new PlayoutTimingStats(),
        preDecodeKeyFrame: false,
        timelineTimestamp: null,
        isCurrent: () => true,
      };

      // 先着した delta は例外にせず、復号も decodeErrors も増やさない
      await decodeLocmafVideoObject({
        ...options,
        received: { object: makeObject(1n, 1n, video.secondPayload), receivedAtMs: 100 },
      });
      assert.isEmpty(decoded);
      assert.equal(instance.decodeErrors.value, 0);
      assert.equal(instance.missingReferenceFramesDropped.value, 1);

      // 壊れた payload は投げ、呼び出し側の decode error 経路へ渡す
      const error = await captureRejectedError(() =>
        decodeLocmafVideoObject({
          ...options,
          received: { object: makeObject(1n, 2n, Uint8Array.of(0x00)), receivedAtMs: 100 },
        }),
      );
      assert.isTrue(error instanceof Error);
      assert.isFalse(error.message.includes("LocmafMissingReferenceError"));
    });
  });
});

test("decodeLocmafVideoObject: 同じ Group で Object が欠けた delta は missing reference として捨て、次の full header で復帰する", async () => {
  const { catalog, video } = makeLocmafMediaFixtures("opus");
  const playback = await createLocmafPlayback(catalog, video.track, {});
  const decoded: ObservedVideoChunk[] = [];
  const decoder = new DecoderWrapper(false, {
    output: () => {},
    error: () => {},
  });
  const instance = createSubscriberInstance("locmaf-video-gap");

  await withVideoDecoder(createObservedVideoDecoder(decoded, []), async () => {
    await withEncodedVideoChunk(createObservedEncodedVideoChunk(), async () => {
      await decoder.configure(buildLocmafVideoDecoderConfig(playback, video.track));
      const options = {
        instance,
        playback,
        decoder,
        decodeOrder: new VideoDecodeOrder(),
        timeline: new LocmafWallClockMapper(),
        playout: null,
        playoutTiming: new PlayoutTimingStats(),
        preDecodeKeyFrame: false,
        timelineTimestamp: null,
        isCurrent: () => true,
      };

      // Object 0 (full header) を受信した後、Object 1 を飛ばして delta の Object 2 が届いた。
      // 参照状態がずれるため、復号も decodeErrors の加算もせず missing reference として捨てる
      await decodeLocmafVideoObject({
        ...options,
        received: { object: makeObject(1n, 0n, video.firstPayload), receivedAtMs: 100 },
      });
      await decodeLocmafVideoObject({
        ...options,
        received: { object: makeObject(1n, 2n, video.secondPayload), receivedAtMs: 100 },
      });
      assert.lengthOf(decoded, 1);
      assert.equal(instance.decodeErrors.value, 0);
      assert.equal(instance.missingReferenceFramesDropped.value, 1);

      // 次の Group の full header から復号を再開する
      await decodeLocmafVideoObject({
        ...options,
        received: { object: makeObject(2n, 0n, video.firstPayload), receivedAtMs: 100 },
      });
      assert.lengthOf(decoded, 2);
      assert.equal(instance.decodeErrors.value, 0);
    });
  });
});

test("LOCMAF の保護された映像と音声は ClearKey で復号し、鍵が足りなければ鍵の値を含まずに失敗する", async () => {
  const fixtures = await makeLocmafProtectedMediaFixtures();
  const entered = resolveSubscriberClearKeys([
    { kid: LOCMAF_CLEARKEY_KEY_ID_UUID, key: LOCMAF_CLEARKEY_KEY_HEX },
  ]);
  if (!entered.ok) {
    assert.fail("テスト用 ClearKey 行の解釈に失敗した");
  }

  const videoPlayback = await createLocmafPlayback(
    fixtures.catalog,
    fixtures.video.track,
    entered.clearKeys,
  );
  assert.isTrue(videoPlayback.isEncrypted);
  const firstFrames = videoPlayback.receiveObject(
    makeObject(1n, 0n, fixtures.video.firstPayload),
  ).frames;
  const firstFrame = firstFrames[0];
  if (firstFrame === undefined) {
    assert.fail("保護された映像の 1 つ目の frame が無い");
  }
  assert.deepEqual(await videoPlayback.dataForFrame(firstFrame), fixtures.video.firstPlaintext);

  // 鍵が無ければ LocmafTrackPlayback.create が失敗し、例外に鍵の値を含めない
  const error = await captureRejectedError(() =>
    createLocmafPlayback(fixtures.catalog, fixtures.video.track, {}),
  );
  assert.match(error.message, /requires a ClearKey for KID/);
  assert.notInclude(error.message, LOCMAF_CLEARKEY_KEY_HEX);

  // 音声も同じ ClearKey で復号できる
  const audioPlayback = await createLocmafPlayback(
    fixtures.catalog,
    fixtures.audio.track,
    entered.clearKeys,
  );
  const audioFrames = audioPlayback.receiveObject(
    makeObject(1n, 0n, fixtures.audio.payload),
  ).frames;
  const audioFrame = audioFrames[0];
  if (audioFrame === undefined) {
    assert.fail("保護された音声の frame が無い");
  }
  assert.deepEqual(await audioPlayback.dataForFrame(audioFrame), fixtures.audio.plaintext);
});

test("decodeLocmafVideoObject: 保護された sample を復号器へ平文で渡す", async () => {
  const fixtures = await makeLocmafProtectedMediaFixtures();
  const entered = resolveSubscriberClearKeys([
    { kid: LOCMAF_CLEARKEY_KEY_ID_UUID, key: LOCMAF_CLEARKEY_KEY_HEX },
  ]);
  if (!entered.ok) {
    assert.fail("テスト用 ClearKey 行の解釈に失敗した");
  }
  const playback = await createLocmafPlayback(
    fixtures.catalog,
    fixtures.video.track,
    entered.clearKeys,
  );
  const decoded: ObservedVideoChunk[] = [];
  const decoder = new DecoderWrapper(false, {
    output: () => {},
    error: () => {},
  });
  const instance = createSubscriberInstance("locmaf-video-protected");
  const decodeOrder = new VideoDecodeOrder();
  const timeline = new LocmafWallClockMapper();

  await withVideoDecoder(createObservedVideoDecoder(decoded, []), async () => {
    await withEncodedVideoChunk(createObservedEncodedVideoChunk(), async () => {
      await decoder.configure(buildLocmafVideoDecoderConfig(playback, fixtures.video.track));
      await decodeLocmafVideoObject({
        instance,
        received: {
          object: makeObject(1n, 0n, fixtures.video.firstPayload),
          receivedAtMs: 100,
        },
        playback,
        decoder,
        decodeOrder,
        timeline,
        playout: null,
        playoutTiming: new PlayoutTimingStats(),
        preDecodeKeyFrame: true,
        timelineTimestamp: null,
        isCurrent: () => true,
      });
      await decodeLocmafVideoObject({
        instance,
        received: {
          object: makeObject(1n, 1n, fixtures.video.secondPayload),
          receivedAtMs: 100,
        },
        playback,
        decoder,
        decodeOrder,
        timeline,
        playout: null,
        playoutTiming: new PlayoutTimingStats(),
        preDecodeKeyFrame: false,
        timelineTimestamp: null,
        isCurrent: () => true,
      });
    });
  });

  assert.lengthOf(decoded, 2);
  assert.equal(decoded[0]?.type, "key");
  assert.deepEqual(decoded[0]?.data, fixtures.video.firstPlaintext);
  assert.equal(decoded[1]?.type, "delta");
  assert.deepEqual(decoded[1]?.data, fixtures.video.secondPlaintext);
});

test("decodeLocmafAudioObject: 音声 sample を壁時計の時刻で復号し、LOC の metadata を残さない", async () => {
  const { catalog, audio } = makeLocmafMediaFixtures("opus");
  const playback = await createLocmafPlayback(catalog, audio.track, {});
  const decoded: ObservedAudioChunk[] = [];
  const configured: AudioDecoderConfig[] = [];
  const instance = createSubscriberInstance("locmaf-audio-opus");
  instance.audioLastLevel.value = { level: 50, voiceActivity: true };
  const audioStop = new SubscriberAudioStop();
  const admittedInputs: Array<MediaPlayoutAudioDecodeInput | null> = [];
  const playout = createMediaPlayout({
    audio: {
      admit: (input) => {
        admittedInputs.push(input);
        return false;
      },
    },
    jitterBuffer: false,
  });

  await withEncodedAudioChunk(createObservedEncodedAudioChunk(), async () => {
    await withAudioDecoder(createObservedAudioDecoder(decoded, configured), async () => {
      const decoder = new AudioDecoderWrapper(false, {
        output: () => {},
        error: () => {},
      });
      const config = buildLocmafAudioDecoderConfig(playback, audio.track, 48_000, 2);
      await decoder.configureConfig(config);
      assert.deepEqual(configured, [config]);

      const receivedAtMs = 1_000;
      await decodeLocmafAudioObject({
        instance,
        object: makeObject(1n, 0n, audio.payload),
        receivedAtMs,
        flushed: false,
        playback,
        decoder,
        timeline: new LocmafWallClockMapper(),
        playout,
        audioStop,
        isCurrent: () => true,
      });

      assert.lengthOf(decoded, 1);
      assert.equal(decoded[0]?.type, "key");
      assert.deepEqual(decoded[0]?.data, audio.sample);
      assert.equal(instance.audioChunksDecoded.value, 1);
      assert.isNull(instance.audioLastLevel.value);

      const chunk = first(decoded, "復号した音声 chunk が無い");
      const expectedTimestamp = (performance.timeOrigin + receivedAtMs) * 1000;
      assert.equal(chunk.timestamp, expectedTimestamp);

      // 再生の入口の入力記録が wallClock と Object の位置を持つことを、復号出力の
      // 入力を渡して選別コールバックで確かめる
      playout.pushAudio({
        timestamp: chunk.timestamp,
        numberOfFrames: 1_024,
        sampleRate: 48_000,
        numberOfChannels: 2,
      } as unknown as AudioData);
      assert.lengthOf(admittedInputs, 1);
      const input = admittedInputs[0];
      if (input === null || input === undefined) {
        assert.fail("音声の入力記録が無い");
      }
      assert.equal(input.timestampKind, "wallClock");
      assert.deepEqual(input.location, { group: 1n, object: 0n });
      assert.closeTo(input.inputLagMs ?? Number.NaN, 0, 0.001);
      decoder.close();
    });
  });
});

/**
 * devtools の購読は高レベル API と違い、rawBoxes を再生非対応の通知として扱わない。
 * 共有の `LocmafTrackPlayback.receiveObject` は受理結果を返すが、devtools はフレームだけを
 * 使い、rawBoxes ではフレームを作らずエラーにもしないことを確認する。
 */
test("decodeLocmafVideoObject / decodeLocmafAudioObject: rawBoxes をエラーにせず、フレームも生成しない", async () => {
  const { catalog, video, audio } = makeLocmafMediaFixtures("opus");
  const videoPlayback = await createLocmafPlayback(catalog, video.track, {});
  const audioPlayback = await createLocmafPlayback(catalog, audio.track, {});
  const rawBoxesPayload = makeLocmafRawBoxesPayload();
  const instance = createSubscriberInstance("locmaf-raw-boxes");
  const timeline = new LocmafWallClockMapper();

  const decodedVideo: ObservedVideoChunk[] = [];
  const videoDecoder = new DecoderWrapper(false, {
    output: () => {},
    error: () => {},
  });
  await withVideoDecoder(createObservedVideoDecoder(decodedVideo, []), async () => {
    await withEncodedVideoChunk(createObservedEncodedVideoChunk(), async () => {
      await videoDecoder.configure(buildLocmafVideoDecoderConfig(videoPlayback, video.track));
      const options = {
        instance,
        playback: videoPlayback,
        decoder: videoDecoder,
        decodeOrder: new VideoDecodeOrder(),
        timeline,
        playout: null,
        playoutTiming: new PlayoutTimingStats(),
        preDecodeKeyFrame: true,
        timelineTimestamp: null,
        isCurrent: () => true,
      };

      // key の full header の後、rawBoxes を挟んでも位置の連続性は保たれる
      await decodeLocmafVideoObject({
        ...options,
        received: { object: makeObject(1n, 0n, video.firstPayload), receivedAtMs: 100 },
      });
      await decodeLocmafVideoObject({
        ...options,
        received: { object: makeObject(1n, 1n, rawBoxesPayload), receivedAtMs: 100 },
      });
    });
  });
  assert.lengthOf(decodedVideo, 1);
  assert.equal(instance.chunksCreated.value, 1);
  assert.equal(instance.decodeErrors.value, 0);
  assert.equal(instance.staleFramesDropped.value, 0);
  assert.equal(instance.missingReferenceFramesDropped.value, 0);

  const decodedAudio: ObservedAudioChunk[] = [];
  const configured: AudioDecoderConfig[] = [];
  const audioStop = new SubscriberAudioStop();
  await withEncodedAudioChunk(createObservedEncodedAudioChunk(), async () => {
    await withAudioDecoder(createObservedAudioDecoder(decodedAudio, configured), async () => {
      const audioDecoder = new AudioDecoderWrapper(false, {
        output: () => {},
        error: () => {},
      });
      await audioDecoder.configureConfig(
        buildLocmafAudioDecoderConfig(audioPlayback, audio.track, 48_000, 2),
      );
      await decodeLocmafAudioObject({
        instance,
        object: makeObject(1n, 0n, rawBoxesPayload),
        receivedAtMs: 1_000,
        flushed: false,
        playback: audioPlayback,
        decoder: audioDecoder,
        timeline,
        playout: null,
        audioStop,
        isCurrent: () => true,
      });
    });
  });
  assert.isEmpty(decodedAudio);
  assert.equal(instance.audioChunksDecoded.value, 0);
  assert.equal(instance.decodeErrors.value, 0);
});

test("decodeLocmafAudioObject: 保護された音声 sample を ClearKey で平文にして復号器へ渡す", async () => {
  const fixtures = await makeLocmafProtectedMediaFixtures();
  const entered = resolveSubscriberClearKeys([
    { kid: LOCMAF_CLEARKEY_KEY_ID_UUID, key: LOCMAF_CLEARKEY_KEY_HEX },
  ]);
  if (!entered.ok) {
    assert.fail("テスト用 ClearKey 行の解釈に失敗した");
  }
  const playback = await createLocmafPlayback(
    fixtures.catalog,
    fixtures.audio.track,
    entered.clearKeys,
  );
  const decoded: ObservedAudioChunk[] = [];
  const configured: AudioDecoderConfig[] = [];
  const instance = createSubscriberInstance("locmaf-audio-protected");
  const audioStop = new SubscriberAudioStop();

  await withEncodedAudioChunk(createObservedEncodedAudioChunk(), async () => {
    await withAudioDecoder(createObservedAudioDecoder(decoded, configured), async () => {
      const decoder = new AudioDecoderWrapper(false, {
        output: () => {},
        error: () => {},
      });
      await decoder.configureConfig(
        buildLocmafAudioDecoderConfig(playback, fixtures.audio.track, 48_000, 2),
      );
      await decodeLocmafAudioObject({
        instance,
        object: makeObject(1n, 0n, fixtures.audio.payload),
        receivedAtMs: 1_000,
        flushed: false,
        playback,
        decoder,
        timeline: new LocmafWallClockMapper(),
        playout: null,
        audioStop,
        isCurrent: () => true,
      });
      assert.lengthOf(decoded, 1);
      assert.equal(decoded[0]?.type, "key");
      assert.deepEqual(decoded[0]?.data, fixtures.audio.plaintext);
      decoder.close();
    });
  });
});

test("decodeLocmafAudioObject: 複数 sample を順に復号し、停止の flush 分は採番を待たせる", async () => {
  const { catalog, audio } = makeLocmafMediaFixtures("opus");
  const playback = await createLocmafPlayback(catalog, audio.track, {});

  // 1 Object に 2 sample を持つ音声 Object を作る
  const samples = [Uint8Array.of(0x21, 0x22, 0x23), Uint8Array.of(0x31, 0x32)];
  const firstSample = first(samples, "multi-sample の 1 つ目の音声 sample が無い");
  const secondSample = samples[1];
  if (secondSample === undefined) {
    assert.fail("multi-sample の 2 つ目の音声 sample が無い");
  }
  const chunk: LocmafChunk = {
    sampleCount: 2,
    baseMediaDecodeTime: 0n,
    sequenceNumber: 0,
    sampleDescriptionIndex: 1,
    sampleDurations: [1_024, 1_024],
    sampleSizes: [firstSample.length, secondSample.length],
    sampleFlags: [0, 0],
    compositionTimeOffsets: [0, 0],
    genBoxes: [],
    mdatPayload: concatUint8Arrays([firstSample, secondSample]),
  };
  const payload = encodeObject(encodeFullObject(chunk, new GroupState(), audio.trackInfo).object);

  const decoded: ObservedAudioChunk[] = [];
  const configured: AudioDecoderConfig[] = [];
  const instance = createSubscriberInstance("locmaf-audio-multi");
  const audioStop = new SubscriberAudioStop();

  await withEncodedAudioChunk(createObservedEncodedAudioChunk(), async () => {
    await withAudioDecoder(createObservedAudioDecoder(decoded, configured), async () => {
      const decoder = new AudioDecoderWrapper(false, {
        output: () => {},
        error: () => {},
      });
      await decoder.configureConfig(
        buildLocmafAudioDecoderConfig(playback, audio.track, 48_000, 2),
      );

      // 停止の flush として非同期チェーンへ積み、drain が未提出の flush 分を待つことを見る
      const observedSettled: boolean[] = [];
      let chain = Promise.resolve();
      const stopPromise = audioStop.stop({
        flushAudio: () => {
          chain = chain.then(async () => {
            await decodeLocmafAudioObject({
              instance,
              object: makeObject(1n, 0n, payload),
              receivedAtMs: 1_000,
              flushed: true,
              playback,
              decoder,
              timeline: new LocmafWallClockMapper(),
              playout: null,
              audioStop,
              isCurrent: () => true,
            });
          });
          return 1;
        },
        drain: async (options) => {
          // flush の直後、非同期チェーンはまだ復号器へ渡していない
          observedSettled.push(options.isFlushSettled());
          await chain;
          // 復号器へ渡したが出力はまだ届いていない
          observedSettled.push(options.isFlushSettled());
          audioStop.noteAudioDecoded();
          audioStop.noteAudioDecoded();
          assert.isTrue(options.isFlushSettled());
        },
        closeAudioContext: async () => {},
      });
      await stopPromise;
      assert.deepEqual(observedSettled, [false, false]);

      assert.lengthOf(decoded, 2);
      assert.deepEqual(decoded[0]?.data, firstSample);
      assert.deepEqual(decoded[1]?.data, secondSample);
      assert.equal(
        (decoded[1]?.timestamp ?? 0) - (decoded[0]?.timestamp ?? 0),
        Math.floor((1_024 * 1_000_000) / 48_000),
      );
      decoder.close();
    });
  });
});
