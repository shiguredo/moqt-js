/**
 * Publisher Unit Tests
 * draft-ietf-moq-transport-23 Section 3 (Publishing and Receiving Tracks)
 */

import { test, assert, expect } from "vite-plus/test";
import { ProtocolViolationError } from "./error";
import {
  MessageParameterType,
  MessageType,
  ObjectStatus,
  PublishDoneStatusCode,
} from "./message/types";
import { PublisherImpl, isErrorNotifiedByPublisher, type SharedSubgroupState } from "./publisher";
import { encodeProperties, MOQTPropertyId, TrackPropertyId } from "./properties";
import { exceedsDeliveryTimeout, readSubscriptionDeliveryTimeouts } from "./session/params";
import { createPublishedSendHistory } from "./session/publishedSendHistory";
import { createPublishReadTestContext, waitForMacrotask } from "./testSupport/bidi";
import { encodeVarint, MAX_VARINT } from "./varint";

test("Datagram の有効期限は Track と購読の有効値の最小で、更新の省略は維持する", () => {
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  publisher.setTrackProperties([
    { id: TrackPropertyId.OBJECT_DELIVERY_TIMEOUT, value: 50n },
    {
      id: MOQTPropertyId.IMMUTABLE_PROPERTIES,
      data: encodeProperties([{ id: TrackPropertyId.SUBGROUP_DELIVERY_TIMEOUT, value: 20n }]),
    },
  ]);
  assert.equal(publisher.getDatagramDeliveryTimeout(), 20n);

  publisher.updateSubscriptionDeliveryTimeouts(
    ...readSubscriptionDeliveryTimeouts([
      { type: MessageParameterType.OBJECT_DELIVERY_TIMEOUT, value: encodeVarint(10n) },
      { type: MessageParameterType.SUBGROUP_DELIVERY_TIMEOUT, value: encodeVarint(15n) },
    ]),
  );
  assert.equal(publisher.getDatagramDeliveryTimeout(), 10n);

  // 明示的な 0 で Object 側の制限を外す。省略された Subgroup 側の制限は残る。
  publisher.updateSubscriptionDeliveryTimeouts(
    ...readSubscriptionDeliveryTimeouts([
      { type: MessageParameterType.OBJECT_DELIVERY_TIMEOUT, value: encodeVarint(0n) },
    ]),
  );
  assert.equal(publisher.getDatagramDeliveryTimeout(), 15n);
  publisher.updateSubscriptionDeliveryTimeouts(undefined, 0n);
  assert.equal(publisher.getDatagramDeliveryTimeout(), 20n);
});

test("Datagram は期限と等しい時点で送信でき、わずかでも超えれば期限切れになる", () => {
  assert.isFalse(exceedsDeliveryTimeout(10, 10n));
  assert.isTrue(exceedsDeliveryTimeout(10.001, 10n));
  assert.isFalse(exceedsDeliveryTimeout(10_000, 0n));
  // 上限の varint を number に丸めると、2^64 が誤って期限と等しいと判定される。
  assert.isTrue(exceedsDeliveryTimeout(2 ** 64, MAX_VARINT));
});

test("Subgroup の先頭 Object のタイムアウトは明示値 0 を含めて購読間で共有する", async () => {
  const source = new PublisherImpl(["namespace"], "track", 0n, 0n);
  const lateSubscriber = new PublisherImpl(["namespace"], "track", 2n, 1n);
  const shared: SharedSubgroupState = {
    groupId: null,
    subgroupId: null,
    publisherPriority: null,
    firstObjectId: null,
  };
  source.setSharedSubgroupState(shared);
  lateSubscriber.setSharedSubgroupState(shared);
  lateSubscriber.setTrackProperties([
    { id: TrackPropertyId.OBJECT_DELIVERY_TIMEOUT, value: 100n },
    { id: TrackPropertyId.SUBGROUP_DELIVERY_TIMEOUT, value: 500n },
  ]);

  const payload = Uint8Array.of(0x01);
  await source.sendObject({
    groupId: 1,
    objectId: 0,
    payload,
    properties: encodeProperties([
      {
        id: MOQTPropertyId.IMMUTABLE_PROPERTIES,
        data: encodeProperties([
          { id: TrackPropertyId.OBJECT_DELIVERY_TIMEOUT, value: 0n },
          { id: TrackPropertyId.SUBGROUP_DELIVERY_TIMEOUT, value: 300n },
        ]),
      },
    ]),
  });
  assert.equal(shared.deliveryTimeouts?.objectDeliveryTimeout, 0n);
  assert.equal(
    lateSubscriber.getSubgroupDeliveryTimeout(shared.deliveryTimeouts?.subgroupDeliveryTimeout),
    300n,
  );
  assert.equal(
    lateSubscriber.getSubgroupObjectDeliveryTimeout(shared.deliveryTimeouts?.objectDeliveryTimeout),
    0n,
  );

  // 後続 Object の Property は既存の上書きを変えない。購読自身の上限はなお有効。
  await lateSubscriber.sendObject({
    groupId: 1,
    objectId: 1,
    payload,
    properties: encodeProperties([{ id: TrackPropertyId.OBJECT_DELIVERY_TIMEOUT, value: 10n }]),
  });
  assert.equal(shared.deliveryTimeouts?.objectDeliveryTimeout, 0n);
  lateSubscriber.updateSubscriptionDeliveryTimeouts(50n, 1n);
  assert.equal(
    lateSubscriber.getSubgroupDeliveryTimeout(shared.deliveryTimeouts?.subgroupDeliveryTimeout),
    1n,
  );
  assert.equal(
    lateSubscriber.getSubgroupObjectDeliveryTimeout(shared.deliveryTimeouts?.objectDeliveryTimeout),
    50n,
  );

  // 次の Group では先頭に上書きが無いため Track の設定に戻る。
  await source.sendObject({ groupId: 2, objectId: 0, payload });
  lateSubscriber.updateSubscriptionDeliveryTimeouts(0n, undefined);
  assert.isUndefined(shared.deliveryTimeouts?.objectDeliveryTimeout);
  assert.isUndefined(shared.deliveryTimeouts?.subgroupDeliveryTimeout);
  assert.equal(
    lateSubscriber.getSubgroupObjectDeliveryTimeout(shared.deliveryTimeouts?.objectDeliveryTimeout),
    100n,
  );
});

// closed 後の sendObject が必ずエラーになることは publisher.prop.ts の PBT が
// 任意の操作列で検証する。
test("closed 状態では sendDatagram がエラーになる", () => {
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  publisher.markClosed();

  assert.throws(
    () => publisher.sendDatagram({ groupId: 0, objectId: 0, payload: new Uint8Array() }),
    /closed/i,
  );
});

test("done は onDoneInternal を呼んで closed にする", async () => {
  let doneCalled = false;
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  publisher.onDoneInternal = async () => {
    doneCalled = true;
  };

  assert.equal(publisher.state, "active");
  await publisher.done();
  assert.isTrue(doneCalled);
  assert.equal(publisher.state, "closed");
});

test("done は制御ストリームの書き込み待ちと並行してデータストリームを閉じる", async () => {
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  const control = new TransformStream<MessageType>();
  const reader = control.readable.getReader();
  const writer = control.writable.getWriter();
  const events: string[] = [];
  const data = new WritableStream<Uint8Array>({
    close() {
      events.push("データストリームを閉じた");
    },
  }).getWriter();
  publisher.onDrainSubgroupStreams = () => data.close();
  publisher.onDoneInternal = () => writer.write(MessageType.PUBLISH_DONE);

  // 読み出すまで先行する制御メッセージの write はバックプレッシャーで止まる。
  const notification = publisher.enqueueStateChange(() =>
    writer.write(MessageType.PUBLISH_STATE_NOTIFY),
  );
  const done = publisher.done();
  const messages: Array<MessageType | undefined> = [];
  try {
    // マイクロタスクで開始済みのストリーム操作を進めてから、読み出し前の状態を観測する。
    await waitForMacrotask();
    assert.deepEqual(events, ["データストリームを閉じた"]);
    assert.equal(publisher.state, "active");
  } finally {
    // 失敗時も読み出して保留中の write を解放する。
    const first = await reader.read();
    const last = await reader.read();
    messages.push(first.value, last.value);
    await Promise.all([notification, done]);
    await writer.close();
  }
  assert.deepEqual(messages, [MessageType.PUBLISH_STATE_NOTIFY, MessageType.PUBLISH_DONE]);
  assert.equal(publisher.state, "closed");
});

/**
 * draft-ietf-moq-transport-23 §12.4 (Publish Done Codes):
 * 省略時は TRACK_ENDED (0x2)、EXPIRED_AUTH_TOKEN 指定時は 0x7 を PUBLISH_DONE の
 * status として送る。許可外の status は状態変更・送信より前に拒否する。
 */
test("done: 省略時は TRACK_ENDED、EXPIRED_AUTH_TOKEN 指定時は 0x7 を送る", async () => {
  const sentStatuses: PublishDoneStatusCode[] = [];
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  publisher.onDoneInternal = async (status) => {
    sentStatuses.push(status);
  };

  await publisher.done();
  assert.equal(publisher.state, "closed");
  assert.deepEqual(sentStatuses, [PublishDoneStatusCode.TRACK_ENDED]);
});

test("done: EXPIRED_AUTH_TOKEN を指定すると 0x7 を送って closed になる", async () => {
  const sentStatuses: PublishDoneStatusCode[] = [];
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  publisher.onDoneInternal = async (status) => {
    sentStatuses.push(status);
  };

  await publisher.done(PublishDoneStatusCode.EXPIRED_AUTH_TOKEN);
  assert.deepEqual(sentStatuses, [PublishDoneStatusCode.EXPIRED_AUTH_TOKEN]);
  assert.equal(publisher.state, "closed");
});

test("done: 許可外 status は onDoneInternal を呼ばず状態も変えない", async () => {
  let doneCallCount = 0;
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  publisher.onDoneInternal = async () => {
    doneCallCount++;
  };

  for (const status of [
    PublishDoneStatusCode.INTERNAL_ERROR,
    PublishDoneStatusCode.UNAUTHORIZED,
    PublishDoneStatusCode.GOING_AWAY,
    PublishDoneStatusCode.UPDATE_FAILED,
  ]) {
    assert.throws(() => publisher.done(status), /unsupported publish done status/);
  }
  assert.equal(doneCallCount, 0);
  assert.equal(publisher.state, "active");

  // 拒否後も通常の done() は使える
  await publisher.done();
  assert.equal(doneCallCount, 1);
  assert.equal(publisher.state, "closed");
});

test("done は closed 状態では onDoneInternal を呼ばない", async () => {
  let doneCallCount = 0;
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  publisher.onDoneInternal = async () => {
    doneCallCount++;
  };

  await publisher.done();
  await publisher.done();

  assert.equal(doneCallCount, 1);
});

/**
 * draft-ietf-moq-transport-23 §9.9:
 * 並行 done() 呼び出しで二重 PUBLISH_DONE 送信が起きないよう、
 * 進行中の done() を再利用して onDoneInternal を 1 回だけ実行することを検証する。
 */
test("並行 done は onDoneInternal を 1 回だけ呼ぶ", async () => {
  let doneCallCount = 0;
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  publisher.onDoneInternal = async () => {
    doneCallCount++;
    // onDoneInternal の実行中に並行 done() が入る状況を再現する
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  };

  await Promise.all([publisher.done(), publisher.done()]);

  assert.equal(doneCallCount, 1);
  assert.equal(publisher.state, "closed");
});

/**
 * 並行 done() の 2 回目は 1 回目の完了まで解決しないことを検証する。
 * no-op 即 resolve では 2 回目の done() が PUBLISH_DONE 送信完了前に解決し、
 * 呼び出し側の後続処理が誤り得るため、待ち合わせが意味論として必要。
 *
 * このテストが検出するのは「2 回目を即 resolve する fire-and-forget 化」であり、
 * 「ガードなしで 2 回目が独立に onDoneInternal を実行する」退化は
 * 「並行 done は onDoneInternal を 1 回だけ呼ぶ」テストが検出する (相互補完)。
 */
test("並行 done の 2 回目は 1 回目完了前に即 resolve しない", async () => {
  let firstCompleted = false;
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  publisher.onDoneInternal = async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
    firstCompleted = true;
  };

  const first = publisher.done();
  const second = publisher.done();

  // 2 回目の解決は 1 回目の完了後でなければならない。
  // 2 回目を即 resolve する fire-and-forget 実装に退化した場合、
  // onDoneInternal 未完了のまま second が解決してこの検証が落ちる。
  await second;
  assert.isTrue(firstCompleted);

  await first;
});

/**
 * onDoneInternal が reject した場合はガードがリセットされ、
 * 以後の done() で再試行できることを検証する。
 * (reject 後も publisherState が "active" のままの意味論を維持する)
 */
test("done が reject した場合はガードがリセットされ再試行できる", async () => {
  let doneCallCount = 0;
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  publisher.onDoneInternal = async () => {
    doneCallCount++;
    if (doneCallCount === 1) {
      throw new Error("最初の試行が失敗した");
    }
  };

  let thrown: Error | undefined;
  try {
    await publisher.done();
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }
  assert.isDefined(thrown);
  assert.equal(publisher.state, "active");

  // 再試行できる
  await publisher.done();
  assert.equal(doneCallCount, 2);
  assert.equal(publisher.state, "closed");
});

/**
 * 進行中の done() を再利用する意味論により、並行呼び出しの 2 回目も
 * 同じ reject を受けることを検証する。1 回目の失敗を 2 回目が握り潰して
 * resolve する実装に退化した場合に検出する。
 */
test("並行 done の reject は 2 回目の呼び出しにも伝播する", async () => {
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  publisher.onDoneInternal = async () => {
    throw new Error("publish に失敗した");
  };

  const results = await Promise.allSettled([publisher.done(), publisher.done()]);

  assert.equal(results[0].status, "rejected");
  assert.equal(results[1].status, "rejected");
});

/**
 * done() 実行中にセッションクローズ相当 (markClosed) が割り込んでも、
 * 1 回目の done() は onDoneInternal を完了まで実行して resolve することを
 * 検証する。markClosed 後も in-flight の done() は中断されない。
 */
test("done 実行中に markClosed されても onDoneInternal は 1 回だけ実行され完了する", async () => {
  let doneCallCount = 0;
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  publisher.onDoneInternal = async () => {
    doneCallCount++;
    // セッションクローズ相当 (publishers の markClosed) が done() 実行中に
    // 割り込む状況を再現する
    publisher.markClosed();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  };

  await publisher.done();

  assert.equal(doneCallCount, 1);
  assert.equal(publisher.state, "closed");
});

// draft-ietf-moq-transport-23 §9.2 (GOAWAY):
// "A GOAWAY MAY also be sent on a request stream to initiate migration
//  of that individual request."
// goawayCallback が設定され、GOAWAY 受信時に呼び出されることを検証する。
test("goawayCallback が設定できる", () => {
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);

  let calledUri = "";
  publisher.goawayCallback = (uri: string) => {
    calledUri = uri;
  };

  assert.isDefined(publisher.goawayCallback);
  publisher.goawayCallback!("moqt://new.example.com");
  assert.equal(calledUri, "moqt://new.example.com");
});

/**
 * draft-ietf-moq-transport-23 §11.1.1 / §11.1.2:
 * status / payload 整合と END_OF_TRACK 後送信の検証。
 * 違反は委譲前に検出し、通知と返値の reject (sendObject) または
 * 通知と同期 throw (sendDatagram) で呼び出し側へ返す。
 */

test("非 NORMAL + 非空 payload の sendObject は失敗する", async () => {
  // END_OF_GROUP と END_OF_TRACK の両方で検証する
  for (const status of [ObjectStatus.END_OF_GROUP, ObjectStatus.END_OF_TRACK] as const) {
    const errors: Error[] = [];
    const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n, (error) => {
      errors.push(error);
    });
    let sent = 0;
    publisher.onSendObject = async () => {
      sent++;
    };

    let thrown: unknown = null;
    try {
      await publisher.sendObject({
        groupId: 0,
        objectId: 0,
        payload: new Uint8Array([1]),
        status,
      });
    } catch (error) {
      thrown = error;
    }

    assert.isTrue(thrown instanceof ProtocolViolationError);
    assert.equal(errors.length, 1);
    assert.strictEqual(errors[0], thrown);
    // 通知した error には印が付く (呼び出し側が通知し直さないための判定に使う)
    assert.isTrue(isErrorNotifiedByPublisher(thrown));
    assert.equal(sent, 0);
  }
});

test("properties 付き非 NORMAL の sendObject は失敗する", async () => {
  // payload が空でも properties 付きの非 NORMAL は送れない。
  // 非 NORMAL 値間では判定が同一のため両 status で検証する
  for (const status of [ObjectStatus.END_OF_GROUP, ObjectStatus.END_OF_TRACK] as const) {
    const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
    let sent = 0;
    publisher.onSendObject = async () => {
      sent++;
    };

    let thrown: unknown = null;
    try {
      await publisher.sendObject({
        groupId: 0,
        objectId: 0,
        payload: new Uint8Array(0),
        properties: new Uint8Array([1]),
        status,
      });
    } catch (error) {
      thrown = error;
    }

    assert.isTrue(thrown instanceof ProtocolViolationError);
    assert.equal(sent, 0);
  }
});

test("NORMAL + 空 payload と status 省略の非空 payload は送信できる", async () => {
  // 正常系の誤検出がないことの検証
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  let sent = 0;
  publisher.onSendObject = async () => {
    sent++;
  };

  await publisher.sendObject({ groupId: 0, objectId: 0, payload: new Uint8Array(0) });
  await publisher.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([1]),
  });

  assert.equal(sent, 2);
});

test("END_OF_TRACK 送信後の sendObject は失敗する", async () => {
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n, (error) => {
    errors.push(error);
  });
  publisher.onSendObject = async () => {};

  await publisher.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_TRACK,
  });

  let thrown: unknown = null;
  try {
    await publisher.sendObject({ groupId: 0, objectId: 1, payload: new Uint8Array([1]) });
  } catch (error) {
    thrown = error;
  }

  assert.isTrue(thrown instanceof ProtocolViolationError);
  assert.equal(errors.length, 1);
  assert.strictEqual(errors[0], thrown);
});

test("END_OF_TRACK 送信後の sendDatagram は同期 throw する", () => {
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n, (error) => {
    errors.push(error);
  });
  publisher.onSendObject = async () => {};
  let datagramSent = 0;
  publisher.onSendDatagram = () => {
    datagramSent++;
  };

  // END_OF_TRACK 送信の受け付けで記録するため、await せずとも後続は塞がれる
  void publisher.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_TRACK,
  });

  let thrown: unknown = null;
  try {
    void publisher.sendDatagram({ groupId: 0, objectId: 1, payload: new Uint8Array([1]) });
  } catch (error) {
    thrown = error;
  }

  assert.isTrue(thrown instanceof ProtocolViolationError);
  assert.equal(datagramSent, 0);
  assert.equal(errors.length, 1);
  assert.strictEqual(errors[0], thrown);
});

test("END_OF_TRACK 送信の失敗時は記録せず再送できる", async () => {
  // 失敗した END_OF_TRACK で後続が塞がれないことの検証。
  // 委譲先の失敗は PublisherImpl 層で通知されない (呼び出し側への reject のみ)。
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  let shouldFail = true;
  publisher.onSendObject = async () => {
    if (shouldFail) {
      throw new Error("send に失敗した");
    }
  };

  let thrown: unknown = null;
  try {
    await publisher.sendObject({
      groupId: 0,
      objectId: 0,
      payload: new Uint8Array(0),
      status: ObjectStatus.END_OF_TRACK,
    });
  } catch (error) {
    thrown = error;
  }
  assert.isTrue(thrown instanceof Error);

  // 再送できること
  shouldFail = false;
  await publisher.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_TRACK,
  });

  // 記録されているため後続は失敗すること
  let second: unknown = null;
  try {
    await publisher.sendObject({ groupId: 0, objectId: 1, payload: new Uint8Array([1]) });
  } catch (error) {
    second = error;
  }
  assert.isTrue(second instanceof ProtocolViolationError);
});

test("明示 NORMAL の非空 payload と空 payload の END_OF_GROUP は送信できる", async () => {
  // 誤検出防止の裏面の検証
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  let sent = 0;
  publisher.onSendObject = async () => {
    sent++;
  };

  await publisher.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([1]),
    status: ObjectStatus.NORMAL,
  });
  await publisher.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_GROUP,
  });

  assert.equal(sent, 2);
});

test("END_OF_GROUP 送信後の同一 Group への sendObject は失敗する", async () => {
  // draft-ietf-moq-transport-23 §11.1.1 (Object Status):
  // END_OF_GROUP は Group の最終 Object を宣言するため、同じ Group への後続送信は
  // guard で拒否され、通知してから返値の reject になることを単体層で固定する。
  // 委譲先へ渡さないことと、別の Group への送信は妨げないことも合わせて確認する
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n, (error) => {
    errors.push(error);
  });
  let sent = 0;
  publisher.onSendObject = async () => {
    sent++;
  };

  await publisher.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_GROUP,
  });

  let thrown: unknown = null;
  try {
    await publisher.sendObject({ groupId: 0, objectId: 1, payload: new Uint8Array([1]) });
  } catch (error) {
    thrown = error;
  }

  assert.isTrue(thrown instanceof ProtocolViolationError);
  assert.equal(errors.length, 1);
  assert.strictEqual(errors[0], thrown);
  // 拒否した分は委譲先へ渡らない
  assert.equal(sent, 1);

  // 別の Group へは送信できる (END_OF_GROUP は宣言した Group にだけ効く)
  await publisher.sendObject({ groupId: 1, objectId: 0, payload: new Uint8Array([1]) });
  assert.equal(sent, 2);
  assert.equal(errors.length, 1);
});

test("2 回目の END_OF_TRACK 自体が拒否される", async () => {
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n, (error) => {
    errors.push(error);
  });
  publisher.onSendObject = async () => {};

  await publisher.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_TRACK,
  });

  let thrown: unknown = null;
  try {
    await publisher.sendObject({
      groupId: 0,
      objectId: 1,
      payload: new Uint8Array(0),
      status: ObjectStatus.END_OF_TRACK,
    });
  } catch (error) {
    thrown = error;
  }

  assert.isTrue(thrown instanceof ProtocolViolationError);
  assert.equal(errors.length, 1);
  assert.strictEqual(errors[0], thrown);
});

test("未 await の連続 sendObject も 2 件目が塞がれる", async () => {
  // 受け付け時記録により、await せず連続呼び出ししても後続は失敗すること
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n, (error) => {
    errors.push(error);
  });
  publisher.onSendObject = async () => {};

  const first = publisher.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_TRACK,
  });
  let thrown: unknown = null;
  try {
    await publisher.sendObject({ groupId: 0, objectId: 1, payload: new Uint8Array([1]) });
  } catch (error) {
    thrown = error;
  }
  await first;

  assert.isTrue(thrown instanceof ProtocolViolationError);
  assert.equal(errors.length, 1);
  assert.strictEqual(errors[0], thrown);
});

// ============================================================================
// LARGEST_OBJECT 用の最大 Location 追跡
// ============================================================================

/**
 * draft-ietf-moq-transport-23 §9.19.17 (LARGEST OBJECT Parameter):
 * 未送信の Publisher の最大 Location は null であることを検証する。
 */
test("getLargestLocation: 未送信は null", () => {
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  assert.isNull(publisher.getLargestLocation());
});

/**
 * draft-ietf-moq-transport-23 §9.19.17:
 * sendObject で送信した最大 Location を保持することを検証する。
 * Group が大きい方、同一 Group では Object が大きい方を最大とする。
 */
test("getLargestLocation: sendObject で最大 Location を更新する", async () => {
  const { publisher } = createPublishReadTestContext({});

  await publisher.sendObject({ groupId: 1, objectId: 2, payload: new Uint8Array() });
  assert.deepEqual(publisher.getLargestLocation(), { group: 1n, object: 2n });

  // 同一 Group のより大きい Object で更新される
  await publisher.sendObject({ groupId: 1, objectId: 5, payload: new Uint8Array() });
  assert.deepEqual(publisher.getLargestLocation(), { group: 1n, object: 5n });

  // より小さい Location では後退しない
  await publisher.sendObject({ groupId: 0, objectId: 9, payload: new Uint8Array() });
  assert.deepEqual(publisher.getLargestLocation(), { group: 1n, object: 5n });

  // より大きい Group で更新される
  await publisher.sendObject({ groupId: 3, objectId: 0, payload: new Uint8Array() });
  assert.deepEqual(publisher.getLargestLocation(), { group: 3n, object: 0n });
  await publisher.done();
});

/**
 * draft-ietf-moq-transport-23 §9.19.17:
 * sendDatagram でも最大 Location を更新することを検証する。
 */
test("getLargestLocation: sendDatagram で最大 Location を更新する", async () => {
  const { publisher } = createPublishReadTestContext({});
  await publisher.sendDatagram({ groupId: 2, objectId: 7, payload: new Uint8Array() });
  assert.deepEqual(publisher.getLargestLocation(), { group: 2n, object: 7n });
  await publisher.done();
});

/**
 * draft-ietf-moq-transport-23 §9.19.17:
 * 非整数の Group / Object ID は送信経路で fail-fast 拒否されるため、
 * 最大 Location には記録しないことを検証する。
 */
test.each([1.5, 2 ** 64])(
  "getLargestLocation: 不正な Group ID %s は記録しない",
  async (groupId) => {
    const { publisher } = createPublishReadTestContext({});

    await expect(
      publisher.sendObject({ groupId, objectId: 0, payload: new Uint8Array() }),
    ).rejects.toThrow(/invalid group id/);

    assert.isNull(publisher.getLargestLocation());
    await publisher.done();
  },
);

// ============================================================================
// draft-23 適合: paused (PAUSED=1) では Object を送信しない
// draft-ietf-moq-transport-23 §3.1.1 (Pausing Subscriptions) / §9.19.18
// ============================================================================

/**
 * draft-ietf-moq-transport-23 §3.1.1 / §9.19.18:
 * "An Established subscription is either paused or not paused.  The publisher
 *  does not send Objects on a paused subscription, and does send them when it
 *  is not paused.  Control messages, such as PUBLISH_DONE (Section 9.9), are
 *  sent regardless of whether the subscription is paused."
 * paused (PAUSED=1) のとき sendObject は委譲先を呼ばず resolve する。
 */
test("paused の sendObject は送信しない", async () => {
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  let sent = 0;
  publisher.onSendObject = async () => {
    sent++;
  };
  publisher.setPaused(true);

  await publisher.sendObject({ groupId: 0, objectId: 0, payload: new Uint8Array([1]) });

  assert.equal(sent, 0);
  // 送信していないため LARGEST_OBJECT も更新しない
  assert.isNull(publisher.getLargestLocation());
});

/**
 * paused を解除する (PAUSED=0) と再び送信されることを検証する。
 */
test("paused を解除すると sendObject は送信する", async () => {
  const { publisher, subgroupStreams } = createPublishReadTestContext({});
  publisher.setPaused(true);
  await publisher.sendObject({ groupId: 0, objectId: 0, payload: new Uint8Array([1]) });
  publisher.setPaused(false);
  await publisher.sendObject({ groupId: 0, objectId: 1, payload: new Uint8Array([2]) });

  // 先頭の Header と停止解除後の Object だけが書き込まれる。
  assert.lengthOf(subgroupStreams[0].writes, 2);
  assert.deepEqual(publisher.getLargestLocation(), { group: 0n, object: 1n });
  await publisher.done();
});

/**
 * draft-ietf-moq-transport-23 §3.1.1:
 * Datagram も Object であるため、paused (PAUSED=1) では送信しない。
 */
test("paused の sendDatagram は送信しない", () => {
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  let sent = 0;
  publisher.onSendDatagram = () => {
    sent++;
  };
  publisher.setPaused(true);

  void publisher.sendDatagram({ groupId: 0, objectId: 0, payload: new Uint8Array([1]) });

  assert.equal(sent, 0);
  assert.isNull(publisher.getLargestLocation());
});

/**
 * draft-ietf-moq-transport-23 §3.1.1:
 * "Control messages, such as PUBLISH_DONE (Section 9.9), are sent regardless
 *  of whether the subscription is paused."
 * paused (PAUSED=1) でも done() は onDoneInternal を呼ぶ。
 */
test("paused でも done は onDoneInternal を呼ぶ", async () => {
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  let doneCalled = false;
  publisher.onDoneInternal = async () => {
    doneCalled = true;
  };
  publisher.setPaused(true);

  await publisher.done();

  assert.isTrue(doneCalled);
  assert.equal(publisher.state, "closed");
});

/**
 * draft-ietf-moq-transport-23 §3.3.1 (Location Filters):
 * 「A publisher MUST NOT send objects from outside the
 *  requested range.」
 * 購読の Location Filter の範囲外 Object は送信せず、Largest Object も更新しない。
 * 範囲外に大きい Location を先に送ることで、フィルタ判定より前に
 * 最大位置が更新される退行を検出する。
 */
test("sendObject: 購読の Location Filter の範囲外は送信せず Largest Object も更新しない", async () => {
  const { publisher, subgroupStreams } = createPublishReadTestContext({});
  // 絶対指定 {5, 0}〜{5, 5} のフィルタ
  publisher.setLocationFilter({
    startGroup: 5n,
    startObject: 0n,
    endGroupDelta: 0n,
    endObject: 5n,
  });

  // 範囲外だが大きい Location {6, 0} を先に送る
  await publisher.sendObject({ groupId: 6, objectId: 0, payload: new Uint8Array() });
  // 範囲内 {5, 0}
  await publisher.sendObject({ groupId: 5, objectId: 0, payload: new Uint8Array() });

  // 範囲外は送信も Largest Object 記録もされない
  assert.lengthOf(subgroupStreams, 1);
  assert.equal(publisher.getLargestLocation()?.group, 5n);
  await publisher.done();
});

/**
 * draft-ietf-moq-transport-23 §3.3.1:
 * 範囲外の END_OF_TRACK は送信も記録もされないため、後続の送信が可能なままになる。
 */
test("sendObject: 範囲外の END_OF_TRACK は記録せず後続送信を許可する", async () => {
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n);
  const sentGroups: number[] = [];
  publisher.onSendObject = async (params) => {
    sentGroups.push(params.groupId);
  };
  publisher.setLocationFilter({ startGroup: 5n, startObject: 0n });

  // 範囲外の END_OF_TRACK は送信も記録もされない
  await publisher.sendObject({
    groupId: 4,
    objectId: 0,
    payload: new Uint8Array(),
    status: ObjectStatus.END_OF_TRACK,
  });
  // 後続の範囲内送信が可能 (endOfTrackSent が立っていない)
  await publisher.sendObject({ groupId: 5, objectId: 0, payload: new Uint8Array() });

  assert.deepEqual(sentGroups, [5]);
});

/**
 * draft-ietf-moq-transport-23 §3.3.1:
 * 購読の Location Filter の範囲外 Datagram は送信せず、Largest Object も更新しない。
 */
test("sendDatagram: 購読の Location Filter の範囲外は送信せず Largest Object も更新しない", async () => {
  const { publisher, datagramChunks } = createPublishReadTestContext({});
  publisher.setLocationFilter({
    startGroup: 5n,
    startObject: 0n,
    endGroupDelta: 0n,
    endObject: 5n,
  });

  // 範囲外だが大きい Location {6, 0} を先に送る
  await publisher.sendDatagram({ groupId: 6, objectId: 0, payload: new Uint8Array() });
  await publisher.sendDatagram({ groupId: 5, objectId: 0, payload: new Uint8Array() });

  assert.lengthOf(datagramChunks, 1);
  assert.equal(publisher.getLargestLocation()?.group, 5n);
  await publisher.done();
});

/**
 * draft-ietf-moq-transport-23 §9.9 / §9.5.1:
 * done() (TRACK_ENDED) と REQUEST_UPDATE 拒否経路 (UPDATE_FAILED) が並行しても、
 * 同じ donePromise 排他を通るため PUBLISH_DONE は 1 回だけ送られる。
 * 先に排他を取得した done() の TRACK_ENDED が勝つ。
 */
test("terminate: done() が先なら TRACK_ENDED を 1 回だけ送る", async () => {
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n);
  const statuses: PublishDoneStatusCode[] = [];
  let resolveSend!: () => void;
  const sendPromise = new Promise<void>((resolve) => {
    resolveSend = resolve;
  });
  publisher.onDoneInternal = async (status) => {
    statuses.push(status);
    await sendPromise;
  };

  // done() が排他を先に取得し、その後で拒否経路が並行する
  const donePromise = publisher.done();
  const terminatePromise = publisher.terminate(PublishDoneStatusCode.UPDATE_FAILED);
  resolveSend();
  await Promise.all([donePromise, terminatePromise]);

  assert.deepEqual(statuses, [PublishDoneStatusCode.TRACK_ENDED]);
});

/**
 * draft-ietf-moq-transport-23 §9.9 / §9.5.1:
 * 拒否経路が排他を先に取得した場合は UPDATE_FAILED を 1 回だけ送り、
 * 並行する done() は何も送らない。
 */
test("terminate: 拒否経路が先なら UPDATE_FAILED を 1 回だけ送る", async () => {
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n);
  const statuses: PublishDoneStatusCode[] = [];
  publisher.onDoneInternal = async (status) => {
    statuses.push(status);
  };

  const terminatePromise = publisher.terminate(PublishDoneStatusCode.UPDATE_FAILED);
  const donePromise = publisher.done();
  await Promise.all([terminatePromise, donePromise]);

  assert.deepEqual(statuses, [PublishDoneStatusCode.UPDATE_FAILED]);
});

/**
 * draft-ietf-moq-transport-23 §9.19.19 (NEW GROUP REQUEST Parameter):
 * "When an Original Publisher that supports dynamic Groups receives a NEW_GROUP_REQUEST
 *  with a value of 0 or a value larger than the current Group, it SHOULD end the current
 *  Group and begin a new Group as soon as practical."
 * "If the original publisher does not support dynamic Groups, it ignores the parameter"
 * DYNAMIC_GROUPS を広告した publisher だけが、値が 0 か現在の Group (送った最大の Group)
 * より大きいときにアプリへ知らせる。現在の Group 以下の値は、要求した側がその Group を
 * まだ知らないだけで、新しい Group は既に始まっている
 */
test("handleNewGroupRequest: DYNAMIC_GROUPS を広告し、値が 0 か現在の Group より大きいときだけ知らせる", async () => {
  const requests: bigint[] = [];
  const { publisher } = createPublishReadTestContext({});
  publisher.newGroupRequestCallback = (value) => {
    requests.push(value);
  };

  // 広告していなければ、どの値でも知らせない
  assert.isFalse(publisher.handleNewGroupRequest(0n));
  assert.isFalse(publisher.handleNewGroupRequest(10n));
  assert.deepEqual(requests, []);

  publisher.dynamicGroups = true;
  // まだ何も送っていなければ、どの値でも知らせる
  assert.isTrue(publisher.handleNewGroupRequest(3n));
  // Group 5 を送った後
  await publisher.sendObject({ groupId: 5, objectId: 0, payload: new Uint8Array([1]) });
  // 0 は「Group を知らない」ため知らせる
  assert.isTrue(publisher.handleNewGroupRequest(0n));
  // 現在の Group 以下は既に満たされている
  assert.isFalse(publisher.handleNewGroupRequest(5n));
  assert.isFalse(publisher.handleNewGroupRequest(1n));
  // 現在の Group より大きい
  assert.isTrue(publisher.handleNewGroupRequest(6n));
  assert.deepEqual(requests, [3n, 0n, 6n]);
  await publisher.done();
});

/**
 * publisher 層が通知した error の印
 *
 * 事前検証の違反は publisher 層が error コールバックで通知してから返値を reject する。
 * 高レベル API の start() は catalog 送信の await の reject を catch するため、
 * 通知済みかどうかを判定できないと同じ失敗を 2 回通知してしまう。
 * ここでは判定関数の真偽と、通知回数が印で変わらないことを固定する。
 * 印付きの reject が catalog 送信の await を伝わることと、start 失敗の通知の抑止は
 * createMediaPublisher.test.ts で固定する。
 */

test("handleError: 通知した error には印が付き、通知は 1 回", () => {
  // 通知の担い手である publisher 層が handleError を呼んだ error は判定関数で真になる。
  // 印を付けても通知回数は 1 回のままである
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n, (error) => {
    errors.push(error);
  });
  const failure = new Error("handler failed");

  publisher.handleError(failure);

  assert.isTrue(isErrorNotifiedByPublisher(failure));
  assert.equal(errors.length, 1);
  assert.strictEqual(errors[0], failure);
});

test("handleError: 印が付いていても通知を抑止しない", () => {
  // 印は「通知済み」を示すだけで、handleError 自身の通知を抑止しない契約を固定する。
  // 印を理由に handleError 側へ抑止を入れる改修を防ぐ (sendObject は通知してから
  // 返値を reject する契約であり、抑止してよいのは呼び出し側の catch だけである)
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n, (error) => {
    errors.push(error);
  });
  const failure = new Error("handler failed");

  publisher.handleError(failure);
  publisher.handleError(failure);

  assert.isTrue(isErrorNotifiedByPublisher(failure));
  assert.equal(errors.length, 2);
});

test("handleError: 通知していない error には印が付かない", () => {
  // 印は参照で比較するため、同じ文言の別インスタンスには付かない。通知していない error は
  // 呼び出し側が通知する (start() の catch が 1 回通知する経路を塞がない)。
  // throw される値は Error に限らないため、オブジェクト以外は判定関数が throw せず偽を返す
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n, (error) => {
    errors.push(error);
  });

  publisher.handleError(new Error("handler failed"));

  assert.isFalse(isErrorNotifiedByPublisher(new Error("handler failed")));
  assert.isFalse(isErrorNotifiedByPublisher("handler failed"));
  assert.isFalse(isErrorNotifiedByPublisher(null));
  assert.isFalse(isErrorNotifiedByPublisher(undefined));
  assert.equal(errors.length, 1);
});

test("handleError: error コールバック未指定でも印は付く", () => {
  // 印は「publisher 層がこの失敗の通知責任を果たした」ことを示すため、通知先が無くても付く。
  // 高レベル API が作る publisher には必ず error コールバックが配線されるため、
  // 印付きは利用者への通知済みでもある
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  const failure = new Error("handler failed");

  publisher.handleError(failure);

  assert.isTrue(isErrorNotifiedByPublisher(failure));
});

/**
 * closeSubgroup の契約:
 * 開いている Subgroup を閉じる内部コールバックを呼ぶ。既に closed の場合は何もしない
 * (停止の後始末では done() の後に stopSendingPaths() が通るため、throw すると
 * 後始末が途中で落ちる)。内部コールバックが未設定の場合も何もしない。
 */
test("closeSubgroup は onCloseSubgroup を呼ぶ", async () => {
  let callCount = 0;
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  publisher.onCloseSubgroup = async () => {
    callCount++;
  };

  await publisher.closeSubgroup();

  assert.equal(callCount, 1);
});

test("closeSubgroup は closed 状態では onCloseSubgroup を呼ばない", async () => {
  let callCount = 0;
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);
  publisher.onCloseSubgroup = async () => {
    callCount++;
  };
  publisher.markClosed();

  // throw しない (sendObject / sendDatagram の「closed なら throw」とは扱いを変える)
  await publisher.closeSubgroup();

  assert.equal(callCount, 0);
});

test("closeSubgroup は onCloseSubgroup が未設定でも throw しない", async () => {
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n);

  await publisher.closeSubgroup();
});

test("closeSubgroup は内部コールバックの失敗を error 通知にする", async () => {
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n, (error) => {
    errors.push(error);
  });
  publisher.onCloseSubgroup = async () => {
    throw new Error("close に失敗した");
  };

  // 返値は reject しない (呼び出し側は void で呼ぶ)
  await publisher.closeSubgroup();

  assert.equal(errors.length, 1, "error 通知が 1 回でない");
  assert.isTrue(isErrorNotifiedByPublisher(errors[0]));
});

test("closeSubgroup は内部コールバックの同期 throw も error 通知にする", async () => {
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n, (error) => {
    errors.push(error);
  });
  publisher.onCloseSubgroup = () => {
    throw new Error("同期 close に失敗した");
  };

  await publisher.closeSubgroup();

  assert.equal(errors.length, 1, "error 通知が 1 回でない");
  assert.isTrue(isErrorNotifiedByPublisher(errors[0]));
});

test("closeSubgroup は error コールバックが throw しても reject しない", async () => {
  // アプリの onError が throw しても、呼び出し側 (void) に未処理の rejection を残さない
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n, () => {
    throw new Error("アプリの error コールバックが失敗した");
  });
  publisher.onCloseSubgroup = async () => {
    throw new Error("close に失敗した");
  };

  await publisher.closeSubgroup();
});

/**
 * draft-ietf-moq-transport-23 §2.1.2 / §11.1.1 / §12.1 (条件 10):
 * 書き込みが終わる前の予約とも矛盾を検査し、先の送信を待たない呼び出しも拒否する。
 */
test("未確定の終端ビットの予約と矛盾する sendObject を拒否する", async () => {
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n, (error) => {
    errors.push(error);
  });
  let sent = 0;
  publisher.onSendObject = async (params) => {
    params.reservation?.commit();
    sent++;
  };
  const history = createPublishedSendHistory();
  publisher.setSharedSendHistory(history);
  const reservation = publisher.reserveDatagramSend({
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array([1]),
    endOfGroup: true,
  });
  if (reservation === undefined || reservation instanceof ProtocolViolationError) {
    throw new Error("終端ビットの予約が拒否された");
  }
  // 書き込みが終わる前 (確定前) でも、予約と矛盾する送信を拒否する。
  let rejected: unknown = null;
  try {
    await publisher.sendObject({ groupId: 5, objectId: 6, payload: new Uint8Array([2]) });
  } catch (error) {
    rejected = error;
  }
  assert.instanceOf(rejected, ProtocolViolationError);
  assert.deepEqual(errors, [rejected]);
  assert.equal(sent, 0, "矛盾する Object は委譲先へ渡さない");
  // 予約を解除すると、同じ送信が通る。
  reservation.release();
  await publisher.sendObject({ groupId: 5, objectId: 6, payload: new Uint8Array([2]) });
  assert.equal(sent, 1);
});

/**
 * draft-ietf-moq-transport-23 §2.1.2 / §12.1 (条件 10):
 * 予約は onSendObject 未設定、同期 throw、委譲先の resolve のどの経路でも解放し、
 * 後続の正当な送信を妨げない。
 */
test("共有履歴の予約は onSendObject 未設定・同期 throw・resolve で解放される", async () => {
  const history = createPublishedSendHistory();
  // onSendObject 未設定
  const noCallback = new PublisherImpl(["namespace"], "track", 0n, 0n);
  noCallback.setSharedSendHistory(history);
  await noCallback.sendObject({ groupId: 5, objectId: 0, payload: new Uint8Array([1]) });
  assert.equal(history.reservations.size, 0, "onSendObject 未設定でも予約を残さない");
  assert.equal(history.groups.size, 0);
  // 同期 throw
  const throwing = new PublisherImpl(["namespace"], "track", 0n, 1n);
  throwing.setSharedSendHistory(history);
  throwing.onSendObject = () => {
    throw new Error("同期 throw");
  };
  let thrown: unknown = null;
  try {
    await throwing.sendObject({
      groupId: 5,
      objectId: 1,
      payload: new Uint8Array(0),
      status: ObjectStatus.END_OF_GROUP,
    });
  } catch (error) {
    thrown = error;
  }
  assert.instanceOf(thrown, Error);
  assert.equal(history.reservations.size, 0, "同期 throw でも予約を残さない");
  // commit / release を呼ばないで resolve
  const resolving = new PublisherImpl(["namespace"], "track", 0n, 2n);
  resolving.setSharedSendHistory(history);
  resolving.onSendObject = async () => {};
  await resolving.sendObject({
    groupId: 5,
    objectId: 2,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_TRACK,
  });
  assert.equal(history.reservations.size, 0, "委譲先が resolve しても予約を残さない");
  const resolvingObject = new PublisherImpl(["namespace"], "track", 0n, 3n);
  resolvingObject.setSharedSendHistory(history);
  resolvingObject.onSendObject = async () => {};
  await resolvingObject.sendObject({ groupId: 6, objectId: 0, payload: new Uint8Array([3]) });
  assert.equal(history.reservations.size, 0, "通常 Object でも予約を残さない");
});

/**
 * draft-ietf-moq-transport-23 §11.1.1 / §12.1 (条件 10):
 * 同じ送信の onOmitted が二度呼ばれても解除は一度だけにし、後から受理した
 * END_OF_TRACK の記録を取り消さない。
 */
test("同じ送信の onOmitted を二度呼んでも後の END_OF_TRACK の記録を消さない", async () => {
  const history = createPublishedSendHistory();
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n, (error) => {
    errors.push(error);
  });
  publisher.setSharedSendHistory(history);
  let omitFirst: (() => void) | undefined;
  let rejectFirst: ((error: Error) => void) | undefined;
  let calls = 0;
  publisher.onSendObject = (params) => {
    calls += 1;
    if (calls === 1) {
      // 最初の送信は onOmitted を保持し、後から二度目の onOmitted と reject を起こす。
      omitFirst = () => params.onOmitted?.();
      return new Promise<void>((_resolve, reject) => {
        rejectFirst = reject;
      });
    }
    return Promise.resolve();
  };
  const first = publisher.sendObject({
    groupId: 5,
    objectId: 0,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_TRACK,
  });
  // 最初の送信の見送りが決まり、END_OF_TRACK の記録が解除される。
  omitFirst?.();
  // 解除後に次の END_OF_TRACK が受理される。
  await publisher.sendObject({
    groupId: 6,
    objectId: 0,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_TRACK,
  });
  // 最初の送信の遅延した失敗通知 (二度目の onOmitted と reject) が後の記録を消さない。
  omitFirst?.();
  rejectFirst?.(new Error("最初の送信が失敗した"));
  await first.catch(() => {});
  // 後の END_OF_TRACK の記録が残っているため、次の END_OF_TRACK は拒否される。
  let rejected: unknown = null;
  try {
    await publisher.sendObject({
      groupId: 7,
      objectId: 0,
      payload: new Uint8Array(0),
      status: ObjectStatus.END_OF_TRACK,
    });
  } catch (error) {
    rejected = error;
  }
  assert.instanceOf(rejected, ProtocolViolationError);
  assert.deepEqual(errors, [rejected], "拒否は一度だけ通知する");
});

/**
 * draft-ietf-moq-transport-23 §11.1.1 / §12.1 (条件 10):
 * 同じ送信の onOmitted が二度呼ばれても解除は一度だけにし、後から受理した
 * END_OF_GROUP の記録を取り消さない。
 */
test("同じ送信の onOmitted を二度呼んでも後の END_OF_GROUP の記録を消さない", async () => {
  const history = createPublishedSendHistory();
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });
  publisher.setSharedSendHistory(history);
  let omitFirst: (() => void) | undefined;
  let rejectFirst: ((error: Error) => void) | undefined;
  let calls = 0;
  publisher.onSendObject = (params) => {
    calls += 1;
    if (calls === 1) {
      // 最初の送信は onOmitted を保持し、後から二度目の onOmitted と reject を起こす。
      omitFirst = () => params.onOmitted?.();
      return new Promise<void>((_resolve, reject) => {
        rejectFirst = reject;
      });
    }
    return Promise.resolve();
  };
  const first = publisher.sendObject({
    groupId: 5,
    objectId: 0,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_GROUP,
  });
  // 最初の送信の見送りが決まり、Group 5 の END_OF_GROUP の記録が解除される。
  omitFirst?.();
  // 解除後に同じ Group 5 の END_OF_GROUP が受理される。
  await publisher.sendObject({
    groupId: 5,
    objectId: 1,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_GROUP,
  });
  // 最初の送信の遅延した失敗通知 (二度目の onOmitted と reject) が後の記録を消さない。
  omitFirst?.();
  rejectFirst?.(new Error("最初の送信が失敗した"));
  await first.catch(() => {});
  // 後の END_OF_GROUP の記録が残っているため、同じ Group 5 への送信は拒否される。
  let rejected: unknown = null;
  try {
    await publisher.sendObject({ groupId: 5, objectId: 2, payload: new Uint8Array([1]) });
  } catch (error) {
    rejected = error;
  }
  assert.instanceOf(rejected, ProtocolViolationError);
  assert.deepEqual(errors, [rejected], "拒否は一度だけ通知する");
});

/**
 * draft-ietf-moq-transport-23 §11.1.1 / §12.1 (条件 10):
 * 別 Group の END_OF_GROUP を挟んで同じ Group の記録が上書きされた後でも、
 * 古い送信の初回の解除が新しい世代の記録を消さない。
 */
test("古い END_OF_GROUP 送信の解除は後から受理した同じ Group の記録を消さない", async () => {
  const history = createPublishedSendHistory();
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["namespace"], "track", 0n, 0n, (error) => {
    errors.push(error);
  });
  publisher.setSharedSendHistory(history);
  let omitFirst: (() => void) | undefined;
  let rejectFirst: ((error: Error) => void) | undefined;
  let calls = 0;
  publisher.onSendObject = (params) => {
    calls += 1;
    if (calls === 1) {
      // 最初の送信 (Group 5) だけを後から失敗させる。
      omitFirst = () => params.onOmitted?.();
      return new Promise<void>((_resolve, reject) => {
        rejectFirst = reject;
      });
    }
    return Promise.resolve();
  };
  // A: Group 5 の END_OF_GROUP を受理する (未完了)。
  const first = publisher.sendObject({
    groupId: 5,
    objectId: 0,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_GROUP,
  });
  // B: Group 6 の END_OF_GROUP を受理する。Group 5 の記録は上書きされる。
  await publisher.sendObject({
    groupId: 6,
    objectId: 0,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_GROUP,
  });
  // C: Group 5 の END_OF_GROUP を受理する。これが Group 5 の新しい記録になる。
  await publisher.sendObject({
    groupId: 5,
    objectId: 1,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_GROUP,
  });
  // A が失敗し、初回の onOmitted と reject が届く。
  omitFirst?.();
  rejectFirst?.(new Error("最初の送信が失敗した"));
  await first.catch(() => {});
  // C の Group 5 の記録が残っているため、Group 5 への送信は拒否される。
  let rejected: unknown = null;
  try {
    await publisher.sendObject({ groupId: 5, objectId: 2, payload: new Uint8Array([1]) });
  } catch (error) {
    rejected = error;
  }
  assert.instanceOf(rejected, ProtocolViolationError);
  assert.deepEqual(errors, [rejected], "拒否は一度だけ通知する");
});
