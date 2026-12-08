/** 予約は実投入の確定後だけ進める。欠落の判断と補間は出力側が所有する。 */
import { AUDIO_PLAYOUT_DELAY_FLOOR_MS, audioArrivalPlayoutDelayMs } from "./timeline";
/** 波形を継続的に加工しないための、時間伸縮の不感帯。 */
export const AUDIO_PLAYOUT_STRETCH_MIN_SECONDS = 0.02;
export const AUDIO_PLAYOUT_DELAY_SECONDS = AUDIO_PLAYOUT_DELAY_FLOOR_MS / 1000;
export const AUDIO_PLAYOUT_MAX_DELAY_SECONDS = 0.3;
export const AUDIO_PLAYOUT_BACKLOG_SECONDS =
  AUDIO_PLAYOUT_MAX_DELAY_SECONDS - AUDIO_PLAYOUT_DELAY_SECONDS;
/** 描画量子とメッセージ配送のための先行量。実投入直前にも時計を読み直す。 */
export const AUDIO_PLAYOUT_MIN_LEAD_SECONDS = 0.01;
export const AUDIO_PLAYOUT_PUSH_START_LEAD_SECONDS = 0.003;
export const AUDIO_PLAYOUT_MAX_LATENESS_SECONDS = 0.5;
export function arrivalPlayoutDelaySeconds(
  learnedDelaySeconds: number,
  minimumDelayMs = AUDIO_PLAYOUT_DELAY_FLOOR_MS,
): number {
  return audioArrivalPlayoutDelayMs(learnedDelaySeconds * 1000, minimumDelayMs) / 1000;
}
/** 連続予約の丸め誤差を吸収する範囲。過去の音にはスナップしない。 */
const AUDIO_PLAYOUT_SNAP_SECONDS = 0.0005;
/** 媒体が連続しているとみなす TIMESTAMP の差。整数マイクロ秒への丸めだけを許す。 */
const AUDIO_PLAYOUT_CONTIGUOUS_MICROSECONDS = 1 + 1e-6;
/** 出力時計の観測ノイズを均す時定数。定常の小さなずれも残さない。 */
export const AUDIO_CLOCK_SMOOTHING_MS = 100;
export const AUDIO_CLOCK_MAX_CHANGE_MS = 80;
export const AUDIO_CLOCK_STALL_MS = 250;
const EPSILON_SECONDS = 1e-9;

interface AudioPlayoutOptions {
  minLeadSeconds?: number;
}
/** 到着・目標は同じ AudioContext の秒。到着は出力時計から換算する。 */
export interface AudioPlayoutTarget {
  targetStartSeconds: number | null;
  arrivalSeconds: number;
  enforceTarget: boolean;
  delaySeconds: number;
  arrivalDelaySeconds: number;
  presentationDelaySeconds: number;
  stretchMinSeconds?: number;
}
export type AudioPlayoutBasis = "timestamp" | "arrival";
/** PCM の加工と投入に必要な計画だけを返す。補間の予約は作らない。 */
export type AudioPlayoutDecision =
  | {
      kind: "play";
      startAt: number;
      basis: AudioPlayoutBasis;
      compressSeconds: number;
      expandSeconds: number;
      totalGapSeconds: number;
    }
  | { kind: "drop" };
export interface AudioPlayoutCommit {
  readonly startAt: number;
  readonly playedSeconds: number;
}
interface PlayoutAnchor {
  time: number;
  timestampMicroseconds: number;
  /** 直前に確定した音の媒体上の終端。次の音が連続しているかの判定に使う */
  endTimestampMicroseconds: number;
}
interface PendingPlayout {
  decision: Extract<AudioPlayoutDecision, { kind: "play" }>;
  timestampMicroseconds: number | null;
  durationSeconds: number;
  targetSeconds: number;
  rebased: boolean;
}

/**
 * 時刻基準と到着基準は目標の作り方だけを変え、予約・上限・伸縮は同じ規則を使う。
 * schedule は計画を作るだけであり、PCM の投入に失敗しても補正を巻き戻す必要がない。
 * commit は投入済みの開始と長さを一度に受け取り、時計の対応と統計を同時に更新する。
 *
 * 時刻基準でも、媒体が連続していて予約が途切れていない間は、目標が後ろへ動いても
 * 直前の音の終端へつなぐ。目標は揺らぎの推定、出力の先行量、基準の遅れ、A/V 同期の
 * 補償で動く。動くたびに穴を空けると、欠けていない音に補間の継ぎ目が入り、数 ms の
 * 位相の飛びとして聞こえる。足りない深さは時間伸長で戻す (NetEq の PreemptiveExpand と
 * 同じ考え方)。穴を空けるのは、媒体が実際に欠けたときと、予約が尽きたときだけである。
 */
export class AudioPlayoutScheduler {
  private anchor: PlayoutAnchor | null = null;
  private lastEnd: number | null = null;
  private pending: PendingPlayout | null = null;
  private rebaseCount = 0;
  private dropCount = 0;
  private compressedSeconds = 0;
  private expandedSeconds = 0;
  private concealedSeconds = 0;
  private concealCount = 0;
  private latenessSeconds = 0;
  private readonly minLeadSeconds: number;

  constructor(options: AudioPlayoutOptions = {}) {
    this.minLeadSeconds = options.minLeadSeconds ?? AUDIO_PLAYOUT_MIN_LEAD_SECONDS;
  }
  get rebases(): number {
    return this.rebaseCount;
  }
  get drops(): number {
    return this.dropCount;
  }
  get compressed(): number {
    return this.compressedSeconds;
  }
  get expanded(): number {
    return this.expandedSeconds;
  }
  get concealed(): number {
    return this.concealedSeconds;
  }
  get concealments(): number {
    return this.concealCount;
  }
  get lateness(): number {
    return this.latenessSeconds;
  }

  schedule(
    nowSeconds: number,
    timestampMicroseconds: number | null,
    durationSeconds: number,
    target: AudioPlayoutTarget,
  ): AudioPlayoutDecision {
    this.pending = null;
    const previousEnd = this.lastEnd;
    const earliest = Math.max(nowSeconds + this.minLeadSeconds, previousEnd ?? -Infinity);
    const arrivalTarget = target.arrivalSeconds + target.arrivalDelaySeconds;
    let basis: AudioPlayoutBasis =
      timestampMicroseconds !== null && target.enforceTarget && target.targetStartSeconds !== null
        ? "timestamp"
        : "arrival";
    let desired: number;
    let rebased = false;
    let limit =
      (basis === "timestamp"
        ? Math.max(target.delaySeconds, target.presentationDelaySeconds)
        : target.arrivalDelaySeconds) + AUDIO_PLAYOUT_BACKLOG_SECONDS;
    if (basis === "timestamp") {
      desired = target.targetStartSeconds ?? arrivalTarget;
      // 共有時刻が大きく外れ、出力も途切れていた場合だけ到着の基準を取り直す。
      if (
        earliest - desired > AUDIO_PLAYOUT_MAX_LATENESS_SECONDS &&
        (previousEnd === null || previousEnd <= nowSeconds)
      ) {
        desired = arrivalTarget;
        basis = "arrival";
        limit = target.arrivalDelaySeconds + AUDIO_PLAYOUT_BACKLOG_SECONDS;
        rebased = true;
      }
    } else {
      // 時刻の候補を区別できなかった音は、いまの出力の末尾へつなぐ。
      desired =
        this.anchor !== null &&
        timestampMicroseconds !== null &&
        timestampMicroseconds > this.anchor.timestampMicroseconds
          ? this.anchor.time + (timestampMicroseconds - this.anchor.timestampMicroseconds) / 1000000
          : (previousEnd ?? arrivalTarget);
      // 媒体時刻の飛びは新しい到着位置へ置く。確定するまでは基準を変更しない。
      if (desired > nowSeconds + limit) {
        desired = arrivalTarget;
        rebased = true;
      }
      if (nowSeconds + this.minLeadSeconds - desired >= 0.01 - EPSILON_SECONDS) rebased = true;
    }
    // 欠けていない媒体の続きを、まだ鳴り終えていない予約の終端へ書ける状態。
    const continuous =
      basis === "timestamp" &&
      previousEnd !== null &&
      previousEnd + EPSILON_SECONDS >= earliest &&
      this.anchor !== null &&
      timestampMicroseconds !== null &&
      Math.abs(timestampMicroseconds - this.anchor.endTimestampMicroseconds) <=
        AUDIO_PLAYOUT_CONTIGUOUS_MICROSECONDS;
    let startAt = Math.max(desired, earliest);
    if (
      previousEnd !== null &&
      (continuous ||
        (previousEnd >= nowSeconds &&
          startAt - previousEnd <= AUDIO_PLAYOUT_SNAP_SECONDS + EPSILON_SECONDS))
    )
      startAt = previousEnd;
    // 音質判定で圧縮を断る場合も、未加工の終端が上限を越えない。
    if (startAt + durationSeconds - nowSeconds > limit + EPSILON_SECONDS) {
      this.dropCount++;
      return { kind: "drop" };
    }
    const totalGapSeconds = previousEnd === null ? 0 : Math.max(0, startAt - previousEnd);
    const targetSeconds = basis === "timestamp" ? desired : arrivalTarget;
    const errorSeconds = startAt - targetSeconds;
    const slack = Math.max(0, (previousEnd ?? -Infinity) - nowSeconds - this.minLeadSeconds);
    const deadband = target.stretchMinSeconds ?? AUDIO_PLAYOUT_STRETCH_MIN_SECONDS;
    const compressSeconds =
      errorSeconds + EPSILON_SECONDS >= deadband &&
      slack > EPSILON_SECONDS &&
      (basis === "timestamp" || totalGapSeconds <= EPSILON_SECONDS)
        ? Math.min(errorSeconds, durationSeconds / 2, slack)
        : 0;
    // 浅いキューは停止を挟まずに伸ばす。同じ誤差の符号で圧縮と伸長を排他的に選ぶ。
    // 時刻基準では、穴を空けずに終端へつないだ音だけが目標より早くなる。
    const expandSeconds =
      (basis === "arrival" || continuous) && -errorSeconds > deadband + EPSILON_SECONDS
        ? Math.min(
            -errorSeconds,
            durationSeconds,
            Math.max(0, nowSeconds + limit - startAt - durationSeconds),
          )
        : 0;
    const decision: Extract<AudioPlayoutDecision, { kind: "play" }> = {
      kind: "play",
      startAt,
      basis,
      compressSeconds,
      expandSeconds,
      totalGapSeconds,
    };
    this.pending = { decision, timestampMicroseconds, durationSeconds, targetSeconds, rebased };
    return decision;
  }

  commit(
    decision: Extract<AudioPlayoutDecision, { kind: "play" }>,
    actual: AudioPlayoutCommit,
  ): void {
    const pending = this.pending;
    if (pending === null || pending.decision !== decision)
      throw new Error("Cannot commit an expired or already committed audio plan");
    if (
      !Number.isFinite(actual.startAt) ||
      !Number.isFinite(actual.playedSeconds) ||
      actual.playedSeconds <= 0 ||
      actual.startAt + EPSILON_SECONDS < decision.startAt
    )
      throw new Error(
        "Audio commit must have a finite start and positive duration within the plan",
      );
    this.pending = null;
    this.lastEnd = actual.startAt + actual.playedSeconds;
    // 現在の媒体先頭に、加工後の長さの差を加えた一点を持つ。次の媒体位置からの
    // 差分だけで、圧縮・伸長・投入時の押し直しと本当の媒体欠落を同時に表せる。
    this.anchor =
      pending.timestampMicroseconds === null
        ? null
        : {
            time: this.lastEnd - pending.durationSeconds,
            timestampMicroseconds: pending.timestampMicroseconds,
            endTimestampMicroseconds:
              pending.timestampMicroseconds + pending.durationSeconds * 1_000_000,
          };
    this.compressedSeconds += Math.max(0, pending.durationSeconds - actual.playedSeconds);
    this.expandedSeconds += Math.max(0, actual.playedSeconds - pending.durationSeconds);
    this.latenessSeconds = Math.max(0, actual.startAt - pending.targetSeconds);
    if (pending.rebased) this.rebaseCount++;
  }

  /** 出力側が描画した実績だけを数える。予定した補間量は持たない。 */
  recordRenderedConcealment(seconds: number, count: number): void {
    if (!Number.isFinite(seconds) || seconds < 0 || !Number.isInteger(count) || count < 0) return;
    this.concealedSeconds += seconds;
    this.concealCount += count;
  }

  /** 未確定の区間へ戻せなかった音は、通常の予約を進めず破棄だけを数える。 */
  recordMediaDrop(): void {
    this.dropCount++;
  }
  reset(): void {
    this.anchor = null;
    this.lastEnd = null;
    this.pending = null;
    this.latenessSeconds = 0;
  }
}

/** `AudioContext.getOutputTimestamp()` が返す対応 */
interface AudioClockMapping {
  /** デバイスが今鳴らしている位置 (`getOutputTimestamp().contextTime`、秒) */
  contextTime: number;
  /** その位置を `performance.now()` と同じ原点で表した時刻 (ミリ秒) */
  performanceTime: number;
}

/**
 * `AudioContext` の時計と `performance.now()` の対応
 *
 * 音声は `AudioContext.currentTime` の秒で予約し、映像は `performance.now()` のミリ秒で
 * 表示する。2 つは別の時計であり、`AudioContext.getOutputTimestamp()` が返す
 * `{ contextTime, performanceTime }` だけが仕様に定められた対応である
 * (https://webaudio.github.io/web-audio-api/#dom-audiocontext-getoutputtimestamp)。
 *
 * - 新しい出力観測に 100 ms の時定数で追従し、小さな恒常誤差も除去する。
 *   重みは観測の時間差で決め、同じサンプルの再読では更新しない。
 *   1 回の変更は `AUDIO_CLOCK_MAX_CHANGE_MS` までにする
 * - `AudioContext` が停止していた (音声の時計が最後に進んでから `AUDIO_CLOCK_STALL_MS` 以上
 *   進まずに `performance.now()` だけが進んだ) ときは、段差をそのまま取り直す。停止中の
 *   `currentTime` は止まるため、上限までずつ補正すると再開直後の予約が未来になり破棄される。
 *   判定は最後に音声が進んだ時刻からの累積で行う。入力が 20 ms ごとに届いても 1 回の呼び出し
 *   間の差は小さく、その差だけでは停止を見逃すためである。停止の間に読んだ同じ組を
 *   「再開後の対応」として採らず、新しい観測が届くまで取り直しを保留する
 * - 供給 (`currentTime`) が進み続けても `getOutputTimestamp()` の出力位置が止まる場合
 *   (描画だけの停止) は、観測の時刻 (`performanceTime`) の進みが音声時計 (`contextTime`) の
 *   進みより `AUDIO_CLOCK_STALL_MS` 以上大きいときに停止とみなす。停止が
 *   `AUDIO_CLOCK_STALL_MS` 続くと古い観測を `hasFreshOutputClock` が偽にし、再開後に
 *   最初に進んだ観測で段差をそのまま取り直す。出力位置が同じ観測は時刻だけが変わっても
 *   使わない。
 *   音声時計が戻る入力は停止ではないため、この判定でも対象にしない
 * - `AudioContext` を作り直したときは `reset()` で対応を消し、次の予約で取り直す
 * - `getOutputTimestamp()` が未開始 (両方 0) のときは `currentTime` と `performance.now()` の
 *   差で代用する。この差は音声の出力遅延を含まないため、鳴るのは目標より出力遅延の分だけ
 *   後ろになる (`usingFallback` で分かる)
 * - 代用と実出力の対応が切り替わるときは、平滑化せず新しい観測を採る
 * - 代用中、取り直しの保留中、取り直す前の `currentTime` の描画、`AUDIO_CLOCK_STALL_MS`
 *   以上前の観測は `hasFreshOutputClock` が偽になる。実出力の位置として使わない
 *
 * ブラウザ API に依存せず、値は引数で受ける。
 */
export class AudioClockBridge {
  private offsetMs: number | null = null;
  private fallback = false;
  private lastObservationMs: number | null = null;
  // 最後に観測が進んだときの音声時計 (`contextTime`、ミリ秒)。観測の進みと音声時計の
  // 進みの差で、供給が続く間の描画だけの停止を見分ける。
  private lastObservationContextTimeMs: number | null = null;
  private lastCurrentTimeSeconds: number | null = null;
  // 新しい入力のたびに同じ currentTime を読んでも、最後に描画が進んだ時刻を残す。
  private lastAudioProgressMs: number | null = null;
  private rebasePending = false;
  private firstMappedRenderSeconds = 0;
  private outputUsable = false;

  /** レンダラーが読んだ時計から、旧観測の失効と新しい先行量を判断する。 */
  observeOutputTimestamp(
    timestamp: AudioTimestamp,
    currentTimeSeconds: number,
    nowMs: number,
  ): { invalidate: boolean; recordLead: boolean } {
    const contextTime = timestamp.contextTime ?? 0;
    const performanceTime = timestamp.performanceTime ?? 0;
    // Chromium は再開時に contextTime だけ非ゼロの組を返すことがある。その組は出力時計ではない。
    const hasMapping =
      Number.isFinite(contextTime) &&
      contextTime >= 0 &&
      Number.isFinite(performanceTime) &&
      performanceTime > 0;
    if (!hasMapping && currentTimeSeconds === 0 && this.offsetMs === null)
      return { invalidate: false, recordLead: false };
    const wasUsable = this.outputUsable;
    const wasOutputClock = this.offsetMs !== null && !this.fallback;
    // 代用ではその読み取り時点の 2 時計をそのまま対応付ける。
    if (!hasMapping && this.fallback) this.reset();
    const change = this.update(
      hasMapping ? { contextTime, performanceTime } : null,
      currentTimeSeconds,
      nowMs,
    );
    const usable = this.hasFreshOutputClock(nowMs);
    const invalidate =
      wasUsable !== usable || (change === "rebased" && (wasOutputClock || hasMapping));
    if (invalidate) this.firstMappedRenderSeconds = currentTimeSeconds;
    this.outputUsable = usable;
    return { invalidate, recordLead: usable && change !== "unchanged" };
  }

  /**
   * 対応を取り直す (予約のたびに呼ぶ)
   *
   * @param mapping - `getOutputTimestamp()` の値。未開始のときは null
   * @param currentTimeSeconds - `AudioContext.currentTime` (秒)
   * @param performanceNowMs - `performance.now()` (ミリ秒)
   * @returns 対応の変化。同じ出力観測の読み直しは変更とみなさない
   */
  update(
    mapping: AudioClockMapping | null,
    currentTimeSeconds: number,
    performanceNowMs: number,
  ): "rebased" | "updated" | "unchanged" {
    const observedMs =
      mapping === null
        ? currentTimeSeconds * 1_000 - performanceNowMs
        : mapping.contextTime * 1_000 - mapping.performanceTime;
    // 停止には 2 つの形がある。1 つは AudioContext の時計そのものが止まる形で、
    // 最後に音声が進んだ時刻から AUDIO_CLOCK_STALL_MS 以上、performance.now() だけが
    // 進んだ場合である。入力は 20 ms ごとに届くため、前回の呼び出しとの差だけでは
    // 停止の全長を得られないため、最後に進んだ時刻からの累積で見る。
    // currentTime が戻る入力 (時計の巻き戻し) は停止ではないため、進んだ場合だけを対象にする
    const audioElapsedMs =
      this.lastCurrentTimeSeconds === null
        ? null
        : (currentTimeSeconds - this.lastCurrentTimeSeconds) * 1_000;
    if (
      audioElapsedMs !== null &&
      this.lastAudioProgressMs !== null &&
      audioElapsedMs >= 0 &&
      performanceNowMs - this.lastAudioProgressMs - audioElapsedMs >= AUDIO_CLOCK_STALL_MS
    ) {
      this.rebasePending = true;
    }
    const observationMs = mapping?.performanceTime ?? performanceNowMs;
    const previousObservationMs = this.lastObservationMs;
    const observationElapsedMs =
      previousObservationMs === null ? null : observationMs - previousObservationMs;
    // もう 1 つの形は、供給 (currentTime) は進むが getOutputTimestamp() の出力位置が
    // 止まる形である。停止中は観測の時刻だけが進み、音声時計はほとんど進まない。
    // 代用 (mapping が null) では両者が同じ進み方をするため、実出力の観測だけを対象にする。
    // 音声時計が戻る観測は停止ではないため、進んだ場合だけを対象にする
    const observationClockElapsedMs =
      mapping !== null && this.lastObservationContextTimeMs !== null
        ? mapping.contextTime * 1_000 - this.lastObservationContextTimeMs
        : null;
    const observationStalled =
      observationElapsedMs !== null &&
      observationClockElapsedMs !== null &&
      observationElapsedMs > 0 &&
      observationClockElapsedMs >= 0 &&
      observationElapsedMs - observationClockElapsedMs >= AUDIO_CLOCK_STALL_MS;
    const newObservation =
      observationElapsedMs !== null && observationElapsedMs > 0 && observationClockElapsedMs !== 0;
    // 停止前の組が再開時にも返ることがある。新しい対応が得られるまで再基準化を保留する。
    // 代用への移行と代用からの復帰は別の計測方法なので、観測間の平滑化を行わない。
    const previousOffsetMs = this.offsetMs;
    const rebased =
      previousOffsetMs === null ||
      this.fallback !== (mapping === null) ||
      (newObservation && (this.rebasePending || observationStalled));
    let change: "rebased" | "updated" | "unchanged" = "unchanged";
    if (rebased) {
      this.offsetMs = observedMs;
      this.lastObservationMs = observationMs;
      this.lastObservationContextTimeMs = mapping === null ? null : mapping.contextTime * 1_000;
      this.rebasePending = false;
      this.firstMappedRenderSeconds = currentTimeSeconds;
      change = "rebased";
    } else if (newObservation) {
      // 呼び出し回数ではなく実観測の経過時間で重みを決める。サンプル再読による
      // 多重更新と、短フレームほど速く追従してしまう依存を作らない。
      const weight = -Math.expm1(-observationElapsedMs / AUDIO_CLOCK_SMOOTHING_MS);
      const changeMs = (observedMs - previousOffsetMs) * weight;
      this.offsetMs =
        previousOffsetMs +
        Math.max(-AUDIO_CLOCK_MAX_CHANGE_MS, Math.min(AUDIO_CLOCK_MAX_CHANGE_MS, changeMs));
      this.lastObservationMs = observationMs;
      this.lastObservationContextTimeMs = mapping === null ? null : mapping.contextTime * 1_000;
      change = "updated";
    }
    this.fallback = mapping === null;
    if (audioElapsedMs !== 0) this.lastAudioProgressMs = performanceNowMs;
    this.lastCurrentTimeSeconds = currentTimeSeconds;
    return change;
  }

  /** 代用、古い組、対応を取り直す前の描画を実出力の観測に使わない。 */
  hasFreshOutputClock(nowMs: number, renderedAtSeconds = Infinity): boolean {
    return (
      !this.fallback &&
      !this.rebasePending &&
      renderedAtSeconds >= this.firstMappedRenderSeconds &&
      this.lastObservationMs !== null &&
      this.lastAudioProgressMs !== null &&
      nowMs - Math.min(this.lastObservationMs, this.lastAudioProgressMs) < AUDIO_CLOCK_STALL_MS
    );
  }

  /**
   * 対応を消す。呼び出し側が `AudioContext` を作り直すときに呼ぶ
   *
   * 消したあとは、次の予約 (`update`) が観測値から対応を作り直す。
   * 対応は「`AudioContext` の時計 − `performance.now()`」であり、AudioContext ごとに
   * 異なる。作り直した AudioContext に古い対応を使い続けると、`currentTime` が 0 から
   * 始まる分だけ目標の時刻がずれ、`update()` が 1 回で動かせる上限
   * (`AUDIO_CLOCK_MAX_CHANGE_MS`) では追いつかない。
   */
  reset(): void {
    this.offsetMs = null;
    this.fallback = false;
    this.outputUsable = false;
    this.lastObservationMs = null;
    this.lastObservationContextTimeMs = null;
    // 作り直した Context の進み方を前の Context と比較しない。
    this.lastCurrentTimeSeconds = null;
    this.lastAudioProgressMs = null;
    this.rebasePending = false;
    this.firstMappedRenderSeconds = 0;
  }

  /**
   * `performance.now()` の軸の時刻 (ミリ秒) を `AudioContext` の秒へ換算する
   *
   * @returns `AudioContext.currentTime` と同じ座標の秒。まだ対応が無ければ null
   */
  toAudioSeconds(presentationMs: number): number | null {
    if (this.offsetMs === null) {
      return null;
    }
    return (presentationMs + this.offsetMs) / 1_000;
  }

  /**
   * `AudioContext` の秒を `performance.now()` の軸の時刻 (ミリ秒) へ換算する
   *
   * @returns `performance.now()` と同じ座標のミリ秒。まだ対応が無ければ null
   */
  toPerformanceMs(audioSeconds: number): number | null {
    if (this.offsetMs === null) {
      return null;
    }
    return audioSeconds * 1_000 - this.offsetMs;
  }

  /** `getOutputTimestamp()` を使えず、`currentTime` で代用しているか */
  get usingFallback(): boolean {
    return this.fallback;
  }
}
