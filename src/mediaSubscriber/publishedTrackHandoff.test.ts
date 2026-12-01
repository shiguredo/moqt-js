import { assert, test } from "vite-plus/test";
import type { MoqtObject } from "../dataStream";
import { GROUP_OBJECT_MAX_WAIT_MS, GroupObjectOrderer } from "../groupObjectOrderer";
import { ObjectStatus, PublishDoneStatusCode } from "../message";
import { SubscriberImpl } from "../subscriber";
import { priorObjectIdGapProperties } from "../testSupport/helpers";
import { priorObjectIdGapOf } from "../videoDecodeOrder";
import { PublishedTrackHandoff } from "./publishedTrackHandoff";

function object(groupId: bigint, objectId: bigint): MoqtObject {
  return { groupId, objectId, status: ObjectStatus.NORMAL, payload: Uint8Array.of(1) };
}

test("旧購読の終了より早く届いた再配信を、保存したキーから再生する", () => {
  const events: Array<string | bigint> = [];
  const handoff = new PublishedTrackHandoff({
    requireNewGroup: true,
    canStart: ({ objectId }) => objectId === 0n,
    onResume: () => events.push("再開"),
    onObject: ({ objectId }, _delivery, receivedAtMs) => {
      // 通常の Group 配送では元時刻を必要とするライブ順序器を使わない。
      assert.isUndefined(receivedAtMs);
      events.push(objectId);
    },
  });
  const candidate = handoff.open();
  // 通常の Group 配送ではキーを受け取る前の delta を保留しない。
  candidate.object(object(2n, 3n));
  candidate.object(object(2n, 0n));
  candidate.establish(new SubscriberImpl(["live"], "video", 1n, 1n, () => {}));
  // 別の Subgroup が先着した場合も、保留した delta は Object ID 順に返す。
  candidate.object(object(2n, 2n));
  candidate.object(object(2n, 1n));
  assert.isEmpty(events);

  handoff.endPrimary({ group: 1n, object: 10n });
  candidate.object(object(2n, 3n));
  assert.deepEqual(events, ["再開", 0n, 1n, 2n, 3n]);
});

test("待機候補に届いた Object の受信時刻を通知する", () => {
  const arrivals: Array<[bigint, number]> = [];
  const handoff = new PublishedTrackHandoff({
    requireNewGroup: true,
    canStart: () => true,
    onResume: () => {},
    onObject: () => {},
    onStandbyObject: ({ objectId }, receivedAtMs) => {
      arrivals.push([objectId, receivedAtMs]);
    },
  });
  const candidate = handoff.open();

  // 受信時刻が渡された場合はその値をそのまま通知する (引き継ぎの順序判定には使わない)
  candidate.object(object(2n, 0n), "subgroup", 123.5);
  assert.deepEqual(arrivals, [[0n, 123.5]]);

  // 渡されなかった場合は保持した時点の時刻を使い、0 や undefined にしない
  const beforeMs = performance.now();
  candidate.object(object(2n, 1n));
  const heldMs = arrivals[1]?.[1];
  assert.isAtLeast(heldMs ?? 0, beforeMs);
  assert.isAtMost(heldMs ?? Number.POSITIVE_INFINITY, performance.now());
});

test("待機候補の計測通知が throw しても、引き継ぎを止めない", () => {
  const events: Array<string | bigint> = [];
  let notified = 0;
  const handoff = new PublishedTrackHandoff({
    requireNewGroup: true,
    canStart: ({ objectId }) => objectId === 0n,
    onResume: () => events.push("再開"),
    onObject: ({ objectId }) => events.push(objectId),
    onStandbyObject: () => {
      notified++;
      throw new Error("standby recorder failed");
    },
  });
  const candidate = handoff.open();
  candidate.object(object(2n, 3n));
  candidate.object(object(2n, 0n));
  candidate.object(object(2n, 2n));
  candidate.object(object(2n, 1n));
  candidate.establish(new SubscriberImpl(["live"], "video", 1n, 1n, () => {}));

  handoff.endPrimary({ group: 1n, object: 10n });
  candidate.object(object(2n, 3n));
  // 計測の失敗は握りつぶし、保留した Object はキーから順に引き継いでライブへ戻る
  assert.equal(notified, 4, "待機候補に届いた 4 件すべてを通知すること");
  assert.deepEqual(events, ["再開", 0n, 1n, 2n, 3n]);
});

test("Object 配送の再配信では期限内のキーと先着 delta を旧購読の drain 後に使う", () => {
  const events: Array<string | bigint> = [];
  const handoff = new PublishedTrackHandoff({
    requireNewGroup: true,
    bufferLeadingDeltas: true,
    canStart: ({ objectId }) => objectId === 0n,
    onResume: () => events.push("再開"),
    onObject: ({ objectId }) => events.push(objectId),
  });
  const primary = new SubscriberImpl(
    ["live"],
    "video",
    1n,
    1n,
    () => {},
    undefined,
    () => handoff.endPrimary(primary.largestReceivedLocation),
  );
  // Datagram を待たず、旧購読の Subgroup の完了で実際の drain を終えられるようにする。
  primary.setRangeFilters([{ type: "subgroup", setId: 0, ranges: [{ start: 0n, end: 0n }] }]);
  primary.startDataStreams();
  primary.drainAfterPublishDone(1n, () =>
    primary.handleEnd(PublishDoneStatusCode.TRACK_ENDED, 1n, ""),
  );
  try {
    const candidate = handoff.open();
    candidate.establish(new SubscriberImpl(["live"], "video", 3n, 2n, () => {}));
    candidate.object(object(7n, 1n), "subgroup", 0);
    assert.isEmpty(events, "delta 単体で再開しないこと");
    candidate.object(object(7n, 0n), "subgroup", 4);
    assert.isEmpty(events, "旧購読の drain を中断しないこと");

    primary.handleObject({ ...object(6n, 10n), subgroupId: 0n });
    primary.finishDataStream();
    assert.deepEqual(events, ["再開", 0n, 1n]);
  } finally {
    primary.markClosed();
  }
});

test("先着 delta は順不同でも重複なく元の受信時刻で後段に渡す", () => {
  const seen: Array<[bigint, string, number | undefined]> = [];
  const handoff = new PublishedTrackHandoff({
    requireNewGroup: true,
    bufferLeadingDeltas: true,
    canStart: ({ objectId }) => objectId === 0n,
    onResume: () => {},
    onObject: ({ objectId }, delivery, receivedAtMs) =>
      seen.push([objectId, delivery, receivedAtMs]),
  });
  handoff.endPrimary({ group: 6n, object: 10n });
  const candidate = handoff.open();
  candidate.establish(new SubscriberImpl(["live"], "video", 1n, 1n, () => {}));
  // 明示 gap がある Object 3 も、参照がまだ届いていない Object 5 も後段に判定を任せる。
  candidate.object(
    { ...object(7n, 3n), properties: priorObjectIdGapProperties(1n) },
    "subgroup",
    0,
  );
  candidate.object(object(7n, 5n), "subgroup", 1);
  candidate.object(object(7n, 1n), "datagram", 2);
  candidate.object(object(7n, 1n), "subgroup", 3);
  assert.isEmpty(seen);
  candidate.object(object(7n, 0n), "subgroup", 4);
  assert.deepEqual(seen, [
    [0n, "subgroup", 4],
    [1n, "datagram", 2],
    [3n, "subgroup", 0],
    [5n, "subgroup", 1],
  ]);
});

test.each([
  // キーと引き継いだ delta は、残りの時間内なら復帰後に到着した参照とつなげられる。
  { scenario: "期限内にライブで回収", resumeAtMs: 5, referenceAtMs: 8, recovered: true },
  // 順序器に渡す時刻を受信時刻と誤認すると、この欠けを新たに 20 ms 待ってしまう。
  {
    scenario: "旧購読の終了待ちで期限切れ",
    resumeAtMs: GROUP_OBJECT_MAX_WAIT_MS,
    referenceAtMs: GROUP_OBJECT_MAX_WAIT_MS + 1,
    recovered: false,
  },
  // 旧購読が終わる前に連続分が揃っていれば、実際には欠けを待つ必要はない。
  {
    scenario: "drain 中に参照が揃う",
    resumeAtMs: GROUP_OBJECT_MAX_WAIT_MS + 1,
    referenceAtMs: 8,
    recovered: true,
  },
])(
  "Object 配送の順序器は元の受信時刻を使う: $scenario",
  ({ resumeAtMs, referenceAtMs, recovered }) => {
    const orderer = new GroupObjectOrderer();
    const ready: bigint[] = [];
    const dropped: bigint[] = [];
    let nowMs = 0;
    const handoff = new PublishedTrackHandoff({
      requireNewGroup: true,
      bufferLeadingDeltas: true,
      canStart: ({ objectId }) => objectId === 0n,
      onResume: () => orderer.reset(),
      onObject: (object, _delivery, receivedAtMs = nowMs) => {
        const result = orderer.push(
          { object, receivedAtMs },
          {
            isKeyFrame: object.objectId === 0n,
            priorObjectIdGap: priorObjectIdGapOf(object.properties),
          },
          nowMs,
        );
        for (const received of result.ready) ready.push(received.object.objectId);
        for (const entry of result.dropped) dropped.push(entry.received.object.objectId);
      },
    });
    const candidate = handoff.open();
    const subscriber = new SubscriberImpl(["live"], "video", 1n, 1n, (incoming) => {
      candidate.object(incoming, "subgroup", nowMs);
    });
    candidate.establish(subscriber);
    const receive = (objectId: bigint, receivedAtMs: number) => {
      nowMs = receivedAtMs;
      subscriber.handleObject(object(7n, objectId));
    };
    receive(2n, 0);
    receive(0n, 4);
    assert.isEmpty(ready);

    const referenceWasHeld = referenceAtMs < resumeAtMs;
    if (referenceWasHeld) receive(1n, referenceAtMs);
    nowMs = resumeAtMs;
    handoff.endPrimary({ group: 6n, object: 10n });
    assert.deepEqual(ready, referenceWasHeld ? [0n, 1n, 2n] : [0n]);
    assert.equal(
      orderer.holdDeadlineMs,
      recovered && !referenceWasHeld ? GROUP_OBJECT_MAX_WAIT_MS : null,
    );

    if (!referenceWasHeld) receive(1n, referenceAtMs);
    assert.deepEqual(ready, recovered ? [0n, 1n, 2n] : [0n]);
    assert.deepEqual(dropped, recovered ? [] : [2n, 1n]);
    assert.isNull(orderer.holdDeadlineMs);
  },
);

test("後着 delta が期限を延ばさず、期限切れでも独立キーは待たずに通す", () => {
  const seen: bigint[] = [];
  const handoff = new PublishedTrackHandoff({
    requireNewGroup: true,
    bufferLeadingDeltas: true,
    canStart: ({ objectId }) => objectId === 0n,
    onResume: () => {},
    onObject: ({ objectId }) => seen.push(objectId),
  });
  handoff.endPrimary(null);
  const candidate = handoff.open();
  candidate.establish(new SubscriberImpl(["live"], "video", 1n, 1n, () => {}));
  candidate.object(object(7n, 2n), "subgroup", 0);
  candidate.object(object(7n, 1n), "subgroup", GROUP_OBJECT_MAX_WAIT_MS - 1);
  // 満了と同時刻の受信で保留を再開せず、キーだけで再生を再開する。
  candidate.object(object(7n, 1n), "subgroup", GROUP_OBJECT_MAX_WAIT_MS);
  candidate.object(object(7n, 0n), "subgroup", GROUP_OBJECT_MAX_WAIT_MS + 1);
  candidate.object(object(7n, 3n), "subgroup", GROUP_OBJECT_MAX_WAIT_MS + 2);
  assert.deepEqual(seen, [0n, 3n]);
});

test.each([
  // 後続がすべて連続していても、待機候補 1 Group の先着 delta を無制限に積まない。
  { limit: "件数", count: 33, firstBytes: 1 },
  { limit: "バイト数", count: 1, firstBytes: 4 * 1024 * 1024 + 1 },
])("先着 delta が $limit の上限を超えても独立キーは通す", ({ count, firstBytes }) => {
  const seen: bigint[] = [];
  const handoff = new PublishedTrackHandoff({
    requireNewGroup: true,
    bufferLeadingDeltas: true,
    canStart: ({ objectId }) => objectId === 0n,
    onResume: () => {},
    onObject: ({ objectId }) => seen.push(objectId),
  });
  handoff.endPrimary(null);
  const candidate = handoff.open();
  candidate.establish(new SubscriberImpl(["live"], "video", 1n, 1n, () => {}));
  candidate.object({ ...object(7n, 1n), payload: new Uint8Array(firstBytes) }, "subgroup", 0);
  for (let index = 2; index <= count; index += 1) {
    candidate.object(object(7n, BigInt(index)), "subgroup", 1);
  }
  candidate.object(object(7n, 0n), "subgroup", 4);
  assert.deepEqual(seen, [0n]);
});

test("次の再配信も先着 delta では開始せず、出力済み Group を復活させない", () => {
  const seen: Array<[bigint, bigint]> = [];
  const handoff = new PublishedTrackHandoff({
    requireNewGroup: true,
    bufferLeadingDeltas: true,
    // 再配信の起点にできる独立キーの Object ID は 0 とは限らない。
    canStart: ({ objectId }) => objectId === 0n || objectId === 4n,
    onResume: () => {},
    onObject: ({ groupId, objectId }) => seen.push([groupId, objectId]),
  });
  handoff.endPrimary({ group: 6n, object: 10n });
  const first = handoff.open();
  const subscriber = new SubscriberImpl(
    ["live"],
    "video",
    1n,
    1n,
    first.object,
    undefined,
    first.end,
  );
  first.establish(subscriber);
  subscriber.handleObject(object(7n, 0n));

  const next = handoff.open();
  next.establish(new SubscriberImpl(["live"], "video", 3n, 2n, () => {}));
  next.object(object(7n, 5n), "subgroup", 0);
  next.object(object(7n, 4n), "subgroup", 4);
  next.object(object(8n, 5n), "subgroup", 5);
  next.object(object(8n, 3n), "subgroup", 6);
  subscriber.handleEnd(PublishDoneStatusCode.TRACK_ENDED, 1n, "");
  assert.deepEqual(seen, [[7n, 0n]], "Object ID が進んでも同じ Group では再開しないこと");

  // 新 Group のキーから再開し、先着差分があっても独立キーより前には戻らない。
  next.object(object(8n, 4n), "subgroup", 9);
  assert.deepEqual(seen, [
    [7n, 0n],
    [8n, 4n],
    [8n, 5n],
  ]);
});

test("旧 Group の候補と終了した候補を再配信に選ばない", () => {
  const seen: bigint[] = [];
  const handoff = new PublishedTrackHandoff({
    requireNewGroup: true,
    canStart: ({ objectId }) => objectId === 0n,
    onResume: () => {},
    onObject: ({ groupId }) => seen.push(groupId),
  });
  const old = handoff.open();
  old.establish(new SubscriberImpl(["live"], "video", 1n, 1n, () => {}));
  old.object(object(1n, 0n));
  handoff.endPrimary({ group: 1n, object: 10n });
  assert.isEmpty(seen);

  const ended = handoff.open();
  ended.object(object(2n, 0n));
  ended.end();
  ended.establish(new SubscriberImpl(["live"], "video", 3n, 2n, () => {}));
  assert.isEmpty(seen);

  const next = handoff.open();
  next.establish(new SubscriberImpl(["live"], "video", 5n, 3n, () => {}));
  next.object(object(3n, 0n));
  old.object(object(1n, 11n));
  assert.deepEqual(seen, [3n]);
});
