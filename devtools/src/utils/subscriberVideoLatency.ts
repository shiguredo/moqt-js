import type { TimingSummary } from "../../../src/playout/timingSummary.ts";
import type { PlayoutTimingSnapshot } from "./playoutTimingStats";

/**
 * 映像カードと Playback Timing に出す再生の遅延
 *
 * 受信した全フレームの到着遅延 (`latencyMs`) ではなく、実際に描いたフレームの
 * TIMESTAMP から表示までの遅延 (`latencyBreakdown.displayLatency`) を返す。
 * relay の cache replay のフレームは意図的に描かないため、`latencyMs` は購読の
 * 直後に実際の再生の遅延より大きく見える。表示に使う値は描いたフレームだけで求める。
 *
 * `latencyMs` は到着したフレームの経路の遅延を見るための参考値であり、
 * Playback Timing では `arrivalLatency` として別に表示する。
 */
export function subscriberVideoLatency(timing: PlayoutTimingSnapshot): TimingSummary | null {
  return timing.latencyBreakdown.displayLatency;
}
