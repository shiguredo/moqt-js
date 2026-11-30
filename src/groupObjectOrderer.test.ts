import { assert, test } from "vite-plus/test";
import { ObjectStatus } from "./message";
import type { ReceivedVideoObject } from "./mediaSubscriber/videoInitialFill";
import { GroupObjectOrderer, type GroupObjectOrderResult } from "./groupObjectOrderer";

function received(
  groupId: bigint,
  objectId: bigint,
  receivedAtMs: number,
  bytes = 1,
): ReceivedVideoObject {
  return {
    object: { groupId, objectId, status: ObjectStatus.NORMAL, payload: new Uint8Array(bytes) },
    receivedAtMs,
  };
}

function push(
  orderer: GroupObjectOrderer,
  item: ReceivedVideoObject,
  isKeyFrame = item.object.objectId === 0n,
  priorObjectIdGap = 0n,
  nowMs = item.receivedAtMs,
): GroupObjectOrderResult {
  return orderer.push(item, { isKeyFrame, priorObjectIdGap }, nowMs);
}

function locations(items: readonly ReceivedVideoObject[]): [bigint, bigint][] {
  return items.map(({ object }) => [object.groupId, object.objectId]);
}

test("先着 delta から開始位置を推測せず、期限内のキーフレームと連続分を即時に渡す", () => {
  const orderer = new GroupObjectOrderer({ maxWaitMs: 10 });
  // 各 Object が別の Subgroup に載ると、購読開始が Group 先頭でも delta が先着し得る。
  const firstDelta = received(1n, 1n, 100);
  const firstKey = received(1n, 0n, 105);
  assert.deepEqual(push(orderer, firstDelta).ready, []);
  assert.equal(orderer.holdDeadlineMs, 110);
  assert.deepEqual(push(orderer, firstKey).ready, [firstKey, firstDelta]);
  assert.isNull(orderer.holdDeadlineMs);
  // 順番が揃っていれば保留タイマーを新たに作らない。
  const next = received(1n, 2n, 106);
  assert.deepEqual(push(orderer, next).ready, [next]);
  assert.isNull(orderer.holdDeadlineMs);
});

test("中間の欠けを期限まで待ち、期限の後は参照不明の delta と既出キーを通さない", () => {
  const orderer = new GroupObjectOrderer({ maxWaitMs: 10 });
  const firstKey = received(1n, 0n, 0);
  const later = received(1n, 2n, 5);
  const last = received(1n, 3n, 14);
  assert.deepEqual(push(orderer, firstKey).ready, [firstKey]);
  assert.deepEqual(push(orderer, later).ready, []);
  assert.deepEqual(push(orderer, last).ready, []);
  // 後続の到着は最初に定めた期限を延ばさない。
  assert.equal(orderer.holdDeadlineMs, 15);
  assert.deepEqual(orderer.expire(14.9), { ready: [], dropped: [] });
  const expired = orderer.expire(15);
  assert.deepEqual(expired.ready, []);
  assert.deepEqual(
    expired.dropped.map(({ received: item }) => item),
    [later, last],
  );
  assert.sameMembers(
    expired.dropped.map(({ reason }) => reason),
    ["missing-reference", "missing-reference"],
  );
  assert.isNull(orderer.holdDeadlineMs);
  assert.equal(orderer.pendingCount, 0);
  assert.equal(orderer.pendingBytes, 0);
  const late = push(orderer, received(1n, 1n, 16));
  assert.deepEqual(late.ready, []);
  assert.equal(late.dropped[0]?.reason, "missing-reference");
  assert.equal(push(orderer, received(1n, 0n, 17)).dropped[0]?.reason, "stale");
  const newerKey = received(1n, 4n, 18);
  assert.deepEqual(push(orderer, newerKey, true).ready, [newerKey]);
  const next = received(1n, 5n, 19);
  assert.deepEqual(push(orderer, next).ready, [next]);
});

test("タイマーのコールバックが遅れても締切と同時刻に来た参照で保留を復活させない", () => {
  const orderer = new GroupObjectOrderer({ maxWaitMs: 10 });
  push(orderer, received(1n, 0n, 0));
  push(orderer, received(1n, 2n, 5));
  const tooLate = push(orderer, received(1n, 1n, 15));
  assert.deepEqual(tooLate.ready, []);
  assert.lengthOf(tooLate.dropped, 2);
  assert.isNull(orderer.holdDeadlineMs);
});

test("途中からの購読でも独立した非ゼロ ID のキーフレームは古い prefix を待たない", () => {
  const orderer = new GroupObjectOrderer({ maxWaitMs: 10 });
  // 順番だけでは復号の起点にならない。実際に独立したキーが来た時点で即時再開する。
  assert.deepEqual(push(orderer, received(7n, 7n, 0)).ready, []);
  const later = received(7n, 9n, 2);
  assert.deepEqual(push(orderer, later).ready, []);
  const actualKey = received(7n, 8n, 3);
  const resumed = push(orderer, actualKey, true);
  assert.deepEqual(resumed.ready, [actualKey, later]);
  assert.deepEqual(locations(resumed.dropped.map(({ received: item }) => item)), [[7n, 7n]]);
  assert.equal(push(orderer, received(7n, 0n, 4)).dropped[0]?.reason, "stale");
  assert.isNull(orderer.holdDeadlineMs);
});

test("Prior Object ID Gap が次の期待位置まで覆う場合だけ欠けを待たない", () => {
  const orderer = new GroupObjectOrderer({ maxWaitMs: 10 });
  push(orderer, received(1n, 0n, 0));
  // Object 5 の明示 gap は 4 だけを覆う。1 と 2 の非存在は Object 3 の到着まで分からない。
  const fifth = received(1n, 5n, 1);
  assert.deepEqual(push(orderer, fifth, false, 1n).ready, []);
  const third = received(1n, 3n, 2);
  assert.deepEqual(push(orderer, third, false, 2n).ready, [third, fifth]);
  assert.isNull(orderer.holdDeadlineMs);
});

test("保留中の重複と上限直前の回収は容量を使い切らず、超過時は全保留を破棄する", () => {
  const orderer = new GroupObjectOrderer({ maxWaitMs: 10, maxObjects: 2, maxBytes: 4 });
  const firstKey = received(1n, 0n, 0);
  const second = received(1n, 2n, 1, 2);
  const third = received(1n, 3n, 2, 2);
  push(orderer, firstKey);
  push(orderer, second);
  push(orderer, third);
  assert.equal(orderer.pendingBytes, 4);
  assert.equal(orderer.holdDeadlineMs, 11);
  const duplicate = push(orderer, received(1n, 2n, 3, 10));
  assert.equal(duplicate.dropped[0]?.reason, "stale");
  assert.equal(orderer.pendingBytes, 4);
  assert.equal(orderer.holdDeadlineMs, 11);
  // 容量を満たしたままでも、直ちに渡せる Object を追加の保留として数えない。
  const missing = received(1n, 1n, 4, 10);
  assert.deepEqual(push(orderer, missing).ready, [missing, second, third]);
  assert.equal(orderer.pendingCount, 0);

  const oversized = push(orderer, received(1n, 6n, 5, 5));
  assert.equal(oversized.dropped[0]?.reason, "missing-reference");
  assert.equal(orderer.pendingBytes, 0);
  assert.isNull(orderer.holdDeadlineMs);
  assert.deepEqual(push(orderer, received(1n, 4n, 6)).ready, []);
});

test("バイト数が小さくても件数超過を止め、次の Group のキーには同じ待ちを足さない", () => {
  const orderer = new GroupObjectOrderer({ maxWaitMs: 10, maxObjects: 2, maxBytes: 100 });
  push(orderer, received(1n, 0n, 0));
  push(orderer, received(1n, 2n, 1));
  push(orderer, received(1n, 3n, 2));
  const overflow = push(orderer, received(1n, 4n, 3));
  assert.lengthOf(overflow.dropped, 3);
  assert.equal(orderer.pendingCount, 0);
  const newGroup = received(2n, 0n, 4);
  assert.deepEqual(push(orderer, newGroup).ready, [newGroup]);
  assert.equal(push(orderer, received(1n, 1n, 5)).dropped[0]?.reason, "stale");
  assert.isNull(orderer.holdDeadlineMs);
});

test("終端の状態は独立フレームの代わりに使わず、現在の Group に干渉させない", () => {
  const orderer = new GroupObjectOrderer({ maxWaitMs: 10 });
  push(orderer, received(1n, 0n, 0));
  const held = received(1n, 2n, 1);
  push(orderer, held);
  // 終端通知は映像の payload を持たないため、受信フレームに数えない。
  const end = received(2n, 0n, 2, 0);
  end.object.status = ObjectStatus.END_OF_GROUP;
  assert.deepEqual(push(orderer, end), { ready: [], dropped: [] });
  const missing = received(1n, 1n, 3);
  assert.deepEqual(push(orderer, missing).ready, [missing, held]);
});

test("初回 FILL の順序済みの prefix は待たずに引き継ぎ、ライブだけを並べ替える", () => {
  const orderer = new GroupObjectOrderer({ maxWaitMs: 10 });
  // 歴史は独立フレームと明示 gap を含む。既に渡した ID はライブの保留に入れない。
  orderer.observeFill(received(8n, 0n, 0), { isKeyFrame: true, priorObjectIdGap: 0n });
  orderer.observeFill(received(8n, 3n, 0), { isKeyFrame: false, priorObjectIdGap: 2n });
  assert.isNull(orderer.holdDeadlineMs);
  const suffix = received(8n, 5n, 3);
  assert.deepEqual(push(orderer, suffix).ready, []);
  assert.equal(push(orderer, received(8n, 3n, 4)).dropped[0]?.reason, "stale");
  const missing = received(8n, 4n, 5);
  assert.deepEqual(push(orderer, missing).ready, [missing, suffix]);
});

test("初回 FILL に暗黙の欠落があれば参照を継承せず、時計を進めなくてもキーへ切り替える", () => {
  const orderer = new GroupObjectOrderer({ maxWaitMs: 10 });
  orderer.observeFill(received(8n, 0n, 0), { isKeyFrame: true, priorObjectIdGap: 0n });
  orderer.observeFill(received(8n, 2n, 0), { isKeyFrame: false, priorObjectIdGap: 0n });
  assert.isNull(orderer.holdDeadlineMs);
  const unresolved = push(orderer, received(8n, 3n, 3));
  assert.deepEqual(unresolved.ready, []);
  assert.equal(unresolved.dropped[0]?.reason, "missing-reference");
  const key = received(8n, 4n, 4);
  assert.deepEqual(push(orderer, key, true).ready, [key]);
});

test("Group が切り替わっても、初回補完で経過した待ちをライブで繰り返さない", () => {
  const orderer = new GroupObjectOrderer({ maxWaitMs: 10 });
  push(orderer, received(1n, 0n, 0));
  push(orderer, received(1n, 2n, 1));
  const firstNewGroup = received(2n, 1n, 2);
  // 初回補完待ちの時刻を保持している。保留可能時刻は実際の受信から数える。
  const released = push(orderer, firstNewGroup, false, 0n, 20);
  assert.deepEqual(released.ready, []);
  assert.deepEqual(locations(released.dropped.map(({ received: item }) => item)), [
    [1n, 2n],
    [2n, 1n],
  ]);
  assert.isNull(orderer.holdDeadlineMs);
  orderer.reset();
  assert.equal(orderer.pendingCount, 0);
  const resetKey = received(1n, 0n, 21);
  assert.deepEqual(push(orderer, resetKey).ready, [resetKey]);
});
