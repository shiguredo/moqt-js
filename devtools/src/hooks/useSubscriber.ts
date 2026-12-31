import {
  catalogFetchFilter,
  connect,
  LOC,
  decodeCatalogMessage,
  getAudioTracks,
  getVideoTracks,
  resolveInitData,
  resolveLocStreamMapping,
  CATALOG_TRACK_NAME,
  supportsDynamicGroups,
  type MoqtObject,
  type DebugMessage,
  type AvSyncStats,
  type Session,
  type Subscriber,
  type Property,
  type Location,
  type PublishDoneInfo,
  isPublishDoneErrorStatus,
  // 音声と映像の再生の経路はライブラリの共通の入口を使う (組み立てを 2 か所へ置かない)
  VideoDecodeOrder,
  priorObjectIdGapOf,
  GroupSwitchGate,
  CatchUpGate,
  type CatchUpDecision,
  createMediaPlayout,
  type MediaPlayout,
  type MediaPlayoutAudioDecodeInput,
  type MediaPlayoutAudioStats,
  type MediaPlayoutVideoDecodeInput,
  // 復号へ渡した TIMESTAMP の種類 (音声と映像で共通)
  type PlayoutTimestampKind,
  // 音声の再生の観測 (計器) は、購読ごとに signal へ反映する 1 つのインスタンスを使うため
  // devtools が持つ。組み立て (時間軸への記録・目標の決定・予約) は再生の入口
  // (MediaPlayout) が行い、この計器を渡す
  AUDIO_PLAYOUT_TIMING_WINDOW_MS,
  AudioPlayoutTimingStats,
  EMPTY_AUDIO_PLAYOUT_TIMING,
  // 受信側の追いつきの観測値は、再生の入口の統計から読む。まだ観測が無いときの既定値だけを
  // ここでも使う
  EMPTY_AUDIO_RECEIVE_CATCH_UP,
  // 音声の再生予算の内訳を signal に持つための型
  type AudioPlayoutDelayStats,
  // SUBSCRIBE_TRACKS の購読のハンドルとコールバックの型
  type TracksSubscription,
  type TracksSubscriptionCallbacks,
  type SubscribeCallbacks,
  type SubscribeOptions,
  type SubgroupStreamEnd,
  type ClearKeyMap,
  type MediaSubscriberCatalog,
  type MediaSubscriberTrack,
  AudioJitterBuffer,
  type AudioJitterPacket,
} from "moqt-js";
import { addLog } from "../signals/debugLog";
import { activateAkeRecorder } from "../ake/recorder";
import { type CandidateSelection } from "../utils/candidateSelection.ts";
import {
  VIDEO_INITIAL_FILL_OPTIONS,
  VIDEO_INITIAL_FILL_ABANDON_TIMEOUT_MS,
  VideoInitialFill,
  type ReceivedVideoObject,
} from "../../../src/mediaSubscriber/videoInitialFill";
import { GroupObjectOrderer, type GroupObjectOrderResult } from "../../../src/groupObjectOrderer";
import { PublishedTrackHandoff } from "../../../src/mediaSubscriber/publishedTrackHandoff";
import type { AudioDecodeOrder } from "../../../src/mediaSubscriber/audioDecodeOrder";
import { AudioConfigLocation } from "../../../src/mediaSubscriber/audioConfigLocation";
import { createLocAudioDecodeOrder } from "../../../src/mediaSubscriber/audioPlayoutDeadline";
import { RecentObjectLocations } from "../../../src/mediaSubscriber/recentObjectLocations";
import {
  audioDecodeInputOf,
  audioInputLagMs,
  hasAudioPayload,
  hasLocAudioDescription,
  readLocAudioObject,
} from "../../../src/mediaSubscriber/locAudioObject";
import type { DecodedAudioOutput } from "../../../src/codec/types";
import type { TrackEndState } from "../types";
import { logDebugMessage } from "./debugMessageLog";
import { DecoderWrapper } from "../utils/DecoderWrapper";
import { AudioDecoderWrapper } from "../../../src/codec/AudioDecoder.ts";
import {
  isIndependentVideoObject,
  isVideoKeyFrameObject,
  resolveNewGroupRequestValue,
  resolvePublishDoneError,
} from "../../../src/createMediaSubscriber.ts";
import {
  DEFAULT_AUDIO_SAMPLE_RATE,
  isSameCodecDescription,
  parseAudioCodec,
  requiresAudioSpecificConfig,
  resolveAudioChannelCount,
  resolveAudioContextSampleRate,
} from "../../../src/codec/config.ts";
import {
  appendWaveform,
  readAudioSamples,
  summarizeAudioLevel,
  waveformSampleCount,
} from "../utils/audioLevel";
import { base64ToArrayBuffer } from "../utils/base64";
import {
  decodeMessageEventTimeline,
  selectRecentMessageEventEntries,
} from "../utils/eventTimeline";
import {
  EMPTY_PLAYOUT_TIMING,
  PLAYOUT_TIMING_PUBLISH_INTERVAL_MS,
  PLAYOUT_TIMING_WINDOW_MS,
  PlayoutTimingStats,
  formatPublishDoneStatusCode,
  formatStreamResetCode,
} from "../utils/playoutTimingStats";
import { detectAvSyncTransition, type AvSyncState } from "../utils/avSyncTransition.ts";
import { EMPTY_HOST_DELAY, HostDelayTracker } from "../utils/hostDelayTracker.ts";
import {
  SubscriberPreDecodeDelay,
  type SubscriberPreDecodeDelayOverflow,
} from "./subscriberPreDecodeDelay.ts";
// targetLatency の解決規則はライブラリと共有する純関数が持つ (規則を 2 か所に書かない)
import { effectiveTargetLatencyMs, resolveSharedTargetLatencyMs } from "../../../src/msf/tracks.ts";
import { browserIsChromium, resolvePanelHttpVersion } from "../utils/httpVersion";
import { formatFullTrackName, fullTrackNameKey } from "../../../src/fullTrackName.ts";
import { AudioReceiveOrderTracker } from "../utils/audioReceiveOrder.ts";
// 音声と映像の購読 (トークンの解決、SUBSCRIBE オプションの組み立て) はライブラリの
// 共有実装を使う (購読の作法を 2 か所へ置かない)
import { subscribeTrack } from "../../../src/mediaSubscriber/trackSubscriptions.ts";
// 後始末の順序は停止経路と削除経路で 1 か所に置く
import {
  releaseSubscriberDecoder,
  releaseSubscriberResources,
} from "../utils/subscriberResourceRelease";
import * as settings from "../signals/connectionSettings";
import * as sub from "../signals/subscriber";
import * as pub from "../signals/publisher";
import { useRef, useEffect } from "preact/hooks";
import {
  createAudioPlaybackController,
  type AudioPlaybackController,
} from "./audioPlaybackController.ts";
import { playoutToKeepAfterStop } from "./audioPlaybackLifecycle.ts";
import {
  SUBSCRIBER_AUDIO_STOPPING_STATUS_MESSAGE,
  SubscriberAudioStop,
} from "./subscriberAudioStop.ts";
import { useSignalEffect } from "@preact/signals";
import type { RefObject } from "preact";
import { decodeCmsfCatalogIfPresent, isCmsfCatalogDeltaPayload } from "../../../src/cmsf/detect.ts";
import {
  LocmafWallClockMapper,
  type LocmafTrackPlayback,
} from "../../../src/mediaSubscriber/locmafPlayback.ts";
import {
  assertSupportedSubscriberTrack,
  buildLocmafAudioDecoderConfig,
  buildLocmafVideoDecoderConfig,
  createLocmafPlayback,
  decodeLocmafAudioObject,
  decodeLocmafVideoObject,
  isLocmafTrack,
} from "./subscriberLocmaf";
import { parseClearKeyEntries, type ClearKeyEntry } from "../utils/clearKey";
import {
  catAllowsTrack,
  type CustomTrackGroup,
  type TrackKind,
  TRACK_KINDS,
  TRACK_LABELS,
} from "../utils/customTracks";

// 通常は cache からの FETCH か配信の一時停止解除で届く。どちらも届かないときだけ、
// 既定の取得期限 (5 秒) 内に新しい Group が届く余裕を残して 1 回要求する。
const CATALOG_RECOVERY_DELAY_MS = 500;

/** カタログの定期送信 (最大 30 秒後) を待たず、新しい Group の先頭のフルカタログを求める。 */
export async function requestMissingCatalog(
  instance: sub.SubscriberInstance,
  signal: AbortSignal,
): Promise<void> {
  const subscriber = instance.catalogSubscriber.value;
  // draft-ietf-moq-transport-23 §9.19.19: DYNAMIC_GROUPS=1 の広告が無い購読では
  // REQUEST_UPDATE に NEW_GROUP_REQUEST を含めてはならない。
  if (
    signal.aborted ||
    instance.catalog.value !== null ||
    subscriber?.state !== "active" ||
    subscriber.paused ||
    !supportsDynamicGroups(subscriber.trackProperties)
  ) {
    return;
  }
  const newGroupRequest = resolveNewGroupRequestValue(
    subscriber.largestReceivedLocation,
    subscriber.largestLocation,
  );
  await subscriber.update({ newGroupRequest });
}

/** 最初のカタログの取得期限は、再送を要求しても延ばさない。 */
export async function waitForCatalog(
  catalog: Promise<MediaSubscriberCatalog>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<MediaSubscriberCatalog> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    // 共有セッションでは購読を解除しても接続が閉じない。応答が無くても待機を終える。
    onAbort = () => reject(signal.reason);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort);
    timeoutId = setTimeout(() => {
      reject(new Error(`catalog subscription did not complete within ${timeoutMs}ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([catalog, timeout]);
  } finally {
    clearTimeout(timeoutId);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Catalog から購読する音声トラックを取り出す
 *
 * 音声トラックを持たない catalog (映像だけを広告する publisher) では `undefined` を
 * 返す。呼び出し側はこれを見て音声の購読を開始せず、映像だけを継続する。
 * ブラウザ API に依存しないため、この分岐はここで検証できる。
 */
export function resolveAudioTrack(
  catalog: MediaSubscriberCatalog,
): MediaSubscriberTrack | undefined {
  return getAudioTracks<MediaSubscriberTrack>(catalog)[0];
}

/**
 * Catalog から購読する映像トラックと音声トラック
 *
 * どちらか一方は必ずある。映像が無いときは音声だけを購読する
 */
export type CatalogMediaTracks =
  | { video: MediaSubscriberTrack; audio: MediaSubscriberTrack | undefined }
  | { video: undefined; audio: MediaSubscriberTrack };

/** Custom の Namespace ごとの購読に、親が所有する接続と購読対象をまとめて渡す。 */
interface CustomSubscription {
  session: Session;
  group: CustomTrackGroup;
}

// 映像と音声のどちらも無い場合、Events の購読が必ず 1 つある。
type SelectedTracks =
  | { media: CatalogMediaTracks; events: MediaSubscriberTrack | undefined }
  | { media: null; events: MediaSubscriberTrack };

/**
 * Catalog から購読する映像トラックと音声トラックを取り出す
 *
 * draft-ietf-moq-msf-02 の catalog は映像トラックを必須としないため、音声だけを広告する
 * publisher も購読できるようにする。どちらのトラックも無い catalog は購読できないため
 * throw する。ブラウザ API に依存しないため、この分岐はここで検証できる。
 */
export function resolveCatalogMediaTracks(catalog: MediaSubscriberCatalog): CatalogMediaTracks {
  const video = getVideoTracks<MediaSubscriberTrack>(catalog)[0];
  const audio = resolveAudioTrack(catalog);
  if (video !== undefined) {
    return { video, audio };
  }
  if (audio !== undefined) {
    return { video, audio };
  }
  throw new Error(
    `no video or audio track in catalog: tracks=${JSON.stringify(catalog.tracks.map((track) => track.name))}`,
  );
}

/**
 * Catalog から購読する event timeline トラックを取り出す
 *
 * devtools は audio / video 以外のデータを流す例として event timeline を購読する。
 * packaging が "eventtimeline" の最初のトラックだけを対象にする (draft-ietf-moq-msf-02
 * §5.2.4)。event timeline を広告しない publisher では undefined を返し、購読しない。
 * ブラウザ API に依存しないため、この分岐はここで検証できる
 */
export function resolveEventTimelineTrack(
  catalog: MediaSubscriberCatalog,
): MediaSubscriberTrack | undefined {
  return catalog.tracks.find((track) => track.packaging === "eventtimeline");
}

/**
 * 1 つの Namespace の Catalog から、Custom で選択された種類だけを取り出す。
 * 一部の種類しか広告されていない場合は、それらの購読を妨げず欠けた種類を表示する。
 * Events 単独なら映像・音声の decoder と再生の時間軸を作らない。
 */
export function resolveCustomSubscriberTracks(
  catalog: MediaSubscriberCatalog,
  group: CustomTrackGroup,
): SelectedTracks & { missing: string[] } {
  // CAT は種類でなく実名を指定する。先頭が対象外でも後続の候補を捨てない。
  const { access, namespace } = group;
  const claim = access?.claim;
  const allowed = (kind: "audio" | "video" | "events", track: MediaSubscriberTrack) => {
    if (!access) return true;
    // 既定名のときは Catalog が示す種類を使う。別名を選んだときはその名前に限定する。
    if (kind !== "events" && access[kind] !== kind && access[kind] !== track.name) return false;
    return catAllowsTrack(access.claim, "Subscribe", namespace, track.name);
  };
  const audio = group.audio
    ? getAudioTracks<MediaSubscriberTrack>(catalog).find((track) => allowed("audio", track))
    : undefined;
  const video = group.video
    ? getVideoTracks<MediaSubscriberTrack>(catalog).find((track) => allowed("video", track))
    : undefined;
  const events = group.events
    ? catalog.tracks.find(
        (track) => track.packaging === "eventtimeline" && allowed("events", track),
      )
    : undefined;
  const selected = { audio, video, events };
  const missing = TRACK_KINDS.filter((kind) => group[kind] && !selected[kind]).map(
    (kind) => TRACK_LABELS[kind],
  );
  if (video !== undefined) {
    return { media: { video, audio }, events, missing };
  }
  if (audio !== undefined) {
    return { media: { video, audio }, events, missing };
  }
  if (events !== undefined) return { media: null, events, missing };
  const reason = claim
    ? "No selected tracks allowed by CAT in catalog"
    : "No selected tracks in catalog";
  throw new Error(`${reason}: ${missing.join(", ")}`);
}

/** プリセットと Custom で、Catalog を受け取った後の購読対象を決める。 */
function selectSubscriptionTracks(
  instance: sub.SubscriberInstance,
  catalog: MediaSubscriberCatalog,
  group: CustomTrackGroup | undefined,
): SelectedTracks & { subscribedTracks: SubscribedTrackEntry[] } {
  if (group) {
    const selected = resolveCustomSubscriberTracks(catalog, group);
    if (selected.missing.length > 0) {
      instance.customTrackErrors.set(
        "catalog",
        `${group.access ? "Missing from catalog or excluded by CAT" : "Missing from catalog"}: ${selected.missing.join(", ")}`,
      );
    }
    return { ...selected, subscribedTracks: [] };
  }
  const tracks = resolveCatalogMediaTracks(catalog);
  return {
    media: tracks,
    events: resolveEventTimelineTrack(instance.catalog.value ?? catalog),
    subscribedTracks: subscribedTrackNamesForTracksSubscription(tracks, catalog),
  };
}

/** Catalog Object の payload を解釈した結果 */
export type SubscriberCatalogPayload =
  | { readonly kind: "full"; readonly catalog: MediaSubscriberCatalog }
  | { readonly kind: "delta"; readonly cmsf: boolean };

/**
 * Catalog Object の payload をデコードする
 *
 * full catalog はまず CMSF として読めるか確認し、CMSF ならそのまま扱う。MSF の
 * catalog と delta update は既存の `decodeCatalogMessage` へ渡す。CMSF の delta
 * update は未対応のため、例外にせず delta として返し、呼び出し側がログを残して
 * 適用をスキップできるようにする。
 *
 * @throws Error CMSF / MSF の full catalog の検証に失敗したとき
 */
export function decodeSubscriberCatalogPayload(payload: Uint8Array): SubscriberCatalogPayload {
  const cmsfCatalog = decodeCmsfCatalogIfPresent(payload);
  if (cmsfCatalog !== undefined) {
    return { kind: "full", catalog: cmsfCatalog };
  }
  if (isCmsfCatalogDeltaPayload(payload)) {
    return { kind: "delta", cmsf: true };
  }
  const message = decodeCatalogMessage(payload);
  if ("deltaUpdate" in message) {
    return { kind: "delta", cmsf: false };
  }
  return { kind: "full", catalog: message };
}

/** 接続設定の ClearKey 行入力の解釈結果 */
export type SubscriberClearKeysResult =
  | { readonly ok: true; readonly clearKeys: ClearKeyMap }
  | { readonly ok: false; readonly message: string };

/**
 * 接続設定の ClearKey 行入力 (KID と content key の組) を ClearKeyMap へ変換する
 *
 * 形式の誤りは例外にせず結果で返し、購読の開始前に画面のエラーとして示せるようにする。
 * 鍵の値はエラーメッセージに含めない (`parseClearKeyEntries` の契約)。
 */
export function resolveSubscriberClearKeys(
  entries: readonly ClearKeyEntry[],
): SubscriberClearKeysResult {
  try {
    return { ok: true, clearKeys: parseClearKeyEntries(entries) };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * 購読の開始前に接続設定の ClearKey 入力を解釈する
 *
 * 形式が誤っている場合は画面のエラー表示だけを更新し、null を返して接続へ進ませない。
 */
export function resolveStartClearKeys(instance: sub.SubscriberInstance): ClearKeyMap | null {
  const result = resolveSubscriberClearKeys(settings.clearKeyEntries.value);
  if (!result.ok) {
    instance.status.value = "error";
    instance.statusMessage.value = `Failed: ${result.message}`;
    return null;
  }
  return result.clearKeys;
}

/**
 * SUBSCRIBE_TRACKS を送るかどうか
 *
 * 購読の開始処理の途中 (catalog の購読中) に呼ぶ。パネルの `isSubscribing` は
 * `subscribed || starting` であり、開始処理中は `starting` が true になるため、
 * これを条件にすると送信されない。停止中の送信だけを避ける。
 */
export function shouldSendSubscribeTracks(instance: sub.SubscriberInstance): boolean {
  // Custom で未選択の種類を PUBLISH 経由で受理しない。
  return (
    !instance.sharedSession && instance.subscribeTracksEnabled.value && !instance.isStopping.value
  );
}

const playbackHandoffs = new WeakMap<
  sub.SubscriberInstance,
  Record<"video" | "audio", PublishedTrackHandoff>
>();

function endPrimaryPlayback(instance: sub.SubscriberInstance, track: "video" | "audio"): void {
  const primary = track === "video" ? instance.subscriber.value : instance.audioSubscriber.value;
  // SUBSCRIBE_OK と PUBLISH_DONE が続いた場合は、ハンドルを反映した後に呼び直す。
  if (primary !== null) {
    playbackHandoffs
      .get(instance)
      ?.[track].endPrimary(primary.largestReceivedLocation ?? primary.largestLocation);
  }
}

/**
 * SUBSCRIBE_TRACKS の PUBLISH から確立した購読を扱うコールバックを作る
 *
 * draft-ietf-moq-transport-23 §3.6 (Subscribing to Tracks by Prefix) / §9.8 (PUBLISH):
 * `onPublish` は PUBLISH ごとに `SubscribeCallbacks` を返し、ライブラリが PUBLISH_OK を
 * 自動で送って購読を確立する。同じトラックを SUBSCRIBE と PUBLISH の両方で購読すると
 * 旧購読の終了を待って、同じ Track の PUBLISH を再生へ引き継ぐ。
 *
 * @param instance - 記録先の Subscriber
 * @param signal - 購読の開始時に作った中断シグナル。停止後の通知は無視する
 * @param namespacePrefix - SUBSCRIBE_TRACKS に渡した prefix
 * @param subscribedTracks - 開始時に SUBSCRIBE したトラック (種別付き)
 */
export function createTracksSubscriptionCallbacks(
  instance: sub.SubscriberInstance,
  signal: AbortSignal,
  namespacePrefix: readonly string[],
  subscribedTracks: readonly SubscribedTrackEntry[],
  options: {
    onError?: (error: Error) => void;
    playoutTiming?: PlayoutTimingStats | undefined;
  } = {},
): TracksSubscriptionCallbacks {
  // 比較は Full Track Name の区切り文字の曖昧さを避ける比較キーで行う
  // (namespace ["a"] + "b/c" と namespace ["a","b"] + "c" を区別する)
  const subscribedByKey = new Map(
    subscribedTracks.map((entry) => [fullTrackNameKey(namespacePrefix, entry.name), entry]),
  );
  // PUBLISH が catalog で購読済みの Track と一致するか。同じ判定を
  // onPublish と onPublishEstablished の 2 か所で使うため 1 か所に置く
  const subscribedEntryOf = (
    namespaceSuffix: readonly string[],
    trackName: string,
  ): SubscribedTrackEntry | undefined =>
    subscribedByKey.get(fullTrackNameKey([...namespacePrefix, ...namespaceSuffix], trackName));

  // Group 配送の onObject は引き継ぎ時に受信時刻を渡さない。採用された映像だけを
  // 元の到着時刻で測れるよう、待機中の Object と同じ寿命で時刻を持つ。
  const standbyVideoArrival = new WeakMap<MoqtObject, number>();
  const handoffs = {
    video: new PublishedTrackHandoff({
      requireNewGroup: true,
      bufferLeadingDeltas: subscribedTracks.some(
        (entry) => entry.kind === "video" && entry.objectMapping === true,
      ),
      canStart: isIndependentVideoObject,
      onResume: (subscriber) => {
        instance.subscriber.value = subscriber;
        instance.dynamicGroupsSupported.value = supportsDynamicGroups(subscriber.trackProperties);
        instance.videoTrackEnd.value = null;
        instance.publishedVideoResume?.();
        refreshTrackEndStatus(instance);
      },
      onStandbyObject: (object, receivedAtMs) => {
        standbyVideoArrival.set(object, receivedAtMs);
      },
      onObject: (object, _delivery, receivedAtMs) => {
        instance.publishedObjectsReceived.value += 1;
        instance.publishedVideoHandler?.(object, receivedAtMs ?? standbyVideoArrival.get(object));
      },
      ...(options.playoutTiming === undefined
        ? {}
        : {
            onLeadingObjectReceived: (position) => {
              options.playoutTiming?.recordLeadingObjectReceived(position);
            },
          }),
      onSubgroupEnd: (end) => instance.publishedVideoSubgroupEnd?.(end),
      onEnd: (done) => {
        applyTrackEnd(instance, "video", done);
        refreshTrackEndStatus(instance);
      },
    }),
    audio: new PublishedTrackHandoff({
      canStart: () => true,
      onResume: (subscriber) => {
        instance.audioSubscriber.value = subscriber;
        instance.audioTrackEnd.value = null;
        instance.publishedAudioResume?.();
        refreshTrackEndStatus(instance);
      },
      onObject: (object, delivery) => {
        instance.publishedObjectsReceived.value += 1;
        instance.publishedAudioHandler?.(object, delivery === "datagram");
      },
      onEnd: (done) => {
        applyTrackEnd(instance, "audio", done);
        refreshTrackEndStatus(instance);
      },
    }),
  };
  playbackHandoffs.set(instance, handoffs);
  signal.addEventListener(
    "abort",
    () => {
      handoffs.video.reset();
      handoffs.audio.reset();
    },
    { once: true },
  );

  const candidates = new WeakMap<SubscribeCallbacks, ReturnType<PublishedTrackHandoff["open"]>>();
  return {
    onPublish: (namespaceSuffix, trackName) => {
      if (signal.aborted) {
        return { object: () => {} };
      }
      const subscribedEntry = subscribedEntryOf(namespaceSuffix, trackName);
      const duplicate = subscribedEntry !== undefined;
      addLog("info", `[${instance.id}] [SUBSCRIBE_TRACKS] PUBLISH`, {
        trackName,
        namespaceSuffix,
        duplicate,
        kind: subscribedEntry?.kind ?? null,
      });
      // 終了した購読を一覧から除く。同じ Track への PUBLISH は繰り返し確立し得る
      // ため、残すと閉じたハンドルが増え続ける。購読ごとに作るこのオブジェクトの
      // 同一性で照合する (error は markClosed より前に呼ばれるため、state では
      // 閉じたことを判定できない)
      const removeFromPublished = (): void => {
        instance.publishedSubscriptions.value = instance.publishedSubscriptions.value.filter(
          (published) => published.callbacks !== callbacks,
        );
      };
      const kind = subscribedEntry?.kind;
      const candidate = kind === "video" || kind === "audio" ? handoffs[kind].open() : undefined;
      const callbacks: SubscribeCallbacks = {
        object: (object) => {
          if (signal.aborted) return;
          if (candidate !== undefined) candidate.object(object);
          if (!duplicate) instance.publishedObjectsReceived.value += 1;
        },
        ...(candidate === undefined
          ? {}
          : {
              datagram: (object: MoqtObject) => {
                if (!signal.aborted) candidate.object(object, "datagram");
              },
              subgroupEnd: candidate.subgroupEnd,
            }),
        end: (publishDone) => {
          addLog("info", `[${instance.id}] [SUBSCRIBE_TRACKS] PUBLISH ended`, {
            trackName,
            statusCode: publishDone.statusCode,
            reasonPhrase: publishDone.reasonPhrase,
          });
          removeFromPublished();
          candidate?.end(publishDone);
        },
        error: (error) => {
          addLog("info", `[${instance.id}] [SUBSCRIBE_TRACKS] PUBLISH error`, {
            trackName,
            message: error.message,
          });
          removeFromPublished();
          candidate?.error(error);
        },
      };
      if (candidate !== undefined) candidates.set(callbacks, candidate);
      return callbacks;
    },
    onPublishEstablished: (namespaceSuffix, trackName, subscriber, callbacks) => {
      if (signal.aborted) {
        // 停止後に遅れて届いた確立通知。停止処理はこの購読を知らないため、
        // ここで解除する (解除しないと publisher 側の購読が残る)
        void subscriber.unsubscribe().catch(() => {});
        return;
      }
      const duplicate = subscribedEntryOf(namespaceSuffix, trackName) !== undefined;
      instance.publishedSubscriptions.value = [
        ...instance.publishedSubscriptions.value,
        {
          trackName,
          namespaceSuffix: [...namespaceSuffix],
          subscriber,
          callbacks,
          duplicate,
        },
      ];
      candidates.get(callbacks)?.establish(subscriber);
      addLog("info", `[${instance.id}] [SUBSCRIBE_TRACKS] PUBLISH established`, {
        trackName,
        namespaceSuffix,
        duplicate,
        trackProperties: subscriber.trackProperties.length,
        largestLocation: subscriber.largestLocation,
      });
    },
    onPublishSkipped: (namespaceSuffix, trackName) => {
      addLog("info", `[${instance.id}] [SUBSCRIBE_TRACKS] PUBLISH skipped`, {
        trackName,
        namespaceSuffix,
      });
    },
    error: (error) => {
      // 確立前の REQUEST_ERROR は、ライブラリがこのコールバックを呼んだ後に
      // subscribeTracks() の Promise を同じエラーで reject する。呼び出し側が
      // 二重にログを出さないよう、記録したエラーを返す
      options.onError?.(error);
      addLog("warn", `[${instance.id}] [SUBSCRIBE_TRACKS] error`, {
        message: error.message,
      });
    },
    goaway: (newSessionUri) => {
      addLog("info", `[${instance.id}] [SUBSCRIBE_TRACKS] GOAWAY`, { newSessionUri });
    },
  };
}

/**
 * SUBSCRIBE_TRACKS を送り、確立した購読を instance に保持する
 *
 * 付加的な機能であるため、失敗しても購読の開始は止めず、警告ログを出して続行する
 * (非対応の relay やトークン不足で既存の catalog 購読まで失わない)。
 *
 * @param session - 接続済みの Session
 * @param instance - 送信元と保持先の Subscriber
 * @param signal - 購読の開始時に作った中断シグナル
 * @param namespacePrefix - SUBSCRIBE_TRACKS に渡す prefix
 * @param subscribedTracks - 開始時に SUBSCRIBE するトラック (種別付き)
 */
export async function sendSubscribeTracks(
  session: Session,
  instance: sub.SubscriberInstance,
  signal: AbortSignal,
  namespacePrefix: readonly string[],
  subscribedTracks: readonly SubscribedTrackEntry[],
  playoutTiming?: PlayoutTimingStats,
): Promise<void> {
  if (!shouldSendSubscribeTracks(instance)) {
    return;
  }
  let tracksSubscription: TracksSubscription;
  // 確立前の REQUEST_ERROR は error コールバックと Promise の reject の両方で
  // 通知される。同じ失敗を 2 行にしないため、記録したエラーを catch 側で照合する
  let loggedError: Error | undefined;
  try {
    tracksSubscription = await session.subscribeTracks(
      [...namespacePrefix],
      createTracksSubscriptionCallbacks(instance, signal, namespacePrefix, subscribedTracks, {
        playoutTiming,
        onError: (error) => {
          loggedError = error;
        },
      }),
      // exactOptionalPropertyTypes のため undefined を明示せず条件スプレッドで載せる
      ...(session.setupAuthorizationToken === undefined
        ? []
        : [{ authorizationToken: session.setupAuthorizationToken }]),
    );
  } catch (error) {
    // SUBSCRIBE_TRACKS は付加的な機能である。失敗しても catalog の購読は続ける
    // 停止起因の reject は警告にしない (Stop のたびに警告が出る)。
    // 確立前の REQUEST_ERROR は error コールバックで既に記録しているため、
    // 同じエラーを 2 行にしない
    if (!signal.aborted && error !== loggedError) {
      addLog("warn", `[${instance.id}] [SUBSCRIBE_TRACKS] failed`, {
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  // await 中に停止された場合、この購読は instance から見えないため個別に解除する
  if (
    checkAborted(signal, () => {
      void tracksSubscription.unsubscribe().catch(() => {});
    })
  ) {
    return;
  }

  instance.tracksSubscription.value = tracksSubscription;
}

/**
 * 開始時に SUBSCRIBE するトラックの Track Name を集める
 *
 * SUBSCRIBE_TRACKS の PUBLISH と一致するかどうかの判定に使う。catalog 自身も
 * `CATALOG_TRACK_NAME` で SUBSCRIBE するため含める。eventtimeline は
 * `resolveCatalogMediaTracks` が返さないため、catalog から別途解決する。
 *
 * @param tracks - catalog から解決した映像と音声
 * @param catalog - 受信した catalog
 */
export interface SubscribedTrackEntry {
  /** 開始時に SUBSCRIBE する Track Name */
  readonly name: string;
  /**
   * Track の種別。PUBLISH で確立した購読を再生に載せるかどうかの判定に使う。
   * "other" は catalog 自身と event timeline である
   */
  readonly kind: "video" | "audio" | "other";
  /** LOC の Object 単位配送では、再配信も参照より先に差分が到着し得る。 */
  readonly objectMapping?: true;
}

export function subscribedTrackNamesForTracksSubscription(
  tracks: CatalogMediaTracks,
  catalog: MediaSubscriberCatalog,
): SubscribedTrackEntry[] {
  const entries: SubscribedTrackEntry[] = [{ name: CATALOG_TRACK_NAME, kind: "other" }];
  if (tracks.video !== undefined) {
    entries.push({
      name: tracks.video.name,
      kind: "video",
      ...(resolveLocStreamMapping(tracks.video) === "object" ? { objectMapping: true } : {}),
    });
  }
  if (tracks.audio !== undefined) {
    entries.push({ name: tracks.audio.name, kind: "audio" });
  }
  const eventTrack = resolveEventTimelineTrack(catalog);
  if (eventTrack !== undefined) {
    entries.push({ name: eventTrack.name, kind: "other" });
  }
  return entries;
}

/**
 * SUBSCRIBE_TRACKS の PUBLISH から確立した購読を、既存の映像の経路へ流す入口を登録する
 *
 * catalog 経由の SUBSCRIBE が終了した後に publisher が再開すると、PUBLISH で確立した
 * 購読だけが Object を運ぶ。同じ再生経路を使うが、復帰時に旧映像の保留とデコーダーを
 * 破棄し、新しい Track Properties でキーフレームから復号し直す。
 *
 * @param instance - 登録先の Subscriber
 * @param handler - 映像の Object を流す関数
 * @param resume - publisher の再開時に映像の供給元を切り替える関数
 */
export function attachPublishedVideoHandlers(
  instance: sub.SubscriberInstance,
  handler: NonNullable<sub.SubscriberInstance["publishedVideoHandler"]>,
  resume: () => void,
  subgroupEnd?: (end: SubgroupStreamEnd) => void,
): void {
  instance.publishedVideoSubgroupEnd = subgroupEnd ?? null;
  instance.publishedVideoHandler = handler;
  instance.publishedVideoResume = resume;
  if (instance.videoTrackEnd.value !== null) endPrimaryPlayback(instance, "video");
}

/**
 * 映像の購読を始める表示にする (状態・メッセージ・統計のリセットを 1 か所にまとめる)
 *
 * @param instance - 対象の Subscriber
 */
function markVideoSubscribing(instance: sub.SubscriberInstance): void {
  instance.status.value = "connected";
  instance.statusMessage.value = "Subscribing...";
  resetSubscriberStats(instance);
}

/** 追いつき中の判定に使う、映像と音声の境界 */
interface CatchUpGates {
  video: CatchUpGate;
  audio: CatchUpGate;
}

/** 購読するトラックのエラーを受けるコールバック */
interface TrackErrorCallbacks {
  error: (error: Error) => void;
}

/**
 * トラックの終了通知から、表示するトラックの終了状態を決める
 *
 * draft-ietf-moq-transport-23 §9.9 (PUBLISH_DONE) / §12.4 (Publish Done Codes): 終了の理由は
 * Status Code が表す。エラーを示す Status Code はエラーとして残す。
 */
export function resolveTrackEndState(publishDone: PublishDoneInfo): TrackEndState {
  return {
    isError: isPublishDoneErrorStatus(publishDone.statusCode),
    statusLabel: formatPublishDoneStatusCode(publishDone.statusCode),
    reasonPhrase: publishDone.reasonPhrase,
  };
}

/**
 * トラックの終了を購読の状態へ反映する
 *
 * 終わったトラックだけを「終了」にし、他のトラックの状態は変えない (理由は handleTrackEnd)。
 */
export function applyTrackEnd(
  instance: sub.SubscriberInstance,
  track: "video" | "audio",
  publishDone: PublishDoneInfo,
): void {
  const state = resolveTrackEndState(publishDone);
  if (track === "video") {
    instance.videoTrackEnd.value = state;
    return;
  }
  instance.audioTrackEnd.value = state;
}

/** 終了の動詞 (エラーを示す Status Code なら理由が誤りであることも示す) */
function trackEndVerb(state: TrackEndState): string {
  return state.isError ? "ended with error" : "ended";
}

/** 終了状態を「Status Code の名前と値: Reason Phrase」の 1 行にする */
function formatTrackEndReason(state: TrackEndState): string {
  return state.reasonPhrase === ""
    ? state.statusLabel
    : `${state.statusLabel}: ${state.reasonPhrase}`;
}

/**
 * 終了したトラックを「どのトラックが何の理由で終わったか」の 1 行にする
 *
 * トラックが 1 本終わると、パネルは「購読中だが何も届かない」状態になる。どのトラックが何の
 * 理由で終わったかを必ず表示する。映像と音声の両方が終わった場合は両方出す。
 */
export function formatTrackEndText(
  audio: TrackEndState | null,
  video: TrackEndState | null,
): string {
  // 音声と映像を並べるときは audio → video の順にする (CODEBASE.md の表示規約)
  const parts: string[] = [];
  if (audio !== null) {
    parts.push(`audio ${trackEndVerb(audio)}: ${formatTrackEndReason(audio)}`);
  }
  if (video !== null) {
    parts.push(`video ${trackEndVerb(video)}: ${formatTrackEndReason(video)}`);
  }
  return parts.join(", ");
}

/**
 * 購読が確立したときの Status の文言
 *
 * 既に終わったトラックがあれば、その状態を文言そのものにする。購読の確立とトラックの終了は
 * 前後し得るため、確立時の文言で終了の表示を消さない。パネルは 1 行で省略するため、終わった
 * トラックの状態を先頭に出す (「Subscribed」を前置しない)。
 */
export function subscribedStatusMessage(instance: sub.SubscriberInstance): string {
  const text = formatTrackEndText(instance.audioTrackEnd.value, instance.videoTrackEnd.value);
  if (instance.customTrackErrors.size > 0) {
    return [...instance.customTrackErrors.values(), text].filter(Boolean).join("; ");
  }
  return text === "" ? "Subscribed" : text;
}

/**
 * status / statusMessage を更新してよいか
 *
 * stopSubscribing 進行中 (isStopping) と、後始末を通った後 (session が null) の遅延
 * コールバックでは上書きしない。
 */
export function canApplyStatusUpdate(instance: sub.SubscriberInstance): boolean {
  return !instance.isStopping.value && instance.session.value !== null;
}

/** エラーを示す Status Code で終わったトラックがあるか */
function hasTrackEndError(instance: sub.SubscriberInstance): boolean {
  return (
    (instance.videoTrackEnd.value?.isError ?? false) ||
    (instance.audioTrackEnd.value?.isError ?? false)
  );
}

/**
 * 購読が確立したときの表示にする
 *
 * 既に終わったトラックがあれば、その理由を文言に残し、エラーを示す Status Code で終わった
 * トラックがあれば status も error のままにする (購読の確立とトラックの終了は前後し得る)。
 */
export function applySubscribedStatus(instance: sub.SubscriberInstance): void {
  instance.status.value =
    hasTrackEndError(instance) || instance.customTrackErrors.size > 0 ? "error" : "connected";
  instance.statusMessage.value = subscribedStatusMessage(instance);
}

/** 各種類の失敗を 1 件ずつ残し、後から確立した購読が表示を上書きしないようにする。 */
export function reportCustomTrackError(
  instance: sub.SubscriberInstance,
  kind: TrackKind,
  message: string,
): void {
  if (!instance.sharedSession || !canApplyStatusUpdate(instance)) return;
  instance.customTrackErrors.set(kind, `${TRACK_LABELS[kind]}: ${message}`);
  applySubscribedStatus(instance);
}

/** 共有する Catalog と他のトラックを残して、復号や購読を開始できなかった種類だけを終了する。 */
export function failCustomMediaTrack(
  instance: sub.SubscriberInstance,
  kind: "audio" | "video",
  error: unknown,
): void {
  if (!instance.sharedSession || !canApplyStatusUpdate(instance)) return;
  const track = kind === "video" ? instance.subscriber : instance.audioSubscriber;
  const current = track.value;
  track.value = null;
  releaseSubscriberDecoder(instance, kind);
  if (kind === "video") instance.decoderState.value = "closed";
  void current?.unsubscribe().catch(() => {});
  reportCustomTrackError(instance, kind, error instanceof Error ? error.message : String(error));
}

/**
 * 終了したトラックを Status の文言へ反映する
 *
 * 購読とセッションは維持されるため status は connected (エラー status のトラックがあれば
 * error) のままとする。トラックの終了で後始末しないため、パネルが何も届かない状態になる。
 */
export function refreshTrackEndStatus(instance: sub.SubscriberInstance): void {
  if (!canApplyStatusUpdate(instance)) {
    return;
  }
  applySubscribedStatus(instance);
}

/**
 * 画面の「Catching up」の表示を、映像と音声の境界と終了状態から決める
 *
 * 境界を越えていないトラックがあれば追いつき中とする。ただし、境界の無いトラック (購読の
 * 時点で Object が無い) と、PUBLISH_DONE で終わったトラックは完了として扱う。
 */
/** 同じ音声 Object を 2 回受け取ったときに、2 回目を捨てるために覚える数 (src と同じ) */

export function applyCatchUpPending(instance: sub.SubscriberInstance, gates: CatchUpGates): void {
  // 終わったトラックは境界を越える Object が来ないため、完了していなくても追いつき中としない。
  // SUBSCRIBE_OK と PUBLISH_DONE が同じチャンクで届くと終了の後に境界が設定されるため、
  // 終了の時点で畳むだけでは足りない
  instance.catchUpPending.value =
    (!gates.video.catchUpCompleted && instance.videoTrackEnd.value === null) ||
    (!gates.audio.catchUpCompleted && instance.audioTrackEnd.value === null);
}

/**
 * 追いつきの判定を待たずにそのトラックを終えたものとして扱う
 *
 * 位置が分からない Object を再生したときと、トラックが PUBLISH_DONE で終わったときに使う。
 * どちらも境界を越える Object が来ないため、判定を待ち続けると「Catching up」が Stop まで残る。
 */
function foldCatchUpGate(
  instance: sub.SubscriberInstance,
  gate: CatchUpGate,
  gates: CatchUpGates,
): void {
  // 完了済みのトラックは表示に出さないため、何もしなくてよい
  if (gate.catchUpCompleted) {
    return;
  }
  gate.markPositionUnknown();
  applyCatchUpPending(instance, gates);
}

/**
 * トラックの終了 (PUBLISH_DONE) を購読へ反映する
 *
 * draft-ietf-moq-transport-23 §9.9 (PUBLISH_DONE): publisher は購読の最後のメッセージとして
 * PUBLISH_DONE を送る。これはトラック単位の購読の終了であり、セッションの終了ではない。
 * セッションは明示的に閉じるまで維持し (§6.6 Termination の CONNECTION_CLOSE /
 * CLOSE_WEBTRANSPORT_SESSION)、他の購読への影響を考慮する ("Implementations need to consider
 * the impact on other outstanding subscriptions before making this choice.")。したがってここ
 * では後始末をしない。終わったトラックの状態と表示だけを変える。
 *
 * 停止した購読の終了は次の購読の signal に触らない (createAttemptGuard を参照)。
 *
 * @returns 今の購読の終了だったか (停止した購読の終了では何もせず false を返す)
 */
export function handleTrackEnd(
  instance: sub.SubscriberInstance,
  track: "video" | "audio",
  publishDone: PublishDoneInfo,
  gates: CatchUpGates,
  isCurrentAttempt: () => boolean,
): boolean {
  const message = track === "video" ? "video stream ended" : "audio stream ended";
  if (!isCurrentAttempt()) {
    // 停止した購読に遅れて届いた終了も、Debug パネルのイベントとしては残す (セッションの close を
    // stop 主導でも記録するのと同じ方針)。signal は次の購読のものなので触らない
    logPublishDoneEnd(instance.id, message, publishDone);
    return false;
  }
  applyTrackEnd(instance, track, publishDone);
  // 終わったトラックの追いつきの判定は待たない (待つと「Catching up」が Stop まで残る)
  foldCatchUpGate(instance, track === "video" ? gates.video : gates.audio, gates);
  refreshTrackEndStatus(instance);
  logPublishDoneEnd(instance.id, message, publishDone);
  endPrimaryPlayback(instance, track);
  return true;
}

/**
 * PUBLISH_DONE による購読の終了を Debug パネルへ記録する
 *
 * レベルはエラー status かどうかで決まる。停止した購読に遅れて届いた終了も残す (セッションの
 * close を stop 主導でも記録するのと同じ方針)。signal を触るかは呼び出し側が決める。
 *
 * テストから呼べるよう export する (パッケージ公開 API ではない)。
 */
export function logPublishDoneEnd(
  subscriberId: string,
  message: string,
  publishDone: PublishDoneInfo,
): void {
  // レベルは画面の表示と同じ判定から取る (判定源を増やさない)
  const state = resolveTrackEndState(publishDone);
  addLog(state.isError ? "error" : "info", `[${subscriberId}] ${message}`, {
    statusCode: state.statusLabel,
    reasonPhrase: state.reasonPhrase,
  });
}

/**
 * canvas の幅の上限 (px)
 *
 * 4K のような大きなフレームで canvas の実寸をそのまま使うと、1 枚あたりの描画
 * コストが大きくなり、60 / 120 fps の表示がかくつく。表示は CSS で拡縮されるため、
 * canvas はこの幅に抑えて描く。
 */
const MAX_CANVAS_WIDTH = 1280;

/**
 * jitter buffer が無効なときの表示待ちフレームのキューの上限 (枚)
 *
 * 到着と復号のゆらぎを吸収するために保持する。実回線では受信チャンクに複数の
 * Object がまとまって入り、復号もまとめて完了することがあるため、数枚では
 * あふれてフレームが落ちる。表示周期 (60 Hz で約 16 ms) より配信周期が長ければ
 * キューは自然に減るため、通常の遅延は小さいままである。上限を超えた分は古い方から
 * 捨てる (配信 fps が表示 fps を超える場合と cache replay の追い上げ中は、常に
 * 最新側へ追いつく)。
 */
const MAX_PENDING_FRAMES = 12;

/**
 * 復号の出力で TIMESTAMP の種類と位置を引くために覚えておく数の上限
 *
 * 再生の入口 (MediaPlayout) の `maxTrackedDecodeInputs` に渡す。decoder に渡してから
 * 出力されるまでの間だけ覚える。出力されなかった (decoder のエラーで捨てられたなど) 分が
 * 残り続けないよう、上限を超えたら古い方から忘れる。
 *
 * relay の cache から追いつく途中は decoder へまとめて渡すため、上限は追いつく分の数より
 * 大きくする。30 fps の映像 90 秒で 2700 枚、20 ms ごとの音声 90 秒で 4500 個であり、
 * 余裕をみて 8192 にする。上限を超えた分は位置が分からないため、cache から届いた分でも
 * 描画と再生をしてしまう (そこまで溜まるのは復号が追いつかない場合である)
 */
const MAX_TRACKED_DECODE_INPUTS = 8192;

/**
 * Catalog の `videoTrack` から `VideoDecoderConfig` を組み立てる。
 * canonical 形式 (avc1 / hvc1) で必要な description は MSF Catalog の Initialization Data
 * (Base64) から復元する。
 * draft-ietf-moq-msf-02 では `initData` (旧 §5.1.20) が `Catalog.initDataList` (§5.1.7) +
 * `CatalogTrack.initRef` (§5.2.14) の参照に分離されたため、`resolveInitData` 経由で取得する。
 * draft-ietf-moq-loc-05 §2.1.2 の用途は変わらない。
 *
 * ブラウザ API に依存しないため、Catalog からの codec 解決の契約はここで検証できる。
 */
export function buildVideoDecoderConfig(
  videoTrack: MediaSubscriberTrack,
  catalog: MediaSubscriberCatalog,
  trackProperties?: ReadonlyArray<Property>,
): VideoDecoderConfig {
  if (!videoTrack.codec) {
    throw new Error("video track codec is not specified in catalog");
  }
  const decoderConfig: VideoDecoderConfig = {
    codec: videoTrack.codec,
    // WebCodecs に低遅延復号を指示する。Chrome はフレームの再順序に使う待ちを
    // 小さくし、最初のフレームをより早く出力する。
    optimizeForLatency: true,
    // width / height は Catalog の任意フィールドのため、値がある場合だけ載せる
    // (exactOptionalPropertyTypes では optional な codedWidth / codedHeight に
    //  undefined を代入できない)
    ...(videoTrack.width !== undefined ? { codedWidth: videoTrack.width } : {}),
    ...(videoTrack.height !== undefined ? { codedHeight: videoTrack.height } : {}),
  };
  // draft-ietf-moq-loc-05 §2.3.2.1 / Table 1: 再配信の Track VIDEO_CONFIG があれば
  // 古い初期データに優先する。仕様の節番号と要件は将来の版で変わり得る。
  const description = LOC.resolveVideoProperties(trackProperties, undefined).config;
  if (description !== undefined) {
    decoderConfig.description = new Uint8Array(description);
  } else {
    const initData = resolveInitData(catalog, videoTrack);
    if (initData !== undefined) decoderConfig.description = base64ToArrayBuffer(initData);
  }
  return decoderConfig;
}

/**
 * 選択した映像 track の VideoDecoderConfig を組み立てる
 *
 * LOCMAF の track は CMAF Header から取り出した設定を使い、LOC の track は既存の
 * MSF の設定を使う。CMSF の cmaf track は再生できないため拒否する。
 *
 * @param locmafPlayback - LOCMAF の再生アダプター。LOCMAF 以外の track では null
 * @throws Error cmaf track、または LOCMAF で再生アダプターが未初期化のとき
 */
export function buildVideoDecoderConfigForTrack(
  videoTrack: MediaSubscriberTrack,
  catalog: MediaSubscriberCatalog,
  locmafPlayback: LocmafTrackPlayback | null,
): VideoDecoderConfig {
  assertSupportedSubscriberTrack(videoTrack);
  if (isLocmafTrack(videoTrack)) {
    if (locmafPlayback === null) {
      throw new Error(`LOCMAF playback is not initialized for track '${videoTrack.name}'`);
    }
    return buildLocmafVideoDecoderConfig(locmafPlayback, videoTrack);
  }
  return buildVideoDecoderConfig(videoTrack, catalog);
}

/**
 * Subscriber インスタンスの統計フィールドを初期値へリセットする。
 * `startSubscribing` 開始時に decode カウンタや位置情報をクリアする。
 */
export function resetSubscriberStats(instance: sub.SubscriberInstance): void {
  instance.framesDecoded.value = 0;
  instance.keyFramesDecoded.value = 0;
  instance.objectsReceived.value = 0;
  instance.currentGroup.value = 0;
  instance.currentSubGroup.value = 0;
  instance.bytesReceived.value = 0;
  instance.objectsWithExtensions.value = 0;
  instance.chunksCreated.value = 0;
  instance.chunksDecoded.value = 0;
  instance.chunksSkipped.value = 0;
  instance.catchUpFramesSkipped.value = 0;
  instance.staleFramesDropped.value = 0;
  instance.missingReferenceFramesDropped.value = 0;
  instance.decodeErrors.value = 0;
  instance.playoutTiming.value = EMPTY_PLAYOUT_TIMING;
  // 同期の推定も前の購読の値を持ち越さない (映像の購読を始めると作り直す)
  instance.avSync.value = sub.EMPTY_AV_SYNC;
  // 前提から外れた状態の警告も前の購読の値を持ち越さない
  instance.preconditionWarnings.value = [];
  instance.largestLocation.value = null;
  instance.audioObjectsReceived.value = 0;
  instance.audioDatagramObjectsReceived.value = 0;
  instance.audioChunksDecoded.value = 0;
  instance.audioReceiveDelayMs.value = null;
  instance.audioMaxReceiveDelayMs.value = null;
  instance.audioCatchUpObjectsSkipped.value = 0;
  // 順序逆転と重複の計器も購読ごとに数え直す (前の購読の値を次の購読へ持ち越さない)
  instance.duplicateObjectsDropped.value = 0;
  instance.outOfOrderObjectsReceived.value = 0;
  instance.maxOutOfOrderGroupDistance.value = 0;
  // 順序器が復号へ渡す前に捨てた遅着も、購読ごとに数え直す
  instance.lateAudioObjectsDropped.value = 0;
  instance.audioLastLevel.value = null;
  instance.audioPeakDbfsLeft.value = null;
  instance.audioPeakDbfsRight.value = null;
  instance.audioRmsDbfsLeft.value = null;
  instance.audioRmsDbfsRight.value = null;
  instance.audioWaveformLeft.value = null;
  instance.audioWaveformRight.value = null;
  instance.audioPlayoutRebases.value = 0;
  instance.audioPlayoutDrops.value = 0;
  // 音を加工した量 (時間圧縮と補間) は 500 ms の反映でしか更新しないため、購読を始めた
  // 時点で戻さないと前の購読の値が次の購読の最初まで残る
  instance.audioPlayoutCompressedMs.value = 0;
  instance.audioPlayoutConcealedMs.value = 0;
  instance.audioPlayoutConcealments.value = 0;
  instance.audioPlayoutTiming.value = EMPTY_AUDIO_PLAYOUT_TIMING;
  instance.audioHostDelay.value = EMPTY_HOST_DELAY;
  instance.audioDelay.value = sub.EMPTY_AUDIO_DELAY;
  instance.audioPlayoutCatchUp.value = EMPTY_AUDIO_RECEIVE_CATCH_UP;
  // 購読より長く生きる Context の状態・レート・出力遅延は、再生中なら保持する。
  // 消すと次の statechange まで観測できない。イベントの回数だけ購読ごとに数え直す。
  if (!instance.audioPlaybackEnabled.value) {
    instance.audioContextState.value = null;
    instance.audioContextSampleRate.value = null;
    instance.audioContextBaseLatencyMs.value = null;
    instance.audioContextOutputLatencyMs.value = null;
  }
  instance.audioContextStateChanges.value = 0;
}

/**
 * 受信 Object から `EncodedVideoChunk` に渡す内容を決める
 *
 * publisher 側の Object 送信 (`usePublisher` の `buildObjectSendPlan`) が付与した
 * TIMESTAMP と VIDEO_FRAME_MARKING を読み、chunk の type と timestamp に変換する。
 * キーフレーム判定は `isVideoKeyFrameObject` に委譲する (同じ規則を二重実装しない)。
 * VIDEO_FRAME_MARKING は任意の Property であり、無い場合は Group 先頭の
 * Object ID 0 をキーフレームとして扱う。Properties が無い / 空の Object も
 * Object ID だけで判定し、timestamp は 0 にする。
 *
 * `timestampKind` は TIMESTAMP の種類である。draft-ietf-moq-loc-05 §2.3.1.1 / §2.3.1.2 に
 * より、Timescale が無ければ Unix epoch マイクロ秒の壁時計 (`wallClock`)、あれば
 * メディア時刻 (`mediaTime`) である。TIMESTAMP が無ければ `none`。再生時間の統計は
 * `wallClock` のときだけ送信から受信までの遅延を求める。
 *
 * TIMESCALE は Track と Object の両方に置ける (同 §2.3.1.2) ため、`trackProperties`
 * (SUBSCRIBE_OK の Track Properties) も見て解決する (Object 優先、Track はフォールバック。
 * 音声側の `LOC.resolveAudioProperties` と同じ形)。Track に TIMESCALE を載せる publisher の
 * 映像を壁時計と誤判定し、同期の推定が無効な値になるのを避ける。
 *
 * ブラウザ API に依存しないため、LOC 復号の契約はここで検証できる。
 */
export function buildVideoChunkPlan(
  trackProperties: ReadonlyArray<Property> | undefined,
  obj: MoqtObject,
): {
  type: "key" | "delta";
  timestamp: number;
  timestampKind: PlayoutTimestampKind;
} {
  let timestamp = 0;
  let timestampKind: PlayoutTimestampKind = "none";
  let frameMarking: LOC.VideoFrameMarking | undefined;

  if (obj.properties !== undefined && obj.properties.length > 0) {
    const locProperties = LOC.resolveVideoProperties(trackProperties, obj.properties);

    // TIMESTAMP から timestamp を取得する。EncodedVideoChunk の timestamp はマイクロ秒の
    // ため、Timescale があれば換算する (§2.3.1.2。音声と同じ換算)
    if (locProperties.timestamp !== undefined) {
      timestamp = Number(
        LOC.toDecoderMicroseconds(locProperties.timestamp, locProperties.timescale),
      );
      timestampKind = locProperties.timescale === undefined ? "wallClock" : "mediaTime";
    }

    frameMarking = locProperties.frameMarking;
  }

  return {
    type: isVideoKeyFrameObject(obj.objectId, frameMarking) ? "key" : "delta",
    timestamp,
    timestampKind,
  };
}

/**
 * 初回の映像 SUBSCRIBE に載せるフィルタと NEW_GROUP_REQUEST を解決する
 *
 * 新しい Group を要求するときは、Location Filter を Next Group にして現在の Group の
 * cache を購読しない。フィルタなし (全 Object) にすると、要求までの間に現行 Group の
 * 先頭から届き、表示しないフレームを復号器へ詰め込んでしまう。
 * それ以外の購読では、従来の初回 fill の設定を使う。
 *
 * @param newGroupRequestEnabled - NEW_GROUP_REQUEST を SUBSCRIBE に載せるか
 */
export function resolveInitialVideoSubscribeOptions(
  newGroupRequestEnabled: boolean,
): Pick<SubscribeOptions, "newGroupRequest" | "filter" | "fill"> {
  if (newGroupRequestEnabled) {
    // draft-ietf-moq-transport-23 §3.3.1 / §9.19.9:
    // startGroup=0 の相対指定は LARGEST_OBJECT の次の Group の先頭から開始する
    return { newGroupRequest: 0n, filter: { startGroup: 0n } };
  }
  return VIDEO_INITIAL_FILL_OPTIONS;
}

/**
 * 新しい Group を要求した購読で、境界以前の映像 Object を復号対象から外す
 *
 * 境界が未確定の間は cache かどうかを判定できないため、復号対象に残す。ここで捨てると、
 * SUBSCRIBE_OK より先に届いた新しい Group のキーフレームを失い、次のキーフレームまで
 * 復号できなくなる。境界の判定は表示側の admitPresentFrame でも行う。
 *
 * @param objects - 復号へ渡す候補の映像 Object
 * @param gate - 映像トラックの追いつき境界
 * @returns 復号へ渡す Object と、cache として捨てた件数
 */
export function filterVideoObjectsBeforeCatchUpBoundary(
  objects: readonly ReceivedVideoObject[],
  gate: CatchUpGate,
): { decodable: ReceivedVideoObject[]; skipped: number } {
  const decodable: ReceivedVideoObject[] = [];
  let skipped = 0;
  for (const received of objects) {
    const { object } = received;
    if (gate.isBeforeBoundary({ group: object.groupId, object: object.objectId })) {
      skipped += 1;
      continue;
    }
    decodable.push(received);
  }
  return { decodable, skipped };
}

/**
 * 復号前の遅延の段が保持する音声 Object
 *
 * 到着時刻は受信の遅れ (`audio.receiveDelayMs`) と入力の遅れを、復号時ではなく到着時点の
 * 値で測るために持つ。遅延の分だけ受信の遅れが大きく見えると、受信側の追いつきの判定が
 * 誤る。
 */
interface DelayedAudioObject {
  readonly object: MoqtObject;
  readonly viaDatagram: boolean;
  readonly source: number;
  /** object コールバックで受け取った時刻 (`performance.now()`) */
  readonly receivedAtMs: number;
  /**
   * 音を復号せず、明示された Audio Config の適用だけを行う Object か
   *
   * 順序器が遅着として捨てた Object でも、初めて見る新しい構成は失わないために使う。
   * 受信と復号の統計には数えない。
   */
  readonly configurationOnly?: boolean;
}

/** パケットレベル jitter buffer が保持する音声パケット */
interface BufferedAudioObject {
  readonly item: DelayedAudioObject;
  readonly current: sub.SubscriberInstance;
  readonly record: MediaPlayoutAudioDecodeInput;
  readonly timestamp: number;
  readonly flushed: boolean;
  readonly source: number;
  readonly decoder: AudioDecoderWrapper;
}

/** Object が占めるバイト数 (受信統計と同じ定義) */
function objectBufferedBytes(obj: MoqtObject): number {
  return obj.payload.byteLength + (obj.properties?.byteLength ?? 0);
}

const MAX_VIDEO_CONFIG_OBJECTS = 32;
const MAX_VIDEO_CONFIG_BYTES = 4 * 1024 * 1024;

/** 復号前の段を出た映像を、同じセッション内でも供給元ごとのチェーンに分ける。 */
export class SubscriberVideoDecodeQueue {
  private generation = 0;
  private configuring: { objects: ReceivedVideoObject[]; bytes: number } | null = null;

  constructor(private readonly chain: { current: Promise<void> }) {}

  reset(): void {
    this.generation++;
    this.chain.current = Promise.resolve();
    this.configuring = null;
  }

  beginConfiguration(): void {
    this.reset();
    this.configuring = { objects: [], bytes: 0 };
  }

  finishConfiguration(): ReceivedVideoObject[] {
    const objects = this.configuring?.objects ?? [];
    this.configuring = null;
    return objects;
  }

  append(
    objects: readonly ReceivedVideoObject[],
    decode: (received: ReceivedVideoObject) => void | Promise<void>,
  ): void {
    const pending = this.configuring;
    if (pending !== null) {
      // 構成中に期限を迎えたフレームは既に順序が確定している。先頭のキーを残すため、
      // 上限を超えたフレームを捨てる。構成完了後は遅延の段をもう通さない。
      for (const received of objects) {
        if (pending.objects.length >= MAX_VIDEO_CONFIG_OBJECTS) break;
        const bytes = objectBufferedBytes(received.object);
        if (pending.bytes + bytes > MAX_VIDEO_CONFIG_BYTES) continue;
        pending.objects.push(received);
        pending.bytes += bytes;
      }
      return;
    }

    const generation = this.generation;
    for (const received of objects) {
      this.chain.current = this.chain.current
        .then(async () => {
          if (generation === this.generation) await decode(received);
        })
        .catch(() => {});
    }
  }
}

/**
 * 受け取った映像 Object を統計に記録する (object コールバックで、保留に渡す前に呼ぶ)
 *
 * 到着時刻は object コールバックで受け取った時刻であり、Group の切り替えで保留した
 * 時間を含めない。保留は受信側の処理であり、経路 (relay と回線) の到着の遅れではない。
 *
 * - 位置 (Group ID / Object ID / Prior Object ID Gap) と Subgroup ID を、止まりの原因と
 *   受信の欠けのために記録する
 * - TIMESTAMP があれば、到着の揺らぎのために記録する。壁時計のときは送信から受信までの
 *   遅延も求める
 *
 * LOC の Properties を読めない Object は、位置だけを記録する (復号の失敗は handleObject が
 * 数える)。
 *
 * @param timeOriginMs - `performance.timeOrigin`。受け取った時刻を壁時計に換算する
 * @param trackProperties - SUBSCRIBE_OK の Track Properties。TIMESTAMP の種類
 *   (壁時計かメディア時刻か) は TIMESCALE が Track と Object のどちらにあっても決まる
 *   (draft-ietf-moq-loc-05 §2.3.1.2) ため、Object の Properties と合わせて解決する
 */
export function recordVideoReceived(
  stats: PlayoutTimingStats,
  received: ReceivedVideoObject,
  timeOriginMs: number,
  trackProperties: ReadonlyArray<Property> | undefined,
  recordedAtMs = received.receivedAtMs,
): void {
  const obj = received.object;
  let plan: ReturnType<typeof buildVideoChunkPlan> | null = null;
  let priorObjectIdGap = 0n;
  try {
    plan = buildVideoChunkPlan(trackProperties, obj);
    priorObjectIdGap = priorObjectIdGapOf(obj.properties);
  } catch {
    // 位置だけを記録する
  }
  const timestampMicros = plan === null || plan.timestampKind === "none" ? null : plan.timestamp;
  stats.recordObjectReceived(
    { groupId: obj.groupId, objectId: obj.objectId, priorObjectIdGap },
    obj.subgroupId,
    timestampMicros,
    received.receivedAtMs,
    recordedAtMs,
  );
  if (plan === null || timestampMicros === null) {
    return;
  }
  stats.recordArrival(
    received.receivedAtMs,
    timestampMicros,
    plan.timestampKind === "wallClock" ? timeOriginMs + received.receivedAtMs : null,
    recordedAtMs,
  );
}

/**
 * `SubscriberInstance` が保持する外部リソース (映像と音声の `decoder` / `catalog` 購読 /
 * 音声トラックの購読 / event timeline の購読 / `SUBSCRIBE_TRACKS` の購読 /
 * `PUBLISH` から確立した購読 / `session`) を fire-and-forget で解除し、canvas を
 * 初期色で塗り潰す。
 *
 * WebTransport が close コールバックを同期 dispatch する実装で teardownSubscriber が
 * 再入する可能性があるため、`session.value = null` を `sessionInstance.close()` より
 * 先に立てる順序を維持する (session.value が残ったまま再入すると teardown が二重に走る)。
 *
 * canvas 塗り潰しは decoder の停止と一体で行うことで「停止した decoder の最終フレームが
 * 残る」表示不整合を避けるため本関数内に置く。
 */
export function closeSubscriberResources(
  instance: sub.SubscriberInstance,
  canvas: HTMLCanvasElement | null,
): void {
  // 解除の順序と signal の null 化は共有実装が持つ。本関数は canvas の塗り潰しを
  // decoder の停止と一体で挟むだけである
  releaseSubscriberResources(instance, {
    onDecodersClosed: () => {
      if (canvas) {
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.fillStyle = "#1e293b";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
        }
      }
    },
  });
}

/**
 * `SubscriberInstance` の状態 signal 群を初期値にリセットし、フックローカル参照
 * (映像 / 音声の Promise チェーン) を巻き戻す。
 *
 * `status` / `statusMessage` / `isStopping` は触らない (停止操作の表示は呼び出し側の責務)。
 *
 * 本関数の末尾で `settingsDisabled` の再有効化を判定する。他の Subscriber と Publisher の
 * どれも接続設定を使っていなければ有効に戻す (購読の確立を待っている Subscriber と、配信を
 * 始めている途中で connect を待っている Publisher も使っているとみなす)。
 * `hasActiveSubscriber` はこのインスタンスの `subscriber` と `isStarting` も数えるため、
 * 両方を下ろしてから判定する (止めたインスタンス自身を数えない)。
 */
export function resetSubscriberState(
  instance: sub.SubscriberInstance,
  chains: {
    video: { current: Promise<void> };
    audio: { current: Promise<void> };
  },
): void {
  instance.subscriber.value = null;
  // 確立を待っている購読も後始末で終わる
  instance.isStarting.value = false;
  instance.isSettingUp.value = false;
  instance.isSetupOnly.value = false;
  instance.connectedNamespace.value = null;
  instance.customTrackErrors.clear();
  instance.catalogSubscriber.value = null;
  instance.catalog.value = null;
  instance.decoder.value = null;
  instance.decoderConfigured.value = false;
  instance.codec.value = "";
  instance.dynamicGroupsSupported.value = false;
  instance.httpVersion.value = null;

  instance.audioSubscriber.value = null;
  instance.audioDecoder.value = null;
  instance.audioDecoderConfigured.value = false;
  instance.audioLastLevel.value = null;
  instance.audioPeakDbfsLeft.value = null;
  instance.audioPeakDbfsRight.value = null;
  instance.audioRmsDbfsLeft.value = null;
  instance.audioRmsDbfsRight.value = null;
  instance.audioWaveformLeft.value = null;
  instance.audioWaveformRight.value = null;
  // 再生トグルは既定 (無効) に戻す。audio graph は呼び出し側が停止する
  instance.audioPlaybackEnabled.value = false;
  // event timeline の購読と受信したメッセージも購読が無い状態に戻す
  instance.eventSubscriber.value = null;
  instance.eventObjectsReceived.value = 0;
  instance.eventMessages.value = [];
  // SUBSCRIBE_TRACKS の購読と確立した PUBLISH 購読も購読が無い状態に戻す
  instance.tracksSubscription.value = null;
  instance.publishedSubscriptions.value = [];
  instance.publishedObjectsReceived.value = 0;
  instance.publishedVideoHandler = null;
  instance.publishedVideoSubgroupEnd = null;
  instance.publishedAudioHandler = null;
  instance.publishedVideoResume = null;
  instance.publishedAudioResume = null;
  playbackHandoffs.delete(instance);
  // 同期の推定は購読が無い状態の既定値に戻す
  instance.avSync.value = sub.EMPTY_AV_SYNC;
  // 前提から外れた状態の警告も購読が無い状態に戻す
  instance.preconditionWarnings.value = [];

  instance.largestLocation.value = null;
  // 追いつき中の表示も購読が無い状態に戻す (境界そのものは呼び出し側が消す)
  instance.catchUpPending.value = false;
  // トラックの終了状態も購読が無い状態に戻す (次の購読へ持ち越さない)
  instance.videoTrackEnd.value = null;
  instance.audioTrackEnd.value = null;

  chains.video.current = Promise.resolve();
  // 音声のチェーンも巻き戻す。停止後に残った処理が新しいセッションの signal を
  // 汚さないよう、世代の同一性は各ハンドラ側でも確認する
  chains.audio.current = Promise.resolve();

  if (!instance.sharedSession && !sub.hasActiveSubscriber.value && !pub.hasActivePublisher.value) {
    settings.settingsDisabled.value = false;
  }
}

/**
 * startSubscribing の 1 回の購読が、今の購読かを判定する関数を作る
 *
 * 購読を始めるたびに AbortController を作り直す。コールバックは、登録した回の signal が
 * 今の AbortController の signal と同じときだけ今の購読のものである。停止した購読の
 * session の close のコールバックは、close の完了 (relay との往復) の後に届くため、
 * 次の購読を始めた後に届くことがある。そのコールバックで次の購読を後始末しない
 */
export function createAttemptGuard(
  ref: { current: AbortController | null },
  signal: AbortSignal,
): () => boolean {
  return () => ref.current?.signal === signal;
}

// AbortController ベースの中断検知ヘルパー。
// signal.aborted が立っていれば cleanup を呼んでから true を返す。
// cleanup が例外を投げても判定結果は失われないよう握り潰す
// (中断時の後始末は fire-and-forget)。
export function checkAborted(signal: AbortSignal, cleanup: () => void): boolean {
  if (signal.aborted) {
    try {
      cleanup();
    } catch {
      // 中断時の後始末で発生した例外は無視する
    }
    return true;
  }
  return false;
}

export function handleDebugMessage(subscriberId: string, message: DebugMessage): void {
  logDebugMessage(`[${subscriberId}]`, message);
}

/** 購読の接続に使う設定 (接続 URL / Track Namespace / 接続オプション) */
interface SubscriberConnectSettings {
  /** 接続に使う MOQT URI (fragment を含む) */
  readonly connectUrl: string;
  /** 接続に使う Track Namespace のフィールド列 */
  readonly namespaceArray: string[];
  /** `connect()` に渡すオプション */
  readonly connectOptions: ReturnType<typeof settings.buildConnectOptions>;
}

/**
 * 購読の接続に使う設定を決める
 *
 * 有効な接続先の候補があれば、その中から 1 つを選ぶ。接続 URL・Track Namespace・
 * Authorization Token は候補の fragment から決め、接続設定の signal は変えない
 * (ほかの接続の設定表示に影響しない)。購読ごとに選ぶ候補が変わり得るため、どの候補へ
 * 繋いだかはこの購読のインスタンスに残してパネルに表示し、Debug ログにも出す。
 */
function resolveSubscriberConnectSettings(
  subscriberId: string,
  instance: sub.SubscriberInstance,
): SubscriberConnectSettings {
  const target = settings.resolveConnectTarget(instance.candidateSelection.value);
  if (target.selectedServerUrl !== null) {
    addLog("info", `[${subscriberId}] selected the connection target from the candidates`, {
      url: target.selectedServerUrl,
    });
  }
  instance.selectedServerUrl.value = target.selectedServerUrl;
  return {
    connectUrl: target.connectUrl,
    namespaceArray: settings.resolveConnectNamespace(target),
    connectOptions: settings.buildConnectOptions(settings.resolveConnectAuthorizationToken(target)),
  };
}

/**
 * 接続先が決まっていることを確かめる
 *
 * MOQT URI 欄は登録した候補の表示欄で、手入力は無い。候補も共有リンクの接続先も無ければ
 * 接続先が決まらないため、接続の前に理由を出す。
 */
function assertConnectUrl(connectUrl: string, selection: CandidateSelection): void {
  const problem = settings.connectTargetProblem(connectUrl, selection);
  if (problem !== null) {
    throw new Error(problem);
  }
}

// preact 11 では useRef<T>(null) の戻り値が RefObject<T | null> になるため、
// null を許容するシグネチャにしている。実装側は canvasRef.current を
// null チェックしてから利用する。
/**
 * 現在時刻 (performance.now と同じ軸のミリ秒)
 *
 * フックの関数の直下で `performance.now()` を呼ぶと、React Compiler の純粋性の検査に
 * 引っかかる。時刻を読む関数をモジュールの外へ寄せ、呼び出し側の関数を純粋に見せる
 */
function nowMs(): number {
  return performance.now();
}

export function useSubscriber(
  subscriberId: string,
  canvasRef: RefObject<HTMLCanvasElement | null>,
) {
  // 親が Map から削除した後にアンマウントされても、接続設定の管理者を判別する。
  const sharedSessionRef = useRef(
    sub.subscriberInstances.peek().get(subscriberId)?.sharedSession ?? false,
  );
  // ライブオブジェクトの順次処理用 Promise チェーン (レンダリング間で安定参照)
  const chainRef = useRef<Promise<void>>(Promise.resolve());
  const videoDecodeQueueRef = useRef(new SubscriberVideoDecodeQueue(chainRef));
  // 音声 object の順次処理用 Promise チェーン (映像とは独立させる)
  const audioChainRef = useRef<Promise<void>>(Promise.resolve());
  // 停止時に音声を鳴らし切る処理 (flush → drain → AudioContext.close)。
  // 二重呼び出しは同じ Promise を共有し、AudioContext も 1 回だけ閉じる。
  // 音声の再生のライフサイクル (audioPlaybackController) と、復号の対応付けの両方が使う
  const audioStopRef = useRef(new SubscriberAudioStop());
  // 音声を鳴らす AudioContext のサンプルレート (Hz)。復号器の configure と同じ解決値
  // (`resolveAudioContextSampleRate`) を、音声の購読を始めるときに保存する。AudioContext は
  // 再生のトグルで作られるため、購読の開始までに決めた値を ref 経由で渡す
  // 復号フレームとの不要なリサンプルを避ける。
  const audioContextSampleRateRef = useRef<number>(DEFAULT_AUDIO_SAMPLE_RATE);
  // startSubscribing の中断検知用 AbortController (レンダリング間で安定参照)
  const abortControllerRef = useRef<AbortController | null>(null);
  // 音声と映像の再生の入口。時間軸 (時間軸への記録・表示時刻の決定)、音声の再生
  // (目標の決定・予約・計器への記録)、映像の表示 (表示待ちのキュー・表示周期の
  // 選択・計器への記録)、復号へ渡した入力の対応表をまとめて持つ (moqt-js の
  // src/playout/mediaPlayout.ts)。購読を始めるたびに設定 (jitterBufferEnabled) と catalog の
  // targetLatency に合わせて作り直す。音声と映像の両方をこの 1 つの時間軸へ observe する
  // ことで、同じ式の表示時刻で揃える
  const mediaPlayoutRef = useRef<MediaPlayout | null>(null);
  // 直前の同期の状態 (基準を共有できているかとその理由)。変わったときだけログに残す
  const avSyncStateRef = useRef<AvSyncState | null>(null);
  // relay の cache から追いつく途中かどうかを、SUBSCRIBE_OK の LARGEST_OBJECT を境界に
  // 判定する。映像と音声は別の Track であり、SUBSCRIBE_OK が返す境界も別であるため、
  // Track ごとに 1 つ持つ
  const videoCatchUpGateRef = useRef(new CatchUpGate());
  const audioCatchUpGateRef = useRef(new CatchUpGate());
  // SUBSCRIBE の NEW_GROUP_REQUEST で新しい Group を要求した購読かどうか。
  // true の間は、要求前の cache をデコーダーへ渡さずに捨てる。
  const skipVideoCacheDecodeRef = useRef(false);
  // 映像 Object を復号してよいかを Group の順序と欠落から決める (handleObject が使う)。
  // decoder を構成するたびに初期化し、キーフレームから始める
  const videoDecodeOrderRef = useRef(new VideoDecodeOrder());
  // 受信から表示までの時間の統計 (到着・復号・表示で記録する)。購読を始めるたびに
  // 初期化し、PLAYOUT_TIMING_PUBLISH_INTERVAL_MS ごとに signal へ反映する
  const playoutTimingRef = useRef(
    new PlayoutTimingStats(PLAYOUT_TIMING_WINDOW_MS, performance.timeOrigin),
  );
  const playoutTimingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // 音声の再生の観測 (鳴るはずの時刻・届いた時刻・鳴り始める時刻と、鳴らなかった量)。
  // 音声の購読を始めるたびに初期化し、PLAYOUT_TIMING_PUBLISH_INTERVAL_MS ごとに
  // signal へ反映する (src/playout/audioPlayoutTimingStats.ts)
  const audioPlayoutTimingRef = useRef(
    new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, performance.timeOrigin),
  );
  const audioPlayoutTimingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // メインスレッドの停止 (PerformanceObserver の longtask) と音声の到着の重なりの計器。
  // 音声の購読を始めるたびに作り直し、止めるときに observer を外す
  // (devtools/src/utils/hostDelayTracker.ts)
  const hostDelayTrackerRef = useRef(new HostDelayTracker());
  const hostDelayObserverRef = useRef<PerformanceObserver | null>(null);
  // 前の Group の Subgroup の stream が開いている間、次の Group の映像 Object を保留する
  // (src/groupSwitchGate.ts)。Object は Group ごとに別の stream で届き、前の Group の末尾が
  // 次の Group の先頭より後に届くと、VideoDecodeOrder が古い Group として捨てるため。
  // 購読を始めるたびと停止で初期化する
  const videoGroupGateRef = useRef(new GroupSwitchGate<ReceivedVideoObject>());
  // `object` 配送では Group 間の FIN 待ちの代わりに同じ Group の参照だけを期限まで待つ。
  const videoObjectOrdererRef = useRef<GroupObjectOrderer | null>(null);
  const videoGroupGateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const videoInitialFillRef = useRef<VideoInitialFill | null>(null);
  const videoInitialFillTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 復号前の再生遅延。購読中に設定を変えられるよう、音声と映像の段をまとめて持つ。
  // 0 のときは段を作らず、既存の経路をそのまま通す
  const preDecodeDelayRef = useRef<SubscriberPreDecodeDelay<
    ReceivedVideoObject,
    DelayedAudioObject
  > | null>(null);
  // LOC の音声の配送を媒体順に復号へ渡す順序器。購読ごとに 1 つ持ち、停止・破棄・
  // 購読の世代が変わるところで破棄する。対象は Catalog が宣言する LOC の raw Opus と
  // AAC-LC であり、それ以外の packaging / codec では使わない
  // 音声の復号順と、受信した符号化音声を保持する jitter buffer を 1 つにまとめる
  const audioDecodeRef = useRef<{
    order: AudioDecodeOrder<DelayedAudioObject> | null;
    jitterBuffer: AudioJitterBuffer<BufferedAudioObject> | null;
  }>({ order: null, jitterBuffer: null });
  // LOCMAF の映像と音声の再生アダプター。購読の開始時に作り、停止で捨てる
  const videoLocmafPlaybackRef = useRef<LocmafTrackPlayback | null>(null);
  const audioLocmafPlaybackRef = useRef<LocmafTrackPlayback | null>(null);
  // LOCMAF の共通メディア時刻を購読側の壁時計へ写す。購読の試行ごとに 1 つを持ち、
  // 映像と音声で同じオフセットを共有して A/V 同期を保つ
  const locmafTimelineRef = useRef(new LocmafWallClockMapper());
  // 購読中か。停止後に設定を変えても段を作らないために使う
  const preDecodeSubscribedRef = useRef(false);
  // 音声の段から復号チェーンへ流す関数。購読を始めるときに設定し、
  // 停止すると null にする (古い購読の handleAudioObject を呼ばないため)
  const appendAudioPreDecodeRef = useRef<((items: readonly DelayedAudioObject[]) => void) | null>(
    null,
  );
  // flush の間に復号チェーンへ積んだ Object に印を付けるか
  const capturingAudioFlushRef = useRef(false);

  /**
   * 音声の順序器を破棄する
   *
   * 購読の停止・削除・中断と、次の購読の開始前に呼ぶ。保留は復号へ渡さず、残った
   * タイマーも解除する。購読の切り替えで捨てた保留は遅着ではないため、
   * lateAudioObjectsDropped には数えない。
   */
  function resetAudioDecodeOrder(): void {
    const order = audioDecodeRef.current.order;
    audioDecodeRef.current.order = null;
    order?.reset();
    // 古い購読のパケットを残さない。購読の再開では同じ jitter buffer を新しい世代で使う
    audioDecodeRef.current.jitterBuffer?.clear();
  }

  /** 購読の開始と終了で、LOCMAF の再生アダプターと壁時計の写像を持ち越さない */
  function resetLocmafAttemptState(): void {
    videoLocmafPlaybackRef.current = null;
    audioLocmafPlaybackRef.current = null;
    locmafTimelineRef.current.reset();
  }

  /** 停止 (drain) の flush 用に、復号前の段の保持分を復号へ流す */
  function flushAudioPreDecode(): number {
    // 復号前の段の保持分を flush して復号へ流す。flush の通知は
    // appendAudioPreDecodeRef 経由で復号チェーンへ積まれるため、flush の後に外す。
    // 順序器の保留は、段の flush の通知で解除され得る。保留件数は段より先に取り、
    // 残った保留は段の後で flush する (二重に数えたり、数え落としたりしない)
    const order = audioDecodeRef.current.order;
    let flushed = order?.pendingCount ?? 0;
    capturingAudioFlushRef.current = true;
    try {
      flushed += preDecodeDelayRef.current?.flushAudio() ?? 0;
      order?.flush();
      audioDecodeRef.current.jitterBuffer?.flush();
    } finally {
      capturingAudioFlushRef.current = false;
    }
    appendAudioPreDecodeRef.current = null;
    return flushed;
  }

  // 音声の再生のライフサイクル (開始・停止・切り替え)。audio graph と開始の試行を持つため、
  // フックの再描画では作り直さない (useRef の遅延初期化)。再生の入口・signal・設定・計器は
  // 依存として渡す
  const audioPlaybackControllerRef = useRef<AudioPlaybackController | null>(null);

  // 再生先が変わったら、鳴らしている Context へ反映する。未再生なら次の開始で反映する。
  useSignalEffect(() => {
    const deviceId = settings.selectedAudioOutputDeviceId.value;
    void audioPlaybackControllerRef.current?.setOutputDevice(deviceId).catch((error: unknown) => {
      console.error("Failed to set audio output device:", error);
      addLog("error", `[${subscriberId}] failed to set audio output device`, {
        message: error instanceof Error ? error.message : String(error),
      });
    });
  });

  /**
   * 音声の再生のライフサイクルを返す (初回の利用時に作る)
   *
   * 描画の間に ref を触らないよう、UI の操作や購読の開始など描画の外から呼ぶ。ここで作ると
   * 再生中の audio graph を参照してしまうため、作るのは最初に使うときだけにする。
   */
  function getAudioPlaybackController(): AudioPlaybackController {
    const existing = audioPlaybackControllerRef.current;
    if (existing !== null) {
      return existing;
    }
    const controller = createAudioPlaybackController({
      subscriberId,
      mediaPlayoutRef,
      audioStopRef,
      flushAudioPreDecode,
      getAudioPlaybackEnabledSignal: () =>
        sub.getSubscriber(subscriberId)?.audioPlaybackEnabled ?? null,
      playAudioEnabled: settings.playAudioEnabled,
      getSelectedAudioOutputDeviceId: () => settings.selectedAudioOutputDeviceId.value,
      // 音声の購読を始めるときに決めた AudioContext のサンプルレート。再生のトグルで
      // AudioContext を作るときに読む
      getAudioContextSampleRate: () => audioContextSampleRateRef.current,
      // AudioContext の状態を signal へ写す。AudioContext を作った直後の初期状態も同じ
      // コールバックで届く。初期状態は statechange ではないため回数に数えない。
      onAudioContextStateChange: (state, contextSampleRate, baseLatencyMs, outputLatencyMs) => {
        const instance = sub.getSubscriber(subscriberId);
        if (instance === undefined) {
          return;
        }
        // 状態が null なら AudioContext がまだ無い。つまり今の通知は作った直後の初期状態
        if (instance.audioContextState.value !== null) {
          instance.audioContextStateChanges.value += 1;
        }
        instance.audioContextState.value = state;
        instance.audioContextSampleRate.value = contextSampleRate;
        instance.audioContextBaseLatencyMs.value = baseLatencyMs;
        instance.audioContextOutputLatencyMs.value = outputLatencyMs;
      },
      // AudioContext を閉じた。閉じた Context の状態を画面に残さない
      onAudioContextClosed: () => {
        const instance = sub.getSubscriber(subscriberId);
        if (instance === undefined) {
          return;
        }
        instance.audioContextState.value = null;
        instance.audioContextSampleRate.value = null;
        instance.audioContextBaseLatencyMs.value = null;
        instance.audioContextOutputLatencyMs.value = null;
      },
    });
    audioPlaybackControllerRef.current = controller;
    return controller;
  }

  /**
   * 復号した音を鳴らすかどうかを、再生の入口から渡される入力の情報で決める
   *
   * 記録から位置を引けなかった音は、境界と比べられないため、そのトラックの追いつき中の
   * 表示を終える (判定できないまま「Catching up」を出し続けない)。鳴らす側に倒す
   * (src/catchUpGate.ts)。
   */
  function admitAudioPlayout(input: MediaPlayoutAudioDecodeInput | null): boolean {
    const instance = sub.getSubscriber(subscriberId);
    if (!instance) {
      return true;
    }
    // 位置は省略できる (測れなかった値は省略してよい)。位置が無い音は境界と比べられない
    if (input === null || input.location === undefined || input.location === null) {
      markCatchUpUndecided(instance, audioCatchUpGateRef.current);
      return true;
    }
    return admitPlayAudio(instance, input.location);
  }

  /** 位置を確認できたライブ映像だけを、追いつき中の再生へ渡す。 */
  function admitVideoPlayout(input: MediaPlayoutVideoDecodeInput | null): false | CatchUpDecision {
    const instance = sub.getSubscriber(subscriberId);
    return instance !== undefined && admitPresentFrame(instance, input?.location ?? null);
  }

  /**
   * 購読を始めるときに、音声と映像の再生の入口を作り直す
   *
   * 時間軸の有効・無効と targetLatency は呼び出し側が決めた値をそのまま渡す。`video: false`
   * のときは映像の表示の組み立てを含めず、揃える相手がいない音声の並べ方を入口に選ばせる。
   *
   * 表示待ちのキューの上限は、jitter buffer の有効・無効 (`options.jitterBuffer`) から決める
   * (有効のときは入口の既定に任せ、無効のときは共有の時間軸を使わない分だけ小さくする。
   * 引数では受け取らない)。
   *
   * @param options.video - 映像の表示を含めるか
   * @param options.jitterBuffer - jitter buffer (共有の時間軸) を使うか
   * @param options.targetLatencyMs - catalog から解決した総遅延の目標 (ミリ秒)
   */
  async function createSubscriberMediaPlayout(options: {
    video: boolean;
    jitterBuffer: boolean;
    targetLatencyMs: number | null;
  }): Promise<MediaPlayout> {
    // 前の購読の映像の表示 (予約した表示と表示待ち) と、復号へ渡した映像入力の対応表を
    // 捨てる
    mediaPlayoutRef.current?.clearVideoQueue();
    const playout = createMediaPlayout({
      jitterBuffer: options.jitterBuffer,
      // jitter buffer が無効のときだけ、到着と復号のゆらぎを吸収するだけの小さな上限を
      // 渡す (有効のときは入口の既定 = JITTER_BUFFER_MAX_QUEUED_FRAMES に任せる)
      ...(options.jitterBuffer ? {} : { maxQueuedFrames: MAX_PENDING_FRAMES }),
      targetLatencyMs: options.targetLatencyMs,
      // 復号の出力で入力が引けなかった音に使う、意図した復号前の遅延。購読中に設定が
      // 変わったときは setIntentionalDelayMs で更新する
      intentionalDelayMs: preDecodeDelayRef.current?.delayMs ?? 0,
      // relay の cache から追いつく分を覚えられる上限にする。
      maxTrackedDecodeInputs: MAX_TRACKED_DECODE_INPUTS,
      audio: {
        // 計器は signal へ反映する 1 つのインスタンスを渡す (購読を始めるたびに reset する)
        timing: audioPlayoutTimingRef.current,
        // relay の cache から追いつく途中の音は鳴らさない
        admit: admitAudioPlayout,
      },
      video: options.video
        ? {
            syncToAudioOutput: true,
            output: {
              // rAF のコールバック内に canvas へ描くため、その vsync で表示される
              presentationLatencyTicks: 0,
              // 購読が終わったら描かない (canvas は描くときに引く)
              isAvailable: () => sub.getSubscriber(subscriberId) !== undefined,
              present: (frame, presentationMs) => drawFrame(frame, presentationMs),
            },
            timing: {
              recordQueueDrop: (timestamp) => playoutTimingRef.current.recordQueueDrop(timestamp),
              recordLateDrop: (timestamp, presentationMs) =>
                playoutTimingRef.current.recordLateDrop(timestamp, presentationMs),
            },
            // relay の cache から追いつく途中のフレームは描かない
            admit: admitVideoPlayout,
          }
        : null,
    });
    // 再生中の AudioContext があれば、作り直した入口へ鳴らす先を付ける
    mediaPlayoutRef.current = playout;
    await getAudioPlaybackController().attachPlaybackToPlayout(playout);
    return playout;
  }

  /** 復号順が確定した映像 Object を復号前の段へ渡す。 */
  function queueVideoForDecode(objects: ReceivedVideoObject[]): void {
    // 段が無い (遅延 0 または停止中) のときは既存の経路でそのまま復号する
    const delay = preDecodeDelayRef.current;
    for (const received of objects) {
      if (delay === null || !delay.pushVideo(received)) {
        appendVideoPreDecode([received]);
      }
    }
  }

  function stopWaitingForInitialFill(): void {
    if (videoInitialFillTimerRef.current === null) return;
    clearTimeout(videoInitialFillTimerRef.current);
    videoInitialFillTimerRef.current = null;
  }

  function resetInitialVideoFill(): void {
    stopWaitingForInitialFill();
    videoInitialFillRef.current = null;
  }

  function prepareInitialVideoFill(
    track: MediaSubscriberTrack,
    newGroupRequestEnabled: boolean,
  ): VideoInitialFill | null {
    resetInitialVideoFill();
    resetVideoGroupGate();
    // SUBSCRIBE に NEW_GROUP_REQUEST を載せたときは、その Group の先頭がキーフレームに
    // なるため、要求前に relay の cache へあった Object を復号する必要がない。
    // 表示しない cache を復号するとデコーダーに残り、ライブの復号を遅らせる。
    skipVideoCacheDecodeRef.current = newGroupRequestEnabled;
    // draft-ietf-moq-msf-02 §4.1.1: Object ごとに Subgroup が異なる配送でだけ同一 Group を
    // 並べ直す。仕様の節番号と要件は将来の版で変わり得る。
    const objectMapping = resolveLocStreamMapping(track) === "object";
    videoObjectOrdererRef.current = objectMapping ? new GroupObjectOrderer() : null;
    videoCatchUpGateRef.current.waitForBoundary();
    const fill = newGroupRequestEnabled
      ? null
      : new VideoInitialFill(isIndependentVideoObject, { deferLiveOrder: objectMapping });
    videoInitialFillRef.current = fill;
    return fill;
  }

  function updateInitialVideoFill(): void {
    const fill = videoInitialFillRef.current;
    if (fill === null || fill.pending) return;
    stopWaitingForInitialFill();
    const subscriber = sub.getSubscriber(subscriberId)?.subscriber.value;
    if (subscriber && fill.takeCancelRequest()) subscriber.cancelInitialFill?.();
  }

  /** 購読時点の境界が分かってから補完とライブを復号へ流す。 */
  function startInitialVideoFill(
    fill: VideoInitialFill | null,
    boundary: Location | null,
    isCurrentAttempt: () => boolean,
  ): void {
    if (fill === null || videoInitialFillRef.current !== fill) return;
    addLog("debug", `[${subscriberId}] initial video fill start`, {
      boundary:
        boundary === null
          ? null
          : { group: boundary.group.toString(), object: boundary.object.toString() },
    });
    queueReleasedVideoObjects(fill.start(boundary));
    if (fill.pending) {
      videoInitialFillTimerRef.current = setTimeout(() => {
        if (!isCurrentAttempt() || videoInitialFillRef.current !== fill) return;
        addLog("warn", `[${subscriberId}] initial video fill timed out`);
        fill.abandon();
        updateInitialVideoFill();
      }, VIDEO_INITIAL_FILL_ABANDON_TIMEOUT_MS);
    }
    updateInitialVideoFill();
  }

  /** 歴史の補完とライブを結合する。Object 単位配送のライブだけ後段で並べ直す。 */
  function enqueueVideoObjects(objects: ReceivedVideoObject[]): void {
    const fill = videoInitialFillRef.current;
    queueReleasedVideoObjects(
      fill === null ? objects : objects.flatMap((received) => fill.push(received)),
    );
    updateInitialVideoFill();
  }

  function queueReleasedVideoObjects(objects: ReceivedVideoObject[]): void {
    const orderer = videoObjectOrdererRef.current;
    let ready: ReceivedVideoObject[] = objects;
    if (orderer !== null) {
      const receivedNowMs = nowMs();
      ready = [];
      for (const received of objects) {
        const { object } = received;
        const metadata = {
          isKeyFrame: isIndependentVideoObject(object),
          priorObjectIdGap: priorObjectIdGapOf(object.properties),
        };
        if (object.fillDelivered) {
          // 順序済みの履歴は待たず、連続性だけをライブの並べ直しへ引き継ぐ。
          orderer.observeFill(received, metadata);
          ready.push(received);
        } else {
          const result = orderer.push(received, metadata, receivedNowMs);
          recordVideoOrderDrops(result.dropped);
          ready.push(...result.ready);
        }
      }
    }
    // 新しい Group を要求済みなら、要求前の cache はデコーダーへ渡さない。
    // 境界の判定は表示側の admitPresentFrame でも行うため、ここでは追いつきの状態を
    // 変えない isBeforeBoundary を使う。Group 配送と Object 配送の両方に適用する。
    if (skipVideoCacheDecodeRef.current) {
      const filtered = filterVideoObjectsBeforeCatchUpBoundary(ready, videoCatchUpGateRef.current);
      if (filtered.skipped > 0) {
        const instance = sub.getSubscriber(subscriberId);
        if (instance !== undefined) instance.catchUpFramesSkipped.value += filtered.skipped;
      }
      ready = filtered.decodable;
    }
    queueVideoForDecode(ready);
    scheduleVideoOrdering();
  }

  function recordVideoOrderDrops(dropped: GroupObjectOrderResult["dropped"]): void {
    if (dropped.length === 0) return;
    const instance = sub.getSubscriber(subscriberId);
    if (instance === undefined) return;
    for (const { received, reason } of dropped) {
      const { object } = received;
      instance.objectsReceived.value += 1;
      instance.bytesReceived.value += objectBufferedBytes(object);
      if (object.properties && object.properties.length > 0) {
        instance.objectsWithExtensions.value += 1;
      }
      if (reason === "stale") instance.staleFramesDropped.value += 1;
      else instance.missingReferenceFramesDropped.value += 1;
      const plan = buildVideoChunkPlan(instance.subscriber.value?.trackProperties, object);
      if (plan.timestampKind !== "none") playoutTimingRef.current.recordDiscarded(plan.timestamp);
    }
  }

  /** 受信が止まっても、配送方式ごとに選んだ一方の保留を期限で終える。 */
  function scheduleVideoOrdering(): void {
    if (videoGroupGateTimerRef.current !== null) {
      clearTimeout(videoGroupGateTimerRef.current);
      videoGroupGateTimerRef.current = null;
    }
    const orderer = videoObjectOrdererRef.current;
    const deadlineMs =
      orderer === null ? videoGroupGateRef.current.holdDeadlineMs : orderer.holdDeadlineMs;
    const signal = abortControllerRef.current?.signal;
    if (deadlineMs === null || signal === undefined || signal.aborted) {
      return;
    }
    videoGroupGateTimerRef.current = setTimeout(
      () => {
        if (signal.aborted) return;
        videoGroupGateTimerRef.current = null;
        const instance = sub.getSubscriber(subscriberId);
        if (instance === undefined || instance.videoTrackEnd.value !== null) {
          resetVideoGroupGate();
          return;
        }
        if (orderer !== null) {
          recordVideoOrderDrops(orderer.expire(performance.now()).dropped);
          scheduleVideoOrdering();
          return;
        }
        const expired = videoGroupGateRef.current.expire(performance.now());
        if (expired.length > 0) {
          // 前の Group の stream の終わりを待たずに保留を解いた
          playoutTimingRef.current.recordGroupSwitchHoldExpired();
        }
        enqueueVideoObjects(expired);
      },
      Math.max(0, deadlineMs - nowMs()),
    );
  }

  /** 保留している映像 Object を捨て、両方の順序待ちを初期状態に戻す。 */
  function resetVideoGroupGate(): void {
    if (videoGroupGateTimerRef.current !== null) {
      clearTimeout(videoGroupGateTimerRef.current);
      videoGroupGateTimerRef.current = null;
    }
    videoGroupGateRef.current.reset();
    videoObjectOrdererRef.current?.reset();
  }

  /** 復号前の段の上限超過をログに残す (購読期間あたりメディアごとに 1 回) */
  function logPreDecodeOverflow(overflow: SubscriberPreDecodeDelayOverflow): void {
    addLog("warn", `[${subscriberId}] pre-decode delay queue overflow`, {
      media: overflow.media,
      delayMs: overflow.delayMs,
      effectiveDelayMs: overflow.effectiveDelayMs,
      dropped: overflow.dropped,
      size: overflow.size,
    });
  }

  /** 復号前の段を返す (初回に作る)。期限の通知先は下の関数を参照する */
  function getPreDecodeDelay(): SubscriberPreDecodeDelay<ReceivedVideoObject, DelayedAudioObject> {
    let delay = preDecodeDelayRef.current;
    if (delay === null) {
      delay = new SubscriberPreDecodeDelay<ReceivedVideoObject, DelayedAudioObject>({
        bytesOfVideo: (received) => objectBufferedBytes(received.object),
        bytesOfAudio: (item) => objectBufferedBytes(item.object),
        onVideoDue: (items) => appendVideoPreDecode(items),
        onAudioDue: (items) => appendAudioPreDecodeRef.current?.(items),
        onOverflow: (overflow) => logPreDecodeOverflow(overflow),
        onDueError: (error) => {
          addLog("error", `[${subscriberId}] failed to drain pre-decode delay queue`, {
            error: String(error),
          });
        },
      });
      preDecodeDelayRef.current = delay;
    }
    return delay;
  }

  /** 映像の復号前の段から復号チェーンへ積む */
  function appendVideoPreDecode(objects: readonly ReceivedVideoObject[]): void {
    const signal = abortControllerRef.current?.signal;
    if (signal === undefined || signal.aborted) return;
    videoDecodeQueueRef.current.append(objects, (received) => {
      if (!signal.aborted) return handleObject(received);
      return undefined;
    });
  }

  /**
   * 復号前の遅延を変えたときに、表示時刻の基準を取り直す
   *
   * 基準の遅れは「復号の出力の時刻 - TIMESTAMP」の直近 10 秒の最小値であるため、
   * 復号の出力の時刻が遅延の分だけ動いても、古い基準が 10 秒間は残る。古い基準のままだと
   * 表示時刻が実際の復号より遅延の分だけ前になり、映像が表示時刻を過ぎたフレームとして
   * 捨てられる。基準を取り直し、表示待ちのフレームも捨てて、変更後の遅延ですぐに並べ直す。
   * 音声の追いつきの床 (直近の遅れの最小値) も古い遅延のまま残るため、観測を消す。残すと
   * 変更後の最初の復号出力を復号器の詰まりと誤判定する。
   */
  function resetPlayoutTimingForPreDecodeChange(): void {
    // 時間軸の基準・映像の表示待ち・音声の追いつきの観測をまとめて消す
    // (再生の入口の resetPlayout)。音声と映像のどちらも、変更後の遅延ですぐに並べ直す
    mediaPlayoutRef.current?.resetPlayout();
  }

  /**
   * 購読の開始時に、現在の設定で復号前の段を作る
   *
   * 前の購読の段とタイマーは先に破棄する。遅延が 0 のときは段を作らず、受信した Object を
   * 既存の経路でそのまま復号する。
   */
  function initializePreDecodeDelay(): void {
    preDecodeSubscribedRef.current = true;
    getPreDecodeDelay().start(settings.preDecodeDelayMs.value);
  }

  /** 復号前の段、タイマー、音声の復号チェーンへの通知先を破棄する */
  function resetPreDecodeDelay(): void {
    preDecodeSubscribedRef.current = false;
    preDecodeDelayRef.current?.stop();
    appendAudioPreDecodeRef.current = null;
    // 順序器の保留とタイマーも残さない (停止の flush はこの前に済んでいる)
    resetAudioDecodeOrder();
  }

  /**
   * 設定の変更を、進行中の購読の復号前の段へ反映する
   *
   * 購読していないときは何もしない (次の購読の開始時に現在の設定で段を作る)。購読中に
   * 0 から増やしたときは段を作り、減らしたときは保持中の Object の期限を計算し直す。
   * 0 にしたときは保持中の Object を待たずに復号チェーンへ流して段をやめる。
   */
  function applyPreDecodeDelay(value: number): void {
    if (!preDecodeSubscribedRef.current) {
      return;
    }
    const delay = getPreDecodeDelay();
    if (delay.delayMs === value) {
      return;
    }
    if (value > 0 && !delay.isActive) {
      delay.start(value);
    } else {
      delay.setDelayMs(value);
    }
    resetPlayoutTimingForPreDecodeChange();
    // 復号の出力で入力が引けなかった音の追いつきの判定に使う、意図した復号前の遅延も
    // 今の設定へ合わせる (記録から引けた音は実際に保持した時間を使うため影響しない)
    mediaPlayoutRef.current?.setIntentionalDelayMs(value);
  }

  /**
   * 音声と映像で共有する `targetLatency` を決める (ミリ秒)
   *
   * 解決の規則はライブラリと共有する純関数 (src/msf/tracks.ts) が持つ。ここでは同じ
   * render group / alternate group のトラックで値が異なるとき (draft-ietf-moq-msf-02
   * §5.2.9 の MUST 違反) の警告だけを行う (ライブラリは onError で通知する)。
   */
  function resolveTargetLatencyMs(tracks: CatalogMediaTracks): number | null {
    const resolved = resolveSharedTargetLatencyMs(tracks.audio ?? null, tracks.video ?? null);
    if (resolved.conflict) {
      addLog("warn", `[${subscriberId}] targetLatency differs between tracks in the same group`, {
        audio: effectiveTargetLatencyMs(tracks.audio ?? null),
        video: effectiveTargetLatencyMs(tracks.video ?? null),
        used: resolved.value,
      });
    }
    return resolved.value;
  }

  /**
   * 基準を共有できているかが変わったら、内訳と一緒にログへ残す
   *
   * 2 つのトラックを別々の時計として扱い始めた (戻った) 時点が、A/V のずれが広がる
   * 原因になる。判定と本文は純関数 (`utils/avSyncTransition.ts`) が持つ。
   */
  function logAvSyncTransition(snapshot: AvSyncStats): void {
    const transition = detectAvSyncTransition(avSyncStateRef.current, snapshot, subscriberId);
    avSyncStateRef.current = transition.state;
    if (transition.log !== null) {
      addLog(transition.log.level, transition.log.message, transition.log.data);
    }
  }

  /**
   * 統計の記録と表示待ちのキューを初期化し、signal への定期的な反映を始める
   *
   * jitter buffer の有効・無効は購読を始めた時点の設定で決める (購読中は設定を
   * 変更できない)。無効のときは全フレームを TIMESTAMP を使わずに積み、従来どおり
   * 届いた順に 1 枚ずつ表示する。
   *
   * `tracks` は購読する音声と映像のトラックである。catalog の `targetLatency` を解決して
   * 時間軸へ渡し、音声と映像で同じ表示時刻の式を使う (draft-ietf-moq-msf-02 §5.2.9)。
   * 音声だけを購読するときは映像の時間軸を作らないため、この関数は呼ばない
   */
  async function startPlayoutTiming(
    tracks: CatalogMediaTracks,
    signal: AbortSignal,
  ): Promise<boolean> {
    stopPlayoutTiming();
    playoutTimingRef.current.reset();
    const enabled = settings.jitterBufferEnabled.value;
    // キューの上限が変わるため、時間軸も作り直す (表示の遅れの上限がキューから決まる)。
    // 作り直した時間軸にも同じ targetLatency を渡す (無いときは null でフォールバック)
    const playout = await createSubscriberMediaPlayout({
      video: true,
      jitterBuffer: enabled,
      targetLatencyMs: resolveTargetLatencyMs(tracks),
    });
    if (signal.aborted || mediaPlayoutRef.current !== playout) return false;
    const subscriber = sub.getSubscriber(subscriberId);
    if (!subscriber) return false;
    const timing = playoutTimingRef.current;
    subscriber.readVideoContinuity = (sinceMs, atMs) => timing.videoContinuity(sinceMs, atMs);
    playoutTimingTimerRef.current = setInterval(() => {
      const instance = sub.getSubscriber(subscriberId);
      if (!instance) return;
      // 入口の統計は 1 回だけ読み、この周期で写す値へ配る (組み立てを繰り返さない)
      const stats = mediaPlayoutRef.current?.getStats() ?? null;
      const currentMs = nowMs();
      const avSync = stats?.avSync ?? sub.EMPTY_AV_SYNC;
      playoutTimingRef.current.recordBaseSharing(currentMs, avSync.delays.sharingBases);
      playoutTimingRef.current.recordPlayoutDelay(stats?.video?.playoutDelayMs ?? null);
      instance.playoutTiming.value = playoutTimingRef.current.snapshot(currentMs);
      // 同期の推定も同じ周期で反映する (フレームごとに反映すると再描画が表示の負荷になる)。
      // jitter buffer が無効のときは入口が avSync を null で返すため既定値に落とす。
      // 内訳の変化 (基準を共有できているか) はログへも残す
      instance.avSync.value = avSync;
      logAvSyncTransition(avSync);
    }, PLAYOUT_TIMING_PUBLISH_INTERVAL_MS);
    return true;
  }

  /**
   * signal への反映を止め、記録を捨てる。signal には最後に反映した値を残す
   * (他の統計と同じく、停止後も直前の購読の値を表示し、次の購読開始で初期化する)
   */
  function stopPlayoutTiming(): void {
    const subscriber = sub.getSubscriber(subscriberId);
    if (subscriber) subscriber.readVideoContinuity = null;
    if (playoutTimingTimerRef.current !== null) {
      clearInterval(playoutTimingTimerRef.current);
      playoutTimingTimerRef.current = null;
    }
    playoutTimingRef.current.reset();
    // 次の購読では状態が変わったときとしてログを出し直す (前の購読の状態を持ち越さない)
    avSyncStateRef.current = null;
  }

  /**
   * 音声の再生の観測の signal への反映を始める (音声の購読を始めるとき)
   *
   * 映像トラックの無い (音声だけの) 購読では映像の時間軸を作らないため、映像の統計の
   * タイマーとは別に持つ。記録は購読を始めるたびに捨てる (前の購読の値を持ち越さない)。
   */
  function startAudioPlayoutTiming(): void {
    stopAudioPlayoutTimingTimer();
    audioPlayoutTimingRef.current.reset();
    // メインスレッドの停止の監視も購読ごとに始め直す (前の購読の停止を持ち越さない)
    startHostDelayTracking();
    audioPlayoutTimingTimerRef.current = setInterval(() => {
      const instance = sub.getSubscriber(subscriberId);
      if (!instance) return;
      const currentMs = nowMs();
      // 出力機器の推定値は running 通知の後にも更新される。初期値の 0 を保持しない。
      const latency = audioPlaybackControllerRef.current?.getOutputLatency() ?? null;
      instance.audioContextBaseLatencyMs.value = latency?.baseLatencyMs ?? null;
      instance.audioContextOutputLatencyMs.value = latency?.outputLatencyMs ?? null;
      // 入口の統計は 1 回だけ読み、この周期で写す値へ配る (組み立てを繰り返さない)
      const audio = mediaPlayoutRef.current?.getStats().audio ?? null;
      instance.audioPlayoutTiming.value = audioPlayoutTimingRef.current.snapshot(currentMs);
      instance.audioHostDelay.value = hostDelayTrackerRef.current.snapshot(currentMs);
      // 再生予算の内訳。音声だけの購読でも A/V 同期の snapshot は作らないため、
      // 再生の入口から直接読む (音声だけでも到着の観測と予約の計器は動かす)
      instance.audioDelay.value = currentAudioDelay(audio);
      publishAudioPlayoutCatchUp(instance, audio);
      // 音声を加工した量 (時間圧縮と補間) も同じ周期で写す (復号の出力ごとには読まない)
      sub.publishAudioPlayoutCumulative(instance, audio);
    }, PLAYOUT_TIMING_PUBLISH_INTERVAL_MS);
  }

  /**
   * 音声の再生の観測の反映を止め、最後の観測値を 1 回反映する
   *
   * 停止の直前に切り捨てられた分 (予約済みで鳴らなかった音) まで画面と「Copy for LLM」に
   * 出したいため、タイマーを止める前に最後の値を反映する。signal には最後に反映した値を
   * 残す (他の統計と同じく、停止後も直前の購読の値を表示する)
   */
  function stopAudioPlayoutTiming(): void {
    stopAudioPlayoutTimingTimer();
    // 停止の監視を先に外し、最後の値を反映した後に届いた停止で統計が変わらないようにする
    stopHostDelayTracking();
    const instance = sub.getSubscriber(subscriberId);
    if (!instance) return;
    const currentMs = nowMs();
    // 入口の統計は 1 回だけ読み、最後の値を各 signal へ配る
    const audio = mediaPlayoutRef.current?.getStats().audio ?? null;
    instance.audioPlayoutTiming.value = audioPlayoutTimingRef.current.snapshot(currentMs);
    instance.audioHostDelay.value = hostDelayTrackerRef.current.snapshot(currentMs);
    instance.audioDelay.value = currentAudioDelay(audio);
    publishAudioPlayoutCatchUp(instance, audio);
    sub.publishAudioPlayoutCumulative(instance, audio);
  }

  /**
   * メインスレッドの停止 (PerformanceObserver の longtask) の監視を始める
   *
   * 音声の購読を始めるたびに呼ぶ。`PerformanceObserver` が無い環境と、`longtask` を
   * 報告しない環境 (Safari / Firefox など) では何もしない。このとき signal は既定値
   * (0) のままになり、停止の回数が 0 であることと「監視していない」ことは区別できないが、
   * 計器のために音声の経路を変えないことを優先する。
   *
   * 停止区間は `longtask` の `startTime` と `duration` をそのまま渡す。報告は止まった後に
   * 届くため、到着との重なりは `HostDelayTracker.snapshot()` が記録の順序に依らず求める。
   */
  function startHostDelayTracking(): void {
    stopHostDelayTracking();
    hostDelayTrackerRef.current.reset();
    if (typeof PerformanceObserver === "undefined") {
      return;
    }
    // longtask を報告しないブラウザでは observe しても通知が来ない。対応表で先に確かめる
    if (!PerformanceObserver.supportedEntryTypes?.includes("longtask")) {
      return;
    }
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          hostDelayTrackerRef.current.recordStall(entry.startTime, entry.duration);
        }
      });
      observer.observe({ type: "longtask" });
      hostDelayObserverRef.current = observer;
    } catch (error) {
      // 監視を始められなくても音声の統計は動かす (計器だけを 0 のままにする)
      console.error(`[${subscriberId}] failed to observe long tasks:`, error);
    }
  }

  /** メインスレッドの停止の監視を止める (購読の停止と、購読のやり直しの前) */
  function stopHostDelayTracking(): void {
    hostDelayObserverRef.current?.disconnect();
    hostDelayObserverRef.current = null;
  }

  /**
   * 音声の再生予算の内訳を、入口の統計から取り出す
   *
   * 音声だけの購読でも A/V 同期の snapshot は作らないため、再生の入口から直接読む
   * (音声だけでも到着の観測と予約の計器は動かす)。出力 lead は jitter buffer を
   * 無効にしても観測される。音声を構成していないときだけ既定値にする
   *
   * @param audio - `getStats()` を 1 回だけ読んだ値 (`getStats().audio`)
   */
  function currentAudioDelay(audio: MediaPlayoutAudioStats | null): AudioPlayoutDelayStats {
    // 再生予算の内訳は、再生の入口の統計 (`getStats().audio.delay`) が持つ
    return audio?.delay ?? sub.EMPTY_AUDIO_DELAY;
  }

  /**
   * 受信側の音声の追いつきの観測値を signal へ写す
   *
   * 観測は再生の入口が持つ。500 ms ごとの反映に合わせる (音を鳴らすたびに写すと、値が
   * 変わっただけで画面が毎秒 50 回描き直される)。音声を再生していない間は鳴らしていない
   * ため、既定値にする
   *
   * @param audio - `getStats()` を 1 回だけ読んだ値 (`getStats().audio`)
   */
  function publishAudioPlayoutCatchUp(
    instance: sub.SubscriberInstance,
    audio: MediaPlayoutAudioStats | null,
  ): void {
    // 再生の有無を読むだけなので、コントローラが未生成なら生成しない
    // (音声を再生しない購読で 500 ms ごとに生成するのを避ける)
    const controller = audioPlaybackControllerRef.current;
    if (controller === null || !controller.hasPlayback()) {
      instance.audioPlayoutCatchUp.value = EMPTY_AUDIO_RECEIVE_CATCH_UP;
      return;
    }
    instance.audioPlayoutCatchUp.value = audio?.catchUp ?? EMPTY_AUDIO_RECEIVE_CATCH_UP;
  }

  /** 音声の再生の観測を signal へ反映するタイマーを止める */
  function stopAudioPlayoutTimingTimer(): void {
    if (audioPlayoutTimingTimerRef.current !== null) {
      clearInterval(audioPlayoutTimingTimerRef.current);
      audioPlayoutTimingTimerRef.current = null;
    }
  }

  /**
   * relay の cache から追いつく途中かどうかの境界を初期化する (購読を始めるたびに呼ぶ)
   *
   * 境界は各 Track の SUBSCRIBE_OK の LARGEST_OBJECT で設定する。この時点では前の購読の
   * 境界を消し、追いつき中ではないものとして扱う
   */
  function resetCatchUpGates(): void {
    videoCatchUpGateRef.current.reset();
    audioCatchUpGateRef.current.reset();
    const instance = sub.getSubscriber(subscriberId);
    if (instance !== undefined) {
      instance.catchUpPending.value = false;
    }
  }

  /** 画面の「Catching up」の表示を更新する (判定は applyCatchUpPending) */
  function refreshCatchUpPending(instance: sub.SubscriberInstance): void {
    applyCatchUpPending(instance, {
      video: videoCatchUpGateRef.current,
      audio: audioCatchUpGateRef.current,
    });
  }

  /**
   * 位置が分からない Object を再生したとき、その Track の追いつき中の表示を終える
   *
   * TIMESTAMP を持たない音声では位置を引けず、境界と比べられない。判定できないまま
   * 「Catching up」を出し続けないよう、その Track は追いつきを終えたものとして扱う
   * (境界は消さないため、位置が分かる Object の判定は続く)
   */
  function markCatchUpUndecided(instance: sub.SubscriberInstance, gate: CatchUpGate): void {
    foldCatchUpGate(instance, gate, {
      video: videoCatchUpGateRef.current,
      audio: audioCatchUpGateRef.current,
    });
  }

  /**
   * event timeline トラックを購読する
   *
   * 受信した Object の圧縮を解決して entry の配列に戻し、最新 5 件を新しい順で表示する。
   * devtools の publisher は Group の先頭 Object にその時点の全履歴を載せるため、
   * この履歴から表示する分を選ぶ (draft-ietf-moq-msf-02 §8.4)。data の構造は catalog の
   * eventType (§5.2.6) が定義する
   */
  async function startEventSubscription(
    session: Session,
    namespaceArray: string[],
    eventTrack: MediaSubscriberTrack,
    instance: sub.SubscriberInstance,
    signal: AbortSignal,
  ): Promise<void> {
    // GZIP の展開が非同期でも、受信した順に履歴を置き換える。購読ごとに独立させる
    let eventObjectChain: Promise<void> = Promise.resolve();
    // 購読の作法 (トークンの解決、RENDEZVOUS_TIMEOUT の組み立て) は音声と映像と同じ
    // ライブラリの共有実装に任せる。メディアでない track でも同じ作法で受ける
    const subscription = subscribeTrack(
      session,
      namespaceArray,
      eventTrack.name,
      {
        object: (obj: MoqtObject) => {
          // 停止した購読の Object が遅れて届いても、表示を変えない
          if (signal.aborted) return;
          // 受信した Object の数。Group の先頭 Object に履歴が載るため、履歴の件数とは別
          instance.eventObjectsReceived.value++;
          eventObjectChain = eventObjectChain
            .then(async () => {
              if (signal.aborted) return;
              // SUBSCRIBE_OK の直後の Object は、購読の await が戻る前にも届く。
              const subscriber = await subscription;
              if (signal.aborted) return;
              const entries = await decodeMessageEventTimeline(subscriber.trackProperties, obj);
              // 展開を待っている間に停止した購読の結果も、表示へ反映しない
              if (signal.aborted) return;
              instance.eventMessages.value = selectRecentMessageEventEntries(entries);
            })
            .catch((error: unknown) => {
              if (signal.aborted) return;
              addLog("error", `[${subscriberId}] failed to decode event timeline`, {
                message: error instanceof Error ? error.message : String(error),
              });
            });
        },
        end: (publishDone) => {
          if (signal.aborted) return;
          logPublishDoneEnd(subscriberId, "event timeline stream ended", publishDone);
          const end = resolveTrackEndState(publishDone);
          if (end.isError) reportCustomTrackError(instance, "events", formatTrackEndReason(end));
        },
        error: (error) => {
          if (signal.aborted) return;
          addLog("error", `[${subscriberId}] event timeline subscribe error`, {
            message: error instanceof Error ? error.message : String(error),
          });
          reportCustomTrackError(instance, "events", error.message);
        },
      },
      {
        // 認可情報の解決中に停止していたら、共有 Session へ遅れて SUBSCRIBE を出さない。
        assertNotDisposed: () => signal.throwIfAborted(),
        authInfo: eventTrack.authInfo,
        setupAuthorizationToken: session.setupAuthorizationToken,
        // draft-ietf-moq-transport-23 §9.19.6 (RENDEZVOUS TIMEOUT):
        // Catalog が広告する event timeline トラックは、Catalog の到着直後にはまだ
        // publish されていないことがある。relay に購読を保持させる
        rendezvousTimeout: BigInt(settings.catalogSubscriptionTimeout.value),
      },
    );

    const eventSubscriberInstance = await subscription;
    if (
      checkAborted(signal, () => {
        void eventSubscriberInstance.unsubscribe().catch(() => {});
      })
    ) {
      return;
    }
    instance.eventSubscriber.value = eventSubscriberInstance;
  }

  /**
   * 音声トラックを購読して復号する
   *
   * catalog の `samplerate` / `channelConfig` から decoder を構成する。受信 object の
   * LOC properties は Track Property と Object Property の両方から解決し、
   * AUDIO_LEVEL を signal へ、AUDIO_CONFIG (AAC) を decoder の description へ渡す。
   *
   * 音声トラックの終わり (PUBLISH_DONE) は `handleTrackEnd` が扱う。`trackCallbacks` を渡すと
   * 音声トラックのエラーを画面のエラー表示にも伝える (渡さないときはログだけを残す)
   */
  async function startAudioSubscription(
    session: Session,
    namespaceArray: string[],
    audioTrack: MediaSubscriberTrack,
    catalog: MediaSubscriberCatalog,
    clearKeys: ClearKeyMap,
    instance: sub.SubscriberInstance,
    signal: AbortSignal,
    isCurrentAttempt: () => boolean,
    trackCallbacks?: TrackErrorCallbacks,
  ): Promise<void> {
    assertSupportedSubscriberTrack(audioTrack);
    if (!audioTrack.codec) {
      throw new Error("audio track codec is not specified in catalog");
    }
    const audioCodec = parseAudioCodec(audioTrack.codec);
    const descriptionRequired = requiresAudioSpecificConfig(audioCodec);
    const catalogSampleRate = audioTrack.samplerate ?? DEFAULT_AUDIO_SAMPLE_RATE;
    // AudioContext と復号器の configure を、復号が実際に返すレートへ揃える。Chromium の
    // Opus 復号は configure の sampleRate に関係なく 48 kHz を返すため、Catalog が 44100 の
    // ときに Catalog の値を使うと復号フレームと AudioContext のレートが食い違う
    // (docs/AUDIO_GLITCH_CAUSES.md の A1)。AudioContext は再生の開始時に作るため、
    // 解決値は ref に保存して渡す
    const sampleRate = resolveAudioContextSampleRate(audioCodec, catalogSampleRate);
    audioContextSampleRateRef.current = sampleRate;
    // channelConfig は名前付き値 (mono / stereo) と整数文字列を受け付ける。
    // 解決不能な明示値はここで throw し、NaN をデコーダに渡さない
    const channels = resolveAudioChannelCount(audioTrack.channelConfig);
    const useWorker = settings.useDedicatedWorker.value;

    // LOCMAF の音声は CMAF Header の設定で復号する。再生アダプターは
    // CMAF Header の解析と ClearKey の解決を購読開始前に済ませ、失敗は購読の開始へ返す
    let locmafPlayback: LocmafTrackPlayback | null = null;
    if (isLocmafTrack(audioTrack)) {
      locmafPlayback = await createLocmafPlayback(catalog, audioTrack, clearKeys);
      if (signal.aborted) return;
    }

    // output はコンストラクタから同期で呼ばれないため、自身を参照しても TDZ にならない
    const audioDecoderInstance: AudioDecoderWrapper = new AudioDecoderWrapper(useWorker, {
      output: (output) => {
        handleAudioDecoded(output, audioDecoderInstance);
      },
      error: (error) => {
        console.error(`[${subscriberId}] Audio decoder error:`, error);
        // 復号器が壊れると未処理の投入の出力は届かない。drain の flush の待ちを残さない
        audioStopRef.current.discardFlushedOutputs();
        instance.decodeErrors.value += 1;
      },
    });
    try {
      if (locmafPlayback !== null) {
        await audioDecoderInstance.configureConfig(
          buildLocmafAudioDecoderConfig(locmafPlayback, audioTrack, sampleRate, channels),
        );
      } else {
        await audioDecoderInstance.configure(audioCodec, sampleRate, channels);
      }
    } catch (error) {
      // configure に失敗した場合は Worker を作った後でも残さない
      audioDecoderInstance.close();
      throw error;
    }

    // configure await 中に中断された場合、ローカル参照は instance に未代入のため
    // 中断元から見えない。ここで閉じないと停止済み instance に代入されてリークする
    if (
      checkAborted(signal, () => {
        audioDecoderInstance.close();
      })
    ) {
      return;
    }

    instance.audioDecoder.value = audioDecoderInstance;
    instance.audioDecoderConfigured.value = true;
    audioLocmafPlaybackRef.current = locmafPlayback;
    // 音声の再生の観測を始める (音声だけの購読でも再生は起きるため、映像の統計とは別に持つ)
    startAudioPlayoutTiming();
    // 復号の通し番号と drain の flush の待ちを購読ごとに初期化する (前の購読の出力を
    // 待ち続けない。停止の開始時には消さない)
    audioStopRef.current.resetDrainTracking();

    // 直前に decoder へ渡した Audio Config。AAC のときだけ使う
    let appliedAudioConfig: Uint8Array | undefined;
    // Object の Audio Config が無いときに Track の値へ戻すか。一度構成を適用した後は、
    // 明示された Object 単位の更新だけが構成を変える。PUBLISH へ引き継いだときは、
    // 新しい購読の Track の構成を読み直すため true に戻す。
    let fallbackToTrackConfig = true;
    // 明示された Audio Config の位置。直列の復号チェーンで、新しい位置の構成だけを
    // 適用する。遅着した Object の音を捨てても、初めて見る構成は失わない。
    // PUBLISH へ引き継いだときは、新しい publisher の位置に戻すため reset する
    const audioConfigLocation = new AudioConfigLocation();
    let audioSource = 0;
    // 受信した符号化音声を保持する jitter buffer。LOCMAF と jitter buffer 無効時は null
    let jitterBuffer: AudioJitterBuffer<BufferedAudioObject> | null = null;

    const recentAudioObjects = new RecentObjectLocations();

    // 受信した音声 Object の順序逆転を測るための、購読ごとの観測器。
    // Group が異なる Object の到着順は保証されない (draft-ietf-moq-transport-23 §2.3.1)。
    // 復号順を戻せた場合も、届いたときの逆転は計器に残す。
    const audioReceiveOrder = new AudioReceiveOrderTracker();

    /**
     * 受信した音声 Object の Location から、順序逆転の計器を更新する
     *
     * 比較は Group ID → Object ID の順である (draft-ietf-moq-transport-23 §8.2 の Location
     * 比較)。同じ Location は受信入口で `duplicateObjectsDropped` に数え、順序逆転には含めない。
     */
    const observeAudioReceiveLocation = (
      current: sub.SubscriberInstance,
      location: Location,
    ): void => {
      const observation = audioReceiveOrder.observe(location);
      if (!observation.outOfOrder) {
        return;
      }
      current.outOfOrderObjectsReceived.value += 1;
      if (observation.groupDistance > current.maxOutOfOrderGroupDistance.value) {
        current.maxOutOfOrderGroupDistance.value = observation.groupDistance;
      }
    };

    const handleAudioObject = async (item: DelayedAudioObject, flushed: boolean): Promise<void> => {
      const current = getCurrentAudioSubscriber(audioDecoderInstance);
      if (current === null || item.source !== audioSource) return;
      const { object: obj, viaDatagram, receivedAtMs, configurationOnly, source } = item;
      if (configurationOnly && audioStopRef.current.isStopping) return;

      if (!configurationOnly) {
        current.audioObjectsReceived.value += 1;
        if (viaDatagram) current.audioDatagramObjectsReceived.value += 1;
      }

      try {
        const locmafPlayback = audioLocmafPlaybackRef.current;
        if (locmafPlayback !== null) {
          // LOCMAF は LOC の Audio Config や Audio Level を持たない。設定は CMAF Header で
          // 構成済みであり、sample の presentation time を壁時計へ写して復号する
          if (configurationOnly) return;
          await decodeLocmafAudioObject({
            instance: current,
            object: obj,
            receivedAtMs,
            flushed,
            playback: locmafPlayback,
            decoder: audioDecoderInstance,
            timeline: locmafTimelineRef.current,
            playout: mediaPlayoutRef.current,
            audioStop: audioStopRef.current,
            isCurrent: () =>
              getCurrentAudioSubscriber(audioDecoderInstance) === current &&
              audioLocmafPlaybackRef.current === locmafPlayback &&
              current.audioDecoderConfigured.value,
          });
          return;
        }

        const { mediaTime, description, audioLevel } = readLocAudioObject(
          current.audioSubscriber.value?.trackProperties,
          obj.properties,
          !configurationOnly && fallbackToTrackConfig,
        );
        const arrivalWallClockMs = performance.timeOrigin + receivedAtMs;
        if (!configurationOnly) {
          current.audioLastLevel.value = audioLevel ?? null;
          const inputLagMs = audioInputLagMs(mediaTime, arrivalWallClockMs);
          if (inputLagMs !== null) {
            current.audioReceiveDelayMs.value = inputLagMs;
            current.audioMaxReceiveDelayMs.value = Math.max(
              current.audioMaxReceiveDelayMs.value ?? -Infinity,
              inputLagMs,
            );
          }
        }

        // draft-ietf-moq-loc-05 §2.3.3.1 (Audio Config) が定める Audio Config は
        // AudioDecoderConfig の description に対応する。値が変わったときだけ
        // WebCodecs の configure をやり直す (同じ値を渡し続けない)
        if (descriptionRequired && description !== undefined) {
          // Object が明示した Audio Config だけを位置の比較 (AudioConfigLocation) に通す。
          // Track のフォールバックで解決した構成は位置を持たないため、初期の適用として扱う
          const applied = await applyAudioConfig(
            description.data,
            description.origin === "object" ? obj : undefined,
            source,
          );
          if (!applied) return;
        }

        if (configurationOnly || !current.audioDecoderConfigured.value) return;

        const { timestamp, record } = audioDecodeInputOf(
          mediaTime,
          { group: obj.groupId, object: obj.objectId },
          arrivalWallClockMs,
          performance.timeOrigin + performance.now(),
        );
        const playout = mediaPlayoutRef.current;
        if (
          jitterBuffer !== null &&
          mediaTime?.kind === "wallClock" &&
          timestamp !== null &&
          playout !== null &&
          item.source === audioSource
        ) {
          // 符号化パケットのまま再生時刻まで保持し、必要なときに復号へ渡す
          const insertionWallClockMs = performance.timeOrigin + performance.now();
          playout.observeAudioPacket(timestamp, insertionWallClockMs);
          jitterBuffer.insert({
            timestampMicros: timestamp,
            arrivalWallClockMs: insertionWallClockMs,
            flushed,
            bytes: objectBufferedBytes(obj),
            value: {
              item,
              current,
              record: { ...record, packetBuffered: true },
              timestamp,
              flushed,
              source: item.source,
              decoder: audioDecoderInstance,
            },
          });
          // 停止の flush で流れた Object は、後続の復号チェーンを待たずに復号へ流す
          if (flushed) jitterBuffer.flush();
          return;
        }
        mediaPlayoutRef.current?.trackAudioDecodeInput(timestamp ?? 0, record);

        // 復号へ渡した音の通し番号を採番する。停止の flush で流した音は、復号の出力が
        // 届くまで drain の待ちに残る (採番は復号へ渡す直前に同期で行う)
        audioStopRef.current.noteAudioDecode(flushed);
        // LOC は再生長を運ばないため duration は渡さない
        audioDecoderInstance.decode(obj.payload, "key", timestamp);
        current.audioChunksDecoded.value += 1;
      } catch (error) {
        // LOC properties の復号失敗など、この object だけの問題は次で回復し得るため
        // decoder は構成済みのままにする
        console.error(`[${subscriberId}] failed to decode audio object:`, error);
        current.decodeErrors.value += 1;
      }
    };

    /**
     * 音声の Audio Config を復号器へ適用する
     *
     * 明示された Audio Config の位置を `AudioConfigLocation` に通し、直列の復号チェーンで
     * 新しい位置の構成だけを適用する。遅着した Object の音を捨てても初めて見る構成は
     * 失わず、既に適用した位置より古い構成では巻き戻さない。
     *
     * @param config - 適用する AudioSpecificConfig
     * @param location - Object が明示した Audio Config の位置。Track のフォールバックで
     *   解決した構成は位置を持たないため undefined
     * @param source - Object を受け取った購読の世代
     * @returns 同じ世代で復号を続けてよいか
     */
    const applyAudioConfig = async (
      config: Uint8Array,
      location: Pick<MoqtObject, "groupId" | "objectId"> | undefined,
      source: number,
    ): Promise<boolean> => {
      // 明示された構成だけを位置で照合する。Track の値を初めて適用するときは位置が無い
      if (location !== undefined && !audioConfigLocation.accept(location)) return true;
      if (
        !instance.audioDecoderConfigured.value ||
        !isSameCodecDescription(appliedAudioConfig, config)
      ) {
        const description = new Uint8Array(config);
        instance.audioDecoderConfigured.value = false;
        try {
          // 古い設定で溜まっているパケットは、新しい設定へ切り替える前に復号へ流す
          audioDecodeRef.current.jitterBuffer?.flush();
          // configure は未処理の出力を捨てる。復号の通し番号の対応と drain の flush の
          // 待ちをそのままにすると、以後の対応がずれて drain が早く終わる
          await audioDecoderInstance.configure(audioCodec, sampleRate, channels, description);
          if (getCurrentAudioSubscriber(audioDecoderInstance) === null) return false;
          audioStopRef.current.discardFlushedOutputs();
          mediaPlayoutRef.current?.clearAudioDecodeInputs();
          appliedAudioConfig = description;
          instance.audioDecoderConfigured.value = true;
        } catch (error) {
          // 適用できなかった config は「適用済み」にしない。同じ config を持つ
          // 後続 object で再試行できるようにする (Track のフォールバックも戻さない)
          console.error(`[${subscriberId}] failed to reconfigure audio decoder:`, error);
          const current = getCurrentAudioSubscriber(audioDecoderInstance);
          if (current !== null) {
            current.decodeErrors.value += 1;
          }
          return false;
        }
      }
      // 構成を解決できた。以後の Object は、明示された Audio Config の更新だけが
      // 構成を変える。Track の古い値を毎 Object のフォールバックに戻さない
      if (source !== audioSource) return false;
      fallbackToTrackConfig = false;
      return true;
    };

    // 順序を決めた音声 Object を、復号チェーンへ積む。映像とは独立したチェーンに
    // することで、映像のデコード待ちが音声の到着を遅らせないようにする。`await` で次の
    // Object の処理を待たせ、復号へ渡す順序を入れ替えない
    const enqueueAudioDecode = (item: DelayedAudioObject, flushed: boolean): void => {
      audioChainRef.current = audioChainRef.current
        .then(async () => {
          if (item.source !== audioSource) return;
          await handleAudioObject(item, flushed);
        })
        .catch((error: unknown) => {
          // handleAudioObject は内部で握るため、ここへ来るのは想定外の失敗だけ
          console.error(`[${subscriberId}] audio object chain failed:`, error);
        });
    };
    // LOC の音声の配送を媒体順へ戻す順序器。Subgroup と datagram の両方を同じ 1 本へ
    // 通す (同じ Track の音声は 1 本の順序で扱う。draft-ietf-moq-transport-23 §11)。
    resetAudioDecodeOrder();
    if (settings.jitterBufferEnabled.value && locmafPlayback === null) {
      jitterBuffer = new AudioJitterBuffer<BufferedAudioObject>({
        targetPerformanceMs: (timestampMicros) =>
          mediaPlayoutRef.current?.audioPresentationPerformanceMs(timestampMicros) ?? null,
        decode: (packet: AudioJitterPacket<BufferedAudioObject>) => {
          const { current, item, record, timestamp, flushed, source, decoder } = packet.value;
          if (getCurrentAudioSubscriber(decoder) !== current || source !== audioSource) {
            return false;
          }
          if (!current.audioDecoderConfigured.value) return false;
          mediaPlayoutRef.current?.trackAudioDecodeInput(timestamp, record);
          audioStopRef.current.noteAudioDecode(flushed);
          decoder.decode(item.object.payload, "key", timestamp);
          current.audioChunksDecoded.value += 1;
          return true;
        },
      });
      audioDecodeRef.current.jitterBuffer = jitterBuffer;
    }
    const audioOrder = createLocAudioDecodeOrder<DelayedAudioObject>(audioCodec, audioTrack, {
      submit: enqueueAudioDecode,
      recoveryState: () => {
        const current = getCurrentAudioSubscriber(audioDecoderInstance);
        return current?.audioDecoderConfigured.value
          ? {
              playout: mediaPlayoutRef.current,
              trackProperties: current.audioSubscriber.value?.trackProperties,
              appliedDescription: appliedAudioConfig,
              useTrackDescription: fallbackToTrackConfig,
            }
          : null;
      },
      discard: (packet) => {
        const current = getCurrentAudioSubscriber(audioDecoderInstance);
        if (current === null) return;
        current.lateAudioObjectsDropped.value += 1;
        // 遅着した音は復号せず、明示された更新だけを直列の復号チェーンへ残す。
        if (
          descriptionRequired &&
          !capturingAudioFlushRef.current &&
          hasLocAudioDescription(packet.object)
        ) {
          enqueueAudioDecode({ ...packet, configurationOnly: true }, false);
        }
      },
    });
    audioDecodeRef.current.order = audioOrder;

    /**
     * 復号前の段を通った音声 Object を、順序器または復号チェーンへ渡す
     *
     * @param item - Object と受信経路・到着時刻
     * @param flushed - 停止の flush の境界で渡す Object か
     */
    const submitAudioObject = (item: DelayedAudioObject, flushed = false): void => {
      if (item.source !== audioSource) return;
      if (audioOrder !== null) {
        audioOrder.push(item, flushed);
        return;
      }
      enqueueAudioDecode(item, flushed);
    };

    // 復号前の段から音声を復号チェーンへ流す。購読の開始時に設定し、停止時に
    // 破棄する。動的な遅延の変更にも使う
    appendAudioPreDecodeRef.current = (items) => {
      // flush の間は、ここから積む Object に印を付ける (drain の完了判定で使う)
      const flushed = capturingAudioFlushRef.current;
      for (const item of items) {
        submitAudioObject(item, flushed);
      }
    };

    const queueAudioObject = (obj: MoqtObject, viaDatagram: boolean): void => {
      // 停止の処理が始まった後に届いた Object は積まない。復号前の段や復号へ渡すと、
      // drain が終わった後に予約が増え、閉じた AudioContext への予約になる
      if (audioStopRef.current.isStopping) {
        return;
      }
      if (!hasAudioPayload(obj)) return;
      // 到着時刻は復号前の遅延を挟んでも失わないよう、受信の入口で 1 回だけ測る。
      const receivedAtMs = performance.now();
      const currentAudioSubscriber = getCurrentAudioSubscriber(audioDecoderInstance);
      // 遅延段は現在の購読へつながるので、旧購読からの到着を入れない。
      if (currentAudioSubscriber === null) return;
      // 順序逆転は復号順を直す前に記録する。
      const location = { group: obj.groupId, object: obj.objectId };
      observeAudioReceiveLocation(currentAudioSubscriber, location);
      // メインスレッドの停止と、その間に待たされた到着の重なりを数える。到着の時刻は
      // ここで測った値を使う (復号前の遅延を挟んだ後の時刻ではない)
      hostDelayTrackerRef.current.recordArrival(receivedAtMs);
      // 冗長送信による重複は復号前の段に入れない。遅着とは別に、到着時点で数える。
      if (recentAudioObjects.remember(location)) {
        currentAudioSubscriber.duplicateObjectsDropped.value += 1;
        return;
      }
      const item = { object: obj, viaDatagram, receivedAtMs, source: audioSource };
      const delay = preDecodeDelayRef.current;
      if (delay === null || !delay.pushAudio(item)) {
        submitAudioObject(item);
      }
    };
    // SUBSCRIBE_TRACKS の PUBLISH から確立した購読も、既存の音声の経路へ流す
    instance.publishedAudioHandler = queueAudioObject;
    instance.publishedAudioResume = () => {
      audioSource++;
      audioCatchUpGateRef.current.reset();
      refreshCatchUpPending(instance);
      // 前の購読で保留していた 1 件は、その購読が終わったため欠けていた前の Object が
      // 届くことはない。新しい publisher の Object と混ぜず、遅着としても数えずに破棄する
      // (復号へ渡した最後の位置は残し、以降の位置の比較を続ける)
      audioOrder?.discardPending();
      // SUBSCRIBE_TRACKS の PUBLISH へ引き継ぐと Track Properties が変わり得る。明示された
      // Object の更新だけを読む状態を戻し、次の Object で新しい Track の Audio Config を
      // 解決し直す (適用済みの値は比較のため残す)
      fallbackToTrackConfig = true;
      // 新しい publisher の Group は前の購読の位置から続くとは限らないため、明示された
      // Audio Config の位置も取り直す
      audioConfigLocation.reset();
    };

    // 購読の作法 (トークンの解決、RENDEZVOUS_TIMEOUT の組み立て) をライブラリの共有実装に
    // 任せる。トークンは authInfo を持つ track には MUST 付与であり (draft-ietf-moq-msf-02
    // §11.5.3)、authInfo があるのに解決できるトークンが無い場合は、共有実装が SUBSCRIBE の
    // 発行前に失敗させる (以前はトークン無しで SUBSCRIBE を出し、relay の REQUEST_ERROR 待ち
    // になっていた)
    const resetCurrentAudioOrder = () => {
      if (audioDecodeRef.current.order === audioOrder) resetAudioDecodeOrder();
    };
    const audioSubscriberInstance = await subscribeTrack(
      session,
      namespaceArray,
      audioTrack.name,
      {
        object: (obj: MoqtObject) => {
          queueAudioObject(obj, false);
        },
        // datagram callback を登録しないと、datagram で届いた Object は object callback へ
        // フォールバックする (src/session/incoming.ts)。経路を数えるために登録し、
        // Subgroup と同じ処理へ流す。登録した場合 datagram はこちらにだけ届く
        datagram: (obj: MoqtObject) => {
          queueAudioObject(obj, true);
        },
        end: (publishDone) => {
          // PUBLISH_DONE はトラック単位の購読の終了であり、後始末はしない (handleTrackEnd を参照)
          handleTrackEnd(
            instance,
            "audio",
            publishDone,
            { video: videoCatchUpGateRef.current, audio: audioCatchUpGateRef.current },
            isCurrentAttempt,
          );
        },
        error: (error) => {
          if (signal.aborted) return;
          addLog("error", `[${subscriberId}] audio subscribe error`, {
            message: error instanceof Error ? error.message : String(error),
          });
          if (instance.sharedSession) {
            reportCustomTrackError(instance, "audio", error.message);
          } else {
            trackCallbacks?.error(error);
          }
        },
      },
      {
        assertNotDisposed: () => signal.throwIfAborted(),
        authInfo: audioTrack.authInfo,
        setupAuthorizationToken: session.setupAuthorizationToken,
        // draft-ietf-moq-transport-23 §9.19.6 (RENDEZVOUS TIMEOUT):
        // 映像と同じく、publisher が現れるまで relay に購読を保持させる
        rendezvousTimeout: BigInt(settings.catalogSubscriptionTimeout.value),
      },
    ).catch((error: unknown) => {
      // 購読の確立に失敗したときは、順序器の保留とタイマーを残さない
      resetCurrentAudioOrder();
      if (audioLocmafPlaybackRef.current === locmafPlayback) {
        audioLocmafPlaybackRef.current = null;
      }
      throw error;
    });

    // subscribe の await 中に停止された場合、ローカル参照は instance に未代入のため
    // 中断元から見えない。ここで unsubscribe して購読を残さない
    if (
      checkAborted(signal, () => {
        // 中断した購読の順序器も、タイマーごと破棄する
        resetCurrentAudioOrder();
        if (audioLocmafPlaybackRef.current === locmafPlayback) {
          audioLocmafPlaybackRef.current = null;
        }
        void audioSubscriberInstance.unsubscribe().catch(() => {});
      })
    ) {
      return;
    }

    instance.audioSubscriber.value = audioSubscriberInstance;
    // SUBSCRIBE_OK の LARGEST_OBJECT を、音声トラックで relay の cache から追いつく途中か
    // どうかの境界にする。この位置以前の音声 Object は復号しても鳴らさない
    const audioLargestLocation = audioSubscriberInstance.largestLocation;
    audioCatchUpGateRef.current.setBoundary(audioLargestLocation ?? null);
    // 順序逆転の計器にも同じ境界を使う。これ以下の位置は relay の cache から replay された
    // Object であり、順序逆転ではない。境界が決まるまでは cache と live を区別できないため、
    // ここから数え始める
    audioReceiveOrder.markBoundary(audioLargestLocation ?? null);
    if (audioLargestLocation !== undefined && audioLargestLocation !== null) {
      addLog("info", `[${subscriberId}] audio catch up boundary set`, {
        groupId: audioLargestLocation.group.toString(),
        objectId: audioLargestLocation.object.toString(),
      });
    }
    refreshCatchUpPending(instance);
    if (instance.audioTrackEnd.value !== null) endPrimaryPlayback(instance, "audio");
    addLog("info", `[${subscriberId}] subscribed audio track`, {
      trackName: audioTrack.name,
      codec: audioTrack.codec,
      // Catalog の宣言値と、実際に AudioContext と復号器へ使う解決値の両方を残す
      // (opus は Catalog が 44100 でも復号が 48 kHz を返すため、値が異なる)
      sampleRate: catalogSampleRate,
      audioContextSampleRate: sampleRate,
      channels,
    });
  }

  /**
   * 映像トラックの無い catalog で、音声トラックだけを購読する
   *
   * 音声トラックの購読の確立で、購読が確立したとみなす (isStarting を下ろす)。音声の
   * 購読の失敗は、購読の失敗として呼び出し元へ投げる (映像と音声の購読のように、
   * 音声を諦めて続ける対象が無い)。音声トラックの終わりは `handleTrackEnd` が扱い、
   * `trackCallbacks` にはエラーだけを伝える。
   *
   * 映像の時間軸は作らないが、音声の jitter buffer と受信側の追いつきは使う。同期の推定
   * (A/V) は映像が無いため出さない (statistics は `resetSubscriberStats` が既定値に
   * 戻す)
   */
  async function subscribeAudioOnly(
    session: Session,
    namespaceArray: string[],
    audioTrack: MediaSubscriberTrack,
    catalog: MediaSubscriberCatalog,
    clearKeys: ClearKeyMap,
    instance: sub.SubscriberInstance,
    signal: AbortSignal,
    trackCallbacks: TrackErrorCallbacks,
  ): Promise<void> {
    // 映像を購読しない経路でも、停止した購読のコールバックが次の購読に触らないよう同じ判定を使う
    const isCurrentAttempt = createAttemptGuard(abortControllerRef, signal);
    instance.statusMessage.value = "Preparing audio decoder...";
    resetSubscriberStats(instance);
    // 映像は購読しないが、音声の jitter buffer と受信側の追いつきは使う。時間軸を作らないと
    // 到着と出力時計の観測、および予約の統計を得られない。音声だけの待ちは 50 ms にする。
    // 同期の推定 (A/V) は映像が無いため出さない。音声の Track だけでも targetLatency は
    // 宣言され得る (draft-ietf-moq-msf-02 §5.2.9)
    const audioOnlyJitterBufferEnabled = settings.jitterBufferEnabled.value;
    await createSubscriberMediaPlayout({
      // 揃える相手の映像がいないため、映像の表示の組み立ては含めない
      video: false,
      jitterBuffer: audioOnlyJitterBufferEnabled,
      targetLatencyMs: effectiveTargetLatencyMs(audioTrack),
    });
    if (signal.aborted) return;
    await startAudioSubscription(
      session,
      namespaceArray,
      audioTrack,
      catalog,
      clearKeys,
      instance,
      signal,
      isCurrentAttempt,
      trackCallbacks,
    );
    // startAudioSubscription 内の checkAborted は関数内で return するだけなので、
    // 中断後もここへ来る。teardownSubscriber が確定させた表示を上書きしない
    if (signal.aborted) return;
    instance.isStarting.value = false;
    // 音声トラックの購読が確立した (トラックの一覧は Catalog パネルが出す)
    applySubscribedStatus(instance);
  }

  /**
   * 対象の音声 decoder が現在の購読のものかを確認し、現在のインスタンスを返す
   *
   * 停止・削除・再購読のあとに残ったハンドラが、古いインスタンスの signal を
   * 書き換えたり閉じた decoder を触ったりしないようにするための世代判定。
   */
  function getCurrentAudioSubscriber(
    audioDecoderInstance: AudioDecoderWrapper,
  ): sub.SubscriberInstance | null {
    const current = sub.getSubscriber(subscriberId);
    if (!current || current.audioDecoder.value !== audioDecoderInstance) {
      return null;
    }
    return current;
  }

  /**
   * relay の cache から届いた音声 Object を鳴らさずに捨てるかを決める
   *
   * 境界以前の位置の音は、復号したが鳴らさない。戻り値が true のときは鳴らす (live か、
   * 位置を覚えていない音)。境界を越えたかどうかは、再生が無効のときも画面へ伝える。
   */
  function admitPlayAudio(instance: sub.SubscriberInstance, location: Location): boolean {
    const decision = audioCatchUpGateRef.current.evaluate(location);
    if (decision.live) {
      if (decision.boundaryReached) {
        // 境界を越えた最初の音。ここから live の音を鳴らす
        addLog("info", `[${subscriberId}] catch up complete, playing live audio objects`, {
          groupId: location.group.toString(),
          objectId: location.object.toString(),
          skippedObjects: instance.audioCatchUpObjectsSkipped.value,
        });
        refreshCatchUpPending(instance);
      }
      return true;
    }
    return false;
  }

  /**
   * 復号した AudioData を可視化し、必要なら再生する
   *
   * 所有者はこの decode ハンドラであり、読み出しを終えた後に 1 回だけ `close()` する。
   * 可視化の読み出しも `close()` の前に済ませる。
   */
  function handleAudioDecoded(
    { data: audioData, timestampMicroseconds }: DecodedAudioOutput,
    audioDecoderInstance: AudioDecoderWrapper,
  ): void {
    const instance = getCurrentAudioSubscriber(audioDecoderInstance);
    if (instance === null) {
      audioData.close();
      return;
    }
    // 復号の出力が 1 つ届いた。通し番号を投入順に取り出して、停止の flush の待ちから
    // 外す (待ちの判定は捨てる判定より先に行う)
    audioDecodeRef.current.jitterBuffer?.noteDecoded();
    audioStopRef.current.noteAudioDecoded();

    try {
      // 可視化用の読み出しは close() の前に済ませる (所有者はこのハンドラ)。
      // 再生の有無に関わらずレベルと波形を更新する。左右のチャンネルは別々に求める
      const maxSamples = waveformSampleCount(audioData.sampleRate);
      const samplesLeft = readAudioSamples(audioData);
      const levelLeft = summarizeAudioLevel(samplesLeft);
      instance.audioPeakDbfsLeft.value = levelLeft.peakDbfs;
      instance.audioRmsDbfsLeft.value = levelLeft.rmsDbfs;
      instance.audioWaveformLeft.value = appendWaveform(
        instance.audioWaveformLeft.value,
        samplesLeft,
        maxSamples,
      );
      if (audioData.numberOfChannels > 1) {
        const samplesRight = readAudioSamples(audioData, 1);
        const levelRight = summarizeAudioLevel(samplesRight);
        instance.audioPeakDbfsRight.value = levelRight.peakDbfs;
        instance.audioRmsDbfsRight.value = levelRight.rmsDbfs;
        instance.audioWaveformRight.value = appendWaveform(
          instance.audioWaveformRight.value,
          samplesRight,
          maxSamples,
        );
      } else {
        // モノラルのときは右チャンネルを出さない (メーターの右は「-」のまま)
        instance.audioPeakDbfsRight.value = null;
        instance.audioRmsDbfsRight.value = null;
        instance.audioWaveformRight.value = null;
      }
    } catch (error) {
      // 計測に失敗しても再生は試みる (原因の切り分けができるよう別のメッセージにする)
      console.error(`[${subscriberId}] failed to measure decoded audio data:`, error);
    }

    try {
      // 到着 (復号の出力を受け取った) 時刻。鳴らさなかった音の記録に使う
      const arrivalMs = nowMs();

      const playout = mediaPlayoutRef.current;
      if (playout === null) {
        // 購読していないときは復号の出力も届かない。念のため閉じるだけにする
        return;
      }

      // 復号へ渡した入力の記録から TIMESTAMP の種類と位置を引く。relay の cache から届いた
      // 音は鳴らさない (復号は続ける。Audio Config はどの Object にも載りうるため、cache の
      // 分の復号を飛ばすと適用を落とすことがある)。再生が無効なときも判定し、追いついた
      // ことを画面の「Catching up」へ伝える。位置が分からない音は鳴らす側に倒す。
      // 時間軸への記録・目標の決定・予約・計器への記録は再生の入口が行う
      const result = playout.pushAudio(audioData, timestampMicroseconds);

      if (result.status === "notAdmitted") {
        // 鳴らす先が無いときは入口が skipped を返すため、ここへ来る音には再生の対象がある。
        // 追いつきの途中で鳴らさなかった音は、画面の再生が有効なときだけ数える
        if (instance.audioPlaybackEnabled.value) {
          instance.audioCatchUpObjectsSkipped.value += 1;
          // 追いつきの途中で鳴らさなかった音も、鳴らなかった量として数える
          audioPlayoutTimingRef.current.recordMiss({
            atMs: arrivalMs,
            reason: "catchUp",
            durationMs: (audioData.numberOfFrames / audioData.sampleRate) * 1_000,
            targetMs: null,
            arrivalMs: null,
          });
        }
        return;
      }
      if (result.status === "skipped") {
        // 音声を再生していない。時間軸へも計器へも記録していない
        return;
      }

      // 捨てた音と基準を取り直した回数を画面の統計へ反映する (計器への記録は入口が済ませる)
      if (result.status === "dropped") {
        instance.audioPlayoutDrops.value += 1;
      }
      // 音を加工した量 (時間圧縮と補間) は、再生の入口の統計を 500 ms の反映
      // (startAudioPlayoutTiming) で写す。音声の出力 1 つごとには読まない
      if (result.rebased) {
        instance.audioPlayoutRebases.value += 1;
      }
      if (result.catchUpStarted && instance.audioDecoderConfigured.value) {
        // 受信側の追いつきを始めた。復号器に溜まった古い音は、鳴らさずに捨てるだけでは
        // 減らないため、復号器を作り直して捨てる (src/playout/audioReceiveCatchUp.ts)
        void resetAudioDecoderForCatchUp(audioDecoderInstance, instance);
      }
      if (result.status === "error") {
        console.error(`[${subscriberId}] failed to play audio data:`, result.error);
      }
    } catch (error) {
      // 再生の入口は鳴らす準備の失敗を結果で返す。ここへ来るのは、その前後の想定外の失敗
      // だけである (以前と同じくログに残し、AudioData は閉じる)
      console.error(`[${subscriberId}] failed to play audio data:`, error);
    } finally {
      audioData.close();
    }
  }

  /**
   * 受信側の音声の追いつきのために、音声の復号器を作り直す
   *
   * 復号器の中に溜まった古い音は実時間と同じ速さでしか出てこないため、鳴らさずに捨てる
   * だけでは live へ戻らない。詳しい根拠と実測は src/playout/audioReceiveCatchUp.ts が持つ。
   * 作り直しの失敗は、復号の失敗としてログに残す (この後も復号は続くため、購読そのものは
   * 止めない)
   *
   * @param audioDecoderInstance - 作り直す復号器
   * @param instance - 失敗を数える購読の統計
   */
  async function resetAudioDecoderForCatchUp(
    audioDecoderInstance: AudioDecoderWrapper,
    instance: sub.SubscriberInstance,
  ): Promise<void> {
    try {
      // 復号器の reset は未処理の投入と未到着の出力を捨てる。通し番号の対応と drain の
      // flush の待ちをそのままにすると、以後の対応がずれて drain が早く終わる
      audioStopRef.current.discardFlushedOutputs();
      mediaPlayoutRef.current?.clearAudioDecodeInputs();
      await audioDecoderInstance.reset();
    } catch (error) {
      console.error(`[${subscriberId}] failed to reset audio decoder for catch-up:`, error);
      instance.decodeErrors.value += 1;
    }
  }

  /**
   * relay の cache から届いた映像フレームを描かずに捨てるかを決める
   *
   * 境界以前の位置のフレームは参照のために復号し、表示はライブの位置まで待つ。
   */
  function admitPresentFrame(
    instance: sub.SubscriberInstance,
    location: Location | null,
  ): CatchUpDecision {
    const decision = videoCatchUpGateRef.current.evaluate(location);
    if (decision.boundaryReached && location !== null) {
      // 位置が境界を越えた時刻と最初の表示は別に記録する。履歴の復号中に古くなった
      // ライブ映像は再生の入口が遅着として扱い、履歴の枚数には含めない。
      playoutTimingRef.current.recordVideoCaughtUp(nowMs());
      addLog("info", `[${subscriberId}] catch up complete, reached live video`, {
        groupId: location.group.toString(),
        objectId: location.object.toString(),
        skippedFrames: instance.catchUpFramesSkipped.value,
      });
      refreshCatchUpPending(instance);
    }
    return decision;
  }

  /**
   * 復号済みフレームを、ライブラリが提供する再生の入口へ渡す
   *
   * jitter buffer が有効で、フレームの TIMESTAMP が壁時計 (Timescale 無し) のときは、
   * TIMESTAMP の間隔どおりの表示時刻に表示し、到着の揺らぎを吸収する
   * (src/playout/buffer.ts)。表示待ちのキュー、表示時刻に合わせた選択、あふれた分と
   * 提示しなかった分の計器への記録、表示周期の予約は再生の入口 (MediaPlayout) が持つ。
   *
   * jitter buffer が無効のとき、または TIMESTAMP を壁時計として使えないフレームは、
   * 届いた順に 1 周期に 1 枚ずつ表示する。
   *
   * 表示は入口が表示周期ごとに 1 枚に絞る。120 fps の映像で 1 周期に複数枚の復号が
   * 完了しても、1 周期に 1 枚だけを描く。
   *
   * relay の cache から届いたフレーム (SUBSCRIBE_OK の LARGEST_OBJECT 以前の位置) は、
   * 位置を入口の admit へ渡して描かない (入口が閉じる)。復号はしているため参照は壊れない
   * (src/catchUpGate.ts)。描かなかったフレームはここで数える。
   */
  const presentFrame = (frame: VideoFrame): void => {
    const instance = sub.getSubscriber(subscriberId);
    const playout = mediaPlayoutRef.current;
    if (instance === undefined || playout === null) {
      // 購読が終わっている。描く先が無いため閉じる
      frame.close();
      return;
    }
    // 表示時刻の決定 (jitter buffer が有効なときだけ壁時計の TIMESTAMP を使う)、時間軸への
    // 記録、表示待ちのキューへの積み込み、表示周期の予約、位置を比べた選別は入口が行う
    const result = playout.pushVideo(frame);
    if (result.status === "notAdmitted") {
      // 描かなかったフレームも数える (境界を越えたときのログと画面が読む)
      instance.catchUpFramesSkipped.value += 1;
    }
  };

  /**
   * フレームを canvas に描く
   *
   * 表示の実績 (同期ずれの推定に使う) の記録は、入口 (MediaPlayout) が描いた結果を
   * 受けて行う。
   *
   * @param presentationMs - jitter buffer の表示時刻。表示時刻を決めずに描くときは null
   * @returns 実際に描いたか。描けなかったときは false (表示の実績として記録しない)
   */
  const drawFrame = (frame: VideoFrame, presentationMs: number | null): boolean => {
    const instance = sub.getSubscriber(subscriberId);
    if (!instance || instance.catchUpPending.value) {
      frame.close();
      return false;
    }

    const canvas = canvasRef.current;
    if (!canvas) {
      console.warn(`[${subscriberId}] drawFrame: canvas is null`);
      frame.close();
      return false;
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) {
      console.warn(`[${subscriberId}] drawFrame: failed to get 2d context`);
      frame.close();
      return false;
    }

    // 大きなフレームは上限幅まで縮めて描く (表示は CSS で拡縮される)
    const scale = Math.min(1, MAX_CANVAS_WIDTH / frame.displayWidth);
    const width = Math.max(1, Math.round(frame.displayWidth * scale));
    const height = Math.max(1, Math.round(frame.displayHeight * scale));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }

    ctx.drawImage(frame, 0, 0, width, height);
    const stall = playoutTimingRef.current.recordDisplay(
      performance.now(),
      frame.timestamp,
      presentationMs,
    );
    frame.close();
    if (stall !== null) {
      // 止まりを原因と一緒にログへ残す (ログの時刻で relay のログと突き合わせる)
      addLog("warn", `[${subscriberId}] display stall`, {
        cause: stall.cause,
        durationMs: Math.round(stall.durationMs),
        groupId: stall.groupId,
        objectId: stall.objectId,
        mediaStepMs: Math.round(stall.mediaStepMs),
      });
    }

    instance.framesDecoded.value += 1;
    return true;
  };

  const handleObject = async (received: ReceivedVideoObject): Promise<void> => {
    const obj = received.object;
    const instance = sub.getSubscriber(subscriberId);
    if (!instance) return;

    const decoderInstance = instance.decoder.value;
    if (!decoderInstance) {
      console.warn(`[${subscriberId}] handleObject: decoder is null`);
      return;
    }

    instance.objectsReceived.value += 1;
    instance.bytesReceived.value += obj.payload.length + (obj.properties?.length ?? 0);
    instance.currentGroup.value = Number(obj.groupId);
    instance.currentSubGroup.value = Number(obj.subgroupId ?? 0n);
    instance.decoderState.value = decoderInstance.state;

    // 止まりの原因のために記録するフレームの TIMESTAMP (TIMESTAMP が無い Object では null)
    let timelineTimestamp: number | null = null;
    // 復号せずに捨てたことを記録する
    const recordDiscarded = (): void => {
      if (timelineTimestamp !== null) {
        playoutTimingRef.current.recordDiscarded(timelineTimestamp);
      }
    };

    try {
      // LOC Properties からメタデータを取得
      if (obj.properties && obj.properties.length > 0) {
        instance.objectsWithExtensions.value += 1;
      }
      const plan = buildVideoChunkPlan(instance.subscriber.value?.trackProperties, obj);

      // 保留から出た時刻を記録する (到着は object コールバックで記録済み)
      if (plan.timestampKind !== "none") {
        timelineTimestamp = plan.timestamp;
        playoutTimingRef.current.recordObjectReleased(plan.timestamp, performance.now());
      }

      if (!instance.decoderConfigured.value) {
        instance.chunksSkipped.value += 1;
        recordDiscarded();
        return;
      }

      if (decoderInstance.state !== "configured") {
        console.warn(
          `[${subscriberId}] handleObject: decoder not in configured state:`,
          decoderInstance.state,
        );
        instance.decoderState.value = decoderInstance.state;
        instance.chunksSkipped.value += 1;
        recordDiscarded();
        return;
      }

      // LOCMAF の映像は Object の sample flags と presentation time から復号へ渡す内容を
      // 決める。既存の順序器を通ったこの位置で解析し、複数 sample は順に復号する
      const locmafPlayback = videoLocmafPlaybackRef.current;
      if (locmafPlayback !== null) {
        await decodeLocmafVideoObject({
          instance,
          received,
          playback: locmafPlayback,
          decoder: decoderInstance,
          decodeOrder: videoDecodeOrderRef.current,
          timeline: locmafTimelineRef.current,
          playout: mediaPlayoutRef.current,
          playoutTiming: playoutTimingRef.current,
          preDecodeKeyFrame: plan.type === "key",
          timelineTimestamp,
          isCurrent: () =>
            sub.getSubscriber(subscriberId) === instance &&
            instance.decoder.value === decoderInstance &&
            instance.decoderConfigured.value &&
            videoLocmafPlaybackRef.current === locmafPlayback &&
            abortControllerRef.current?.signal.aborted !== true,
        });
        return;
      }

      // draft-ietf-moq-transport-23 Section 2.3.1: Object は順不同で届きうる。Group ごとに
      // 別の stream で届くため、前の Group の末尾が次の Group の先頭より後に届くことが
      // ある。参照するフレームを復号していない Object は decoder へ渡さない
      const admission = videoDecodeOrderRef.current.admit({
        groupId: obj.groupId,
        objectId: obj.objectId,
        isKeyFrame: plan.type === "key",
        priorObjectIdGap: priorObjectIdGapOf(obj.properties),
      });
      if (!admission.decode) {
        if (admission.reason === "stale") {
          instance.staleFramesDropped.value += 1;
        } else {
          instance.missingReferenceFramesDropped.value += 1;
        }
        recordDiscarded();
        return;
      }

      if (plan.type === "key") {
        instance.keyFramesDecoded.value += 1;
      }

      const { timestamp, timestampKind } = plan;
      const location = { group: obj.groupId, object: obj.objectId };
      const playout = mediaPlayoutRef.current;
      playoutTimingRef.current.recordDecodeStart(performance.now(), timestamp);
      // LOC の時刻が無い場合も、復号出力から位置を引ける timestamp を使う。
      const decodeTimestamp =
        (timestampKind === "none"
          ? playout?.trackVideoDecodeInput(undefined, { timestampKind, location })
          : playout?.trackVideoDecodeInput(timestamp, { timestampKind, location })) ?? timestamp;
      const chunk = new EncodedVideoChunk({
        type: plan.type,
        timestamp: decodeTimestamp,
        data: obj.payload,
      });
      instance.chunksCreated.value += 1;
      decoderInstance.decode(chunk);
      instance.chunksDecoded.value += 1;
    } catch (error) {
      console.error(`[${subscriberId}] handleObject: failed to decode object:`, error);
      instance.decodeErrors.value += 1;
      // LOCMAF は解析、CENC 復号、chunk 作成のどの段で失敗しても、その Object の参照を
      // 後続の delta に使わせない。次のキーフレームから復号を再開する
      if (videoLocmafPlaybackRef.current !== null) {
        videoDecodeOrderRef.current.requireKeyFrame();
      }
      recordDiscarded();
    }
  };

  // 再生遅延の変更を、今の購読の復号前の段へ即座に反映する。
  // 購読していないときは何もしない (次の購読の開始時に現在の設定で段を作る)。遅延を 0 に
  // したときの flush が handleObject を参照するため、この effect は handleObject の定義後に置く
  useSignalEffect(() => {
    applyPreDecodeDelay(settings.preDecodeDelayMs.value);
  });

  // このインスタンスの status / statusMessage を上書きしてよいかを判定する。
  // 判定そのものは canApplyStatusUpdate に置く (setTimeout のコールバックなど、
  // getSubscriber を通さない経路からも同じ判定を使うため)。
  const shouldApplyStatusUpdate = (): boolean => {
    const instance = sub.getSubscriber(subscriberId);
    if (!instance) return false;
    return canApplyStatusUpdate(instance);
  };

  /** SETUP だけを行う。確立済みの接続では候補と namespace を選び直さない。 */
  const connectSubscriberSession = async (
    instance: sub.SubscriberInstance,
    signal: AbortSignal,
    isCurrentAttempt: () => boolean,
    recordStart = false,
  ): Promise<{ session: Session; namespaceArray: string[] } | null> => {
    if (instance.session.value !== null) {
      const namespaceArray = instance.connectedNamespace.value;
      if (namespaceArray === null) throw new Error("Session namespace is not available");
      if (recordStart) void activateAkeRecorder();
      return { session: instance.session.value, namespaceArray };
    }
    instance.httpVersion.value = null;
    // 接続先・Namespace・接続オプションを決める。選んだ候補はこの購読のパネルに出す
    const { connectUrl, namespaceArray, connectOptions } = resolveSubscriberConnectSettings(
      subscriberId,
      instance,
    );

    // 接続先が決まっていることを確かめる (MOQT URI 欄は候補の表示欄で、手入力は無い)
    assertConnectUrl(connectUrl, instance.candidateSelection.value);

    // 接続先と入力の検証が通ったので、これから購読を始める。SETUP だけでは記録を
    // 始めず、Subscribe の経路から呼ばれたときだけ Ake への保存を始める
    if (recordStart) void activateAkeRecorder();
    instance.connectedNamespace.value = namespaceArray;

    // MOQT サーバへ接続する
    const session = await connect(
      connectUrl,
      {
        close: (closeInfo) => {
          // shouldApplyStatusUpdate のガード外で addLog を呼び、stop 主導時にも
          // DebugPanel にイベントを残す。reason は 1024 文字に切って UI 描画負荷を抑える。
          addLog("warn", `[${subscriberId}] webtransport closed`, {
            closeCode: closeInfo.closeCode,
            // WebTransportCloseInfo.reason は optional のため未指定時は空文字にする
            reason: (closeInfo.reason ?? "").slice(0, 1024),
          });
          // 停止した購読の session の close は、close の完了 (relay との往復) の後に
          // 届くため、次の購読を始めた後に届くことがある。この回が今の購読でなければ、
          // 表示も後始末も触らない (次の購読を中断しない)
          if (!isCurrentAttempt()) return;
          // stop 主導中・cleanup 後の遅延発火では status / statusMessage を上書きしない。
          // 今の購読の session が閉じたときは、進んでいる処理を中断するため後始末する。
          if (shouldApplyStatusUpdate()) {
            instance.status.value = "disconnected";
            instance.statusMessage.value = `Disconnected: closeCode=${closeInfo.closeCode}, reason=${closeInfo.reason}`;
          }
          teardownSubscriber();
        },
        error: (error) => {
          addLog("error", `[${subscriberId}] webtransport error`, {
            name: error.name ?? "Error",
            message: error.message ?? String(error),
          });
          // close と同じく、停止した購読の session のエラーは次の購読に触らない
          if (!isCurrentAttempt()) return;
          if (shouldApplyStatusUpdate()) {
            instance.status.value = "error";
            instance.statusMessage.value = `Error: ${error.message}`;
          }
          teardownSubscriber();
        },
        debug: (msg) => handleDebugMessage(subscriberId, msg),
      },
      connectOptions,
    );
    // connect 解決前の close 発火は session 自体が未存在のため、ここでの cleanup は
    // await 中に他経路 (stopSubscribing / アンマウント) で teardownSubscriber が呼ばれた場合に限る。
    // 中断元から見えない (instance.session.value 未代入) ので、ローカル session の close は
    // startSubscribing 側の責務。
    if (
      checkAborted(signal, () => {
        session.close().catch(() => {});
      })
    ) {
      return null;
    }
    instance.session.value = session;
    instance.httpVersion.value = resolvePanelHttpVersion(session.reliability, browserIsChromium());

    return { session, namespaceArray };
  };

  const setupSubscriber = async (): Promise<void> => {
    const instance = sub.getSubscriber(subscriberId);
    if (
      !instance ||
      instance.sharedSession ||
      instance.session.value !== null ||
      instance.isSettingUp.value ||
      instance.isStarting.value ||
      instance.isStopping.value ||
      sub.hasEstablishedSubscription(instance)
    )
      return;
    abortControllerRef.current?.abort();
    abortControllerRef.current = new AbortController();
    const signal = abortControllerRef.current.signal;
    const isCurrentAttempt = createAttemptGuard(abortControllerRef, signal);
    instance.isSettingUp.value = true;
    settings.settingsDisabled.value = true;
    instance.status.value = "disconnected";
    instance.statusMessage.value = "Setting up...";
    try {
      const connected = await connectSubscriberSession(instance, signal, isCurrentAttempt);
      if (connected === null || signal.aborted) return;
      instance.isSetupOnly.value = true;
      instance.status.value = "connected";
      instance.statusMessage.value = "Connected (SETUP only)";
    } catch (error) {
      if (signal.aborted) return;
      console.error(`[${subscriberId}] Setup error:`, error);
      instance.status.value = "error";
      instance.statusMessage.value = `Failed: ${(error as Error).message}`;
      teardownSubscriber();
    } finally {
      if (isCurrentAttempt()) instance.isSettingUp.value = false;
    }
  };

  function ownsVideoDecoder(
    instance: sub.SubscriberInstance,
    signal: AbortSignal,
    decoder: DecoderWrapper,
  ): boolean {
    return (
      !signal.aborted &&
      abortControllerRef.current?.signal === signal &&
      sub.getSubscriber(subscriberId) === instance &&
      instance.decoder.value === decoder
    );
  }

  function createVideoDecoder(
    instance: sub.SubscriberInstance,
    signal: AbortSignal,
    useWorker: boolean,
  ): DecoderWrapper {
    const restartAfterError = async (error: Error): Promise<void> => {
      if (!ownsVideoDecoder(instance, signal, decoder)) return;
      const restarted = await decoder.reset();
      // 同じセッションで新しい PUBLISH へ切り替わっても、旧復旧で表示や後始末を上書きしない。
      if (!ownsVideoDecoder(instance, signal, decoder)) return;
      // 復旧で破棄された入力を、新しい同一 timestamp の出力と取り違えない。
      mediaPlayoutRef.current?.clearVideoDecodeInputs();
      if (restarted) {
        // 位置は保ったまま、復号器が失った参照を受け直す。
        videoDecodeOrderRef.current.requireKeyFrame();
        // draft-ietf-moq-transport-23 §9.19.19: DYNAMIC_GROUPS=1 を広告する Track に限り、
        // 構成後に REQUEST_UPDATE で新しい Group を要求する。仕様はドラフトで変更され得る。
        const activeSubscriber = instance.subscriber.value;
        if (activeSubscriber && supportsDynamicGroups(activeSubscriber.trackProperties)) {
          await requestNewGroup();
        }
        return;
      }
      // 予算切れなどで復旧できない場合は受信のたびに復号器を作り直さない。
      if (instance.sharedSession) {
        stopCustomVideo(instance, error);
        return;
      }
      instance.status.value = "error";
      instance.statusMessage.value = `Failed: decoder restart failed: ${error.message}`;
      teardownSubscriber();
    };
    const decoder = new DecoderWrapper(useWorker, {
      output: ({ frame }) => {
        if (!ownsVideoDecoder(instance, signal, decoder)) {
          frame.close();
          return;
        }
        playoutTimingRef.current.recordDecodeOutput(performance.now(), frame.timestamp);
        presentFrame(frame);
      },
      error: (error) => {
        if (!ownsVideoDecoder(instance, signal, decoder)) return;
        console.error(`[${subscriberId}] Decoder error:`, error);
        instance.decodeErrors.value += 1;
        // コピーしたログから表示停止と復号失敗を照合できるように、購読中の位置を添える。
        const location = instance.subscriber.value?.largestReceivedLocation;
        addLog("error", `[${subscriberId}] video decoder error`, {
          message: error.message,
          groupId: location?.group.toString() ?? null,
          objectId: location?.object.toString() ?? null,
        });
        void restartAfterError(error);
      },
    });
    return decoder;
  }

  /**
   * 映像 decoder を選択した track の設定で構成する
   *
   * LOCMAF は CMAF Header の設定で構成し、再生アダプターの作成で解決した ClearKey を使う。
   * LOCMAF の設定失敗は track のエラーとして既存の表示経路へ通知して後始末する。MSF の
   * configure 失敗は従来どおり呼び出し元の接続失敗の経路へ投げる。
   *
   * @returns 構成を終えて復号を始められる場合は true。中断・失敗・別の decoder への
   *   切り替えで続行できない場合は false
   */
  async function configureVideoDecoderForTrack(options: {
    instance: sub.SubscriberInstance;
    signal: AbortSignal;
    decoder: DecoderWrapper;
    track: MediaSubscriberTrack;
    catalog: MediaSubscriberCatalog;
    clearKeys: ClearKeyMap;
    trackCallbacks: TrackErrorCallbacks;
  }): Promise<boolean> {
    const { instance, signal, decoder, track, catalog, clearKeys, trackCallbacks } = options;
    const reportLocmafFailure = (error: unknown): void => {
      if (!ownsVideoDecoder(instance, signal, decoder)) return;
      // Custom は購読開始側で映像だけを片付け、音声があれば引き続き開始する。
      if (instance.sharedSession) throw error;
      decoder.close();
      instance.decoderState.value = decoder.state;
      trackCallbacks.error(error instanceof Error ? error : new Error(String(error)));
      teardownSubscriber();
    };

    const isLocmafVideo = isLocmafTrack(track);
    let decoderConfig: VideoDecoderConfig;
    if (isLocmafVideo) {
      try {
        const locmafPlayback = await createLocmafPlayback(catalog, track, clearKeys);
        if (checkAborted(signal, () => decoder.close())) return false;
        videoLocmafPlaybackRef.current = locmafPlayback;
        decoderConfig = buildVideoDecoderConfigForTrack(track, catalog, locmafPlayback);
      } catch (error) {
        reportLocmafFailure(error);
        return false;
      }
    } else {
      // cmaf track はここで拒否され、LOC の track は MSF の設定になる
      decoderConfig = buildVideoDecoderConfigForTrack(track, catalog, null);
    }

    try {
      await decoder.configure(decoderConfig);
    } catch (error) {
      if (!isLocmafVideo) throw error;
      reportLocmafFailure(error);
      return false;
    }
    // configure await 中に中断された場合、中断元の teardownSubscriber も instance.decoder
    // 経由で close する。configure が解決してから中断された場合はここで閉じる
    if (!ownsVideoDecoder(instance, signal, decoder)) {
      decoder.close();
      return false;
    }
    // 構成した decoder はキーフレームから復号を始める
    videoDecodeOrderRef.current.reset();
    instance.decoderConfigured.value = true;
    instance.decoderState.value = decoder.state;
    instance.codec.value = `${track.codec} ${track.width}x${track.height}`;
    return true;
  }

  /** 採用済みの PUBLISH に映像の所有権を移し、構成中に期限を迎えた映像は待たせる。 */
  async function resumePublishedVideo(
    instance: sub.SubscriberInstance,
    signal: AbortSignal,
    useWorker: boolean,
    track: MediaSubscriberTrack,
    catalog: MediaSubscriberCatalog,
  ): Promise<void> {
    // AbortSignal は同じままなので、復号チェーンも明示的に旧世代化する。
    const previous = instance.decoder.value;
    const decoder = createVideoDecoder(instance, signal, useWorker);
    videoDecodeQueueRef.current.beginConfiguration();
    instance.decoderConfigured.value = false;
    instance.decoder.value = decoder;
    try {
      previous?.close();
      resetInitialVideoFill();
      videoDecodeOrderRef.current.reset();
      resetVideoGroupGate();
      preDecodeDelayRef.current?.clearVideo();
      mediaPlayoutRef.current?.clearVideoQueue();
      videoCatchUpGateRef.current.reset();
      // 再配信は新しい Group から引き継ぎ、旧購読の境界を待たない。
      playoutTimingRef.current.recordVideoCaughtUp(nowMs());
      refreshCatchUpPending(instance);
      if (!ownsVideoDecoder(instance, signal, decoder)) return;

      // LOCMAF の再配信でも CMAF Header の設定を再適用する。LOC の Track VIDEO_CONFIG は
      // LOCMAF では使わない
      let config: VideoDecoderConfig;
      if (isLocmafTrack(track)) {
        config = buildVideoDecoderConfigForTrack(track, catalog, videoLocmafPlaybackRef.current);
      } else {
        assertSupportedSubscriberTrack(track);
        // 初回の Catalog 設定は Track VIDEO_CONFIG がない場合のフォールバックとする。
        // 入力の TIMESCALE も以降は採用済みの購読の Track Properties で解決する。
        config = buildVideoDecoderConfig(
          track,
          catalog,
          instance.subscriber.value?.trackProperties,
        );
      }
      await decoder.configure(config);
    } catch (error) {
      if (!ownsVideoDecoder(instance, signal, decoder)) return;
      videoDecodeQueueRef.current.reset();
      decoder.close();
      instance.decoderState.value = decoder.state;
      instance.decodeErrors.value += 1;
      addLog("error", `[${subscriberId}] failed to configure republished video decoder`, {
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (!ownsVideoDecoder(instance, signal, decoder)) return;
    instance.decoderConfigured.value = true;
    instance.decoderState.value = decoder.state;
    appendVideoPreDecode(videoDecodeQueueRef.current.finishConfiguration());
  }

  /** 接続を用意する前に、同じパネルで開始が重ならないよう購読の世代を確定する。 */
  function prepareSubscription(custom: CustomSubscription | undefined) {
    const instance = sub.getSubscriber(subscriberId);
    if (
      !instance ||
      instance.sharedSession !== (custom !== undefined) ||
      instance.isSettingUp.value ||
      instance.isStarting.value ||
      instance.isStopping.value ||
      sub.hasEstablishedSubscription(instance)
    )
      return null;

    // 接続設定の ClearKey の入力形式は接続の前に確かめる。誤りは画面のエラーとして示し、
    // 接続や既存のセッションへは触らない。鍵の値はエラーメッセージに含めない
    // Events だけの購読は暗号化されたメディアの再生を行わない。
    const eventsOnly = custom !== undefined && !custom.group.audio && !custom.group.video;
    const clearKeys = eventsOnly ? {} : resolveStartClearKeys(instance);
    if (clearKeys === null) return null;

    // SETUP 済みの接続では controller も引き継ぐ。作り直すと、その接続の close / error
    // 通知が古い試行として無視されるためである。未接続の場合だけ新しい試行を作る。
    // 購読後の再実行では、以前の Catalog や decoder を引き継がずに後始末する。
    if (instance.session.value !== null && !instance.isSetupOnly.value) {
      teardownSubscriber();
    }
    instance.isSetupOnly.value = false;
    // 前の購読の LOCMAF アダプターと壁時計の写像を持ち越さない
    resetLocmafAttemptState();
    if (instance.session.value === null) {
      abortControllerRef.current?.abort();
      abortControllerRef.current = new AbortController();
    }
    const controller = abortControllerRef.current;
    if (controller === null) return null;
    const signal = controller.signal;
    // この回の購読が今の購読か。この回が登録するコールバックは、今の購読の間だけ
    // 表示を変えて後始末する (停止した購読のコールバックが次の購読を止めないようにする)
    const isCurrentAttempt = createAttemptGuard(abortControllerRef, signal);
    // 購読するトラック (映像があれば映像、無ければ音声) のエラーの扱い。
    // 終わり (PUBLISH_DONE) は handleTrackEnd が扱う
    const trackCallbacks: TrackErrorCallbacks = {
      error: (error) => {
        if (!isCurrentAttempt()) return;
        if (shouldApplyStatusUpdate()) {
          instance.status.value = "error";
          instance.statusMessage.value = `Subscribe error: ${error.message}`;
        }
      },
    };
    // 購読するトラック (映像があれば映像、無ければ音声) の購読が確立するか後始末を終えるまで、
    // 購読中として扱う (Stop で止められ、Start Subscribing を重ねて押せない。接続設定の入力も
    // 無効のまま保つ)
    instance.isStarting.value = true;
    // 前の購読の追いつきの状態を持ち越さない (境界は各 Track の SUBSCRIBE_OK で設定する)
    resetCatchUpGates();
    // 現在の設定で復号前の段を作る。前の購読の段とタイマーはここで破棄する
    if (!eventsOnly) initializePreDecodeDelay();
    return { instance, signal, isCurrentAttempt, clearKeys, trackCallbacks };
  }

  function stopCustomVideo(instance: sub.SubscriberInstance, error: unknown): void {
    stopPlayoutTiming();
    resetInitialVideoFill();
    resetVideoGroupGate();
    videoDecodeQueueRef.current.reset();
    preDecodeDelayRef.current?.clearVideo();
    mediaPlayoutRef.current?.clearVideoQueue();
    videoLocmafPlaybackRef.current = null;
    failCustomMediaTrack(instance, "video", error);
  }

  const startSubscription = async (custom?: CustomSubscription): Promise<void> => {
    const prepared = prepareSubscription(custom);
    if (!prepared) return;
    const { instance, signal, isCurrentAttempt, clearKeys, trackCallbacks } = prepared;

    try {
      instance.status.value = "disconnected";
      let session: Session;
      let namespaceArray: string[];
      if (custom) {
        // Custom の全配信・購読で親の接続を借りる。個別の設定で SETUP し直さない。
        session = custom.session;
        namespaceArray = custom.group.namespace;
        instance.session.value = session;
        instance.connectedNamespace.value = namespaceArray;
        // 親の SETUP は済んでいる。購読の実行を始めるときに Ake への保存を始める
        void activateAkeRecorder();
      } else {
        instance.statusMessage.value = "Connecting...";
        settings.settingsDisabled.value = true;
        const connected = await connectSubscriberSession(instance, signal, isCurrentAttempt, true);
        if (connected === null || signal.aborted) return;
        ({ session, namespaceArray } = connected);
      }

      // status は subscribe 完了時にのみ "connected" へ遷移する。
      // Catalog 購読中 (最大 5 秒) の途中で "connected" にしないこと。
      instance.statusMessage.value = "Connected, subscribing to catalog...";

      // Catalog を購読して、購読する映像トラックと音声トラックを取り出す。
      // SUBSCRIBE_TRACKS の一致判定に使う「開始時に SUBSCRIBE する Track Name」も
      // ここで確定する (catalog が解決しなければ購読の開始自体が失敗する)
      let catalogState: ReturnType<typeof selectSubscriptionTracks>;

      try {
        // draft-ietf-moq-transport-23 に準拠した Catalog 購読:
        // 1. Next Object (Location Filter Type 0x05) の Location Filter で SUBSCRIBE し、
        //    live の Catalog 更新を受信
        // 2. 独立した FETCH で直近の Group の Catalog を取得
        // 3. どちらも届かない場合、対応する配信者に新しい Group を要求する
        let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
        const catalogPromise = new Promise<MediaSubscriberCatalog>((resolve, reject) => {
          // SUBSCRIBE と FETCH は独立したリクエストであり、古いフルカタログが
          // live の新しいフルカタログより後に届く可能性がある。instance.catalog を
          // 巻き戻さないよう、適用済みの最大 Location を保持して単調性を保証する。
          // (createMediaSubscriber の filterPendingCatalogObjects と異なり、ここでは
          // 複数リクエスト間の「適用順序の単調性」だけを保証する。full catalog の
          // 置換は冪等のため、重複オブジェクトの除去は不要)
          let lastCatalogLocation: { group: bigint; object: bigint } | null = null;
          // Catalog オブジェクトを処理する共通関数
          const processCatalogObject = (obj: MoqtObject, source: string) => {
            if (signal.aborted) return;
            try {
              // full catalog は CMSF の目印があれば CMSF として読み、そうでなければ MSF として
              // 読む。CMSF の delta update は未対応であり、適用せずログだけ残す
              const decoded = decodeSubscriberCatalogPayload(obj.payload);
              if (decoded.kind === "delta") {
                addLog(
                  "info",
                  decoded.cmsf
                    ? `[${subscriberId}] [RECV] CMSF CatalogDelta (skipped, CMSF delta apply not supported)`
                    : `[${subscriberId}] [RECV] CatalogDelta (skipped, delta apply not supported)`,
                  {
                    source,
                  },
                );
                return;
              }
              const catalog = decoded.catalog;
              const location: { group: bigint; object: bigint } = {
                group: obj.groupId,
                object: obj.objectId,
              };
              if (
                lastCatalogLocation !== null &&
                (location.group < lastCatalogLocation.group ||
                  (location.group === lastCatalogLocation.group &&
                    location.object <= lastCatalogLocation.object))
              ) {
                addLog("info", `[${subscriberId}] stale or duplicate catalog object skipped`, {
                  source,
                });
                return;
              }
              lastCatalogLocation = location;
              // RECV OBJECT 自体は addLog 経由で残るのでここで重複ログは出さない。
              addLog(
                "info",
                `[${subscriberId}] [RECV] OBJECT (${formatFullTrackName(namespaceArray, CATALOG_TRACK_NAME)})`,
                {
                  source,
                  catalog,
                },
              );
              instance.catalog.value = catalog;
              // 購読するトラックは最初に届いた catalog から決める (後の catalog では解決済み)
              resolve(catalog);
            } catch (error) {
              addLog("error", `[${subscriberId}] failed to decode catalog`, {
                message: error instanceof Error ? error.message : String(error),
              });
              reject(error);
            }
          };

          // Catalog 未 publish 等の FETCH 失敗は live 待ちへフォールバックする
          const onCatalogFetchFailed = (error: unknown): void => {
            addLog("warn", `[${subscriberId}] catalog fetch failed`, {
              message: error instanceof Error ? error.message : String(error),
            });
          };

          // SUBSCRIBE 確立後の処理。
          // startSubscribing 側で signal.aborted を見て return した後に
          // マイクロタスクで .then が回り catalogSubscriber.value が再代入される
          // レースをここで潰す。
          // promise を .then のコールバック内で生成すると promise/no-nesting に
          // 抵触するため、チェーンからは参照渡しで分離する。
          const handleCatalogSubscribed = async (
            catalogSubscriberInstance: Subscriber,
          ): Promise<void> => {
            if (signal.aborted) {
              await catalogSubscriberInstance.unsubscribe().catch(() => {});
              return;
            }
            instance.catalogSubscriber.value = catalogSubscriberInstance;
            // SUBSCRIBE_OK より先に live で受け取っていれば、既に取得を終えている。
            // FETCH 自体の応答がない場合にも備えて、送信する前に予約する。
            if (lastCatalogLocation === null) {
              recoveryTimer = setTimeout(() => {
                void requestMissingCatalog(instance, signal).catch((error: unknown) => {
                  // 要求に失敗しても FETCH と live の受信は元の期限まで続ける。
                  if (signal.aborted) return;
                  addLog("warn", `[${subscriberId}] failed to request a new catalog group`, {
                    message: error instanceof Error ? error.message : String(error),
                  });
                });
              }, CATALOG_RECOVERY_DELAY_MS);
            }

            // SUBSCRIBE の許可だけなら、上記の再要求と live で Catalog を待つ。
            const claim = custom?.group.access?.claim;
            if (claim && !catAllowsTrack(claim, "Fetch", namespaceArray, CATALOG_TRACK_NAME))
              return;

            // 過去の Catalog を FETCH で取得する。要求範囲は SUBSCRIBE_OK の
            // LARGEST_OBJECT が示す Group の先頭 Object から Largest Object まで
            // とする (catalogFetchFilter を参照)。SUBSCRIBE_OK 受信後に FETCH を
            // 送ることで、Next Object の Largest (L1) が FETCH 処理時の
            // Largest (L2) 以下になることを保証し、(L2, L1] の取りこぼしを防ぐ
            // (createMediaSubscriber と同じ順序)。
            //
            // フィルタ無し ({0, 0} 起点) で要求すると、catalog の Group ID が
            // Unix epoch ミリ秒から始まる publisher では relay の object cache が
            // 覆えず、上流へ転送される。上流の publisher が FETCH に応答しない
            // 場合、後から参加した購読者は catalog を得られない。
            // catalogFetchFilter は LARGEST_OBJECT が不明 / Group 0 のときも
            // 絶対位置 {0, 0} の Location Filter を返すため、LOCATION FILTER を
            // 省略した FETCH は送らない (省略した FETCH は応答が返らないことがある)
            const fetchFilter = catalogFetchFilter(catalogSubscriberInstance.largestLocation);
            await session
              .fetch(
                namespaceArray,
                CATALOG_TRACK_NAME,
                {
                  filter: fetchFilter,
                  // draft-ietf-moq-msf-02 §11.5.3: catalog に紐づくトークンは FETCH にも
                  // MUST 付与する。catalog の authInfo は catalog を受信するまで分からない
                  // ため、SETUP に載せたトークン (MOQT URI の `cat` を含む) をそのまま使う
                  ...(session.setupAuthorizationToken === undefined
                    ? {}
                    : { authorizationToken: session.setupAuthorizationToken }),
                },
                {
                  object: (obj: MoqtObject) => {
                    // FETCH から受信した Catalog オブジェクト
                    processCatalogObject(obj, "fetch");
                  },
                  end: () => {
                    addLog("info", `[${subscriberId}] catalog fetch completed`, {
                      trackName: CATALOG_TRACK_NAME,
                    });
                  },
                  error: (error) => {
                    onCatalogFetchFailed(error);
                  },
                },
              )
              .catch(onCatalogFetchFailed);
          };

          void session
            .subscribe(
              namespaceArray,
              CATALOG_TRACK_NAME,
              {
                object: (obj: MoqtObject) => {
                  // SUBSCRIBE のデータストリームから受信した Catalog オブジェクト
                  processCatalogObject(obj, "subscribe");
                },
                end: (publishDone) => {
                  logPublishDoneEnd(subscriberId, "catalog stream ended", publishDone);
                  // 変更前はエラー status で error コールバックが reject していた。新しい通知では
                  // 終了が end に来るため、同じ扱いをここで行う (FETCH で catalog を取れる場合も、
                  // 購読の確立そのものが失敗しているため待たない)
                  const failure = resolvePublishDoneError(publishDone);
                  if (failure !== null) {
                    reject(failure);
                  }
                },
                error: (error) => {
                  addLog("error", `[${subscriberId}] catalog subscribe error`, {
                    message: error instanceof Error ? error.message : String(error),
                  });
                  reject(error);
                },
              },
              {
                // Next Object (Location Filter Type 0x05) の
                // Location Filter で SUBSCRIBE する。live の Catalog 更新は
                // この SUBSCRIBE で受信し、過去の Catalog は FETCH で取得する
                filter: { nextObject: true },
                // draft-ietf-moq-transport-23 §9.19.6 (RENDEZVOUS TIMEOUT):
                // publisher がまだ居ない場合は relay がこの時間だけ購読を保持し、
                // publisher が現れたら SUBSCRIBE_OK を返す。配信開始前に視聴を
                // 始められるようにするため、Catalog Timeout と同じ値を使う
                rendezvousTimeout: BigInt(settings.catalogSubscriptionTimeout.value),
                // draft-ietf-moq-msf-02 §11.5.3: catalog に紐づくトークンは SUBSCRIBE にも
                // MUST 付与する。catalog の authInfo は catalog を受信するまで分からないため、
                // SETUP に載せたトークン (MOQT URI の msf fragment の `cat` を含む) をそのまま使う
                ...(session.setupAuthorizationToken === undefined
                  ? {}
                  : { authorizationToken: session.setupAuthorizationToken }),
              },
            )
            .then(handleCatalogSubscribed)
            .catch(reject);
        });

        let receivedCatalog: MediaSubscriberCatalog;
        try {
          receivedCatalog = await waitForCatalog(
            catalogPromise,
            settings.catalogSubscriptionTimeout.value,
            signal,
          );
        } finally {
          // 取得の成否にかかわらず、後から新しい Group の要求を送らない。
          clearTimeout(recoveryTimer);
        }

        if (signal.aborted) return;
        catalogState = selectSubscriptionTracks(instance, receivedCatalog, custom?.group);
        addLog("info", `[${subscriberId}] using codec from catalog`, {
          video: catalogState.media?.video?.codec ?? null,
          audio: catalogState.media?.audio?.codec ?? null,
        });
      } catch (error) {
        // 元のエラーを cause に保持し、スタックトレースを失わないようにする
        throw new Error(`failed to get catalog: ${(error as Error).message}`, {
          cause: error,
        });
      }

      const { media: tracks, events: eventTrack, subscribedTracks } = catalogState;

      // SUBSCRIBE_TRACKS を送る。catalog から購読するトラックが確定した後、
      // 各 SUBSCRIBE を始める前に送るため、PUBLISH の一致判定に使う
      // 「実際に購読する full track name」がこの時点で揃っている。
      // 確立 (REQUEST_OK) は待たない。relay が SUBSCRIBE_TRACKS に応答しない
      // 場合に、catalog 後の必須の購読 (映像・音声・eventtimeline) を止めないため。
      // PUBLISH は SUBSCRIBE_TRACKS_OK の後にしか届かず、その時点ではコールバックが
      // 登録済みであるため、待たなくても PUBLISH は受理できる。
      void sendSubscribeTracks(
        session,
        instance,
        signal,
        namespaceArray,
        subscribedTracks,
        playoutTimingRef.current,
      );

      // Events だけを購読する場合は、その確立を待ってから Status を更新する。
      if (tracks === null) {
        await startEventSubscription(session, namespaceArray, eventTrack, instance, signal);
        if (signal.aborted) return;
        instance.isStarting.value = false;
        applySubscribedStatus(instance);
        return;
      }
      // 映像 / 音声がある場合はそちらの購読を待たせない。
      if (eventTrack) {
        void startEventSubscription(session, namespaceArray, eventTrack, instance, signal).catch(
          (error: unknown) => {
            if (signal.aborted) return;
            const message = error instanceof Error ? error.message : String(error);
            addLog("warn", `[${subscriberId}] failed to start event timeline subscription`, {
              message,
            });
            reportCustomTrackError(instance, "events", message);
          },
        );
      }

      const catalogValue = instance.catalog.value;
      if (!catalogValue) {
        throw new Error("catalog is not available after subscribing to catalog");
      }

      const subscribeVideo = async (videoTrackFromCatalog: MediaSubscriberTrack): Promise<void> => {
        instance.statusMessage.value = "Preparing decoder...";

        const useWorker = settings.useDedicatedWorker.value;
        const decoderInstance = createVideoDecoder(instance, signal, useWorker);
        // decoder は構成が終わる前でも instance に載せる。configure() の await 中に
        // パネルが削除されると removeSubscriber が instance.decoder を見るが、未代入だと
        // 何も破棄せず、teardownSubscriber も Map から消えた instance では早期 return する
        // ため中断もされない。configure が解決すると Worker と VideoDecoder が残る。
        // 先に載せておけば closeSubscriberResources が instance.decoder 経由で破棄できる。
        // 構成前の受信は handleObject が decoderConfigured で止め、decode() も configured が
        // false の間 early return するため、復号の挙動は変わらない
        instance.decoder.value = decoderInstance;

        const configured = await configureVideoDecoderForTrack({
          instance,
          signal,
          decoder: decoderInstance,
          track: videoTrackFromCatalog,
          catalog: catalogValue,
          clearKeys,
          trackCallbacks,
        });
        if (!configured) return;

        const newGroupRequestEnabled = instance.newGroupRequestEnabled.value;

        markVideoSubscribing(instance);
        // 購読する音声と映像のトラックから targetLatency を解決して時間軸へ渡す
        if (!(await startPlayoutTiming(tracks, signal))) return;
        const videoInitialFill = prepareInitialVideoFill(
          videoTrackFromCatalog,
          newGroupRequestEnabled,
        );

        // 購読の作法 (トークンの解決、RENDEZVOUS_TIMEOUT と NEW_GROUP_REQUEST の組み立て) を
        // ライブラリの共有実装に任せる。トークンは authInfo を持つ track には MUST 付与であり
        // (draft-ietf-moq-msf-02 §11.5.3)、authInfo があるのに解決できるトークンが無い場合は、
        // 共有実装が SUBSCRIBE の発行前に失敗させる (以前はトークン無しで SUBSCRIBE を出し、
        // relay の REQUEST_ERROR 待ちになっていた)
        // draft-ietf-moq-transport-23 §9.19.6 (RENDEZVOUS TIMEOUT):
        // Catalog が広告する映像トラックは Catalog の到着直後にはまだ publish
        // されていないことがある。relay に購読を保持させる
        // NEW_GROUP_REQUEST: 0 = グループ情報なし、新規開始を要求
        // draft-ietf-moq-transport-23 §9.19.19: SUBSCRIBE では MAY (foreknowledge 不要、
        // サポート外なら publisher が無視する) ため、DYNAMIC_GROUPS 確認は不要。
        // REQUEST_UPDATE 経路の requestNewGroup では DYNAMIC_GROUPS=1 を確認する。
        // 映像の Object を既存の映像パイプラインへ流す。SUBSCRIBE_TRACKS の PUBLISH から
        // 確立した購読も、catalog 経由の SUBSCRIBE が終了した後に publisher が再開したら
        // ここへ流して表示を戻す (instance.publishedVideoHandler)。
        const enqueueVideoObject = (obj: MoqtObject, receivedAtMs?: number): void => {
          if (signal.aborted || !isCurrentAttempt()) return;
          const recordedAtMs = performance.now();
          // 受け取った時刻で到着を記録し、時刻を Object と一緒に保留へ渡す
          const received: ReceivedVideoObject = {
            object: obj,
            receivedAtMs: receivedAtMs ?? recordedAtMs,
          };
          // TIMESTAMP の種類は Track の TIMESCALE でも変わるため、Track Properties も渡す
          // (SUBSCRIBE_OK の到着前に届いた Object では Object の Properties だけで判定する)
          recordVideoReceived(
            playoutTimingRef.current,
            received,
            performance.timeOrigin,
            instance.subscriber.value?.trackProperties,
            recordedAtMs,
          );
          // fill の終端には subgroupEnd が来ないため、ライブの Group 保留に登録しない。
          if (obj.fillDelivered) {
            if (videoInitialFillRef.current === videoInitialFill && videoInitialFill !== null) {
              enqueueVideoObjects([received]);
            }
            return;
          }
          if (videoObjectOrdererRef.current !== null) {
            // Object 単位のライブは同一 Group の待ちだけを使い、別 Group の FIN は待たない。
            enqueueVideoObjects([received]);
            return;
          }
          // Group の保留期限は従来どおりこの経路に入った時点から測る。再配信候補として
          // 待っていた時間は到着の統計には含めるが、保留期限からは差し引かない。
          enqueueVideoObjects(
            videoGroupGateRef.current.push(received, obj.groupId, obj.subgroupId, recordedAtMs),
          );
        };

        // Subgroup の stream の終わりで、保留していた次の Group の Object を渡す
        const handleVideoSubgroupEnd = (end: SubgroupStreamEnd): void => {
          if (signal.aborted || !isCurrentAttempt()) return;
          // stream の終わり方を記録する。RESET_STREAM は relay が Group の途中で配信を
          // やめたことを示すため、ログにも残す (ログの時刻で relay のログと突き合わせる)
          playoutTimingRef.current.recordSubgroupEnd(
            end.groupId,
            end.subgroupId,
            end.reason,
            end.errorCode ?? null,
            performance.now(),
          );
          if (end.reason === "reset") {
            addLog("warn", `[${subscriberId}] subgroup stream reset`, {
              groupId: end.groupId.toString(),
              subgroupId: end.subgroupId?.toString() ?? null,
              errorCode: formatStreamResetCode(end.errorCode ?? null),
            });
          }
          if (videoObjectOrdererRef.current !== null) return;
          enqueueVideoObjects(
            videoGroupGateRef.current.endSubgroup(end.groupId, end.subgroupId, performance.now()),
          );
        };

        const subscriberInstance = await subscribeTrack(
          session,
          namespaceArray,
          videoTrackFromCatalog.name,
          {
            object: (object) => {
              if (ownsVideoDecoder(instance, signal, decoderInstance)) enqueueVideoObject(object);
            },
            fillEnd: () => {
              if (
                signal.aborted ||
                !isCurrentAttempt() ||
                videoInitialFill === null ||
                videoInitialFillRef.current !== videoInitialFill
              )
                return;
              queueReleasedVideoObjects(videoInitialFill.finish());
              updateInitialVideoFill();
            },
            fillError: (error) => {
              if (
                signal.aborted ||
                !isCurrentAttempt() ||
                videoInitialFill === null ||
                videoInitialFillRef.current !== videoInitialFill
              )
                return;
              addLog("warn", `[${subscriberId}] initial video fill failed`, {
                error: error.message,
              });
              videoInitialFill.abandon();
              updateInitialVideoFill();
            },
            subgroupEnd: (end) => {
              if (ownsVideoDecoder(instance, signal, decoderInstance)) handleVideoSubgroupEnd(end);
            },
            end: (publishDone) => {
              // 再配信が採用された後では、元の SUBSCRIBE の終端で新しい購読を終了にしない。
              if (!ownsVideoDecoder(instance, signal, decoderInstance)) {
                logPublishDoneEnd(instance.id, "video stream ended", publishDone);
                return;
              }
              if (isCurrentAttempt() && videoInitialFillRef.current === videoInitialFill) {
                resetInitialVideoFill();
                resetVideoGroupGate();
              }
              // PUBLISH_DONE はトラック単位の購読の終了であり、後始末はしない (handleTrackEnd を参照)
              handleTrackEnd(
                instance,
                "video",
                publishDone,
                { video: videoCatchUpGateRef.current, audio: audioCatchUpGateRef.current },
                isCurrentAttempt,
              );
            },
            error: (error) => {
              if (!ownsVideoDecoder(instance, signal, decoderInstance)) return;
              console.error(`[${subscriberId}] Subscriber error:`, error);
              if (custom) {
                reportCustomTrackError(instance, "video", error.message);
                return;
              }
              trackCallbacks.error(error);
            },
          },
          {
            assertNotDisposed: () => signal.throwIfAborted(),
            authInfo: videoTrackFromCatalog.authInfo,
            setupAuthorizationToken: session.setupAuthorizationToken,
            rendezvousTimeout: BigInt(settings.catalogSubscriptionTimeout.value),
            // §3.4 / §3.5: 現行 Group の先頭から購読時点までを fill し、その次からライブで受ける。
            // §9.19.5 / §9.19.7: 即時に取得できる範囲を求め、ライブより低い優先度を指定する。
            // NEW_GROUP_REQUEST を使うときの Location Filter は
            // resolveInitialVideoSubscribeOptions が組み立てる。
            ...resolveInitialVideoSubscribeOptions(newGroupRequestEnabled),
          },
        );

        // subscribe await 中に中断された場合、ローカル subscriberInstance は instance に未代入のため
        // 中断元から見えない。fire-and-forget で unsubscribe する。
        // unsubscribe は state === "closed" でも例外を投げず early return する。
        if (
          checkAborted(signal, () => {
            void subscriberInstance.unsubscribe().catch(() => {});
          })
        ) {
          return;
        }

        const largestLocation = subscriberInstance.largestLocation;

        instance.subscriber.value = subscriberInstance;
        instance.isStarting.value = false;
        // SUBSCRIBE_OK の Track Properties に DYNAMIC_GROUPS=1 が含まれているかを
        // 1 回だけ確定させる。trackProperties は signal ではないため computed では
        // 追跡できず、ここで書き込んで UI ボタンの disable と連動させる。
        instance.dynamicGroupsSupported.value = supportsDynamicGroups(
          subscriberInstance.trackProperties,
        );
        // 映像トラックの購読が確立した (音声はこの後で購読する)
        applySubscribedStatus(instance);
        instance.largestLocation.value = largestLocation ?? null;
        // SUBSCRIBE_OK の LARGEST_OBJECT を、relay の cache から追いつく途中かどうかの境界に
        // する。この位置以前のフレームは復号しても描かない (src/catchUpGate.ts)
        videoCatchUpGateRef.current.setBoundary(largestLocation ?? null);
        if (largestLocation === undefined || largestLocation === null) {
          playoutTimingRef.current.recordVideoCaughtUp(nowMs());
        } else {
          addLog("info", `[${subscriberId}] video catch up boundary set`, {
            groupId: largestLocation.group.toString(),
            objectId: largestLocation.object.toString(),
          });
        }
        refreshCatchUpPending(instance);
        startInitialVideoFill(videoInitialFill, largestLocation, isCurrentAttempt);
        attachPublishedVideoHandlers(
          instance,
          enqueueVideoObject,
          () => {
            // 再配信の最初の Object が同期的に届くため、待ちを有効にしてから構成を始める。
            void resumePublishedVideo(
              instance,
              signal,
              useWorker,
              videoTrackFromCatalog,
              catalogValue,
            );
          },
          handleVideoSubgroupEnd,
        );
      };

      if (tracks.video) {
        try {
          await subscribeVideo(tracks.video);
        } catch (error) {
          if (!custom) throw error;
          if (signal.aborted) return;
          stopCustomVideo(instance, error);
          instance.isStarting.value = false;
        }
        if (signal.aborted) return;
      }

      // 音声トラックを購読する
      //
      // catalog に音声トラックが無い publisher (映像だけを広告する実装) では
      // 音声の購読を開始せず、警告を出して映像だけを継続する。音声側の準備に
      // 失敗した場合も映像の視聴は妨げない (相互運用の実測では映像だけでも意味がある)
      const audioTrackFromCatalog = tracks.audio;
      if (audioTrackFromCatalog === undefined) {
        if (!custom || custom.group.audio) {
          addLog("warn", `[${subscriberId}] no audio track in catalog, continuing with video only`);
        }
        return;
      }

      try {
        // 映像が元から無い場合だけでなく、Custom で映像の準備や SUBSCRIBE が
        // 失敗した場合も、音声だけの時間軸を作って購読を続ける。
        if (!instance.subscriber.value) {
          await subscribeAudioOnly(
            session,
            namespaceArray,
            audioTrackFromCatalog,
            catalogValue,
            clearKeys,
            instance,
            signal,
            trackCallbacks,
          );
          return;
        }
        instance.statusMessage.value = "Preparing audio decoder...";
        await startAudioSubscription(
          session,
          namespaceArray,
          audioTrackFromCatalog,
          catalogValue,
          clearKeys,
          instance,
          signal,
          isCurrentAttempt,
        );
        // startAudioSubscription 内の checkAborted は関数内で return するだけなので、
        // 中断後もここへ来る。teardownSubscriber が確定させた表示を上書きしない
        if (signal.aborted) return;
        // 映像と音声の両方が確立した
        applySubscribedStatus(instance);
      } catch (error) {
        // 中断時は teardownSubscriber が status / statusMessage を確定済み。
        // 映像経路と同じく上書きしない
        if (signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        addLog("error", `[${subscriberId}] failed to start audio subscription`, { message });
        // Custom では選択した各種類の失敗を表示し、映像の購読は維持する。
        if (custom) {
          stopAudioPlayoutTiming();
          failCustomMediaTrack(instance, "audio", error);
          instance.isStarting.value = false;
          return;
        }
        // プリセットの音声単独の購読は、これまでどおり失敗時に接続ごと片付ける。
        if (!instance.subscriber.value) throw error;
        // 中間メッセージを残さず、購読が確立した表示に戻す
        applySubscribedStatus(instance);
        // LOCMAF の音声は鍵の不足などで再生できない背景を画面からも分かるようにする。
        // 映像の購読は維持し、status だけをトラックのエラーにする
        if (isLocmafTrack(audioTrackFromCatalog)) {
          trackCallbacks.error(error instanceof Error ? error : new Error(String(error)));
        }
      }
    } catch (error) {
      // 中断時は teardownSubscriber が status / statusMessage / settingsDisabled を確定済み。
      // 通常エラーの上書きを避けるため、catch 句先頭で abort を判定して早期 return する。
      if (signal.aborted) return;
      console.error(`[${subscriberId}] Connection error:`, error);
      instance.status.value = "error";
      instance.statusMessage.value = `Failed: ${(error as Error).message}`;
      // teardownSubscriber 内の resetSubscriberState が settingsDisabled 再有効化判定を含むため
      // 重複した再有効化処理は不要。
      teardownSubscriber();
    }
  };

  const stopSubscribing = async (): Promise<void> => {
    // 二重実行防止
    const instance = sub.getSubscriber(subscriberId);
    if (!instance || instance.isStopping.value) {
      return;
    }
    instance.isStopping.value = true;
    // 進行中の startSubscribing を unsubscribe() 完了を待たずに中断する。
    // controller の null 化は teardownSubscriber 側で行う。
    abortControllerRef.current?.abort();
    // 映像は鳴らし切る対象ではない。購読解除や音声 drain を待つ前に、保留の期限と表示予約を消す。
    videoDecodeQueueRef.current.reset();
    resetInitialVideoFill();
    resetVideoGroupGate();
    preDecodeDelayRef.current?.clearVideo();
    mediaPlayoutRef.current?.clearVideoQueue();
    instance.status.value = "disconnected";
    instance.statusMessage.value = "Disconnecting...";

    try {
      // 購読しているトラック (映像があれば映像、無ければ音声) の購読の解除を待つ。
      // 映像と音声の購読の音声トラックは、後始末 (closeSubscriberResources) で解除する
      const subscriberInstance = instance.subscriber.value ?? instance.audioSubscriber.value;
      if (subscriberInstance && subscriberInstance.state === "active") {
        await subscriberInstance.unsubscribe();
      }
    } finally {
      // 予約済みの音声を鳴らし切ってから後始末する。drain の間は停止中であることを
      // status に出し、ボタンは isStopping で無効のままにする
      instance.statusMessage.value = SUBSCRIBER_AUDIO_STOPPING_STATUS_MESSAGE;
      await getAudioPlaybackController().stopAudioPlayback();
      teardownSubscriber();
      instance.isStopping.value = false;
      instance.status.value = "disconnected";
      instance.statusMessage.value = "Ready to subscribe";
    }
  };

  // 外部接続を含むランタイム状態を全て巻き戻し、再 startSubscribing 可能な初期状態に戻す。
  // close 系 (closeSubscriberResources) と signal リセット系 (resetSubscriberState) を
  // 順に呼ぶ orchestrator。SubscriberInstance を Map から削除しない (= 同じ id で再 setup 可能)。
  const teardownSubscriber = (): void => {
    // 停止の drain の間に入口が作り直されても、作り直した入口を触らないよう参照を固定する
    const stoppingPlayout = mediaPlayoutRef.current;
    // 表示待ちのフレームと復号へ渡した映像入力の対応表はすぐに捨てる。teardown 後に古い
    // フレームを描画しない
    videoDecodeQueueRef.current.reset();
    stoppingPlayout?.clearVideoQueue();
    // 受信から表示までの時間の統計の記録を止める
    stopPlayoutTiming();
    // Group の切り替えで保留していた映像 Object を捨てる
    resetInitialVideoFill();
    resetVideoGroupGate();
    // 追いつきの境界を消し、画面の「Catching up」も消す
    resetCatchUpGates();
    // 音声を drain してから AudioContext を閉じる。復号前の段の保持分の flush は
    // 音声の再生のライフサイクル (audioPlaybackController) の停止が行うため、段を破棄する
    // より先に呼ぶ。await できない経路 (パネルの削除、アンマウント、セッションの close 通知)
    // なので fire-and-forget にし、AudioContext はこの停止が必ず閉じる
    //
    // 入口の状態 (時間軸・復号へ渡した入力の対応表・表示待ち) は、drain が終わってから
    // 捨てる。drain の前に捨てると、復号前の段から flush した音を鳴らし切るための時間軸の
    // 状態が、鳴らし切る前に消える。計器の累積は購読の統計として残す
    const clearStoppedPlayout = (): void => {
      stoppingPlayout?.clearAll();
      // 停止の drain の間に入口が作り直されていなければ、再生の入口を無い状態に戻す。
      // 戻さないと、停止後に遅れて届いた復号の出力が `playout === null` のガードを通らず、
      // 停止した入口を触ってしまう (作り直されていたら、その入口は触らない)。
      // 判定は playoutToKeepAfterStop が持つ
      mediaPlayoutRef.current = playoutToKeepAfterStop(mediaPlayoutRef.current, stoppingPlayout);
    };
    void getAudioPlaybackController()
      .stopAudioPlayback()
      .then(clearStoppedPlayout, clearStoppedPlayout);
    // 復号前の段とタイマーを破棄する (flush 済み。停止後に復号へ流さない)
    resetPreDecodeDelay();
    audioDecodeRef.current.jitterBuffer?.clear();
    audioDecodeRef.current.jitterBuffer = null;
    // 切り捨てられた分 (予約済みで鳴らなかった音) まで反映してから止める
    stopAudioPlayoutTiming();

    const instance = sub.getSubscriber(subscriberId);
    // 削除済みのパネルでも、そのフックが持つ接続待ちは中断する。
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    // LOCMAF の再生アダプターと壁時計の写像も購読の終わりに捨てる
    resetLocmafAttemptState();
    if (!instance) {
      // SETUP だけを済ませたパネルも削除できる。削除経路がセッションを閉じた後に
      // 接続設定を使うパネルが残っていなければ、入力を編集可能へ戻す。
      if (
        !sharedSessionRef.current &&
        !sub.hasActiveSubscriber.value &&
        !pub.hasActivePublisher.value
      ) {
        settings.settingsDisabled.value = false;
      }
      return;
    }

    closeSubscriberResources(instance, canvasRef.current);
    resetSubscriberState(instance, { video: chainRef, audio: audioChainRef });
  };

  /**
   * REQUEST_UPDATE で NEW_GROUP_REQUEST を送り、publisher へ新しい Group の開始を要求する
   *
   * MOQT にはキーフレームの要求というメッセージは無い。新しい Group の開始を要求し、
   * 映像なら Group の先頭がキーフレームになることでキーフレームが届く
   * (draft-ietf-moq-transport-23 §9.19.19)。
   *
   * @returns REQUEST_UPDATE を送れたら true。購読していない、DYNAMIC_GROUPS=1 が無い、
   *   送信に失敗した場合は false
   */
  const requestNewGroup = async (): Promise<boolean> => {
    const instance = sub.getSubscriber(subscriberId);
    const subscriberInstance = instance?.subscriber.value;
    if (!subscriberInstance || subscriberInstance.state !== "active") {
      console.warn(`[${subscriberId}] requestNewGroup: subscriber not active`);
      return false;
    }

    // draft-ietf-moq-transport-23 §9.19.19:
    // "A subscriber MUST NOT send this parameter in
    //  REQUEST_UPDATE if the Track did not include the DYNAMIC_GROUPS
    //  Property with value 1."
    // UI ボタンは disable 済みのため通常は通らないが、状態の古いボタン押下に
    // 対する保険として早期 return する。
    if (!supportsDynamicGroups(subscriberInstance.trackProperties)) {
      console.warn(
        `[${subscriberId}] requestNewGroup: track did not include DYNAMIC_GROUPS=1, skipped`,
      );
      return false;
    }

    try {
      // NEW_GROUP_REQUEST パラメータを含む REQUEST_UPDATE を送信
      // draft-ietf-moq-transport-23 §9.19.19 (NEW_GROUP_REQUEST = 0x32)。
      // 値は購読者が知る最大 Group ID + 1 とする。LARGEST_OBJECT の snapshot だけでなく
      // 購読で受信した Object の最大 Location も使う。値が Largest Group 以下だと relay は
      // 上流へ送らず、publisher も新しい Group を始めない (要求が無言で捨てられる)
      const newGroupRequest = resolveNewGroupRequestValue(
        subscriberInstance.largestReceivedLocation,
        subscriberInstance.largestLocation,
      );
      await subscriberInstance.update({ newGroupRequest });
      // REQUEST_UPDATE は認可トークンを載せうるため payload をログに残さない
      // (utils/debugMessageLog.ts)。送った値を残さないと、要求が届いたかを画面から
      // 判断できない
      addLog("info", `[${subscriberId}] requested new group`, {
        newGroupRequest: newGroupRequest.toString(),
      });
      return true;
    } catch (error) {
      console.error(`[${subscriberId}] requestNewGroup: failed`, error);
      return false;
    }
  };

  // アンマウント時のリソース解放 (HMR 等の想定外経路向けの補助)
  useEffect(() => {
    return () => {
      teardownSubscriber();
    };
  }, []);

  return {
    setupSubscriber,
    startSubscribing: () => startSubscription(),
    startCustomSubscribing: (session: Session, group: CustomTrackGroup) =>
      startSubscription({ session, group }),
    cleanupCustomSubscriber: teardownSubscriber,
    stopSubscribing,
    requestNewGroup,
    // 音声再生の制御は UI で初めて切り替えたときに作る。描画中には ref を触らない。
    toggleAudioPlayback: () => getAudioPlaybackController().toggleAudioPlayback(),
  };
}
