import { test, assert } from "vite-plus/test";
import {
  AuthorizationTokenAliasType,
  CMAF,
  CMSF,
  LOC,
  LOCMAF,
  decodeCatalogMessage,
  encodeCatalog,
} from "moqt-js";
import type { NamespacePublication, Publisher } from "moqt-js";
import {
  assertLocmafCodecSupport,
  buildAudioSendCopyPlan,
  buildLocmafVideoSendPlan,
  buildObjectSendPlan,
  buildPublishStopPlan,
  buildPublisherCatalog,
  buildPublisherCatalogOptions,
  buildPublisherCatalogOptionsFromSettings,
  buildPublisherLocmafCatalog,
  buildPublisherTrackDeclarations,
  encodePublisherCatalog,
  isCmsfCatalog,
  isCurrentLocmafTrackState,
  isLocmafAudioCodec,
  isLocmafVideoCodec,
  LOCMAF_TRACK_TIMESCALE,
  PublisherNamespaceAnnouncement,
  PublisherNamespaceAnnouncementCancelledError,
  startEventPublisherAndAnnounceNamespace,
  resolveAudioConfigToSend,
  resolveAudioPublishable,
  decideKeyFrame,
  applyPublishStartGroupIds,
  recordAudioDatagramSent,
  usePublisher,
} from "./usePublisher";
import type {
  PublisherAudioCatalogOptions,
  PublisherCatalogOptions,
  PublisherStartCompletion,
  PublisherVideoCatalogOptions,
} from "./usePublisher";
import type { CmafTrackInfo } from "../../../src/locmaf/index.ts";
import { getAudioEncoderConfig } from "../../../src/codec/config";
import { AudioPublishCatchUp } from "../../../src/audioPublishCatchUp";
import { allocateInitialGroupId } from "../../../src/createMediaPublisher";
import { resolveDeclarationAudioFormat } from "../utils/publishTracks";
import { createLocmafMediaEncoderState } from "../utils/locmafPublisher";
import { LocmafEncryptionQueue } from "../utils/locmafEncryptionQueue";
import { MESSAGES_EVENT_TYPE, EVENT_TRACK_NAME } from "../utils/eventTimeline";
import type { EncodedChunkData } from "../utils/EncoderWrapper";
import * as pub from "../signals/publisher";
import * as settings from "../signals/connectionSettings";
import { __resetLogStateForTest, getLogBuffer } from "../signals/debugLog";
import { createSubscriberInstance, subscriberInstances } from "../signals/subscriber";
import {
  FakeNamespacePublication,
  FakePublisher,
  FakeSession,
  createFakeDeferred,
  type FakeCallLog,
  type FakeDeferred,
} from "../testSupport/fakes";

// 映像設定の既定値 (devtools/src/signals/connectionSettings.ts) に合わせた検証用の値。
// 実際の UI から渡る値と同じ組み合わせで Catalog を組み立てる。
const VIDEO_WIDTH = 1280;
const VIDEO_HEIGHT = 720;
const VIDEO_FRAMERATE = 30;
const VIDEO_BITRATE = 2_000_000;

// 壁時計に換算した TIMESTAMP (2026-09-25 付近、Unix epoch マイクロ秒)。換算は呼び出し側
// (src/mediaClock.ts の WallClockMapper) が行い、buildObjectSendPlan はそのまま載せる
const TEST_WALL_CLOCK_MICROS = 1_790_263_445_102_099n;

/**
 * 検証用のエンコード済み chunk を作る
 *
 * WebCodecs の EncodedVideoChunk は Node の vitest では生成できないため、
 * EncoderWrapper の output コールバックが受け取る形 (EncodedChunkData) を直接組み立てる。
 */
function makeChunk(options: {
  type: "key" | "delta";
  timestamp: number;
  description?: Uint8Array;
}): EncodedChunkData {
  return {
    data: new Uint8Array([0x10, 0x20, 0x30]),
    type: options.type,
    timestamp: options.timestamp,
    duration: 33_333,
    ...(options.description !== undefined ? { description: options.description } : {}),
  };
}

/**
 * CMAF Header から読み取れる想定の track 情報
 *
 * LOCMAF の映像 / 音声サンプルを encode するテストで使う。timescale は LOCMAF の
 * Publisher が作る CMAF Header と同じ 1,000,000 にする。
 */
function makeCmafTrackInfo(isVideo: boolean): CmafTrackInfo {
  return {
    trackId: 1,
    timescale: LOCMAF_TRACK_TIMESCALE,
    isVideo,
    hasEditList: false,
    trex: {
      defaultSampleDescriptionIndex: 1,
      defaultSampleDuration: 0,
      defaultSampleSize: 0,
      defaultSampleFlags: 0,
    },
  };
}

/**
 * Publisher の signal をテスト開始時の状態に戻す
 *
 * signal はモジュールスコープで共有されるため、テスト間で状態が持ち越されないよう
 * 各テストの先頭でリセットする。
 */
function resetPublisherSignals(): void {
  pub.pubSession.value = null;
  pub.publisher.value = null;
  pub.catalogPublisher.value = null;
  pub.catalog.value = null;
  pub.encoder.value = null;
  pub.mediaStream.value = null;
  pub.isPreviewActive.value = false;
  pub.isStopping.value = false;
  pub.isStarting.value = false;
  pub.isSettingUp.value = false;
  // 配信だけを止めた状態 (stop-sending) もテスト間で持ち越さない
  pub.sendingStopped.value = false;
  pub.paused.value = null;
  pub.httpVersion.value = null;
  pub.pubStatus.value = "disconnected";
  pub.pubStatusMessage.value = "Ready to publish";
  pub.pubCodec.value = "";
  pub.framesEncoded.value = 0;
  pub.keyFramesEncoded.value = 0;
  pub.objectsSent.value = 0;
  pub.pubCurrentGroup.value = Date.now();
  pub.bytesSent.value = 0;
  pub.chunksEncoded.value = 0;
  pub.encodeErrors.value = 0;
  pub.encoderState.value = "unconfigured";
  pub.objectsWithExtensions.value = 0;
  pub.frameReader.value = null;
  pub.videoStreamCleanup.value = null;
  // 配信側の signal の初期値 (signals/publisher.ts)。配信の開始時に接続設定の値で
  // 上書きされるため、テストでも配信を始める前の値へ戻す
  pub.keyframeInterval.value = 2;
  pub.pubCurrentObjectId.value = 0;
  // 音声の signal も初期化する (テスト間で状態を持ち越さない)
  pub.audioPublisher.value = null;
  pub.audioEncoder.value = null;
  pub.audioStream.value = null;
  pub.audioStreamCleanup.value = null;
  pub.audioFrameReader.value = null;
  // 実際に取れた音の形式。まだ取れていない状態を初期値にする
  pub.audioFormat.value = null;
  pub.pubCurrentAudioGroup.value = 0;
  pub.pubAudioGroupStarted.value = false;
  pub.lastSentAudioConfig.value = null;
  pub.audioConfigResendRequested.value = false;
  // event timeline の signal も初期化する (テスト間で状態を持ち越さない)
  pub.eventPublisher.value = null;
  pub.eventGroup.value = 0;
  pub.eventMessagesSent.value = 0;
  // namespace の告知 (PUBLISH_NAMESPACE) の状態も初期化する (既定は有効)
  pub.announceNamespace.value = true;
  pub.namespaceAnnouncement.value = null;
}

// ============================================================================
// Catalog 生成
// ============================================================================

// Catalog は購読側が Decoder を設定する唯一の情報源であるため、
// 設定値がトラックの各フィールドに反映されることを固定する。
// buildPublisherCatalog は event timeline トラックも常に載せるため、role で映像トラックを特定する。
// codec は恒等でない例 (h264) を使う。設定の値 ("h264") をそのまま載せると購読側の
// VideoDecoder.configure が失敗するため、Catalog 用の文字列へ写す配線をここで固定する
// (対応表そのものは utils/codec.test.ts が全 codec で固定する)
test("buildPublisherCatalog: 設定値が video トラックのフィールドに反映される", () => {
  const catalog = buildPublisherCatalog({
    video: {
      trackName: "video",
      codec: "h264",
      width: VIDEO_WIDTH,
      height: VIDEO_HEIGHT,
      framerate: VIDEO_FRAMERATE,
      bitrate: VIDEO_BITRATE,
    },
  });

  // 映像トラックと event timeline トラックの 2 件を持つ full catalog になる
  assert.equal(catalog.tracks.length, 2);
  const track = catalog.tracks.find((candidate) => candidate.role === "video");
  if (track === undefined) {
    // 上の length 検証と buildPublisherCatalog の実装により到達しない (型を絞るためのガード)
    throw new Error("video track が得られなかった");
  }

  // LOC パッケージングの live な映像トラックとして宣言する (draft-ietf-moq-msf-02 §5.2)
  assert.equal(track.name, "video");
  assert.equal(track.packaging, "loc");
  assert.equal(track.isLive, true);
  assert.equal(track.role, "video");

  // 解像度・フレームレート・ビットレートは設定値がそのまま載り、codec は Catalog 用の文字列になる
  assert.equal(track.codec, "avc1.42001f");
  assert.equal(track.width, VIDEO_WIDTH);
  assert.equal(track.height, VIDEO_HEIGHT);
  assert.equal(track.framerate, VIDEO_FRAMERATE);
  assert.equal(track.bitrate, VIDEO_BITRATE);
});

// publisher は生成した Catalog を encodeCatalog で送るため、
// 送信したバイト列を購読側が decodeCatalogMessage で読み戻せることを固定する
// (draft-ietf-moq-msf-02 §5.1 の wire format との往復)。
test("buildPublisherCatalog: encodeCatalog で送信した Catalog を decodeCatalogMessage で読み戻せる", () => {
  const catalog = buildPublisherCatalog({
    video: {
      trackName: "video",
      codec: "h264",
      width: VIDEO_WIDTH,
      height: VIDEO_HEIGHT,
      framerate: VIDEO_FRAMERATE,
      bitrate: VIDEO_BITRATE,
    },
  });

  const encoded = encodeCatalog(catalog);
  assert.ok(encoded.length > 0);

  const decoded = decodeCatalogMessage(encoded);
  // delta update ではなく full catalog が返る
  if (!("version" in decoded)) {
    throw new Error("full catalog を期待したが delta update だった");
  }
  assert.deepEqual(decoded, catalog);
});

// ============================================================================
// Object の送信計画 (Group / Object ID の採番)
// ============================================================================

// キーフレームは新しい Group の先頭 Object になる (draft-ietf-moq-msf-02 §6.1)。
// ここが崩れると購読側が Group の切れ目を検出できない。
test("buildObjectSendPlan: キーフレームは新しい Group を開始し Object ID を 0 に戻す", () => {
  const plan = buildObjectSendPlan(
    { groupId: 1000, objectId: 5 },
    makeChunk({ type: "key", timestamp: 0 }),
    TEST_WALL_CLOCK_MICROS + 0n,
  );

  assert.equal(plan.isKeyFrame, true);
  assert.equal(plan.groupId, 1001);
  assert.equal(plan.objectId, 0);
  // 次に送る Object は同じ Group の Object ID 1
  assert.equal(plan.nextGroupId, 1001);
  assert.equal(plan.nextObjectId, 1);
});

// デルタフレームは直前のキーフレームと同じ Group の続きになる。
// Object ID は Group 内で単調増加する。
test("buildObjectSendPlan: デルタフレームは同じ Group の続きとして Object ID を進める", () => {
  const first = buildObjectSendPlan(
    { groupId: 1001, objectId: 0 },
    makeChunk({ type: "delta", timestamp: 33_333 }),
    TEST_WALL_CLOCK_MICROS + 33_333n,
  );
  assert.equal(first.isKeyFrame, false);
  assert.equal(first.groupId, 1001);
  assert.equal(first.objectId, 0);
  assert.equal(first.nextGroupId, 1001);
  assert.equal(first.nextObjectId, 1);

  // 返された次の位置をそのまま渡すと連番になる (handleEncodedChunk と同じ使い方)
  const second = buildObjectSendPlan(
    { groupId: first.nextGroupId, objectId: first.nextObjectId },
    makeChunk({ type: "delta", timestamp: 66_666 }),
    TEST_WALL_CLOCK_MICROS + 66_666n,
  );
  assert.equal(second.groupId, 1001);
  assert.equal(second.objectId, 1);
  assert.equal(second.nextObjectId, 2);
});

// キーフレームは即時配送を優先し、デルタフレームは既定優先度にする。
// draft-ietf-moq-transport-23 §5.1.1: 数値が小さいほど高優先であるため、
// 優先度を入れ替えると滞留時にキーフレームが捨てられる。
test("buildObjectSendPlan: キーフレームは優先度 0、デルタフレームは 128 にする", () => {
  const keyPlan = buildObjectSendPlan(
    { groupId: 0, objectId: 0 },
    makeChunk({ type: "key", timestamp: 0 }),
    TEST_WALL_CLOCK_MICROS + 0n,
  );
  assert.equal(keyPlan.priority, 0);

  const deltaPlan = buildObjectSendPlan(
    { groupId: 1, objectId: 0 },
    makeChunk({ type: "delta", timestamp: 33_333 }),
    TEST_WALL_CLOCK_MICROS + 33_333n,
  );
  assert.equal(deltaPlan.priority, 128);
});

// ============================================================================
// LOC Properties (draft-ietf-moq-loc-05 §2.3.2)
// ============================================================================

// 購読側は TIMESTAMP を EncodedVideoChunk の timestamp に、VIDEO_FRAME_MARKING が
// あればその I ビットを、無ければ Group 先頭 (Object ID 0) をキーフレーム判定に使う。
// 送信した Properties がそのまま読み戻せることを固定する。
// draft-ietf-moq-loc-05 §2.3.1.1: Timescale を載せない TIMESTAMP は Unix epoch の
// マイクロ秒 (壁時計) であるため、壁時計に換算した値をそのまま載せる
test("buildObjectSendPlan: LOC Properties に timestamp とキーフレーム判定を載せる", () => {
  const keyPlan = buildObjectSendPlan(
    { groupId: 0, objectId: 0 },
    makeChunk({ type: "key", timestamp: 33_333 }),
    TEST_WALL_CLOCK_MICROS + 33_333n,
  );
  const keyProperties = LOC.decodeVideoProperties(keyPlan.properties);

  assert.equal(keyProperties.timestamp, TEST_WALL_CLOCK_MICROS + 33_333n);
  assert.ok(keyProperties.frameMarking);
  assert.equal(keyProperties.frameMarking.isIndependent, true);
  // isDiscardable は WebCodecs が破棄可能性を提供しないため false 固定 (RFC 9626 §3.1 D)
  assert.equal(keyProperties.frameMarking.isDiscardable, false);
  // temporalLayerId=0 では B (isBaseLayerSync) がワイヤ上 0 に抑圧される (RFC 9626 §3.1)
  assert.equal(keyProperties.frameMarking.isBaseLayerSync, false);
  assert.equal(keyProperties.frameMarking.temporalLayerId, 0);
  assert.equal(keyProperties.frameMarking.spatialLayerId, 0);

  const deltaPlan = buildObjectSendPlan(
    { groupId: 1, objectId: 0 },
    makeChunk({ type: "delta", timestamp: 66_666 }),
    TEST_WALL_CLOCK_MICROS + 66_666n,
  );
  const deltaProperties = LOC.decodeVideoProperties(deltaPlan.properties);

  assert.equal(deltaProperties.timestamp, TEST_WALL_CLOCK_MICROS + 66_666n);
  assert.ok(deltaProperties.frameMarking);
  assert.equal(deltaProperties.frameMarking.isIndependent, false);
});

// canonical 形式 (avc1 / hvc1) では WebCodecs が返す description (Video Config) が
// 復号に必須になる。annexB 形式では description が無いため何も載せない。
test("buildObjectSendPlan: description があるときだけ Video Config を載せる", () => {
  // avcC を模した 4 バイトの description
  const description = new Uint8Array([0x01, 0x64, 0x00, 0x1f]);

  const withConfig = buildObjectSendPlan(
    { groupId: 0, objectId: 0 },
    makeChunk({ type: "key", timestamp: 0, description }),
    TEST_WALL_CLOCK_MICROS + 0n,
  );
  const withConfigProperties = LOC.decodeVideoProperties(withConfig.properties);
  assert.ok(withConfigProperties.config !== undefined);
  assert.deepEqual(Array.from(withConfigProperties.config), Array.from(description));

  const withoutConfig = buildObjectSendPlan(
    { groupId: 1, objectId: 0 },
    makeChunk({ type: "delta", timestamp: 33_333 }),
    TEST_WALL_CLOCK_MICROS + 33_333n,
  );
  assert.equal(LOC.decodeVideoProperties(withoutConfig.properties).config, undefined);
});

// payload は WebCodecs の internal data をコピーせずそのまま送る
// (コピーするとフレームあたりのメモリ帯域が増える)。
test("buildObjectSendPlan: payload は chunk の data をそのまま使う", () => {
  const chunk = makeChunk({ type: "key", timestamp: 0 });
  const plan = buildObjectSendPlan({ groupId: 0, objectId: 0 }, chunk, TEST_WALL_CLOCK_MICROS);

  assert.strictEqual(plan.payload, chunk.data);
});

// ============================================================================
// LOCMAF の映像 Object の送信計画
// ============================================================================

// LOCMAF は Group の先頭 Object を full header にし、同じ Group の続きを delta header に
// する (draft-einarsson-moq-locmaf-02 §11 / §12)。Group の先頭が keyframe のときに新しい
// Group を始めるのは LOC と同じである。
test("buildLocmafVideoSendPlan: キーフレームは新しい Group の先頭で full Object を作る", () => {
  const trackInfo = makeCmafTrackInfo(true);
  const plan = buildLocmafVideoSendPlan(
    { groupId: 1000, objectId: 5 },
    makeChunk({ type: "key", timestamp: 0 }),
    createLocmafMediaEncoderState(),
    trackInfo,
    33_333,
  );

  assert.equal(plan.plan.groupId, 1001);
  assert.equal(plan.plan.objectId, 0);
  assert.equal(plan.plan.nextGroupId, 1001);
  assert.equal(plan.plan.nextObjectId, 1);
  assert.equal(plan.plan.isKeyFrame, true);
  // LOCMAF は LOC Properties を使わない。キーフレームは即時配送の優先度にする
  assert.equal(plan.plan.properties.length, 0);
  assert.equal(plan.plan.priority, 0);

  const decoded = LOCMAF.decodeObject(plan.plan.payload, new LOCMAF.GroupState(), trackInfo);
  assert.equal(decoded.object.kind, "chunk");
  if (decoded.object.kind === "chunk") {
    assert.equal(decoded.object.header.kind, "full");
  }
  assert.equal(decoded.chunk?.baseMediaDecodeTime, 0n);
  assert.equal(decoded.chunk?.sequenceNumber, 0);
  assert.equal(plan.nextState.timing.sequenceNumber, 1);
});

test("buildLocmafVideoSendPlan: デルタフレームは同じ Group の続きで delta Object を作る", () => {
  const trackInfo = makeCmafTrackInfo(true);
  const first = buildLocmafVideoSendPlan(
    { groupId: 1000, objectId: 5 },
    makeChunk({ type: "key", timestamp: 0 }),
    createLocmafMediaEncoderState(),
    trackInfo,
    33_333,
  );
  const second = buildLocmafVideoSendPlan(
    { groupId: first.plan.nextGroupId, objectId: first.plan.nextObjectId },
    makeChunk({ type: "delta", timestamp: 33_333 }),
    first.nextState,
    trackInfo,
    33_333,
  );

  assert.equal(second.plan.groupId, 1001);
  assert.equal(second.plan.objectId, 1);
  assert.equal(second.plan.nextObjectId, 2);
  assert.equal(second.plan.isKeyFrame, false);
  assert.equal(second.plan.priority, 128);

  const decoded = LOCMAF.decodeObject(second.plan.payload, first.nextState.groupState, trackInfo);
  assert.equal(decoded.object.kind, "chunk");
  if (decoded.object.kind === "chunk") {
    assert.equal(decoded.object.header.kind, "delta");
  }
  assert.equal(decoded.chunk?.baseMediaDecodeTime, 33_333n);
  assert.equal(decoded.chunk?.sequenceNumber, 1);
});

// 保護された LOCMAF track では sample の暗号文と per-sample IV を chunk に載せる。
// IV の長さと有無は CMAF Header の tenc と一致していなければならない。
test("buildLocmafVideoSendPlan: 保護された track の chunk に per-sample IV を載せる", () => {
  const trackInfo: CmafTrackInfo = {
    ...makeCmafTrackInfo(true),
    tenc: { defaultIsProtected: true, defaultPerSampleIvSize: 8 },
  };
  const iv = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
  const plan = buildLocmafVideoSendPlan(
    { groupId: 1000, objectId: 0 },
    makeChunk({ type: "key", timestamp: 0 }),
    createLocmafMediaEncoderState(),
    trackInfo,
    33_333,
    { iv },
  );

  const decoded = LOCMAF.decodeObject(plan.plan.payload, new LOCMAF.GroupState(), trackInfo);
  assert.equal(decoded.object.kind, "chunk");
  assert.equal(decoded.chunk?.cenc?.perSampleIvSize, 8);
  assert.deepEqual(decoded.chunk?.cenc?.initializationVectors, iv);
});

test("buildLocmafVideoSendPlan: Group の先頭にあるデルタも full header にする", () => {
  const trackInfo = makeCmafTrackInfo(true);
  // keyframe でない先頭 chunk でも、Group の先頭 Object なら full header で参照を作る。
  // そうしないと後続の delta header が参照できる full を持てない
  const plan = buildLocmafVideoSendPlan(
    { groupId: 1000, objectId: 0 },
    makeChunk({ type: "delta", timestamp: 0 }),
    createLocmafMediaEncoderState(),
    trackInfo,
    33_333,
  );
  assert.equal(plan.plan.groupId, 1000);
  assert.equal(plan.plan.objectId, 0);
  assert.equal(plan.plan.isKeyFrame, false);
  const decoded = LOCMAF.decodeObject(plan.plan.payload, new LOCMAF.GroupState(), trackInfo);
  assert.equal(decoded.object.kind, "chunk");
  if (decoded.object.kind === "chunk") {
    assert.equal(decoded.object.header.kind, "full");
  }
});

// ============================================================================
// 音声 Object の送信計画 (冗長度ごとのバイト数)
// ============================================================================

// datagram は同じ Object を冗長度の数だけ送る。bytesSent は送った copy の数だけ数える
// 必要があり、Object 1 件につき 1 回と copy ごとの 1 回を両方足すと冗長度 2 で 3 倍に
// なる。送信ループが使う計画 (回数と 1 回あたりのバイト数) をここで固定する。
test("buildAudioSendCopyPlan: 冗長度 1/2/3 の送信バイト数が (payload + properties) × 冗長度 になる", () => {
  const payloadBytes = 120;
  const propertiesBytes = 35;
  for (const redundancy of [1, 2, 3]) {
    const plan = buildAudioSendCopyPlan({
      delivery: "datagram",
      reliability: "supports-unreliable",
      redundancy,
      payloadBytes,
      propertiesBytes,
    });
    assert.equal(plan.datagram, true);
    assert.equal(plan.copies, redundancy);
    assert.equal(plan.bytesPerCopy, payloadBytes + propertiesBytes);
    // 送信ループと同じく copy ごとに 1 回ずつ数える
    let bytesSent = 0;
    for (let copy = 0; copy < plan.copies; copy++) {
      bytesSent += plan.bytesPerCopy;
    }
    assert.equal(bytesSent, (payloadBytes + propertiesBytes) * redundancy);
  }
});

// subgroup は Data Stream が再送されるため 1 回だけ送る。datagram を運べない
// reliability ("reliable-only") のセッションも subgroup へ落として 1 回だけ送る。
test("buildAudioSendCopyPlan: subgroup と datagram を運べない経路は 1 回だけ送る", () => {
  const payloadBytes = 120;
  const propertiesBytes = 35;
  for (const options of [
    { delivery: "subgroup" as const, reliability: "supports-unreliable" },
    { delivery: "datagram" as const, reliability: "reliable-only" },
  ]) {
    const plan = buildAudioSendCopyPlan({
      ...options,
      // 設定が 3 でも、subgroup へ落ちた経路では 1 回だけ送る
      redundancy: 3,
      payloadBytes,
      propertiesBytes,
    });
    assert.equal(plan.datagram, false);
    assert.equal(plan.copies, 1);
    assert.equal(plan.bytesPerCopy, payloadBytes + propertiesBytes);
  }
});

// ============================================================================
// キーフレーム要求の間隔
// ============================================================================

// 先頭フレームと keyframeInterval 秒ごとにキーフレームを要求する。
// 間隔を無視して全フレームをキーフレームにすると帯域を浪費し、
// 要求が一度も出ないと購読開始時に復号を始められない。
// 間隔そのものの判定 (境界値と無効値) は utils/keyframeInterval.test.ts が固定する。
// NEW_GROUP_REQUEST (draft-ietf-moq-transport-23 §9.19.19) を受けたら、次に符号化するフレームを
// キーフレームにして新しい Group を始め、そこから keyframeInterval を数え直す。
// 次のフレームまでに複数の要求が届いても、キーフレームは 1 枚にまとまる
test("decideKeyFrame: 要求を受けると次のフレームをキーフレームにし、そこから間隔を数え直す", () => {
  // フレームの timestamp は 1 秒刻み、間隔は 5 秒
  const intervalSeconds = 5;
  // 3 枚目の符号化の前に要求を受けたとする (要求は次のキーフレームで消える)
  const requestedBefore = new Set([3]);
  const keyFrames: boolean[] = [];
  let lastKeyFrameTimestampUs: number | null = null;
  let requested = false;
  for (let frame = 0; frame < 12; frame++) {
    if (requestedBefore.has(frame)) {
      requested = true;
    }
    const decision = decideKeyFrame(
      lastKeyFrameTimestampUs,
      frame * 1_000_000,
      intervalSeconds,
      requested,
    );
    keyFrames.push(decision.keyFrame);
    lastKeyFrameTimestampUs = decision.nextLastKeyFrameTimestampUs;
    if (decision.keyFrame) {
      requested = false;
    }
  }
  // 0 枚目 (先頭)、3 枚目 (要求)、そこから 5 秒後 (8 枚目) がキーフレーム
  assert.deepEqual(
    keyFrames.map((keyFrame, frame) => (keyFrame ? frame : -1)).filter((frame) => frame >= 0),
    [0, 3, 8],
  );
});

// 要求が無いときの間隔ごとの判定 (先頭フレーム・境界・直前のキーフレームの記録の移り変わり)
// は、委譲先の shouldRequestKeyFrame の境界として src/createMediaPublisher.test.ts が固定し、
// devtools 側の正規化は utils/keyframeInterval.test.ts が固定する。要求 (NEW_GROUP_REQUEST) が
// あるときの分岐と、そこからの数え直しは上のテストの [0, 3, 8] が固定する

// ============================================================================
// プレビューの停止 (ブラウザ API を必要としない経路)
// ============================================================================

// stopPreview は映像ストリームの解放と signal の巻き戻しだけを行う。
// MediaStream の実体は Node では生成できないが、解放処理が呼ばれることと
// 表示状態が初期値へ戻ることは検証できる。
test("stopPreview: 映像ストリームを解放して待機状態に戻す", () => {
  resetPublisherSignals();
  const publisher = usePublisher();

  let cleanupCalls = 0;
  pub.videoStreamCleanup.value = () => {
    cleanupCalls += 1;
  };
  // MediaStream の実体は生成できないため null のままにし、解放処理の呼び出しだけを見る
  pub.isPreviewActive.value = true;
  pub.pubStatus.value = "connected";
  pub.pubStatusMessage.value = "Preview: Dummy (Canvas) 1280x720 @ 30fps";

  publisher.stopPreview();

  assert.equal(cleanupCalls, 1);
  assert.equal(pub.videoStreamCleanup.value, null);
  assert.equal(pub.mediaStream.value, null);
  assert.equal(pub.isPreviewActive.value, false);
  assert.equal(pub.pubStatus.value, "disconnected");
  assert.equal(pub.pubStatusMessage.value, "Ready to publish");
});

// 解放処理が無い状態でも stopPreview は例外を投げない
// (プレビュー開始前のトグル操作で呼ばれる)。
test("stopPreview: 解放処理が未登録でも例外を投げない", () => {
  resetPublisherSignals();
  const publisher = usePublisher();

  publisher.stopPreview();

  assert.equal(pub.videoStreamCleanup.value, null);
  assert.equal(pub.isPreviewActive.value, false);
});

// プレビュー中の togglePreview は停止として動く
// (開始側はダミー映像の生成に canvas が要るため、ブラウザ実行の E2E で扱う)。
test("togglePreview: プレビュー中は停止する", () => {
  resetPublisherSignals();
  const publisher = usePublisher();

  let cleanupCalls = 0;
  pub.videoStreamCleanup.value = () => {
    cleanupCalls += 1;
  };
  pub.isPreviewActive.value = true;

  publisher.togglePreview();

  assert.equal(cleanupCalls, 1);
  assert.equal(pub.isPreviewActive.value, false);
  assert.equal(pub.pubStatusMessage.value, "Ready to publish");
});

// 解像度の検証は映像ストリームの取得より先に行われる。
// URL クエリ由来の不正値で getUserMedia まで進まないことを固定する。
test("startPreview: 解像度が不正なときは映像ストリームを取得せずエラー表示にする", async () => {
  resetPublisherSignals();
  const publisher = usePublisher();

  const previousResolution = settings.resolution.value;
  settings.resolution.value = "1280";
  try {
    await publisher.startPreview();
  } finally {
    settings.resolution.value = previousResolution;
  }

  assert.equal(pub.pubStatus.value, "error");
  assert.match(pub.pubStatusMessage.value, /^Preview failed: invalid resolution/);
  // 映像ストリームは取得されていない
  assert.equal(pub.mediaStream.value, null);
  assert.equal(pub.videoStreamCleanup.value, null);
  assert.equal(pub.isPreviewActive.value, false);
});

// ============================================================================
// 接続設定の入力の無効化 (settingsDisabled)
// ============================================================================

/**
 * 接続設定の入力の状態と Subscriber の一覧をテスト開始時の状態に戻す
 */
function resetSettingsUsage(): void {
  subscriberInstances.value = new Map();
  settings.settingsDisabled.value = false;
}

/**
 * Subscriber の一覧を、購読の確立を待っている Subscriber 1 つだけに置き換える
 *
 * 確立を待っている間は subscriber.value が null のまま isStarting だけが立つ
 * (startSubscribing が映像トラックの購読の確立を待っている状態)。
 */
function setOnlyStartingSubscriber(id: string): void {
  const instance = createSubscriberInstance(id);
  instance.isStarting.value = true;
  subscriberInstances.value = new Map([[id, instance]]);
}

// 配信の開始に失敗しても、確立を待っている Subscriber はまだ接続設定を読む。
// 不正な解像度は最初の await (connect) より前に例外になり、catch と後始末まで
// 呼び出しの中で終わる (relay は要らない)
test("startPublishing: 開始に失敗しても、確立を待っている Subscriber が居れば settingsDisabled を保つ", async () => {
  resetPublisherSignals();
  resetSettingsUsage();
  setOnlyStartingSubscriber("starting-subscriber-1");
  const publisher = usePublisher();

  const previousResolution = settings.resolution.value;
  settings.resolution.value = "1280";
  try {
    await publisher.startPublishing();

    assert.equal(pub.pubStatus.value, "error");
    assert.match(pub.pubStatusMessage.value, /^Failed: invalid resolution/);
    // 配信を始めている途中ではなくなるが、Subscriber が使っているため入力は無効のまま
    assert.isFalse(pub.isStarting.value);
    assert.isTrue(settings.settingsDisabled.value);
  } finally {
    settings.resolution.value = previousResolution;
    resetSettingsUsage();
  }
});

// 誰も接続設定を使っていなければ、開始の失敗で入力を有効に戻す
test("startPublishing: 開始に失敗し、Subscriber が居なければ settingsDisabled を戻す", async () => {
  resetPublisherSignals();
  resetSettingsUsage();
  const publisher = usePublisher();

  const previousResolution = settings.resolution.value;
  settings.resolution.value = "1280";
  try {
    await publisher.startPublishing();

    assert.equal(pub.pubStatus.value, "error");
    assert.isFalse(pub.isStarting.value);
    assert.isFalse(settings.settingsDisabled.value);
  } finally {
    settings.resolution.value = previousResolution;
    resetSettingsUsage();
  }
});

// 配信を止めても、確立を待っている Subscriber が居れば入力は無効のまま残す。
// catalog / 映像 / 音声の publisher がどれも無いため、stopPublishing は done を待たずに
// 後始末まで進む
test("stopPublishing: 確立を待っている Subscriber が居れば settingsDisabled を保つ", async () => {
  resetPublisherSignals();
  resetSettingsUsage();
  setOnlyStartingSubscriber("starting-subscriber-2");
  settings.settingsDisabled.value = true;
  const publisher = usePublisher();

  try {
    await publisher.stopPublishing();

    assert.isTrue(settings.settingsDisabled.value);
  } finally {
    resetSettingsUsage();
  }
});

// connect を待っている間 (session はまだ無い) は配信を始めている途中として扱う。
// moqt:// で始まらない URL は async 関数の connect の中で例外になり、呼び出しは reject する。
// startPublishing は最初の await (connect) で一度止まり、await の後の catch で途中の状態が
// 終わる。実行環境の WebTransport の有無や relay に依存しない
test("setupPublisher: 接続中は設定を保護し、失敗したら配信を始めずに戻す", async () => {
  resetPublisherSignals();
  resetSettingsUsage();
  const publisher = usePublisher();
  const previousUrl = settings.url.value;
  settings.url.value = "invalid-url";
  try {
    // 実際の connect が URL を検証して失敗する。通信の代役は使わない。
    const settingUp = publisher.setupPublisher();
    assert.isTrue(pub.isSettingUp.value);
    assert.isTrue(pub.hasActivePublisher.value);
    assert.isTrue(settings.settingsDisabled.value);
    assert.isFalse(pub.isStarting.value);
    await settingUp;
    assert.isFalse(pub.isSettingUp.value);
    assert.equal(pub.pubSession.value, null);
    assert.equal(pub.catalogPublisher.value, null);
    assert.isFalse(pub.isPublishing.value);
    assert.isFalse(settings.settingsDisabled.value);
    assert.match(pub.pubStatusMessage.value, /^Failed:/);
  } finally {
    settings.url.value = previousUrl;
    resetSettingsUsage();
  }
});

test("startPublishing: connect を待っている間は isStarting が立ち、失敗の後始末で下りる", async () => {
  resetPublisherSignals();
  resetSettingsUsage();
  const publisher = usePublisher();

  const previousUrl = settings.url.value;
  settings.url.value = "invalid-url";
  try {
    const starting = publisher.startPublishing();
    // 最初の await (connect) で止まっている。session はまだ無い
    assert.isTrue(pub.isStarting.value);
    assert.equal(pub.pubSession.value, null);
    assert.isTrue(pub.hasActivePublisher.value);
    assert.isTrue(settings.settingsDisabled.value);

    await starting;

    // connect の失敗 (URL の検証) で catch に入った
    assert.equal(pub.pubStatus.value, "error");
    assert.match(pub.pubStatusMessage.value, /^Failed: url must start with moqt:\/\//);
    assert.isFalse(pub.isStarting.value);
    assert.isFalse(pub.hasActivePublisher.value);
    assert.isFalse(settings.settingsDisabled.value);
  } finally {
    settings.url.value = previousUrl;
    resetSettingsUsage();
  }
});

// 空名のトラックは接続の前に拒否する (draft-ietf-moq-msf-02 §5.2.3)。
// connect まで進むと relay に publish だけを作って止まるため、URL の検証より先に止める。
// 同名の検証は広告する 2 トラックが揃っているときだけ効く。Node には
// MediaStreamTrackProcessor が無く音声を広告しないため、ここでは映像の空名を固定する
// (同名は utils/publishTracks.test.ts と buildPublisherCatalog のテストで固定する)
test("startPublishing: 空のトラック名は接続の前に拒否する", async () => {
  resetPublisherSignals();
  resetSettingsUsage();
  resetCatalogSettings();
  const publisher = usePublisher();

  settings.videoTrackName.value = "";
  try {
    await publisher.startPublishing();

    assert.equal(pub.pubStatus.value, "error");
    assert.match(pub.pubStatusMessage.value, /^Failed: track name must not be empty/);
    assert.isFalse(pub.isStarting.value);
    // 接続していない (接続の前に検証している)
    assert.equal(pub.pubSession.value, null);
    assert.isFalse(settings.settingsDisabled.value);
  } finally {
    resetCatalogSettings();
    resetSettingsUsage();
  }
});

// event timeline トラックの名前と衝突する映像トラック名は、接続の前に拒否する。
// Node には MediaStreamTrackProcessor が無く音声を広告しないため、映像だけで衝突する
test("startPublishing: event timeline と同名のトラック名は接続の前に拒否する", async () => {
  resetPublisherSignals();
  resetSettingsUsage();
  resetCatalogSettings();
  const publisher = usePublisher();

  settings.videoTrackName.value = EVENT_TRACK_NAME;
  try {
    await publisher.startPublishing();

    assert.equal(pub.pubStatus.value, "error");
    assert.match(pub.pubStatusMessage.value, /^Failed: track names must be unique/);
    assert.isFalse(pub.isStarting.value);
    // 接続していない (接続の前に検証している)
    assert.equal(pub.pubSession.value, null);
    assert.isFalse(settings.settingsDisabled.value);
  } finally {
    resetCatalogSettings();
    resetSettingsUsage();
  }
});

// Publisher の ClearKey が不正なら、relay へ接続する前に止める。鍵の値をエラーに含めない。
// 配信開始時に選んだ KID の鍵を解決できないまま接続すると、catalog と CMAF Header を
// 作れない中途半端な配信になる。
test("startPublishing: 選んだ Publisher の ClearKey が不正なら接続の前に拒否する", async () => {
  resetPublisherSignals();
  resetSettingsUsage();
  resetCatalogSettings();
  const publisher = usePublisher();

  const previousCodec = settings.codec.value;
  const previousPackaging = settings.packaging.value;
  const previousEntries = settings.clearKeyEntries.value;
  const previousKid = settings.publisherClearKeyKid.value;
  const keyId = "0123456789abcdef0123456789abcdef";
  const invalidKey = "invalid-key";
  settings.packaging.value = "locmaf";
  settings.codec.value = "vp9";
  settings.publisherClearKeyKid.value = keyId;
  settings.clearKeyEntries.value = [{ kid: keyId, key: invalidKey }];
  try {
    await publisher.startPublishing();

    assert.equal(pub.pubStatus.value, "error");
    assert.match(
      pub.pubStatusMessage.value,
      /^Failed: invalid ClearKey key on row 1: expected 32 hexadecimal digits/,
    );
    assert.notInclude(pub.pubStatusMessage.value, invalidKey);
    assert.isFalse(pub.isStarting.value);
    // 接続していない (接続の前に検証している)
    assert.equal(pub.pubSession.value, null);
    assert.isFalse(settings.settingsDisabled.value);
  } finally {
    settings.packaging.value = previousPackaging;
    settings.codec.value = previousCodec;
    settings.clearKeyEntries.value = previousEntries;
    settings.publisherClearKeyKid.value = previousKid;
    resetCatalogSettings();
    resetSettingsUsage();
  }
});

// ============================================================================
// 音声トラックの Catalog 生成
// ============================================================================
// 音声トラックは MSF §5.2.19 (codec) / §5.2.23 (bitrate) / §5.2.29 (samplerate) /
// §5.2.30 (channelConfig) が audio codec を指定する track に MUST で要求する。
// 購読側はこの 4 つから Decoder を構成するため、すべて載ることを固定する。
test("buildPublisherCatalog: 音声を有効にすると audio トラックが増える", () => {
  const catalog = buildPublisherCatalog({
    video: {
      trackName: "video",
      codec: "vp8",
      width: VIDEO_WIDTH,
      height: VIDEO_HEIGHT,
      framerate: VIDEO_FRAMERATE,
      bitrate: VIDEO_BITRATE,
    },
    audio: {
      trackName: "audio",
      codec: "opus",
      bitrate: 64000,
      sampleRate: 48000,
      channels: 2,
    },
  });

  assert.equal(catalog.tracks.length, 3);
  const audioTrack = catalog.tracks.find((track) => track.role === "audio");
  if (audioTrack === undefined) {
    throw new Error("audio track が得られなかった");
  }

  // 音声トラック名は映像と同じく設定から渡した値がそのまま載る (MSF §5.2.3)
  assert.equal(audioTrack.name, "audio");
  assert.equal(audioTrack.packaging, "loc");
  assert.equal(audioTrack.isLive, true);

  // codec 文字列は Encoder に渡す設定と同じ対応表から解決する
  assert.equal(audioTrack.codec, getAudioEncoderConfig("opus", 64000, 48000, 2).codec);
  assert.equal(audioTrack.bitrate, 64000);
  assert.equal(audioTrack.samplerate, 48000);
  // channelConfig は文字列で載せる (MSF §5.2.30)
  assert.equal(audioTrack.channelConfig, "2");
});

test("buildPublisherCatalog: 音声を省略すると映像トラックと event timeline トラックになる", () => {
  const catalog = buildPublisherCatalog({
    video: {
      trackName: "video",
      codec: "vp8",
      width: VIDEO_WIDTH,
      height: VIDEO_HEIGHT,
      framerate: VIDEO_FRAMERATE,
      bitrate: VIDEO_BITRATE,
    },
  });

  assert.equal(catalog.tracks.length, 2);
  assert.deepEqual(
    catalog.tracks.map((track) => track.role),
    ["video", "eventtimeline"],
  );
  assert.equal(catalog.tracks[0]?.name, "video");
});

// 映像の入力が None のときは、音声トラックだけを載せる (MSF の catalog は映像トラックを
// 必須としない)。購読側は映像トラックの無い catalog を音声だけで購読する
test("buildPublisherCatalog: 映像を省略すると音声トラックと event timeline トラックになる", () => {
  const catalog = buildPublisherCatalog({
    audio: {
      trackName: "audio",
      codec: "opus",
      bitrate: 64000,
      sampleRate: 48000,
      channels: 2,
    },
  });

  assert.equal(catalog.tracks.length, 2);
  assert.deepEqual(
    catalog.tracks.map((track) => track.role),
    ["audio", "eventtimeline"],
  );
  assert.equal(catalog.tracks[0]?.name, "audio");
});

// 映像も音声も無い catalog は購読できる対象が無いため、作らずに throw する
test("buildPublisherCatalog: 映像も音声も省略すると throw する", () => {
  assert.throws(() => buildPublisherCatalog({}), /no track to publish/);
});

test("buildPublisherCatalog: AAC の codec 文字列も Encoder 設定と一致する", () => {
  const catalog = buildPublisherCatalog({
    video: {
      trackName: "video",
      codec: "vp8",
      width: VIDEO_WIDTH,
      height: VIDEO_HEIGHT,
      framerate: VIDEO_FRAMERATE,
      bitrate: VIDEO_BITRATE,
    },
    audio: {
      trackName: "audio",
      codec: "aac",
      bitrate: 128000,
      sampleRate: 48000,
      channels: 1,
    },
  });

  const audioTrack = catalog.tracks.find((track) => track.role === "audio");
  assert.equal(audioTrack?.codec, getAudioEncoderConfig("aac", 128000, 48000, 1).codec);
  assert.equal(audioTrack?.channelConfig, "1");
});

// トラック名は設定から渡す。相手の実装に合わせて変えられるようにし、既定は
// ライブラリの DEFAULT_VIDEO_TRACK_NAME / DEFAULT_AUDIO_TRACK_NAME と同じにする。
// event timeline トラックの名前は devtools の固定値 (utils/eventTimeline.ts)
test("buildPublisherCatalog: トラック名は設定の値がそのまま載る", () => {
  const catalog = buildPublisherCatalog({
    video: { ...makeVideoCatalogOptions(), trackName: "cam" },
    audio: { ...makeAudioCatalogOptions(), trackName: "mic" },
  });

  // 並びは Audio → Video → event timeline (画面の Tracks カードと同じ)
  assert.deepEqual(
    catalog.tracks.map((track) => track.name),
    ["mic", "cam", EVENT_TRACK_NAME],
  );
});

// draft-ietf-moq-msf-02 §5.2.3: name は Required で、catalog の中で namespace ごとに
// 一意でなければならない MUST。空名と同名は購読側の復号 (decodeCatalogMessage) で
// 初めて分かるため、catalog を作る時点で拒否する
test("buildPublisherCatalog: 空名と同名のトラック名を拒否する", () => {
  assert.throws(
    () =>
      buildPublisherCatalog({
        video: makeVideoCatalogOptions(),
        audio: { ...makeAudioCatalogOptions(), trackName: "" },
      }),
    /track name must not be empty per draft-ietf-moq-msf-02 §5\.2\.3/,
  );

  assert.throws(
    () =>
      buildPublisherCatalog({
        video: { ...makeVideoCatalogOptions(), trackName: "same" },
        audio: { ...makeAudioCatalogOptions(), trackName: "same" },
      }),
    /track names must be unique per namespace per draft-ietf-moq-msf-02 §5\.2\.3/,
  );

  // event timeline トラックの名前と衝突するメディアのトラック名も拒否する
  assert.throws(
    () =>
      buildPublisherCatalog({
        video: { ...makeVideoCatalogOptions(), trackName: EVENT_TRACK_NAME },
      }),
    /track names must be unique per namespace per draft-ietf-moq-msf-02 §5\.2\.3/,
  );

  // 1 トラックだけの catalog は同名の問題が起きない (event timeline トラックは常に載る)
  const audioOnly = buildPublisherCatalog({ audio: makeAudioCatalogOptions() });
  assert.equal(audioOnly.tracks.length, 2);
});

// ============================================================================
// event timeline トラック (draft-ietf-moq-msf-02 §5.2.6 / §8.3)
// ============================================================================

// audio / video 以外のデータを流す例として、event timeline トラックを常に 1 本載せる。
// packaging / role と eventType は §5.2.6 / §8.3 の MUST を満たし、depends は条件付き MUST
// (§8.3) として同時配信するメディアトラック名を載せる。mimeType の MUST は draft-02 で撤廃
test("buildPublisherCatalog: event timeline トラックを常に 1 本載せる", () => {
  const catalog = buildPublisherCatalog({
    video: makeVideoCatalogOptions(),
    audio: makeAudioCatalogOptions(),
  });

  const eventTracks = catalog.tracks.filter((track) => track.packaging === "eventtimeline");
  assert.equal(eventTracks.length, 1);
  const eventTrack = eventTracks[0];
  if (eventTrack === undefined) {
    // 上の length 検証により到達しない (型を絞るためのガード)
    throw new Error("event timeline track が得られなかった");
  }
  assert.equal(eventTrack.name, EVENT_TRACK_NAME);
  assert.equal(eventTrack.role, "eventtimeline");
  assert.equal(eventTrack.isLive, true);
  assert.equal(eventTrack.eventType, MESSAGES_EVENT_TYPE);
  assert.equal(eventTrack.mimeType, "application/json");
  // depends は event timeline が対応するメディアのトラック名 (§8.3)
  assert.deepEqual(eventTrack.depends, ["audio", "video"]);
});

// depends は同時に配信するメディアトラックだけを載せる (§8.3)。
// 映像だけ / 音声だけの配信では、そのトラック名だけになる
test("buildPublisherCatalog: event timeline の depends は配信するメディアトラックだけになる", () => {
  const videoOnly = buildPublisherCatalog({ video: makeVideoCatalogOptions() });
  assert.deepEqual(videoOnly.tracks.find((track) => track.packaging === "eventtimeline")?.depends, [
    "video",
  ]);

  const audioOnly = buildPublisherCatalog({ audio: makeAudioCatalogOptions() });
  assert.deepEqual(audioOnly.tracks.find((track) => track.packaging === "eventtimeline")?.depends, [
    "audio",
  ]);
});

// ============================================================================
// Catalog の targetLatency / renderGroup (draft-ietf-moq-msf-02 §5.2.9 / §5.2.12)
// ============================================================================

/**
 * 検証用の映像トラックの設定 (画面の既定値と同じ組み合わせ)
 */
function makeVideoCatalogOptions(): PublisherVideoCatalogOptions {
  return {
    trackName: "video",
    codec: "vp8",
    width: VIDEO_WIDTH,
    height: VIDEO_HEIGHT,
    framerate: VIDEO_FRAMERATE,
    bitrate: VIDEO_BITRATE,
  };
}

/**
 * テスト用の HEVCDecoderConfigurationRecord (hvcC) を作る
 *
 * profile 1 / level 4 / Main tier / constraint B0 で、VPS / SPS / PPS を 1 つずつ
 * 持つ。NAL unit 自体はヘッダーと短い payload だけであり、デコードには使わない。
 * level は getCatalogCodec("h265") が返す 3.1 とあえて変えて、videoInit による上書きを
 * 確認できるようにする。
 */
function makeHevcHvcCFixture(): Uint8Array {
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
    120,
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

/**
 * 検証用の音声トラックの設定 (画面の既定値と同じ組み合わせ)
 */
function makeAudioCatalogOptions(): PublisherAudioCatalogOptions {
  return { trackName: "audio", codec: "opus", bitrate: 64000, sampleRate: 48000, channels: 2 };
}

// draft-ietf-moq-msf-02 §5.2.9: 同じ render group と alternate group の track は同一の
// targetLatency でなければならない MUST。publisher は値 1 つから音声と映像の両方の track に
// 同じ値を載せる。§5.2.12: 同じ renderGroup の track は同時に描画する SHOULD。
// 受信側の検証 (src/msf/catalogTrackValidation.ts) を通ることも wire format の往復で固定する
test("buildPublisherCatalog: targetLatency と renderGroup を音声と映像の両方の track に載せる", () => {
  const catalog = buildPublisherCatalog({
    video: makeVideoCatalogOptions(),
    audio: makeAudioCatalogOptions(),
    targetLatency: 100,
    renderGroup: 1,
  });

  assert.deepEqual(
    catalog.tracks.map((track) => track.role),
    // 画面 (Tracks カード) が Audio → Video の順に並べるため、catalog も同じ順に積む。
    // event timeline はメディアを描画しないため末尾に積む
    ["audio", "video", "eventtimeline"],
  );
  for (const track of catalog.tracks.filter((candidate) => candidate.role !== "eventtimeline")) {
    assert.equal(track.targetLatency, 100);
    assert.equal(track.renderGroup, 1);
  }
  // event timeline トラックには targetLatency / renderGroup を載せない
  const eventTrack = catalog.tracks.find((track) => track.role === "eventtimeline");
  assert.isUndefined(eventTrack?.targetLatency);
  assert.isUndefined(eventTrack?.renderGroup);

  // 送信したバイト列を購読側が読み戻しても値が残る
  const decoded = decodeCatalogMessage(encodeCatalog(catalog));
  if (!("version" in decoded)) {
    throw new Error("full catalog を期待したが delta update だった");
  }
  assert.deepEqual(decoded, catalog);
});

// draft-ietf-moq-msf-02 §5.2.9: 宣言が無く isLive が true のときは購読側が表示の遅れを
// 選んでよい MAY。未指定のときはキーを載せず、購読側のフォールバックの経路にする
test("buildPublisherCatalog: 未指定のときは targetLatency と renderGroup を載せない", () => {
  const catalog = buildPublisherCatalog({
    video: makeVideoCatalogOptions(),
    audio: makeAudioCatalogOptions(),
  });

  for (const track of catalog.tracks) {
    assert.isFalse("targetLatency" in track);
    assert.isFalse("renderGroup" in track);
    assert.isUndefined(track.targetLatency);
    assert.isUndefined(track.renderGroup);
  }
});

// 非有限値は JSON.stringify が null に落ち、購読側の検証
// (src/msf/catalogTrackValidation.ts) が typeof null !== "number" で例外にする。
// 画面と URL の設定は許可リストで到達しないが、この純関数は直接呼べるため、
// 符号化の前に拒否する。どのフィールドが原因かはメッセージから読み取れる
test("buildPublisherCatalog: targetLatency の非有限値を拒否する", () => {
  for (const targetLatency of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(
      () => buildPublisherCatalog({ video: makeVideoCatalogOptions(), targetLatency }),
      /targetLatency must be finite/,
    );
  }
});

// renderGroup の整数性は decode 側で見ないため、encode 側が整数性を守る唯一の防波堤になる。
// 0 は有効値であり、検証を偽値で書くと落ちるため、0 が通ることもあわせて固定する
test("buildPublisherCatalog: renderGroup の非有限値と非整数を拒否し、0 は通す", () => {
  assert.throws(
    () => buildPublisherCatalog({ video: makeVideoCatalogOptions(), renderGroup: Number.NaN }),
    /renderGroup must be finite/,
  );
  assert.throws(
    () => buildPublisherCatalog({ video: makeVideoCatalogOptions(), renderGroup: 1.5 }),
    /renderGroup must be an integer/,
  );

  const catalog = buildPublisherCatalog({ video: makeVideoCatalogOptions(), renderGroup: 0 });
  assert.equal(catalog.tracks.length, 2);
  const videoTrack = catalog.tracks.find((track) => track.role === "video");
  assert.equal(videoTrack?.renderGroup, 0);
});

// buildPublisherCatalog への配線は接続を要する startPublishing を経由するため単体テストで
// 観測できない (モックは使えない)。画面と URL の設定 (未指定は null) を
// PublisherCatalogOptions へ写す純関数を検証する
test("buildPublisherCatalogOptions: 未指定 (null) の項目はキーを落とす", () => {
  assert.deepEqual(
    buildPublisherCatalogOptions({
      video: null,
      audio: null,
      targetLatency: null,
      renderGroup: null,
      authInfo: null,
    }),
    {},
  );

  // 映像だけを配信するときは audio のキーを載せない (exactOptionalPropertyTypes)、
  // targetLatency / renderGroup の未指定もキーを載せない
  const videoOnly = buildPublisherCatalogOptions({
    video: makeVideoCatalogOptions(),
    audio: null,
    targetLatency: null,
    renderGroup: null,
    authInfo: null,
  });
  assert.isFalse("audio" in videoOnly);
  assert.isFalse("targetLatency" in videoOnly);
  assert.isFalse("renderGroup" in videoOnly);
  assert.isFalse("authInfo" in videoOnly);
  assert.deepEqual(videoOnly.video, makeVideoCatalogOptions());
});

// 0 ms と renderGroup の 0 はどちらも有効な指定であるため、null (未指定) と区別して残す
test("buildPublisherCatalogOptions: targetLatency と renderGroup の 0 は未指定と区別して残す", () => {
  const options = buildPublisherCatalogOptions({
    video: makeVideoCatalogOptions(),
    audio: makeAudioCatalogOptions(),
    targetLatency: 0,
    renderGroup: 0,
    authInfo: null,
  });

  assert.equal(options.targetLatency, 0);
  assert.equal(options.renderGroup, 0);

  // 残した値がそのまま映像と音声の track に載る (event timeline には載せない)
  const catalog = buildPublisherCatalog(options);
  for (const track of catalog.tracks.filter((candidate) => candidate.role !== "eventtimeline")) {
    assert.equal(track.targetLatency, 0);
    assert.equal(track.renderGroup, 0);
  }
});

// draft-ietf-moq-msf-02 §5.2.42: authInfo は track の認可が必要なことを視聴側に示す。
// 指定した authInfo は音声、映像、event timeline のすべての track に載る。視聴側は
// authInfo のある track の SUBSCRIBE にトークンを付けるため (§11.5.1 / §11.5.3)、
// event timeline だけ載せ忘れると、その SUBSCRIBE だけがトークン無しになる
test("buildPublisherCatalog: 指定した authInfo を音声、映像、event timeline の track に載せる", () => {
  const catalog = buildPublisherCatalog({
    video: makeVideoCatalogOptions(),
    audio: makeAudioCatalogOptions(),
    authInfo: { cat: "%cat%" },
  });

  assert.deepEqual(
    catalog.tracks.map((track) => track.role),
    ["audio", "video", "eventtimeline"],
  );
  for (const track of catalog.tracks) {
    assert.deepEqual(track.authInfo, { cat: "%cat%" });
  }

  // 指定しないときはどの track にもキーを作らない
  const withoutAuthInfo = buildPublisherCatalog({
    video: makeVideoCatalogOptions(),
    audio: makeAudioCatalogOptions(),
  });
  for (const track of withoutAuthInfo.tracks) {
    assert.isFalse("authInfo" in track);
  }
});

// トラックを 1 つも配信しない設定でも、この純関数はトラックを増やさない。
// targetLatency / renderGroup は宣言であり、載せる相手の track を勝手に作らない
// (トラックが無い catalog を buildPublisherCatalog が throw する既存の挙動は
// 「buildPublisherCatalog: 映像も音声も省略すると throw する」で確認している)
test("buildPublisherCatalogOptions: トラックの無い設定ではトラックのキーを足さない", () => {
  const options = buildPublisherCatalogOptions({
    video: null,
    audio: null,
    targetLatency: 100,
    renderGroup: 1,
    authInfo: null,
  });

  assert.isFalse("video" in options);
  assert.isFalse("audio" in options);
  // 指定した宣言だけが残る
  assert.deepEqual(options, { targetLatency: 100, renderGroup: 1 });
});

// ============================================================================
// 設定から Catalog の入力を組み立てる配線
// ============================================================================

/**
 * Catalog の入力の組み立てが読む設定の signal を既定値へ戻す
 *
 * 設定の signal もモジュールスコープで共有されるため、テストの前後で
 * devtools/src/signals/connectionSettings.ts の初期値へ戻し、他のテストへ持ち越さない。
 */
function resetCatalogSettings(): void {
  settings.videoSource.value = "dummy";
  settings.videoTrackName.value = "video";
  settings.audioTrackName.value = "audio";
  settings.codec.value = "vp8";
  settings.resolution.value = "1280x720";
  settings.framerate.value = 30;
  settings.bitrate.value = 2_000_000;
  settings.audioSource.value = "dummy";
  settings.audioCodec.value = "opus";
  settings.audioBitrate.value = 64_000;
  settings.audioSampleRate.value = 48_000;
  settings.audioChannels.value = 2;
  settings.packaging.value = "loc";
  settings.targetLatency.value = null;
  settings.renderGroup.value = null;
  settings.authorizationTokenType.value = "0";
  settings.authorizationTokenValue.value = "";
  settings.authorizationTokenBase64.value = "";
  settings.authorizationTokenAliasType.value = "useValue";
  settings.authorizationTokenAlias.value = "0";
}

// draft-ietf-moq-msf-02 §5.2.9: 宣言が無く isLive が true のときは購読側が表示の遅れを
// 選んでよい MAY。未指定 (null) のときにキーを作ると、この MAY の経路が消えて購読側が
// 0 ms の宣言として扱う。0 ms と renderGroup の 0 はどちらも有効な指定であるため、0 は
// 未指定と同じ扱いにせず 0 のまま残す。signal を直接書き換え、未指定と 0 がそのまま
// buildPublisherCatalogOptions へ渡ることを確かめる (キーを落とす判断そのものは委譲先の
// buildPublisherCatalogOptions のテストが固定する)
test("buildPublisherCatalogOptionsFromSettings: 未指定 (null) と 0 を区別して渡す", () => {
  resetCatalogSettings();
  try {
    settings.targetLatency.value = null;
    settings.renderGroup.value = null;

    const unspecified = buildPublisherCatalogOptionsFromSettings({
      sampleRate: 48000,
      channels: 2,
    });

    assert.isFalse("targetLatency" in unspecified);
    assert.isFalse("renderGroup" in unspecified);
    // トラックの設定は既定値のまま載る (未指定でも映像と音声のトラックは落とさない)
    assert.deepEqual(unspecified.video, makeVideoCatalogOptions());
    assert.deepEqual(unspecified.audio, makeAudioCatalogOptions());

    settings.targetLatency.value = 0;
    settings.renderGroup.value = 0;

    const zero = buildPublisherCatalogOptionsFromSettings({ sampleRate: 48000, channels: 2 });

    assert.isTrue("targetLatency" in zero);
    assert.isTrue("renderGroup" in zero);
    assert.equal(zero.targetLatency, 0);
    assert.equal(zero.renderGroup, 0);
  } finally {
    resetCatalogSettings();
  }
});

// 指定した値は音声と映像の両方の track に同じ値で載る (draft-ietf-moq-msf-02 §5.2.9 の
// MUST / §5.2.12)。値 1 つから両方の track を作るため、track ごとに値がずれない
test("buildPublisherCatalogOptionsFromSettings: 指定した 100 ms と renderGroup 1 を載せる", () => {
  resetCatalogSettings();
  try {
    settings.targetLatency.value = 100;
    settings.renderGroup.value = 1;

    const options = buildPublisherCatalogOptionsFromSettings({ sampleRate: 48000, channels: 2 });

    assert.equal(options.targetLatency, 100);
    assert.equal(options.renderGroup, 1);

    const catalog = buildPublisherCatalog(options);
    assert.equal(catalog.tracks.length, 3);
    for (const track of catalog.tracks.filter((candidate) => candidate.role !== "eventtimeline")) {
      assert.equal(track.targetLatency, 100);
      assert.equal(track.renderGroup, 1);
    }
  } finally {
    resetCatalogSettings();
  }
});

// 画面と URL の設定がそのまま Catalog の入力になる。解像度は "WIDTHxHEIGHT" の文字列から
// 数値へ、音声のサンプルレートとチャンネル数は設定ではなく実際に取れた音の形式を使う
// (マイクではデバイスが決めるため)。配信しないトラックのキーは作らない
test("buildPublisherCatalogOptionsFromSettings: 映像と音声の設定と、取れた音の形式を反映する", () => {
  resetCatalogSettings();
  try {
    settings.videoTrackName.value = "main";
    settings.audioTrackName.value = "mic";
    settings.resolution.value = "640x360";
    settings.framerate.value = 15;
    settings.bitrate.value = 1_000_000;
    settings.audioCodec.value = "aac";
    settings.audioBitrate.value = 128_000;
    settings.audioSource.value = "microphone";

    // 映像の入力が None のときは映像トラックを載せない (音声だけの配信)
    settings.videoSource.value = "none";
    const audioOnly = buildPublisherCatalogOptionsFromSettings({ sampleRate: 16000, channels: 1 });
    assert.isFalse("video" in audioOnly);
    assert.deepEqual(audioOnly.audio, {
      trackName: "mic",
      codec: "aac",
      bitrate: 128_000,
      sampleRate: 16000,
      channels: 1,
    });

    // 音声を用意できなかったときは音声トラックを載せない (映像の設定はそのまま載る)
    settings.videoSource.value = "camera";
    const videoOnly = buildPublisherCatalogOptionsFromSettings(null);
    assert.isFalse("audio" in videoOnly);
    assert.deepEqual(videoOnly.video, {
      trackName: "main",
      codec: "vp8",
      width: 640,
      height: 360,
      framerate: 15,
      bitrate: 1_000_000,
    });
  } finally {
    resetCatalogSettings();
  }
});

// ============================================================================
// 音声の Audio Config
// ============================================================================

// draft-ietf-moq-loc-05 §2.3.3.1 (Audio Config): AAC の AudioSpecificConfig は
// 同じ値を毎 Object 送らない。opus は description を持たないため何も載らない
test("resolveAudioConfigToSend: 初回と変更時だけ Audio Config を載せる", () => {
  const description = new Uint8Array([0x11, 0x90]);

  const first = resolveAudioConfigToSend(null, description, false);
  assert.deepEqual(first.config, description);
  assert.deepEqual(first.next, description);
  // 保持値は複製する (呼び出し側が元の配列を書き換えても影響しない)
  assert.notStrictEqual(first.next, description);
  assert.equal(first.resendNext, false);

  // 同じ値は載せず、保持値も変えない
  const same = resolveAudioConfigToSend(first.next, new Uint8Array([0x11, 0x90]), false);
  assert.equal(same.config, undefined);
  assert.deepEqual(same.next, first.next);
  assert.equal(same.resendNext, false);

  // 変化したら載せて保持値を更新する
  const changed = resolveAudioConfigToSend(first.next, new Uint8Array([0x12, 0x08]), false);
  assert.deepEqual(changed.config, new Uint8Array([0x12, 0x08]));
  assert.deepEqual(changed.next, new Uint8Array([0x12, 0x08]));

  // description が無い (opus) ときは載せず、保持値もそのままにする
  const opus = resolveAudioConfigToSend(first.next, undefined, false);
  assert.equal(opus.config, undefined);
  assert.deepEqual(opus.next, first.next);
  assert.equal(opus.resendNext, false);
});

// WebCodecs は description を configure 後の最初の chunk にしか付けないため、
// 後から接続した購読者へは保持している値を送り直す (音声には keyframe が無い)
test("resolveAudioConfigToSend: 送り直し要求で保持している Audio Config を載せ直す", () => {
  const description = new Uint8Array([0x11, 0x90]);
  const sent = resolveAudioConfigToSend(null, description, false);

  // 通常の chunk (description なし) では載らない
  const next = resolveAudioConfigToSend(sent.next, undefined, false);
  assert.equal(next.config, undefined);

  // 送り直し要求があると保持値を載せ直し、要求は解消する
  const resend = resolveAudioConfigToSend(next.next, undefined, true);
  assert.deepEqual(resend.config, new Uint8Array([0x11, 0x90]));
  assert.deepEqual(resend.next, new Uint8Array([0x11, 0x90]));
  assert.equal(resend.resendNext, false);

  // 保持する値が無いまま要求された場合は、次に description が現れるまで要求を残す
  const pending = resolveAudioConfigToSend(null, undefined, true);
  assert.equal(pending.config, undefined);
  assert.equal(pending.next, null);
  assert.equal(pending.resendNext, true);

  // 新しい description が現れればそれを載せ、要求は解消する
  const arrived = resolveAudioConfigToSend(pending.next, new Uint8Array([0x12, 0x08]), true);
  assert.deepEqual(arrived.config, new Uint8Array([0x12, 0x08]));
  assert.equal(arrived.resendNext, false);
});

// 音声の配信可否は Catalog を作る前に判定する。MediaStreamTrackProcessor は音声の
// 取り出しに必須で、未実装の環境で配信開始後に throw すると映像の配信まで止まる。
// Node には MediaStreamTrackProcessor が無いため、未対応環境の結果をここで固定できる
test("resolveAudioPublishable: 非対応環境と無効設定では false を返す", () => {
  assert.equal(resolveAudioPublishable("none"), false);
  assert.equal(resolveAudioPublishable("dummy"), false);
  assert.equal(resolveAudioPublishable("microphone"), false);
});

// datagram で送った音声 Object の送信の遅れを記録する。datagram は完了が返らないため、
// 書き込みの直後を完了として記録する (ライブラリの sendAudioFrameFireAndForget と同じ扱い)。
// 記録しないと sendLagMs / maxSendLagMs が datagram の経路では常に null のままになり、
// 受信側の到着の遅れを配信側と経路に分けられない (2026-10-16 の調査で実際に穴になった)
test("recordAudioDatagramSent: datagram でも送信の遅れを記録する", () => {
  const catchUp = new AudioPublishCatchUp();
  const nowMs = 500;
  // 120 ms 前に撮った音を、いま送った
  const capturedWallClockMs = performance.timeOrigin + nowMs - 120;
  const locTimestampMicros = BigInt(Math.round(capturedWallClockMs * 1_000));

  recordAudioDatagramSent(
    catchUp,
    { timestampMicros: 1_000_000, locTimestampMicros, durationMicros: 20_000 },
    nowMs,
  );

  const snapshot = catchUp.snapshot();
  assert.closeTo(snapshot.sendLagMs ?? 0, 120, 0.01, "撮ってから送るまでの遅れを記録すること");
  assert.closeTo(snapshot.maxSendLagMs ?? 0, 120, 0.01, "最大にも出ること");
  // 完了を待たない (待てない) ため、送信キューには残らない
  assert.equal(snapshot.sendQueueFrames, 0, "投入の直後に完了にすること");
  assert.equal(snapshot.sendQueueMs, 0, "送信キューの長さは残らないこと");
});

// 長さが分からない chunk でも記録できる (送信キューの長さを 0 として数える)
test("recordAudioDatagramSent: 長さが分からなくても記録する", () => {
  const catchUp = new AudioPublishCatchUp();
  const nowMs = 1_000;
  const locTimestampMicros = BigInt(Math.round((performance.timeOrigin + nowMs - 20) * 1_000));

  recordAudioDatagramSent(
    catchUp,
    { timestampMicros: 2_000_000, locTimestampMicros, durationMicros: null },
    nowMs,
  );

  assert.closeTo(catchUp.snapshot().sendLagMs ?? 0, 20, 0.01);
});

// 接続の設定から組み立てる SETUP のトークンが C4M のトークン (CAT、Token Type 1) のときだけ
// authInfo を載せる (catalogAuthInfoForSetupToken)。トークンそのものではなく、fragment の
// `cat` を指す変数参照を載せる。CAT 以外の Token Type と、トークンが無い設定では載せない
test("buildPublisherCatalogOptionsFromSettings: SETUP のトークンが CAT のときだけ authInfo を載せる", () => {
  resetCatalogSettings();
  try {
    settings.authorizationTokenType.value = "1";
    settings.authorizationTokenValue.value = "token";
    const withCat = buildPublisherCatalogOptionsFromSettings({ sampleRate: 48000, channels: 2 });
    assert.deepEqual(withCat.authInfo, { cat: "%cat%" });

    // Token Type 0 (out-of-band) は CAT ではない
    settings.authorizationTokenType.value = "0";
    const withOther = buildPublisherCatalogOptionsFromSettings({ sampleRate: 48000, channels: 2 });
    assert.isFalse("authInfo" in withOther);

    // Token Value が空なら SETUP にトークンを載せないため、authInfo も載せない
    settings.authorizationTokenType.value = "1";
    settings.authorizationTokenValue.value = "";
    const withoutToken = buildPublisherCatalogOptionsFromSettings({
      sampleRate: 48000,
      channels: 2,
    });
    assert.isFalse("authInfo" in withoutToken);
  } finally {
    resetCatalogSettings();
  }
});

// ============================================================================
// Tracks カードに出す catalog の宣言 (buildPublisherTrackDeclarations)
// ============================================================================

// 接続設定の Tracks カードは、配信で送る catalog の値をそのまま出す。宣言の組み立てを
// 画面と配信で別々に書くと、画面で見た値と実際に送る値がずれる。同じ関数を使い、
// buildPublisherCatalog が送る tracks が宣言と同じ並び (音声 → 映像 → event timeline) で
// あることを固定する
test("buildPublisherTrackDeclarations: 宣言は buildPublisherCatalog が送る catalog と一致する", () => {
  const options: PublisherCatalogOptions = {
    video: makeVideoCatalogOptions(),
    audio: makeAudioCatalogOptions(),
    targetLatency: 100,
    renderGroup: 1,
    authInfo: { cat: "%cat%" },
  };

  const declarations = buildPublisherTrackDeclarations(options);

  assert.deepEqual(buildPublisherCatalog(options).tracks, [
    declarations.audio,
    declarations.video,
    declarations.event,
  ]);
});

// Tracks カードはトラック名が空でも、警告と並べて宣言を出し続ける。名前の検証
// (draft-ietf-moq-msf-02 §5.2.3) は配信の直前 (buildPublisherCatalog) だけが行う
test("buildPublisherTrackDeclarations: トラック名を検証せず、宣言だけを組み立てる", () => {
  // 空名でも宣言は組み立てる。画面は「空です」の警告を出し、配信は開始しない
  const emptyVideoName: PublisherCatalogOptions = {
    video: { ...makeVideoCatalogOptions(), trackName: "" },
    audio: makeAudioCatalogOptions(),
  };
  assert.equal(buildPublisherTrackDeclarations(emptyVideoName).video?.name, "");
  assert.throws(
    () => buildPublisherCatalog(emptyVideoName),
    /track name must not be empty per draft-ietf-moq-msf-02 §5\.2\.3/,
  );

  // 同名でも宣言は組み立てる。depends には同じ名前が 2 つ載る
  const duplicateNames: PublisherCatalogOptions = {
    video: { ...makeVideoCatalogOptions(), trackName: "same" },
    audio: { ...makeAudioCatalogOptions(), trackName: "same" },
  };
  assert.deepEqual(buildPublisherTrackDeclarations(duplicateNames).event.depends, ["same", "same"]);
  assert.throws(
    () => buildPublisherCatalog(duplicateNames),
    /track names must be unique per namespace per draft-ietf-moq-msf-02 §5\.2\.3/,
  );
});

// 広告しないトラックは catalog に載らないため、宣言も無い (null)。Tracks カードは行を
// 描かず、上の Advertised の行が理由を出す。event timeline は常に載せるが、depends には
// 実際に広告するメディアトラックの名前だけが残る
test("buildPublisherTrackDeclarations: 配信しないトラックは null になり、depends から消える", () => {
  const videoOnly = buildPublisherTrackDeclarations({ video: makeVideoCatalogOptions() });
  assert.isNull(videoOnly.audio);
  assert.deepEqual(videoOnly.event.depends, ["video"]);

  const audioOnly = buildPublisherTrackDeclarations({ audio: makeAudioCatalogOptions() });
  assert.isNull(audioOnly.video);
  assert.deepEqual(audioOnly.event.depends, ["audio"]);

  // どちらも配信しないときはメディアトラックの名前が無い (buildPublisherCatalog は throw する)
  const none = buildPublisherTrackDeclarations({});
  assert.isNull(none.audio);
  assert.isNull(none.video);
  assert.deepEqual(none.event.depends, []);
});

// Tracks カードの宣言は、下の Audio / Video / Catalog カードの設定から組み立てる。
// 音声の samplerate / channelConfig だけは、実際に取れた形式が分かっていればそちらを使う
// (utils/publishTracks.ts の resolveDeclarationAudioFormat)。マイクはデバイスが決めた形式を
// 返すため、設定の Sample Rate / Channels と異なることがある
test("buildPublisherTrackDeclarations: 画面の設定と実際に取れた音の形式を宣言に反映する", () => {
  resetCatalogSettings();
  try {
    settings.resolution.value = "640x360";
    settings.framerate.value = 15;
    settings.bitrate.value = 1_000_000;
    settings.audioBitrate.value = 96_000;
    settings.targetLatency.value = 100;
    settings.renderGroup.value = 1;
    // Audio カードの Sample Rate / Channels (要求値)
    const requested = {
      sampleRate: settings.audioSampleRate.value,
      channels: settings.audioChannels.value,
    };

    // まだ音声を取れていないときは要求値で出す
    const beforeCapture = buildPublisherTrackDeclarations(
      buildPublisherCatalogOptionsFromSettings(resolveDeclarationAudioFormat(null, requested)),
    );
    assert.equal(beforeCapture.audio?.samplerate, 48_000);
    assert.equal(beforeCapture.audio?.channelConfig, "2");
    assert.equal(beforeCapture.audio?.bitrate, 96_000);
    // targetLatency / renderGroup は音声と映像の両方の宣言に載る (§5.2.9 / §5.2.12)
    assert.equal(beforeCapture.audio?.targetLatency, 100);
    assert.equal(beforeCapture.audio?.renderGroup, 1);
    assert.equal(beforeCapture.video?.targetLatency, 100);
    assert.equal(beforeCapture.video?.renderGroup, 1);
    // 映像は Video カードの設定がそのまま載る
    assert.equal(beforeCapture.video?.width, 640);
    assert.equal(beforeCapture.video?.height, 360);
    assert.equal(beforeCapture.video?.framerate, 15);
    assert.equal(beforeCapture.video?.bitrate, 1_000_000);

    // 実際に取れた形式が分かっているときはそちらを出す
    const afterCapture = buildPublisherTrackDeclarations(
      buildPublisherCatalogOptionsFromSettings(
        resolveDeclarationAudioFormat({ sampleRate: 16_000, channels: 1 }, requested),
      ),
    );
    assert.equal(afterCapture.audio?.samplerate, 16_000);
    assert.equal(afterCapture.audio?.channelConfig, "1");
  } finally {
    resetCatalogSettings();
  }
});

// ============================================================================
// LOCMAF の CMSF catalog
// ============================================================================

// packaging は指定があるときだけ options に載せる。既定の LOC は key を落とし、
// 画面と URL の設定 (null) と同じように「未指定」として扱う
test("buildPublisherCatalogOptions: packaging を指定したときだけ options に載せる", () => {
  const unspecified = buildPublisherCatalogOptions({
    video: null,
    audio: null,
    targetLatency: null,
    renderGroup: null,
    authInfo: null,
  });
  assert.isFalse("packaging" in unspecified);

  const locmaf = buildPublisherCatalogOptions({
    video: makeVideoCatalogOptions(),
    audio: null,
    targetLatency: null,
    renderGroup: null,
    authInfo: null,
    packaging: "locmaf",
  });
  assert.equal(locmaf.packaging, "locmaf");
});

test("buildPublisherCatalogOptionsFromSettings: packaging signal を options に渡す", () => {
  resetCatalogSettings();
  try {
    settings.packaging.value = "locmaf";
    const options = buildPublisherCatalogOptionsFromSettings({
      sampleRate: 48000,
      channels: 2,
    });
    assert.equal(options.packaging, "locmaf");
  } finally {
    resetCatalogSettings();
  }
});

// LOCMAF の track は packaging を locmaf にし、LOCMAF の version を packagingMetadata に、
// CMAF Header を指す initDataList の id を initRef に載せる
// (draft-einarsson-moq-locmaf-02 §5)。event timeline は MSF のまま残る
test("buildPublisherTrackDeclarations: locmaf の宣言に version と initRef を載せる", () => {
  const declarations = buildPublisherTrackDeclarations({
    video: makeVideoCatalogOptions(),
    audio: makeAudioCatalogOptions(),
    packaging: "locmaf",
  });
  assert.equal(declarations.audio?.packaging, "locmaf");
  assert.equal(declarations.audio?.packagingMetadata, "version=0.4");
  assert.equal(declarations.audio?.initRef, "init-audio");
  assert.equal(declarations.video?.packaging, "locmaf");
  assert.equal(declarations.video?.packagingMetadata, "version=0.4");
  assert.equal(declarations.video?.initRef, "init-video");
  assert.equal(declarations.event.packaging, "eventtimeline");

  // LOCMAF の track を含む catalog は MSF の buildPublisherCatalog では作らない
  assert.throws(
    () =>
      buildPublisherCatalog({
        video: makeVideoCatalogOptions(),
        packaging: "locmaf",
      }),
    /buildPublisherCatalog cannot build a locmaf catalog/,
  );
});

// initDataList の inline data は track ごとの CMAF Header を Base64 にしたもの。
// track の initRef と initDataList の id がずれると、購読側が CMAF Header を解決できない
test("buildPublisherLocmafCatalog: CMAF Header を initDataList に載せ、track の initRef が指す", () => {
  const result = buildPublisherLocmafCatalog({
    video: makeVideoCatalogOptions(),
    audio: makeAudioCatalogOptions(),
  });

  assert.equal(result.catalog.version, "draft-02");
  assert.deepEqual(
    result.catalog.tracks.map((track) => track.role),
    ["audio", "video", "eventtimeline"],
  );
  const audioTrack = result.catalog.tracks[0];
  const videoTrack = result.catalog.tracks[1];
  assert.equal(audioTrack?.packaging, "locmaf");
  assert.equal(audioTrack?.packagingMetadata, "version=0.4");
  assert.equal(audioTrack?.initRef, "init-audio");
  assert.equal(videoTrack?.packaging, "locmaf");
  assert.equal(videoTrack?.packagingMetadata, "version=0.4");
  assert.equal(videoTrack?.initRef, "init-video");

  const expectedAudio = CMAF.buildCmafHeader({
    trackId: 1,
    timescale: LOCMAF_TRACK_TIMESCALE,
    track: {
      kind: "audio",
      codec: "opus",
      sampleRate: 48_000,
      channelCount: 2,
    },
  });
  const expectedVideo = CMAF.buildCmafHeader({
    trackId: 1,
    timescale: LOCMAF_TRACK_TIMESCALE,
    track: {
      kind: "video",
      codec: "vp8",
      width: VIDEO_WIDTH,
      height: VIDEO_HEIGHT,
    },
  });
  const initDataList = result.catalog.initDataList ?? [];
  assert.deepEqual(
    initDataList.map((entry) => entry.id),
    ["init-audio", "init-video"],
  );
  assert.equal(initDataList[0]?.type, "inline");
  assert.equal(initDataList[0]?.data, CMSF.encodeInlineInitData(expectedAudio.bytes));
  assert.equal(initDataList[1]?.type, "inline");
  assert.equal(initDataList[1]?.data, CMSF.encodeInlineInitData(expectedVideo.bytes));
  assert.deepEqual(result.audioTrackInfo, expectedAudio.trackInfo);
  assert.deepEqual(result.videoTrackInfo, expectedVideo.trackInfo);
  assert.equal(result.audioTrackInfo?.timescale, LOCMAF_TRACK_TIMESCALE);
  assert.equal(result.videoTrackInfo?.isVideo, true);

  // 送る bytes は、initDataList を含む JSON として読める
  const json = JSON.parse(new TextDecoder().decode(result.bytes)) as {
    tracks: Array<{ packaging: string }>;
    initDataList: unknown[];
  };
  assert.deepEqual(
    json.tracks.map((track) => track.packaging),
    ["locmaf", "locmaf", "eventtimeline"],
  );
  assert.equal(json.initDataList.length, 2);
});

test("buildPublisherLocmafCatalog: 音声だけ / 映像だけの initDataList を作る", () => {
  const audioOnly = buildPublisherLocmafCatalog({ audio: makeAudioCatalogOptions() });
  assert.deepEqual(
    audioOnly.catalog.initDataList?.map((entry) => entry.id),
    ["init-audio"],
  );
  assert.isNull(audioOnly.videoTrackInfo);
  assert.isNotNull(audioOnly.audioTrackInfo);

  const videoOnly = buildPublisherLocmafCatalog({ video: makeVideoCatalogOptions() });
  assert.deepEqual(
    videoOnly.catalog.initDataList?.map((entry) => entry.id),
    ["init-video"],
  );
  assert.isNull(videoOnly.audioTrackInfo);
  assert.isNotNull(videoOnly.videoTrackInfo);
});

test("buildPublisherLocmafCatalog: 送る bytes を CMSF decoder で読み、initData を解決できる", () => {
  const result = buildPublisherLocmafCatalog({
    video: { ...makeVideoCatalogOptions(), codec: "vp9" },
    audio: makeAudioCatalogOptions(),
  });
  const decoded = CMSF.decodeCmsfCatalog(result.bytes);
  assert.equal(decoded.version, "draft-02");
  const videoTrack = decoded.tracks.find((track) => track.role === "video");
  const audioTrack = decoded.tracks.find((track) => track.role === "audio");
  assert.equal(videoTrack?.packaging, "locmaf");
  assert.equal(audioTrack?.packaging, "locmaf");
  assert.equal(videoTrack?.packagingMetadata, "version=0.4");
  assert.equal(audioTrack?.packagingMetadata, "version=0.4");
  const videoHeader = CMSF.resolveCmsfInlineInitData(decoded, videoTrack?.initRef ?? "");
  const audioHeader = CMSF.resolveCmsfInlineInitData(decoded, audioTrack?.initRef ?? "");
  assert.isAbove(videoHeader.length, 0);
  assert.isAbove(audioHeader.length, 0);
  assert.deepEqual(
    videoTrack?.initRef === undefined
      ? null
      : decoded.initDataList?.find((entry) => entry.id === videoTrack.initRef)?.data,
    CMSF.encodeInlineInitData(videoHeader),
  );
});

// ClearKey で LOCMAF を暗号化して配信するときは、CMAF Header に cenc の保護ボックスと
// tenc.default_KID を書き、catalog の contentProtections と track の参照を同じ KID に
// 揃える。defaultKID は tenc では 16 バイト、catalog では UUID 表記で持つ
// (draft-ietf-moq-cmsf-02 §5.2 / §5.3 / §5.4)。
test("buildPublisherLocmafCatalog: ClearKey を渡すと CMAF Header と catalog を cenc で保護する", () => {
  const defaultKID = Uint8Array.from({ length: 16 }, (_, index) => index + 1);
  const defaultKIDUuid = "01020304-0506-0708-090a-0b0c0d0e0f10";
  const result = buildPublisherLocmafCatalog(
    { video: { ...makeVideoCatalogOptions(), codec: "vp9" }, audio: makeAudioCatalogOptions() },
    undefined,
    { defaultKID, defaultKIDUuid },
  );

  assert.deepEqual(result.catalog.contentProtections, [
    {
      refID: "clearkey",
      defaultKID: [defaultKIDUuid],
      scheme: "cenc",
      drmSystem: { systemID: CMSF.CMSF_CLEARKEY_SYSTEM_ID },
    },
  ]);
  for (const track of result.catalog.tracks.filter(
    (candidate) => candidate.packaging === "locmaf",
  )) {
    assert.deepEqual(track.contentProtectionRefIDs, ["clearkey"]);
  }
  // event timeline は暗号化しない track なので contentProtectionRefIDs を載せない
  const eventTrack = result.catalog.tracks.find((track) => track.role === "eventtimeline");
  assert.isUndefined(eventTrack?.contentProtectionRefIDs);

  for (const initRef of ["init-audio", "init-video"]) {
    const header = CMAF.parseCmafPlaybackHeader(
      CMSF.resolveCmsfInlineInitData(result.catalog, initRef),
    );
    assert.equal(header.protection?.schemeType, "cenc");
    assert.equal(header.protection?.defaultIsProtected, true);
    assert.equal(header.protection?.defaultPerSampleIvSize, 16);
    assert.deepEqual(header.protection?.defaultKID, defaultKID);
  }
  assert.deepEqual(result.audioTrackInfo?.tenc, {
    defaultIsProtected: true,
    defaultPerSampleIvSize: 16,
  });
  assert.deepEqual(result.videoTrackInfo?.tenc, {
    defaultIsProtected: true,
    defaultPerSampleIvSize: 16,
  });

  // 送信する bytes を CMSF decoder で読み戻しても contentProtections が残る
  const decoded = CMSF.decodeCmsfCatalog(result.bytes);
  assert.deepEqual(decoded.contentProtections, result.catalog.contentProtections);
});

test("buildPublisherLocmafCatalog: defaultKID と defaultKIDUuid が食い違うと拒否する", () => {
  const defaultKID = Uint8Array.from({ length: 16 }, (_, index) => index + 1);
  assert.throws(
    () =>
      buildPublisherLocmafCatalog(
        { video: { ...makeVideoCatalogOptions(), codec: "vp9" } },
        undefined,
        {
          defaultKID,
          defaultKIDUuid: "ffffffff-ffff-ffff-ffff-ffffffffffff",
        },
      ),
    /must identify the same key ID/,
  );
});

test("buildPublisherLocmafCatalog: AV1 と H.265 の CMAF Header を作り、未対応の codec を拒否する", () => {
  // AV1 は av01 sample entry と av1C を作れるため、catalog を作成できる
  const av1 = buildPublisherLocmafCatalog({
    video: { ...makeVideoCatalogOptions(), codec: "av1" },
  });
  assert.equal(
    av1.catalog.tracks.find((track) => track.role === "video")?.codec,
    "av01.0.04M.08",
    "AV1 の catalog の codec が av01.0.04M.08 であること",
  );

  // H.265 は最初のキーフレームから得る hvcC が必要。渡せば hvc1 の CMAF Header を作る
  const h265 = buildPublisherLocmafCatalog(
    { video: { ...makeVideoCatalogOptions(), codec: "h265" } },
    {
      codecString: "hvc1.1.6.L120.B0",
      description: makeHevcHvcCFixture(),
    },
  );
  assert.equal(
    h265.catalog.tracks.find((track) => track.role === "video")?.codec,
    "hvc1.1.6.L120.B0",
    "H.265 の catalog の codec が hvcC 由来の値に上書きされること",
  );

  // H.264 など CMAF Header の sample entry を作れない codec では catalog も作らない
  assert.throws(
    () =>
      buildPublisherLocmafCatalog({
        video: { ...makeVideoCatalogOptions(), codec: "h264" },
      }),
    /unsupported video codec "avc1\.42001f"/,
  );
});

test("encodePublisherCatalog: LOC は MSF、LOCMAF は CMSF として encode する", () => {
  const loc = buildPublisherCatalog({ video: makeVideoCatalogOptions() });
  assert.isFalse(isCmsfCatalog(loc));
  assert.deepEqual(Array.from(encodePublisherCatalog(loc)), Array.from(encodeCatalog(loc)));

  const locmaf = buildPublisherLocmafCatalog({ video: makeVideoCatalogOptions() });
  assert.isTrue(isCmsfCatalog(locmaf.catalog));
  assert.deepEqual(Array.from(encodePublisherCatalog(locmaf.catalog)), Array.from(locmaf.bytes));
  // CMSF の catalog は MSF の decoder では読めない (packaging が MSF の Table 5 に無い)
  assert.throws(
    () => decodeCatalogMessage(encodePublisherCatalog(locmaf.catalog)),
    /packaging 'locmaf' is not defined/,
  );
});

test("isLocmafVideoCodec / isLocmafAudioCodec: 対応する codec だけを受理する", () => {
  // CMAF Header 自体は VP8 にも作れるが、Shaka Player の MP4 parser は vp08 を
  // 認識しないため、devtools の LOCMAF 配信では VP9 / AV1 / H.265 だけを受理する
  assert.isFalse(isLocmafVideoCodec("vp8"));
  assert.isTrue(isLocmafVideoCodec("vp9"));
  assert.isTrue(isLocmafVideoCodec("av1"));
  assert.isTrue(isLocmafVideoCodec("h265"));
  assert.isFalse(isLocmafVideoCodec("h264"));
  assert.isTrue(isLocmafAudioCodec("opus"));
  assert.isTrue(isLocmafAudioCodec("aac"));
});

test("assertLocmafCodecSupport: LOCMAF で対応外の映像 codec を接続前に拒否する", () => {
  // LOC では codec の制限を設けない
  assert.doesNotThrow(() => {
    assertLocmafCodecSupport("loc", "camera", "av1", "none", "opus");
  });
  // LOCMAF では Shaka Player の MP4 parser が認識する VP9 / AV1 と、hvcC を使う H.265 を
  // 受理する。VP8 は CMAF Header を作れても再生できないため拒否する
  assert.throws(() => {
    assertLocmafCodecSupport("locmaf", "camera", "vp8", "none", "opus");
  }, /LOCMAF publishing supports VP9, AV1, and H\.265 video, got codec 'vp8'/);
  assert.throws(() => {
    assertLocmafCodecSupport("locmaf", "camera", "h264", "none", "opus");
  }, /LOCMAF publishing supports VP9, AV1, and H\.265 video, got codec 'h264'/);
  assert.doesNotThrow(() => {
    assertLocmafCodecSupport("locmaf", "camera", "vp9", "none", "opus");
  });
  assert.doesNotThrow(() => {
    assertLocmafCodecSupport("locmaf", "camera", "av1", "none", "opus");
  });
  assert.doesNotThrow(() => {
    assertLocmafCodecSupport("locmaf", "camera", "h265", "none", "opus");
  });
  // 映像を広告しない (source が none) ときは映像 codec を検証しない
  assert.doesNotThrow(() => {
    assertLocmafCodecSupport("locmaf", "none", "vp8", "none", "opus");
  });
});

// ============================================================================
// buildPublishStopPlan
// ============================================================================

/**
 * 完了条件: 3 つの止め方で送るメッセージが変わる。
 * draft-ietf-moq-transport-23 §7.5 (A subscriber remains subscribed to a Track at a Relay until
 * it unsubscribes, the upstream publisher terminates the subscription, or the subscription
 * expires.): 止め方によって購読者に届く終了通知が変わるため、段取りをここで固定する。
 */
test("buildPublishStopPlan: 既定は complete catalog と PUBLISH_DONE を送ってセッションを閉じる", () => {
  assert.deepEqual(buildPublishStopPlan("publish-done"), {
    sendCompleteCatalog: true,
    sendPublishDone: true,
    closeSession: true,
    stopSending: true,
    detachEventPublisher: false,
    detachCatalogPublisher: false,
    statusMessage: "Ready to publish",
  });
});

test("buildPublishStopPlan: セッションだけを閉じるときは complete catalog も PUBLISH_DONE も送らない", () => {
  // complete catalog を送ると、止め方の差ではなく catalog の有無で購読者の表示が変わる
  assert.deepEqual(buildPublishStopPlan("close-session"), {
    sendCompleteCatalog: false,
    sendPublishDone: false,
    closeSession: true,
    stopSending: true,
    detachEventPublisher: false,
    detachCatalogPublisher: false,
    statusMessage: "Ready to publish",
  });
});

test("buildPublishStopPlan: 配信だけを止めるときは何も送らずセッションを維持する", () => {
  // 送信の再開経路 (event timeline の PUBLISH と catalog の PUBLISH) も外す
  assert.deepEqual(buildPublishStopPlan("stop-sending"), {
    sendCompleteCatalog: false,
    sendPublishDone: false,
    closeSession: false,
    stopSending: true,
    detachEventPublisher: true,
    detachCatalogPublisher: true,
    statusMessage: "Stopped sending (session kept)",
  });
});

// ============================================================================
// 配信ごとの開始 Group ID
// ============================================================================

/**
 * draft-ietf-moq-msf-02 §6.1: Group ID は track ごとに一意で単調増加することが MUST で
 * あり、配信を再開したときの開始 Group ID は同一 track で以前に publish したどの Group ID
 * よりも大きいことが MUST である。短時間の停止と再開や chunk をまとめて送った後では
 * Date.now() が前回の最大値を上回る保証がないため、単調ガード付きの割当てを 4 つの
 * トラックで共有する
 *
 * 配信の開始 (startPublishing) からの呼び出しは WebTransport と WebCodecs に依存し
 * 単体テストから到達できない (接続の前に検証で失敗する。モックは使わない)。ここでは
 * 払い出しの契約だけを固定する
 */
test("applyPublishStartGroupIds: 4 つのトラックの開始 Group ID を単調ガードから払い出す", () => {
  applyPublishStartGroupIds();
  const first = {
    video: pub.pubCurrentGroup.value,
    audio: pub.pubCurrentAudioGroup.value,
    catalog: pub.catalogGroup.value,
    event: pub.eventGroup.value,
  };
  applyPublishStartGroupIds();
  const second = {
    video: pub.pubCurrentGroup.value,
    audio: pub.pubCurrentAudioGroup.value,
    catalog: pub.catalogGroup.value,
    event: pub.eventGroup.value,
  };

  // 同じトラックの次の配信の開始値は、前回 publish したどの Group ID よりも大きい (§6.1)
  for (const track of ["video", "audio", "catalog", "event"] as const) {
    assert.isAbove(second[track], first[track], `${track} の開始 Group ID が前回を上回っていない`);
  }
  // 共有ガードの実装性質として、同じ配信の中でトラック間の値も重複しない
  // (§6.1 が MUST とするのは track 内の一意性であり、トラック間の重複は許される)
  const all = [...Object.values(first), ...Object.values(second)];
  assert.equal(new Set(all).size, all.length, "トラック間で開始 Group ID が重複している");
});

// ============================================================================
// 送信した Group ID の単調ガードへの追随
// ============================================================================

/**
 * draft-ietf-moq-msf-02 §6.1: 配信を再開したときの開始 Group ID は、同一 track で以前に
 * publish したどの Group ID よりも大きいことを MUST とする。配信中に Group を進める経路
 * (この 2 件は event timeline と complete catalog) は、送った Group ID を単調ガードへ
 * 伝えておかないと、停止 → 再開の開始値が前回の最大値を下回る。
 *
 * 映像と音声と Catalog の送り直しの経路は WebCodecs と実セッションに依存するため
 * 単体テストから駆動できない (ライブラリ側の同じ規則は src/createMediaPublisher.test.ts が
 * 固定している)
 */
test("sendEventMessage: 進めた Group ID を単調ガードへ伝える", async () => {
  resetPublisherSignals();
  const publisher = usePublisher();

  // 他のテストが進めたガードより大きい値にして、追随の有無だけを見る
  const base = 9_500_000_000_000;
  pub.eventGroup.value = base;
  const sent: number[] = [];
  pub.eventPublisher.value = {
    state: "active",
    sendObject: async (params: { groupId: number }) => {
      sent.push(params.groupId);
    },
  } as unknown as Publisher;

  // この検証は「共有ガードが base 未満」という前提に依存する。前提が崩れたら黙って
  // 通さず、ここで落とす
  const guardBefore = allocateInitialGroupId(0) - 1;
  assert.isBelow(guardBefore, base, "共有ガードが base を超えており、この検証は空振りする");

  await publisher.sendEventMessage("hello");

  assert.equal(sent.length, 1, "event timeline のメッセージを送っていない");
  assert.equal(sent[0], base + 1, "払い出した開始値の次の Group で送っていない");
  assert.equal(allocateInitialGroupId(1), base + 2, "送った Group ID を単調ガードへ伝えていない");
});

test("stopPublishing: complete catalog を送るときも単調ガードへ伝える", async () => {
  resetPublisherSignals();
  resetSettingsUsage();
  const publisher = usePublisher();

  const base = 9_600_000_000_000;
  pub.catalogGroup.value = base;
  const sent: number[] = [];
  pub.catalogPublisher.value = {
    state: "active",
    sendObject: async (params: { groupId: number }) => {
      sent.push(params.groupId);
    },
    done: async () => {},
    closeSubgroup: async () => {},
  } as unknown as Publisher;

  const guardBefore = allocateInitialGroupId(0) - 1;
  assert.isBelow(guardBefore, base, "共有ガードが base を超えており、この検証は空振りする");

  const previousStopMode = settings.publishStop.value;
  settings.publishStop.value = "publish-done";
  try {
    await publisher.stopPublishing();

    assert.equal(sent.length, 1, "complete catalog を送っていない");
    assert.equal(sent[0], base + 1, "払い出した開始値の次の Group で送っていない");
    assert.equal(allocateInitialGroupId(1), base + 2, "送った Group ID を単調ガードへ伝えていない");
  } finally {
    settings.publishStop.value = previousStopMode;
    resetPublisherSignals();
  }
});

// ============================================================================
// Subgroup を閉じる (配信だけを止める)
// ============================================================================

/** Subgroup を閉じた回数を記録する最小の Publisher */
function createCloseRecordingPublisher(): { publisher: Publisher; closeCount: () => number } {
  let closeSubgroup = 0;
  const publisher = {
    state: "active",
    closeSubgroup: async () => {
      closeSubgroup++;
    },
  } as unknown as Publisher;
  return { publisher, closeCount: () => closeSubgroup };
}

/**
 * 配信だけを止めるとき (stop-sending) は、セッションと PUBLISH を維持したまま各 track の
 * 開いている Subgroup を閉じる。閉じないと、次の Object を待つ購読側が
 * DATA_STREAM_TIMEOUT (0x12) でセッションを閉じうる (draft-ietf-moq-transport-23 §11.3.2)
 */
test("stopPublishing: 配信だけを止めるときは各 Publisher の Subgroup を閉じる", async () => {
  resetPublisherSignals();
  resetSettingsUsage();
  const publisher = usePublisher();

  const video = createCloseRecordingPublisher();
  const audio = createCloseRecordingPublisher();
  const catalog = createCloseRecordingPublisher();
  const event = createCloseRecordingPublisher();
  pub.publisher.value = video.publisher;
  pub.audioPublisher.value = audio.publisher;
  pub.catalogPublisher.value = catalog.publisher;
  pub.eventPublisher.value = event.publisher;

  const previousStopMode = settings.publishStop.value;
  settings.publishStop.value = "stop-sending";
  try {
    await publisher.stopPublishing();

    assert.equal(video.closeCount(), 1, "映像の Subgroup を閉じていない");
    assert.equal(audio.closeCount(), 1, "音声の Subgroup を閉じていない");
    assert.equal(catalog.closeCount(), 1, "catalog の Subgroup を閉じていない");
    assert.equal(event.closeCount(), 1, "event の Subgroup を閉じていない");
  } finally {
    settings.publishStop.value = previousStopMode;
    resetPublisherSignals();
  }
});

// ============================================================================
// namespace の告知 (PUBLISH_NAMESPACE)
// ============================================================================

/** publishNamespace が呼ばれるまでマイクロタスクを進める */
async function waitForPublishNamespaceCall(session: FakeSession): Promise<void> {
  for (let attempt = 0; attempt < 50 && session.publishNamespaceCalls.length === 0; attempt++) {
    await Promise.resolve();
  }
  assert.equal(session.publishNamespaceCalls.length, 1, "publishNamespace を送っていない");
}

// トグルが無効なときは、Session に PUBLISH_NAMESPACE を要求しない。
// 既定 (false) の配信の挙動を変えないための境界である
test("PublisherNamespaceAnnouncement: 無効なときは publishNamespace を呼ばない", async () => {
  resetPublisherSignals();
  const session = new FakeSession();
  const announcement = new PublisherNamespaceAnnouncement();

  await announcement.start({ session, enabled: false, namespace: ["live"] });

  assert.equal(session.publishNamespaceCalls.length, 0);
});

// 0 フィールドの Track Namespace Prefix はすべての namespace に一致し (§2.4.2)、
// SUBSCRIBE_NAMESPACE では 0 フィールドが全 namespace を意味する (§4.2)。空の namespace を
// 告知すると全 namespace を告知したことになるため、有効でも送らない
test("PublisherNamespaceAnnouncement: namespace が空のときは publishNamespace を呼ばない", async () => {
  resetPublisherSignals();
  const session = new FakeSession();
  const announcement = new PublisherNamespaceAnnouncement();

  await announcement.start({ session, enabled: true, namespace: [] });

  assert.equal(session.publishNamespaceCalls.length, 0);
});

// 配信の開始の最終段 (event timeline の PUBLISH → namespace の告知) を startPublishing と
// 同じ関数で実行する。告知は PUBLISH の往復を終えた後に 1 回だけ送られ、SETUP のトークンを
// PUBLISH と共用する (draft-ietf-moq-msf-02 §11.5.3)。停止では確立した告知の done() を
// 1 回だけ呼ぶ
test("startEventPublisherAndAnnounceNamespace: PUBLISH の後に namespace を 1 回告知し、停止で done() を 1 回呼ぶ", async () => {
  resetPublisherSignals();
  resetSettingsUsage();
  const calls: FakeCallLog = [];
  const authorizationToken = {
    aliasType: AuthorizationTokenAliasType.USE_ALIAS,
    tokenAlias: 1n,
  };
  const session = new FakeSession({ calls, setupAuthorizationToken: authorizationToken });
  pub.pubSession.value = session;
  const publisher = usePublisher();
  __resetLogStateForTest();

  const completion = await startEventPublisherAndAnnounceNamespace(
    session,
    ["live", "room"],
    30_000,
    { announceNamespace: true },
  );

  assert.equal(completion, "started");
  // 最後の PUBLISH (event timeline) が終わってから告知していること。テストが呼び出しを
  // 積むのではなく、FakeSession が受けた実際の呼び出しの順序で固定する
  assert.deepEqual(
    calls,
    ["session.publish", "session.publishNamespace"],
    "event timeline の PUBLISH より前に namespace を告知している",
  );
  assert.equal(session.publishCalls.length, 1);
  assert.equal(session.publishCalls[0]?.trackName, EVENT_TRACK_NAME);
  assert.equal(session.publishNamespaceCalls.length, 1);
  const call = session.publishNamespaceCalls[0];
  assert.deepEqual(call?.namespace, ["live", "room"]);
  // undefined を渡さず、トークンがあるときだけ authorizationToken を載せる
  assert.deepEqual(call?.options, { authorizationToken });
  // 確立した告知の状態を統計に出す
  assert.equal(pub.namespaceAnnouncement.value, "active");
  // 送ったことと受理されたことをログに残す。接続先 (relay の URI) は残さない
  const announcedLog = getLogBuffer().find(
    (entry) => entry.message === "[publisher] [SEND] PUBLISH_NAMESPACE",
  );
  assert.isDefined(announcedLog, "告知の成功ログを残していない");
  assert.deepEqual(announcedLog?.data, { namespace: ["live", "room"] });

  const publication = session.namespacePublications[0];
  if (publication === undefined) {
    throw new Error("publishNamespace が確立していない");
  }
  const previousStopMode = settings.publishStop.value;
  settings.publishStop.value = "publish-done";
  try {
    await publisher.stopPublishing();
  } finally {
    settings.publishStop.value = previousStopMode;
  }

  assert.equal(publication.doneCalls, 1, "停止で告知を撤回していない");
  assert.equal(publication.state, "closed");
  assert.equal(pub.namespaceAnnouncement.value, null);
  // 撤回もログに残す
  const withdrawLog = getLogBuffer().find(
    (entry) => entry.message === "[publisher] [SEND] PUBLISH_NAMESPACE (withdraw)",
  );
  assert.isDefined(withdrawLog, "告知の撤回ログを残していない");
  assert.deepEqual(withdrawLog?.data, { namespace: ["live", "room"] });
  resetPublisherSignals();
});

// 確立前の REQUEST_ERROR は、ライブラリが error コールバックを呼んだ後に Promise を
// reject する。同じ失敗で onError が 2 回通知されないことを固定する
test("PublisherNamespaceAnnouncement: 確立前の失敗は onError を 1 回だけ通知する", async () => {
  resetPublisherSignals();
  const failure = new Error("REQUEST_ERROR: namespace is not supported");
  const session = new FakeSession({ publishNamespaceError: failure });
  const announcement = new PublisherNamespaceAnnouncement();
  const notified: Error[] = [];

  let thrown: unknown = null;
  try {
    await announcement.start({
      session,
      enabled: true,
      namespace: ["live"],
      onError: (error) => notified.push(error),
    });
  } catch (error) {
    thrown = error;
  }

  // 開始の失敗は呼び出し元へ伝わる (開始を止めるかは呼び出し側が決める)
  assert.strictEqual(thrown, failure);
  assert.equal(notified.length, 1);
  assert.strictEqual(notified[0], failure);
  // 確立していないため、告知の状態は active にしない
  assert.equal(pub.namespaceAnnouncement.value, null);
});

// 確立後の stream エラー (RESET_STREAM など) は、同じエラーが繰り返し届いても
// onError を 1 回だけ通知する。配信は続けられる
test("PublisherNamespaceAnnouncement: 確立後のエラーは onError を 1 回だけ通知する", async () => {
  resetPublisherSignals();
  const session = new FakeSession();
  const announcement = new PublisherNamespaceAnnouncement();
  const notified: Error[] = [];
  await announcement.start({
    session,
    enabled: true,
    namespace: ["live"],
    onError: (error) => notified.push(error),
  });

  const call = session.publishNamespaceCalls[0];
  if (call === undefined) {
    throw new Error("publishNamespace が呼ばれていない");
  }
  const failure = new Error("RESET_STREAM");
  call.callbacks?.error?.(failure);
  call.callbacks?.error?.(failure);

  assert.equal(notified.length, 1);
  assert.strictEqual(notified[0], failure);
  await announcement.stop();
});

// コンポーネントの破棄などで確立前に後始末したら、REQUEST_OK の待ちを打ち切る。
// 打ち切りは告知の失敗ではないため onError を通知しない。後から解決した告知は
// done() で閉じ、取り残さない
test("PublisherNamespaceAnnouncement: dispose は確立前の待ちを打ち切り、後から解決した告知を閉じる", async () => {
  resetPublisherSignals();
  const calls: FakeCallLog = [];
  const deferred = createFakeDeferred<NamespacePublication>();
  const announcement = new PublisherNamespaceAnnouncement();
  let notified = 0;
  // publishNamespace の送信中の後始末 (セッション終了など) を再現する
  const session = new FakeSession({
    calls,
    publishNamespaceDeferred: deferred,
    onPublishNamespace: () => announcement.dispose(),
  });
  const starting = announcement.start({
    session,
    enabled: true,
    namespace: ["live"],
    onError: () => {
      notified++;
    },
  });

  let thrown: unknown = null;
  try {
    await starting;
  } catch (error) {
    thrown = error;
  }
  assert.instanceOf(thrown, PublisherNamespaceAnnouncementCancelledError);
  // 後始末の打ち切りは "dispose" (停止が起点ではない)
  assert.equal((thrown as PublisherNamespaceAnnouncementCancelledError).reason, "dispose");
  assert.equal(notified, 0, "後始末の打ち切りを告知の失敗として通知している");

  const publication = new FakeNamespacePublication({ namespace: ["live"], calls });
  deferred.resolve(publication);
  // 解決後の then と done() はマイクロタスクで進むため、呼ばれるまで待つ
  for (let attempt = 0; attempt < 10 && publication.doneCalls === 0; attempt++) {
    await Promise.resolve();
  }

  assert.equal(publication.doneCalls, 1, "後から解決した告知を閉じていない");
  assert.equal(publication.state, "closed");
});

// 確立済みの告知も、開始の失敗・セッション終了・コンポーネントの破棄では
// state を closed にする (done() で撤回する)
test("PublisherNamespaceAnnouncement: dispose は確立済みの告知を閉じる", async () => {
  resetPublisherSignals();
  const calls: FakeCallLog = [];
  const deferred = createFakeDeferred<NamespacePublication>();
  const session = new FakeSession({ calls, publishNamespaceDeferred: deferred });
  const announcement = new PublisherNamespaceAnnouncement();
  const starting = announcement.start({ session, enabled: true, namespace: ["live"] });
  const publication = new FakeNamespacePublication({ namespace: ["live"], calls });
  deferred.resolve(publication);
  await starting;

  announcement.dispose();
  for (let attempt = 0; attempt < 10 && publication.doneCalls === 0; attempt++) {
    await Promise.resolve();
  }

  assert.equal(publication.doneCalls, 1);
  assert.equal(publication.state, "closed");
});

/**
 * REQUEST_OK を待っている告知を開始する
 *
 * startPublishing が告知を始めた直後 (Stop を押せる状態) を再現する。event timeline の
 * PUBLISH は即座に確立し、PUBLISH_NAMESPACE はテストが resolve するまで待つ。
 */
async function startPendingNamespaceAnnouncement(): Promise<{
  calls: FakeCallLog;
  session: FakeSession;
  deferred: FakeDeferred<NamespacePublication>;
  starting: Promise<PublisherStartCompletion>;
}> {
  const calls: FakeCallLog = [];
  const deferred = createFakeDeferred<NamespacePublication>();
  const session = new FakeSession({ calls, publishNamespaceDeferred: deferred });
  pub.pubSession.value = session;
  // startPublishing が告知の待ちに入っている状態を再現する
  pub.isStarting.value = true;
  const starting = startEventPublisherAndAnnounceNamespace(session, ["live"], 30_000, {
    announceNamespace: true,
  });
  await waitForPublishNamespaceCall(session);
  return { calls, session, deferred, starting };
}

/**
 * Stop の後から REQUEST_OK が届いた告知が、done() で閉じられるまで待つ
 *
 * generation の検査はマイクロタスクで進むため、呼ばれるまで待つ。
 */
async function waitForLatePublicationClosed(
  deferred: FakeDeferred<NamespacePublication>,
  publication: FakeNamespacePublication,
): Promise<void> {
  deferred.resolve(publication);
  for (let attempt = 0; attempt < 10 && publication.doneCalls === 0; attempt++) {
    await Promise.resolve();
  }
  assert.equal(publication.doneCalls, 1, "Stop の後から解決した告知を閉じていない");
  assert.equal(publication.state, "closed");
}

// REQUEST_OK を待っている間に Stop を押したとき (publish-done) は、開始側が
// cleanupPublisher() を呼ばず、セッションを閉じるのは stopPublishing の後始末だけにする。
// 開始側の catch が cleanupPublisher() を呼ぶと、同じセッションを二重に閉じ、停止の表示を
// 失敗で上書きしてしまう
test("stopPublishing: REQUEST_OK 待ちの Stop (publish-done) は開始側に後始末させない", async () => {
  resetPublisherSignals();
  resetSettingsUsage();
  const { calls, session, deferred, starting } = await startPendingNamespaceAnnouncement();
  const publisher = usePublisher();

  const previousStopMode = settings.publishStop.value;
  settings.publishStop.value = "publish-done";
  try {
    await publisher.stopPublishing();
    // 開始側は停止起点の打ち切りとして "stopped" を返す (startPublishing は何も後始末しない)
    assert.equal(await starting, "stopped");
    // publish-done はセッションを閉じるが、閉じるのは stopPublishing の後始末だけである
    assert.equal(session.state, "closed");
    assert.equal(
      calls.filter((entry) => entry === "session.close").length,
      1,
      "開始側と停止側の両方がセッションを閉じている",
    );
    assert.equal(pub.namespaceAnnouncement.value, null);
    assert.isFalse(pub.isStarting.value, "停止後も isStarting が残っている");
    // stopPublishing が設定した表示を開始側の失敗で上書きしていない
    assert.equal(pub.pubStatus.value, "disconnected");
    assert.equal(pub.pubStatusMessage.value, "Ready to publish");
  } finally {
    settings.publishStop.value = previousStopMode;
  }

  // Stop の後から REQUEST_OK が届いた告知は done() で閉じる
  const publication = new FakeNamespacePublication({ namespace: ["live"], calls });
  await waitForLatePublicationClosed(deferred, publication);
});

// REQUEST_OK を待っている間に Stop を押したとき、送信だけを止める stop-sending では
// セッションを閉じない。開始側が cleanupPublisher() を呼ぶとセッションが閉じてしまうため、
// 開始側は後始末を stopPublishing に任せる
test("stopPublishing: REQUEST_OK 待ちの Stop (stop-sending) はセッションを閉じない", async () => {
  resetPublisherSignals();
  resetSettingsUsage();
  const { calls, session, deferred, starting } = await startPendingNamespaceAnnouncement();
  const publisher = usePublisher();

  const previousStopMode = settings.publishStop.value;
  settings.publishStop.value = "stop-sending";
  try {
    await publisher.stopPublishing();
    assert.equal(await starting, "stopped");
    // セッションと PUBLISH は維持したまま、送信の経路だけを止める
    assert.equal(session.state, "connected");
    assert.isFalse(calls.includes("session.close"), "停止側がセッションを閉じている");
    assert.isTrue(pub.sendingStopped.value);
    assert.isFalse(pub.isStarting.value, "停止後も isStarting が残っている");
    assert.equal(pub.pubStatus.value, "connected");
    assert.equal(pub.pubStatusMessage.value, "Stopped sending (session kept)");
    assert.equal(pub.namespaceAnnouncement.value, null);
  } finally {
    settings.publishStop.value = previousStopMode;
  }

  // Stop の後から REQUEST_OK が届いた告知は done() で閉じる
  const publication = new FakeNamespacePublication({ namespace: ["live"], calls });
  await waitForLatePublicationClosed(deferred, publication);
});

// 暗号化待ちの task を続けてよいかの判定条件を純関数で固定する。停止中・停止後・
// 失敗後・別 publisher・別 packaging・別 track 状態では送信しない。
test("isCurrentLocmafTrackState: 現在の配信と track の条件を判定する", async () => {
  const publisher = new FakePublisher();
  const closedPublisher = new FakePublisher();
  await closedPublisher.done();
  const track = { id: 1 };
  const base = {
    currentPublisher: publisher,
    publisherInstance: publisher,
    isStopping: false,
    sendingStopped: false,
    packaging: "locmaf" as const,
    currentTrackState: track,
    trackState: track,
    failed: false,
  };

  assert.isTrue(isCurrentLocmafTrackState(base));
  assert.isFalse(isCurrentLocmafTrackState({ ...base, isStopping: true }));
  assert.isFalse(isCurrentLocmafTrackState({ ...base, sendingStopped: true }));
  assert.isFalse(isCurrentLocmafTrackState({ ...base, packaging: "loc" as const }));
  assert.isFalse(isCurrentLocmafTrackState({ ...base, failed: true }));
  assert.isFalse(isCurrentLocmafTrackState({ ...base, currentPublisher: null }));
  assert.isFalse(isCurrentLocmafTrackState({ ...base, currentPublisher: new FakePublisher() }));
  assert.isFalse(
    isCurrentLocmafTrackState({
      ...base,
      currentPublisher: closedPublisher,
      publisherInstance: closedPublisher,
    }),
  );
  assert.isFalse(isCurrentLocmafTrackState({ ...base, currentTrackState: { id: 2 } }));
});

// 暗号化待ちの task が停止開始時に送信もエラー報告もせずに破棄されることを、
// 現在の配信の判定と queue を組み合わせて確認する。
test("isCurrentLocmafTrackState: 停止中の暗号化待ちタスクを送信しない", async () => {
  const publisher = new FakePublisher();
  const track = { id: 1 };
  let isStopping = false;
  const queue = new LocmafEncryptionQueue();
  const pending = createFakeDeferred<string>();
  const events: string[] = [];
  queue.enqueue({
    isCurrent: () =>
      isCurrentLocmafTrackState({
        currentPublisher: publisher,
        publisherInstance: publisher,
        isStopping,
        sendingStopped: false,
        packaging: "locmaf",
        currentTrackState: track,
        trackState: track,
        failed: false,
      }),
    encrypt: () => {
      events.push("encrypt");
      return pending.promise;
    },
    send: () => {
      events.push("send");
    },
    onError: () => {
      events.push("error");
    },
  });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.deepEqual(events, ["encrypt"]);

  isStopping = true;
  pending.resolve("value");
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.deepEqual(events, ["encrypt"]);
});
