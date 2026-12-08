/**
 * AudioDecodeOrder の Property-Based Tests
 *
 * 音声が Group ごとに 1 Object (Object ID 0) で届く配置
 * (draft-ietf-moq-loc-05 §4.1 の例) と、その中で起きる到着順の逆転を生成し、
 * 復号へ渡す順序と件数の保存を確かめる。実時間は使わず、すべての受信とタイマーに
 * 明示の時刻を与える。
 *
 * - 復号へ渡す Object の位置は単調に増える (復号器の状態を巻き戻さない)
 * - 各 Object は高々 1 回だけ復号・破棄・明示破棄になり、保留は上限件数を超えない
 * - decoder に入らない Object を復号へ渡さない
 * - 再生締切の問い合わせは、直前と一つ先の Group がともに通常の Object ID 0 で、
 *   Group の差が正確に 2 のときだけ行う
 * - 設定の切り替えで保留だけを破棄しても、復号へ渡した位置は巻き戻らない
 * - 隣接する一組の逆転は、欠けた一件が保留の上限以内に届けば媒体順で全て復号へ渡し、
 *   締切を過ぎても保留を解放する前なら先に戻す。解放後は先に進めた側だけを渡して
 *   遅着を復号しない
 *
 * 個別の境界 (重複、容量、flush、discardPending、reset) は
 * audioDecodeOrder.test.ts の単体テストが固定する。
 */

import { assert, test } from "vite-plus/test";
import { fc } from "@fast-check/vitest";
import type { MoqtObject } from "../dataStream";
import { ObjectStatus, type Location } from "../message";
import {
  AUDIO_DECODE_ORDER_MAX_HOLD_MS,
  AUDIO_DECODE_ORDER_MAX_PENDING_PACKETS,
  AudioDecodeOrderCore,
} from "./audioDecodeOrder";

/** テストで扱う音声 Object。id は同じ Location の重複を区別するために付ける */
interface TestPacket {
  readonly object: MoqtObject;
  readonly id: number;
}

interface DeadlineCall {
  readonly previous: Location;
  readonly next: MoqtObject;
}

interface Recorder {
  readonly order: AudioDecodeOrderCore<TestPacket>;
  readonly calls: DeadlineCall[];
  readonly submitted: TestPacket[];
  readonly discarded: TestPacket[];
}

/** テスト用の Object を作る */
function packet(
  id: number,
  groupId: bigint,
  objectId: bigint,
  status: ObjectStatus,
  payloadBytes: number,
): TestPacket {
  return {
    id,
    object: { groupId, objectId, status, payload: new Uint8Array(payloadBytes) },
  };
}

/** 明示の時刻で駆動する core と、その記録を作る */
function createRecorder(
  deadlineImpl: (previous: Location, next: MoqtObject) => number | null,
): Recorder {
  const calls: DeadlineCall[] = [];
  const submitted: TestPacket[] = [];
  const discarded: TestPacket[] = [];
  const order = new AudioDecodeOrderCore<TestPacket>({
    submit: (item) => {
      submitted.push(item);
    },
    discard: (item) => {
      discarded.push(item);
    },
    deadline: (previous, next) => {
      calls.push({ previous, next });
      return deadlineImpl(previous, next);
    },
  });
  return { order, calls, submitted, discarded };
}

/** decoder に入る Object か (状態付き Object と空 payload は入らない) */
function isDecodable(object: MoqtObject): boolean {
  return object.status === ObjectStatus.NORMAL && object.payload.byteLength > 0;
}

/** Object の位置を比較する */
function compareLocations(left: MoqtObject, right: MoqtObject): number {
  if (left.groupId !== right.groupId) {
    return left.groupId < right.groupId ? -1 : 1;
  }
  if (left.objectId !== right.objectId) {
    return left.objectId < right.objectId ? -1 : 1;
  }
  return 0;
}

/** 保存している Object を検証する */
function verify(
  recorder: Recorder,
  decodablePushCount: number,
  nowMs: number,
  explicitlyDiscardedCount: number,
): void {
  const resolved = new Set<number>();
  let previous: MoqtObject | null = null;
  for (const item of recorder.submitted) {
    if (previous !== null) {
      assert.isBelow(compareLocations(previous, item.object), 0, "復号順を巻き戻さない");
    }
    previous = item.object;
  }
  for (const item of [...recorder.submitted, ...recorder.discarded]) {
    assert.isTrue(isDecodable(item.object), "decoder に入らない Object を渡さない");
    assert.isFalse(resolved.has(item.id), "同じ Object を二度解放しない");
    resolved.add(item.id);
  }
  assert.isAtMost(
    recorder.order.pendingCount,
    AUDIO_DECODE_ORDER_MAX_PENDING_PACKETS,
    "保留は上限件数まで",
  );
  assert.equal(
    recorder.submitted.length +
      recorder.discarded.length +
      recorder.order.pendingCount +
      explicitlyDiscardedCount,
    decodablePushCount,
    "各 Object は一度だけ復号・破棄・保留・明示破棄のいずれかになる",
  );
  const holdDeadlineMs = recorder.order.holdDeadlineMs;
  if (holdDeadlineMs === null) {
    assert.equal(recorder.order.pendingCount, 0);
  } else {
    assert.isAtLeast(recorder.order.pendingCount, 1);
    assert.isAbove(holdDeadlineMs, nowMs, "期限を過ぎた保留を残さない");
    assert.isAtMost(holdDeadlineMs, nowMs + AUDIO_DECODE_ORDER_MAX_HOLD_MS, "保留は上限を超えない");
  }
}

test("任意の到着と時計で、復号へ渡す位置は単調に増え、各 Object は高々一度だけ解放される", () => {
  const statusArbitrary = fc.constantFrom(
    ObjectStatus.NORMAL,
    ObjectStatus.END_OF_GROUP,
    ObjectStatus.END_OF_TRACK,
  );
  const eventArbitrary = fc.oneof(
    fc.record({
      kind: fc.constant("push" as const),
      advanceMs: fc.nat(15),
      groupId: fc.nat(8),
      objectId: fc.nat(2),
      status: statusArbitrary,
      payloadBytes: fc.integer({ min: 1, max: 8 }),
      flushed: fc.boolean(),
    }),
    fc.record({ kind: fc.constant("expire" as const), advanceMs: fc.nat(15) }),
    fc.record({ kind: fc.constant("flush" as const) }),
    fc.record({ kind: fc.constant("discardPending" as const) }),
  );

  fc.assert(
    fc.property(fc.array(eventArbitrary, { maxLength: 120 }), (events) => {
      let nowMs = 0;
      let nextId = 0;
      let decodablePushCount = 0;
      // discardPending で明示的に捨てた保留の件数。復号も遅着も通知されないため、
      // 保存則を確かめるために別に数える。
      let explicitlyDiscardedCount = 0;
      const recorder = createRecorder((_previous, _next) => nowMs + 50);
      for (const event of events) {
        if (event.kind === "push") {
          nowMs += event.advanceMs;
          const item = packet(
            nextId++,
            BigInt(event.groupId),
            BigInt(event.objectId),
            event.status,
            event.payloadBytes,
          );
          // decoder に入らない Object は位置も保留も変えないため、保存の対象にしない。
          if (isDecodable(item.object)) {
            decodablePushCount++;
          }
          recorder.order.push(item, nowMs, event.flushed);
        } else if (event.kind === "expire") {
          nowMs += event.advanceMs;
          recorder.order.expire(nowMs);
        } else if (event.kind === "flush") {
          recorder.order.flush();
        } else {
          // discardPending は保留だけを破棄し、復号へ渡す通知も遅着の通知もしない。
          const hadPending = recorder.order.pendingCount === 1;
          const submittedBefore = recorder.submitted.length;
          const discardedBefore = recorder.discarded.length;
          recorder.order.discardPending();
          assert.equal(recorder.submitted.length, submittedBefore, "明示破棄は復号へ渡さない");
          assert.equal(recorder.discarded.length, discardedBefore, "明示破棄は遅着にしない");
          assert.equal(recorder.order.pendingCount, 0, "明示破棄は保留を残さない");
          assert.isNull(recorder.order.holdDeadlineMs, "明示破棄は解放時刻を残さない");
          if (hadPending) explicitlyDiscardedCount++;
        }
        verify(recorder, decodablePushCount, nowMs, explicitlyDiscardedCount);
      }
      // 再生締切は、一件だけ欠けた音声の配置でだけ問い合わせる。
      for (const { previous, next } of recorder.calls) {
        assert.equal(previous.object, 0n);
        assert.equal(next.objectId, 0n);
        assert.equal(next.status, ObjectStatus.NORMAL);
        assert.isAbove(next.payload.byteLength, 0);
        assert.equal(next.groupId, previous.group + 2n);
      }
    }),
  );
});

/** 一組の隣接逆転と、その遅着の遅れ (ミリ秒) */
const inversionCaseArbitrary = fc.integer({ min: 3, max: 12 }).chain((groupCount) =>
  fc.record({
    groupCount: fc.constant(groupCount),
    inversionIndex: fc.integer({ min: 1, max: groupCount - 2 }),
    lateDelayMs: fc.integer({ min: 0, max: AUDIO_DECODE_ORDER_MAX_HOLD_MS - 1 }),
  }),
);

/**
 * 逆転した Group の到着列を作る
 *
 * Group 0 から `inversionIndex - 1` までを順に届け、その次に `inversionIndex + 1` を
 * 届け、`lateDelayMs` 後に欠けていた `inversionIndex` を届ける。残りはその後ろに続ける。
 */
function pushInvertedArrival(
  recorder: Recorder,
  groupCount: number,
  inversionIndex: number,
  lateDelayMs: number,
  setNow: (timeMs: number) => void,
  expireBeforeMissing = false,
): void {
  let nextId = 0;
  const pushAt = (groupId: number, timeMs: number): void => {
    setNow(timeMs);
    recorder.order.push(packet(nextId++, BigInt(groupId), 0n, ObjectStatus.NORMAL, 1), timeMs);
  };
  for (let groupId = 0; groupId < inversionIndex; groupId += 1) {
    pushAt(groupId, groupId);
  }
  pushAt(inversionIndex + 1, inversionIndex);
  if (expireBeforeMissing) {
    // タイマーが締切で保留を解放した後は、遅着した Object を戻せない。
    const deadline = inversionIndex + AUDIO_DECODE_ORDER_MAX_HOLD_MS;
    setNow(deadline);
    recorder.order.expire(deadline);
  }
  pushAt(inversionIndex, inversionIndex + lateDelayMs);
  for (let groupId = inversionIndex + 2; groupId < groupCount; groupId += 1) {
    pushAt(groupId, inversionIndex + lateDelayMs + (groupId - inversionIndex - 1));
  }
}

test("締切内に届いた隣接逆転は、媒体順で全て復号へ渡す", () => {
  fc.assert(
    fc.property(inversionCaseArbitrary, ({ groupCount, inversionIndex, lateDelayMs }) => {
      let nowMs = 0;
      // 再生締切は保留の上限より先に来ない。欠けは上限の範囲でだけ待つ。
      const recorder = createRecorder((_previous, _next) => nowMs + 60);
      pushInvertedArrival(recorder, groupCount, inversionIndex, lateDelayMs, (timeMs) => {
        nowMs = timeMs;
      });
      assert.deepEqual(
        recorder.submitted.map(({ object }) => object.groupId),
        Array.from({ length: groupCount }, (_, groupId) => BigInt(groupId)),
        "到着が逆転しても復号は媒体順",
      );
      // 欠けた一件を待つ問い合わせは一度だけで、保留は残らない。
      assert.lengthOf(recorder.calls, 1);
      assert.isNull(recorder.order.holdDeadlineMs);
      assert.equal(recorder.order.pendingCount, 0);
    }),
  );
});

test("締切を過ぎた隣接逆転は、先に進めた側だけを渡して遅着を復号しない", () => {
  const lateCaseArbitrary = fc.integer({ min: 3, max: 12 }).chain((groupCount) =>
    fc.record({
      groupCount: fc.constant(groupCount),
      inversionIndex: fc.integer({ min: 1, max: groupCount - 2 }),
      lateDelayMs: fc.integer({
        min: AUDIO_DECODE_ORDER_MAX_HOLD_MS + 1,
        max: AUDIO_DECODE_ORDER_MAX_HOLD_MS + 20,
      }),
    }),
  );
  fc.assert(
    fc.property(lateCaseArbitrary, ({ groupCount, inversionIndex, lateDelayMs }) => {
      let nowMs = 0;
      const recorder = createRecorder((_previous, _next) => nowMs + 60);
      pushInvertedArrival(
        recorder,
        groupCount,
        inversionIndex,
        lateDelayMs,
        (timeMs) => {
          nowMs = timeMs;
        },
        true,
      );
      // 締切で保留を解放した後に届いた欠けていた一件は復号しない。
      assert.deepEqual(
        recorder.submitted.map(({ object }) => object.groupId),
        Array.from({ length: groupCount }, (_, groupId) => BigInt(groupId)).filter(
          (groupId) => groupId !== BigInt(inversionIndex),
        ),
        "遅着した一件を復号へ渡さない",
      );
      assert.isNull(recorder.order.holdDeadlineMs);
      assert.equal(recorder.order.pendingCount, 0);
    }),
  );
});
