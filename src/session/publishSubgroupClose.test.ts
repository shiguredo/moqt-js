/**
 * session/publish.ts の単体テスト: Subgroup ストリームの閉じ方 (FIN / RESET)
 *
 * draft-ietf-moq-transport-23 §11.3.2 (Closing Subgroup Streams):
 * "If a sender closes the stream before delivering all such objects to the QUIC
 *  stream, it MUST reset the stream.  This includes, but is not limited to:
 *  ... Omitting a Subgroup Object because the subscription is paused"
 * 省略 (paused (PAUSED=1) 中、または購読の Location Filter の範囲外による見送り) がある
 * Subgroup は RESET、無い Subgroup は FIN で閉じることを、実ストリームの sink で
 * close / abort を区別して検証する。
 * モックは使わず、実 WritableStream と実 Map で検証する。
 */

import { test, assert } from "vite-plus/test";
import { PublisherImpl, type SharedSubgroupState } from "../publisher";
import { ObjectStatus } from "../message";
import { decodeObjectFields, decodeSubgroupHeader, SubgroupHeaderType } from "../dataStream";
import { ProtocolViolationError } from "../error";
import type { SessionInternal } from "./types";
import { SessionImpl } from "../session";
import {
  asSessionInternal,
  createTestWebTransport,
  type SubgroupStreamRecord,
} from "../testSupport/bidi";
import {
  publishClosePublisherStream,
  publishCloseSubgroup,
  publishCloseSubgroupStream,
  publishMarkStreamOmitted,
  publishResetPublisherStream,
  publishSendObject,
  publishSendObjectInternal,
} from "./publish";

/**
 * publishSendObject を公開経路 (PublisherImpl.sendObject) から駆動するハーネス
 *
 * `createUnidirectionalStream` は close / abort を記録する実 WritableStream を返す。
 */
function createHarness(
  options: {
    /**
     * 実 sink の write 完了を待たせるフック。省略時は即座に完了する。
     * record.writes へ現在のチャンクを積んだ後に呼ぶ。
     */
    write?: (record: SubgroupStreamRecord) => Promise<void> | void;
  } = {},
): {
  session: SessionInternal;
  publisher: PublisherImpl;
  records: SubgroupStreamRecord[];
  errors: Error[];
} {
  const records: SubgroupStreamRecord[] = [];
  // Subgroup ストリームの終端操作を実 WritableStream の sink で記録する
  const testTransport = createTestWebTransport({
    unidirectionalStream: (record) => {
      records.push(record);
      return new WritableStream<Uint8Array>({
        write(chunk) {
          record.writes.push(chunk);
          return options.write?.(record);
        },
        close() {
          record.closeCount += 1;
        },
        abort(reason) {
          record.abortCount += 1;
          record.abortReasons.push(reason);
        },
      });
    },
  });
  const session = asSessionInternal(new SessionImpl(testTransport.transport, {}));

  const errors: Error[] = [];
  const publisher = new PublisherImpl(
    ["live"],
    "track",
    0n,
    1n,
    (error) => {
      errors.push(error);
    },
    undefined,
  );
  publisher.onSendObject = (params) => publishSendObject(session, publisher, params);
  publisher.onCloseSubgroup = () => publishCloseSubgroup(session, publisher.getTrackAlias());
  publisher.onDoneInternal = async () => {
    await publishClosePublisherStream(session, publisher.getTrackAlias());
  };
  return { session, publisher, records, errors };
}

/**
 * 待たずに始めた close の完了を待つ
 *
 * `closeSubgroup()` は FIN の完了を待たない契約であり、sink の close / abort を観測するには
 * 記録した完了を待つ (done() が publishClosePublisherStreamInternal で行うのと同じ)。
 */
async function waitForPendingCloses(session: SessionInternal, trackAlias: bigint): Promise<void> {
  const pendingCloses = session.publisherPendingCloses.get(trackAlias);
  if (pendingCloses !== undefined) {
    await Promise.all(pendingCloses.completions);
  }
}

/**
 * 省略した Subgroup は done() でも RESET で閉じられる。
 */
test("publishSendObject: 省略した Subgroup は done() で RESET される", async () => {
  const { publisher, records } = createHarness();

  await publisher.sendObject({ groupId: 0, objectId: 0, payload: new Uint8Array([1]) });
  publisher.setPaused(true);
  await publisher.sendObject({ groupId: 0, objectId: 1, payload: new Uint8Array([2]) });

  await publisher.done();

  assert.equal(records[0].abortCount, 1);
  assert.equal(records[0].closeCount, 0);
  assert.equal(records[0].abortReasons[0], "subgroup omitted objects");
});

test("publishSendObject: ストリーム作成前に一時停止で見送った Object は次の Subgroup に数えず FIN する", async () => {
  const { publisher, records } = createHarness();
  publisher.setPaused(true);
  await publisher.sendObject({ groupId: 3, objectId: 0, payload: new Uint8Array([1]) });
  assert.isEmpty(records);

  // Object 0 の見送りだけでは Subgroup は確定しない。Object 1 が Subgroup 1 を
  // 新しく開き、その Subgroup の先頭 Object になる (FIRST_OBJECT=1)。
  publisher.setPaused(false);
  await publisher.sendObject({
    groupId: 3,
    objectId: 1,
    payload: new Uint8Array([2]),
    endOfSubgroup: true,
  });
  await publisher.done();

  assert.lengthOf(records, 1);
  const [header] = decodeSubgroupHeader(records[0].writes[0] ?? new Uint8Array());
  assert.equal(header.type, SubgroupHeaderType.FIRST_OBJ_EXT_FIRST);
  assert.equal(header.groupId, 3n);
  assert.isTrue(header.firstObject);
  // FIRST_OBJ_EXT では Subgroup ID は先頭 Object ID になる。
  const [fields] = decodeObjectFields(records[0].writes[1] ?? new Uint8Array(), header.type);
  assert.equal(fields.objectIdDelta, 1n);
  assert.equal(records[0].abortCount, 0);
  assert.equal(records[0].closeCount, 1);
});

test("publishSendObject: 見送った Object を再開後に送り終えれば FIN する", async () => {
  const { publisher, records } = createHarness();
  const skipped = { groupId: 3, objectId: 1, payload: new Uint8Array([2]) };
  await publisher.sendObject({ groupId: 3, objectId: 0, payload: new Uint8Array([1]) });
  publisher.setPaused(true);
  await publisher.sendObject(skipped);
  publisher.setPaused(false);
  await publisher.sendObject({ ...skipped, endOfSubgroup: true });
  await publisher.done();

  // §11.3.2: 必要な Object をすべて渡した Subgroup の終端は FIN。
  assert.lengthOf(records, 1);
  const [header] = decodeSubgroupHeader(records[0].writes[0] ?? new Uint8Array());
  assert.equal(header.type, SubgroupHeaderType.FIRST_OBJ_EXT_FIRST);
  assert.equal(header.groupId, 3n);
  assert.isTrue(header.firstObject);
  const [fields] = decodeObjectFields(records[0].writes[1] ?? new Uint8Array(), header.type);
  assert.equal(fields.objectIdDelta, 0n);
  assert.equal(records[0].closeCount, 1);
  assert.equal(records[0].abortCount, 0);
});

/**
 * 送信を受け付けた時点で Subgroup は確定する。その Object がキュー内で paused に
 * よって見送られても、確定済みの Subgroup の先頭不足として記録し、同じ Subgroup の
 * 後続 Object から開くストリームは FIRST_OBJECT=0 で RESET する。
 */
test("publishSendObject: 受け付けた Object をキュー内で見送った場合は確定済み Subgroup の不足として RESET する", async () => {
  const { publisher, records } = createHarness();

  // sendObject は Object 0 の送信を受け付けてキューへ入れる。内部送信が始まる前に
  // 一時停止すると、ストリームを作らずにキュー内で見送られる。
  const accepted = publisher.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([1]),
  });
  publisher.setPaused(true);
  await accepted;
  assert.isEmpty(records);

  publisher.setPaused(false);
  await publisher.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([2]),
    endOfSubgroup: true,
  });
  await publisher.done();

  assert.lengthOf(records, 1);
  const [header] = decodeSubgroupHeader(records[0].writes[0] ?? new Uint8Array());
  assert.equal(header.type, SubgroupHeaderType.EXPLICIT_EXT);
  assert.equal(header.groupId, 0n);
  assert.equal(header.subgroupId, 0n);
  assert.isFalse(header.firstObject);
  const [fields] = decodeObjectFields(records[0].writes[1] ?? new Uint8Array(), header.type);
  assert.equal(fields.objectIdDelta, 1n);
  assert.equal(records[0].abortCount, 1);
  assert.equal(records[0].closeCount, 0);
  assert.deepEqual(records[0].abortReasons, ["subgroup omitted objects"]);
});

/**
 * 先頭 Object を受け付けた後にキュー内で見送っても、まだストリームを開いていない。
 * その先頭 Object を再送して実際のストリーム先頭にする場合は、Subgroup で最初に
 * 発行した Object なので FIRST_OBJECT=1 で開く (§2.2 / §11.3.1)。
 */
test("publishSendObject: キュー内で見送った先頭 Object を再送すると FIRST_OBJECT=1 で FIN する", async () => {
  const { publisher, records } = createHarness();

  const accepted = publisher.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([1]),
  });
  publisher.setPaused(true);
  await accepted;
  assert.isEmpty(records);

  publisher.setPaused(false);
  await publisher.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([1]),
    endOfSubgroup: true,
  });
  await publisher.done();

  assert.lengthOf(records, 1);
  const [header] = decodeSubgroupHeader(records[0].writes[0] ?? new Uint8Array());
  assert.equal(header.type, SubgroupHeaderType.FIRST_OBJ_EXT_FIRST);
  assert.equal(header.groupId, 0n);
  assert.isTrue(header.firstObject);
  const [fields] = decodeObjectFields(records[0].writes[1] ?? new Uint8Array(), header.type);
  assert.equal(fields.objectIdDelta, 0n);
  assert.equal(records[0].closeCount, 1);
  assert.equal(records[0].abortCount, 0);
});

/**
 * RESET 後に同じ Subgroup の先頭 Object から新しいストリームを開く場合も、その Object は
 * Subgroup で最初に発行した Object なので FIRST_OBJECT=1 にする (§2.2 / §11.3.1)。
 * 同じ Subgroup の Object を別ストリームへ送れるのは、先行ストリームが RESET された
 * 場合である (§2.2)。前のストリームで見送った Object は残るため、閉じ方は RESET になる。
 */
test("publishSendObject: RESET 後に先頭 Object を再送すると FIRST_OBJECT=1 で開く", async () => {
  const { publisher, records } = createHarness();

  await publisher.sendObject({ groupId: 0, objectId: 0, payload: new Uint8Array([0]) });
  publisher.setPaused(true);
  await publisher.sendObject({ groupId: 0, objectId: 1, payload: new Uint8Array([1]) });
  publisher.setPaused(false);
  await publisher.sendObject({
    groupId: 0,
    objectId: 2,
    payload: new Uint8Array([2]),
    endOfSubgroup: true,
  });

  // 公開 API のまま、RESET の完了を待って同じ Group の先頭 Object を再送する。
  await publisher.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    endOfSubgroup: true,
  });
  await publisher.done();

  assert.lengthOf(records, 2);
  assert.equal(records[0].abortCount, 1);
  const [header] = decodeSubgroupHeader(records[1].writes[0] ?? new Uint8Array());
  assert.equal(header.type, SubgroupHeaderType.FIRST_OBJ_EXT_FIRST);
  assert.equal(header.groupId, 0n);
  assert.isTrue(header.firstObject);
  const [fields] = decodeObjectFields(records[1].writes[1] ?? new Uint8Array(), header.type);
  assert.equal(fields.objectIdDelta, 0n);
  assert.equal(records[1].abortCount, 1);
  assert.equal(records[1].closeCount, 0);
  assert.deepEqual(records[1].abortReasons, ["subgroup omitted objects"]);
});

/**
 * Group 0 の Subgroup 0 で見送った Object の履歴は、Group 1 への切り替えで
 * そのストリームを RESET する。その後、Group 0 の別の Object から新しい Subgroup を
 * 開くときは、前の Subgroup の見送りを持ち越さず FIRST_OBJECT=1 で FIN する。
 */
test("publishSendObject: Group を挟んで新しい Subgroup を開くとき前の見送りを持ち越さない", async () => {
  const { publisher, records } = createHarness();

  await publisher.sendObject({ groupId: 0, objectId: 0, payload: new Uint8Array([1]) });
  publisher.setPaused(true);
  await publisher.sendObject({ groupId: 0, objectId: 1, payload: new Uint8Array([2]) });
  publisher.setPaused(false);

  // Group 1 の先頭を送ると、Group 0 の Subgroup 0 は見送りがあるため RESET する。
  await publisher.sendObject({ groupId: 1, objectId: 0, payload: new Uint8Array([3]) });

  // RESET の完了を待ってから、Group 0 の Object 2 だけを新たに送る。前の Subgroup 0
  // ではなく、Object 2 を先頭とする Subgroup 2 を開くため、見送り履歴は一致せず FIN になる。
  await publisher.sendObject({
    groupId: 0,
    objectId: 2,
    payload: new Uint8Array([4]),
    endOfSubgroup: true,
  });
  await publisher.done();

  assert.lengthOf(records, 3);
  assert.equal(records[0].abortCount, 1);
  assert.equal(records[0].closeCount, 0);
  assert.deepEqual(records[0].abortReasons, ["subgroup omitted objects"]);
  const [header] = decodeSubgroupHeader(records[2].writes[0] ?? new Uint8Array());
  assert.equal(header.type, SubgroupHeaderType.FIRST_OBJ_EXT_FIRST);
  assert.equal(header.groupId, 0n);
  assert.isTrue(header.firstObject);
  const [fields] = decodeObjectFields(records[2].writes[1] ?? new Uint8Array(), header.type);
  assert.equal(fields.objectIdDelta, 2n);
  assert.equal(records[2].abortCount, 0);
  assert.equal(records[2].closeCount, 1);
});

/**
 * キュー内で Group 1 への送信を受け付けた後にその送信を見送っても、Group 0 Subgroup 0
 * のストリームは開いたまま残る。その間に paused で見送った Group 0 の Object は、
 * 候補 Subgroup ではなく開いている Subgroup 0 の不足として記録し、RESET で閉じる。
 */
test("publishSendObject: キュー内の Group 切替見送り後も開いている Subgroup の見送りとして RESET する", async () => {
  let releaseWrite!: () => void;
  let notifyWriteStarted!: () => void;
  const writeStarted = new Promise<void>((resolve) => {
    notifyWriteStarted = resolve;
  });
  const writeGate = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  // Header、Object 0、Object 1 の 3 回目の write を止め、その間に Group 1 の
  // 送信を受け付けてから一時停止する。
  const { publisher, records, errors } = createHarness({
    write(record) {
      if (record.writes.length === 3) {
        notifyWriteStarted();
        return writeGate;
      }
      return undefined;
    },
  });

  await publisher.sendObject({ groupId: 0, objectId: 0, payload: new Uint8Array([0]) });
  const objectOne = publisher.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([1]),
  });
  await writeStarted;
  // Object 1 の書き込み待ちの間に Group 1 の送信を受け付ける。受付時に current は
  // Group 1 へ進むが、キュー内で一時停止するため Group 1 のストリームは開かない。
  const groupOne = publisher.sendObject({
    groupId: 1,
    objectId: 0,
    payload: new Uint8Array([2]),
  });
  publisher.setPaused(true);
  releaseWrite();
  await objectOne;
  await groupOne;
  assert.lengthOf(records, 1);

  // unpause 後に Group 0 の Object 2 を送ると、開いている Group 0 Subgroup 0 と同じ
  // Subgroup になる。次の pause による見送りもその Subgroup 0 に記録される。
  publisher.setPaused(false);
  await publisher.sendObject({ groupId: 0, objectId: 2, payload: new Uint8Array([3]) });
  publisher.setPaused(true);
  await publisher.sendObject({ groupId: 0, objectId: 3, payload: new Uint8Array([4]) });
  publisher.setPaused(false);
  await publisher.sendObject({
    groupId: 0,
    objectId: 4,
    payload: new Uint8Array([5]),
    endOfSubgroup: true,
  });
  await publisher.done();

  assert.equal(errors.length, 0);
  assert.lengthOf(records, 1);
  const [header] = decodeSubgroupHeader(records[0].writes[0] ?? new Uint8Array());
  assert.equal(header.type, SubgroupHeaderType.FIRST_OBJ_EXT_FIRST);
  assert.equal(header.groupId, 0n);
  assert.isTrue(header.firstObject);
  assert.equal(records[0].abortCount, 1);
  assert.equal(records[0].closeCount, 0);
  assert.deepEqual(records[0].abortReasons, ["subgroup omitted objects"]);
});

/**
 * 受付から実行までの間に別 Group の送信が確定し、実行時の確定値が実際に開いている
 * ストリームと食い違う場合、実行時点で開いているストリームの値へ合わせる。
 * Range Filter は実際に開いている Subgroup 0 / Priority 7 で評価され、送信される。
 */
test("publishSendObjectInternal: 実行時の確定値が開いているストリームと違っても実際の値へ合わせる", async () => {
  const { session, publisher, records, errors } = createHarness();
  publisher.setRangeFilters([{ type: "subgroup", setId: 0, ranges: [{ start: 0n, end: 0n }] }]);
  await publisher.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  const shared: SharedSubgroupState = {
    groupId: 0n,
    subgroupId: 1n,
    publisherPriority: 200,
    firstObjectId: 1n,
  };
  publisher.setSharedSubgroupState(shared);

  await publishSendObjectInternal(session, publisher, {
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([1]),
    priority: 200,
    resolvedSubgroup: {
      groupId: 0n,
      objectId: 1n,
      subgroupId: 1n,
      publisherPriority: 200,
      firstObject: true,
      firstObjectId: 1n,
    },
    providedAtMs: performance.now(),
  });

  assert.equal(errors.length, 0);
  assert.lengthOf(records, 1);
  assert.lengthOf(records[0].writes, 3);
  assert.equal(records[0].abortCount, 0);
  assert.equal(records[0].closeCount, 0);
  assert.equal(shared.subgroups?.get(0n)?.subgroupId, 0n);
  assert.equal(shared.subgroups?.get(0n)?.publisherPriority, 7);
  assert.equal(shared.groupId, 0n);
  assert.equal(shared.subgroupId, 0n);
  assert.equal(shared.publisherPriority, 7);
  assert.equal(shared.firstObjectId, 0n);
});

test("publishCloseSubgroupStream: 購読終了後も開いている Subgroup は見送りを見て RESET する", async () => {
  const { session, publisher, records } = createHarness();
  await publisher.sendObject({ groupId: 3, objectId: 0, payload: new Uint8Array([1]) });
  publisher.setPaused(true);
  await publisher.sendObject({ groupId: 3, objectId: 1, payload: new Uint8Array([2]) });

  // セッション終了時は Publisher を閉じてからストリームを後始末する。
  publisher.markClosed();
  assert.equal(await publishCloseSubgroupStream(session, publisher.getTrackAlias()), "reset");
  assert.equal(records[0].closeCount, 0);
  assert.equal(records[0].abortCount, 1);
});

test("publishSendObject: Start Location より前の Object だけを除外した Subgroup は FIN する", async () => {
  const { publisher, records } = createHarness();
  publisher.setLocationFilter({ startGroup: 3n, startObject: 1n });
  await publisher.sendObject({ groupId: 3, objectId: 0, payload: new Uint8Array([1]) });
  assert.isEmpty(records);

  // §11.3.2: Start Location より前の Object は FIN に必要な配信対象に含めない。
  await publisher.sendObject({
    groupId: 3,
    objectId: 1,
    payload: new Uint8Array([2]),
    endOfSubgroup: true,
  });
  await publisher.done();

  assert.lengthOf(records, 1);
  assert.equal(records[0].closeCount, 1);
  assert.equal(records[0].abortCount, 0);
});

/**
 * draft-ietf-moq-transport-23 §3.3.1 / §11.3.2:
 * 購読の Location Filter の範囲外として送らなかった Object がある Subgroup は、
 * paused (PAUSED=1) 中の見送りと同じく省略として記録され、閉じる時に RESET される。
 */
test("publishSendObject: Location Filter の範囲外で見送った Object がある Subgroup は RESET される", async () => {
  const { publisher, records } = createHarness();

  // REQUEST_UPDATE で狭められた範囲 (Group 0 の Object 0 まで) を反映した状態
  publisher.setLocationFilter({
    startGroup: 0n,
    startObject: 0n,
    endGroupDelta: 0n,
    endObject: 0n,
  });

  await publisher.sendObject({ groupId: 0, objectId: 0, payload: new Uint8Array([1]) });
  // 範囲外は送信されないが、省略として記録される (戻り値は解決済みの Promise)
  await publisher.sendObject({ groupId: 0, objectId: 1, payload: new Uint8Array([2]) });

  await publisher.done();

  assert.equal(records.length, 1);
  assert.equal(records[0].abortCount, 1);
  assert.equal(records[0].closeCount, 0);
  assert.equal(records[0].abortReasons[0], "subgroup omitted objects");
});

/**
 * フィルタによる見送りが無い Subgroup は従来どおり FIN で閉じる。
 */
test("publishSendObject: フィルタの範囲内だけを送った Subgroup は FIN で閉じる", async () => {
  const { publisher, records } = createHarness();

  publisher.setLocationFilter({
    startGroup: 0n,
    startObject: 0n,
    endGroupDelta: 1n,
    endObject: 0n,
  });
  await publisher.sendObject({ groupId: 0, objectId: 0, payload: new Uint8Array([1]) });
  await publisher.sendObject({ groupId: 0, objectId: 1, payload: new Uint8Array([2]) });

  await publisher.done();

  assert.equal(records.length, 1);
  assert.equal(records[0].closeCount, 1);
  assert.equal(records[0].abortCount, 0);
});

/**
 * Group ID として解釈できない値 (非整数・負値・非有限) では省略を記録しない。
 * paused (PAUSED=1) 中の防御分岐は Group ID の検証より前にこの関数を呼ぶため、
 * BigInt 変換で throw しないことが必要になる。
 */
test("publishMarkStreamOmitted: 非整数・負値の Group ID では記録しない", async () => {
  const { session, publisher } = createHarness();
  const trackAlias = publisher.getTrackAlias();
  const stream = await session.transport.createUnidirectionalStream();
  session.publisherStreams.set(trackAlias, {
    groupId: 0n,
    writer: stream.getWriter(),
    previousObjectId: 0n,
    omittedObjects: false,
  });

  for (const groupId of [1.5, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    publishMarkStreamOmitted(session, trackAlias, groupId);
    assert.isFalse(session.publisherStreams.get(trackAlias)?.omittedObjects);
  }

  // 同じ Group なら記録する
  publishMarkStreamOmitted(session, trackAlias, 0n);
  assert.isTrue(session.publisherStreams.get(trackAlias)?.omittedObjects);
});

/**
 * paused (PAUSED=1) 中の見送りは Group ID の検証より前に記録経路へ入るため、
 * 非整数の Group ID でも throw しない (公開経路から到達する)。
 */
test("publishSendObject: paused (PAUSED=1) 中に非整数の Group ID を送っても throw しない", async () => {
  const { publisher, records, errors } = createHarness();
  await publisher.sendObject({ groupId: 0, objectId: 0, payload: new Uint8Array([1]) });

  publisher.setPaused(true);
  // 範囲外として見送られる前に guardSend が skip を返す経路
  await publisher.sendObject({ groupId: 1.5, objectId: 0, payload: new Uint8Array([2]) });

  assert.equal(errors.length, 0);
  await publisher.done();

  // 非整数は記録されない (送信済みの Subgroup は省略なしで FIN)
  assert.equal(records.length, 1);
  assert.equal(records[0].closeCount, 1);
  assert.equal(records[0].abortCount, 0);
});

/**
 * 別 Group の Object を範囲外として見送っても、開いている Subgroup が範囲内の
 * Object をすべて渡していれば FIN で閉じる。省略の記録先は同じ Group の Subgroup に
 * 限る (別 Group の見送りで RESET にすると、購読者が Subgroup の完了を判定できない)。
 */
test("publishSendObject: 別 Group の範囲外見送りでは開いている Subgroup は FIN で閉じる", async () => {
  const { publisher, records } = createHarness();

  // Group 0 の Object 0 までに狭める (End Group も 0)
  publisher.setLocationFilter({
    startGroup: 0n,
    startObject: 0n,
    endGroupDelta: 0n,
    endObject: 0n,
  });
  await publisher.sendObject({ groupId: 0, objectId: 0, payload: new Uint8Array([1]) });
  // 範囲外の別 Group の Object は送信されないが、Group 0 の Subgroup の省略ではない
  await publisher.sendObject({ groupId: 1, objectId: 0, payload: new Uint8Array([2]) });

  await publisher.done();

  assert.equal(records.length, 1);
  assert.equal(records[0].closeCount, 1);
  assert.equal(records[0].abortCount, 0);
});

/**
 * datagram の範囲外見送りは Subgroup の省略ではないため、
 * 送信中の Subgroup は FIN のまま閉じる (§11.3.2 の対象は Subgroup Object)。
 */
test("sendDatagram: 範囲外 Datagram の見送りでは Subgroup は FIN で閉じる", async () => {
  const { publisher, records } = createHarness();

  publisher.setLocationFilter({
    startGroup: 0n,
    startObject: 0n,
    endGroupDelta: 0n,
    endObject: 0n,
  });
  await publisher.sendObject({ groupId: 0, objectId: 0, payload: new Uint8Array([1]) });
  // 範囲外の Datagram は送信されないが、Subgroup の省略としては記録しない
  void publisher.sendDatagram({ groupId: 0, objectId: 1, payload: new Uint8Array([2]) });

  await publisher.done();

  assert.equal(records.length, 1);
  assert.equal(records[0].closeCount, 1);
  assert.equal(records[0].abortCount, 0);
});

/**
 * END_OF_GROUP status の送信で FIN され、同一 Group への後続送信は拒否される。
 */
test("publishSendObject: END_OF_GROUP で FIN され同一 Group への後続送信が拒否される", async () => {
  const { publisher, records, errors } = createHarness();

  await publisher.sendObject({ groupId: 0, objectId: 0, payload: new Uint8Array([1]) });
  await publisher.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_GROUP,
  });

  // 省略がないため FIN
  assert.equal(records[0].closeCount, 1);
  assert.equal(records[0].abortCount, 0);

  // 同一 Group への後続 sendObject は ProtocolViolationError で拒否される
  let rejected: unknown;
  try {
    await publisher.sendObject({ groupId: 0, objectId: 2, payload: new Uint8Array([4]) });
  } catch (error) {
    rejected = error;
  }
  assert.instanceOf(rejected, ProtocolViolationError);
  assert.isTrue(
    (rejected as Error).message.includes(
      "cannot send object after END_OF_GROUP was sent for group 0",
    ),
  );
  assert.equal(errors.length, 1);

  // 別の Group への送信は妨げない
  await publisher.sendObject({ groupId: 1, objectId: 0, payload: new Uint8Array([5]) });
  assert.equal(records.length, 2);
});

/**
 * 省略がある Subgroup を END_OF_GROUP status で閉じる場合は RESET になる。
 */
test("publishSendObject: 省略がある END_OF_GROUP は RESET で閉じる", async () => {
  const { publisher, records } = createHarness();

  await publisher.sendObject({ groupId: 0, objectId: 0, payload: new Uint8Array([1]) });
  publisher.setPaused(true);
  await publisher.sendObject({ groupId: 0, objectId: 1, payload: new Uint8Array([2]) });
  publisher.setPaused(false);
  await publisher.sendObject({
    groupId: 0,
    objectId: 2,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_GROUP,
  });

  assert.equal(records[0].abortCount, 1);
  assert.equal(records[0].closeCount, 0);
});

/**
 * peer cancel (STOP_SENDING / RESET_STREAM) 経路の RESET は変わらない。
 */
test("publishResetPublisherStream: peer cancel の RESET は従来どおり", async () => {
  const { session, publisher, records } = createHarness();

  await publisher.sendObject({ groupId: 0, objectId: 0, payload: new Uint8Array([1]) });
  publishResetPublisherStream(session, publisher.getTrackAlias());

  assert.equal(records[0].abortCount, 1);
  assert.equal(records[0].closeCount, 0);
  assert.equal(records[0].abortReasons[0], "peer cancelled subscription");
  // ストリーム状態は削除される
  assert.isFalse(session.publisherStreams.has(publisher.getTrackAlias()));
});

/**
 * closeSubgroup: Object を送らずに、開いている Subgroup を閉じる
 *
 * draft-ietf-moq-transport-23 §11.3.2 (Closing Subgroup Streams):
 * 配信を止める経路 (pause / devtools の stop-sending) から呼ばれる。止めた時点で
 * 「その Subgroup に続く Object は無い」ため FIN の MUST を満たせる。
 */
test("closeSubgroup: 開いている Subgroup を FIN で閉じる", async () => {
  const { session, publisher, records, errors } = createHarness();
  await publisher.sendObject({ groupId: 0, objectId: 0, payload: new Uint8Array([1]) });
  assert.equal(records[0].closeCount, 0);

  await publisher.closeSubgroup();
  await waitForPendingCloses(session, publisher.getTrackAlias());

  assert.equal(records.length, 1);
  assert.equal(records[0].closeCount, 1, "FIN で閉じていない");
  assert.equal(records[0].abortCount, 0, "RESET している");

  // 閉じた後に同じ Group へ送ると error 通知になる (返値の Promise は reject しない)
  await publisher.sendObject({ groupId: 0, objectId: 1, payload: new Uint8Array([2]) });
  assert.equal(errors.length, 1, "閉じた Group への送信が通知されていない");

  await publisher.done();
});

/**
 * 省略 (paused (PAUSED=1) 中、または Location Filter の範囲外の見送り) がある Subgroup は
 * §11.3.2 の MUST により RESET で閉じる。
 */
test("closeSubgroup: 省略がある Subgroup は RESET で閉じる", async () => {
  const { session, publisher, records } = createHarness();
  await publisher.sendObject({ groupId: 0, objectId: 0, payload: new Uint8Array([1]) });
  publisher.setPaused(true);
  await publisher.sendObject({ groupId: 0, objectId: 1, payload: new Uint8Array([2]) });

  await publisher.closeSubgroup();
  await waitForPendingCloses(session, publisher.getTrackAlias());

  assert.equal(records.length, 1);
  assert.equal(records[0].abortCount, 1, "RESET していない");
  assert.equal(records[0].closeCount, 0, "FIN で閉じている");
  assert.equal(records[0].abortReasons[0], "subgroup omitted objects");

  await publisher.done();
});

/**
 * 開いている Subgroup が無い場合は何もしない (ストリームも開かないし、エラーにもしない)。
 */
test("closeSubgroup: 開いている Subgroup が無い場合は何もしない", async () => {
  const { publisher, records, errors } = createHarness();

  await publisher.closeSubgroup();

  assert.equal(records.length, 0, "ストリームを開いている");
  assert.equal(errors.length, 0);

  await publisher.done();
});

/**
 * 送信キューに載り、キュー済みの送信が終わってから閉じる。
 * 逆順に走ると、閉じた Group への送信として error 通知になる。
 */
test("closeSubgroup: 送信キューに載り、キュー済みの送信の後に閉じる", async () => {
  const { session, publisher, records, errors } = createHarness();

  // 送信の完了を待たずに閉じる
  const sending = publisher.sendObject({ groupId: 0, objectId: 0, payload: new Uint8Array([1]) });
  const closing = publisher.closeSubgroup();
  await Promise.all([sending, closing]);
  await waitForPendingCloses(session, publisher.getTrackAlias());

  assert.equal(errors.length, 0, "キュー済みの送信が閉じた後の送信になっている");
  assert.equal(records.length, 1, "閉じる前に別のストリームを開いている");
  assert.equal(records[0].closeCount, 1, "FIN で閉じていない");

  await publisher.done();
});
