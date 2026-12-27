/**
 * コーデック関連の型定義
 */

import type { VideoPlayoutOutput, VideoPlayoutTiming } from "../playout/videoPlayoutSession";
import type { VideoPlayoutTimingSnapshot } from "../playout/videoPlayoutTimingStats";
import type { PlayoutDelayBreakdown } from "../playout/timeline";
import type { AudioPlayoutTimingSnapshot } from "../playout/audioPlayoutTimingStats";
import type { AudioTimestampOffsetStats } from "../audioTimestampClock";
import type { AudioPublishCatchUpStats } from "../audioPublishCatchUp";
import type { AudioReceiveCatchUpStats } from "../playout/audioReceiveCatchUp";
import type { AudioOutputMediaPosition, AudioOutputSkew } from "../playout/audioOutputSync";

// オーディオコーデック
export type AudioCodecType = "opus" | "aac";

// ビデオコーデック
export type VideoCodecType = "h264" | "h265" | "vp8" | "vp9" | "av1";

// MediaPublisher の状態
export type MediaPublisherState = "created" | "publishing" | "paused" | "stopped" | "closed";

/**
 * MediaPublisher の Object packaging
 *
 * `"loc"` は LOC (draft-ietf-moq-loc-05) を MSF catalog で送る従来の配信、
 * `"locmaf"` は LOCMAF (draft-einarsson-moq-locmaf-02) を CMSF catalog で送る配信である。
 * 既定は `"loc"`。
 */
export type MediaPublisherPackaging = "loc" | "locmaf";

/**
 * MediaPublisher が生成する catalog
 *
 * LOC の配信では MSF の Catalog、LOCMAF の配信では CMSF の CmsfCatalog を返す。
 * どちらであるかは `MediaPublisherOptions.packaging` と対応する。
 */
export type MediaPublisherCatalog = import("../msf").Catalog | import("../cmsf").CmsfCatalog;

/**
 * MediaSubscriber が受信する catalog
 *
 * MSF catalog または CMSF catalog。CMSF には LOCMAF / CMAF の packaging と
 * contentProtections が含まれる。
 */
export type MediaSubscriberCatalog = import("../msf").Catalog | import("../cmsf").CmsfCatalog;

/**
 * MediaSubscriber が扱う track
 *
 * CMSF の track は contentProtectionRefIDs などを持つ。
 */
export type MediaSubscriberTrack =
  | import("../msf").CatalogTrack
  | import("../cmsf").CmsfCatalogTrack;

// MediaSubscriber の状態
export type MediaSubscriberState = "created" | "subscribing" | "active" | "stopped" | "closed";

// オーディオ統計
export interface AudioStats {
  framesSent: number;
  bytesSent: number;
  currentGroupId: number;
  // 音声の TIMESTAMP を壁時計へ合わせるための観測。
  // 「読み出した壁時計 - AudioData.timestamp」の現在値・最小・最大と 10 秒 / 60 秒の傾き。
  // まだ観測していないときは null
  timestampOffset: AudioTimestampOffsetStats | null;
  // 遅れが上限を超えたときに古いフレームを捨てて live へ追いついた量
  // (src/audioPublishCatchUp.ts)。捨てた数と長さ、観測した遅れを出す。
  // 実測値は getStats() が読む時点の観測から作る
  catchUp: AudioPublishCatchUpStats | null;
  // 停止時に encoder の flush で送ろうとした末尾の量 (累積。停止のたびに増える)。
  // 数は符号化の出力 (chunk) の数、長さは chunk の duration の合計 (ミリ秒)。
  // chunk の duration が null のときは、chunk が覆った投入の長さを使う。
  // 送信を試みた時点で数えるため、write が失敗した分も含む。停止以外の経路 (pause) では
  // 増えない
  tailFlushedFrames: number;
  tailFlushedMs: number;
  // 停止時に取り込みキューから読み出したが、送れなかった入力の量 (累積)。
  // 数は取り込みブロック (10 ms) の数、長さは送信した chunk が覆わなかった範囲
  // (ミリ秒)。0 でも、drain の打ち切りで読まなかった取り込みキューと、write の
  // 失敗は含まない
  tailDroppedFrames: number;
  tailDroppedMs: number;
  // 停止時の drain・flush・送信の待ちが上限で打ち切られた停止の回数 (累積)。
  // 1 つの停止で複数の待ちが打ち切られても 1 回と数える。1 以上なら、入力が途切れた・
  // worker が応答しなかったなどの打ち切りがあったことを示す
  tailFlushTimeoutCount: number;
}

// 受信側オーディオ統計
export interface AudioReceiverStats {
  // 復号へ渡した音声 Object の数。`subgroupFramesReceived` と `datagramFramesReceived` の和
  framesReceived: number;
  // Subgroup (Data Stream) で届いた数 (draft-ietf-moq-transport-23 §11)
  subgroupFramesReceived: number;
  // Datagram で届いた音声フレームの数 (draft-ietf-moq-transport-23 §11.2)。重複の排除や
  // 遅着による破棄があるため、この数から経路の損失は求められない。予約時の媒体の欠けと、
  // 連続した音の遅着は `playoutTiming` で見る。
  datagramFramesReceived: number;
  bytesReceived: number;
  // SUBSCRIBE_OK の LARGEST_OBJECT 以前の音声 Object を、relay の cache から届いた分として
  // 復号へ渡さず捨てた数 (累積)。購読を始めるたびに境界を設定し直し、停止すると境界を消す。
  // 境界が無い (LARGEST_OBJECT が省略された) 購読では 0 のまま
  // (src/catchUpGate.ts)
  catchUpObjectsSkipped: number;
  // LOC の復号順が確定した位置以前に遅れて届き、音声を復号しなかった数 (累積)。
  lateAudioObjectsDropped: number;
  // 目標を使わない並べ方で、基準を取り直した回数
  // (鳴らす時刻を過ぎて届いた音、timestamp が大きく飛んだ音)
  playoutRebases: number;
  // 並べすぎの音と、目標から離れすぎて到着も途切れていた音として捨てた数
  playoutDrops: number;
  // 欠落した区間や、時間軸の目標の遅延が増えたときに補間した回数
  playoutConcealments: number;
  // 波形の周期を使って詰めた合計 (ms)
  playoutCompressedMs: number;
  // 波形の周期を使って伸ばした合計 (ms)。浅くなった予約の深さを、穴を空けずに戻した量
  playoutExpandedMs: number;
  // 供給不足とみなした回数。予定を過ぎて届いた音で予約が尽きることが 1 秒のうちに 2 回
  // 起きたら 1 回と数え、続いている間は増やさない。供給不足の間は圧縮を止め、到着から
  // 予算の深さへ時間伸長で戻す (`AudioPlayoutScheduler`)
  playoutStarvations: number;
  // 補間した合計 (ms)
  playoutConcealedMs: number;
  // 目標を守る並べ方で最後に並べた音の遅れ (ms)。基準を消すと 0 に戻る
  playoutLatenessMs: number;
  // 音声の再生の観測値。鳴るはずの時刻 (再生予定時刻)・届いた時刻・鳴り始める時刻と、
  // 予定に対する余裕の分布 (直近 10 秒の p50 / p95 / max)、鳴らなかった量 (件数と ms) を
  // 理由ごとに出す。加えて、補間で埋まらなかった無音の穴 (回数 / 合計 ms / 最大 ms と、
  // 予約できる最も早い時刻より前だった分)、予約した時刻を currentTime が追い越した回数と
  // 最大、バッファ境界の段差の回数と最大を累積で持つ。加えて、直近の停止で予約済みの音を
  // 鳴らし切った drain の結果 (鳴らせた量・切った量・待ち時間・flush 件数、`lastDrain`)
  // を持つ。時刻は performance.now() と同じ軸のミリ秒 (src/playout/audioPlayoutTimingStats.ts)
  playoutTiming: AudioPlayoutTimingSnapshot;
  // 受信側の音声の追いつき。復号の出力が送られた TIMESTAMP から遅れ続けたときに、
  // 復号器を作り直して live へ戻した量 (src/playout/audioReceiveCatchUp.ts)。観測した遅れと
  // 健全時の遅れ (床)、遅れの上限、追いつきの最中かどうか、作り直した回数、飛んだ音の
  // 数と長さ (timestamp の跳びから求めた推定) を出す
  playoutCatchUp: AudioReceiveCatchUpStats;
}

// ビデオ統計
export interface VideoStats {
  framesSent: number;
  // エンコード能力を超えたため、または実行時エラーでエンコーダーが使えなくなったために
  // 破棄したフレーム数 (エンコーダーが閉じたときに読み取っていたフレームを含む。閉じた後は
  // 処理ループが終了するため、以後のフレームは読み取らず数えない。世代が変わった後に
  // 読んだフレームと encode が同期 throw したフレームは数えない)。閾値は
  // createMediaPublisher の判定
  droppedFrames: number;
  keyFramesSent: number;
  bytesSent: number;
  currentGroupId: number;
  /**
   * 現在の Group で送った Object 数
   *
   * draft-02 §5.2.46 の `keyframeSpacing` は「1 キーフレーム間隔あたりの Object 数」である。
   * 宣言値は利用者が指定するため、実際の値と比較できるよう実測を公開する。
   */
  objectsInCurrentGroup: number;
  /**
   * 直前の Group で送った Object 数
   *
   * Group が切り替わった時点で `objectsInCurrentGroup` の値を移す。Group の先頭で
   * キーフレームを送る前提のため、`keyframeSpacing` と比較する値になる。
   */
  objectsInPreviousGroup: number;
}

// 受信側ビデオ統計
export interface VideoReceiverStats {
  framesReceived: number;
  keyFramesReceived: number;
  bytesReceived: number;
  // 復号中の Group より古い Group の Object、または重複・遅着の Object として復号せずに
  // 捨てたフレーム数 (VideoDecodeOrder の stale)
  staleFramesDropped: number;
  // 参照するフレームが欠けているためキーフレームを待つ間に捨てたフレーム数
  // (VideoDecodeOrder の missing-reference)
  missingReferenceFramesDropped: number;
  // 映像の再生の累積値。表示を出し先へ渡した数、渡せなかった数、提示しなかった数、
  // 表示待ちの上限を超えて捨てた数。購読をやり直しても消えない
  // (src/playout/videoPlayoutTimingStats.ts)
  playoutTiming: VideoPlayoutTimingSnapshot;
}

/**
 * 受信側ビデオ統計のうち、購読自身が数える再生の累積値を除いた値
 *
 * `getStats()` は受信の値に `playoutTiming` を足して返す。内部で受信の値だけを
 * 持ち回るときに使う。
 */
export type VideoReceiverCounters = Omit<VideoReceiverStats, "playoutTiming">;

// 送信側メディア統計
export interface MediaStats {
  audio: AudioStats | null;
  video: VideoStats | null;
}

// 受信側の音声と映像の同期の推定値
export interface AvSyncStats {
  // 直近の実音先頭と映像の提示から求めたずれ (ms)。映像が遅れていれば正。
  // 音声は有効な出力時計へ換算した描画位置、映像は提示した vsync の推定時刻を使う。
  // 欠落中は直前の実音実績を参照する場合がある。どちらかの実績が 1 秒より古ければ null。
  skewMs: number | null;
  /** 直接出力の音声の現在位置。観測できないときは null。補間中の位置は推定である。 */
  audioOutputPosition: AudioOutputMediaPosition | null;
  /**
   * 最後に提示した映像と同じ出力時刻の音声の媒体位置との差 (ms)。映像が遅ければ正。
   * 対応する音声が観測できないときは null。機器と画面を外部から測定した値ではない。
   */
  audioOutputSkew: AudioOutputSkew | null;
  // 表示の遅れ (ms)。TIMESTAMP から表示時刻までの差で、時計のずれの分だけ負にもなる。
  // 基準が未確立なら null
  presentationDelayMs: number | null;
  // catalog から解決した目標遅延 (ms)。エンコーダーに入った時刻から表示するまでの
  // 総遅延であり、無い、または使えないときは null。実際の総遅延は、上限に収まらない分
  // (targetLatencyLimitedMs) を切り下げた値になる
  targetLatencyMs: number | null;
  // 総遅延の目標のうち、表示の遅れの上限に収まらず切り下げた分 (ms)。基準の遅れ
  // (復号の出力までの遅れ) は目標に含まれるため、二重に数えない
  targetLatencyLimitedMs: number;
  // AudioContext.getOutputTimestamp() を使えず currentTime で代用しているか
  audioClockFallback: boolean;
  // 遅延の内訳。トラックごとの基準の遅れ・jitter buffer の遅延・同期の制御が足した分・
  // 表示の遅れと、2 つのトラックで基準を共有できているか (遅延の解析に使う)
  delays: PlayoutDelayBreakdown;
}

// 受信側メディア統計
export interface MediaReceiverStats {
  audio: AudioReceiverStats | null;
  video: VideoReceiverStats | null;
  // 音声と映像の同期の推定値。片方しか購読していない、またはどちらかが壁時計の
  // TIMESTAMP を使えないときは null
  avSync: AvSyncStats | null;
}

// 音声 Object の送り方 (draft-ietf-moq-transport-23 §11: Data Streams and Datagrams)
//
// - "datagram": Datagram で送る (既定)。再送の有無は下位の transport に依存し、QUIC 上の
//   WebTransport では再送されず (RFC 9221)、経路の欠落がそのまま音の欠落になる。
//   HTTP/2 上の WebTransport (draft-ietf-webtrans-http2) では datagram も再送され、順序も
//   保たれる (§6.2)。サイズが上限を超えた Object は明示なく drop される (§11.2)。
//   実測で使った 64 kbps / 20 ms では上限に達しないが、高ビットレートや大きな properties では
//   落ち得る (サイズ上限の事前検査は未実装)。
//   reliability が "reliable-only" のセッションでは datagram が reliable and ordered に
//   なり「再送されない経路で送る」という意味が変わるため、音声を指定している場合は
//   指定を黙って戻さず `createMediaPublisher` の start がエラーになる (呼び出し側に明示
//   させる)。`audio` を指定して MediaStream に音声トラックが無い場合は start が接続前に
//   エラーになる。
//   reliability が undefined の場合は、ブラウザが WebTransport.reliability を公開していない
//   場合であり、datagram を送れるものとして扱う。送信の完了を
//   待つ戻り値が無いため、送信のキューの計器 (`AudioStats.catchUp.sendQueueMs` /
//   `sendQueueFrames`) は 0 のままになる
//   既定の冗長度は 1 であり、損失に備えるには `redundancy` を 2 以上にする
// - "subgroup": Subgroup の Data Stream で送る。FIN で閉じる限り再送され、欠落しない
//   (§11.3.2。RESET された場合は欠落し得る)。reliable-only のセッションで配信する場合や、
//   再送を優先する場合に明示する
// LOCMAF の配信 (MediaPublisherOptions.packaging が "locmaf") では、この設定に
// かかわらず音声を Subgroup で送る。datagram を指定した場合は Subgroup に切り替え、
// 配信ごとに 1 回だけ警告を出す
export type AudioDelivery = "subgroup" | "datagram";

// オーディオ配信オプション
export interface AudioPublishOptions {
  trackName?: string;
  codec: AudioCodecType;
  bitrate: number;
  // 音声の取り出し経路へ要求するサンプルレート。省略時は 48000。
  // Catalog の samplerate と AudioEncoder の sampleRate には、経路が実際に流す値を使う
  // (マイクの形式はデバイスが決めるため、要求と違う値になることがある)
  sampleRate?: number;
  // 音声の取り出し経路へ要求するチャンネル数。省略時は 2。使い道は sampleRate と同じ
  channels?: number;
  // 音声 Object の送り方 (既定は "datagram")。LOCMAF の配信では Subgroup 固定
  delivery?: AudioDelivery;
  // 音声 Object を 1 つにつき何回送るか (1〜3 の整数。既定は 1)。
  //
  // datagram は再送されない (RFC 9221) ため、n 回送ると全ての copy が落ちる確率が損失率の
  // n 乗になる。実測 (実リレー、経路の損失を注入、30〜40 秒) では、鳴った割合は
  //
  // | 損失 | 1 回   | 2 回   | 3 回   |
  // | ---- | ------ | ------ | ------ |
  // | 5 %  | 94.5 % | 99.4 % | -      |
  // | 10 % | 89.3 % | 96.9 % | -      |
  // | 20 % | 77.6 % | 96.3 % | 99.4 % |
  //
  // である。損失の無い経路では品質が変わらない (欠落 0、飛ばし 0)。代わりに音声の帯域と
  // datagram の数が n 倍になる。4 以上は帯域を無駄にするため start() がエラーにする
  //
  // delivery が "subgroup" のときは Data Stream が FIN で閉じる限り再送されるため、2 以上を
  // 指定できない (RESET された場合は欠落し得る)
  // (冗長化は datagram の送信経路でしか実装しておらず、黙って無視せず start() がエラーにする)
  redundancy?: number;
}

// ビデオ配信オプション
export interface VideoPublishOptions {
  trackName?: string;
  codec: VideoCodecType;
  bitrate: number;
  framerate?: number;
  // キーフレームを送る間隔 (秒)。0 より大きい有限数を指定する。
  // 既定は 2 秒。フレーム数ではなく時間で指定するため、framerate を変えても実際の
  // 間隔は変わらない。0 / 負値 / NaN / ±Infinity は createMediaPublisher() が reject する。
  keyframeInterval?: number;
  width?: number;
  height?: number;
}

// オーディオ購読オプション
// codec を省略した場合は Catalog から自動取得
export interface AudioSubscribeOptions {
  /** 音声の待ち時間の下限 (0〜100 ms、既定 50 ms)。出力装置の遅延を保証する値ではない。 */
  minDelayMs?: number;
  trackName?: string;
  codec?: AudioCodecType;
  /**
   * 直接出力する AudioNode。省略時は mediaStream に音声トラックを含める。
   * 指定時は音声トラックを生成せず、このノードだけへ出力する。
   * context は閉じておらず、destination.context と一致する必要がある。
   * Context と出力ノードは利用者が所有し、stop() / close() では解放しない。
   */
  output?: { context: AudioContext; destination: AudioNode };
}

// ビデオ購読オプション
// codec を省略した場合は Catalog から自動取得
export interface VideoSubscribeOptions {
  /**
   * 映像の直接出力。指定時は mediaStream に映像トラックを含めない。
   * present は VideoFrame の所有権を受け取り、成功・失敗にかかわらず閉じる。
   * 省略時はブラウザーの対応機能を使って映像トラックを生成する。
   */
  output?: VideoPlayoutOutput;
  /**
   * 捨てたフレームの記録先 (計器)。省略してもライブラリの累積値は更新する
   *
   * 高レベル購読は表示待ちのあふれ (`recordQueueDrop`) と提示しなかったフレーム
   * (`recordLateDrop`) をこの記録先へ渡す。同時にライブラリ自身も数え、
   * `getStats().video.playoutTiming` から累積値を読める。記録先は購読の作成時に固定する。
   *
   * 記録先のメソッドは throw しないこと。throw してもフレームは閉じ、表示は続くが、
   * ライブラリの累積値は記録先の呼び出しより先に数える。
   */
  timing?: VideoPlayoutTiming;
  /**
   * 音声の出力位置で映像の選択を補正する。既定は false。
   * 音声と映像の両方を直接出力し、下流で追加の待ちがない場合に指定する。
   */
  syncToAudioOutput?: boolean;
  /**
   * relay にある現行 Group の先頭から映像を補完し、購読開始後の映像から表示する。
   * 既定は false。キャッシュが足りないときはライブのキーフレームを待つ。
   * catalog の取得はこの設定にかかわらず SUBSCRIBE の fill fetch で行う。
   */
  initialFill?: boolean;
  trackName?: string;
  codec?: VideoCodecType;
}

// MediaPublisher オプション
export interface MediaPublisherOptions {
  namespace: string[];
  /**
   * メディア Object の packaging (省略時は `"loc"`)
   *
   * `"loc"` は従来の LOC 配信で、MSF catalog に LOC の Object を載せる。
   * `"locmaf"` は LOCMAF 配信で、CMSF catalog に CMAF Header を inline で載せ、
   * メディア Object を LOCMAF Object にする。LOCMAF で配信できる codec は映像が VP9 / AV1 / H.265、
   * 音声が Opus / AAC-LC のみであり、対応外の codec は接続前に拒否する。H.265 は
   * WebCodecs の最初のキーフレームの description (hvcC) を待ってから catalog を送る。
   * LOCMAF の音声は配送設定にかかわらず Subgroup で送り、`delivery: "datagram"` を
   * 指定した場合は配信ごとに 1 回だけ警告を出す。
   * 根拠の仕様はドラフトであり将来変更される可能性がある
   * (draft-einarsson-moq-locmaf-02 §5 / §6、draft-ietf-moq-cmsf-02 §3.1)。
   */
  packaging?: MediaPublisherPackaging;
  // namespace discovery への告知 (PUBLISH_NAMESPACE)
  // draft-ietf-moq-transport-23 §4.1 (Publishing Namespaces):
  // true のとき、catalog と媒体トラックの PUBLISH の後に PUBLISH_NAMESPACE を送り、
  // start() の解決までに REQUEST_OK を待つ。既定は false (opt-in)。
  // relay が PUBLISH_NAMESPACE を拒否する場合に既存の呼び出しへ影響しないよう、
  // 既存の呼び出しの挙動を変えない opt-in である。
  // namespace が空配列の場合は start() を入口で拒否する (§2.4.2 の prefix 一致では
  // 0 フィールドの prefix が全 namespace に一致するため)
  // 根拠の仕様はドラフトであり将来変更される可能性がある
  announceNamespace?: boolean;
  // 受信 SUBSCRIBE_TRACKS の受理可否
  // draft-ietf-moq-transport-23 §3.6 (Subscribing to Tracks by Prefix):
  // publisher は namespace 購読を認可しなければならない (MUST)。
  // 省略時は announceNamespace と同じ値。false のときは受信した
  // SUBSCRIBE_TRACKS を DOES_NOT_EXIST で拒否する。
  // 根拠の仕様はドラフトであり将来変更される可能性がある
  acceptSubscribeTracks?: boolean;
  // 受信 SUBSCRIBE_TRACKS の個別判定
  // 指定した場合は acceptSubscribeTracks より優先する。省略時は
  // acceptSubscribeTracks と announceNamespace の namespace で判定する。
  authorizeSubscribeTracks?: import("../session/publicTypes").SubscribeTracksHandler;
  audio?: AudioPublishOptions;
  video?: VideoPublishOptions;
  // 音声が live から遅れたときの追いつき方 (src/audioPublishCatchUp.ts)。
  // draft-ietf-moq-loc-05 §4.1: 音声は 1 chunk = 1 Object = 1 Group であり、映像のような
  // 抑制が無いため、符号化が実時間に追いつかなくなるとキューに溜まった分だけ遅れが
  // 固定される。既定の "drop" は、遅れが健全時の値から一定を超えたら読んだフレームを
  // 符号化せずに捨てて live へ追いつく (数フレームの穴は受信側の concealment が埋める)。
  // "keep" は捨てずに順に送る (音楽や効果音のように、間引くと内容が壊れる用途)。
  // 省略した場合は "drop"
  audioCatchUp?: import("../audioPublishCatchUp").AudioPublishCatchUpPolicy;
  // 符号化から表示までの wallclock の差 (ms)
  // draft-ietf-moq-msf-02 §5.2.9 (targetLatency)
  // 指定すると catalog の音声と映像の両方の track に同じ値を載せる。同じ render group と
  // alternate group の track は同一の値でなければならない (§5.2.9 の MUST) ため、値は
  // publisher で 1 つだけ持ち、全 track に同じ値を載せる。
  // 指定しないときは catalog に載せない。宣言が無く isLive が true のときは購読側が
  // 表示の遅れを選んでよい (§5.2.9 の MAY) ため、載せないことが購読側のフォールバックになる。
  // 有限数であることは publisher が検証する。それ以外の範囲は呼び出し側の責任になる。
  // この節番号は draft 由来であり将来の draft 改版で変わる可能性がある。
  targetLatency?: number;
  // 同時レンダリンググループ
  // draft-ietf-moq-msf-02 §5.2.12 (renderGroup)
  // 指定すると catalog の音声と映像の両方の track に同じ値を載せる。同じ group の track は
  // 同時に描画する SHOULD (§5.2.12) を表明する。
  // 有限数であることと整数であることは publisher が検証する。それ以外の範囲は呼び出し側の
  // 責任になる。
  // この節番号は draft 由来であり将来の draft 改版で変わる可能性がある。
  renderGroup?: number;
  // 代替トラックのグループ
  // draft-ietf-moq-msf-02 §5.2.13 (altGroup)
  // 同じ内容を異なる品質で配信する track をまとめる。alternate group 内の track は
  // メディア時刻の系列を一致させる MUST。複数バリアントを配信するときは、あわせて
  // keyframeSpacing と initialGroupId を指定する (§4.3)。
  altGroup?: number;
  // キーフレーム間隔あたりの Object 数
  // draft-ietf-moq-msf-02 §5.2.46 (keyframeSpacing)
  // 指定すると catalog に載せる。値が実際の 1 Group あたりの Object 数と一致している
  // ことは呼び出し側の責任になる (現行の encoder はキーフレームを経過時間で要求するため、
  // ライブラリは値を自動計算しない)。
  keyframeSpacing?: number;
  // 開始 Group ID
  // draft-ietf-moq-msf-02 §4.3 / §6.1
  // alternate group 内で開始 Group ID を一致させるために、呼び出し側が共通の値を指定する。
  // 省略した場合は壁時計由来の値を単調ガード付きで割り当てる。
  initialGroupId?: bigint;
  // 直前の配信との Group ID の差
  // draft-ietf-moq-msf-02 §6.1 / draft-ietf-moq-transport-23 §10.9
  // 指定すると、音声と映像の最初の Object に PRIOR_GROUP_ID_GAP を載せる。
  // 同じ publisher インスタンスの stop() → start() は Group ID を引き継ぎ、最初の Object が
  // 前回の Group + 1 になるため gap は 0 であり、載せる必要はない。別インスタンスで再開する
  // 場合に、前回の最大 Group ID を知っている呼び出し側が指定する。
  // catalog は publisher が前回送った Group ID を保持して自動計算する (catalogCompression の
  // 有無によらず、差が 1 以上あるときだけ載せる)。
  priorGroupIdGap?: bigint;
  /**
   * catalog の payload の圧縮 (draft-02 §12.1)
   *
   * `"gzip"` を指定すると `encodeCatalog` の出力を GZIP で圧縮し、Object property に
   * MSF_COMPRESSION (0x78, 値 1) を載せる。省略時は無圧縮。
   */
  catalogCompression?: "none" | "gzip";
  useWorker?: boolean;
  serverCertificateHashes?: ArrayBuffer[];
  // SETUP Option (Option Type 0x03) として送出する Authorization Token
  // draft-ietf-moq-transport-23 Section 9.1.4 (AUTHORIZATION TOKEN Setup Option)
  // SETUP では Alias Type DELETE (0x0) / USE_ALIAS (0x2) は仕様上禁止 (Section 9.1.4)
  // draft-ietf-moq-msf-02 §11.5.3: track に紐づくトークンは PUBLISH へも MUST 付与する。
  // 省略した場合、MOQT URI の msf fragment の `cat` を SETUP に載せ、同じトークンを
  // catalog / 音声 / 映像の PUBLISH にも付与する。
  authorizationToken?: import("../message").AuthorizationToken;
  // Pending Subgroup Stream の buffer 設定 (低レベル API の ConnectOptions.pendingSubgroup)
  // draft-ietf-moq-transport-23 §11.3.1
  // 未指定 field は DEFAULT_PENDING_SUBGROUP_BUFFER_OPTIONS で補完される
  pendingSubgroup?: Partial<import("../pendingSubgroupBuffer").PendingSubgroupBufferOptions>;
}

// MediaPublisher コールバック
export interface MediaPublisherCallbacks {
  onStateChange?: (state: MediaPublisherState) => void;
  /**
   * catalog を組み立てたときに呼ばれる
   *
   * LOC の配信では MSF の Catalog、LOCMAF の配信では CMSF の CmsfCatalog を渡す。
   * `start()` のたびに 1 回呼ばれ、`getCatalog()` が返す値と同じ instance である。
   * catalog の送り直し (PAUSED 1→0 や定期送信) では新しい catalog を組み立てないため
   * 呼ばれない。このコールバックが例外を投げた場合は `start()` が失敗する。
   */
  onCatalog?: (catalog: MediaPublisherCatalog) => void;
  /**
   * GOAWAY を受信したときに呼ばれる (新しい Session URI が 0 バイトなら空文字列)
   *
   * draft-ietf-moq-transport-23 §9.2 (根拠の仕様はドラフトであり将来変更される
   * 可能性がある):
   * "The client MUST use this URI for the new session if provided. If the URI
   *  is zero bytes long, the current URI is reused instead."
   * Session の制御ストリーム由来と、PUBLISH / PUBLISH_NAMESPACE のリクエスト
   * ストリーム由来の両方で呼ばれ得る。直前と同じ URI の連続通知は抑止する。
   * ライブラリは自動で再接続しないため、アプリがこの URI を使って新しい Session を張る。
   * 新しい Session URI が 0 バイトのときは空文字列が渡る。この場合、現在の URI を
   * 再利用する (§9.2)。空文字列を接続先に指定することはできない。
   * 制御ストリームの GOAWAY はセッションを即座には閉じない。確立済みのセッションでは、
   * 購読の終了またはピアのクローズに伴って onClose が続くことがある。start() の実行中に
   * GOAWAY が届いた場合、start の結果と onClose は保証されない。リクエストストリームの
   * GOAWAY はそのリクエストだけが影響を受け (移行はアプリが行う)、セッションと
   * onClose は変わらない。
   */
  onGoaway?: (newSessionUri: string) => void;
  /**
   * UTF-8 文字列に変換できない受信 SUBSCRIBE_TRACKS の通知
   *
   * draft-ietf-moq-transport-23 §2.4.1 / §3.6: Track Namespace はバイト列の組であり、
   * UTF-8 である必要はない。文字列の認可 API では扱えない要求を拒否する前に、
   * Request ID、元の prefix の各フィールド、受信した Message Parameters を渡す。
   * 通知は受理判定ではない。Promise の完了は待たず、同期例外や Promise の reject は
   * 受信処理へ伝播させない。対象は初回の SUBSCRIBE_TRACKS のみで、REQUEST_UPDATE は
   * 通知しない。省略時も要求は DOES_NOT_EXIST で拒否する。
   * 先頭が `.` 単体または `.session` の予約名前空間は通知せず拒否する。
   * 通知後は DOES_NOT_EXIST の REQUEST_ERROR を返して応答ストリームを FIN し、
   * セッションは閉じない。
   */
  onUnsupportedSubscribeTracks?: import("../session/publicTypes").UnsupportedSubscribeTracksHandler;
  onError?: (error: Error) => void;
  onClose?: () => void;
}

// MediaSubscriber オプション
export interface MediaSubscriberOptions {
  // 購読する Track Namespace のフィールド列。
  // draft-ietf-moq-msf-02 §5.2.2 のとおり、catalog の track が namespace を宣言しない
  // 場合は catalog track の namespace を継承する。catalog の namespace フィールドは
  // 文字列であり、MOQT の Track Namespace のフィールド列との対応は仕様で定まっていない
  // (フィールド列の文字列表現は draft-ietf-moq-transport-23 §8.8 と msf-02 §11.1.2 が
  // "-" 区切りと "." + 16 進で定めるが、catalog の namespace フィールドがこの表現を
  // 使うとは定めていない)。本実装は、このフィールド列を "/" で連結した文字列を
  // catalog track の namespace として扱う (実装固有の規約。namespace が空配列のときは
  // 継承を解決しない)
  namespace: string[];
  /**
   * catalog の変数置換に使う値 (draft-02 §5.4 / §11.5.2)
   *
   * 指定すると、受信した catalog の `%name%` をこの値で置換してから適用する。
   * fragment から作る場合は `catalogVariablesFromFragment` を使う。同関数は予約名
   * (`wallclock-range` / `mediatime-range` / `location-range` / `cat` / `connection`) も含めて
   * fragment のすべての parameter を変数として返し、`cat` の値は認可情報 (`authInfo`) の
   * `%cat%` や、それ以外の置換対象からも参照できる。fragment が msf でない場合や
   * parameter がない場合、同関数は空 map を返すため、MSF catalog にそのまま渡すと変数参照は
   * 空文字になる。置換を行わない場合はこのオプション自体を省略する。仕様の節番号と要件は
   * 将来の版で変わり得る。
   */
  catalogVariables?: Readonly<Record<string, string>>;
  audio?: AudioSubscribeOptions;
  video?: VideoSubscribeOptions;
  /**
   * SUBSCRIBE_TRACKS から同じ Track の再配信を受け、購読と再生を継続する。
   * 既定は false。relay が SUBSCRIBE_TRACKS から再配信を通知する構成で使う。
   */
  resumeOnRepublish?: boolean;
  useWorker?: boolean;
  serverCertificateHashes?: ArrayBuffer[];
  // SETUP Option (Option Type 0x03) として送出する Authorization Token
  // draft-ietf-moq-transport-23 Section 9.1.4 (AUTHORIZATION TOKEN Setup Option)
  // SETUP では Alias Type DELETE (0x0) / USE_ALIAS (0x2) は仕様上禁止 (Section 9.1.4)
  // draft-ietf-moq-msf-02 §11.5.3: track に紐づくトークンは SUBSCRIBE / FETCH へも
  // MUST 付与する。省略した場合、MOQT URI の msf fragment の `cat` を SETUP に載せ、
  // catalog の SUBSCRIBE と authInfo を持つ track の SUBSCRIBE にも付与する
  // (catalog の fill fetch stream は購読の認可を継承する)。
  // getAuthorizationToken を指定した場合はそちらが優先される。
  authorizationToken?: import("../message").AuthorizationToken;
  // draft-ietf-moq-msf-02 §11.5.2: トークン取得は仕様の対象外のためコールバックで注入する。
  // §5.2.42 authInfo を持つ track の subscribe 時に呼ばれ、AUTHORIZATION_TOKEN を返す。
  // authInfo があるのにトークンを返せない（undefined）場合、subscribe はエラーになる（§11.5.4）。
  // 未指定の場合は authorizationToken (SETUP に載せたトークン) を既定のトークンとして使う。
  getAuthorizationToken?: (
    authInfo: import("../msf").AuthInfo,
  ) =>
    | import("../message").AuthorizationToken
    | undefined
    | Promise<import("../message").AuthorizationToken | undefined>;
  // Pending Subgroup Stream の buffer 設定 (低レベル API の ConnectOptions.pendingSubgroup)
  // draft-ietf-moq-transport-23 §11.3.1
  // 未指定 field は DEFAULT_PENDING_SUBGROUP_BUFFER_OPTIONS で補完される
  pendingSubgroup?: Partial<import("../pendingSubgroupBuffer").PendingSubgroupBufferOptions>;
  // 初期 configure (SUBSCRIBE_OK の Track Property の VIDEO_CONFIG / AUDIO_CONFIG。
  // draft-ietf-moq-loc-05 Table 1) の完了まで保留する Object の上限
  // (件数 / payload と properties の長さの合計)。0 以下で上限なし
  // 未指定 field は DEFAULT_PENDING_OBJECT_QUEUE_OPTIONS で補完される
  // 音声と映像は別々のキューを持ち、上限もキューごとに判定する。上限を超えた Object は
  // 保持せず破棄し、超過は onError でキューごとに購読期間あたり 1 回だけ通知する
  // (音声と映像が同時に溢れれば 1 購読期間に最大 2 回。破棄した Object は受信統計に
  // 数えない)
  pendingObjectQueue?: Partial<import("../createMediaSubscriber").PendingObjectQueueOptions>;
  // 受信した Object を復号へ渡すまでの追加遅延 (ms)。既定 0
  // 2 秒以上の遅延も指定できる。上限は MAX_PRE_DECODE_DELAY_MS
  // 実際の表示遅延は、この値に経路・復号・jitter buffer の遅れが加わる。
  // catalog の targetLatency は総遅延の目標であり、この遅延は基準の遅れとして目標から
  // 差し引かれる。この遅延が目標を超える分だけ、実際の表示遅延が目標を超える。受信バッファの上限
  // (ConnectOptions.dataStreamMaxBufferBytes) とは無関係であり、その値は変えない
  preDecodeDelayMs?: number;
  // SUBSCRIBE に載せる RENDEZVOUS_TIMEOUT (ms、default: 未指定でパラメータを載せない)
  // draft-ietf-moq-transport-23 §9.19.6: publisher の出現を待つ上限。0 以上
  // Number.MAX_SAFE_INTEGER 以下の整数だけを受け付け、それ以外は生成時にエラーになる。
  // 0 は即時応答の要求であり、指定すれば 0 のパラメータを載せる。
  // SUBSCRIBE ごとの上限であるため、start() は catalog・音声・映像の最大 3 回分待つ。
  // relay は要求より短い時間で TIMEOUT を返し得る (MAY)。
  // relay が publisher の不在で DOES_NOT_EXIST / TIMEOUT を返した場合、start() は
  // RequestError で失敗し、code と retryInterval を読める。根拠の仕様はドラフトであり
  // 将来変更される可能性がある
  rendezvousTimeout?: number;
  /**
   * LOCMAF の ClearKey で保護された track に使う鍵のマップ
   *
   * KID (32 桁の 16 進数または UUID 表記) から 16 バイトの content key (32 桁の 16 進数)
   * へのマップである。CMSF catalog の contentProtections が ClearKey を示し、CMAF Header の
   * tenc.default_KID に対応する鍵が必要な track で使う。鍵の値はログや例外に含めない。
   */
  clearKeys?: import("../cenc/clearKey").ClearKeyMap;
}

// MediaSubscriber コールバック
export interface MediaSubscriberCallbacks {
  onStateChange?: (state: MediaSubscriberState) => void;
  /** カタログを受信するたびに呼ばれる (MSF catalog または CMSF catalog。更新時も呼ばれる) */
  onCatalog?: (catalog: MediaSubscriberCatalog) => void;
  /**
   * GOAWAY を受信したときに呼ばれる (新しい Session URI が 0 バイトなら空文字列)
   *
   * draft-ietf-moq-transport-23 §9.2 (根拠の仕様はドラフトであり将来変更される
   * 可能性がある):
   * "The client MUST use this URI for the new session if provided. If the URI
   *  is zero bytes long, the current URI is reused instead."
   * Session の制御ストリーム由来と、SUBSCRIBE / FETCH のリクエストストリーム由来の
   * 両方で呼ばれ得る。直前と同じ URI の連続通知は抑止する。ライブラリは自動で
   * 再接続しないため、アプリがこの URI を使って新しい Session を張る。
   * 新しい Session URI が 0 バイトのときは空文字列が渡る (現在の URI を再利用する)。
   * 制御ストリームの GOAWAY はセッションを即座には閉じない。確立済みのセッションでは、
   * 購読の終了またはピアのクローズに伴って onClose が続くことがある。start() の実行中に
   * GOAWAY が届いた場合、start の結果と onClose は保証されない。リクエストストリームの
   * GOAWAY はそのリクエストだけが影響を受け (移行はアプリが行う)、セッションと
   * onClose は変わらない。
   */
  onGoaway?: (newSessionUri: string) => void;
  onError?: (error: Error) => void;
  onClose?: () => void;
}

// MediaPublisher インターフェース
export interface MediaPublisher {
  readonly state: MediaPublisherState;
  /**
   * 現在の namespace 公開 (PUBLISH_NAMESPACE)
   *
   * `announceNamespace` を有効にして `start()` したときだけ値を持つ。
   * 次の場合は null である。
   * - `announceNamespace` を指定しない、または false
   * - `start()` の完了前 (実行中。告知の確立後も `start()` の解決までは null)
   * - `start()` が失敗した後
   * - `stop()` / `close()` の後、ピア起点の close の後
   *
   * 利用者が `done()` を呼んだ後は、撤回済みの ("closed" の) publication を返す。
   * 告知だけを先に終えたい場合に使う (draft-ietf-moq-transport-23 §4.1 は告知だけを
   * 終えることを許す)。その場合も配信は続く。確立後にピアが RESET_STREAM / FIN で
   * 終了した場合も null にせず "closed" を返す。
   */
  readonly namespacePublication: import("../session").NamespacePublication | null;
  /**
   * 配信を開始する
   *
   * "created" と "stopped" から呼べる。"stopped" は停止 (`stop()`) で解放した資源を
   * 作り直して再接続する再開であり、"created" と同じく `start()` を受け付ける
   * (状態遷移と停止 / 再開の契約は docs/HIGH_LEVEL_API.md の MediaPublisher を参照)。
   * 失敗した場合は確保済みを解放し、state は変えずに再試行できる。
   * `close()` のあとは終端であり `cannot start in state` で拒否される。
   * 実行中にピア起点の close または利用者の `close()` が重なった場合は "closed" を
   * 優先するため `start()` は失敗する (`onError` と `onClose` が続けて呼ばれ得る)。
   * 解放が先行した場合はそれ以上リソースを作らず、接続で受け取った session も閉じる。
   * 解放 (`close()` とピア起点の close / `stop()` の解放) が進行している間は
   * `cannot start while closing` で拒否する (解放の進行中は一律に開始しない。進行中の
   * 解放が `start()` の完了後に終端へ進むと、開始した資源を解放する経路が残らないため)。
   * `audio` / `video` を指定して対応するトラックが `MediaStream` に無い場合は、接続前に
   * 拒否する (catalog に宣言だけを残さない)。指定したトラックは開始時に保持し、その後の
   * `removeTrack` / `addTrack` は配信に反映しない。
   * `packaging: "locmaf"` では、接続前に codec を検証して映像は VP9 / AV1 / H.265、音声は
   * Opus / AAC-LC だけを受理する。LOCMAF の音声は配送設定にかかわらず Subgroup で送る。
   * 入口の拒否は `onError` を通知しない。
   * 並行呼び出しは未対応であり直列に呼ぶこと。
   */
  start(stream: MediaStream): Promise<void>;
  /**
   * 配信を一時停止する
   *
   * `"publishing"` からのみ呼べる。エンコードを止めるだけでなく、開いている Subgroup
   * ストリームを閉じる (draft-ietf-moq-transport-23 §11.3.2)。止めた時点で「その Subgroup に
   * 続く Object は無い」ため FIN の MUST を満たせる。閉じないと、次の Object を待つ購読側が
   * `DATA_STREAM_TIMEOUT` (0x12) でセッションを閉じうる。詳細は docs/HIGH_LEVEL_API.md を参照。
   */
  pause(): void;
  /**
   * 配信を再開する
   *
   * `"paused"` からのみ呼べる。一度閉じた Group へは送れないため、次に encode する
   * フレームをキーフレームにして新しい Group から送り直す (`startNewGroup()` と同じ効果)。
   * 詳細は docs/HIGH_LEVEL_API.md を参照。
   */
  resume(): void;
  /**
   * 配信を停止する
   *
   * "publishing" と "paused" からのみ呼べる。それ以外 ("stopped" での再 stop を含む) は
   * `cannot stop in state` で throw し、解放もしない。
   * `close()` と同じ解放を行い、state は再 start 可能な "stopped" になる ("stopped" は
   * 終端ではなく、`start()` で再開できる)。session は閉じて再 start 時に再接続する。
   * ピア起点の close と違い `onClose` は通知せず、state が "closed" を経由することもない
   * (解放で閉じる session の close 通知は現在の世代ではないため、世代不一致で捨てる)。
   * 解放の開始後 (解放中および解放の完了後) に届く旧世代の session のセッション全体の
   * エラーも `onError` に届かない。
   * ピア起点の close の解放が進行中なら進行中の解放を共有して完了を待ち、解放のあとに
   * "stopped" にする (あとから解放を終えたピア起点の経路は state も `onClose` も動かさない)。
   * 解放が失敗した場合は state を変えず元のエラーを throw する (詳細は `close()` を参照)。
   * `close()` が解放と終端遷移を進めている間は `cannot stop while closing` で拒否する。
   */
  stop(): Promise<void>;
  /**
   * 次の encode するフレームで新しい Group を始める (キーフレームにする)
   *
   * MOQT にはキーフレームの要求というメッセージは無い。NEW_GROUP_REQUEST を受けた
   * publisher が新しい Group を始めるための操作であり、映像では次のフレームが新しい
   * Group の先頭 (キーフレーム) になる (draft-ietf-moq-transport-23 §9.19.19)。
   */
  startNewGroup(): void;
  /**
   * リソースを解放する (終端)
   *
   * `stop()` と同じ解放を行い、以後 start 不可の終端 ("closed") とする。
   * 解放のあとに "closed" にして `onClose` を通知する。"closed" での再 close は早期
   * return するため `onClose` は 1 回だけ通知される。
   * 解放が失敗した場合は state を変えず `onClose` も呼ばず、元のエラーを throw する
   * (破棄の前に参照を切り離しているため、失敗した段階はやり直されず、呼び直しが進める
   * のは失敗した段階より後の解放である)。
   * ピア起点の close の通知も同じく解放してから "closed" と `onClose` を通知する (解放せずに
   * 終端にすると `close()` の早期 return で解放経路が消える)。解放の開始後 (解放中および
   * 解放の完了後) に届く、その時点で旧世代になった session の close 通知では state も
   * `onClose` も変わらない。同じく旧世代の session から届くセッション全体のエラーも
   * `onError` に届かない。
   * 進行中の解放 (`stop()` またはピア起点の close が始めた解放) は共有して完了を待つため、
   * その成否がこの `close()` の結果になる (解放が失敗した場合は state を変えず同じエラーを
   * throw し、呼び直しが残りの解放を進める)。解放を共有する通知が重なっても終端の遷移と
   * `onClose` は 1 回だけであり、同時に呼ばれた `close()` も同じ解放と終端遷移を共有する。
   * `close()` が解放と終端遷移を進めている間は `start()` と `stop()` を
   * `cannot start while closing` / `cannot stop while closing` で拒否する。
   */
  close(): Promise<void>;
  getStats(): MediaStats;
  /**
   * 配信中に生成した catalog を取得する
   *
   * LOC の配信では MSF の Catalog、LOCMAF の配信では CMSF の CmsfCatalog を返す。
   * まだ catalog を生成していない場合は null を返す。
   */
  getCatalog(): MediaPublisherCatalog | null;
}

// MediaSubscriber インターフェース
export interface MediaSubscriber {
  readonly state: MediaSubscriberState;
  readonly mediaStream: MediaStream | null;
  /** 受信した最新の catalog (MSF catalog または CMSF catalog) */
  readonly catalog: MediaSubscriberCatalog | null;
  /**
   * 購読を開始する
   *
   * "created" と "stopped" から呼べる。"stopped" からは停止で解放した資源を
   * 作り直して再接続するため、`mediaStream` と `catalog` は再 start 後の新しい値を
   * 読むこと。開始を取り消すには close() を使う (状態遷移と停止 / 再開の契約は
   * docs/HIGH_LEVEL_API.md の MediaSubscriber を参照)。
   * "subscribing" (開始の途中) の stop() は拒否される。解放 (close() とピア起点の close /
   * stop() の解放) が進行している間は cannot start while closing で拒否し、入口の拒否は
   * onError を通知しない (進行中の解放が start の完了後に終端へ進むと、開始した資源を
   * 解放する経路が残らないため)。
   * 失敗した場合は確保済みを解放して遷移前の state に戻るため再試行できる。解放が
   * 先行した場合はそれ以上購読も通知もリソース作成も行わず、接続で受け取った session も
   * 閉じる。ピア起点の close または利用者の close() が実行中に重なった場合は "closed" を
   * 優先するため start は失敗し、onError と onClose が続けて呼ばれ得る。巻き戻しの
   * onStateChange が throw しても onError の通知と元のエラーは失われない。
   * 並行呼び出しは未対応であり直列に呼ぶこと。
   */
  start(): Promise<void>;
  /**
   * 購読を停止する
   *
   * "active" からのみ呼べる。それ以外 ("stopped" での再 stop を含む) は
   * cannot stop in state で throw し、解放もしない。"subscribing" (開始の途中) も
   * 拒否される (開始を取り消すには close() を使う)。
   * close と同じ解放を行い、state は再 start 可能な "stopped" になる。
   * `mediaStream` と `catalog` は解放で無効になる。解放が失敗した場合は
   * state を変えず onClose も呼ばず、元のエラーを throw する (失敗した段階は
   * やり直されず、呼び直しが進めるのは残りの段階と終端遷移である)。ピア起点の
   * close と違い onClose は通知しない。解放の開始後 (解放中および解放の完了後) に届く
   * 旧世代の session のセッション全体のエラーも onError に届かない。ピア起点の close の
   * 解放中に呼ばれた場合は進行中の解放を共有して完了を待ち、この stop が state を
   * "stopped" にする
   * (あとから解放を終えたピア起点の経路は state も onClose も動かさない)。
   * close() が解放と終端遷移を進めている間は cannot stop while closing で拒否する。
   * 停止の要求後は新しい音声 Object を受け付けず、復号前の遅延の段に保持していた音声は
   * flush して復号へ流す。予約済みの音が鳴り終わるまで待ってから `AudioContext` を
   * 閉じる (最大 300 ms。`MediaPlayoutDrainOptions.maxWaitMs` の既定)。
   * 待って鳴らせた量と切った量は
   * `getStats().audio.playoutTiming.lastDrain` で読める。
   */
  stop(): Promise<void>;
  /**
   * REQUEST_UPDATE で NEW_GROUP_REQUEST を送り、新しい Group の開始を要求する
   *
   * MOQT にはキーフレームの要求というメッセージは無い (draft-ietf-moq-transport-23
   * §9.19.19)。映像では新しい Group の先頭がキーフレームになる。
   */
  requestNewGroup(): Promise<void>;
  /**
   * リソースを解放する (終端)
   *
   * stop と同じ解放を行い、解放に成功した場合は以後 start 不可の終端 ("closed") とする。
   * 呼ぶと解放の完了を待たずに閉じたものとして扱い、解放の await 中に届いた Object は
   * 統計に数えず復号にも渡さない。解放が失敗した場合は "active" なら stop() を経由して
   * start() で作り直す (詳細は docs/HIGH_LEVEL_API.md の MediaSubscriber を参照)。
   * "closed" での再 close は何もしない。解放が失敗した場合は state を変えず
   * onClose も呼ばず、元のエラーを throw する (失敗した段階はやり直されず、
   * 呼び直しが進めるのは残りの段階と終端遷移である)。解放の開始後 (解放中および解放の
   * 完了後) に届く、その時点で旧世代になった session の close 通知では state も onClose も
   * 変わらず、旧世代の session から届くセッション全体のエラーも onError に届かない。
   * 進行中の解放 (stop() またはピア起点の close が始めた解放) があればそれを共有して
   * 完了を待つため、その成否が
   * この close() にも伝わる (解放が失敗すれば終端へ進まず同じエラーを throw する)。
   * ピア起点の close の解放中に呼ばれた場合も onClose は 1 回だけ通知される。
   * await せずに close を重ねて呼んだ場合も解放は 1 回で、onStateChange の "closed" と
   * onClose は 1 回だけ通知される (終端の遷移は冪等)。close() が解放と終端遷移を
   * 進めている間は start() と stop() を cannot start while closing /
   * cannot stop while closing で拒否する。
   */
  close(): Promise<void>;
  getStats(): MediaReceiverStats;
}

// エンコード済みチャンクデータ
export interface EncodedChunkData {
  data: Uint8Array;
  type: "key" | "delta";
  timestamp: number;
  duration: number | null;
  description?: Uint8Array;
}

// エンコーダーコールバック
export interface VideoEncoderWrapperCallbacks {
  output: (chunk: EncodedChunkData) => void;
  error: (error: Error) => void;
}

// デコード済みフレームデータ
export interface DecodedFrameData {
  frame: VideoFrame;
}

// デコーダーコールバック
export interface VideoDecoderWrapperCallbacks {
  output: (data: DecodedFrameData) => void;
  error: (error: Error) => void;
}

// オーディオエンコード済みチャンクデータ
export interface AudioEncodedChunkData {
  data: Uint8Array;
  type: "key" | "delta";
  timestamp: number;
  duration: number | null;
  // AAC の AudioSpecificConfig など、デコーダーへ渡す設定 (opus では未設定)
  description?: Uint8Array;
}

// オーディオエンコーダーコールバック
export interface AudioEncoderWrapperCallbacks {
  output: (chunk: AudioEncodedChunkData) => void;
  error: (error: Error) => void;
}

// オーディオデコード済みデータ
//
// `data` は復号器が返した波形をそのまま持つ。`timestampMicroseconds` は入力した
// raw Opus / raw AAC-LC の媒体時刻 (LOC TIMESTAMP) であり、`data.timestamp` の
// 復号器の連続時計とは別に持つ。対象外の形式や時刻なしの入力では、復号器が付けた
// `data.timestamp` と同じ値になる。波形は複製しない (AudioData の所有者は呼び出し側)。
export interface DecodedAudioOutput {
  data: AudioData;
  timestampMicroseconds: number;
}

// オーディオデコーダーコールバック
export interface AudioDecoderWrapperCallbacks {
  output: (data: DecodedAudioOutput) => void;
  error: (error: Error) => void;
}
