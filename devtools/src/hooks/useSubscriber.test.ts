import { SubscriberImpl } from "../../../src/subscriber";
import { ControlStreamReader } from "../../../src/controlStream";
import { decodeRequestUpdatePayload } from "../../../src/message/subscribe";
import { encodeRequestOkPayload } from "../../../src/message/session";
import { MessageType } from "../../../src/message/types";
import { TrackPropertyId } from "../../../src/properties";
import { bidiSendRequestUpdate, handleRequestUpdateOkMessage } from "../../../src/session/bidi";
import { extractNewGroupRequest } from "../../../src/session/params";
import { createBidiSession } from "../../../src/testSupport/bidi";
import { concatUint8Arrays } from "../../../src/testSupport/helpers";
import { test, assert } from "vite-plus/test";
import {
  LOC,
  EMPTY_AUDIO_PLAYOUT_TIMING,
  createCatalog,
  getVideoTracks,
  type CatalogTrack,
  type InitDataEntry,
  type MoqtObject,
  type Property,
  AuthorizationTokenAliasType,
  PublishDoneStatusCode,
  CMSF,
  encodeCatalog,
} from "moqt-js";
import {
  buildVideoChunkPlan,
  buildVideoDecoderConfig,
  buildVideoDecoderConfigForTrack,
  filterVideoObjectsBeforeCatchUpBoundary,
  decodeSubscriberCatalogPayload,
  resolveStartClearKeys,
  resolveSubscriberClearKeys,
  SubscriberVideoDecodeQueue,
  checkAborted,
  createAttemptGuard,
  closeSubscriberResources,
  recordVideoReceived,
  requestMissingCatalog,
  resetSubscriberState,
  resetSubscriberStats,
  resolveAudioTrack,
  resolveCatalogMediaTracks,
  resolveInitialVideoSubscribeOptions,
  resolveEventTimelineTrack,
  shouldSendSubscribeTracks,
  createTracksSubscriptionCallbacks,
  sendSubscribeTracks,
  subscribedTrackNamesForTracksSubscription,
  applyCatchUpPending,
  applySubscribedStatus,
  applyTrackEnd,
  canApplyStatusUpdate,
  formatTrackEndText,
  handleTrackEnd,
  logPublishDoneEnd,
  refreshTrackEndStatus,
  resolveTrackEndState,
  subscribedStatusMessage,
} from "./useSubscriber";
import { AudioDecoderWrapper } from "../../../src/codec/AudioDecoder";
import {
  VIDEO_INITIAL_FILL_OPTIONS,
  type ReceivedVideoObject,
} from "../../../src/mediaSubscriber/videoInitialFill";
import { SubscriberPreDecodeDelay } from "./subscriberPreDecodeDelay";
import { buildObjectSendPlan } from "./usePublisher";
import { EMPTY_PLAYOUT_TIMING, PlayoutTimingStats } from "../utils/playoutTimingStats";
import { GroupSwitchGate } from "../../../src/groupSwitchGate";
import { GROUP_OBJECT_MAX_WAIT_MS } from "../../../src/groupObjectOrderer";
import { CatchUpGate } from "../../../src/catchUpGate";
import { createSubscriberInstance, subscriberInstances } from "../signals/subscriber";
import { releaseSubscriberResources } from "../utils/subscriberResourceRelease";
import { __resetLogStateForTest, getLogBuffer } from "../signals/debugLog";
import * as pub from "../signals/publisher";
import { clearKeyEntries, settingsDisabled } from "../signals/connectionSettings";
import { EMPTY_CLEAR_KEY_ENTRY } from "../utils/clearKey";
import {
  FakeSession,
  FakeSubscriber,
  FakeTracksSubscription,
  RecordingAudioDecoderWrapper,
  RecordingDecoderWrapper,
  type FakeCallLog,
} from "../testSupport/fakes";
import {
  LOCMAF_CLEARKEY_KEY_HEX,
  LOCMAF_CLEARKEY_KEY_ID_UUID,
  makeLocmafProtectedMediaFixtures,
} from "../../../src/testSupport/locmafProtectedFixtures";
import { makeLocmafMediaFixtures } from "../../../src/testSupport/locmafFixtures";
import { createLocmafPlayback } from "./subscriberLocmaf";

test("checkAborted returns false and does not run cleanup when not aborted", () => {
  const controller = new AbortController();
  let cleanupCalls = 0;
  const result = checkAborted(controller.signal, () => {
    cleanupCalls += 1;
  });
  assert.equal(result, false);
  assert.equal(cleanupCalls, 0);
});

test("checkAborted returns true and runs cleanup once when aborted", () => {
  const controller = new AbortController();
  controller.abort();
  let cleanupCalls = 0;
  const result = checkAborted(controller.signal, () => {
    cleanupCalls += 1;
  });
  assert.equal(result, true);
  assert.equal(cleanupCalls, 1);
});

test("checkAborted swallows exceptions from cleanup but still returns true", () => {
  const controller = new AbortController();
  controller.abort();
  const result = checkAborted(controller.signal, () => {
    throw new Error("cleanup の失敗");
  });
  assert.equal(result, true);
});

// 購読を始めるたびに AbortController を作り直す。登録した回のコールバックは、その回の
// AbortController が今のものである間だけ今の購読のものである。停止した購読の session の
// close は、次の購読を始めた後に届くことがあり、次の購読を後始末してはならない
test("createAttemptGuard: 登録した回の AbortController が今のものである間だけ真を返す", () => {
  const first = new AbortController();
  const ref: { current: AbortController | null } = { current: first };
  const isFirstCurrent = createAttemptGuard(ref, first.signal);
  assert.isTrue(isFirstCurrent());

  // 次の購読を始めた (AbortController を作り直した)
  const second = new AbortController();
  ref.current = second;
  assert.isFalse(isFirstCurrent());
  assert.isTrue(createAttemptGuard(ref, second.signal)());

  // 後始末で null になった
  ref.current = null;
  assert.isFalse(isFirstCurrent());
});

// 中断しただけでは替わっていない。今の回の session が閉じたときは後始末する
test("createAttemptGuard: 中断した AbortController でも今のものなら真を返す", () => {
  const controller = new AbortController();
  const ref: { current: AbortController | null } = { current: controller };
  controller.abort();
  assert.isTrue(createAttemptGuard(ref, controller.signal)());
});

function resetTestEnvironment(): void {
  subscriberInstances.value = new Map();
  settingsDisabled.value = false;
  // ClearKey は接続設定で共有するため、テストごとに初期の空行へ戻す
  clearKeyEntries.value = [EMPTY_CLEAR_KEY_ENTRY];
  // resetSubscriberState は Publisher が接続設定を使っているか (pub.hasActivePublisher) も読む。
  // Publisher は配信していない状態から始める
  pub.pubSession.value = null;
  pub.isStarting.value = false;
  pub.isSettingUp.value = false;
}

/**
 * 検証用の CatalogTrack を作る
 *
 * CatalogTrack は name / packaging / isLive が必須のため既定値を置き、
 * 検証に必要なフィールドだけをテストから上書きする。role の既定は video
 * (購読側は getVideoTracks で role === "video" のトラックを取り出す)。
 *
 * `createCatalog` は生成の時点で track 単位の MUST を検証するため、role=video / audio の
 * §5.2.19 codec / §5.2.23 bitrate と、role=audio の §5.2.29 samplerate / §5.2.30
 * channelConfig を既定で補う。§5.2.29 / §5.2.30 の条件は role ではなく codec (audio codec) で
 * あるため、audio codec を持つ track を role=audio 以外で作る場合は samplerate と
 * channelConfig を overrides で明示すること。テストが必要とする値は overrides で上書きする。
 */
function makeCatalogTrack(overrides: Partial<CatalogTrack> = {}): CatalogTrack {
  const track: CatalogTrack = {
    name: "video",
    packaging: "loc",
    isLive: true,
    role: "video",
    ...overrides,
  };
  if (track.role === "video") {
    track.codec ??= "vp8";
    track.bitrate ??= 1_000_000;
    // §5.2.4.1 Table 6: loc + role video は framerate も MUST
    if (track.packaging === "loc") track.framerate ??= 30;
  } else if (track.role === "audio") {
    track.codec ??= "opus";
    track.bitrate ??= 128_000;
    track.samplerate ??= 48_000;
    track.channelConfig ??= "2";
  }
  return track;
}

/**
 * 検証用の Catalog を作り、購読側と同じ経路で video トラックを取り出す
 *
 * `buildVideoDecoderConfig` は catalog を initData の解決にだけ使い、
 * codec / 解像度 / initRef は引数で渡されたトラックから読む。実装側
 * (`startSubscribing`) も `getVideoTracks` で取り出したトラックを渡すため、
 * テストでも同じ経路でトラックを取り出す。
 */
function makeCatalogWithTrack(
  track: CatalogTrack,
  initDataList?: InitDataEntry[],
): { catalog: ReturnType<typeof createCatalog>; track: CatalogTrack } {
  const catalog = createCatalog([track], initDataList !== undefined ? { initDataList } : undefined);
  const [videoTrack] = getVideoTracks(catalog);
  if (videoTrack === undefined) {
    // 上の createCatalog で video トラックを 1 件渡しているため到達しない
    throw new Error("catalog に video track が無い");
  }
  return { catalog, track: videoTrack };
}

// ============================================================================
// Catalog からの codec 解決 (VideoDecoderConfig の組み立て)
// ============================================================================

// 購読側は Catalog の videoTrack から VideoDecoderConfig を組み立てる。
// codec / 解像度が取り違えられると復号できないため、対応を固定する。
test("buildVideoDecoderConfig: Catalog の codec と解像度を VideoDecoderConfig に反映する", () => {
  const { catalog, track } = makeCatalogWithTrack(
    makeCatalogTrack({ codec: "vp8", width: 640, height: 480 }),
  );

  const config = buildVideoDecoderConfig(track, catalog);

  assert.equal(config.codec, "vp8");
  assert.equal(config.codedWidth, 640);
  assert.equal(config.codedHeight, 480);
  // Chrome の参照フレーム待ちを小さくし、復号の出力を早める
  assert.isTrue(config.optimizeForLatency);
  // vp8 は WebCodecs の description を持たない
  assert.equal(config.description, undefined);
});

// width / height は Catalog の任意フィールドである (draft-ietf-moq-msf-02 §5.2.27 / §5.2.28)。
// 未指定のときに codedWidth / codedHeight へ undefined を載せないことを固定する。
test("buildVideoDecoderConfig: width / height が無いトラックでは codedWidth / codedHeight を載せない", () => {
  // codec は makeCatalogTrack の既定値 (vp8) を使う
  const { catalog, track } = makeCatalogWithTrack(makeCatalogTrack());

  const config = buildVideoDecoderConfig(track, catalog);

  assert.equal("codedWidth" in config, false);
  assert.equal("codedHeight" in config, false);
});

// codec が無い Catalog では Decoder を設定できない。
// 空の codec 文字列で VideoDecoder.configure を呼ぶ前に失敗させる。
// role が video の track は §5.2.19 が codec を MUST とするため Catalog の生成時
// (`createCatalog`) に拒否される。ここでは生成を通った Catalog と、codec を持たない
// track を直接渡し、購読側の防御を固定する。
test("buildVideoDecoderConfig: codec が無いトラックは例外にする", () => {
  const { catalog, track } = makeCatalogWithTrack(makeCatalogTrack());
  const trackWithoutCodec: CatalogTrack = { ...track };
  delete trackWithoutCodec.codec;

  assert.throws(
    () => buildVideoDecoderConfig(trackWithoutCodec, catalog),
    /video track codec is not specified/,
  );
});

// canonical 形式 (avc1 / hvc1) は Catalog の Initialization Data (Base64) を
// description に復元しないと復号できない (draft-ietf-moq-msf-02 §5.1.7 + §5.2.14)。
test("buildVideoDecoderConfig: initRef から Initialization Data を description に復元する", () => {
  // avcC を模した 4 バイトの初期化データ
  const initDataBytes = new Uint8Array([0x01, 0x64, 0x00, 0x1f]);
  const initDataBase64 = btoa(String.fromCharCode(...initDataBytes));
  const { catalog, track } = makeCatalogWithTrack(
    makeCatalogTrack({ codec: "avc1.42001f", width: 1280, height: 720, initRef: "init-1" }),
    [{ id: "init-1", type: "inline", data: initDataBase64 }],
  );

  const config = buildVideoDecoderConfig(track, catalog);

  const description = config.description;
  assert.ok(description instanceof ArrayBuffer);
  assert.deepEqual(Array.from(new Uint8Array(description)), Array.from(initDataBytes));
});

// initRef が initDataList に無い / inline 以外の場合は description を載せない
// (Base64 として解釈できないデータを VideoDecoder へ渡さない)。
test("buildVideoDecoderConfig: initRef が解決できないときは description を載せない", () => {
  const missingEntry = makeCatalogWithTrack(makeCatalogTrack({ codec: "avc1.42001f" }), [
    { id: "other", type: "inline", data: "AQ==" },
  ]);
  assert.equal(
    buildVideoDecoderConfig(missingEntry.track, missingEntry.catalog).description,
    undefined,
  );

  const notInline = makeCatalogWithTrack(
    makeCatalogTrack({ codec: "avc1.42001f", initRef: "init-1" }),
    [{ id: "init-1", type: "object-property", data: "0x0d" }],
  );
  assert.equal(buildVideoDecoderConfig(notInline.track, notInline.catalog).description, undefined);
});

// ============================================================================
// LOC Properties の復号 (受信 Object のメタデータ)
// ============================================================================

/**
 * 検証用の受信 Object を作る
 */
function makeVideoObject(objectId: bigint, properties?: Uint8Array): MoqtObject {
  return {
    groupId: 1n,
    objectId,
    status: 0,
    payload: new Uint8Array([0x01]),
    ...(properties === undefined ? {} : { properties }),
  };
}

/**
 * 検証用の受信映像 Object を作る
 */
function makeReceivedVideoObject(groupId: bigint, objectId: bigint): ReceivedVideoObject {
  return {
    object: {
      groupId,
      objectId,
      status: 0,
      payload: new Uint8Array([0x01]),
    },
    receivedAtMs: 0,
  };
}

// publisher が付与した LOC Properties を購読側が解釈できることを、
// 送信側 (buildObjectSendPlan) の出力をそのまま入力にして固定する。
// timestamp が EncodedVideoChunk に、I ビットがキーフレーム判定に伝わる。
// VIDEO_FRAME_MARKING がある場合はそれを優先する (Group 先頭の Object ID 0 でも
// isIndependent が delta と言えば delta)。逆方向 (Object ID が 0 以外かつ
// isIndependent が true) はライブラリ側のテストで固定する。
test("buildVideoChunkPlan: publisher が付与した Properties から chunk の type と timestamp を決める", () => {
  // publisher はフレームの timestamp を壁時計 (Unix epoch マイクロ秒) に換算して送る。
  // 約 1.79e15 は安全整数 (2^53 - 1) の範囲に収まり、Number にしても誤差が出ない
  const keyPlan = buildObjectSendPlan(
    { groupId: 0, objectId: 0 },
    { data: new Uint8Array([0x01]), type: "key", timestamp: 33_333, duration: 33_333 },
    1_790_263_445_135_432n,
  );
  assert.deepEqual(
    buildVideoChunkPlan(undefined, makeVideoObject(BigInt(keyPlan.objectId), keyPlan.properties)),
    { type: "key", timestamp: 1_790_263_445_135_432, timestampKind: "wallClock" },
  );

  // Group 先頭 (Object ID 0) でも Frame Marking が delta と言えば delta
  const deltaPlan = buildObjectSendPlan(
    { groupId: 1, objectId: 0 },
    { data: new Uint8Array([0x02]), type: "delta", timestamp: 66_666, duration: 33_333 },
    1_790_263_445_168_765n,
  );
  assert.deepEqual(
    buildVideoChunkPlan(
      undefined,
      makeVideoObject(BigInt(deltaPlan.objectId), deltaPlan.properties),
    ),
    { type: "delta", timestamp: 1_790_263_445_168_765, timestampKind: "wallClock" },
  );
});

// draft-ietf-moq-loc-05 §2.3.2.2 / §2.2:
// LOC の拡張 (VIDEO_FRAME_MARKING) は任意であるため、無い場合は Group 先頭
// (Object ID 0) をキーフレームとして扱う。それ以外はデルタ。
test("buildVideoChunkPlan: Properties が無い / 空の Object は Object ID 0 を key にする", () => {
  assert.deepEqual(buildVideoChunkPlan(undefined, makeVideoObject(0n)), {
    type: "key",
    timestamp: 0,
    timestampKind: "none",
  });
  assert.deepEqual(buildVideoChunkPlan(undefined, makeVideoObject(0n, new Uint8Array())), {
    type: "key",
    timestamp: 0,
    timestampKind: "none",
  });
  assert.deepEqual(buildVideoChunkPlan(undefined, makeVideoObject(1n)), {
    type: "delta",
    timestamp: 0,
    timestampKind: "none",
  });
});

// TIMESTAMP だけを持つ Object も同じ規則で判定し、timestamp は Properties から取る
test("buildVideoChunkPlan: TIMESTAMP だけの Object は Object ID で type を判定する", () => {
  const properties = LOC.encodeVideoProperties({ timestamp: 1_000n });

  assert.deepEqual(buildVideoChunkPlan(undefined, makeVideoObject(0n, properties)), {
    type: "key",
    timestamp: 1_000,
    timestampKind: "wallClock",
  });
  assert.deepEqual(buildVideoChunkPlan(undefined, makeVideoObject(1n, properties)), {
    type: "delta",
    timestamp: 1_000,
    timestampKind: "wallClock",
  });
});

// draft-ietf-moq-loc-05 §2.3.1.2: Timescale がある TIMESTAMP は壁時計ではなくメディア時刻
// であり、送信から受信までの遅延を求めるのに使えない。再生時間の統計はこの区別で
// 遅延を求めるかを決める
test("buildVideoChunkPlan: Timescale がある TIMESTAMP はメディア時刻として区別する", () => {
  const properties = LOC.encodeVideoProperties({ timestamp: 90_000n, timescale: 90_000n });

  assert.equal(
    buildVideoChunkPlan(undefined, makeVideoObject(0n, properties)).timestampKind,
    "mediaTime",
  );
});

// draft-ietf-moq-loc-05 §2.3.1.2: Timescale は 1 秒あたりの TIMESTAMP の単位数である。
// EncodedVideoChunk の timestamp はマイクロ秒のため、Timescale があれば換算する
// (音声とライブラリの createMediaSubscriber と同じ LOC.toDecoderMicroseconds を使う)
test("buildVideoChunkPlan: Timescale のある TIMESTAMP をマイクロ秒に換算する", () => {
  // 90 kHz で 3003 (約 33.4 ms) は 33,366 マイクロ秒 (0 方向に丸める)
  const properties = LOC.encodeVideoProperties({ timestamp: 3_003n, timescale: 90_000n });

  assert.equal(buildVideoChunkPlan(undefined, makeVideoObject(1n, properties)).timestamp, 33_366);
});

// draft-ietf-moq-loc-05 §2.3.1.2 / Table 1: TIMESCALE は Track と Object の両方に置ける。
// Track に TIMESCALE を載せる publisher では、Object の TIMESTAMP もメディア時刻である。
// Track を見ずに壁時計と判定すると、送信から受信までの遅延と表示時刻が無効な値になる
test("buildVideoChunkPlan: Track の TIMESCALE があるときはメディア時刻として扱う", () => {
  const trackProperties: Property[] = [{ id: LOC.LOCPropertyId.TIMESCALE, value: 90_000n }];
  // Object は TIMESTAMP だけを持ち、TIMESCALE を持たない
  const objectProperties = LOC.encodeVideoProperties({ timestamp: 3_003n });

  const plan = buildVideoChunkPlan(trackProperties, makeVideoObject(1n, objectProperties));

  // 種類はメディア時刻になり、Track の TIMESCALE でマイクロ秒へ換算する
  assert.equal(plan.timestampKind, "mediaTime");
  assert.equal(plan.timestamp, 33_366);

  // Object も TIMESCALE を持つときは Object を優先する (resolveVideoProperties と同じ規則)
  const bothProperties = LOC.encodeVideoProperties({ timestamp: 48_000n, timescale: 48_000n });
  const withObjectTimescale = buildVideoChunkPlan(
    trackProperties,
    makeVideoObject(1n, bothProperties),
  );
  assert.equal(withObjectTimescale.timestampKind, "mediaTime");
  assert.equal(withObjectTimescale.timestamp, 1_000_000);
});

// ============================================================================
// 映像 Object の到着の記録
// ============================================================================

/**
 * 壁時計の TIMESTAMP (Unix epoch マイクロ秒) を持つ、Subgroup の stream で届いた
 * 映像 Object を作る
 */
function makeTimedVideoObject(
  groupId: bigint,
  objectId: bigint,
  timestampMicros: number,
): MoqtObject {
  return {
    groupId,
    subgroupId: 0n,
    objectId,
    status: 0,
    payload: new Uint8Array([0x01]),
    properties: LOC.encodeVideoProperties({ timestamp: BigInt(timestampMicros) }),
  };
}

// 前の Group の stream が開いている間に届いた次の Group の Object は保留され
// (GroupSwitchGate)、前の Group の stream の終わりで処理へ渡る。保留は受信側の処理で
// あり、経路の到着の遅れではないため、到着は保留に渡す前に、コールバックで受け取った
// 時刻で記録する。保留を解いた時刻で記録すると、保留した時間が到着の揺らぎと遅延に入る
test("recordVideoReceived: 保留に渡す前に、受け取った時刻で到着を記録する", () => {
  const gate = new GroupSwitchGate<ReceivedVideoObject>();
  const stats = new PlayoutTimingStats();
  // performance.timeOrigin に相当する壁時計 (ミリ秒)。送信側は 40 ms 前に撮っている
  const timeOriginMs = 1_790_263_445_000;
  const firstTimestampMicros = (timeOriginMs - 40) * 1_000;

  // useSubscriber の object コールバックと同じく、受け取った Object を記録してから保留へ渡す
  const receive = (object: MoqtObject, receivedAtMs: number): ReceivedVideoObject[] => {
    const received: ReceivedVideoObject = { object, receivedAtMs };
    recordVideoReceived(stats, received, timeOriginMs, undefined);
    return gate.push(received, object.groupId, object.subgroupId, receivedAtMs);
  };

  // Group 0 の先頭は 0 ms に受け取り、そのまま処理へ渡る
  receive(makeTimedVideoObject(0n, 0n, firstTimestampMicros), 0);

  // Group 1 の先頭は 1 フレーム (40 ms) 後に撮られ、40 ms に受け取る。Group 0 の stream が
  // 開いているため保留され、まだ処理へ渡らない
  const held = receive(makeTimedVideoObject(1n, 0n, firstTimestampMicros + 40_000), 40);
  assert.deepEqual(held, [], "Group 0 の stream が開いている間は保留すること");

  // 90 ms に Group 0 の stream が終わり、保留していた Group 1 の先頭が処理へ渡る
  const released = gate.endSubgroup(0n, 0n, 90);
  assert.equal(released.length, 1, "Group 0 の stream の終わりで保留を解くこと");

  // 2 つの Object はどちらも撮ってから 40 ms 後に受け取っており、到着の揺らぎは無い。
  // 保留を解いた 90 ms で記録すると、遅延の最大は 90 ms、揺らぎの最大は 50 ms になる
  const snapshot = stats.snapshot(90);
  assert.deepEqual(
    snapshot.latencyMs,
    { p50: 40, p95: 40, max: 40 },
    "遅延は受け取った時刻で求めること",
  );
  assert.deepEqual(
    snapshot.arrivalJitterMs,
    { p50: 0, p95: 0, max: 0 },
    "保留した時間を到着の揺らぎに含めないこと",
  );
});

// TIMESTAMP の無い Object はメディア時刻が分からないため到着を記録しないが、位置は記録し、
// 受信の欠け (届かなかった Object) を数える
test("recordVideoReceived: TIMESTAMP の無い Object は到着を記録せず、位置だけを記録する", () => {
  const stats = new PlayoutTimingStats();

  // 同じ Group の Object 0 と Object 2 を受け取る (Object 1 が届いていない)
  recordVideoReceived(stats, { object: makeVideoObject(0n), receivedAtMs: 0 }, 0, undefined);
  recordVideoReceived(stats, { object: makeVideoObject(2n), receivedAtMs: 10 }, 0, undefined);

  const snapshot = stats.snapshot(10);
  assert.isNull(snapshot.arrivalJitterMs, "到着を記録しないこと");
  assert.equal(snapshot.missingObjects, 1, "Object ID の飛びを届かなかった Object に数えること");
});

// REQUEST_UPDATE に載せる NEW_GROUP_REQUEST の値 (購読で受信した最大 Location と
// LARGEST_OBJECT の大きい方 + 1) は、ライブラリの resolveNewGroupRequestValue に
// 委譲する。判定は src/createMediaSubscriber.test.ts の resolveNewGroupRequestValue が
// 固定し、devtools 側は Subscriber.largestReceivedLocation をそのまま渡す。
// largestReceivedLocation が受信で進むことは src/subscriber.test.ts が固定する

// 再購読で SUBSCRIBE_OK が返っても、FETCH と live のどちらからもカタログが届かない場合がある。
// 実際に要求ストリームへ書かれた値で、既知の最新 Group より新しいものを要求したか確認する。
test("カタログが未着なら、対応する配信者に最新 Group の次を要求する", async () => {
  const { session, written } = createBidiSession();
  const subscriber = new SubscriberImpl(["live"], "catalog", 0n, 1n, () => {});
  session.subscribers.set(subscriber.getRequestId(), subscriber);
  subscriber.onUpdate = (options) => bidiSendRequestUpdate(session, subscriber, options);
  subscriber.setLargestLocation({ group: 45n, object: 0n });
  const instance = createSubscriberInstance("catalog-recovery");
  instance.catalogSubscriber.value = subscriber;
  const controller = new AbortController();

  // DYNAMIC_GROUPS が無ければ REQUEST_UPDATE に NEW_GROUP_REQUEST を載せてはならない。
  await requestMissingCatalog(instance, controller.signal);
  assert.isEmpty(written);
  subscriber.setTrackProperties([{ id: TrackPropertyId.DYNAMIC_GROUPS, value: 1n }]);
  subscriber.setPaused(true);
  await requestMissingCatalog(instance, controller.signal);
  assert.isEmpty(written);
  subscriber.setPaused(false);
  const sending = requestMissingCatalog(instance, controller.signal);
  assert.isTrue(
    handleRequestUpdateOkMessage(
      session,
      encodeRequestOkPayload({ type: MessageType.REQUEST_OK, parameters: [], trackProperties: [] }),
      subscriber.getRequestId(),
    ),
  );
  await sending;
  const [request] = new ControlStreamReader().feed(concatUint8Arrays(written));
  assert.isDefined(request);
  assert.equal(request.type, MessageType.REQUEST_UPDATE);
  assert.equal(extractNewGroupRequest(decodeRequestUpdatePayload(request.payload).parameters), 46n);

  // 猶予中に取得できたときや、停止後に前の購読のタイマーが走ったときは要求しない。
  const count = written.length;
  instance.catalog.value = createCatalog([makeCatalogTrack()]);
  await requestMissingCatalog(instance, controller.signal);
  instance.catalog.value = null;
  controller.abort();
  await requestMissingCatalog(instance, controller.signal);
  assert.lengthOf(written, count);
});

// ============================================================================
// 購読開始時の統計リセット
// ============================================================================

// startSubscribing は購読開始時に前回の統計を初期化する。
// リセット漏れがあると再接続後に古い値が表示され続ける。受信数・デコード数・最終レベル・
// 鳴らし方の数も購読のたびに 0 / null へ戻す (前回の値が残ると E2E が「増えた」ことを
// 判定できない)。映像系と音声系を 1 つのテストでまとめて確かめる
test("resetSubscriberStats: 映像と音声の統計を初期値へ戻す", () => {
  resetTestEnvironment();
  const instance = createSubscriberInstance("reset-stats-1");
  instance.framesDecoded.value = 10;
  instance.keyFramesDecoded.value = 2;
  instance.objectsReceived.value = 12;
  instance.currentGroup.value = 5;
  instance.currentSubGroup.value = 1;
  instance.bytesReceived.value = 1024;
  instance.objectsWithExtensions.value = 12;
  instance.chunksCreated.value = 12;
  instance.chunksDecoded.value = 10;
  instance.chunksSkipped.value = 2;
  instance.catchUpFramesSkipped.value = 4;
  instance.staleFramesDropped.value = 3;
  instance.missingReferenceFramesDropped.value = 4;
  instance.decodeErrors.value = 1;
  instance.largestLocation.value = { group: 5n, object: 11n };
  instance.playoutTiming.value = {
    ...EMPTY_PLAYOUT_TIMING,
    displayStalls: 3,
    displayQueueDrops: 2,
  };
  instance.audioObjectsReceived.value = 10;
  instance.audioDatagramObjectsReceived.value = 4;
  instance.audioChunksDecoded.value = 10;
  instance.audioLastLevel.value = { level: 14, voiceActivity: true };
  instance.audioPeakDbfsLeft.value = -6;
  instance.audioRmsDbfsLeft.value = -9;
  instance.audioPeakDbfsRight.value = -7;
  instance.audioRmsDbfsRight.value = -10;
  instance.audioWaveformLeft.value = new Float32Array([1, 2, 3]);
  instance.audioWaveformRight.value = new Float32Array([4, 5, 6]);
  instance.audioPlayoutRebases.value = 2;
  instance.audioPlayoutDrops.value = 3;
  // 音を加工した量も 500 ms の反映でしか更新しないため、購読を始めた時点で戻す
  instance.audioPlayoutCompressedMs.value = 120;
  instance.audioPlayoutConcealedMs.value = 40;
  instance.audioPlayoutConcealments.value = 7;
  // 鳴らすと決めた音の観測値も、前の購読の値を持ち越さない
  instance.audioPlayoutTiming.value = {
    ...EMPTY_AUDIO_PLAYOUT_TIMING,
    lastArrivalMs: 100,
    playedFrames: 5,
    playedMs: 100,
    missedFrames: 1,
    missedMs: 20,
  };
  instance.audioCatchUpObjectsSkipped.value = 5;
  // 順序逆転と重複の計器も購読ごとに数え直す (前の購読の値を持ち越さない)
  instance.duplicateObjectsDropped.value = 9;
  instance.outOfOrderObjectsReceived.value = 4;
  instance.maxOutOfOrderGroupDistance.value = 6;
  // 順序器が復号へ渡す前に捨てた遅着も購読ごとに数え直す
  instance.lateAudioObjectsDropped.value = 8;
  // 音声出力 (AudioContext と出力機器) の診断も購読ごとに数え直す
  instance.audioContextState.value = "suspended";
  instance.audioContextStateChanges.value = 2;
  instance.audioContextSampleRate.value = 16_000;
  instance.audioContextBaseLatencyMs.value = 3;
  instance.audioContextOutputLatencyMs.value = 4;

  resetSubscriberStats(instance);

  assert.equal(instance.framesDecoded.value, 0);
  assert.equal(instance.keyFramesDecoded.value, 0);
  assert.equal(instance.objectsReceived.value, 0);
  assert.equal(instance.currentGroup.value, 0);
  assert.equal(instance.currentSubGroup.value, 0);
  assert.equal(instance.bytesReceived.value, 0);
  assert.equal(instance.objectsWithExtensions.value, 0);
  assert.equal(instance.chunksCreated.value, 0);
  assert.equal(instance.chunksDecoded.value, 0);
  assert.equal(instance.chunksSkipped.value, 0);
  assert.equal(instance.catchUpFramesSkipped.value, 0);
  assert.equal(instance.staleFramesDropped.value, 0);
  assert.equal(instance.missingReferenceFramesDropped.value, 0);
  assert.equal(instance.decodeErrors.value, 0);
  assert.equal(instance.largestLocation.value, null);
  // 受信から表示までの時間の統計も前の購読の値を持ち越さない
  assert.deepEqual(instance.playoutTiming.value, EMPTY_PLAYOUT_TIMING);
  assert.equal(instance.audioObjectsReceived.value, 0);
  assert.equal(instance.audioDatagramObjectsReceived.value, 0);
  assert.equal(instance.audioChunksDecoded.value, 0);
  assert.equal(instance.audioLastLevel.value, null);
  assert.equal(instance.audioPeakDbfsLeft.value, null);
  assert.equal(instance.audioRmsDbfsLeft.value, null);
  assert.equal(instance.audioPeakDbfsRight.value, null);
  assert.equal(instance.audioRmsDbfsRight.value, null);
  assert.equal(instance.audioWaveformLeft.value, null);
  assert.equal(instance.audioWaveformRight.value, null);
  assert.equal(instance.audioPlayoutRebases.value, 0);
  assert.equal(instance.audioPlayoutDrops.value, 0);
  assert.equal(instance.audioPlayoutCompressedMs.value, 0);
  assert.equal(instance.audioPlayoutConcealedMs.value, 0);
  assert.equal(instance.audioPlayoutConcealments.value, 0);
  assert.deepEqual(instance.audioPlayoutTiming.value, EMPTY_AUDIO_PLAYOUT_TIMING);
  assert.equal(instance.audioCatchUpObjectsSkipped.value, 0);
  // 順序逆転と重複の計器も前の購読の値を持ち越さない
  assert.equal(instance.duplicateObjectsDropped.value, 0);
  assert.equal(instance.outOfOrderObjectsReceived.value, 0);
  assert.equal(instance.maxOutOfOrderGroupDistance.value, 0);
  assert.equal(instance.lateAudioObjectsDropped.value, 0);
  // AudioContext と出力機器の診断も前の購読の値を持ち越さない
  assert.isNull(instance.audioContextState.value);
  assert.equal(instance.audioContextStateChanges.value, 0);
  assert.isNull(instance.audioContextSampleRate.value);
  assert.equal(instance.audioContextBaseLatencyMs.value, null);
  assert.equal(instance.audioContextOutputLatencyMs.value, null);
});

// 再生を先に有効にしてから購読する経路がある (Play Audio のトグルは購読前にも押せる)。
// AudioContext は購読より長く生きるため、その状態とレートは購読の開始で消さない。
// 消すと、再生中の Context の状態を次の statechange まで表示できなくなる
test("resetSubscriberStats: 再生中の AudioContext の状態は消さない", () => {
  resetTestEnvironment();
  const instance = createSubscriberInstance("reset-stats-playing");
  instance.audioPlaybackEnabled.value = true;
  instance.audioContextState.value = "running";
  instance.audioContextSampleRate.value = 48_000;
  instance.audioContextBaseLatencyMs.value = 5;
  instance.audioContextOutputLatencyMs.value = 32;

  resetSubscriberStats(instance);

  assert.equal(instance.audioContextState.value, "running");
  assert.equal(instance.audioContextSampleRate.value, 48_000);
  assert.equal(instance.audioContextBaseLatencyMs.value, 5);
  assert.equal(instance.audioContextOutputLatencyMs.value, 32);
  // 累積の回数は購読の開始を区切りに数え直す
  assert.equal(instance.audioContextStateChanges.value, 0);
});

// ============================================================================
// 後始末フロー (decoder.close → catalog 購読の unsubscribe → session.close)
// ============================================================================

test("closeSubscriberResources does not throw when decoder/session are null", () => {
  resetTestEnvironment();
  const instance = createSubscriberInstance("close-resources-1");
  assert.equal(instance.decoder.value, null);
  assert.equal(instance.session.value, null);
  closeSubscriberResources(instance, null);
  assert.equal(instance.session.value, null);
});

test("closeSubscriberResources resets session.value to null", () => {
  resetTestEnvironment();
  const instance = createSubscriberInstance("close-resources-2");
  const calls: FakeCallLog = [];
  instance.session.value = new FakeSession({ label: "session.close", calls });

  closeSubscriberResources(instance, null);

  assert.equal(instance.session.value, null);
  assert.deepEqual(calls, ["session.close"]);
});

test("resetSubscriberState resets every state signal to initial value", () => {
  resetTestEnvironment();
  const instance = createSubscriberInstance("reset-state-1");
  // 値を書き換えて初期値からずらしておく。
  // 外部リソースは実体 (Catalog は createCatalog、decoder は実 DecoderWrapper の
  // サブクラス) と Fake (WebTransport / 購読) で埋める。
  instance.subscriber.value = new FakeSubscriber();
  instance.catalogSubscriber.value = new FakeSubscriber();
  instance.catalog.value = createCatalog([makeCatalogTrack({ codec: "h264" })]);
  instance.decoder.value = new RecordingDecoderWrapper();
  instance.decoderConfigured.value = true;
  instance.codec.value = "h264";
  instance.dynamicGroupsSupported.value = true;
  instance.httpVersion.value = "H3";
  instance.largestLocation.value = { group: 1n, object: 1n };
  // relay の cache から追いつく途中の表示
  instance.catchUpPending.value = true;
  // 購読の確立を待っている途中で後始末する場合
  instance.isStarting.value = true;
  instance.isSettingUp.value = true;
  instance.isSetupOnly.value = true;
  instance.connectedNamespace.value = ["setup-namespace"];
  // 接続設定を使っているのは、この Subscriber だけ
  subscriberInstances.value = new Map([[instance.id, instance]]);
  settingsDisabled.value = true;

  const chainRef = { current: Promise.resolve().then(() => {}) };
  const previousChain = chainRef.current;
  instance.videoTrackEnd.value = {
    isError: false,
    statusLabel: "TRACK_ENDED (0x2)",
    reasonPhrase: "",
  };
  instance.audioTrackEnd.value = {
    isError: true,
    statusLabel: "INTERNAL_ERROR (0x0)",
    reasonPhrase: "",
  };
  const trackEndWasSet =
    instance.videoTrackEnd.value !== null && instance.audioTrackEnd.value !== null;

  resetSubscriberState(instance, { video: chainRef, audio: { current: Promise.resolve() } });

  assert.equal(instance.subscriber.value, null);
  assert.equal(instance.catalogSubscriber.value, null);
  assert.equal(instance.catalog.value, null);
  assert.equal(instance.decoder.value, null);
  assert.equal(instance.decoderConfigured.value, false);
  assert.equal(instance.codec.value, "");
  assert.equal(instance.dynamicGroupsSupported.value, false);
  assert.equal(instance.httpVersion.value, null);
  assert.equal(instance.largestLocation.value, null);
  // 確立を待っていた購読も終わり、Start Subscribing を押せる状態に戻る
  assert.equal(instance.isStarting.value, false);
  assert.isFalse(instance.isSettingUp.value);
  assert.isFalse(instance.isSetupOnly.value);
  assert.isNull(instance.connectedNamespace.value);
  assert.equal(instance.catchUpPending.value, false);
  // トラックの終了状態も購読が無い状態に戻す (次の購読へ持ち越さない)
  assert.equal(instance.videoTrackEnd.value, null);
  assert.equal(instance.audioTrackEnd.value, null);
  // 初期値から始めるとリセットを消しても通るため、終了した状態から戻すことを確かめる
  assert.isTrue(trackEndWasSet);
  assert.notStrictEqual(chainRef.current, previousChain);
  // subscriber と isStarting を下ろしてから判定するため、止めたインスタンス自身は数えない。
  // 他に接続設定を使っているものが無いので、入力を有効に戻す
  assert.equal(settingsDisabled.value, false);
});

test("resetSubscriberState does not touch status / statusMessage / isStopping", () => {
  resetTestEnvironment();
  const instance = createSubscriberInstance("reset-state-2");
  instance.status.value = "connected";
  instance.statusMessage.value = "Subscribed to foo/bar";
  instance.isStopping.value = true;
  const chainRef = { current: Promise.resolve() };
  resetSubscriberState(instance, { video: chainRef, audio: { current: Promise.resolve() } });
  assert.equal(instance.status.value, "connected");
  assert.equal(instance.statusMessage.value, "Subscribed to foo/bar");
  assert.equal(instance.isStopping.value, true);
});

// 接続設定の入力を有効に戻すかの判定 (settingsDisabled) は resetSubscriberState の PBT が、
// 止めるインスタンス、他の Subscriber、Publisher がそれぞれ開始の途中かどうかの組み合わせで固定する

test("closeSubscriberResources sends catalog unsubscribe and clears the signal", () => {
  // 停止時に catalog 購読へ unsubscribe が送出されることの検証
  resetTestEnvironment();
  const instance = createSubscriberInstance("close-resources-catalog-1");
  const calls: FakeCallLog = [];
  instance.decoder.value = new RecordingDecoderWrapper({ label: "decoder.close", calls });
  instance.session.value = new FakeSession({ label: "session.close", calls });
  const catalogSubscriber = new FakeSubscriber({ label: "catalog.unsubscribe", calls });
  instance.catalogSubscriber.value = catalogSubscriber;

  closeSubscriberResources(instance, null);

  // unsubscribe が 1 回だけ呼ばれ、state が closed になる
  assert.equal(catalogSubscriber.state, "closed");
  assert.equal(instance.catalogSubscriber.value, null);
  // decoder → catalog → session の順で送出されること
  assert.deepEqual(calls, ["decoder.close", "catalog.unsubscribe", "session.close"]);
});

test("closeSubscriberResources tolerates repeated catalog cleanup", () => {
  // 二重停止でも例外なく終わることの検証
  resetTestEnvironment();
  const instance = createSubscriberInstance("close-resources-catalog-2");
  const calls: FakeCallLog = [];
  const catalogSubscriber = new FakeSubscriber({ label: "catalog.unsubscribe", calls });
  instance.catalogSubscriber.value = catalogSubscriber;

  closeSubscriberResources(instance, null);
  closeSubscriberResources(instance, null);

  // 2 回目は signal が null 化済みのため送出されない
  assert.deepEqual(calls, ["catalog.unsubscribe"]);
  assert.equal(instance.catalogSubscriber.value, null);
});

test("closeSubscriberResources swallows catalog unsubscribe failure", async () => {
  // unsubscribe 失敗を握り潰すことの検証 (session.close と同形)。
  // 失敗後も session.close が継続すること。
  // 拒否の捕捉を microtask の flush で待ってから検証する
  resetTestEnvironment();
  const instance = createSubscriberInstance("close-resources-catalog-3");
  const calls: FakeCallLog = [];
  instance.session.value = new FakeSession({ label: "session.close", calls });
  instance.catalogSubscriber.value = new FakeSubscriber({
    label: "catalog.unsubscribe",
    calls,
    unsubscribeError: new Error("unsubscribe failed"),
  });

  closeSubscriberResources(instance, null);
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(calls, ["catalog.unsubscribe", "session.close"]);
  assert.equal(instance.catalogSubscriber.value, null);
});

// ============================================================================
// 音声トラックの購読
// ============================================================================

// 音声トラックを持たない catalog (映像だけを広告する publisher) では音声の購読を
// 開始しない。この分岐で throw すると映像の視聴まで止まるため、undefined を返す。
test("resolveAudioTrack: 音声トラックを持たない catalog では undefined を返す", () => {
  const catalog = createCatalog([makeCatalogTrack()]);
  assert.equal(resolveAudioTrack(catalog), undefined);
});

test("resolveAudioTrack: catalog の音声トラックを返す", () => {
  const catalog = createCatalog([
    makeCatalogTrack(),
    makeCatalogTrack({ name: "audio", role: "audio", codec: "opus" }),
  ]);

  const audioTrack = resolveAudioTrack(catalog);
  assert.equal(audioTrack?.name, "audio");
  assert.equal(audioTrack?.codec, "opus");
});

// catalog から購読する映像トラックと音声トラックを取り出す。MSF の catalog は映像トラックを
// 必須としないため、音声だけの catalog も購読できる。どちらも無い catalog は購読できない
test("resolveCatalogMediaTracks: 映像と音声の両方を持つ catalog では両方を返す", () => {
  const catalog = createCatalog([
    makeCatalogTrack(),
    makeCatalogTrack({ name: "audio", role: "audio", codec: "opus" }),
  ]);

  const tracks = resolveCatalogMediaTracks(catalog);
  assert.equal(tracks.video?.name, "video");
  assert.equal(tracks.audio?.name, "audio");
});

test("resolveCatalogMediaTracks: 映像だけの catalog では音声を undefined にする", () => {
  const catalog = createCatalog([makeCatalogTrack()]);

  const tracks = resolveCatalogMediaTracks(catalog);
  assert.equal(tracks.video?.name, "video");
  assert.equal(tracks.audio, undefined);
});

test("resolveCatalogMediaTracks: 音声だけの catalog では映像を undefined にし、音声を返す", () => {
  const catalog = createCatalog([
    makeCatalogTrack({ name: "audio", role: "audio", codec: "opus" }),
  ]);

  const tracks = resolveCatalogMediaTracks(catalog);
  assert.equal(tracks.video, undefined);
  assert.equal(tracks.audio?.name, "audio");
});

test("resolveCatalogMediaTracks: 映像も音声も無い catalog では throw する", () => {
  const catalog = createCatalog([]);

  assert.throws(() => resolveCatalogMediaTracks(catalog), /no video or audio track in catalog/);
});

// ============================================================================
// CMSF catalog の受理と ClearKey 入力
// ============================================================================

test("buildVideoDecoderConfigForTrack: LOCMAF は CMAF Header の設定、LOC は既存の MSF の設定を使う", async () => {
  const media = makeLocmafMediaFixtures("opus");
  const playback = await createLocmafPlayback(media.catalog, media.video.track, {});

  // LOCMAF は catalog の完全な codec と CMAF Header の設定で構成する
  const locmafConfig = buildVideoDecoderConfigForTrack(media.video.track, media.catalog, playback);
  assert.equal(locmafConfig.codec, "av01.0.04M.08");
  assert.equal(locmafConfig.codedWidth, 640);
  assert.equal(locmafConfig.codedHeight, 480);
  assert.isUndefined(locmafConfig.description);
  // 再配信の経路で再生アダプターが無い場合は、構成を作らずエラーにする
  assert.throws(
    () => buildVideoDecoderConfigForTrack(media.video.track, media.catalog, null),
    /LOCMAF playback is not initialized/,
  );

  // LOC の track は従来どおり buildVideoDecoderConfig と同じ設定になる
  const msf = makeCatalogWithTrack(makeCatalogTrack({ codec: "vp8", width: 320, height: 240 }));
  assert.deepEqual(
    buildVideoDecoderConfigForTrack(msf.track, msf.catalog, null),
    buildVideoDecoderConfig(msf.track, msf.catalog),
  );
});

test("resolveInitialVideoSubscribeOptions: NEW_GROUP_REQUEST 時は次の Group から購読する", () => {
  // 現在の Group の cache を購読しないため、相対指定の startGroup=0 (次の Group) を使う
  assert.deepEqual(resolveInitialVideoSubscribeOptions(true), {
    newGroupRequest: 0n,
    filter: { startGroup: 0n },
  });
  // NEW_GROUP_REQUEST を使わない購読は、従来の初回 fill の設定のままにする
  assert.deepEqual(resolveInitialVideoSubscribeOptions(false), VIDEO_INITIAL_FILL_OPTIONS);
});

test("filterVideoObjectsBeforeCatchUpBoundary: 境界が未確定なら cache として捨てない", () => {
  const gate = new CatchUpGate();
  gate.waitForBoundary();
  const objects = [makeReceivedVideoObject(1n, 0n), makeReceivedVideoObject(2n, 0n)];

  // SUBSCRIBE_OK より先に届いた Object を捨てると、新しい Group のキーフレームを失う
  const result = filterVideoObjectsBeforeCatchUpBoundary(objects, gate);
  assert.deepEqual(result.decodable, objects);
  assert.equal(result.skipped, 0);
});

test("filterVideoObjectsBeforeCatchUpBoundary: 確定した境界以前だけを cache として捨てる", () => {
  const gate = new CatchUpGate();
  gate.setBoundary({ group: 5n, object: 3n });
  const cacheSameGroup = makeReceivedVideoObject(5n, 3n);
  const cachePreviousGroup = makeReceivedVideoObject(4n, 99n);
  const liveSameGroup = makeReceivedVideoObject(5n, 4n);
  const liveNextGroup = makeReceivedVideoObject(6n, 0n);

  const result = filterVideoObjectsBeforeCatchUpBoundary(
    [cacheSameGroup, cachePreviousGroup, liveSameGroup, liveNextGroup],
    gate,
  );
  assert.deepEqual(result.decodable, [liveSameGroup, liveNextGroup]);
  assert.equal(result.skipped, 2);
});

test("resolveCatalogMediaTracks: CMSF catalog の locmaf track も映像と音声として取り出す", () => {
  const { catalog } = makeLocmafMediaFixtures("opus");
  const tracks = resolveCatalogMediaTracks(catalog);
  assert.equal(tracks.video?.name, "video");
  assert.equal(tracks.video?.packaging, "locmaf");
  assert.equal(tracks.audio?.name, "audio");
  assert.equal(tracks.audio?.packaging, "locmaf");
  assert.equal(resolveAudioTrack(catalog)?.name, "audio");
});

// CMSF の full catalog はまず CMSF として読み、MSF の decoder へ渡さない。
// MSF の full catalog は従来どおり MSF として読む
test("decodeSubscriberCatalogPayload: CMSF の full catalog を CmsfCatalog として受理する", () => {
  const { catalog } = makeLocmafMediaFixtures("opus");
  const decoded = decodeSubscriberCatalogPayload(CMSF.encodeCmsfCatalog(catalog));
  assert.equal(decoded.kind, "full");
  if (decoded.kind !== "full") {
    assert.fail("full catalog を期待したが delta update として扱われた");
  }
  assert.equal(decoded.catalog.tracks[0]?.packaging, "locmaf");
  assert.equal(decoded.catalog.tracks[1]?.packaging, "locmaf");
  assert.equal(decoded.catalog.initDataList?.length, 2);
});

test("decodeSubscriberCatalogPayload: CMSF の contentProtections を含む full catalog を受理する", async () => {
  const fixtures = await makeLocmafProtectedMediaFixtures();
  const decoded = decodeSubscriberCatalogPayload(CMSF.encodeCmsfCatalog(fixtures.catalog));
  assert.equal(decoded.kind, "full");
  if (decoded.kind !== "full") {
    assert.fail("full catalog を期待したが delta update として扱われた");
  }
  assert.equal(decoded.catalog.tracks[0]?.packaging, "locmaf");
  assert.equal(
    "contentProtections" in decoded.catalog
      ? decoded.catalog.contentProtections?.length
      : undefined,
    1,
  );
});

test("decodeSubscriberCatalogPayload: MSF の full catalog と delta update は従来の経路で扱う", () => {
  const catalog = createCatalog([makeCatalogTrack()]);
  const full = decodeSubscriberCatalogPayload(encodeCatalog(catalog));
  assert.equal(full.kind, "full");
  if (full.kind === "full") {
    assert.equal(full.catalog.tracks[0]?.packaging, "loc");
  }

  // MSF の delta update は既存のログ形式でスキップされる (cmsf は false)
  const msfDelta = new TextEncoder().encode(
    JSON.stringify({
      generatedAt: 1,
      deltaUpdate: [
        {
          op: "add",
          tracks: [
            {
              name: "video",
              packaging: "loc",
              isLive: true,
              role: "video",
              codec: "vp8",
              framerate: 30,
              bitrate: 1_000_000,
            },
          ],
        },
      ],
    }),
  );
  assert.deepEqual(decodeSubscriberCatalogPayload(msfDelta), { kind: "delta", cmsf: false });
});

test("decodeSubscriberCatalogPayload: CMSF の delta update は未対応の delta として返し、適用しない", () => {
  // CMSF の delta は locmaf track を含む。MSF の decoder へ渡すと packaging の検証で
  // 失敗するため、devtools は先に CMSF の delta と判別してログだけ残す
  const cmsfDelta = new TextEncoder().encode(
    JSON.stringify({
      generatedAt: 1,
      deltaUpdate: [
        {
          op: "add",
          tracks: [
            {
              name: "video",
              packaging: "locmaf",
              isLive: true,
              role: "video",
              codec: "av01.0.04M.08",
              framerate: 30,
              bitrate: 1_000_000,
              packagingMetadata: "version=0.4",
              initRef: "init-video",
            },
          ],
        },
      ],
    }),
  );
  assert.deepEqual(decodeSubscriberCatalogPayload(cmsfDelta), { kind: "delta", cmsf: true });
});

test("resolveSubscriberClearKeys: 画面の KID と Key の行入力を ClearKeyMap へ変換し、誤りは鍵の値を含まずに返す", () => {
  const valid = resolveSubscriberClearKeys([
    { kid: `  ${LOCMAF_CLEARKEY_KEY_ID_UUID}  `, key: `  ${LOCMAF_CLEARKEY_KEY_HEX}  ` },
  ]);
  if (!valid.ok) {
    assert.fail("有効な ClearKey 行の解釈に失敗した");
  }
  assert.isTrue(valid.ok);
  assert.deepEqual(valid.clearKeys, {
    [LOCMAF_CLEARKEY_KEY_ID_UUID.replaceAll("-", "")]: LOCMAF_CLEARKEY_KEY_HEX,
  });
  assert.deepEqual(resolveSubscriberClearKeys([]), { ok: true, clearKeys: {} });
  assert.deepEqual(resolveSubscriberClearKeys([EMPTY_CLEAR_KEY_ENTRY]), {
    ok: true,
    clearKeys: {},
  });

  // 鍵の値そのもの (content key) はエラーメッセージに含めない
  const invalidKey = "not-a-valid-content-key-value";
  const invalid = resolveSubscriberClearKeys([
    { kid: LOCMAF_CLEARKEY_KEY_ID_UUID, key: invalidKey },
  ]);
  assert.isFalse(invalid.ok);
  if (!invalid.ok) {
    assert.match(invalid.message, /invalid ClearKey key on row 1/);
    assert.notInclude(invalid.message, invalidKey);
  }

  // KID だけ、または鍵だけの行も開始前の誤りにする
  const missingKey = resolveSubscriberClearKeys([{ kid: LOCMAF_CLEARKEY_KEY_ID_UUID, key: "" }]);
  assert.isFalse(missingKey.ok);
  if (!missingKey.ok) {
    assert.match(missingKey.message, /invalid ClearKey key on row 1/);
  }
  const missingKeyId = resolveSubscriberClearKeys([{ kid: "", key: LOCMAF_CLEARKEY_KEY_HEX }]);
  assert.isFalse(missingKeyId.ok);
  if (!missingKeyId.ok) {
    assert.match(missingKeyId.message, /invalid ClearKey key ID on row 1/);
    assert.notInclude(missingKeyId.message, LOCMAF_CLEARKEY_KEY_HEX);
  }
});

test("resolveStartClearKeys: 入力形式が不正なら開始前に status と statusMessage にエラーを出す", () => {
  resetTestEnvironment();
  const instance = createSubscriberInstance("invalid-clear-keys");
  const invalidKey = "not-a-valid-content-key-value";
  clearKeyEntries.value = [{ kid: LOCMAF_CLEARKEY_KEY_ID_UUID, key: invalidKey }];
  instance.status.value = "disconnected";
  instance.statusMessage.value = "Ready to subscribe";

  try {
    const clearKeys = resolveStartClearKeys(instance);

    assert.isNull(clearKeys);
    assert.equal(instance.status.value, "error");
    assert.match(instance.statusMessage.value, /^Failed: invalid ClearKey key on row 1/);
    // 鍵の値を画面の status に含めない
    assert.notInclude(instance.statusMessage.value, invalidKey);
    // 開始前の検証なので接続設定は有効のままで、接続の状態も作らない
    assert.isFalse(instance.isStarting.value);
    assert.isNull(instance.session.value);
  } finally {
    clearKeyEntries.value = [EMPTY_CLEAR_KEY_ENTRY];
  }
});

// 非同期の CENC 復号でも Object の順序を守り、世代の切り替えで古い Object を復号しない
test("SubscriberVideoDecodeQueue: 非同期の decode を待って順に実行し、reset 後は古い Object を復号しない", async () => {
  const chain = { current: Promise.resolve() };
  const queue = new SubscriberVideoDecodeQueue(chain);
  const order: bigint[] = [];
  let releaseFirst = (): void => {};
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  queue.append([{ object: makeVideoObject(0n), receivedAtMs: 0 }], async (received) => {
    await gate;
    order.push(received.object.objectId);
  });
  queue.append([{ object: makeVideoObject(1n), receivedAtMs: 0 }], async (received) => {
    order.push(received.object.objectId);
  });
  await Promise.resolve();
  assert.deepEqual(order, []);
  releaseFirst();
  await chain.current;
  assert.deepEqual(order, [0n, 1n]);

  // reset を挟んだ回の Object は実行しない
  queue.append([{ object: makeVideoObject(2n), receivedAtMs: 0 }], async (received) => {
    order.push(received.object.objectId);
  });
  const pendingAfterReset = chain.current;
  queue.reset();
  await pendingAfterReset;
  assert.deepEqual(order, [0n, 1n]);
});

// ============================================================================
// Catalog からの event timeline トラックの解決
// ============================================================================

// devtools は audio / video 以外のデータを流す例として、packaging が eventtimeline の
// トラックを購読する (draft-ietf-moq-msf-02 §5.2.4)。event timeline を広告しない
// publisher では購読しない
test("resolveEventTimelineTrack: eventtimeline のトラックを返す", () => {
  const catalog = createCatalog([
    makeCatalogTrack(),
    makeCatalogTrack({
      name: "events",
      packaging: "eventtimeline",
      role: "eventtimeline",
      eventType: "com.example.chat",
      mimeType: "application/json",
      depends: ["video"],
    }),
  ]);

  const eventTrack = resolveEventTimelineTrack(catalog);
  assert.equal(eventTrack?.name, "events");
  assert.equal(eventTrack?.eventType, "com.example.chat");
});

test("resolveEventTimelineTrack: eventtimeline のトラックが無ければ undefined を返す", () => {
  const catalog = createCatalog([makeCatalogTrack()]);

  assert.equal(resolveEventTimelineTrack(catalog), undefined);
});

test("resolveEventTimelineTrack: 最初の eventtimeline のトラックだけを返す", () => {
  const catalog = createCatalog([
    // §5.2.15: depends の String はちょうど 1 つの他 track の Track Name を指す必要がある
    makeCatalogTrack(),
    makeCatalogTrack({
      name: "events-1",
      packaging: "eventtimeline",
      role: "eventtimeline",
      eventType: "com.example.first",
      mimeType: "application/json",
      depends: ["video"],
    }),
    makeCatalogTrack({
      name: "events-2",
      packaging: "eventtimeline",
      role: "eventtimeline",
      eventType: "com.example.second",
      mimeType: "application/json",
      depends: ["video"],
    }),
  ]);

  assert.equal(resolveEventTimelineTrack(catalog)?.name, "events-1");
});

test("closeSubscriberResources: 音声デコーダを閉じ、音声トラックの購読を解除する", () => {
  resetTestEnvironment();
  const instance = createSubscriberInstance("close-resources-audio-1");
  const calls: FakeCallLog = [];
  instance.decoder.value = new RecordingDecoderWrapper({ label: "decoder.close", calls });
  instance.session.value = new FakeSession({ label: "session.close", calls });
  instance.catalogSubscriber.value = new FakeSubscriber({ label: "catalog.unsubscribe", calls });
  const audioSubscriber = new FakeSubscriber({ label: "audio.unsubscribe", calls });
  instance.audioSubscriber.value = audioSubscriber;
  instance.audioDecoder.value = new RecordingAudioDecoderWrapper({
    label: "audioDecoder.close",
    calls,
  });
  instance.audioDecoderConfigured.value = true;
  const eventSubscriber = new FakeSubscriber({ label: "event.unsubscribe", calls });
  instance.eventSubscriber.value = eventSubscriber;
  instance.tracksSubscription.value = new FakeTracksSubscription({
    label: "tracks.unsubscribe",
    calls,
  });
  const publishedSubscriber = new FakeSubscriber({
    label: "published.unsubscribe",
    calls,
  });
  instance.publishedSubscriptions.value = [
    {
      trackName: "other",
      namespaceSuffix: [],
      subscriber: publishedSubscriber,
      callbacks: { object: () => {} },
      duplicate: false,
    },
  ];

  closeSubscriberResources(instance, null);

  assert.equal(audioSubscriber.state, "closed");
  assert.equal(instance.audioSubscriber.value, null);
  assert.equal(instance.audioDecoder.value, null);
  assert.equal(instance.audioDecoderConfigured.value, false);
  assert.equal(eventSubscriber.state, "closed");
  assert.equal(instance.eventSubscriber.value, null);
  // decoder → audioDecoder → catalog → audio → event → SUBSCRIBE_TRACKS →
  // 確立した PUBLISH 購読 → session の順で送出されること (制御メッセージを
  // session.close 任せにしない)
  assert.deepEqual(calls, [
    "decoder.close",
    "audioDecoder.close",
    "catalog.unsubscribe",
    "audio.unsubscribe",
    "event.unsubscribe",
    "tracks.unsubscribe",
    "published.unsubscribe",
    "session.close",
  ]);
  assert.equal(instance.tracksSubscription.value, null);
  assert.equal(instance.publishedSubscriptions.value.length, 0);
});

test("closeSubscriberResources: 音声の後始末を二重に呼んでも例外にならない", () => {
  resetTestEnvironment();
  const instance = createSubscriberInstance("close-resources-audio-2");
  const calls: FakeCallLog = [];
  instance.audioSubscriber.value = new FakeSubscriber({ label: "audio.unsubscribe", calls });

  closeSubscriberResources(instance, null);
  closeSubscriberResources(instance, null);

  assert.deepEqual(calls, ["audio.unsubscribe"]);
  assert.equal(instance.audioSubscriber.value, null);
});

test("resetSubscriberState: 音声の signal を初期化し再生を無効にする", () => {
  resetTestEnvironment();
  const instance = createSubscriberInstance("reset-state-audio-1");
  instance.audioSubscriber.value = new FakeSubscriber();
  instance.audioDecoder.value = new AudioDecoderWrapper(false, {
    output: () => {},
    error: () => {},
  });
  instance.audioDecoderConfigured.value = true;
  instance.audioLastLevel.value = { level: 14, voiceActivity: true };
  instance.audioPlaybackEnabled.value = true;
  instance.audioPeakDbfsLeft.value = -6;
  instance.audioRmsDbfsLeft.value = -9;
  instance.audioPeakDbfsRight.value = -7;
  instance.audioRmsDbfsRight.value = -10;
  instance.audioWaveformLeft.value = new Float32Array([1, 2, 3]);
  instance.audioWaveformRight.value = new Float32Array([4, 5, 6]);
  instance.eventSubscriber.value = new FakeSubscriber();
  instance.eventObjectsReceived.value = 3;
  instance.eventMessages.value = [{ T: 1000, data: { text: "hello" } }];
  // SUBSCRIBE_TRACKS の状態も初期化する (設定そのものは据え置く)
  instance.tracksSubscription.value = new FakeTracksSubscription();
  instance.publishedSubscriptions.value = [
    {
      trackName: "other",
      namespaceSuffix: [],
      subscriber: new FakeSubscriber(),
      callbacks: { object: () => {} },
      duplicate: false,
    },
  ];
  instance.publishedObjectsReceived.value = 12;

  resetSubscriberState(instance, {
    video: { current: Promise.resolve() },
    audio: { current: Promise.resolve() },
  });

  assert.equal(instance.audioSubscriber.value, null);
  assert.equal(instance.audioDecoder.value, null);
  assert.equal(instance.audioDecoderConfigured.value, false);
  assert.equal(instance.audioLastLevel.value, null);
  assert.equal(instance.audioPlaybackEnabled.value, false);
  assert.equal(instance.audioPeakDbfsLeft.value, null);
  assert.equal(instance.audioRmsDbfsLeft.value, null);
  assert.equal(instance.audioPeakDbfsRight.value, null);
  assert.equal(instance.audioRmsDbfsRight.value, null);
  assert.equal(instance.audioWaveformLeft.value, null);
  assert.equal(instance.audioWaveformRight.value, null);
  // event timeline の購読とメッセージも初期化する
  assert.equal(instance.eventSubscriber.value, null);
  assert.equal(instance.eventObjectsReceived.value, 0);
  assert.deepEqual(instance.eventMessages.value, []);
  // SUBSCRIBE_TRACKS の購読・確立した PUBLISH 購読・受信の累計も初期化する
  assert.equal(instance.tracksSubscription.value, null);
  assert.deepEqual(instance.publishedSubscriptions.value, []);
  assert.equal(instance.publishedObjectsReceived.value, 0);
  // 設定は初期化しない (次の購読でも同じ設定を使う)
  assert.isTrue(instance.subscribeTracksEnabled.value);
});

// 停止後に前のセッションの音声 object 処理が残ると、signal を書き戻したり
// 閉じた decoder を再生成したりするため、チェーンも巻き戻す
test("resetSubscriberState: 音声 object の処理チェーンを巻き戻す", () => {
  resetTestEnvironment();
  const instance = createSubscriberInstance("reset-state-audio-2");
  const chainRef = { current: Promise.resolve() };
  const audioChainRef = { current: Promise.resolve().then(() => {}) };
  const previousAudioChain = audioChainRef.current;

  resetSubscriberState(instance, { video: chainRef, audio: audioChainRef });

  assert.notStrictEqual(audioChainRef.current, previousAudioChain);
});

// 音声の再生を止めたとき (stopAudioPlayback) に共有の時間軸から音声の状態を消すことは、
// ここでは固定できない。stopAudioPlayback は useSubscriber の中の閉じた関数であり、
// AudioContext を作るため、ブラウザ API を持たないこのテスト環境からは呼べない (実物の
// 代わりになるものを置くこともできない)。時間軸側の規則は src/playout/timeline.test.ts の
// resetStream のテストが、再生の遅れの下限の適用は src/createMediaSubscriber.test.ts の
// 「音声を観測していなくても再生の遅れが下限を下回らない」が固定する

// ============================================================================
// logPublishDoneEnd
// ============================================================================

/**
 * draft-ietf-moq-transport-23 §9.9 (PUBLISH_DONE) / §12.4 (Publish Done Codes):
 * 終了の記録はエラー status かどうかでレベルを分ける。判定は表示
 * (applySubscribedStatus) と同じ resolveTrackEndState を使い、判定源を増やさない。
 */
test("logPublishDoneEnd: 正常な終わりは info、エラー status は error で理由を記録する", () => {
  __resetLogStateForTest();
  logPublishDoneEnd("sub-1", "video stream ended", {
    statusCode: PublishDoneStatusCode.TRACK_ENDED,
    streamCount: 0n,
    reasonPhrase: "",
  });
  logPublishDoneEnd("sub-1", "video stream ended", {
    statusCode: PublishDoneStatusCode.MALFORMED_TRACK,
    streamCount: 0n,
    reasonPhrase: "bad track",
  });

  const entries = getLogBuffer();
  assert.equal(entries.length, 2);
  assert.equal(entries[0]?.level, "info");
  assert.equal(entries[0]?.message, "[sub-1] video stream ended");
  assert.deepEqual(entries[0]?.data, { statusCode: "TRACK_ENDED (0x2)", reasonPhrase: "" });
  assert.equal(entries[1]?.level, "error");
  assert.deepEqual(entries[1]?.data, {
    statusCode: "MALFORMED_TRACK (0x12)",
    reasonPhrase: "bad track",
  });
});

// ============================================================================
// トラックの終了 (PUBLISH_DONE)
// ============================================================================

/**
 * draft-ietf-moq-transport-23 §9.9 (PUBLISH_DONE) / §12.4 (Publish Done Codes):
 * 終了の理由 (Status Code と Reason Phrase) をトラックごとの状態にする。
 */
test("resolveTrackEndState: Status Code と Reason Phrase を終了状態にする", () => {
  assert.deepEqual(
    resolveTrackEndState({
      statusCode: PublishDoneStatusCode.TRACK_ENDED,
      streamCount: 0n,
      reasonPhrase: "bye",
    }),
    { isError: false, statusLabel: "TRACK_ENDED (0x2)", reasonPhrase: "bye" },
  );
  assert.deepEqual(
    resolveTrackEndState({
      statusCode: PublishDoneStatusCode.MALFORMED_TRACK,
      streamCount: 0n,
      reasonPhrase: "",
    }),
    { isError: true, statusLabel: "MALFORMED_TRACK (0x12)", reasonPhrase: "" },
  );
});

/**
 * 完了条件: トラック 1 本の終了で、他のトラックの状態は変わらない。
 * draft-ietf-moq-transport-23 §3.1 / §9.9: PUBLISH_DONE はトラック単位の購読の終了であり、
 * 他のトラックの購読とセッションは維持する。
 */
test("applyTrackEnd: 終わったトラックだけを終了にし、他のトラックの状態は変えない", () => {
  const instance = createSubscriberInstance("track-end-1");
  assert.isNull(instance.videoTrackEnd.value);
  assert.isNull(instance.audioTrackEnd.value);

  applyTrackEnd(instance, "video", {
    statusCode: PublishDoneStatusCode.TRACK_ENDED,
    streamCount: 0n,
    reasonPhrase: "",
  });

  assert.deepEqual(instance.videoTrackEnd.value, {
    isError: false,
    statusLabel: "TRACK_ENDED (0x2)",
    reasonPhrase: "",
  });
  // 映像が終わっても、音声は生きている扱いのままにする
  assert.isNull(instance.audioTrackEnd.value);

  applyTrackEnd(instance, "audio", {
    statusCode: PublishDoneStatusCode.MALFORMED_TRACK,
    streamCount: 0n,
    reasonPhrase: "bad track",
  });

  assert.deepEqual(instance.audioTrackEnd.value, {
    isError: true,
    statusLabel: "MALFORMED_TRACK (0x12)",
    reasonPhrase: "bad track",
  });
  // 後から終わったトラックが、先に終わったトラックの状態を書き換えない
  assert.deepEqual(instance.videoTrackEnd.value, {
    isError: false,
    statusLabel: "TRACK_ENDED (0x2)",
    reasonPhrase: "",
  });
});

test("formatTrackEndText: 終了したトラックと理由を並べる", () => {
  // 終わったトラックが無ければ文言に足さない
  assert.equal(formatTrackEndText(null, null), "");
  assert.equal(
    formatTrackEndText(null, {
      isError: false,
      statusLabel: "TRACK_ENDED (0x2)",
      reasonPhrase: "",
    }),
    "video ended: TRACK_ENDED (0x2)",
  );
  assert.equal(
    formatTrackEndText(
      { isError: true, statusLabel: "MALFORMED_TRACK (0x12)", reasonPhrase: "bad track" },
      { isError: false, statusLabel: "TRACK_ENDED (0x2)", reasonPhrase: "" },
    ),
    "audio ended with error: MALFORMED_TRACK (0x12): bad track, video ended: TRACK_ENDED (0x2)",
  );
});

/**
 * 完了条件: 終わったトラックの状態が表示され、購読とセッションは維持される。
 * status は connected のままとし (購読は生きている)、文言で終了したトラックと理由を示す。
 * 後始末をしないため、最後のフレームと再生はそのまま残る。
 */
test("refreshTrackEndStatus: 購読を維持したまま、終了したトラックと理由を表示する", () => {
  resetTestEnvironment();
  const instance = createSubscriberInstance("track-end-2");
  instance.session.value = new FakeSession();
  instance.status.value = "connected";
  instance.statusMessage.value = "Subscribed";

  applyTrackEnd(instance, "video", {
    statusCode: PublishDoneStatusCode.TRACK_ENDED,
    streamCount: 0n,
    reasonPhrase: "",
  });
  refreshTrackEndStatus(instance);

  assert.equal(instance.status.value, "connected");
  assert.equal(instance.statusMessage.value, "video ended: TRACK_ENDED (0x2)");
  // 後始末をしていない (session が残る)
  assert.isNotNull(instance.session.value);
});

test("refreshTrackEndStatus: エラーを示す Status Code で終わったトラックがあれば error の表示にする", () => {
  resetTestEnvironment();
  const instance = createSubscriberInstance("track-end-3");
  instance.session.value = new FakeSession();
  instance.status.value = "connected";

  applyTrackEnd(instance, "audio", {
    statusCode: PublishDoneStatusCode.INTERNAL_ERROR,
    streamCount: 0n,
    reasonPhrase: "internal",
  });
  refreshTrackEndStatus(instance);

  assert.equal(instance.status.value, "error");
  assert.equal(
    instance.statusMessage.value,
    "audio ended with error: INTERNAL_ERROR (0x0): internal",
  );
});

test("refreshTrackEndStatus: 停止中と後始末の後では表示を上書きしない", () => {
  resetTestEnvironment();
  const instance = createSubscriberInstance("track-end-4");
  instance.session.value = new FakeSession();
  instance.status.value = "connected";
  instance.statusMessage.value = "Subscribed";

  // 停止処理中 (stopSubscribing 進行中) は上書きしない
  instance.isStopping.value = true;
  applyTrackEnd(instance, "video", {
    statusCode: PublishDoneStatusCode.TRACK_ENDED,
    streamCount: 0n,
    reasonPhrase: "",
  });
  refreshTrackEndStatus(instance);
  assert.equal(instance.statusMessage.value, "Subscribed");
  assert.isFalse(canApplyStatusUpdate(instance));

  // 後始末を通った後 (session が null) も上書きしない
  instance.isStopping.value = false;
  instance.session.value = null;
  refreshTrackEndStatus(instance);
  assert.equal(instance.statusMessage.value, "Subscribed");
  assert.isFalse(canApplyStatusUpdate(instance));

  // 表示を戻せる状態では上書きする
  instance.session.value = new FakeSession();
  assert.isTrue(canApplyStatusUpdate(instance));
  refreshTrackEndStatus(instance);
  assert.equal(instance.statusMessage.value, "video ended: TRACK_ENDED (0x2)");
});

/**
 * 完了条件: 購読の確立とトラックの終了が前後しても、終了の表示が消えない。
 * 確立時の文言を「Subscribed」に固定すると、先に終わったトラックの表示を上書きしてしまう。
 */
test("subscribedStatusMessage: 終了したトラックがあれば理由も足す", () => {
  const instance = createSubscriberInstance("track-end-6");
  assert.equal(subscribedStatusMessage(instance), "Subscribed");

  applyTrackEnd(instance, "video", {
    statusCode: PublishDoneStatusCode.TRACK_ENDED,
    streamCount: 0n,
    reasonPhrase: "bye",
  });

  assert.equal(subscribedStatusMessage(instance), "video ended: TRACK_ENDED (0x2): bye");
});

/**
 * 完了条件: 購読中のトラックが PUBLISH_DONE で正常に終わっても、他のトラックの購読と subscriber
 * のセッションが維持される。
 * draft-ietf-moq-transport-23 §9.9 (PUBLISH_DONE) の終了はトラック単位であり、セッションは
 * 明示的に閉じるまで維持する (§6.6 Termination)。後始末をすると、無関係な購読とセッションまで
 * 道連れになり、relay の切り分けで誤った結論を導く。
 */
test("handleTrackEnd: 映像の終了でセッションも他のトラックの購読も後始末しない", () => {
  resetTestEnvironment();
  const instance = createSubscriberInstance("track-end-7");
  const session = new FakeSession();
  const subscriber = new FakeSubscriber();
  const catalogSubscriber = new FakeSubscriber();
  const audioSubscriber = new FakeSubscriber();
  instance.session.value = session;
  instance.subscriber.value = subscriber;
  instance.catalogSubscriber.value = catalogSubscriber;
  instance.audioSubscriber.value = audioSubscriber;
  instance.status.value = "connected";
  instance.statusMessage.value = "Subscribed";

  // 映像は relay の cache に追いつく途中、音声は購読の時点で Object が無く追いつき済み
  const gates = { video: new CatchUpGate(), audio: new CatchUpGate() };
  gates.video.setBoundary({ group: 5n, object: 0n });
  gates.audio.setBoundary(null);
  instance.catchUpPending.value = true;

  __resetLogStateForTest();
  const handled = handleTrackEnd(
    instance,
    "video",
    { statusCode: PublishDoneStatusCode.TRACK_ENDED, streamCount: 0n, reasonPhrase: "" },
    gates,
    () => true,
  );

  assert.isTrue(handled);
  // セッションと他のトラックの購読は維持する (後始末をしない)
  assert.equal(instance.session.value, session);
  assert.equal(instance.subscriber.value, subscriber);
  assert.equal(instance.catalogSubscriber.value, catalogSubscriber);
  assert.equal(instance.audioSubscriber.value, audioSubscriber);
  assert.isFalse(instance.isStopping.value);
  // 終わったトラックだけが「終了」になり、表示に理由が出る
  assert.equal(instance.videoTrackEnd.value?.statusLabel, "TRACK_ENDED (0x2)");
  assert.isNull(instance.audioTrackEnd.value);
  assert.equal(instance.status.value, "connected");
  assert.equal(instance.statusMessage.value, "video ended: TRACK_ENDED (0x2)");
  // 終わったトラックには境界を越える Object が来ないため、追いつきの表示を残さない
  assert.isTrue(gates.video.catchUpCompleted);
  assert.isFalse(instance.catchUpPending.value);
  // Debug パネルにも理由を残す
  const [entry] = getLogBuffer();
  assert.equal(entry?.level, "info");
  assert.equal(entry?.message, "[track-end-7] video stream ended");
  assert.deepEqual(entry?.data, { statusCode: "TRACK_ENDED (0x2)", reasonPhrase: "" });
});

test("handleTrackEnd: 停止した購読の終了では何もしない", () => {
  resetTestEnvironment();
  const instance = createSubscriberInstance("track-end-8");
  instance.session.value = new FakeSession();
  instance.status.value = "connected";
  instance.statusMessage.value = "Subscribed";
  const gates = { video: new CatchUpGate(), audio: new CatchUpGate() };
  gates.video.setBoundary({ group: 5n, object: 0n });

  // 停止した購読のコールバックは、次の購読の signal に触らない
  __resetLogStateForTest();
  const handled = handleTrackEnd(
    instance,
    "video",
    { statusCode: PublishDoneStatusCode.TRACK_ENDED, streamCount: 0n, reasonPhrase: "" },
    gates,
    () => false,
  );

  assert.isFalse(handled);
  assert.isNull(instance.videoTrackEnd.value);
  assert.equal(instance.statusMessage.value, "Subscribed");
  // 停止した購読に遅れて届いた終了も Debug パネルのイベントとしては残す
  const [entry] = getLogBuffer();
  assert.equal(entry?.message, "[track-end-8] video stream ended");
  // 次の購読の追いつきの境界も触らない
  assert.isFalse(gates.video.catchUpCompleted);
});

test("handleTrackEnd: 両方のトラックが終わったら両方の理由を表示する", () => {
  resetTestEnvironment();
  const instance = createSubscriberInstance("track-end-9");
  instance.session.value = new FakeSession();
  const gates = { video: new CatchUpGate(), audio: new CatchUpGate() };
  gates.video.setBoundary(null);
  gates.audio.setBoundary(null);

  __resetLogStateForTest();
  handleTrackEnd(
    instance,
    "video",
    { statusCode: PublishDoneStatusCode.TRACK_ENDED, streamCount: 0n, reasonPhrase: "" },
    gates,
    () => true,
  );
  handleTrackEnd(
    instance,
    "audio",
    {
      statusCode: PublishDoneStatusCode.MALFORMED_TRACK,
      streamCount: 0n,
      reasonPhrase: "bad track",
    },
    gates,
    () => true,
  );

  assert.equal(
    instance.statusMessage.value,
    "audio ended with error: MALFORMED_TRACK (0x12): bad track, video ended: TRACK_ENDED (0x2)",
  );
  // エラーを示す Status Code のトラックがあるため、パネルもエラーの表示にする
  assert.equal(instance.status.value, "error");
});

test("applyTrackEnd: 同じトラックを 2 回終わらせたら後の状態にする", () => {
  const instance = createSubscriberInstance("track-end-10");

  applyTrackEnd(instance, "video", {
    statusCode: PublishDoneStatusCode.TRACK_ENDED,
    streamCount: 0n,
    reasonPhrase: "",
  });
  applyTrackEnd(instance, "video", {
    statusCode: PublishDoneStatusCode.INTERNAL_ERROR,
    streamCount: 0n,
    reasonPhrase: "internal",
  });

  assert.deepEqual(instance.videoTrackEnd.value, {
    isError: true,
    statusLabel: "INTERNAL_ERROR (0x0)",
    reasonPhrase: "internal",
  });
});

/**
 * 完了条件: 購読の確立とトラックの終了が前後しても、終了の表示が消えない。
 * 確立時に status を connected に固定すると、先にエラーで終わったトラックの表示を消してしまう。
 */
test("applySubscribedStatus: エラーで終わったトラックがあれば error の表示を保つ", () => {
  resetTestEnvironment();
  const instance = createSubscriberInstance("track-end-11");
  instance.session.value = new FakeSession();

  applyTrackEnd(instance, "audio", {
    statusCode: PublishDoneStatusCode.EXCESSIVE_LOAD,
    streamCount: 0n,
    reasonPhrase: "loaded",
  });
  applySubscribedStatus(instance);

  assert.equal(instance.status.value, "error");
  assert.equal(
    instance.statusMessage.value,
    "audio ended with error: EXCESSIVE_LOAD (0x9): loaded",
  );
});

/**
 * 完了条件: 終わったトラックで「Catching up」が残らない。
 * SUBSCRIBE_OK と PUBLISH_DONE が同じチャンクで届くと、終了の後に境界が設定される
 * (src/session/bidi.ts)。終了の時点で畳むだけでは足りないため、表示の判定でも終わった
 * トラックを完了として扱う。
 */
test("applyCatchUpPending: 終了したトラックは境界が後から来ても追いつき中にしない", () => {
  const instance = createSubscriberInstance("track-end-12");
  const gates = { video: new CatchUpGate(), audio: new CatchUpGate() };
  gates.audio.setBoundary(null);
  // 追いつき中から始め、終了を考慮しない実装でも通らないようにする
  instance.catchUpPending.value = true;
  applyTrackEnd(instance, "video", {
    statusCode: PublishDoneStatusCode.TRACK_ENDED,
    streamCount: 0n,
    reasonPhrase: "",
  });

  // 終了の後に映像の境界が設定される (購読の確立の継続で setBoundary が走る)
  gates.video.setBoundary({ group: 5n, object: 0n });
  applyCatchUpPending(instance, gates);

  assert.isFalse(gates.video.catchUpCompleted);
  assert.isFalse(instance.catchUpPending.value);
});

/**
 * 映像だけの購読 (catalog に音声が無い) では音声の境界を設定しない。境界の無いトラックは
 * 完了として扱う (CatchUpGate.reset) ため、購読しないトラックが「Catching up」を残さない。
 */
test("applyCatchUpPending: 境界を設定しないトラックは追いつき中にしない", () => {
  const instance = createSubscriberInstance("track-end-15");
  const gates = { video: new CatchUpGate(), audio: new CatchUpGate() };
  gates.video.setBoundary({ group: 5n, object: 0n });

  // 映像が境界を越えて追いつく
  gates.video.evaluate({ group: 6n, object: 0n });
  applyCatchUpPending(instance, gates);

  assert.isTrue(gates.video.catchUpCompleted);
  assert.isFalse(instance.catchUpPending.value);
});

test("applyCatchUpPending: 生きているトラックが追いつき中なら追いつき中にする", () => {
  const instance = createSubscriberInstance("track-end-13");
  const gates = { video: new CatchUpGate(), audio: new CatchUpGate() };
  // 音声の境界を越えた後に映像の境界を設定する (映像だけが追いつき中)
  gates.audio.setBoundary({ group: 5n, object: 0n });
  gates.audio.evaluate({ group: 6n, object: 0n });
  gates.video.setBoundary({ group: 5n, object: 0n });

  applyCatchUpPending(instance, gates);

  assert.isTrue(gates.audio.catchUpCompleted);
  assert.isFalse(gates.video.catchUpCompleted);
  assert.isTrue(instance.catchUpPending.value);
});

test("handleTrackEnd: 停止処理中は表示を変えず、終了状態とログを残す", () => {
  resetTestEnvironment();
  const instance = createSubscriberInstance("track-end-14");
  instance.session.value = new FakeSession();
  instance.status.value = "connected";
  instance.statusMessage.value = "Subscribed";
  instance.isStopping.value = true;
  const gates = { video: new CatchUpGate(), audio: new CatchUpGate() };
  gates.video.setBoundary(null);
  __resetLogStateForTest();

  const handled = handleTrackEnd(
    instance,
    "video",
    { statusCode: PublishDoneStatusCode.TRACK_ENDED, streamCount: 0n, reasonPhrase: "" },
    gates,
    () => true,
  );

  assert.isTrue(handled);
  // 表示は stopSubscribing 側の責務のため、終了では上書きしない
  assert.equal(instance.statusMessage.value, "Subscribed");
  // 状態とログは残す
  assert.equal(instance.videoTrackEnd.value?.statusLabel, "TRACK_ENDED (0x2)");
  assert.equal(getLogBuffer()[0]?.message, "[track-end-14] video stream ended");
});

// ============================================================================
// SUBSCRIBE_TRACKS の送信と PUBLISH の受理
// draft-ietf-moq-transport-23 §3.6 / §9.17 / §9.8
// ============================================================================

test("shouldSendSubscribeTracks: 既定は送り、停止中とチェックを外したときは送らない", () => {
  const instance = createSubscriberInstance("tracks-send-1");
  // 既定は送る
  assert.isTrue(shouldSendSubscribeTracks(instance));
  // チェックを外すと送らない
  instance.subscribeTracksEnabled.value = false;
  assert.isFalse(shouldSendSubscribeTracks(instance));
  // 設定が戻っても停止中は送らない
  instance.subscribeTracksEnabled.value = true;
  instance.isStopping.value = true;
  assert.isFalse(shouldSendSubscribeTracks(instance));
});

test("shouldSendSubscribeTracks: 開始処理中 (isStarting) でも送る", () => {
  const instance = createSubscriberInstance("tracks-send-2");
  // 開始処理中は isSubscribing (subscribed || starting) が true になるが、送信は必要
  instance.isStarting.value = true;
  assert.isTrue(shouldSendSubscribeTracks(instance));
});

test("subscribedTrackNamesForTracksSubscription: catalog 自身と映像・音声・eventtimeline を集める", () => {
  const catalog = createCatalog([
    makeCatalogTrack(),
    makeCatalogTrack({ name: "audio", role: "audio" }),
    makeCatalogTrack({
      name: "events",
      packaging: "eventtimeline",
      role: "eventtimeline",
      eventType: "com.example.chat",
      mimeType: "application/json",
      depends: ["video"],
    }),
  ]);
  const tracks = resolveCatalogMediaTracks(catalog);
  const names = subscribedTrackNamesForTracksSubscription(tracks, catalog);
  // catalog 自身も CATALOG_TRACK_NAME で SUBSCRIBE するため含める
  assert.deepEqual(names, [
    { name: "catalog", kind: "other" },
    { name: "video", kind: "video" },
    { name: "audio", kind: "audio" },
    { name: "events", kind: "other" },
  ]);
});

test("subscribedTrackNamesForTracksSubscription: 映像が無い catalog では映像を含めない", () => {
  const catalog = createCatalog([makeCatalogTrack({ name: "audio", role: "audio" })]);
  const tracks = resolveCatalogMediaTracks(catalog);
  const names = subscribedTrackNamesForTracksSubscription(tracks, catalog);
  assert.deepEqual(names, [
    { name: "catalog", kind: "other" },
    { name: "audio", kind: "audio" },
  ]);
});

test("createTracksSubscriptionCallbacks: 購読済みの Track は Object を捨てる", async () => {
  const instance = createSubscriberInstance("tracks-callbacks-1");
  const signal = new AbortController().signal;
  const callbacks = createTracksSubscriptionCallbacks(
    instance,
    signal,
    ["live"],
    [
      { name: "catalog", kind: "other" },
      { name: "video", kind: "video" },
    ],
  );

  // catalog 自身と一致する PUBLISH は Object を捨てる
  const catalogCallbacks = await callbacks.onPublish?.([], "catalog");
  assert.isDefined(catalogCallbacks);
  catalogCallbacks?.object?.({
    groupId: 0n,
    objectId: 0n,
    status: 0,
    payload: new Uint8Array(0),
  });
  assert.equal(instance.publishedObjectsReceived.value, 0);

  // prefix 直下の映像と一致する PUBLISH も捨てる
  const videoCallbacks = await callbacks.onPublish?.([], "video");
  videoCallbacks?.object?.({
    groupId: 0n,
    objectId: 0n,
    status: 0,
    payload: new Uint8Array(0),
  });
  assert.equal(instance.publishedObjectsReceived.value, 0);
});

test("createTracksSubscriptionCallbacks: namespace suffix が付く PUBLISH は別 Track として受理する", async () => {
  const instance = createSubscriberInstance("tracks-callbacks-2");
  const signal = new AbortController().signal;
  const callbacks = createTracksSubscriptionCallbacks(
    instance,
    signal,
    ["live"],
    [
      { name: "catalog", kind: "other" },
      { name: "video", kind: "video" },
    ],
  );

  // prefix ["live"] + suffix ["camera1"] + "video" は catalog の "video" とは別 Track
  const otherCallbacks = await callbacks.onPublish?.(["camera1"], "video");
  assert.isDefined(otherCallbacks);
  otherCallbacks?.object?.({
    groupId: 0n,
    objectId: 0n,
    status: 0,
    payload: new Uint8Array(0),
  });
  assert.equal(instance.publishedObjectsReceived.value, 1);
});

test("createTracksSubscriptionCallbacks: 停止後に PUBLISH が来たら Object を受け取らない", async () => {
  const instance = createSubscriberInstance("tracks-callbacks-6");
  const controller = new AbortController();
  const callbacks = createTracksSubscriptionCallbacks(
    instance,
    controller.signal,
    ["live"],
    [{ name: "catalog", kind: "other" }],
  );
  controller.abort();
  // abort 後の onPublish は、Object を受け取らないコールバックを返す
  const published = await callbacks.onPublish?.([], "other");
  assert.exists(published);
  published?.object?.({
    groupId: 0n,
    objectId: 0n,
    status: 0,
    payload: new Uint8Array(0),
  });
  assert.equal(instance.publishedObjectsReceived.value, 0);
});

test("createTracksSubscriptionCallbacks: 区切り文字で連結すると同じになる別 Track を取り違えない", async () => {
  const instance = createSubscriberInstance("tracks-callbacks-7");
  const signal = new AbortController().signal;
  // prefix ["live"] で "camera1/video" を購読している
  const callbacks = createTracksSubscriptionCallbacks(
    instance,
    signal,
    ["live"],
    [{ name: "camera1/video", kind: "other" }],
  );

  // suffix ["camera1"] + "video" は "/" 連結では "live/camera1/video" になり同じ文字列だが、
  // フィールド境界が違う別 Track である。取り違えて捨てない
  const published = await callbacks.onPublish?.(["camera1"], "video");
  published?.object?.({
    groupId: 0n,
    objectId: 0n,
    status: 0,
    payload: new Uint8Array(0),
  });
  assert.equal(instance.publishedObjectsReceived.value, 1);
});

test("createTracksSubscriptionCallbacks: 停止後は Object を数えない", async () => {
  const instance = createSubscriberInstance("tracks-callbacks-3");
  const controller = new AbortController();
  const callbacks = createTracksSubscriptionCallbacks(
    instance,
    controller.signal,
    ["live"],
    [{ name: "catalog", kind: "other" }],
  );
  const otherCallbacks = await callbacks.onPublish?.([], "other");
  controller.abort();
  otherCallbacks?.object?.({
    groupId: 0n,
    objectId: 0n,
    status: 0,
    payload: new Uint8Array(0),
  });
  assert.equal(instance.publishedObjectsReceived.value, 0);
});

test("createTracksSubscriptionCallbacks: onPublishEstablished が購読を記録する", () => {
  const instance = createSubscriberInstance("tracks-callbacks-4");
  const signal = new AbortController().signal;
  const callbacks = createTracksSubscriptionCallbacks(
    instance,
    signal,
    ["live"],
    [{ name: "catalog", kind: "other" }],
  );
  const subscriber = new FakeSubscriber();
  callbacks.onPublishEstablished?.([], "other", subscriber, {
    object: () => {},
  });

  assert.equal(instance.publishedSubscriptions.value.length, 1);
  const recorded = instance.publishedSubscriptions.value[0];
  assert.equal(recorded?.trackName, "other");
  assert.deepEqual(recorded?.namespaceSuffix, []);
  assert.equal(recorded?.duplicate, false);
});

test("createTracksSubscriptionCallbacks: 停止後の onPublishEstablished は記録しない", () => {
  const instance = createSubscriberInstance("tracks-callbacks-5");
  const controller = new AbortController();
  const callbacks = createTracksSubscriptionCallbacks(
    instance,
    controller.signal,
    ["live"],
    [{ name: "catalog", kind: "other" }],
  );
  controller.abort();
  const subscriber = new FakeSubscriber();
  callbacks.onPublishEstablished?.([], "other", subscriber, {
    object: () => {},
  });
  assert.equal(instance.publishedSubscriptions.value.length, 0);
});

test("sendSubscribeTracks: 設定が false のときは送らない", async () => {
  const instance = createSubscriberInstance("tracks-send-3");
  instance.subscribeTracksEnabled.value = false;
  const session = new FakeSession();
  await sendSubscribeTracks(
    session,
    instance,
    new AbortController().signal,
    ["live"],
    [{ name: "catalog", kind: "other" }],
  );
  assert.equal(session.subscribeTracksCalls.length, 0);
});

test("sendSubscribeTracks: prefix と SETUP のトークンを渡し、購読を保持する", async () => {
  const instance = createSubscriberInstance("tracks-send-4");
  const authorizationToken = {
    aliasType: AuthorizationTokenAliasType.USE_ALIAS,
    tokenAlias: 1n,
  };
  const session = new FakeSession({ setupAuthorizationToken: authorizationToken });
  await sendSubscribeTracks(
    session,
    instance,
    new AbortController().signal,
    ["live", "room"],
    [{ name: "catalog", kind: "other" }],
  );

  assert.equal(session.subscribeTracksCalls.length, 1);
  const call = session.subscribeTracksCalls[0];
  assert.deepEqual(call?.namespacePrefix, ["live", "room"]);
  assert.deepEqual(call?.options, { authorizationToken });
  // 返った購読を保持する
  assert.isDefined(instance.tracksSubscription.value);
});

test("sendSubscribeTracks: 失敗しても購読の開始を止めず、購読を保持しない", async () => {
  __resetLogStateForTest();
  const instance = createSubscriberInstance("tracks-send-5");
  const session = new FakeSession({ subscribeTracksError: new Error("not supported") });
  await sendSubscribeTracks(
    session,
    instance,
    new AbortController().signal,
    ["live"],
    [{ name: "catalog", kind: "other" }],
  );
  assert.isNull(instance.tracksSubscription.value);
  const warn = getLogBuffer().find((entry) => entry.level === "warn");
  assert.isDefined(warn);
  assert.isTrue(warn?.message.includes("SUBSCRIBE_TRACKS"));
});

test("sendSubscribeTracks: await 中に停止したら購読を解除し、保持しない", async () => {
  const instance = createSubscriberInstance("tracks-send-6");
  const controller = new AbortController();
  const calls: string[] = [];
  // subscribeTracks の中で停止させる (await 中の停止を再現する)
  const session = new FakeSession({ calls, onSubscribeTracks: () => controller.abort() });
  await sendSubscribeTracks(
    session,
    instance,
    controller.signal,
    ["live"],
    [{ name: "catalog", kind: "other" }],
  );
  assert.isNull(instance.tracksSubscription.value);
  // 解決した購読が解除されている
  assert.isTrue(calls.includes("tracksSubscription.unsubscribe"));
});

test("createTracksSubscriptionCallbacks: 一致する PUBLISH は duplicate として記録する", async () => {
  const instance = createSubscriberInstance("tracks-callbacks-8");
  const signal = new AbortController().signal;
  const callbacks = createTracksSubscriptionCallbacks(
    instance,
    signal,
    ["live"],
    [
      { name: "catalog", kind: "other" },
      { name: "video", kind: "video" },
    ],
  );
  const published = await callbacks.onPublish?.([], "video");
  assert.exists(published);
  const subscriber = new FakeSubscriber();
  callbacks.onPublishEstablished?.([], "video", subscriber, published);

  assert.equal(instance.publishedSubscriptions.value.length, 1);
  // catalog で購読済みの Track は duplicate として記録する
  assert.isTrue(instance.publishedSubscriptions.value[0]?.duplicate);
});

test("createTracksSubscriptionCallbacks: catalog の映像購読が終了したら PUBLISH の Object を再生へ流す", async () => {
  const instance = createSubscriberInstance("tracks-playback-1");
  const forwarded: { groupId: bigint; objectId: bigint }[] = [];
  const receiptTimes: Array<number | undefined> = [];
  let resumed = 0;
  instance.publishedVideoHandler = (object, receivedAtMs) => {
    receiptTimes.push(receivedAtMs);
    forwarded.push({ groupId: object.groupId, objectId: object.objectId });
  };
  instance.publishedVideoResume = () => {
    resumed += 1;
  };
  instance.subscriber.value = new SubscriberImpl(["live"], "video", 1n, 1n, () => {});
  const callbacks = createTracksSubscriptionCallbacks(
    instance,
    new AbortController().signal,
    ["live"],
    [
      { name: "catalog", kind: "other" },
      { name: "video", kind: "video" },
    ],
  );
  const published = await callbacks.onPublish?.([], "video");
  assert.exists(published);
  published.object({ groupId: 3n, objectId: 0n, status: 0, payload: Uint8Array.of(1) });
  const replacement = new SubscriberImpl(["live"], "video", 3n, 2n, published.object);
  callbacks.onPublishEstablished?.([], "video", replacement, published);
  published.object({ groupId: 3n, objectId: 1n, status: 0, payload: Uint8Array.of(1) });
  assert.isEmpty(forwarded);
  const beforeHandoffMs = performance.now();

  // PUBLISH と先頭 Object が先着しても、旧購読の drain 後にキーフレームから再生する。
  handleTrackEnd(
    instance,
    "video",
    { statusCode: PublishDoneStatusCode.TRACK_ENDED, streamCount: 1n, reasonPhrase: "" },
    { video: new CatchUpGate(), audio: new CatchUpGate() },
    () => true,
  );
  assert.deepEqual(forwarded, [
    { groupId: 3n, objectId: 0n },
    { groupId: 3n, objectId: 1n },
  ]);
  const [firstMs = Infinity, secondMs = Infinity] = receiptTimes;
  assert.isTrue(
    firstMs <= secondMs && secondMs <= beforeHandoffMs,
    "Group 配送でも待機中に届いた時刻を渡すこと",
  );
  assert.equal(instance.subscriber.value, replacement);
  assert.isNull(instance.videoTrackEnd.value);
  assert.equal(resumed, 1);
  assert.equal(instance.publishedObjectsReceived.value, 2);
});

test("再配信の復号前キューは、旧映像を破棄して構成中に期限を迎えた新しい映像だけを解放する", async () => {
  const chain = { current: Promise.resolve() };
  const queue = new SubscriberVideoDecodeQueue(chain);
  const decoded: Array<[bigint, bigint]> = [];
  const decode = ({ object }: ReceivedVideoObject): void => {
    decoded.push([object.groupId, object.objectId]);
  };
  const delay = new SubscriberPreDecodeDelay<ReceivedVideoObject, number>({
    bytesOfVideo: ({ object }) => object.payload.byteLength,
    bytesOfAudio: () => 1,
    onVideoDue: (objects) => queue.append(objects, decode),
    onAudioDue: () => {},
    onOverflow: () => assert.fail("復号前遅延キューの上限には達していない"),
  });
  const received = (groupId: bigint, objectId: bigint, byteLength = 1): ReceivedVideoObject => ({
    object: { groupId, objectId, status: 0, payload: new Uint8Array(byteLength) },
    receivedAtMs: 0,
  });

  delay.start(10_000);
  try {
    // 旧購読の Object が、既に期限を過ぎた復号チェーンと、まだ期限前の段の両方にある。
    queue.append([received(2n, 0n)], decode);
    const previous = chain.current;
    delay.pushVideo(received(2n, 1n));
    delay.pushAudio(1);

    // 同じセッションの再配信なので、音声と AbortSignal は止めない。
    queue.beginConfiguration();
    delay.clearVideo();
    assert.equal(delay.videoSize, 0);
    assert.equal(delay.audioSize, 1);
    for (const objectId of [0n, 1n, 2n]) delay.pushVideo(received(3n, objectId));
    // 段の実際の flush で期限済みの新しいキーと差分を復号チェーンへ渡す。
    delay.setDelayMs(0);
    // 異常に大きな後続や構成待ちが長引いた場合でも、最初のキーの参照列を残し容量を制限する。
    queue.append([received(3n, 3n, 4 * 1024 * 1024)], decode);
    queue.append(
      Array.from({ length: 40 }, (_, index) => received(3n, BigInt(index + 3))),
      decode,
    );
    await previous;
    await chain.current;
    assert.isEmpty(decoded, "旧 Object も未構成の新 Object も復号しないこと");

    // 期限を迎えた Object を遅延段へ積み直さず、構成完了後に元の復号順で渡す。
    queue.append(queue.finishConfiguration(), decode);
    await chain.current;
    assert.deepEqual(
      decoded,
      Array.from({ length: 32 }, (_, index) => [3n, BigInt(index)]),
    );

    // 構成中のまま停止した世代は、完了通知が遅れても保留分を解放しない。
    queue.beginConfiguration();
    queue.append([received(4n, 0n)], decode);
    queue.reset();
    assert.isEmpty(queue.finishConfiguration());
  } finally {
    delay.stop();
    queue.reset();
  }
});

test("再配信の VIDEO_CONFIG がカタログの初期データに優先する", () => {
  const track = makeCatalogTrack({ codec: "vp8", initRef: "video-config" });
  const catalog = createCatalog([track], {
    initDataList: [{ id: "video-config", type: "inline", data: "AQI=" }],
  });
  const replacement = new SubscriberImpl(["live"], track.name, 3n, 2n, () => {});
  replacement.setTrackProperties([{ id: LOC.LOCPropertyId.VIDEO_CONFIG, data: Uint8Array.of(3) }]);
  // Track Property が無い通常の購読は引き続きカタログの設定を使う。
  assert.deepEqual(buildVideoDecoderConfig(track, catalog).description, Uint8Array.of(1, 2).buffer);
  assert.deepEqual(
    buildVideoDecoderConfig(track, catalog, replacement.trackProperties).description,
    Uint8Array.of(3),
  );
});

test("Object 単位の再配信ではキーフレームより先に届いた差分も引き継ぐ", async () => {
  const instance = createSubscriberInstance("tracks-object-handoff");
  const forwarded: bigint[] = [];
  const receiptTimes: Array<number | undefined> = [];
  const timestamps: number[] = [];
  const primary = new SubscriberImpl(["live"], "video", 1n, 1n, () => {});
  primary.setTrackProperties([{ id: LOC.LOCPropertyId.TIMESCALE, value: 10n }]);
  instance.subscriber.value = primary;
  instance.publishedVideoHandler = (object, receivedAtMs) => {
    forwarded.push(object.objectId);
    receiptTimes.push(receivedAtMs);
    timestamps.push(
      buildVideoChunkPlan(instance.subscriber.value?.trackProperties, object).timestamp,
    );
  };
  const catalog = createCatalog([makeCatalogTrack({ packagingMetadata: "streamMapping=object" })]);
  const callbacks = createTracksSubscriptionCallbacks(
    instance,
    new AbortController().signal,
    ["live"],
    subscribedTrackNamesForTracksSubscription(resolveCatalogMediaTracks(catalog), catalog),
  );
  const published = await callbacks.onPublish?.([], "video");
  assert.exists(published);
  const replacement = new SubscriberImpl(["live"], "video", 3n, 2n, published.object);
  replacement.setTrackProperties([{ id: LOC.LOCPropertyId.TIMESCALE, value: 1000n }]);
  callbacks.onPublishEstablished?.([], "video", replacement, published);

  // 先着した差分は旧購読が終わるまで公開せず、独立キーの後ろへ渡す。
  for (const objectId of [1n, 0n]) {
    replacement.handleObject({
      ...makeVideoObject(objectId, LOC.encodeVideoProperties({ timestamp: 1000n + objectId })),
      groupId: 3n,
    });
  }
  assert.isEmpty(forwarded);
  handleTrackEnd(
    instance,
    "video",
    { statusCode: PublishDoneStatusCode.TRACK_ENDED, streamCount: 1n, reasonPhrase: "" },
    { video: new CatchUpGate(), audio: new CatchUpGate() },
    () => true,
  );
  assert.deepEqual(forwarded, [0n, 1n]);
  assert.deepEqual(
    timestamps,
    [1_000_000, 1_001_000],
    "最初の Object から新しい TIMESCALE を使うこと",
  );
  const [keyAtMs = Infinity, deltaAtMs = Infinity] = receiptTimes;
  assert.isTrue(Number.isFinite(keyAtMs) && deltaAtMs <= keyAtMs, "逆着した元の受信時刻を渡すこと");
});

test.for([false, true])(
  "採用された再配信のローカル破棄を受信の欠けに数えない (旧受信: %s)",
  async (primaryDelivered) => {
    const instance = createSubscriberInstance("tracks-republish-received");
    const stats = new PlayoutTimingStats();
    const abort = new AbortController();
    const primary = new SubscriberImpl(["live"], "video", 1n, 1n, () => {});
    instance.subscriber.value = primary;
    const accept = (object: MoqtObject) => {
      recordVideoReceived(stats, { object, receivedAtMs: performance.now() }, 0, undefined);
    };
    if (primaryDelivered) {
      const first = { ...makeVideoObject(0n), groupId: 2n };
      primary.handleObject(first);
      accept(first);
    }
    const forwarded: bigint[] = [];
    instance.publishedVideoHandler = (object) => {
      forwarded.push(object.objectId);
      accept(object);
    };
    const callbacks = createTracksSubscriptionCallbacks(
      instance,
      abort.signal,
      ["live"],
      [{ name: "video", kind: "video", objectMapping: true }],
      { playoutTiming: stats },
    );
    try {
      const published = await callbacks.onPublish?.([], "video");
      assert.exists(published);
      const replacement = new SubscriberImpl(["live"], "video", 3n, 2n, published.object);
      callbacks.onPublishEstablished?.([], "video", replacement, published);
      const send = (objectId: bigint) => {
        replacement.handleObject({ ...makeVideoObject(objectId), groupId: 3n });
      };
      send(1n);
      // 採用する前の候補は、未着の計測範囲を広げない。
      assert.equal(stats.snapshot(performance.now()).missingObjects, 0);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, GROUP_OBJECT_MAX_WAIT_MS + 5);
      });
      handleTrackEnd(
        instance,
        "video",
        { statusCode: PublishDoneStatusCode.TRACK_ENDED, streamCount: 1n, reasonPhrase: "" },
        { video: new CatchUpGate(), audio: new CatchUpGate() },
        () => true,
      );
      send(0n);
      // 差分 1 はローカルのキー待ちで失ったが、差分 3 はそもそも届いていない。
      send(2n);
      send(4n);
      assert.deepEqual(forwarded, [0n, 2n, 4n]);
      assert.equal(stats.snapshot(performance.now()).missingObjects, 1);
    } finally {
      abort.abort();
    }
  },
);

test("createTracksSubscriptionCallbacks: catalog の映像購読が生きている間は PUBLISH の Object を捨てる", async () => {
  const instance = createSubscriberInstance("tracks-playback-2");
  let forwarded = 0;
  instance.publishedVideoHandler = () => {
    forwarded += 1;
  };
  // 終了していないため、二重復号を避けて捨てる
  const callbacks = createTracksSubscriptionCallbacks(
    instance,
    new AbortController().signal,
    ["live"],
    [
      { name: "catalog", kind: "other" },
      { name: "video", kind: "video" },
    ],
  );
  const published = await callbacks.onPublish?.([], "video");
  published?.object?.({ groupId: 0n, objectId: 0n, status: 0, payload: new Uint8Array(1) });
  assert.equal(forwarded, 0);
  assert.equal(instance.publishedObjectsReceived.value, 0);
});

test("createTracksSubscriptionCallbacks: 終了した購読を一覧から除く", async () => {
  const instance = createSubscriberInstance("tracks-callbacks-9");
  const signal = new AbortController().signal;
  const callbacks = createTracksSubscriptionCallbacks(
    instance,
    signal,
    ["live"],
    [{ name: "catalog", kind: "other" }],
  );
  const published = await callbacks.onPublish?.([], "other");
  assert.exists(published);
  const subscriber = new FakeSubscriber();
  callbacks.onPublishEstablished?.([], "other", subscriber, published);
  assert.equal(instance.publishedSubscriptions.value.length, 1);

  // end で一覧から除く (error は markClosed より前に呼ばれるため state では判定できない)
  published?.end?.({
    statusCode: PublishDoneStatusCode.TRACK_ENDED,
    streamCount: 0n,
    reasonPhrase: "",
  });
  assert.equal(instance.publishedSubscriptions.value.length, 0);
});

test("createTracksSubscriptionCallbacks: 停止後の確立通知で購読を解除する", async () => {
  const instance = createSubscriberInstance("tracks-callbacks-10");
  const controller = new AbortController();
  const callbacks = createTracksSubscriptionCallbacks(
    instance,
    controller.signal,
    ["live"],
    [{ name: "catalog", kind: "other" }],
  );
  controller.abort();
  const calls: FakeCallLog = [];
  const subscriber = new FakeSubscriber({ calls });
  callbacks.onPublishEstablished?.([], "other", subscriber, { object: () => {} });

  // 記録せず、購読単位で解除する
  assert.equal(instance.publishedSubscriptions.value.length, 0);
  assert.isTrue(calls.includes("subscriber.unsubscribe"));
});

test("sendSubscribeTracks: 停止中の reject は警告を出さず、購読を保持しない", async () => {
  __resetLogStateForTest();
  const instance = createSubscriberInstance("tracks-send-7");
  const controller = new AbortController();
  // 実際の Stop と同じく、停止してから reject させる
  const session = new FakeSession({
    subscribeTracksError: new Error("session closed"),
    onSubscribeTracks: () => controller.abort(),
  });
  await sendSubscribeTracks(
    session,
    instance,
    controller.signal,
    ["live"],
    [{ name: "catalog", kind: "other" }],
  );

  assert.isNull(instance.tracksSubscription.value);
  // 停止起因の reject は警告にしない
  assert.isUndefined(getLogBuffer().find((entry) => entry.level === "warn"));
});

test("releaseSubscriberResources: 解除時に購読数と受理した Object の累計をログに残す", () => {
  __resetLogStateForTest();
  const instance = createSubscriberInstance("tracks-release-2");
  const calls: FakeCallLog = [];
  instance.session.value = new FakeSession({ calls });
  instance.tracksSubscription.value = new FakeTracksSubscription({ calls });
  instance.publishedObjectsReceived.value = 7;

  releaseSubscriberResources(instance);

  // 累計は解除で 0 に戻り、ログに残る
  assert.equal(instance.publishedObjectsReceived.value, 0);
  const released = getLogBuffer().find((entry) => entry.message.includes("released"));
  assert.isDefined(released);
  const releasedData = released?.data as { publishedObjectsReceived?: number } | undefined;
  assert.equal(releasedData?.publishedObjectsReceived, 7);
});

test("releaseSubscriberResources: SUBSCRIBE_TRACKS と確立した PUBLISH 購読を解除する", () => {
  const instance = createSubscriberInstance("tracks-release-1");
  const calls: string[] = [];
  const session = new FakeSession({ calls });
  instance.session.value = session;
  const tracksSubscription = new FakeTracksSubscription({ calls });
  instance.tracksSubscription.value = tracksSubscription;
  const publishedSubscriber = new FakeSubscriber({ calls });
  instance.publishedSubscriptions.value = [
    {
      trackName: "other",
      namespaceSuffix: [],
      subscriber: publishedSubscriber,
      callbacks: { object: () => {} },
      duplicate: false,
    },
  ];

  releaseSubscriberResources(instance);

  // SUBSCRIBE_TRACKS と PUBLISH 購読の両方が解除され、配列が空になる
  assert.equal(instance.tracksSubscription.value, null);
  assert.equal(instance.publishedSubscriptions.value.length, 0);
  assert.isTrue(calls.includes("tracksSubscription.unsubscribe"));
  assert.isTrue(calls.includes("subscriber.unsubscribe"));
});
