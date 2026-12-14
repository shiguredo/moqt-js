/**
 * 受信した映像の到着・復号・表示と A/V の基準共有の統計
 *
 * 受信側の映像がかくつくとき、原因は到着の揺らぎ、送信から受信までの遅延、復号の
 * 遅れ、表示の止まり、表示キューのあふれのいずれか (または組み合わせ) である。
 * 累積のカウンタだけでは区別できないため、時刻を記録して分布と累積の値を出す。
 *
 * ブラウザ API に依存しないよう、時刻は呼び出し側が引数で渡す
 * (`performance.now()` と `performance.timeOrigin + performance.now()`)。
 *
 * - 分布 (p50 / p95 / max) は直近の窓 (既定 10 秒) の値から求める
 * - 到着と描画は、窓内に終わった最長の間隔と最後の更新からの経過を別々に求める
 * - 止まりの回数と時間、表示キューのあふれは購読の開始 (reset) からの累積である
 * - 止まりごとに原因を 1 つ決め (stallAnalysis.ts)、原因ごとの回数と時間、直近の止まりを
 *   残す。原因ごとの回数と時間の和は、止まりの回数と時間に一致する
 * - Subgroup の stream の reset を error code ごとに数え、reset と欠落 (loss) の止まりを
 *   止まりの一覧とは別に残す。到着の遅れの止まりが多くても押し出されない
 * - 描いたフレームの遅延を区間ごと (到着・保留・復号待ち・復号・表示待ち・表示の遅延) に
 *   分けて出す (latencyBreakdown.ts)。遅延が publisher・経路・relay と subscriber のどちらで
 *   生じたかを分けるため
 */

import { DataStreamErrorCode, PublishDoneStatusCode } from "moqt-js";
import { LATENCY_SEGMENTS, LatencyBreakdown, type LatencySegment } from "./latencyBreakdown";
import { STALL_CAUSES, StallAnalyzer, type ObjectPosition, type StallCause } from "./stallAnalysis";
import { TimedValues } from "../../../src/playout/timedValues.ts";
import { summarizeTimings, type TimingSummary } from "../../../src/playout/timingSummary.ts";

/** 分布を求める直近の窓 (ミリ秒) */
export const PLAYOUT_TIMING_WINDOW_MS = 10_000;

/** フレームごとの再描画で測定対象の表示を遅らせないよう、統計をまとめて反映する周期 (ミリ秒) */
export const PLAYOUT_TIMING_PUBLISH_INTERVAL_MS = 500;

/** 表示 fps を数える窓 (ミリ秒) */
export const DISPLAY_FPS_WINDOW_MS = 1_000;

/** 表示間隔がフレーム間隔のこの倍数を超えたら止まりとみなす */
export const DISPLAY_STALL_FACTOR = 1.5;

/** 残す直近の止まりの数 */
export const MAX_RECENT_STALLS = 30;

/** 残す直近の reset と欠落の止まりの数 */
export const MAX_RECENT_LOSS_EVENTS = 30;

/** 原因ごとの止まりの回数と時間の累積 */
export interface StallCauseTotal {
  readonly count: number;
  /** 止まりとみなした表示間隔の合計 (ミリ秒) */
  readonly ms: number;
}

/** 1 回の止まり */
export interface StallEvent {
  /** 止まりの後にフレームを描いた時刻 (壁時計、Unix epoch ミリ秒) */
  readonly wallClockMs: number;
  /** 止まりとみなした表示間隔 (ミリ秒) */
  readonly durationMs: number;
  readonly cause: StallCause;
  /** 止まりの後に描いたフレームの Group ID と Object ID (10 進の文字列)。記録が無ければ null */
  readonly groupId: string | null;
  readonly objectId: string | null;
  /** 止まりの前後に描いたフレームの TIMESTAMP の差 (ミリ秒) */
  readonly mediaStepMs: number;
}

/** 1 回の Subgroup の stream の reset */
export interface StreamResetEvent {
  /** reset を受け取った時刻 (壁時計、Unix epoch ミリ秒) */
  readonly wallClockMs: number;
  /** stream の Group ID と Subgroup ID (10 進の文字列)。Subgroup ID が未確定なら null */
  readonly groupId: string;
  readonly subgroupId: string | null;
  /** RESET_STREAM の error code (draft-ietf-moq-transport-23 Section 12.5)。無ければ null */
  readonly errorCode: number | null;
}

/**
 * Object の欠落に関わる 1 件。Subgroup の stream の reset と、Object が届かなかったことに
 * よる止まり (loss) を時刻順に並べる
 */
export type LossEvent =
  | { readonly kind: "streamReset"; readonly event: StreamResetEvent }
  | { readonly kind: "lossStall"; readonly event: StallEvent };

// 購読ごとの開始時刻を同じページの performance.now() で記録する。表示と違い、
// 基準の共有は統計を発行した時点の観測であり、実際に遷移した時刻ではない。
interface PlayoutStartup {
  firstObjectAtMs: number | null;
  firstOutputAtMs: number | null;
  caughtUpAtMs: number | null;
  firstDisplayAtMs: number | null;
  firstSharedAtMs: number | null;
  sharingSinceMs: number | null;
  /** 最後に共有の有無を観測した時刻。統計を読み出すだけでは更新しない。 */
  sampledAtMs: number | null;
}

/** 観測区間内に終わった最長の間隔と、最後の更新からの経過時間を分ける。 */
interface FrameProgress {
  /** 同じ時刻でも別の Object / 描画ならそれぞれ数える。 */
  readonly count: number;
  readonly maxGapMs: number | null;
  /** 最長の間隔が終わったページ上の時刻。同じ長さなら最初の終端を返す。 */
  readonly maxGapEndMs: number | null;
  readonly pendingMs: number | null;
}

/** 同じページの時計で、到着と描画を同じ区間 (fromMs, atMs] に揃える。 */
export interface VideoContinuity {
  readonly fromMs: number;
  readonly atMs: number;
  readonly arrival: FrameProgress;
  readonly display: FrameProgress;
}

/**
 * 単調増加する時刻の分布を扱う TimedValues と違い、逆順の到着も挿入する。
 * 窓の直前の 1 件も保持し、観測区間をまたぐ停止を途中から数えない。
 */
class FrameTimes {
  private readonly times: number[] = [];

  record(atMs: number): void {
    // 再配信の引き継ぎで受信順が戻る場合だけ挿入位置を遡る。描画は常に末尾に並ぶ。
    let index = this.times.length;
    while (index > 0 && (this.times[index - 1] ?? atMs) > atMs) index--;
    if (index === this.times.length) this.times.push(atMs);
    else this.times.splice(index, 0, atMs);
  }

  prune(fromMs: number): void {
    let index = 0;
    while (index + 1 < this.times.length && (this.times[index + 1] ?? Infinity) <= fromMs) index++;
    if (index > 0) this.times.splice(0, index);
  }

  measure(fromMs: number, atMs: number): FrameProgress {
    let count = 0;
    let previous: number | null = null;
    let maxGapMs: number | null = null;
    let maxGapEndMs: number | null = null;
    for (const time of this.times) {
      if (time > atMs) break;
      if (time > fromMs) {
        count++;
        if (previous !== null && (maxGapMs === null || time - previous > maxGapMs)) {
          maxGapMs = time - previous;
          maxGapEndMs = time;
        }
      }
      previous = time;
    }
    return { count, maxGapMs, maxGapEndMs, pendingMs: previous === null ? null : atMs - previous };
  }

  clear(): void {
    this.times.length = 0;
  }
}

/** 統計の値 */
export interface PlayoutTimingSnapshot {
  /** 映像の開始と A/V の基準共有。分布の窓を過ぎても購読中は残す。 */
  readonly startup: Readonly<PlayoutStartup>;
  /** 直近の窓での映像の到着と描画の連続性 */
  readonly continuity: VideoContinuity;
  /**
   * 到着の揺らぎ。到着時刻 - メディア時刻 (LOC TIMESTAMP) の、窓の中の最小値からの差。
   * 送信側と受信側の時計のずれに依らない。relay の cache replay で描かないフレームも
   * 含むため、購読の直後は大きくなる
   */
  readonly arrivalJitterMs: TimingSummary | null;
  /**
   * 到着した全フレームの遅延。受信側の壁時計 - 送信側の壁時計の LOC TIMESTAMP。
   * Timescale の無い (壁時計の) TIMESTAMP だけで求める。別のマシンでは時計のずれを含む。
   * relay の cache replay で描かないフレームも含むため、購読の直後は実際の再生の遅延より
   * 大きい。描いたフレームの遅延は `latencyBreakdown.displayLatency` を使う
   */
  readonly latencyMs: TimingSummary | null;
  /** 復号時間。decoder に渡してから出力されるまで */
  readonly decodeTimeMs: TimingSummary | null;
  /** 表示間隔 */
  readonly displayIntervalMs: TimingSummary | null;
  /** 直近 1 秒に描いたフレーム数 */
  readonly displayFps: number;
  /** 表示間隔がフレーム間隔の 1.5 倍を超えた回数 (累積) */
  readonly displayStalls: number;
  /** 止まりとみなした表示間隔の合計 (ミリ秒、累積) */
  readonly displayStallMs: number;
  /** 表示キューがあふれて捨てたフレーム数 (累積) */
  readonly displayQueueDrops: number;
  /**
   * jitter buffer の現在の再生遅延 (ミリ秒)。jitter buffer が働いていない
   * (無効 / 壁時計の TIMESTAMP のフレームがまだ無い) ときは null
   */
  readonly playoutDelayMs: number | null;
  /**
   * 提示しなかったフレーム数 (累積)。表示時刻を過ぎたフレームと、同じ表示周期に重なって
   * 提示できなかったフレームを含む
   */
  readonly lateFramesDropped: number;
  /** 原因ごとの止まりの回数と時間 (累積)。和は displayStalls / displayStallMs に一致する */
  readonly stallCauses: Readonly<Record<StallCause, StallCauseTotal>>;
  /** 直近の止まり (古い順、最大 `MAX_RECENT_STALLS` 回) */
  readonly recentStalls: readonly StallEvent[];
  /** Group の中の Object ID の飛びで届かなかった Object の数 (累積) */
  readonly missingObjects: number;
  /** Group ID の飛びで届かなかった Group の数 (累積) */
  readonly missingGroups: number;
  /** RESET_STREAM で終わった Subgroup の stream の数 (累積) */
  readonly subgroupStreamResets: number;
  /**
   * RESET_STREAM で終わった Subgroup の stream の数を error code ごとに数えた値 (累積)。
   * キーは `formatStreamResetCode` の文字列
   */
  readonly subgroupStreamResetsByCode: Readonly<Record<string, number>>;
  /** 直近の reset と欠落の止まり (古い順、最大 `MAX_RECENT_LOSS_EVENTS` 件) */
  readonly recentLossEvents: readonly LossEvent[];
  /**
   * 描いたフレームの区間ごとの遅延 (latencyBreakdown.ts の区間)。フレームごとに、到着・保留・
   * 復号待ち・復号・表示待ちの和が表示の遅延になる。到着と表示の遅延は壁時計の TIMESTAMP の
   * フレームだけで求め、別のマシンでは時計のずれを含む
   */
  readonly latencyBreakdown: Readonly<Record<LatencySegment, TimingSummary | null>>;
  /**
   * Group の切り替えの保留が、前の Group の stream の終わりを待たずに上限の時間で
   * 解けた回数 (累積)
   */
  readonly groupSwitchHoldExpirations: number;
}

/** どの原因も 0 回の累積 */
function emptyStallCauses(): Record<StallCause, StallCauseTotal> {
  const totals = {} as Record<StallCause, StallCauseTotal>;
  for (const cause of STALL_CAUSES) {
    totals[cause] = { count: 0, ms: 0 };
  }
  return totals;
}

/** どの区間も記録が無いときの区間ごとの遅延 */
function emptyLatencyBreakdown(): Record<LatencySegment, TimingSummary | null> {
  const breakdown = {} as Record<LatencySegment, TimingSummary | null>;
  for (const segment of LATENCY_SEGMENTS) {
    breakdown[segment] = null;
  }
  return breakdown;
}

/** 何も記録していないときの統計 */
export const EMPTY_PLAYOUT_TIMING: PlayoutTimingSnapshot = {
  continuity: {
    fromMs: 0,
    atMs: 0,
    arrival: { count: 0, maxGapMs: null, maxGapEndMs: null, pendingMs: null },
    display: { count: 0, maxGapMs: null, maxGapEndMs: null, pendingMs: null },
  },
  startup: {
    firstObjectAtMs: null,
    firstOutputAtMs: null,
    caughtUpAtMs: null,
    firstDisplayAtMs: null,
    firstSharedAtMs: null,
    sharingSinceMs: null,
    sampledAtMs: null,
  },
  arrivalJitterMs: null,
  latencyMs: null,
  decodeTimeMs: null,
  displayIntervalMs: null,
  displayFps: 0,
  displayStalls: 0,
  displayStallMs: 0,
  displayQueueDrops: 0,
  playoutDelayMs: null,
  lateFramesDropped: 0,
  stallCauses: emptyStallCauses(),
  recentStalls: [],
  missingObjects: 0,
  missingGroups: 0,
  subgroupStreamResets: 0,
  subgroupStreamResetsByCode: {},
  recentLossEvents: [],
  latencyBreakdown: emptyLatencyBreakdown(),
  groupSwitchHoldExpirations: 0,
};

/**
 * 1 回の止まりを 1 行の文字列にする
 *
 * 時刻は UTC の ISO 8601 (ミリ秒まで) にする。relay のログと突き合わせるときに時差で
 * 迷わないため
 */
export function formatStallEvent(stall: StallEvent): string {
  const position =
    stall.groupId === null || stall.objectId === null
      ? "position=-"
      : `group=${stall.groupId} object=${stall.objectId}`;
  return [
    new Date(stall.wallClockMs).toISOString(),
    stall.cause,
    `${Math.round(stall.durationMs)} ms`,
    position,
    `step=${Math.round(stall.mediaStepMs)} ms`,
  ].join(" ");
}

/**
 * code の一覧から「名前 (16 進の値)」にする
 *
 * 名前が無い値は名前を付けず 16 進の値だけにする
 */
function formatCodeName(code: number, names: Record<string, number>): string {
  const hex = `0x${code.toString(16)}`;
  for (const [name, value] of Object.entries(names)) {
    if (value === code) {
      return `${name} (${hex})`;
    }
  }
  return hex;
}

/**
 * RESET_STREAM の error code を「名前 (16 進の値)」にする
 *
 * 名前は draft-ietf-moq-transport-23 Section 12.5 の code の名前である。未知の値は名前を
 * 付けず 16 進の値だけにし、code が無ければ "no code" にする
 */
export function formatStreamResetCode(errorCode: number | null): string {
  if (errorCode === null) {
    return "no code";
  }
  return formatCodeName(errorCode, DataStreamErrorCode);
}

/**
 * PUBLISH_DONE の status code を「名前 (16 進の値)」にする
 *
 * 名前は draft-ietf-moq-transport-23 Section 12.4 の Status Code の名前である。未知の値は
 * 名前を付けず 16 進の値だけにする (受信側では Section 13 により未知の code は
 * INTERNAL_ERROR に正規化されるため、通常は名前が付く)
 */
export function formatPublishDoneStatusCode(statusCode: number): string {
  return formatCodeName(statusCode, PublishDoneStatusCode);
}

/**
 * reset と欠落の止まりの 1 件を 1 行の文字列にする
 *
 * 時刻は UTC の ISO 8601 (ミリ秒まで) にする。欠落の止まりは `formatStallEvent` と同じ形にする
 */
export function formatLossEvent(lossEvent: LossEvent): string {
  if (lossEvent.kind === "lossStall") {
    return formatStallEvent(lossEvent.event);
  }
  const reset = lossEvent.event;
  return [
    new Date(reset.wallClockMs).toISOString(),
    "stream reset",
    `group=${reset.groupId}`,
    `subgroup=${reset.subgroupId ?? "-"}`,
    `code=${formatStreamResetCode(reset.errorCode)}`,
  ].join(" ");
}

/**
 * 映像の到着・復号・表示と A/V の基準共有の時刻を記録し、統計を求める
 */
export class PlayoutTimingStats {
  private startup: PlayoutStartup = { ...EMPTY_PLAYOUT_TIMING.startup };
  private readonly windowMs: number;
  private readonly timeOriginMs: number;
  // 到着時刻 - メディア時刻 (ミリ秒)
  private readonly lateness = new TimedValues();
  // 受信側の壁時計 - 送信側の壁時計の TIMESTAMP (ミリ秒)
  private readonly latency = new TimedValues();
  private readonly decodeTimes = new TimedValues();
  // decoder に渡したフレームの timestamp (マイクロ秒) と渡した時刻 (ミリ秒)。
  // 挿入順 (渡した順) に並ぶ
  private decodeStarts = new Map<number, number>();
  private readonly displayIntervals = new TimedValues();
  // 続けて描いたフレームのメディア時刻の差 (ミリ秒)。フレーム間隔を求めるために使う
  private readonly frameSteps = new TimedValues();
  private readonly arrivals = new FrameTimes();
  private readonly displays = new FrameTimes();
  private lastDisplay: { nowMs: number; timestampMicros: number } | null = null;
  private displayStalls = 0;
  private displayStallMs = 0;
  private displayQueueDrops = 0;
  private playoutDelayMs: number | null = null;
  private lateFramesDropped = 0;
  // フレームごとの受け取りから表示までの記録と、受信の欠け
  private readonly stalls: StallAnalyzer;
  private stallCauses = emptyStallCauses();
  private recentStalls: StallEvent[] = [];
  private subgroupStreamResetsByCode: Record<string, number> = {};
  private recentLossEvents: LossEvent[] = [];
  private groupSwitchHoldExpirations = 0;
  // 描いたフレームの区間ごとの遅延
  private readonly breakdown: LatencyBreakdown;

  /**
   * @param windowMs - 分布を求める直近の窓 (ミリ秒)。止まりの原因を決めるフレームの記録も
   *   この間残す
   * @param timeOriginMs - `performance.timeOrigin`。止まりの時刻を壁時計に換算する
   */
  constructor(windowMs: number = PLAYOUT_TIMING_WINDOW_MS, timeOriginMs = 0) {
    this.windowMs = windowMs;
    this.timeOriginMs = timeOriginMs;
    this.stalls = new StallAnalyzer(windowMs);
    this.breakdown = new LatencyBreakdown(windowMs, timeOriginMs);
  }

  /**
   * 映像の Object の到着を記録する
   *
   * @param receivedAtMs - 到着した時刻 (`performance.now()`)
   * @param timestampMicros - Object の LOC TIMESTAMP (マイクロ秒)
   * @param wallClockNowMs - 到着した時刻の壁時計 (`performance.timeOrigin + performance.now()`)。
   *   TIMESTAMP が壁時計でない (Timescale がある) ときは null を渡し、遅延を求めない
   * @param recordedAtMs - 窓への登録時刻。再配信から受信順と異なる順序で解放された場合に指定する
   */
  recordArrival(
    receivedAtMs: number,
    timestampMicros: number,
    wallClockNowMs: number | null,
    recordedAtMs = receivedAtMs,
  ): void {
    this.breakdown.recordReceived(
      timestampMicros,
      receivedAtMs,
      wallClockNowMs !== null,
      recordedAtMs,
    );
    this.lateness.push(recordedAtMs, receivedAtMs - timestampMicros / 1_000);
    if (wallClockNowMs !== null) {
      this.latency.push(recordedAtMs, wallClockNowMs - timestampMicros / 1_000);
    }
  }

  /**
   * 映像の Object を受け取ったことを記録する (止まりの原因と受信の欠けに使う)
   *
   * @param subgroupId - Object が届いた Subgroup の ID。stream で届かない Object
   *   (Datagram) は undefined
   * @param timestampMicros - Object の TIMESTAMP (マイクロ秒)。無ければ null
   * @param receivedAtMs - 受け取った時刻 (`performance.now()`)
   * @param recordedAtMs - 窓への登録時刻
   */
  recordObjectReceived(
    position: ObjectPosition,
    subgroupId: bigint | undefined,
    timestampMicros: number | null,
    receivedAtMs: number,
    recordedAtMs = receivedAtMs,
  ): void {
    // 引き継ぎでは先着した差分がキーより後に記録されることがある。
    this.startup.firstObjectAtMs = Math.min(
      this.startup.firstObjectAtMs ?? receivedAtMs,
      receivedAtMs,
    );
    this.arrivals.record(receivedAtMs);
    this.stalls.recordReceived(position, subgroupId, timestampMicros, receivedAtMs, recordedAtMs);
  }

  /** 先着分は受信位置だけを記録する。解放されるまでは表示経路の遅延に混ぜない。 */
  recordLeadingObjectReceived(position: ObjectPosition): void {
    this.stalls.recordLeadingObjectReceived(position);
  }

  /** 映像の Object が Group の切り替えの保留から出たことを記録する */
  recordObjectReleased(timestampMicros: number, nowMs: number): void {
    this.stalls.recordReleased(timestampMicros, nowMs);
    this.breakdown.recordReleased(timestampMicros, nowMs);
  }

  /** 映像の Object を復号せずに捨てたことを記録する */
  recordDiscarded(timestampMicros: number): void {
    this.stalls.recordDiscarded(timestampMicros);
  }

  /**
   * Subgroup の stream の終わりを記録する
   *
   * @param errorCode - RESET_STREAM の error code。FIN のときと、code が無いときは null
   * @param nowMs - 終わりを受け取った時刻 (`performance.now()`)
   */
  recordSubgroupEnd(
    groupId: bigint,
    subgroupId: bigint | undefined,
    reason: "fin" | "reset",
    errorCode: number | null,
    nowMs: number,
  ): void {
    this.stalls.recordSubgroupEnd(groupId, subgroupId, reason);
    if (reason !== "reset") {
      return;
    }
    const label = formatStreamResetCode(errorCode);
    this.subgroupStreamResetsByCode[label] = (this.subgroupStreamResetsByCode[label] ?? 0) + 1;
    this.pushLossEvent({
      kind: "streamReset",
      event: {
        wallClockMs: this.timeOriginMs + nowMs,
        groupId: groupId.toString(),
        subgroupId: subgroupId === undefined ? null : subgroupId.toString(),
        errorCode,
      },
    });
  }

  /** Group の切り替えの保留が上限の時間で解けたことを記録する */
  recordGroupSwitchHoldExpired(): void {
    this.groupSwitchHoldExpirations++;
  }

  /**
   * フレームを decoder に渡したことを記録する
   *
   * 出力されなかったフレームの記録が残り続けないよう、窓より古い記録を捨てる。
   */
  recordDecodeStart(nowMs: number, timestampMicros: number): void {
    this.stalls.recordDecodeStart(timestampMicros);
    this.breakdown.recordDecodeStart(timestampMicros, nowMs);
    const minAtMs = nowMs - this.windowMs;
    for (const [timestamp, startMs] of this.decodeStarts) {
      if (startMs >= minAtMs) {
        break;
      }
      this.decodeStarts.delete(timestamp);
    }
    // 同じ timestamp を渡し直したときは新しい記録にし、挿入順の末尾へ移す
    this.decodeStarts.delete(timestampMicros);
    this.decodeStarts.set(timestampMicros, nowMs);
  }

  /**
   * decoder がフレームを出力したことを記録する。同じ timestamp の開始との差を復号時間にする
   */
  recordDecodeOutput(nowMs: number, timestampMicros: number): void {
    this.startup.firstOutputAtMs ??= nowMs;
    this.stalls.recordDecodeOutput(timestampMicros, nowMs);
    this.breakdown.recordDecodeOutput(timestampMicros, nowMs);
    const startMs = this.decodeStarts.get(timestampMicros);
    if (startMs === undefined) {
      return;
    }
    this.decodeStarts.delete(timestampMicros);
    this.decodeTimes.push(nowMs, nowMs - startMs);
  }

  /** 映像がライブの境界を越えた、または境界が無いと確定した時刻。音声の境界とは別に扱う。 */
  recordVideoCaughtUp(nowMs: number): void {
    this.startup.caughtUpAtMs ??= nowMs;
  }

  /** 基準を初めて共有した時刻と、現在の連続した共有が始まった時刻を分ける。 */
  recordBaseSharing(nowMs: number, sharing: boolean): void {
    this.startup.sampledAtMs = nowMs;
    if (sharing) {
      this.startup.firstSharedAtMs ??= nowMs;
      this.startup.sharingSinceMs ??= nowMs;
    } else {
      this.startup.sharingSinceMs = null;
    }
  }

  /**
   * フレームを描いたことを記録する
   *
   * 直前に描いたフレームからの表示間隔が、フレーム間隔 (窓の中の、続けて描いたフレームの
   * メディア時刻の差の中央値) の 1.5 倍を超えたら止まりとして数え、原因を 1 つ決める。
   * フレーム間隔はこの表示より前の値から求める。
   *
   * @param presentationMs - jitter buffer の表示時刻 (`performance.now()` の時間軸)。
   *   jitter buffer が表示時刻を決めずに描いたときは null
   * @returns 止まりとして数えたときはその止まり。数えなければ null
   */
  recordDisplay(
    nowMs: number,
    timestampMicros: number,
    presentationMs: number | null = null,
  ): StallEvent | null {
    this.startup.firstDisplayAtMs ??= nowMs;
    this.stalls.recordDisplayed(timestampMicros, presentationMs);
    this.breakdown.recordDisplayed(timestampMicros, nowMs);
    const previous = this.lastDisplay;
    let stall: StallEvent | null = null;
    if (previous !== null) {
      const intervalMs = nowMs - previous.nowMs;
      this.frameSteps.prune(nowMs - this.windowMs);
      const frameIntervalMs = summarizeTimings(this.frameSteps.current())?.p50;
      if (frameIntervalMs !== undefined && intervalMs > frameIntervalMs * DISPLAY_STALL_FACTOR) {
        this.displayStalls++;
        this.displayStallMs += intervalMs;
        stall = this.recordStall(previous, nowMs, timestampMicros, intervalMs, frameIntervalMs);
      }
      this.displayIntervals.push(nowMs, intervalMs);
      const stepMs = (timestampMicros - previous.timestampMicros) / 1_000;
      // メディア時刻が進んでいない (同じフレーム、巻き戻り) 差はフレーム間隔に含めない
      if (stepMs > 0) {
        this.frameSteps.push(nowMs, stepMs);
      }
    }
    this.displays.record(nowMs);
    this.lastDisplay = { nowMs, timestampMicros };
    return stall;
  }

  /** 表示キューがあふれてフレームを捨てたことを記録する */
  recordQueueDrop(timestampMicros: number): void {
    this.displayQueueDrops++;
    this.stalls.recordQueueDropped(timestampMicros);
  }

  /**
   * jitter buffer が間に合わなかったフレームを捨てたことを記録する
   *
   * @param presentationMs - 捨てたフレームの表示時刻 (`performance.now()` の時間軸)
   */
  recordLateDrop(timestampMicros: number, presentationMs: number): void {
    this.lateFramesDropped++;
    this.stalls.recordLateDropped(timestampMicros, presentationMs);
  }

  /** jitter buffer の現在の再生遅延を記録する (働いていなければ null) */
  recordPlayoutDelay(delayMs: number | null): void {
    this.playoutDelayMs = delayMs;
  }

  /** 統計の発行を待たずに指定区間を読む。保持期間を超えた場合は実際の開始時刻を返す。 */
  videoContinuity(sinceMs: number, atMs: number): VideoContinuity {
    const fromMs = Math.max(0, atMs - this.windowMs, sinceMs);
    return {
      fromMs,
      atMs,
      arrival: this.arrivals.measure(fromMs, atMs),
      display: this.displays.measure(fromMs, atMs),
    };
  }

  /**
   * 統計を求める
   *
   * @param nowMs - 最後の記録以降の現在時刻 (`performance.now()`)。窓はこの時刻から遡る
   */
  snapshot(nowMs: number): PlayoutTimingSnapshot {
    const gaps = this.stalls.receptionGaps();
    const minAtMs = nowMs - this.windowMs;
    for (const series of [
      this.lateness,
      this.latency,
      this.decodeTimes,
      this.displayIntervals,
      this.frameSteps,
      this.arrivals,
    ]) {
      series.prune(minAtMs);
    }
    // 連続性の窓を短くしても、表示 fps の 1 秒分は残す。
    const fpsFromMs = nowMs - DISPLAY_FPS_WINDOW_MS;
    this.displays.prune(Math.min(minAtMs, fpsFromMs));
    const lateness = this.lateness.current();
    const earliest = Math.min(...lateness);
    const breakdownValues = this.breakdown.current(nowMs);
    const latencyBreakdown = emptyLatencyBreakdown();
    for (const segment of LATENCY_SEGMENTS) {
      latencyBreakdown[segment] = summarizeTimings(breakdownValues[segment]);
    }
    return {
      startup: { ...this.startup },
      continuity:
        this.startup.firstObjectAtMs === null && this.startup.firstDisplayAtMs === null
          ? EMPTY_PLAYOUT_TIMING.continuity
          : this.videoContinuity(minAtMs, nowMs),
      arrivalJitterMs: summarizeTimings(lateness.map((value) => value - earliest)),
      latencyMs: summarizeTimings(this.latency.current()),
      decodeTimeMs: summarizeTimings(this.decodeTimes.current()),
      displayIntervalMs: summarizeTimings(this.displayIntervals.current()),
      displayFps: this.displays.measure(fpsFromMs, nowMs).count,
      displayStalls: this.displayStalls,
      displayStallMs: this.displayStallMs,
      displayQueueDrops: this.displayQueueDrops,
      playoutDelayMs: this.playoutDelayMs,
      lateFramesDropped: this.lateFramesDropped,
      stallCauses: { ...this.stallCauses },
      recentStalls: [...this.recentStalls],
      missingObjects: gaps.missingObjects,
      missingGroups: gaps.missingGroups,
      subgroupStreamResets: gaps.subgroupStreamResets,
      subgroupStreamResetsByCode: { ...this.subgroupStreamResetsByCode },
      recentLossEvents: [...this.recentLossEvents],
      latencyBreakdown,
      groupSwitchHoldExpirations: this.groupSwitchHoldExpirations,
    };
  }

  /** 記録をすべて捨てて初期状態に戻す */
  reset(): void {
    this.startup = { ...EMPTY_PLAYOUT_TIMING.startup };
    this.lateness.clear();
    this.latency.clear();
    this.decodeTimes.clear();
    this.decodeStarts = new Map();
    this.displayIntervals.clear();
    this.frameSteps.clear();
    this.arrivals.clear();
    this.displays.clear();
    this.lastDisplay = null;
    this.displayStalls = 0;
    this.displayStallMs = 0;
    this.displayQueueDrops = 0;
    this.playoutDelayMs = null;
    this.lateFramesDropped = 0;
    this.stalls.reset();
    this.stallCauses = emptyStallCauses();
    this.recentStalls = [];
    this.subgroupStreamResetsByCode = {};
    this.recentLossEvents = [];
    this.groupSwitchHoldExpirations = 0;
    this.breakdown.reset();
  }

  /** reset と欠落の止まりの一覧に加え、上限を超えたら古い方から捨てる */
  private pushLossEvent(lossEvent: LossEvent): void {
    this.recentLossEvents.push(lossEvent);
    if (this.recentLossEvents.length > MAX_RECENT_LOSS_EVENTS) {
      this.recentLossEvents.shift();
    }
  }

  /**
   * 止まりの原因を決め、原因ごとの累積と直近の止まりに加える
   *
   * 通常の復号時間は窓の中の復号時間の中央値とする (受け取りが表示の時刻に間に合ったかは、
   * 復号にかかる時間を見込んで決める)
   */
  private recordStall(
    previous: { nowMs: number; timestampMicros: number },
    nowMs: number,
    timestampMicros: number,
    intervalMs: number,
    frameIntervalMs: number,
  ): StallEvent {
    this.decodeTimes.prune(nowMs - this.windowMs);
    const typicalDecodeMs = summarizeTimings(this.decodeTimes.current())?.p50 ?? 0;
    const cause = this.stalls.classify(
      { timestampMicros: previous.timestampMicros, displayedAtMs: previous.nowMs },
      { timestampMicros, displayedAtMs: nowMs },
      frameIntervalMs * DISPLAY_STALL_FACTOR,
      typicalDecodeMs,
    );
    const total = this.stallCauses[cause];
    this.stallCauses[cause] = { count: total.count + 1, ms: total.ms + intervalMs };
    const position = this.stalls.positionOf(timestampMicros);
    const stall: StallEvent = {
      wallClockMs: this.timeOriginMs + nowMs,
      durationMs: intervalMs,
      cause,
      groupId: position === null ? null : position.groupId.toString(),
      objectId: position === null ? null : position.objectId.toString(),
      mediaStepMs: (timestampMicros - previous.timestampMicros) / 1_000,
    };
    this.recentStalls.push(stall);
    if (this.recentStalls.length > MAX_RECENT_STALLS) {
      this.recentStalls.shift();
    }
    if (cause === "loss") {
      this.pushLossEvent({ kind: "lossStall", event: stall });
    }
    return stall;
  }
}
