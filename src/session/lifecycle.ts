/**
 * セッションのライフサイクル free function 群
 *
 * SessionImpl のライフサイクル処理 (close / hasOpenSubscriptionsOrFetches /
 * closeIfGoawayDrained / onRequestDrained / closeWithError / notifyErrorIfActive /
 * emitDebug / emitCallbackErrorDebug / emitDataStreamErrorDebug / goaway /
 * handleGoaway / closeControlStreamViolation / startControlMessageLoop /
 * handleControlMessage) を free function として抽出する。セッション終了時の
 * 共通後始末は sessionFinishTermination にまとめる。
 *
 * draft-ietf-moq-transport-23 Section 6.6 (Termination) の後始末と、
 * §6.6.1 (Graceful Session Migration) の GOAWAY 処理を 1 か所にまとめる。
 * データストリーム / リクエストの個別処理はそれぞれの担当モジュールに残す。
 */

import { clearReceivedObjectHistory } from "./receivedObjectHistory";
import { disposePublishedSendHistory } from "./publishedSendHistory";
import type { FullTrackNameKey } from "../fullTrackName";
import type { ControlStreamReader } from "../controlStream";
import { SessionError, SessionErrorCode } from "../error";
import {
  MessageType,
  decodeGoawayPayload,
  encodeGoawayPayload,
  getMessageTypeName,
} from "../message";
import { clampTimeoutMs } from "./params";
// 循環参照を避けるため、待機者の解放は incoming の free function を直接呼ぶ
// のではなく、SessionInternal のメソッド経由にできないかを検討する余地がある。
// 現状は runtime 循環 (lifecycle → incoming → bidi → lifecycle) を受け入れている。
import { incomingSettlePublishFillWaiters } from "./incoming";
import { isPeerStreamError, isSessionClosedError, toProtocolViolationSessionError } from "./errors";
import { publishCloseSubgroupStream, type PendingPublisherCloses } from "./publish";
import { deleteSubscriber, fireFetcherReadyCallbacks } from "./bidi";
import type { SubscriberImpl } from "../subscriber";
import type { EndOfGroupTracking } from "./endOfGroupTracking";
import type { ClosedSubgroupTracking } from "./closedSubgroups";
import type {
  IncomingTracksSubscriptionState,
  PublishedTrackState,
  SessionInternal,
} from "./types";
import type { ConnectCallbacks, SessionState } from "./publicTypes";
import type { AuthTokenCache, PendingAuthTokenRequests } from "./authTokenCache";
import type { PendingSubgroupBuffer } from "../pendingSubgroupBuffer";
import type { FetchHeader } from "../dataStream";
import type {
  NamespacePublicationState,
  NamespaceSubscriptionState,
  PublisherQueuedClose,
  PublisherStreamState,
  TracksSubscriptionState,
} from "./types";

/**
 * ライフサイクル処理が必要とする SessionImpl のビュー
 *
 * SessionImpl は `as unknown as SessionLifecycleInternal` で渡す。
 * private フィールドも実行時には存在するため、ここで宣言した形で読み書きできる。
 */
export interface SessionLifecycleInternal {
  sessionState: SessionState;
  readonly transport: WebTransport;
  readonly callbacks: ConnectCallbacks;

  readonly controlSendStream?: WritableStream<Uint8Array> | undefined;
  readonly controlReceiveStream?: ReadableStream<Uint8Array> | undefined;
  readonly controlReader?: ControlStreamReader | undefined;
  datagramWriter?: WritableStreamDefaultWriter<Uint8Array> | undefined;
  incomingBidiStreamReader?:
    | ReadableStreamDefaultReader<WebTransportBidirectionalStream>
    | undefined;

  // GOAWAY 状態
  receivedGoaway: boolean;
  sentGoaway: boolean;
  goawayTimeoutId: ReturnType<typeof setTimeout> | null;

  // 追跡 Map / Set (close() が全消しする)
  readonly closedSubgroups: ClosedSubgroupTracking;
  readonly receivedEndOfGroupFinalObjectIds: EndOfGroupTracking;
  readonly priorGapTrackingByTrack: Map<string, unknown>;
  readonly goawayReceivedOnRequestStreams: Set<bigint>;
  readonly unmatchedRequestOkAllowances: Map<bigint, number>;
  readonly fillFetchTargets: Map<bigint, unknown>;
  readonly receivedRequestIds: Set<bigint>;
  readonly receivedRequestUpdateCounts: Map<bigint, number>;
  readonly receivedAuthTokens: AuthTokenCache;
  readonly pendingAuthTokenRequests?: PendingAuthTokenRequests;

  // 保留中リクエスト (reject 対象)
  readonly pendingPublish: Map<bigint, { reject: (err: Error) => void }>;
  readonly pendingSubscribe: Map<bigint, { reject: (err: Error) => void }>;
  readonly pendingFetch: Map<bigint, { reject: (err: Error) => void }>;
  readonly pendingRequestUpdate: Map<bigint, { reject: (err: Error) => void }>;
  readonly pendingTrackStatus: Map<bigint, { reject: (err: Error) => void }>;
  // PUBLISH_NAMESPACE の送信待ち (ストリーム作成 / write の await) の reject
  readonly pendingNamespacePublication: Map<bigint, { reject: (err: Error) => void }>;
  // SUBSCRIBE_NAMESPACE / SUBSCRIBE_TRACKS の送信待ち (ストリーム作成 / write の await) の reject
  readonly pendingNamespaceSubscription: Map<bigint, { reject: (err: Error) => void }>;
  readonly pendingTracksSubscription: Map<bigint, { reject: (err: Error) => void }>;

  // 確立済みリクエスト (state を閉じる対象)
  readonly publishers: Map<bigint, { markClosed(): void }>;
  readonly subscribers: Map<bigint, SubscriberImpl>;
  readonly fetchers: Map<bigint, { markClosed(): void }>;

  // ストリーム
  readonly namespaceSubscriptions: Map<bigint, NamespaceSubscriptionState>;
  readonly tracksSubscriptions: Map<bigint, TracksSubscriptionState>;
  readonly namespacePublications: Map<bigint, NamespacePublicationState>;
  readonly requestStreams: Map<
    bigint,
    {
      writer: WritableStreamDefaultWriter<Uint8Array>;
      controlReader: ControlStreamReader;
    }
  >;
  readonly publisherStreams: Map<bigint, PublisherStreamState>;
  readonly publisherSendQueues: Map<bigint, Promise<void>>;
  readonly publisherQueuedCloses: Map<bigint, Set<PublisherQueuedClose>>;
  readonly publisherPendingCloses: Map<bigint, PendingPublisherCloses>;
  /**
   * 公開済み Track registry
   *
   * draft-ietf-moq-transport-23 §3.6 (Subscribing to Tracks by Prefix):
   * セッション終了時は購読状態も Track とともに破棄する。writer は transport の
   * 終了で閉じるため、ここでは Map を clear するだけにする。
   */
  readonly publishedTracks: Map<FullTrackNameKey, PublishedTrackState>;
  /**
   * 受信 SUBSCRIBE_TRACKS の受理状態
   *
   * draft-ietf-moq-transport-23 §6.4.2.2 / §3.6:
   * セッション終了時は状態を破棄する (購読はセッションとともに終了する)。
   * 応答ストリームの writer は requestStreams に同じオブジェクトが登録されており、
   * リクエストストリームの後始末が abort する。
   */
  readonly incomingTracksSubscriptions: Map<bigint, IncomingTracksSubscriptionState>;
  readonly fetcherReadyCallbacks: Map<bigint, Array<() => void>>;
  readonly publishFillReadyCallbacks: Map<bigint, Array<() => void>>;
  readonly publishingRequestIds: Set<bigint>;
  readonly pendingSubgroupBuffer: PendingSubgroupBuffer;

  // draft-ietf-moq-transport-23 §12.2: 制御メッセージの受信タイムアウト
  controlMessageTimeoutMs: number;
  statsControlMessagesReceived: number;

  /**
   * 制御ストリーム上で 1 メッセージを送信する
   *
   * GOAWAY の送信で使う。制御ストリーム未初期化時は throw する。
   */
  sendControlMessage(
    type: number,
    payload: Uint8Array,
    decoded?: Record<string, unknown>,
  ): Promise<void>;
}

/**
 * request 系オブジェクトの state を閉じる
 *
 * draft-ietf-moq-transport-23 Section 6.6:
 * セッション終了 (自前起点の close()、ピア起点の transport.closed、受信ループが
 * セッション終了を先に検出した場合) で共通の後始末。ハンドラから close() を
 * 直接呼ぶことはできない (sessionState が既に "closed" のため冒頭ガードで
 * 早期 return する) ので、state 遷移だけを本ヘルパーに抽出して各経路から呼ぶ。
 * 注意: セッションクローズはトラックレベルの PUBLISH_DONE ではなく
 * セッションレベルの終了 (Section 6.6 Termination) であるため handleEnd() ではなく
 * markClosed() を使用する。end コールバックは PUBLISH_DONE 専用。
 * request 系オブジェクトの handleEnd / handleError は呼ばない。
 * 通知 (ConnectCallbacks.close) や pending の reject は本ヘルパーの範囲外
 * (セッション終了時の 3 つの後始末をまとめて行う場合は sessionFinishTermination を使う)。
 */
export function sessionMarkRequestObjectsClosed(session: SessionLifecycleInternal): void {
  // すべてのパブリッシャー、サブスクライバー、フェッチャーを閉じる
  for (const pub of session.publishers.values()) {
    pub.markClosed();
  }
  for (const [requestId, sub] of session.subscribers) {
    const wasDraining = sub.isDrainingPublishDone;
    sub.markClosed();
    if (wasDraining) {
      // §9.9: FIN 後の購読は読み取りループの finally が走り終わっている場合がある。
      deleteSubscriber(session as unknown as SessionInternal, requestId);
    }
  }
  for (const fetcher of session.fetchers.values()) {
    fetcher.markClosed();
  }
  // namespace 系の購読・配信の state を閉じる
  for (const subscription of session.namespaceSubscriptions.values()) {
    subscription.state = "closed";
  }
  for (const subscription of session.tracksSubscriptions.values()) {
    subscription.state = "closed";
  }
  for (const publication of session.namespacePublications.values()) {
    publication.state = "closed";
  }
  // 受信 SUBSCRIBE_TRACKS の購読状態も閉じる
  for (const subscription of session.incomingTracksSubscriptions.values()) {
    subscription.state = "closed";
  }
}

/**
 * 保留中のリクエスト Promise を reject する
 *
 * draft-ietf-moq-transport-23 §6.6 (Termination):
 * セッション終了 (自前 close() / ピア起点の transport.closed /
 * 受信ループがセッション終了を先に検出した場合) のいずれでも
 * アプリが未解決の Promise を待ち続けないようにする共通後始末 (根拠の仕様はドラフトであり
 * 将来変更される可能性がある)。
 * pending 系のエントリは reject して削除し、確立前の PUBLISH_NAMESPACE の publication と
 * SUBSCRIBE_NAMESPACE / SUBSCRIBE_TRACKS の購読は reject のみ行う (エントリの削除は
 * 本関数の範囲外。close() は sessionClose が clear し、ピア起点の終了では専用ループが
 * 削除する)。送信待ちの PUBLISH_NAMESPACE / SUBSCRIBE_NAMESPACE / SUBSCRIBE_TRACKS も
 * reject して clear する。
 */
export function sessionRejectPendingRequests(
  session: SessionLifecycleInternal,
  error: Error,
): void {
  for (const [, pending] of session.pendingPublish) {
    pending.reject(error);
  }
  session.pendingPublish.clear();
  for (const [, pending] of session.pendingSubscribe) {
    pending.reject(error);
  }
  session.pendingSubscribe.clear();
  for (const [, pending] of session.pendingFetch) {
    pending.reject(error);
  }
  session.pendingFetch.clear();
  for (const [, pending] of session.pendingRequestUpdate) {
    pending.reject(error);
  }
  session.pendingRequestUpdate.clear();
  for (const [, pending] of session.pendingTrackStatus) {
    pending.reject(error);
  }
  session.pendingTrackStatus.clear();
  // PUBLISH_NAMESPACE は専用ループが settle するまで Promise を保持しており、
  // 上の pending 系とは別に namespacePublications にある。確立前の publication だけを
  // reject して、Session 終了時に await が残らないようにする。state は
  // sessionMarkRequestObjectsClosed が先に "closed" にするため判定に使えない
  for (const [, publication] of session.namespacePublications) {
    const reject = publication.reject;
    if (reject === undefined) {
      continue;
    }
    publication.reject = undefined;
    reject(error);
  }
  // ストリームの作成と PUBLISH_NAMESPACE の書き込みを待っている間の Promise は
  // namespacePublications にまだ登録されていない。登録前の await 中に Session が
  // 終了しても呼び出し元を待たせ続けないよう、送信待ちの reject も対象にする
  for (const [, pending] of session.pendingNamespacePublication) {
    pending.reject(error);
  }
  session.pendingNamespacePublication.clear();
  // SUBSCRIBE_NAMESPACE / SUBSCRIBE_TRACKS も、登録後から REQUEST_OK を受けるまでの間は
  // 購読の reject を保持している。publication と同じく確立前の購読だけを reject する。
  // state は sessionMarkRequestObjectsClosed が先に "closed" にするため判定に使えない
  for (const [, subscription] of session.namespaceSubscriptions) {
    const reject = subscription.reject;
    if (reject === undefined) {
      continue;
    }
    subscription.reject = undefined;
    reject(error);
  }
  for (const [, subscription] of session.tracksSubscriptions) {
    const reject = subscription.reject;
    if (reject === undefined) {
      continue;
    }
    subscription.reject = undefined;
    reject(error);
  }
  // ストリームの作成と要求の書き込みを待っている間の購読の Promise は、
  // namespaceSubscriptions / tracksSubscriptions にまだ登録されていないため、
  // 送信待ちの reject も対象にする (PUBLISH_NAMESPACE の送信待ちと同じ)
  for (const [, pending] of session.pendingNamespaceSubscription) {
    pending.reject(error);
  }
  session.pendingNamespaceSubscription.clear();
  for (const [, pending] of session.pendingTracksSubscription) {
    pending.reject(error);
  }
  session.pendingTracksSubscription.clear();
}

/**
 * セッション終了の後始末を共通化して行う
 *
 * draft-ietf-moq-transport-23 §6.6 (Termination) は終了の手段を定めるのみで、
 * 保留中の待ちを settle させることまでは定めない。アプリを待たせ続けないための
 * ライブラリの方針として、状態を "closed" にし、request 系オブジェクトの
 * state を閉じ、保留中のリクエスト Promise を理由で reject する。
 * 呼び出し元は次の 3 経路である。自前の close() (sessionClose)、
 * transport.closed の解決 / reject の処理、受信ループがセッション終了を
 * 先に検出した sessionNotifyErrorIfActive の分岐。
 * markClosed() は冪等であり pending 系の Map も clear 済みのため、
 * 後から別の経路が呼んでも観測上は変化しない (同じ理由で 1 回だけ settle する)。
 */
export function sessionFinishTermination(session: SessionLifecycleInternal, reason: Error): void {
  session.sessionState = "closed";
  session.pendingAuthTokenRequests?.clear();
  sessionMarkRequestObjectsClosed(session);
  session.pendingSubgroupBuffer.close();
  session.publisherSendQueues.clear();
  session.publisherQueuedCloses.clear();
  for (const stream of session.publisherStreams.values()) stream.queuedCloseDeadline?.cancel();
  for (const pending of session.publisherPendingCloses.values()) pending.cancel();
  session.publisherPendingCloses.clear();
  sessionRejectPendingRequests(session, reason);
  // draft-ietf-moq-transport-23 §11.1.1 / §11.2.1:
  // セッション終了時は公開済み Track の共有送信履歴も解放する。ピア起点の終了や
  // 読み取り側で先に終了を検出した経路でも呼ばれるため、遅れて完了した書き込みで
  // 履歴を復活させない。
  for (const track of session.publishedTracks.values()) {
    disposePublishedSendHistory(track.sharedSendHistory);
  }
  // ピア起点の終了や読み取り側で先に終了を検出した場合も、先着データを解放する。
  for (const requestId of session.fetcherReadyCallbacks.keys()) {
    fireFetcherReadyCallbacks(session, requestId);
  }
  clearReceivedObjectHistory(session.priorGapTrackingByTrack);
}

/**
 * 未完了の購読・fetch が残っているかを返す
 *
 * draft-ietf-moq-transport-23 §6.6.1 (Graceful Session Migration):
 * "The sender SHOULD close the session with GOAWAY_TIMEOUT after the indicated
 *  timeout if there are still open subscriptions or fetches on a connection."
 * pending なリクエストも未完了として含める。
 */
export function sessionHasOpenSubscriptionsOrFetches(session: SessionLifecycleInternal): boolean {
  return (
    session.publishers.size > 0 ||
    session.subscribers.size > 0 ||
    session.fetchers.size > 0 ||
    session.pendingPublish.size > 0 ||
    session.pendingSubscribe.size > 0 ||
    session.pendingFetch.size > 0
  );
}

/**
 * GOAWAY 受信後に Established 購読・fetch が無くなっていれば NO_ERROR で閉じる
 *
 * draft-ietf-moq-transport-23 §6.6.1:
 * "After the client receives a GOAWAY, it's RECOMMENDED that the client waits
 *  until there are no more Established subscriptions before closing the
 *  session with NO_ERROR."
 * 購読・fetch の終了通知 (onRequestDrained) から呼ばれる。
 */
export function sessionCloseIfGoawayDrained(session: SessionLifecycleInternal): void {
  if (session.sessionState !== "connected") {
    return;
  }
  if (!session.receivedGoaway) {
    return;
  }
  if (sessionHasOpenSubscriptionsOrFetches(session)) {
    return;
  }
  void sessionClose(session);
}

/**
 * 確立済みの購読・fetch が 1 つ終了したことを受けて、
 * GOAWAY 後の NO_ERROR クローズ条件を満たすか確認する
 *
 * free function (bidi / publish 系) から `session.onRequestDrained?.()` で
 * 呼ばれる。
 */
export function sessionOnRequestDrained(session: SessionLifecycleInternal): void {
  sessionCloseIfGoawayDrained(session);
}

/**
 * セッションを閉じる
 *
 * draft-ietf-moq-transport-23 Section 6.6:
 * "When WebTransport is used, the session is closed using the
 *  CLOSE_WEBTRANSPORT_SESSION capsule."
 * 正常終了時もユーザー起点で WebTransport を閉じる必要がある。
 * 保持している双方向 / 単方向ストリームの writer を閉じてから transport を閉じることで、
 * QUIC ストリームの FIN 送信とセッション終了通知を行う。
 */
export async function sessionClose(
  session: SessionLifecycleInternal,
  closeCode: number = SessionErrorCode.NO_ERROR,
  reason = "",
): Promise<void> {
  if (session.sessionState === "closed") {
    return;
  }

  // request 系オブジェクトの state を閉じ、保留中のリクエスト Promise を
  // "session closed" で reject する (受信ループが先に検出した場合と共通)
  sessionFinishTermination(session, new Error("session closed"));

  // GOAWAY タイムアウトタイマーをクリア
  if (session.goawayTimeoutId !== null) {
    clearTimeout(session.goawayTimeoutId);
    session.goawayTimeoutId = null;
  }

  // 閉じた Subgroup の追跡をクリア
  session.closedSubgroups.clear();

  // END_OF_GROUP の Group 単位追跡をクリア
  session.receivedEndOfGroupFinalObjectIds.clear();

  // Prior Group ID Gap / Prior Object ID Gap の Track 単位追跡と、
  // FETCH の End of Group / End of Track indicator が確定した終端の追跡をクリア
  session.priorGapTrackingByTrack.clear();

  // GOAWAY 受信追跡をクリア
  session.goawayReceivedOnRequestStreams.clear();

  // pending の無い REQUEST_OK の許容枠をクリア
  session.unmatchedRequestOkAllowances.clear();

  // fill 関連付けをクリア
  session.fillFetchTargets.clear();

  // 受信済み Request ID の追跡をクリア
  session.receivedRequestIds.clear();

  // ストリームごとの未応答 REQUEST_UPDATE 数をクリア
  // (draft-ietf-moq-transport-23 §9.1.7。セッションが終了すると
  //  リクエストストリームも消えるため、以後の判定に使う値は残さない)
  session.receivedRequestUpdateCounts.clear();

  // draft-ietf-moq-transport-23 §8.9:
  // 受信 Authorization Token キャッシュは Session に紐付くため、終了時に破棄する。
  // 上限値は広告値であり Session の構成を表すため維持する。
  session.receivedAuthTokens.clear();

  // PUBLISH 初期 fill の待機者もセッション終了で解放する。待機中の
  // データストリームは cancel され、保持バイトは各ストリームの finally が解放する。
  for (const callbacks of session.publishFillReadyCallbacks.values()) {
    for (const cb of callbacks.slice()) {
      cb();
    }
  }
  session.publishFillReadyCallbacks.clear();
  session.publishingRequestIds.clear();

  // 保持している双方向 / 単方向ストリームの writer / reader を閉じる。
  // peer 側に FIN / RESET_STREAM を送って受信ループを解除させる。
  // 既に閉じている等の理由で例外が出ても無視する。
  //
  // draft-ietf-moq-transport-23 §6.4.2.2: セッション解体は graceful request completion
  // ではないため、リクエストストリームには FIN ではなく abort（RESET 相当）を使う。
  // PUBLISH_DONE 無しの FIN は MUST 違反になり得る。
  const abortWriterSafely = async (
    writer: WritableStreamDefaultWriter<Uint8Array>,
  ): Promise<void> => {
    try {
      await writer.abort();
    } catch {
      // ストリームが既に閉じている / abort されている場合は無視
    }
  };
  const cancelReaderSafely = async (
    reader: ReadableStreamDefaultReader<Uint8Array>,
  ): Promise<void> => {
    try {
      await reader.cancel();
    } catch {
      // 既に解放されている場合は無視
    }
  };

  // SUBSCRIBE_NAMESPACE 用の双方向ストリーム
  // (state の closed 化は sessionFinishTermination 済み)
  for (const subscription of session.namespaceSubscriptions.values()) {
    if (subscription.writer) {
      void abortWriterSafely(subscription.writer);
    }
    if (subscription.streamReader) {
      void cancelReaderSafely(subscription.streamReader);
    }
  }
  session.namespaceSubscriptions.clear();

  // SUBSCRIBE_TRACKS 用の双方向ストリーム
  // draft-ietf-moq-transport-23 §3.6 / §9.17 (SUBSCRIBE_TRACKS)
  // (state の closed 化は sessionFinishTermination 済み)
  for (const subscription of session.tracksSubscriptions.values()) {
    if (subscription.writer) {
      void abortWriterSafely(subscription.writer);
    }
    if (subscription.streamReader) {
      void cancelReaderSafely(subscription.streamReader);
    }
  }
  session.tracksSubscriptions.clear();

  // 受信 SUBSCRIBE_TRACKS の受理状態 (publisher ロール)
  // draft-ietf-moq-transport-23 §3.6 (Subscribing to Tracks by Prefix):
  // 状態だけを破棄する。応答ストリームの writer は同じオブジェクトが requestStreams
  // にも登録されており、下のリクエストストリームの後始末が abort する (二重 abort を
  // 避けるため、ここでは abort しない)。reader は読み取りループの finally が解放する。
  session.incomingTracksSubscriptions.clear();

  // PUBLISH_NAMESPACE 用の双方向ストリーム
  // (state の closed 化は sessionFinishTermination 済み)
  for (const publication of session.namespacePublications.values()) {
    void abortWriterSafely(publication.writer);
    void cancelReaderSafely(publication.streamReader);
  }
  session.namespacePublications.clear();

  // SUBSCRIBE / PUBLISH / FETCH 等のリクエスト用双方向ストリーム
  for (const entry of session.requestStreams.values()) {
    void abortWriterSafely(entry.writer);
  }
  session.requestStreams.clear();

  // Publisher 用の単方向ストリーム (Subgroup ストリーム)
  // draft-ietf-moq-transport-23 §11.3.2 (Closing Subgroup Streams):
  // 省略した Object がある Subgroup は FIN ではなく RESET で閉じる必要があるため、
  // 判定を publishCloseSubgroupStream に任せる。終了処理を遅延させないため完了は待たない
  // (判定結果はセッション終了時には使わない)。
  // Map の反復中に publishCloseSubgroupStream が現在のエントリを削除するが、
  // Map の反復は削除されたエントリを再訪しないため安全である。
  for (const trackAlias of session.publisherStreams.keys()) {
    void publishCloseSubgroupStream(session as unknown as SessionInternal, trackAlias);
  }
  session.publisherStreams.clear();

  // draft-ietf-moq-transport-23 §3.6:
  // セッション終了時は公開済み Track registry も破棄する。各 subscription の
  // データストリーム / リクエストストリームの writer は transport の終了で閉じる
  // (PUBLISH_DONE は送らない。セッション終了は購読の正常終了ではない)。
  session.publishedTracks.clear();

  // 制御用送信ストリーム (単方向) を閉じる。
  // writer は SETUP 送信時に releaseLock しているため、ここでは underlying stream を閉じる。
  if (session.controlSendStream) {
    try {
      await session.controlSendStream.close();
    } catch {
      // ストリームが既に閉じている場合は無視
    }
  }

  // 保持している datagram writer を解放する。
  // 一度も sendDatagram していない場合は未取得 (undefined) なので何もしない。
  if (session.datagramWriter !== undefined) {
    try {
      session.datagramWriter.releaseLock();
    } catch {
      // 既に解放されている場合は無視
    }
    session.datagramWriter = undefined;
  }

  // 受信双方向ストリームの reader を解放する
  if (session.incomingBidiStreamReader) {
    try {
      await session.incomingBidiStreamReader.cancel();
    } catch {
      // 既にキャンセル済みの場合は無視
    }
    try {
      session.incomingBidiStreamReader.releaseLock();
    } catch {
      // 既に解放されている場合は無視
    }
    session.incomingBidiStreamReader = undefined;
  }

  // WebTransport セッションを閉じて peer に終了を通知する
  try {
    session.transport.close({ closeCode, reason });
  } catch {
    // 既に閉じている場合は無視
  }

  // close コールバックはコンストラクタの transport.closed 監視で呼ばれる
}

/**
 * セッションエラーを通知してセッションを閉じる
 *
 * draft-ietf-moq-transport-23 Section 6.6:
 * プロトコル違反等のエラーが発生した場合、セッションを閉じる必要がある。
 * アプリ登録の error コールバックが throw しても close() は必ず実行する
 * (通知の成否で終了手順が止まると、違反を検出しながらセッションが開いた
 * ままになる)。後続処理を継続する点はリクエストストリーム上の GOAWAY
 * ハンドラや fetcher error 通知と同様だが、握り潰しっぱなしにせずデバッグ
 * 記録に残す点は本関数固有の配慮である。コールバックの throw は再
 * throw しない (呼び出し元 catch への再流入による誤変換・二重通知を避けるため)。
 */
export function sessionCloseWithError(
  session: SessionLifecycleInternal,
  error: SessionError,
): void {
  try {
    session.callbacks.error?.(error);
  } catch (callbackError) {
    // アプリの error コールバックの throw はデバッグ記録に残す。
    // Fetch ヘッダを持たないため emitDataStreamErrorDebug(callbackError, null)
    // で記録する (typeName は "DATA_STREAM_ERROR" になる)。
    // 記録自体の throw (debug コールバックの throw) は呼び出し元へ伝播させない。
    try {
      sessionEmitDataStreamErrorDebug(session, callbackError, null);
    } catch {
      // デバッグ記録の失敗は無視する
    }
  } finally {
    void sessionClose(session, error.code, error.message);
  }
}

/**
 * FIELD_LENGTH_EXCEEDED の SessionError か判定する
 *
 * 制御メッセージの Message Length 超過を表す唯一のエラーコードであり、
 * 受信ループの close 判定で共通に使う。
 */
export function isFieldLengthExceededError(error: unknown): error is SessionError {
  return error instanceof SessionError && error.code === SessionErrorCode.FIELD_LENGTH_EXCEEDED;
}

/**
 * FIELD_LENGTH_EXCEEDED によるセッション終了を 1 回だけ実行する
 *
 * draft-ietf-moq-transport-23 §9:
 * 制御メッセージの Message Length がローカル上限を超えた場合、受信ループは
 * FIELD_LENGTH_EXCEEDED でセッションを閉じる。
 *
 * 呼び出し側が「FIELD_LENGTH_EXCEEDED を処理済み」かどうかで汎用の close 経路への
 * フォールバックを止められるよう、戻り値は「閉じたか」ではなく「FLE として処理したか」
 * を返す。閉鎖済みのセッションでは何もしないが true を返す。これにより、複数の
 * 受信ループが同じ終了を検知しても error コールバックの二重通知を防げる
 * (sessionCloseWithError 自体は冪等ではない)。
 *
 * @returns FIELD_LENGTH_EXCEEDED として処理したなら true。
 *   セッションが閉鎖済みで閉じなかった場合も true。それ以外は false。
 */
export function sessionHandleFieldLengthExceeded(
  session: {
    readonly sessionState: SessionState;
  },
  closeWithError: (error: SessionError) => void,
  error: unknown,
): boolean {
  if (!isFieldLengthExceededError(error)) {
    return false;
  }
  if (session.sessionState === "connected") {
    closeWithError(error);
  }
  // 閉鎖済みでも FLE は処理済みとして true を返す (呼び出し側の汎用 close を抑止する)
  return true;
}

/**
 * read loop で発生したエラーを必要なときだけ callbacks.error に通知する
 *
 * draft-ietf-moq-transport-23 Section 6.6:
 * Peer 起点で WebTransport セッションが閉じた場合、各ストリームの read() は
 * reject するが、これは正常な終了通知であり onError には流さない。
 * sessionState がすでに connected でない場合はスキップする。error が
 * WebTransport セッション終了起源の場合は通知せず、transport.closed を
 * 待たずに sessionFinishTermination で状態と保留中の Promise を終了させる
 * (受信ループが終了を先に検出しても、アプリの await を残さない)。
 * それ以外のみ callbacks.error に通知する。
 */
export function sessionNotifyErrorIfActive(session: SessionLifecycleInternal, error: Error): void {
  if (session.sessionState !== "connected") {
    return;
  }
  if (isSessionClosedError(error)) {
    sessionFinishTermination(session, error);
    return;
  }
  session.callbacks.error?.(error);
}

/**
 * デバッグメッセージを通知する
 */
export function sessionEmitDebug(
  session: SessionLifecycleInternal,
  direction: "send" | "recv",
  type: number,
  payload: Uint8Array,
  decoded?: Record<string, unknown>,
): void {
  if (!session.callbacks.debug) return;

  // exactOptionalPropertyTypes では optional な decoded に undefined を渡せないため、
  // 値がある場合だけ載せる
  const debugMessage = {
    direction,
    type,
    typeName: getMessageTypeName(type),
    payload,
    timestamp: Date.now(),
  };
  session.callbacks.debug(decoded === undefined ? debugMessage : { ...debugMessage, decoded });
}

/**
 * アプリのコールバック例外をデバッグ記録に残す
 *
 * 握り潰した例外を無音にしないための記録である。受信メッセージに対応しない
 * 記録のため payload は空にし、typeName でどのコールバックかを示す。
 * 記録自体の throw (debug コールバックの throw) は呼び出し元へ伝播させない。
 */
export function sessionEmitCallbackErrorDebug(
  session: SessionLifecycleInternal,
  typeName: string,
  error: unknown,
): void {
  try {
    session.callbacks.debug?.({
      direction: "recv",
      type: 0,
      typeName,
      payload: new Uint8Array(0),
      decoded: {
        error: error instanceof Error ? error.message : String(error),
      },
      timestamp: Date.now(),
    });
  } catch {
    // デバッグ記録の失敗は無視する
  }
}

/**
 * DATA_STREAM_ERROR のデバッグログを出力する
 *
 * FETCH データストリームの場合は対象の requestId を含めて追跡できるようにする。
 * fetchHeader は Fetch ヘッダーパース時にのみ設定されるため、非 null なら
 * FETCH データストリームと判定できる。
 */
export function sessionEmitDataStreamErrorDebug(
  session: SessionLifecycleInternal,
  err: unknown,
  fetchHeader: FetchHeader | null,
): void {
  session.callbacks.debug?.({
    direction: "recv",
    type: 0,
    typeName: "DATA_STREAM_ERROR",
    payload: new Uint8Array(0),
    decoded: {
      error: err instanceof Error ? err.message : String(err),
      ...(fetchHeader ? { requestId: fetchHeader.requestId.toString() } : {}),
    },
    timestamp: Date.now(),
  });
}

/**
 * GOAWAY を送信する
 *
 * draft-ietf-moq-transport-23 Section 9.2 (GOAWAY):
 * "A client MUST send a zero-length New Session URI in any GOAWAY."
 * moqt-js はクライアント実装のため、newSessionUri は常に空文字列を送る。
 */
export async function sessionGoaway(
  session: SessionLifecycleInternal,
  newSessionUri?: string,
  timeout?: bigint,
): Promise<void> {
  if (session.sentGoaway) {
    throw new Error("GOAWAY already sent");
  }

  // draft-ietf-moq-transport-23 Section 9.2 (GOAWAY):
  // "A client MUST send a zero-length New Session URI in any GOAWAY."
  // moqt-js はクライアント実装のため、newSessionUri は常に空文字列
  if (newSessionUri !== undefined && newSessionUri !== "") {
    throw new Error("client MUST send GOAWAY with empty New Session URI");
  }

  session.sentGoaway = true;

  const goawayTimeout = timeout ?? 0n;
  const payload = encodeGoawayPayload({
    type: MessageType.GOAWAY,
    newSessionUri: "",
    timeout: goawayTimeout,
  });

  await session.sendControlMessage(MessageType.GOAWAY, payload, {
    newSessionUri: newSessionUri ?? "",
    timeout: goawayTimeout.toString(),
  });

  // draft-ietf-moq-transport-23 Section 6.6.1:
  // "The sender SHOULD close the session with GOAWAY_TIMEOUT after
  // the indicated timeout if there are still open subscriptions or
  // fetches on a connection."
  // 未完了の購読・fetch が無い場合は期限を待たずに閉じる必要がないため
  // タイマーを張らない。
  if (goawayTimeout > 0n && sessionHasOpenSubscriptionsOrFetches(session)) {
    session.goawayTimeoutId = setTimeout(() => {
      if (session.sessionState === "connected") {
        sessionCloseWithError(
          session,
          new SessionError("GOAWAY timeout expired", SessionErrorCode.GOAWAY_TIMEOUT),
        );
      }
    }, clampTimeoutMs(goawayTimeout));
  }
}

/**
 * GOAWAY メッセージを処理する
 *
 * draft-ietf-moq-transport-23 Section 9.2 (GOAWAY):
 * GOAWAY を受信したエンドポイントは SUBSCRIBE, PUBLISH, FETCH, PUBLISH_NAMESPACE,
 * SUBSCRIBE_NAMESPACE, TRACK_STATUS を含む新規リクエストを peer に対して
 * 開始すべきでない。
 *
 * 複数の GOAWAY メッセージを受信した場合、エンドポイントは UNEXPECTED_MESSAGE で
 * セッションを終了しなければならない (§9.2)。
 */
export function sessionHandleGoaway(
  session: SessionLifecycleInternal,
  payload: Uint8Array,
): Record<string, unknown> {
  // 複数回の GOAWAY 受信は UNEXPECTED_MESSAGE (§9.2)
  if (session.receivedGoaway) {
    sessionCloseWithError(
      session,
      new SessionError("received multiple GOAWAY messages", SessionErrorCode.UNEXPECTED_MESSAGE),
    );
    return { error: "Multiple GOAWAY messages received" };
  }

  // デコードに失敗した場合（trailing data 等）は decode 関数が返す §12.2 の
  // コード (MALFORMED_MESSAGE 等) でセッションを閉じる。
  // receivedGoaway はデコード成功後に立てることで、半端状態を避ける
  let msg: ReturnType<typeof decodeGoawayPayload>;
  try {
    msg = decodeGoawayPayload(payload);
  } catch (error) {
    const sessionError = toProtocolViolationSessionError(error);
    if (sessionError) {
      sessionCloseWithError(session, sessionError);
      return { error: "GOAWAY decode failed" };
    }
    throw error;
  }

  session.receivedGoaway = true;

  // draft-ietf-moq-transport-23 §9.2 / §3.4.1:
  // GOAWAY 後は新しい要求を期待しないため、受信 PUBLISH の初期 fill を待って
  // いるデータストリームを即座に解放する。Session 終了まで 5 秒待たせない。
  // settle は反復中に該当キーを削除するが、Map の keys() 反復は削除済み
  // エントリを飛ばすだけで例外にならない。アプリのコールバックより先に実行し、
  // コールバック例外で解放がスキップされないようにする。
  for (const requestId of session.publishFillReadyCallbacks.keys()) {
    incomingSettlePublishFillWaiters(session as unknown as SessionInternal, requestId);
  }

  // GOAWAY コールバックを呼び出す。アプリのコールバック例外は制御ループの catch が
  // callbacks.error へ流し、セッションは閉じない (startControlMessageLoop の契約)
  session.callbacks.goaway?.(msg.newSessionUri);

  // draft-ietf-moq-transport-23 Section 6.6.1:
  // "After the client receives a GOAWAY, it's RECOMMENDED that the client
  //  waits until there are no more Established subscriptions before closing
  //  the session with NO_ERROR."
  // 期限到達時に Established 購読・fetch が残っていれば閉じず、購読終了時の
  // onRequestDrained に NO_ERROR クローズを委ねる。残っていなければ閉じる。
  if (msg.timeout > 0n) {
    session.goawayTimeoutId = setTimeout(() => {
      sessionCloseIfGoawayDrained(session);
    }, clampTimeoutMs(msg.timeout));
  }

  return {
    newSessionUri: msg.newSessionUri,
    timeout: msg.timeout.toString(),
  };
}

/**
 * 制御ストリームの閉鎖を CLOSED_CONTROL_STREAM として扱う
 *
 * draft-ietf-moq-transport-23 §6.3:
 * 「A control stream MUST NOT be closed at the underlying transport layer
 *  during the session's lifetime.  If the control stream is closed, the peer
 *  MUST close the session with CLOSED_CONTROL_STREAM.」
 * FIN 経路 (done) と RESET_STREAM 経路 (isPeerStreamError) で
 * sessionState === "connected" のガードを共通化し、片方だけの修正漏れと
 * 既に閉じたセッションへの誤通知を防ぐ。
 */
export function sessionCloseControlStreamViolation(
  session: SessionLifecycleInternal,
  message: string,
): void {
  if (session.sessionState !== "connected") {
    return;
  }
  sessionCloseWithError(session, new SessionError(message, SessionErrorCode.CLOSED_CONTROL_STREAM));
}

/**
 * 制御ストリーム上のメッセージを処理する
 *
 * draft-ietf-moq-transport-23 Section 6.3:
 * リクエスト/レスポンス (SUBSCRIBE_OK, PUBLISH_OK, FETCH_OK, REQUEST_OK,
 * REQUEST_ERROR) は双方向ストリームに移動した。
 * 制御ストリームに残るのは GOAWAY のみ。
 * draft-ietf-moq-transport-23 Section 6.3
 *
 * draft-ietf-moq-transport-23 Section 9.13 (PUBLISH_NAMESPACE):
 * PUBLISH_NAMESPACE は新しい双方向ストリームの先頭メッセージとして送信される。
 * 制御ストリーム上で受信した場合は UNEXPECTED_MESSAGE でセッションを閉じる。
 */
export function sessionHandleControlMessage(
  session: SessionLifecycleInternal,
  type: number,
  payload: Uint8Array,
): void {
  session.statsControlMessagesReceived++;
  let decoded: Record<string, unknown> | undefined;

  switch (type) {
    case MessageType.PUBLISH_DONE:
      // draft-ietf-moq-transport-23 Section 9.9 (PUBLISH_DONE):
      // PUBLISH_DONE は双方向ストリーム上でのみ送信される。
      // 制御ストリーム上で受信した場合は仕様違反。
      sessionCloseWithError(
        session,
        new SessionError(
          "received PUBLISH_DONE on control stream, expected on bidirectional stream",
          SessionErrorCode.UNEXPECTED_MESSAGE,
        ),
      );
      return;
    case MessageType.GOAWAY:
      decoded = sessionHandleGoaway(session, payload);
      break;
    default:
      // draft-ietf-moq-transport-23 Section 9 (Control Messages):
      // "An endpoint that receives an unknown message type MUST close the session."
      sessionCloseWithError(
        session,
        new SessionError(
          `unknown control message type: 0x${type.toString(16)}`,
          SessionErrorCode.UNEXPECTED_MESSAGE,
        ),
      );
      return;
  }

  sessionEmitDebug(session, "recv", type, payload, decoded);
}

/**
 * 制御ストリームの受信ループを開始する
 *
 * draft-ietf-moq-transport-23 §12.2 (CONTROL_MESSAGE_TIMEOUT):
 * 半端な制御メッセージを保持したまま待ち続けるピアを期限で打ち切る。
 */
export function sessionStartControlMessageLoop(session: SessionLifecycleInternal): void {
  void (async () => {
    if (!session.controlReceiveStream || !session.controlReader) return;

    const reader = session.controlReceiveStream.getReader();

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const clearTimeoutHandle = (): void => {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
    };
    const armTimeout = (): void => {
      clearTimeoutHandle();
      if (session.controlMessageTimeoutMs <= 0) {
        return;
      }
      timeoutHandle = setTimeout(() => {
        timeoutHandle = null;
        if (session.sessionState === "connected") {
          sessionCloseWithError(
            session,
            new SessionError(
              `control message timed out: ${session.controlReader?.bufferedBytes ?? 0} bytes buffered`,
              SessionErrorCode.CONTROL_MESSAGE_TIMEOUT,
            ),
          );
        }
        // セッション終了でストリームの読み取りが終わらない実装でもループを終わらせる
        void reader.cancel("control message timeout").catch(() => {});
      }, session.controlMessageTimeoutMs);
    };

    try {
      while (session.sessionState === "connected") {
        const { value, done } = await reader.read();
        if (done) {
          sessionCloseControlStreamViolation(session, "control stream closed unexpectedly");
          break;
        }

        const messages = session.controlReader.feed(value);
        for (const msg of messages) {
          sessionHandleControlMessage(session, msg.type, msg.payload);
        }
        // 半端なメッセージが残っている間だけ期限を張る
        if (session.controlReader.hasBufferedBytes) {
          armTimeout();
        } else {
          clearTimeoutHandle();
        }
      }
    } catch (err) {
      // draft-ietf-moq-transport-23 §9:
      // 受信した制御メッセージの Message Length がローカル上限を超えた場合、
      // ControlStreamReader.feed は FIELD_LENGTH_EXCEEDED の SessionError を投げる。
      // そのコードでセッションを閉じる。
      if (
        sessionHandleFieldLengthExceeded(
          session,
          (sessionError) => {
            sessionCloseWithError(session, sessionError);
          },
          err,
        )
      ) {
        // FIELD_LENGTH_EXCEEDED として処理済み (閉鎖済みの場合を含む)。
        // 以降の通知は行わない。
        return;
      }
      // draft-ietf-moq-transport-23 §6.3:
      // 制御ストリームの RESET_STREAM (ピア起因の stream error) は
      // CLOSED_CONTROL_STREAM でセッションを閉じる。セッション終了起源
      // (source: "session") の read 失敗は正常な終了通知であり通知しない。
      // それ以外 (アプリコールバックの throw 等) は notifyErrorIfActive に
      // 委ね、セッションを閉じない。
      if (isPeerStreamError(err)) {
        sessionCloseControlStreamViolation(
          session,
          `control stream reset by peer: ${err instanceof Error ? err.message : String(err)}`,
        );
      } else if ((err as { source?: unknown } | null)?.source !== "session") {
        sessionNotifyErrorIfActive(session, err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      clearTimeoutHandle();
      reader.releaseLock();
    }
  })();
}
