/**
 * 音声の再生 (鳴らす時刻) の観測値
 *
 * 受信した音声の「鳴るはずの時刻 (再生予定時刻)」「届いた時刻」「実際に鳴り始める時刻」を
 * 記録し、予定に対する余裕 (間に合ったか) と、鳴らなかった量を出す。
 *
 * 音声の語尾が聞こえないとき、原因が「再生予定に間に合わなかったこと」なのか、それとも
 * 別の段 (受信・復号・音声出力) なのかを数値で切り分けるために使う。累積のカウンタだけでは
 * 「何ミリ秒分の音が鳴らなかったか」が分からないため、長さも数える。
 *
 * - 予定・到着・実際の開始の計器は `performance.now()` と同じ軸のミリ秒である。再生予定時刻は LOC の
 *   TIMESTAMP から `src/playout/timeline.ts` が決めた時刻であり、鳴り始める時刻は
 *   `AudioContext` の時計へ予約した時刻を `AudioClockBridge` で同じ軸へ換算した値である
 *   (出力時計で換算できた場合の AudioContext の予約時刻であり、下流の HTMLAudioElement や
 *   デバイスがさらに足す遅延は含まない)
 * - 停止台帳の予約区間はそのまま AudioContext の軸で持つ。独立して計器を使う場合の既定は performance 軸。
 * - 分布 (p50 / p95 / max) は直近の窓 (既定 10 秒) の値から求める
 * - 鳴らなかった量は購読の開始 (reset) からの累積である。理由ごとに数え、和は合計に一致する
 * - 鳴ったが無音だった区間 (穴)、バッファ境界の段差、予約の追い越しも累積で数える。
 *   実リレーの波形収録では、鳴らした音の境界にデジタル無音が入り、その両端がクリックに
 *   なっていた。鳴らなかった音の計器だけでは検出できなかったため、出力の穴として数える
 * - 時間軸の再生予定時刻を使わずに鳴らした音 (LOC TIMESTAMP が壁時計でない、jitter buffer
 *   が無効、トラックの基準が共有されていない) は、到着から一定の遅れで鳴らす計画に載せ、
 *   `arrivalPlannedFrames` に数える。時間軸が予定を決めていれば、その予定との差 (余裕と
 *   遅れ) は分布へ入れる
 * - ブラウザ API に依存しない。時刻は呼び出し側が引数で渡す
 */

import type { AudioPlayoutBasis } from "./audioPlayout";
import { TimedValues } from "./timedValues";
import { summarizeTimings, type TimingSummary } from "./timingSummary";

/** 分布を求める直近の窓 (ミリ秒)。映像の Playout Timing と同じ長さにする */
export const AUDIO_PLAYOUT_TIMING_WINDOW_MS = 10_000;

/** 残す直近の「鳴らさなかった音」の数 */
export const MAX_RECENT_AUDIO_MISSES = 30;
// 実出力時計や Worklet の返答が得られなくても、計器が再生時間に比例して増えないようにする。
const MAX_PENDING_RESERVATIONS = 2_048;

/**
 * バッファ境界の段差を異常とみなす振幅 (0 から 1)
 *
 * 実リレーの 440 Hz トーンの正常な 1 階差分は p99.9 で 0.0174 であり、その約 3 倍を
 * 異常とする (実リレーの波形計測の判定と同じ倍率)。自然な差分は音の種類で変わるため、
 * 値を絶対値で決めるのではなく、記録した最大値と併せて読む
 */
export const AUDIO_PLAYOUT_BOUNDARY_STEP_THRESHOLD = 0.05;

/**
 * 鳴らさなかった理由
 *
 * - `backlog`: 並べすぎて捨てた (再生が追いついていない)
 * - `staleMedia`: 順序が逆転した古い音を未確定の空きへ差し込めなかった
 * - `catchUp`: relay の cache から追いつく途中で鳴らさなかった (意図的なもの)
 * - `error`: 鳴らす準備 (詰め・補間・予約) の途中で失敗した
 * - `stopped`: 予約したまま再生を止めた (予約済みの音が切り捨てられた)
 *
 * 媒体順が正しい音は単なる鳴り遅れだけでは捨てない。
 */
export const AUDIO_MISS_REASONS = ["backlog", "staleMedia", "catchUp", "error", "stopped"] as const;

/** 鳴らさなかった理由 */
export type AudioMissReason = (typeof AUDIO_MISS_REASONS)[number];

/** 理由ごとの、鳴らさなかった音の数と長さの累積 */
export interface AudioMissTotal {
  readonly count: number;
  /** 鳴らさなかった音の長さの合計 (ミリ秒) */
  readonly ms: number;
}

/** 1 回、音を鳴らさなかったこと */
export interface AudioMissEvent {
  /** 鳴らさなかった時刻 (壁時計、Unix epoch ミリ秒) */
  readonly wallClockMs: number;
  readonly reason: AudioMissReason;
  /** 鳴らさなかった音の長さ (ミリ秒) */
  readonly durationMs: number;
  /** そのときの、予定に対する余裕 (ミリ秒)。予定が無ければ null */
  readonly slackMs: number | null;
}

/** 鳴らさなかった 1 件の記録 (時刻は `performance.now()` と同じ軸のミリ秒) */
export interface AudioPlayoutMiss {
  /** 鳴らさなかった時刻 */
  readonly atMs: number;
  readonly reason: AudioMissReason;
  /** 鳴らさなかった音の長さ (ミリ秒) */
  readonly durationMs: number;
  /** 再生予定時刻。予定が無ければ null */
  readonly targetMs: number | null;
  /** 到着した時刻。分からなければ null */
  readonly arrivalMs: number | null;
}

/**
 * 音声の再生を鳴らし切るときの設定 (`MediaPlayout.drainAudio` が受け取る)
 *
 * `MediaPlayoutDrainStats` の `lastDrain` がこのモジュールの計器に載るため、ここに置く。
 * コールバック (`isFlushSettled` / `remainingFlushedObjects`) は throw しないこと
 * (throw しても drain は失敗させず、待ち終えた / 残り 0 として扱う)。
 */
export interface MediaPlayoutDrainOptions {
  /**
   * drain を待つ上限 (ミリ秒)。既定は通常の停止の上限 (300 ms)
   *
   * 購読の終端では、呼び出し側が短い上限 (150 ms) を明示して渡す。
   */
  readonly maxWaitMs?: number;
  /**
   * 復号前の段から flush した Object の復号出力を待ち終えたか
   *
   * false の間は drain を終えない (予約が尽きていても復号の出力がまだ届いていない)。
   */
  readonly isFlushSettled?: () => boolean;
  /** flush した Object の件数 (計器に残す) */
  readonly flushedObjects?: number;
  /** flush したが、まだ復号の出力が届いていない Object の数を返す */
  readonly remainingFlushedObjects?: () => number;
}

/**
 * drain (停止時に予約済みの音を鳴らし切る待ち) の結果
 *
 * 停止の要求から `AudioContext` を閉じるまでに、予約済みの音をどれだけ鳴らせて、
 * どれだけを上限で切ったかを残す。`missedByReason.stopped` は「切った量」だけを持つため、
 * 待って鳴らせた量はこの値で読む。
 */
export interface MediaPlayoutDrainStats {
  /** drain 開始時の予約残 (ミリ秒)。差し込みは終了までに Worklet の受理が分かった分だけ含む。 */
  readonly pendingMsAtStart: number;
  /** drain で待つと決めた上限の時間 (ミリ秒) */
  readonly requestedMs: number;
  /** 実際に待った時間 (ミリ秒) */
  readonly waitedMs: number;
  /**
   * drain で鳴らすことになった合計 (ミリ秒)
   *
   * 「停止した時点で予約されていた残り + drain 中に増えた予約 - 切った量」である。
   * 停止時の予約残を含むため、drain の間に新しく鳴らし始めた長さだけではない
   */
  readonly playedMs: number;
  /** 上限で切った長さ (ミリ秒)。`missedByReason.stopped` の増分と一致する */
  readonly cutMs: number;
  /** 停止時に復号前の段から flush した Object の件数 */
  readonly flushedObjects: number;
  /**
   * flush したが、drain の終了までに復号の出力が届かなかった Object の件数
   *
   * 上限 (300 ms / 150 ms) で drain を打ち切ったときの残りと、復号器の作り直しで捨てられた
   * 分を含む。復号されていないため長さは分からず、`playedMs` / `cutMs` /
   * `missedByReason.stopped` のどれにも含まれない
   */
  readonly undecodedFlushedObjects: number;
}

/** 音声の再生の観測値 (表示とテスト用 API へ出す snapshot) */
export interface AudioPlayoutTimingSnapshot {
  /** 直近に鳴らすと決めた音の再生予定時刻 (ミリ秒)。予定を決められなければ null */
  readonly lastTargetMs: number | null;
  /** 直近に鳴らすと決めた音の到着時刻 (ミリ秒) */
  readonly lastArrivalMs: number | null;
  /** 直近に鳴らすと決めた音が鳴り始める時刻 (ミリ秒) */
  readonly lastStartMs: number | null;
  /** 直近に鳴らすと決めた音の、予定に対する余裕 (ミリ秒。負なら予定を過ぎて届いた) */
  readonly lastSlackMs: number | null;
  /** 直近に鳴らすと決めた音の、到着から鳴り始めるまでの時間 (ミリ秒) */
  readonly lastStartDelayMs: number | null;
  /** 直近に鳴らすと決めた音の、予定からどれだけ過ぎて鳴るか (ミリ秒) */
  readonly lastLatenessMs: number | null;
  /**
   * 予定に対する余裕 (予定 - 到着) の分布 (直近の窓、ミリ秒)。負なら、届いた時点で
   * すでに予定を過ぎている (間に合っていない)
   */
  readonly slackMs: TimingSummary | null;
  /** 到着から鳴り始めるまでの時間の分布 (直近の窓、ミリ秒) */
  readonly startDelayMs: TimingSummary | null;
  /** 予定からどれだけ過ぎて鳴るかの分布 (直近の窓、ミリ秒)。0 なら予定どおり */
  readonly latenessMs: TimingSummary | null;
  /** 主スレッドで鳴らすと決めた音の数 (累積。Worklet へ送った差し込みを含む) */
  readonly playedFrames: number;
  /** 主スレッドで鳴らすと決めた長さの合計 (ミリ秒、累積。加工後。差し込みの拒否分を引かない) */
  readonly playedMs: number;
  /** 既存の空きへ差し込むため Worklet へ送った音の数。実際の描画回数ではない。 */
  readonly repairScheduledFrames: number;
  /** Worklet から拒否が通知された差し込みの数。未予約の破棄や停止による切り捨てとは分ける。 */
  readonly repairRejectedFrames: number;
  /** Worklet が受理しなかった差し込み予約の媒体長 (ミリ秒)。 */
  readonly repairRejectedMs: number;
  /**
   * 到着基準の計画で鳴らした音の数 (累積)
   *
   * 時間軸の再生予定時刻を使えなかった音 (TIMESTAMP が壁時計でない、jitter buffer が無効)
   * だけでなく、予定を決められても使わなかった音 (揃える相手がいないため `enforceTarget` が
   * false のとき。音声だけの購読) も数える。したがって、この数だけでは「時間軸が目標を
   * 決められていない」と読めない。予定を決められた音が 1 つも無ければ `slackMs` と
   * `latenessMs` のどちらも null になるため、時間軸が予定を決められているかはその 2 つで読む
   */
  readonly arrivalPlannedFrames: number;
  /** 鳴らさなかった音の数 (累積)。Worklet が拒否した差し込みは含まない。 */
  readonly missedFrames: number;
  /** `missedFrames` に数えた音の長さの合計 (ミリ秒、累積) */
  readonly missedMs: number;
  /** 鳴らさなかった理由ごとの数と長さ (累積)。和は missedFrames / missedMs に一致する */
  readonly missedByReason: Readonly<Record<AudioMissReason, AudioMissTotal>>;
  /** 直近に鳴らさなかった音 (古い順、最大 `MAX_RECENT_AUDIO_MISSES` 件) */
  readonly recentMisses: readonly AudioMissEvent[];
  /**
   * 周期に基づく時間伸縮を使えないサンプルレートで鳴らした音の数 (累積)
   *
   * フィルタの表 (8 / 16 / 32 / 48 kHz) と解析信号の変換 (24 / 44.1 kHz) のどちらにも
   * 対応しない復号レート (96 kHz など) でも、連続する音の微小な速度補正は行う。
   * 補間はレート変換後の出力側で別に判断するため、この値だけで補間の可否は決めない
   * (`src/playout/audioTimeStretch.ts` の `isTimeStretchAvailable`)
   */
  readonly stretchUnavailableFrames: number;
  /**
   * 復号フレームのサンプルレートが AudioContext と違った回数 (累積)
   *
   * 出力側の PCM キューがフレームをまたいでレート変換する。境界の段差は変換後の
   * `boundaryStepCount` で観測するが、クリックの有無は収録波形でも検査する。
   *
   * 鳴らす前の 2 つのレートを比べた回数であり、波形の破損を観測した数ではない
   * 0 なら AudioContext と復号フレームのレートは一致している
   */
  readonly sampleRateMismatchFrames: number;
  /** 直近の AudioContext のサンプルレート (Hz)。まだ記録していなければ null */
  readonly contextSampleRate: number | null;
  /** 直近の復号フレームのサンプルレート (Hz)。まだ記録していなければ null */
  readonly decodedSampleRate: number | null;
  /** 末尾への予約時に前の音と媒体時刻を比較できた回数。時刻不明や同期の世代をまたぐ場合などは除く */
  readonly mediaIntervalCount: number;
  /**
   * 予約時に直前の音の終端から媒体時刻が飛んでいた回数 (累積)。フレーム数ではない。
   * DTX、受信側での破棄、後で差し込めた区間も含み得るため、経路の損失とは限らない。
   */
  readonly mediaGapCount: number;
  /** 予約時に欠けていた媒体の長さ (ミリ秒、累積)。時間伸縮や出力側の補間を差し引かない */
  readonly mediaGapMs: number;
  /** 媒体時刻が連続しているのに次の音が予約に間に合わなかった回数 (累積)。投入時の押し直しは除く */
  readonly lateReservationGapCount: number;
  /** 媒体時刻が連続していたときの予約の空白 (ミリ秒、累積)。補間後の無音は `gapMs` で見る */
  readonly lateReservationGapMs: number;
  /**
   * 出力側の補間で埋まらなかった区間の回数 (累積)
   *
   * AudioWorklet が実際に描画した区間を非同期に通知する。初期の無音は含まないが、
   * DTX、配信の終了後や長い途絶は区別せず含む。発話中の音切れの回数とは異なる。
   */
  readonly gapCount: number;
  /** 出力側の補間で埋まらなかった長さ (ミリ秒、累積)。発話中の無音とは範囲が異なる */
  readonly gapMs: number;
  /** 未補間の連続区間の最大 (ミリ秒)。継続中の区間も通知のたびに更新する */
  readonly gapMaxMs: number;
  /**
   * 予約した時刻を `AudioContext.currentTime` が追い越した回数 (累積)
   *
   * PCM を AudioWorklet へ投入する直前に読んだ `currentTime` が予約した開始を過ぎていた
   * 回数である。追い越し (および余裕 3 ms 未満) のときは開始時刻を `currentTime + 3 ms`
   * (`AUDIO_PLAYOUT_PUSH_START_LEAD_SECONDS`) へ押し直し、ずれた分は出力側が実音の
   * 継ぎ目として接続するため、重なりは起きない。0 より大きいことは、予約の処理の間に
   * メインスレッドが遅れた証拠として読む (重なりそのものはこの計器では分からない)
   */
  readonly lateStartCount: number;
  /** 予約を追い越した最大の長さ (ミリ秒。記録期間中の最大) */
  readonly lateStartMaxMs: number;
  /** 予約時刻を currentTime + 余裕へ押し直した回数 (追い越しの有無を問わない) */
  readonly pushStartCount: number;
  /** 押し直した最大の長さ (ミリ秒。記録期間中の最大) */
  readonly pushStartMaxMs: number;
  /**
   * 出力の切り替え位置の段差がしきい値を超えた回数 (累積)
   *
   * レート変換後の実 PCM を測る。フェード全体や発話の音質を評価する値ではなく、
   * 正常な音声でも超えることがある。
   */
  readonly boundaryStepCount: number;
  /** バッファ境界の段差の最大 (サンプル振幅単位。記録期間中の最大) */
  readonly boundaryStepMax: number;
  /** 直近の停止で行った drain の結果。まだ停止していなければ null */
  readonly lastDrain: MediaPlayoutDrainStats | null;
}

/** どの理由も 0 件の累積 */
function emptyMissTotals(): Record<AudioMissReason, AudioMissTotal> {
  const totals = {} as Record<AudioMissReason, AudioMissTotal>;
  for (const reason of AUDIO_MISS_REASONS) {
    totals[reason] = { count: 0, ms: 0 };
  }
  return totals;
}

/** 何も記録していないときの観測値 */
export const EMPTY_AUDIO_PLAYOUT_TIMING: AudioPlayoutTimingSnapshot = {
  lastTargetMs: null,
  lastArrivalMs: null,
  lastStartMs: null,
  lastSlackMs: null,
  lastStartDelayMs: null,
  lastLatenessMs: null,
  slackMs: null,
  startDelayMs: null,
  latenessMs: null,
  playedFrames: 0,
  playedMs: 0,
  repairScheduledFrames: 0,
  repairRejectedFrames: 0,
  repairRejectedMs: 0,
  arrivalPlannedFrames: 0,
  missedFrames: 0,
  missedMs: 0,
  missedByReason: emptyMissTotals(),
  recentMisses: [],
  stretchUnavailableFrames: 0,
  sampleRateMismatchFrames: 0,
  contextSampleRate: null,
  decodedSampleRate: null,
  mediaIntervalCount: 0,
  mediaGapCount: 0,
  mediaGapMs: 0,
  lateReservationGapCount: 0,
  lateReservationGapMs: 0,
  gapCount: 0,
  gapMs: 0,
  gapMaxMs: 0,
  lateStartCount: 0,
  lateStartMaxMs: 0,
  pushStartCount: 0,
  pushStartMaxMs: 0,
  boundaryStepCount: 0,
  boundaryStepMax: 0,
  lastDrain: null,
};

/**
 * 鳴らさなかった 1 件を 1 行の文字列にする
 *
 * 時刻は UTC の ISO 8601 (ミリ秒まで) にする。映像の止まりの一覧
 * (`formatStallEvent`) と同じ形にし、relay や publisher のログと突き合わせるときに
 * 時差で迷わないため
 */
export function formatAudioMissEvent(miss: AudioMissEvent): string {
  const slack = miss.slackMs === null ? "slack=-" : `slack=${Math.round(miss.slackMs)} ms`;
  return [
    new Date(miss.wallClockMs).toISOString(),
    miss.reason,
    `${Math.round(miss.durationMs)} ms`,
    slack,
  ].join(" ");
}

/** 直近に鳴らすと決めた音の値 */
interface LastPlayRecord {
  readonly targetMs: number | null;
  readonly arrivalMs: number;
  readonly startMs: number;
  readonly slackMs: number | null;
  readonly startDelayMs: number;
  readonly latenessMs: number | null;
}

interface AudioReservationInterval {
  readonly startMs: number;
  readonly endMs: number;
}

interface AudioContextReservation {
  /** AudioContext の時計上で予約した開始位置 (ミリ秒)。 */
  readonly startMs: number;
  /** 同じ時計上で既に鳴った位置 (ミリ秒)。 */
  readonly outputPositionMs: number;
}

interface PendingAudioRepair extends AudioReservationInterval {
  readonly durationMs: number;
  state: "awaiting" | "accepted" | "stopped";
}

function remainingAudioMs(reservation: AudioReservationInterval, positionMs: number): number {
  return Math.max(0, reservation.endMs - Math.max(reservation.startMs, positionMs));
}

/**
 * 音声の再生の観測を記録し、観測値を求める
 *
 * `record*` は音声の再生の組み立て (`AudioPlayoutSession`) と、計器へ記録する実装
 * (moqt-devtools) が呼ぶ。アプリケーションが独自に観測を数える場合も同じ API を使える。
 * 読む側は `snapshot` を使い、購読をやり直すときは `reset` で消す。
 */
export class AudioPlayoutTimingStats {
  private readonly windowMs: number;
  private readonly timeOriginMs: number;
  // 予定に対する余裕 (予定 - 到着) と、到着から鳴り始めるまでの時間、予定からの遅れ
  private readonly slacks = new TimedValues();
  private readonly startDelays = new TimedValues();
  private readonly latenesses = new TimedValues();
  private lastPlay: LastPlayRecord | null = null;
  // 同じ出力の、まだ鳴り終わっていない区間。出力を取り直すときは座標ごと破棄する。
  private pending: AudioReservationInterval[] = [];
  private prunedPositionMs = Number.NEGATIVE_INFINITY;
  // 差し込みの配送結果は予約 ID で引く。受理前は停止台帳へ入れず、PCM も保持しない。
  private readonly awaitingRepairs = new Map<number, PendingAudioRepair>();
  private playedFrames = 0;
  private playedMs = 0;
  private repairScheduledFrames = 0;
  private repairRejectedFrames = 0;
  private repairRejectedMs = 0;
  private arrivalPlannedFrames = 0;
  private missedFrames = 0;
  private missedMs = 0;
  private missedTotals = emptyMissTotals();
  private recentMisses: AudioMissEvent[] = [];
  // 直近の停止で行った drain の結果 (購読の開始 (reset) で消す)
  private lastDrain: MediaPlayoutDrainStats | null = null;
  private stretchUnavailableFrames = 0;
  // AudioContext と復号フレームのサンプルレート (Hz)。違った回数を累積で数える
  private sampleRateMismatchFrames = 0;
  private contextSampleRate: number | null = null;
  private decodedSampleRate: number | null = null;
  // 末尾への予約が確定した時点で、媒体時刻の欠けと連続した音の遅着を分ける。
  private mediaIntervalCount = 0;
  private mediaGapCount = 0;
  private mediaGapMs = 0;
  private lateReservationGapCount = 0;
  private lateReservationGapMs = 0;
  // 補間で埋まらなかった無音の区間 (回数・合計 ms・最大 ms)
  private gapCount = 0;
  private gapMs = 0;
  private gapMaxMs = 0;
  // 予約した時刻を currentTime が追い越した回数と最大 (ms)
  private lateStartCount = 0;
  private lateStartMaxMs = 0;
  private pushStartCount = 0;
  private pushStartMaxMs = 0;
  // バッファ境界の段差 (しきい値を超えた回数と最大)
  private boundaryStepCount = 0;
  private boundaryStepMax = 0;

  /**
   * @param windowMs - 分布を求める直近の窓 (ミリ秒)。既定値を置かないのは、窓の長さが
   *   統計の読み方を決める値であり、呼び出し側が選ぶものだからである
   * @param timeOriginMs - `performance.timeOrigin`。鳴らさなかった時刻を壁時計に換算する。
   *   既定を置くと `AudioMissEvent.wallClockMs` が 1970 年になり、relay や publisher の
   *   ログと突き合わせられなくなる (この値を `formatAudioMissEvent` が UTC の ISO 8601 で
   *   出す) ため、受け取ることを必須にする
   */
  constructor(windowMs: number, timeOriginMs: number) {
    this.windowMs = windowMs;
    this.timeOriginMs = timeOriginMs;
  }

  /**
   * 鳴らすと決めた音を記録する
   *
   * 余裕と遅れは、時間軸が決めた再生予定時刻との差である。到着基準で鳴らした音でも、
   * 時間軸が予定を決めていればその予定との差を記録する (音が予定よりどれだけ遅れて
   * 鳴っているかを読むため)。
   *
   * @param arrivalMs - 到着した時刻 (ミリ秒)
   * @param targetMs - 時間軸が決めた再生予定時刻 (ミリ秒)。決められないときは null
   * @param startMs - 鳴り始める時刻 (ミリ秒)
   * @param playedMs - 鳴る長さ (ミリ秒。詰めた分を引いた後)
   * @param basis - 鳴らす時刻を決めるのに使った計画。到着基準 (`arrival`) の音は
   *   `arrivalPlannedFrames` に数える
   * @param reservation - 停止台帳で使う AudioContext 上の予約開始位置と実出力の位置
   */
  recordPlay(
    arrivalMs: number,
    targetMs: number | null,
    startMs: number,
    playedMs: number,
    basis: AudioPlayoutBasis,
    reservation: AudioContextReservation,
  ): void {
    const durationMs = Math.max(0, playedMs);
    this.recordPlayPlan(arrivalMs, targetMs, startMs, durationMs, basis);
    const interval = this.makeReservationInterval(reservation, durationMs);
    this.appendPending(interval);
  }

  /** 既に鳴った予約を落とすときも、新しい予約と同じ出力座標を使う。 */
  private makeReservationInterval(
    reservation: AudioContextReservation,
    durationMs: number,
  ): AudioReservationInterval {
    this.prunePending(reservation.outputPositionMs);
    return { startMs: reservation.startMs, endMs: reservation.startMs + durationMs };
  }

  /** 主スレッドで決めた再生予定と停止台帳は別に持つ。 */
  private recordPlayPlan(
    arrivalMs: number,
    targetMs: number | null,
    startMs: number,
    durationMs: number,
    basis: AudioPlayoutBasis,
  ): void {
    const startDelayMs = startMs - arrivalMs;
    const slackMs = targetMs === null ? null : targetMs - arrivalMs;
    // 前の音の終わりへ揃えるスナップで、音が予定より最大 0.5 ms 早く鳴ることがある。
    // playout 側の遅れ (`AudioPlayoutScheduler.latenessSeconds`) と同じく 0 で丸める
    const latenessMs = targetMs === null ? null : Math.max(0, startMs - targetMs);
    this.startDelays.push(arrivalMs, startDelayMs);
    if (basis === "arrival") {
      // 到着基準の計画に載せた音である (時間軸が予定を決めていても使っていない)
      this.arrivalPlannedFrames++;
    }
    if (slackMs !== null && latenessMs !== null) {
      this.slacks.push(arrivalMs, slackMs);
      this.latenesses.push(arrivalMs, latenessMs);
    }
    this.lastPlay = { targetMs, arrivalMs, startMs, slackMs, startDelayMs, latenessMs };
    this.playedFrames++;
    this.playedMs += durationMs;
  }

  /**
   * 鳴らさなかった音を記録する
   *
   * 音が捨てられた時刻で数える。予定と到着の両方が分かるときだけ、捨てた時点の余裕を残す
   */
  recordMiss(miss: AudioPlayoutMiss): void {
    const slackMs =
      miss.targetMs === null || miss.arrivalMs === null ? null : miss.targetMs - miss.arrivalMs;
    this.addMiss({
      wallClockMs: this.timeOriginMs + miss.atMs,
      reason: miss.reason,
      durationMs: miss.durationMs,
      slackMs,
    });
  }

  /**
   * 鳴らさずに再生を止めた分を記録する
   *
   * 予約済みでまだ鳴り始めていない音は、`AudioContext` を閉じる (再生の停止、購読の解除、
   * パネルの削除) と鳴らないまま切り捨てられる。ここで数えないと、この分はどの統計にも
   * 現れない。既に鳴り始めている音は、残りの長さだけを数える。
   *
   * @param atMs - 記録時刻 (`performance.now()` 軸のミリ秒)
   * @param positionMs - 予約と同じ AudioContext 上で実際に鳴った位置 (ミリ秒)
   */
  recordStopped(atMs: number, positionMs: number): void {
    this.prunePending(positionMs);
    for (const pending of this.pending) {
      const remainingMs = remainingAudioMs(pending, positionMs);
      if (remainingMs <= 0) {
        continue;
      }
      this.addMiss({
        wallClockMs: this.timeOriginMs + atMs,
        reason: "stopped",
        durationMs: remainingMs,
        slackMs: null,
      });
    }
    this.pending = [];
    // 期限後の受理で次の停止へ予約を戻さない。拒否の観測だけは返答が届けば記録する。
    for (const repair of this.awaitingRepairs.values()) repair.state = "stopped";
  }

  /**
   * 最後に鳴り終わる予約の時刻 (ミリ秒)
   *
   * 停止時に「あとどれだけ待てば予約済みが鳴り終わるか」を決めるのに使う。鳴り終わって
   * いない予約が無ければ null。時刻は停止台帳の予約と同じ軸である
   *
   * @param positionMs - 予約と同じ軸で実際に鳴った位置 (ミリ秒)
   */
  pendingEndMs(positionMs: number): number | null {
    this.prunePending(positionMs);
    let endMs: number | null = null;
    for (const pending of this.pending) {
      if (endMs === null || pending.endMs > endMs) {
        endMs = pending.endMs;
      }
    }
    return endMs;
  }

  /**
   * 予約済みでまだ鳴り終わっていない長さ (ミリ秒)
   *
   * 停止した時点で切ることになる量である。`recordStopped` の直前に読むと、上限で切る量を
   * 待ち時間の側から先に読める
   *
   * @param positionMs - 予約と同じ軸で実際に鳴った位置 (ミリ秒)
   */
  pendingMs(positionMs: number): number {
    this.prunePending(positionMs);
    let totalMs = 0;
    for (const pending of this.pending) {
      totalMs += remainingAudioMs(pending, positionMs);
    }
    return totalMs;
  }

  /**
   * drain 開始時の位置と予約残を保持する。未応答の差し込みは後で受理が分かった分だけを、
   * 返答時ではなく開始時の出力位置で数える。
   */
  capturePendingMs(positionMs: number): () => number {
    const confirmedMs = this.pendingMs(positionMs);
    const repairs = [...this.awaitingRepairs.values()].filter(
      (repair) => repair.state === "awaiting",
    );
    return () => {
      let totalMs = confirmedMs;
      for (const repair of repairs) {
        if (repair.state === "accepted") totalMs += remainingAudioMs(repair, positionMs);
      }
      return totalMs;
    };
  }

  get hasUnconfirmedRepairs(): boolean {
    for (const repair of this.awaitingRepairs.values()) {
      if (repair.state === "awaiting") return true;
    }
    return false;
  }

  /**
   * drain の結果を残す
   *
   * `recordStopped` の後に呼ぶ。`cutMs` は `recordStopped` が数えた量と一致する
   * (drain で鳴らせた分は `playedMs` で読む)。
   *
   * @param stats - drain の結果
   */
  recordDrain(stats: MediaPlayoutDrainStats): void {
    this.lastDrain = stats;
  }

  /**
   * 観測値を求める
   *
   * @param nowMs - 求める時刻 (ミリ秒)。窓はこの時刻から遡る
   */
  snapshot(nowMs: number): AudioPlayoutTimingSnapshot {
    const minAtMs = nowMs - this.windowMs;
    for (const series of [this.slacks, this.startDelays, this.latenesses]) {
      series.prune(minAtMs);
    }
    const missedByReason = emptyMissTotals();
    for (const reason of AUDIO_MISS_REASONS) {
      const total = this.missedTotals[reason];
      missedByReason[reason] = { count: total.count, ms: total.ms };
    }
    const last = this.lastPlay;
    return {
      lastTargetMs: last?.targetMs ?? null,
      lastArrivalMs: last?.arrivalMs ?? null,
      lastStartMs: last?.startMs ?? null,
      lastSlackMs: last?.slackMs ?? null,
      lastStartDelayMs: last?.startDelayMs ?? null,
      lastLatenessMs: last?.latenessMs ?? null,
      slackMs: summarizeTimings(this.slacks.current()),
      startDelayMs: summarizeTimings(this.startDelays.current()),
      latenessMs: summarizeTimings(this.latenesses.current()),
      playedFrames: this.playedFrames,
      playedMs: this.playedMs,
      repairScheduledFrames: this.repairScheduledFrames,
      repairRejectedFrames: this.repairRejectedFrames,
      repairRejectedMs: this.repairRejectedMs,
      arrivalPlannedFrames: this.arrivalPlannedFrames,
      missedFrames: this.missedFrames,
      missedMs: this.missedMs,
      missedByReason,
      recentMisses: [...this.recentMisses],
      stretchUnavailableFrames: this.stretchUnavailableFrames,
      sampleRateMismatchFrames: this.sampleRateMismatchFrames,
      contextSampleRate: this.contextSampleRate,
      decodedSampleRate: this.decodedSampleRate,
      mediaIntervalCount: this.mediaIntervalCount,
      mediaGapCount: this.mediaGapCount,
      mediaGapMs: this.mediaGapMs,
      lateReservationGapCount: this.lateReservationGapCount,
      lateReservationGapMs: this.lateReservationGapMs,
      gapCount: this.gapCount,
      gapMs: this.gapMs,
      gapMaxMs: this.gapMaxMs,
      lateStartCount: this.lateStartCount,
      lateStartMaxMs: this.lateStartMaxMs,
      pushStartCount: this.pushStartCount,
      pushStartMaxMs: this.pushStartMaxMs,
      boundaryStepCount: this.boundaryStepCount,
      boundaryStepMax: this.boundaryStepMax,
      lastDrain: this.lastDrain,
    };
  }

  /** 予約時点の媒体の欠けと、連続した音を予約できなかった時間を排他的に集計する。 */
  recordReservationGap(mediaGapMs: number | null, plannedGapMs: number): void {
    if (mediaGapMs === null || !Number.isFinite(mediaGapMs) || mediaGapMs < 0) return;
    this.mediaIntervalCount++;
    if (mediaGapMs > 0) {
      this.mediaGapCount++;
      this.mediaGapMs += mediaGapMs;
    } else if (Number.isFinite(plannedGapMs) && plannedGapMs > 1e-6) {
      // 予約の計算と同じく、秒の加減算の誤差 (1 ns 以下) だけを除く。
      this.lateReservationGapCount++;
      this.lateReservationGapMs += plannedGapMs;
    }
  }

  /** 出力済みの未補間区間を反映する。到着時点の予約空白では判定しない。 */
  recordRenderedGap(milliseconds: number, count: number, maximumMs: number): void {
    if (!Number.isFinite(maximumMs) || maximumMs < 0) return;
    if (!Number.isFinite(milliseconds) || milliseconds < 0 || !Number.isInteger(count) || count < 0)
      return;
    this.gapMs += milliseconds;
    this.gapCount += count;
    this.gapMaxMs = Math.max(this.gapMaxMs, maximumMs);
  }

  /** 描画済みの境界だけを計上し、予約 PCM の差を実出力の差として扱わない。 */
  recordRenderedBoundary(maximum: number, count: number): void {
    if (!Number.isFinite(maximum) || maximum < 0 || !Number.isInteger(count) || count < 0) return;
    this.boundaryStepMax = Math.max(this.boundaryStepMax, maximum);
    this.boundaryStepCount += count;
  }

  /**
   * 予約した時刻を `AudioContext.currentTime` が追い越したことを記録する
   *
   * @param lateMs - 追い越した長さ (ミリ秒)。0 以下と非有限なら記録しない
   */
  recordLateStart(lateMs: number): void {
    if (!Number.isFinite(lateMs) || !(lateMs > 0)) {
      return;
    }
    this.lateStartCount += 1;
    this.lateStartMaxMs = Math.max(this.lateStartMaxMs, lateMs);
  }

  /**
   * 予約時刻を押し直したことを記録する
   *
   * 追い越しの有無を問わない (余裕より近かっただけの押し直しも含む)。`lateStartCount` は
   * 追い越した回数だけを数えるため、押し直しの発生はこちらで読む
   */
  recordPushStart(pushMs: number): void {
    if (!Number.isFinite(pushMs) || !(pushMs > 0)) {
      return;
    }
    this.pushStartCount += 1;
    this.pushStartMaxMs = Math.max(this.pushStartMaxMs, pushMs);
  }

  /**
   * 時間圧縮と補間を使えないサンプルレートの音を 1 つ数える
   *
   * 鳴らす側 (`src/playout/audioPlayoutSession.ts`) が、音を渡す前に
   * `isTimeStretchAvailable` で確かめて呼ぶ。数えるだけで鳴らし方は変えない
   */
  recordStretchUnavailable(): void {
    this.stretchUnavailableFrames++;
  }

  /**
   * AudioContext と復号フレームのサンプルレートを記録する
   *
   * 鳴らす音を `AudioBuffer` にする前に呼ぶ。2 つのレートが違うときだけ
   * `sampleRateMismatchFrames` を 1 つ数える。直近の値は、レートが同じでも更新する。
   * 計器の値として意味を持たない値 (非有限・0 以下) は記録しない。
   *
   * @param contextSampleRate - AudioContext のサンプルレート (Hz)
   * @param decodedSampleRate - 復号フレーム (`AudioData`) のサンプルレート (Hz)
   */
  recordSampleRate(contextSampleRate: number, decodedSampleRate: number): void {
    if (
      !Number.isFinite(contextSampleRate) ||
      contextSampleRate <= 0 ||
      !Number.isFinite(decodedSampleRate) ||
      decodedSampleRate <= 0
    ) {
      return;
    }
    this.contextSampleRate = contextSampleRate;
    this.decodedSampleRate = decodedSampleRate;
    if (contextSampleRate !== decodedSampleRate) {
      this.sampleRateMismatchFrames++;
    }
  }

  /** 差し込みを送信した計画を数え、Worklet の返答に備えて区間を予約 ID と対応付ける。 */
  recordRepairScheduled(
    repairId: number,
    arrivalMs: number,
    targetMs: number | null,
    startMs: number,
    mediaDurationMs: number,
    basis: AudioPlayoutBasis,
    reservation: AudioContextReservation,
  ): void {
    const durationMs = Math.max(0, mediaDurationMs);
    this.repairScheduledFrames++;
    // 遅着をきっかけに開始位置を決め直さない。比較用の目標の有無ではなく空きの基準を使う。
    this.recordPlayPlan(arrivalMs, targetMs, startMs, durationMs, basis);
    this.awaitingRepairs.set(repairId, {
      ...this.makeReservationInterval(reservation, durationMs),
      durationMs,
      state: "awaiting",
    });
    if (this.awaitingRepairs.size > MAX_PENDING_RESERVATIONS) {
      const oldest = this.awaitingRepairs.keys().next().value;
      if (oldest !== undefined) this.awaitingRepairs.delete(oldest);
    }
  }

  /** 受理した差し込みだけを停止台帳に登録し、拒否は専用の計器だけに記録する。 */
  recordRepairResult(repairId: number, accepted: boolean): void {
    const repair = this.awaitingRepairs.get(repairId);
    if (repair === undefined) return;
    this.awaitingRepairs.delete(repairId);
    if (accepted) {
      if (repair.state !== "awaiting") return;
      repair.state = "accepted";
      this.appendPending(repair);
    } else {
      this.repairRejectedFrames++;
      this.repairRejectedMs += repair.durationMs;
    }
  }

  /** 別の出力へ停止台帳の座標を持ち越さない。累積や予定時刻の計器はそのまま残す。 */
  clearReservations(): void {
    this.pending = [];
    this.prunedPositionMs = Number.NEGATIVE_INFINITY;
    this.discardUnconfirmedRepairs();
  }

  /** 出力を手放した後に届く返答では、停止台帳を更新しない。 */
  discardUnconfirmedRepairs(): void {
    this.awaitingRepairs.clear();
  }

  /** 記録をすべて捨てて初期状態に戻す */
  reset(): void {
    this.slacks.clear();
    this.startDelays.clear();
    this.latenesses.clear();
    this.lastPlay = null;
    this.clearReservations();
    this.playedFrames = 0;
    this.playedMs = 0;
    this.repairScheduledFrames = 0;
    this.repairRejectedFrames = 0;
    this.repairRejectedMs = 0;
    this.arrivalPlannedFrames = 0;
    this.missedFrames = 0;
    this.missedMs = 0;
    this.missedTotals = emptyMissTotals();
    this.recentMisses = [];
    this.lastDrain = null;
    this.stretchUnavailableFrames = 0;
    this.sampleRateMismatchFrames = 0;
    this.contextSampleRate = null;
    this.decodedSampleRate = null;
    this.mediaIntervalCount = 0;
    this.mediaGapCount = 0;
    this.mediaGapMs = 0;
    this.lateReservationGapCount = 0;
    this.lateReservationGapMs = 0;
    this.gapCount = 0;
    this.gapMs = 0;
    this.gapMaxMs = 0;
    this.lateStartCount = 0;
    this.pushStartCount = 0;
    this.pushStartMaxMs = 0;
    this.lateStartMaxMs = 0;
    this.boundaryStepCount = 0;
    this.boundaryStepMax = 0;
  }

  /** 鳴り終わった予約を落とす */
  private prunePending(positionMs: number): void {
    if (positionMs <= this.prunedPositionMs) return;
    this.prunedPositionMs = positionMs;
    this.pending = this.pending.filter((pending) => pending.endMs > positionMs);
  }

  private appendPending(interval: AudioReservationInterval): void {
    // 受理が描画より遅く届いた差し込みを台帳へ戻さない。
    if (interval.endMs <= this.prunedPositionMs) return;
    if (this.pending.length >= MAX_PENDING_RESERVATIONS) {
      // 出力を観測できない場合だけの保護。古い部分をまとめて捨て、毎回詰め直さない。
      this.pending.splice(0, MAX_PENDING_RESERVATIONS / 4);
    }
    this.pending.push(interval);
  }

  /** 鳴らさなかった 1 件を累積と直近の一覧へ加える */
  private addMiss(miss: {
    wallClockMs: number;
    reason: AudioMissReason;
    durationMs: number;
    slackMs: number | null;
  }): void {
    const durationMs = Math.max(0, miss.durationMs);
    this.missedFrames++;
    this.missedMs += durationMs;
    const total = this.missedTotals[miss.reason];
    this.missedTotals[miss.reason] = { count: total.count + 1, ms: total.ms + durationMs };
    this.recentMisses.push({
      wallClockMs: miss.wallClockMs,
      reason: miss.reason,
      durationMs,
      slackMs: miss.slackMs,
    });
    if (this.recentMisses.length > MAX_RECENT_AUDIO_MISSES) {
      this.recentMisses.shift();
    }
  }
}
