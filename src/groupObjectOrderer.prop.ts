import { assert, test } from "vite-plus/test";
import { fc } from "@fast-check/vitest";
import { GroupObjectOrderer, type GroupObjectOrderResult } from "./groupObjectOrderer";
import { VideoDecodeOrder } from "./videoDecodeOrder";
import { ObjectStatus } from "./message";
import type { ReceivedVideoObject } from "./mediaSubscriber/videoInitialFill";

const media = (
  groupId: bigint,
  objectId: bigint,
  receivedAtMs: number,
  bytes: number,
): ReceivedVideoObject => ({
  object: { groupId, objectId, status: ObjectStatus.NORMAL, payload: new Uint8Array(bytes) },
  receivedAtMs,
});

const orderedIds = fc.array(fc.bigInt({ min: 0n, max: 3n }), { minLength: 1, maxLength: 20 });
const permutations = orderedIds.chain((gaps) => {
  let objectId = 0n;
  const items = [
    { objectId, priorObjectIdGap: 0n, isKeyFrame: true },
    ...gaps.map((priorObjectIdGap) => {
      objectId += priorObjectIdGap + 1n;
      return { objectId, priorObjectIdGap, isKeyFrame: false };
    }),
  ];
  return fc
    .shuffledSubarray(items, { minLength: items.length, maxLength: items.length })
    .map((permutation) => ({ permutation, items }));
});

test("締切内の任意の順序逆転から、飛びが明示された完全な Group を即座に回収する", () => {
  fc.assert(
    fc.property(permutations, ({ permutation, items }) => {
      // すべてのサンプルが期限内に到着し、保留容量も足りる。既知の非存在は待たない。
      const orderer = new GroupObjectOrderer({ maxWaitMs: 32 });
      const ready: bigint[] = [];
      for (const [clock, item] of permutation.entries()) {
        const received = media(12n, item.objectId, clock, 1);
        const result = orderer.push(received, item, clock);
        assert.isEmpty(result.dropped);
        ready.push(...result.ready.map(({ object }) => object.objectId));
      }
      assert.deepEqual(
        ready,
        items.map(({ objectId }) => objectId),
      );
      assert.isNull(orderer.holdDeadlineMs);
      assert.equal(orderer.pendingCount, 0);
    }),
  );
});

const eventArbitrary = fc.oneof(
  fc.record({ advanceMs: fc.nat(25) }),
  fc.record({
    advanceMs: fc.nat(25),
    groupId: fc.bigInt({ min: 0n, max: 4n }),
    objectId: fc.bigInt({ min: 0n, max: 14n }),
    isKeyFrame: fc.boolean(),
    bytes: fc.integer({ min: 1, max: 16 }),
  }),
);

test("任意の受信とタイマーで、参照を飛ばさず資源上限と Object の保存数を守る", () => {
  fc.assert(
    fc.property(fc.array(eventArbitrary, { maxLength: 100 }), (events) => {
      const maxObjects = 3;
      const maxBytes = 12;
      const orderer = new GroupObjectOrderer({ maxObjects, maxBytes, maxWaitMs: 10 });
      const decodeOrder = new VideoDecodeOrder();
      const keyOf = new Map<Uint8Array, boolean>();
      let nowMs = 0;
      let receivedCount = 0;
      let resolvedCount = 0;
      let readyLast: { groupId: bigint; objectId: bigint } | null = null;

      const verify = (result: GroupObjectOrderResult) => {
        for (const { object } of result.ready) {
          if (readyLast !== null) {
            assert.isTrue(
              readyLast.groupId < object.groupId ||
                (readyLast.groupId === object.groupId && readyLast.objectId < object.objectId),
              "古い位置や同じ位置を再度解放しない",
            );
          }
          readyLast = object;
          assert.deepEqual(
            decodeOrder.admit({
              ...object,
              isKeyFrame: keyOf.get(object.payload) === true,
              priorObjectIdGap: 0n,
            }),
            { decode: true },
            "実際の復号順チェックを通過できない delta を解放しない",
          );
        }
        resolvedCount += result.ready.length + result.dropped.length;
        assert.equal(resolvedCount + orderer.pendingCount, receivedCount, "消失や二重解放がない");
        assert.isAtMost(orderer.pendingCount, maxObjects);
        assert.isAtMost(orderer.pendingBytes, maxBytes);
        const deadlineMs = orderer.holdDeadlineMs;
        if (deadlineMs === null) {
          assert.equal(orderer.pendingCount, 0);
          assert.equal(orderer.pendingBytes, 0);
        } else {
          assert.isAbove(orderer.pendingCount, 0);
          assert.isAbove(deadlineMs, nowMs);
        }
      };

      for (const event of events) {
        nowMs += event.advanceMs;
        if ("groupId" in event) {
          const received = media(event.groupId, event.objectId, nowMs, event.bytes);
          keyOf.set(received.object.payload, event.isKeyFrame);
          receivedCount++;
          verify(orderer.push(received, { ...event, priorObjectIdGap: 0n }, nowMs));
        } else {
          verify(orderer.expire(nowMs));
        }
      }
      // 最後のパケット以降に入力がなくても、保留中の全 Object の扱いを有限時間で確定する。
      const finalDeadlineMs = orderer.holdDeadlineMs;
      if (finalDeadlineMs !== null) {
        nowMs = finalDeadlineMs;
        verify(orderer.expire(nowMs));
        assert.isNull(orderer.holdDeadlineMs);
      }
    }),
    { numRuns: 200 },
  );
});
