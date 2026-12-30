/**
 * パケットレベル jitter buffer が、任意の到着順とタイミングでも順序・上限・件数を保つこと
 *
 * 実クラスへ差し替え可能な時計とタイマーを渡す。生成したすべてのパケットは、
 * 復号へ渡す・保持する・遅着で捨てる・上限超過で捨てるのどれかに必ず数えられる。
 */
import { assert } from "vite-plus/test";
import { test, fc } from "@fast-check/vitest";
import { AudioJitterBuffer, type AudioJitterBufferStats } from "./audioJitterBuffer";

/** 差し替え可能な決定的な時計とタイマー */
class ManualClock {
  nowMs = 0;
  private readonly timers: { atMs: number; callback: () => void; id: number }[] = [];
  private nextId = 1;
  now = (): number => this.nowMs;
  setTimer = (callback: () => void, delayMs: number): unknown => {
    const id = this.nextId++;
    this.timers.push({ atMs: this.nowMs + Math.max(0, delayMs), callback, id });
    return id;
  };
  clearTimer = (timer: unknown): void => {
    const index = this.timers.findIndex((entry) => entry.id === timer);
    if (index !== -1) this.timers.splice(index, 1);
  };
  advanceTo(targetMs: number): void {
    this.nowMs = Math.max(this.nowMs, targetMs);
    for (;;) {
      const due = this.timers
        .filter((entry) => entry.atMs <= this.nowMs)
        .sort((left, right) => left.atMs - right.atMs)[0];
      if (due === undefined) return;
      this.timers.splice(this.timers.indexOf(due), 1);
      due.callback();
    }
  }
}

const operationArbitrary = fc.record({
  timestampMs: fc.integer({ min: 0, max: 2_000 }),
  arrivalMs: fc.integer({ min: 0, max: 2_000 }),
  bytes: fc.integer({ min: 1, max: 400 }),
});

test.prop([fc.array(operationArbitrary, { minLength: 1, maxLength: 80 })])(
  "任意の到着列でも順序・上限・件数の不変条件を保つ",
  (operations) => {
    const clock = new ManualClock();
    const maxQueuedPackets = 8;
    const maxQueuedBytes = 1_200;
    const decodedTimestamps: number[] = [];
    const buffer = new AudioJitterBuffer<number>({
      targetPerformanceMs: (timestampMicros) => timestampMicros / 1_000 + 100,
      decode: (packet) => {
        decodedTimestamps.push(packet.timestampMicros);
        return true;
      },
      nowMs: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      maxQueuedPackets,
      maxQueuedBytes,
      maxInFlight: 4,
      decodeLeadMs: 25,
    });
    let inserted = 0;
    for (const [index, operation] of operations.entries()) {
      clock.advanceTo(operation.arrivalMs);
      buffer.insert({
        timestampMicros: operation.timestampMs * 1_000,
        arrivalWallClockMs: operation.arrivalMs,
        bytes: operation.bytes,
        value: index,
      });
      inserted++;
      // 復号の出力を 1 件ずつ返し、次のパケットを復号させる
      while (buffer.snapshot().inFlight > 0) buffer.noteDecoded();
      const stats: AudioJitterBufferStats = buffer.snapshot();
      assert.isAtMost(stats.queuedPackets, maxQueuedPackets);
      assert.isAtMost(stats.queuedBytes, maxQueuedBytes);
      assert.equal(
        stats.submitted + stats.queuedPackets + stats.droppedLate + stats.droppedOverflow,
        inserted,
        "すべてのパケットが復号・保持・破棄のどれかに数えられること",
      );
      for (let i = 1; i < decodedTimestamps.length; i++) {
        assert.isAbove(
          decodedTimestamps[i] ?? 0,
          decodedTimestamps[i - 1] ?? 0,
          "復号へ渡す時刻が厳密に増加すること",
        );
      }
    }
    // 十分に時間を進めて flush すると、保持分はすべて後始末される
    clock.advanceTo(10_000);
    buffer.flush();
    while (buffer.snapshot().inFlight > 0) buffer.noteDecoded();
    const finalStats = buffer.snapshot();
    assert.equal(finalStats.queuedPackets, 0);
    assert.equal(finalStats.queuedBytes, 0);
    assert.equal(
      finalStats.submitted + finalStats.droppedLate + finalStats.droppedOverflow,
      inserted,
    );
  },
);
