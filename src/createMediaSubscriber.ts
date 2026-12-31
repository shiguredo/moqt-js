/**
 * 高レベル MediaSubscriber API
 *
 * MediaStream を使用した簡単なメディア受信機能を提供する
 */

import { connectMediaSession, type MediaConnectSettings } from "./createMedia/connect";
import { supportsDynamicGroups } from "./properties";
import { createVideoTrackOutput } from "./videoTrackOutput";
import { resumeAudioOutput } from "./playout/audioOutputRenderer";
import {
  decodeCmsfCatalogIfPresent,
  isCmsfCatalog,
  isCmsfCatalogDeltaPayload,
  isCmsfCatalogTrack,
  type CmsfCatalog,
  type CmsfCatalogTrack,
} from "./cmsf";
import {
  CatalogSubscription,
  type CatalogSubscriptionState,
} from "./mediaSubscriber/catalogSubscription";
import {
  TrackSubscriptions,
  resolveAuthorizationToken,
  subscribeTrack,
} from "./mediaSubscriber/trackSubscriptions";

// 認可トークンの解決は track 購読の共有実装が持つ。従来どおりこのモジュールから
// import できるよう再公開する (テストと、catalog の検証で使う呼び出し側のため)
export { resolveAuthorizationToken };
import { PublishedTrackHandoff } from "./mediaSubscriber/publishedTrackHandoff";
import { AudioConfigLocation } from "./mediaSubscriber/audioConfigLocation";
import {
  AUDIO_DECODER_RECOVERY_MAX_ATTEMPTS,
  AudioDecoderRecovery,
} from "./mediaSubscriber/audioDecoderRecovery";
import type { AudioDecodeOrder } from "./mediaSubscriber/audioDecodeOrder";
import { createLocAudioDecodeOrder } from "./mediaSubscriber/audioPlayoutDeadline";
import { RecentObjectLocations } from "./mediaSubscriber/recentObjectLocations";
import {
  audioDecodeInputOf,
  hasAudioPayload,
  hasLocAudioDescription,
  readLocAudioObject,
} from "./mediaSubscriber/locAudioObject";
import {
  VIDEO_INITIAL_FILL_OPTIONS,
  VIDEO_INITIAL_FILL_ABANDON_TIMEOUT_MS,
  VideoInitialFill,
  type ReceivedVideoObject,
} from "./mediaSubscriber/videoInitialFill";
import { type FullTrackNameKey, fullTrackNameKey } from "./fullTrackName";
import { compareLocations } from "./session/params";
import type {
  Session,
  PublishDoneInfo,
  SubgroupStreamEnd,
  SubscribeCallbacks,
  TracksSubscription,
} from "./session";
import { SubscriberImpl, type Subscriber } from "./subscriber";
import type { MoqtObject } from "./dataStream";
import type { Location, LocationFilter } from "./message";
import { isPublishDoneErrorStatus, ObjectStatus } from "./message";
import { MSFPropertyId, decodeObjectPropertiesTolerant, type Property } from "./properties";
import * as LOC from "./loc";
import {
  applyCatalogDelta,
  assertCompressionScope,
  decompressObjectPayload,
  resolveCatalogDeltaVariables,
  resolveCatalogVariables,
  resolveObjectCompression,
  resolveTrackCompression,
  assertTrackNameUnique,
  decodeCatalogMessage,
  getTrackByName,
  planTrackSwitch,
  resolveCatalogTrackNamespace,
  resolveLocStreamMapping,
} from "./msf";
import { AudioDecoderWrapper } from "./codec/AudioDecoder";
import { VideoDecoderWrapper } from "./codec/VideoDecoder";
import { VideoDecodeOrder, priorObjectIdGapOf } from "./videoDecodeOrder";
import { GroupSwitchGate } from "./groupSwitchGate";
import { GroupObjectOrderer, type GroupObjectOrderResult } from "./groupObjectOrderer";
import { CatchUpGate } from "./catchUpGate";
import {
  AudioPlayoutTimingStats,
  AUDIO_PLAYOUT_TIMING_WINDOW_MS,
} from "./playout/audioPlayoutTimingStats";
import {
  LocmafTrackPlayback,
  LocmafWallClockMapper,
  type LocmafReceiveObjectResult,
  type LocmafTrackPlaybackOptions,
} from "./mediaSubscriber/locmafPlayback";
import {
  buildLocmafAudioDecoderConfig,
  buildLocmafVideoDecoderConfig,
} from "./mediaSubscriber/locmafDecoderConfig";
import { LocmafMissingReferenceError } from "./locmaf";
// 復号済みの音声と映像の再生の入口。時間軸 (jitter buffer)・音声の再生の組み立て・映像の
// 表示の組み立て・計器・復号へ渡した入力の対応表を 1 か所にまとめる。組み立てをここへ
// 置くと、到着基準の予算・出力時計の観測・計器の修正が 1 か所で済む
// (devtools/src/hooks/useSubscriber.ts と共有する)
import {
  createMediaPlayout,
  type MediaPlayout,
  type MediaPlayoutAudioStats,
} from "./playout/mediaPlayout";
import type { VideoPlayoutOutput, VideoPlayoutTiming } from "./playout/videoPlayoutSession";
import { VideoPlayoutTimingStats } from "./playout/videoPlayoutTimingStats";
import { MAX_PRE_DECODE_DELAY_MS } from "./playout/preDecodeDelay";
import {
  AUDIO_PLAYOUT_DRAIN_CLOSE_MAX_MS,
  AUDIO_PLAYOUT_DRAIN_MAX_MS,
} from "./playout/audioPlayoutSession";
import {
  PreDecodeDelayShortenSynchronizer,
  PreDecodeDelayStage,
} from "./playout/preDecodeDelayStage";
import { AudioDrainFlush } from "./playout/audioDrainFlush";
import { AudioJitterBuffer, type AudioJitterPacket } from "./playout/audioJitterBuffer";
import {
  DEFAULT_AUDIO_SAMPLE_RATE,
  isSameCodecDescription,
  parseAudioCodec,
  requiresAudioSpecificConfig,
  resolveAudioChannelCount,
  resolveAudioContextSampleRate,
} from "./codec/config";
import type {
  AudioCodecType,
  AudioDelivery,
  AudioReceiverStats,
  AudioSubscribeOptions,
  AvSyncStats,
  DecodedAudioOutput,
  MediaReceiverStats,
  MediaSubscriber,
  MediaSubscriberCatalog,
  MediaSubscriberCallbacks,
  MediaSubscriberOptions,
  MediaSubscriberState,
  MediaSubscriberTrack,
  VideoCodecType,
  VideoReceiverCounters,
  VideoReceiverStats,
  VideoSubscribeOptions,
} from "./codec/types";

/**
 * 解放が先行した start を中止するときのエラー文言
 *
 * 接続で受け取った session を閉じてから throw する経路 (connectToServer) と、
 * 各段階の await の直後の検査 (assertStartNotDisposed) で同じ文言を使う。
 */
const START_ABORTED_DISPOSED = "start aborted: resources were disposed during start";

/**
 * 初期 configure の完了まで保留する Object の上限
 *
 * draft-ietf-moq-loc-05 Table 1: VIDEO_CONFIG / AUDIO_CONFIG は Track Property でも届く。
 * SUBSCRIBE_OK の Track Property を初期 configure に反映するまでの間、届いた Object を
 * 到着順に保留するが、購読が確立しない、または初期 configure がハングする異常時は
 * 保留の区間が伸びる。バイト数は保留する payload と properties の長さの合計を数え、
 * 件数は Object 1 件あたりの固定費 (MoqtObject / Uint8Array / 配列の要素) を抑えるため、
 * 両方に上限を設ける。
 */
export interface PendingObjectQueueOptions {
  /** 保留する Object の件数上限。0 以下で上限なし */
  maxObjects: number;
  /** 保留する Object の payload と properties の長さの合計の上限。0 以下で上限なし */
  maxBytes: number;
}

/**
 * PendingObjectQueueOptions のデフォルト値
 *
 * - maxObjects: 512 件
 * - maxBytes: 1 MiB (`PendingSubgroupBufferOptions.perStreamMaxBytes` と同じ値)
 *
 * 音声と映像は別々のキューを持ち、上限もキューごとに判定する (合計は最大でこの 2 倍)。
 * `MediaSubscriberOptions.pendingObjectQueue` の未指定フィールドはこの値で補完される。
 * 上限の型とあわせてパッケージ公開 API (`src/index.ts`) から参照できる。
 */
export const DEFAULT_PENDING_OBJECT_QUEUE_OPTIONS: PendingObjectQueueOptions = {
  maxObjects: 512,
  maxBytes: 1 << 20,
};

/** 映像の切替待ちや再構成には、初期購読の無制限指定を引き継がない。 */
function boundedVideoQueueLimit(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * 保留キューの可変な状態
 *
 * 件数はキュー (MoqtObject[]) の長さで見る。バイト数と通知済みフラグは配列からは
 * 決まらないためここで持つ。
 */
interface PendingObjectQueueState {
  /** 保留中の Object の payload と properties の長さの合計バイト数 */
  bytes: number;
  /** 上限超過を通知済みか (キューごとに購読期間あたり 1 回だけ通知する) */
  overflowNotified: boolean;
}

/**
 * 保留中の音声 Object と、その到着経路
 *
 * 経路は到着時にしか分からないため、保留キューを経由しても失わないように一緒に持つ
 * (統計の経路別の受信数は、復号へ渡した時点で数える)。
 */
interface PendingAudioObject {
  readonly object: MoqtObject;
  readonly delivery: AudioDelivery;
  /** Object の到着時刻 (Unix epoch ミリ秒)。復号前の遅延を挟んでも入力の遅れを測れるようにする */
  readonly arrivalWallClockMs: number;
  /** 復号期限を過ぎた Object は設定だけを後続へ反映する */
  readonly configurationOnly?: boolean;
  /** 停止の flush で流した Object か。jitter buffer を挟んでも drain の待ちに使う */
  readonly drainFlushed?: boolean;
  /** パケットレベル jitter buffer から復号へ渡した Object か */
  readonly packetBuffered?: boolean;
  /** 受信統計を既に数えた Object か */
  readonly receivedCounted?: boolean;
}

/** パケットレベル jitter buffer が保持する音声パケット */
interface BufferedAudioObject {
  readonly item: PendingAudioObject;
  readonly timestampMicros: number;
}

type PendingVideoSourceEvent =
  | ({ readonly kind: "object" } & ReceivedVideoObject)
  | {
      readonly kind: "subgroup-end";
      readonly end: SubgroupStreamEnd;
      readonly receivedAtMs: number;
    };

interface PendingVideoSource {
  readonly id: symbol;
  readonly events: PendingVideoSourceEvent[];
  bytes: number;
}

/**
 * `MediaSubscriberOptions.preDecodeDelayMs` を検証してミリ秒の値にする
 *
 * 未指定は 0 (追加遅延なし)。負数、非有限数、上限超過は生成時にエラーにする。
 * 上限 (`MAX_PRE_DECODE_DELAY_MS`) を置くのは、タイマーと保持量が無制限に増えないように
 * するためである。
 *
 * @param value - 利用者が指定した値
 * @returns 検証済みの遅延 (ミリ秒)
 */
function resolvePreDecodeDelayMs(value: number | undefined): number {
  if (value === undefined) {
    return 0;
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`preDecodeDelayMs must be a finite number >= 0, got ${value}`);
  }
  if (value > MAX_PRE_DECODE_DELAY_MS) {
    throw new Error(`preDecodeDelayMs must be <= ${MAX_PRE_DECODE_DELAY_MS}, got ${value}`);
  }
  return value;
}

/**
 * `MediaSubscriberOptions.rendezvousTimeout` を検証して bigint のミリ秒にする
 *
 * draft-ietf-moq-transport-23 §9.19.6 (RENDEZVOUS_TIMEOUT): SUBSCRIBE ごとに publisher の
 * 出現を待つ上限である。0 は即時応答の要求であり、未指定の既定も 0 になる。0 以上
 * Number.MAX_SAFE_INTEGER 以下の整数だけを受け付ける (負数・小数・非有限・上限超は
 * 生成時にエラーにする)。根拠の仕様はドラフトであり将来変更される可能性がある。
 *
 * @param value - 利用者が指定した値 (ミリ秒)
 * @returns 検証済みの値 (未指定は undefined。SUBSCRIBE にパラメータを載せない)
 */
function resolveRendezvousTimeout(value: number | undefined): bigint | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new Error(
      `rendezvousTimeout must be an integer between 0 and ${Number.MAX_SAFE_INTEGER}, got ${value}`,
    );
  }
  return BigInt(value);
}

/**
 * Object が占めるバイト数
 *
 * 受信統計の `bytesReceived` と同じ定義 (payload と properties の長さの合計) で数える。
 * Object 自体の固定費は件数の上限で抑える。
 *
 * @param obj - 対象の Object
 * @returns payload と properties の合計バイト数
 */
function moqtObjectBufferedBytes(obj: MoqtObject): number {
  return obj.payload.byteLength + (obj.properties?.byteLength ?? 0);
}

/**
 * 高レベル API が LOCMAF の rawBoxes Object を再生できないことを伝えるエラーを作る
 *
 * rawBoxes は ISO BMFF box の列であり、この再生処理は box を解析して sample を取り出さない
 * (draft-einarsson-moq-locmaf-02 §8.4 / §9 / §9.4)。通知は MediaSubscriberImpl が
 * notifyErrorSafely で行い、共有の LocmafTrackPlayback は例外を投げずに受理結果を
 * 戻り値で返す。仕様の節番号と要件は将来の版で変わり得る。
 */
function locmafRawBoxesPlaybackError(): Error {
  return new Error("LOCMAF rawBoxes playback is not supported");
}

/**
 * Catalog Object payload を現在カタログへ適用した結果
 *
 * - `full`: 独立フルカタログで置換
 * - `delta`: `applyCatalogDelta` 成功
 * - `ignored`: フル未受信時の delta（サイレント無視）
 * - `error`: decode / apply 失敗（`catalog` は入力 `current` を維持）
 */
type ProcessCatalogPayloadResult =
  | { kind: "full"; catalog: MediaSubscriberCatalog }
  | { kind: "delta"; catalog: MediaSubscriberCatalog }
  | { kind: "ignored"; catalog: MediaSubscriberCatalog | null }
  | { kind: "error"; catalog: MediaSubscriberCatalog | null; error: Error };

/**
 * 明示 FETCH で既存 catalog を取得するときの開始位置を決める
 *
 * 高レベル API (`createMediaSubscriber`) の catalog 取得は SUBSCRIBE の fill fetch を
 * 使うため、この関数は使わない。明示 FETCH で catalog を取得する経路 (devtools) と、
 * 低レベル API の利用者が FETCH の開始位置を合わせるとき向けの helper である。
 *
 * catalog track は Group の先頭 Object (Object ID 0) が独立した catalog を持つ
 * (draft-ietf-moq-msf-02 §5)。したがって最新 Group の先頭から要求すれば完全な
 * catalog が得られる。
 *
 * draft-ietf-moq-transport-23 §3.2: フィルタ無しの FETCH は {0, 0} から
 * Largest Object までを要求する。catalog track の Group ID は publisher の再起動を
 * 跨いだ単調増加 MUST (draft-ietf-moq-msf-02 §6.1) を満たすため Unix epoch
 * ミリ秒から始まることが多く、その場合 {0, 0} 起点の要求範囲は relay の object
 * cache では覆えない。覆えない範囲は上流へ転送されるため、上流が FETCH に応答
 * しない構成では既存 catalog を取得できない。開始位置を最新 Group の先頭にすれば
 * cache が覆える範囲 (cache が持つ最新 Group) と一致する。
 *
 * LARGEST_OBJECT が不明なときと Group 0 のときは、絶対位置 {0, 0} を開始位置にした
 * Location Filter Type 0x02 を返す。§9.19.9 のとおりこの形式の終端も Largest Object
 * であり、要求範囲はフィルタ無しと同じ ({0, 0} から Largest Object まで) になる。
 * 同じ範囲でもフィルタを省略した FETCH は実リレーで応答が返らない (実測: 21.5 秒間
 * 応答が返らない) ため、常に Location Filter を載せる。省略は仕様上は合法であり
 * (§9.19.9)、§3.2 は FETCH への応答 (REQUEST_OK / FETCH_ERROR) を MUST と定める。
 * 応答が返らない原因がリレーにあるのか受信側にあるのかは未確定であり、切り分けが
 * 済めばこの回避策は外せる。
 *
 * draft-ietf-moq-transport-23 §3.1.4 (Largest Object) のとおり Largest Object は
 * 到着中の Object を指し得る。ここでは受信した Largest Object の Group の先頭を
 * 開始位置に置くだけで、終端は再計算しない (draft-ietf-moq-transport-23 §3.2 により、応答の LARGEST_OBJECT と
 * 要求範囲から確定した終端が実際の範囲を示す)。
 *
 * @param largestLocation SUBSCRIBE_OK で受信した LARGEST_OBJECT (不明なら null)
 * @returns FETCH に載せる Location Filter (常に定義済みの値を返す)
 */
export function catalogFetchFilter(largestLocation: Location | null): LocationFilter {
  if (largestLocation === null || largestLocation.group === 0n) {
    // 2 フィールドの {0, 0} (Location Filter Type 0x02) は絶対位置 {0, 0} の指定である
    // (§9.19.9。Next Object は 0x05 であり 0:0 ではない)
    return { startGroup: 0n, startObject: 0n };
  }
  return { startGroup: largestLocation.group, startObject: 0n };
}

/**
 * 受信した Video Object をキーフレームとして扱うかを判定する
 *
 * draft-ietf-moq-loc-05 §2.3.2.2 の VIDEO_FRAME_MARKING は任意の Property であり
 * (§2.2 は LOC の拡張を optional metadata と定める)、draft-ietf-moq-msf-02 も
 * 要求しない。そのため frameMarking が無い場合は Group 先頭の Object
 * (Object ID 0) をキーフレームとして扱う。
 *
 * Object ID 0 が Group の先頭 Object であることは draft-ietf-moq-msf-02 §6.2 が
 * "Object ID MUST be zero for the first Object within a Group" と MUST で定める。
 * また同 §4.1 は "Samples that belong to the same Group of Pictures (GOP) MUST be
 * placed within the same MOQT Group" と定めるため、Group の先頭は GOP の先頭になる。
 * draft-ietf-moq-loc-05 §4.2 の例は Group ID を IDR 境界で +1 し、Object ID を
 * Group 先頭で 0 に戻したうえで「The first encoded video frame, MOQT Object with
 * ObjectID 0, shall be the Independent (IDR) frame」と示す。§4 は Examples であり
 * 規範要求ではないため、Group 先頭が IDR であることは publisher の採番規約に
 * 依拠する前提として扱う。この節番号・規則は draft 由来であり将来の draft 改版で
 * 変わる可能性がある。
 *
 * frameMarking がある場合は isIndependent を優先する (Object ID 0 でも
 * frameMarking が delta と言えば delta)。
 *
 * テストと moqt-devtools から参照するための export であり、パッケージ公開 API
 * (`src/index.ts`) には含めない (公開 API の判断は別途行う)。
 *
 * @param objectId Object の Object ID (Group 先頭は 0。draft-ietf-moq-msf-02 §6.2)
 * @param frameMarking Object の VIDEO_FRAME_MARKING (無ければ undefined)
 * @returns frameMarking があればその isIndependent、無ければ Object ID が 0 かどうか
 */
export function isVideoKeyFrameObject(
  objectId: bigint,
  frameMarking: LOC.VideoFrameMarking | undefined,
): boolean {
  if (frameMarking !== undefined) {
    return frameMarking.isIndependent;
  }
  return objectId === 0n;
}

/** 受信 Object の映像が参照フレーム無しで復号できるかを判定する。 */
export function isIndependentVideoObject(object: MoqtObject): boolean {
  const marking =
    object.properties === undefined
      ? undefined
      : LOC.decodeVideoProperties(object.properties).frameMarking;
  return isVideoKeyFrameObject(object.objectId, marking);
}

/**
 * REQUEST_UPDATE / SUBSCRIBE に載せる NEW_GROUP_REQUEST の値を解決する
 *
 * draft-ietf-moq-transport-23 §9.19.19 (NEW GROUP REQUEST Parameter):
 * "It represents the largest Group ID in the Track known by the subscriber, plus 1.
 *  A value of 0 indicates that the subscriber has no Group information for the Track."
 *
 * 購読者が知る最大 Group ID は、購読で受信した Object の最大 Location
 * (`Subscriber.largestReceivedLocation`、§3.1.4) と LARGEST_OBJECT で報告された
 * 最大 Location (`Subscriber.largestLocation`、§9.19.17) の大きい方である。片方だけを
 * 使うと値を小さく見積もる。値が Largest Group 以下になると relay は上流へ送らず
 * (§9.19.19 Relay Handling)、Original Publisher も新しい Group を始めないため
 * (§9.19.19)、古い snapshot から値を作ると要求が届かない。
 *
 * テストと moqt-devtools から参照するための export であり、パッケージ公開 API
 * (`src/index.ts`) には含めない (公開 API の判断は別途行う)。
 *
 * @param received 購読で受信した最大 Location (1 件も受け取っていなければ null)
 * @param reported LARGEST_OBJECT で報告された最大 Location (未受信なら null)
 * @returns 送る値 (どちらも無ければ 0)
 */
export function resolveNewGroupRequestValue(
  received: Location | null,
  reported: Location | null,
): bigint {
  // 大きい方を採る (§8.2 の Location 順序)。どちらも無ければ null のまま
  const largest =
    received === null || (reported !== null && compareLocations(reported, received) > 0)
      ? reported
      : received;
  return largest === null ? 0n : largest.group + 1n;
}

/**
 * PUBLISH_DONE の終了理由から、購読の失敗として通知すべき Error を作る
 *
 * draft-ietf-moq-transport-23 §9.9 (PUBLISH_DONE): 購読は PUBLISH_DONE で終わり、終了の理由は
 * §12.4 の Status Code が表す。購読の終了は `SubscribeCallbacks.end` が受け取るため、高レベル
 * API はエラーを示す Status Code のときだけ失敗として扱う。正常終了 (TRACK_ENDED 等) では
 * null を返す。根拠の仕様はドラフトであり将来変更される可能性がある。
 *
 * @param publishDone 終了通知が運んだ Status Code と Reason Phrase
 * @returns エラーを示す Status Code ならその理由を載せた Error、そうでなければ null
 *
 * テストと moqt-devtools から参照するための export であり、パッケージ公開 API
 * (`src/index.ts`) には含めない。
 */
export function resolvePublishDoneError(publishDone: PublishDoneInfo): Error | null {
  if (!isPublishDoneErrorStatus(publishDone.statusCode)) {
    return null;
  }
  const reason = publishDone.reasonPhrase ? `: ${publishDone.reasonPhrase}` : "";
  return new Error(`PUBLISH_DONE with status 0x${publishDone.statusCode.toString(16)}${reason}`);
}

/**
 * full カタログ更新で同じ Full Track Name の isLive が false から true に戻ることを拒否する
 *
 * draft-ietf-moq-msf-02 §5.2.8: A True value MUST NOT follow a False value in a
 * catalog update. draft-ietf-moq-cmsf-02 §2 により、CMSF のカタログにもこの制約が
 * 適用される。仕様の節番号と要件は将来の版で変わり得る。
 * 受信時の拒否方法自体を仕様の MUST とはしない。直前のカタログの tracks / publishTracks
 * と今回の tracks / publishTracks だけを比較し、より前のカタログの履歴はさかのぼらない。
 * namespace の継承 (§5.2.2) を反映した Full Track Name で比較し、初回受信、
 * 直前に同じ Full Track Name がない場合、異なる namespace の同名トラックは拒否しない。
 *
 * @param current - 直前のカタログ。未受信なら null
 * @param next - 今回の full カタログ
 * @param catalogNamespace - track が namespace を省略したときに継承する catalog の namespace
 * @throws Error 同じ Full Track Name が false から true に変化するとき
 */
function assertFullCatalogLiveTransitionAllowed(
  current: MediaSubscriberCatalog | null,
  next: MediaSubscriberCatalog,
  catalogNamespace: string | undefined,
): void {
  if (current === null) return;
  const nonLiveFullTrackNames = new Set<FullTrackNameKey>();
  const keyOf = (track: {
    readonly name: string;
    readonly namespace?: string;
  }): FullTrackNameKey => {
    const namespace = track.namespace ?? catalogNamespace;
    return fullTrackNameKey(namespace === undefined ? [] : namespace.split("/"), track.name);
  };
  for (const track of current.tracks) {
    if (!track.isLive) nonLiveFullTrackNames.add(keyOf(track));
  }
  for (const track of current.publishTracks ?? []) {
    if (!track.isLive) nonLiveFullTrackNames.add(keyOf(track));
  }
  const checkTransition = (track: {
    readonly name: string;
    readonly namespace?: string;
    readonly isLive: boolean;
  }): void => {
    if (!track.isLive) return;
    if (nonLiveFullTrackNames.has(keyOf(track))) {
      throw new Error(
        `invalid catalog: track '${track.name}' must not change isLive from false to true per §5.2.8`,
      );
    }
  };
  for (const track of next.tracks) checkTransition(track);
  for (const track of next.publishTracks ?? []) checkTransition(track);
}

/**
 * Catalog Object の payload を純関数で適用する
 *
 * `handleCatalogObject` から切り出した配線用ヘルパー。
 * CatalogDelta の判別は `"deltaUpdate" in message` とする（decode 後の内部マーカーは
 * 常に `deltaUpdate: true`。wire の boolean 形式ではない。draft-ietf-moq-msf-02 §5.1.6）。
 * delta 適用規則（§5.3）は `applyCatalogDelta` に委譲する。
 *
 * `options.catalogNamespace` は、track が namespace を宣言しない場合に継承する
 * catalog track の namespace である (§5.2.2)。継承後の値は、重複の検出 (§5.2.3) と
 * remove / clone の対象の解決に使われる。省略すると継承を解決しない
 * (`applyCatalogDelta` の未指定挙動)。
 *
 * full catalog は CMSF の目印があれば decodeCmsfCatalog で読み、そうでなければ MSF として読む。
 * CMSF の delta update と CMSF catalog の変数置換は現在扱わない。CMSF の delta は明示的な
 * エラーにし、CMSF catalog に variables が渡された場合も静かに未置換のまま扱わずエラーにする。
 * full 更新 (MSF / CMSF の両方) では、直前と今回の tracks / publishTracks を名前空間の
 * 継承を反映した Full Track Name で比較し、同じトラックの isLive が false から true に
 * 戻る更新を拒否する (§5.2.8。仕様の節番号と要件は将来の版で変わり得る)。
 * 拒否時は current を維持する。
 *
 * @param current 現在の catalog (未受信なら null)。変数指定時は同じ変数で置換済みの値を渡す
 * @param payload Catalog Object の payload
 * @param options delta の適用に使う catalog namespace と、照合・値に適用する変数
 */
export function processCatalogPayload(
  current: MediaSubscriberCatalog | null,
  payload: Uint8Array,
  options?: {
    catalogNamespace?: string;
    variables?: Readonly<Record<string, string>>;
  },
): ProcessCatalogPayloadResult {
  try {
    // CMSF の delta update は未対応である。MSF の delta decoder へ渡す前に CMSF の目印を
    // 判定し、packaging の検証エラーではなく未対応の delta として明示的に拒否する
    if (isCmsfCatalogDeltaPayload(payload)) {
      return {
        kind: "error",
        catalog: current,
        error: new Error(
          "invalid CMSF catalog delta: delta updates for CMSF catalogs are not supported",
        ),
      };
    }
    // CMSF の目印がある full catalog は CMSF として検証する。MSF catalog や delta update は
    // undefined が返るため、既存の MSF decoder の経路へ進む
    const cmsfCatalog = decodeCmsfCatalogIfPresent(payload);
    if (cmsfCatalog !== undefined) {
      if (options?.variables !== undefined) {
        throw new Error(
          "invalid CMSF catalog: catalogVariables is not supported for CMSF catalogs",
        );
      }
      assertTrackNameUnique(
        cmsfCatalog.tracks,
        cmsfCatalog.publishTracks,
        options?.catalogNamespace,
      );
      // MSF draft-02 §5.1.3: 独立カタログで更新しても配信完了の宣言は取り消せない。
      // 仕様の節番号と要件は将来の版で変わり得る。
      if (current?.isComplete === true && cmsfCatalog.isComplete !== true) {
        throw new Error("invalid catalog: isComplete must be retained once declared per §5.1.3");
      }
      assertFullCatalogLiveTransitionAllowed(current, cmsfCatalog, options?.catalogNamespace);
      return { kind: "full", catalog: cmsfCatalog };
    }
    const message = decodeCatalogMessage(payload);
    if ("deltaUpdate" in message) {
      if (current === null) {
        return { kind: "ignored", catalog: null };
      }
      if (isCmsfCatalog(current)) {
        return {
          kind: "error",
          catalog: current,
          error: new Error(
            "invalid CMSF catalog delta: delta updates for CMSF catalogs are not supported",
          ),
        };
      }
      // §5.3 / §5.4: delta の照合 (remove の対象、update / clone の親) と追加・変更する値に
      // 変数を反映してから適用する。合成後のカタログ全体は下で再検証する
      const delta =
        options?.variables === undefined
          ? message
          : resolveCatalogDeltaVariables(message, options.variables);
      const catalog = applyCatalogDelta(current, delta, options);
      // §5.4: delta の適用結果にも変数置換を適用する
      if (options?.variables === undefined) {
        return { kind: "delta", catalog };
      }
      const resolvedCatalog = resolveCatalogVariables(catalog, options.variables);
      // §5.2.3 / §13.5: 置換後のカタログで、catalog namespace を継承した後の
      // Full Track Name も一意であることを確かめる。current は置換済みである前提だが、
      // 直接呼び出しで未置換の値が渡された場合の防御としても最終検査を行う
      assertTrackNameUnique(
        resolvedCatalog.tracks,
        resolvedCatalog.publishTracks,
        options.catalogNamespace,
      );
      return { kind: "delta", catalog: resolvedCatalog };
    }
    // §5.2.3: full catalog でも、namespace を継承した後の Full Track Name が一意でなければ
    // invalid。decode は購読先の namespace を知らないため、ここで検証する
    // §5.4 / §11.5.2: 変数置換は catalog を適用する前に行い、置換後の値を検証する
    const catalog =
      options?.variables === undefined
        ? message
        : resolveCatalogVariables(message, options.variables);
    assertTrackNameUnique(catalog.tracks, catalog.publishTracks, options?.catalogNamespace);
    // MSF draft-02 §5.1.3: 独立カタログで更新しても配信完了の宣言は取り消せない。
    // 仕様の節番号と要件は将来の版で変わり得る。
    if (current?.isComplete === true && catalog.isComplete !== true) {
      throw new Error("invalid catalog: isComplete must be retained once declared per §5.1.3");
    }
    assertFullCatalogLiveTransitionAllowed(current, catalog, options?.catalogNamespace);
    return { kind: "full", catalog };
  } catch (cause) {
    return {
      kind: "error",
      catalog: current,
      error: cause instanceof Error ? cause : new Error(String(cause)),
    };
  }
}

/**
 * WebCodecs 形式の codec 文字列から VideoCodecType に変換する
 */
function parseVideoCodec(codec: string): VideoCodecType {
  if (codec.startsWith("vp8")) {
    return "vp8";
  }
  if (codec.startsWith("vp09") || codec.startsWith("vp9")) {
    return "vp9";
  }
  if (codec.startsWith("avc1") || codec.startsWith("avc3")) {
    return "h264";
  }
  if (codec.startsWith("hvc1") || codec.startsWith("hev1")) {
    return "h265";
  }
  if (codec.startsWith("av01")) {
    return "av1";
  }
  throw new Error(`unsupported video codec: ${codec}`);
}

/**
 * 時刻解決に必要な LOC の部分構造
 *
 * 音声・映像の両プロパティに存在する timestamp / timescale のみを抜き出す。
 * ドメイン固有型 (Video / Audio) の混用を避けるための音声・映像共通の型である。
 */
interface TimestampSource {
  // 受け取る AudioProperties / VideoProperties は「値が無い場合は明示的に undefined」を
  // 取る型のため、`| undefined` を付けて受け側でも同じ表現を許容する
  timestamp?: bigint | undefined;
  timescale?: bigint | undefined;
}

/**
 * 解決済み LOC からデコーダ渡しの時刻 (マイクロ秒数値) を求める
 *
 * TIMESCALE 不在時はそのまま、有る時はマイクロ秒換算して渡す
 * (draft-ietf-moq-loc-05 §2.3.1.1 / §2.3.1.2)。
 * 音声・映像ハンドラで共有する。
 * TIMESTAMP 欠損時はデコーダ API が number 必須のため 0 を返す (従来通り)。
 */
function decoderTimestampOf(resolved: TimestampSource): number {
  if (resolved.timestamp === undefined) {
    return 0;
  }
  return Number(LOC.toDecoderMicroseconds(resolved.timestamp, resolved.timescale));
}

/**
 * catalog 購読フェーズの状態の getter / setter の定義
 *
 * `PropertyDescriptor` のままだと値の型が `any` になり、型の異なるフィールド間の
 * 取り違えをコンパイラが検出できない。状態のキーと値の型を結び付ける。同じ型の
 * フィールドどうしの取り違え (audioTrackInfo と videoTrackInfo など) は防げない。
 */
type CatalogStateDescriptors = {
  readonly [K in keyof CatalogSubscriptionState]: {
    readonly get: () => CatalogSubscriptionState[K];
    readonly set: (value: CatalogSubscriptionState[K]) => void;
  };
};

/**
 * MediaSubscriber の実装クラス
 *
 * 単体テストから復号ハンドラを駆動するため export する
 * (パッケージ公開 API には含めない)。
 */
export class MediaSubscriberImpl implements MediaSubscriber {
  private currentState: MediaSubscriberState = "created";
  // 閉状態か。close() の同期部分で立てる。解放 (disposeAllResources) と終端遷移は await を
  // 挟むため、state の "closed" では解放の await 中を判定できない。その間に完了する再構成の
  // 結果と、その間に届く Object を捨てる判定にこのフラグを使う。
  // 解放が失敗して終端 ("closed") へ進まなかった場合は state が "created" / "stopped" の
  // まま残り start() で作り直せるため、start() の入口で戻す
  private closed = false;
  /**
   * 停止の要求を受けて、新しい音声 Object を受け付けない状態
   *
   * 停止の解放は await を挟むため、その間に届く Object を復号前の段や復号へ渡すと、
   * drain が終わった後に予約が増える。停止の入口で立て、届いた Object は捨てる
   * (`close()` の `closed` とは別であり、解放の途中でも flush した Object は復号する)
   */
  private audioReceiveStopped = false;
  /**
   * 復号前の段の flush を終え、音声の復号を止めた状態
   *
   * drain の間は flush した Object を復号する必要があるため、`closed` ではなくこの
   * フラグで復号の可否を決める。drain が終わった時点で立てる
   */
  private audioDecodeStopped = false;
  private readonly audioDrain = new AudioDrainFlush();
  /** 進行中の解放の数 (最後に終わった解放だけが停止のフラグを戻す) */
  private activeDisposals = 0;
  /** flush の間に復号へ渡した音の通し番号を記録しているか */
  private capturingAudioDrainFlush = false;
  /**
   * 次の解放で drain を待つ上限 (ミリ秒)。null なら drain しない
   *
   * stop は通常の上限、close とピア起点の close は短い上限を使う。start 失敗の巻き戻しは
   * 再生していないため drain しない (`disposeAllResources` が先頭で読んで null に戻す)
   */
  private pendingDrainMaxMs: number | null = null;
  // 進行中の close() の解放と終端遷移。同時に呼ばれた close() はこれを共有し、解放と
  // 終端通知を 1 回に保つ。解放は await を挟むため、state だけを見た単発性の判定では
  // 2 回目の close() が早期 return を通過してしまう
  private closing: Promise<void> | null = null;
  // 進行中の解放 (disposeAllResources)。利用者起点 (stop / close) とピア起点
  // (handleSessionClose) で共有し、相乗りした呼び出しにも解放の成否を伝える。解放は
  // 破棄の前に参照を切り離すため、相乗りした側が自分で解放をやり直すと「破棄するものが
  // 無い成功」になり、進行中の失敗を検知できない
  private disposalInFlight: Promise<void> | null = null;
  private readonly url: string;
  private readonly options: MediaSubscriberOptions;
  private readonly callbacks: MediaSubscriberCallbacks;
  // 保留キューの上限。options.pendingObjectQueue の未指定フィールドは既定値で補完する
  private readonly pendingObjectQueueOptions: PendingObjectQueueOptions;
  private readonly boundedVideoQueueOptions: PendingObjectQueueOptions;

  // 接続関連
  private session: Session | null = null;
  /**
   * 直前に onGoaway へ渡した新しい Session URI
   *
   * 同じ GOAWAY が Session の制御ストリームとリクエストストリームの両方で
   * 届くと 2 回呼ばれ得るため、直前と同じ URI の連続通知を抑止する。
   */
  private lastGoawayUri: string | null = null;
  private catalogSubscriber: Subscriber | null = null;
  // catalog Object の展開と適用を直列化する (§12.1 の展開が非同期のため)
  private catalogObjectChain: Promise<void> = Promise.resolve();
  /**
   * 音声と映像のトラック購読
   *
   * SUBSCRIBE の発行、購読ハンドルの保持、解除の順序を共有実装にまとめたもの。
   * catalog の購読は `CatalogSubscription` が持つため、ここには含めない。
   */
  private readonly trackSubscriptions = new TrackSubscriptions();
  /**
   * relay の cache から追いつく途中の音声 Object を選別する境界
   *
   * SUBSCRIBE_OK の LARGEST_OBJECT 以前の音声 Object は購読より前に publish された分であり、
   * 復号へ渡さない。devtools の購読側と同じ判定を使う (src/catchUpGate.ts)
   */
  private readonly audioCatchUpGate = new CatchUpGate();
  private readonly videoCatchUpGate = new CatchUpGate();
  private videoInitialFill: VideoInitialFill | null = null;
  private videoInitialFillTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly republishRoutes = new Map<
    "audio" | "video",
    {
      key: string;
      handoff: PublishedTrackHandoff;
    }
  >();
  private readonly republishSubscriptions = new Map<string, TracksSubscription | null>();
  // session close 通知と Session のエラーの世代番号。解放 (disposeAllResources) のたびに進む
  // (捕捉値と一致しない通知は現在の世代の session ではないため捨てる)
  private sessionGeneration = 0;
  // 利用者起点の解放 (stop / close) の回数。ピア起点の close の解放 (handleSessionClose) が
  // 進行中に利用者が stop / close を呼んだかを、解放の前後で比較して判定する
  // (解放中は state が "active" のままであるため、state では判定できない)
  private userDisposalCount = 0;

  // Catalog
  private receivedCatalog: MediaSubscriberCatalog | null = null;
  private catalogResolve: ((catalog: MediaSubscriberCatalog) => void) | null = null;
  // Catalog 受信待ちの reject。解放時の打ち切りは abortReceive が行う
  private catalogReject: ((error: Error) => void) | null = null;
  // Catalog 受信待ちを await しているか。解放で打ち切るのは await が付いた
  // 待ちだけであり (await が付く前の reject には受け手が無い)、その判定に使う
  private catalogWaiting = false;
  // fill の完了を待って購読の catalog オブジェクトをバッファしているかとそのバッファ
  private catalogFillInProgress = false;
  private pendingCatalogObjects: MoqtObject[] = [];
  // Catalog 受信タイムアウトのタイマー (解除用に保持する)
  private catalogTimer: ReturnType<typeof setTimeout> | null = null;
  // Catalog 受信失敗済みか。失敗後の遅延オブジェクトを無害化するためのガード
  private catalogReceiveFailed = false;

  // Catalog から取得したトラック情報
  private audioTrackInfo: MediaSubscriberTrack | null = null;
  private videoTrackInfo: MediaSubscriberTrack | null = null;

  // Catalog 購読フェーズの処理。状態は上のフィールドが持ち、ここは処理だけを持つ
  private readonly catalogSubscription: CatalogSubscription;

  // MediaStream 関連
  private outputStream: MediaStream | null = null;
  /**
   * 音声の出力 (`AudioContext` と出力先)
   *
   * 入口 (MediaPlayout) へ渡す組と同じものを 1 つにまとめて持つ。2 つのフィールドに
   * 分けると、入口への setAudioOutput と解除の対応が崩れやすいため、作成と破棄を
   * この組の単位で行う。SDK が生成した出力だけを disposeAllResources が閉じる。
   * 直接出力の Context と出力ノードの所有権は利用者に残る。
   */
  private audioOutput:
    | { context: AudioContext; destination: MediaStreamAudioDestinationNode; owned: true }
    | { context: AudioContext; destination: AudioNode; owned: false }
    | null = null;
  /**
   * 復号済みの音声と映像の再生の入口 (src/playout/mediaPlayout.ts)
   *
   * 時間軸 (jitter buffer)・音声の再生の組み立て・映像の表示の組み立て・復号へ渡した入力の
   * 対応表を 1 つにまとめて持つ。再生の組み立ての状態はこの中だけに置き、購読のやり直しや
   * 停止ではこの入口の `resetPlayout` / `resetAudioPlayback` / `clearAll` と
   * `setAudioOutput(null)` を呼ぶ。
   *
   * 音声は購読していないときも構成する (従来も音声の再生の組み立ては常に作り、統計だけを
   * 購読の設定で出し分けていた)。音声の再生の計器は構築時に作ってこの入口へ渡し、この入口を
   * 購読のやり直しで作り直さないため、購読をやり直しても引き継がれる。映像は購読する設定の
   * ときだけ構成する (映像を表示しない購読には表示する先が無い)。音声を揃える相手がいるかは、
   * catalog で映像トラックを解決できたか (`hasCounterpart`) で決める。
   *
   * 復号前の遅延の段の設定 (`preDecodeDelayMs`) を意図した遅延として渡すため、フィールドの
   * 初期化子ではなくコンストラクタで作る。
   */
  private readonly playout: MediaPlayout;
  // 音声と映像の両方で壁時計の TIMESTAMP を観測したか (同期の推定を出せるか)
  private audioWallClockSeen = false;
  private videoWallClockSeen = false;

  // ビデオ出力用
  private videoOutputTrack: MediaStreamTrack | null = null;
  private videoWriter: WritableStreamDefaultWriter<VideoFrame> | null = null;

  // デコーダー
  private audioDecoder: AudioDecoderWrapper | null = null;
  private audioDecodeOrder: AudioDecodeOrder<PendingAudioObject> | null = null;
  /** 受信した符号化音声を再生時刻まで保持し、必要なときに復号へ渡す jitter buffer */
  private audioJitterBuffer: AudioJitterBuffer<BufferedAudioObject> | null = null;
  private videoDecoder: VideoDecoderWrapper | null = null;
  // LOCMAF track の再生アダプター。LOC の track では null
  private audioLocmaf: LocmafTrackPlayback | null = null;
  private videoLocmaf: LocmafTrackPlayback | null = null;
  // LOCMAF の音声と映像で共有するメディア時刻から壁時計への変換
  private readonly locmafTimeline = new LocmafWallClockMapper();
  // LOCMAF の復号は CENC の復号 (WebCrypto) を待つため非同期になる。音声と映像で
  // 別々のチェーンにして、届いた順序のまま復号器へ渡す
  private locmafAudioDecodeChain: Promise<void> = Promise.resolve();
  private locmafVideoDecodeChain: Promise<void> = Promise.resolve();

  // デコーダー設定状態
  private audioDecoderConfigured = false;
  /** 復号器の入力契約で LOC の追加設定を受け取るか。未構成の間は未確定。 */
  private audioDescriptionRequired: boolean | null = null;
  /** 直近の音声 Object の識別子 (古い方から捨てる) */
  private readonly recentAudioObjects = new RecentObjectLocations();
  private videoDecoderConfigured = false;
  // 復旧と再構成が交錯しても、古い完了で入力を再開しない。
  private videoDecoderGeneration = 0;
  private videoDecoderReconfiguring = false;
  // Object の設定で再構成を始めた場合だけ、期限を迎えた後続を保留する。
  private videoConfigObject: MoqtObject | null = null;
  private failedVideoConfig: {
    codec: string;
    width: number;
    height: number;
    description: Uint8Array | undefined;
  } | null = null;
  // 直前に VideoDecoder へ渡した description。
  // draft-ietf-moq-loc-05 §2.3.2.1: config が変化したらデコーダを再構成する。
  private lastAppliedVideoConfig: Uint8Array | null = null;
  // 直前に AudioDecoder へ渡した description (AAC の AudioSpecificConfig)。
  // draft-ietf-moq-loc-05 §2.3.3.1: config が変化したらデコーダを再構成する。
  private lastAppliedAudioConfig: Uint8Array | null = null;
  private readonly audioConfigLocation = new AudioConfigLocation();
  private audioConfigChange: symbol | null = null;
  // 音声の復号器のエラー後の復帰 (作り直しの世代・再試行・打ち切り)
  private readonly audioDecoderRecovery = new AudioDecoderRecovery();
  // 進行中の復号器の作り直し。追いつきと復帰で共有し、非同期の reset を重ねない
  private audioDecoderReset: Promise<void> | null = null;

  // draft-ietf-moq-loc-05 Table 1: VIDEO_CONFIG / AUDIO_CONFIG は Track Property でも届く。
  // これを初期 configure に反映するまでの間、届いた Object を到着順に保留する (保留中は
  // true)。上限の判定と破棄は holdPendingObject、通常の解放は releasePendingAudioObjects /
  // releasePendingVideoObjects、close などの経路での破棄は disposeAllResources が行う
  private audioInitialConfigPending = false;
  private videoInitialConfigPending = false;
  private pendingAudioObjects: PendingAudioObject[] = [];
  private pendingVideoObjects: MoqtObject[] = [];
  // 保留キューの計数 (payload と properties の合計バイト数と、上限超過の通知済みフラグ)
  private readonly pendingAudioQueueState: PendingObjectQueueState = {
    bytes: 0,
    overflowNotified: false,
  };
  private readonly pendingVideoQueueState: PendingObjectQueueState = {
    bytes: 0,
    overflowNotified: false,
  };

  // 復号前の追加遅延 (ミリ秒)。0 のときは段を作らず、既存の経路をそのまま通す
  private readonly preDecodeDelayMs: number;
  // SUBSCRIBE に載せる RENDEZVOUS_TIMEOUT (ミリ秒)。未指定は undefined
  private readonly rendezvousTimeout: bigint | undefined;
  // 復号前の Object を時間で保持する段 (音声と映像で別々)。0 のときは null
  private readonly audioPreDecodeStage: PreDecodeDelayStage<PendingAudioObject> | null;
  private readonly videoPreDecodeStage: PreDecodeDelayStage<MoqtObject> | null;
  // 音声と映像の段の短縮量を揃える同期器
  private readonly preDecodeDelayShortenSynchronizer = new PreDecodeDelayShortenSynchronizer();

  // 統計情報 (受信の分。音声の再生の分は getStats のたびに再生の入口 (MediaPlayout) から
  // 読み、映像の再生の累積値は購読自身が持つ)
  private audioStats: Pick<
    AudioReceiverStats,
    | "framesReceived"
    | "subgroupFramesReceived"
    | "datagramFramesReceived"
    | "bytesReceived"
    | "catchUpObjectsSkipped"
    | "lateAudioObjectsDropped"
  > = {
    framesReceived: 0,
    subgroupFramesReceived: 0,
    datagramFramesReceived: 0,
    bytesReceived: 0,
    catchUpObjectsSkipped: 0,
    lateAudioObjectsDropped: 0,
  };
  private videoStats: VideoReceiverCounters = {
    framesReceived: 0,
    keyFramesReceived: 0,
    bytesReceived: 0,
    staleFramesDropped: 0,
    missingReferenceFramesDropped: 0,
  };
  // 映像の再生の累積値。高レベル購読が 1 つ持ち、購読をやり直しても消えない
  private readonly videoPlayoutTimingStats = new VideoPlayoutTimingStats();
  // 映像 Object を受信した時刻。順序待ち・初期 configure・復号前の遅延の段で保持されても
  // 同じ Object の実体を辿れるよう、受信の入口で記録して復号へ渡すときに取り出す
  private readonly videoArrivalMs = new WeakMap<MoqtObject, number>();
  // 映像 Object を復号してよいかを Group の順序と欠落から決める。decoder を構成し直した
  // ときと decoder のエラー後は、位置を保持してキーフレーム待ちへ戻す
  private readonly videoDecodeOrder = new VideoDecodeOrder();
  // 前の Group の Subgroup の stream が開いている間、次の Group の映像 Object を保留する
  // (groupSwitchGate.ts)。Object は Group ごとに別の stream で届き、前の Group の末尾が
  // 次の Group の先頭より後に届くと、videoDecodeOrder が古い Group として捨てるため
  private readonly videoGroupGate = new GroupSwitchGate<ReceivedVideoObject>();
  // 配送方式ごとに使う一方の順序待ちを発火させるタイマー。
  private videoGroupGateTimer: ReturnType<typeof setTimeout> | null = null;
  // 同じ購読で受信した映像 Object の最大位置。track 切替の切替点計算に使う (§6.3.2)
  private lastVideoLocation: { groupId: bigint; objectId: bigint } | null = null;
  // 切替中は旧 SUBSCRIBE がまだ生きている。順序器へ入れる購読を 1 つに限定する。
  private pendingVideoSource: PendingVideoSource | null = null;
  private activeVideoSource: symbol | null = null;
  // draft-02 §4.1.1: streamMapping=object のときだけ Group 内の Object を Object ID 順に
  // 並べ直す。group モード (既定) では null のまま並べ替えを挟まない
  private videoObjectOrderer: GroupObjectOrderer | null = null;

  constructor(
    url: string,
    options: MediaSubscriberOptions,
    callbacks: MediaSubscriberCallbacks = {},
  ) {
    this.url = url;
    this.options = options;
    this.callbacks = callbacks;
    this.pendingObjectQueueOptions = {
      ...DEFAULT_PENDING_OBJECT_QUEUE_OPTIONS,
      ...options.pendingObjectQueue,
    };
    this.boundedVideoQueueOptions = {
      maxObjects: boundedVideoQueueLimit(
        this.pendingObjectQueueOptions.maxObjects,
        DEFAULT_PENDING_OBJECT_QUEUE_OPTIONS.maxObjects,
      ),
      maxBytes: boundedVideoQueueLimit(
        this.pendingObjectQueueOptions.maxBytes,
        DEFAULT_PENDING_OBJECT_QUEUE_OPTIONS.maxBytes,
      ),
    };
    this.preDecodeDelayMs = resolvePreDecodeDelayMs(options.preDecodeDelayMs);
    this.rendezvousTimeout = resolveRendezvousTimeout(options.rendezvousTimeout);
    this.audioPreDecodeStage = this.createAudioPreDecodeStage();
    this.videoPreDecodeStage = this.createVideoPreDecodeStage();
    // catalog 購読フェーズの状態は単体テストが制御口として直接読み書きするため、この
    // クラスがフィールドとして持つ。フェーズの処理 (CatalogSubscription) へは、この
    // クラスのフィールドを読み書きする getter / setter の束として渡す。マップ型で
    // 型付けし、状態を増やしたときの定義漏れと値の取り違えを型で拘束する
    const catalogStateDescriptors: CatalogStateDescriptors = {
      catalogSubscriber: {
        get: () => this.catalogSubscriber,
        set: (value) => {
          this.catalogSubscriber = value;
        },
      },
      receivedCatalog: {
        get: () => this.receivedCatalog,
        set: (value) => {
          this.receivedCatalog = value;
        },
      },
      catalogResolve: {
        get: () => this.catalogResolve,
        set: (value) => {
          this.catalogResolve = value;
        },
      },
      catalogReject: {
        get: () => this.catalogReject,
        set: (value) => {
          this.catalogReject = value;
        },
      },
      catalogWaiting: {
        get: () => this.catalogWaiting,
        set: (value) => {
          this.catalogWaiting = value;
        },
      },
      catalogFillInProgress: {
        get: () => this.catalogFillInProgress,
        set: (value) => {
          this.catalogFillInProgress = value;
        },
      },
      pendingCatalogObjects: {
        get: () => this.pendingCatalogObjects,
        set: (value) => {
          this.pendingCatalogObjects = value;
        },
      },
      catalogTimer: {
        get: () => this.catalogTimer,
        set: (value) => {
          this.catalogTimer = value;
        },
      },
      catalogReceiveFailed: {
        get: () => this.catalogReceiveFailed,
        set: (value) => {
          this.catalogReceiveFailed = value;
        },
      },
      audioTrackInfo: {
        get: () => this.audioTrackInfo,
        set: (value) => {
          this.audioTrackInfo = value;
        },
      },
      videoTrackInfo: {
        get: () => this.videoTrackInfo,
        set: (value) => {
          this.videoTrackInfo = value;
        },
      },
    };
    const catalogState = Object.defineProperties(
      {},
      catalogStateDescriptors,
    ) as CatalogSubscriptionState;
    this.playout = createMediaPlayout({
      // 音声は購読していないときも構成する。AudioContext と出力は createOutputStream が
      // 作ったときに setAudioOutput で付ける (構成する理由と計器の引き継ぎは playout
      // フィールドの JSDoc を参照)
      audio: {
        ...(this.options.audio?.minDelayMs === undefined
          ? {}
          : { minDelayMs: this.options.audio.minDelayMs }),
        timing: new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, performance.timeOrigin),
        // 揃える相手は catalog で映像トラックを解決できたかで決める (playout フィールドの
        // JSDoc を参照)
        hasCounterpart: () => this.videoTrackInfo !== null,
      },
      // 映像は購読する設定のときだけ構成する (playout フィールドの JSDoc を参照)
      video: this.options.video
        ? {
            // 既定の MediaStream には、音声や映像を消費する下流の待ちがあるため適用しない。
            syncToAudioOutput:
              this.options.video.syncToAudioOutput === true &&
              this.options.audio?.output !== undefined &&
              this.options.video.output !== undefined,
            output: this.createVideoPlayoutOutput(),
            timing: this.createVideoPlayoutTiming(),
            ...(this.options.video.initialFill
              ? {
                  admit: (input) => this.videoCatchUpGate.evaluate(input?.location ?? null),
                }
              : {}),
          }
        : null,
      // 復号の出力で入力が引けなかった音に使う、復号前の遅延の設定値。記録から引けた音は、
      // 復号へ渡すまで実際に保持した時間を使う
      intentionalDelayMs: this.preDecodeDelayMs,
    });
    this.audioJitterBuffer = new AudioJitterBuffer<BufferedAudioObject>({
      targetPerformanceMs: (timestampMicros) =>
        this.playout.audioPresentationPerformanceMs(timestampMicros),
      decode: (packet) => this.decodeJitterBufferedAudio(packet),
    });
    // catalog 購読フェーズへ、購読と解決に必要なものだけを明示的に渡す
    this.catalogSubscription = new CatalogSubscription({
      state: catalogState,
      options: this.options,
      rendezvousTimeout: this.rendezvousTimeout,
      session: () => this.session,
      reportError: (error) => this.callbacks.onError?.(error),
      reportGoaway: (newSessionUri) => this.notifyGoaway(newSessionUri),
      handlePublishDone: (publishDone) => this.handlePublishDone(publishDone),
      resolvePublishDoneError: (publishDone) => resolvePublishDoneError(publishDone),
      assertStartNotDisposed: (startGeneration) => this.assertStartNotDisposed(startGeneration),
      applyTargetLatencyMs: (latencyMs) => this.playout.setTargetLatencyMs(latencyMs),
      // 圧縮 payload の展開は非同期のため、完了を待てるよう Promise を返す
      applyObject: (obj) => this.handleCatalogObject(obj),
    });
  }

  /**
   * 音声の復号前の段を作る
   *
   * 期限が来た Object を復号へ渡す。購読が閉じたあとは復号しない。上限超過は購読期間
   * あたり 1 回だけ onError へ通知する。
   *
   * @returns 遅延 0 のときは null
   */
  private createAudioPreDecodeStage(): PreDecodeDelayStage<PendingAudioObject> | null {
    if (this.preDecodeDelayMs <= 0) {
      return null;
    }
    return new PreDecodeDelayStage<PendingAudioObject>({
      delayMs: this.preDecodeDelayMs,
      bytesOf: (item) => moqtObjectBufferedBytes(item.object),
      onDue: (items) => {
        for (const item of items) {
          // drain の終了後は復号しない。停止の drain 中は flush した Object を復号する
          if (this.audioDecodeStopped) {
            this.audioPreDecodeStage?.stop();
            return;
          }
          this.submitAudioObject(item);
        }
      },
      onOverflow: (overflow) => this.notifyPreDecodeOverflow("audio", overflow),
      onDelayShortenChanged: (reset) => this.synchronizePreDecodeDelayShorten(reset),
      onDueError: (error) => this.notifyPreDecodeDueError(error),
    });
  }

  /**
   * 映像の復号前の段を作る
   *
   * 期限が来た Object を復号へ渡す。購読が閉じたあとは復号しない。上限超過は購読期間
   * あたり 1 回だけ onError へ通知する。
   *
   * @returns 遅延 0 のときは null
   */
  private createVideoPreDecodeStage(): PreDecodeDelayStage<MoqtObject> | null {
    if (this.preDecodeDelayMs <= 0) {
      return null;
    }
    return new PreDecodeDelayStage<MoqtObject>({
      delayMs: this.preDecodeDelayMs,
      bytesOf: moqtObjectBufferedBytes,
      onDue: (objects) => this.decodeVideoBatch(objects, this.activeVideoSource),
      onOverflow: (overflow) => this.notifyPreDecodeOverflow("video", overflow),
      onDelayShortenChanged: (reset) => this.synchronizePreDecodeDelayShorten(reset),
      onDueError: (error) => this.notifyPreDecodeDueError(error),
    });
  }

  /** 音声と映像の段の短縮量を揃える */
  private synchronizePreDecodeDelayShorten(reset: boolean): void {
    this.preDecodeDelayShortenSynchronizer.synchronize(
      this.audioPreDecodeStage,
      this.videoPreDecodeStage,
      reset,
    );
  }

  /**
   * 復号前の段の上限超過を onError へ通知する
   *
   * 段が購読期間あたり 1 回に抑えるため、ここでは通知だけを行う。通知の失敗を伝える経路が
   * これ以上無いため、onError の throw は握り潰す。
   *
   * @param kind - どちらのメディアの段か
   * @param overflow - 上限超過の内容
   */
  private notifyPreDecodeOverflow(
    kind: "audio" | "video",
    overflow: {
      dropped: number;
      size: number;
      bufferedBytes: number;
      delayMs: number;
      effectiveDelayMs: number;
    },
  ): void {
    try {
      this.callbacks.onError?.(
        new Error(
          `${kind} pre-decode delay queue overflow: dropped=${overflow.dropped}, size=${overflow.size}, bufferedBytes=${overflow.bufferedBytes}, delayMs=${overflow.delayMs}, effectiveDelayMs=${overflow.effectiveDelayMs}`,
        ),
      );
    } catch {
      // 通知の失敗を伝える経路がこれ以上無い
    }
  }

  /**
   * 復号前の段の期限処理で起きた失敗を onError へ通知する
   *
   * @param error - 通知する失敗
   */
  private notifyPreDecodeDueError(error: unknown): void {
    try {
      this.callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
    } catch {
      // 通知の失敗を伝える経路がこれ以上無い
    }
  }

  get state(): MediaSubscriberState {
    return this.currentState;
  }

  get mediaStream(): MediaStream | null {
    return this.outputStream;
  }

  get catalog(): MediaSubscriberCatalog | null {
    return this.receivedCatalog;
  }

  /**
   * GOAWAY をアプリへ通知する
   *
   * draft-ietf-moq-transport-23 §9.2 (根拠の仕様はドラフトであり将来変更される
   * 可能性がある):
   * "The client MUST use this URI for the new session if provided. If the URI
   *  is zero bytes long, the current URI is reused instead."
   * ライブラリは自動で再接続しないため、URI をアプリへ渡して再接続を委ねる。
   * 同じ GOAWAY が Session の制御ストリームとリクエストストリームの両方で届くと
   * 2 回呼ばれ得るため、直前と同じ URI の連続通知は抑止する。
   * 通知の throw は呼び出し元 (低レベルの GOAWAY 通知) の経路へ伝えない。
   * 新しい Session URI が 0 バイトのときは空文字列が渡る。この場合、現在の URI を
   * 再利用する (§9.2)。空文字列を接続先に指定することはできない。
   *
   * @param newSessionUri - GOAWAY が示した新しい Session URI
   */
  private notifyGoaway(newSessionUri: string): void {
    if (this.lastGoawayUri === newSessionUri) {
      return;
    }
    this.lastGoawayUri = newSessionUri;
    try {
      this.callbacks.onGoaway?.(newSessionUri);
    } catch {
      // アプリの onGoaway の例外で後始末を止めない
    }
  }

  private setState(newState: MediaSubscriberState): void {
    this.currentState = newState;
    this.callbacks.onStateChange?.(newState);
  }

  /**
   * 終端 ("closed") へ遷移して onClose を通知する (解放の完了後に呼ぶ)
   *
   * 遷移と通知を対にして行う。setState は state を代入してから onStateChange を呼ぶため、
   * 利用者の onStateChange が throw しても state は "closed" になり、その場合も onClose を
   * 通知する (通知の回収経路が close() の早期 return だけであるため)。setState の失敗は
   * 呼び出し元へ伝播する。
   * すでに "closed" なら何もしない。終端の遷移と onClose は 1 回だけでなければならず、
   * 通常は呼び出し元 (close() と handleSessionClose) の単発性の判定で抑えられている。
   * この検査はそれらを通過した経路が将来増えたときの保険である。
   */
  private transitionToClosed(): void {
    if (this.currentState === "closed") {
      return;
    }
    try {
      this.setState("closed");
    } finally {
      this.callbacks.onClose?.();
    }
  }

  /**
   * 進行中の解放を共有して実行する
   *
   * stop / close / ピア起点の close 通知 (handleSessionClose) の解放を 1 つの Promise に
   * まとめる。解放は await を挟み、破棄の前に参照を切り離すため、相乗りした呼び出しが
   * 自分で解放をやり直すと「破棄するものが無い成功」に見え、進行中の解放が失敗しても
   * 検知できない。実行中の Promise を共有することで、相乗りした呼び出しにも成否 (throw) が
   * 伝わる。
   * 解放が終わったら参照を外し、次の呼び出しは新しい解放を始める (失敗した段階は
   * 切り離し済みであり、呼び直しが進めるのは残りの段階と終端遷移である)。
   *
   * @returns 進行中の解放、または新しく始めた解放の完了
   */
  private runDisposal(): Promise<void> {
    if (this.disposalInFlight === null) {
      // この解放で drain を待つ上限は、解放を始めた経路が決める
      const drainMaxMs = this.pendingDrainMaxMs;
      this.pendingDrainMaxMs = null;
      this.disposalInFlight = this.disposeAllResources(drainMaxMs).finally(() => {
        this.disposalInFlight = null;
      });
    }
    return this.disposalInFlight;
  }

  /**
   * 購読を開始する
   *
   * "created" と "stopped" から呼べる。停止で解放した資源は作り直し、session は
   * 閉じて再接続する (再利用しない)。
   * "subscribing" (開始の途中) の停止は拒否されるため、開始を取り消すには close() を使う
   * (停止と再開の契約は docs/HIGH_LEVEL_API.md の MediaSubscriber を参照)。
   * 解放 (close() とピア起点の close / 停止の解放) が進行している間は
   * cannot start while closing で拒否する (入口の拒否は onError を通知しない)。
   * 失敗時は確保済みを解放して遷移前の state に戻すため再試行できる。解放自体の失敗でも
   * 巻き戻しの onStateChange が throw しても、元の失敗を隠さず onError を通知して元の
   * エラーを throw する。実行中にピア起点の close または利用者の close() が重なった場合は
   * "closed" を優先するため start は失敗し、onError と onClose が続けて呼ばれ得る。
   * 巻き戻しは終端 ("closed") へ進んでいなければ遷移前の state に戻す (解放が先行した
   * 場合も同じ。ピア起点の close は解放のあとに "closed" にするため上書きされず、
   * 解放が途中で失敗した場合も "subscribing" のまま取り残さない)。解放が先行した場合は、
   * 接続で受け取った session を含めてそれ以上購読 / 通知 / リソース作成を進めずに失敗する。
   * 前の close() の解放が失敗して終端 ("closed") へ進まなかった場合は閉状態を戻し、
   * ここから作り直せる (state が "created" / "stopped" のままであるため)。
   * 並行呼び出しは未対応であり直列に呼ぶこと。
   */
  async start(): Promise<void> {
    // close() が解放と終端遷移を進めている間は終端へ動く途中であり、開始を重ねても
    // 途中で "closed" になる。state だけを見た判定では "active" のままなので、ここで拒否する
    if (this.closing !== null) {
      throw new Error("cannot start while closing");
    }
    // 解放 (ピア起点の close / stop) が進行中のときも同じである。解放が終端へ進む前に
    // start が完了すると、そのあと state が "closed" になり、開始した資源を解放する経路が
    // 残らない (close() は早期 return、start() / stop() は state で拒否される)
    if (this.disposalInFlight !== null) {
      throw new Error("cannot start while closing");
    }
    if (this.currentState !== "created" && this.currentState !== "stopped") {
      throw new Error(`cannot start in state: ${this.currentState}`);
    }

    // 前の close() が解放に失敗して終端 ("closed") へ進まなかった場合は、state が
    // "created" / "stopped" のまま残りここから作り直せる (解放の失敗時は state を変えず、
    // 呼び直しが残りの段階と終端遷移を進める契約である)。閉状態を残したまま作り直すと、
    // 以降の Object と再構成をすべて捨てて復号できない購読になるため、ここで戻す
    this.closed = false;
    // 前の停止で立てた drain 用のフラグも戻す (再開した購読では受信も復号も通常どおり行う)
    this.audioReceiveStopped = false;
    this.audioDecodeStopped = false;
    this.capturingAudioDrainFlush = false;
    this.audioDrain.reset();
    this.audioJitterBuffer?.clear();
    // 前の購読で打ち切った復帰の状態を持ち越さない
    this.audioDecoderRecovery.reset();
    this.audioDecoderReset = null;
    this.pendingDrainMaxMs = null;
    // 前の購読の LOCMAF 参照状態と復号チェーンを持ち越さない
    this.audioLocmaf = null;
    this.videoLocmaf = null;
    this.locmafAudioDecodeChain = Promise.resolve();
    this.locmafVideoDecodeChain = Promise.resolve();
    this.locmafTimeline.reset();

    // 失敗時に戻す遷移前の state
    const previousState = this.currentState;
    // 実行中に解放が先行したか (ピア起点の close / 利用者の stop / close) を判定するために
    // 捕捉する。各段階の await の直後の検査 (assertStartNotDisposed) がこの値を基準にする
    const startGeneration = this.sessionGeneration;
    this.setState("subscribing");

    try {
      // サーバーに接続
      await this.connectToServer(startGeneration);

      // Catalog を subscribe して受信を待つ
      await this.subscribeCatalog(startGeneration);

      // Catalog からトラック情報を取得
      this.extractTrackInfo();

      // 出力 MediaStream を作成
      try {
        await this.createOutputStream();
      } catch (error) {
        // 出力の準備中に解放が先行した場合は、初期化エラーとして通知しない。
        this.assertStartNotDisposed(startGeneration);
        throw error;
      }
      this.assertStartNotDisposed(startGeneration);

      // デコーダーを設定
      await this.setupDecoders(startGeneration);

      // メディアトラックを subscribe
      await this.subscribeMediaTracks(startGeneration);

      this.finishStart(startGeneration);
    } catch (error) {
      // 確保済みを巻き戻す。解放が先行していても、参照は既に切り離し済みでこの呼び出しは
      // no-op になり、進行中の解放があればそちらが引き続き後始末するため、無条件に呼ぶ。
      // 巻き戻し自体の失敗で元の失敗を隠さないよう握り潰す。
      try {
        await this.disposeAllResources();
      } catch {
        // 元のエラーを優先する
      }
      // 終端 ("closed") へ進んでいなければ遷移前の state に戻す。解放が先行した場合も
      // 同じで、"subscribing" のまま取り残すと start も stop も拒否されて close 以外の
      // 出口が無くなる。ピア起点の close はこのあと transitionToClosed で "closed" に
      // するため、戻した state は上書きされる (終端と onClose の単発性は崩れない)。
      // setState は state を代入してから onStateChange を呼ぶため、利用者の onStateChange が
      // throw しても state は遷移前に戻っている。通知の失敗で onError の通知と元のエラーの
      // throw を妨げないよう握り潰す
      if (this.state !== "closed") {
        try {
          this.setState(previousState);
        } catch {
          // 元のエラーを優先する (state は代入済みで遷移前に戻っている)
        }
      }
      this.callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  /**
   * 購読を停止する
   *
   * "active" からのみ呼べる。それ以外 ("stopped" での再 stop を含む) は
   * cannot stop in state で throw し、解放もしない。開始の途中 ("subscribing") も
   * 拒否されるため、開始を取り消すには close() を使う。
   * close と同じ解放を行い、"stopped" は再 start 可能な完全停止である。
   * session は閉じて再 start 時に再接続し、統計は引き継ぐ。`mediaStream` と
   * `catalog` は解放で無効になるため、再 start の後は新しい `mediaStream` を使う。
   * 解放が失敗した場合は state を変えず onClose も呼ばず、元のエラーを throw する
   * (破棄の前に参照を切り離しているため、失敗した段階はやり直されず、呼び直しが
   * 進めるのは残りの段階と終端遷移である)。
   * ピア起点の close の解放中に呼ばれた場合は進行中の解放を共有して完了を待ち、state を
   * "stopped" にする。あとから解放を終えたピア起点の経路は state も onClose も動かさない。
   * 解放が成功していれば、利用者の onStateChange が throw しても stop は失敗しない
   * (state は代入済みで "stopped" になっており、解放も完了しているため)。
   * ピア起点の close と違い onClose は通知しない。close() が解放と終端遷移を進めている
   * 間は cannot stop while closing で拒否する。
   * 停止の要求後は新しい音声 Object を受け付けない。復号前の遅延の段に保持していた音声は
   * flush して復号へ流し、予約済みの音が鳴り終わるまで待ってから AudioContext を閉じる
   * (drain。上限は 300 ms)。drain の結果 (鳴らせた量・切った量・待ち時間・flush 件数) は
   * 統計の `lastDrain` に残る。並行呼び出しは未対応であり直列に呼ぶこと。
   */
  async stop(): Promise<void> {
    // close() が解放と終端遷移を進めている間は終端へ動く途中である。state だけを見た
    // 判定では "active" のままなので、停止を重ねず終端を close() に任せる
    if (this.closing !== null) {
      throw new Error("cannot stop while closing");
    }
    if (this.currentState !== "active") {
      throw new Error(`cannot stop in state: ${this.currentState}`);
    }

    // 利用者起点の解放として数える (ピア起点の close の解放と重なった場合はこちらを優先する)
    this.userDisposalCount++;
    // 停止の解放では予約済みの音声を鳴らし切る (drain)。解放が既に進行中ならそちらの
    // 上限に従う (上限は解放を始めた経路が決める)
    if (this.disposalInFlight === null) {
      this.pendingDrainMaxMs = AUDIO_PLAYOUT_DRAIN_MAX_MS;
    }
    // ピア起点の close の解放が進行中ならそれを共有し、その成否を受ける
    await this.runDisposal();

    // 解放中に close() が終端まで進んでいれば "stopped" に戻さない。戻すと close() の
    // 終端性が崩れ、state が "closed" でなくなるため次の close() が早期 return を通過して
    // onClose が 2 回呼ばれる
    if (this.state !== "closed") {
      // setState は state を代入してから onStateChange を呼ぶ。解放は成功しており state も
      // "stopped" になっているため、通知の失敗で stop を失敗させない (close() の終端遷移と
      // 同じ扱いにする)
      try {
        this.setState("stopped");
      } catch {
        // 通知の失敗を伝える経路が無い (state は代入済み)
      }
    }
  }

  /**
   * REQUEST_UPDATE で NEW_GROUP_REQUEST を送り、新しい Group の開始を要求する
   *
   * MOQT にはキーフレームの要求というメッセージは無く、送るのは新しい Group の開始の
   * 要求である。映像では新しい Group の先頭がキーフレームになるため、新しい購読者の
   * ためにキーフレームが要る場合や、品質の回復のためにキーフレームが要る場合に使う
   * (draft-ietf-moq-transport-23 §9.19.19)。
   */
  async requestNewGroup(): Promise<void> {
    if (this.currentState !== "active") {
      return;
    }

    const videoSubscriber = this.trackSubscriptions.videoSubscriber;
    if (!videoSubscriber || videoSubscriber.state !== "active") {
      return;
    }

    // draft-ietf-moq-transport-23 §9.19.19 (NEW GROUP REQUEST Parameter):
    // "A subscriber MUST NOT send this parameter in REQUEST_UPDATE if the Track
    //  did not include the DYNAMIC_GROUPS Property with value 1.  A subscriber MAY
    //  include this parameter in SUBSCRIBE without foreknowledge of support."
    // MUST の本体は下位の bidiSendRequestUpdate が 1 箇所で担保する。ここは
    // 従来どおりの文言で先にエラーを返すための防御であり、判定の根拠ではない。
    if (!supportsDynamicGroups(videoSubscriber.trackProperties)) {
      throw new Error(
        "cannot request a new group: track did not include DYNAMIC_GROUPS property with value 1",
      );
    }

    // REQUEST_UPDATE で NEW_GROUP_REQUEST を送信
    // draft-ietf-moq-transport-23 §9.19.19 (NEW_GROUP_REQUEST = 0x32)。
    // 値は購読者が知る最大 Group ID + 1 とする。LARGEST_OBJECT の snapshot だけでなく
    // 購読で受信した Object の最大 Location も使う。古い値 (Largest Group 以下) では
    // relay が上流へ送らず、publisher も新しい Group を始めない
    const newGroupRequest = resolveNewGroupRequestValue(
      videoSubscriber.largestReceivedLocation,
      videoSubscriber.largestLocation,
    );
    const source = this.activeVideoSource;
    await videoSubscriber.update({
      newGroupRequest,
    });

    // 応答待ちの間に切り替わった場合、新しい購読はこの要求とは無関係である。
    if (
      this.activeDisposals === 0 &&
      source === this.activeVideoSource &&
      videoSubscriber === this.trackSubscriptions.videoSubscriber
    ) {
      this.videoDecoder?.resetKeyframeWait();
    }
  }

  /**
   * リソースを解放する (終端)
   *
   * stop と同じ解放を行い、以後 start 不可の終端とする。解放のあとに
   * "closed" にして onClose を通知する。解放が失敗した場合は state を変えず
   * onClose も呼ばず、元のエラーを throw する (破棄の前に参照を切り離しているため、
   * 失敗した段階はやり直されず、呼び直しが進めるのは残りの段階と終端遷移である)。
   * 進行中の解放 (stop() またはピア起点の close が始めた解放) があればそれを共有して
   * 完了を待つため、その成否がこの close() にも伝わる (解放が失敗すれば終端へ進まず、
   * 同じエラーを throw する)。
   * ピア起点の close の解放中に呼ばれた場合も onClose は 1 回だけ通知され、
   * あとから解放を終えたピア起点の経路は state も onClose も動かさない。
   * 同時に呼ばれた close() はこの解放と終端遷移を共有するため、解放も終端の通知
   * (onStateChange の "closed" と onClose) も 1 回だけになる。終端の遷移は冪等であり、
   * 解放をまたいで終端へ進む経路が重なっても 2 回通知しない。close() が解放と終端遷移を
   * 進めている間は start() と stop() を cannot start while closing /
   * cannot stop while closing で拒否する。
   * stop() との並行呼び出しは未対応であり直列に呼ぶこと。
   * ピア起点の close 通知の経路で解放が失敗した場合も、この close() で回収する。
   * 呼ぶと解放の完了を待たずに閉状態 (closed) になり、解放の await 中に届いた Object は
   * 統計に数えず復号にも渡さず、in-flight の再構成が解放の後に完了しても
   * `*DecoderConfigured` と `lastApplied*Config` を戻さない。解放が失敗して終端へ進まなかった
   * 場合は閉状態を残したままにせず、start() の入口で戻す。
   */
  async close(): Promise<void> {
    // 進行中の解放 (close 自身 / stop / ピア起点の close) があればそれを共有する。解放は
    // await を挟むため、state だけを見た単発性の判定では同時に呼ばれた 2 回目が早期 return を
    // 通過してしまう
    if (this.closing !== null) {
      await this.closing;
      return;
    }
    if (this.currentState === "closed") {
      return;
    }

    // 利用者起点の解放として数える (ピア起点の close の解放と重なった場合はこちらが終端を決める)
    this.userDisposalCount++;
    // 終端の解放では、鳴らし切れなかった末尾を優先しつつ、エラー後の後始末が長く
    // ブロックしないよう短い上限で drain する (上限は解放を始めた経路が決める)
    if (this.disposalInFlight === null) {
      this.pendingDrainMaxMs = AUDIO_PLAYOUT_DRAIN_CLOSE_MAX_MS;
    }
    // 閉状態にする。解放 (disposeAllResources) は await を挟み、state の "closed" はその後に
    // なるため、解放の await 中に完了する再構成の結果と、その間に届く Object を捨てる判定を
    // このフラグで行う。解放の成否にかかわらず close() を呼んだ時点で閉じる
    this.closed = true;
    // 解放 (進行中ならそれを共有する) と終端遷移を 1 つの Promise にまとめ、同時に呼ばれた
    // close() と共有する。解放が成功したときだけ終端へ進む
    const closing = this.runDisposal().then(() => {
      this.transitionToClosed();
    });
    this.closing = closing;
    try {
      await closing;
    } finally {
      // 参照を残さない。解放が失敗した場合も、呼び直しが残りの段階と終端遷移を進める
      // (失敗した段階は切り離し済みのためやり直されない)
      this.closing = null;
    }
  }

  /**
   * 統計情報を取得する
   *
   * 音声の再生の統計は再生の入口 (`MediaPlayout`) が持つ。映像の再生の累積値は購読自身が
   * 持ち、音声の時間軸 (直近の窓) の値は呼び出した時点で求めるため、音声と映像と同期の
   * 推定を 1 回の呼び出しで揃えて読む。
   */
  getStats(): MediaReceiverStats {
    const playoutStats = this.playout.getStats();
    return {
      audio: this.options.audio ? this.audioReceiverStats(playoutStats.audio) : null,
      video: this.options.video
        ? {
            ...this.videoStats,
            playoutTiming: this.videoPlayoutTimingStats.snapshot(),
          }
        : null,
      avSync: this.avSyncStats(playoutStats.avSync),
    };
  }

  /**
   * 音声の統計
   *
   * 受信の統計 (`audioStats`) に、再生の実測 (`MediaPlayout.getStats().audio`) を足す。
   * 基準の取り直し / 捨てた音 / 補間の回数 / 詰めた合計 / 補間した合計は購読をやり直しても
   * 消えず、今の遅れ (`playoutLatenessMs`) は基準を消すと (購読のやり直し、AudioContext
   * の作り直し) 0 に戻る。時間はミリ秒で返す
   *
   * @param audio - 再生の入口が返した音声の再生の統計。音声を構成していないときは null
   */
  private audioReceiverStats(audio: MediaPlayoutAudioStats | null): AudioReceiverStats | null {
    if (audio === null) {
      // getStats の契約 (音声を構成していないときは null) を守る
      return null;
    }
    return {
      ...this.audioStats,
      playoutRebases: audio.rebases,
      playoutDrops: audio.drops,
      playoutConcealments: audio.concealments,
      playoutCompressedMs: audio.compressedMs,
      playoutExpandedMs: audio.expandedMs,
      playoutStarvations: audio.starvations,
      playoutConcealedMs: audio.concealedMs,
      playoutLatenessMs: audio.latenessMs,
      // 分布は直近 10 秒のため、呼び出した時点の値を取る
      playoutTiming: audio.timing,
      // 受信側の音声の追いつき (src/playout/audioReceiveCatchUp.ts)
      playoutCatchUp: audio.catchUp,
    };
  }

  /**
   * 音声と映像の同期の推定値
   *
   * 片方しか購読していない、トラックが解決できていない、またはどちらかが壁時計の
   * TIMESTAMP を観測していないときは null (映像の表示時刻が決まらない、音声の timestamp が
   * メディア時刻になるため比較できない)。
   *
   * @param avSync - 再生の入口が返した同期の推定値。音声と映像の両方を構成しているときだけ
   *   返る (この実装は映像を購読する設定のときだけ映像を構成する)
   */
  private avSyncStats(avSync: AvSyncStats | null): AvSyncStats | null {
    if (this.audioTrackInfo === null || this.videoTrackInfo === null) {
      return null;
    }
    if (!this.audioWallClockSeen || !this.videoWallClockSeen) {
      return null;
    }
    return avSync;
  }

  // 内部メソッド

  /**
   * 実行中に解放が先行していないことを確かめる
   *
   * start は各段階の await の直後にこれを呼ぶ。解放 (disposeAllResources) は世代番号を
   * 進めるため、start の開始時に捕捉した値との比較で分かる。解放が先行していれば、
   * 購読 / 通知 (onCatalog) / リソース作成をこれ以上進めない。
   * 終端 ("closed") も中止の条件にする。start の失敗時の巻き戻しは "closed" 以外を
   * 遷移前の state に戻すため、ピア起点の close の解放が終わって start より先に終端へ
   * 進んだ場合、世代番号だけでは中止を判定できない (終端のあとに "active" へ戻さない)。
   * 検査までに確保した資源 (購読オブジェクト / デコーダ / 出力) は、start の失敗時の
   * 巻き戻し (disposeAllResources) が解放する。接続で受け取った session だけは採用すると
   * 閉じる経路が state の終端判定に隠れるため、connectToServer がその場で閉じる。
   *
   * @param startGeneration start の開始時に捕捉した世代番号
   * @throws 解放が先行した場合 (start aborted: resources were disposed during start)
   */
  private assertStartNotDisposed(startGeneration: number): void {
    if (this.sessionGeneration !== startGeneration || this.currentState === "closed") {
      throw new Error(START_ABORTED_DISPOSED);
    }
  }

  /**
   * start の完了検査を通して state を "active" にする
   *
   * 実行中に解放 (disposeAllResources) が先行していれば "active" にしない。解放は
   * 世代番号を進めるため、start の開始時に捕捉した値との比較で判定できる。終端
   * ("closed") へ進んでいる場合も "active" にしない (失敗時の巻き戻しで遷移前の state へ
   * 戻ったあとに再開した start は、解放の時点で世代番号が既に進んでいるため、
   * 世代番号では終端を跨いだことを判定できない)。
   *
   * @param startGeneration start の開始時に捕捉した世代番号
   * @throws 解放が先行した場合 (start aborted: resources were disposed during start)
   */
  private finishStart(startGeneration: number): void {
    this.assertStartNotDisposed(startGeneration);
    this.setState("active");
  }

  /**
   * 確保済みのリソースをすべて解放する
   *
   * stop / close / ピア起点の close 通知 (handleSessionClose) と、start 失敗時の
   * 巻き戻しで共用する。利用者起点とピア起点の解放は runDisposal が 1 つの Promise に
   * まとめる (start の巻き戻しは、進行中の解放を待たずに失敗を返すため直接呼ぶ)。
   * 解放のあとは "created" と同じ実行時状態に戻り、再 start で作り直せる。
   * 破棄する参照は session / catalogSubscriber / audioSubscriber / videoSubscriber /
   * audioDecoder / videoDecoder / videoWriter / videoOutputTrack / audioOutput /
   * outputStream である。参照は破棄の前に切り離すため、段階失敗が
   * あっても切り離し済みの段階はやり直されない (切り離し済みの参照に対する破棄は
   * 行わない)。呼び直しが進めるのは、失敗した段階より後の段階と終端遷移である。
   * 初期値に戻す実行時状態は receivedCatalog / audioTrackInfo / videoTrackInfo /
   * catalogResolve / catalogReject / catalogWaiting / catalogFillInProgress /
   * pendingCatalogObjects / catalogTimer / catalogReceiveFailed /
   * audioDecoderConfigured / videoDecoderConfigured /
   * lastAppliedVideoConfig / lastAppliedAudioConfig / audioInitialConfigPending /
   * videoInitialConfigPending / videoGroupGateTimer / videoDecodeOrder /
   * audioWallClockSeen / videoWallClockSeen /
   * 保留中の Object (音声 / 映像 / Group の切り替え) と上限超過の通知済みフラグ /
   * 復号前の遅延の段 (音声 / 映像) とその上限超過の通知済みフラグ / 再生の入口
   * (`MediaPlayout`) が持つ、表示待ちの映像フレームと予約した表示、時間軸、復号へ渡した
   * 入力の対応表、AudioContext の時計の対応と直前の音である。
   * 受信側の音声の追いつきの観測は、停止直後の統計として読めるよう `MediaPlayout.clearAll`
   * が残す (次に AudioContext を作り直す createOutputStream の `resetAudioPlayback` で消える)。
   * 統計 (audioStats / videoStats / videoPlayoutTimingStats) は publisher と同じく再 start へ
   * 引き継ぐ。
   * 音声の再生の予約の基準 (`MediaPlayout` の音声の再生の組み立て) は AudioContext と対で
   * 作り直すため、ここでは消さず (統計の playoutLatenessMs が読む)、createOutputStream が
   * `resetAudioPlayback` で取り直す。
   * 破棄の段階失敗は後続を止めず、最後に最初の失敗を throw する。
   * 解放のあとに届く旧 session の close 通知で state と onClose が動くことはない
   * (世代番号を進めるため)。同じく旧 session の Session のエラー通知も onError には届かない。
   */
  private async disposeAllResources(drainMaxMs: number | null = null): Promise<void> {
    // 世代番号を進める。これ以降に届く旧 session の close 通知と Session のエラー通知は、
    // handleSessionClose と onSessionError の閉包が世代不一致で捨てる (stop / close /
    // start 失敗の全経路)
    this.sessionGeneration++;
    // 最後に終わった解放だけが停止のフラグを戻せるように、進行中の解放を数える
    this.activeDisposals += 1;
    // 停止の要求として、新しい音声 Object の受付をここで止める。以降に届く Object は
    // 復号前の段にも復号にも渡さない (flush した Object だけは drain の間に復号する)
    this.audioReceiveStopped = true;
    if (drainMaxMs === null) this.audioDecodeOrder?.reset();
    // 音声の cache の境界も消す。次の購読は SUBSCRIBE_OK の LARGEST_OBJECT で設定し直す
    // (停止の直後に届く Object を、前の購読の境界で捨てない)
    this.audioCatchUpGate.reset();
    // 解除の最初の await より前に、映像の入力、非同期構成、表示待ちをすべて無効にする。
    // 音声のように末尾を drain しないため、要求後に映像を復号・表示する必要はない。
    this.pendingVideoSource = null;
    this.activeVideoSource = null;
    this.videoDecoderConfigured = false;
    this.clearVideoSourceState();
    this.videoLocmaf = null;
    for (const { handoff } of this.republishRoutes.values()) handoff.reset();
    this.republishRoutes.clear();
    const republishSubscriptions = [...this.republishSubscriptions.values()];
    this.republishSubscriptions.clear();
    // session は解放の最後に閉じるが、参照は先頭で切り離す。解放は await を挟むため、
    // 2 つの解放 (ピア起点の close と start 失敗の巻き戻しなど) が並行したときに、後の
    // 解放が同じ session を掴んで close の完了を二重に待つのを防ぐ
    const session = this.session;
    this.session = null;

    // Catalog の受信経路を await より前に止める。session の close は保留中の fill fetch
    // stream を終了させ、fillEnd / fillError がバッファ済みの live オブジェクトを
    // ドレインする。フルカタログが揃っていれば解放中に onCatalog が発火し、catalog 待ちも
    // resolve してしまう。fill の待ち受け状態を落としてバッファを捨て、遅れて届く
    // live / fill のオブジェクトは catalogReceiveFailed で捨てる。受信タイムアウトも
    // 解除し、解放の途中でタイムアウトの reject が先に届かないようにする。
    // catalogReceiveFailed だけは解放中の遅延オブジェクトを捨てるラッチとして true にし、
    // 後段の初期化節で戻す
    this.catalogSubscription.resetCatalogFillPhase();
    this.catalogSubscription.clearCatalogTimer();
    this.catalogReceiveFailed = true;

    // 段階破棄の失敗を集め、後続を止めず最後に最初の失敗を投げる
    let firstFailure: Error | null = null;
    const guard = async (task: () => Promise<void> | void): Promise<void> => {
      try {
        await task();
      } catch (error) {
        firstFailure ??= error instanceof Error ? error : new Error(String(error));
      }
    };

    // Subscriber を終了する。購読が確立している ("active") ものだけを対象にする
    // (MediaSubscriber の state とは独立であり、start 失敗の巻き戻しでは
    //  "subscribing" のまま購読が確立している場合がある)
    const catalogSubscriber = this.catalogSubscriber;
    this.catalogSubscriber = null;
    await guard(async () => {
      if (catalogSubscriber !== null && catalogSubscriber.state === "active") {
        await catalogSubscriber.unsubscribe();
      }
    });
    // 音声 → 映像の順、購読が "active" のものだけを解除する判定、片方の失敗で
    // もう片方を止めない扱いは共有実装が持つ
    await guard(() => this.trackSubscriptions.unsubscribeAll());
    for (const subscription of republishSubscriptions) {
      if (subscription !== null) await guard(() => subscription.unsubscribe());
    }

    // 停止時の drain: 復号前の段に残った音声を flush して復号へ流し、予約済みの音が
    // 鳴り終わるまで待つ。待ち時間の上限は解放を始めた経路が決める (stop は 300 ms、
    // close とピア起点の close は 150 ms、start 失敗の巻き戻しは drain しない)。
    // 復号器と AudioContext はこの段より後に閉じる (flush した Object の復号出力を
    // 予約してから閉じるため)
    if (drainMaxMs !== null) {
      this.audioDrain.beginStop();
      this.capturingAudioDrainFlush = true;
      // 固定遅延段の flush で、先に順序器が保持していた Object も解放され得る。
      const ordering = this.audioDecodeOrder;
      let flushedObjects = ordering?.pendingCount ?? 0;
      try {
        flushedObjects += this.audioPreDecodeStage?.flush() ?? 0;
        ordering?.flush();
        // 予約へ入る前のパケットも、停止の drain では復号して予約へ流す
        this.audioJitterBuffer?.flush();
      } finally {
        this.capturingAudioDrainFlush = false;
      }
      this.audioDrain.setFlushedObjects(flushedObjects);
      await guard(async () => {
        await this.playout.drainAudio({
          maxWaitMs: drainMaxMs,
          // LOCMAF の音声は CENC の復号 (WebCrypto) を待つ非同期チェーンへ積むため、
          // 復号器へまだ渡っていない flush 分も待つ
          isFlushSettled: () =>
            this.audioDrain.isFlushSettled && this.audioDrain.unsubmittedFlushedObjects === 0,
          flushedObjects,
          remainingFlushedObjects: () => this.audioDrain.remainingFlushedObjects,
        });
      });
    } else {
      // drain しない経路 (start 失敗の巻き戻し) でも、予約が残っていれば切った量を数える
      this.playout.recordAudioStopped();
    }
    // ここから先は flush 分も復号しない (復号前の段の onDue も decodeAudioObject も止まる)
    this.audioDecodeStopped = true;
    // LOCMAF の音声復号チェーンもここで止める。drain の間は CMAF Header の設定と
    // ClearKey を使って flush 分を復号するため、ここより前に破棄しない
    this.audioLocmaf = null;
    this.locmafAudioDecodeChain = Promise.resolve();
    // 進行中の復帰を作り直しの結果ごと無効にする (以下で復号器を閉じる)。drain の前は
    // 無効にしない (flush した音を復号する必要がある)
    this.audioDecoderRecovery.close();
    this.audioDecoderReset = null;
    this.audioJitterBuffer?.clear();
    this.audioDecodeOrder?.reset();
    this.audioDecodeOrder = null;
    this.audioConfigChange = null;

    // 音声デコーダを閉じる (drain の後: flush した Object の復号出力を待つため)
    const audioDecoder = this.audioDecoder;
    this.audioDecoder = null;
    await guard(() => audioDecoder?.close());
    const videoDecoder = this.videoDecoder;
    this.videoDecoder = null;
    await guard(() => videoDecoder?.close());

    // 映像出力を閉じ、ブラウザーごとの生成方法にかかわらずトラックを停止する。
    const videoWriter = this.videoWriter;
    this.videoWriter = null;
    await guard(() => videoWriter?.close());
    const videoOutputTrack = this.videoOutputTrack;
    this.videoOutputTrack = null;
    await guard(() => videoOutputTrack?.stop());

    // 音声の出力を閉じる。MediaStreamAudioDestinationNode の track を止めてから
    // AudioContext を閉じる (Web Audio の仕様には track が AudioContext.close() で
    // 終了するという規定が無いため、明示的に停止する)
    const audioOutput = this.audioOutput;
    this.audioOutput = null;
    await guard(() => {
      if (audioOutput?.owned) {
        for (const track of audioOutput.destination.stream.getAudioTracks()) track.stop();
      }
    });
    // AudioContext を閉じる。予約済みで鳴らなかった分 (上限で切った分) は drain の中で
    // recordStopped が計器へ残している
    await guard(() => (audioOutput?.owned ? audioOutput.context.close() : undefined));
    // 鳴らす先を外す。閉じた AudioContext の時計の対応と直前の音を捨て
    // (MediaPlayout.setAudioOutput の JSDoc を参照)、以後に届いた復号の出力は
    // audioDecodeStopped の判定で閉じる (入口へは渡さない)。音声は常に構成する
    // (コンストラクタの不変条件) が、出力が無いときは入口へ触れない
    if (audioOutput !== null) {
      this.playout.setAudioOutput(null);
    }
    // session を閉じる (再 start では接続からやり直す)
    await guard(async () => {
      if (session !== null) {
        await session.close();
      }
    });

    // 実行時状態を初期値に戻す (統計 (audioStats / videoStats / videoPlayoutTimingStats) は
    // 引き継ぐ)

    // 映像の保留は最初の await より前に破棄済み。音声の保留と上限超過の通知だけを戻す。
    this.audioInitialConfigPending = false;
    this.pendingAudioObjects = [];
    this.recentAudioObjects.clear();
    this.pendingAudioQueueState.bytes = 0;
    this.pendingAudioQueueState.overflowNotified = false;
    // 復号前の遅延の段も破棄する。タイマーが残っていると、閉じた購読で復号が走る
    this.audioPreDecodeStage?.stop();
    // 再生の入口の状態をすべて捨てる (時間軸の基準と学習、復号へ渡した入力の対応表、
    // 映像の表示待ちと予約した選択)。計器の累積と受信側の追いつきの観測は、停止直後の
    // 統計として読めるよう残す (MediaPlayout.clearAll の JSDoc を参照。追いつきは次の
    // createOutputStream の resetAudioPlayback が消す)。音声の再生の予約の基準は統計
    // (playoutLatenessMs) が読むため残す
    this.playout.clearAll();
    this.audioWallClockSeen = false;
    this.locmafTimeline.reset();
    // Catalog の受信状態を初期値に戻す。受信待ちの打ち切りは abortReceive が行う
    this.receivedCatalog = null;
    this.audioTrackInfo = null;
    this.videoTrackInfo = null;
    this.catalogSubscription.abortReceive(new Error("catalog receive aborted: resources disposed"));
    // フェーズの状態とタイマーは先頭で初期値にしてある。ここではラッチを戻す
    this.catalogReceiveFailed = false;
    // デコーダの設定状態を初期値に戻す (閉じた後に decode しない)
    this.audioDecoderConfigured = false;
    this.audioDescriptionRequired = null;
    this.lastAppliedAudioConfig = null;
    this.audioConfigLocation.reset();
    // 出力の参照を切り離す (次の start で新しい MediaStream を作る)
    this.outputStream = null;
    this.activeDisposals -= 1;
    // 停止の要求で立てたフラグは、最後に終わった解放だけが戻す。start 失敗の巻き戻しと
    // ピア起点の close の解放が並行したときに、先に終わった解放がまだ drain 中の前提を
    // 壊さないため
    if (this.activeDisposals === 0) {
      this.audioReceiveStopped = false;
      this.audioDecodeStopped = false;
      this.capturingAudioDrainFlush = false;
      this.audioDrain.reset();
    }

    if (firstFailure !== null) {
      const failure: Error = firstFailure;
      throw failure;
    }
  }

  /**
   * session の close 通知を処理する
   *
   * 世代番号が現在値と一致する通知だけをピア起点の close として扱う。解放
   * (disposeAllResources) は世代番号を進めるため、stop / close / start 失敗の
   * 巻き戻しで解放した後に届く旧 session の通知はここで捨てる (state も onClose も
   * 動かさない。新しい session を確立した後に旧 session の通知が届く場合も同じ)。
   * 一致する通知では解放してから "closed" にして onClose を通知する
   * (解放せずに "closed" にすると close の早期 return で解放経路が消える)。
   * 解放は runDisposal で進行中のものと共有する。解放を共有する通知が重なった場合は、
   * 終端の判定 (state が "closed" か) で 2 回目の遷移と onClose の通知を防ぐ。
   * 解放の間に利用者起点の解放 (stop / close) が始まった場合は、state と onClose は
   * そちらの経路に任せ、ここでは終端遷移も onClose も行わない (解放中は state が
   * "active" のままであるため、利用者起点の解放の回数で判定する。重なった stop の
   * あとに "closed" へ動かすと stop の事後条件が崩れ、重なった close では onClose が
   * 2 回呼ばれる)。
   * 解放が失敗した場合は state を変えず onError で通知する。この onError が throw しても
   * この経路は reject しない (呼び出し元 (connectToServer) の回収が同じ失敗をもう一度
   * onError へ流し、二重に通知するため)。onSessionClose は void の同期コールバックであり
   * 同じ通知は再送されないため、呼び出し側が close() を呼んで回収する (解放は失敗した段階
   * より後を回収し、参照は切り離し済みのため同じ段階はやり直されない)。
   * 終端遷移の経路 (onStateChange / onClose) が throw した場合はこの Promise が reject する。
   * 呼び出し元 (connectToServer) が回収し、未処理の rejection にしない。
   *
   * @param generation 通知を受け取った session の世代番号 (start が捕捉し、connectToServer が
   *   クロージャへ渡す値)
   */
  private async handleSessionClose(generation: number): Promise<void> {
    if (generation !== this.sessionGeneration) {
      return;
    }

    // 解放の前後で利用者起点の解放の回数を比較し、重なったかを判定する
    const userDisposalCount = this.userDisposalCount;
    // ピア起点の close は予期しない終了なので、終端と同じ短い上限で drain する
    // (利用者起点の解放が既に進行中なら、そちらの上限に従う)
    if (this.disposalInFlight === null) {
      this.pendingDrainMaxMs = AUDIO_PLAYOUT_DRAIN_CLOSE_MAX_MS;
    }
    try {
      await this.runDisposal();
    } catch (error) {
      // 解放の失敗を通知する。通知の失敗でこの経路を reject させない
      // (呼び出し元が同じ失敗をもう一度 onError へ流すと二重通知になる)
      try {
        this.callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
      } catch {
        // 通知の失敗を伝える経路がこれ以上無い
      }
      return;
    }
    // 解放を共有する通知が重なった場合、先に終端へ進んだ側が state と onClose を決める
    if (this.userDisposalCount !== userDisposalCount || this.currentState === "closed") {
      return;
    }

    this.transitionToClosed();
  }

  /**
   * サーバーに接続して session を確保する
   *
   * @param startGeneration start の開始時に捕捉した世代番号 (この session の close 通知と
   *   Session のエラー通知を扱うかの判定にも使う)
   * @throws 解放が先行した場合 (受け取った session をその場で閉じてから)
   */
  private async connectToServer(startGeneration: number): Promise<void> {
    // 新しい接続では前の session の GOAWAY の抑止を引き継がない。接続中の
    // GOAWAY (SETUP と同じチャンクで届く) を消さないよう、接続の開始前に戻す
    this.lastGoawayUri = null;
    // exactOptionalPropertyTypes では optional なフィールドに undefined を渡せないため、
    // 値がある場合だけ載せる
    const session = await this.openSession({
      url: this.url,
      ...(this.options.serverCertificateHashes !== undefined
        ? { serverCertificateHashes: this.options.serverCertificateHashes }
        : {}),
      ...(this.options.authorizationToken !== undefined
        ? { authorizationToken: this.options.authorizationToken }
        : {}),
      ...(this.options.pendingSubgroup !== undefined
        ? { pendingSubgroup: this.options.pendingSubgroup }
        : {}),
      onSessionClose: () => {
        // void の同期コールバックであり、解放の完了は待たずに進める。
        // handleSessionClose は解放の失敗を内部で onError に流すため、ここで回収する
        // のは通知経路 (onError / onStateChange / onClose) が throw した分である。
        // 未処理の rejection にしないため、onError への通知も含めて握る
        void this.handleSessionClose(startGeneration).catch((error: unknown) => {
          try {
            this.callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
          } catch {
            // 通知の失敗を伝える経路がこれ以上無い
          }
        });
      },
      // onSessionError は void を返す必要があるため、block body で undefined を返さないようにする
      onSessionError: (error) => {
        // 解放が先行した旧 session の通知は、close 通知と同じく世代で捨てる
        if (this.sessionGeneration !== startGeneration) {
          return;
        }
        this.callbacks.onError?.(error);
      },
      // Session の制御ストリーム由来の GOAWAY をアプリへ渡す
      onSessionGoaway: (newSessionUri) => this.notifyGoaway(newSessionUri),
    });

    // 接続の await 中に解放 (stop / close / ピア起点の close) が先行していれば、受け取った
    // session をその場で閉じて採用しない。採用すると state は既に "stopped" / "closed" で
    // close() も早期 return するため、閉じる経路が残らない
    if (this.sessionGeneration !== startGeneration) {
      try {
        await session.close();
      } catch (error) {
        // 中止の理由を伝える妨げにしない。session の参照はここで捨てるため再試行できない
        this.callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
      }
      throw new Error(START_ABORTED_DISPOSED);
    }

    this.session = session;
  }

  /**
   * 接続して Session を確保する
   *
   * WebTransport を要する唯一の境界であり、単体テストはここを置き換えて接続の完了
   * (await の解決) を制御する (モジュール置換は行わない)。
   */
  private openSession(settings: MediaConnectSettings): Promise<Session> {
    return connectMediaSession(settings);
  }

  /**
   * Catalog を subscribe して受信を待つ
   *
   * 受信の流れ・タイムアウト・異常系の契約は CatalogSubscription.subscribe が持つ
   * (詳細はそちらの JSDoc を参照)。ここは start から呼ぶための入口である。
   *
   * @param startGeneration start の開始時に捕捉した世代番号 (解放が先行していないかの検査用)
   * @param timeoutMs Catalog 受信タイムアウト (ミリ秒、省略時は既定値)
   */
  private subscribeCatalog(startGeneration: number, timeoutMs?: number): Promise<void> {
    return this.catalogSubscription.subscribe(startGeneration, timeoutMs);
  }

  /**
   * Catalog からトラック情報を取得する
   *
   * 処理は CatalogSubscription.extractTrackInfo が持つ。
   */
  private extractTrackInfo(): void {
    this.catalogSubscription.extractTrackInfo();
  }

  /**
   * 音声の出力 (`AudioContext` と出力先) の組を作る
   *
   * 出力先の生成に失敗したときは、作りかけの `AudioContext` を閉じてから throw する。
   * この時点ではまだ audioOutput に載せていないため解放の経路からは閉じられず、閉じない
   * ままにするとブラウザの音声出力を占有し続ける (実ブラウザでは引き金を作れず、node 環境
   * でも再現しないため、失敗時の後始末はここで担保する)。閉じる失敗は元の失敗を隠さない
   * よう握り潰す。
   *
   * @param context - 作成済みの AudioContext
   * @returns 音声の出力の組
   * @throws createMediaStreamDestination が失敗した場合 (閉じたあとに rethrow する)
   */
  private createAudioOutput(context: AudioContext): {
    context: AudioContext;
    destination: MediaStreamAudioDestinationNode;
    owned: true;
  } {
    try {
      return { context, destination: context.createMediaStreamDestination(), owned: true };
    } catch (error) {
      // 作りかけの AudioContext を残さない。close の失敗は元の失敗を隠さない
      void context.close().catch(() => {
        // 元の失敗を優先する
      });
      throw error;
    }
  }

  /**
   * 音声の再生に使う AudioContext と AudioDecoder のサンプルレートを解決する
   *
   * AudioContext と復号フレームのレートが食い違うと、出力側の AudioWorklet が連続した
   * PCM として線形補間でレート変換する (`src/playout/audioRenderQueue.ts`)。不要な
   * 変換を避けるため AudioContext も復号器の configure も、復号が実際に返すレートへ
   * 揃える (`resolveAudioContextSampleRate`)。
   *
   * codec は options を Catalog より優先する (setupDecoders / reconfigureAudioDecoder と
   * 同じ順)。codec が無い / 解決できないときは既定値へフォールバックし、ここでは throw
   * しない。復号器の configure の失敗は setupDecoders が従来どおりエラーにする。
   */
  private resolveAudioPlayoutSampleRate(): number {
    const catalogSampleRate = this.audioTrackInfo?.samplerate ?? DEFAULT_AUDIO_SAMPLE_RATE;
    // LOCMAF では catalog の codec 文字列と CMAF Header の設定が正本であり、LOC 用の
    // options.audio.codec による上書きを使わない
    const locmafAudio =
      this.audioTrackInfo !== null &&
      isCmsfCatalogTrack(this.audioTrackInfo) &&
      this.audioTrackInfo.packaging === "locmaf";
    let codec: AudioCodecType | null = null;
    if (!locmafAudio && this.options.audio?.codec) {
      codec = this.options.audio.codec;
    } else if (this.audioTrackInfo?.codec) {
      try {
        codec = parseAudioCodec(this.audioTrackInfo.codec);
      } catch {
        // 解決できない codec は setupDecoders が通知する。AudioContext を作る前に購読の
        // 開始を失敗させないよう、ここでは既定値へ落とす
        codec = null;
      }
    }
    return codec === null
      ? DEFAULT_AUDIO_SAMPLE_RATE
      : resolveAudioContextSampleRate(codec, catalogSampleRate);
  }

  private async createOutputStream(): Promise<void> {
    this.outputStream = new MediaStream();

    // Audio 出力の設定
    if (this.audioTrackInfo) {
      // Catalog の samplerate ではなく、復号が実際に返すレートで AudioContext を作る。
      // Catalog が 44100 の Opus でも復号は 48 kHz を返すため、不要なリサンプルを避ける。
      const sampleRate = this.resolveAudioPlayoutSampleRate();
      const external = this.options.audio?.output;
      if (external !== undefined) {
        if (external.context.state === "closed")
          throw new Error("Audio output requires an open context, received state: closed");
        if (external.destination.context !== external.context)
          throw new Error("Audio output requires a context matching destination.context");
      }
      const context =
        external?.context ?? new AudioContext({ sampleRate, latencyHint: "interactive" });
      // ブラウザの自動再生ポリシー対応。resume() の失敗は他に通知先が無く、
      // 放置すると未処理の rejection になるため onError へ 1 回流す。
      // 通知の失敗でもこの経路を reject させない (返値の Promise を捨てるため、
      // reject を残すと未処理の rejection になる)
      if (context.state === "suspended")
        resumeAudioOutput(context, (error) => this.callbacks.onError?.(error));
      const output =
        external === undefined
          ? this.createAudioOutput(context)
          : { context, destination: external.destination, owned: false as const };
      // AudioContext と出力先は 1 つの組として持ち、入口へも同じ組を渡す
      this.audioOutput = output;
      // 鳴らす先を再生の入口へ付ける。AudioContext を作り直すたびに付け直す
      this.playout.setAudioOutput(output);
      // AudioContext を作り直したため、音声の再生の基準 (予約・時計の対応・直前の音) を
      // 新しい Context の時計で取り直す。出力を付けたあとに呼ぶ
      // (MediaPlayout.setAudioOutput と resetAudioPlayback の JSDoc を参照)
      this.playout.resetAudioPlayback();
      // 共有の時間軸も作り直す。resetPlayout は映像の表示待ちと復号へ渡した映像入力の
      // 対応表も捨てるため、前の Context で観測した遅れを次の購読へ引きずらない。停止の
      // 解放が失敗して start をやり直す場合も、前の購読の状態が残っていればここで捨てられる
      this.playout.resetPlayout();
      // 最初の媒体を購読する前に、出力側の欠落補間を準備する。
      await this.playout.prepareAudio();
      // 復号器はこのあとの setupDecoders が作り直す。前の復号器へ渡したまま出力が
      // 来なかった音の対応を残さない (この明示的な discardPendingAudioDecodes で投入順の
      // 対応もクリアする)
      this.discardPendingAudioDecodes();
      if (output.owned) {
        const audioTrack = output.destination.stream.getAudioTracks()[0];
        if (audioTrack) this.outputStream.addTrack(audioTrack);
      }
    }

    // 直接出力を指定しない媒体だけを MediaStream にまとめる。
    // 既定の映像経路では Safari 向けの Canvas capture も引き続き利用する。
    if (this.videoTrackInfo && this.options.video?.output === undefined) {
      const output = createVideoTrackOutput();
      this.videoOutputTrack = output.track;
      this.videoWriter = output.writer;
      this.outputStream.addTrack(output.track);
    }
  }

  /**
   * 指定した種類の LOCMAF track を返す
   *
   * CMSF catalog の locmaf packaging の track だけを対象にする。CMSF でも cmaf の track は
   * 再生しない (呼び出し側の setupDecoders が事前に拒否する)。
   */
  private locmafTrackFor(kind: "audio" | "video"): CmsfCatalogTrack | null {
    const track = kind === "audio" ? this.audioTrackInfo : this.videoTrackInfo;
    if (track === null || !isCmsfCatalogTrack(track)) {
      return null;
    }
    return track.packaging === "locmaf" ? track : null;
  }

  /**
   * CMSF catalog を取得する
   *
   * LOCMAF track の再生アダプターを作るときに使う。CMSF の拡張を含まない catalog しか
   * ない場合は、LOCMAF track 自体が存在しないためエラーになる。
   */
  private requireCmsfCatalog(): CmsfCatalog {
    const catalog = this.receivedCatalog;
    if (catalog === null || !isCmsfCatalog(catalog)) {
      throw new Error("LOCMAF playback requires a CMSF catalog");
    }
    return catalog;
  }

  /**
   * LOCMAF track の再生アダプターを作るときの ClearKey 設定を作る
   */
  private locmafPlaybackOptions(): LocmafTrackPlaybackOptions {
    return this.options.clearKeys === undefined ? {} : { clearKeys: this.options.clearKeys };
  }

  /**
   * デコーダーを設定する
   *
   * @param startGeneration start の開始時に捕捉した世代番号 (解放が先行していないかの検査用)
   */
  private async setupDecoders(startGeneration: number): Promise<void> {
    const useWorker = this.options.useWorker ?? true;
    // 再構成で前の購読の LOCMAF アダプターを持ち越さない (start の入口でも初期化する)
    this.audioLocmaf = null;
    this.videoLocmaf = null;

    // CMAF packaging の track は再生対象外である。LOC と LOCMAF だけを扱う
    for (const track of [this.audioTrackInfo, this.videoTrackInfo]) {
      if (track !== null && isCmsfCatalogTrack(track) && track.packaging !== "locmaf") {
        throw new Error(
          `unsupported track packaging '${track.packaging}' for track '${track.name}': only LOC and LOCMAF playback are supported`,
        );
      }
    }

    // 音声デコーダー
    if (this.audioTrackInfo) {
      const locmafTrack = this.locmafTrackFor("audio");
      if (locmafTrack !== null) {
        const playback = await LocmafTrackPlayback.create(
          this.requireCmsfCatalog(),
          locmafTrack,
          this.locmafPlaybackOptions(),
        );
        this.assertStartNotDisposed(startGeneration);
        this.audioLocmaf = playback;
        this.audioDecoder = new AudioDecoderWrapper(useWorker, {
          output: (data) => this.handleAudioDecodedData(data),
          error: (error) => this.handleAudioDecoderError(error),
        });
        const trackCodec = this.audioTrackInfo.codec;
        if (trackCodec === undefined) {
          throw new Error("audio codec not specified and not found in catalog");
        }
        const audioCodec = parseAudioCodec(trackCodec);
        // AudioContext の生成と同じ解決値へ揃える
        const sampleRate = this.resolveAudioPlayoutSampleRate();
        const channels = resolveAudioChannelCount(this.audioTrackInfo.channelConfig);
        const config = buildLocmafAudioDecoderConfig(
          playback,
          this.audioTrackInfo,
          sampleRate,
          channels,
        );
        await this.audioDecoder.configureConfig(config);
        this.assertStartNotDisposed(startGeneration);
        this.audioDecoderConfigured = true;
        const descriptionRequired = requiresAudioSpecificConfig(audioCodec);
        this.audioDescriptionRequired = descriptionRequired;
        this.lastAppliedAudioConfig = playback.codec.description ?? null;
        // LOCMAF の音声は Group ごとに 1 sample の Subgroup 配送であり、LOC の順序器を
        // 使わない。CENC 復号を含む非同期の投入順は locmafAudioDecodeChain が守る
        this.audioDecodeOrder = null;
      } else {
        this.audioDecoder = new AudioDecoderWrapper(useWorker, {
          output: (data) => this.handleAudioDecodedData(data),
          error: (error) => this.handleAudioDecoderError(error),
        });

        // Catalog または options から codec を取得
        let audioCodec: AudioCodecType;
        if (this.options.audio?.codec) {
          audioCodec = this.options.audio.codec;
        } else if (this.audioTrackInfo.codec) {
          audioCodec = parseAudioCodec(this.audioTrackInfo.codec);
        } else {
          throw new Error("audio codec not specified and not found in catalog");
        }

        // AudioContext の生成と同じ解決値へ揃える。Chromium の Opus 復号は configure の
        // sampleRate に関係なく 48 kHz を返すため、Catalog の値のままにすると復号フレームと
        // AudioContext のレートが食い違う (docs/AUDIO_GLITCH_CAUSES.md の A1)
        const sampleRate = this.resolveAudioPlayoutSampleRate();
        // channelConfig は名前付き値 (mono / stereo) と整数文字列を受け付ける。
        // 解決不能な明示値はここで throw し、NaN をデコーダに渡さない
        const channels = resolveAudioChannelCount(this.audioTrackInfo.channelConfig);

        // draft-ietf-moq-loc-05 §2.3.3.1 (Audio Config):
        // この時点では SUBSCRIBE 前であり Track Property を持たないため description 無しで
        // configure する。SUBSCRIBE_OK の AUDIO_CONFIG は subscribeMediaTracks が
        // 購読確立直後に applyInitialAudioConfig で反映する (AAC の復号に必要)。
        await this.audioDecoder.configure(audioCodec, sampleRate, channels);
        // 解放が先行していれば、映像デコーダの作成も購読も進めない
        // (確保したデコーダは start の巻き戻しが閉じる)
        this.assertStartNotDisposed(startGeneration);
        this.audioDecoderConfigured = true;
        const descriptionRequired = requiresAudioSpecificConfig(audioCodec);
        this.audioDescriptionRequired = descriptionRequired;
        this.audioDecodeOrder = createLocAudioDecodeOrder<PendingAudioObject>(
          audioCodec,
          this.audioTrackInfo,
          {
            submit: (item) => this.decodeOrderedAudioObject(item),
            recoveryState: () =>
              this.audioDecoderConfigured
                ? {
                    playout: this.playout,
                    trackProperties: this.trackSubscriptions.audioSubscriber?.trackProperties,
                    appliedDescription: this.lastAppliedAudioConfig ?? undefined,
                    useTrackDescription: this.lastAppliedAudioConfig === null,
                  }
                : null,
            discard: (item) => {
              this.audioStats.lateAudioObjectsDropped++;
              if (
                descriptionRequired &&
                !this.audioReceiveStopped &&
                hasLocAudioDescription(item.object)
              ) {
                this.decodeOrderedAudioObject({ ...item, configurationOnly: true });
              }
            },
          },
        );
      }
    }

    // 映像デコーダー
    if (this.videoTrackInfo) {
      const locmafTrack = this.locmafTrackFor("video");
      if (locmafTrack !== null) {
        const playback = await LocmafTrackPlayback.create(
          this.requireCmsfCatalog(),
          locmafTrack,
          this.locmafPlaybackOptions(),
        );
        this.assertStartNotDisposed(startGeneration);
        this.videoLocmaf = playback;
        this.videoDecoder = this.createVideoDecoder();
        const config = buildLocmafVideoDecoderConfig(playback, this.videoTrackInfo);
        await this.videoDecoder.configureConfig(config);
        // 解放が先行していれば、購読も進めない (確保したデコーダは start の巻き戻しが閉じる)
        this.assertStartNotDisposed(startGeneration);
        this.videoDecodeOrder.reset();
        this.videoDecoderConfigured = true;
        this.lastAppliedVideoConfig = playback.codec.description ?? null;
        this.failedVideoConfig = null;
      } else {
        this.videoDecoder = this.createVideoDecoder();

        // Catalog または options から codec を取得
        let videoCodec: VideoCodecType;
        if (this.options.video?.codec) {
          videoCodec = this.options.video.codec;
        } else if (this.videoTrackInfo.codec) {
          videoCodec = parseVideoCodec(this.videoTrackInfo.codec);
        } else {
          throw new Error("video codec not specified and not found in catalog");
        }

        const width = this.videoTrackInfo.width ?? 640;
        const height = this.videoTrackInfo.height ?? 480;

        // draft-ietf-moq-loc-05 §2.3.2.1 (Video Config):
        // この時点では SUBSCRIBE 前であり Track Property を持たないため description 無しで
        // configure する。SUBSCRIBE_OK の VIDEO_CONFIG は subscribeMediaTracks が
        // 購読確立直後に applyInitialVideoConfig で反映する (canonical 形式に必要)。
        await this.videoDecoder.configure(videoCodec, width, height);
        // 解放が先行していれば、購読も進めない (確保したデコーダは start の巻き戻しが閉じる)
        this.assertStartNotDisposed(startGeneration);
        this.videoDecodeOrder.reset();
        this.videoDecoderConfigured = true;
      }
    }
  }

  private createVideoDecoder(): VideoDecoderWrapper {
    const decoder = new VideoDecoderWrapper(this.options.useWorker ?? true, {
      output: (data) => {
        if (this.videoDecoder !== decoder) {
          data.frame.close();
          return;
        }
        this.handleVideoDecodedData(data);
      },
      error: (error) => {
        if (this.videoDecoder === decoder) void this.handleVideoDecoderError(error);
      },
    });
    return decoder;
  }

  /**
   * 映像 track を切り替える (draft-02 §6.3 / §6.3.2)
   *
   * §6.3.2 の式で切替点を計算し、切替先の Group の先頭 Object から購読する。
   * 切替元と切替先の両方に `keyframeSpacing` が必要である (§4.3)。
   *
   * 旧購読は切替先の購読が確立した後に解除する (§6.3.1 は切替点の track を購読する手順を
   * 定めるのみで、旧購読の維持は要求しない)。切替点が有効な場合だけ切り替える。
   *
   * @param trackName - 切替先の Track Name
   * @throws Error 切替できないとき (catalog 未受信、track が無い、keyframeSpacing が無い、
   *   現在位置が切替点でない)
   */
  async switchVideoTrack(trackName: string): Promise<void> {
    const session = this.session;
    if (session === null) {
      throw new Error("cannot switch track: session not connected");
    }
    if (this.receivedCatalog === null) {
      throw new Error("cannot switch track: catalog not received");
    }
    const current = this.videoTrackInfo;
    const target = getTrackByName<MediaSubscriberTrack>(this.receivedCatalog, trackName);
    if (current === null || target === undefined) {
      throw new Error(`cannot switch track: track '${trackName}' not found in the catalog`);
    }
    if (isCmsfCatalogTrack(current) || isCmsfCatalogTrack(target)) {
      throw new Error(
        "cannot switch track: switching to or from a LOCMAF or CMAF track is not supported",
      );
    }
    const location = this.lastVideoLocation ?? { groupId: 0n, objectId: 0n };
    const point = planTrackSwitch(current, target, location);
    // §6.3.1: 最も近い有効な切替点の track を購読する。切替先の購読が確立してから
    // 旧購読を解除し、映像が途切れる時間を最小にする
    const sessionGeneration = this.sessionGeneration;
    const source = this.prepareVideoSource(target, sessionGeneration);
    const namespace = this.resolveTrackNamespace(target);
    const lifecycle = this.prepareTrackEnd(
      session,
      "video",
      namespace,
      target.name,
      sessionGeneration,
      false,
      source.isCurrent,
    );
    const subscriber = await subscribeTrack(
      session,
      namespace,
      target.name,
      {
        object: source.object,
        subgroupEnd: source.subgroupEnd,
        end: (done) => {
          if (source.isCurrent()) lifecycle.end(done);
        },
        error: (error) => {
          if (source.isCurrent()) this.callbacks.onError?.(error);
        },
      },
      {
        authInfo: target.authInfo,
        getAuthorizationToken: this.options.getAuthorizationToken,
        setupAuthorizationToken: session.setupAuthorizationToken,
        filter: { startGroup: point.startGroupId, startObject: 0n },
        assertNotDisposed: () => this.assertStartNotDisposed(sessionGeneration),
      },
    ).catch((error: unknown) => {
      source.discard();
      throw error;
    });
    // draft-ietf-moq-transport-23 §9.7 / §9.9: SUBSCRIBE_OK に続く PUBLISH_DONE で、上位の
    // await より先に終了処理が始まり得る。Datagram の drain 中は state が active のまま。
    // この仕様は将来の版で変わり得る。まだ生きている旧購読を、この候補のために切らない。
    if (
      subscriber.state !== "active" ||
      (subscriber instanceof SubscriberImpl && subscriber.isDrainingPublishDone)
    ) {
      source.discard();
      if (subscriber.state === "active") await subscriber.unsubscribe();
      throw new Error(
        `cannot switch video track to '${target.name}': subscription ended before adoption`,
      );
    }
    const previous = this.trackSubscriptions.videoSubscriber;
    if (!source.activate(subscriber)) {
      if (subscriber.state === "active") await subscriber.unsubscribe();
      throw new Error("video track switch superseded or stopped");
    }
    lifecycle.ready(subscriber);
    // 切替先の Track Properties が揃うまで、先着した Object は復号しない。
    // 旧購読の解除はデコーダの構成を待たずに始める (解除の失敗は切替の失敗として伝える)。
    await Promise.all([
      source.isCurrent() ? this.applyInitialVideoConfig() : undefined,
      previous !== null && previous !== subscriber ? previous.unsubscribe() : undefined,
    ]);
  }

  /**
   * track を購読する MOQT の Track Namespace を決める (draft-02 §5.2.2)
   *
   * §5.2.2: If the track namespace is not declared within a track object, then the track MUST
   * inherit the Track Namespace of the catalog track, that is, the Track Namespace under which
   * the catalog itself was subscribed. A namespace declared in a track object replaces (and does
   * not extend) any inherited namespace.
   *
   * @param track - 購読対象の track
   * @returns SUBSCRIBE に渡す Track Namespace フィールド列
   */
  private resolveTrackNamespace(track: MediaSubscriberTrack): string[] {
    return resolveCatalogTrackNamespace(track, this.options.namespace);
  }

  private prepareTrackEnd(
    session: Session,
    kind: "audio" | "video",
    namespace: string[],
    trackName: string,
    generation: number,
    watchImmediately = true,
    ownsVideoSource?: () => boolean,
  ): { end: (done: PublishDoneInfo) => void; ready: (subscriber: Subscriber) => void } {
    const watchRepublish = () =>
      this.options.resumeOnRepublish
        ? this.enableRepublishHandoff(session, kind, namespace, trackName, generation)
        : null;
    let handoff = watchImmediately ? watchRepublish() : null;
    let primary: Subscriber | null = null;
    let ended = false;
    const endPrimary = () => {
      if (primary !== null && ended) {
        handoff?.endPrimary(primary.largestReceivedLocation ?? primary.largestLocation);
      }
    };
    return {
      end: (done) => {
        if (this.closed || generation !== this.sessionGeneration) return;
        if (primary !== null && ownsVideoSource?.() === false) return;
        if (ownsVideoSource?.()) {
          this.clearInitialVideoFill();
          this.clearVideoOrdering();
        }
        ended = true;
        this.handlePublishDone(done);
        endPrimary();
      },
      ready: (subscriber) => {
        if (this.closed || generation !== this.sessionGeneration) return;
        if (ownsVideoSource?.() === false) return;
        // 映像切替では、切替先の購読が確立してから復帰先も切り替える。
        if (!watchImmediately) handoff = watchRepublish();
        primary = subscriber;
        if (kind === "video" && ended) {
          this.clearInitialVideoFill();
          this.clearVideoOrdering();
        }
        endPrimary();
      },
    };
  }

  private enableRepublishHandoff(
    session: Session,
    kind: "audio" | "video",
    namespace: string[],
    trackName: string,
    generation: number,
  ): PublishedTrackHandoff {
    const video = kind === "video";
    const handoff = new PublishedTrackHandoff({
      requireNewGroup: video,
      bufferLeadingDeltas: video && this.videoObjectOrderer !== null,
      canStart: video ? isIndependentVideoObject : () => true,
      onResume: (subscriber) => this.resumePublishedTrack(kind, subscriber),
      onObject: (object, delivery, receivedAtMs?: number) => {
        if (video) this.receiveVideoObject(object, receivedAtMs);
        else this.receiveAudioObject(object, delivery);
      },
      ...(video
        ? {
            // 待機候補は Group 配送だと引き継ぎ時に受信時刻を渡さないため、届いた時点で
            // 受信から表示までの計測用に元の時刻を残す
            onStandbyObject: (object, receivedAtMs) => {
              if (!this.videoArrivalMs.has(object)) {
                this.videoArrivalMs.set(object, receivedAtMs);
              }
            },
            onSubgroupEnd: (end) => this.receiveVideoSubgroupEnd(end),
          }
        : {}),
      onEnd: (done) => {
        if (video) this.clearVideoOrdering();
        this.handlePublishDone(done);
      },
      onError: (error) => this.callbacks.onError?.(error),
    });
    this.republishRoutes.get(kind)?.handoff.reset();
    this.republishRoutes.set(kind, { key: fullTrackNameKey(namespace, trackName), handoff });
    const namespaceKey = fullTrackNameKey(namespace, "");
    if (!this.republishSubscriptions.has(namespaceKey)) {
      this.republishSubscriptions.set(namespaceKey, null);
      void this.watchRepublishNamespace(session, namespace, namespaceKey, generation);
    }
    return handoff;
  }

  private async watchRepublishNamespace(
    session: Session,
    namespace: string[],
    namespaceKey: string,
    generation: number,
  ): Promise<void> {
    const isCurrent = () => !this.closed && generation === this.sessionGeneration;
    const candidates = new WeakMap<SubscribeCallbacks, ReturnType<PublishedTrackHandoff["open"]>>();
    const token = session.setupAuthorizationToken;
    try {
      const subscription = await session.subscribeTracks(
        namespace,
        {
          onPublish: (suffix, name) => {
            if (!isCurrent()) return null;
            const key = fullTrackNameKey([...namespace, ...suffix], name);
            const route = [...this.republishRoutes.values()].find((entry) => entry.key === key);
            if (route === undefined) return null;
            const candidate = route.handoff.open();
            const callbacks: SubscribeCallbacks = {
              object: candidate.object,
              datagram: (object) => candidate.object(object, "datagram"),
              subgroupEnd: candidate.subgroupEnd,
              end: candidate.end,
              error: candidate.error,
            };
            candidates.set(callbacks, candidate);
            return callbacks;
          },
          onPublishEstablished: (_suffix, _name, subscriber, callbacks) => {
            if (isCurrent()) candidates.get(callbacks)?.establish(subscriber);
          },
          goaway: (uri) => this.notifyGoaway(uri),
        },
        token === undefined ? undefined : { authorizationToken: token },
      );
      if (!isCurrent()) await subscription.unsubscribe();
      else this.republishSubscriptions.set(namespaceKey, subscription);
    } catch (error) {
      if (!isCurrent()) return;
      this.republishSubscriptions.delete(namespaceKey);
      this.callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private resumePublishedTrack(kind: "audio" | "video", subscriber: Subscriber): void {
    this.trackSubscriptions.adopt(kind, subscriber);
    if (kind === "audio") {
      this.audioCatchUpGate.reset();
      this.audioDecodeOrder?.discardPending();
      this.audioJitterBuffer?.clear();
      this.audioPreDecodeStage?.stop();
      this.audioConfigLocation.reset();
      const interrupted = this.audioConfigChange !== null || this.audioInitialConfigPending;
      this.audioConfigChange = null;
      this.takePendingAudioObjects();
      this.audioInitialConfigPending = true;
      void this.applyInitialAudioConfig(interrupted).catch((error: unknown) => {
        this.callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
      });
      return;
    }
    const track = this.videoTrackInfo;
    if (track === null) return;
    this.beginVideoSource(Symbol(track.name), track, true);
    void this.applyInitialVideoConfig().catch((error: unknown) => {
      this.callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
    });
  }

  private clearInitialVideoFill(): void {
    this.videoInitialFill = null;
    if (this.videoInitialFillTimer !== null) clearTimeout(this.videoInitialFillTimer);
    this.videoInitialFillTimer = null;
  }

  private startInitialVideoFill(subscriber: Subscriber): void {
    const fill = this.videoInitialFill;
    if (fill === null) return;
    this.videoCatchUpGate.setBoundary(subscriber.largestLocation);
    this.releaseInitialVideoFill(fill.start(subscriber.largestLocation));
    if (this.videoInitialFill === fill && fill.pending) {
      this.videoInitialFillTimer = setTimeout(() => {
        if (this.videoInitialFill !== fill) return;
        fill.abandon();
        this.releaseInitialVideoFill([]);
      }, VIDEO_INITIAL_FILL_ABANDON_TIMEOUT_MS);
    }
  }

  private releaseInitialVideoFill(
    objects: readonly ReceivedVideoObject[],
    nowMs = performance.now(),
  ): void {
    if (this.closed || this.activeDisposals > 0) return;
    const source = this.activeVideoSource;
    const orderer = this.videoObjectOrderer;
    for (const received of objects) {
      if (source !== this.activeVideoSource) return;
      const { object } = received;
      if (orderer === null) {
        this.handleVideoObject(object);
        continue;
      }
      const metadata = {
        isKeyFrame: isIndependentVideoObject(object),
        priorObjectIdGap: priorObjectIdGapOf(object.properties),
      };
      if (object.fillDelivered) {
        // 補完の順序は fill 側で確定済み。履歴の実在する連続位置だけをライブへ引き継ぐ。
        orderer.observeFill(received, metadata);
        this.handleVideoObject(object);
      } else {
        this.releaseVideoOrderResult(orderer.push(received, metadata, nowMs));
      }
    }
    if (source !== this.activeVideoSource) return;
    this.scheduleVideoOrdering();
    const fill = this.videoInitialFill;
    if (fill === null || fill.pending) return;
    if (this.videoInitialFillTimer !== null) clearTimeout(this.videoInitialFillTimer);
    this.videoInitialFillTimer = null;
    if (fill.takeCancelRequest()) this.trackSubscriptions.videoSubscriber?.cancelInitialFill?.();
  }

  private receiveVideoObjects(objects: readonly ReceivedVideoObject[], nowMs?: number): void {
    const fill = this.videoInitialFill;
    this.releaseInitialVideoFill(
      fill === null
        ? objects.filter(({ object }) => !object.fillDelivered)
        : objects.flatMap((received) => fill.push(received)),
      nowMs,
    );
  }

  /**
   * メディアトラックを subscribe する
   *
   * @param startGeneration start の開始時に捕捉した世代番号 (解放が先行していないかの検査用)
   */
  private async subscribeMediaTracks(startGeneration: number): Promise<void> {
    if (!this.session) {
      throw new Error("session not connected");
    }

    // 復号前の遅延の段の上限超過も購読期間あたり 1 回だけにするため、前の購読期間の
    // 通知済みフラグをここで解除する
    this.resetPreDecodeOverflowNotifications();

    // §4.4.3: 暗号化された track は復号してからデコーダへ渡す MUST。復号実装が無いため、
    // 暗号化 track をそのままデコーダへ流さないよう購読を拒否する
    for (const track of [this.audioTrackInfo, this.videoTrackInfo]) {
      if (track !== null && track.encryptionScheme !== undefined) {
        throw new Error(
          `cannot subscribe track '${track.name}': encrypted tracks require decryption support (moq-secure-objects) per §4.4`,
        );
      }
    }

    // 音声サブスクライバー
    if (this.audioTrackInfo) {
      const trackName = this.audioTrackInfo.name;
      const namespace = this.resolveTrackNamespace(this.audioTrackInfo);
      const lifecycle = this.prepareTrackEnd(
        this.session,
        "audio",
        namespace,
        trackName,
        startGeneration,
      );
      // 購読を始めるたびに前の購読の境界を消す。新しい SUBSCRIBE_OK の LARGEST_OBJECT を
      // 設定するまでの Object を、前の購読の境界で捨てない
      this.audioCatchUpGate.reset();
      // 購読要求より前に保留を有効化し、購読確立前後に届く Object を落とさない
      // (初期 configure は購読確立直後に適用する)。上限超過の通知はキューごとに
      // 購読期間あたり 1 回だけにするため、前の購読期間の通知済みフラグをここで解除する
      this.audioInitialConfigPending = true;
      this.pendingAudioQueueState.overflowNotified = false;
      // 解放が先行していれば、購読要求も出さない (解放で session は切り離し済み。
      // トークンの解決は await を挟むため、その間の解放も assertNotDisposed で検査する)
      const audioSubscriber = await this.trackSubscriptions.subscribeAudio(
        this.session,
        namespace,
        trackName,
        {
          object: (obj) => this.receiveAudioObject(obj, "subgroup"),
          // draft-ietf-moq-transport-23 §11.2: Datagram で届いた音声も同じ処理へ流し、経路だけを
          // 数える。順序が保証されないため、LOC の Opus は配送方法によらず復号前に順序を守る。
          datagram: (obj) => this.receiveAudioObject(obj, "datagram"),
          end: lifecycle.end,
          error: (error) => this.callbacks.onError?.(error),
          // リクエストストリームの GOAWAY もアプリへ渡す (直前と同じ URI のときだけ抑止する)
          goaway: (newSessionUri) => this.notifyGoaway(newSessionUri),
        },
        {
          authInfo: this.audioTrackInfo.authInfo,
          getAuthorizationToken: this.options.getAuthorizationToken,
          setupAuthorizationToken: this.session?.setupAuthorizationToken,
          rendezvousTimeout: this.rendezvousTimeout,
          assertNotDisposed: () => this.assertStartNotDisposed(startGeneration),
        },
      );
      // 購読の await 中に解放が先行していれば、初期 configure の適用も映像側の購読も行わない
      // (確立した購読は start の巻き戻しが解除する)
      this.assertStartNotDisposed(startGeneration);
      // SUBSCRIBE_OK の LARGEST_OBJECT を cache の境界にする。これ以前の位置の音声 Object は
      // 購読より前に publish された分であり、復号へ渡さない (src/catchUpGate.ts)。
      // LARGEST_OBJECT が省略された (null の) ときは全 Object を live として扱う
      this.audioCatchUpGate.setBoundary(audioSubscriber.largestLocation);
      // draft-ietf-moq-loc-05 Table 1: AUDIO_CONFIG は Track Property でも届く。
      // 購読確立直後に初期 configure へ反映し、保留していた Object を到着順に処理する
      // (media ごとに行う。音声の適用が映像の SUBSCRIBE_OK 待ちにならないようにする)
      await this.applyInitialAudioConfig();
      // 適用の await 中に解放が先行していれば、映像側の購読も進めない
      this.assertStartNotDisposed(startGeneration);
      lifecycle.ready(audioSubscriber);
    }

    // 映像サブスクライバー
    if (this.videoTrackInfo) {
      const track = this.videoTrackInfo;
      // 初回は setupDecoders が用意したデコーダを使う。
      const source = this.prepareVideoSource(track, startGeneration, false);
      this.assertStartNotDisposed(startGeneration);
      source.activate();
      const trackName = track.name;
      const namespace = this.resolveTrackNamespace(track);
      const lifecycle = this.prepareTrackEnd(
        this.session,
        "video",
        namespace,
        trackName,
        startGeneration,
        true,
        source.isCurrent,
      );
      const fill = this.options.video?.initialFill
        ? new VideoInitialFill(isIndependentVideoObject, {
            deferLiveOrder: this.videoObjectOrderer !== null,
          })
        : null;
      this.videoInitialFill = fill;

      // 解放が先行していれば、購読要求も出さない (解放で session は切り離し済み。
      // トークンの解決は await を挟むため、その間の解放も assertNotDisposed で検査する)
      const videoSubscriber = await this.trackSubscriptions.subscribeVideo(
        this.session,
        namespace,
        trackName,
        {
          object: source.object,
          subgroupEnd: source.subgroupEnd,
          end: lifecycle.end,
          ...(fill === null
            ? {}
            : {
                fillEnd: () => {
                  if (this.videoInitialFill === fill) this.releaseInitialVideoFill(fill.finish());
                },
                fillError: () => {
                  if (this.videoInitialFill !== fill) return;
                  fill.abandon();
                  this.releaseInitialVideoFill([]);
                },
              }),
          error: (error) => {
            if (source.isCurrent()) this.callbacks.onError?.(error);
          },
          // リクエストストリームの GOAWAY もアプリへ渡す (直前と同じ URI のときだけ抑止する)
          goaway: (newSessionUri) => {
            if (source.isCurrent()) this.notifyGoaway(newSessionUri);
          },
        },
        {
          ...(fill === null ? {} : VIDEO_INITIAL_FILL_OPTIONS),
          authInfo: track.authInfo,
          getAuthorizationToken: this.options.getAuthorizationToken,
          setupAuthorizationToken: this.session?.setupAuthorizationToken,
          rendezvousTimeout: this.rendezvousTimeout,
          assertNotDisposed: () => this.assertStartNotDisposed(startGeneration),
        },
      );
      // 購読の await 中に解放が先行していれば、初期 configure の適用も行わない
      // (確立した購読は start の巻き戻しが解除する)
      this.assertStartNotDisposed(startGeneration);
      // draft-ietf-moq-loc-05 Table 1: VIDEO_CONFIG は Track Property でも届く
      await this.applyInitialVideoConfig();
      // 適用の await 中に解放が先行していれば、start を "active" にしない
      this.assertStartNotDisposed(startGeneration);
      this.startInitialVideoFill(videoSubscriber);
      lifecycle.ready(videoSubscriber);
    }
  }

  /**
   * SUBSCRIBE_OK の Track Property の AUDIO_CONFIG を初期 configure に反映する
   *
   * draft-ietf-moq-loc-05 §2.3.3.1: AUDIO_CONFIG は Track Property でも届く。
   * 適用に失敗した場合は onError を通知し、lastAppliedAudioConfig は更新しない
   * (audioDecoderConfigured は true のままにし、後続 Object の reconfigure 経路で再試行する)。
   * 成否にかかわらず保留中の Object は到着順に処理する (失敗時は保留していた最初の Object が
   * 再構成で捨てられ、その再構成が成功すれば以降の Object が復号される)。
   * 閉じた購読 (close() の同期部分で立つ closed) では configure を発行せず、保留分の解放だけを
   * 行う (解放は await を挟むため、購読の確立が close() の後に解決すると閉じた後にここへ来る)。
   */
  private async applyInitialAudioConfig(interrupted = false): Promise<void> {
    const source = this.trackSubscriptions.audioSubscriber;
    try {
      // 閉じた後は configure を発行しない (閉じた後に復号器を作り直さない)。解放は await を
      // 挟むため、購読の確立が close() の後に解決すると閉じた後にここへ来る。
      // 保留分の解放は finally が行う (復号はハンドラの閉状態の判定が捨てる)
      if (this.closed) {
        return;
      }
      // LOCMAF は setupDecoders が CMAF Header の設定で構成済みである。LOC の Track
      // Property の AUDIO_CONFIG で上書きしない。保留分は finally で解放する
      if (this.audioLocmaf !== null) {
        return;
      }
      const config =
        this.audioDescriptionRequired !== false
          ? readLocAudioObject(source?.trackProperties, undefined, true).description?.data
          : undefined;
      if (
        interrupted ||
        (config !== undefined && !isSameCodecDescription(this.lastAppliedAudioConfig, config))
      ) {
        // 再配信で旧 Object の構成が進行中なら、旧構成が後から公開されないよう再設定する。
        await this.reconfigureAudioDecoder((config ?? this.lastAppliedAudioConfig)?.slice());
      }
    } finally {
      if (this.trackSubscriptions.audioSubscriber === source) this.releasePendingAudioObjects();
    }
  }

  /**
   * SUBSCRIBE_OK の Track Property の VIDEO_CONFIG を初期 configure に反映する
   *
   * draft-ietf-moq-loc-05 §2.3.2.1: VIDEO_CONFIG は Track Property でも届く。
   * 適用に失敗した場合は onError を通知し、lastAppliedVideoConfig は更新しない
   * 同じ失敗した構成は繰り返さず、異なる構成なら再試行する。
   * 成否にかかわらず保留中の Object を解放し、再構成に成功した最初のキーも復号へ渡す。
   * 閉じた購読 (close() の同期部分で立つ closed) では configure を発行せず、保留分の解放だけを
   * 行う (解放は await を挟むため、購読の確立が close() の後に解決すると閉じた後にここへ来る)。
   */
  private async applyInitialVideoConfig(): Promise<void> {
    const source = this.activeVideoSource;
    try {
      if (this.closed || this.activeDisposals > 0) return;
      // LOCMAF は setupDecoders が CMAF Header の設定で構成済みである。LOC の Track
      // Property の VIDEO_CONFIG を適用しない。再配信で decoder が作り直された場合だけ
      // 現在の CMAF Header の設定で構成し直す
      if (this.videoLocmaf !== null) {
        if (!this.videoDecoderConfigured) {
          await this.reconfigureVideoDecoder(undefined);
        }
        return;
      }
      const config = LOC.resolveVideoProperties(
        this.trackSubscriptions.videoSubscriber?.trackProperties,
        undefined,
      ).config;
      // トラック切替や再配信では、VIDEO_CONFIG が無くても新しいトラックのデコーダを構成する。
      if (
        !this.videoDecoderConfigured ||
        (config !== undefined && !this.isSameAppliedVideoConfig(config))
      ) {
        await this.reconfigureVideoDecoder(config?.slice());
      }
    } finally {
      // 旧構成の完了で、新しい購読の初期保留を解かない。
      if (source === this.activeVideoSource) this.releasePendingVideoObjects();
    }
  }

  /**
   * 初期 configure の完了まで保留するキューへ Object を積む
   *
   * 上限の判定と破棄をこの 1 箇所に閉じる (呼び出し側は保留中かどうかだけを見る)。
   * バイト数は受信統計の bytesReceived と同じ定義 (payload と properties の長さの合計) で
   * 数える (MoqtObject 自体と Object 1 件あたりの固定費は件数の上限が抑える)。
   * 上限を超えた Object は保持せず破棄し、受信統計にも数えない (保留中の Object を
   * 数えていないのと同じ扱いにする)。超過は onError で通知するが、Object ごとに
   * 通知すると呼び出し側のログとエラー処理を圧迫するため、キューごとに購読期間あたり
   * 1 回だけ通知する。通知済みフラグは購読の開始と、各トラックの保留を破棄する際に戻す。
   *
   * @param kind どちらの media のキューか (通知の文言に使う)
   * @param obj 保留するか破棄するかを判定する Object
   * @param delivery 到着経路。既定値は置かない (映像も呼び出し側が "subgroup" を明示する。
   *   既定値にすると、到着していない経路の値を暗黙に記録してしまう)
   * @param arrivalWallClockMs 音声 Object の到着時刻 (Unix epoch ミリ秒)。復号前の遅延を
   *   挟んでも入力の遅れを測れるように、保留を経由しても失わない。音声では必須であり、
   *   既定値は置かない (復号へ渡した時刻を到着時刻として黙って記録しないため)
   */
  private holdPendingObject(
    kind: "audio",
    obj: MoqtObject,
    delivery: AudioDelivery,
    arrivalWallClockMs: number,
    configurationOnly?: boolean,
    drainFlushed?: boolean,
    packetBuffered?: boolean,
    receivedCounted?: boolean,
  ): void;
  private holdPendingObject(kind: "video", obj: MoqtObject, delivery: AudioDelivery): void;
  private holdPendingObject(
    kind: "audio" | "video",
    obj: MoqtObject,
    delivery: AudioDelivery,
    arrivalWallClockMs?: number,
    configurationOnly?: boolean,
    drainFlushed?: boolean,
    packetBuffered?: boolean,
    receivedCounted?: boolean,
  ): void {
    const isAudio = kind === "audio";
    // 件数はどちらのキューも配列の長さで見る (音声のキューだけが到着経路を持つ)
    const queued = isAudio ? this.pendingAudioObjects.length : this.pendingVideoObjects.length;
    const state = isAudio ? this.pendingAudioQueueState : this.pendingVideoQueueState;
    const limit =
      !isAudio && this.videoConfigObject !== null
        ? this.boundedVideoQueueOptions
        : this.pendingObjectQueueOptions;
    // バイト数は受信統計の bytesReceived と同じ定義 (payload と properties の長さの合計) で
    // 数える。properties を数えないと、payload 0 バイトで properties が大きい Object が
    // バイト上限に触れずに保持され続ける
    const bytes = state.bytes + moqtObjectBufferedBytes(obj);
    // 上限 0 以下は無制限を意味する (ConnectOptions.dataStreamMaxBufferBytes と同じ規約)。
    // 上限ちょうどの保持は許し、超える Object だけを破棄する
    const objectsOver = limit.maxObjects > 0 && queued >= limit.maxObjects;
    const bytesOver = limit.maxBytes > 0 && bytes > limit.maxBytes;
    if (objectsOver || bytesOver) {
      if (!state.overflowNotified) {
        state.overflowNotified = true;
        this.callbacks.onError?.(
          new Error(
            // 件数とバイト数は破棄するこの Object を含めた値にする (保持済みの分だけではない)
            `${kind} pending object queue overflow: maxObjects=${limit.maxObjects}, maxBytes=${limit.maxBytes}, objects=${queued + 1}, bytes=${bytes}`,
          ),
        );
      }
      return;
    }
    if (isAudio) {
      if (arrivalWallClockMs === undefined) {
        // 型のオーバーロードで防いでいるが、実装へ抜けた場合は到着時刻を偽装しない
        throw new Error("audio pending object requires arrivalWallClockMs");
      }
      this.pendingAudioObjects.push({
        object: obj,
        delivery,
        arrivalWallClockMs,
        ...(configurationOnly ? { configurationOnly } : {}),
        ...(drainFlushed ? { drainFlushed } : {}),
        ...(packetBuffered ? { packetBuffered } : {}),
        ...(receivedCounted ? { receivedCounted } : {}),
      });
    } else {
      this.pendingVideoObjects.push(obj);
    }
    state.bytes = bytes;
  }

  /**
   * 復号前の遅延の段の上限超過の通知済みフラグを解除する
   *
   * 購読の開始で呼ぶ。解放が途中で失敗して再 start した場合も、新しい購読期間で改めて
   * 1 回通知できるようにする。
   */
  private resetPreDecodeOverflowNotifications(): void {
    this.audioPreDecodeStage?.resetOverflowNotification();
    this.videoPreDecodeStage?.resetOverflowNotification();
  }

  /** 保留中の Audio Object を到着順に処理する */
  private releasePendingAudioObjects(): void {
    this.audioInitialConfigPending = false;
    for (const pending of this.takePendingAudioObjects()) {
      this.handleAudioObject(pending.object, pending.delivery, pending.arrivalWallClockMs);
    }
  }

  private takePendingAudioObjects(): PendingAudioObject[] {
    const pending = this.pendingAudioObjects;
    this.pendingAudioObjects = [];
    this.pendingAudioQueueState.bytes = 0;
    return pending;
  }

  /** 保留中の Video Object を到着順に処理する */
  private releasePendingVideoObjects(): void {
    this.videoInitialConfigPending = false;
    const source = this.activeVideoSource;
    for (const obj of this.takePendingVideoObjects()) {
      if (source !== this.activeVideoSource) return;
      this.handleVideoObject(obj);
    }
  }

  private takePendingVideoObjects(): MoqtObject[] {
    const pending = this.pendingVideoObjects;
    this.pendingVideoObjects = [];
    this.pendingVideoQueueState.bytes = 0;
    return pending;
  }

  /**
   * PUBLISH_DONE による購読の終了を購読の失敗として通知する
   *
   * エラーを示す Status Code のときだけ onError を呼ぶ。正常終了 (TRACK_ENDED 等) では何も
   * しない。購読の終了そのものは SubscribeCallbacks.end が受け取っており、ここでは高レベル
   * API の契約に合わせて失敗として伝える。判定は resolvePublishDoneError が持つ。
   */
  private handlePublishDone(publishDone: PublishDoneInfo): void {
    const error = resolvePublishDoneError(publishDone);
    if (error !== null) {
      this.callbacks.onError?.(error);
    }
  }

  /**
   * Catalog オブジェクトを処理する
   *
   * 受信失敗後の遅延オブジェクトは無害化のため破棄する
   * (fill / live のコールバック登録に解除手段がないため。
   * こちらが catalog 更新と onCatalog 発火の抑止を担う)。
   */
  private handleCatalogObject(obj: MoqtObject): Promise<void> {
    // §12.1: GZIP の展開は非同期である。catalog の Object は順序に意味があるため、
    // 展開と適用を 1 本の Promise チェーンに直列化して順序を保つ。
    // 無圧縮 (property 無し) は同期のまま適用し、既存の同期経路の呼び出し規約を保つ
    let compression: ReturnType<typeof resolveObjectCompression>;
    let trackProperties: ReadonlyArray<Property>;
    let objectProperties: ReadonlyArray<Property>;
    try {
      trackProperties = this.catalogSubscriber?.trackProperties ?? [];
      objectProperties =
        obj.properties === undefined
          ? []
          : decodeObjectPropertiesTolerant(obj.properties).properties;
      assertCompressionScope(trackProperties, objectProperties);
      // Object property が無いときだけ Track property を使う。Object property の値が未知なら
      // undefined のまま返し、未対応として拒否する (§12.1)
      const hasObjectCompression = objectProperties.some(
        (property) => property.id === MSFPropertyId.MSF_COMPRESSION,
      );
      compression = hasObjectCompression
        ? resolveObjectCompression(objectProperties)
        : resolveTrackCompression(trackProperties);
    } catch (error) {
      this.catalogReceiveFailed = true;
      this.callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
      return Promise.resolve();
    }
    if (compression === undefined) {
      // §12.1: 未対応のアルゴリズムの payload は処理しない MUST
      this.catalogReceiveFailed = true;
      this.callbacks.onError?.(
        new Error("unsupported MSF_COMPRESSION algorithm: must not process the payload per §12.1"),
      );
      return Promise.resolve();
    }
    if (compression === "none") {
      // 無圧縮は同期のまま適用する
      this.applyCatalogPayload(obj, obj.payload);
      return Promise.resolve();
    }
    this.catalogObjectChain = this.catalogObjectChain
      .then(async () => {
        const payload = await decompressObjectPayload(
          obj.payload,
          trackProperties,
          objectProperties,
        );
        this.applyCatalogPayload(obj, payload);
      })
      .catch((error: unknown) => {
        const reported = error instanceof Error ? error : new Error(String(error));
        this.catalogReceiveFailed = true;
        this.callbacks.onError?.(reported);
      });
    return this.catalogObjectChain;
  }

  /**
   * 展開済みの payload を catalog として適用する (§5)
   *
   * 展開の有無にかかわらず、適用そのものは同期で行う。
   */
  private applyCatalogPayload(obj: MoqtObject, payload: Uint8Array): void {
    if (this.catalogReceiveFailed) {
      return;
    }
    // §5: すべての catalog object は Subgroup 0 に載せる MUST。Subgroup を解決できない
    // (fill 由来など) 場合は判定しない
    if (obj.subgroupId !== undefined && obj.subgroupId !== 0n) {
      this.callbacks.onError?.(
        new Error(
          `invalid catalog object: catalog updates must be mapped to MOQT Subgroup 0 per §5, got Subgroup ${obj.subgroupId}`,
        ),
      );
      return;
    }

    const namespace = this.options.namespace;
    const result = processCatalogPayload(this.receivedCatalog, payload, {
      ...(namespace.length === 0 ? {} : { catalogNamespace: namespace.join("/") }),
      ...(this.options.catalogVariables === undefined
        ? {}
        : { variables: this.options.catalogVariables }),
    });

    if (result.kind === "error") {
      this.callbacks.onError?.(result.error);
      return;
    }

    if (result.kind === "ignored") {
      return;
    }

    // §5: The first Object (with Object ID 0) in any Group in a catalog track MUST hold an
    // independent copy of the catalog. All subsequent Objects within that Group (Object IDs
    // >= 1) MUST hold a delta update.
    if (obj.objectId === 0n && result.kind === "delta") {
      this.callbacks.onError?.(
        new Error(
          "invalid catalog object: Object ID 0 in a Group must hold an independent catalog per §5",
        ),
      );
      return;
    }
    if (obj.objectId > 0n && result.kind === "full") {
      this.callbacks.onError?.(
        new Error(
          "invalid catalog object: Objects after Object ID 0 in a Group must hold a delta update per §5",
        ),
      );
      return;
    }

    // full / delta: 適用後カタログで置換し onCatalog を発火する
    this.receivedCatalog = result.catalog;
    this.callbacks.onCatalog?.(this.receivedCatalog);
    this.catalogSubscription.tryResolveCatalog();
  }

  /**
   * 音声 Object が cache の境界より後 (live) かを判定する
   *
   * 境界以前の Object は relay の cache から届いた分であり、復号へ渡さず捨てる
   * (src/catchUpGate.ts)。捨てた数は統計 (`catchUpObjectsSkipped`) に残す。境界が無い
   * (LARGEST_OBJECT が省略された) 購読では全 Object を live として扱う。
   *
   * 受信の入口だけでなく初期 configure の保留から解放するときにも判定する。購読の確立前に
   * 保留した Object は、境界が設定された後の解放で初めて cache かどうかが決まるためである。
   *
   * @param obj - 判定する音声 Object
   * @returns 復号へ渡してよい (live) か
   */
  private admitAudioObjectByCatchUp(obj: MoqtObject): boolean {
    const decision = this.audioCatchUpGate.evaluate({
      group: obj.groupId,
      object: obj.objectId,
    });
    if (decision.live) return true;
    this.audioStats.catchUpObjectsSkipped++;
    return false;
  }

  /**
   * 受信した音声 Object を受け取る
   *
   * SUBSCRIBE_OK の LARGEST_OBJECT 以前の位置の Object は relay の cache から届いた分で
   * あり、復号へ渡さず捨てる (src/catchUpGate.ts)。共有の時間軸へ古い TIMESTAMP を混ぜると、
   * 基準の遅れを取り直して遅延が跳ねるためである。境界が無い (LARGEST_OBJECT が省略された)
   * 購読では全 Object を live として扱う。
   *
   * 同じ Object の 2 回目は捨てる。音声は既定で datagram で届き、再送されない (RFC 9221)
   * ため、経路の損失に備えて配信側が同じ Object を 2 回送ることがある (devtools の
   * `audioRedundancy=2`)。ここで捨てるのは、保留キュー (`holdPendingObject`) からの
   * 再投入は同じ Object であっても 2 回目ではないためである
   */
  private receiveAudioObject(obj: MoqtObject, delivery: AudioDelivery): void {
    // 停止の解放中に届いた Object は捨てる。復号前の段や復号へ渡すと、drain が終わった後に
    // 予約が増え、閉じた AudioContext への予約や統計の取りこぼしになる
    if (this.audioReceiveStopped) return;
    // 音声のない境界通知は、重複除去にも復号器にも入れない。
    if (!hasAudioPayload(obj)) return;
    // 購読より前に publish された cache の音声は復号へ渡さない。境界より後の最初の
    // Object から live として扱う
    if (!this.admitAudioObjectByCatchUp(obj)) return;
    if (this.recentAudioObjects.remember({ group: obj.groupId, object: obj.objectId })) return;
    // 到着時刻は復号前の遅延を挟んでも失わないよう、受信の入口で 1 回だけ測る
    this.handleAudioObject(obj, delivery, performance.timeOrigin + performance.now());
  }

  /**
   * 音声 Object を復号前の遅延の段へ積む (遅延なしならそのまま復号する)
   *
   * 初期 configure の完了までは保留キューに入れ、復号できる状態になってから遅延の段へ
   * 移す。こうすると、遅延の起点が「復号へ渡せる状態になった時点」になり、configure の
   * 待ち時間を遅延として二重に数えない。
   *
   * @param obj - 受信した Object
   * @param delivery - 到着経路
   * @param arrivalWallClockMs - Object の到着時刻 (Unix epoch ミリ秒)。受信の入口
   *   (`receiveAudioObject`) と保留からの解放は必ず明示して渡す。既定値は購読の内部から
   *   直接この関数を呼ぶ経路 (テストを含む) だけが使い、受信の入口の値の代わりにはしない
   */
  private handleAudioObject(
    obj: MoqtObject,
    delivery: AudioDelivery,
    arrivalWallClockMs: number = performance.timeOrigin + performance.now(),
  ): void {
    // 閉じた後と停止の要求後は統計も decode も進めない。解放は await を挟むため、state の
    // "closed" だけでは解放の途中 (decoder の参照を切る前) に届いた Object を判定できない
    if (this.closed) return;
    if (this.audioReceiveStopped) return;
    // 初期 configure の完了まで保留していた Object も、解放の時点の境界で選別する
    if (!this.admitAudioObjectByCatchUp(obj)) return;
    // 初期 configure (Track Property の AUDIO_CONFIG) の完了まで保留する
    // (上限を超えた Object は holdPendingObject が保持せず破棄する)
    if (this.audioInitialConfigPending) {
      this.holdPendingObject("audio", obj, delivery, arrivalWallClockMs);
      return;
    }
    if (!this.audioDecoder) return;
    const item = { object: obj, delivery, arrivalWallClockMs };
    if (this.audioPreDecodeStage === null) this.submitAudioObject(item);
    else this.audioPreDecodeStage.push(item);
  }

  /** 設定された保持を終えた後も、既存の再生期限を越えて順序回復を待たない。 */
  private submitAudioObject(item: PendingAudioObject): void {
    // 停止の flush で流した Object は、jitter buffer を挟んでも drain の待ちに数える
    const submitted = this.capturingAudioDrainFlush ? { ...item, drainFlushed: true } : item;
    if (this.audioDecodeOrder === null) {
      this.enqueueAudioForDecode(submitted);
    } else this.audioDecodeOrder.push(submitted, this.capturingAudioDrainFlush);
  }

  private decodeOrderedAudioObject(item: PendingAudioObject): void {
    try {
      this.enqueueAudioForDecode(item);
    } catch (error) {
      this.notifyPreDecodeDueError(error);
    }
  }

  /**
   * 復号順が確定した音声 Object を、パケットレベル jitter buffer へ入れるか即座に復号する
   *
   * 標準 LOC の壁時計 TIMESTAMP を持つ音声だけを jitter buffer へ入れる。メディア時刻や
   * TIMESTAMP を持たない音、LOCMAF、遅着した設定更新は従来どおり即座に復号する。設定更新は
   * 溜まっている古い設定のパケットを先に流してから適用する。
   *
   * @param item - 復号順が確定した Object
   */
  private enqueueAudioForDecode(item: PendingAudioObject): void {
    const buffer = this.audioJitterBuffer;
    if (item.configurationOnly === true) {
      buffer?.flush();
    }
    if (
      buffer === null ||
      item.configurationOnly === true ||
      this.audioLocmaf !== null ||
      this.audioDecodeOrder === null
    ) {
      this.decodeAudioObjectSafely(item);
      return;
    }
    const fallbackToTrackConfig = this.lastAppliedAudioConfig === null;
    const { mediaTime } = readLocAudioObject(
      this.trackSubscriptions.audioSubscriber?.trackProperties,
      item.object.properties,
      fallbackToTrackConfig,
    );
    if (mediaTime === null || mediaTime.kind !== "wallClock") {
      this.decodeAudioObjectSafely(item);
      return;
    }
    const timestampMicros = mediaTime.timestampMicroseconds;
    const arrivalWallClockMs = performance.timeOrigin + performance.now();
    this.recordAudioObjectReceived(item.object, item.delivery);
    this.playout.observeAudioPacket(timestampMicros, arrivalWallClockMs);
    buffer.insert({
      timestampMicros,
      arrivalWallClockMs,
      flushed: item.drainFlushed === true,
      bytes: moqtObjectBufferedBytes(item.object),
      value: { item, timestampMicros },
    });
  }

  /** jitter buffer が再生時刻に合わせて取り出したパケットを復号へ渡す */
  private decodeJitterBufferedAudio(packet: AudioJitterPacket<BufferedAudioObject>): boolean {
    if (this.audioDecodeStopped || this.audioDecoder === null) return false;
    try {
      this.decodeAudioObject(
        packet.value.item.object,
        packet.value.item.delivery,
        packet.value.item.arrivalWallClockMs,
        false,
        packet.flushed,
        true,
        true,
      );
      return true;
    } catch (error) {
      this.notifyPreDecodeDueError(error);
      return false;
    }
  }

  /** 即座に復号する経路の例外を onError へ流す */
  private decodeAudioObjectSafely(item: PendingAudioObject): void {
    try {
      this.decodeAudioObject(
        item.object,
        item.delivery,
        item.arrivalWallClockMs,
        item.configurationOnly ?? false,
        item.drainFlushed,
        item.packetBuffered ?? false,
        item.receivedCounted ?? false,
      );
    } catch (error) {
      this.notifyPreDecodeDueError(error);
    }
  }

  /**
   * 音声 Object を復号へ渡す
   *
   * 設定の境界が届いたときは、その Object と構成中に期限を迎えた後続を媒体順のまま渡す。
   *
   * @param obj - 復号する Object
   * @param delivery - 到着経路
   * @param arrivalWallClockMs - Object の到着時刻 (Unix epoch ミリ秒)
   * @param configurationOnly - 遅着のため PCM は復号せず設定だけを適用するか
   * @param drainFlushed - 停止の flush で流した Object か
   * @param packetBuffered - パケットレベル jitter buffer から復号へ渡した Object か
   * @param receivedCounted - 受信統計を既に数えた Object か
   */
  private decodeAudioObject(
    obj: MoqtObject,
    delivery: AudioDelivery,
    arrivalWallClockMs: number,
    configurationOnly = false,
    drainFlushed = this.capturingAudioDrainFlush,
    packetBuffered = false,
    receivedCounted = false,
  ): void {
    // drain の終了後は復号しない。drain の間は、閉じた (closed) 購読でも flush した
    // Object を復号して予約する必要があるため、closed ではなくこのフラグで止める
    if (this.audioDecodeStopped || this.audioInitialConfigPending || !this.audioDecoder) return;
    // 復号器の復帰中・再試行待ちは入力を渡さない。待機中の再試行は Object の到着で始める
    if (!this.audioDecoderRecovery.acceptsInput) {
      const generation = this.audioDecoderRecovery.beginAfterInput(performance.now());
      if (generation !== null) void this.recoverAudioDecoder(generation);
      return;
    }
    if (this.audioConfigChange !== null) {
      if (!this.audioReceiveStopped)
        this.holdPendingObject(
          "audio",
          obj,
          delivery,
          arrivalWallClockMs,
          configurationOnly,
          drainFlushed,
          packetBuffered,
          receivedCounted,
        );
      return;
    }
    // LOCMAF の音声は LOC の境界構成を持たないため、LOC の AUDIO_CONFIG を読まずに
    // CMAF Header の設定で復号する
    if (this.audioLocmaf !== null) {
      if (!configurationOnly) {
        this.decodeLocmafAudioObject(obj, delivery, arrivalWallClockMs);
      }
      return;
    }

    // 設定値の省略は直前の構成を維持する。Track Property は初期構成か、その失敗の再試行に使う。
    const fallbackToTrackConfig = !configurationOnly && this.lastAppliedAudioConfig === null;
    const { mediaTime, description } = readLocAudioObject(
      this.trackSubscriptions.audioSubscriber?.trackProperties,
      obj.properties,
      fallbackToTrackConfig,
    );

    // draft-ietf-moq-loc-05 §2.3.3.1 (Audio Config):
    // Object Property の AUDIO_CONFIG が直前と変わったらデコーダを再構成する
    // 再構成は非同期のため、終わるまで後続を同じ復号器へ渡さない。
    if (
      this.audioDescriptionRequired !== false &&
      description !== undefined &&
      (description.origin === "track" || this.audioConfigLocation.accept(obj)) &&
      (!this.audioDecoderConfigured ||
        !isSameCodecDescription(this.lastAppliedAudioConfig, description.data))
    ) {
      if (!this.audioReceiveStopped) {
        this.audioDecoderConfigured = false;
        const item: PendingAudioObject = {
          object: obj,
          delivery,
          arrivalWallClockMs,
          configurationOnly,
          ...(drainFlushed ? { drainFlushed: true } : {}),
          ...(packetBuffered ? { packetBuffered: true } : {}),
          ...(receivedCounted ? { receivedCounted: true } : {}),
        };
        void this.applyAudioObjectConfig(item, description.data.slice());
      }
      return;
    }

    if (configurationOnly || !this.audioDecoderConfigured) return;

    if (!receivedCounted) this.recordAudioObjectReceived(obj, delivery);
    const { timestamp, record } = audioDecodeInputOf(
      mediaTime,
      { group: obj.groupId, object: obj.objectId },
      arrivalWallClockMs,
      performance.timeOrigin + performance.now(),
    );
    this.playout.trackAudioDecodeInput(
      timestamp ?? 0,
      packetBuffered ? { ...record, packetBuffered: true } : record,
    );

    this.audioDrain.noteSubmit(drainFlushed);

    // 復号。LOC は再生長を運ばないため duration は渡さない (AudioData.duration は復号結果の
    // フレーム数とサンプルレートから求まる)
    this.audioDecoder.decode(obj.payload, "key", timestamp);
  }

  /** 受信統計 (件数・経路・バイト数) を 1 件分数える */
  private recordAudioObjectReceived(obj: MoqtObject, delivery: AudioDelivery): void {
    this.audioStats.framesReceived++;
    if (delivery === "datagram") {
      this.audioStats.datagramFramesReceived++;
    } else {
      this.audioStats.subgroupFramesReceived++;
    }
    this.audioStats.bytesReceived += moqtObjectBufferedBytes(obj);
  }

  /**
   * LOCMAF の音声 Object を復号する
   *
   * LOCMAF の音声は Group ごとに連続した sample から成る。sample の presentation time は
   * 共通メディア時刻なので、購読側の壁時計へ写して再生の時間軸へ渡す。CENC の復号を待つ
   * ため、locmafAudioDecodeChain で Object と sample の投入順を保つ。
   */
  private decodeLocmafAudioObject(
    obj: MoqtObject,
    delivery: AudioDelivery,
    arrivalWallClockMs: number,
  ): void {
    const playback = this.audioLocmaf;
    const decoder = this.audioDecoder;
    if (
      playback === null ||
      decoder === null ||
      !this.audioDecoderConfigured ||
      !this.audioDecoderRecovery.acceptsInput
    ) {
      return;
    }
    let received: LocmafReceiveObjectResult;
    try {
      received = playback.receiveObject(obj);
    } catch (error) {
      if (error instanceof LocmafMissingReferenceError) {
        return;
      }
      this.notifyErrorSafely(error);
      return;
    }
    if (received.rawBoxesAccepted) {
      // この再生処理では rawBoxes を解析して sample を取り出さない。新たに受理した
      // Object ごとに 1 回通知する
      this.notifyErrorSafely(locmafRawBoxesPlaybackError());
    }
    const frames = received.frames;
    if (frames.length === 0) {
      return;
    }

    this.audioStats.framesReceived += frames.length;
    if (delivery === "datagram") {
      this.audioStats.datagramFramesReceived += frames.length;
    } else {
      this.audioStats.subgroupFramesReceived += frames.length;
    }
    this.audioStats.bytesReceived += moqtObjectBufferedBytes(obj);

    const flushed = this.capturingAudioDrainFlush;
    const location = { group: obj.groupId, object: obj.objectId };
    const arrivalWallClockMicros = arrivalWallClockMs * 1000;
    this.locmafAudioDecodeChain = this.locmafAudioDecodeChain
      .then(async () => {
        if (
          this.audioLocmaf !== playback ||
          this.audioDecoder !== decoder ||
          this.audioDecodeStopped
        ) {
          return;
        }
        for (const frame of frames) {
          if (
            this.audioLocmaf !== playback ||
            this.audioDecoder !== decoder ||
            this.audioDecodeStopped ||
            !this.audioDecoderConfigured ||
            !this.audioDecoderRecovery.acceptsInput
          ) {
            return;
          }
          const data = await playback.dataForFrame(frame);
          if (
            this.audioLocmaf !== playback ||
            this.audioDecoder !== decoder ||
            this.audioDecodeStopped ||
            !this.audioDecoderConfigured ||
            !this.audioDecoderRecovery.acceptsInput
          ) {
            return;
          }
          const wallClockMicros = this.locmafTimeline.toWallClockMicros(
            frame.timestamp,
            arrivalWallClockMicros,
          );
          const { timestamp, record } = audioDecodeInputOf(
            { kind: "wallClock", timestampMicroseconds: wallClockMicros },
            location,
            arrivalWallClockMs,
            performance.timeOrigin + performance.now(),
          );
          this.playout.trackAudioDecodeInput(timestamp ?? 0, record);
          this.audioDrain.noteSubmit(flushed);
          decoder.decode(data, "key", timestamp);
        }
      })
      .catch((error: unknown) => {
        this.notifyErrorSafely(error);
      });
  }

  /**
   * 直前に VideoDecoder へ渡した description と同じかを判定する
   */
  private isSameAppliedVideoConfig(description: Uint8Array): boolean {
    const previous = this.lastAppliedVideoConfig;
    if (previous === null || previous.length !== description.length) {
      return false;
    }
    for (let i = 0; i < previous.length; i++) {
      if (previous[i] !== description[i]) {
        return false;
      }
    }
    return true;
  }

  /** 旧構成への入力を止め、変更 Object と構成中に順序が確定した後続を新構成へ渡す。 */
  private async applyAudioObjectConfig(
    item: PendingAudioObject,
    description: Uint8Array,
  ): Promise<void> {
    const change = Symbol("audio config change");
    this.audioConfigChange = change;
    await this.reconfigureAudioDecoder(description);
    if (this.audioConfigChange !== change) return;
    this.audioConfigChange = null;
    const pending = this.takePendingAudioObjects();
    if (this.closed || this.audioReceiveStopped) return;
    if (this.audioDecoderConfigured && !item.configurationOnly) this.decodeAudioObjectSafely(item);
    for (const object of pending) this.decodeAudioObjectSafely(object);
  }

  /**
   * Audio Config の変化に合わせてデコーダを再構成する
   *
   * draft-ietf-moq-loc-05 §2.3.3.1: description が変わったら新しい設定で構成し直す。
   * codec / sampleRate / channels はカタログの値を引き続き使う (config のみ更新する)。
   *
   * 閉じた購読 (close() の同期部分で立つ closed) では configure を発行せず、configure の
   * await の間に閉じた場合は成功した結果を捨てる (lastAppliedAudioConfig の更新と
   * audioDecoderConfigured = true を行わない)。解放は await を挟むため、閉じた後に
   * ここへ来る経路がある。
   *
   * 閉じた購読では configure の失敗を onError へ流さない (購読の終了に伴う中止は失敗では
   * ない)。閉状態の判定は catch の先頭で行うため、configure の await の前に閉じた場合だけで
   * なく、await の途中で閉じた場合も通知しない。
   *
   * reject しない契約とする。codec / channels の解決は同期 throw し得るため、同期 throw
   * し得る解決処理を try の外に残さず、configure の失敗と同じく失敗を onError へ 1 回流す。
   * 呼び出し側は `void` で呼ぶため、関数の外へ reject を残すと未処理の rejection になる。
   * onError が throw した場合も通知の失敗を伝える経路が他に無いため握り潰し、この関数を
   * reject させない。
   */
  private async reconfigureAudioDecoder(description: Uint8Array | undefined): Promise<void> {
    const decoder = this.audioDecoder;
    const source = this.trackSubscriptions.audioSubscriber;
    const generation = this.sessionGeneration;
    const isCurrent = () =>
      !this.closed &&
      decoder === this.audioDecoder &&
      source === this.trackSubscriptions.audioSubscriber &&
      generation === this.sessionGeneration;
    try {
      // 閉じた後は configure を発行しない (閉じた後に復号器を作り直さない)。解放は await を
      // 挟むため、state の "closed" だけでは解放の途中を判定できない
      if (!isCurrent() || decoder === null || !this.audioTrackInfo) return;

      let audioCodec: AudioCodecType;
      if (this.options.audio?.codec) {
        audioCodec = this.options.audio.codec;
      } else if (this.audioTrackInfo.codec) {
        audioCodec = parseAudioCodec(this.audioTrackInfo.codec);
      } else {
        return;
      }

      // AudioContext の生成と同じ解決値へ揃える。Opus の復号は configure の sampleRate に
      // 関係なく 48 kHz を返す (docs/AUDIO_GLITCH_CAUSES.md の A1)
      const sampleRate = this.resolveAudioPlayoutSampleRate();
      const channels = resolveAudioChannelCount(this.audioTrackInfo.channelConfig);

      await decoder.configure(audioCodec, sampleRate, channels, description);
      // configure の await の間に閉じていれば、成功した configure の結果を捨てる
      // (解放の後に呼ばれると decoder の参照は切れているが、await の前後で閉じたかを
      //  判定しないと閉じた購読が「構成済み」に戻る)
      if (!isCurrent()) return;
      // Worker の旧世代は切替完了までは出力し得るため、入力の対応はここで切り替える。
      this.discardPendingAudioDecodes();
      // 成功して初めて「適用済み」とする。失敗時は未適用のまま残し、
      // 同じ config を持つ後続 Object で再試行できるようにする。
      this.lastAppliedAudioConfig = description ?? null;
      this.audioDecoderConfigured = true;
    } catch (error) {
      // close() が復号器を破棄すると世代が無効化され、待機中の configure が中止 (reject)
      // する。購読の終了に伴う中止を失敗として利用者に通知しない (利用者が終了を要求した
      // 結果であり、この経路の configure は解放の後に結果を反映しないため対処も要らない)
      if (!isCurrent()) return;
      // 通知の失敗でこの経路を reject させない (呼び出し側は `void` で呼ぶため、
      // reject を残すと未処理の rejection になる)
      try {
        this.callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
      } catch {
        // 通知の失敗を伝える経路がこれ以上無い
      }
    }
  }

  /**
   * draft-ietf-moq-loc-05 §2.3.2.1 の description とカタログの codec / 解像度を適用する。
   * 仕様の節番号と要件は将来の版で変わり得る。閉じた購読や旧世代の構成結果は反映しない。
   * codec の解決・configure の失敗は onError に通知し、この関数からは reject しない。
   */
  private async reconfigureVideoDecoder(description: Uint8Array | undefined): Promise<void> {
    const decoder = this.videoDecoder;
    const track = this.videoTrackInfo;
    if (this.closed || this.activeDisposals > 0 || decoder === null || track === null) return;
    const locmaf = this.videoLocmaf;
    // LOCMAF は catalog の完全な codec 文字列と CMAF Header の description を正本にする。
    // LOC 用の VideoCodecType による options.video.codec の上書きは行わない
    const codec = locmaf !== null ? track.codec : (this.options.video?.codec ?? track.codec);
    if (codec === undefined) return;
    const width = track.width ?? 640;
    const height = track.height ?? 480;
    const appliedDescription = locmaf !== null ? locmaf.codec.description : description;
    const failed = this.failedVideoConfig;
    if (
      failed !== null &&
      failed.codec === codec &&
      failed.width === width &&
      failed.height === height &&
      failed.description?.length === appliedDescription?.length &&
      (failed.description === undefined ||
        failed.description.every((value, index) => value === appliedDescription?.[index]))
    )
      return;
    const generation = ++this.videoDecoderGeneration;
    this.videoDecoderReconfiguring = true;
    this.videoDecoderConfigured = false;
    try {
      if (locmaf !== null) {
        await decoder.configureConfig({
          codec,
          codedWidth: width,
          codedHeight: height,
          ...(appliedDescription === undefined ? {} : { description: appliedDescription }),
        });
      } else {
        const videoCodec = this.options.video?.codec ?? parseVideoCodec(codec);
        await decoder.configure(videoCodec, width, height, description);
      }
      if (
        this.closed ||
        this.videoDecoder !== decoder ||
        generation !== this.videoDecoderGeneration
      )
        return;
      // 同じ購読の位置は保ち、参照を失った decoder だけ次のキーフレームを待つ。
      this.videoDecodeOrder.requireKeyFrame();
      this.playout.clearVideoDecodeInputs();
      this.lastAppliedVideoConfig = appliedDescription ?? null;
      this.failedVideoConfig = null;
      this.videoDecoderConfigured = true;
    } catch (error) {
      if (this.closed || generation !== this.videoDecoderGeneration) return;
      // 同じ恒久エラーを Object ごとに繰り返さない。異なる構成では再試行できる。
      this.failedVideoConfig = {
        codec,
        width,
        height,
        description: appliedDescription?.slice(),
      };
      this.videoDecoderConfigured = decoder.state === "configured";
      try {
        this.callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
      } catch {
        // 通知の失敗で未処理の rejection を残さない。
      }
    } finally {
      if (generation === this.videoDecoderGeneration) this.videoDecoderReconfiguring = false;
    }
  }

  /** 設定付き Object と、同じ構成処理中に期限を迎えた後続を 1 回だけ復号へ渡す。 */
  private async applyObjectVideoConfig(obj: MoqtObject, description: Uint8Array): Promise<void> {
    this.videoConfigObject = obj;
    const source = this.activeVideoSource;
    await this.reconfigureVideoDecoder(description);
    if (source !== this.activeVideoSource || this.videoConfigObject !== obj) return;

    this.videoConfigObject = null;
    const pending = this.takePendingVideoObjects();
    if (this.videoDecoderConfigured && this.isSameAppliedVideoConfig(description)) {
      this.decodeVideoObject(obj);
    } else {
      // 設定付きの参照を使えなかった。後続 delta を旧構成の参照につなげない。
      this.videoDecodeOrder.requireKeyFrame();
    }
    // ここに来る Object は遅延の段を通過済み。handleVideoObject へ戻すと二重に遅延する。
    this.decodeVideoBatch(pending, source);
  }

  /** 切替と停止で、旧購読に属する映像だけを失効させる。 */
  private clearVideoSourceState(): void {
    this.videoDecoderGeneration++;
    // 旧世代の LOCMAF 復号チェーンを新しい Object の後ろに並べない
    this.locmafVideoDecodeChain = Promise.resolve();
    this.videoDecoderReconfiguring = false;
    this.videoConfigObject = null;
    this.lastAppliedVideoConfig = null;
    this.failedVideoConfig = null;
    this.videoDecodeOrder.reset();
    this.lastVideoLocation = null;
    this.clearInitialVideoFill();
    this.videoCatchUpGate.reset();
    this.clearVideoOrdering();
    this.videoObjectOrderer = null;
    this.videoInitialConfigPending = false;
    this.takePendingVideoObjects();
    this.pendingVideoQueueState.overflowNotified = false;
    this.videoPreDecodeStage?.stop();
    this.playout.clearVideoQueue();
    this.videoWallClockSeen = false;
  }

  private beginVideoSource(
    source: symbol,
    track: MediaSubscriberTrack,
    replaceDecoder: boolean,
  ): void {
    this.activeVideoSource = source;
    this.clearVideoSourceState();
    this.configureVideoOrdering(track);
    this.videoTrackInfo = track;
    // SUBSCRIBE_OK または PUBLISH の Track Properties が新しいデコーダを構成するまで保持する。
    this.videoInitialConfigPending = true;
    if (replaceDecoder) {
      const previous = this.videoDecoder;
      this.videoDecoderConfigured = false;
      this.videoDecoder = this.createVideoDecoder();
      // 構成処理の中断と、旧デコーダの遅着出力の無効化は同時に行う。
      previous?.close();
    }
  }

  /** 切替先を採用するまでは旧購読だけを順序器へ流す。先着データは単一の候補に保留する。 */
  private prepareVideoSource(
    track: MediaSubscriberTrack,
    sessionGeneration: number,
    replaceDecoder = true,
  ) {
    const source = Symbol(track.name);
    this.pendingVideoSource = { id: source, events: [], bytes: 0 };
    const hasSession = () =>
      !this.closed && this.activeDisposals === 0 && sessionGeneration === this.sessionGeneration;
    const isCurrent = () => hasSession() && this.activeVideoSource === source;
    const discard = (): void => {
      if (this.pendingVideoSource?.id === source) this.pendingVideoSource = null;
    };
    const activate = (subscriber?: Subscriber): boolean => {
      if (isCurrent()) return true;
      const pending = this.pendingVideoSource;
      if (!hasSession() || pending?.id !== source) return false;

      // draft-ietf-moq-msf-02 §6.3.2 の有効な切替先でも Group ID は小さくなり得る。
      // 購読を活性化した時点で旧購読の位置を捨てる。この仕様は将来の版で変わり得る。
      discard();
      if (subscriber !== undefined) this.trackSubscriptions.adopt("video", subscriber);
      this.republishRoutes.get("video")?.handoff.reset();
      this.beginVideoSource(source, track, replaceDecoder);
      for (const event of pending.events) {
        if (!isCurrent()) break;
        // 到着順と元の時計を再現する。既に届いた参照に余分な待ちを足さず、最後まで欠けた
        // 参照は元の期限で打ち切る (スケジューラーは現在時刻との差分でタイマーを起動する)。
        if (event.kind === "object") {
          this.receiveVideoObject(event.object, event.receivedAtMs, event.receivedAtMs);
        } else {
          this.receiveVideoSubgroupEnd(event.end, event.receivedAtMs);
        }
      }
      return true;
    };
    const hold = (event: PendingVideoSourceEvent, bytes: number): void => {
      const pending = this.pendingVideoSource;
      const limit = this.boundedVideoQueueOptions;
      if (
        !hasSession() ||
        pending?.id !== source ||
        pending.events.length >= limit.maxObjects ||
        pending.bytes + bytes > limit.maxBytes
      )
        return;
      pending.events.push(event);
      pending.bytes += bytes;
    };
    return {
      activate,
      discard,
      isCurrent,
      object: (object: MoqtObject): void => {
        if (isCurrent()) this.receiveVideoObject(object);
        else {
          hold(
            { kind: "object", object, receivedAtMs: performance.now() },
            moqtObjectBufferedBytes(object),
          );
        }
      },
      subgroupEnd: (end: SubgroupStreamEnd): void => {
        if (isCurrent()) this.receiveVideoSubgroupEnd(end);
        else hold({ kind: "subgroup-end", end, receivedAtMs: performance.now() }, 0);
      },
    };
  }

  /** draft-ietf-moq-msf-02 §4.1.1 の配送方式を、開始する購読ごとに確定する。 */
  private configureVideoOrdering(track: MediaSubscriberTrack): void {
    // Object 単位の Subgroup の FIN では、Group の完了を判定できない。通常の Group 保留を
    // 重ねず、Group 内の欠けだけを短く待つ。この仕様の節番号と要件は将来の版で変わり得る。
    this.videoObjectOrderer =
      resolveLocStreamMapping(track) === "object" ? new GroupObjectOrderer() : null;
  }

  /** 受信の時刻を保持し、配送方式に応じた一段の順序待ちだけを通す。 */
  private receiveVideoObject(
    obj: MoqtObject,
    receivedAtMs?: number,
    nowMs = performance.now(),
  ): void {
    if (this.closed || this.activeDisposals > 0) return;
    // 受信から表示までの実測に使うため、最初に届いた時刻を覚える。同じ Object の実体を
    // 保持する後段でも、復号へ渡すときにこの時刻を引ける
    if (!this.videoArrivalMs.has(obj)) {
      this.videoArrivalMs.set(obj, receivedAtMs ?? nowMs);
    }
    // ライブの遅着や過去位置の FILL を受けても、切替点の基準は同じ購読の範囲で戻さない。
    const latest = this.lastVideoLocation;
    if (
      obj.status === ObjectStatus.NORMAL &&
      obj.payload.byteLength > 0 &&
      (latest === null ||
        obj.groupId > latest.groupId ||
        (obj.groupId === latest.groupId && obj.objectId > latest.objectId))
    ) {
      this.lastVideoLocation = { groupId: obj.groupId, objectId: obj.objectId };
    }
    const received: ReceivedVideoObject = { object: obj, receivedAtMs: receivedAtMs ?? nowMs };
    if (obj.fillDelivered || this.videoObjectOrderer !== null) {
      // FILL と Object 単位のライブは Group 間の FIN 待ちに入れない。
      this.receiveVideoObjects([received], nowMs);
      return;
    }
    this.receiveVideoObjects(
      this.videoGroupGate.push(received, obj.groupId, obj.subgroupId, nowMs),
      nowMs,
    );
  }

  /** 映像の Subgroup の stream の終わりで、保留を解いてよくなった Object を処理する */
  private receiveVideoSubgroupEnd(end: SubgroupStreamEnd, nowMs = performance.now()): void {
    if (this.closed || this.activeDisposals > 0 || this.videoObjectOrderer !== null) return;
    this.receiveVideoObjects(
      this.videoGroupGate.endSubgroup(end.groupId, end.subgroupId, nowMs),
      nowMs,
    );
  }

  private releaseVideoOrderResult(result: GroupObjectOrderResult): void {
    const source = this.activeVideoSource;
    for (const { received, isKeyFrame, reason } of result.dropped) {
      this.videoStats.framesReceived++;
      this.videoStats.bytesReceived += moqtObjectBufferedBytes(received.object);
      if (isKeyFrame) this.videoStats.keyFramesReceived++;
      if (reason === "stale") this.videoStats.staleFramesDropped++;
      else this.videoStats.missingReferenceFramesDropped++;
    }
    for (const { object } of result.ready) {
      if (source !== this.activeVideoSource) return;
      this.handleVideoObject(object);
    }
  }

  private cancelVideoOrderingTimer(): void {
    if (this.videoGroupGateTimer !== null) {
      clearTimeout(this.videoGroupGateTimer);
      this.videoGroupGateTimer = null;
    }
  }

  private clearVideoOrdering(): void {
    this.cancelVideoOrderingTimer();
    this.videoGroupGate.reset();
    this.videoObjectOrderer?.reset();
  }

  /** 未着のまま無通信になった場合も、選ばれた順序待ちを期限で終える。 */
  private scheduleVideoOrdering(): void {
    this.cancelVideoOrderingTimer();
    if (this.closed || this.activeDisposals > 0) return;
    const orderer = this.videoObjectOrderer;
    const deadlineMs =
      orderer === null ? this.videoGroupGate.holdDeadlineMs : orderer.holdDeadlineMs;
    if (deadlineMs === null) return;
    this.videoGroupGateTimer = setTimeout(
      () => {
        this.videoGroupGateTimer = null;
        if (this.closed || this.activeDisposals > 0) return;
        const nowMs = performance.now();
        if (orderer === null) {
          this.receiveVideoObjects(this.videoGroupGate.expire(nowMs));
        } else {
          this.releaseVideoOrderResult(orderer.expire(nowMs));
          this.scheduleVideoOrdering();
        }
      },
      Math.max(0, deadlineMs - performance.now()),
    );
  }

  /**
   * 映像 Object を復号前の遅延の段へ積む (遅延なしならそのまま復号する)
   *
   * 初期 configure (Track Property の VIDEO_CONFIG) の完了までは保留キューに入れ、復号
   * できる状態になってから遅延の段へ移す (音声の `handleAudioObject` と同じ扱い)。こうすると、
   * 遅延の起点が「復号へ渡せる状態になった時点」になり、configure の待ち時間を遅延として
   * 二重に数えない。Group の切り替えの保留は受信時に済ませてある (相対的な順序を保つため)。
   *
   * @param obj - 復号前に保持する Object
   */
  private handleVideoObject(obj: MoqtObject): void {
    // 閉じた後は統計も decode も進めない。解放は await を挟むため、state の "closed" だけでは
    // 解放の途中 (decoder の参照を切る前) に届いた Object を判定できない
    if (this.closed || this.activeDisposals > 0) return;
    // 初期 configure (Track Property の VIDEO_CONFIG) の完了まで保留する
    // (上限を超えた Object は holdPendingObject が保持せず破棄する)。映像の経路は
    // Subgroup だけである (Datagram で届く映像は無い)
    if (this.videoInitialConfigPending) {
      this.holdPendingObject("video", obj, "subgroup");
      return;
    }
    if (this.videoDecoder === null) return;
    if (this.videoDecoderReconfiguring && this.videoConfigObject === null) return;
    if (this.videoPreDecodeStage === null) {
      this.decodeVideoObject(obj);
      return;
    }
    this.videoPreDecodeStage.push(obj);
  }

  private decodeVideoBatch(objects: readonly MoqtObject[], source: symbol | null): void {
    for (const object of objects) {
      if (source !== this.activeVideoSource) return;
      this.decodeVideoObject(object);
    }
  }

  /**
   * 映像 Object を復号へ渡す
   *
   * 復号前の遅延の段からも呼ばれる。Object の設定を適用中なら後続を件数・バイト上限付きで
   * 保持し、構成後にここへ戻す。停止・復旧中には入力を渡さない。
   *
   * @param obj - 復号する Object
   */
  private decodeVideoObject(obj: MoqtObject): void {
    if (this.closed || this.activeDisposals > 0 || this.videoDecoder === null) return;
    if (this.videoConfigObject !== null) {
      this.holdPendingObject("video", obj, "subgroup");
      return;
    }
    if (this.videoDecoderReconfiguring) return;
    // LOCMAF の映像は Object Property ではなく LOCMAF Object の sample flags と時刻から
    // 復号へ渡す内容を決める
    if (this.videoLocmaf !== null) {
      this.decodeLocmafVideoObject(obj);
      return;
    }

    // Track の VIDEO_CONFIG は購読開始時に適用済み。Object の新しい設定で再構成した後に、
    // 設定を持たない delta で開始時点の設定へ戻さない。
    const locProperties = LOC.resolveVideoProperties(undefined, obj.properties);
    // VIDEO_FRAME_MARKING が無い publisher の映像も復号できるようにする
    // (Group 先頭をキーフレームとして扱う)。購読が Group の途中から始まった場合は
    // 次の Group 先頭まで VideoDecoderWrapper がキーフレームを待つ。
    // DYNAMIC_GROUPS=1 の Track では requestNewGroup() が NEW_GROUP_REQUEST を送り、
    // publisher が新しい Group を開始すれば先頭から受け取れる
    // (draft-ietf-moq-transport-23 §9.19.19 の SHOULD。DYNAMIC_GROUPS=1 でない
    //  Track では送れず throw する)
    const isKeyFrame = isVideoKeyFrameObject(obj.objectId, locProperties.frameMarking);

    if (this.videoDecodeOrder.isStale({ groupId: obj.groupId, objectId: obj.objectId })) {
      this.videoStats.framesReceived++;
      this.videoStats.bytesReceived += moqtObjectBufferedBytes(obj);
      if (isKeyFrame) this.videoStats.keyFramesReceived++;
      this.videoStats.staleFramesDropped++;
      return;
    }

    // draft-ietf-moq-loc-05 §2.3.2.1 (Video Config):
    // Object Property の VIDEO_CONFIG が直前と変わったらデコーダを再構成する。
    // 解像度変更や canonical 形式への切替で description が変わった場合に必要。
    // 再構成は非同期のため、失敗は error コールバックへ通知して以降のデコードを止める。
    // 再構成中は videoDecoderReconfiguring で入力を止める。失敗後の新しい構成は再試行できる。
    if (
      locProperties.config !== undefined &&
      !this.isSameAppliedVideoConfig(locProperties.config)
    ) {
      void this.applyObjectVideoConfig(obj, locProperties.config.slice()).catch(
        (error: unknown) => {
          this.notifyPreDecodeDueError(error);
        },
      );
      return;
    }

    // 再構成中は decode に渡さない (VideoDecoder の configure は非同期)
    if (!this.videoDecoderConfigured) {
      return;
    }

    this.videoStats.framesReceived++;
    this.videoStats.bytesReceived += moqtObjectBufferedBytes(obj);
    if (isKeyFrame) {
      this.videoStats.keyFramesReceived++;
    }

    // draft-ietf-moq-transport-23 §2.1.2: Object は順不同で届きうる。Group ごとに
    // 別の stream で届くため、前の Group の末尾が次の Group の先頭より後に届くことがある。
    // 参照するフレームを復号していない Object は decoder へ渡さない
    const admission = this.videoDecodeOrder.admit({
      groupId: obj.groupId,
      objectId: obj.objectId,
      isKeyFrame,
      priorObjectIdGap: priorObjectIdGapOf(obj.properties),
    });
    if (!admission.decode) {
      if (admission.reason === "stale") {
        this.videoStats.staleFramesDropped++;
      } else {
        this.videoStats.missingReferenceFramesDropped++;
      }
      return;
    }

    // TIMESCALE は新しい購読の Track Property も参照し、Object Property を優先する。
    const timescale =
      locProperties.timescale ??
      LOC.resolveVideoProperties(
        this.trackSubscriptions.videoSubscriber?.trackProperties,
        undefined,
      ).timescale;
    const timestamp = decoderTimestampOf({ timestamp: locProperties.timestamp, timescale });
    // 初回補完では LOC の時刻が無い Object も復号出力から位置を特定する。
    const timestampKind =
      locProperties.timestamp === undefined
        ? "none"
        : timescale === undefined
          ? "wallClock"
          : "mediaTime";
    const location = { group: obj.groupId, object: obj.objectId };
    // 受信の入口で記録した時刻を取り出して削除する
    const arrivalMs = this.videoArrivalMs.get(obj);
    this.videoArrivalMs.delete(obj);
    let decodeTimestamp = timestamp;
    if (timestampKind !== "none") {
      decodeTimestamp = this.playout.trackVideoDecodeInput(timestamp, {
        timestampKind,
        location,
        keyframe: isKeyFrame,
        ...(arrivalMs === undefined ? {} : { arrivalMs }),
      });
    } else if (this.options.video?.initialFill) {
      decodeTimestamp = this.playout.trackVideoDecodeInput(undefined, {
        timestampKind,
        location,
        keyframe: isKeyFrame,
        ...(arrivalMs === undefined ? {} : { arrivalMs }),
      });
    }
    // 復号。LOC は再生長を運ばないため duration は渡さない (復号した VideoFrame の duration は
    // null になり、長さ不明を 0 と偽らない)
    this.videoDecoder.decode(obj.payload, isKeyFrame ? "key" : "delta", decodeTimestamp);
  }

  /**
   * LOCMAF の映像 Object を復号する
   *
   * Group の順序と Object の順序は既存の順序器が確定している。Group 先頭 Object ID 0 を
   * キーフレームとする既存のフォールバックで順序器を動かし、ここでは LOCMAF Object から
   * 取り出した実際の sample flags と presentation time を使う。CENC の復号を待つため、
   * Object を復号器へ渡す順序は locmafVideoDecodeChain で保つ。
   */
  private decodeLocmafVideoObject(obj: MoqtObject): void {
    const playback = this.videoLocmaf;
    const decoder = this.videoDecoder;
    if (playback === null || decoder === null || !this.videoDecoderConfigured) {
      return;
    }
    const orderLocation = { groupId: obj.groupId, objectId: obj.objectId };
    const location = { group: obj.groupId, object: obj.objectId };
    // 復号済みの位置より古い Object と重複は、LOCMAF の参照状態を進める前に捨てる
    if (this.videoDecodeOrder.isStale(orderLocation)) {
      const fallbackKeyFrame = isIndependentVideoObject(obj);
      this.videoStats.framesReceived++;
      this.videoStats.bytesReceived += moqtObjectBufferedBytes(obj);
      if (fallbackKeyFrame) {
        this.videoStats.keyFramesReceived++;
      }
      this.videoStats.staleFramesDropped++;
      return;
    }

    let received: LocmafReceiveObjectResult;
    try {
      received = playback.receiveObject(obj);
    } catch (error) {
      if (error instanceof LocmafMissingReferenceError) {
        // Group の途中から購読した場合の先着 delta は、次の full header まで待つ
        return;
      }
      this.notifyErrorSafely(error);
      return;
    }

    if (received.rawBoxesAccepted) {
      // この再生処理では rawBoxes を解析して sample を取り出さない。新たに受理した
      // Object ごとに 1 回通知し、下の位置更新は通常どおり続ける
      this.notifyErrorSafely(locmafRawBoxesPlaybackError());
    }
    const frames = received.frames;
    if (frames.length === 0) {
      // rawBoxes / event-only の Object はこの再生処理で sample を抽出しない。位置の
      // 連続性だけを進めて後続 Object の参照判定を継続する
      this.videoDecodeOrder.admit({
        groupId: obj.groupId,
        objectId: obj.objectId,
        isKeyFrame: false,
        priorObjectIdGap: priorObjectIdGapOf(obj.properties),
      });
      return;
    }
    const firstFrame = frames[0];
    if (firstFrame === undefined) {
      return;
    }
    const keyFrameCount = frames.reduce((count, frame) => count + (frame.isKeyFrame ? 1 : 0), 0);
    this.videoStats.framesReceived += frames.length;
    this.videoStats.bytesReceived += moqtObjectBufferedBytes(obj);
    this.videoStats.keyFramesReceived += keyFrameCount;
    const admission = this.videoDecodeOrder.admit({
      groupId: obj.groupId,
      objectId: obj.objectId,
      isKeyFrame: firstFrame.isKeyFrame,
      priorObjectIdGap: priorObjectIdGapOf(obj.properties),
    });
    if (!admission.decode) {
      if (admission.reason === "stale") {
        this.videoStats.staleFramesDropped++;
      } else {
        this.videoStats.missingReferenceFramesDropped++;
      }
      return;
    }

    const arrivalMs = this.videoArrivalMs.get(obj);
    this.videoArrivalMs.delete(obj);
    const effectiveArrivalMs = arrivalMs ?? performance.now();
    const arrivalWallClockMicros = (performance.timeOrigin + effectiveArrivalMs) * 1000;
    const source = this.activeVideoSource;
    const generation = this.videoDecoderGeneration;
    this.locmafVideoDecodeChain = this.locmafVideoDecodeChain
      .then(async () => {
        if (
          this.closed ||
          this.activeDisposals > 0 ||
          this.videoLocmaf !== playback ||
          this.videoDecoder !== decoder ||
          this.activeVideoSource !== source ||
          this.videoDecoderGeneration !== generation
        ) {
          return;
        }
        for (const frame of frames) {
          if (
            this.closed ||
            this.activeDisposals > 0 ||
            this.videoLocmaf !== playback ||
            this.videoDecoder !== decoder ||
            this.activeVideoSource !== source ||
            this.videoDecoderGeneration !== generation ||
            !this.videoDecoderConfigured
          ) {
            return;
          }
          const data = await playback.dataForFrame(frame);
          if (
            this.closed ||
            this.activeDisposals > 0 ||
            this.videoLocmaf !== playback ||
            this.videoDecoder !== decoder ||
            this.activeVideoSource !== source ||
            this.videoDecoderGeneration !== generation ||
            !this.videoDecoderConfigured
          ) {
            return;
          }
          const wallClockMicros = this.locmafTimeline.toWallClockMicros(
            frame.timestamp,
            arrivalWallClockMicros,
          );
          const decodeTimestamp = this.playout.trackVideoDecodeInput(wallClockMicros, {
            timestampKind: "wallClock",
            location,
            keyframe: frame.isKeyFrame,
            arrivalMs: effectiveArrivalMs,
          });
          decoder.decode(data, frame.isKeyFrame ? "key" : "delta", decodeTimestamp);
        }
      })
      .catch((error: unknown) => {
        // 復号できなかった sample を参照に後続の delta を渡さないよう、次のキーフレームを待つ
        this.videoDecodeOrder.requireKeyFrame();
        this.videoDecoder?.resetKeyframeWait();
        this.notifyErrorSafely(error);
      });
  }

  /**
   * 復号した音声を鳴らす
   *
   * 再生の組み立て (時間軸への記録・目標の決定・予約・計器への記録) と、鳴らす先があるかの
   * 判定は再生の入口 (`MediaPlayout`) が持つ (src/playout/mediaPlayout.ts)。ここに残るのは、
   * 停止の drain の待ちに使う flush 分の対応、直近の音が壁時計の TIMESTAMP を持つかの観測
   * (audioWallClockSeen)、復号の出力の後始末 (finally の AudioData.close) である。
   * 受信側の追いつきを始めたか (catchUpStarted) は入口の結果から受け取り、復号器の作り直しを
   * ここで行う。
   *
   * 鳴らす先が無いとき (音声を再生しない購読、AudioContext を閉じた後) は入口が
   * `status: "skipped"` を返す。復号の出力 (`AudioData`) は入口の結果にかかわらず finally で
   * 閉じる。失敗は onError へ通知する (再生の入口は鳴らす準備の失敗を結果で返し、throw
   * しない)。
   */
  private handleAudioDecodedData({
    data: audioData,
    timestampMicroseconds,
  }: DecodedAudioOutput): void {
    // 復帰中の出力は、作り直す前の復号器の音であるため再生へ渡さない (AudioData の
    // 所有権だけ手放す)。drain の対応も、作り直しの前後で捨ててある
    if (!this.audioDecoderRecovery.acceptsInput) {
      audioData.close();
      return;
    }
    // パケットレベル jitter buffer が復号へ渡した件数を戻し、次に取り出すパケットを決めさせる
    this.audioJitterBuffer?.noteDecoded();
    // 停止時の flush で復号へ流した Object の出力が届いた。drain はこの数が 0 になるまで待つ。
    this.audioDrain.noteOutput();
    // drain が終わった後 (recordStopped の後) に届いた復号の出力は予約しない。ここで渡すと、
    // 切った量として数えられないまま閉じる直前の AudioContext に積まれ、閉じたときに消える
    if (this.audioDecodeStopped) {
      audioData.close();
      return;
    }

    try {
      // 復号へ渡した timestamp の種類 (壁時計かメディア時刻か) と、復号へ渡すまで実際に
      // 保持した時間、受信の入口で測った入力の遅れは、復号へ渡す直前の記録から引かれる。
      // 対応とみなす timestamp の差の上限は、音 1 つの長さの半分にして、隣のフレームと
      // 取り違えない範囲で最大まで広げる (実測は src/playout/decodeInputTimestamps.ts)
      const result = this.playout.pushAudio(audioData, timestampMicroseconds);
      // 直近の音が壁時計の TIMESTAMP を持つか (同期の推定を出せるかの判定に使う)。
      // 鳴らす先が無くて何もしなかった (skipped) ときは観測していないため、直前の値を残す
      if (result.status !== "skipped") {
        this.audioWallClockSeen = result.timestampKind === "wallClock";
      }
      if (result.status === "error") {
        this.callbacks.onError?.(result.error);
      }
      if (
        (result.status === "played" || result.status === "dropped" || result.status === "error") &&
        result.catchUpStarted
      ) {
        // 受信側の追いつきを始めた。復号器に溜まった古い音は、鳴らさずに捨てるだけでは
        // 減らないため、復号器を作り直して捨てる (src/playout/audioReceiveCatchUp.ts)。
        // 復号前の遅延の段は破棄しない。段が保持しているのは復号器に溜まった古い入力では
        // なく、これから復号する直近の入力である。捨てると次の Object が期限を迎えるまで
        // 復号へ何も渡らず、指定した遅延の分だけ無音になる
        void this.resetAudioDecoderForCatchUp();
      }
    } catch (error) {
      // 再生の入口は鳴らす準備の失敗を結果で返す。ここへ来るのは、その前後の想定外の失敗
      // だけである (以前と同じく onError へ通知する)
      this.callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
    } finally {
      audioData.close();
    }
  }

  /**
   * 復号器が未処理の投入と未到着の出力を捨てたときに、入力時刻と投入順の対応をリセットする。
   * 再生の時計と予約済みの音には触れない。
   *
   * flush 分の番号が残ったままだと、drain が上限まで待ち続け、実際は再生済みの分を
   * `undecodedFlushedObjects` に計上してしまう。捨てた分は計器へ回す
   */
  private discardPendingAudioDecodes(): void {
    this.playout.clearAudioDecodeInputs();
    this.audioDrain.discardOutputs();
  }

  /**
   * 受信側の音声の追いつきのために、音声の復号器を作り直す
   *
   * 復号器の中に溜まった古い音は実時間と同じ速さでしか出てこないため、鳴らさずに捨てる
   * だけでは live へ戻らない。詳しい根拠と実測は src/playout/audioReceiveCatchUp.ts が持つ。
   * 作り直しの失敗は、復号の失敗として onError へ通知する (この後も復号は続くため、
   * 購読そのものは止めない)。
   */
  private async resetAudioDecoderForCatchUp(): Promise<void> {
    const decoder = this.audioDecoder;
    if (decoder === null || this.audioConfigChange !== null || this.audioInitialConfigPending) {
      return;
    }
    // エラー後の復帰が作り直しを所有している間は、reset を重ねない (後勝ちで片方が
    // reject し、復帰の失敗を誤って通知する)。復帰の経路が入力の遮断も行う
    if (!this.audioDecoderRecovery.acceptsInput) {
      this.discardPendingAudioDecodes();
      return;
    }
    try {
      await this.resetAudioDecoderOnce();
    } catch (error) {
      // 復帰の経路が作り直しを引き継いだ場合は、そちらが失敗を通知する
      if (this.audioDecoder !== decoder || !this.audioDecoderRecovery.acceptsInput) return;
      // 追いつきの作り直しに失敗した復号器は構成済みとして扱わない。同じ失敗を
      // 繰り返さないよう、復帰の経路 (間隔を置いた再試行と打ち切り) へ渡す
      this.audioDecoderConfigured = false;
      const generation = this.audioDecoderRecovery.beginAfterError(performance.now());
      if (generation === null) {
        this.notifyErrorSafely(error);
        return;
      }
      void this.recoverAudioDecoder(generation);
    }
  }

  /**
   * 音声の復号器を作り直す (追いつきとエラー後の復帰で共有する)
   *
   * 進行中の作り直しがあれば、その Promise を共有して重ねない。Worker の交換は
   * 非同期であり、並行した reset は後勝ちで先行の Promise を reject させるため、
   * 復帰の失敗を誤って通知してしまう。
   *
   * 復号器の reset は未処理の投入と未到着の出力を捨てる。投入順の対応をそのままに
   * すると、捨てた出力の分だけ以後の対応がずれるため、前後で捨てる。await の間に
   * 旧復号器 (Worker) へ渡った入力の出力は届かないため、完了後にもう一度捨てる。
   *
   * @returns 作り直しの完了。失敗は呼び出し側が扱う
   */
  private resetAudioDecoderOnce(): Promise<void> {
    const inFlight = this.audioDecoderReset;
    if (inFlight !== null) return inFlight;
    const decoder = this.audioDecoder;
    if (decoder === null) return Promise.resolve();
    const reset = (async () => {
      this.discardPendingAudioDecodes();
      try {
        await decoder.reset();
      } finally {
        // 解除後に始まった新しい購読の未出力分は捨てない
        if (this.audioDecoder === decoder) this.discardPendingAudioDecodes();
      }
    })();
    this.audioDecoderReset = reset;
    // 完了したら進行中の参照を外す。finally は reject した Promise を複製して未処理の
    // rejection を残すため、then の 2 引数で受ける
    const clear = () => {
      if (this.audioDecoderReset === reset) this.audioDecoderReset = null;
    };
    void reset.then(clear, clear);
    return reset;
  }

  /** onError へ失敗を通知する。通知自体の失敗を伝える経路が他に無いため握り潰す */
  private notifyErrorSafely(error: unknown): void {
    try {
      this.callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
    } catch {
      // 通知の失敗を伝える経路がこれ以上無い
    }
  }

  /**
   * 復号した映像フレームを表示待ちへ渡す
   *
   * 表示の組み立て (対応表・時間軸への記録・表示の選択・計器への記録) は再生の入口
   * (`MediaPlayout`) が持つ (src/playout/mediaPlayout.ts)。ここは、購読ごとの状態
   * (直近のフレームが壁時計の TIMESTAMP を持つか) を入口から受け取るだけにする。
   *
   * 出し先が無いとき (映像を表示しない購読、writer を閉じた後) は入口がフレームを閉じる。
   */
  private handleVideoDecodedData(data: { frame: VideoFrame }): void {
    if (this.closed || this.activeDisposals > 0) {
      data.frame.close();
      return;
    }
    const result = this.playout.pushVideo(data.frame);
    // 直近のフレームが壁時計の TIMESTAMP を持つか (同期の推定を出せるかの判定に使う)。
    // 表示しなかった (出し先が無い) ときは、最後に表示したフレームの状態を残す
    if (result.status === "queued") {
      this.videoWallClockSeen = result.wallClockTimestamp !== null;
    }
  }

  /**
   * 音声デコーダーのエラーを受けて、復号前の段を破棄し復号器を作り直す
   *
   * WebCodecs の `AudioDecoder` はエラーで `closed` になり、以後の `decode()` を復号しない。
   * そのままでは正常な Object を渡しても復号出力が 0 件のままになるため、同じ設定で
   * 作り直して復帰する (`recoverAudioDecoder`)。復帰の間は入力と出力を通さない。
   *
   * 復号器が壊れた状態で古い入力を渡すと、同じエラーを繰り返す。復号前の段と投入順の
   * 対応を捨てる。壊れた復号器へ渡したまま出力が来ない音の対応を残すと、購読中に
   * 増え続ける。
   *
   * 構成の切り替え中は、その configure が新しい復号器を作るため作り直しを重ねない
   * (失敗はその経路が通知する)。購読の終了後は作り直さない。
   *
   * @param error - 通知する失敗
   */
  private handleAudioDecoderError(error: Error): void {
    // 壊れた復号器へ渡したまま出力が来ない音の対応と、復号前の段・順序待ちを捨てる
    this.discardPendingAudioDecodes();
    this.audioJitterBuffer?.clear();
    this.audioPreDecodeStage?.stop();
    this.audioDecodeOrder?.discardPending();
    this.notifyErrorSafely(error);
    // 閉じた後・停止後は作り直さない (解放が復号器を閉じる)
    if (this.closed || this.activeDisposals > 0 || this.audioDecodeStopped) return;
    // 構成の切り替え中は、その configure が新しい復号器を作るため作り直しを重ねない
    if (this.audioConfigChange !== null || this.audioInitialConfigPending) return;
    const generation = this.audioDecoderRecovery.beginAfterError(performance.now());
    if (generation === null) return;
    void this.recoverAudioDecoder(generation);
  }

  /**
   * 復号器のエラー後、同じ設定で音声の復号器を作り直して復帰する
   *
   * 作り直しの完了までは `audioDecoderConfigured` を false にして、新しい入力を
   * 復号器へ渡さない。失敗は間隔を置いて再試行し、上限に達したら打ち切る
   * (判断は `AudioDecoderRecovery` が持つ)。購読の終了や新しい復号器への差し替えで
   * 追い越された場合は、古い結果で状態を戻さない。
   *
   * @param generation - 復帰を開始したときの世代番号
   */
  private async recoverAudioDecoder(generation: number): Promise<void> {
    const decoder = this.audioDecoder;
    if (decoder === null) {
      this.audioDecoderRecovery.succeeded(generation);
      return;
    }
    // 作り直しの間は、壊れた復号器へ新しい入力を渡さない
    this.audioDecoderConfigured = false;
    try {
      await this.resetAudioDecoderOnce();
    } catch (error) {
      const failure = this.audioDecoderRecovery.failed(generation, performance.now());
      if (failure === "stale") return;
      const cause = error instanceof Error ? error.message : String(error);
      if (failure === "exhausted") {
        this.notifyErrorSafely(
          new Error(
            `audio decoder recovery gave up after ${AUDIO_DECODER_RECOVERY_MAX_ATTEMPTS} attempts: ${cause}`,
          ),
        );
        return;
      }
      this.notifyErrorSafely(
        new Error(
          `audio decoder recovery attempt ${this.audioDecoderRecovery.attemptCount} failed: ${cause}`,
        ),
      );
      return;
    }
    if (!this.audioDecoderRecovery.succeeded(generation)) return;
    // 解放が進んでいたら、作り直した復号器を構成済みとして扱わない
    if (
      this.closed ||
      this.activeDisposals > 0 ||
      this.audioDecodeStopped ||
      this.audioDecoder !== decoder
    ) {
      return;
    }
    // 作り直しは最後の設定で構成済みになっている。途中で構成の切り替えが始まっていた
    // 場合も、その configure は同じ復号器を新しい設定で構成し直すため、ここで入力を
    // 再開してよい (失敗はその経路が通知する)
    this.discardPendingAudioDecodes();
    this.audioDecoderConfigured = true;
  }

  /**
   * 映像デコーダーのエラーを受けて復帰を試みる
   *
   * 通知は 1 回だけ行い、通知の失敗で復帰を止めない。通知したあとデコーダーを
   * リセットする。購読位置を保持して次のキーフレームを待ち、復旧の完了まで入力を通さない。
   * reset() が false を返した場合は未構成のままとし、同じ失敗を繰り返し通知しない。
   */
  private async handleVideoDecoderError(error: Error): Promise<void> {
    // 再構成中に旧デコーダから届いた通知で、新しい構成処理を上書きしない。
    if (this.closed || this.activeDisposals > 0 || this.videoDecoderReconfiguring) return;
    const decoder = this.videoDecoder;
    const source = this.activeVideoSource;
    // 通知の失敗で復帰 (復号順の初期化と reset()) を止めない。通知の失敗を
    // 伝える経路が他に無いため握り潰す
    try {
      this.callbacks.onError?.(error);
    } catch {
      // 通知の失敗を伝える経路がこれ以上無い
    }
    if (this.closed || this.activeDisposals > 0 || source !== this.activeVideoSource) return;
    const generation = ++this.videoDecoderGeneration;
    this.videoDecoderConfigured = false;
    this.videoDecoderReconfiguring = true;
    // 復号前の段に残っている入力を捨てる。復号器を作り直した後に古い入力を渡すと、
    // 同じエラーを繰り返す
    this.videoPreDecodeStage?.stop();
    this.videoDecodeOrder.requireKeyFrame();
    const configured = (await decoder?.reset()) ?? false;
    if (
      !this.closed &&
      this.videoDecoder === decoder &&
      generation === this.videoDecoderGeneration
    ) {
      this.playout.clearVideoDecodeInputs();
      this.videoDecoderConfigured = configured;
      this.videoDecoderReconfiguring = false;
    }
  }

  /**
   * 映像の出し先を、表示した枚数を数える計器で包む
   *
   * 出し先は利用者が注入したものと、既定の `MediaStreamTrackGenerator` へ書くものの
   * どちらでもよい。`present` が true を返した枚数を
   * `VideoReceiverStats.playoutTiming.presented`、false を返した / throw した枚数を
   * `presentFailed` に数える。出し先の
   * `presentationLatencyTicks` / `isAvailable` / `present` の契約は変えない。
   *
   * @returns 計器で包んだ出し先
   */
  private createVideoPlayoutOutput(): VideoPlayoutOutput {
    const output: VideoPlayoutOutput = this.options.video?.output ?? {
      // 書いたフレームは次の vsync で表示される (Chromium 156 の実測)
      presentationLatencyTicks: 1,
      // 出し先は writer の有無だけで判定する (購読の停止では writer を先に外す)
      isAvailable: () => this.videoWriter !== null,
      present: (frame) => this.presentVideoFrame(frame),
    };
    return {
      presentationLatencyTicks: output.presentationLatencyTicks,
      isAvailable: () => output.isAvailable(),
      present: (frame, presentationMs, presentation) => {
        try {
          const presented = output.present(frame, presentationMs, presentation);
          if (presented) {
            this.videoPlayoutTimingStats.recordPresented();
          } else {
            this.videoPlayoutTimingStats.recordPresentFailed();
          }
          return presented;
        } catch (error) {
          // 出し先が throw しても、表示できなかったことを数えてから再生の入口へ返す
          this.videoPlayoutTimingStats.recordPresentFailed();
          throw error;
        }
      },
    };
  }

  /**
   * 映像の再生の計器を再生の入口へ渡す
   *
   * 利用者が `VideoSubscribeOptions.timing` を指定したときは、ライブラリの累積値と
   * 利用者の記録先の両方へ記録する。利用者の記録先が throw しても、ライブラリの累積値は
   * 呼び出しより先に数え終えている (再生の入口は記録の失敗でフレームを閉じ損ねない)。
   *
   * @returns 再生の入口へ渡す計器
   */
  private createVideoPlayoutTiming(): VideoPlayoutTiming {
    const injected = this.options.video?.timing;
    if (injected === undefined) {
      return this.videoPlayoutTimingStats;
    }
    return {
      recordQueueDrop: (timestamp) => {
        this.videoPlayoutTimingStats.recordQueueDrop(timestamp);
        injected.recordQueueDrop(timestamp);
      },
      recordLateDrop: (timestamp, presentationMs) => {
        this.videoPlayoutTimingStats.recordLateDrop(timestamp, presentationMs);
        injected.recordLateDrop(timestamp, presentationMs);
      },
    };
  }

  /**
   * 表示すると決めたフレームを映像トラックの生成先へ書く
   *
   * 成功時は出力側の所有となるため閉じない。書く先が無いときと `writer.write` が同期
   * throw したときはここで閉じて false を返す。`writer.write` の Promise は待たず、
   * 非同期の失敗は catch で閉じる (表示の実績は再生の入口が `present` を呼んだ時点で
   * 記録する)。
   *
   * @param frame - 書くフレーム
   * @returns 書く先があれば true。書く先が無い、または write が同期 throw したときは false
   */
  private presentVideoFrame(frame: VideoFrame): boolean {
    const writer = this.videoWriter;
    if (writer === null) {
      frame.close();
      return false;
    }
    try {
      writer.write(frame).catch(() => {
        frame.close();
      });
    } catch {
      frame.close();
      return false;
    }
    return true;
  }
}

/**
 * MediaSubscriber を作成する
 *
 * @param url - MOQT サーバーの URL (例: `moqt://example.com/moqt`)
 * @param options - 購読オプション
 * @param callbacks - コールバック
 * @returns MediaSubscriber インスタンス
 */
export async function createMediaSubscriber(
  url: string,
  options: MediaSubscriberOptions,
  callbacks?: MediaSubscriberCallbacks,
): Promise<MediaSubscriber> {
  if (!options.audio && !options.video) {
    throw new Error("at least one of audio or video must be specified");
  }

  return new MediaSubscriberImpl(url, options, callbacks);
}

// 型のエクスポート
export type {
  MediaSubscriber,
  MediaSubscriberCatalog,
  MediaSubscriberOptions,
  MediaSubscriberCallbacks,
  MediaSubscriberState,
  MediaSubscriberTrack,
  MediaReceiverStats,
  AudioReceiverStats,
  VideoReceiverStats,
  AvSyncStats,
  AudioSubscribeOptions,
  VideoSubscribeOptions,
};
