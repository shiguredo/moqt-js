/**
 * 実リレーへ接続する E2E テスト用のテストページ
 *
 * `window.__moqtE2E` に実リレーへ接続する操作を露出する。Playwright の spec は
 * `page.evaluate` 経由でこれを呼び、戻り値をそのまま検証する。モックやスタブは使わず、
 * 実ブラウザの WebTransport と実リレーだけを使う。
 *
 * 接続先 (`moqt://...`) は spec が環境変数 `TEST_MOQT_URI` から読んでここへ渡す。
 * ブラウザには `process.env` が無いため、テストページ自身は環境変数を読まない。
 *
 * Publisher と Subscriber は開始と観測を分けている。開始した時点でハンドルの ID を返し、
 * spec は `expect.poll` で状態を待ってから次の段階へ進む。固定の sleep で待つと、
 * 遅い runner でだけ落ちる flaky なテストになる。
 */

import {
  connect,
  createMediaPublisher,
  createMediaSubscriber,
  RequestError,
  type AudioDelivery,
  type Fetcher,
  type FetchOptions,
  type LocationFilter,
  type MediaPublisher,
  type MediaSubscriber,
  type MediaSubscriberOptions,
  type NamespacePublication,
  type NamespaceSubscription,
  type Session,
  type Subscriber,
  type TracksSubscription,
} from "moqt-js";

/**
 * close の通知を待つ上限 (ミリ秒)
 *
 * 下位 WebTransport の closed はローカルでも次のタスクで解決するため、数十ミリ秒で
 * 通知される。届かない場合は接続そのものが異常であるため、待ち続けずに結果を返して
 * spec 側の assert に委ねる。
 */
const CLOSE_NOTIFICATION_TIMEOUT_MS = 10_000;

/**
 * FETCH の応答 (FETCH_OK) を待つ上限 (ミリ秒)
 *
 * relay が取得範囲の欠損 Object の fill を待つと、FETCH_OK がいつまでも返らない。
 * 待ち続けるとテストのタイムアウト (90 秒) まで原因が分からないため、上限で打ち切って
 * 何を待っていたかをメッセージに残す。
 */
const FETCH_RESPONSE_TIMEOUT_MS = 30_000;

/**
 * TRACK_STATUS の応答 (REQUEST_OK) を待つ上限 (ミリ秒)
 *
 * relay が TRACK_STATUS を処理できない場合は応答が返らないことがある。テストの
 * タイムアウトまで原因が分からない状態を避けるため、上限で打ち切って結果へ残す。
 */
const TRACK_STATUS_RESPONSE_TIMEOUT_MS = 15_000;

/** 実リレーへ接続して切断する操作の入力 */
export interface ConnectRelayOptions {
  /** 接続先の MOQT URI (`moqt://...`) */
  url: string;
}

/** 実リレーへ接続して切断した結果 */
export interface ConnectRelayResult {
  /** SETUP の交換まで完了していれば "connected" */
  state: string;
  /** SETUP に AUTHORIZATION TOKEN を載せたか */
  authorizationTokenPresent: boolean;
  /** 閉じたことを通知されたか */
  closeNotified: boolean;
  /** 通知された close code (未通知は null) */
  closeCode: number | null;
  /** 通知された close reason (未通知は空文字列) */
  closeReason: string;
  /** セッションが通知したエラー (日本語のテストログに出るため、接続先は伏せる) */
  errors: string[];
}

/** Publisher を開始する操作の入力 */
export interface StartPublisherOptions {
  url: string;
  /** Track Namespace。spec がテストごとに一意な値を渡す */
  namespace: string[];
  /**
   * 音声も配信する。省略すると映像だけを配信する。
   *
   * 音声のソースは偽のマイク (Chromium の fake device) である。spec は
   * `--use-fake-device-for-media-stream` を付けて動かす (CI の runner は入力デバイスを
   * 持たないため。tests/e2e/relay/audio-timestamp.spec.ts と同じ条件)
   */
  audio?: {
    /**
     * 音声のコーデック。偽のマイクの音声をこのコーデックで符号化する。
     *
     * aac は「取り出した形式 (偽のマイクは 16 kHz モノラル) を AAC で符号化できるかを
     * 配信開始前に確かめる」経路のテストに使う。Chromium の AAC エンコーダーは
     * 44100 / 48000 Hz だけに対応するため、この条件では start() が明確なエラーで
     * 失敗することを確かめられる
     */
    codec: "opus" | "aac";
    bitrate: number;
    /** 音声 Object の送り方 (未指定ならライブラリの既定 "datagram")。draft-ietf-moq-transport-23 §11 */
    delivery?: AudioDelivery;
    /**
     * 取り出し経路へ要求するサンプルレート。省略時は既定の 48000 Hz
     *
     * 要求は Catalog と AudioEncoder の設定にはならず、経路が返した形式が使われる。
     * 指定値の扱いを検証する spec が、マイクと違う値を渡すために使う
     */
    sampleRate?: number;
    /** 取り出し経路へ要求するチャンネル数。省略時は既定の 2。使い道は `sampleRate` と同じ */
    channels?: number;
  };
  /**
   * namespace を PUBLISH_NAMESPACE で告知する (既定は false)
   *
   * draft-ietf-moq-transport-23 §4.1: true のとき、PUBLISH の後に PUBLISH_NAMESPACE を
   * 送って REQUEST_OK を待つ。relay の SUBSCRIBE_NAMESPACE で発見できるかを確かめる spec が使う
   */
  announceNamespace?: boolean;
}

/** Publisher の音声の観測結果 (音声を配信していなければ null) */
export interface PublisherAudioStatus {
  /** 送信を開始した音声 Object の数 (送信完了を待たずに数える) */
  framesSent: number;
  /** 送信キューに残っている音声フレームの数 */
  sendQueueFrames: number | null;
  /** 直近に送信が終わった音声を撮ってから送信完了までの時間 (ミリ秒) */
  sendLagMs: number | null;
  /** 停止時に encoder の flush で送れた末尾の Object の数 */
  tailFlushedFrames: number;
  /** 停止時に encoder の flush で送れた末尾の長さ (ミリ秒) */
  tailFlushedMs: number;
  /** 停止時に読んだが送れなかった末尾の Object の数 */
  tailDroppedFrames: number;
  /** 停止時に読んだが送れなかった末尾の長さ (ミリ秒) */
  tailDroppedMs: number;
  /** 停止時の flush か送信の待ちが上限で打ち切られた回数 */
  tailFlushTimeoutCount: number;
}

/**
 * 配信に使った音声トラックが報告した形式
 *
 * トラックの `getSettings()` の値である。`MediaStreamTrackProcessor` 経路はこの値を実際に
 * 流れる形式として読む (無い項目は要求値) ため、Catalog の宣言と突き合わせられる。Web Audio
 * 経路では符号化に使う形式 (AudioContext のサンプルレートと要求したチャンネル数) とは限らない
 */
export interface PublisherTrackAudioFormat {
  /** トラックが報告したサンプルレート (報告が無ければ null) */
  sampleRate: number | null;
  /** トラックが報告したチャンネル数 (報告が無ければ null) */
  channelCount: number | null;
}

/**
 * Publisher が受信した SUBSCRIBE_TRACKS 1 件の観測結果
 *
 * draft-ietf-moq-transport-23 §3.6 (Subscribing to Tracks by Prefix):
 * relay が上流の publisher へ SUBSCRIBE_TRACKS を転送すると、publisher は
 * `ConnectCallbacks.authorizeSubscribeTracks` で受理を判断する。テストページは
 * 判断の内容を検証しないため常に受理し、その観測値だけを残す。
 */
export interface PublisherSubscribeTracksRequestStatus {
  /** relay が付けた Request ID (bigint は精度を保つため文字列で返す) */
  requestId: string;
  /** 受信した Track Namespace Prefix */
  trackNamespacePrefix: string[];
  /** 認可の結果 (このテストページは常に受理する) */
  accepted: boolean;
}

/** Publisher が受信した SUBSCRIBE_TRACKS の観測結果 */
export interface PublisherSubscribeTracksStatus {
  /** 受信した SUBSCRIBE_TRACKS の回数 */
  received: number;
  /** 受信した SUBSCRIBE_TRACKS の一覧 (受信順) */
  requests: PublisherSubscribeTracksRequestStatus[];
}

/** Publisher の観測結果 */
export interface PublisherStatus {
  state: string;
  /** 送信した映像フレーム数 */
  framesSent: number;
  keyFramesSent: number;
  droppedFrames: number;
  /** 配信中の Group ID。FETCH の Location Filter の絶対指定に使う */
  currentGroupId: number;
  /** 音声の送信統計 (音声を配信していなければ null) */
  audio: PublisherAudioStatus | null;
  /** 配信に使った音声トラックが報告した形式 (音声を配信していなければ null) */
  trackAudioFormat: PublisherTrackAudioFormat | null;
  /**
   * 受信した SUBSCRIBE_TRACKS の観測結果
   *
   * 単一のリレーでは、relay が publisher から直接 PUBLISH を受けているため
   * SUBSCRIBE_TRACKS を上流へ転送しない実装があり得る。その場合は 0 件になる
   */
  subscribeTracks: PublisherSubscribeTracksStatus;
  errors: string[];
}

/** Subscriber を開始する操作の入力 */
export interface StartSubscriberOptions {
  url: string;
  namespace: string[];
  /** 音声も購読する (省略すると映像だけを購読する) */
  audio?: boolean;
  /**
   * 購読する音声のコーデック (省略時は opus)
   *
   * 映像と同じく、テストページは catalog から自動取得せず明示する。AAC の配信を
   * 購読する経路を確かめるときに "aac" を渡す
   */
  audioCodec?: "opus" | "aac";
  /**
   * 映像も購読する (既定は true)。
   *
   * 配信側が映像トラックを catalog に載せていない場合 (音声だけの配信) は false にする。
   * catalog に無いトラックを購読すると "video track 'video' not found in catalog" で
   * 失敗し、音声だけを見たいテストがそのエラーに巻き込まれる
   */
  video?: boolean;
  /**
   * SUBSCRIBE に載せる RENDEZVOUS_TIMEOUT (ms)
   *
   * draft-ietf-moq-transport-23 §9.19.6: publisher の出現を待つ上限。省略すると
   * パラメータを載せない (relay の既定 0)
   */
  rendezvousTimeout?: number;
}

/** startSubscriberFailure が受け取るオプション (実際に使うフィールドだけ) */
export type StartSubscriberFailureOptions = Pick<
  StartSubscriberOptions,
  "url" | "namespace" | "rendezvousTimeout"
>;

/** Subscriber の開始失敗の観測結果 */
export interface SubscriberStartFailure {
  /** relay の REQUEST_ERROR (RequestError) として届いたか */
  isRequestError: boolean;
  /** RequestError の code (RequestErrorCode の値。RequestError でなければ null) */
  code: number | null;
  /** Retry Interval の生値 (「ミリ秒 + 1」)。bigint は精度を保つため文字列で返す。無ければ null */
  retryInterval: string | null;
  /** 失敗のメッセージ (接続先は伏せたもの) */
  message: string;
}

/**
 * Subscriber の音声の観測結果
 *
 * 「途切れの少なさ」を数値で見るための値である。分母は鳴らすと決めた音の長さ
 * (`playedMs`) であり、補間率は `concealedMs` / `playedMs`、捨て率は `droppedMs` /
 * `playedMs` になる。経路別の受信数は、Subgroup が再送されるのに対して Datagram は
 * 再送されない (draft-ietf-moq-transport-23 §11.2) ため、欠落率と合わせて経路ごとに比べる
 */
export interface SubscriberAudioStatus {
  /** 復号へ渡した音声 Object の数 (`subgroupFramesReceived` と `datagramFramesReceived` の和) */
  framesReceived: number;
  subgroupFramesReceived: number;
  datagramFramesReceived: number;
  /** 直近に復号の出力で観測した、音声 Object の到着時刻と LOC TIMESTAMP の差 (ミリ秒) */
  inputLagMs: number | null;
  /** 復号順が確定した後に届いて復号に渡さなかった音声 Object の数 (累積) */
  lateAudioObjectsDropped: number;
  /** 鳴らすと決めた音の長さ (ミリ秒)。補間率と捨て率の分母 */
  playedMs: number;
  /** 補間した合計 (ミリ秒) */
  concealedMs: number;
  /** 並べすぎとして捨てた長さ (ミリ秒) */
  droppedMs: number;
  /** 鳴らさなかった音の数 */
  missedFrames: number;
}

/**
 * Catalog が宣言した音声トラックの形式
 *
 * 配信側が取り出し経路から写した値である。宣言と実際に流れる形式が食い違うと復号が
 * 壊れるため、spec が宣言そのものを確かめられるようにする
 */
export interface CatalogAudioFormat {
  /** Catalog の samplerate (宣言が無ければ null) */
  samplerate: number | null;
  /** Catalog の channelConfig (宣言が無ければ null) */
  channelConfig: string | null;
}

/** Subscriber の観測結果 */
export interface SubscriberStatus {
  state: string;
  /** Catalog を受信して解決できたか */
  hasCatalog: boolean;
  /** 受信した MediaStream に映像トラックがあるか */
  hasVideoTrack: boolean;
  framesReceived: number;
  keyFramesReceived: number;
  bytesReceived: number;
  /** 音声の受信と再生の観測結果 (音声を購読していなければ null) */
  audio: SubscriberAudioStatus | null;
  /** Catalog が宣言した音声トラックの形式 (音声トラックが無ければ null) */
  catalogAudioFormat: CatalogAudioFormat | null;
  errors: string[];
}

/** SUBSCRIBE_TRACKS で確立した購読 1 件の観測結果 */
export interface TracksSubscriberPublicationStatus {
  /** PUBLISH の Track Namespace (要求した prefix と PUBLISH の suffix を連結したもの) */
  namespace: string[];
  /** PUBLISH の Track Name */
  trackName: string;
  /** 受信した Object の数 */
  objectCount: number;
  /** 購読の受信で起きたエラー (接続先は伏せたもの) */
  errors: string[];
}

/** SUBSCRIBE_TRACKS で PUBLISH_SKIPPED が届いた Track の観測結果 */
export interface TracksSubscriberSkippedStatus {
  /** PUBLISH_SKIPPED の Track Namespace (要求した prefix と suffix を連結したもの) */
  namespace: string[];
  trackName: string;
}

/** SUBSCRIBE_TRACKS を行う Subscriber の観測結果 */
export interface TracksSubscriberStatus {
  /** "active" / "closed" */
  state: string;
  /** PUBLISH で確立した購読の一覧 (PUBLISH の到着順) */
  publications: TracksSubscriberPublicationStatus[];
  /** PUBLISH_SKIPPED で知らされた Track の一覧 */
  skipped: TracksSubscriberSkippedStatus[];
  /** セッションと SUBSCRIBE_TRACKS の要求で起きたエラー (接続先は伏せたもの) */
  errors: string[];
}

/** SUBSCRIBE_TRACKS を行う Subscriber を開始する操作の入力 */
export interface StartTracksSubscriberOptions {
  url: string;
  /** 購読する Track Namespace Prefix */
  trackNamespacePrefix: string[];
}

/**
 * FETCH の取得範囲 (相対指定)
 *
 * draft-ietf-moq-transport-23 Section 9.19.9:
 * `{ startGroup }` の 1 フィールド (Location Filter Type 0x01) は相対指定であり、
 * Start Group = Largest Object の Group + 1 - startGroup になる。
 */
export interface FetchRelativeFilterOptions {
  startGroup: number;
}

/**
 * FETCH の取得範囲 (絶対開始)
 *
 * draft-ietf-moq-transport-23 Section 9.19.9:
 * `{ startGroup, startObject }` の 2 フィールド (Location Filter Type 0x02) は絶対開始として解釈される。
 */
export interface FetchAbsoluteFilterOptions {
  startGroup: number;
  startObject: number;
}

/**
 * FETCH の取得範囲
 *
 * bigint は page.evaluate の引数として運べないため number で受け取り、テストページ側で
 * bigint へ変換する。指定しない場合は {0, 0} から Largest Object までを要求する。
 */
export type FetchFilterOptions = FetchRelativeFilterOptions | FetchAbsoluteFilterOptions;

/** FETCH を開始する操作の入力 */
export interface StartFetchOptions {
  url: string;
  namespace: string[];
  /** 対象の Track Name */
  trackName: string;
  /**
   * 取得する範囲。省略すると全オブジェクト ({0, 0} から Largest Object まで) を要求する。
   * draft-ietf-moq-transport-23 Section 9.19.9 (LOCATION FILTER Parameter)
   */
  filter?: FetchFilterOptions;
  /**
   * FILL TIMEOUT (ミリ秒)
   * draft-ietf-moq-transport-23 §9.19.5 (FILL TIMEOUT Parameter)
   *
   * relay が欠損 Object の fill を待つ最大時間。0 は即座に利用可能な Object だけを要求する。
   * 省略するとパラメータを送らず、fill を待つ時間は relay の既定に委ねられる。
   */
  fillTimeout?: number;
}

/** FETCH の観測結果 */
export interface FetchStatus {
  state: string;
  /** end が通知されたか (取得範囲の終端まで到達したか) */
  endNotified: boolean;
  /** Track 終端を確認済みか (FETCH 応答では変更されず、End of Track indicator (0x81) を受信すると true になる) */
  endOfTrack: boolean;
  objectCount: number;
  bytesReceived: number;
  /** 取得した Group ID の一覧 (要求した範囲の検証に使う) */
  groupIds: string[];
  errors: string[];
}

/** TRACK_STATUS_OK が運んだパラメータの観測値 */
export interface TrackStatusParameterObservation {
  /** Message Parameter の Type */
  type: number;
  /** 値のバイト列 (16 進) */
  valueHex: string;
}

/** TRACK_STATUS_OK が運んだ Track Property の観測値 */
export interface TrackStatusPropertyObservation {
  /** Track Property の Type (bigint は精度を保つため文字列で返す) */
  id: string;
  /** 数値の値 (無ければ null) */
  value: string | null;
  /** バイト列の値 (16 進。無ければ null) */
  dataHex: string | null;
}

/** TRACK_STATUS の観測結果 */
export interface TrackStatusObservation {
  /** "ok" / "error" / "timeout" */
  state: string;
  /** REQUEST_ERROR (RequestError) として届いたか */
  isRequestError: boolean;
  /** RequestError の code (RequestError でなければ null) */
  code: number | null;
  /** Retry Interval の生値 (「ミリ秒 + 1」)。無ければ null */
  retryInterval: string | null;
  /** TRACK_STATUS_OK のパラメータ */
  parameters: TrackStatusParameterObservation[];
  /** TRACK_STATUS_OK の Track Properties */
  trackProperties: TrackStatusPropertyObservation[];
  /** 失敗のメッセージ (接続先は伏せたもの。成功時は null) */
  error: string | null;
  /** 要求から結果までの経過時間 (ミリ秒) */
  elapsedMs: number;
}

/** TRACK_STATUS を問い合わせる操作の入力 */
export interface StartTrackStatusOptions {
  url: string;
  namespace: string[];
  trackName: string;
  /**
   * Track Properties を応答に含めるよう要求する
   * draft-ietf-moq-transport-23 §9.19.22 (INCLUDE_PROPERTIES Parameter)
   */
  includeProperties?: boolean;
}

/** 低レベル API の購読を開始する操作の入力 */
export interface StartLowLevelSubscriberOptions {
  url: string;
  namespace: string[];
  trackName: string;
}

/** 低レベル API の購読の観測結果 */
export interface LowLevelSubscriberStatus {
  /** 購読の状態 ("active" など) */
  state: string;
  /** PAUSED の状態 (true = paused) */
  paused: boolean;
  /** 受信した Object の数 */
  objectCount: number;
  /** 購読とセッションで起きたエラー (接続先は伏せたもの) */
  errors: string[];
}

/** Namespace の告知 (PUBLISH_NAMESPACE) を開始する操作の入力 */
export interface StartPublishNamespaceOptions {
  url: string;
  namespace: string[];
}

/** Namespace の告知の観測結果 */
export interface PublishNamespaceStatus {
  /** "active" / "closed" */
  state: string;
  namespace: string[];
  errors: string[];
}

/** Namespace の購読 (SUBSCRIBE_NAMESPACE) を開始する操作の入力 */
export interface StartSubscribeNamespaceOptions {
  url: string;
  /** 購読する Track Namespace Prefix。空配列は全 namespace を意味する (§4.2) */
  namespacePrefix: string[];
}

/** Namespace の購読の観測結果 */
export interface SubscribeNamespaceStatus {
  state: string;
  /** NAMESPACE で受信した namespace (要求した prefix と suffix を連結したもの) */
  namespaces: string[][];
  /** NAMESPACE_DONE で受信した namespace */
  done: string[][];
  errors: string[];
}

/**
 * テストページが保持するハンドルの ID
 *
 * `page.evaluate` は戻り値を構造化複製で運ぶため、Publisher / Subscriber / Fetcher の
 * 実体を spec へ返せない。ページ側で ID と実体の対応を保持し、spec は ID だけを運ぶ。
 */
type HandleId = string;

interface PublisherHandle {
  publisher: MediaPublisher;
  /** Canvas の描画タイマーとトラックの解放 */
  dispose: () => void;
  errors: string[];
  /** 配信に使った音声トラックが報告した形式 (音声を配信していなければ null) */
  trackAudioFormat: PublisherTrackAudioFormat | null;
  /** 受信した SUBSCRIBE_TRACKS の観測値 (受信順) */
  subscribeTracks: PublisherSubscribeTracksRequestStatus[];
}

interface SubscriberHandle {
  subscriber: MediaSubscriber;
  errors: string[];
}

/**
 * SUBSCRIBE_TRACKS を行う Subscriber のハンドル
 *
 * PUBLISH は `subscribeTracks()` の解決後に届くため、観測値はハンドルと独立した
 * 可変オブジェクトへ集める (コールバックが先に登録される)。
 */
interface TracksSubscriberHandle {
  session: Session;
  subscription: TracksSubscription;
  publications: TracksSubscriberPublicationStatus[];
  skipped: TracksSubscriberSkippedStatus[];
  errors: string[];
}

/**
 * FETCH の観測値
 *
 * コールバックが呼ばれる時点では Fetcher がまだ確定していないため、観測値はハンドルと
 * 独立した可変オブジェクトに集める。
 */
interface FetchObservation {
  errors: string[];
  objectCount: number;
  bytesReceived: number;
  groupIds: string[];
  endNotified: boolean;
}

interface FetchHandle {
  session: Session;
  fetcher: Fetcher;
  observation: FetchObservation;
}

/** Namespace の告知のハンドル */
interface PublishNamespaceHandle {
  session: Session;
  publication: NamespacePublication;
  errors: string[];
}

/** Namespace の購読のハンドル */
interface SubscribeNamespaceHandle {
  session: Session;
  subscription: NamespaceSubscription;
  namespaces: string[][];
  done: string[][];
  errors: string[];
}

interface LowLevelSubscriberHandle {
  session: Session;
  subscriber: Subscriber;
  observation: {
    objectCount: number;
    errors: string[];
  };
}

const publishers = new Map<HandleId, PublisherHandle>();
const subscribers = new Map<HandleId, SubscriberHandle>();
const tracksSubscribers = new Map<HandleId, TracksSubscriberHandle>();
const fetchers = new Map<HandleId, FetchHandle>();
const publishNamespaces = new Map<HandleId, PublishNamespaceHandle>();
const subscribeNamespaces = new Map<HandleId, SubscribeNamespaceHandle>();
const lowLevelSubscribers = new Map<HandleId, LowLevelSubscriberHandle>();

let nextHandleId = 0;

function createHandleId(prefix: string): HandleId {
  nextHandleId += 1;
  return `${prefix}-${nextHandleId}`;
}

// テストページが接続した接続先。テストの失敗は CI の公開ログに出るため、
// エラーメッセージからは接続先を伏せてから返す
let relayUri = "";
let relayHost = "";

/**
 * 接続先を伏せ字の対象として登録する
 *
 * `connect()` を呼ぶ前に呼ぶ。fragment にトークンが載っている場合に備え、URI 全体と
 * ホストの両方を対象にする。URL として解釈できない場合は何もしない
 * (接続そのものは `connect()` がエラーにする)。
 */
function rememberRelayUri(url: string): void {
  relayUri = url;
  try {
    const host = new URL(url).host;
    if (host.length > 0) {
      relayHost = host;
    }
  } catch {
    relayHost = "";
  }
}

/**
 * 文字列中の接続先を伏せ字にする
 *
 * Playwright のレポートには評価結果とアサーションの差分がそのまま載るため、
 * 伏せ字にしないとリレーのホストやトークンが公開ログへ出る。
 */
function redactRelayUri(text: string): string {
  let redacted = text;
  if (relayUri.length > 0) {
    redacted = redacted.replaceAll(relayUri, "<redacted-relay-uri>");
  }
  if (relayHost.length > 0) {
    redacted = redacted.replaceAll(relayHost, "<redacted-relay-host>");
  }
  return redacted;
}

/** エラーをメッセージへ変換する (接続先は伏せる) */
function toErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactRelayUri(message);
}

/** バイト列を 16 進の文字列にする (page.evaluate で運べる形にするため) */
function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * 320x240 の Canvas を時刻に応じた色で塗り続け、`captureStream(30)` で MediaStream を返す
 *
 * カメラを使わないため、CI のヘッドレス Chromium でも映像入力を用意できる。
 * 返り値の `dispose` で描画タイマーとトラックを解放する。
 */
function createCanvasStream(): { stream: MediaStream; dispose: () => void } {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 240;
  const context = canvas.getContext("2d");
  if (!context) {
    throw new Error("failed to get 2d context");
  }

  const timer = window.setInterval(() => {
    const seconds = Date.now() / 1000;
    const red = Math.floor((Math.sin(seconds) + 1) * 127);
    const green = Math.floor((Math.sin(seconds + 2) + 1) * 127);
    const blue = Math.floor((Math.sin(seconds + 4) + 1) * 127);
    context.fillStyle = `rgb(${red}, ${green}, ${blue})`;
    context.fillRect(0, 0, canvas.width, canvas.height);
  }, 1000 / 30);

  // captureStream は HTMLCanvasElement の標準 API (lib.dom のバージョン差を吸収する)
  const stream = (
    canvas as HTMLCanvasElement & { captureStream: (fps?: number) => MediaStream }
  ).captureStream(30);

  const dispose = (): void => {
    window.clearInterval(timer);
    for (const track of stream.getTracks()) {
      track.stop();
    }
  };

  return { stream, dispose };
}

/**
 * 偽のマイクから音声トラックを取る
 *
 * CI の runner は音声の入力デバイスを持たないため、spec は
 * `--use-fake-device-for-media-stream` を付けて動かす
 * (tests/e2e/relay/audio-timestamp.spec.ts と同じ条件)。偽デバイスも 20 ms ごとに音を
 * 渡すため、配信と購読の経路はそのまま検証できる。偽デバイスはモノラル (channelCount が 1)
 * であり、既定の要求 (2 ch) とは違う形式が流れる。ライブラリは取り出した形式で符号化する
 */
async function createAudioTrack(): Promise<MediaStreamTrack> {
  const audioStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const track = audioStream.getAudioTracks()[0];
  if (track === undefined) {
    throw new Error("failed to get a fake microphone track");
  }
  return track;
}

function readPublisherStatus(handle: PublisherHandle): PublisherStatus {
  const stats = handle.publisher.getStats();
  const video = stats.video;
  const audio = stats.audio;
  return {
    state: handle.publisher.state,
    framesSent: video?.framesSent ?? 0,
    keyFramesSent: video?.keyFramesSent ?? 0,
    droppedFrames: video?.droppedFrames ?? 0,
    currentGroupId: video?.currentGroupId ?? 0,
    audio:
      audio === null
        ? null
        : {
            framesSent: audio.framesSent,
            sendQueueFrames: audio.catchUp?.sendQueueFrames ?? null,
            sendLagMs: audio.catchUp?.sendLagMs ?? null,
            tailFlushedFrames: audio.tailFlushedFrames,
            tailFlushedMs: audio.tailFlushedMs,
            tailDroppedFrames: audio.tailDroppedFrames,
            tailDroppedMs: audio.tailDroppedMs,
            tailFlushTimeoutCount: audio.tailFlushTimeoutCount,
          },
    trackAudioFormat: handle.trackAudioFormat,
    subscribeTracks: {
      received: handle.subscribeTracks.length,
      // page.evaluate は構造化複製で運ぶため、ハンドル内の配列をそのまま返さず写す
      requests: handle.subscribeTracks.map((request) => ({
        requestId: request.requestId,
        trackNamespacePrefix: [...request.trackNamespacePrefix],
        accepted: request.accepted,
      })),
    },
    errors: [...handle.errors],
  };
}

function readSubscriberStatus(handle: SubscriberHandle): SubscriberStatus {
  const stats = handle.subscriber.getStats();
  const video = stats.video;
  const audio = stats.audio;
  const catalogAudioTrack = handle.subscriber.catalog?.tracks.find(
    (track) => track.role === "audio",
  );
  return {
    state: handle.subscriber.state,
    hasCatalog: handle.subscriber.catalog !== null,
    hasVideoTrack: (handle.subscriber.mediaStream?.getVideoTracks().length ?? 0) > 0,
    framesReceived: video?.framesReceived ?? 0,
    keyFramesReceived: video?.keyFramesReceived ?? 0,
    bytesReceived: video?.bytesReceived ?? 0,
    catalogAudioFormat:
      catalogAudioTrack === undefined
        ? null
        : {
            samplerate: catalogAudioTrack.samplerate ?? null,
            channelConfig: catalogAudioTrack.channelConfig ?? null,
          },
    audio:
      audio === null
        ? null
        : {
            framesReceived: audio.framesReceived,
            subgroupFramesReceived: audio.subgroupFramesReceived,
            datagramFramesReceived: audio.datagramFramesReceived,
            inputLagMs: audio.playoutCatchUp.inputLagMs,
            lateAudioObjectsDropped: audio.lateAudioObjectsDropped,
            playedMs: audio.playoutTiming.playedMs,
            concealedMs: audio.playoutConcealedMs,
            // 並べすぎとして捨てた長さ (捨て率の分子)
            droppedMs: audio.playoutTiming.missedByReason.backlog.ms,
            missedFrames: audio.playoutTiming.missedFrames,
          },
    errors: [...handle.errors],
  };
}

function readTracksSubscriberStatus(handle: TracksSubscriberHandle): TracksSubscriberStatus {
  return {
    state: handle.subscription.state,
    // 観測中の配列をそのまま渡さず、構造化複製できる形へ写す
    publications: handle.publications.map((publication) => ({
      namespace: [...publication.namespace],
      trackName: publication.trackName,
      objectCount: publication.objectCount,
      errors: [...publication.errors],
    })),
    skipped: handle.skipped.map((skipped) => ({
      namespace: [...skipped.namespace],
      trackName: skipped.trackName,
    })),
    errors: [...handle.errors],
  };
}

function readFetchStatus(handle: FetchHandle): FetchStatus {
  return {
    state: handle.fetcher.state,
    endNotified: handle.observation.endNotified,
    endOfTrack: handle.fetcher.endOfTrack,
    objectCount: handle.observation.objectCount,
    bytesReceived: handle.observation.bytesReceived,
    groupIds: [...handle.observation.groupIds],
    errors: [...handle.observation.errors],
  };
}

/**
 * 実リレーへ接続し、SETUP の交換が完了したことを確認してから閉じる
 *
 * draft-ietf-moq-transport-23 §6.2 (Session establishment)
 */
async function connectRelay(options: ConnectRelayOptions): Promise<ConnectRelayResult> {
  rememberRelayUri(options.url);
  const errors: string[] = [];
  let closeNotified = false;
  let closeCode: number | null = null;
  let closeReason = "";

  // close コールバックは下位 WebTransport の closed を監視する側から呼ばれるため、
  // close() の完了とは別タイミングになる。通知を待つための deferred を用意する
  let notifyClose: () => void = () => {};
  const closeObserved = new Promise<void>((resolve) => {
    notifyClose = resolve;
  });

  const session = await connect(
    options.url,
    {
      close: (info) => {
        closeNotified = true;
        closeCode = info.closeCode ?? null;
        closeReason = info.reason ?? "";
        notifyClose();
      },
      error: (error) => {
        errors.push(toErrorMessage(error));
      },
    },
    {},
  );

  const state = session.state;
  const authorizationTokenPresent = session.setupAuthorizationToken !== undefined;
  await session.close();

  // 通知が届くまで待つ。届かない場合は接続が異常であるため、上限で打ち切って結果を返し、
  // spec 側の assert に委ねる
  await Promise.race([
    closeObserved,
    new Promise<void>((resolve) => {
      window.setTimeout(resolve, CLOSE_NOTIFICATION_TIMEOUT_MS);
    }),
  ]);

  return { state, authorizationTokenPresent, closeNotified, closeCode, closeReason, errors };
}

/**
 * Canvas の映像を publish する Publisher を開始する
 *
 * `start()` が解決した時点で namespace とカタログはリレーへ送信済みである。呼び出し側は
 * 返り値の ID で `getPublisher` を polling し、実際にフレームが送られてから次へ進む。
 */
async function startPublisher(options: StartPublisherOptions): Promise<HandleId> {
  rememberRelayUri(options.url);
  const errors: string[] = [];
  // 受信 SUBSCRIBE_TRACKS の観測値。コールバックは publisher の確定前に呼ばれ得るため、
  // ハンドルと独立した可変配列に集める
  const subscribeTracks: PublisherSubscribeTracksRequestStatus[] = [];
  const { stream, dispose } = createCanvasStream();

  let publisher: MediaPublisher;
  let trackAudioFormat: PublisherTrackAudioFormat | null = null;
  try {
    // 音声の形式はライブラリが取り出し経路から決める (要求した値と違っても、実際に流れる
    // 形式で Catalog と AudioEncoder を構成する)。要求を渡さない場合は既定の 48000 Hz /
    // 2 ch が要求になり、偽のマイクの形式 (モノラル) と違う状態で配信が成立することを見る。
    // 渡した場合はその値が要求になる (指定値の扱いを見る spec が使う)
    const audioTrack = options.audio === undefined ? null : await createAudioTrack();
    if (audioTrack !== null) {
      stream.addTrack(audioTrack);
    }
    // 取り出し経路 (MediaStreamTrackProcessor) が実際の形式として読む値と同じものを、
    // spec が Catalog の宣言と突き合わせられるよう観測値に残す
    const audioSettings = audioTrack?.getSettings();
    trackAudioFormat =
      audioTrack === null
        ? null
        : {
            sampleRate: audioSettings?.sampleRate ?? null,
            channelCount: audioSettings?.channelCount ?? null,
          };
    publisher = await createMediaPublisher(
      options.url,
      {
        namespace: options.namespace,
        video: { codec: "vp8", bitrate: 500_000 },
        ...(options.audio === undefined
          ? {}
          : {
              audio: {
                codec: options.audio.codec,
                bitrate: options.audio.bitrate,
                ...(options.audio.delivery === undefined
                  ? {}
                  : { delivery: options.audio.delivery }),
                // 要求は取り出し経路へ渡すだけで、Catalog と AudioEncoder には経路が
                // 返した形式が使われる (ライブラリ側で写す)
                ...(options.audio.sampleRate === undefined
                  ? {}
                  : { sampleRate: options.audio.sampleRate }),
                ...(options.audio.channels === undefined
                  ? {}
                  : { channels: options.audio.channels }),
              },
            }),
        // exactOptionalPropertyTypes では optional な値に undefined を渡せないため、
        // 値がある場合だけ載せる
        ...(options.announceNamespace === undefined
          ? {}
          : { announceNamespace: options.announceNamespace }),
        // relay から SUBSCRIBE_TRACKS が転送されてきたら、その prefix と受理結果を残す。
        // createMediaPublisher はこのコールバックを ConnectCallbacks.authorizeSubscribeTracks
        // として connect() へ渡す。認可の可否そのものは検証しないため常に受理する
        authorizeSubscribeTracks: (request) => {
          subscribeTracks.push({
            requestId: request.requestId.toString(),
            trackNamespacePrefix: [...request.trackNamespacePrefix],
            accepted: true,
          });
          return { accept: true };
        },
      },
      {
        onError: (error) => {
          errors.push(toErrorMessage(error));
        },
      },
    );
    await publisher.start(stream);
  } catch (error) {
    dispose();
    throw new Error(toErrorMessage(error), { cause: error });
  }

  const id = createHandleId("publisher");
  publishers.set(id, { publisher, dispose, errors, trackAudioFormat, subscribeTracks });
  return id;
}

function getPublisher(id: HandleId): PublisherStatus {
  const handle = publishers.get(id);
  if (!handle) {
    throw new Error(`unknown publisher handle: ${id}`);
  }
  return readPublisherStatus(handle);
}

/**
 * Publisher を停止する
 *
 * 解放の前に観測値を読み、`close()` が失敗した場合だけエラーを足して読み直す。
 * Canvas の資源は `dispose()` で必ず解放する。
 */
async function stopPublisher(id: HandleId): Promise<PublisherStatus> {
  const handle = publishers.get(id);
  if (!handle) {
    throw new Error(`unknown publisher handle: ${id}`);
  }
  publishers.delete(id);

  handle.dispose();

  try {
    await handle.publisher.close();
  } catch (error) {
    handle.errors.push(toErrorMessage(error));
  }
  // 末尾 flush の計器 (tailFlushed* / tailDropped*) は close の完了後に確定するため、
  // 停止の後に読む。state は "closed" になる
  return readPublisherStatus(handle);
}

/**
 * createMediaSubscriber に渡すオプションを組み立てる
 *
 * startSubscriber と startSubscriberFailure で同じ形にする (exactOptionalPropertyTypes
 * では optional な値に undefined を渡せないため、購読するトラックだけを載せる)。
 * video を省略した場合は常に映像トラックを要求する。createMediaSubscriber は音声か
 * 映像のどちらかを要求するため、呼び出し元が audio / video を指定できない経路
 * (startSubscriberFailure) でもこの既定に頼る。
 */
function buildMediaSubscriberOptions(
  options: Pick<
    StartSubscriberOptions,
    "namespace" | "video" | "audio" | "audioCodec" | "rendezvousTimeout"
  >,
): MediaSubscriberOptions {
  return {
    namespace: options.namespace,
    ...(options.video === false ? {} : { video: { codec: "vp8" } }),
    ...(options.audio === true
      ? { audio: { codec: options.audioCodec === "aac" ? "aac" : "opus" } }
      : {}),
    ...(options.rendezvousTimeout === undefined
      ? {}
      : { rendezvousTimeout: options.rendezvousTimeout }),
  };
}

/**
 * 同一 namespace を subscribe する Subscriber を開始する
 *
 * spec は Publisher のフレーム送信を確認してから呼ぶ (catalog が届かないと
 * 受信タイムアウト (5 秒) で start() が失敗する)。
 */
async function startSubscriber(options: StartSubscriberOptions): Promise<HandleId> {
  rememberRelayUri(options.url);
  const errors: string[] = [];

  let subscriber: MediaSubscriber;
  try {
    subscriber = await createMediaSubscriber(options.url, buildMediaSubscriberOptions(options), {
      onError: (error) => {
        errors.push(toErrorMessage(error));
      },
    });
    await subscriber.start();
  } catch (error) {
    throw new Error(toErrorMessage(error), { cause: error });
  }

  const id = createHandleId("subscriber");
  subscribers.set(id, { subscriber, errors });
  return id;
}

function getSubscriber(id: HandleId): SubscriberStatus {
  const handle = subscribers.get(id);
  if (!handle) {
    throw new Error(`unknown subscriber handle: ${id}`);
  }
  return readSubscriberStatus(handle);
}

/**
 * Subscriber を停止する
 *
 * `mediaStream` と `catalog` は close で解放されるため、観測値は close の前に読む。
 */
async function stopSubscriber(id: HandleId): Promise<SubscriberStatus> {
  const handle = subscribers.get(id);
  if (!handle) {
    throw new Error(`unknown subscriber handle: ${id}`);
  }
  subscribers.delete(id);

  const status = readSubscriberStatus(handle);
  try {
    await handle.subscriber.close();
  } catch (error) {
    handle.errors.push(toErrorMessage(error));
    return readSubscriberStatus(handle);
  }
  return status;
}

/**
 * Track Namespace Prefix を SUBSCRIBE_TRACKS で購読する Subscriber を開始する
 *
 * draft-ietf-moq-transport-23 §3.6 / §9.17 (SUBSCRIBE_TRACKS):
 * relay は prefix に一致する各 Track の PUBLISH を新しい双方向ストリームで送る。
 * `subscribeTracks()` は REQUEST_OK を受信すると解決するため、PUBLISH の到着は
 * 呼び出し側が `getTracksSubscriber` を polling して待つ。
 *
 * PUBLISH は catalog と媒体トラックの両方について届く。確立した購読ごとに、
 * `onPublish` が返したコールバックで Object を数える。
 */
async function startTracksSubscriber(options: StartTracksSubscriberOptions): Promise<HandleId> {
  rememberRelayUri(options.url);
  const errors: string[] = [];
  const publications: TracksSubscriberPublicationStatus[] = [];
  const skipped: TracksSubscriberSkippedStatus[] = [];

  const session = await connect(options.url, {
    error: (error) => {
      errors.push(toErrorMessage(error));
    },
  });

  let subscription: TracksSubscription;
  try {
    const authorizationToken = session.setupAuthorizationToken;
    subscription = await session.subscribeTracks(
      options.trackNamespacePrefix,
      {
        onPublish: (namespaceSuffix, trackName) => {
          // PUBLISH ごとに購読が 1 つ確立する。同じ Track に複数の PUBLISH が届いても
          // 取り違えないよう、観測値はこの購読専用のオブジェクトに集める
          const publication: TracksSubscriberPublicationStatus = {
            namespace: [...options.trackNamespacePrefix, ...namespaceSuffix],
            trackName,
            objectCount: 0,
            errors: [],
          };
          publications.push(publication);
          return {
            object: () => {
              publication.objectCount += 1;
            },
            error: (error) => {
              publication.errors.push(toErrorMessage(error));
            },
          };
        },
        onPublishSkipped: (namespaceSuffix, trackName) => {
          skipped.push({
            namespace: [...options.trackNamespacePrefix, ...namespaceSuffix],
            trackName,
          });
        },
        error: (error) => {
          errors.push(toErrorMessage(error));
        },
      },
      // 高レベル API と同じく、SETUP に載せたトークンを SUBSCRIBE_TRACKS にも付与する。
      // SUBSCRIBE_TRACKS のトークンは結果 PUBLISH へコピーせず、配信者自身のトークンが
      // 結果 PUBLISH に載ることを実リレーで確かめるための経路である。
      authorizationToken === undefined ? {} : { authorizationToken },
    );
  } catch (error) {
    // close の失敗で元のエラーを隠さない
    await session.close().catch(() => {});
    throw new Error(toErrorMessage(error), { cause: error });
  }

  const id = createHandleId("tracks-subscriber");
  tracksSubscribers.set(id, { session, subscription, publications, skipped, errors });
  return id;
}

function getTracksSubscriber(id: HandleId): TracksSubscriberStatus {
  const handle = tracksSubscribers.get(id);
  if (!handle) {
    throw new Error(`unknown tracks subscriber handle: ${id}`);
  }
  return readTracksSubscriberStatus(handle);
}

/**
 * SUBSCRIBE_TRACKS の購読を解除し、セッションも閉じる
 *
 * `unsubscribe()` は RESET_STREAM と STOP_SENDING を送るだけで PUBLISH の待機を
 * 待たないため、停止時にハングしない (draft-ietf-moq-transport-23 §6.4.2.3)。
 * 既に PUBLISH で確立した購読は残る (§3.6) ため、セッションの close で解放する。
 */
async function stopTracksSubscriber(id: HandleId): Promise<TracksSubscriberStatus> {
  const handle = tracksSubscribers.get(id);
  if (!handle) {
    throw new Error(`unknown tracks subscriber handle: ${id}`);
  }
  tracksSubscribers.delete(id);

  const status = readTracksSubscriberStatus(handle);
  try {
    await handle.subscription.unsubscribe();
  } catch (error) {
    handle.errors.push(toErrorMessage(error));
  }
  try {
    await handle.session.close();
  } catch (error) {
    handle.errors.push(toErrorMessage(error));
  }
  // unsubscribe() の完了後は state が "closed" になる。観測した PUBLISH と Object 数は
  // 停止後も読めるようにする
  return { ...status, state: handle.subscription.state, errors: [...handle.errors] };
}

/**
 * テストページが受け取った範囲の指定を moqt-js の Location Filter へ変換する
 *
 * draft-ietf-moq-transport-23 Section 9.19.9: Location Filter Type で意味が変わるため、
 * `startObject` の有無で 0x01 (相対指定) と 0x02 (絶対開始) を切り替える。
 */
function toLocationFilter(options: FetchFilterOptions): LocationFilter {
  if ("startObject" in options) {
    return {
      startGroup: BigInt(options.startGroup),
      startObject: BigInt(options.startObject),
    };
  }
  return { startGroup: BigInt(options.startGroup) };
}

/**
 * 低レベル API の FETCH を開始する
 *
 * draft-ietf-moq-transport-23 §9.11 (FETCH) / §9.3 (REQUEST_OK)
 */
async function startFetch(options: StartFetchOptions): Promise<HandleId> {
  rememberRelayUri(options.url);
  const session = await connect(options.url, {}, {});
  const observation: FetchObservation = {
    errors: [],
    objectCount: 0,
    bytesReceived: 0,
    groupIds: [],
    endNotified: false,
  };

  const filterOptions = options.filter;
  // フィルタ無しは「{0, 0} から Largest Object まで」を意味するため、filter は載せない
  const fetchOptions: FetchOptions = {
    ...(filterOptions === undefined ? {} : { filter: toLocationFilter(filterOptions) }),
    ...(options.fillTimeout === undefined ? {} : { fillTimeout: BigInt(options.fillTimeout) }),
  };

  let fetcher: Fetcher;
  try {
    const fetchPromise = session.fetch(options.namespace, options.trackName, fetchOptions, {
      object: (object) => {
        observation.objectCount += 1;
        observation.bytesReceived += object.payload.byteLength;
        const groupId = object.groupId.toString();
        if (!observation.groupIds.includes(groupId)) {
          observation.groupIds.push(groupId);
        }
      },
      end: () => {
        observation.endNotified = true;
      },
      error: (error) => {
        observation.errors.push(toErrorMessage(error));
      },
    });
    // 応答待ちで打ち切ったときに未処理の rejection を残さないための受け皿。
    // 元の Promise は reject したままなので Promise.race には影響しない
    fetchPromise.catch(() => {});
    fetcher = await Promise.race([
      fetchPromise,
      new Promise<never>((_resolve, reject) => {
        window.setTimeout(() => {
          reject(
            new Error(
              `FETCH did not respond within ${FETCH_RESPONSE_TIMEOUT_MS} ms (relay may be waiting for fill)`,
            ),
          );
        }, FETCH_RESPONSE_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    await session.close();
    throw new Error(toErrorMessage(error), { cause: error });
  }

  const id = createHandleId("fetch");
  fetchers.set(id, { session, fetcher, observation });
  return id;
}

function getFetch(id: HandleId): FetchStatus {
  const handle = fetchers.get(id);
  if (!handle) {
    throw new Error(`unknown fetch handle: ${id}`);
  }
  return readFetchStatus(handle);
}

/** FETCH をキャンセルし、セッションも閉じる */
async function stopFetch(id: HandleId): Promise<FetchStatus> {
  const handle = fetchers.get(id);
  if (!handle) {
    throw new Error(`unknown fetch handle: ${id}`);
  }
  fetchers.delete(id);

  try {
    await handle.fetcher.cancel();
  } catch (error) {
    handle.observation.errors.push(toErrorMessage(error));
  }
  try {
    await handle.session.close();
  } catch (error) {
    handle.observation.errors.push(toErrorMessage(error));
  }
  return readFetchStatus(handle);
}

/**
 * TRACK_STATUS を 1 回だけ送り、結果を観測する
 *
 * draft-ietf-moq-transport-23 §9.12 (TRACK_STATUS) / §9.3 (REQUEST_OK)
 *
 * TRACK_STATUS は単発の要求であり、応答を受け取ったらセッションを閉じてよい。
 * 応答が返らない場合にテストのタイムアウトまで待たないよう、独自の上限で打ち切る。
 */
async function queryTrackStatus(options: StartTrackStatusOptions): Promise<TrackStatusObservation> {
  rememberRelayUri(options.url);
  const startedAtMs = performance.now();
  const session = await connect(options.url, {}, {});
  let timeoutId: number | undefined;

  try {
    const trackStatusPromise = session.trackStatus(
      options.namespace,
      options.trackName,
      options.includeProperties === undefined
        ? {}
        : { includeProperties: options.includeProperties },
    );
    // 応答待ちで打ち切ったときに未処理の rejection を残さないための受け皿。
    // 元の Promise は reject したままなので Promise.race には影響しない
    trackStatusPromise.catch(() => {});
    const result = await Promise.race([
      trackStatusPromise,
      new Promise<never>((_resolve, reject) => {
        timeoutId = window.setTimeout(() => {
          reject(
            new Error(`TRACK_STATUS did not respond within ${TRACK_STATUS_RESPONSE_TIMEOUT_MS} ms`),
          );
        }, TRACK_STATUS_RESPONSE_TIMEOUT_MS);
      }),
    ]);
    return {
      state: "ok",
      isRequestError: false,
      code: null,
      retryInterval: null,
      parameters: result.parameters.map((parameter) => ({
        type: parameter.type,
        valueHex: bytesToHex(parameter.value),
      })),
      trackProperties: result.trackProperties.map((property) => ({
        id: property.id.toString(),
        value: property.value?.toString() ?? null,
        dataHex: property.data === undefined ? null : bytesToHex(property.data),
      })),
      error: null,
      elapsedMs: Math.round(performance.now() - startedAtMs),
    };
  } catch (error) {
    const message = toErrorMessage(error);
    const requestError = error instanceof RequestError ? error : null;
    return {
      state: message.includes("did not respond") ? "timeout" : "error",
      isRequestError: requestError !== null,
      code: requestError?.code ?? null,
      retryInterval: requestError?.retryInterval?.toString() ?? null,
      parameters: [],
      trackProperties: [],
      error: message,
      elapsedMs: Math.round(performance.now() - startedAtMs),
    };
  } finally {
    if (timeoutId !== undefined) {
      window.clearTimeout(timeoutId);
    }
    await session.close().catch(() => {});
  }
}

/**
 * 低レベル API の SUBSCRIBE を開始する
 *
 * draft-ietf-moq-transport-23 §9.6 (SUBSCRIBE)
 *
 * high level API は購読の Subscriber を外へ出さないため、pause / resume のように
 * Subscriber.update() を直接呼ぶ検証では低レベル API の購読を使う。
 */
async function startLowLevelSubscriber(options: StartLowLevelSubscriberOptions): Promise<HandleId> {
  rememberRelayUri(options.url);
  const observation: { objectCount: number; errors: string[] } = {
    objectCount: 0,
    errors: [],
  };
  const session = await connect(options.url, {
    error: (error) => {
      observation.errors.push(toErrorMessage(error));
    },
  });

  let subscriber: Subscriber;
  try {
    subscriber = await session.subscribe(options.namespace, options.trackName, {
      object: () => {
        observation.objectCount += 1;
      },
      error: (error) => {
        observation.errors.push(toErrorMessage(error));
      },
    });
  } catch (error) {
    await session.close().catch(() => {});
    throw new Error(toErrorMessage(error), { cause: error });
  }

  const id = createHandleId("low-level-subscriber");
  lowLevelSubscribers.set(id, { session, subscriber, observation });
  return id;
}

/** 低レベル API の購読の観測結果を読む */
function readLowLevelSubscriber(handle: LowLevelSubscriberHandle): LowLevelSubscriberStatus {
  return {
    state: handle.subscriber.state,
    paused: handle.subscriber.paused,
    objectCount: handle.observation.objectCount,
    errors: [...handle.observation.errors],
  };
}

function getLowLevelSubscriber(id: HandleId): LowLevelSubscriberStatus {
  const handle = lowLevelSubscribers.get(id);
  if (handle === undefined) {
    throw new Error(`unknown low level subscriber handle: ${id}`);
  }
  return readLowLevelSubscriber(handle);
}

/**
 * 低レベル API の購読の PAUSED を更新する
 *
 * draft-ietf-moq-transport-23 §9.5 (REQUEST_UPDATE) / §9.19.18 (PAUSED Parameter)
 *
 * REQUEST_UPDATE の REQUEST_OK を待つ。publisher が実際に送信を止めたかは
 * Object の受信数で確かめる (REQUEST_OK は relay が受けた時点で返り得る)。
 */
async function setLowLevelSubscriberPaused(
  id: HandleId,
  paused: boolean,
): Promise<LowLevelSubscriberStatus> {
  const handle = lowLevelSubscribers.get(id);
  if (handle === undefined) {
    throw new Error(`unknown low level subscriber handle: ${id}`);
  }
  await handle.subscriber.update({ paused });
  return readLowLevelSubscriber(handle);
}

/** 低レベル API の購読を止め、セッションも閉じる */
async function stopLowLevelSubscriber(id: HandleId): Promise<LowLevelSubscriberStatus> {
  const handle = lowLevelSubscribers.get(id);
  if (handle === undefined) {
    throw new Error(`unknown low level subscriber handle: ${id}`);
  }
  lowLevelSubscribers.delete(id);

  try {
    await handle.subscriber.unsubscribe();
  } catch (error) {
    handle.observation.errors.push(toErrorMessage(error));
  }
  try {
    await handle.session.close();
  } catch (error) {
    handle.observation.errors.push(toErrorMessage(error));
  }
  return readLowLevelSubscriber(handle);
}

/**
 * namespace の告知 (PUBLISH_NAMESPACE) を開始する
 *
 * REQUEST_OK まで待つため、解決した時点で告知は確立している。relay が
 * PUBLISH_NAMESPACE を受理するかを確かめる spec が使う。
 */
async function startPublishNamespace(options: StartPublishNamespaceOptions): Promise<HandleId> {
  rememberRelayUri(options.url);
  const errors: string[] = [];
  const session = await connect(options.url, {
    error: (error) => {
      errors.push(toErrorMessage(error));
    },
  });

  let publication: NamespacePublication;
  try {
    publication = await session.publishNamespace(
      options.namespace,
      {
        error: (error) => {
          errors.push(toErrorMessage(error));
        },
      },
      // 高レベル API と同じく SETUP に載せたトークンを PUBLISH_NAMESPACE にも付与する
      session.setupAuthorizationToken === undefined
        ? {}
        : { authorizationToken: session.setupAuthorizationToken },
    );
  } catch (error) {
    // close の失敗で元のエラーを隠さない
    await session.close().catch(() => {});
    throw new Error(toErrorMessage(error), { cause: error });
  }

  const id = createHandleId("publish-namespace");
  publishNamespaces.set(id, { session, publication, errors });
  return id;
}

function getPublishNamespace(id: HandleId): PublishNamespaceStatus {
  const handle = publishNamespaces.get(id);
  if (!handle) {
    throw new Error(`unknown publish namespace handle: ${id}`);
  }
  return {
    state: handle.publication.state,
    namespace: [...handle.publication.namespace],
    errors: [...handle.errors],
  };
}

/** Namespace の告知を撤回し、セッションも閉じる */
async function stopPublishNamespace(id: HandleId): Promise<PublishNamespaceStatus> {
  const handle = publishNamespaces.get(id);
  if (!handle) {
    throw new Error(`unknown publish namespace handle: ${id}`);
  }
  publishNamespaces.delete(id);

  try {
    await handle.publication.done();
  } catch (error) {
    handle.errors.push(toErrorMessage(error));
  }
  try {
    await handle.session.close();
  } catch (error) {
    handle.errors.push(toErrorMessage(error));
  }
  return {
    state: handle.publication.state,
    namespace: [...handle.publication.namespace],
    errors: [...handle.errors],
  };
}

/**
 * namespace の購読 (SUBSCRIBE_NAMESPACE) を開始する
 *
 * REQUEST_OK まで待つ。NAMESPACE / NAMESPACE_DONE は到着のたびに記録する。
 */
async function startSubscribeNamespace(options: StartSubscribeNamespaceOptions): Promise<HandleId> {
  rememberRelayUri(options.url);
  const errors: string[] = [];
  const namespaces: string[][] = [];
  const done: string[][] = [];
  const session = await connect(options.url, {
    error: (error) => {
      errors.push(toErrorMessage(error));
    },
  });

  let subscription: NamespaceSubscription;
  try {
    subscription = await session.subscribeNamespace(options.namespacePrefix, {
      onNamespace: (namespaceSuffix) => {
        namespaces.push([...options.namespacePrefix, ...namespaceSuffix]);
      },
      onNamespaceDone: (namespaceSuffix) => {
        done.push([...options.namespacePrefix, ...namespaceSuffix]);
      },
      error: (error) => {
        errors.push(toErrorMessage(error));
      },
    });
  } catch (error) {
    // close の失敗で元のエラーを隠さない
    await session.close().catch(() => {});
    throw new Error(toErrorMessage(error), { cause: error });
  }

  const id = createHandleId("subscribe-namespace");
  subscribeNamespaces.set(id, {
    session,
    subscription,
    namespaces,
    done,
    errors,
  });
  return id;
}

function getSubscribeNamespace(id: HandleId): SubscribeNamespaceStatus {
  const handle = subscribeNamespaces.get(id);
  if (!handle) {
    throw new Error(`unknown subscribe namespace handle: ${id}`);
  }
  return {
    state: handle.subscription.state,
    namespaces: handle.namespaces.map((namespace) => [...namespace]),
    done: handle.done.map((namespace) => [...namespace]),
    errors: [...handle.errors],
  };
}

/** Namespace の購読を解除し、セッションも閉じる */
async function stopSubscribeNamespace(id: HandleId): Promise<SubscribeNamespaceStatus> {
  const handle = subscribeNamespaces.get(id);
  if (!handle) {
    throw new Error(`unknown subscribe namespace handle: ${id}`);
  }
  const status = getSubscribeNamespace(id);
  subscribeNamespaces.delete(id);

  try {
    await handle.subscription.unsubscribe();
  } catch (error) {
    handle.errors.push(toErrorMessage(error));
  }
  try {
    await handle.session.close();
  } catch (error) {
    handle.errors.push(toErrorMessage(error));
  }
  return { ...status, state: handle.subscription.state, errors: [...handle.errors] };
}

/**
 * publisher が居ない namespace の購読を開始し、start() の失敗を観測する
 *
 * rendezvousTimeout を渡して SUBSCRIBE に RENDEZVOUS_TIMEOUT を載せ、relay が
 * REQUEST_ERROR (TIMEOUT / DOES_NOT_EXIST) を返すかを確かめる spec が使う。
 * start() が成功した場合も、失敗の観測結果としてその旨を返す。
 */
async function startSubscriberFailure(
  options: StartSubscriberFailureOptions,
): Promise<SubscriberStartFailure> {
  rememberRelayUri(options.url);
  try {
    const subscriber = await createMediaSubscriber(
      options.url,
      buildMediaSubscriberOptions(options),
      {
        onError: () => {
          // start() の失敗として観測するため、ここでは記録しない
        },
      },
    );
    await subscriber.start();
    await subscriber.close();
    return {
      isRequestError: false,
      code: null,
      retryInterval: null,
      message: "start succeeded",
    };
  } catch (error) {
    const requestError = error instanceof RequestError ? error : null;
    return {
      isRequestError: requestError !== null,
      code: requestError?.code ?? null,
      retryInterval: requestError?.retryInterval?.toString() ?? null,
      message: toErrorMessage(error),
    };
  }
}

/** テストページが露出する API */
export interface MoqtE2EApi {
  connectRelay(options: ConnectRelayOptions): Promise<ConnectRelayResult>;
  startPublisher(options: StartPublisherOptions): Promise<HandleId>;
  getPublisher(id: HandleId): PublisherStatus;
  stopPublisher(id: HandleId): Promise<PublisherStatus>;
  startSubscriber(options: StartSubscriberOptions): Promise<HandleId>;
  getSubscriber(id: HandleId): SubscriberStatus;
  stopSubscriber(id: HandleId): Promise<SubscriberStatus>;
  startSubscriberFailure(options: StartSubscriberFailureOptions): Promise<SubscriberStartFailure>;
  startTracksSubscriber(options: StartTracksSubscriberOptions): Promise<HandleId>;
  getTracksSubscriber(id: HandleId): TracksSubscriberStatus;
  stopTracksSubscriber(id: HandleId): Promise<TracksSubscriberStatus>;
  startFetch(options: StartFetchOptions): Promise<HandleId>;
  getFetch(id: HandleId): FetchStatus;
  stopFetch(id: HandleId): Promise<FetchStatus>;
  queryTrackStatus(options: StartTrackStatusOptions): Promise<TrackStatusObservation>;
  startLowLevelSubscriber(options: StartLowLevelSubscriberOptions): Promise<HandleId>;
  getLowLevelSubscriber(id: HandleId): LowLevelSubscriberStatus;
  setLowLevelSubscriberPaused(id: HandleId, paused: boolean): Promise<LowLevelSubscriberStatus>;
  stopLowLevelSubscriber(id: HandleId): Promise<LowLevelSubscriberStatus>;
  startPublishNamespace(options: StartPublishNamespaceOptions): Promise<HandleId>;
  getPublishNamespace(id: HandleId): PublishNamespaceStatus;
  stopPublishNamespace(id: HandleId): Promise<PublishNamespaceStatus>;
  startSubscribeNamespace(options: StartSubscribeNamespaceOptions): Promise<HandleId>;
  getSubscribeNamespace(id: HandleId): SubscribeNamespaceStatus;
  stopSubscribeNamespace(id: HandleId): Promise<SubscribeNamespaceStatus>;
}

window.__moqtE2E = {
  connectRelay,
  startPublisher,
  getPublisher,
  stopPublisher,
  startSubscriber,
  getSubscriber,
  stopSubscriber,
  startSubscriberFailure,
  startTracksSubscriber,
  getTracksSubscriber,
  stopTracksSubscriber,
  startFetch,
  getFetch,
  stopFetch,
  queryTrackStatus,
  startLowLevelSubscriber,
  getLowLevelSubscriber,
  setLowLevelSubscriberPaused,
  stopLowLevelSubscriber,
  startPublishNamespace,
  getPublishNamespace,
  stopPublishNamespace,
  startSubscribeNamespace,
  getSubscribeNamespace,
  stopSubscribeNamespace,
};

declare global {
  interface Window {
    __moqtE2E: MoqtE2EApi;
  }
}

const statusElement = document.getElementById("status");
if (statusElement) {
  statusElement.textContent = "ready";
}
