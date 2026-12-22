import type { SubgroupStreamEnd } from "../../../src/session";
import { signal, computed, type Signal, type ReadonlySignal } from "@preact/signals";
import type {
  LOC,
  Session,
  Subscriber,
  EventTimelineEntry,
  AvSyncStats,
  MediaPlayoutAudioStats,
  TracksSubscription,
  SubscribeCallbacks,
  MoqtObject,
  MediaSubscriberCatalog,
} from "moqt-js";
import type { PanelHttpVersion } from "../utils/httpVersion";
import type { TrackKind } from "../utils/customTracks";
import type { StatusType, TrackEndState } from "../types";
import type { DecoderWrapper } from "../utils/DecoderWrapper";
import type { AudioDecoderWrapper } from "../../../src/codec/AudioDecoder.ts";
import {
  EMPTY_AUDIO_PLAYOUT_TIMING,
  type AudioPlayoutTimingSnapshot,
} from "../../../src/playout/audioPlayoutTimingStats.ts";
import {
  EMPTY_AUDIO_RECEIVE_CATCH_UP,
  type AudioReceiveCatchUpStats,
} from "../../../src/playout/audioReceiveCatchUp.ts";
import { EMPTY_HOST_DELAY, type HostDelaySnapshot } from "../utils/hostDelayTracker.ts";
import {
  EMPTY_PLAYOUT_TIMING,
  type PlayoutTimingSnapshot,
  type VideoContinuity,
} from "../utils/playoutTimingStats";
import { type AudioPlayoutDelayStats } from "../../../src/playout/timeline.ts";
import { AUDIO_PLAYOUT_DELAY_FLOOR_MS } from "../../../src/playout/timeline.ts";
import type { PreconditionWarning } from "../utils/preconditionWarnings.ts";
import { AUTO_CANDIDATE_SELECTION, type CandidateSelection } from "../utils/candidateSelection.ts";
import { takeInitialSubscriberCandidateSelection } from "./candidateSelection.ts";
// 後始末の順序は停止経路と削除経路で 1 か所に置く
import { releaseSubscriberResources } from "../utils/subscriberResourceRelease";

/** 音声の到着と出力時計がまだ観測されていないときの再生予算。 */
export const EMPTY_AUDIO_DELAY: AudioPlayoutDelayStats = {
  jitterMs: null,
  peakJitterMs: null,
  outputLeadMs: null,
  targetMs: AUDIO_PLAYOUT_DELAY_FLOOR_MS,
};

/** 同期の推定が無いときの値 (未購読、jitter buffer が無効、音声だけの購読) */
export const EMPTY_AV_SYNC: AvSyncStats = {
  skewMs: null,
  audioOutputPosition: null,
  audioOutputSkew: null,
  presentationDelayMs: null,
  targetLatencyMs: null,
  targetLatencyLimitedMs: 0,
  audioClockFallback: false,
  delays: {
    audio: emptyTrackBreakdown(),
    video: emptyTrackBreakdown(),
    audioPlayoutCorrectionMs: 0,
    baseDifferenceMs: null,
    baseDifferenceRecentMs: null,
    baseDifferenceSettledMs: null,
    baseDifferenceDeviationMs: null,
    sharingBases: false,
    unsharedReason: "unobserved",
    baseDriftMsPerSecond: null,
    baseDriftLimitMs: 0,
    baseUnsharedReturnMs: null,
    presentationDelayCapMs: 0,
    audioDelay: EMPTY_AUDIO_DELAY,
  },
};

/** 未観測のトラックの内訳 */
function emptyTrackBreakdown(): AvSyncStats["delays"]["audio"] {
  return {
    baseDelayMs: null,
    jitterDelayMs: null,
    syncExtraDelayMs: 0,
    presentationDelayMs: null,
    presentationDelayCapMs: 0,
  };
}

/**
 * SUBSCRIBE_TRACKS の PUBLISH から確立した購読
 *
 * `duplicate` は catalog で購読済みのトラックと一致したため Object を捨てる購読である。
 * 後続の復号で対象を選ぶときに、この印で除外できるようにする。
 */
export interface PublishedSubscription {
  /** PUBLISH の Track Name */
  readonly trackName: string;
  /** SUBSCRIBE_TRACKS の prefix を除いた namespace の残り */
  readonly namespaceSuffix: readonly string[];
  /** 確立した購読のハンドル */
  readonly subscriber: Subscriber;
  /** `onPublish` が返した SubscribeCallbacks (終了した購読の照合に使う) */
  readonly callbacks: SubscribeCallbacks;
  /** catalog で購読済みのトラックと一致し、Object を捨てる購読か */
  readonly duplicate: boolean;
}

/**
 * 個々の Subscriber インスタンスの状態。
 *
 * 各フィールドは Signal で保持し、フィールド単位で購読/更新する。
 * `subscriberInstances` Map は要素追加/削除のみで再生成し、フィールド更新では
 * 再生成しない (個別 Signal が再描画を駆動する)。
 * `hasActiveSubscriber` computed は `instance.subscriber.value` / `instance.audioSubscriber.value` /
 * `instance.isStarting.value` / `instance.isSettingUp.value` / `instance.session.value` を
 * 追跡するため Signal 化が必須。
 */
export interface SubscriberInstance {
  // props として親から渡される識別子。再描画駆動には使わないため signal 不要。
  id: string;
  // Custom は接続と接続設定を親が管理し、各 Namespace は自身の購読だけを解除する。
  readonly sharedSession: boolean;
  // 別の種類の購読が後から確立しても、選択した種類の失敗を Status に残す。
  readonly customTrackErrors: Map<TrackKind | "catalog", string>;
  session: Signal<Session | null>;
  // SETUP 時に確定した namespace。購読を後から始めても接続先を選び直さない。
  connectedNamespace: Signal<string[] | null>;
  subscriber: Signal<Subscriber | null>;
  catalogSubscriber: Signal<Subscriber | null>;
  // MSF の Catalog と CMSF の CmsfCatalog のどちらも受信する
  catalog: Signal<MediaSubscriberCatalog | null>;
  decoder: Signal<DecoderWrapper | null>;
  // 状態フィールド
  decoderConfigured: Signal<boolean>;
  status: Signal<StatusType>;
  statusMessage: Signal<string>;
  /**
   * 接続先の候補から選んだ MOQT URI
   *
   * 購読の開始時に選んだ値をパネルに表示する。購読ごとに選ぶ候補が異なり得るため、
   * 接続設定の欄ではなくこの購読の値として持つ。候補を使わない購読では null。停止・切断の
   * 後も最後に選んだ値を残し、どの接続先へ繋ごうとしたかを後から確かめられるようにする
   * (次に購読を始めたときに上書きする)。
   */
  selectedServerUrl: Signal<string | null>;
  /**
   * 購読の接続先の選び方 (自動 / 固定)
   *
   * 購読パネルで選ぶ。購読ごとに独立して持つ。自動は接続のたびに候補からランダムに選び、
   * 固定は選んだ候補を毎回使う。
   */
  candidateSelection: Signal<CandidateSelection>;
  // 確立した WebTransport が HTTP/2 か HTTP/3 か。未接続、または判別できないときは null
  httpVersion: Signal<PanelHttpVersion | null>;
  codec: Signal<string>;
  // 停止処理中フラグ (二重実行防止)
  isStopping: Signal<boolean>;
  // SETUP だけを進めている間。購読の開始とは分けて扱う。
  isSettingUp: Signal<boolean>;
  // SETUP 単独で確立した接続か。通常の購読をやり直す場合と区別する。
  isSetupOnly: Signal<boolean>;
  // 購読を始めてから、購読するトラック (映像があれば映像、無ければ音声) の購読が確立するか
  // 後始末を終えるまで true。
  // 確立を待っている間も Stop で止められるようにする (subscriberControlState)。
  // この間も接続設定を使っているため、hasActiveSubscriber が数える
  isStarting: Signal<boolean>;
  // NEW_GROUP_REQUEST 設定 (初回接続時に新しいグループを要求)
  newGroupRequestEnabled: Signal<boolean>;
  // SUBSCRIBE_TRACKS を接続の namespace prefix で送るか (既定は送る)
  subscribeTracksEnabled: Signal<boolean>;
  // 送信して確立した SUBSCRIBE_TRACKS の購読。未送信・送信中・停止後は null
  tracksSubscription: Signal<TracksSubscription | null>;
  // PUBLISH から確立した購読。停止時に空にする
  publishedSubscriptions: Signal<PublishedSubscription[]>;
  // PUBLISH から受理した Object の累計。停止時に 0 に戻す
  publishedObjectsReceived: Signal<number>;
  // PUBLISH で確立した購読を既存の再生経路へ流す入口。購読の開始時に設定する。
  // catalog 経由の SUBSCRIBE が終了した後に publisher が再開すると、PUBLISH で
  // 確立した購読だけが Object を運ぶため、既存のデコーダーと再生の経路へ流す
  publishedVideoSubgroupEnd: ((end: SubgroupStreamEnd) => void) | null;
  publishedVideoHandler: ((object: MoqtObject, receivedAtMs?: number) => void) | null;
  publishedAudioHandler: ((object: MoqtObject, datagram: boolean) => void) | null;
  publishedAudioResume: (() => void) | null;
  // publisher の再開で Group が巻き戻るため、復号の順序をリセットする
  publishedVideoResume: (() => void) | null;
  // 統計
  framesDecoded: Signal<number>;
  // relay の cache から追いつく途中で、復号したが描かなかったフレーム数。
  // SUBSCRIBE_OK の LARGEST_OBJECT を境界にした判定 (src/catchUpGate.ts) で数える
  catchUpFramesSkipped: Signal<number>;
  // relay の cache から追いつく途中かどうか。購読する Track (映像と音声) のどれかが
  // 境界を越えるまで true で、画面の「Catching up」に使う
  catchUpPending: Signal<boolean>;
  // 購読しているトラックの終了状態 (終了していなければ null)。
  // draft-ietf-moq-transport-23 §9.9 (PUBLISH_DONE): 終了するのは購読であってセッションでは
  // ない。セッションを閉じるかは §6.6 (Termination) の判断であり、他の購読への影響を考慮する
  // ("Implementations need to consider the impact on other outstanding subscriptions")。
  // 映像が終わっても最後のフレームを保持し、音声が生きていれば再生を続けられるよう、
  // トラックごとに状態を持つ。パネルはこの signal を直接読まず、useSubscriber が組み立てる
  // statusMessage (「video ended: ...」) を出す
  videoTrackEnd: Signal<TrackEndState | null>;
  audioTrackEnd: Signal<TrackEndState | null>;
  keyFramesDecoded: Signal<number>;
  objectsReceived: Signal<number>;
  currentGroup: Signal<number>;
  currentSubGroup: Signal<number>;
  bytesReceived: Signal<number>;
  // デコードパイプライン統計
  objectsWithExtensions: Signal<number>;
  chunksCreated: Signal<number>;
  chunksDecoded: Signal<number>;
  chunksSkipped: Signal<number>;
  // Group の順序と欠落で復号せずに捨てた映像フレーム数 (VideoDecodeOrder)。
  // stale は復号中の Group より古い Group の Object と重複・遅着の Object、
  // missingReference は参照するフレームが欠けてキーフレームを待つ間の Object である
  staleFramesDropped: Signal<number>;
  missingReferenceFramesDropped: Signal<number>;
  decodeErrors: Signal<number>;
  // 受信から表示までの時間の統計 (到着と描画の連続性、遅延などの分布、
  // 表示の止まり・表示キューのあふれの累積)。useSubscriber が一定間隔で更新する
  playoutTiming: Signal<PlayoutTimingSnapshot>;
  // 統計の発行周期と異なる観測区間で、実際の到着と描画の間隔を読む。購読中だけ有効。
  readVideoContinuity: ((sinceMs: number, atMs: number) => VideoContinuity) | null;
  // 音声と映像の同期の推定値 (同期ずれ・表示の遅れ・目標遅延・切り下げた分・時計の代用)。
  // 映像の購読を始めたときから useSubscriber が一定間隔で更新する。片方しか購読して
  // いない、または jitter buffer が無効なときは既定値のまま
  avSync: Signal<AvSyncStats>;
  // A/V 同期と再生の判断が前提から外れていないかの警告 (`utils/preconditionWarnings.ts` の
  // 判定を `signals/preconditionWatch.ts` が 1 秒ごとに更新する)。外れていなければ空。
  // 同期の推定 (avSync) を入力にするため、購読を止めたら空に戻す
  preconditionWarnings: Signal<readonly PreconditionWarning[]>;
  decoderState: Signal<string>;
  // 最大の Location
  largestLocation: Signal<{ group: bigint; object: bigint } | null>;
  // Track Properties に DYNAMIC_GROUPS=1 が含まれているかどうか。
  // draft-ietf-moq-transport-23 §9.19.19 により、true のときのみ
  // REQUEST_UPDATE で NEW_GROUP_REQUEST を送信できる。
  dynamicGroupsSupported: Signal<boolean>;
  // 音声トラックの購読 (catalog に音声トラックが無いときは null のまま)
  audioSubscriber: Signal<Subscriber | null>;
  audioDecoder: Signal<AudioDecoderWrapper | null>;
  audioDecoderConfigured: Signal<boolean>;
  // 直近に受信した音声 object の LOC Audio Level。
  // draft-ietf-moq-loc-05 §2.3.3.2 の AUDIO_LEVEL は Object スコープのみのため、
  // Audio Level が載っていない object を受けたら null に戻す (値を持ち越さない)。
  audioLastLevel: Signal<LOC.AudioLevel | null>;
  // 音声の受信数とデコード数。
  // 受信数は decode に渡す前の object も数えるため、両者の差が「復号せずに捨てた数」に
  // なる (映像の objectsReceived / chunksDecoded と同じ関係)
  audioObjectsReceived: Signal<number>;
  // 受信した音声 Object のうち datagram で届いた数。audioObjectsReceived との差が
  // Subgroup (stream) で届いた数になる。draft-ietf-moq-transport-23 §2.1 は同じ Track での
  // Subgroup と Datagram の併用を許すため、publisher が datagram を選べたか (relay や
  // 経路の都合で subgroup に落ちていないか) をここで確認する
  audioDatagramObjectsReceived: Signal<number>;
  audioChunksDecoded: Signal<number>;
  // 直近に受信した音声 Object の到着の遅れ (ミリ秒)。受信した壁時計 - LOC TIMESTAMP で
  // あり、配信側の送信の遅れ (audio.catchUp.sendLagMs) と対で読み、遅れが配信側にあるのか
  // relay と経路にあるのかを分ける。壁時計の TIMESTAMP を持たない Object では更新しない
  audioReceiveDelayMs: Signal<number | null>;
  // 受信した音声 Object の到着の遅れの最大 (ミリ秒)。まだ観測していなければ null
  audioMaxReceiveDelayMs: Signal<number | null>;
  // relay の cache から追いつく途中で、復号したが鳴らさなかった音声 Object の数。
  // 再生が有効なときだけ数える (src/catchUpGate.ts)
  audioCatchUpObjectsSkipped: Signal<number>;
  // datagram の冗長化などで同じ Object を 2 回以上受け取り、復号へ渡さず捨てた数。
  // 配信側の冗長度が経路上で効いているか (2 個目の copy が届いているか) を確かめる
  duplicateObjectsDropped: Signal<number>;
  // 復号へ渡す前に、既に復号へ渡した位置以前として捨てた音声 Object の数。
  // 順序器 (src/mediaSubscriber/audioDecodeOrder.ts) は一つ先の Group を短く保留して
  // 媒体順を戻し、期限を過ぎてから届いた古い Object は復号へ渡さない。同じ Object の
  // 冗長化 copy を捨てる duplicateObjectsDropped とは別に数える
  lateAudioObjectsDropped: Signal<number>;
  // 受信した音声 Object の Location が、同じ購読で受信済みの最大 Location より小さかった数。
  // Group が異なる Object の順序は保証されない (draft-ietf-moq-transport-23 §2.3.1)。
  // 音声は 1 Object = 1 Group なので、datagram でも subgroup でも順序逆転が起き得る。
  // 実際に起きているかを直接測る。relay の cache から replay された Object は
  // 順序逆転ではないため数えない。同じ Object の冗長化 copy も 1 回だけ数える
  outOfOrderObjectsReceived: Signal<number>;
  // 順序逆転した Object が、受信済みの最大 Group から何 Group 戻っていたかの最大値。
  // 音声は 1 Object = 1 Group なので、Group ID の差が戻り幅の目安になる
  // (moqt-js の Opus では 1 Object = 20 ms、AAC では約 21.3 ms)
  maxOutOfOrderGroupDistance: Signal<number>;
  // 受信した音声を音声出力デバイスで再生するか。既定は無効
  audioPlaybackEnabled: Signal<boolean>;
  /**
   * 受信した音声を鳴らす AudioContext の状態
   *
   * AudioContext を作った直後の初期状態と、その後の `statechange` を写す。再生の
   * AudioContext が無いとき (再生を始める前と、止めた後) は null。`suspended` の間は
   * 予約した音が鳴らないため、警告の判定にも使う
   * (docs/AUDIO_GLITCH_CAUSES.md の B4)。
   */
  audioContextState: Signal<AudioContextState | null>;
  /**
   * AudioContext の `statechange` を観測した回数 (累積)
   *
   * AudioContext を作った直後の初期状態の通知は数えない。Bluetooth の接続 / 切断や
   * 出力デバイスの変更で Context が止まって戻った回数であり、鳴らす経路の外の出来事を
   * 数える (docs/AUDIO_GLITCH_CAUSES.md の B4)
   */
  audioContextStateChanges: Signal<number>;
  /** 再生に使った AudioContext のサンプルレート (Hz)。AudioContext が無いときは null */
  audioContextSampleRate: Signal<number | null>;
  /** Context から出力システムへ渡すまでの処理遅延 (ms)。未再生なら null */
  audioContextBaseLatencyMs: Signal<number | null>;
  /** 出力デバイスが報告する推定遅延 (ms)。未対応または未再生なら null */
  audioContextOutputLatencyMs: Signal<number | null>;
  // 受信側の音声の追いつき (復号の出力が送られた TIMESTAMP から遅れ続けたときに、
  // 復号器を作り直して live へ戻した量)。再生の入口が持つ観測値を 500 ms ごとに写す
  // (src/playout/audioReceiveCatchUp.ts)
  audioPlayoutCatchUp: Signal<AudioReceiveCatchUpStats>;
  // 受信した音声の鳴らし方の数 (src/playout/audioPlayout.ts)。購読ごとに数える。
  // 鳴らす時刻を過ぎて届いたなどで基準を取り直した回数と、遅れが上限を超えて捨てた音の数
  audioPlayoutRebases: Signal<number>;
  audioPlayoutDrops: Signal<number>;
  // 目標へ戻すために詰めた (時間圧縮した) 音の合計 (ミリ秒) と、欠落した区間を補間した
  // 音の合計 (ミリ秒) と回数。どちらも音を加工する操作であり、続けて起きると音が粗くなる
  // (ノイズの切り分けに使う)。再生の入口が持つ購読の累積を丸めずに写す
  audioPlayoutCompressedMs: Signal<number>;
  audioPlayoutConcealedMs: Signal<number>;
  audioPlayoutConcealments: Signal<number>;
  // 音声の再生の観測値 (再生予定時刻・到着時刻・鳴り始める時刻・予定に対する余裕・
  // 鳴らなかった量)。useSubscriber が一定間隔で更新する。まだ鳴らしていないときは
  // 既定値のまま
  // (src/playout/audioPlayoutTimingStats.ts)
  audioPlayoutTiming: Signal<AudioPlayoutTimingSnapshot>;
  // メインスレッドの停止 (longtask) と音声の到着の重なりの観測値。直近の窓の停止回数・
  // 停止の合計 ms・停止区間と到着の間隔が重なった到着の数を持つ。useSubscriber が一定間隔で
  // 更新する。まだ停止を観測していないときは既定値のまま
  // (devtools/src/utils/hostDelayTracker.ts)
  audioHostDelay: Signal<HostDelaySnapshot>;
  // 音声の jitter buffer の再生予算の内訳 (目標・到着の揺らぎ・実出力の先行量)。
  // 音声だけを購読するときは A/V 同期の推定を出さないため、目標遅延の内訳はここから読む。
  // useSubscriber が一定間隔で更新する
  // (src/playout/timeline.ts)
  audioDelay: Signal<AudioPlayoutDelayStats>;
  // 復号した音声のレベル (dBFS)。左右のチャンネルを別々に持ち、モノラルのときは右が
  // null のまま。まだ復号していない状態も null
  audioPeakDbfsLeft: Signal<number | null>;
  audioPeakDbfsRight: Signal<number | null>;
  audioRmsDbfsLeft: Signal<number | null>;
  audioRmsDbfsRight: Signal<number | null>;
  // 直近 100 ms の波形 (チャンネルごと)。まだ復号していない状態は null
  audioWaveformLeft: Signal<Float32Array | null>;
  audioWaveformRight: Signal<Float32Array | null>;
  // event timeline トラックの購読 (catalog に eventtimeline トラックが無いときは null)
  eventSubscriber: Signal<Subscriber | null>;
  // 受信した event timeline の Object の数。Group の先頭 Object にその時点の履歴が
  // 載るため、表示中の履歴の件数 (eventMessages) とは別に数える
  eventObjectsReceived: Signal<number>;
  // 受信した event timeline の entry。最新 5 件だけを新しい順で保持する。
  // devtools publisher は Group の先頭 Object にその時点の全履歴を載せるため、
  // 受信のたびに最新分で置き換える (draft-ietf-moq-msf-02 §8.4)
  eventMessages: Signal<EventTimelineEntry[]>;
}

/**
 * 新しい Subscriber インスタンスを作成する
 */
export function createSubscriberInstance(
  id: string,
  options: { sharedSession?: boolean } = {},
): SubscriberInstance {
  return {
    id,
    sharedSession: options.sharedSession ?? false,
    customTrackErrors: new Map(),
    session: signal<Session | null>(null),
    connectedNamespace: signal<string[] | null>(null),
    subscriber: signal<Subscriber | null>(null),
    catalogSubscriber: signal<Subscriber | null>(null),
    catalog: signal<MediaSubscriberCatalog | null>(null),
    decoder: signal<DecoderWrapper | null>(null),
    decoderConfigured: signal(false),
    status: signal<StatusType>("disconnected"),
    statusMessage: signal("Ready to subscribe"),
    selectedServerUrl: signal<string | null>(null),
    candidateSelection: signal<CandidateSelection>(AUTO_CANDIDATE_SELECTION),
    httpVersion: signal<PanelHttpVersion | null>(null),
    codec: signal(""),
    isStopping: signal(false),
    isSettingUp: signal(false),
    isSetupOnly: signal(false),
    isStarting: signal(false),
    newGroupRequestEnabled: signal(false),
    subscribeTracksEnabled: signal(true),
    tracksSubscription: signal<TracksSubscription | null>(null),
    publishedSubscriptions: signal<PublishedSubscription[]>([]),
    publishedObjectsReceived: signal(0),
    publishedVideoHandler: null,
    publishedVideoSubgroupEnd: null,
    publishedAudioHandler: null,
    publishedAudioResume: null,
    publishedVideoResume: null,
    framesDecoded: signal(0),
    catchUpFramesSkipped: signal(0),
    catchUpPending: signal(false),
    videoTrackEnd: signal(null),
    audioTrackEnd: signal(null),
    keyFramesDecoded: signal(0),
    objectsReceived: signal(0),
    currentGroup: signal(0),
    currentSubGroup: signal(0),
    bytesReceived: signal(0),
    objectsWithExtensions: signal(0),
    chunksCreated: signal(0),
    chunksDecoded: signal(0),
    chunksSkipped: signal(0),
    staleFramesDropped: signal(0),
    missingReferenceFramesDropped: signal(0),
    decodeErrors: signal(0),
    playoutTiming: signal<PlayoutTimingSnapshot>(EMPTY_PLAYOUT_TIMING),
    readVideoContinuity: null,
    avSync: signal<AvSyncStats>(EMPTY_AV_SYNC),
    preconditionWarnings: signal<readonly PreconditionWarning[]>([]),
    decoderState: signal("unconfigured"),
    largestLocation: signal<{ group: bigint; object: bigint } | null>(null),
    dynamicGroupsSupported: signal(false),
    audioSubscriber: signal<Subscriber | null>(null),
    audioDecoder: signal<AudioDecoderWrapper | null>(null),
    audioDecoderConfigured: signal(false),
    audioLastLevel: signal<LOC.AudioLevel | null>(null),
    audioObjectsReceived: signal(0),
    audioDatagramObjectsReceived: signal(0),
    audioChunksDecoded: signal(0),
    audioReceiveDelayMs: signal<number | null>(null),
    audioMaxReceiveDelayMs: signal<number | null>(null),
    audioCatchUpObjectsSkipped: signal(0),
    duplicateObjectsDropped: signal(0),
    lateAudioObjectsDropped: signal(0),
    outOfOrderObjectsReceived: signal(0),
    maxOutOfOrderGroupDistance: signal(0),
    audioPlaybackEnabled: signal(false),
    // AudioContext の診断。再生を始めて AudioContext を作るまでは null
    audioContextState: signal<AudioContextState | null>(null),
    audioContextStateChanges: signal(0),
    audioContextSampleRate: signal<number | null>(null),
    // 出力システムと機器が報告する遅延。Context が無い間は null
    audioContextBaseLatencyMs: signal<number | null>(null),
    audioContextOutputLatencyMs: signal<number | null>(null),
    audioPlayoutRebases: signal(0),
    audioPlayoutDrops: signal(0),
    audioPlayoutCompressedMs: signal(0),
    audioPlayoutConcealedMs: signal(0),
    audioPlayoutConcealments: signal(0),
    audioPlayoutTiming: signal<AudioPlayoutTimingSnapshot>(EMPTY_AUDIO_PLAYOUT_TIMING),
    audioHostDelay: signal<HostDelaySnapshot>(EMPTY_HOST_DELAY),
    audioDelay: signal<AudioPlayoutDelayStats>(EMPTY_AUDIO_DELAY),
    audioPlayoutCatchUp: signal<AudioReceiveCatchUpStats>(EMPTY_AUDIO_RECEIVE_CATCH_UP),
    audioPeakDbfsLeft: signal<number | null>(null),
    audioPeakDbfsRight: signal<number | null>(null),
    audioRmsDbfsLeft: signal<number | null>(null),
    audioRmsDbfsRight: signal<number | null>(null),
    audioWaveformLeft: signal<Float32Array | null>(null),
    audioWaveformRight: signal<Float32Array | null>(null),
    eventSubscriber: signal<Subscriber | null>(null),
    eventObjectsReceived: signal(0),
    eventMessages: signal<EventTimelineEntry[]>([]),
  };
}

/** 音声の時間圧縮と補間を、再生の開始・停止とは独立した購読の累積として反映する。 */
export function publishAudioPlayoutCumulative(
  instance: SubscriberInstance,
  audio: Pick<MediaPlayoutAudioStats, "compressedMs" | "concealedMs" | "concealments"> | null,
): void {
  if (audio === null) return;
  instance.audioPlayoutCompressedMs.value = audio.compressedMs;
  instance.audioPlayoutConcealedMs.value = audio.concealedMs;
  instance.audioPlayoutConcealments.value = audio.concealments;
}

/**
 * 全ての Subscriber インスタンスを管理する Map
 *
 * Map は要素追加/削除のみで再生成する。インスタンス内のフィールド更新では再生成しない
 * (フィールド単位の Signal で再描画を駆動する)。
 */
export const subscriberInstances = signal<Map<string, SubscriberInstance>>(new Map());

/**
 * 衝突しない subscriber ID を生成する純粋関数。
 *
 * `generator` で短縮 ID 候補を生成し、`existingIds` と衝突したら再試行する。
 * `crypto.randomUUID` を直接置き換えるのではなく `generator` 引数として渡す
 * 設計にすることで、テストでは決定論的なクロージャを渡せる。
 *
 * @param existingIds 既存 ID の集合
 * @param generator 短縮 ID 候補を返す関数 (prefix 付きの完成 ID を返す)
 */
export function generateUniqueSubscriberId(
  existingIds: ReadonlySet<string>,
  generator: () => string,
): string {
  let candidate = generator();
  while (existingIds.has(candidate)) {
    candidate = generator();
  }
  return candidate;
}

// 本番用の短縮 ID 生成関数 (UUID v4 の先頭 8 文字)。
// HMR 時のカウンタ問題を回避するため crypto.randomUUID ベース。
function defaultSubscriberIdGenerator(): string {
  return `subscriber-${crypto.randomUUID().slice(0, 8)}`;
}

/**
 * 新しい Subscriber を追加する。
 * 短縮 ID の衝突 (32 bit 空間) が発生した場合に旧 instance が静かに上書きされて
 * WebTransport セッションと VideoDecoder がリークするのを防ぐため、
 * `generateUniqueSubscriberId` で既存 ID との衝突を回避する。
 */
export function addSubscriber(options: { sharedSession?: boolean } = {}): string {
  const existingIds = new Set(subscriberInstances.value.keys());
  const id = generateUniqueSubscriberId(existingIds, defaultSubscriberIdGenerator);
  const instance = createSubscriberInstance(id, options);
  // 共有リンクで開いた page では、URL の購読ごとの選択を Subscriber が作られる順に使う
  // Custom は接続先を親が選ぶため、ここでは個別の候補を消費しない。
  if (!instance.sharedSession) {
    instance.candidateSelection.value = takeInitialSubscriberCandidateSelection();
  }
  const newMap = new Map(subscriberInstances.value);
  newMap.set(id, instance);
  subscriberInstances.value = newMap;
  return id;
}

/**
 * Subscriber を削除する。
 *
 * Map 削除契機での外部リソースの解除は、停止経路 (hooks/useSubscriber.ts の
 * closeSubscriberResources) と同じ共有実装に任せる。解除は fire-and-forget で、
 * close 完了は待たない。
 *
 * `Session.close` / `DecoderWrapper.close` / `AudioDecoderWrapper.close` /
 * `Subscriber.unsubscribe` / `TracksSubscription.unsubscribe` は冪等で二重実行は no-op のため、停止経路との
 * 二重発火でも実害はない。
 *
 * 再生中の AudioContext は hook 側 (useSubscriber のアンマウント) が停止する。
 */
export function removeSubscriber(id: string): void {
  const instance = getSubscriber(id);
  if (instance) {
    releaseSubscriberResources(instance);
    // パネルが消えるため、再生トグルも既定 (無効) に戻す
    instance.audioPlaybackEnabled.value = false;
  }
  const newMap = new Map(subscriberInstances.value);
  newMap.delete(id);
  subscriberInstances.value = newMap;
  // Map 差し替えで cached `computed` が undefined への変化通知を発火させた後に
  // キャッシュエントリを削除する。逆順では undefined 通知が壊れる。
  subscriberInstanceSignalCache.delete(id);
}

/**
 * Subscriber インスタンスを取得する
 */
export function getSubscriber(id: string): SubscriberInstance | undefined {
  return subscriberInstances.value.get(id);
}

/**
 * ID ごとの派生 `ReadonlySignal` キャッシュ。
 *
 * `subscriberInstances` Map 全体を購読せず、対象 ID の `SubscriberInstance`
 * 参照変化だけを通知する派生 signal を提供するためのキャッシュ。
 * テスト用にキャッシュ状態を観測できるよう export している。
 */
export const subscriberInstanceSignalCache = new Map<
  string,
  ReadonlySignal<SubscriberInstance | undefined>
>();

/**
 * 特定 ID 用の派生 `ReadonlySignal` を返す。
 *
 * `computed` の参照等値比較により、対象 ID の instance 参照が変わらない限り
 * 下流購読者には通知されない。Subscriber の追加・削除で Map 参照が
 * 差し替わっても、対象 ID 自身の instance が変化していなければ
 * `SubscriberPanel` の再評価は発生しない。
 *
 * https://github.com/preactjs/signals
 */
export function getSubscriberInstanceSignal(
  id: string,
): ReadonlySignal<SubscriberInstance | undefined> {
  let cached = subscriberInstanceSignalCache.get(id);
  if (cached === undefined) {
    cached = computed(() => subscriberInstances.value.get(id));
    subscriberInstanceSignalCache.set(id, cached);
  }
  return cached;
}

/**
 * Subscriber ID のリストを取得する computed signal
 */
export const subscriberIds = computed(() => {
  return Array.from(subscriberInstances.value.keys());
});

/**
 * 購読が確立しているか
 *
 * 映像トラックの購読があれば確立している。映像トラックの無い catalog では音声トラック
 * だけを購読するため、音声トラックの購読があるときも確立しているとみなす。
 * Custom では event timeline だけを購読することもある。
 */
export function hasEstablishedSubscription(instance: SubscriberInstance): boolean {
  return (
    instance.subscriber.value !== null ||
    instance.audioSubscriber.value !== null ||
    (instance.sharedSession && instance.eventSubscriber.value !== null)
  );
}

/**
 * 接続設定を使っている Subscriber があるかどうか
 *
 * 購読が確立しているか (hasEstablishedSubscription)、確立を待っている (isStarting)
 * インスタンス、または SETUP 中・SETUP 済みのインスタンスがあれば true。
 * startSubscribing は接続の後にも Catalog Timeout や Use Dedicated Worker を読むため、確立を
 * 待っている間も使っているとみなす。Publisher や他の Subscriber を止めたときや、それらの開始の
 * 失敗や切断で後始末するときに、接続設定の入力を有効に戻してよいかの判定に使う
 * (cleanupPublisher / resetSubscriberState)。
 */
export const hasActiveSubscriber = computed(() => {
  for (const instance of subscriberInstances.value.values()) {
    if (
      hasEstablishedSubscription(instance) ||
      instance.isStarting.value ||
      instance.isSettingUp.value ||
      instance.session.value !== null
    ) {
      return true;
    }
  }
  return false;
});
