import { assert, test } from "vite-plus/test";
import { EMPTY_PLAYOUT_TIMING } from "./playoutTimingStats";
import { subscriberVideoLatency } from "./subscriberVideoLatency";

test("subscriberVideoLatency: 全受信フレームの到着遅延ではなく、描いたフレームの遅延を返す", () => {
  // 購読の直後は relay の cache replay のフレームが latencyMs を押し上げる。
  // 表示に使うのは、実際に描いたフレームの displayLatency である。
  const timing = {
    ...EMPTY_PLAYOUT_TIMING,
    latencyMs: { p50: 1628, p95: 3510, max: 4000 },
    latencyBreakdown: {
      ...EMPTY_PLAYOUT_TIMING.latencyBreakdown,
      displayLatency: { p50: 71, p95: 100, max: 120 },
    },
  };

  assert.deepEqual(subscriberVideoLatency(timing), { p50: 71, p95: 100, max: 120 });
});

test("subscriberVideoLatency: 描いたフレームが無ければ null", () => {
  // 表示が始まる前は、到着の記録だけがあっても再生の遅延は無い。
  const timing = {
    ...EMPTY_PLAYOUT_TIMING,
    latencyMs: { p50: 1628, p95: 3510, max: 4000 },
  };

  assert.isNull(subscriberVideoLatency(timing));
});
