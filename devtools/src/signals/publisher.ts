import { computed, signal } from "@preact/signals";
import type { Session, Publisher, Catalog, LOC, AudioFrameSource } from "moqt-js";
import type { CmsfCatalog } from "../../../src/cmsf/index.ts";
import type { PanelHttpVersion } from "../utils/httpVersion";
import type { StatusType } from "../types";
import type { EncoderWrapper } from "../utils/EncoderWrapper";
import { WallClockMapper } from "../../../src/mediaClock.ts";
import {
  EMPTY_PUBLISH_TIMING,
  PublishTimingStats,
  type PublishTimingSnapshot,
} from "../utils/publishTimingStats";
import type { AudioEncoderWrapper } from "../../../src/codec/AudioEncoder.ts";
import { AudioLevelTimeline } from "../utils/audioLevelTimeline";
import { AudioTimestampClock } from "../../../src/audioTimestampClock.ts";
import { AudioPublishCatchUp } from "../../../src/audioPublishCatchUp.ts";
import type { AudioFormat } from "../utils/microphone";
import type { PreconditionWarning } from "../utils/preconditionWarnings.ts";
import { AUTO_CANDIDATE_SELECTION, type CandidateSelection } from "../utils/candidateSelection.ts";

// Publisher の状態
export const pubSession = signal<Session | null>(null);
export const publisher = signal<Publisher | null>(null);
export const catalogPublisher = signal<Publisher | null>(null);
/**
 * Publisher が送っている catalog
 *
 * packaging が LOC のときは MSF の Catalog、LOCMAF のときは CMSF の CmsfCatalog。
 * Catalog パネルは両方の track を同じ表示で扱う。LOCMAF の catalog は初期化ヘッダを
 * initDataList に含むため、MSF の型には収まらない。
 */
export type PublisherCatalog = Catalog | CmsfCatalog;
export const catalog = signal<PublisherCatalog | null>(null);
// Custom では同じ接続で複数の namespace へ配信できる。各 Catalog の内容を配信先と対で保持する。
export const customCatalogs = signal<{ namespace: string[]; catalog: PublisherCatalog }[]>([]);
/**
 * 接続に使った Track Namespace のフィールド列
 *
 * 接続先の候補が msf fragment で namespace を指定していると、接続設定の Namespace 欄とは
 * 異なる値で接続する。配信中のログには接続時に決めた値を出す。null は未接続。
 */
export const pubConnectedNamespace = signal<string[] | null>(null);
/**
 * 接続先の候補から選んだ MOQT URI
 *
 * 配信の開始時に選んだ値をパネルに表示する。候補を使わない配信では null。停止・切断の
 * 後も最後に選んだ値を残し、どの接続先へ繋ごうとしたかを後から確かめられるようにする
 * (次に配信を始めたときに上書きする)。
 */
export const pubSelectedServerUrl = signal<string | null>(null);
/**
 * 配信の接続先の選び方 (自動 / 固定)
 *
 * Publisher パネルで選ぶ。自動は接続のたびに候補からランダムに選び、固定は選んだ候補を
 * 毎回使う。設定ではなくパネルの状態なので Copy URL では別のクエリとして共有する。
 */
export const pubCandidateSelection = signal<CandidateSelection>(AUTO_CANDIDATE_SELECTION);
/**
 * namespace の告知 (PUBLISH_NAMESPACE) を送るか
 *
 * draft-ietf-moq-transport-23 §7.7 は、namespace への購読を自分へルーティングして
 * ほしい publisher に PUBLISH_NAMESPACE を明示することを MUST とする。既定は有効で、
 * チェックを外すと送らない。配信の開始時にだけ効く。devtools の subscriber は
 * SUBSCRIBE_TRACKS が既定で有効であり、告知が無いと別ノードの prefix 購読が
 * publisher ノードへルーティングされないため、既定で有効にする。接続に使う namespace が空のときは送らない
 * (0 フィールドの Track Namespace Prefix はすべての namespace に一致し (§2.4.2)、
 * SUBSCRIBE_NAMESPACE では 0 フィールドが全 namespace を意味する (§4.2))。
 */
export const announceNamespace = signal(true);
/**
 * namespace の告知 (PUBLISH_NAMESPACE) の確立状態
 *
 * `startPublishing` が PUBLISH_NAMESPACE を送って relay の REQUEST_OK を受け取ると
 * "active" になる。告知が無効・未確立・開始中・撤回後は null。統計 API はこの値で
 * 告知の受理を観測できるようにする (トグルの announceNamespace は送る設定であり、
 * 受理されたかは分からない)。
 */
export const namespaceAnnouncement = signal<"active" | null>(null);
// Catalog を最後に送った Group ID。Catalog を送り直すたびに進める。
//
// 同じ Location を 2 度送ると購読側で重複として扱われるため、送り直しは新しい Group で
// 行う。draft-ietf-moq-msf-02 §6.1 は Group ID が track ごとに一意で単調増加することを
// MUST とし、publisher の再起動時には同一 track で以前に publish したどの Group ID よりも
// 大きい値から始めることを MUST とする。配信を始めるときの値は startPublishing が
// applyPublishStartGroupIds で払い出し直す (この初期値は配信の開始前に上書きされる)。
export const catalogGroup = signal(Date.now());
export const encoder = signal<EncoderWrapper | null>(null);
export const mediaStream = signal<MediaStream | null>(null);
export const isPreviewActive = signal(false);
// 停止処理中フラグ（二重実行防止）
export const isStopping = signal(false);
// SETUP だけを進めている間。配信の開始とは分け、主操作を Stop に切り替えない。
export const isSettingUp = signal(false);
// 配信だけを止めたか (セッションと PUBLISH は維持したまま送信の経路を止めた状態)。
// 送信の再開を防ぐガードと、もう一度 Stop を押したときの扱いに使う
export const sendingStopped = signal(false);
// 配信を始めてから、配信するトラック (映像があれば映像、無ければ音声) の PUBLISH が確立する
// (session.publish が返る) か後始末を終えるまで true。startPublishing は connect の後に pubSession を設定するため、
// connect を待つ間は pubSession が null のまま接続設定を使っている。この間を覆う
export const isStarting = signal(false);

/**
 * Publisher が接続設定を使っているか
 *
 * session があるか、SETUP または配信を始めている途中なら使っている。Subscriber を止めたときや、Subscriber
 * の開始の失敗や切断で後始末するときに、接続設定の入力を有効に戻してよいかの判定に使う
 * (resetSubscriberState)。
 */
export const hasActivePublisher = computed(
  () => pubSession.value !== null || isStarting.value || isSettingUp.value,
);

// 購読の paused 状態 (PAUSED パラメータ、true = paused) の追跡
// (draft-ietf-moq-transport-23 §3.1.1 / §9.19.18)
export const paused = signal<boolean | null>(null);

// 確立した WebTransport が HTTP/2 か HTTP/3 か。未接続、または判別できないときは null
export const httpVersion = signal<PanelHttpVersion | null>(null);

// Publisher のステータス
export const pubStatus = signal<StatusType>("disconnected");
export const pubStatusMessage = signal("Ready to publish");
export const pubCodec = signal("");

// Publisher の統計値
export const framesEncoded = signal(0);
export const keyFramesEncoded = signal(0);
export const objectsSent = signal(0);
// 配信を始めるときの値は startPublishing が applyPublishStartGroupIds で払い出し直す
// (この初期値は配信の開始前に上書きされる)
export const pubCurrentGroup = signal(Date.now());
export const bytesSent = signal(0);

// エンコードパイプラインの統計値
export const chunksEncoded = signal(0);
export const encodeErrors = signal(0);
export const encoderState = signal("unconfigured");
export const objectsWithExtensions = signal(0);

// 内部状態
export const frameReader = signal<ReadableStreamDefaultReader<VideoFrame> | null>(null);
// 読んだ映像フレームの timestamp とそのときの壁時計から、映像の LOC TIMESTAMP を壁時計に
// 換算する (ライブラリの src/mediaClock.ts の WallClockMapper)。配信を始めるたびに作り直す
export const videoWallClock = signal(new WallClockMapper());
// 送信する映像フレームの符号化と送信の時間 (publishTimingStats.ts)。配信を始めるたびに作り直す
export const publishTimingStats = signal(new PublishTimingStats());
// 画面に出す符号化と送信の時間。encoder の出力を受けたとき、一定の間隔で反映する
export const publishTiming = signal<PublishTimingSnapshot>(EMPTY_PUBLISH_TIMING);
// 最後に publishTiming へ反映した時刻 (`performance.now()`)。画面の表示には使わない
export const publishTimingUpdatedAtMs = signal(0);
// 直前のキーフレームの timestamp (マイクロ秒。キーフレームの間隔を時間で数える)。
// まだキーフレームを符号化していない場合は null
export const lastKeyFrameTimestampUs = signal<number | null>(null);
// 新しい Group の要求 (NEW_GROUP_REQUEST) を受けて、まだキーフレームにしていないか
export const newGroupRequested = signal(false);
// 受けた新しい Group の要求の数 (配信の開始からの累積)
export const newGroupRequestsReceived = signal(0);
export const videoStreamCleanup = signal<(() => void) | null>(null);
// キーフレーム間隔 (秒)。既定は 2 秒。配信の開始時に接続設定
// (signals/connectionSettings.ts) の値で上書きするため、ここは配信を始める前の値になる
export const keyframeInterval = signal(2);
export const pubCurrentObjectId = signal(0);

// 音声トラックの状態
//
// 映像とは別の session.publish を持ち、Group 採番と優先度も独立させる
// (src/createMediaPublisher.ts の audioPublisher / videoPublisher と同じ構成)。
export const audioPublisher = signal<Publisher | null>(null);

/**
 * 配信しているか (トラックの PUBLISH が確立しているか)
 *
 * Custom ではメディアを選択せず event timeline だけを配信することもできる。
 */
export const isPublishing = computed(
  () => publisher.value !== null || audioPublisher.value !== null || eventPublisher.value !== null,
);
export const audioEncoder = signal<AudioEncoderWrapper | null>(null);
export const audioStream = signal<MediaStream | null>(null);
// 実際に取れた音声の形式 (サンプルレートとチャンネル数)。catalog の samplerate /
// channelConfig と AudioEncoder の設定にはこの値を使う (マイクではデバイスが決めるため、
// 接続設定の Sample Rate / Channels と異なることがある)。Tracks カードが宣言を出すときも
// 同じ値を使い、まだ取れていない間 (null) は接続設定の値で代用する。音声のストリームを
// 手放したら null に戻す
export const audioFormat = signal<AudioFormat | null>(null);
export const audioStreamCleanup = signal<(() => void) | null>(null);
// 配信に使う AudioData の取り出し経路。MediaStreamTrackProcessor が無いブラウザ
// (Safari / Firefox) では Web Audio 経由になり、AudioContext を持つため、配信を
// 諦めたときも閉じる (ライブラリの src/audioSource.ts)
export const audioFrameSource = signal<AudioFrameSource | null>(null);
export const audioFrameReader = signal<ReadableStreamDefaultReader<AudioData> | null>(null);
// 符号化へ渡した音声のサンプルの記録。送る Object の LOC Audio Level を求める
// (utils/audioLevelTimeline.ts)。音声の配信を始めるたびに作り直す
export const audioLevelTimeline = signal(new AudioLevelTimeline());
// 音声の LOC TIMESTAMP を配信側の壁時計へ合わせるための観測。マイクや Web Audio の
// `AudioData.timestamp` は壁時計と同じ時計ではないため、読み出した壁時計との
// 差の最小値へ原点だけを合わせる (ライブラリの src/audioTimestampClock.ts)。
// 音声の配信を始めるたびに作り直す
export const audioTimestampClock = signal(new AudioTimestampClock());
// 音声が live から遅れたときに古いフレームを捨てて追いつく判定と観測
// (ライブラリの src/audioPublishCatchUp.ts)。映像の encodeQueueSize による抑制に
// あたる仕組みが音声に無く、符号化が遅れるとキューに溜まった分だけ遅れが固定される。
// 音声の配信を始めるたびに作り直す
export const audioCatchUp = signal(new AudioPublishCatchUp());
// A/V 同期と再生の判断が前提から外れていないかの警告 (`utils/preconditionWarnings.ts` の
// 判定を `signals/preconditionWatch.ts` が 1 秒ごとに更新する)。外れていなければ空
export const preconditionWarnings = signal<readonly PreconditionWarning[]>([]);
// 配信側の音声メーター。取っている音の peak / RMS (dBFS) と直近の波形は Preview 中から
// 更新する (hooks/publisherAudioMeter.ts)。左右のチャンネルを別々に持ち、モノラルの
// ときは右が null のままになる。LOC Audio Level は直近に送った Object の値
export const audioMeterPeakDbfsLeft = signal<number | null>(null);
export const audioMeterPeakDbfsRight = signal<number | null>(null);
export const audioMeterRmsDbfsLeft = signal<number | null>(null);
export const audioMeterRmsDbfsRight = signal<number | null>(null);
export const audioMeterWaveformLeft = signal<Float32Array | null>(null);
export const audioMeterWaveformRight = signal<Float32Array | null>(null);
export const audioMeterLevel = signal<LOC.AudioLevel | null>(null);

// 音声の Group ID。draft-ietf-moq-loc-05 §4.1 に従い chunk ごとに Group を進める
// 配信を始めるときの値は startPublishing が applyPublishStartGroupIds で払い出し直す
// (この初期値は配信の開始前に上書きされる)
export const pubCurrentAudioGroup = signal(Date.now());
// 送った音声 Object の数とバイト数 (video の objectsSent / bytesSent と同じく、配信の
// たびに 0 に戻す)。datagramObjects は内数で、Subgroup で送った数は objectsSent との差
export const audioObjectsSent = signal(0);
export const audioDatagramObjectsSent = signal(0);
export const audioBytesSent = signal(0);
// 音声の符号化の統計 (video の chunksEncoded / encodeErrors を音声向けに分けたもの)
export const audioChunksEncoded = signal(0);
export const audioEncodeErrors = signal(0);
// 最初の音声 Object を送ったかどうか。初回は割当済みの Group ID をそのまま使う
export const pubAudioGroupStarted = signal(false);
// 直前に送った Audio Config (AAC の AudioSpecificConfig)。同じ値を毎 Object 送らない
export const lastSentAudioConfig = signal<Uint8Array | null>(null);
// Audio Config の送り直し要求。後から接続した購読者のために、保持している値を
// 次の Object に載せ直す (WebCodecs は description を最初の chunk にしか付けない)
export const audioConfigResendRequested = signal(false);

// event timeline トラックの状態
//
// devtools は audio / video 以外のデータを流す例として、event timeline にチャットの
// メッセージを送る (draft-ietf-moq-msf-02 §8)。Group ID はメッセージごとに進める
export const eventPublisher = signal<Publisher | null>(null);
// 最後に event timeline を送った Group ID。配信を始めるたびに設定し直す
// 配信を始めるときの値は startPublishing が applyPublishStartGroupIds で払い出し直す
// (この初期値は配信の開始前に上書きされる)
export const eventGroup = signal(Date.now());
// 送信したメッセージの数 (画面の表示用)
export const eventMessagesSent = signal(0);
