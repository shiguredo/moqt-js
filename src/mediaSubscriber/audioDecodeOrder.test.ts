/**
 * AudioDecodeOrder の単体テスト
 *
 * 音声が Group ごとに 1 Object (Object ID 0) で届く配置
 * (draft-ietf-moq-loc-05 §4.1 の例) では、隣接する Group が入れ替わって届くと、
 * 復号器へ渡す順序が逆転し、無音から発話へ移る区間の復号結果が変わる。
 * このクラスは、一つ先の Group だけを利用側の再生締切まで短く保留し、直前の Group が
 * 期限内に届けば媒体順で復号へ渡す。
 *
 * 任意の到着順と時計に対する性質は audioDecodeOrder.prop.ts が固定する。ここでは
 * 期限の境界、破棄する条件、停止時の flush、設定切り替えの保留の破棄と購読世代の
 * reset を固定する。
 */

import { assert, test } from "vite-plus/test";
import type { MoqtObject } from "../dataStream";
import { ObjectStatus, type Location } from "../message";
import {
  AUDIO_DECODE_ORDER_MAX_HOLD_BYTES,
  AUDIO_DECODE_ORDER_MAX_HOLD_MS,
  AudioDecodeOrder,
  AudioDecodeOrderCore,
} from "./audioDecodeOrder";

/** テストで扱う音声 Object。id は同じ Location の重複を区別するために付ける */
interface TestPacket {
  readonly object: MoqtObject;
  readonly id: number;
}

/** deadline の呼び出しを記録する */
interface DeadlineCall {
  readonly previous: Location;
  readonly next: MoqtObject;
}

/** 復号へ渡した Object と破棄した Object を記録する */
interface Recorder {
  readonly order: AudioDecodeOrderCore<TestPacket>;
  readonly calls: DeadlineCall[];
  readonly submitted: (readonly [number, boolean])[];
  readonly discarded: number[];
}

/**
 * テスト用の Object を作る
 *
 * @param id - このテスト内で一意な識別子
 * @param groupId - Group ID
 * @param options - Object ID、状態、payload 長、properties 長
 */
function packet(
  id: number,
  groupId: bigint,
  options: {
    readonly objectId?: bigint;
    readonly status?: ObjectStatus;
    readonly payloadBytes?: number;
    readonly propertyBytes?: number;
  } = {},
): TestPacket {
  const properties =
    options.propertyBytes === undefined ? undefined : new Uint8Array(options.propertyBytes);
  return {
    id,
    object: {
      groupId,
      objectId: options.objectId ?? 0n,
      status: options.status ?? ObjectStatus.NORMAL,
      payload: new Uint8Array(options.payloadBytes ?? 1),
      ...(properties === undefined ? {} : { properties }),
    },
  };
}

/** 明示の時刻で駆動する core と、その記録を作る */
function createOrder(
  deadlineImpl: (previous: Location, next: MoqtObject) => number | null,
): Recorder {
  const calls: DeadlineCall[] = [];
  const submitted: (readonly [number, boolean])[] = [];
  const discarded: number[] = [];
  const order = new AudioDecodeOrderCore<TestPacket>({
    submit: (item, flushed) => {
      submitted.push([item.id, flushed]);
    },
    discard: (item) => {
      discarded.push(item.id);
    },
    deadline: (previous, next) => {
      calls.push({ previous, next });
      return deadlineImpl(previous, next);
    },
  });
  return { order, calls, submitted, discarded };
}

test("連続する音は待たずに渡し、deadline を呼ばない", () => {
  // 20 ms の音声が途切れなく Group の順に届く通常の状態。待つ理由がない。
  const recorder = createOrder(() => 100);
  recorder.order.push(packet(0, 10n), 0);
  assert.deepEqual(recorder.submitted, [[0, false]]);
  recorder.order.push(packet(1, 11n), 1);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [1, false],
  ]);
  assert.isEmpty(recorder.calls);
  assert.isNull(recorder.order.holdDeadlineMs);
  assert.equal(recorder.order.pendingCount, 0);
});

test("一つ先の音を締切まで保留し、直前が期限内に届いたら媒体順で二件渡す", () => {
  const recorder = createOrder(() => 8);
  const before = packet(0, 10n);
  const ahead = packet(2, 12n);
  const missing = packet(1, 11n);
  recorder.order.push(before, 0);
  assert.deepEqual(recorder.submitted, [[0, false]]);
  // Group 10 の次に Group 12 が届いた。Group 11 だけが欠けている。
  recorder.order.push(ahead, 1);
  assert.deepEqual(recorder.submitted, [[0, false]]);
  assert.equal(recorder.order.pendingCount, 1);
  assert.equal(recorder.order.holdDeadlineMs, 8);
  assert.lengthOf(recorder.calls, 1);
  assert.deepEqual(recorder.calls[0]?.previous, { group: before.object.groupId, object: 0n });
  assert.strictEqual(recorder.calls[0]?.next, ahead.object);
  // Group 11 が締切前 (時刻 5) に届いた。保留していた Group 12 より先に渡す。
  recorder.order.push(missing, 5);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [1, false],
    [2, false],
  ]);
  assert.isNull(recorder.order.holdDeadlineMs);
  assert.equal(recorder.order.pendingCount, 0);
});

test("期限を過ぎた保留は同じターンの先頭で解放し、後から届いた直前の音は復号しない", () => {
  // 保留した Group 12 を期限まで待っても Group 11 が届かない。復号を止めないため
  // Group 12 を先に渡し、その後に届いた Group 11 は復号済み位置より古いため破棄する。
  const recorder = createOrder(() => 8);
  recorder.order.push(packet(0, 10n), 0);
  recorder.order.push(packet(2, 12n), 1);
  assert.equal(recorder.order.pendingCount, 1);
  // 時刻 10 の到着で期限 8 を過ぎている。同じ push の中で Group 12 を先に解放する。
  recorder.order.push(packet(3, 13n), 10);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [2, false],
    [3, false],
  ]);
  assert.isNull(recorder.order.holdDeadlineMs);
  recorder.order.push(packet(1, 11n), 11);
  assert.deepEqual(recorder.discarded, [1]);
  assert.equal(recorder.order.pendingCount, 0);
});

test("期限を過ぎても後続を渡す前なら、欠けた Object を先に戻して復号順を守る", () => {
  // タイマーが遅れ、締切 (8) を過ぎた 9 に Group 11 が届いた。まだ Group 12 を復号へ
  // 渡していないため、12 が数 ms 遅れても 11 を先に復号する方が差を残さない。
  const recorder = createOrder(() => 8);
  recorder.order.push(packet(0, 10n), 0);
  recorder.order.push(packet(2, 12n), 1);
  assert.equal(recorder.order.pendingCount, 1);
  recorder.order.push(packet(1, 11n), 9);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [1, false],
    [2, false],
  ]);
  assert.equal(recorder.order.pendingCount, 0);
  assert.isNull(recorder.order.holdDeadlineMs);
  assert.isEmpty(recorder.discarded);
});

test("期限後の欠けを停止の flush で戻した場合も、保留とまとめて flushed にする", () => {
  const recorder = createOrder(() => 8);
  recorder.order.push(packet(0, 10n), 0);
  recorder.order.push(packet(2, 12n), 1);
  recorder.order.push(packet(1, 11n), 9, true);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [1, true],
    [2, true],
  ]);
  assert.equal(recorder.order.pendingCount, 0);
});

test("期限切れで解放した保留と同じ位置の Object を、再度復号へ渡さない", () => {
  const recorder = createOrder(() => 8);
  recorder.order.push(packet(0, 10n), 0);
  recorder.order.push(packet(2, 12n), 1);
  // 時刻 9 で Group 12 の複製が届いた。先に期限切れの保留を解放し、複製は遅着として捨てる。
  recorder.order.push(packet(9, 12n), 9);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [2, false],
  ]);
  assert.deepEqual(recorder.discarded, [9]);
  assert.equal(recorder.order.pendingCount, 0);
});

test("タイマーによる期限の解放は保留一件だけを渡し、再び保留しない", () => {
  const recorder = createOrder(() => 8);
  recorder.order.push(packet(0, 10n), 0);
  recorder.order.push(packet(2, 12n), 1);
  // 期限の直前では何も解放しない (タイマーが早く発火した場合)。
  recorder.order.expire(7.9);
  assert.equal(recorder.order.pendingCount, 1);
  recorder.order.expire(8);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [2, false],
  ]);
  assert.isNull(recorder.order.holdDeadlineMs);
  recorder.order.expire(9);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [2, false],
  ]);
});

test("保留中に別の後続が来ても欠けを待ち、期限に位置順でまとめて解放する", () => {
  const recorder = createOrder(() => 100);
  recorder.order.push(packet(0, 10n), 0);
  recorder.order.push(packet(2, 12n), 1);
  // Group 13 が届いても、Group 11 はまだ戻せる。Group 12 と 13 を位置順に積む。
  recorder.order.push(packet(3, 13n), 5);
  assert.deepEqual(recorder.submitted, [[0, false]]);
  assert.equal(recorder.order.pendingCount, 2);
  // 後続が届いても、同じ欠けを待つ間は期限を延ばさない。
  const deadlineBefore = recorder.order.holdDeadlineMs;
  recorder.order.push(packet(4, 14n), 6);
  assert.deepEqual(recorder.submitted, [[0, false]]);
  assert.equal(recorder.order.holdDeadlineMs, deadlineBefore);
  // Group 11 が届かなければ、期限で 12、13、14 を位置順に渡す。
  assert.equal(deadlineBefore, 1 + AUDIO_DECODE_ORDER_MAX_HOLD_MS);
  recorder.order.expire(deadlineBefore ?? -1);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [2, false],
    [3, false],
    [4, false],
  ]);
  assert.isNull(recorder.order.holdDeadlineMs);
  // 解放後の連続した後続は待たない。
  recorder.order.push(packet(5, 15n), 32);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [2, false],
    [3, false],
    [4, false],
    [5, false],
  ]);
});

test("遅れた Object が後続の到着より後に届いても、保留した後続とまとめて媒体順に渡す", () => {
  // 20 ms 間隔の音声で、Group 11 が Group 12 の 20 ms 後に届く条件。Group 12 の到着で
  // 打ち切らず、Group 13、14 も保留するため、遅れた Group 11 を復号の先頭に戻せる。
  const recorder = createOrder(() => 1_000);
  recorder.order.push(packet(0, 10n), 0);
  recorder.order.push(packet(2, 12n), 20);
  recorder.order.push(packet(3, 13n), 25);
  recorder.order.push(packet(4, 14n), 30);
  assert.deepEqual(recorder.submitted, [[0, false]]);
  assert.equal(recorder.order.pendingCount, 3);
  // Group 11 が Group 12 の到着から 20 ms 後に届いた。
  recorder.order.push(packet(1, 11n), 40);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [1, false],
    [2, false],
    [3, false],
    [4, false],
  ]);
  assert.equal(recorder.order.pendingCount, 0);
  assert.isNull(recorder.order.holdDeadlineMs);
});

test("保留の重複と復号済み位置以前の Object は破棄する", () => {
  const recorder = createOrder(() => 100);
  recorder.order.push(packet(0, 10n), 0);
  recorder.order.push(packet(2, 12n), 1);
  // 同じ Location の重複。保留を置き換えたり二重に解放したりしない。
  recorder.order.push(packet(9, 12n), 2);
  assert.deepEqual(recorder.discarded, [9]);
  assert.equal(recorder.order.pendingCount, 1);
  // 最後に復号へ渡した Group 10 以前の Object。
  recorder.order.push(packet(8, 9n), 3);
  recorder.order.push(packet(7, 10n), 3);
  assert.deepEqual(recorder.discarded, [9, 8, 7]);
  // 直前の Group 11 が届けば保留分と一緒に渡る。
  recorder.order.push(packet(1, 11n), 4);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [1, false],
    [2, false],
  ]);
});

test("Object ID が 0 でない Object や Group の差が 2 でない Object は保留しない", () => {
  const recorder = createOrder(() => 100);
  // Object ID が 0 でない音は、この配置の隣接する Group ではない。
  recorder.order.push(packet(0, 10n, { objectId: 1n }), 0);
  recorder.order.push(packet(1, 12n), 1);
  // Group の差が 1 (連続) や 3 (二件以上欠け) では、一件の後着で順序を戻せない。
  recorder.order.push(packet(2, 13n), 2);
  recorder.order.push(packet(3, 16n), 3);
  // 状態付き Object は decoder に入らないため、位置を進めず、保留もしない。
  recorder.order.push(packet(4, 18n, { status: ObjectStatus.END_OF_GROUP }), 4);
  recorder.order.push(packet(5, 20n), 5);
  // 直前が通常に戻った後も、Group の差が 2 でなければ保留しない。
  recorder.order.push(packet(6, 23n), 6);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [1, false],
    [2, false],
    [3, false],
    [5, false],
    [6, false],
  ]);
  assert.isEmpty(recorder.calls);
  assert.isNull(recorder.order.holdDeadlineMs);
});

test("状態付き Object と空 payload は復号位置を進めず、欠けた音としても使わない", () => {
  const recorder = createOrder(() => 100);
  recorder.order.push(packet(0, 10n), 0);
  // 一つ先の Group に状態付き Object が届いても、保留も復号位置の更新もしない。
  recorder.order.push(packet(1, 12n, { status: ObjectStatus.END_OF_GROUP }), 1);
  recorder.order.push(packet(2, 12n, { payloadBytes: 0 }), 2);
  assert.isNull(recorder.order.holdDeadlineMs);
  assert.isEmpty(recorder.calls);
  assert.deepEqual(recorder.submitted, [[0, false]]);
  // 本物の Group 12 が届けば、直前の Group 10 との差 2 として保留する。
  recorder.order.push(packet(3, 12n), 3);
  assert.lengthOf(recorder.calls, 1);
  // 欠けていた Group 11 に状態付き Object が届いても、欠けた音としては使わない。
  recorder.order.push(packet(4, 11n, { status: ObjectStatus.END_OF_GROUP }), 4);
  assert.equal(recorder.order.pendingCount, 1);
  // 本物の Group 11 が届けば、保留分と媒体順に渡す。
  recorder.order.push(packet(5, 11n), 5);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [5, false],
    [3, false],
  ]);
  // 状態付き Object と空 payload は、位置を戻さず遅着としても数えない。
  recorder.order.push(packet(6, 11n, { status: ObjectStatus.END_OF_GROUP }), 6);
  recorder.order.push(packet(7, 9n, { payloadBytes: 0 }), 7);
  // 復号できる Object の重複は遅着として破棄する。
  recorder.order.push(packet(8, 11n), 8);
  assert.deepEqual(recorder.discarded, [8]);
});

test("期限を短くする上限は 40 ms で、現在時刻より先の保留だけを作る", () => {
  let deadlineMs = 1_000;
  const recorder = createOrder(() => deadlineMs);
  recorder.order.push(packet(0, 10n), 100);
  recorder.order.push(packet(2, 12n), 100);
  // 再生締切が遠くても、固定で長く待たない。
  assert.equal(recorder.order.holdDeadlineMs, 100 + AUDIO_DECODE_ORDER_MAX_HOLD_MS);
  recorder.order.expire(100 + AUDIO_DECODE_ORDER_MAX_HOLD_MS - 0.1);
  assert.equal(recorder.order.pendingCount, 1);
  recorder.order.expire(100 + AUDIO_DECODE_ORDER_MAX_HOLD_MS);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [2, false],
  ]);
  // 締切が現在時刻以前なら保留しない。
  deadlineMs = 200;
  recorder.order.push(packet(3, 14n), 200);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [2, false],
    [3, false],
  ]);
});

test("deadline が null、非有限、または現在時刻以前なら保留しない", () => {
  const values: (number | null)[] = [null, Number.NaN, Number.POSITIVE_INFINITY, 0, -1];
  for (const [index, value] of values.entries()) {
    const recorder = createOrder(() => value);
    recorder.order.push(packet(0, 10n), 0);
    recorder.order.push(packet(1, 12n), 1);
    assert.deepEqual(
      recorder.submitted,
      [
        [0, false],
        [1, false],
      ],
      String(index),
    );
    assert.lengthOf(recorder.calls, 1);
    assert.isNull(recorder.order.holdDeadlineMs);
  }
});

test("上限バイトを超える Object は保留せず、deadline も呼ばない", () => {
  const recorder = createOrder(() => 100);
  recorder.order.push(packet(0, 10n), 0);
  // payload と properties の合計で数える。
  const exact = packet(1, 12n, {
    payloadBytes: AUDIO_DECODE_ORDER_MAX_HOLD_BYTES,
    propertyBytes: 0,
  });
  recorder.order.push(exact, 1);
  assert.equal(recorder.order.pendingCount, 1);
  assert.lengthOf(recorder.calls, 1);
  assert.equal(recorder.order.flush(), 1);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [1, true],
  ]);

  const oversized = packet(2, 14n, {
    payloadBytes: AUDIO_DECODE_ORDER_MAX_HOLD_BYTES,
    propertyBytes: 1,
  });
  recorder.order.push(oversized, 2);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [1, true],
    [2, false],
  ]);
  assert.lengthOf(recorder.calls, 1);
  assert.isNull(recorder.order.holdDeadlineMs);
});

test("flushed の push は待たず、保留中の直前なら媒体順に flushed で渡す", () => {
  const recorder = createOrder(() => 100);
  recorder.order.push(packet(0, 10n), 0);
  recorder.order.push(packet(2, 12n), 1);
  // 停止の flush では、欠けていた Group 11 が後から届いても待ち直さない。
  recorder.order.push(packet(1, 11n), 2, true);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [1, true],
    [2, true],
  ]);
  // deadline は先に保留した Group 12 の判定で一度だけ呼ばれ、flushed の push では呼ばれない。
  assert.lengthOf(recorder.calls, 1);
  assert.isNull(recorder.order.holdDeadlineMs);

  // 保留中の後続を flushed で受け取った場合も、古い保留から順に渡す。
  const second = createOrder(() => 100);
  second.order.push(packet(10, 20n), 0);
  second.order.push(packet(12, 22n), 1);
  second.order.push(packet(13, 23n), 2, true);
  assert.deepEqual(second.submitted, [
    [10, false],
    [12, true],
    [13, true],
  ]);
  // 保留が無ければ、flushed の Object をそのまま渡す。
  second.order.push(packet(14, 24n), 3, true);
  assert.deepEqual(second.submitted, [
    [10, false],
    [12, true],
    [13, true],
    [14, true],
  ]);
});

test("flush は保留一件を flushed で直ちに解放し、保留が無ければ 0 を返す", () => {
  const recorder = createOrder(() => 100);
  recorder.order.push(packet(0, 10n), 0);
  recorder.order.push(packet(2, 12n), 1);
  assert.equal(recorder.order.flush(), 1);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [2, true],
  ]);
  assert.isNull(recorder.order.holdDeadlineMs);
  assert.equal(recorder.order.pendingCount, 0);
  assert.equal(recorder.order.flush(), 0);
});

test("reset は保留を破棄し、遅着として通知せず、購読前の位置を引きずらない", () => {
  const recorder = createOrder(() => 100);
  recorder.order.push(packet(0, 10n), 0);
  recorder.order.push(packet(2, 12n), 1);
  recorder.order.reset();
  assert.isNull(recorder.order.holdDeadlineMs);
  assert.equal(recorder.order.pendingCount, 0);
  // 購読の lifecycle であり、遅着として数えない。
  assert.isEmpty(recorder.discarded);
  // 購読を作り直した後は、同じ Location の Object も最初の一件として渡す。
  recorder.order.push(packet(3, 10n), 2);
  recorder.order.push(packet(4, 11n), 3);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [3, false],
    [4, false],
  ]);
});

test("discardPending は保留だけを破棄し、最後に復号へ渡した位置を残す", () => {
  // 設定の切り替えでは、保留中の Object を古い設定で復号したくない。保留は復号へ
  // 渡さず、遅着としても通知しない。復号へ渡した最後の位置は残すため、後続の
  // Object はその位置との比較を続ける。
  const recorder = createOrder(() => 100);
  recorder.order.push(packet(0, 10n), 0);
  recorder.order.push(packet(2, 12n), 1);
  assert.equal(recorder.order.pendingCount, 1);
  assert.lengthOf(recorder.calls, 1);
  recorder.order.discardPending();
  assert.equal(recorder.order.pendingCount, 0);
  assert.isNull(recorder.order.holdDeadlineMs);
  // 保留一件は復号へ渡さず、遅着の通知もしない。
  assert.deepEqual(recorder.submitted, [[0, false]]);
  assert.isEmpty(recorder.discarded);
  // 再生締切の問い合わせは、保留したときの一度だけである。
  assert.lengthOf(recorder.calls, 1);
  // 復号へ渡した Group 10 以前の Object は、従来どおり遅着として破棄する。
  recorder.order.push(packet(3, 10n), 2);
  assert.deepEqual(recorder.discarded, [3]);
  // 破棄した保留 (Group 12) より前の Object は、一つ前の位置との比較で渡す。
  recorder.order.push(packet(4, 11n), 3);
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [4, false],
  ]);
  // 保留が無いときの discardPending は、位置も通知も変えない。
  recorder.order.discardPending();
  assert.deepEqual(recorder.submitted, [
    [0, false],
    [4, false],
  ]);
  assert.deepEqual(recorder.discarded, [3]);
});

test("AudioDecodeOrder は即時の submit、flush の計数、reset の破棄をそのまま伝える", () => {
  const submittedPackets: (readonly [number, boolean])[] = [];
  const discardedPackets: number[] = [];
  const order = new AudioDecodeOrder<TestPacket>({
    submit: (item, flushed) => {
      submittedPackets.push([item.id, flushed]);
    },
    deadline: () => performance.now() + 25,
    discard: (item) => {
      discardedPackets.push(item.id);
    },
  });
  // 最初の一件は比較対象が無いため待たない。
  order.push(packet(0, 10n));
  assert.deepEqual(submittedPackets, [[0, false]]);
  // 一つ先の Group は保留する。実時間の経過には依存させず、flush と reset だけで確認する。
  order.push(packet(2, 12n));
  assert.equal(order.flush(), 1);
  assert.deepEqual(submittedPackets, [
    [0, false],
    [2, true],
  ]);
  assert.deepEqual(discardedPackets, []);
  // 保留が無ければ flush は 0。
  assert.equal(order.flush(), 0);

  order.push(packet(3, 14n));
  order.push(packet(4, 16n));
  order.reset();
  // reset は購読の lifecycle であり、遅着として数えない。
  assert.deepEqual(discardedPackets, []);
  assert.equal(order.pendingCount, 0);
  // reset の後に来た Object は、以前の位置と比較せずに渡す。
  order.push(packet(5, 10n));
  assert.deepEqual(submittedPackets.at(-1), [5, false]);
});

test("AudioDecodeOrder の discardPending は保留を復号へ渡さず、最後の位置を保つ", () => {
  // wrapper は core の保留と、その解放のために張ったタイマーだけを止める。
  // 購読のやり直しとは違い、復号へ渡した最後の位置は残す。
  const submittedPackets: (readonly [number, boolean])[] = [];
  const discardedPackets: number[] = [];
  const order = new AudioDecodeOrder<TestPacket>({
    submit: (item, flushed) => {
      submittedPackets.push([item.id, flushed]);
    },
    deadline: () => performance.now() + 25,
    discard: (item) => {
      discardedPackets.push(item.id);
    },
  });
  order.push(packet(0, 10n));
  order.push(packet(2, 12n));
  assert.equal(order.pendingCount, 1);
  order.discardPending();
  assert.equal(order.pendingCount, 0);
  // 保留が無ければ flush は何も解放せず、タイマーが残っていても復号へ渡さない。
  assert.equal(order.flush(), 0);
  assert.deepEqual(submittedPackets, [[0, false]]);
  assert.deepEqual(discardedPackets, []);
  // 破棄した保留より前の Object は、最後に復号へ渡した Group 10 との比較で渡す。
  order.push(packet(1, 11n));
  assert.deepEqual(submittedPackets, [
    [0, false],
    [1, false],
  ]);
  assert.deepEqual(discardedPackets, []);
});

test("AudioDecodeOrder の flushed の push は待ちを開始しない", () => {
  const submittedPackets: (readonly [number, boolean])[] = [];
  const order = new AudioDecodeOrder<TestPacket>({
    submit: (item, flushed) => {
      submittedPackets.push([item.id, flushed]);
    },
    deadline: () => performance.now() + 25,
  });
  order.push(packet(0, 10n));
  order.push(packet(1, 12n), true);
  // 比較対象があっても一つ先の Group でも、待たずにそのまま渡す。
  assert.deepEqual(submittedPackets, [
    [0, false],
    [1, true],
  ]);
});

test("停止では固定遅延の段を flush する前に pendingCount を取り、flushed の push で保留を消費できる", () => {
  // 高レベル API と DevTools は、既存の固定遅延の段を flush する前に保留件数を取る。
  // 段から戻った Object が欠けていた直前の一件なら、その push(..., true) が保留を
  // 消費し、保留分の submit も同じ flush の境界の flushed=true になる。
  const submittedPackets: (readonly [number, boolean])[] = [];
  const order = new AudioDecodeOrder<TestPacket>({
    submit: (item, flushed) => {
      submittedPackets.push([item.id, flushed]);
    },
    deadline: () => performance.now() + 25,
  });
  order.push(packet(0, 10n));
  order.push(packet(2, 12n));
  assert.equal(order.pendingCount, 1);
  const pendingBeforeFlush = order.pendingCount;
  order.push(packet(1, 11n), true);
  assert.equal(pendingBeforeFlush, 1);
  assert.equal(order.pendingCount, 0);
  assert.deepEqual(submittedPackets, [
    [0, false],
    [1, true],
    [2, true],
  ]);
});

test("保留はコールバックを呼ぶ前に解放済みになっている", () => {
  // submit はタイマーからも呼ばれる。コールバックの中で保留件数を読んだときに、
  // 解放前の値が見えると停止時の計数が二重になる。状態を先に進めてから通知する。
  const pendingCountsAtSubmit: number[] = [];
  const holder: { order: AudioDecodeOrder<TestPacket> | null } = { order: null };
  const order = new AudioDecodeOrder<TestPacket>({
    submit: () => {
      pendingCountsAtSubmit.push(holder.order?.pendingCount ?? -1);
    },
    deadline: () => performance.now() + 25,
  });
  holder.order = order;
  order.push(packet(0, 10n));
  order.push(packet(2, 12n));
  assert.equal(order.pendingCount, 1);
  order.flush();
  assert.deepEqual(pendingCountsAtSubmit, [0, 0]);
  assert.equal(order.pendingCount, 0);
});
