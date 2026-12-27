/**
 * session/publish.ts の publishSendObject 系の単体テスト
 *
 * ID 値域の fail-fast 検証 (不正 Group / Object ID で通知 + reject / throw し、
 * ストリーム未生成・統計カウント不変のまま失敗する) と、単一 write 化の検証。
 */

import { test, assert, expect } from "vite-plus/test";
import { PublisherImpl, isErrorNotifiedByPublisher } from "../publisher";
import { ProtocolViolationError, SessionError } from "../error";
import { concatUint8Arrays } from "../testSupport/helpers";
import {
  publishClosePublisherStream,
  publishSendDatagram,
  publishSendObject,
  publishSendObjectInternal,
} from "./publish";
import type { SessionInternal } from "./types";
import { SessionImpl } from "../session";
import {
  asSessionInternal,
  createPublishReadTestContext,
  createTestWebTransport,
} from "../testSupport/bidi";
import { rememberClosedSubgroup } from "./closedSubgroups";
import { createPublishedSendHistory } from "./publishedSendHistory";
import { encodeObjectFields, decodeObjectDatagram, SubgroupHeaderType } from "../dataStream";
import { ObjectStatus } from "../message";
import { calculateObjectIdDelta } from "./params";
import { mergeDeliveryTimeoutObjectProperties } from "../properties";

test("Publisher: 未定義の Object Status はストリーム作成前に拒否する", async () => {
  const { publisher, subgroupStreams } = createPublishReadTestContext({});
  try {
    await expect(
      publisher.sendObject({
        groupId: 0,
        objectId: 0,
        payload: new Uint8Array(),
        status: 5 as ObjectStatus,
      }),
    ).rejects.toThrow(/invalid object status/);

    assert.isEmpty(subgroupStreams);
    assert.isNull(publisher.getLargestLocation());
  } finally {
    await publisher.done();
  }
});

test("Publisher: 送信できない Datagram は最大位置を更新しない", async () => {
  const { publisher, datagramChunks } = createPublishReadTestContext({});
  try {
    await publisher.sendDatagram({ groupId: 3, objectId: 1, payload: Uint8Array.of(1) });
    assert.deepEqual(publisher.getLargestLocation(), { group: 3n, object: 1n });
    // テスト用 WebTransport の上限は 65,536 バイト。ヘッダーを含めると超える。
    await publisher.sendDatagram({ groupId: 8, objectId: 1, payload: new Uint8Array(65_536) });
    await publisher.sendDatagram({ groupId: 9, objectId: 1, payload: new Uint8Array(65_537) });
    assert.lengthOf(datagramChunks, 1);
    assert.deepEqual(publisher.getLargestLocation(), { group: 3n, object: 1n });
    assert.throws(
      () => publisher.sendDatagram({ groupId: 2 ** 64, objectId: 0, payload: Uint8Array.of(2) }),
      /invalid group id/,
    );
    assert.deepEqual(publisher.getLargestLocation(), { group: 3n, object: 1n });
  } finally {
    await publisher.done();
  }
});

test("Publisher: 空の Datagram は Normal Status を明示する", async () => {
  const { publisher, datagramChunks } = createPublishReadTestContext({});
  try {
    await publisher.sendDatagram({
      groupId: 7,
      objectId: 3,
      payload: new Uint8Array(),
      properties: Uint8Array.of(0x01, 0x02),
      priority: 12,
    });
    // §11.1.1 / §11.2.1: 0x21 は Properties を持つ STATUS。優先度と末尾の Normal を確認する。
    assert.deepEqual(datagramChunks, [
      Uint8Array.of(
        0x21,
        Number(publisher.getTrackAlias()),
        7,
        3,
        12,
        2,
        1,
        2,
        ObjectStatus.NORMAL,
      ),
    ]);
  } finally {
    await publisher.done();
  }
});

test("Publisher: 空の Datagram と END_OF_GROUP の同時指定は状態更新前に拒否する", async () => {
  const { publisher, datagramChunks } = createPublishReadTestContext({});
  try {
    // Status と END_OF_GROUP のビットは同時に立てられない。End of Group Status とは意味が異なる。
    assert.throws(
      () =>
        publisher.sendDatagram({
          groupId: 7,
          objectId: 3,
          payload: new Uint8Array(),
          endOfGroup: true,
        }),
      /empty datagram/,
    );
    assert.isEmpty(datagramChunks);
    assert.isNull(publisher.getLargestLocation());
  } finally {
    await publisher.done();
  }
});

/**
 * createUnidirectionalStream を差し替えた publishSendObjectInternal 用の session を作る
 *
 * 実ストリームを返す factory を渡し、await 中の状態変化を再現するテストで使う。
 */
function createSessionWithStreamFactory(
  createUnidirectionalStream: () => Promise<WritableStream<Uint8Array>>,
): SessionInternal {
  // ストリーム生成だけを差し替えた実 WebTransport で実 SessionImpl を構築する。
  // createUnidirectionalStream が返す WritableStream はテスト側の実物である。
  const testTransport = createTestWebTransport({
    unidirectionalStream: () => createUnidirectionalStream(),
  });
  return asSessionInternal(new SessionImpl(testTransport.transport, {}));
}

/**
 * publishSendObjectInternal を駆動するための session を構築する。
 *
 * createUnidirectionalStream は呼び出し回数を記録してから実ストリームを返す。
 * ストリーム機構は実物 (ReadableStream / WritableStream) で構成する。
 */
function createSessionForPublish(): {
  session: SessionInternal;
  unidirectionalStreamCreated: () => number;
  closedWithError: () => SessionError | undefined;
} {
  let unidirectionalStreamCreatedCount = 0;

  const testTransport = createTestWebTransport({
    unidirectionalStream: () => {
      unidirectionalStreamCreatedCount++;
      return new WritableStream<Uint8Array>();
    },
  });
  // closeWithError の実挙動は ConnectCallbacks.error で観測する
  let closedWithError: SessionError | undefined;
  const impl = new SessionImpl(testTransport.transport, {
    error(error) {
      if (error instanceof SessionError) {
        closedWithError = error;
      }
    },
  });

  return {
    session: asSessionInternal(impl),
    unidirectionalStreamCreated: () => unidirectionalStreamCreatedCount,
    closedWithError: () => closedWithError,
  };
}

/**
 * datagram 送信 API を指定して publish 用のセッションを構築する
 *
 * WebTransport の datagram 送信 API は実装によって持つものが異なるため、
 * `datagrams` に載せる API だけを切り替える。WritableStream はモックではなく
 * WHATWG Streams の実物を使い、sink に渡された chunk を記録する。
 *
 * @param apis.writable - 旧 API (datagrams.writable) の WritableStream。持たせない場合は未指定
 * @param apis.createWritable - 現行 API (datagrams.createWritable()) が返す WritableStream の
 *   ファクトリ。持たせない場合は未指定
 */
function createSessionWithDatagramApis(apis: {
  writable?: WritableStream<Uint8Array>;
  createWritable?: () => WritableStream<Uint8Array>;
}): SessionInternal {
  // datagrams の API 構成だけを差し替えた実 WebTransport で実 SessionImpl を構築する
  const testTransport = createTestWebTransport({
    ...(apis.writable !== undefined ? { datagramWritable: apis.writable } : {}),
    ...(apis.createWritable !== undefined ? { datagramCreateWritable: apis.createWritable } : {}),
    omitDatagramWritable: apis.writable === undefined,
  });
  return asSessionInternal(new SessionImpl(testTransport.transport, {}));
}

/**
 * write された chunk を到着順に記録する実 WritableStream を作る
 */
function createRecordingWritable(): { writable: WritableStream<Uint8Array>; chunks: Uint8Array[] } {
  const chunks: Uint8Array[] = [];
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      chunks.push(chunk);
    },
  });
  return { writable, chunks };
}

/**
 * draft-ietf-moq-transport-23 Section 11.3.1 (Subgroup Header):
 * Subgroup Header の trackAlias / groupId は varint (最大 2^64-1) でエンコードされる。
 * 2^64 以上の値はエンコードできないため、ストリーム生成前に throw し、
 * ストリームが生成されないことを検証する。
 */
test("publishSendObjectInternal: groupId が 2^64 以上の場合はストリーム未生成で throw する", async () => {
  const { session, unidirectionalStreamCreated } = createSessionForPublish();
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n);

  let thrown: Error | undefined;
  try {
    await publishSendObjectInternal(session, publisher, {
      // 2^64 は double で正確に表現できるため number のまま渡し、
      // publishSendObjectInternal 内の BigInt 変換で 2^64n になる
      groupId: 2 ** 64,
      objectId: 0,
      payload: new Uint8Array([1, 2, 3]),
    });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("invalid group id"));
  // 方式 (b): ヘッダエンコードをストリーム生成前に移動したため、throw 時点で
  // ストリームが未生成であり、統計カウントも増えない
  assert.equal(unidirectionalStreamCreated(), 0);
  assert.equal(session.statsUnidirectionalStreamsOpened, 0);
  assert.equal(session.publisherStreams.size, 0);
});

/**
 * draft-ietf-moq-transport-23 Section 11.3.1 (Subgroup Header):
 * 正常範囲の groupId は従来どおりストリームを生成してヘッダを書き込むことを検証する。
 */
test("publishSendObjectInternal: 正常範囲の groupId はストリームを生成する", async () => {
  const { session, unidirectionalStreamCreated } = createSessionForPublish();
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n);

  let thrown: Error | undefined;
  try {
    await publishSendObjectInternal(session, publisher, {
      groupId: 0,
      objectId: 0,
      payload: new Uint8Array([1, 2, 3]),
    });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isUndefined(thrown);
  assert.equal(unidirectionalStreamCreated(), 1);
  assert.equal(session.statsUnidirectionalStreamsOpened, 1);
  assert.equal(session.publisherStreams.size, 1);
});

/**
 * draft-ietf-moq-transport-23 §3.1.2 (Subscription State Management):
 * peer のキャンセル (STOP_SENDING / RESET_STREAM) で closed になった publisher は、
 * キャンセル後に実行されたキュー済みの送信で新しい Subgroup ストリームを開かない。
 */
test("publishSendObjectInternal: closed の publisher は新しいストリームを生成しない", async () => {
  const { session, unidirectionalStreamCreated } = createSessionForPublish();
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n);
  publisher.markClosed();

  await publishSendObjectInternal(session, publisher, {
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([1, 2, 3]),
  });

  assert.equal(unidirectionalStreamCreated(), 0);
  assert.equal(session.statsUnidirectionalStreamsOpened, 0);
  assert.equal(session.publisherStreams.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §3.1.2 (Subscription State Management):
 * createUnidirectionalStream の await 中に peer キャンセルで closed になった場合、
 * 開いたストリームを reset し、送信中の publisherStreams には登録しない。
 */
test("publishSendObjectInternal: createUnidirectionalStream の await 中に closed になった場合は登録しない", async () => {
  const aborted: unknown[] = [];
  let resolveStream!: (stream: WritableStream<Uint8Array>) => void;
  const streamPromise = new Promise<WritableStream<Uint8Array>>((resolve) => {
    resolveStream = resolve;
  });
  const session = createSessionWithStreamFactory(() => streamPromise);
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n);

  const sendPromise = publishSendObjectInternal(session, publisher, {
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([1, 2, 3]),
  });
  // createUnidirectionalStream の await 中に peer キャンセル相当で closed にする
  publisher.markClosed();
  resolveStream(
    new WritableStream<Uint8Array>({
      abort(reason) {
        aborted.push(reason);
      },
    }),
  );
  await sendPromise;

  assert.equal(session.statsUnidirectionalStreamsOpened, 1);
  assert.equal(publisher.getDataStreamCount(), 1n);
  assert.equal(session.publisherStreams.size, 0);
  assert.deepEqual(aborted, ["peer cancelled subscription"]);
});

/**
 * draft-ietf-moq-transport-23 §3.1.1 (Pausing Subscriptions):
 * createUnidirectionalStream の await 中に paused (PAUSED=1) になった場合、
 * 開いたストリームとして数えて RESET し、送信中の publisherStreams には登録しない。
 */
test("publishSendObjectInternal: 生成待ち中に paused になった場合も開いたストリームを数える", async () => {
  const aborted: unknown[] = [];
  let resolveStream!: (stream: WritableStream<Uint8Array>) => void;
  const streamPromise = new Promise<WritableStream<Uint8Array>>((resolve) => {
    resolveStream = resolve;
  });
  const session = createSessionWithStreamFactory(() => streamPromise);
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n);

  const sendPromise = publishSendObjectInternal(session, publisher, {
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([1, 2, 3]),
  });
  // createUnidirectionalStream の await 中に PAUSED=1 へ変わる
  publisher.setPaused(true);
  resolveStream(
    new WritableStream<Uint8Array>({
      abort(reason) {
        aborted.push(reason);
      },
    }),
  );
  await sendPromise;

  assert.equal(session.statsUnidirectionalStreamsOpened, 1);
  assert.equal(publisher.getDataStreamCount(), 1n);
  assert.equal(session.publisherStreams.size, 0);
  assert.deepEqual(aborted, ["subscription paused"]);
});

/**
 * draft-ietf-moq-transport-23 §3.1.1 (Pausing Subscriptions):
 * Subgroup Header の write の await 中に paused (PAUSED=1) になった場合、
 * Object を送らずにストリームを RESET し、送信中の publisherStreams には登録しない。
 */
test("publishSendObjectInternal: header write の await 中に paused になった場合は登録しない", async () => {
  const aborted: unknown[] = [];
  let resolveWrite!: () => void;
  const writeGate = new Promise<void>((resolve) => {
    resolveWrite = resolve;
  });
  let resolveWriteStarted!: () => void;
  const writeStarted = new Promise<void>((resolve) => {
    resolveWriteStarted = resolve;
  });
  const stream = new WritableStream<Uint8Array>({
    write() {
      resolveWriteStarted();
      return writeGate;
    },
    abort(reason) {
      aborted.push(reason);
    },
  });
  const session = createSessionWithStreamFactory(async () => stream);
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n);

  const sendPromise = publishSendObjectInternal(session, publisher, {
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([1, 2, 3]),
  });
  // header の write が始まるまで待ち、その await 中に PAUSED=1 へ変わる
  await writeStarted;
  publisher.setPaused(true);
  resolveWrite();
  await sendPromise;

  // header は送信済みのため、空 Subgroup としてデータストリーム数を計上する
  assert.equal(session.statsUnidirectionalStreamsOpened, 1);
  // 空 Subgroup も PUBLISH_DONE の Stream Count に含まれる
  assert.equal(publisher.getDataStreamCount(), 1n);
  assert.equal(session.publisherStreams.size, 0);
  assert.deepEqual(aborted, ["subscription paused"]);
});

/**
 * draft-ietf-moq-transport-23 §11.3.1:
 * Object ID が 2^64 以上の場合、ストリーム生成前に throw し、
 * ストリームが生成されないことを検証する (groupId 検証と同位置)。
 */
test("publishSendObjectInternal: objectId が 2^64 以上の場合はストリーム未生成で throw する", async () => {
  const { session, unidirectionalStreamCreated } = createSessionForPublish();
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n);

  let thrown: Error | undefined;
  try {
    await publishSendObjectInternal(session, publisher, {
      groupId: 0,
      objectId: 2 ** 64,
      payload: new Uint8Array([1, 2, 3]),
    });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("invalid object id"));
  // 検証はストリーム生成より前のため、副作用が残らない
  assert.equal(unidirectionalStreamCreated(), 0);
  assert.equal(session.statsUnidirectionalStreamsOpened, 0);
  assert.equal(session.publisherStreams.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §11.3.1:
 * Object ID が負の場合もストリーム生成前に throw することを検証する。
 */
test("publishSendObjectInternal: objectId が負の場合はストリーム未生成で throw する", async () => {
  const { session, unidirectionalStreamCreated } = createSessionForPublish();
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n);

  let thrown: Error | undefined;
  try {
    await publishSendObjectInternal(session, publisher, {
      groupId: 0,
      objectId: -1,
      payload: new Uint8Array([1, 2, 3]),
    });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("invalid object id"));
  assert.equal(unidirectionalStreamCreated(), 0);
  assert.equal(session.statsUnidirectionalStreamsOpened, 0);
  assert.equal(session.publisherStreams.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §11.3.1:
 * 公開 sendObject に不正 objectId を渡すと、返値 Promise が reject し、
 * セッションを閉じないことを検証する。通知契約のため error 通知も行う。
 */
test("publishSendObject: 不正 objectId (-1) で reject しセッションを閉じない", async () => {
  // 不正値は fail-fast で呼び出し元へ返し、セッション全体は閉じない
  const { session, unidirectionalStreamCreated, closedWithError } = createSessionForPublish();
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });

  let rejected: Error | undefined;
  try {
    await publishSendObject(session, publisher, {
      groupId: 0,
      objectId: -1,
      payload: new Uint8Array([1, 2, 3]),
    });
  } catch (error) {
    rejected = error instanceof Error ? error : new Error(String(error));
  }

  // 返値 Promise が reject し、通知契約のため error 通知も行う (同一オブジェクト)
  assert.isDefined(rejected);
  assert.isTrue(rejected!.message.includes("invalid object id"));
  assert.equal(errors.length, 1);
  assert.strictEqual(errors[0], rejected);
  // 通知済みの印が付く (呼び出し側が同じ失敗を通知し直さないための判定に使う)
  assert.isTrue(isErrorNotifiedByPublisher(rejected));
  // セッションは閉じない
  assert.isUndefined(closedWithError());
  // 新規 Group でもストリームが生成されず、統計も進まない
  assert.equal(unidirectionalStreamCreated(), 0);
  assert.equal(session.statsUnidirectionalStreamsOpened, 0);
  assert.equal(session.publisherStreams.size, 0);
  assert.equal(session.publisherSendQueues.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §11.3.1:
 * 公開 sendObject に 2^64 以上の objectId を渡すと、返値 Promise が reject し、
 * セッションを閉じないことを検証する。
 */
test("publishSendObject: objectId が 2^64 以上の場合に reject しセッションを閉じない", async () => {
  // 上限超過も fail-fast で呼び出し元へ返す
  const { session, unidirectionalStreamCreated, closedWithError } = createSessionForPublish();
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });

  let rejected: Error | undefined;
  try {
    await publishSendObject(session, publisher, {
      groupId: 0,
      objectId: 2 ** 64,
      payload: new Uint8Array([1, 2, 3]),
    });
  } catch (error) {
    rejected = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(rejected);
  assert.isTrue(rejected!.message.includes("invalid object id"));
  assert.equal(errors.length, 1);
  assert.strictEqual(errors[0], rejected);
  assert.isUndefined(closedWithError());
  assert.equal(unidirectionalStreamCreated(), 0);
  assert.equal(session.statsUnidirectionalStreamsOpened, 0);
  assert.equal(session.publisherStreams.size, 0);
  assert.equal(session.publisherSendQueues.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §11.3.1:
 * 公開 sendObject に 2^64 以上の groupId を渡すと、返値 Promise が reject し、
 * セッションを閉じないことを検証する (objectId と同一契約)。
 */
test("publishSendObject: groupId が 2^64 以上の場合に reject しセッションを閉じない", async () => {
  // groupId の範囲外も objectId と同じ fail-fast 契約に揃える
  const { session, unidirectionalStreamCreated, closedWithError } = createSessionForPublish();
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });

  let rejected: Error | undefined;
  try {
    await publishSendObject(session, publisher, {
      groupId: 2 ** 64,
      objectId: 0,
      payload: new Uint8Array([1, 2, 3]),
    });
  } catch (error) {
    rejected = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(rejected);
  assert.isTrue(rejected!.message.includes("invalid group id"));
  assert.equal(errors.length, 1);
  assert.strictEqual(errors[0], rejected);
  // 通知済みの印が付く (呼び出し側が同じ失敗を通知し直さないための判定に使う)
  assert.isTrue(isErrorNotifiedByPublisher(rejected));
  assert.isUndefined(closedWithError());
  assert.equal(unidirectionalStreamCreated(), 0);
  assert.equal(session.statsUnidirectionalStreamsOpened, 0);
  assert.equal(session.publisherStreams.size, 0);
  assert.equal(session.publisherSendQueues.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §11.3.1:
 * 公開 sendObject に範囲外 priority を渡すと、返値 Promise が reject し、
 * FIN 等の副作用なしに失敗することを検証する。
 */
test("publishSendObject: 範囲外 priority (300) で reject し副作用を残さない", async () => {
  // 丸め送信せず fail-fast で呼び出し元へ返す
  const { session, unidirectionalStreamCreated, closedWithError } = createSessionForPublish();
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });

  let rejected: Error | undefined;
  try {
    await publishSendObject(session, publisher, {
      groupId: 0,
      objectId: 0,
      payload: new Uint8Array([1, 2, 3]),
      priority: 300,
    });
  } catch (error) {
    rejected = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(rejected);
  assert.isTrue(rejected!.message.includes("invalid publisher priority"));
  assert.equal(errors.length, 1);
  assert.strictEqual(errors[0], rejected);
  // 通知済みの印が付く (呼び出し側が同じ失敗を通知し直さないための判定に使う)
  assert.isTrue(isErrorNotifiedByPublisher(rejected));
  assert.isUndefined(closedWithError());
  assert.equal(unidirectionalStreamCreated(), 0);
  assert.equal(session.statsUnidirectionalStreamsOpened, 0);
  assert.equal(session.publisherStreams.size, 0);
  assert.equal(session.publisherSendQueues.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §11.3.1:
 * 内部実装に直接不正 priority を渡すと、既存ストリームの FIN なしに
 * throw することを検証する (ID 検証と同位置のため副作用なし)。
 */
test("publishSendObjectInternal: 不正 priority で既存ストリームを FIN せず throw する", async () => {
  // Group 切替で旧ストリームの FIN が走る配置にし、不正 priority で呼ぶ
  const { session, unidirectionalStreamCreated } = createSessionForPublish();
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n);
  let finCalled = false;
  const oldWritable = new WritableStream<Uint8Array>({
    close() {
      finCalled = true;
    },
  });
  session.publisherStreams.set(1n, {
    groupId: 0n,
    writer: oldWritable.getWriter(),
    previousObjectId: 5n,
    omittedObjects: false,
  });

  let thrown: Error | undefined;
  try {
    await publishSendObjectInternal(session, publisher, {
      groupId: 1,
      objectId: 0,
      payload: new Uint8Array([1, 2, 3]),
      priority: 300,
    });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  // 検証は lookup・FIN より前のため、旧ストリームは閉じず新規も作らない
  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("invalid publisher priority"));
  assert.isFalse(finCalled);
  assert.equal(unidirectionalStreamCreated(), 0);
  assert.isTrue(session.publisherStreams.has(1n));
  assert.equal(session.publisherStreams.get(1n)?.groupId, 0n);
  assert.equal(session.publisherStreams.get(1n)?.previousObjectId, 5n);
});

/**
 * draft-ietf-moq-transport-23 §11.3.1:
 * 公開 sendObject の境界値 0 / 255 は従来どおり送信できることを検証する。
 */
test("publishSendObject: 境界値 0 / 255 の priority は送信できる", async () => {
  // 有効範囲の両端は fail-fast に掛からない
  for (const priority of [0, 255]) {
    const { session, unidirectionalStreamCreated } = createSessionForPublish();
    const errors: Error[] = [];
    const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
      errors.push(error);
    });

    await publishSendObject(session, publisher, {
      groupId: 0,
      objectId: 0,
      payload: new Uint8Array([1, 2, 3]),
      priority,
    });

    assert.equal(errors.length, 0);
    assert.equal(unidirectionalStreamCreated(), 1);
  }
});

/**
 * draft-ietf-moq-transport-23 §11.3.1:
 * 公開 sendObject に -1 / 非整数の priority を渡すと reject することを検証する。
 */
test("publishSendObject: -1 / 非整数の priority で reject する", async () => {
  // 代表値 300 以外の不正値も同一経路で拒否する
  for (const priority of [-1, 1.5]) {
    const { session, unidirectionalStreamCreated, closedWithError } = createSessionForPublish();
    const errors: Error[] = [];
    const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
      errors.push(error);
    });

    let rejected: Error | undefined;
    try {
      await publishSendObject(session, publisher, {
        groupId: 0,
        objectId: 0,
        payload: new Uint8Array([1, 2, 3]),
        priority,
      });
    } catch (error) {
      rejected = error instanceof Error ? error : new Error(String(error));
    }

    assert.isDefined(rejected);
    assert.isTrue(rejected!.message.includes("invalid publisher priority"));
    assert.equal(errors.length, 1);
    assert.isUndefined(closedWithError());
    assert.equal(unidirectionalStreamCreated(), 0);
  }
});

/**
 * draft-ietf-moq-transport-23 §11.2:
 * datagram 送信に不正 objectId を渡すと、通知して throw することを検証する
 * (戻り値が void のため throw 維持。sendObject の通知 + reject と対称)。
 */
test("publishSendDatagram: 不正 objectId で通知して throw する", () => {
  // 送信前に検証し、通知してから throw する
  const { session, closedWithError } = createSessionForPublish();
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });

  let thrown: Error | undefined;
  try {
    void publishSendDatagram(session, publisher, {
      groupId: 0,
      objectId: -1,
      payload: new Uint8Array([1, 2, 3]),
    });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("invalid object id"));
  assert.equal(errors.length, 1);
  assert.strictEqual(errors[0], thrown);
  assert.isUndefined(closedWithError());
});

/**
 * draft-ietf-moq-transport-23 §11.2:
 * datagram 送信に範囲外 priority を渡すと、通知して throw することを検証する。
 */
test("publishSendDatagram: 範囲外 priority (300) で通知して throw する", () => {
  // 丸め送信せず fail-fast で呼び出し元へ返す
  const { session, closedWithError } = createSessionForPublish();
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });

  let thrown: Error | undefined;
  try {
    void publishSendDatagram(session, publisher, {
      groupId: 0,
      objectId: 0,
      payload: new Uint8Array([1, 2, 3]),
      priority: 300,
    });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("invalid publisher priority"));
  assert.equal(errors.length, 1);
  assert.strictEqual(errors[0], thrown);
  assert.isUndefined(closedWithError());
  // 検証は writer 取得より前のため、datagram writer は生成されない
  assert.isUndefined(session.datagramWriter);
});

/**
 * draft-ietf-moq-transport-23 §11.2:
 * datagram 送信の境界値 0 / 255 は従来どおり送信できることを検証する。
 */
test("publishSendDatagram: 境界値 0 / 255 の priority は送信できる", () => {
  // 有効範囲の両端は fail-fast に掛からず writer を取得する
  for (const priority of [0, 255]) {
    const { session, closedWithError } = createSessionForPublish();
    const errors: Error[] = [];
    const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
      errors.push(error);
    });

    void publishSendDatagram(session, publisher, {
      groupId: 0,
      objectId: 0,
      payload: new Uint8Array([1, 2, 3]),
      priority,
    });

    assert.equal(errors.length, 0);
    assert.isUndefined(closedWithError());
    assert.isDefined(session.datagramWriter);
  }
});

/**
 * draft-ietf-moq-transport-23 §11.2:
 * datagram 送信に -1 / 非整数の priority を渡すと通知して throw することを検証する。
 */
test("publishSendDatagram: -1 / 非整数の priority で通知して throw する", () => {
  // 代表値 300 以外の不正値も同一経路で拒否する
  for (const priority of [-1, 1.5]) {
    const { session, closedWithError } = createSessionForPublish();
    const errors: Error[] = [];
    const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
      errors.push(error);
    });

    let thrown: Error | undefined;
    try {
      void publishSendDatagram(session, publisher, {
        groupId: 0,
        objectId: 0,
        payload: new Uint8Array([1, 2, 3]),
        priority,
      });
    } catch (error) {
      thrown = error instanceof Error ? error : new Error(String(error));
    }

    assert.isDefined(thrown);
    assert.isTrue(thrown!.message.includes("invalid publisher priority"));
    assert.equal(errors.length, 1);
    assert.isUndefined(closedWithError());
    assert.isUndefined(session.datagramWriter);
  }
});

/**
 * WebKit (Safari) は datagram の送信に現行仕様の `datagrams.createWritable()` だけを
 * 持ち、旧仕様の `datagrams.writable` を持たない。createWritable() 経由で datagram を
 * 送れることを検証する。この経路が無いと Safari では datagram 配送の音声が必ず
 * 失敗する (映像は単方向ストリームなので影響を受けない)。
 *
 * https://w3c.github.io/webtransport/#dom-webtransportdatagramduplexstream-createwritable
 */
test("publishSendDatagram: createWritable() だけを持つ実装でも datagram を送信できる", async () => {
  const { writable, chunks } = createRecordingWritable();
  const session = createSessionWithDatagramApis({
    createWritable: () => writable,
  });
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });

  await publishSendDatagram(session, publisher, {
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([1, 2, 3]),
  });

  assert.equal(errors.length, 0);
  assert.equal(chunks.length, 1);
  // noUncheckedIndexedAccess のため、件数の確認後も undefined を排除してから読む
  const encoded = chunks[0];
  assert.isDefined(encoded);
  if (encoded === undefined) {
    return;
  }
  const [decoded, consumed] = decodeObjectDatagram(encoded);
  assert.equal(consumed, encoded.length);
  assert.deepEqual(decoded.payload, new Uint8Array([1, 2, 3]));
  assert.isDefined(session.datagramWriter);
});

/**
 * 旧 API (`writable`) と現行 API (`createWritable()`) の両方を持つ実装 (Firefox) では、
 * 現行仕様の `createWritable()` を使うことを検証する。`writable` は仕様から削除済みで
 * あるため、両方を持つ実装では現行 API を選ぶ。
 */
test("publishSendDatagram: 両方の API を持つ実装では createWritable() を使う", async () => {
  const legacy = createRecordingWritable();
  const current = createRecordingWritable();
  const session = createSessionWithDatagramApis({
    writable: legacy.writable,
    createWritable: () => current.writable,
  });
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });

  await publishSendDatagram(session, publisher, {
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([4, 5, 6]),
  });

  assert.equal(errors.length, 0);
  // 旧 API の経路には 1 つも書かれない
  assert.equal(legacy.chunks.length, 0);
  assert.equal(current.chunks.length, 1);
});

test("publishSendDatagram: sink とエラー通知の両方が失敗しても送信 Promise は解決する", async () => {
  const failure = new Error("Datagram の書き込みが失敗した");
  const session = createSessionWithDatagramApis({
    writable: new WritableStream<Uint8Array>({
      write() {
        throw failure;
      },
    }),
  });
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
    throw new Error("アプリのエラー通知が失敗した");
  });

  // write の失敗を一度だけ通知し、通知の例外を未処理の rejection として残さない。
  await publishSendDatagram(session, publisher, {
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([1]),
  });
  assert.deepEqual(errors, [failure]);
});

/**
 * datagram 送信 API をどちらも持たない実装では、原因の分かるエラーで失敗することを
 * 検証する。旧実装は `datagrams.writable` を無条件に参照していたため、API を持たない
 * 実装では TypeError (undefined の getWriter) になっていた。
 */
test("publishSendDatagram: datagram 送信 API が無い場合は理由の分かるエラーで throw する", () => {
  // どちらの API も持たない実装を作る
  const session = createSessionWithDatagramApis({});
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });

  let thrown: Error | undefined;
  try {
    void publishSendDatagram(session, publisher, {
      groupId: 0,
      objectId: 0,
      payload: new Uint8Array([1, 2, 3]),
    });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("does not support sending datagrams"));
  // writer の取得に失敗したため保持しない
  assert.isUndefined(session.datagramWriter);
  // 送信経路の取得は通知経路 (handleError) を通らない
  assert.equal(errors.length, 0);
});

/**
 * draft-ietf-moq-transport-23 §11.3.1:
 * 公開 sendObject に負の groupId を渡すと、返値 Promise が reject することを検証する。
 */
test("publishSendObject: groupId が負の場合に reject しセッションを閉じない", async () => {
  // 上限超過と同様に fail-fast で呼び出し元へ返す
  const { session, unidirectionalStreamCreated, closedWithError } = createSessionForPublish();
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });

  let rejected: Error | undefined;
  try {
    await publishSendObject(session, publisher, {
      groupId: -1,
      objectId: 0,
      payload: new Uint8Array([1, 2, 3]),
    });
  } catch (error) {
    rejected = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(rejected);
  assert.isTrue(rejected!.message.includes("invalid group id"));
  assert.equal(errors.length, 1);
  assert.strictEqual(errors[0], rejected);
  assert.isUndefined(closedWithError());
  assert.equal(unidirectionalStreamCreated(), 0);
  assert.equal(session.publisherStreams.size, 0);
  assert.equal(session.publisherSendQueues.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §11.3.1:
 * 公開 sendObject に非整数の objectId を渡すと、返値 Promise が reject することを検証する。
 */
test("publishSendObject: 非整数の objectId で reject しセッションを閉じない", async () => {
  // 非整数は整数チェックで弾き、同一の通知 + reject 経路で返す
  const { session, unidirectionalStreamCreated, closedWithError } = createSessionForPublish();
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });

  let rejected: Error | undefined;
  try {
    await publishSendObject(session, publisher, {
      groupId: 0,
      objectId: 1.5,
      payload: new Uint8Array([1, 2, 3]),
    });
  } catch (error) {
    rejected = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(rejected);
  assert.isTrue(rejected!.message.includes("invalid object id"));
  assert.equal(errors.length, 1);
  assert.strictEqual(errors[0], rejected);
  assert.isUndefined(closedWithError());
  assert.equal(unidirectionalStreamCreated(), 0);
  assert.equal(session.publisherStreams.size, 0);
  assert.equal(session.publisherSendQueues.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §11.3.1:
 * 公開 sendObject に非整数の groupId を渡すと、返値 Promise が reject することを検証する。
 */
test("publishSendObject: 非整数の groupId で reject しセッションを閉じない", async () => {
  // objectId と同じ整数チェックで弾く
  const { session, unidirectionalStreamCreated, closedWithError } = createSessionForPublish();
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });

  let rejected: Error | undefined;
  try {
    await publishSendObject(session, publisher, {
      groupId: 1.5,
      objectId: 0,
      payload: new Uint8Array([1, 2, 3]),
    });
  } catch (error) {
    rejected = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(rejected);
  assert.isTrue(rejected!.message.includes("invalid group id"));
  assert.equal(errors.length, 1);
  assert.strictEqual(errors[0], rejected);
  assert.isUndefined(closedWithError());
  assert.equal(unidirectionalStreamCreated(), 0);
  assert.equal(session.publisherStreams.size, 0);
  assert.equal(session.publisherSendQueues.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §11.2:
 * datagram 送信に不正 groupId を渡すと、通知して throw することを検証する。
 */
test("publishSendDatagram: 不正 groupId で通知して throw する", () => {
  // objectId と同様に送信前に検証する
  const { session, closedWithError } = createSessionForPublish();
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });

  let thrown: Error | undefined;
  try {
    void publishSendDatagram(session, publisher, {
      groupId: 2 ** 64,
      objectId: 0,
      payload: new Uint8Array([1, 2, 3]),
    });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("invalid group id"));
  assert.equal(errors.length, 1);
  assert.strictEqual(errors[0], thrown);
  assert.isUndefined(closedWithError());
});

/** Uint8Array 配列を連結するヘルパー */
/**
 * 書き込まれたチャンクを記録するセッションを構築する。
 *
 * ストリーム機構は実物 (WritableStream) で構成し、write 完了した
 * チャンクのみを記録する (保留中の書き込みは完了扱いにしない)。
 */
function createChunkRecordingSession(): {
  session: SessionInternal;
  written: Uint8Array[];
} {
  const written: Uint8Array[] = [];
  const testTransport = createTestWebTransport({
    unidirectionalStream: () =>
      new WritableStream<Uint8Array>({
        write(chunk) {
          written.push(chunk);
        },
      }),
  });
  const session = asSessionInternal(new SessionImpl(testTransport.transport, {}));
  return { session, written };
}

/**
 * オブジェクトバイト列の write を遅延させるセッションを構築する。
 *
 * ヘッダー write は即完了し、オブジェクトバイト列 write の完了は呼び出し側が
 * releaseObjectWrite() で解放するまで保留される。完了したチャンクのみを
 * 記録するため、割り込みで失敗した書き込みはワイヤに残らない。
 */
function createCloseInterleavingSession(): {
  session: SessionInternal;
  completed: Uint8Array[];
  objectWriteStarted: Promise<void>;
  releaseObjectWrite: () => void;
} {
  const completed: Uint8Array[] = [];
  let resolveObjectStarted!: () => void;
  const objectWriteStarted = new Promise<void>((resolve) => {
    resolveObjectStarted = resolve;
  });
  let releaseObjectWrite!: () => void;
  let writeCount = 0;
  const testTransport = createTestWebTransport({
    unidirectionalStream: () =>
      new WritableStream<Uint8Array>({
        write(chunk): Promise<void> {
          writeCount++;
          if (writeCount === 1) {
            // ヘッダー write は即完了する
            completed.push(chunk);
            return Promise.resolve();
          }
          if (writeCount === 2) {
            // オブジェクトバイト列 write は解放まで保留する
            resolveObjectStarted();
            return new Promise<void>((resolve) => {
              releaseObjectWrite = () => {
                completed.push(chunk);
                resolve();
              };
            });
          }
          completed.push(chunk);
          return Promise.resolve();
        },
      }),
  });
  const session = asSessionInternal(new SessionImpl(testTransport.transport, {}));
  return {
    session,
    completed,
    objectWriteStarted,
    releaseObjectWrite: () => releaseObjectWrite(),
  };
}

/**
 * draft-ietf-moq-transport-23 §11.3 / §11.3.2:
 * オブジェクトバイト列の write 待ちに close (FIN) が割り込んでも、宣言
 * payloadLength 未達の partial ワイヤが生成されず、完全なバイト列の後に FIN
 * が出ることを検証する。実 WritableStream 注入で確定的に駆動し、モックは
 * 使わない。
 */
test("publishSendObject: 書き込み待ちへの close 割り込みで完全なバイト列の後に FIN が出る", async () => {
  const { session, completed, objectWriteStarted, releaseObjectWrite } =
    createCloseInterleavingSession();
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });
  const payload = new Uint8Array([1, 2, 3, 4]);

  const promise = publishSendObject(session, publisher, { groupId: 0, objectId: 0, payload });
  // オブジェクトバイト列 write が保留されるまで待ってから close を割り込ませる
  // (SessionImpl.close() の closeWriterSafely 相当の FIN)
  await objectWriteStarted;
  const internalWriter = session.publisherStreams.get(1n)?.writer;
  assert.isDefined(internalWriter);
  const closePromise = internalWriter!.close();
  releaseObjectWrite();
  await promise;
  await closePromise;

  // 完了したのはヘッダーと完全なバイト列のみで、部分バイトは残らない
  assert.equal(completed.length, 2);
  const objectProperties = mergeDeliveryTimeoutObjectProperties(undefined, undefined, undefined);
  const expectedFields = encodeObjectFields(
    calculateObjectIdDelta(-1n, 0n),
    BigInt(payload.length),
    SubgroupHeaderType.FIRST_OBJ_EXT,
    ObjectStatus.NORMAL,
    objectProperties,
  );
  assert.deepEqual(completed[1], concatUint8Arrays([expectedFields, payload]));
  // 失敗していないため error 通知はなく、closedSubgroups にも登録されない
  assert.equal(errors.length, 0);
  assert.isFalse(session.closedSubgroups.get(1n)?.has(0n) ?? false);
});

/**
 * 閉じたストリームへの送信は write 失敗として closedSubgroups へ登録後に
 * publisher の error コールバックへ通知され、sendObject の返却 Promise は
 * reject しないことを検証する。
 */
test("publishSendObject: 閉じたストリームへの送信は error 通知し reject しない", async () => {
  const { session, written } = createChunkRecordingSession();
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });
  const payload = new Uint8Array([1, 2, 3, 4]);

  await publishSendObject(session, publisher, { groupId: 0, objectId: 0, payload });
  const countAfterFirst = written.length;
  // SessionImpl.close() 相当: 送信ストリームを FIN で閉じる
  const internalWriter = session.publisherStreams.get(1n)?.writer;
  assert.isDefined(internalWriter);
  await internalWriter!.close();
  // 同一 Group への送信は閉じた writer への write で失敗する
  await publishSendObject(session, publisher, { groupId: 0, objectId: 1, payload });

  // 返却 Promise は reject せず、error コールバックで通知される
  assert.equal(errors.length, 1);
  // FIN 済みストリームへの再送禁止のため closedSubgroups に登録される
  assert.isTrue(session.closedSubgroups.get(1n)?.has(0n));
  // 新しいバイトはワイヤに出ない
  assert.equal(written.length, countAfterFirst);
});

// ============================================================================
// publishClosePublisherStream のタイマー解放
// writer.close のタイムアウトは確定時に解放する
// ============================================================================

test("publishClosePublisherStream: 詰まった close は短い timeout で打ち切り掃除する", async () => {
  // 終わらない close でも短い timeout で打ち切り、登録を掃除する
  const { session } = createSessionForPublish();
  // 実ストリームに書き込みを詰まらせ、close が終わらない状態を作る
  const stuck = new WritableStream<Uint8Array>({
    write: () => new Promise<void>(() => {}),
  });
  const stuckWriter = stuck.getWriter();
  const aborted: unknown[] = [];
  const originalAbort = stuckWriter.abort.bind(stuckWriter);
  stuckWriter.abort = async (reason?: unknown) => {
    aborted.push(reason);
    return originalAbort(reason);
  };
  const payload = new Uint8Array([1, 2, 3]);
  // 書き込みを詰まらせる (完了を待たず、close を終わらなくする)
  void stuckWriter.write(payload).catch(() => {});
  session.publisherStreams.set(1n, {
    groupId: 0n,
    writer: stuckWriter,
    previousObjectId: 0n,
    omittedObjects: false,
  });
  rememberClosedSubgroup(session.closedSubgroups, 1n, 0n);

  const started = Date.now();
  await publishClosePublisherStream(session, 1n, 30);
  const elapsed = Date.now() - started;

  // 短い timeout で打ち切られ、登録と終了済み記録が掃除される
  assert.isBelow(elapsed, 2000);
  // RESET の完了も確認できなければ、PUBLISH_DONE を送れる状態ではない。
  assert.deepEqual(aborted, ["publisher stream cleanup"]);
  assert.equal(session.sessionState, "closed");
  assert.isFalse(session.publisherStreams.has(1n));
  assert.isFalse(session.closedSubgroups.has(1n));
  stuckWriter.releaseLock();
});

// ============================================================================
// draft-23 適合: 送信関数の paused 参照
// draft-ietf-moq-transport-23 §3.1.1 (Pausing Subscriptions) / §9.19.18 (PAUSED)
// ============================================================================

/**
 * draft-ietf-moq-transport-23 §3.1.1:
 * "The publisher does not send Objects on a paused subscription"
 * 内部送信関数を直接呼んでも paused (PAUSED=1) ではストリームを生成しない。
 */
test("publishSendObject: paused ではストリームを生成しない", async () => {
  const { session, unidirectionalStreamCreated } = createSessionForPublish();
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n);
  publisher.setPaused(true);

  await publishSendObject(session, publisher, {
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([1]),
  });

  assert.equal(unidirectionalStreamCreated(), 0);
  assert.equal(session.publisherStreams.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §9.19.18 / §3.1.1:
 * キュー投入時には unpaused でも、待機中に PAUSED=1 (paused) へ変わると
 * 送信せず、§11.3.2 の省略として扱う (送信キューでの再確認)。
 */
test("publishSendObject: キュー待機中に paused になると送信しない", async () => {
  const { session, unidirectionalStreamCreated } = createSessionForPublish();
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n);

  // 同一トラックの先行送信をキューに残したままにする
  let releaseFirst!: () => void;
  const firstSend = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  session.publisherSendQueues.set(1n, firstSend);

  const sendPromise = publishSendObject(session, publisher, {
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([1]),
  });

  // キュー待機中に paused へ変える
  publisher.setPaused(true);
  releaseFirst();
  await sendPromise;

  // paused 中に実行されたためストリームは生成されない
  assert.equal(unidirectionalStreamCreated(), 0);
  assert.equal(session.publisherStreams.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §3.1.1:
 * Datagram も Object であるため、paused (PAUSED=1) では送信経路に入らない。
 */
test("publishSendDatagram: paused では datagram writer を取得しない", () => {
  const { session } = createSessionForPublish();
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n);
  publisher.setPaused(true);

  void publishSendDatagram(session, publisher, {
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([1]),
  });

  // 送信経路に入っていれば datagramWriter が取得されるため、未取得を検証する
  assert.isUndefined(session.datagramWriter);
});

/**
 * draft-ietf-moq-transport-23 §11.1.1 / §11.2.1 / §12.1 (条件 10):
 * 書き込みに成功した時点で、共有の送信履歴へ予約を確定する。
 */
test("publishSendDatagram: 書き込み成功で予約を確定する", async () => {
  const { writable, chunks } = createRecordingWritable();
  const session = createSessionWithDatagramApis({ writable });
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n);
  const history = createPublishedSendHistory();
  publisher.setSharedSendHistory(history);
  await publishSendDatagram(session, publisher, {
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array([1]),
    endOfGroup: true,
  });
  assert.lengthOf(chunks, 1);
  assert.equal(history.reservations.size, 0, "確定した予約を残さない");
  assert.deepEqual(history.groups.get(5n), {
    maxObjectId: 5n,
    endOfGroupBitId: 5n,
    endOfGroupStatusId: undefined,
  });
});

/**
 * draft-ietf-moq-transport-23 §11.2.1 / §12.1 (条件 10):
 * 書き込みが失敗したら確定せず、その送信の予約だけを解除する。通知と Promise の
 * 扱いは変えない。
 */
test("publishSendDatagram: 書き込み失敗で予約だけを解除し、通知と Promise は変えない", async () => {
  const failure = new Error("Datagram の書き込みが失敗した");
  const session = createSessionWithDatagramApis({
    writable: new WritableStream<Uint8Array>({
      write() {
        throw failure;
      },
    }),
  });
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });
  const history = createPublishedSendHistory();
  publisher.setSharedSendHistory(history);
  await publishSendDatagram(session, publisher, {
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array([1]),
    endOfGroup: true,
  });
  assert.deepEqual(errors, [failure]);
  assert.equal(history.reservations.size, 0, "失敗した送信の予約を残さない");
  assert.equal(history.groups.size, 0, "失敗した送信を確定しない");
});

/**
 * draft-ietf-moq-transport-23 §2.1.2 / §11.1.1 / §12.1 (条件 10):
 * ヘッダーは書き込めても Object 本体の書き込みに失敗した場合は確定しない。
 */
test("publishSendObject: 本体の書き込みに失敗したら予約を確定しない", async () => {
  const failure = new Error("Object 本体の書き込みが失敗した");
  let writes = 0;
  let failed = false;
  const session = createSessionWithStreamFactory(async () => {
    let streamWrites = 0;
    return new WritableStream<Uint8Array>({
      write() {
        writes += 1;
        streamWrites += 1;
        // 最初のストリームの 2 回目 (本体) だけ失敗させる。再送用のストリームは成功する。
        if (!failed && streamWrites >= 2) {
          failed = true;
          throw failure;
        }
      },
    });
  });
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });
  publisher.onSendObject = (params) => publishSendObject(session, publisher, params);
  const history = createPublishedSendHistory();
  publisher.setSharedSendHistory(history);
  await publisher.sendObject({
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_TRACK,
  });
  assert.deepEqual(errors, [failure]);
  assert.equal(writes, 2, "ヘッダーは成功し本体の書き込みで失敗する");
  assert.isNull(history.endOfTrackLocation, "失敗した送信を確定しない");
  assert.equal(history.reservations.size, 0, "失敗した送信の予約を残さない");
  // 失敗した END_OF_TRACK の記録は解除され、後続の Group へ送信できる。
  await publisher.sendObject({ groupId: 6, objectId: 0, payload: new Uint8Array([1]) });
  assert.deepEqual(errors, [failure], "後続の送信は成功し error 通知も増えない");
  assert.equal(history.groups.get(6n)?.maxObjectId, 0n, "後続の送信は確定する");
});

/**
 * draft-ietf-moq-transport-23 §3.1.1 / §12.1 (条件 10):
 * キュー待機中に paused へ変わって見送った送信も、予約だけを解除する。
 */
test("publishSendObject: キュー待機中に見送った送信の予約を解放する", async () => {
  const { session, unidirectionalStreamCreated } = createSessionForPublish();
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n);
  publisher.onSendObject = (params) => publishSendObject(session, publisher, params);
  const history = createPublishedSendHistory();
  publisher.setSharedSendHistory(history);
  // 同一トラックの先行送信をキューに残したままにする
  let releaseFirst!: () => void;
  const firstSend = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  session.publisherSendQueues.set(1n, firstSend);
  const sendPromise = publisher.sendObject({
    groupId: 5,
    objectId: 0,
    payload: new Uint8Array([1]),
  });
  // キュー待機中に paused へ変える
  publisher.setPaused(true);
  releaseFirst();
  await sendPromise;
  // paused 中に実行されたためストリームは生成されない
  assert.equal(unidirectionalStreamCreated(), 0);
  assert.equal(history.reservations.size, 0, "見送った送信の予約を残さない");
  assert.equal(history.groups.size, 0, "見送った送信を確定しない");
});

/**
 * draft-ietf-moq-transport-23 §2.1.2 / §11.1.1 / §12.1 (条件 10):
 * 共有履歴と矛盾する Datagram は、通知してから同期 throw し、書き込まない。
 */
test("publishSendDatagram: 共有履歴と矛盾する送信は通知して throw し、書き込まない", async () => {
  const { writable, chunks } = createRecordingWritable();
  const session = createSessionWithDatagramApis({ writable });
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });
  const history = createPublishedSendHistory();
  publisher.setSharedSendHistory(history);
  await publishSendDatagram(session, publisher, {
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array([1]),
    endOfGroup: true,
  });
  let thrown: unknown = null;
  try {
    void publishSendDatagram(session, publisher, {
      groupId: 5,
      objectId: 6,
      payload: new Uint8Array([2]),
    });
  } catch (error) {
    thrown = error;
  }
  assert.instanceOf(thrown, ProtocolViolationError);
  assert.deepEqual(errors, [thrown]);
  assert.lengthOf(chunks, 1, "拒否した Datagram は書き込まない");
  assert.equal(history.reservations.size, 0, "拒否した送信の予約を残さない");
});

/**
 * draft-ietf-moq-transport-23 §11.2 / §11.2.1:
 * サイズ超過で見送る Datagram は、書き込みの前に return するため予約しない。
 */
test("publishSendDatagram: サイズ超過で見送った Datagram は予約しない", async () => {
  const { writable, chunks } = createRecordingWritable();
  const session = createSessionWithDatagramApis({ writable });
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n);
  const history = createPublishedSendHistory();
  publisher.setSharedSendHistory(history);
  await publishSendDatagram(session, publisher, {
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array(70_000),
    endOfGroup: true,
  });
  assert.lengthOf(chunks, 0);
  assert.equal(history.reservations.size, 0, "見送った送信の予約を残さない");
  assert.equal(history.groups.size, 0, "見送った送信を確定しない");
});

/**
 * draft-ietf-moq-transport-23 §3.1.1 / §12.1 (条件 10):
 * paused で見送った Datagram は、送信経路に入らないため予約しない。
 */
test("publishSendDatagram: paused で見送った Datagram は予約しない", async () => {
  const { writable, chunks } = createRecordingWritable();
  const session = createSessionWithDatagramApis({ writable });
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n);
  const history = createPublishedSendHistory();
  publisher.setSharedSendHistory(history);
  publisher.setPaused(true);
  await publishSendDatagram(session, publisher, {
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array([1]),
    endOfGroup: true,
  });
  assert.lengthOf(chunks, 0);
  assert.equal(history.reservations.size, 0, "見送った送信の予約を残さない");
  assert.equal(history.groups.size, 0);
  publisher.setPaused(false);
});

/**
 * draft-ietf-moq-transport-23 §2.1.2 / §11.1.1 / §12.1 (条件 10):
 * Object の書き込みが失敗した場合も、予約だけを解除して確定しない。
 */
test("publishSendObject: 書き込み失敗で予約だけを解除する", async () => {
  const failure = new Error("Object の書き込みが失敗した");
  const session = createSessionWithStreamFactory(
    async () =>
      new WritableStream<Uint8Array>({
        write() {
          throw failure;
        },
      }),
  );
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });
  publisher.onSendObject = (params) => publishSendObject(session, publisher, params);
  const history = createPublishedSendHistory();
  publisher.setSharedSendHistory(history);
  await publisher.sendObject({
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_TRACK,
  });
  assert.deepEqual(errors, [failure]);
  assert.equal(history.reservations.size, 0, "失敗した送信の予約を残さない");
  assert.isNull(history.endOfTrackLocation, "失敗した送信の終端境界を確定しない");
});

/**
 * draft-ietf-moq-transport-23 §11.1.1 / §12.1 (条件 10):
 * END_OF_GROUP ステータスのストリーム生成に失敗した場合、Group を閉じる記録を
 * 解除して同じ Group へ再送できる。ストリーム登録前の失敗を使うのは、本体の
 * 書き込み失敗では Group 自体が閉じてしまい、同じ Group への再送を比較できないため。
 */
test("publishSendObject: END_OF_GROUP のストリーム生成失敗後は同じ Group へ再送できる", async () => {
  const failure = new Error("ストリーム生成が失敗した");
  let created = 0;
  const session = createSessionWithStreamFactory(async () => {
    created += 1;
    if (created === 1) throw failure;
    return new WritableStream<Uint8Array>();
  });
  const errors: Error[] = [];
  const publisher = new PublisherImpl(["test"], "track", 0n, 1n, (error) => {
    errors.push(error);
  });
  publisher.onSendObject = (params) => publishSendObject(session, publisher, params);
  const history = createPublishedSendHistory();
  publisher.setSharedSendHistory(history);
  await publisher.sendObject({
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_GROUP,
  });
  assert.deepEqual(errors, [failure]);
  assert.equal(history.reservations.size, 0, "失敗した送信の予約を残さない");
  assert.isUndefined(
    history.groups.get(5n)?.endOfGroupStatusId,
    "失敗した END_OF_GROUP を確定しない",
  );
  // END_OF_GROUP の購読内の記録が解除されているため、同じ Group の ID 6 を送れる。
  await publisher.sendObject({ groupId: 5, objectId: 6, payload: new Uint8Array([1]) });
  assert.equal(created, 2, "再送で新しいストリームを生成する");
  assert.equal(history.groups.get(5n)?.maxObjectId, 6n, "再送した Object を確定する");
  assert.deepEqual(errors, [failure], "再送は成功し error 通知も増えない");
});
