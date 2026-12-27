/**
 * SessionImpl の単体テスト
 *
 * テスト用 WebTransport (実 W3C Streams を返す) を渡して実 SessionImpl を構築し、
 * 送信前検証をテストする。
 */

import { test, assert } from "vite-plus/test";
import {
  SessionImpl,
  type ConnectCallbacks,
  type DebugMessage,
  type PublishDoneInfo,
  type SessionState,
  type SubscribeCallbacks,
  type TracksSubscriptionCallbacks,
  type FetchOptions,
} from "./session";
import { connect } from "./index";
import { ControlStreamWriter, ControlStreamReader } from "./controlStream";
import {
  MessageType,
  MessageParameterType,
  SetupOptionType,
  AuthorizationTokenAliasType,
  encodeAuthorizationToken,
  encodeGoawayPayload,
  encodePublishDonePayload,
  encodeFillParameters,
  encodeRangeFilter,
  decodeLocationFilterParameter,
  decodeAuthorizationToken,
  type AuthorizationToken,
} from "./message";
import {
  decodePublishStateNotifyPayload,
  decodeRequestErrorPayload,
  encodeRequestErrorPayload,
  encodeRequestOkPayload,
  encodePublishStateNotifyPayload,
} from "./message/session";
import { ObjectStatus, PublishDoneStatusCode, GroupOrder, type Location } from "./message/types";
import { encodePublishPayload } from "./message/publish";
import {
  decodeRequestUpdatePayload,
  encodeRequestUpdatePayload,
  encodeSubscribeOkPayload,
} from "./message/subscribe";
import {
  createTrackNamespace,
  encodeLocation,
  encodeLocationFilterParameter,
  getParameterLocationValue,
} from "./message/parameter";
import type { RangeFilterSpec } from "./message/parameter";
import { FetcherImpl, type Fetcher } from "./fetcher";
import { AuthTokenCache } from "./session/authTokenCache";
import {
  DataStreamErrorCode,
  InvalidFilterError,
  MalformedTrackError,
  RequestError,
  RequestErrorCode,
  SessionError,
  SessionErrorCode,
} from "./error";
import {
  concatUint8Arrays,
  createObject,
  nodeProcess,
  priorGroupIdGapProperties,
  priorObjectIdGapProperties,
  waitForUnhandledRejectionDetection,
  withUnhandledRejectionWatch,
} from "./testSupport/helpers";
import {
  asBidiSessionInternal,
  asSessionInternal,
  createTestBidirectionalStream,
  createTestWebTransport,
  type TestBidirectionalStream,
  waitForCondition,
  waitForMacrotask,
  buildOverflowingLocationFilterParameter,
} from "./testSupport/bidi";
import { MAX_VARINT, decodeVarint, encodeVarint } from "./varint";
import {
  createSetup,
  decodeSetupPayload,
  encodeSetupPayload,
  getSetupMaxAuthTokenCacheSize,
  getSetupMaxControlMessageSize,
  getSetupMaxFilterRanges,
  getSetupMaxRequestUpdates,
} from "./message/setup";
import {
  FetchHeaderType,
  FetchSerializationFlags,
  type FetchObjectFields,
  type MoqtObject,
  SubgroupHeaderType,
  encodeFetchHeader,
  encodeFetchObjectFields,
  encodeObjectFields,
  encodeSubgroupHeader,
  createFirstFetchObjectFlags,
  decodeFetchObjectFields,
} from "./dataStream";
import { decodeFetchPayload, type Fetch } from "./message/fetch";
import { MOQTPropertyId, TrackPropertyId, encodeProperties, type Property } from "./properties";
import { PendingSubgroupBuffer } from "./pendingSubgroupBuffer";
import { SubscriberImpl } from "./subscriber";
import type { SubgroupStreamEnd } from "./session/publicTypes";
import { PublisherImpl } from "./publisher";
import {
  bidiCancelFetch,
  bidiCancelSubscription,
  bidiReadRequestStreamMessages,
  cancelFillFetchTarget,
  createInitialFillFetchTarget,
  deleteFillFetchTarget,
  FIN_WITHOUT_PUBLISH_DONE_MESSAGE,
  RESET_REQUEST_STREAM_MESSAGE,
  RESET_FETCH_DATA_STREAM_MESSAGE,
} from "./session/bidi";
import { REQUEST_UPDATE_STREAM_CLOSED_MESSAGE } from "./session/namespaceLoops";
import { sessionHandleFieldLengthExceeded } from "./session/lifecycle";
import { incomingHandleFirstBidiMessage } from "./session/incoming";
import {
  dataStreamHandleIncomingStream,
  type DataStreamSessionInternal,
} from "./session/dataStreamIncoming";
import {
  assertNoPriorIdGapTrackViolation,
  getOrCreatePriorGapTracking,
  type PriorGapTracking,
} from "./session/priorGapTracking";
import type { EndOfGroupTracking } from "./session/endOfGroupTracking";
import { fullTrackNameKey, type FullTrackNameKey } from "./fullTrackName";

/**
 * SessionImpl を構築するためのテスト用 WebTransport
 *
 * ブラウザ API の境界の代役であり、閉じない closed だけを提供する。
 * 検証が throw する経路のテストでは、それより後 (createBidirectionalStream 等) に
 * 到達しないため、transport は最小限のプロパティのみでよい。
 */
function createSessionImpl(callbacks: ConnectCallbacks = {}): SessionImpl {
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
  } as unknown as WebTransport;
  return new SessionImpl(transport, callbacks);
}

/**
 * テストで `as unknown as` キャストを使う際の tracksSubscriptions エントリの部分ビュー
 *
 * 実エントリ (SessionImpl.tracksSubscriptions) は namespace / stream / writer 系の
 * 全フィールドを持つが、フィルタ評価系と解除系のテストが読み書きする範囲だけを表す。
 * インライン型の重複を避けるための共有型である。
 */
interface TracksSubscriptionEntryView {
  callbacks: TracksSubscriptionCallbacks;
  state: "active" | "closed";
  namespacePrefix: string[];
  rangeFilters?: RangeFilterSpec[];
  authorizationToken?: AuthorizationToken | undefined;
}

/**
 * 解除系テスト用の tracksSubscriptions エントリビュー
 *
 * unsubscribe() が writer を閉じ、pendingPrefix を掃除することを検証するため、
 * writer を必須フィールドとして扱う。
 */
interface TracksWriterSubscriptionEntryView {
  callbacks: TracksSubscriptionCallbacks;
  state: "active" | "closed";
  namespacePrefix: string[];
  pendingPrefix?: string[];
  writer: WritableStreamDefaultWriter<Uint8Array>;
}

/**
 * draft-ietf-moq-transport-23 §3.3.1 (Location Filters):
 * FetchOptions.filter に 3 フィールド (startGroup + startObject + endGroupDelta) の
 * End Group (StartGroup + EndGroupDelta) が 2^64-1 を超える filter を渡すと、
 * 送信前に InvalidFilterError で reject される。パラメータ構築は
 * pendingFetch.set より前 (Promise 作成前) に走るため、pending エントリが
 * 残らないことを検証する。
 */
test("fetch: filter の End Group が 2^64-1 を超えると throw し pendingFetch が残らない", async () => {
  const session = createSessionImpl();

  let thrown: Error | undefined;
  try {
    await session.fetch(
      ["live"],
      "video",
      {
        filter: {
          startGroup: MAX_VARINT,
          startObject: 0n,
          endGroupDelta: 1n,
        },
      },
      { object: () => {} },
    );
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown instanceof InvalidFilterError);
  assert.equal((session as unknown as { pendingFetch: Map<bigint, unknown> }).pendingFetch.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §3.2 (Fetch):
 * "If the Location filter is relative (see Section 9.19.9), the publisher MUST
 *  return REQUEST_ERROR with error code INVALID_RANGE."
 * 相対指定 (0x01) の FETCH は送信前のローカル検証で拒否する。検証は Request ID の
 * 消費より前に置かれるため、pendingFetch だけでなく nextRequestId も変化しない。
 */
test("fetch: 相対指定 (0x01) の filter は送信前に InvalidFilterError で拒否する", async () => {
  const session = createSessionImpl();
  const internals = session as unknown as {
    pendingFetch: Map<bigint, unknown>;
    requestStreams: Map<bigint, unknown>;
    nextRequestId: bigint;
  };
  const nextRequestIdBefore = internals.nextRequestId;

  let thrown: Error | undefined;
  try {
    await session.fetch(["live"], "video", { filter: { startGroup: 1n } }, { object: () => {} });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown instanceof InvalidFilterError);
  assert.isTrue(thrown!.message.includes("relative location filter"));
  // 副作用 (Request ID 消費・pending 登録・ストリーム送信) が起きていない
  assert.equal(internals.nextRequestId, nextRequestIdBefore);
  assert.equal(internals.pendingFetch.size, 0);
  assert.equal(internals.requestStreams.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §3.2 (Fetch) / §9.19.9 (Table 6):
 * Next Object (0x05) は既存 Object の範囲を指さず、相対指定と同じく要求範囲を
 * 確定できないため、FETCH では送信前のローカル検証で拒否する。
 */
test("fetch: Next Object (0x05) の filter は送信前に InvalidFilterError で拒否する", async () => {
  const session = createSessionImpl();
  const internals = session as unknown as {
    pendingFetch: Map<bigint, unknown>;
    requestStreams: Map<bigint, unknown>;
    nextRequestId: bigint;
  };
  const nextRequestIdBefore = internals.nextRequestId;

  let thrown: Error | undefined;
  try {
    await session.fetch(["live"], "video", { filter: { nextObject: true } }, { object: () => {} });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown instanceof InvalidFilterError);
  assert.isTrue(thrown!.message.includes("Next Object"));
  // 副作用 (Request ID 消費・pending 登録・ストリーム送信) が起きていない
  assert.equal(internals.nextRequestId, nextRequestIdBefore);
  assert.equal(internals.pendingFetch.size, 0);
  assert.equal(internals.requestStreams.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §9.1.6 (MAX FILTER RANGES):
 * ピアの MAX_FILTER_RANGES が 0 (未広告) の状態で FETCH の rangeFilters を
 * 指定すると throw することを検証する。
 * ガードは pendingFetch.set より前に配置されるため、pending エントリが残らない。
 */
test("fetch: peer MAX_FILTER_RANGES が 0 のとき rangeFilters 指定で throw する", async () => {
  const session = createSessionImpl();

  let thrown: Error | undefined;
  try {
    await session.fetch(
      ["live"],
      "video",
      {
        rangeFilters: [{ type: "subgroup", setId: 0, ranges: [{ start: 0n, end: 1n }] }],
      },
      { object: () => {} },
    );
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("MAX_FILTER_RANGES is 0"));
  // ガードは pendingFetch.set より前に配置されるため、pending エントリが残らない
  assert.equal((session as unknown as { pendingFetch: Map<bigint, unknown> }).pendingFetch.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §3.3.2:
 * FETCH で削除 (Length=0) を指定すると throw することを検証する。
 * ガードは pendingFetch.set より前に配置されるため、pending エントリが残らない。
 */
test("fetch: 削除指定の rangeFilters で throw する", async () => {
  const session = createSessionImpl();
  // MAX_FILTER_RANGES ガードを通過させるため、ピアの上限を設定する
  session.peerMaxFilterRanges = 10;

  let thrown: Error | undefined;
  try {
    await session.fetch(
      ["live"],
      "video",
      {
        rangeFilters: [{ type: "objectId", remove: true }],
      },
      { object: () => {} },
    );
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("cannot remove range filters in FETCH"));
  assert.equal((session as unknown as { pendingFetch: Map<bigint, unknown> }).pendingFetch.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §3.3.1 (Location Filters):
 * 3 フィールド (startGroup + startObject + endGroupDelta) の End Group
 * (StartGroup + EndGroupDelta) が 2^64-1 を超える filter を subscribe() に
 * 渡すと、送信前に InvalidFilterError で reject される。Message Parameters
 * 構築は pendingSubscribe.set より前 (Promise 作成前) に走するため、pending
 * エントリが残らないことを検証する。
 */
test("subscribe: End Group が 2^64-1 を超えると throw し pendingSubscribe が残らない", async () => {
  const session = createSessionImpl();

  let thrown: Error | undefined;
  try {
    await session.subscribe(
      ["live"],
      "video",
      { object: () => {} },
      {
        filter: {
          startGroup: MAX_VARINT,
          startObject: 0n,
          endGroupDelta: 1n,
        },
      },
    );
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.instanceOf(thrown, InvalidFilterError);
  assert.isTrue(thrown!.message.includes("end group exceeds maximum"));
  // 送信前検証は pendingSubscribe.set より前に走るため、pending エントリが残らない
  assert.equal(
    (session as unknown as { pendingSubscribe: Map<bigint, unknown> }).pendingSubscribe.size,
    0,
  );
});

// ============================================================================
// 送信前の失敗と write 失敗の後始末
// ============================================================================

/**
 * controlWriter 未初期化のセッションで publish() を呼ぶと送信前に throw し、
 * pendingPublish にエントリが残らないことを検証する。
 *
 * controlWriter の確認とフレーミングは Promise の作成より前の同期部で行うため、
 * 予約も pending の登録もしないまま throw する (subscribe() / fetch() /
 * trackStatus() と同じ手順)。応答待ちの Promise を作らないため、Session の終了時に
 * reject される対象も残らない。
 */
test("publish: 送信前の失敗で throw し pendingPublish が残らない", async () => {
  const session = createSessionImpl();

  let thrown: Error | undefined;
  try {
    await session.publish(["live"], "track");
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("Control writer not initialized"));
  assert.equal(
    (session as unknown as { pendingPublish: Map<bigint, unknown> }).pendingPublish.size,
    0,
  );
});

/**
 * controlWriter 未初期化のセッションで fetch() を呼ぶと送信前に throw し、
 * pendingFetch にエントリが残らないことを検証する。
 * controlWriter の確認は同期部で行うため、予約も pending の登録もしない。
 */
test("fetch: 送信前の失敗で throw し pendingFetch が残らない", async () => {
  const session = createSessionImpl();

  let thrown: Error | undefined;
  try {
    await session.fetch(
      ["live"],
      "video",
      { filter: { startGroup: 1n, startObject: 0n } },
      {
        object: () => {},
      },
    );
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("Control writer not initialized"));
  assert.equal((session as unknown as { pendingFetch: Map<bigint, unknown> }).pendingFetch.size, 0);
});

/**
 * controlWriter 未初期化のセッションで trackStatus() を呼ぶと送信前に throw し、
 * pendingTrackStatus にエントリが残らないことを検証する。
 * controlWriter の確認は同期部で行うため、予約も pending の登録もしない。
 */
test("trackStatus: 送信前の失敗で throw し pendingTrackStatus が残らない", async () => {
  const session = createSessionImpl();

  let thrown: Error | undefined;
  try {
    await session.trackStatus(["live"], "video");
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("Control writer not initialized"));
  assert.equal(
    (session as unknown as { pendingTrackStatus: Map<bigint, unknown> }).pendingTrackStatus.size,
    0,
  );
});

/**
 * draft-ietf-moq-transport-23 §3.1.1 / §9.19.18:
 * SUBSCRIBE の paused オプションが Subscriber.paused の初期値になる。
 * 省略時は既定値 0 (unpaused) になる。
 */
test("subscribe: paused オプションが Subscriber.paused の初期値になる", async () => {
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    createBidirectionalStream: async (): Promise<WebTransportBidirectionalStream> =>
      ({
        readable: new ReadableStream<Uint8Array>({ start() {} }),
        writable: new WritableStream<Uint8Array>({ write() {} }),
      }) as unknown as WebTransportBidirectionalStream,
  } as unknown as WebTransport;
  const session = new SessionImpl(transport, {});
  (session as unknown as { controlWriter: ControlStreamWriter }).controlWriter =
    new ControlStreamWriter();

  const cases = [
    { options: { paused: true }, expected: true },
    { options: { paused: false }, expected: false },
    { options: {}, expected: false },
  ] as const;
  for (const { options, expected } of cases) {
    const promise = session.subscribe(["live"], "video", { object: () => {} }, options);
    // 送信が終わるまで待つ
    await waitForMacrotask();
    const pending = [...session.pendingSubscribe.values()][0];
    assert.isDefined(pending);
    assert.equal(pending!.impl.paused, expected);
    // REQUEST_OK 待ちの promise を解放して後始末する
    pending!.reject(new Error("test cleanup"));
    await promise.catch(() => {});
    session.pendingSubscribe.clear();
  }

  await session.close();
});

/**
 * controlWriter 未初期化のセッションで subscribe() を呼んでも
 * pendingSubscribe にエントリが残らないことを検証する (対応済みの回帰ガード)。
 * controlWriter の確認は同期部で行うため、予約も pending の登録もしない。
 */
test("subscribe: 送信前の失敗で throw し pendingSubscribe が残らない", async () => {
  const session = createSessionImpl();

  let thrown: Error | undefined;
  try {
    await session.subscribe(["live"], "video", { object: () => {} });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("Control writer not initialized"));
  assert.equal(
    (session as unknown as { pendingSubscribe: Map<bigint, unknown> }).pendingSubscribe.size,
    0,
  );
});

/**
 * publish() のパラメータ構築が throw する場合 (負の EXPIRES)、
 * pendingPublish.set より前で失敗するためエントリが残らないことを検証する。
 */
test("publish: パラメータ構築の失敗で throw し pendingPublish が残らない", async () => {
  const session = createSessionImpl();

  let thrown: Error | undefined;
  try {
    await session.publish(["live"], "track", undefined, { expires: -1n });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.equal(
    (session as unknown as { pendingPublish: Map<bigint, unknown> }).pendingPublish.size,
    0,
  );
});

/**
 * publish() の送信前の失敗を呼び出し元が観測した後に、セッションを close() しても
 * unhandled rejection が発生しないことを検証する。
 *
 * controlWriter の確認は Promise の作成より前の同期部で失敗するため、応答待ちの
 * Promise を作らず pending にも登録しない。close() が reject する対象は残らない
 * ことを固定する。
 */
test("publish: 送信前の失敗の後に close() しても unhandled rejection が発生しない", async () => {
  const session = createSessionImpl();

  await withUnhandledRejectionWatch(async (unhandled) => {
    // 呼び出し元のエラーは観測する。応答待ちの Promise を作らず pending にも
    // 登録しないまま失敗するため、close() が reject する Promise は残らない
    let thrown: Error | undefined;
    try {
      await session.publish(["live"], "track");
    } catch (error) {
      thrown = error instanceof Error ? error : new Error(String(error));
    }
    assert.isDefined(thrown);
    assert.equal(
      (session as unknown as { pendingPublish: Map<bigint, unknown> }).pendingPublish.size,
      0,
    );
    await session.close();
    await waitForUnhandledRejectionDetection();
    assert.equal(unhandled.length, 0);
  });
});

/**
 * writer.write() が失敗する注入 transport で publish() を呼ぶためのセッションを構築する。
 *
 * 作成済みストリームの cancel / abort / releaseLock の呼び出しを観測できる。
 */
function createWriteFailureSession(): {
  session: SessionImpl;
  cancelled: unknown[];
  aborted: unknown[];
  isReleased: () => boolean;
} {
  const cancelled: unknown[] = [];
  const aborted: unknown[] = [];
  let released = false;
  const writer = {
    write: async (): Promise<void> => {
      throw new Error("write に失敗した");
    },
    abort: async (reason?: unknown): Promise<void> => {
      aborted.push(reason);
    },
    releaseLock: (): void => {
      released = true;
    },
  };
  const stream = {
    readable: {
      cancel: async (reason?: unknown): Promise<void> => {
        cancelled.push(reason);
      },
    },
    writable: {
      getWriter: (): unknown => writer,
    },
  };
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    createBidirectionalStream: async (): Promise<WebTransportBidirectionalStream> =>
      stream as unknown as WebTransportBidirectionalStream,
  } as unknown as WebTransport;
  const session = new SessionImpl(transport, {});
  (session as unknown as { controlWriter: ControlStreamWriter }).controlWriter =
    new ControlStreamWriter();
  return { session, cancelled, aborted, isReleased: () => released };
}

/**
 * writer.write() 失敗時に作成済みストリームが RESET で閉じられ、
 * 呼び出し元に送信エラーが伝播し、pendingPublish が残らないことを検証する。
 *
 * RESET は readable.cancel() (STOP_SENDING 相当) と writer.abort() で行い、
 * FIN である writer.close() は使わない (bidiCancelSubscription と同形)。
 * 解放は reject の後に続く (後始末の await 中に Session が終了しても、汎用の終了の
 * 理由で先に reject されないよう、登録の削除と reject を解放より先に行う) ため、
 * 解放が完了するまで待ってから検証する。
 */
test("publish: write 失敗時にストリームが RESET で閉じられ pendingPublish が残らない", async () => {
  const { session, cancelled, aborted, isReleased } = createWriteFailureSession();

  let thrown: Error | undefined;
  try {
    await session.publish(["live"], "track");
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  // 呼び出し元には送信エラーが伝播する
  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("write に失敗した"));
  // 解放が完了するまで待つ
  await waitForCondition(isReleased, "writer のロックの解放");
  // 作成済みストリームは RESET で閉じられる (固定 reason 文言を pin する)
  assert.equal(cancelled.length, 1);
  assert.equal(cancelled[0], "request send failed");
  assert.equal(aborted.length, 1);
  assert.equal(aborted[0], "request send failed");
  // pending エントリは残らず、requestStreams にも登録されない
  assert.equal(
    (session as unknown as { pendingPublish: Map<bigint, unknown> }).pendingPublish.size,
    0,
  );
  assert.equal(
    (session as unknown as { requestStreams: Map<bigint, unknown> }).requestStreams.size,
    0,
  );
});

/**
 * writer.write() 失敗時に fetch() の pendingFetch が残らず、
 * requestStreams にも登録されないことを検証する。
 */
test("fetch: write 失敗時に応答待ちをすべて解放する", async () => {
  const { session } = createWriteFailureSession();
  const requestId = session.nextRequestId;
  const fetching = session.fetch(
    ["live"],
    "video",
    { filter: { startGroup: 1n, startObject: 0n } },
    { object: () => {} },
  );
  // 送信処理が失敗する前に、同じ Request ID で Fetcher の登録待ちを開始する。
  const waiting = session.waitForFetcher(requestId);
  assert.isTrue(session.fetcherReadyCallbacks.has(requestId));

  let thrown: Error | undefined;
  try {
    await fetching;
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("write に失敗した"));
  assert.isEmpty(session.pendingFetch);
  assert.isEmpty(session.requestStreams);
  assert.isEmpty(session.fetcherReadyCallbacks);
  assert.isNull(await waiting);
});

/**
 * writer.write() 失敗時に trackStatus() の pendingTrackStatus が残らず、
 * requestStreams にも登録されないことを検証する。
 */
test("trackStatus: write 失敗時に pendingTrackStatus が残らず requestStreams も空のまま", async () => {
  const { session } = createWriteFailureSession();

  let thrown: Error | undefined;
  try {
    await session.trackStatus(["live"], "video");
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("write に失敗した"));
  assert.equal(
    (session as unknown as { pendingTrackStatus: Map<bigint, unknown> }).pendingTrackStatus.size,
    0,
  );
  assert.equal(
    (session as unknown as { requestStreams: Map<bigint, unknown> }).requestStreams.size,
    0,
  );
});

/**
 * draft-ietf-moq-transport-23 §3.3.2:
 * 受信 PUBLISH の Track Properties が TRACK_PROPERTY_FILTER に合致しない場合、
 * onPublish が呼ばれず REQUEST_ERROR (UNINTERESTED) で応答されることを検証する。
 *
 * handleIncomingBidirectionalStream は private のため、SessionImpl を
 * `as unknown as` でキャストして駆動する (実 W3C ストリーム注入方式)。
 */
test("受信 PUBLISH で TRACK_PROPERTY_FILTER 不通過なら onPublish が呼ばれず UNINTERESTED 応答", async () => {
  const session = createSessionImpl();
  const sessionInternal = session as unknown as {
    tracksSubscriptions: Map<bigint, TracksSubscriptionEntryView>;
    receivedRequestIds: Set<bigint>;
    subscribersByAlias: Map<bigint, unknown[]>;
    controlWriter: ControlStreamWriter | undefined;
    emitDebug: () => void;
    handleIncomingBidirectionalStream: (stream: WebTransportBidirectionalStream) => Promise<void>;
  };

  let onPublishCalled = false;
  // TRACK_PROPERTY_FILTER: propertyType 0x30 の値が 100 のみ通過するフィルタ
  sessionInternal.tracksSubscriptions.set(1n, {
    callbacks: {
      onPublish: async () => {
        onPublishCalled = true;
        return { object: () => {} };
      },
      onNamespaceDone: () => {},
      onPublishSkipped: () => {},
    } as TracksSubscriptionCallbacks,
    state: "active",
    namespacePrefix: ["live"],
    rangeFilters: [
      {
        type: "trackProperty",
        setId: 0,
        propertyType: 0x20n,
        ranges: [{ start: 100n, end: 100n }],
      },
    ],
  });
  sessionInternal.receivedRequestIds = new Set();
  sessionInternal.subscribersByAlias = new Map();

  // 受信 PUBLISH: trackProperties に propertyType 0x30 の値 50 を持つ (フィルタ不通過)
  const publishPayload = encodePublishPayload({
    type: MessageType.PUBLISH,
    requestId: 1n,
    trackNamespace: createTrackNamespace(["live"]),
    trackName: new TextEncoder().encode("track"),
    trackAlias: 1n,
    parameters: [],
    trackProperties: [{ id: 0x20n, value: 50n }],
  });
  const controlWriter = new ControlStreamWriter();
  const framed = controlWriter.encode(MessageType.PUBLISH, publishPayload);

  // 受信ストリームを注入する (READ 方向に PUBLISH、WRITE 方向に REQUEST_ERROR が来る)
  const written: Uint8Array[] = [];
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(framed);
      controller.close();
    },
  });
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      written.push(chunk);
    },
  });
  const stream = { readable, writable } as unknown as WebTransportBidirectionalStream;

  await sessionInternal.handleIncomingBidirectionalStream(stream);

  // onPublish は呼ばれず、REQUEST_ERROR (UNINTERESTED) が書き込まれる
  assert.isFalse(onPublishCalled);
  const messages = new ControlStreamReader().feed(concatUint8Arrays(written));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, MessageType.REQUEST_ERROR);
});

test("受信 PUBLISH は名前の先頭文字と Track / Object 条件の SetID を保持する", async () => {
  const session = createSessionImpl();
  const internal = session as unknown as IncomingPublishStreamInternals;
  const names: Array<{ suffix: string[]; trackName: string }> = [];
  const delivered: bigint[] = [];
  internal.tracksSubscriptions.set(2n, {
    state: "active",
    namespacePrefix: ["\uFEFFlive"],
    callbacks: {
      onPublish: async (suffix, trackName) => {
        names.push({ suffix, trackName });
        return { object: (object) => delivered.push(object.objectId) };
      },
    },
    rangeFilters: [
      {
        type: "trackProperty",
        setId: 0,
        propertyType: 0x08n,
        ranges: [{ start: 48000n, end: 48000n }],
      },
      { type: "objectId", setId: 0, ranges: [{ start: 1n, end: 1n }] },
      {
        type: "trackProperty",
        setId: 1,
        propertyType: 0x08n,
        ranges: [{ start: 90000n, end: 90000n }],
      },
      { type: "objectId", setId: 1, ranges: [{ start: 2n, end: 2n }] },
    ],
  });
  const handle = internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      () => {},
      [],
      [{ type: MessageParameterType.SUBSCRIBE_TRACKS_ID, value: encodeVarint(2n) }],
      new WritableStream<Uint8Array>({}),
      "\uFEFFtrack",
      INCOMING_PUBLISH_REQUEST_ID,
      encodeProperties([{ id: 0x08n, value: 48000n }]),
      ["\uFEFFlive", "\uFEFFsports"],
    ),
  );
  const subscriber = await waitForIncomingPublishSubscriber(internal);
  try {
    // 実 PUBLISH から構築された Subscriber が、同じ SetID 内で条件を再評価する。
    subscriber.handleObject(createObject(0n, 1n));
    subscriber.handleObject(createObject(0n, 2n));
    assert.deepEqual(names, [{ suffix: ["\uFEFFsports"], trackName: "\uFEFFtrack" }]);
    assert.deepEqual(delivered, [1n]);
  } finally {
    await subscriber.unsubscribe();
    await handle;
  }
});

/**
 * PUBLISH を 1 件だけ流したまま受信方向を開いておき、拒否経路の応答を観測する
 *
 * UNINTERESTED 拒否では REQUEST_ERROR の書き込み後に送信方向を FIN で閉じ、
 * 受信方向を cancel する (draft-ietf-moq-transport-23 §9.8 の SHOULD /
 * §6.4.2.3)。書込み内容・FIN・cancel の 3 点を検証できるようにする。
 *
 * @param parameters - PUBLISH の Message Parameters (SUBSCRIBE_TRACKS_ID の検証用)
 * @param trackNamespace - PUBLISH の Track Namespace
 * @param requestId - PUBLISH の Request ID (受信側はサーバー発の奇数)
 */
function createIncomingPublishRejectionStream(
  parameters: { type: number; value: Uint8Array }[],
  trackNamespace: string[] = INCOMING_PUBLISH_NAMESPACE,
  requestId: bigint = INCOMING_PUBLISH_REQUEST_ID,
  trackName: Uint8Array = new TextEncoder().encode("track"),
): {
  stream: WebTransportBidirectionalStream;
  written: Uint8Array[];
  isReadableCancelled: () => boolean;
  isResponseClosed: () => boolean;
} {
  const publishPayload = encodePublishPayload({
    type: MessageType.PUBLISH,
    requestId,
    trackNamespace: createTrackNamespace(trackNamespace),
    trackName,
    trackAlias: INCOMING_PUBLISH_TRACK_ALIAS,
    parameters,
    trackProperties: [],
  });
  const framed = new ControlStreamWriter().encode(MessageType.PUBLISH, publishPayload);
  const written: Uint8Array[] = [];
  let readableCancelled = false;
  let responseClosed = false;
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(framed);
    },
    cancel() {
      readableCancelled = true;
    },
  });
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      written.push(chunk);
    },
    close() {
      responseClosed = true;
    },
  });
  return {
    stream: { readable, writable } as unknown as WebTransportBidirectionalStream,
    written,
    isReadableCancelled: () => readableCancelled,
    isResponseClosed: () => responseClosed,
  };
}

/**
 * 拒否経路で書き込まれた REQUEST_ERROR のコードを取り出す
 *
 * @param written - 応答方向へ書き込まれたフレーム列
 */
function readWrittenRequestErrorCode(written: Uint8Array[]): bigint {
  const messages = new ControlStreamReader().feed(concatUint8Arrays(written));
  assert.equal(messages.length, 1);
  const message = messages[0];
  if (message === undefined) {
    throw new Error("REQUEST_ERROR の応答が書き込まれていない");
  }
  assert.equal(message.type, MessageType.REQUEST_ERROR);
  return decodeRequestErrorPayload(message.payload).errorCode;
}

/**
 * draft-ietf-moq-transport-23 §3.6 / §9.19.21 (SUBSCRIBE_TRACKS_ID):
 * 重なる SUBSCRIBE_TRACKS が同じ Track に一致した場合、publisher は要求ごとに
 * PUBLISH を送り、それぞれに元要求の Request ID を SUBSCRIBE_TRACKS_ID として
 * 載せる。受信側は ID で指定された要求の callback だけを呼び、prefix が
 * 最初に一致した別要求へ取り違えない。
 */
test("受信 PUBLISH の SUBSCRIBE_TRACKS_ID で重なる要求の callback を正しく選ぶ", async () => {
  const session = createSessionImpl();
  const internal = session as unknown as IncomingPublishStreamInternals;
  const calls: { request: string; suffix: string[] }[] = [];
  // 広い prefix の要求 (Request ID 2n) と、包含関係にある狭い prefix の要求 (4n)
  internal.tracksSubscriptions.set(2n, {
    callbacks: {
      onPublish: async (suffix: string[]) => {
        calls.push({ request: "wide", suffix });
        return { object: () => {} };
      },
    },
    state: "active",
    namespacePrefix: ["live"],
  });
  internal.tracksSubscriptions.set(4n, {
    callbacks: {
      onPublish: async (suffix: string[]) => {
        calls.push({ request: "narrow", suffix });
        return { object: () => {} };
      },
    },
    state: "active",
    namespacePrefix: ["live", "sports"],
  });

  // ID 4n (狭い prefix の要求) を指定した PUBLISH
  const handle = internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      () => {},
      [],
      [{ type: MessageParameterType.SUBSCRIBE_TRACKS_ID, value: encodeVarint(4n) }],
      new WritableStream<Uint8Array>({}),
      "track",
      INCOMING_PUBLISH_REQUEST_ID,
      new Uint8Array(0),
      ["live", "sports", "news"],
    ),
  );
  await waitForIncomingPublishSubscriber(internal);

  // 狭い prefix の要求だけが呼ばれ、suffix はその prefix 基準になる
  assert.deepEqual(calls, [{ request: "narrow", suffix: ["news"] }]);
  assert.equal(internal.sessionState, "connected");

  // 後始末: 購読を解除してストリームの読み取りループを終わらせる
  await internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID)?.unsubscribe();
  await handle;
});

/**
 * draft-ietf-moq-transport-23 §3.6 / §9.19.21:
 * 同じ Track Namespace Prefix で TRACK_PROPERTY_FILTER だけが異なる複数の
 * SUBSCRIBE_TRACKS でも、SUBSCRIBE_TRACKS_ID で指定された要求の callback と
 * フィルタだけを使う。ID を見ずに最初の一致へ結び付けると、フィルタの異なる
 * 要求の callback が呼ばれたり、通過するはずの PUBLISH が UNINTERESTED になる。
 */
test("受信 PUBLISH の SUBSCRIBE_TRACKS_ID で同じ prefix の要求もフィルタごと選ぶ", async () => {
  const session = createSessionImpl();
  const internal = session as unknown as IncomingPublishStreamInternals;
  const calls: string[] = [];
  // 4n は Track Property 0x20 の値 100 を要求するフィルタ付き。
  // この PUBLISH の Track Properties は空なので、4n が選ばれると不通過になる。
  internal.tracksSubscriptions.set(4n, {
    callbacks: {
      onPublish: async () => {
        calls.push("filtered");
        return { object: () => {} };
      },
    },
    state: "active",
    namespacePrefix: ["live"],
    rangeFilters: [
      {
        type: "trackProperty",
        setId: 0,
        propertyType: 0x20n,
        ranges: [{ start: 100n, end: 100n }],
      },
    ],
  });
  // 2n はフィルタ無し。ID で 2n が正しく選ばれれば callback が呼ばれる。
  internal.tracksSubscriptions.set(2n, {
    callbacks: {
      onPublish: async () => {
        calls.push("unfiltered");
        return { object: () => {} };
      },
    },
    state: "active",
    namespacePrefix: ["live"],
  });

  const handle = internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      () => {},
      [],
      [{ type: MessageParameterType.SUBSCRIBE_TRACKS_ID, value: encodeVarint(2n) }],
    ),
  );
  await waitForIncomingPublishSubscriber(internal);

  assert.deepEqual(calls, ["unfiltered"]);
  assert.equal(internal.sessionState, "connected");

  await internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID)?.unsubscribe();
  await handle;
});

/**
 * draft-ietf-moq-transport-23 §9.19.21 / §9.19.1:
 * SUBSCRIBE_TRACKS_ID が未知の要求 / 取消し済みの要求 / 現在の prefix と一致しない
 * 要求を指す PUBLISH は、別の要求の prefix 検索で救済しない。興味の無い PUBLISH
 * として REQUEST_ERROR (UNINTERESTED) + FIN で拒否し、受信方向も cancel し、
 * セッションは閉じない。
 */
test("受信 PUBLISH の SUBSCRIBE_TRACKS_ID が無効なら別要求へ fallback せず UNINTERESTED", async () => {
  const session = createSessionImpl();
  const internal = session as unknown as IncomingPublishStreamInternals;
  let activeCalls = 0;
  // active で prefix が一致する要求 (fallback してはいけない)
  internal.tracksSubscriptions.set(2n, {
    callbacks: {
      onPublish: async () => {
        activeCalls += 1;
        return { object: () => {} };
      },
    },
    state: "active",
    namespacePrefix: ["live"],
  });
  // 取消し済みの要求
  internal.tracksSubscriptions.set(4n, {
    callbacks: { onPublish: async () => ({ object: () => {} }) },
    state: "closed",
    namespacePrefix: ["live"],
  });
  // prefix が一致しない要求
  internal.tracksSubscriptions.set(6n, {
    callbacks: { onPublish: async () => ({ object: () => {} }) },
    state: "active",
    namespacePrefix: ["other"],
  });

  // PUBLISH の Request ID は受信ごとに重複不可のため、ケースごとに変える
  const cases: { subscribeTracksId: bigint; publishRequestId: bigint }[] = [
    // 未知の Request ID
    { subscribeTracksId: 8n, publishRequestId: 1n },
    // 取消し済みの Request ID
    { subscribeTracksId: 4n, publishRequestId: 3n },
    // prefix が一致しない Request ID
    { subscribeTracksId: 6n, publishRequestId: 5n },
  ];
  for (const testCase of cases) {
    const rejection = createIncomingPublishRejectionStream(
      [
        {
          type: MessageParameterType.SUBSCRIBE_TRACKS_ID,
          value: encodeVarint(testCase.subscribeTracksId),
        },
      ],
      ["live", "news"],
      testCase.publishRequestId,
    );
    await internal.handleIncomingBidirectionalStream(rejection.stream);

    // callback は呼ばれず、UNINTERESTED の応答と両方向の終了が行われる
    assert.equal(
      readWrittenRequestErrorCode(rejection.written),
      BigInt(RequestErrorCode.UNINTERESTED),
    );
    assert.isTrue(rejection.isResponseClosed());
    assert.isTrue(rejection.isReadableCancelled());
    assert.equal(internal.subscribers.size, 0);
    assert.equal(internal.sessionState, "connected");
  }
  // prefix が一致する active な要求への fallback は起きない
  assert.equal(activeCalls, 0);
});

/** RFC 9000 §2: 別ストリームの PUBLISH は namespace 更新の応答より先に届き得る。 */
test.each([
  "ok",
  "publish-fin",
  "error",
  "unsubscribe",
  "session-close",
  "publish-reset",
  "update-write-error",
] as const)("更新先の派生 PUBLISH は先着しても更新の結果に従う (%s)", async (outcome) => {
  let failUpdateWrite!: (error: Error) => void;
  const updateWrite = new Promise<void>((_resolve, reject) => {
    failUpdateWrite = reject;
  });
  const transport = createTestWebTransport({
    bidiSink() {
      let writes = 0;
      return {
        async write() {
          writes++;
          if (writes === 2 && outcome === "update-write-error") await updateWrite;
        },
      };
    },
  });
  const session = new SessionImpl(transport.transport, {});
  session.controlWriter = new ControlStreamWriter();
  const subscriptionId = session.nextRequestId;
  const callbacks: string[][] = [];
  const subscribe = session.subscribeTracks(["old"], {
    onPublish(suffix) {
      callbacks.push(suffix);
      return { object: () => {} };
    },
  });
  await waitForCondition(
    () => transport.bidirectionalStreams[0]?.written.length === 1,
    "初期購読が送信されること",
  );
  const requestStream = transport.bidirectionalStreams[0]!;
  const writer = new ControlStreamWriter();
  const ok = writer.encode(
    MessageType.REQUEST_OK,
    encodeRequestOkPayload({
      type: MessageType.REQUEST_OK,
      parameters: [],
      trackProperties: [],
    }),
  );
  requestStream.readableController.enqueue(ok);
  const subscription = await subscribe;
  const state = session.tracksSubscriptions.get(subscriptionId);
  assert.isDefined(state);

  const updating = subscription.update({ trackNamespacePrefix: ["new"] }).then(
    () => true,
    () => false,
  );
  await waitForCondition(() => requestStream.written.length === 2, "更新が送信されること");

  const publish = createTestBidirectionalStream();
  publish.readableController.enqueue(
    writer.encode(
      MessageType.PUBLISH,
      encodePublishPayload({
        type: MessageType.PUBLISH,
        requestId: 1n,
        trackAlias: 1n,
        trackNamespace: createTrackNamespace(["new", "sports"]),
        trackName: new TextEncoder().encode("video"),
        parameters: [
          { type: MessageParameterType.SUBSCRIBE_TRACKS_ID, value: encodeVarint(subscriptionId) },
        ],
        trackProperties: [],
      }),
    ),
  );
  const internal = session as unknown as IncomingPublishStreamInternals;
  const receiving = internal.handleIncomingBidirectionalStream(publish.stream);
  // 紐づく要求の応答を処理する前に PUBLISH の読み取りを通す。
  await waitForCondition(
    () => publish.stream.writable.locked || publish.written.length > 0,
    "先着した PUBLISH を処理すること",
  );
  assert.isEmpty(callbacks);
  assert.isEmpty(publish.written);

  if (outcome === "ok" || outcome === "publish-fin") {
    // 受信方向の FIN は取消しではなく、別ストリームの承認はまだ届き得る。
    if (outcome === "publish-fin") publish.readableController.close();
    requestStream.readableController.enqueue(ok);
    assert.isTrue(await updating);
    await waitForCondition(() => publish.written.length === 1, "PUBLISH に応答すること");
    const [response] = new ControlStreamReader().feed(publish.written[0]!);
    assert.equal(response?.type, MessageType.REQUEST_OK);
    assert.deepEqual(callbacks, [["sports"]]);
    if (outcome === "ok") publish.readableController.close();
  } else if (outcome === "publish-reset") {
    publish.readableController.error(new Error("ピアが PUBLISH をリセットした"));
    await receiving;
    assert.isEmpty(publish.written);
    assert.isFalse(publish.stream.writable.locked);
    assert.isEmpty(state.pendingPrefixWaiters);
    // この PUBLISH の取り消しを待たず、元の購読の更新は引き続き応答を受けられる。
    requestStream.readableController.enqueue(ok);
    assert.isTrue(await updating);
  } else {
    switch (outcome) {
      case "error":
        requestStream.readableController.enqueue(
          writer.encode(
            MessageType.REQUEST_ERROR,
            encodeRequestErrorPayload({
              type: MessageType.REQUEST_ERROR,
              errorCode: BigInt(RequestErrorCode.UNAUTHORIZED),
              retryInterval: 0n,
              reasonPhrase: "更新を拒否した",
            }),
          ),
        );
        requestStream.readableController.close();
        break;
      case "unsubscribe":
        await subscription.unsubscribe();
        break;
      case "session-close":
        await session.close();
        break;
      case "update-write-error":
        failUpdateWrite(new Error("更新を書き込めない"));
        break;
    }
    assert.isFalse(await updating);
    await receiving;
    if (outcome === "session-close") {
      assert.isEmpty(publish.written);
    } else {
      assert.equal(
        readWrittenRequestErrorCode(publish.written),
        BigInt(RequestErrorCode.UNINTERESTED),
      );
    }
    assert.isEmpty(callbacks);
  }
  await receiving;
  await subscription.unsubscribe();
  assert.equal(internal.subscribers.size, 0);
  assert.isUndefined(state.pendingPrefixWaiters);
});

/** §3.6: 初期購読の応答が派生 PUBLISH より遅れる場合も受信順序に依存しない。 */
test.each(["ok", "error", "write-pending", "write-error"] as const)(
  "初回 SUBSCRIBE_TRACKS の派生 PUBLISH は購読の受理を待つ (%s)",
  async (outcome) => {
    let finishWrite!: () => void;
    let failWrite!: (error: Error) => void;
    const writing = new Promise<void>((resolve, reject) => {
      finishWrite = resolve;
      failWrite = reject;
    });
    const transport = createTestWebTransport({
      bidiSink() {
        return {
          async write() {
            if (outcome === "write-pending" || outcome === "write-error") await writing;
          },
        };
      },
    });
    const session = new SessionImpl(transport.transport, {});
    session.controlWriter = new ControlStreamWriter();
    const subscriptionId = session.nextRequestId;
    const suffixes: string[][] = [];
    const range = { start: 48_000n, end: 48_000n };
    session.peerMaxFilterRanges = 1;
    const subscribing = session
      .subscribeTracks(
        ["live"],
        {
          onPublish(suffix) {
            suffixes.push(suffix);
            return { object: () => {} };
          },
        },
        {
          rangeFilters: [{ type: "trackProperty", setId: 0, propertyType: 0x08n, ranges: [range] }],
        },
      )
      .catch(() => null);
    await waitForCondition(
      () => transport.bidirectionalStreams[0]?.written.length === 1,
      "初期購読が送信されること",
    );
    // 送ったフィルタと異なる値に変更しても、照合条件はワイヤに載せた範囲のまま。
    range.start = 96_000n;
    range.end = 96_000n;
    const requestStream = transport.bidirectionalStreams[0]!;
    if (outcome === "ok" || outcome === "error") {
      await waitForCondition(
        () => session.tracksSubscriptions.has(subscriptionId),
        "応答の読み取りが始まること",
      );
    }

    const publish = createTestBidirectionalStream();
    const writer = new ControlStreamWriter();
    publish.readableController.enqueue(
      writer.encode(
        MessageType.PUBLISH,
        encodePublishPayload({
          type: MessageType.PUBLISH,
          requestId: 1n,
          trackAlias: 1n,
          trackNamespace: createTrackNamespace(["live", "sports"]),
          trackName: new TextEncoder().encode("video"),
          parameters: [
            { type: MessageParameterType.SUBSCRIBE_TRACKS_ID, value: encodeVarint(subscriptionId) },
          ],
          trackProperties: [{ id: 0x08n, value: 48_000n }],
        }),
      ),
    );
    const internal = session as unknown as IncomingPublishStreamInternals;
    const receiving = internal.handleIncomingBidirectionalStream(publish.stream);
    await waitForCondition(
      () => publish.writable.locked || publish.written.length > 0,
      "先着した PUBLISH を処理すること",
    );
    assert.isEmpty(suffixes, "承認前に onPublish を呼ばない");
    assert.isEmpty(publish.written, "承認前に派生 PUBLISH に応答しない");

    if (outcome === "ok" || outcome === "write-pending") {
      requestStream.readableController.enqueue(
        writer.encode(
          MessageType.REQUEST_OK,
          encodeRequestOkPayload({
            type: MessageType.REQUEST_OK,
            parameters: [],
            trackProperties: [],
          }),
        ),
      );
      finishWrite();
      const subscription = await subscribing;
      assert.isNotNull(subscription);
      await waitForCondition(() => publish.written.length === 1, "PUBLISH に応答すること");
      const [response] = new ControlStreamReader().feed(publish.written[0]!);
      assert.equal(response?.type, MessageType.REQUEST_OK);
      assert.deepEqual(suffixes, [["sports"]]);
      publish.readableController.close();
      await subscription.unsubscribe();
    } else {
      if (outcome === "write-error") {
        failWrite(new Error("初期購読を書き込めない"));
      } else {
        requestStream.readableController.enqueue(
          writer.encode(
            MessageType.REQUEST_ERROR,
            encodeRequestErrorPayload({
              type: MessageType.REQUEST_ERROR,
              errorCode: BigInt(RequestErrorCode.UNAUTHORIZED),
              retryInterval: 0n,
              reasonPhrase: "購読を拒否した",
            }),
          ),
        );
        requestStream.readableController.close();
      }
      assert.isNull(await subscribing);
      await receiving;
      assert.equal(
        readWrittenRequestErrorCode(publish.written),
        BigInt(RequestErrorCode.UNINTERESTED),
      );
      assert.isEmpty(suffixes);
    }
    await receiving;
    assert.equal(internal.subscribers.size, 0);
  },
);

/**
 * draft-ietf-moq-transport-23 §3.6 / §9.19.21:
 * onPublish の await 中に元の SUBSCRIBE_TRACKS が取消された場合、callback が
 * 返した設定では Subscriber を登録せず、UNINTERESTED の拒否経路 (REQUEST_ERROR +
 * FIN + 受信方向 cancel) へ進む。Subscriber / Alias / request stream は残らない。
 */
test("onPublish の await 中に元の SUBSCRIBE_TRACKS が取消されると UNINTERESTED で拒否する", async () => {
  const session = createSessionImpl();
  const internal = session as unknown as IncomingPublishStreamInternals;
  let notifyOnPublishStarted: (() => void) | undefined;
  const onPublishStarted = new Promise<void>((resolve) => {
    notifyOnPublishStarted = resolve;
  });
  let resolveOnPublish: (() => void) | undefined;
  const onPublishGate = new Promise<void>((resolve) => {
    resolveOnPublish = resolve;
  });
  // 確立通知が呼ばれないことを固定する (onPublish は呼ばれるが購読は確立しない)
  let establishedCalled = 0;
  internal.tracksSubscriptions.set(2n, {
    callbacks: {
      onPublish: async () => {
        notifyOnPublishStarted?.();
        await onPublishGate;
        return { object: () => {} };
      },
      onPublishEstablished: () => {
        establishedCalled += 1;
      },
    },
    state: "active",
    namespacePrefix: ["live"],
  });

  const rejection = createIncomingPublishRejectionStream([
    { type: MessageParameterType.SUBSCRIBE_TRACKS_ID, value: encodeVarint(2n) },
  ]);
  const handle = internal.handleIncomingBidirectionalStream(rejection.stream);
  // onPublish が呼ばれて待機に入るまで進める
  await onPublishStarted;

  // 待機中に元要求を取消して callback を解決する
  const subscription = internal.tracksSubscriptions.get(2n);
  if (subscription === undefined) {
    throw new Error("SUBSCRIBE_TRACKS の状態が登録されていない");
  }
  subscription.state = "closed";
  if (resolveOnPublish === undefined) {
    throw new Error("onPublish の待機を解決する関数が未設定");
  }
  resolveOnPublish();
  await handle;

  // Subscriber は登録されず、拒否の応答と両方向の終了が行われる
  assert.equal(
    readWrittenRequestErrorCode(rejection.written),
    BigInt(RequestErrorCode.UNINTERESTED),
  );
  assert.isTrue(rejection.isResponseClosed());
  assert.isTrue(rejection.isReadableCancelled());
  assert.equal(internal.subscribers.size, 0);
  assert.equal(
    (internal as unknown as { requestStreams: Map<bigint, unknown> }).requestStreams.size,
    0,
  );
  assert.equal(internal.sessionState, "connected");
  // 購読が確立しなかったため確立通知は呼ばれない
  assert.equal(establishedCalled, 0);
});

/**
 * draft-ietf-moq-transport-23 §3.6:
 * "Cancelling a SUBSCRIBE_TRACKS has no effect on existing subscriptions."
 * 個別 Subscriber の登録後は元要求から独立しており、元要求の取消しで確立済みの
 * 個別購読を取消さない。
 */
test("個別購読の登録後は元 SUBSCRIBE_TRACKS の取消しで購読を取消さない", async () => {
  let endCalled = false;
  const session = createSessionImpl();
  const internal = session as unknown as IncomingPublishStreamInternals;
  internal.tracksSubscriptions.set(2n, {
    callbacks: {
      onPublish: async () => ({
        object: () => {},
        end: () => {
          endCalled = true;
        },
      }),
    },
    state: "active",
    namespacePrefix: ["live"],
  });

  const handle = internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      () => {},
      [],
      [{ type: MessageParameterType.SUBSCRIBE_TRACKS_ID, value: encodeVarint(2n) }],
    ),
  );
  const subscriber = await waitForIncomingPublishSubscriber(internal);
  assert.equal(subscriber.state, "active");

  // 元要求を取り消しても、確立済みの個別購読は残る
  internal.tracksSubscriptions.delete(2n);
  assert.equal(internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID), subscriber);
  assert.equal(internal.subscribersByAlias.get(INCOMING_PUBLISH_TRACK_ALIAS)?.length, 1);
  assert.equal(subscriber.state, "active");
  assert.isFalse(endCalled);
  assert.equal(internal.sessionState, "connected");

  // 後始末: 個別購読の解除では既存の cleanup で解放される
  await subscriber.unsubscribe();
  await handle;
  assert.equal(internal.subscribers.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §3.7 / §9.4.2.2:
 * 受信 PUBLISH に複数の未対応 Mandatory Track Property が含まれる場合、本番の拒否経路は
 * REQUEST_ERROR (UNSUPPORTED_EXTENSION) を送り、理解できなかった各 Type を
 * UNSUPPORTED_PROPERTY Error Detail として載せる (SHOULD)。
 * 理由文字列から Type を解析せず、デコード時に収集した構造情報を使う。
 */
test("受信 PUBLISH の複数の未対応 Mandatory Track Property を UNSUPPORTED_PROPERTY Detail 付きで拒否する", async () => {
  const session = createSessionImpl();
  const sessionInternal = session as unknown as {
    handleIncomingBidirectionalStream: (stream: WebTransportBidirectionalStream) => Promise<void>;
  };

  // 偶数 Type 0x4000 と奇数 Type 0x4001 の 2 件 (値の解析が打ち切られないことも確認する)
  const publishPayload = encodePublishPayload({
    type: MessageType.PUBLISH,
    requestId: 1n,
    trackNamespace: createTrackNamespace(["live"]),
    trackName: new TextEncoder().encode("track"),
    trackAlias: 1n,
    parameters: [],
    trackProperties: [
      { id: 0x4000n, value: 0n },
      { id: 0x4001n, data: new Uint8Array([0x01]) },
    ],
  });
  const framed = new ControlStreamWriter().encode(MessageType.PUBLISH, publishPayload);

  const written: Uint8Array[] = [];
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(framed);
      controller.close();
    },
  });
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      written.push(chunk);
    },
  });
  const stream = { readable, writable } as unknown as WebTransportBidirectionalStream;

  await sessionInternal.handleIncomingBidirectionalStream(stream);

  const messages = new ControlStreamReader().feed(concatUint8Arrays(written));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, MessageType.REQUEST_ERROR);
  const decoded = decodeRequestErrorPayload(messages[0].payload);
  assert.equal(decoded.errorCode, BigInt(RequestErrorCode.UNSUPPORTED_EXTENSION));
  assert.deepEqual(decoded.unsupportedPropertyTypes, [0x4000n, 0x4001n]);
  assert.equal(decoded.reasonPhrase, "unsupported mandatory track properties");
});

/**
 * draft-ietf-moq-transport-23 §6.4.2.3 / §12.1:
 * 未知 Mandatory Track Property 以外の理由で malformed になった受信 PUBLISH は、
 * UNSUPPORTED_EXTENSION に置き換えず、要求の取消しとして送受信の方向を abruptly
 * 終了する (PUBLISH への応答に使える Error Code が無いため)。ここでは
 * IMMUTABLE_PROPERTIES の再帰ネスト (既知 KVP の不整合) を例にする。
 */
test("受信 PUBLISH の既知 KVP 不整合は UNSUPPORTED_EXTENSION にせず要求を取り消す", async () => {
  const session = createSessionImpl();
  const sessionInternal = session as unknown as {
    handleIncomingBidirectionalStream: (stream: WebTransportBidirectionalStream) => Promise<void>;
  };

  // Immutable Properties の内側に Immutable Properties を入れて再帰ネストにする
  const nestedImmutable = encodeProperties([
    { id: MOQTPropertyId.IMMUTABLE_PROPERTIES, data: new Uint8Array(0) },
  ]);
  const publishPayload = encodePublishPayload({
    type: MessageType.PUBLISH,
    requestId: 1n,
    trackNamespace: createTrackNamespace(["live"]),
    trackName: new TextEncoder().encode("track"),
    trackAlias: 1n,
    parameters: [],
    trackProperties: [{ id: MOQTPropertyId.IMMUTABLE_PROPERTIES, data: nestedImmutable }],
  });
  const framed = new ControlStreamWriter().encode(MessageType.PUBLISH, publishPayload);

  const written: Uint8Array[] = [];
  let cancelReason: string | undefined;
  let abortReason: string | undefined;
  // 最初のメッセージだけを読ませるため、受信方向は閉じずに残す
  // (cancel が underlying source の cancel まで届くようにする)
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(framed);
    },
    cancel(reason) {
      cancelReason = reason as string;
    },
  });
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      written.push(chunk);
    },
    abort(reason) {
      abortReason = reason as string;
    },
  });
  const stream = { readable, writable } as unknown as WebTransportBidirectionalStream;

  await sessionInternal.handleIncomingBidirectionalStream(stream);

  // REQUEST_ERROR は送らない (UNSUPPORTED_EXTENSION に置き換えない)
  assert.equal(written.length, 0);
  // 受信方向は STOP_SENDING 相当、送信方向は RESET_STREAM 相当で終了する
  assert.equal(cancelReason, "malformed PUBLISH request");
  assert.equal(abortReason, "malformed PUBLISH request");
});

/**
 * draft-ietf-moq-transport-23 §3.3.2:
 * 受信 PUBLISH の Track Properties が TRACK_PROPERTY_FILTER に合致する場合、
 * onPublish が呼ばれることを検証する。
 */
test("受信 PUBLISH で TRACK_PROPERTY_FILTER 通過なら onPublish が呼ばれる", async () => {
  const session = createSessionImpl();
  const sessionInternal = session as unknown as {
    tracksSubscriptions: Map<bigint, TracksSubscriptionEntryView>;
    receivedRequestIds: Set<bigint>;
    subscribersByAlias: Map<bigint, unknown[]>;
    handleIncomingBidirectionalStream: (stream: WebTransportBidirectionalStream) => Promise<void>;
  };

  let onPublishCalled = false;
  // TRACK_PROPERTY_FILTER: propertyType 0x30 の値が 100 のみ通過するフィルタ
  sessionInternal.tracksSubscriptions.set(1n, {
    callbacks: {
      onPublish: async () => {
        onPublishCalled = true;
        return { object: () => {} };
      },
      onNamespaceDone: () => {},
      onPublishSkipped: () => {},
    } as TracksSubscriptionCallbacks,
    state: "active",
    namespacePrefix: ["live"],
    rangeFilters: [
      {
        type: "trackProperty",
        setId: 0,
        propertyType: 0x20n,
        ranges: [{ start: 100n, end: 100n }],
      },
    ],
  });
  sessionInternal.receivedRequestIds = new Set();
  sessionInternal.subscribersByAlias = new Map();

  // 受信 PUBLISH: trackProperties に propertyType 0x30 の値 100 を持つ (フィルタ通過)
  const publishPayload = encodePublishPayload({
    type: MessageType.PUBLISH,
    requestId: 1n,
    trackNamespace: createTrackNamespace(["live"]),
    trackName: new TextEncoder().encode("track"),
    trackAlias: 1n,
    parameters: [],
    trackProperties: [{ id: 0x20n, value: 100n }],
  });
  const controlWriter = new ControlStreamWriter();
  const framed = controlWriter.encode(MessageType.PUBLISH, publishPayload);

  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(framed);
      controller.close();
    },
  });
  const writable = new WritableStream<Uint8Array>({});
  const stream = { readable, writable } as unknown as WebTransportBidirectionalStream;

  await sessionInternal.handleIncomingBidirectionalStream(stream);

  assert.isTrue(onPublishCalled);
});

/**
 * draft-ietf-moq-transport-23 §9.5.1 / §6.4.2.2:
 * 受信 PUBLISH ストリーム (runPublishStreamSubLoop) でピアが GOAWAY を送らずに
 * FIN した場合、応答待ちの REQUEST_UPDATE の update() の Promise が reject
 * され、エントリが削除されることを検証する。
 */
test("受信 PUBLISH ストリーム上のピア FIN で応答待ちの REQUEST_UPDATE が reject されエントリが削除される", async () => {
  const session = createSessionImpl();
  const sessionInternal = session as unknown as {
    tracksSubscriptions: Map<bigint, TracksSubscriptionEntryView>;
    receivedRequestIds: Set<bigint>;
    subscribersByAlias: Map<bigint, unknown[]>;
    pendingRequestUpdate: Map<
      bigint,
      {
        resolve: () => void;
        reject: (err: Error) => void;
        targetRequestId: bigint;
      }
    >;
    handleIncomingBidirectionalStream: (stream: WebTransportBidirectionalStream) => Promise<void>;
  };

  sessionInternal.tracksSubscriptions.set(1n, {
    callbacks: {
      onPublish: async () => {
        return { object: () => {} };
      },
      onNamespaceDone: () => {},
      onPublishSkipped: () => {},
    } as TracksSubscriptionCallbacks,
    state: "active",
    namespacePrefix: ["live"],
  });
  sessionInternal.receivedRequestIds = new Set();
  sessionInternal.subscribersByAlias = new Map();

  // FIN 前に送信済みで応答待ちの REQUEST_UPDATE を注入する
  let rejected: Error | undefined;
  sessionInternal.pendingRequestUpdate.set(100n, {
    resolve: () => {},
    reject: (err: Error) => {
      rejected = err;
    },
    targetRequestId: 1n,
  });

  const publishPayload = encodePublishPayload({
    type: MessageType.PUBLISH,
    requestId: 1n,
    trackNamespace: createTrackNamespace(["live"]),
    trackName: new TextEncoder().encode("track"),
    trackAlias: 1n,
    parameters: [],
    trackProperties: [],
  });
  const controlWriter = new ControlStreamWriter();
  const publishFramed = controlWriter.encode(MessageType.PUBLISH, publishPayload);

  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(publishFramed);
      // GOAWAY を送らずにピアが FIN する
      controller.close();
    },
  });
  const writable = new WritableStream<Uint8Array>({});
  const stream = { readable, writable } as unknown as WebTransportBidirectionalStream;

  await sessionInternal.handleIncomingBidirectionalStream(stream);

  // FIN 時点で未応答 REQUEST_UPDATE が reject され、エントリが削除される
  assert.isDefined(rejected);
  assert.equal(rejected!.message, REQUEST_UPDATE_STREAM_CLOSED_MESSAGE);
  assert.equal(sessionInternal.pendingRequestUpdate.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §9.2:
 * "Only the receiver of a request can send GOAWAY on its request stream.  If the
 *  receiver of a request receives a GOAWAY on that request stream, it MUST close
 *  the session with a PROTOCOL_VIOLATION."
 * 受信 PUBLISH では自側が元の要求 (PUBLISH) の受信者である。publisher / subscriber
 * やクライアント / サーバーの区別ではなく、要求を送信した側か受信した側かで判定し、
 * このストリームへの GOAWAY は移行要求として受理しない。goaway callback も呼ばず、
 * 送信方向の FIN や pending 更新の reject といった移行処理にも入らない。
 */
test("受信 PUBLISH ストリーム上の GOAWAY は PROTOCOL_VIOLATION でセッションを閉じる", async () => {
  const sessionErrors: Error[] = [];
  const session = createSessionImpl({
    error: (error) => {
      sessionErrors.push(error);
    },
  });
  let goawayNotified = false;
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    goaway: () => {
      goawayNotified = true;
    },
  });

  // PUBLISH を受理させた後、同じストリームで GOAWAY を送る
  const goawayFramed = new ControlStreamWriter().encode(
    MessageType.GOAWAY,
    encodeGoawayPayload({
      type: MessageType.GOAWAY,
      newSessionUri: "moqt://new.example.com",
      timeout: 0n,
    }),
  );
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(() => {}, [goawayFramed]),
  );

  // 移行 callback は呼ばれず、PROTOCOL_VIOLATION でセッションが閉じる
  assert.isFalse(goawayNotified);
  assert.equal(internal.sessionState, "closed");
  assert.equal(sessionErrors.length, 1);
  assert.instanceOf(sessionErrors[0], SessionError);
  assert.equal((sessionErrors[0] as SessionError).code, SessionErrorCode.PROTOCOL_VIOLATION);
  assert.isTrue(sessionErrors[0]!.message.includes("request receiver"), sessionErrors[0]!.message);
});

/**
 * publish() を駆動するためのセッションを構築する
 *
 * 双方向ストリームは応答を返さない実物で構成し、PUBLISH_OK 受信前の
 * 初期状態を観測できるようにする。controlWriter は初期化済みとして注入する。
 * 検証後は session.close() で保留中の publish を片付ける。
 * 双方向ストリーム (PUBLISH のリクエストストリーム) へ write されたバイト列は
 * written に蓄積し、PUBLISH_STATE_NOTIFY 等の送信メッセージの検証に使う。
 */
function createPublishSession(): {
  session: SessionImpl;
  readableController: ReadableStreamDefaultController<Uint8Array>;
  written: Uint8Array[];
} {
  let readableController!: ReadableStreamDefaultController<Uint8Array>;
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      readableController = controller;
    },
  });
  const written: Uint8Array[] = [];
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      written.push(chunk);
    },
  });
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    createBidirectionalStream: async (): Promise<WebTransportBidirectionalStream> => {
      return { readable, writable } as unknown as WebTransportBidirectionalStream;
    },
    // Subgroup ストリーム (sendObject) は write のみを受け付ける実物で構成する
    createUnidirectionalStream: async (): Promise<WritableStream<Uint8Array>> => {
      return new WritableStream<Uint8Array>({});
    },
  } as unknown as WebTransport;
  const session = new SessionImpl(transport, {});
  (session as unknown as { controlWriter: ControlStreamWriter }).controlWriter =
    new ControlStreamWriter();
  return { session, readableController, written };
}

/**
 * publish() の保留エントリから生成直後の Publisher を取り出す
 *
 * publish() は最初の await より前に PublisherImpl を生成して登録するため、
 * 呼び出し直後に観測できる (PUBLISH_OK 受信前の初期値の検証に使う)。
 */
function getPendingPublisher(session: SessionImpl): PublisherImpl {
  const internals = session as unknown as {
    pendingPublish: Map<bigint, { impl: PublisherImpl }>;
  };
  assert.equal(internals.pendingPublish.size, 1, "保留中の publish が 1 件であること");
  const [pending] = internals.pendingPublish.values();
  return pending.impl;
}

/**
 * draft-ietf-moq-transport-23 §3.1.1 (Pausing Subscriptions):
 * "The initiator of the subscription sets the initial state by including the
 *  PAUSED parameter (Section 9.19.18) in PUBLISH or SUBSCRIBE."
 * publish({ paused: true }) の場合、PUBLISH_OK 受信前の時点で
 * Publisher の paused が true (paused) になることを検証する。
 */
test("publish: paused true 指定時は PUBLISH_OK 受信前の paused が true になる", async () => {
  const { session, readableController } = createPublishSession();
  const pausedChanges: boolean[] = [];

  // 応答が返らないため Promise は未解決のまま残る。close 時の reject が
  // unhandled rejection にならないよう catch を付ける
  const promise = session.publish(
    ["live"],
    "track",
    {
      onPausedChange: (paused: boolean) => {
        pausedChanges.push(paused);
      },
    },
    { paused: true },
  );
  promise.catch(() => {});

  // PUBLISH_OK 受信前の観測では指定値が反映される
  assert.isTrue(getPendingPublisher(session).paused);
  // 初期値 false (unpaused) からの変化のため、初期設定でもコールバックが発火する
  assert.deepEqual(pausedChanges, [true]);

  // 実解体を模倣して読み取り側を閉じてからセッションを閉じる
  readableController.close();
  await session.close();
});

/**
 * draft-ietf-moq-transport-23 §3.1.1 (Pausing Subscriptions):
 * publish({ paused: false }) の場合、PUBLISH_OK 受信前の時点で
 * Publisher の paused が false (unpaused) になることを検証する (回帰ガード)。
 */
test("publish: paused false 指定時は PUBLISH_OK 受信前の paused が false になる", async () => {
  const { session, readableController } = createPublishSession();
  const pausedChanges: boolean[] = [];

  // 応答が返らないため Promise は未解決のまま残る。close 時の reject が
  // unhandled rejection にならないよう catch を付ける
  const promise = session.publish(
    ["live"],
    "track",
    {
      onPausedChange: (paused: boolean) => {
        pausedChanges.push(paused);
      },
    },
    { paused: false },
  );
  promise.catch(() => {});

  // PUBLISH_OK 受信前の観測では指定値が反映される
  assert.isFalse(getPendingPublisher(session).paused);
  // 初期値 false からの変化がないため、コールバックは発火しない
  assert.deepEqual(pausedChanges, []);

  // 実解体を模倣して読み取り側を閉じてからセッションを閉じる
  readableController.close();
  await session.close();
});

/**
 * draft-ietf-moq-transport-23 §9.19.18 (PAUSED Parameter):
 * "If the parameter is omitted from any other message, the default
 *  value is 0."
 * paused を省略した publish() の場合、PUBLISH_OK 受信前の時点で
 * Publisher の paused が false (unpaused) になることを検証する (回帰ガード)。
 */
test("publish: paused 省略時は PUBLISH_OK 受信前の paused が false になる", async () => {
  const { session, readableController } = createPublishSession();
  const pausedChanges: boolean[] = [];

  // 応答が返らないため Promise は未解決のまま残る。close 時の reject が
  // unhandled rejection にならないよう catch を付ける
  const promise = session.publish(["live"], "track", {
    onPausedChange: (paused: boolean) => {
      pausedChanges.push(paused);
    },
  });
  promise.catch(() => {});

  // 省略時は既定値 0 (unpaused) が反映される
  assert.isFalse(getPendingPublisher(session).paused);
  // 初期値 false からの変化がないため、コールバックは発火しない
  assert.deepEqual(pausedChanges, []);

  // 実解体を模倣して読み取り側を閉じてからセッションを閉じる
  readableController.close();
  await session.close();
});

/**
 * draft-ietf-moq-transport-23 §9.19.16 (EXPIRES) / §9.19.18 (PAUSED Parameter):
 * PUBLISH_OK に出現できるのは EXPIRES のみであり、PAUSED は運ばれない。
 * publish({ paused: true }) の後に PAUSED 省略の PUBLISH_OK を受信した場合、
 * 初期値 true のまま維持され、更新は REQUEST_UPDATE 経路で扱うことを検証する。
 */
test("publish: paused true で開始後に PAUSED 省略の PUBLISH_OK で paused は true のまま", async () => {
  const { session, readableController } = createPublishSession();
  const pausedChanges: boolean[] = [];

  const promise = session.publish(
    ["live"],
    "track",
    {
      onPausedChange: (paused: boolean) => {
        pausedChanges.push(paused);
      },
    },
    { paused: true },
  );
  promise.catch(() => {});

  // PUBLISH_OK 受信前の観測では指定値が反映される
  assert.isTrue(getPendingPublisher(session).paused);

  // PAUSED 省略の PUBLISH_OK を応答する
  const writer = new ControlStreamWriter();
  const okPayload = encodeRequestOkPayload({
    type: MessageType.REQUEST_OK,
    parameters: [],
    trackProperties: [],
  });
  readableController.enqueue(writer.encode(MessageType.REQUEST_OK, okPayload));
  readableController.close();

  // PUBLISH_OK では paused を上書きせず、初期値 true のまま解決される
  const publisher = await promise;
  assert.isTrue(publisher.paused);
  // 発火は初期設定の 1 回のみになる
  assert.deepEqual(pausedChanges, [true]);

  await session.close();
});

/**
 * draft-ietf-moq-transport-23 §9.19.16 / §9.19.1:
 * PAUSED は PUBLISH_OK に出現できない。PAUSED=1 の PUBLISH_OK を受信した場合、
 * スコープ違反として INVALID_PARAMETER でセッションが閉じ、発行が
 * 失敗することを検証する。
 */
test("publish: paused true で開始後に PAUSED=1 の PUBLISH_OK でセッションが閉じる", async () => {
  const { session, readableController } = createPublishSession();
  const pausedChanges: boolean[] = [];

  const promise = session.publish(
    ["live"],
    "track",
    {
      onPausedChange: (paused: boolean) => {
        pausedChanges.push(paused);
      },
    },
    { paused: true },
  );
  promise.catch(() => {});

  // PUBLISH_OK 受信前の観測では指定値が反映される
  assert.isTrue(getPendingPublisher(session).paused);

  // PAUSED=1 の PUBLISH_OK を応答する (スコープ違反)
  const writer = new ControlStreamWriter();
  const okPayload = encodeRequestOkPayload({
    type: MessageType.REQUEST_OK,
    parameters: [{ type: MessageParameterType.PAUSED, value: new Uint8Array([1]) }],
    trackProperties: [],
  });
  readableController.enqueue(writer.encode(MessageType.REQUEST_OK, okPayload));
  readableController.close();

  // スコープ違反で発行は失敗し、セッションが閉じる
  // 特定エラー (INVALID_PARAMETER) が汎用 close エラーに上書きされず届く
  let rejected: Error | undefined;
  try {
    await promise;
    assert.fail("publish は reject されるべき");
  } catch (error) {
    rejected = error instanceof Error ? error : new Error(String(error));
  }
  assert.isDefined(rejected);
  assert.instanceOf(rejected, SessionError);
  assert.equal(rejected.code, SessionErrorCode.INVALID_PARAMETER);
  assert.equal((session as unknown as { sessionState: string }).sessionState, "closed");
  assert.deepEqual(pausedChanges, [true]);

  await session.close();
});

/**
 * draft-ietf-moq-transport-23 §9.10 (PUBLISH_STATE_NOTIFY) / §9.19.17:
 * Session.publish() が返す Publisher の notifyStateChange() が、確立した購読の
 * 双方向ストリームへ PUBLISH_STATE_NOTIFY を送信し、送信済み Object がある
 * 場合は LARGEST_OBJECT を必ず伴うことを検証する (公開 API から送信経路までの配線)。
 */
test("publish: notifyStateChange が LARGEST_OBJECT 付きの PUBLISH_STATE_NOTIFY を送信する", async () => {
  const { session, readableController, written } = createPublishSession();

  const promise = session.publish(["live"], "track");
  promise.catch(() => {});
  // PAUSED 省略の PUBLISH_OK を応答して購読を確立する
  const writer = new ControlStreamWriter();
  const okPayload = encodeRequestOkPayload({
    type: MessageType.REQUEST_OK,
    parameters: [],
    trackProperties: [],
  });
  readableController.enqueue(writer.encode(MessageType.REQUEST_OK, okPayload));
  const publisher = await promise;

  // Object を送信して LARGEST_OBJECT を既知にする
  await publisher.sendObject({ groupId: 3, objectId: 4, payload: new Uint8Array([1, 2, 3]) });
  // 変化した paused を購読者へ通知する
  await publisher.notifyStateChange({ paused: true });

  // リクエストストリームへ write されたメッセージ列から PUBLISH_STATE_NOTIFY を取り出す
  const messages = new ControlStreamReader().feed(concatUint8Arrays(written));
  const notify = messages.find((message) => message.type === MessageType.PUBLISH_STATE_NOTIFY);
  assert.isDefined(notify);
  const decoded = decodePublishStateNotifyPayload(notify!.payload);

  // 送信済み Object があるため LARGEST_OBJECT が必ず載る
  const largestParam = decoded.parameters.find(
    (param) => param.type === MessageParameterType.LARGEST_OBJECT,
  );
  assert.isDefined(largestParam);
  assert.deepEqual(getParameterLocationValue(largestParam!), { group: 3n, object: 4n });
  // PAUSED は変化後の値 (1 = paused) を報告する
  const pausedParam = decoded.parameters.find(
    (param) => param.type === MessageParameterType.PAUSED,
  );
  assert.isDefined(pausedParam);
  assert.deepEqual([...pausedParam!.value], [1]);
  // 送信できた変更は publisher の paused へ反映される
  assert.isTrue(publisher.paused);

  readableController.close();
  await session.close();
});

/**
 * draft-ietf-moq-transport-23 §9.1.6:
 * SUBSCRIBE の fill 内側に Range Filters を指定した場合も、ピア未広告では
 * 送信前に throw することを検証する (購読単位の上限に含める)。
 */
test("subscribe: fill 内側の Range Filters があると peer 未広告では throw する", async () => {
  // createSessionImpl の peerMaxFilterRanges は既定 0 (未広告) のため、
  // Range 指定があると送信前に throw する
  const session = createSessionImpl();

  let thrown: Error | undefined;
  try {
    await session.subscribe(
      ["live"],
      "video",
      { object: () => {} },
      {
        fill: {
          rangeFilters: [{ type: "subgroup", setId: 0, ranges: [{ start: 0n, end: 1n }] }],
        },
      },
    );
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("MAX_FILTER_RANGES is 0"));
});

/**
 * draft-ietf-moq-transport-23 §9.1.6:
 * SUBSCRIBE でも購読単位の Ranges 合計 (外側と fill 内側) がピアの上限を超える場合は
 * 送信前に throw する (SUBSCRIBE_TRACKS と同じ合算であることを固定する)。
 */
test("subscribe: 外側と fill 内側を合算した Ranges が上限を超えると throw する", async () => {
  const session = createSessionImpl();
  // ピアが 2 まで広告した状態で、外側 2 Ranges + fill 内側 1 Range を送る
  session.peerMaxFilterRanges = 2;

  let thrown: Error | undefined;
  try {
    await session.subscribe(
      ["live"],
      "video",
      { object: () => {} },
      {
        rangeFilters: [
          {
            type: "subgroup",
            setId: 0,
            ranges: [
              { start: 0n, end: 1n },
              { start: 2n, end: 3n },
            ],
          },
        ],
        fill: {
          rangeFilters: [{ type: "subgroup", setId: 0, ranges: [{ start: 4n, end: 5n }] }],
        },
      },
    );
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(
    thrown!.message.includes("total ranges 3 exceeds peer MAX_FILTER_RANGES 2"),
    thrown!.message,
  );
});

/**
 * draft-ietf-moq-transport-23 §3.6.1 / §9.1.6:
 * SUBSCRIBE_TRACKS でも購読単位の Ranges 合計がピアの上限を超える場合は
 * ストリームを開かずに送信前 throw する。fill を運ばない場合の外側のみの
 * 判定であり、fill 内側との合算は次のテストで検証する。
 */
test("subscribeTracks: 外側の Ranges が上限を超えるとストリームを開かずに throw する", async () => {
  const { transport, getCreatedCount } = createCountingBidirectionalStreamTransport();
  const session = new SessionImpl(transport, {});
  // ピアが 2 まで広告した状態で外側 3 Ranges を送る
  session.peerMaxFilterRanges = 2;

  let thrown: Error | undefined;
  try {
    await session.subscribeTracks(
      ["live"],
      {},
      {
        rangeFilters: [
          {
            type: "subgroup",
            setId: 0,
            ranges: [
              { start: 0n, end: 1n },
              { start: 2n, end: 3n },
              { start: 4n, end: 5n },
            ],
          },
        ],
      },
    );
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("MAX_FILTER_RANGES"), thrown!.message);
  // 検証はストリーム生成より前に行われる
  assert.equal(getCreatedCount(), 0);
});

/**
 * draft-ietf-moq-transport-23 §3.6.1 (Filtering SUBSCRIBE_TRACKS) / §9.1.6:
 * FILL_PARAMETERS を運ぶ SUBSCRIBE_TRACKS では、fill 内側の Range Filter も
 * 同じ購読に載るため、外側の Range Filter と合算して MAX_FILTER_RANGES に
 * 照合する。合計が上限を超える場合はストリームを開かずに throw する。
 */
test("subscribeTracks: 外側 + fill 内側の Ranges 合計が上限を超えるとストリームを開かずに throw する", async () => {
  const { transport, getCreatedCount } = createCountingBidirectionalStreamTransport();
  const session = new SessionImpl(transport, {});
  // 外側 2 Ranges + fill 内側 2 Ranges = 4 > 3
  session.peerMaxFilterRanges = 3;

  let thrown: Error | undefined;
  try {
    await session.subscribeTracks(
      ["live"],
      {},
      {
        rangeFilters: [
          {
            type: "trackProperty",
            setId: 0,
            propertyType: 0x20n,
            ranges: [
              { start: 1n, end: 2n },
              { start: 3n, end: 4n },
            ],
          },
        ],
        fill: {
          rangeFilters: [
            {
              type: "subgroup",
              setId: 0,
              ranges: [
                { start: 0n, end: 1n },
                { start: 2n, end: 3n },
              ],
            },
          ],
        },
      },
    );
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("MAX_FILTER_RANGES"), thrown!.message);
  assert.equal(getCreatedCount(), 0);
});

/**
 * draft-ietf-moq-transport-23 §3.6.1 / §9.1.6:
 * 外側 + fill 内側の合計が上限ちょうどなら送信できる (境界)。上限判定を通過した
 * ことを、ストリームが開かれたことと MAX_FILTER_RANGES 以外の失敗で確認する。
 */
test("subscribeTracks: 外側 + fill 内側の Ranges 合計が上限ちょうどならストリームを開く", async () => {
  const { transport, getCreatedCount } = createCountingBidirectionalStreamTransport();
  const session = new SessionImpl(transport, {});
  // 外側 1 Range + fill 内側 1 Range = 2 (上限ちょうど)
  session.peerMaxFilterRanges = 2;

  let thrown: Error | undefined;
  try {
    await session.subscribeTracks(
      ["live"],
      {},
      {
        rangeFilters: [
          {
            type: "trackProperty",
            setId: 0,
            propertyType: 0x20n,
            ranges: [{ start: 1n, end: 2n }],
          },
        ],
        fill: {
          rangeFilters: [{ type: "subgroup", setId: 0, ranges: [{ start: 0n, end: 1n }] }],
        },
      },
    );
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  // 上限検証を通過してストリームが開かれ、応答が無いため読み取りで失敗する
  assert.equal(getCreatedCount(), 1);
  assert.isDefined(thrown);
  assert.isFalse(thrown!.message.includes("MAX_FILTER_RANGES"), thrown!.message);
});

/**
 * createBidirectionalStream の呼び出し回数を数える transport
 *
 * 送信前の検証で throw する場合にストリームを開かないことを検証する。
 * readable は即座に閉じる。検証をすり抜けてストリームが開かれた場合に、
 * 受信ループが応答を待ち続けず「stream closed before receiving response」で
 * 即座に失敗するようにするためである。
 */
function createCountingBidirectionalStreamTransport(): {
  transport: WebTransport;
  getCreatedCount: () => number;
} {
  let created = 0;
  const transport = {
    createBidirectionalStream: async () => {
      created += 1;
      return {
        readable: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        }),
        writable: new WritableStream<Uint8Array>(),
      };
    },
    createUnidirectionalStream: async () => ({
      readable: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      }),
      writable: new WritableStream<Uint8Array>(),
    }),
    close: () => {},
    closed: new Promise<never>(() => {}),
  } as unknown as WebTransport;
  return { transport, getCreatedCount: () => created };
}

/**
 * draft-ietf-moq-transport-23 §3.4:
 * SUBSCRIBE の送信前に失敗した場合は fill 関連付けと保留中の SUBSCRIBE が残らない
 * ことを検証する。controlWriter の確認は Promise の作成より前の同期部で行うため、
 * fill の関連付けも pending も登録しないまま失敗する (登録後の送信失敗で
 * 関連付けを削除する経路は、送信待ちのテスト群の write 失敗のテストが固定する)。
 */
test("subscribe: 送信前の失敗で fill 関連付けと保留中の SUBSCRIBE が残らない", async () => {
  // createSessionImpl は controlWriter を設定しないため、フレーミングの前に
  // "Control writer not initialized" で失敗する
  const session = createSessionImpl();
  const internals = session as unknown as {
    fillFetchTargets: Map<bigint, unknown>;
    pendingSubscribe: Map<bigint, unknown>;
  };

  let thrown: Error | undefined;
  try {
    await session.subscribe(
      ["live"],
      "video",
      { object: () => {} },
      {
        fill: {
          filter: { startGroup: 10n, startObject: 2n },
        },
      },
    );
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.equal(internals.fillFetchTargets.size, 0);
  assert.equal(internals.pendingSubscribe.size, 0);
});

/**
 * 受信 PUBLISH の後続メッセージループ (runPublishStreamSubLoop) を検証するための
 * SessionImpl の内部メンバー
 *
 * handleIncomingBidirectionalStream は private のため、SessionImpl を
 * `as unknown as` でキャストして駆動する (実 W3C ストリーム注入方式)。
 */
interface IncomingPublishStreamInternals {
  tracksSubscriptions: Map<bigint, TracksSubscriptionEntryView>;
  subscribers: Map<bigint, SubscriberImpl>;
  subscribersByAlias: Map<bigint, SubscriberImpl[]>;
  requestStreams: Map<bigint, unknown>;
  sessionState: SessionState;
  // 保留 Subgroup の解放を検証するテストで参照する
  pendingSubgroupBuffer: PendingSubgroupBuffer;
  handleIncomingBidirectionalStream: (stream: WebTransportBidirectionalStream) => Promise<void>;
}

// 受信 PUBLISH ストリームのテストで使う Request ID。PUBLISH を注入する側と
// subscribers / requestStreams を検証する側で同じ値を共有する
const INCOMING_PUBLISH_REQUEST_ID = 1n;

// createIncomingPublishStream が注入する PUBLISH の Track Alias
const INCOMING_PUBLISH_TRACK_ALIAS = 1n;

// createIncomingPublishStream が注入する PUBLISH の Track Namespace
const INCOMING_PUBLISH_NAMESPACE = ["live"];

/**
 * 受信 PUBLISH を受け付ける状態のセッションを作る
 *
 * SUBSCRIBE_TRACKS 相当の namespace 登録だけ行う。PUBLISH の受信で onPublish から
 * 返した SubscribeCallbacks を使って SubscriberImpl が内部生成される。
 *
 * 返り値の internal は SubscribeCallbacks のコールバック内から後で参照してよい
 * (コールバックの発火は必ず handleIncomingBidirectionalStream の呼び出し以降)。
 */
function setupIncomingPublishStreamSession(
  session: SessionImpl,
  subscribeCallbacks: SubscribeCallbacks,
  onPublishEstablished?: TracksSubscriptionCallbacks["onPublishEstablished"],
  authorizationToken?: AuthorizationToken,
): IncomingPublishStreamInternals {
  const internal = session as unknown as IncomingPublishStreamInternals;
  internal.tracksSubscriptions.set(INCOMING_PUBLISH_REQUEST_ID, {
    callbacks: {
      onPublish: async () => subscribeCallbacks,
      ...(onPublishEstablished === undefined ? {} : { onPublishEstablished }),
    },
    state: "active",
    namespacePrefix: INCOMING_PUBLISH_NAMESPACE,
    ...(authorizationToken === undefined ? {} : { authorizationToken }),
  });
  return internal;
}

/** Stream Count だけで終了可能な Subgroup 限定の購読を作る。 */
function setupIncomingSubgroupPublishStreamSession(
  ...args: Parameters<typeof setupIncomingPublishStreamSession>
): IncomingPublishStreamInternals {
  const internal = setupIncomingPublishStreamSession(...args);
  internal.tracksSubscriptions.get(INCOMING_PUBLISH_REQUEST_ID)!.rangeFilters = [
    { type: "subgroup", setId: 0, ranges: [{ start: 0n, end: MAX_VARINT }] },
  ];
  return internal;
}

/**
 * 受信 PUBLISH の処理完了 (SubscriberImpl の登録) を待つ
 *
 * createIncomingPublishStream の終端を保留したまま PUBLISH を処理させ、
 * 購読が active の間に handleObject でフィルタ適用を検証できるようにする。
 *
 * @param internal - 受信 PUBLISH の内部状態ビュー
 * @param requestId - 待機対象の Request ID (既定は INCOMING_PUBLISH_REQUEST_ID)
 */
async function waitForIncomingPublishSubscriber(
  internal: IncomingPublishStreamInternals,
  requestId: bigint = INCOMING_PUBLISH_REQUEST_ID,
): Promise<SubscriberImpl> {
  // 購読登録は PUBLISH 処理の同一マイクロタスク連鎖で完了する。上限は
  // 実装が壊れて登録されない場合に無限ループしないための安全弁として設ける
  for (let i = 0; i < 10 && internal.subscribers.get(requestId) === undefined; i++) {
    await yieldToMacrotask();
  }
  const subscriber = internal.subscribers.get(requestId);
  if (subscriber === undefined) {
    throw new Error("受信 PUBLISH の SubscriberImpl が登録されていない");
  }
  return subscriber;
}

// 既知偶数 Type (OBJECT_DELIVERY_TIMEOUT 0x02) の Value が varint として
// 完結しない malformed Track Properties。draft-ietf-moq-transport-23 §8.3 の
// MALFORMED_KEY_VALUE 対象である。
const MALFORMED_TRACK_PROPERTIES = new Uint8Array([0x02, 0x80]);

/**
 * payload 末尾に生バイト列を連結する
 *
 * Track Properties はメッセージ payload の末尾を占めるため、正常な
 * エンコード結果への連結で malformed な受信メッセージを再現できる。
 * 空の suffix は payload をそのまま返す。
 */
function appendPayloadSuffix(payload: Uint8Array, suffix: Uint8Array): Uint8Array {
  if (suffix.length === 0) {
    return payload;
  }
  const result = new Uint8Array(payload.length + suffix.length);
  result.set(payload, 0);
  result.set(suffix, payload.length);
  return result;
}

/**
 * TRACK_ENDED の PUBLISH_DONE フレームを作る
 */
function encodeTrackEndedPublishDoneFrame(streamCount = 0n): Uint8Array {
  const controlWriter = new ControlStreamWriter();
  return controlWriter.encode(
    MessageType.PUBLISH_DONE,
    encodePublishDonePayload({
      type: MessageType.PUBLISH_DONE,
      statusCode: BigInt(PublishDoneStatusCode.TRACK_ENDED),
      streamCount,
      reasonPhrase: "",
    }),
  );
}

/**
 * 追加フレームのチャンク配置
 *
 * - "separate": PUBLISH と追加フレームを別チャンクで enqueue する (既定)
 * - "coalesce": PUBLISH と追加フレームを 1 チャンクに連結する
 * - "coalesce-first": 先頭の追加フレームだけを PUBLISH と連結し、残りは
 *   1 フレーム 1 チャンクで送る
 * - "coalesce-half": 先頭の追加フレームの前半までを PUBLISH と連結し、後半を
 *   次のチャンクに分ける (チャンク境界が 2 通目のメッセージの途中に落ちる分割)
 */
type IncomingPublishFrameChunking = "separate" | "coalesce" | "coalesce-first" | "coalesce-half";

/**
 * PUBLISH フレームと追加フレームをチャンク列に組み立てる
 *
 * 連結・分割されたチャンクを再現するために使う。
 *
 * @param publishFrame - PUBLISH をエンコードしたフレーム
 * @param extraFrames - PUBLISH の後に送る追加フレーム
 * @param frameChunking - チャンク配置
 */
function buildIncomingPublishChunks(
  publishFrame: Uint8Array,
  extraFrames: Uint8Array[],
  frameChunking: IncomingPublishFrameChunking,
): Uint8Array[] {
  if (frameChunking === "coalesce") {
    return [concatUint8Arrays([publishFrame, ...extraFrames])];
  }
  if (frameChunking === "coalesce-first") {
    const [firstFrame, ...restFrames] = extraFrames;
    if (firstFrame === undefined) {
      return [publishFrame];
    }
    return [concatUint8Arrays([publishFrame, firstFrame]), ...restFrames];
  }
  if (frameChunking === "coalesce-half") {
    const [firstFrame, ...restFrames] = extraFrames;
    if (firstFrame === undefined) {
      return [publishFrame];
    }
    // 2 通目のメッセージの途中でチャンクが切れる分割を作る
    const splitAt = Math.floor(firstFrame.byteLength / 2);
    return [
      concatUint8Arrays([publishFrame, firstFrame.subarray(0, splitAt)]),
      firstFrame.subarray(splitAt),
      ...restFrames,
    ];
  }
  return [publishFrame, ...extraFrames];
}

/**
 * 受信 PUBLISH メッセージ入りの双方向ストリームを作る
 *
 * readable は highWaterMark を 0 にして pull ごとに 1 チャンクを渡す (消費側の
 * read() まで先行して feed しない)。これにより PUBLISH / 追加フレームが処理されて
 * から終端操作が届くようになり、注入順序が決定論的になる
 * (start() で enqueue 直後に error() を呼ぶとキューが破棄され PUBLISH が処理されない)。
 *
 * @param terminate - チャンクをすべて渡し終えた read() で呼ばれる終端操作。
 *   RESET_STREAM なら source: "stream" を持つ reject、内部例外なら source なし reject、
 *   セッション終了なら source: "session" を持つ reject、FIN なら close
 * @param extraFrames - PUBLISH の後に enqueue する追加フレーム (GOAWAY / PUBLISH_DONE など)
 * @param parameters - PUBLISH の初期パラメータ (PAUSED 等の検証用)
 * @param writable - PUBLISH_OK 書き込み先。失敗を再現する場合は reject する sink を渡す
 * @param trackName - PUBLISH の Track Name (alias 再利用の検証用)
 * @param requestId - PUBLISH の Request ID (受信 ID は使い捨てのため再利用時は別値を使う)
 * @param trackPropertiesSuffix - PUBLISH の payload 末尾に連結する生バイト列
 *   (Track Properties の領域。正常な値を流す場合は encodeProperties の結果を、
 *   malformed を再現する場合は壊れたバイト列を渡す)
 * @param trackNamespace - PUBLISH の Track Namespace (区切り文字の衝突検証用)
 * @param frameChunking - 追加フレームのチャンク配置 (連結・分割の再現用。既定は
 *   1 フレーム 1 チャンク)
 */
function createIncomingPublishStream(
  terminate: (controller: ReadableStreamDefaultController<Uint8Array>) => void,
  extraFrames: Uint8Array[] = [],
  parameters: { type: number; value: Uint8Array }[] = [],
  writable: WritableStream<Uint8Array> = new WritableStream<Uint8Array>({}),
  trackName: string | Uint8Array = "track",
  requestId: bigint = INCOMING_PUBLISH_REQUEST_ID,
  trackPropertiesSuffix: Uint8Array = new Uint8Array(0),
  trackNamespace: string[] = INCOMING_PUBLISH_NAMESPACE,
  frameChunking: IncomingPublishFrameChunking = "separate",
): WebTransportBidirectionalStream {
  const publishPayload = encodePublishPayload({
    type: MessageType.PUBLISH,
    requestId,
    trackNamespace: createTrackNamespace(trackNamespace),
    trackName: typeof trackName === "string" ? new TextEncoder().encode(trackName) : trackName,
    trackAlias: INCOMING_PUBLISH_TRACK_ALIAS,
    parameters,
    trackProperties: [],
  });
  // Track Properties は payload 末尾を占めるため、生バイト列の連結で malformed を再現できる
  const payload = appendPayloadSuffix(publishPayload, trackPropertiesSuffix);
  const controlWriter = new ControlStreamWriter();
  const chunks = buildIncomingPublishChunks(
    controlWriter.encode(MessageType.PUBLISH, payload),
    extraFrames,
    frameChunking,
  );
  const readable = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk === undefined) {
          // 渡すチャンクが無い = 前までの処理が consumer 側で終わった合図
          terminate(controller);
          return;
        }
        controller.enqueue(chunk);
      },
    },
    { highWaterMark: 0 },
  );
  return { readable, writable } as unknown as WebTransportBidirectionalStream;
}

/**
 * 応答方向の終端操作 (FIN の close / RESET の abort) を区別して記録する WritableStream
 *
 * draft-ietf-moq-transport-23 §6.4.2.2 の応答方向の FIN を、RESET と取り違えずに
 * 検証するために使う。
 */
function createRecordingResponderStream(): {
  writable: WritableStream<Uint8Array>;
  closeCount: () => number;
  abortCount: () => number;
} {
  let closeCount = 0;
  let abortCount = 0;
  const writable = new WritableStream<Uint8Array>({
    write() {},
    close() {
      closeCount += 1;
    },
    abort() {
      abortCount += 1;
    },
  });
  return { writable, closeCount: () => closeCount, abortCount: () => abortCount };
}

/**
 * 応答方向の FIN / RESET がストリームへ到達するまで待つ
 *
 * closeRequestStreamWriter は await せずに呼ぶため (Safari 系で close() が解決しない
 * 環境がある)、sink の終端操作は write キューの処理後に観測される。
 */
async function waitForResponderTermination(responder: {
  closeCount: () => number;
  abortCount: () => number;
}): Promise<void> {
  for (
    let attempt = 0;
    attempt < 10 && responder.closeCount() === 0 && responder.abortCount() === 0;
    attempt += 1
  ) {
    await waitForMacrotask();
  }
}

/**
 * draft-ietf-moq-transport-23 §3.1 (Subscriptions) / §9.3 (REQUEST_OK) / §9.8 (PUBLISH):
 * PUBLISH から購読が確立すると onPublishEstablished が 1 回だけ呼ばれ、渡る
 * Subscriber から PUBLISH が運んだ初期値と購読の操作が使えることを検証する。
 *
 * PUBLISH_OK に載せられるのは EXPIRES のみで Track Properties は空が必須であるため、
 * PUBLISH の Track Properties と購読ハンドルをアプリへ渡せる機会はこの通知だけになる。
 */
test("受信 PUBLISH の確立で onPublishEstablished が Subscriber と初期値を渡す", async () => {
  const session = createSessionImpl();
  const established: {
    suffix: string[];
    trackName: string;
    state: "active" | "closed";
    trackProperties: ReadonlyArray<Property>;
    largestLocation: Location | null;
    paused: boolean;
  }[] = [];
  const internal = setupIncomingPublishStreamSession(
    session,
    { object: () => {} },
    (suffix, trackName, subscriber) => {
      established.push({
        suffix,
        trackName,
        state: subscriber.state,
        trackProperties: subscriber.trackProperties,
        largestLocation: subscriber.largestLocation,
        paused: subscriber.paused,
      });
    },
  );
  // PUBLISH の初期値: LARGEST_OBJECT と PAUSED を載せ、Track Properties に
  // DEFAULT_PUBLISHER_PRIORITY (Track scope) を載せる
  const largestObject = encodeLocation({ group: 7n, object: 3n });
  const parameters = [
    { type: MessageParameterType.LARGEST_OBJECT, value: largestObject },
    { type: MessageParameterType.PAUSED, value: new Uint8Array([0x01]) },
  ];
  const trackProperties: Property[] = [
    { id: TrackPropertyId.DEFAULT_PUBLISHER_PRIORITY, value: 200n },
  ];

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      parameters,
      new WritableStream<Uint8Array>({}),
      "track",
      INCOMING_PUBLISH_REQUEST_ID,
      // Track Properties は payload 末尾を占めるため、エンコードした生バイトを
      // suffix として連結する
      encodeProperties(trackProperties),
      ["live", "room"],
    ),
  );

  // 1 通の PUBLISH で 1 回だけ呼ばれる
  assert.equal(established.length, 1);
  const first = established[0];
  assert.isDefined(first);
  // suffix は Track Namespace Prefix (["live"]) を除いた残り
  assert.deepEqual(first?.suffix, ["room"]);
  assert.equal(first?.trackName, "track");
  // PUBLISH_OK を送った後なので購読は active
  assert.equal(first?.state, "active");
  // PUBLISH が運んだ初期値が読める
  assert.deepEqual(first?.trackProperties, trackProperties);
  assert.deepEqual(first?.largestLocation, { group: 7n, object: 3n });
  assert.isTrue(first?.paused);
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §3.1 (Subscriptions) / §9.5 (REQUEST_UPDATE):
 * onPublishEstablished が §3.1 MUST の PUBLISH_OK の write より後に呼ばれることを
 * 検証する。コールバックの時点で PUBLISH_OK が書かれていれば、その中で
 * unsubscribe() (writer の abort) や update() (REQUEST_UPDATE) を呼んでも
 * PUBLISH_OK の送信を妨げない。
 */
test("onPublishEstablished は PUBLISH_OK の write 後に呼ばれる", async () => {
  const session = createSessionImpl();
  const written: Uint8Array[] = [];
  // コールバックが呼ばれた時点で PUBLISH_OK が書かれていたかを記録する。
  // write より前に呼ぶと、§3.1 MUST の PUBLISH_OK を送る前にアプリが
  // unsubscribe() (writer の abort) や update() (REQUEST_UPDATE) を実行できてしまう
  let writtenAtCallback = -1;
  const internal = setupIncomingPublishStreamSession(session, { object: () => {} }, () => {
    writtenAtCallback = written.length;
  });
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      written.push(chunk);
    },
  });

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      [],
      writable,
    ),
  );

  // コールバックの時点で PUBLISH_OK が既に書かれている
  assert.isAtLeast(writtenAtCallback, 1);
  const messages = new ControlStreamReader().feed(concatUint8Arrays(written));
  assert.equal(messages[0]?.type, MessageType.REQUEST_OK);
});

/**
 * draft-ietf-moq-transport-23 §3.1 / §9.5 (REQUEST_UPDATE):
 * onPublishEstablished の中で unsubscribe() を呼んでも、§3.1 MUST の PUBLISH_OK の
 * write が完了していることを検証する。
 *
 * PUBLISH_OK を送る前にハンドルを渡すと、unsubscribe() が writer を abort して
 * PUBLISH_OK を送れなくなる。
 */
test("onPublishEstablished の中で unsubscribe しても PUBLISH_OK の write は完了している", async () => {
  const session = createSessionImpl();
  const written: Uint8Array[] = [];
  let unsubscribeCalled = false;
  const internal = setupIncomingPublishStreamSession(
    session,
    { object: () => {} },
    (_suffix, _trackName, subscriber) => {
      unsubscribeCalled = true;
      void subscriber.unsubscribe();
    },
  );
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      written.push(chunk);
    },
  });

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      [],
      writable,
    ),
  );

  // 解除は呼ばれており、その前に PUBLISH_OK (REQUEST_OK) が書かれている
  assert.isTrue(unsubscribeCalled);
  const messages = new ControlStreamReader().feed(concatUint8Arrays(written));
  assert.isAtLeast(messages.length, 1);
  assert.equal(messages[0]?.type, MessageType.REQUEST_OK);
});

/**
 * onPublishEstablished が throw しても、§3.1 MUST の PUBLISH_OK を送り購読を
 * active のまま残すことを検証する。
 *
 * アプリケーションの例外はプロトコル違反ではないため、購読の確立を止めない。
 */
test("onPublishEstablished が throw しても PUBLISH_OK を送り購読が残る", async () => {
  const session = createSessionImpl();
  const written: Uint8Array[] = [];
  // コールバックが実際に呼ばれ、例外が伝播していないことを記録する
  let establishedCalled = 0;
  const internal = setupIncomingPublishStreamSession(session, { object: () => {} }, () => {
    establishedCalled += 1;
    throw new Error("アプリのコールバックが失敗した");
  });
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      written.push(chunk);
    },
  });

  // ストリームは開いたままにする。close するとサブループが終わり、finally の
  // 後始末で subscribers から削除されて state を観測できない
  const handling = internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(() => {}, [], [], writable),
  );
  // PUBLISH の処理 (PUBLISH_OK の write と確立通知) を待つ
  await waitForIncomingPublishSubscriber(internal);

  // 例外は握り潰され、PUBLISH_OK が送られ、購読は active のまま残る
  const messages = new ControlStreamReader().feed(concatUint8Arrays(written));
  assert.isAtLeast(messages.length, 1);
  assert.equal(messages[0]?.type, MessageType.REQUEST_OK);
  assert.equal(internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID)?.state, "active");
  assert.equal(internal.sessionState, "connected");
  // コールバックは呼ばれており、例外は外へ伝播していない
  assert.equal(establishedCalled, 1);

  // 後始末: 購読を解除してストリームの読み取りループを終わらせる
  await internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID)?.unsubscribe();
  await handling;
});

/**
 * PUBLISH_OK の write を待つ間に購読が closed になったら onPublishEstablished を
 * 呼ばないことを検証する。
 *
 * 購読は write より前に `subscribersByAlias` へ登録されるため、write の待ちの間に
 * malformed track の検出などで閉じられ得る。closed のハンドルをアプリへ渡さない。
 */
test("PUBLISH_OK の write 中に購読が closed になったら onPublishEstablished を呼ばない", async () => {
  const session = createSessionImpl();
  let establishedCalled = false;
  const internal = setupIncomingPublishStreamSession(session, { object: () => {} }, () => {
    establishedCalled = true;
  });
  // write の sink の中で購読を閉じる。write の解決後、確立通知の直前に closed になる
  const writable = new WritableStream<Uint8Array>({
    write() {
      internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID)?.markClosed();
    },
  });

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      [],
      writable,
    ),
  );

  assert.isFalse(establishedCalled);
});

/**
 * draft-ietf-moq-transport-23 §6.6 (Termination):
 * PUBLISH_OK の write を待つ間にセッションが終了したら onPublishEstablished を
 * 呼ばないことを検証する。
 *
 * 本番では状態だけが閉じる経路は無く、この直接代入は防御の固定である。
 * それでも、セッション終了後に active なハンドルをアプリへ渡さないため、
 * 購読と Session の両方の状態を見る。
 */
test("PUBLISH_OK の write 中にセッションが終了したら onPublishEstablished を呼ばない", async () => {
  const session = createSessionImpl();
  let establishedCalled = false;
  const internal = setupIncomingPublishStreamSession(session, { object: () => {} }, () => {
    establishedCalled = true;
  });
  // write の sink の中でセッションだけを終了させる (購読は閉じない)
  const writable = new WritableStream<Uint8Array>({
    write() {
      internal.sessionState = "closed";
    },
  });

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      [],
      writable,
    ),
  );

  assert.isFalse(establishedCalled);
});

/**
 * PUBLISH_OK の write が失敗したときは onPublishEstablished を呼ばないことを検証する。
 *
 * 購読が確立していない (送信できていない) ハンドルをアプリへ渡さない。
 */
test("PUBLISH_OK の write が失敗したら onPublishEstablished を呼ばない", async () => {
  const session = createSessionImpl();
  let establishedCalled = false;
  const internal = setupIncomingPublishStreamSession(session, { object: () => {} }, () => {
    establishedCalled = true;
  });
  // write が必ず失敗するストリーム (ピアの RESET_STREAM 相当)
  const writable = new WritableStream<Uint8Array>({
    write() {
      throw new Error("ストリームがリセットされた");
    },
  });

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      [],
      writable,
    ),
  );

  assert.isFalse(establishedCalled);
});

/**
 * draft-ietf-moq-transport-23 §9.5 (REQUEST_UPDATE):
 * onPublishEstablished の中で update() を呼ぶと、REQUEST_UPDATE が PUBLISH_OK の
 * 後ろに並ぶことを検証する。write より前にハンドルを渡していると、REQUEST_UPDATE が
 * PUBLISH_OK の前に届き、§9.5 の 2 ケース外として UNEXPECTED_MESSAGE でセッションを
 * 閉じる余地が残る。
 */
test("onPublishEstablished の中で update しても PUBLISH_OK が先に送られる", async () => {
  const session = createSessionImpl();
  const written: Uint8Array[] = [];
  // bidiSendRequestUpdate は制御ストリームの writer から REQUEST_UPDATE を
  // エンコードするため、テストでも用意する
  (session as unknown as { controlWriter: ControlStreamWriter }).controlWriter =
    new ControlStreamWriter();
  // update() の完了をテスト本体で待つため、返った Promise を保持する
  const updates: Promise<void>[] = [];
  const internal = setupIncomingPublishStreamSession(
    session,
    { object: () => {} },
    (_suffix, _trackName, subscriber) => {
      updates.push(subscriber.update({ paused: true }));
    },
  );
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      written.push(chunk);
    },
  });

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      [],
      writable,
    ),
  );
  // REQUEST_OK が返らないため update() の Promise は解決しない。write が
  // ストリームへ到達するまでマクロタスクを進める
  for (let i = 0; i < 5 && written.length < 2; i++) {
    await waitForMacrotask();
  }

  assert.equal(updates.length, 1);
  // 1 通目が PUBLISH_OK、2 通目が REQUEST_UPDATE になる (ストリームの順序)
  const messages = new ControlStreamReader().feed(concatUint8Arrays(written));
  assert.isAtLeast(messages.length, 2);
  assert.equal(messages[0]?.type, MessageType.REQUEST_OK);
  assert.equal(messages[1]?.type, MessageType.REQUEST_UPDATE);
});

/**
 * draft-ietf-moq-msf-02 §11.5.3:
 * track に関連するトークンは、その Track に関係する AUTHORIZATION TOKEN を受け付ける
 * すべての制御メッセージに MUST 付与する。PUBLISH から確立した購読も同じであり、
 * 確立を通知した subscribeTracks のトークンが REQUEST_UPDATE に載ることを検証する。
 *
 * トークンを引き継がないと、キーフレーム要求 (`update`) がトークン無しで送られ、
 * publisher に UNAUTHORIZED で拒否され得る。
 */
test("onPublishEstablished から update すると subscribeTracks のトークンが載る", async () => {
  const session = createSessionImpl();
  const written: Uint8Array[] = [];
  (session as unknown as { controlWriter: ControlStreamWriter }).controlWriter =
    new ControlStreamWriter();
  // REGISTER は初回要求で送信済みのため、購読には USE_ALIAS の形で保持されている
  // (USE_ALIAS は Alias だけを運び、tokenType / tokenValue を持たない)
  const authorizationToken: AuthorizationToken = {
    aliasType: AuthorizationTokenAliasType.USE_ALIAS,
    tokenAlias: 5n,
  };
  // この Alias の登録は既に応答済みで、REQUEST_UPDATE から参照できる。
  session.peerMaxAuthTokenCacheSize = 18n;
  session.pendingAuthTokenRequests.rememberSetup({
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: 5n,
    tokenType: 1n,
    tokenValue: Uint8Array.of(1, 2),
  });
  const internal = setupIncomingPublishStreamSession(
    session,
    { object: () => {} },
    (_suffix, _trackName, subscriber) => {
      subscriber.update({ paused: true }).catch(() => {});
    },
    authorizationToken,
  );
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      written.push(chunk);
    },
  });

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      [],
      writable,
    ),
  );
  for (let i = 0; i < 5 && written.length < 2; i++) {
    await waitForMacrotask();
  }

  // 2 通目が REQUEST_UPDATE で、AUTHORIZATION_TOKEN を載せている
  const messages = new ControlStreamReader().feed(concatUint8Arrays(written));
  assert.isAtLeast(messages.length, 2);
  const requestUpdate = messages[1];
  assert.equal(requestUpdate?.type, MessageType.REQUEST_UPDATE);
  const decoded = decodeRequestUpdatePayload(requestUpdate?.payload ?? new Uint8Array(0));
  const tokenParameter = decoded.parameters.find(
    (param) => param.type === MessageParameterType.AUTHORIZATION_TOKEN,
  );
  if (tokenParameter === undefined) {
    throw new Error("REQUEST_UPDATE に AUTHORIZATION_TOKEN が含まれていない");
  }
  // USE_ALIAS は Alias だけを運ぶ (tokenType / tokenValue を持たない)
  assert.deepEqual(decodeAuthorizationToken(tokenParameter.value), {
    aliasType: AuthorizationTokenAliasType.USE_ALIAS,
    tokenAlias: 5n,
  });
  // ピアは REQUEST_UPDATE に応答していないので、別ストリームでの DELETE は止まる。
  assert.throws(
    () =>
      session.reserveAuthorizationTokenForSend(
        { aliasType: AuthorizationTokenAliasType.DELETE, tokenAlias: 5n },
        20n,
      ),
    /awaiting a USE_ALIAS response/,
  );
});

/**
 * draft-ietf-moq-transport-23 §3.1.3 (Unknown Track Alias) / §3.1.3.1:
 * "Objects can arrive after a subscription has been cancelled. Subscribers SHOULD
 *  retain sufficient state to quickly discard these unwanted Objects, rather than
 *  treating them as belonging to an unknown Track Alias."
 *
 * PUBLISH_OK の write に失敗した場合、その購読の保留 Subgroup は notifyAlias が
 * 呼ばれないまま残る。後から同じ alias を再利用した別 Track の PUBLISH が確立すると、
 * その notifyAlias でこのエントリが合流し、旧 Track の Object を新しい購読へ
 * 配送してしまう。cleanup でエントリを破棄することを検証する。
 */
test("PUBLISH_OK 失敗で保留 Subgroup が残らず、同一 alias の別 Track に合流しない", async () => {
  const session = createSessionImpl();
  // 旧 Track の Object が新しい購読へ配送されないことを数える
  const delivered: MoqtObject[] = [];
  const internal = setupIncomingPublishStreamSession(session, {
    object: (object) => {
      delivered.push(object);
    },
  });
  const dataInternal = session as unknown as {
    handleIncomingStream(stream: ReadableStream<Uint8Array>): Promise<void>;
  };
  const pendingInternal = internal.pendingSubgroupBuffer as unknown as {
    entriesByAlias: Map<bigint, Set<{ resolvedReason: string | null }>>;
  };

  // PUBLISH より前に、同じ Track Alias の Subgroup ストリームを保留させる
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const dataStream = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
    },
  });
  const dataPromise = dataInternal.handleIncomingStream(dataStream);
  const parts = buildSubgroupStreamPartsForAlias(INCOMING_PUBLISH_TRACK_ALIAS, 10);
  // ヘッダーだけを流す。購読が無いため保留エントリに溜まる
  controller.enqueue(parts.headerBytes);
  for (let i = 0; i < 5 && !pendingInternal.entriesByAlias.has(INCOMING_PUBLISH_TRACK_ALIAS); i++) {
    await waitForMacrotask();
  }
  const pendingEntry = pendingInternal.entriesByAlias
    .get(INCOMING_PUBLISH_TRACK_ALIAS)
    ?.values()
    .next().value;
  assert.isDefined(pendingEntry);
  // まだ購読が無いため未通知 (resolvedReason は初期値の null)
  assert.isNull(pendingEntry?.resolvedReason);

  // PUBLISH_OK の write を失敗させる
  const failingWritable = createFailingWritable(
    Object.assign(new Error("write に失敗した"), { source: "stream" }),
  );
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (streamController) => {
        streamController.close();
      },
      [],
      [],
      failingWritable,
    ),
  );

  // 購読が無くなった時点で保留エントリを破棄する。残留すると同じ Alias を再利用した
  // 別 Track の PUBLISH に旧 Track の Object が合流してしまう。
  assert.equal(pendingEntry?.resolvedReason, "alias-retired");
  // 保留ストリームは abandon されて cancel され、handleIncomingStream が解決する
  await dataPromise;
  assert.isFalse(pendingInternal.entriesByAlias.has(INCOMING_PUBLISH_TRACK_ALIAS));
  // 確立しなかった購読に Object は配送されない
  assert.equal(delivered.length, 0);
  // 同じ alias を再利用した別 Track の PUBLISH が確立しても、旧 Track の Object は
  // 合流しない (保留エントリが破棄済みのため)
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (streamController) => {
        streamController.close();
      },
      [],
      [],
      new WritableStream<Uint8Array>({}),
      "other",
      3n,
    ),
  );
  assert.equal(delivered.length, 0);
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §6.4.2.3:
 * 受信 PUBLISH から生成された subscriber に対してピアが RESET_STREAM でストリームを
 * エラー終了させた場合、error コールバックが呼ばれ state が closed になることを検証する。
 * bidiReadRequestStreamMessages の subscribe ロールと同じ扱いに揃える対応であり、
 * プロトコル違反ではないためセッションは閉じない。
 */
test("受信 PUBLISH ストリーム上のピア RESET_STREAM で error 通知され state が closed になる", async () => {
  const session = createSessionImpl();
  let notifiedError: Error | undefined;
  let notifyCount = 0;
  let subscriber: SubscriberImpl | undefined;
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: (error: Error) => {
      notifyCount += 1;
      notifiedError = error;
      // error コールバックは requestStreams / subscribers の削除より前に呼ばれるため、
      // ここで引き取った SubscriberImpl の state を await 後 (markClosed 済み) に検証できる
      subscriber = internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID);
    },
  });

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream((controller) => {
      // ピアの RESET_STREAM 相当 (source: "stream" の reject) を再現する
      controller.error(Object.assign(new Error("stream reset by peer"), { source: "stream" }));
    }),
  );

  // 通知は subscribe ロール側と同一の固定文言が 1 回だけ (raw 通知との二重通知ではない)
  assert.equal(notifyCount, 1);
  assert.isDefined(notifiedError);
  assert.equal(notifiedError!.message, RESET_REQUEST_STREAM_MESSAGE);
  assert.isDefined(subscriber);
  assert.equal(subscriber!.state, "closed");
  // プロトコル違反ではないためセッションは閉じない
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §6.4.2.2 / §9.9:
 * "An endpoint SHOULD send a FIN promptly after a message when it has nothing
 *  further to send on that direction and will not need to respond to a future
 *  REQUEST_UPDATE."
 * PUBLISH_DONE は publisher が方向を閉じる前の最終メッセージであるため、受信 PUBLISH の
 * 応答方向を FIN で閉じる (RESET ではない)。
 */
test("受信 PUBLISH ストリームで PUBLISH_DONE を受信すると応答方向を FIN で閉じる", async () => {
  const session = createSessionImpl();
  let endCalled = false;
  const internal = setupIncomingSubgroupPublishStreamSession(session, {
    object: () => {},
    end: () => {
      endCalled = true;
    },
  });
  const responder = createRecordingResponderStream();

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [encodeTrackEndedPublishDoneFrame()],
      [],
      responder.writable,
    ),
  );
  await waitForResponderTermination(responder);

  assert.isTrue(endCalled);
  assert.equal(responder.closeCount(), 1);
  assert.equal(responder.abortCount(), 0);
  assert.equal(internal.sessionState, "connected");
});

test("受信 PUBLISH: PUBLISH_DONE と制御 FIN の後も後着の Subgroup を配信する", async () => {
  const session = createSessionImpl();
  const events: string[] = [];
  const internal = setupIncomingSubgroupPublishStreamSession(session, {
    object: () => events.push("Object"),
    end: () => events.push("終了"),
    error: () => events.push("エラー"),
  });
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => controller.close(),
      [encodeTrackEndedPublishDoneFrame(1n)],
    ),
  );
  assert.isFalse(internal.requestStreams.has(INCOMING_PUBLISH_REQUEST_ID));
  assert.isTrue(internal.subscribers.has(INCOMING_PUBLISH_REQUEST_ID));

  // 受信 PUBLISH の制御側の後始末が終わってから、Subgroup ヘッダーと Object を渡す。
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        concatUint8Arrays([
          encodeSubgroupHeader({
            type: SubgroupHeaderType.BASE,
            trackAlias: INCOMING_PUBLISH_TRACK_ALIAS,
            groupId: 0n,
            publisherPriority: 128,
            firstObject: false,
          }),
          encodeObjectFields(0n, 1n, SubgroupHeaderType.BASE),
          new Uint8Array([3]),
        ]),
      );
      controller.close();
    },
  });
  await dataStreamHandleIncomingStream(session as unknown as DataStreamSessionInternal, stream);
  assert.deepEqual(events, ["Object", "終了"]);
  assert.isFalse(internal.subscribers.has(INCOMING_PUBLISH_REQUEST_ID));
  assert.isFalse(internal.subscribersByAlias.has(INCOMING_PUBLISH_TRACK_ALIAS));
});

/**
 * draft-ietf-moq-transport-23 §6.4.2.2:
 * PUBLISH_DONE の処理中にアプリの end コールバックが throw しても、応答方向を開いたまま
 * 残さない (購読は closed になるがセッションは開いたままのため、FIN を送らないと peer が
 * request の完了を判定できない)。GOAWAY 分岐と同じく、アプリのコールバック例外を理由に
 * 後始末を止めない。
 */
test("受信 PUBLISH ストリームで end コールバックが throw しても応答方向を FIN で閉じる", async () => {
  const session = createSessionImpl();
  const internal = setupIncomingSubgroupPublishStreamSession(session, {
    object: () => {},
    end: () => {
      throw new Error("end コールバックが失敗した");
    },
  });
  const responder = createRecordingResponderStream();

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [encodeTrackEndedPublishDoneFrame()],
      [],
      responder.writable,
    ),
  );
  await waitForResponderTermination(responder);

  assert.equal(responder.closeCount(), 1);
  assert.equal(responder.abortCount(), 0);
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §6.4.2.2:
 * close() が解決しない環境 (Safari 系の WebTransport) でも、応答方向の FIN は発行され、
 * 受信 PUBLISH の処理は FIN の完了を待たずに終わる (closeRequestStreamWriter を await
 * しない理由)。
 */
test("受信 PUBLISH ストリームで PUBLISH_DONE を受信すると FIN の完了を待たずに処理を終える", async () => {
  const session = createSessionImpl();
  let endCalled = false;
  const internal = setupIncomingSubgroupPublishStreamSession(session, {
    object: () => {},
    end: () => {
      endCalled = true;
    },
  });
  let closeCount = 0;
  const writable = new WritableStream<Uint8Array>({
    write() {},
    close() {
      closeCount += 1;
      // Safari 系で close() が解決しない状態を再現する
      return new Promise<void>(() => {});
    },
  });

  // FIN の完了を待っていたら、この await は解決しない (テストがタイムアウトする)
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [encodeTrackEndedPublishDoneFrame()],
      [],
      writable,
    ),
  );

  assert.isTrue(endCalled);
  assert.equal(closeCount, 1);
  assert.equal(internal.sessionState, "connected");
});

/**
 * PUBLISH_DONE が来ずにピアが FIN で方向を閉じた場合も、将来の REQUEST_UPDATE が
 * 到着し得ないため応答方向を FIN で閉じる (購読は失敗として通知する)。
 */
test("受信 PUBLISH ストリームでピア FIN を受信すると応答方向を FIN で閉じる", async () => {
  const session = createSessionImpl();
  const errors: Error[] = [];
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: (error: Error) => {
      errors.push(error);
    },
  });
  const responder = createRecordingResponderStream();

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      [],
      responder.writable,
    ),
  );
  await waitForResponderTermination(responder);

  // PUBLISH_DONE 無しの FIN は失敗として通知するが、応答方向は FIN で閉じる
  assert.equal(errors.length, 1);
  assert.equal(errors[0]!.message, FIN_WITHOUT_PUBLISH_DONE_MESSAGE);
  assert.equal(responder.closeCount(), 1);
  assert.equal(responder.abortCount(), 0);
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §6.4.2.2:
 * セッション終了 (source: "session") で購読と応答方向の後始末が走る経路では、
 * 応答方向へ FIN を送らない。
 */
test("受信 PUBLISH ストリームでセッション終了のときは応答方向を FIN で閉じない", async () => {
  const session = createSessionImpl();
  const internal = setupIncomingPublishStreamSession(session, { object: () => {} });
  const responder = createRecordingResponderStream();

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        // WebTransport セッション終了相当 (source: "session" の reject) を再現する
        controller.error(Object.assign(new Error("session is closed"), { source: "session" }));
      },
      [],
      [],
      responder.writable,
    ),
  );
  await waitForResponderTermination(responder);

  // この経路 (ピア起点の読み取り失敗) では応答方向へ FIN も RESET も送らない
  // (自前の session.close() はセッション解体で writer を abort するため RESET になる)
  assert.equal(responder.closeCount(), 0);
  assert.equal(responder.abortCount(), 0);
});

/**
 * draft-ietf-moq-transport-23 §6.6 (Termination) は終了の手段を定めるのみで、
 * 保留中の待ちの settle はライブラリの方針である。受信ループがセッション終了を
 * 先に検出した場合も、transport.closed を待たずに保留中のリクエストを
 * 読み取りエラーで reject し、request 系オブジェクトを閉じる。
 * 後から transport.closed が settle しても理由は変わらず、二重に reject しない。
 */
test("受信ループがセッション終了を検出したら保留中のリクエストを読み取りエラーで 1 回だけ reject する", async () => {
  const testTransport = createTestWebTransport();
  const errors: Error[] = [];
  const closes: unknown[] = [];
  const session = new SessionImpl(testTransport.transport, {
    error: (error) => {
      errors.push(error);
    },
    close: (info) => {
      closes.push(info);
    },
  });

  // 保留中の全系統を、reject の呼び出し回数を数える関数で登録する。実エントリは
  // 確立用の resolve なども持つが、セッション終了時の reject だけを検証するため
  // reject だけを持つビューとして登録する
  const rejected = new Map<string, Error[]>();
  const recordReject = (name: string): ((error: Error) => void) => {
    return (error) => {
      const entries = rejected.get(name) ?? [];
      entries.push(error);
      rejected.set(name, entries);
    };
  };
  const setPending = (map: Map<bigint, unknown>, requestId: bigint, name: string): void => {
    (map as unknown as Map<bigint, { reject: (error: Error) => void }>).set(requestId, {
      reject: recordReject(name),
    });
  };
  setPending(session.pendingPublish as unknown as Map<bigint, unknown>, 1n, "publish");
  setPending(session.pendingSubscribe as unknown as Map<bigint, unknown>, 2n, "subscribe");
  setPending(session.pendingFetch as unknown as Map<bigint, unknown>, 3n, "fetch");
  setPending(session.pendingRequestUpdate as unknown as Map<bigint, unknown>, 4n, "requestUpdate");
  setPending(session.pendingTrackStatus as unknown as Map<bigint, unknown>, 5n, "trackStatus");
  setPending(
    session.pendingNamespacePublication as unknown as Map<bigint, unknown>,
    6n,
    "namespacePublication",
  );
  setPending(
    session.pendingNamespaceSubscription as unknown as Map<bigint, unknown>,
    7n,
    "namespaceSubscription",
  );
  setPending(
    session.pendingTracksSubscription as unknown as Map<bigint, unknown>,
    8n,
    "tracksSubscription",
  );
  // 登録済みで未確立の publication / 購読は reject だけを保持する
  (session.namespacePublications as unknown as Map<bigint, unknown>).set(9n, {
    reject: recordReject("publication"),
    state: "pending",
  });
  (session.namespaceSubscriptions as unknown as Map<bigint, unknown>).set(10n, {
    reject: recordReject("subscription"),
    state: "active",
  });
  (session.tracksSubscriptions as unknown as Map<bigint, unknown>).set(11n, {
    reject: recordReject("tracks"),
    state: "active",
  });
  // 確立済みのオブジェクトは markClosed で閉じる
  let closedObjects = 0;
  const markClosedMap = (map: Map<bigint, unknown>, requestId: bigint): void => {
    (map as unknown as Map<bigint, { markClosed(): void }>).set(requestId, {
      markClosed: () => {
        closedObjects += 1;
      },
    });
  };
  markClosedMap(session.publishers as unknown as Map<bigint, unknown>, 12n);
  markClosedMap(session.subscribers as unknown as Map<bigint, unknown>, 13n);
  markClosedMap(session.fetchers as unknown as Map<bigint, unknown>, 14n);

  // 受信双方向ストリームの読み取りエラーとして、セッション終了起源のエラーを流す
  const readError = Object.assign(new Error("session is closed"), { source: "session" });
  const erroringStream = {
    readable: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(readError);
      },
    }),
    writable: new WritableStream<Uint8Array>({}),
  } as unknown as WebTransportBidirectionalStream;
  await (
    session as unknown as {
      handleIncomingBidirectionalStream(stream: WebTransportBidirectionalStream): Promise<void>;
    }
  ).handleIncomingBidirectionalStream(erroringStream);

  // 受信ループの検出だけで、状態と保留中の待ちが終了する
  assert.equal(session.state, "closed");
  assert.equal(closedObjects, 3);
  for (const name of [
    "publish",
    "subscribe",
    "fetch",
    "requestUpdate",
    "trackStatus",
    "namespacePublication",
    "namespaceSubscription",
    "tracksSubscription",
    "publication",
    "subscription",
    "tracks",
  ]) {
    const entries = rejected.get(name) ?? [];
    assert.equal(entries.length, 1, `${name} は 1 回だけ reject される`);
    assert.strictEqual(entries[0], readError, `${name} は読み取りエラーで reject される`);
  }
  // この時点では close 通知も error 通知も呼ばれない (transport.closed はまだ settle していない)
  assert.equal(errors.length, 0);
  assert.equal(closes.length, 0);

  // 後から transport.closed が解決しても、理由が変わらず二重に reject されない
  testTransport.resolveClosed({ closeCode: 0, reason: "" });
  await waitForMacrotask();
  for (const entries of rejected.values()) {
    assert.equal(entries.length, 1);
  }
  assert.equal(closes.length, 1);
});

/**
 * draft-ietf-moq-transport-23 §6.6 (Termination) は終了の手段を定めるのみで、
 * 保留中の待ちの settle はライブラリの方針である。transport.closed が reject で
 * settle する failed の終了でも、受信ループが先に検出した読み取りエラーが
 * 理由として残り、二重に reject しない。
 */
test("受信ループがセッション終了を検出した後に transport.closed が reject しても理由を変えない", async () => {
  const testTransport = createTestWebTransport();
  const closes: unknown[] = [];
  const session = new SessionImpl(testTransport.transport, {
    close: (info) => {
      closes.push(info);
    },
  });
  const rejected: Error[] = [];
  const pendingSubscribes = session.pendingSubscribe as unknown as Map<
    bigint,
    { reject: (error: Error) => void }
  >;
  pendingSubscribes.set(1n, {
    reject: (error) => {
      rejected.push(error);
    },
  });
  let closedObjects = 0;
  const subscribers = session.subscribers as unknown as Map<bigint, { markClosed(): void }>;
  subscribers.set(2n, {
    markClosed: () => {
      closedObjects += 1;
    },
  });

  const readError = Object.assign(new Error("session is closed"), { source: "session" });
  const erroringStream = {
    readable: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(readError);
      },
    }),
    writable: new WritableStream<Uint8Array>({}),
  } as unknown as WebTransportBidirectionalStream;
  await (
    session as unknown as {
      handleIncomingBidirectionalStream(stream: WebTransportBidirectionalStream): Promise<void>;
    }
  ).handleIncomingBidirectionalStream(erroringStream);

  assert.equal(session.state, "closed");
  assert.equal(closedObjects, 1);
  assert.equal(rejected.length, 1);
  assert.strictEqual(rejected[0], readError);

  // 後から transport.closed が別のエラーで reject しても、先の読み取りエラーが残る
  testTransport.rejectClosed(new Error("connection failed"));
  await waitForMacrotask();
  assert.equal(rejected.length, 1);
  assert.strictEqual(rejected[0], readError);
  assert.equal(closes.length, 1);
});

/**
 * draft-ietf-moq-transport-23 §6.6 (Termination) は終了の手段を定めるのみで、
 * 保留中の待ちの settle はライブラリの方針である。transport.closed が reject で
 * 先に settle した場合も、保留中のリクエストをその reject のエラーで 1 回だけ
 * reject し、callbacks.error は呼ばない。
 */
test("transport.closed が reject したら保留中のリクエストをそのエラーで 1 回だけ reject する", async () => {
  const testTransport = createTestWebTransport();
  const errors: Error[] = [];
  const closes: unknown[] = [];
  const session = new SessionImpl(testTransport.transport, {
    error: (error) => {
      errors.push(error);
    },
    close: (info) => {
      closes.push(info);
    },
  });
  const rejected: Error[] = [];
  const pendingFetches = session.pendingFetch as unknown as Map<
    bigint,
    { reject: (error: Error) => void }
  >;
  pendingFetches.set(1n, {
    reject: (error) => {
      rejected.push(error);
    },
  });

  const closeError = new Error("connection failed");
  testTransport.rejectClosed(closeError);
  await waitForMacrotask();

  assert.equal(session.state, "closed");
  assert.equal(rejected.length, 1);
  assert.strictEqual(rejected[0], closeError);
  assert.equal(errors.length, 0);
  assert.equal(closes.length, 1);
});

/**
 * draft-ietf-moq-transport-23 §9 (Message Length) / §6.4.2.2:
 * Length が揃った後のメッセージ構造の破損は MALFORMED_MESSAGE でセッションを閉じる。
 * セッション終了の経路は応答方向を abort するため、FIN は送らない。
 */
test("受信 PUBLISH ストリームで PUBLISH_DONE が不正なときは応答方向を FIN で閉じない", async () => {
  let closedError: Error | undefined;
  const session = createSessionImpl({
    error: (error: Error) => {
      closedError = error;
    },
  });
  const internal = setupIncomingPublishStreamSession(session, { object: () => {} });
  const responder = createRecordingResponderStream();
  // payload が 1 バイトしかない PUBLISH_DONE (status の後ろの Stream Count が無い)
  const truncated = new ControlStreamWriter().encode(
    MessageType.PUBLISH_DONE,
    new Uint8Array([0x00]),
  );

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [truncated],
      [],
      responder.writable,
    ),
  );
  await waitForResponderTermination(responder);

  assert.instanceOf(closedError, SessionError);
  assert.equal(closedError.code, SessionErrorCode.MALFORMED_MESSAGE);
  assert.equal(responder.closeCount(), 0);
  assert.equal(internal.sessionState, "closed");
});

/**
 * draft-ietf-moq-transport-23 §6.4.2.2:
 * ピア FIN の分岐でアプリの error コールバックが throw しても、応答方向は FIN で
 * 閉じられる (close は sink ごとに 1 回である。通知より先に FIN を呼ぶこの経路と、
 * 通知の例外を受ける catch 節の FIN のどちらで閉じても同じ結果になる)。
 */
test("受信 PUBLISH ストリームで error コールバックが throw しても応答方向を FIN で閉じる", async () => {
  const session = createSessionImpl();
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: () => {
      throw new Error("error コールバックが失敗した");
    },
  });
  const responder = createRecordingResponderStream();

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      [],
      responder.writable,
    ),
  );
  await waitForResponderTermination(responder);

  assert.equal(responder.closeCount(), 1);
  assert.equal(responder.abortCount(), 0);
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §6.4.2.3 は RESET_STREAM を受けた側の残りの方向を
 * 定めていない。§6.4.2.2 の FIN の条件 (送るものが無く将来の REQUEST_UPDATE に応答する
 * 必要も無い) は満たすが、ピアが RESET で購読を打ち切った後に自方向だけを FIN で閉じる
 * 実装上の意味が無いため、応答方向は開いたまま残す (後始末は releaseLock のみ)。
 */
test("受信 PUBLISH ストリームでピア RESET_STREAM のときは応答方向を閉じない", async () => {
  const session = createSessionImpl();
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: () => {},
  });
  const responder = createRecordingResponderStream();

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        // ピアの RESET_STREAM 相当 (source: "stream" の reject) を再現する
        controller.error(Object.assign(new Error("stream reset by peer"), { source: "stream" }));
      },
      [],
      [],
      responder.writable,
    ),
  );
  await waitForResponderTermination(responder);

  assert.equal(responder.closeCount(), 0);
  assert.equal(responder.abortCount(), 0);
  assert.equal(internal.sessionState, "connected");
});

// ============================================================================
// 既知 Type の serialization 不一致 (MALFORMED_KEY_VALUE) で閉じる
// draft-ietf-moq-transport-23 §8.3 (Key-Value-Pair Structure)
// ============================================================================

/**
 * draft-ietf-moq-transport-23 §8.3:
 * "If a receiver understands a Type, and the following Value or Length/Value
 *  does not match the serialization defined by that Type, the receiver MUST
 *  close the session with MALFORMED_KEY_VALUE."
 * 既知 Type の Value が serialization に一致しない Track Properties を含む
 * 受信 PUBLISH はセッションを閉じる (handleIncomingBidirectionalStream の
 * decodePublishPayload catch 経由)。
 */
test("受信 PUBLISH の malformed Track Properties で MALFORMED_KEY_VALUE で閉じる", async () => {
  let closedError: Error | undefined;
  const session = createSessionImpl({
    error: (error: Error) => {
      closedError = error;
    },
  });
  const internal = setupIncomingPublishStreamSession(session, { object: () => {} });

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      [],
      new WritableStream<Uint8Array>({}),
      "track",
      INCOMING_PUBLISH_REQUEST_ID,
      MALFORMED_TRACK_PROPERTIES,
    ),
  );

  // 具体エラー (MALFORMED_KEY_VALUE) でセッションが閉じる
  assert.isDefined(closedError);
  assert.instanceOf(closedError, SessionError);
  assert.equal((closedError as SessionError).code, SessionErrorCode.MALFORMED_KEY_VALUE);
  assert.equal(internal.sessionState, "closed");
});

/**
 * draft-ietf-moq-transport-23 §8.3 / §9.3:
 * 受信 PUBLISH ストリーム上で malformed な Track Properties を含む
 * REQUEST_UPDATE_OK を受信したら MALFORMED_KEY_VALUE でセッションを
 * 閉じる (runPublishStreamSubLoop の catch 経由)。
 */
test("受信 PUBLISH ストリーム上の malformed な REQUEST_UPDATE_OK で MALFORMED_KEY_VALUE で閉じる", async () => {
  let closedError: Error | undefined;
  const session = createSessionImpl({
    error: (error: Error) => {
      closedError = error;
    },
  });
  const internal = setupIncomingPublishStreamSession(session, { object: () => {} });

  const requestOkPayload = appendPayloadSuffix(
    encodeRequestOkPayload({
      type: MessageType.REQUEST_OK,
      parameters: [],
      trackProperties: [],
    }),
    MALFORMED_TRACK_PROPERTIES,
  );
  const requestOkFrame = new ControlStreamWriter().encode(MessageType.REQUEST_OK, requestOkPayload);

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [requestOkFrame],
    ),
  );

  assert.isDefined(closedError);
  assert.instanceOf(closedError, SessionError);
  assert.equal((closedError as SessionError).code, SessionErrorCode.MALFORMED_KEY_VALUE);
  assert.equal(internal.sessionState, "closed");
});

// ============================================================================
// 受信 PUBLISH の PUBLISH_OK 書き込み失敗時の掃除
// ============================================================================

/**
 * PUBLISH_OK 書き込みを失敗させる sink を作る。
 *
 * 失敗値の source 分類は src/session/errors.ts の既存判定に従う。
 */
function createFailingWritable(reason: unknown): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    write() {
      throw reason;
    },
  });
}

/**
 * draft-ietf-moq-transport-23 §6.4.2.3:
 * PUBLISH_OK の書き込みがピア起因 (source: "stream") で失敗した場合、
 * subscriber に error 通知が入り state が closed になることを検証する。
 * (§5.1 MUST の PUBLISH_OK を送れていないため subscription を残さない)
 * 3 マップのエントリが残らずロックが解放されることも併せて検証する。
 * handleIncomingBidirectionalStream は reject しない (unhandled rejection なし)。
 */
test("受信 PUBLISH の PUBLISH_OK 書き込み失敗 (stream) で通知され掃除される", async () => {
  const session = createSessionImpl();
  let notifiedError: Error | undefined;
  let notifyCount = 0;
  let subscriber: SubscriberImpl | undefined;
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: (error: Error) => {
      notifyCount += 1;
      notifiedError = error;
      subscriber = internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID);
    },
  });
  const writable = createFailingWritable(
    Object.assign(new Error("write に失敗した"), { source: "stream" }),
  );

  // reject せず解決すること
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      [],
      writable,
    ),
  );

  assert.equal(notifyCount, 1);
  assert.isDefined(notifiedError);
  // ピア起因の失敗は subloop 内の RESET 経路と同じ正規化文言で通知される
  assert.equal(notifiedError!.message, RESET_REQUEST_STREAM_MESSAGE);
  assert.isDefined(subscriber);
  assert.equal(subscriber!.state, "closed");
  // 後始末: 3 マップにエントリが残らない
  assert.equal(internal.subscribers.size, 0);
  assert.equal(
    (internal as unknown as { requestStreams: Map<bigint, unknown> }).requestStreams.size,
    0,
  );
  assert.equal(
    (internal as unknown as { subscribersByAlias: Map<bigint, unknown[]> }).subscribersByAlias.size,
    0,
  );
  // ロックは解放される
  assert.isFalse(writable.locked);
  // プロトコル違反ではないためセッションは閉じない
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §6.4.2.3:
 * PUBLISH_OK の書き込み失敗値に source が無い場合も、通知 + closed になることを検証する。
 * (Node 環境では WebTransportError が無いため message fallback で分類される)
 */
test("受信 PUBLISH の PUBLISH_OK 書き込み失敗 (source なし) で通知され掃除される", async () => {
  const session = createSessionImpl();
  let notifiedError: Error | undefined;
  let notifyCount = 0;
  let subscriber: SubscriberImpl | undefined;
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: (error: Error) => {
      notifyCount += 1;
      notifiedError = error;
      subscriber = internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID);
    },
  });
  const writable = createFailingWritable(new Error("write に失敗した"));

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      [],
      writable,
    ),
  );

  assert.equal(notifyCount, 1);
  assert.isDefined(notifiedError);
  // source なしは正規化せず生の失敗値を通知する (stream 件との区別)
  assert.equal(notifiedError!.message, "write に失敗した");
  assert.isDefined(subscriber);
  assert.equal(subscriber!.state, "closed");
  assert.equal(internal.subscribers.size, 0);
  assert.equal(
    (internal as unknown as { requestStreams: Map<bigint, unknown> }).requestStreams.size,
    0,
  );
  assert.equal(
    (internal as unknown as { subscribersByAlias: Map<bigint, unknown[]> }).subscribersByAlias.size,
    0,
  );
  assert.isFalse(writable.locked);
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §6.4.2.3:
 * PUBLISH_OK の書き込み失敗値が Error でない場合 (文字列 throw) も、
 * 通知 + closed になり掃除されることを検証する。
 */
test("受信 PUBLISH の PUBLISH_OK 書き込み失敗 (非 Error) で通知され掃除される", async () => {
  const session = createSessionImpl();
  let notifiedError: Error | undefined;
  let notifyCount = 0;
  let subscriber: SubscriberImpl | undefined;
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: (error: Error) => {
      notifyCount += 1;
      notifiedError = error;
      subscriber = internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID);
    },
  });
  const writable = createFailingWritable("boom");

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      [],
      writable,
    ),
  );

  assert.equal(notifyCount, 1);
  assert.isDefined(notifiedError);
  assert.equal(notifiedError!.message, "boom");
  assert.isDefined(subscriber);
  assert.equal(subscriber!.state, "closed");
  assert.equal(internal.subscribers.size, 0);
  assert.isFalse(writable.locked);
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §6.6:
 * PUBLISH_OK の書き込み失敗がセッション終了起因 (source: "session") の場合、
 * 通知はせず state だけ closed にすることを検証する。
 * (通知なしのため subscriber 参照は取れず、session 分岐の実行は
 * 後始末と非通知で確認する)
 */
test("受信 PUBLISH の PUBLISH_OK 書き込み失敗 (session) で通知なく掃除される", async () => {
  const session = createSessionImpl();
  let notifyCount = 0;
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: () => {
      notifyCount += 1;
    },
  });
  const writable = createFailingWritable(
    Object.assign(new Error("session closed by peer"), { source: "session" }),
  );

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      [],
      writable,
    ),
  );

  assert.equal(notifyCount, 0);
  assert.equal(internal.subscribers.size, 0);
  assert.equal(
    (internal as unknown as { requestStreams: Map<bigint, unknown> }).requestStreams.size,
    0,
  );
  assert.equal(
    (internal as unknown as { subscribersByAlias: Map<bigint, unknown[]> }).subscribersByAlias.size,
    0,
  );
  assert.isFalse(writable.locked);
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §3.1.3 (Track Alias):
 * PUBLISH_OK 失敗で掃除された後は、別 Track への同一 Track Alias の後続
 * PUBLISH が DUPLICATE_TRACK_ALIAS で誤検出されないことを検証する。
 */
test("PUBLISH_OK 失敗後の同一 alias 再利用で DUPLICATE_TRACK_ALIAS にならない", async () => {
  const session = createSessionImpl();
  let notifyCount = 0;
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: () => {
      notifyCount += 1;
    },
  });
  const failingWritable = createFailingWritable(
    Object.assign(new Error("write に失敗した"), { source: "stream" }),
  );

  // 1 件目の PUBLISH_OK が失敗し、残存なく掃除される (通知 1 回)
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      [],
      failingWritable,
    ),
  );
  assert.equal(internal.subscribers.size, 0);
  assert.equal(notifyCount, 1);

  // 別 Track に同一 alias を再割り当てしても誤検出されない
  // (後続ストリームは FIN で終わり、FIN 由来の通知は別経路の既存挙動)
  // Request ID は使い捨てのため別値 (奇数) を使う
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      [],
      new WritableStream<Uint8Array>({}),
      "other",
      3n,
    ),
  );

  // 2 件目も処理完遂 (FIN 通知) し、セッションは閉じない
  assert.equal(notifyCount, 2);
  assert.equal(internal.sessionState, "connected");
  assert.equal(internal.subscribers.size, 0);
  // PUBLISH_OK に失敗した 1 件目の保留エントリが、2 件目 (別 Track) の確立で
  // 合流しないこと。残っていると旧 Track の Object を新しい購読へ配送してしまう
  assert.equal(internal.pendingSubgroupBuffer.streamCount, 0);
  assert.equal(
    (internal as unknown as { requestStreams: Map<bigint, unknown> }).requestStreams.size,
    0,
  );
  assert.equal(
    (internal as unknown as { subscribersByAlias: Map<bigint, unknown[]> }).subscribersByAlias.size,
    0,
  );
});

// ============================================================================
// 受信 PUBLISH の FILL_PARAMETERS (初期 fill fetch)
// draft-ietf-moq-transport-23 §3.4 / §3.4.1 / §9.8 / §9.19.15
// ============================================================================

/** §3.3.2 / §9.1.6: 初期 FILL の Range 数と組の重複を検証する。 */
test.each([
  { kind: "at-limit", limit: 2 },
  { kind: "overflow", limit: 1 },
  { kind: "unadvertised", limit: 0 },
  { kind: "duplicate", limit: 4 },
] as const)("受信 PUBLISH: 初期 FILL の Range を検証する ($kind)", async ({ kind, limit }) => {
  const session = createSessionImpl();
  session.localMaxFilterRanges = limit;
  const internal = setupIncomingPublishStreamSession(session, { object: () => {} });
  const subscription = session.tracksSubscriptions.get(INCOMING_PUBLISH_REQUEST_ID)!;
  let published = 0;
  subscription.callbacks.onPublish = () => {
    published++;
    return { object: () => {} };
  };
  const ranges = {
    type: MessageParameterType.OBJECTID_FILTER,
    value: encodeRangeFilter({
      type: "objectId",
      setId: 0,
      ranges: [
        { start: 1n, end: 2n },
        { start: 5n, end: 6n },
      ],
    }),
  };
  const writer = new ControlStreamWriter();
  const publish = createTestBidirectionalStream();
  // FETCH_HEADER が先着したときと同じ待機先を登録してから PUBLISH を処理する。
  const fillWaiter = session.waitForPublishFillTarget(INCOMING_PUBLISH_REQUEST_ID);
  assert.equal(session.publishFillWaitingStreams, 1);
  const parameters = [encodeFillParameters(kind === "duplicate" ? [ranges, ranges] : [ranges])];
  if (kind === "overflow") {
    // PAUSED でも FILL に載せる Range の上限は変わらない。
    parameters.push({ type: MessageParameterType.PAUSED, value: Uint8Array.of(1) });
  }
  publish.readableController.enqueue(
    writer.encode(
      MessageType.PUBLISH,
      encodePublishPayload({
        type: MessageType.PUBLISH,
        requestId: INCOMING_PUBLISH_REQUEST_ID,
        trackAlias: INCOMING_PUBLISH_TRACK_ALIAS,
        trackNamespace: createTrackNamespace(INCOMING_PUBLISH_NAMESPACE),
        trackName: new TextEncoder().encode("video"),
        parameters,
        trackProperties: [],
      }),
    ),
  );
  const handling = internal.handleIncomingBidirectionalStream(publish.stream);
  await waitForCondition(
    () => publish.written.length === 1 || session.state === "closed",
    "PUBLISH の検証が完了すること",
  );
  assert.equal(session.state, "connected");

  if (kind === "at-limit") {
    const [response] = new ControlStreamReader().feed(publish.written[0]!);
    assert.equal(response?.type, MessageType.REQUEST_OK);
    const target = await fillWaiter;
    assert.isNotNull(target);
    assert.equal(published, 1);
    await target.subscriber.unsubscribe();
  } else {
    assert.equal(
      readWrittenRequestErrorCode(publish.written),
      BigInt(RequestErrorCode.INVALID_FILTER),
    );
    assert.isNull(await fillWaiter);
    assert.equal(published, 0);
  }
  await handling;
  assert.isEmpty(session.publishFillReadyCallbacks);
  assert.isEmpty(session.publishingRequestIds);
  assert.isEmpty(session.fillFetchTargets);
  assert.isEmpty(internal.subscribers);
});

/**
 * fill fetch データストリーム (FETCH_HEADER + 0 長 payload の Object 1 件) を
 * 1 チャンクで組み立てる
 *
 * @param requestId - FETCH_HEADER が運ぶ Request ID (初期 fill は PUBLISH のもの)
 */
function buildInitialFillStreamChunk(requestId: bigint): Uint8Array {
  const first: FetchObjectFields = {
    serializationFlags: createFirstFetchObjectFlags(),
    groupId: 5n,
    subgroupId: 0n,
    objectId: 0n,
    publisherPriority: 100,
    payloadLength: 0n,
  };
  return concatUint8Arrays([
    encodeFetchHeader({ type: FetchHeaderType, requestId }),
    encodeFetchObjectFields(first),
  ]);
}

/**
 * draft-ietf-moq-transport-23 §3.4 / §9.8:
 * PUBLISH の FILL_PARAMETERS を正規のパラメータとして受理し、PUBLISH の
 * Request ID で初期 fill fetch の受信先を登録する。fill fetch の Object は
 * 通常購読と同じ Subscriber へ fillDelivered として届く。
 */
test("受信 PUBLISH の FILL_PARAMETERS で初期 fill を受信して Subscriber へ渡す", async () => {
  const session = createSessionImpl();
  const delivered: MoqtObject[] = [];
  const internal = setupIncomingPublishStreamSession(session, {
    object: (object) => {
      delivered.push(object);
    },
  });
  const dataInternal = session as unknown as {
    fillFetchTargets: Map<bigint, unknown>;
    handleIncomingStream(stream: ReadableStream<Uint8Array>): Promise<void>;
  };

  const handle = internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(() => {}, [], [encodeFillParameters([])]),
  );
  const subscriber = await waitForIncomingPublishSubscriber(internal);

  // PUBLISH の Request ID で初期 fill の受信先が登録されている
  assert.isTrue(dataInternal.fillFetchTargets.has(INCOMING_PUBLISH_REQUEST_ID));

  // fill fetch データストリームを渡すと fillDelivered の Object が届く
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const dataStream = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
    },
  });
  const dataPromise = dataInternal.handleIncomingStream(dataStream);
  controller.enqueue(buildInitialFillStreamChunk(INCOMING_PUBLISH_REQUEST_ID));
  controller.close();
  await dataPromise;
  await yieldToMacrotask();

  assert.equal(delivered.length, 1);
  assert.isTrue(delivered[0]?.fillDelivered === true);
  // FIN 後は fill の関連付けが消え、購読は継続する
  assert.isFalse(dataInternal.fillFetchTargets.has(INCOMING_PUBLISH_REQUEST_ID));
  assert.equal(subscriber.state, "active");
  assert.equal(internal.sessionState, "connected");

  await subscriber.unsubscribe();
  await handle;
});

/**
 * draft-ietf-moq-transport-23 §3.4 / §3.4.1:
 * fill fetch データストリームが PUBLISH より先に到着しても、PUBLISH の受理で
 * 受信先が登録された時点で待機を解除し、fill のハンドラへ渡す。
 */
test("受信 PUBLISH より先に届いた初期 fill fetch を PUBLISH 受理後に振り分ける", async () => {
  const session = createSessionImpl();
  const delivered: MoqtObject[] = [];
  const internal = setupIncomingPublishStreamSession(session, {
    object: (object) => {
      delivered.push(object);
    },
  });
  const dataInternal = session as unknown as {
    handleIncomingStream(stream: ReadableStream<Uint8Array>): Promise<void>;
  };

  // 先に fill fetch データストリームを流す (PUBLISH はまだ処理していない)
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const dataStream = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
    },
  });
  const dataPromise = dataInternal.handleIncomingStream(dataStream);
  controller.enqueue(buildInitialFillStreamChunk(INCOMING_PUBLISH_REQUEST_ID));
  controller.close();

  // PUBLISH を注入して受理させる
  const handle = internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(() => {}, [], [encodeFillParameters([])]),
  );
  const subscriber = await waitForIncomingPublishSubscriber(internal);
  await dataPromise;
  await yieldToMacrotask();

  // 待機が解除され、fill の Object が Subscriber へ届く
  assert.equal(delivered.length, 1);
  assert.isTrue(delivered[0]?.fillDelivered === true);
  assert.equal(internal.sessionState, "connected");

  await subscriber.unsubscribe();
  await handle;
});

test("PUBLISH 待ちの初期 fill がリセットされたらバッファを解放し受理後に失敗を通知する", async () => {
  const ctx = createDataStreamFinContext();
  const fillErrors: Error[] = [];
  const delivered: MoqtObject[] = [];
  const internal = setupIncomingPublishStreamSession(ctx.session, {
    object: (object) => delivered.push(object),
    fillError: (error) => fillErrors.push(error),
  });
  const reading = ctx.run();
  // Object のバイトを保持したまま、対応する PUBLISH が届く前にリセットする。
  ctx.enqueue(buildInitialFillStreamChunk(INCOMING_PUBLISH_REQUEST_ID));
  await yieldToMacrotask();
  assert.equal(ctx.session.publishFillWaitingStreams, 1);
  assert.isAbove(ctx.internal.dataStreamBufferedBytesTotal, 0);
  const reset = Object.assign(new Error("fill reset before PUBLISH"), { source: "stream" });
  ctx.reset(reset);
  await yieldToMacrotask();
  const bufferedAfterReset = ctx.internal.dataStreamBufferedBytesTotal;

  // PUBLISH の受理で対象が分かった時点で、元のエラーを購読へ伝える。
  const handle = internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(() => {}, [], [encodeFillParameters([])]),
  );
  const subscriber = await waitForIncomingPublishSubscriber(internal);
  try {
    await reading;
    assert.equal(bufferedAfterReset, 0);
    assert.deepEqual(fillErrors, [reset]);
    assert.isEmpty(delivered);
    assert.equal(ctx.session.publishFillWaitingStreams, 0);
    assert.isFalse(ctx.session.fillFetchTargets.has(INCOMING_PUBLISH_REQUEST_ID));
    assert.equal(subscriber.state, "active");
    assert.equal(ctx.session.state, "connected");
  } finally {
    await subscriber.unsubscribe();
    await handle;
  }
});

/**
 * draft-ietf-moq-transport-23 §3.4.1:
 * paused 中の PUBLISH は初期 fill fetch を開かない。受信先を登録せず、
 * 先に到着して待機していた fill fetch ストリームは失敗 (cancel) させる。
 */
test("paused の PUBLISH は初期 fill を登録せず待機中の fill fetch を cancel する", async () => {
  const session = createSessionImpl();
  const internal = setupIncomingPublishStreamSession(session, { object: () => {} });
  const dataInternal = session as unknown as {
    fillFetchTargets: Map<bigint, unknown>;
    handleIncomingStream(stream: ReadableStream<Uint8Array>): Promise<void>;
  };

  let cancelled = false;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const dataStream = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
    },
    cancel() {
      cancelled = true;
    },
  });
  const dataPromise = dataInternal.handleIncomingStream(dataStream);
  controller.enqueue(buildInitialFillStreamChunk(INCOMING_PUBLISH_REQUEST_ID));

  // paused = 1 の PUBLISH を注入する
  const handle = internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      () => {},
      [],
      [encodeFillParameters([]), { type: MessageParameterType.PAUSED, value: new Uint8Array([1]) }],
    ),
  );
  const subscriber = await waitForIncomingPublishSubscriber(internal);
  await dataPromise;
  await yieldToMacrotask();

  // 受信先は登録されず、待機していた fill fetch ストリームは cancel される
  assert.isFalse(dataInternal.fillFetchTargets.has(INCOMING_PUBLISH_REQUEST_ID));
  assert.isTrue(cancelled);
  assert.equal(internal.sessionState, "connected");

  await subscriber.unsubscribe();
  await handle;
});

// ============================================================================
// 受信 PUBLISH の Track Alias 重複判定 (Full Track Name の比較キー)
// draft-ietf-moq-transport-23 §2.4.1 / §3.1.3 (Track Alias)
// ============================================================================

/**
 * draft-ietf-moq-transport-23 §3.1 / §3.1.3 (Track Alias):
 * 同一 Track への複数 PUBLISH は許容されるため、同一 Track に同一 Track Alias を
 * 使う 2 件目の PUBLISH を DUPLICATE_TRACK_ALIAS として拒否しない。
 * 受信 PUBLISH の重複判定と SubscriberImpl.getFullTrackNameKey が同じ比較キーを
 * 使っていることを検証する (片方だけ形式が変わると同一 Track が不一致になる)。
 */
test("同一 Track への複数 PUBLISH で DUPLICATE_TRACK_ALIAS にならない", async () => {
  let closedError: Error | undefined;
  const session = createSessionImpl({
    error: (error: Error) => {
      closedError = error;
    },
  });
  // PUBLISH ごとに確立通知が 1 回ずつ呼ばれ、onPublish が返した SubscribeCallbacks と
  // 対応付けられることを数える
  const established: { trackName: string; callbacks: SubscribeCallbacks }[] = [];
  const subscribeCallbacks: SubscribeCallbacks = { object: () => {} };
  const internal = setupIncomingPublishStreamSession(
    session,
    subscribeCallbacks,
    (_suffix, trackName, _subscriber, callbacks) => {
      established.push({ trackName, callbacks });
    },
  );

  // 1 件目を確立させ、ストリームは開いたままにする (alias 索引に残す)
  const firstHandle = internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(() => {}),
  );
  await waitForIncomingPublishSubscriber(internal);
  assert.equal(internal.subscribersByAlias.get(INCOMING_PUBLISH_TRACK_ALIAS)?.length, 1);
  // 1 件目の完了時点で確立通知はまだ 1 回だけ (2 件目の分を数えていない)
  assert.equal(established.length, 1);

  // 2 件目は同一 Track (namespace ["live"] + trackName "track") + 同一 alias
  const secondHandle = internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(() => {}, [], [], new WritableStream<Uint8Array>({}), "track", 3n),
  );
  await waitForIncomingPublishSubscriber(internal, 3n);

  // 2 件とも同一 alias に登録され、セッションは閉じない
  assert.isUndefined(closedError);
  assert.equal(internal.sessionState, "connected");
  assert.equal(internal.subscribersByAlias.get(INCOMING_PUBLISH_TRACK_ALIAS)?.length, 2);
  // 確立通知は PUBLISH ごとに 1 回ずつ呼ばれる (合計で 2 回)
  assert.equal(established.length, 2);
  assert.deepEqual(
    established.map((entry) => entry.trackName),
    ["track", "track"],
  );
  // 各通知の SubscribeCallbacks は onPublish が返したものと同一である
  // (同一 Track の複数 PUBLISH でも購読を取り違えない)
  assert.equal(established[0]?.callbacks, subscribeCallbacks);
  assert.equal(established[1]?.callbacks, subscribeCallbacks);

  // 後始末: 両ストリームを解除して読み取りループを終わらせる
  await internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID)?.unsubscribe();
  await internal.subscribers.get(3n)?.unsubscribe();
  await firstHandle;
  await secondHandle;
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §2.4.1 / §3.1.3 (Track Alias):
 * namespace ["live"] + trackName "track/x" と namespace ["live","track"] +
 * trackName "x" は "/" 連結では同じ "live/track/x" になっていた別 Track である。
 * 別 Track に同一 Track Alias が使われた場合は DUPLICATE_TRACK_ALIAS で閉じる。
 */
test("区切り文字が衝突する別 Track への同一 alias PUBLISH で DUPLICATE_TRACK_ALIAS になる", async () => {
  let closedError: Error | undefined;
  const session = createSessionImpl({
    error: (error: Error) => {
      closedError = error;
    },
  });
  const internal = setupIncomingPublishStreamSession(session, { object: () => {} });

  // 先行して namespace ["live"] + trackName "track/x" の購読が同一 alias で確立済み
  const existingSubscriber = new SubscriberImpl(
    ["live"],
    "track/x",
    INCOMING_PUBLISH_REQUEST_ID,
    INCOMING_PUBLISH_TRACK_ALIAS,
    () => {},
  );
  internal.subscribers.set(INCOMING_PUBLISH_REQUEST_ID, existingSubscriber);
  internal.subscribersByAlias.set(INCOMING_PUBLISH_TRACK_ALIAS, [existingSubscriber]);

  // 衝突する別 Track (namespace ["live","track"] + trackName "x") の PUBLISH を受信する
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      [],
      new WritableStream<Uint8Array>({}),
      "x",
      3n,
      new Uint8Array(0),
      ["live", "track"],
    ),
  );

  // 旧実装で同じキーになっていた別 Track のため、alias 重複としてセッションを閉じる
  assert.instanceOf(closedError, SessionError);
  assert.equal(closedError.code, SessionErrorCode.DUPLICATE_TRACK_ALIAS);
  assert.equal(internal.sessionState, "closed");
});

test("受信 PUBLISH のバイナリ Track Name と置換文字を同一 alias にできない", async () => {
  let closedError: Error | undefined;
  const session = createSessionImpl({
    error: (error) => {
      closedError = error;
    },
  });
  const internal = setupIncomingPublishStreamSession(session, { object: () => {} });

  // §2.4.1: U+FFFD の UTF-8 と 0xff は異なる Track Name。
  const existing = new SubscriberImpl(
    ["live"],
    "\uFFFD",
    INCOMING_PUBLISH_REQUEST_ID,
    INCOMING_PUBLISH_TRACK_ALIAS,
    () => {},
  );
  internal.subscribers.set(INCOMING_PUBLISH_REQUEST_ID, existing);
  internal.subscribersByAlias.set(INCOMING_PUBLISH_TRACK_ALIAS, [existing]);
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => controller.close(),
      [],
      [],
      new WritableStream<Uint8Array>(),
      new Uint8Array([0xff]),
      3n,
    ),
  );

  assert.instanceOf(closedError, SessionError);
  assert.equal((closedError as SessionError).code, SessionErrorCode.DUPLICATE_TRACK_ALIAS);
});

test("文字列 API が扱えないバイナリ名の PUBLISH だけを UNINTERESTED で拒否する", async () => {
  const session = createSessionImpl();
  const internal = session as unknown as IncomingPublishStreamInternals;
  let publishCalls = 0;
  internal.tracksSubscriptions.set(2n, {
    callbacks: {
      onPublish: () => {
        publishCalls++;
        return { object: () => {} };
      },
    },
    state: "active",
    namespacePrefix: ["live"],
  });
  const rejected = createIncomingPublishRejectionStream(
    [],
    ["live"],
    INCOMING_PUBLISH_REQUEST_ID,
    new Uint8Array([0xff]),
  );

  // §2.4.1 ではバイナリ名も許される。文字列で渡せないトラックへの拒否はセッションを閉じない。
  await internal.handleIncomingBidirectionalStream(rejected.stream);
  assert.equal(
    readWrittenRequestErrorCode(rejected.written),
    BigInt(RequestErrorCode.UNINTERESTED),
  );
  assert.isTrue(rejected.isReadableCancelled());
  assert.equal(publishCalls, 0);
  assert.equal(internal.sessionState, "connected");
});

test("onPublish が待機中に別 Track が同じ alias を確立したら PUBLISH を拒否する", async () => {
  let closedError: Error | undefined;
  const session = createSessionImpl({
    error: (error) => {
      closedError = error;
    },
  });
  const internal = session as unknown as IncomingPublishStreamInternals;
  let notifyCallbackEntered: (() => void) | undefined;
  const callbackEntered = new Promise<void>((resolve) => {
    notifyCallbackEntered = resolve;
  });
  let resumeCallback: (() => void) | undefined;
  const allowCallback = new Promise<void>((resolve) => {
    resumeCallback = resolve;
  });
  internal.tracksSubscriptions.set(2n, {
    callbacks: {
      onPublish: async (_suffix, trackName) => {
        if (trackName === "track") {
          notifyCallbackEntered?.();
          await allowCallback;
        }
        return { object: () => {} };
      },
    },
    state: "active",
    namespacePrefix: ["live"],
  });

  // 先着要求の確認と登録の間に、同じ alias を使う別 Track を確立させる。
  const first = internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream((controller) => controller.close()),
  );
  await callbackEntered;
  let notifySecondWaiting:
    | ((controller: ReadableStreamDefaultController<Uint8Array>) => void)
    | undefined;
  const secondWaiting = new Promise<ReadableStreamDefaultController<Uint8Array>>((resolve) => {
    notifySecondWaiting = resolve;
  });
  const second = internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => notifySecondWaiting?.(controller),
      [],
      [],
      new WritableStream<Uint8Array>(),
      "other",
      3n,
    ),
  );
  await waitForIncomingPublishSubscriber(internal, 3n);
  const secondController = await secondWaiting;
  resumeCallback?.();

  await first;
  // セッション終了後も、テストの受信ストリームは自分で FIN を流して完了させる。
  secondController.close();
  await second;
  assert.instanceOf(closedError, SessionError);
  assert.equal((closedError as SessionError).code, SessionErrorCode.DUPLICATE_TRACK_ALIAS);
});

// ============================================================================
// 受信 PUBLISH の購読解除時の STOP_SENDING 到達
// ============================================================================

/**
 * draft-ietf-moq-transport-23 §3.1:
 * 受信 PUBLISH 由来の subscriber について、読み取りループ生存中に
 * unsubscribe() を呼んだ場合、ロック保持者経由で cancel (STOP_SENDING 相当)
 * が到達し、後続の writer.abort() も実行されることを検証する。
 * 実 W3C ストリーム注入方式であり、ロック解除経路をまたぐことを検証する。
 */
test("受信 PUBLISH の購読解除で STOP_SENDING が到達し abort も実行される", async () => {
  const session = createSessionImpl();
  const notifiedErrors: Error[] = [];
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: (error: Error) => {
      notifiedErrors.push(error);
    },
  });
  const aborted: unknown[] = [];
  const closed: unknown[] = [];
  const writable = new WritableStream<Uint8Array>({
    write() {},
    close() {
      closed.push("close");
    },
    abort(reason) {
      aborted.push(reason);
    },
  });

  const handlePromise = internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      // チャンク枯渇後も FIN せず開いたままにする (読み取りループを待機させる)
      () => {},
      [],
      [],
      writable,
    ),
  );
  // PUBLISH 処理完了 (購読登録) を待つ。処理はマイクロタスク駆動のため
  // マクロタスク待ちで確定する
  await yieldToMacrotask();
  await yieldToMacrotask();
  const subscriber = internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID);
  assert.isDefined(subscriber);

  // 読み取りループ生存中に解除する
  await subscriber!.unsubscribe();

  // abort まで到達する (従来は cancel 失敗でスキップされた)
  assert.equal(aborted.length, 1);
  assert.equal(aborted[0], "subscription cancelled");
  // 自前解除のため error 通知はなく、Map も掃除され、state は閉じる
  assert.equal(notifiedErrors.length, 0);
  assert.equal(internal.subscribers.size, 0);
  assert.equal(
    (internal as unknown as { requestStreams: Map<bigint, unknown> }).requestStreams.size,
    0,
  );
  assert.equal(
    (internal as unknown as { subscribersByAlias: Map<bigint, unknown[]> }).subscribersByAlias.size,
    0,
  );
  assert.equal(subscriber!.state, "closed");
  assert.isFalse(writable.locked);
  // 読み取りループが終了し、セッションは閉じない
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => {
      reject(new Error("受信ループがタイムアウトしました"));
    }, 5000);
  });
  try {
    await Promise.race([handlePromise, timeout]);
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
  }
  assert.equal(internal.sessionState, "connected");
  // 読み取りループ終了 (後始末) まで進んでも FIN はワイヤに載らない。unsubscribe は
  // requestStreams のエントリを cancel より前に削除するため closeRequestStreamWriter は
  // no-op になり、writer は事前の abort (RESET) のままである
  assert.equal(closed.length, 0);
});

/**
 * draft-ietf-moq-transport-23 §6.4.2.2 / §6.4.2.3 / §9.5.1:
 * 受信 PUBLISH ストリームでピアが RESET_STREAM でストリームをエラー終了させた
 * 場合、応答待ちの REQUEST_UPDATE が reject されエントリが削除されることを
 * 検証する。FIN 経路と同じ文言で失敗として扱う。
 */
test("受信 PUBLISH ストリーム上の RESET_STREAM で応答待ちの REQUEST_UPDATE が reject される", async () => {
  const session = createSessionImpl();
  let notifiedError: Error | undefined;
  let subscriber: SubscriberImpl | undefined;
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: (error: Error) => {
      notifiedError = error;
      // error コールバックは requestStreams / subscribers の削除より前に呼ばれるため、
      // ここで引き取った SubscriberImpl の state を await 後 (markClosed 済み) に検証できる
      subscriber = internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID);
    },
  });

  // RESET 前に送信済みで応答待ちの REQUEST_UPDATE を注入する
  let rejected: Error | undefined;
  const internals = internal as unknown as {
    pendingRequestUpdate: Map<
      bigint,
      { resolve: () => void; reject: (err: Error) => void; targetRequestId: bigint }
    >;
  };
  internals.pendingRequestUpdate.set(100n, {
    resolve: () => {},
    reject: (err: Error) => {
      rejected = err;
    },
    targetRequestId: INCOMING_PUBLISH_REQUEST_ID,
  });

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream((controller) => {
      // ピアの RESET_STREAM 相当 (source: "stream" の reject) を再現する
      controller.error(Object.assign(new Error("stream reset by peer"), { source: "stream" }));
    }),
  );

  // 応答待ちの REQUEST_UPDATE が FIN 経路と同じ文言で reject され、
  // エントリが削除される。error 通知も行われる
  assert.isDefined(rejected);
  assert.equal(rejected!.message, REQUEST_UPDATE_STREAM_CLOSED_MESSAGE);
  assert.equal(internals.pendingRequestUpdate.size, 0);
  assert.isDefined(notifiedError);
  assert.isDefined(subscriber);
  assert.equal(subscriber!.state, "closed");
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §9.4 / §9.4.2 / §9.5:
 * 受信 PUBLISH の後続ループで確立後の REQUEST_ERROR (REQUEST_UPDATE の失敗) を
 * 受けた場合も、Retry Interval と Redirect を reject する RequestError に載せる。
 */
test("受信 PUBLISH ストリームの確立後の REQUEST_ERROR の retryInterval と redirect が RequestError に載る", async () => {
  const session = createSessionImpl();
  const internal = setupIncomingPublishStreamSession(session, { object: () => {} });

  // 応答待ちの REQUEST_UPDATE を 2 件注入する (coalescing の検証)
  const rejectedErrors: Error[] = [];
  const internals = internal as unknown as {
    pendingRequestUpdate: Map<
      bigint,
      { resolve: () => void; reject: (err: Error) => void; targetRequestId: bigint }
    >;
  };
  for (const updateRequestId of [100n, 102n]) {
    internals.pendingRequestUpdate.set(updateRequestId, {
      resolve: () => {},
      reject: (err: Error) => {
        rejectedErrors.push(err);
      },
      targetRequestId: INCOMING_PUBLISH_REQUEST_ID,
    });
  }

  // draft-ietf-moq-transport-23 §9.4.2: Redirect は Error Code が REDIRECT のときだけ載る
  const errorPayload = encodeRequestErrorPayload({
    type: MessageType.REQUEST_ERROR,
    errorCode: BigInt(RequestErrorCode.REDIRECT),
    reasonPhrase: "update redirect",
    retryInterval: 17n,
    redirect: {
      connectUri: "moqt://incoming.example.com",
      trackNamespace: createTrackNamespace(INCOMING_PUBLISH_NAMESPACE),
      trackName: new TextEncoder().encode("track"),
    },
  });

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [new ControlStreamWriter().encode(MessageType.REQUEST_ERROR, errorPayload)],
    ),
  );

  assert.equal(rejectedErrors.length, 2);
  for (const error of rejectedErrors) {
    assert.instanceOf(error, RequestError);
    const requestError = error as RequestError;
    assert.equal(requestError.code, RequestErrorCode.REDIRECT);
    assert.equal(requestError.retryInterval, 17n);
    assert.deepEqual(requestError.redirect, {
      connectUri: "moqt://incoming.example.com",
      trackNamespace: INCOMING_PUBLISH_NAMESPACE.map((part) => new TextEncoder().encode(part)),
      trackName: new TextEncoder().encode("track"),
    });
  }
  assert.equal(internals.pendingRequestUpdate.size, 0);
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §6.4.2.2 / §6.4.2.3:
 * 受信 PUBLISH ストリームの RESET_STREAM 通知でアプリの error コールバックが
 * throw しても、応答待ちの REQUEST_UPDATE の reject が先に実行済みであることを
 * 検証する。通知より reject を先に置く順序の根拠を固定する。
 */
test("受信 PUBLISH ストリーム上の RESET_STREAM 通知で error コールバックが throw しても応答待ちの更新は reject される", async () => {
  const session = createSessionImpl();
  let subscriber: SubscriberImpl | undefined;
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: () => {
      subscriber = internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID);
      throw new Error("error コールバックが失敗した");
    },
  });

  // RESET 前に送信済みで応答待ちの REQUEST_UPDATE を注入する
  let rejected: Error | undefined;
  const internals = internal as unknown as {
    pendingRequestUpdate: Map<
      bigint,
      { resolve: () => void; reject: (err: Error) => void; targetRequestId: bigint }
    >;
  };
  internals.pendingRequestUpdate.set(100n, {
    resolve: () => {},
    reject: (err: Error) => {
      rejected = err;
    },
    targetRequestId: INCOMING_PUBLISH_REQUEST_ID,
  });

  // コールバック例外が伝播して Promise が reject しないこと (await が解決する)
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream((controller) => {
      controller.error(Object.assign(new Error("stream reset by peer"), { source: "stream" }));
    }),
  );

  // コールバック例外があっても reject は実行済みでエントリは削除される
  assert.isDefined(rejected);
  assert.equal(rejected!.message, REQUEST_UPDATE_STREAM_CLOSED_MESSAGE);
  assert.equal(internals.pendingRequestUpdate.size, 0);
  assert.isDefined(subscriber);
  assert.equal(subscriber!.state, "closed");
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §12.5:
 * 受信 PUBLISH 経路でもピアの RESET_STREAM に付いたエラーコードが通知内容に
 * 反映されることを検証する。組み立ては subscribe ロール側と共用のため、
 * 配線 (生の失敗値を渡していること) ごと検証する。
 */
test("受信 PUBLISH ストリーム上の RESET_STREAM のエラーコードが通知内容に反映される", async () => {
  const session = createSessionImpl();
  let notifiedError: Error | undefined;
  let subscriber: SubscriberImpl | undefined;
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: (error: Error) => {
      notifiedError = error;
      // error コールバックは requestStreams / subscribers の削除より前に呼ばれるため、
      // ここで引き取った SubscriberImpl の state を await 後 (markClosed 済み) に検証できる
      subscriber = internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID);
    },
  });

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream((controller) => {
      // ピアが TOO_FAR_BEHIND (0x5) でリセットした場合を再現する
      controller.error(
        Object.assign(new Error("stream reset by peer"), {
          source: "stream",
          streamErrorCode: 0x5,
        }),
      );
    }),
  );

  // コード名付きの可変文言と正規化済みコード値の両方が伝わる
  assert.isDefined(notifiedError);
  assert.equal(notifiedError!.message, `${RESET_REQUEST_STREAM_MESSAGE}: TOO_FAR_BEHIND(0x5)`);
  assert.equal((notifiedError as unknown as { streamErrorCode?: unknown }).streamErrorCode, 0x5);
  assert.isDefined(subscriber);
  assert.equal(subscriber!.state, "closed");
  // プロトコル違反ではないためセッションは閉じない
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §6.4.2.3 / §6.6 / §9.5.1:
 * 受信 PUBLISH ストリームでセッション終了起因 (source: "session") の読み取り
 * 失敗が起きても、通知はせず、state は closed にし、保留中の REQUEST_UPDATE は
 * 失敗として reject することを検証する (兄弟分岐・namespace ループと同順)。
 */
test("受信 PUBLISH ストリーム上のセッション終了の読み取り失敗では通知せず閉じて更新は reject される", async () => {
  const session = createSessionImpl();
  let notifyCount = 0;
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: () => {
      notifyCount += 1;
    },
  });

  // 応答待ちの REQUEST_UPDATE を注入する
  let rejected: Error | undefined;
  const internals = internal as unknown as {
    pendingRequestUpdate: Map<
      bigint,
      { resolve: () => void; reject: (err: Error) => void; targetRequestId: bigint }
    >;
  };
  internals.pendingRequestUpdate.set(100n, {
    resolve: () => {},
    reject: (err: Error) => {
      rejected = err;
    },
    targetRequestId: INCOMING_PUBLISH_REQUEST_ID,
  });

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream((controller) => {
      // セッション終了起因の読み取り失敗を再現する
      controller.error(Object.assign(new Error("session closed by peer"), { source: "session" }));
    }),
  );

  // セッション終了は購読者への通知対象外だが、保留中の更新は失敗として reject する
  assert.isDefined(rejected);
  assert.equal(internals.pendingRequestUpdate.size, 0);
  assert.equal(notifyCount, 0);
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §6.4.2.3:
 * RESET_STREAM 通知でアプリの error コールバックが throw しても、例外がループ外へ
 * 伝播せず state が closed になることを検証する。伝播すると呼び出し元の
 * requestStreams / subscribers / subscribersByAlias のクリーンアップがスキップされる。
 */
test("受信 PUBLISH ストリーム上の RESET_STREAM 通知で error コールバックが throw しても state は closed になる", async () => {
  const session = createSessionImpl();
  let subscriber: SubscriberImpl | undefined;
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: () => {
      subscriber = internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID);
      throw new Error("error コールバックが失敗した");
    },
  });

  // コールバック例外が伝播して Promise が reject しないこと (await が解決する)
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream((controller) => {
      controller.error(Object.assign(new Error("stream reset by peer"), { source: "stream" }));
    }),
  );

  // markClosed は notifySubscriberFailure 内の finally で実行される
  assert.isDefined(subscriber);
  assert.equal(subscriber!.state, "closed");
  // 後続のクリーンアップも通常どおり走っている
  assert.isUndefined(internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID));
  assert.isUndefined(internal.subscribersByAlias.get(INCOMING_PUBLISH_TRACK_ALIAS));
  assert.isUndefined(internal.requestStreams.get(INCOMING_PUBLISH_REQUEST_ID));
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §6.4.2.3:
 * source を持たない内部エラーでは、生のエラーが error コールバックへ
 * 通知され、state も closed になることを検証する (namespace ループと同規則)。
 */
test("受信 PUBLISH ストリーム上の source なしエラーでは error 通知され state も closed になる", async () => {
  const session = createSessionImpl();
  let notifiedError: Error | undefined;
  let subscriber: SubscriberImpl | undefined;
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: (error: Error) => {
      notifiedError = error;
      subscriber = internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID);
    },
  });

  // 応答待ちの REQUEST_UPDATE を注入する (通知より先に reject される)
  let rejected: Error | undefined;
  const internals = internal as unknown as {
    pendingRequestUpdate: Map<
      bigint,
      { resolve: () => void; reject: (err: Error) => void; targetRequestId: bigint }
    >;
  };
  internals.pendingRequestUpdate.set(100n, {
    resolve: () => {},
    reject: (err: Error) => {
      rejected = err;
    },
    targetRequestId: INCOMING_PUBLISH_REQUEST_ID,
  });

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream((controller) => {
      // source プロパティを持たない内部例外を再現する
      controller.error(new Error("internal error"));
    }),
  );

  // 生のエラーがそのまま通知され、state は closed になる
  assert.isDefined(notifiedError);
  assert.equal(notifiedError!.message, "internal error");
  assert.isDefined(subscriber);
  assert.equal(subscriber!.state, "closed");
  // 応答待ちの更新は通知より先に reject される
  assert.isDefined(rejected);
  assert.equal(internals.pendingRequestUpdate.size, 0);
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §6.4.2.3:
 * source を持たない内部エラーでアプリの error コールバックが throw しても、例外が
 * ループ外へ伝播せず state が closed になり後始末が走ることを検証する
 * (RESET 経路と同じ理由で吸収する)。
 */
test("受信 PUBLISH ストリーム上の source なしエラーで error コールバックが throw しても state は closed になる", async () => {
  const session = createSessionImpl();
  let subscriber: SubscriberImpl | undefined;
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: () => {
      subscriber = internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID);
      throw new Error("error コールバックが失敗した");
    },
  });

  // コールバック例外が伝播して Promise が reject しないこと (await が解決する)
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream((controller) => {
      controller.error(new Error("internal error"));
    }),
  );

  assert.isDefined(subscriber);
  // state は closed になり、後続のクリーンアップも走る
  assert.equal(subscriber!.state, "closed");
  assert.isUndefined(internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID));
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §6.6:
 * WebTransport セッション終了起因 (source: "session") のエラーでは
 * error コールバックが呼ばれず、state が closed になることを検証する。
 * エラー投入をゲートで遅延させ、subloop 待機中の subscriber 参照を確保して
 * state を直接検証する。
 * Node 環境では WebTransportError グローバルが無いため、isSessionClosedError は
 * メッセージ文字列のフォールバック判定で抑止される (source プロパティによる判定は
 * src/session/errors.test.ts が FakeWebTransportError の注入で担保している)。
 */
test("受信 PUBLISH ストリーム上のセッション終了 (source: session) では error 通知されず state は closed になる", async () => {
  const session = createSessionImpl();
  let errorCalled = false;
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: () => {
      errorCalled = true;
    },
  });

  // 応答待ちの REQUEST_UPDATE を注入する (通知なしでも reject される)
  let rejected: Error | undefined;
  const internals = internal as unknown as {
    pendingRequestUpdate: Map<
      bigint,
      { resolve: () => void; reject: (err: Error) => void; targetRequestId: bigint }
    >;
  };
  internals.pendingRequestUpdate.set(100n, {
    resolve: () => {},
    reject: (err: Error) => {
      rejected = err;
    },
    targetRequestId: INCOMING_PUBLISH_REQUEST_ID,
  });

  // エラー投入をゲートで遅延させ、subloop 待機中の subscriber を確保する
  let releaseError!: () => void;
  const errorGate = new Promise<void>((resolve) => {
    releaseError = resolve;
  });
  const handlePromise = internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream((controller) => {
      void (async () => {
        await errorGate;
        controller.error(Object.assign(new Error("session closed by peer"), { source: "session" }));
      })();
    }),
  );
  await yieldToMacrotask();
  await yieldToMacrotask();
  const subscriber = internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID);
  assert.isDefined(subscriber);
  releaseError();
  await handlePromise;

  assert.isFalse(errorCalled);
  assert.equal(subscriber!.state, "closed");
  assert.isDefined(rejected);
  assert.equal(internals.pendingRequestUpdate.size, 0);
  assert.equal(internal.sessionState, "connected");
  assert.equal(internal.subscribers.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §9.9 / §3.1:
 * 正常な PUBLISH_DONE (TRACK_ENDED) の処理が変わらないことを検証する回帰
 * ガード。handleEnd が state を closed にした時点でループ条件 (while の state
 * ガード) が偽になり、後続の読み取り (= ピア FIN 経路) 自体に入らない。よって
 * error は飛ばず、end だけが通知される。
 */
test("受信 PUBLISH ストリーム上の正常な PUBLISH_DONE では end のみ通知され error は通知しない", async () => {
  const session = createSessionImpl();
  let endCalled = false;
  let errorCalled = false;
  let subscriber: SubscriberImpl | undefined;
  // PUBLISH_DONE でループを抜けるため、終端操作 (read) には到達しない
  let terminateCalled = false;
  const internal = setupIncomingSubgroupPublishStreamSession(session, {
    object: () => {},
    end: () => {
      endCalled = true;
      subscriber = internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID);
    },
    error: () => {
      errorCalled = true;
    },
  });
  const publishDoneFramed = encodeTrackEndedPublishDoneFrame();

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        terminateCalled = true;
        // PUBLISH_DONE 送信後のピア FIN 相当 (上記のとおり到達しない)
        controller.close();
      },
      [publishDoneFramed],
    ),
  );

  assert.isTrue(endCalled);
  assert.isFalse(errorCalled);
  assert.isFalse(terminateCalled);
  assert.isDefined(subscriber);
  assert.equal(subscriber!.state, "closed");
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §9.9 / §13:
 * 削除された 0x3 SUBSCRIPTION_ENDED を受信した場合、未知コードとして
 * INTERNAL_ERROR (エラー status) に正規化され、終了通知に載ることを検証する。
 * 旧版が送る 0x3 は未知の code として正規化される。
 */
test("受信 PUBLISH_DONE の削除された 0x3 は INTERNAL_ERROR に正規化されて終了通知に載る", async () => {
  const session = createSessionImpl();
  let received: PublishDoneInfo | undefined;
  let errorCalled = false;
  let subscriber: SubscriberImpl | undefined;
  const internal = setupIncomingSubgroupPublishStreamSession(session, {
    object: () => {},
    end: (publishDone) => {
      received = publishDone;
      subscriber = internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID);
    },
    error: () => {
      errorCalled = true;
    },
  });
  const controlWriter = new ControlStreamWriter();
  const publishDoneFramed = controlWriter.encode(
    MessageType.PUBLISH_DONE,
    encodePublishDonePayload({
      type: MessageType.PUBLISH_DONE,
      statusCode: 0x3n,
      streamCount: 0n,
      reasonPhrase: "",
    }),
  );

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [publishDoneFramed],
    ),
  );

  // 正規化された status code が終了通知に載り、error は呼ばれない。セッションは閉じない
  assert.deepEqual(received, {
    statusCode: PublishDoneStatusCode.INTERNAL_ERROR,
    streamCount: 0n,
    reasonPhrase: "",
  });
  assert.isFalse(errorCalled);
  assert.isDefined(subscriber);
  assert.equal(subscriber!.state, "closed");
  assert.equal(internal.sessionState, "connected");
});

/**
 * QUIC のストリームに書き込み境界は無いため、ピアは PUBLISH と PUBLISH_DONE を
 * 同一チャンクに連結して送れる (draft-ietf-moq-transport-23 §9.9 は PUBLISH_DONE を
 * 購読の bidi ストリームを閉じる最終メッセージと定める)。連結された PUBLISH_DONE を
 * 取りこぼすと、誰も処理しないまま FIN に到達して購読が end ではなく error で終わる。
 */
test("受信 PUBLISH と同一チャンクに連結された PUBLISH_DONE が処理され end が通知される", async () => {
  const session = createSessionImpl();
  let endCalled = false;
  let errorCalled = false;
  let subscriber: SubscriberImpl | undefined;
  const internal = setupIncomingSubgroupPublishStreamSession(session, {
    object: () => {},
    end: () => {
      endCalled = true;
      subscriber = internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID);
    },
    error: () => {
      errorCalled = true;
    },
  });
  const publishDoneFramed = encodeTrackEndedPublishDoneFrame();

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        // 連結分を処理しないと、次の read で FIN を観測して失敗通知になる
        controller.close();
      },
      [publishDoneFramed],
      [],
      new WritableStream<Uint8Array>({}),
      "track",
      INCOMING_PUBLISH_REQUEST_ID,
      new Uint8Array(0),
      INCOMING_PUBLISH_NAMESPACE,
      "coalesce",
    ),
  );

  // PUBLISH_DONE が処理され、FIN による失敗通知は起きない
  assert.isTrue(endCalled);
  assert.isFalse(errorCalled);
  assert.isDefined(subscriber);
  assert.equal(subscriber!.state, "closed");
  assert.equal(internal.sessionState, "connected");
});

/**
 * チャンク境界はメッセージの途中にも落ちる。連結された PUBLISH_DONE の前半が
 * 先頭チャンク、後半が次のチャンクに分かれていても、先頭読み取りで使った
 * ControlStreamReader を引き継いで処理できることを検証する
 * (reader を作り直すと半端なバイトが失われ、PUBLISH_DONE を取りこぼす)。
 */
test("受信 PUBLISH と同一チャンクに連結された PUBLISH_DONE がメッセージ途中で分割されても処理される", async () => {
  const session = createSessionImpl();
  let endCalled = false;
  let errorCalled = false;
  const internal = setupIncomingSubgroupPublishStreamSession(session, {
    object: () => {},
    end: () => {
      endCalled = true;
    },
    error: () => {
      errorCalled = true;
    },
  });
  const publishDoneFramed = encodeTrackEndedPublishDoneFrame();

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [publishDoneFramed],
      [],
      new WritableStream<Uint8Array>({}),
      "track",
      INCOMING_PUBLISH_REQUEST_ID,
      new Uint8Array(0),
      INCOMING_PUBLISH_NAMESPACE,
      "coalesce-half",
    ),
  );

  // 分割されていても PUBLISH_DONE が組み立てられ、end が通知される
  assert.isTrue(endCalled);
  assert.isFalse(errorCalled);
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §9.5 / §9.9:
 * 連結チャンクに 2 通以上が載る場合も、すべて順に処理されることを検証する。
 * REQUEST_UPDATE には REQUEST_OK を 1 通応答し (§9.5 MUST)、後続の PUBLISH_DONE で
 * end を通知する。
 */
test("受信 PUBLISH と同一チャンクに連結された REQUEST_UPDATE と PUBLISH_DONE が順に処理される", async () => {
  const session = createSessionImpl();
  let endCalled = false;
  let errorCalled = false;
  const internal = setupIncomingSubgroupPublishStreamSession(session, {
    object: () => {},
    end: () => {
      endCalled = true;
    },
    error: () => {
      errorCalled = true;
    },
  });
  // REQUEST_UPDATE への応答は controlWriter 経由でエンコードされる
  (session as unknown as { controlWriter: ControlStreamWriter }).controlWriter =
    new ControlStreamWriter();
  const updateChunk = encodeIncomingRequestUpdateChunk([101n]);
  const merged = concatUint8Arrays([updateChunk, encodeTrackEndedPublishDoneFrame()]);
  // 応答フレーム (PUBLISH_OK と REQUEST_OK) を観測する
  const written: Uint8Array[] = [];
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      written.push(chunk);
    },
  });

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [merged],
      [],
      writable,
      "track",
      INCOMING_PUBLISH_REQUEST_ID,
      new Uint8Array(0),
      INCOMING_PUBLISH_NAMESPACE,
      "coalesce",
    ),
  );

  // REQUEST_OK が 2 通 (PUBLISH_OK と REQUEST_UPDATE への応答) 書かれ、end も通知される
  const responseReader = new ControlStreamReader();
  const responseTypes = responseReader.feed(concatUint8Arrays(written)).map((msg) => msg.type);
  assert.deepEqual(responseTypes, [MessageType.REQUEST_OK, MessageType.REQUEST_OK]);
  assert.isTrue(endCalled);
  assert.isFalse(errorCalled);
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §9.1.7 (MAX_REQUEST_UPDATES):
 * 上限判定は 1 チャンクに含まれる通数で行うため、連結チャンクに載った
 * REQUEST_UPDATE も 1 通ずつ数える。上限 + 1 通目を検出できることを検証する。
 */
test("受信 PUBLISH と同一チャンクに連結された複数の REQUEST_UPDATE も上限判定に数える", async () => {
  const errors: Error[] = [];
  const session = createSessionImpl({
    error: (error) => {
      errors.push(error);
    },
  });
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
  });
  // 自 endpoint が上限 1 を広告した状態にする
  session.localMaxRequestUpdates = 1;
  const merged = encodeIncomingRequestUpdateChunk([101n, 103n]);

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [merged],
      [],
      new WritableStream<Uint8Array>({}),
      "track",
      INCOMING_PUBLISH_REQUEST_ID,
      new Uint8Array(0),
      INCOMING_PUBLISH_NAMESPACE,
      "coalesce",
    ),
  );

  // 連結チャンクの 2 通目が処理され、TOO_MANY_REQUEST_UPDATES でセッションが閉じる
  assert.equal(internal.sessionState, "closed");
  assert.equal(errors.length, 1);
  assert.instanceOf(errors[0], SessionError);
  assert.equal((errors[0] as SessionError).code, SessionErrorCode.TOO_MANY_REQUEST_UPDATES);
});

/**
 * draft-ietf-moq-transport-23 §9.1.7 (MAX_REQUEST_UPDATES):
 * 未応答数の減算はチャンク単位で行うため、前のチャンクの REQUEST_UPDATE が次の
 * チャンクの判定に持ち越されてはならない。持ち越すと、上限内の 1 通でも
 * TOO_MANY_REQUEST_UPDATES で閉じてしまう。連結チャンク (先頭の PUBLISH に
 * REQUEST_UPDATE を 1 通連結) と、続く別チャンクの REQUEST_UPDATE で検証する。
 */
test("受信 PUBLISH の連結チャンクを跨いでも REQUEST_UPDATE の未応答数は持ち越されない", async () => {
  const errors: Error[] = [];
  const session = createSessionImpl({
    error: (error) => {
      errors.push(error);
    },
  });
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
  });
  // 自 endpoint が上限 1 を広告した状態にする
  session.localMaxRequestUpdates = 1;
  const firstUpdateChunk = encodeIncomingRequestUpdateChunk([101n]);
  const secondUpdateChunk = encodeIncomingRequestUpdateChunk([103n]);

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [firstUpdateChunk, secondUpdateChunk],
      [],
      new WritableStream<Uint8Array>({}),
      "track",
      INCOMING_PUBLISH_REQUEST_ID,
      new Uint8Array(0),
      INCOMING_PUBLISH_NAMESPACE,
      "coalesce-first",
    ),
  );

  // 各チャンクの REQUEST_UPDATE は 1 通ずつなので上限内に収まり、閉じない
  assert.equal(internal.sessionState, "connected");
  assert.equal(errors.length, 0);
  // チャンクの処理後に未応答数は破棄される
  assert.equal(session.receivedRequestUpdateCounts.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §6.4.2.2:
 * 連結が無い場合の既存挙動 (PUBLISH_DONE を送らない FIN は失敗扱い) が
 * 変わらないことを検証する回帰ガード。
 */
test("受信 PUBLISH と連結されていない FIN は PUBLISH_DONE 無しの失敗として通知される", async () => {
  const session = createSessionImpl();
  let endCalled = false;
  let notifiedError: Error | undefined;
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    end: () => {
      endCalled = true;
    },
    error: (error: Error) => {
      notifiedError = error;
    },
  });

  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream((controller) => {
      // PUBLISH の後に PUBLISH_DONE を送らず FIN する
      controller.close();
    }),
  );

  // 失敗扱いのエラーが通知され、end は通知されない
  assert.isFalse(endCalled);
  assert.isDefined(notifiedError);
  assert.equal(notifiedError!.message, FIN_WITHOUT_PUBLISH_DONE_MESSAGE);
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §9.5.2 / §4.2:
 * in-flight (REQUEST_OK 未受信) の更新がある状態で namespace の
 * unsubscribe() を呼ぶと、update() の Promise が reject され、pending エントリと
 * pendingPrefix が掃除されることを検証する。
 */
test("namespace の unsubscribe() で in-flight の update() が reject され pending が掃除される", async () => {
  const session = createSessionImpl();
  const sessionInternal = session as unknown as {
    namespaceSubscriptions: Map<
      bigint,
      {
        callbacks: object;
        state: "active" | "closed";
        namespacePrefix: string[];
        pendingPrefix?: string[];
        writer: WritableStreamDefaultWriter<Uint8Array>;
      }
    >;
    pendingRequestUpdate: Map<
      bigint,
      {
        resolve: () => void;
        reject: (err: Error) => void;
        targetRequestId: bigint;
      }
    >;
  };

  let abortCalled = false;
  const writable = new WritableStream<Uint8Array>({
    abort() {
      abortCalled = true;
    },
  });
  const entry = {
    callbacks: {},
    state: "active" as "active" | "closed",
    namespacePrefix: ["live"],
    pendingPrefix: ["live", "sports"],
    writer: writable.getWriter(),
  };
  sessionInternal.namespaceSubscriptions.set(1n, entry);

  let rejected: Error | undefined;
  sessionInternal.pendingRequestUpdate.set(200n, {
    resolve: () => {},
    reject: (err: Error) => {
      rejected = err;
    },
    targetRequestId: 1n,
  });

  const subscription = session.createNamespaceSubscription(1n);
  await subscription.unsubscribe();

  // update() の Promise が reject され、pending エントリと pendingPrefix が掃除される
  assert.isDefined(rejected);
  assert.equal(rejected!.message, REQUEST_UPDATE_STREAM_CLOSED_MESSAGE);
  assert.equal(sessionInternal.pendingRequestUpdate.size, 0);
  assert.isUndefined(entry.pendingPrefix);
  // draft-ietf-moq-transport-23 §4.2 / §6.4.2.3:
  // ストリームが RESET (writer.abort()) で解除され、エントリが削除される
  assert.equal(entry.state, "closed");
  assert.isTrue(abortCalled);
  assert.isFalse(sessionInternal.namespaceSubscriptions.has(1n));
});

/**
 * draft-ietf-moq-transport-23 §9.5.2 / §3.6:
 * tracks 側の unsubscribe() でも namespace 側と同様に、in-flight の update() の
 * Promise が reject され、pending エントリと pendingPrefix が掃除されることを
 * 検証する。
 */
test("tracks の unsubscribe() で in-flight の update() が reject され pending が掃除される", async () => {
  const session = createSessionImpl();
  const sessionInternal = session as unknown as {
    tracksSubscriptions: Map<bigint, TracksWriterSubscriptionEntryView>;
    pendingRequestUpdate: Map<
      bigint,
      {
        resolve: () => void;
        reject: (err: Error) => void;
        targetRequestId: bigint;
      }
    >;
  };

  const writable = new WritableStream<Uint8Array>();
  const entry = {
    callbacks: {},
    state: "active" as "active" | "closed",
    namespacePrefix: ["live"],
    pendingPrefix: ["live", "sports"],
    writer: writable.getWriter(),
  };
  sessionInternal.tracksSubscriptions.set(1n, entry);

  let rejected: Error | undefined;
  sessionInternal.pendingRequestUpdate.set(200n, {
    resolve: () => {},
    reject: (err: Error) => {
      rejected = err;
    },
    targetRequestId: 1n,
  });

  const subscription = session.createTracksSubscription(1n);
  await subscription.unsubscribe();

  assert.isDefined(rejected);
  assert.equal(rejected!.message, REQUEST_UPDATE_STREAM_CLOSED_MESSAGE);
  assert.equal(sessionInternal.pendingRequestUpdate.size, 0);
  assert.isUndefined(entry.pendingPrefix);
  assert.equal(entry.state, "closed");
  assert.isFalse(sessionInternal.tracksSubscriptions.has(1n));
});

/**
 * draft-ietf-moq-transport-23 §9.5.2:
 * update() を fire-and-forget (返り値を観測しない) で呼び、その後に
 * unsubscribe() した場合、update() の reject が unhandled rejection に
 * ならないことを検証する。
 */
test("namespace の update() を fire-and-forget で呼び出しても unsubscribe() による reject が未処理にならない", async () => {
  const session = createSessionImpl();
  const sessionInternal = session as unknown as {
    controlWriter: ControlStreamWriter;
    namespaceSubscriptions: Map<
      bigint,
      {
        callbacks: object;
        state: "active" | "closed";
        namespacePrefix: string[];
        pendingPrefix?: string[];
        writer: WritableStreamDefaultWriter<Uint8Array>;
      }
    >;
    pendingRequestUpdate: Map<
      bigint,
      {
        resolve: () => void;
        reject: (err: Error) => void;
        targetRequestId: bigint;
      }
    >;
  };
  sessionInternal.controlWriter = new ControlStreamWriter();
  const writable = new WritableStream<Uint8Array>();
  sessionInternal.namespaceSubscriptions.set(1n, {
    callbacks: {},
    state: "active",
    namespacePrefix: ["live"],
    writer: writable.getWriter(),
  });

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  nodeProcess.on("unhandledRejection", onUnhandled);
  try {
    const subscription = session.createNamespaceSubscription(1n);
    // fire-and-forget: 返り値の Promise を観測しない
    void subscription.update({ trackNamespacePrefix: ["live", "sports"] });
    // 応答が届かないまま unsubscribe() して update() の reject を発生させる。
    // unhandledRejection は reject 後のマイクロタスクで発火するため、50ms の
    // 壁時計待ちで確実に検出できる (CI 負荷を考慮した十分な余裕)。
    await subscription.unsubscribe();
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    assert.equal(unhandled.length, 0);
    // reject が実際に発生したこと、および掃除が行われたことを併せて検証する
    assert.equal(sessionInternal.pendingRequestUpdate.size, 0);
    assert.equal(sessionInternal.namespaceSubscriptions.has(1n), false);
  } finally {
    nodeProcess.off("unhandledRejection", onUnhandled);
  }
});

/**
 * draft-ietf-moq-transport-23 §9.5.2:
 * tracks 側の update() も namespace 側と同様に、fire-and-forget で呼び出して
 * も unsubscribe() の reject が unhandled rejection にならないことを検証する。
 */
test("tracks の update() を fire-and-forget で呼び出しても unsubscribe() による reject が未処理にならない", async () => {
  const session = createSessionImpl();
  const sessionInternal = session as unknown as {
    controlWriter: ControlStreamWriter;
    tracksSubscriptions: Map<bigint, TracksWriterSubscriptionEntryView>;
    pendingRequestUpdate: Map<
      bigint,
      {
        resolve: () => void;
        reject: (err: Error) => void;
        targetRequestId: bigint;
      }
    >;
  };
  sessionInternal.controlWriter = new ControlStreamWriter();
  const writable = new WritableStream<Uint8Array>();
  sessionInternal.tracksSubscriptions.set(1n, {
    callbacks: {},
    state: "active",
    namespacePrefix: ["live"],
    writer: writable.getWriter(),
  });

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  nodeProcess.on("unhandledRejection", onUnhandled);
  try {
    const subscription = session.createTracksSubscription(1n);
    // fire-and-forget: 返り値の Promise を観測しない
    void subscription.update({ trackNamespacePrefix: ["live", "sports"] });
    await subscription.unsubscribe();
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    assert.equal(unhandled.length, 0);
    assert.equal(sessionInternal.pendingRequestUpdate.size, 0);
    assert.equal(sessionInternal.tracksSubscriptions.has(1n), false);
  } finally {
    nodeProcess.off("unhandledRejection", onUnhandled);
  }
});

/**
 * draft-ietf-moq-transport-23 §2.4.1 (Track Naming):
 * "Each Track Name MUST contain at least one byte."
 * 送信 API は空の Track Name を、ストリーム生成・認証トークン予約・Request ID 消費より
 * 前に fail-fast する。
 */
test("送信 API: 空 Track Name はストリーム生成も Request ID 消費もせずに throw する", async () => {
  const { transport, getCreatedCount } = createCountingBidirectionalStreamTransport();
  const session = new SessionImpl(transport, {});
  const internals = session as unknown as { nextRequestId: bigint };
  const requestIdBefore = internals.nextRequestId;

  const attempts: (() => Promise<unknown>)[] = [
    () => session.subscribe(["live"], "", { object: () => {} }),
    () => session.fetch(["live"], "", {}, { object: () => {} }),
    () => session.trackStatus(["live"], ""),
    () => session.publish(["live"], "", {}),
  ];
  for (const attempt of attempts) {
    let thrown: Error | undefined;
    try {
      await attempt();
    } catch (error) {
      thrown = error instanceof Error ? error : new Error(String(error));
    }
    assert.isDefined(thrown);
    assert.isTrue(thrown!.message.includes("track name must not be empty"), thrown!.message);
  }

  // ストリームを開かず、Request ID も消費しない
  assert.equal(getCreatedCount(), 0);
  assert.equal(internals.nextRequestId, requestIdBefore);
});

/** Uint8Array 配列を連結するヘルパー */
/** SessionImpl.requestStreams のエントリ型 (テストから注入するための複製) */
interface RequestStreamEntry {
  stream: WebTransportBidirectionalStream;
  writer: WritableStreamDefaultWriter<Uint8Array>;
  controlReader: ControlStreamReader;
}

/** createFetchPriorityMismatchContext が返す検証用コンテキスト */
interface FetchPriorityMismatchContext {
  internal: {
    fetchers: Map<bigint, FetcherImpl>;
    requestStreams: Map<bigint, RequestStreamEntry>;
    handleIncomingStream(stream: ReadableStream<Uint8Array>): Promise<void>;
  };
  sessionError: { current: Error | undefined };
  receivedError: { current: Error | undefined };
  bidiCancelledReason: { current: string | undefined };
  dataCancelledReason: { current: string | undefined };
  enqueue: (data: Uint8Array) => void;
  run: () => Promise<void>;
}

/**
 * FETCH 応答で同一 Group・同一 Subgroup の Publisher Priority 不一致を検出した
 * 場合の処理を検証するためのコンテキストを構築する。
 *
 * draft-ietf-moq-transport-23 §12.1 (Malformed Tracks):
 * Malformed Track 検出時は「cancel any corresponding subscription or fetches
 * for that Track from that publisher」であり、セッションを閉じない。
 * draft-ietf-moq-transport-23 §3.2.4 (Fetch State Management):
 * キャンセル時は「It MUST send STOP_SENDING for the bidi request stream.」
 *
 * fetchers / requestStreams は FETCH 確立後の状態 (requestsSendRequest が FETCH の
 * 送信を終えて新規 bidi ストリームを requestStreams に登録済み) を直接再現して注入する。
 */
function createFetchPriorityMismatchContext(requestId: bigint): FetchPriorityMismatchContext {
  // セッションが誤って閉じたことを検出するため、error コールバックを記録する
  const sessionError: { current: Error | undefined } = { current: undefined };
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
  } as unknown as WebTransport;
  const session = new SessionImpl(transport, {
    error: (error) => {
      sessionError.current = error;
    },
  });

  const internal = session as unknown as {
    fetchers: Map<bigint, FetcherImpl>;
    requestStreams: Map<bigint, RequestStreamEntry>;
    handleIncomingStream(stream: ReadableStream<Uint8Array>): Promise<void>;
  };

  // error コールバックを記録する FetcherImpl
  const receivedError: { current: Error | undefined } = { current: undefined };
  const fetcher = new FetcherImpl(
    ["live"],
    "video",
    requestId,
    () => {},
    undefined,
    (error) => {
      receivedError.current = error;
    },
  );

  // fetch() 実装と同じ挙動になるよう onCancel を bidiCancelFetch に配線する
  // (fetch() 実装は this.cancelFetch を経由して bidiCancelFetch を呼ぶ)
  fetcher.onCancel = async () => {
    await bidiCancelFetch(asBidiSessionInternal(internal), fetcher);
  };

  // bidi リクエストストリーム (STOP_SENDING 検証用)
  const bidiCancelledReason: { current: string | undefined } = { current: undefined };
  const bidiReadable = new ReadableStream<Uint8Array>({
    cancel(reason) {
      bidiCancelledReason.current = reason as string;
    },
  });
  const bidiWritable = new WritableStream<Uint8Array>();
  const bidiStream = {
    readable: bidiReadable,
    writable: bidiWritable,
  } as unknown as WebTransportBidirectionalStream;
  const bidiWriter = bidiWritable.getWriter();

  internal.fetchers.set(requestId, fetcher);
  internal.requestStreams.set(requestId, {
    stream: bidiStream,
    writer: bidiWriter,
    controlReader: new ControlStreamReader(),
  });

  // FETCH データストリーム (受信データストリームの cancel を記録する)
  const dataCancelledReason: { current: string | undefined } = { current: undefined };
  let dataController!: ReadableStreamDefaultController<Uint8Array>;
  const dataStream = new ReadableStream<Uint8Array>({
    start(controller) {
      dataController = controller;
    },
    cancel(reason) {
      dataCancelledReason.current = reason as string;
    },
  });

  return {
    internal,
    sessionError,
    receivedError,
    bidiCancelledReason,
    dataCancelledReason,
    enqueue: (data: Uint8Array) => {
      dataController.enqueue(data);
    },
    run: () => internal.handleIncomingStream(dataStream),
  };
}

/**
 * 同一 Group・同一 Subgroup で Publisher Priority 不一致を含む FETCH データ
 * ストリームのチャンク列を構築する。
 *
 * draft-ietf-moq-transport-23 §12.1:
 * 先頭オブジェクト (Priority 100) の後に、同一 Group・同一 Subgroup で異なる
 * Priority (200) のオブジェクトを続ける。
 *
 * チャンク 1: FETCH ヘッダー + 先頭オブジェクト
 * チャンク 2: Priority 不一致のオブジェクト
 * 1 チャンク目でまとめて流すことも、2 チャンクに分割して流すこともできる。
 */
function buildPriorityMismatchFetchChunks(requestId: bigint): Uint8Array[] {
  // 先頭オブジェクト (Group 10, Subgroup 1, Priority 100)
  const first: FetchObjectFields = {
    serializationFlags: createFirstFetchObjectFlags(),
    groupId: 10n,
    subgroupId: 1n,
    objectId: 0n,
    publisherPriority: 100,
    payloadLength: 0n,
  };
  const firstEncoded = encodeFetchObjectFields(first);

  // コンテキスト (objectId delta 計算用) を先頭オブジェクトから求める
  const [, , firstContext] = decodeFetchObjectFields(firstEncoded, null, 0, true);

  // 同一 Group・同一 Subgroup で異なる Priority (200) のオブジェクト
  // Object ID は直前 + 1 なので Delta を省略する
  const second: FetchObjectFields = {
    serializationFlags:
      FetchSerializationFlags.SUBGROUP_SAME | FetchSerializationFlags.PRIORITY_PRESENT,
    objectId: 1n,
    publisherPriority: 200,
    payloadLength: 0n,
  };
  const secondEncoded = encodeFetchObjectFields(second, false, firstContext);

  return [
    concatUint8Arrays([encodeFetchHeader({ type: FetchHeaderType, requestId }), firstEncoded]),
    secondEncoded,
  ];
}

/**
 * Priority 不一致検出時の FETCH キャンセル処理の検証アサーション群
 *
 * セッション不閉鎖 / データストリーム打ち切り / bidi リクエストストリームへの
 * STOP_SENDING / fetchers・requestStreams からの削除 / error コールバック通知を
 * 一括で検証する。
 */
function assertFetchCancelledOnPriorityMismatch(ctx: FetchPriorityMismatchContext): void {
  // セッションは閉じない
  assert.isUndefined(ctx.sessionError.current);
  // 受信データストリームは STOP_SENDING 相当で打ち切られる
  assert.isDefined(ctx.dataCancelledReason.current);
  assert.isTrue(ctx.dataCancelledReason.current!.includes("malformed track"));
  // §3.2.4 の MUST に従い bidi リクエストストリームへ STOP_SENDING が送られる
  assert.equal(ctx.bidiCancelledReason.current, "fetch cancelled");
  // fetchers / requestStreams から削除される
  assert.equal(ctx.internal.fetchers.size, 0);
  assert.equal(ctx.internal.requestStreams.size, 0);
  // error コールバックが MalformedTrackError で呼ばれる
  assert.instanceOf(ctx.receivedError.current, MalformedTrackError);
  assert.match(
    // 直前に assert.instanceOf で MalformedTrackError を確認済みのため安全
    ctx.receivedError.current!.message,
    /malformed track: different priorities in same subgroup/,
  );
}

/**
 * draft-ietf-moq-transport-23 §3.2.4:
 * 「A subscriber keeps FETCH state until it cancels the request (see
 *  Section 6.4.2.3), receives FETCH_ERROR, or the FETCH data stream
 *  receives a FIN or is reset.」
 * FETCH データストリームの peer RESET_STREAM で、アプリの error コールバックが
 * 1 回だけ呼ばれ、正規化済み streamErrorCode が載り、fetcher が closed になって
 * fetchers から削除されることを検証する。セッションは閉じない。
 */
test("handleIncomingStream: FETCH データストリームの RESET_STREAM で fetcher が error 通知され state が破棄される", async () => {
  const requestId = 7n;
  const sessionError: { current: Error | undefined } = { current: undefined };
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
  } as unknown as WebTransport;
  const session = new SessionImpl(transport, {
    error: (error) => {
      sessionError.current = error;
    },
  });
  const internal = session as unknown as {
    fetchers: Map<bigint, FetcherImpl>;
    handleIncomingStream(stream: ReadableStream<Uint8Array>): Promise<void>;
  };
  const receivedErrors: Error[] = [];
  let ended = false;
  const fetcher = new FetcherImpl(
    ["live"],
    "video",
    requestId,
    () => {},
    () => {
      ended = true;
    },
    (error) => {
      receivedErrors.push(error);
    },
  );
  internal.fetchers.set(requestId, fetcher);

  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const dataStream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const runPromise = internal.handleIncomingStream(dataStream);
  controller.enqueue(encodeFetchHeader({ type: FetchHeaderType, requestId }));
  // peer の RESET_STREAM 相当: reader.read() を reject させる (CANCELLED = 0x1)
  controller.error(
    Object.assign(new Error("reset by peer"), { source: "stream", streamErrorCode: 0x1 }),
  );
  await runPromise;

  // error コールバックが 1 回だけ呼ばれ、FETCH データストリームの reset と分かる
  assert.equal(receivedErrors.length, 1);
  assert.include(receivedErrors[0].message, RESET_FETCH_DATA_STREAM_MESSAGE);
  assert.match(receivedErrors[0].message, /CANCELLED\(0x1\)/);
  assert.equal((receivedErrors[0] as Error & { streamErrorCode?: number }).streamErrorCode, 0x1);
  // reset では正常終了 (end) を通知しない
  assert.isFalse(ended);
  assert.equal(fetcher.state, "closed");
  assert.isFalse(internal.fetchers.has(requestId));
  assert.isUndefined(sessionError.current);
});

test.each([
  { cause: "ピアのリセット", reset: true, code: DataStreamErrorCode.CANCELLED },
  { cause: "受信バッファの超過", reset: false, code: DataStreamErrorCode.EXCESSIVE_LOAD },
])("FETCH_OK 待ちの FETCH を $cause で終了させる", async ({ reset, code }) => {
  const transport = createTestWebTransport();
  const session = new SessionImpl(transport.transport, {});
  session.controlWriter = new ControlStreamWriter();
  session.peerMaxAuthTokenCacheSize = 32n;
  if (!reset) session.dataStreamMaxBufferBytes = 1;
  const requestId = session.nextRequestId;
  const objects: MoqtObject[] = [];
  const fetchErrors: Error[] = [];
  let failure: (Error & { streamErrorCode?: number }) | undefined;
  const tokenAlias = 3n;
  const settled = session
    .fetch(
      ["live"],
      "video",
      {
        authorizationToken: {
          aliasType: AuthorizationTokenAliasType.REGISTER,
          tokenAlias,
          tokenType: 1n,
          tokenValue: Uint8Array.of(1),
        },
      },
      {
        object: (object) => objects.push(object),
        error: (error) => fetchErrors.push(error),
      },
    )
    .catch((error: Error) => {
      failure = error;
    });

  await waitForCondition(
    () => session.requestStreams.get(requestId)?.reader !== undefined,
    "FETCH 応答の読取待ちに入った",
  );
  const requestStream = transport.bidirectionalStreams[0]!;
  let dataController!: ReadableStreamDefaultController<Uint8Array>;
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      dataController = controller;
    },
  });
  const reading = session.handleIncomingStream(readable);
  try {
    // 制御応答の先頭 1 バイトだけが到着していても、ローカルのキャンセルで
    // 発生した done は、不完全なメッセージでの FIN として扱わない。
    requestStream.readableController.enqueue(encodeVarint(MessageType.REQUEST_OK));
    dataController.enqueue(buildInitialFillStreamChunk(requestId));
    if (reset) {
      await waitForCondition(
        () => session.fetcherReadyCallbacks.has(requestId),
        "データストリームが FETCH_OK を待っている",
      );
      dataController.error(
        Object.assign(new Error("fetch reset before response"), {
          source: "stream",
          streamErrorCode: code,
        }),
      );
    }
    await yieldToMacrotask();

    // 応答を待たずに fetch() を reject し、要求の両方向とバッファを解放する。
    assert.equal(failure?.streamErrorCode, code);
    assert.isFalse(session.pendingFetch.has(requestId));
    assert.isFalse(session.fetchers.has(requestId));
    assert.isFalse(session.fetcherReadyCallbacks.has(requestId));
    assert.isFalse(session.requestStreams.has(requestId));
    assert.equal(requestStream.cancelled.length, 1);
    assert.equal(requestStream.aborted.length, 1);
    assert.isFalse(readable.locked);
    assert.equal(session.dataStreamBufferedBytesTotal, 0);
    assert.isEmpty(objects);
    assert.isEmpty(fetchErrors);
    assert.equal(session.state, "connected");
    // FETCH_HEADER は要求が処理されたことを示すため、要求の失敗後も Alias を使える。
    const useRequestId = requestId + 2n;
    assert.isTrue(
      session.reserveAuthorizationTokenForSend(
        {
          aliasType: AuthorizationTokenAliasType.USE_ALIAS,
          tokenAlias,
        },
        useRequestId,
      ),
    );
    session.releaseAuthorizationTokenForSend(useRequestId);
  } finally {
    transport.resolveClosed();
    await settled;
    await reading;
  }
});

test.each([
  { termination: "アプリの cancel", cause: "cancel" },
  { termination: "要求ストリームの RESET_STREAM", cause: "reset" },
  { termination: "要求ストリームの STOP_SENDING", cause: "stop" },
  { termination: "Object コールバック内の cancel", cause: "callback" },
])("確立済み FETCH を $termination で終了すると受信中のデータも解放する", async ({ cause }) => {
  let requestWriterController!: WritableStreamDefaultController;
  const transport = createTestWebTransport({
    bidiSink: () => ({
      write(_data, controller) {
        requestWriterController = controller;
      },
    }),
  });
  const session = new SessionImpl(transport.transport, {});
  session.controlWriter = new ControlStreamWriter();
  const requestId = session.nextRequestId;
  let fetcher!: Fetcher;
  let endCount = 0;
  const objects: MoqtObject[] = [];
  const errors: Error[] = [];
  const fetching = session.fetch(
    ["live"],
    "video",
    { groupOrder: "Descending" },
    {
      object: (object) => {
        objects.push(object);
        if (cause === "callback") void fetcher.cancel();
      },
      end: () => {
        endCount++;
      },
      error: (error) => errors.push(error),
    },
  );
  await waitForCondition(
    () => session.requestStreams.get(requestId)?.reader !== undefined,
    "FETCH の応答を読み取り始めた",
  );
  const request = transport.bidirectionalStreams[0]!;
  request.readableController.enqueue(
    session.controlWriter.encode(
      MessageType.REQUEST_OK,
      encodeRequestOkPayload({
        type: MessageType.REQUEST_OK,
        parameters: [
          {
            type: MessageParameterType.LARGEST_OBJECT,
            value: encodeLocation({ group: 10n, object: 1n }),
          },
        ],
        trackProperties: [],
      }),
    ),
  );
  fetcher = await fetching;

  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let dataCancelCount = 0;
  const readable = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
    cancel() {
      dataCancelCount++;
    },
  });
  const receiving = session.handleIncomingStream(readable);
  try {
    if (cause === "callback") {
      // 1 個目の配送で cancel したら、同じチャンクにある次の Object の復号も止める。
      controller.enqueue(buildGroupOrderProbeFetchStream(requestId));
    } else {
      // チャンクの残りが来る前に要求を終了し、ローカルの done を途中の FIN と誤認しない。
      const parts = buildFetchStreamParts(requestId);
      controller.enqueue(
        concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.subarray(0, 4)]),
      );
      await yieldToMacrotask();
      assert.isAbove(session.dataStreamBufferedBytesTotal, 0);
      const error = Object.assign(new Error("要求ストリームを終了した"), {
        source: "stream",
        streamErrorCode: DataStreamErrorCode.CANCELLED,
      });
      if (cause === "reset") request.readableController.error(error);
      else if (cause === "stop") requestWriterController.error(error);
      else await fetcher.cancel();
    }
    await yieldToMacrotask();

    const peerCancelled = cause === "reset" || cause === "stop";
    assert.lengthOf(errors, peerCancelled ? 1 : 0);
    if (peerCancelled) assert.include(errors[0]!.message, RESET_REQUEST_STREAM_MESSAGE);
    assert.equal(endCount, 0);
    assert.equal(objects.length, cause === "callback" ? 1 : 0);
    assert.equal(session.statsObjectsReceivedViaFetch, objects.length);
    assert.equal(fetcher.state, "closed");
    assert.equal(dataCancelCount, 1);
    assert.isFalse(readable.locked);
    assert.equal(session.dataStreamBufferedBytesTotal, 0);
    assert.isFalse(session.fetchers.has(requestId));
    assert.isFalse(session.requestStreams.has(requestId));
    if (cause !== "reset") assert.lengthOf(request.cancelled, 1);
    if (cause !== "stop") assert.lengthOf(request.aborted, 1);
    assert.equal(session.state, "connected");
  } finally {
    controller.error(new Error("テストを終了した"));
    transport.resolveClosed();
    await receiving;
  }
});

/** createFetchContext が返す検証用コンテキスト */
interface FetchContext {
  sentFrames: Uint8Array[];
  objects: MoqtObject[];
  /** FETCH データストリームの FIN で呼ばれた終了通知の回数 */
  readonly endCallCount: number;
  startFetch: () => Promise<Fetcher>;
  enqueueFetchOk: (largestObject?: Location) => void;
  runFetchDataStream: (data: Uint8Array) => Promise<void>;
  /** 複数チャンクを順に流してから FIN する (チャンク境界と FIN の分離を検証する) */
  runFetchDataStreamChunks: (chunks: Uint8Array[]) => Promise<void>;
}

/**
 * session.fetch() の送信内容と成功応答の配線を検証するセッションを構築する
 *
 * draft-ietf-moq-transport-23 §9.19.8 (GROUP ORDER Parameter) / §11.4.1.1 (Flags):
 * FETCH 応答の Group ID は要求時に指定した Group Order で解釈する。GROUP_ORDER は
 * FETCH の OK 応答 (REQUEST_OK) に出現しないため、要求時の値が復号まで届いているかを
 * 実ストリームで確かめられるようにする。
 *
 * draft-ietf-moq-transport-23 §3.2 (Fetch) / §9.19.9 (LOCATION FILTER Parameter):
 * 送信する Location Filter と、応答の LARGEST_OBJECT から確定する終端を検証できる
 * よう、オプションと成功応答の LARGEST_OBJECT を指定できる。
 *
 * 送信した FETCH メッセージは、実 WebTransport が生成した双方向ストリームの
 * 実 WritableStream の sink が記録する。成功応答 (REQUEST_OK / FETCH_OK) は
 * 同じストリームの実 readable へ注入する。
 * 受信データストリームは incomingUnidirectionalStreams の受信ループを経由せず、
 * SessionImpl.handleIncomingStream を直接呼んで注入する。
 */
function createFetchContext(options: FetchOptions = {}): FetchContext {
  // 双方向ストリームは実 WebTransport から取得し、write は実 WritableStream の
  // sink が記録する (WritableStreamDefaultWriter を偽装しない)
  const testTransport = createTestWebTransport();
  const session = new SessionImpl(testTransport.transport, {});
  const controlWriter = new ControlStreamWriter();
  session.controlWriter = controlWriter;

  const objects: MoqtObject[] = [];
  // FETCH データストリームの FIN で呼ばれた終了通知の回数
  let endCallCount = 0;

  /**
   * FETCH 要求の双方向ストリーム (session.fetch() が生成した実ストリーム)
   */
  const requestStream = (): TestBidirectionalStream => {
    const created = testTransport.bidirectionalStreams[0];
    assert.isDefined(created);
    return created!;
  };

  /**
   * データストリームへチャンク列を流してから FIN する
   *
   * チャンク境界と FIN を分けて注入できるようにする。FIN はデータストリームの
   * 終了だけを意味し、Track の終端 (End of Track indicator) とは独立である。
   */
  const runFetchDataStreamChunks = async (chunks: Uint8Array[]): Promise<void> => {
    const dataStream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    await (
      session as unknown as {
        handleIncomingStream(stream: ReadableStream<Uint8Array>): Promise<void>;
      }
    ).handleIncomingStream(dataStream);
  };

  return {
    // 値コピーではなく getter で返す (startFetch 後のストリーム生成を反映する)
    get sentFrames(): Uint8Array[] {
      return requestStream().written;
    },
    objects,
    get endCallCount(): number {
      return endCallCount;
    },
    startFetch: () =>
      session.fetch(["live"], "video", options, {
        object: (object) => {
          objects.push(object);
        },
        end: () => {
          endCallCount++;
        },
      }),
    enqueueFetchOk: (largestObject?: Location) => {
      // 成功応答 (REQUEST_OK / FETCH_OK) に LARGEST_OBJECT を載せる (§9.19.17)。
      // 開端の要求 (フィルタなし / 0x00 / 0x02) では LARGEST_OBJECT が要求 End
      // そのものであり必須であり、これと要求範囲から endLocation が確定する (§3.2)。
      const resolvedLargestObject = largestObject ?? { group: 10n, object: 1n };
      requestStream().readableController.enqueue(
        controlWriter.encode(
          MessageType.REQUEST_OK,
          encodeRequestOkPayload({
            type: MessageType.REQUEST_OK,
            parameters: [
              {
                type: MessageParameterType.LARGEST_OBJECT,
                value: encodeLocation(resolvedLargestObject),
              },
            ],
            trackProperties: [],
          }),
        ),
      );
    },
    runFetchDataStream: (data: Uint8Array): Promise<void> => runFetchDataStreamChunks([data]),
    runFetchDataStreamChunks,
  };
}

/**
 * session.fetch() が送った FETCH メッセージをデコードする
 *
 * 制御メッセージと同一のフレーム形式 (Type (vi64) + Message Length (vi64) + Payload)
 * をほどいて FETCH ペイロードをデコードし、FETCH データストリームの FETCH_HEADER が
 * 運ぶ Request ID と、送信した GROUP_ORDER を検証できるようにする
 * (draft-ietf-moq-transport-23 §9)。
 */
function decodeSentFetch(frame: Uint8Array): Fetch {
  const [type, typeConsumed] = decodeVarint(frame, 0);
  assert.equal(Number(type), MessageType.FETCH);
  const [length, lengthConsumed] = decodeVarint(frame, typeConsumed);
  const payload = frame.slice(
    typeConsumed + lengthConsumed,
    typeConsumed + lengthConsumed + Number(length),
  );
  return decodeFetchPayload(payload);
}

/**
 * session.fetch() が送った FETCH から GROUP_ORDER パラメータの値 (uint8) を取り出す
 */
function findSentGroupOrderValue(fetch: Fetch): Uint8Array | undefined {
  return fetch.parameters.find((parameter) => parameter.type === MessageParameterType.GROUP_ORDER)
    ?.value;
}

/**
 * Group ID が減少する 2 件の Object を含む FETCH データストリームを構築する
 *
 * 先頭 Object は Group 10 を絶対値で書き、2 件目は Group 7 を Descending の式で
 * 書く (delta = 10 - 7 - 1 = 2)。同じワイヤを Ascending の式で読むと 13、
 * Descending の式で読むと 7 になるため、Group Order が復号まで配線されているかを
 * 1 本のストリームで判定できる。delta を 0 以外にすることで、符号だけでなく
 * 「delta + 1」の計算そのものも検証できる。
 */
function buildGroupOrderProbeFetchStream(requestId: bigint): Uint8Array {
  const first: FetchObjectFields = {
    serializationFlags: createFirstFetchObjectFlags(),
    groupId: 10n,
    subgroupId: 0n,
    objectId: 0n,
    publisherPriority: 100,
    payloadLength: 0n,
  };
  const firstEncoded = encodeFetchObjectFields(first);
  // 2 件目の delta 計算に使うコンテキストを先頭 Object のワイヤから求める
  const [, , firstContext] = decodeFetchObjectFields(firstEncoded, null, 0, true);

  const second: FetchObjectFields = {
    serializationFlags:
      FetchSerializationFlags.SUBGROUP_SAME | FetchSerializationFlags.GROUP_ID_PRESENT,
    groupId: 7n,
    payloadLength: 0n,
  };
  const secondEncoded = encodeFetchObjectFields(second, false, firstContext, GroupOrder.DESCENDING);

  return concatUint8Arrays([
    encodeFetchHeader({ type: FetchHeaderType, requestId }),
    firstEncoded,
    secondEncoded,
  ]);
}

/**
 * draft-ietf-moq-transport-23 §11.4.1.1 (Flags):
 * FETCH 応答の Group ID は要求時の Group Order で解釈する。
 * session.fetch() に Descending を指定した場合、同じワイヤでも 2 件目以降の
 * Group ID が Descending の式 (prior - (delta + 1)) で復号されることを検証する。
 */
test("fetch: groupOrder Descending が FETCH 応答の Group ID 復号に反映される", async () => {
  const context = createFetchContext({ groupOrder: "Descending" });

  const fetchPromise = context.startFetch();
  // FETCH メッセージの送信を待ち、ワイヤに出た GROUP_ORDER と Request ID を取得する
  await waitForMacrotask();
  assert.equal(context.sentFrames.length, 1);
  const sentFetch = decodeSentFetch(context.sentFrames[0] ?? new Uint8Array(0));
  // 要求した Descending が GROUP_ORDER パラメータ (0x22) の値 0x02 として載る
  assert.deepEqual(findSentGroupOrderValue(sentFetch), new Uint8Array([0x02]));
  // データと FIN が両方先に届いても、応答で要求範囲が確定するまで保留する。
  const dataDone = context.runFetchDataStream(buildGroupOrderProbeFetchStream(sentFetch.requestId));
  await yieldToMacrotask();
  assert.isEmpty(context.objects);
  assert.equal(context.endCallCount, 0);

  // §3.2.1: 要求に対応するストリームは 1 本。重複したストリームは応答を待たず終了する。
  let duplicateEnded = false;
  const duplicateDone = context
    .runFetchDataStream(buildInitialFillStreamChunk(sentFetch.requestId))
    .then(() => {
      duplicateEnded = true;
    });
  await yieldToMacrotask();
  const endedBeforeResponse = duplicateEnded;
  context.enqueueFetchOk();
  await fetchPromise;
  await dataDone;
  await duplicateDone;
  assert.isTrue(endedBeforeResponse);

  // 先頭 Object は絶対値で Group 10 / Object 0
  assert.equal(context.objects.length, 2);
  assert.equal(context.objects[0]?.groupId, 10n);
  assert.equal(context.objects[0]?.objectId, 0n);
  // 2 件目は Descending の式で 10 - (2 + 1) = 7
  assert.equal(context.objects[1]?.groupId, 7n);
  assert.equal(context.objects[1]?.objectId, 1n);
  assert.equal(context.endCallCount, 1);
});

/** End of Group / End of Track indicator の Flags だけのワイヤを組み立てる */
function fetchStreamEndWire(flags: number): Uint8Array {
  return encodeFetchObjectFields({ serializationFlags: flags, payloadLength: 0n });
}

/**
 * FETCH データストリームのチャンクを組み立てる
 *
 * 実 Object を 1 件 (Group 10 / Object 0 / Payload 2 バイト) 含む末尾に、
 * End of Group / End of Track indicator を別チャンクとして続けられる形で返す。
 * チャンク境界と FIN の位置をテストごとに変えられるようにする。
 */
function buildFetchStreamEndChunks(requestId: bigint): {
  objectChunk: Uint8Array;
  endOfGroup: Uint8Array;
  endOfTrack: Uint8Array;
} {
  const first: FetchObjectFields = {
    serializationFlags: createFirstFetchObjectFlags(),
    groupId: 10n,
    subgroupId: 0n,
    objectId: 0n,
    publisherPriority: 100,
    payloadLength: 2n,
  };
  return {
    objectChunk: concatUint8Arrays([
      encodeFetchHeader({ type: FetchHeaderType, requestId }),
      encodeFetchObjectFields(first),
      new Uint8Array([0xaa, 0xbb]),
    ]),
    endOfGroup: fetchStreamEndWire(FetchSerializationFlags.END_OF_GROUP),
    endOfTrack: fetchStreamEndWire(FetchSerializationFlags.END_OF_TRACK),
  };
}

/**
 * draft-ietf-moq-transport-23 §11.4.1 (Fetch Header) Table 8 / §11.4.2.2:
 * End of Track indicator (0x81) を受理すると Fetcher.endOfTrack が true になる。
 * indicator は Object ではないためオブジェクトコールバックへ配送されず、
 * データストリームの FIN とは独立に通知される。応答受理時に確定した endLocation
 * (範囲上限) は書き換えない。
 */
test("fetch: End of Track indicator で endOfTrack が true になり FIN と区別される", async () => {
  const context = createFetchContext();
  const fetchPromise = context.startFetch();
  await waitForMacrotask();
  const sentFetch = decodeSentFetch(context.sentFrames[0] ?? new Uint8Array(0));
  context.enqueueFetchOk();
  const fetcher = await fetchPromise;

  const chunks = buildFetchStreamEndChunks(sentFetch.requestId);
  // 実 Object → End of Group → End of Track を 1 チャンクで流し、その後に FIN する
  await context.runFetchDataStream(
    concatUint8Arrays([chunks.objectChunk, chunks.endOfGroup, chunks.endOfTrack]),
  );

  // indicator は配送されず、実 Object 1 件だけが届く
  assert.equal(context.objects.length, 1);
  assert.equal(context.objects[0]?.groupId, 10n);
  assert.equal(context.objects[0]?.objectId, 0n);
  // End of Track の受理で Track の終端を確認済みになる
  assert.isTrue(fetcher.endOfTrack);
  // FIN はデータストリームの終了として別に通知される
  assert.equal(context.endCallCount, 1);
  assert.equal(fetcher.state, "closed");
  // 応答受理時に確定した範囲上限は実 Object の終端で書き換えない
  assert.deepEqual(fetcher.endLocation, { group: 10n, object: 1n });
});

/**
 * draft-ietf-moq-transport-23 §11.4.2.2:
 * indicator がチャンク末尾にあり、FIN がさらに別チャンクの場合でも、復号文脈を
 * 引き継いで受理し、その後の FIN で終了通知だけが行われることを検証する。
 */
test("fetch: indicator がチャンク末尾で FIN が別チャンクでも endOfTrack になる", async () => {
  const context = createFetchContext();
  const fetchPromise = context.startFetch();
  await waitForMacrotask();
  const sentFetch = decodeSentFetch(context.sentFrames[0] ?? new Uint8Array(0));
  context.enqueueFetchOk();
  const fetcher = await fetchPromise;

  const chunks = buildFetchStreamEndChunks(sentFetch.requestId);
  // チャンク 1: 実 Object の末尾。チャンク 2: End of Group で終わる。
  // チャンク 3: End of Track。その後の FIN は別の read になる。
  await context.runFetchDataStreamChunks([
    chunks.objectChunk,
    chunks.endOfGroup,
    chunks.endOfTrack,
  ]);

  assert.equal(context.objects.length, 1);
  assert.isTrue(fetcher.endOfTrack);
  assert.equal(context.endCallCount, 1);
  assert.deepEqual(fetcher.endLocation, { group: 10n, object: 1n });
});

/**
 * draft-ietf-moq-transport-23 §11.4.1 (Fetch Header) Table 8 / §11.4.2.2:
 * 単なる FETCH FIN では Fetcher.endOfTrack を変更しない。FIN はデータストリームの
 * 終了だけを意味し、Track の終端を宣言しない。
 */
test("fetch: End of Track indicator なしの FIN では endOfTrack は false のまま", async () => {
  const context = createFetchContext();
  const fetchPromise = context.startFetch();
  await waitForMacrotask();
  const sentFetch = decodeSentFetch(context.sentFrames[0] ?? new Uint8Array(0));
  context.enqueueFetchOk();
  const fetcher = await fetchPromise;

  const chunks = buildFetchStreamEndChunks(sentFetch.requestId);
  // 実 Object だけを流して FIN する (End of Track indicator は送らない)
  await context.runFetchDataStreamChunks([chunks.objectChunk]);

  assert.equal(context.objects.length, 1);
  assert.isFalse(fetcher.endOfTrack);
  assert.equal(context.endCallCount, 1);
  assert.equal(fetcher.state, "closed");
});

/**
 * draft-ietf-moq-transport-23 §9.19.8 (GROUP ORDER Parameter):
 * GROUP_ORDER を省略した FETCH は Ascending として復号する。
 * Descending の検証と同一のワイヤを流し、2 件目以降の Group ID が
 * Ascending の式 (prior + delta + 1) で復号されることを検証する。
 */
test("fetch: groupOrder 省略時は Ascending として FETCH 応答の Group ID を復号する", async () => {
  const context = createFetchContext();

  const fetchPromise = context.startFetch();
  await waitForMacrotask();
  assert.equal(context.sentFrames.length, 1);
  const sentFetch = decodeSentFetch(context.sentFrames[0] ?? new Uint8Array(0));
  // 省略時は GROUP_ORDER パラメータを送らない (ピアは Ascending で応答する)
  assert.isUndefined(findSentGroupOrderValue(sentFetch));
  context.enqueueFetchOk();
  await fetchPromise;

  await context.runFetchDataStream(buildGroupOrderProbeFetchStream(sentFetch.requestId));

  // 先頭 Object は絶対値で Group 10 / Object 0
  assert.equal(context.objects.length, 2);
  assert.equal(context.objects[0]?.groupId, 10n);
  assert.equal(context.objects[0]?.objectId, 0n);
  // 2 件目は Ascending の式で 10 + 2 + 1 = 13
  assert.equal(context.objects[1]?.groupId, 13n);
  assert.equal(context.objects[1]?.objectId, 1n);
});

/**
 * draft-ietf-moq-transport-23 §3.2 (Fetch) / §9.19.9 (LOCATION FILTER Parameter):
 * 絶対指定 (0x04) の Location Filter は FETCH として送信でき、ワイヤには
 * 指定どおりの Location Filter が載る。応答の LARGEST_OBJECT が要求範囲内なら、
 * endLocation はその位置に確定する (§3.2)。
 */
test("fetch: 絶対指定の Location Filter を送信し、要求範囲内の LARGEST_OBJECT で終端を確定する", async () => {
  const filter = {
    startGroup: 3n,
    startObject: 0n,
    endGroupDelta: 2n,
    endObject: 5n,
  };
  const context = createFetchContext({ filter });

  const fetchPromise = context.startFetch();
  await waitForMacrotask();
  assert.equal(context.sentFrames.length, 1);
  const sentFetch = decodeSentFetch(context.sentFrames[0] ?? new Uint8Array(0));

  // 0x04 (Absolute Range) の絶対指定がそのままワイヤに載る
  const locationFilter = sentFetch.parameters.find(
    (parameter) => parameter.type === MessageParameterType.LOCATION_FILTER,
  );
  assert.isDefined(locationFilter);
  assert.deepEqual(decodeLocationFilterParameter(locationFilter!), filter);

  // 要求範囲 {3,0}..{5,5} の内側にある LARGEST_OBJECT を返す
  context.enqueueFetchOk({ group: 4n, object: 1n });
  const fetcher = await fetchPromise;

  assert.deepEqual(fetcher.endLocation, { group: 4n, object: 1n });
  assert.isFalse(fetcher.endOfTrack);
});

/**
 * draft-ietf-moq-transport-23 §3.2 (Fetch):
 * "Otherwise, the response ends at the requested End Location."
 * 絶対指定の FETCH で LARGEST_OBJECT が要求 End より後ろにある場合、
 * endLocation は要求 End ({StartGroup + EndGroupDelta, EndObject}) に確定する。
 */
test("fetch: 要求範囲外の LARGEST_OBJECT では要求 End を endLocation にする", async () => {
  const filter = {
    startGroup: 3n,
    startObject: 0n,
    endGroupDelta: 2n,
    endObject: 5n,
  };
  const context = createFetchContext({ filter });

  const fetchPromise = context.startFetch();
  await waitForMacrotask();
  // 要求 End {5,5} より後ろにある LARGEST_OBJECT を返す
  context.enqueueFetchOk({ group: 6n, object: 0n });
  const fetcher = await fetchPromise;

  assert.deepEqual(fetcher.endLocation, { group: 5n, object: 5n });
});

/**
 * 制御ストリーム読み取りループ (startControlMessageLoop) を検証するための
 * セッションを構築する。
 */
function createControlLoopContext(controlMessageTimeoutMs = 10_000): {
  session: SessionImpl;
  sessionError: { current: Error | undefined };
  closeCalls: WebTransportCloseInfo[];
  errorControl: (error: unknown) => void;
  enqueue: (data: Uint8Array) => void;
  start: () => void;
  setSessionState: (state: string) => void;
} {
  const sessionError: { current: Error | undefined } = { current: undefined };
  const closeCalls: WebTransportCloseInfo[] = [];
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    close: (info?: WebTransportCloseInfo): void => {
      if (info !== undefined) {
        closeCalls.push(info);
      }
    },
  } as unknown as WebTransport;
  const session = new SessionImpl(transport, {
    error: (error) => {
      sessionError.current = error;
    },
  });
  const internal = session as unknown as {
    sessionState: string;
    controlReceiveStream?: ReadableStream<Uint8Array>;
    controlReader?: ControlStreamReader;
    controlMessageTimeoutMs: number;
    startControlMessageLoop(): void;
  };
  // initialize() を経由せずタイムアウト値だけを差し替える
  internal.controlMessageTimeoutMs = controlMessageTimeoutMs;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  internal.controlReceiveStream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  internal.controlReader = new ControlStreamReader();
  internal.sessionState = "connected";
  return {
    session,
    sessionError,
    closeCalls,
    errorControl: (error) => {
      controller.error(error);
    },
    enqueue: (data) => {
      controller.enqueue(data);
    },
    start: () => internal.startControlMessageLoop(),
    setSessionState: (state) => {
      internal.sessionState = state;
    },
  };
}

/**
 * draft-ietf-moq-transport-23 §12.2:
 * CONTROL_MESSAGE_TIMEOUT (0x11) は「ピアが制御メッセージへの応答に時間を
 * かけすぎた」ことを示す。制御メッセージの Length が宣言されたまま本体が
 * 揃わない状態を保持し続けるピアを、期限で打ち切る。
 */
test("startControlMessageLoop: 半端な制御メッセージは CONTROL_MESSAGE_TIMEOUT で閉じる", async () => {
  const ctx = createControlLoopContext(20);
  ctx.start();
  // Type (0x40) + Message Length 宣言 5 (vi64 の [0x05]) + 本体 1 バイトのみの半端なメッセージ
  ctx.enqueue(new Uint8Array([0x40, 0x05, 0xaa]));
  await new Promise((resolve) => {
    setTimeout(resolve, 80);
  });

  assert.isDefined(ctx.sessionError.current);
  assert.instanceOf(ctx.sessionError.current, SessionError);
  assert.equal(
    (ctx.sessionError.current as SessionError).code,
    SessionErrorCode.CONTROL_MESSAGE_TIMEOUT,
  );
  assert.isTrue(ctx.sessionError.current!.message.includes("control message timed out"));
});

/**
 * draft-ietf-moq-transport-23 §12.2:
 * 半端なメッセージが解消したら期限を解除する。後続で完結したメッセージは
 * 通常どおり処理され、タイムアウトで閉じない。
 */
test("startControlMessageLoop: 分割到着した制御メッセージはタイムアウトしない", async () => {
  const ctx = createControlLoopContext(60);
  ctx.start();
  // GOAWAY (0x10) + Message Length 宣言 2 (vi64 の [0x02]) + 本体を 1 バイトずつ分割して送る。
  // 本体は New Session URI Length 0 + Timeout 0 の正当な GOAWAY payload。
  ctx.enqueue(new Uint8Array([0x10, 0x02]));
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  ctx.enqueue(new Uint8Array([0x00]));
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  ctx.enqueue(new Uint8Array([0x00]));
  await new Promise((resolve) => {
    setTimeout(resolve, 80);
  });

  // バッファが空になった時点で期限が解除されているため閉じない
  assert.isUndefined(ctx.sessionError.current);
});

/**
 * draft-ietf-moq-transport-23 §6.3:
 * 「A control stream MUST NOT be closed at the underlying transport layer
 *  during the session's lifetime.  If the control stream is closed, the peer
 *  MUST close the session with CLOSED_CONTROL_STREAM.」
 * 制御ストリームの RESET_STREAM でセッションが CLOSED_CONTROL_STREAM で閉じる。
 */
test("startControlMessageLoop: 制御ストリームの RESET_STREAM で CLOSED_CONTROL_STREAM でセッションが閉じる", async () => {
  const ctx = createControlLoopContext();
  ctx.start();
  ctx.errorControl(Object.assign(new Error("reset by peer"), { source: "stream" }));
  await waitForMacrotask();

  const currentSessionError = ctx.sessionError.current;
  assert.instanceOf(currentSessionError, SessionError);
  assert.equal(currentSessionError.code, SessionErrorCode.CLOSED_CONTROL_STREAM);
  // 通知だけでなくセッション終了まで到達していること
  assert.equal(ctx.session.state, "closed");
  assert.equal(ctx.closeCalls.length, 1);
  assert.equal(ctx.closeCalls[0]?.closeCode, SessionErrorCode.CLOSED_CONTROL_STREAM);
});

/**
 * draft-ietf-moq-transport-23 §6.3:
 * 既に閉じたセッションで制御ストリームの read が reject しても誤って
 * callbacks.error を呼ばない。
 */
test("startControlMessageLoop: 既に閉じたセッションでは RESET_STREAM で callbacks.error を呼ばない", async () => {
  const ctx = createControlLoopContext();
  ctx.start();
  ctx.setSessionState("closed");
  ctx.errorControl(Object.assign(new Error("reset by peer"), { source: "stream" }));
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

  assert.isUndefined(ctx.sessionError.current);
});

/**
 * draft-ietf-moq-transport-23 §6.3 / §6.6:
 * セッション終了起源 (source: "session") の read 失敗は INTERNAL_ERROR に
 * 昇格せず、callbacks.error も呼ばない。
 */
test('startControlMessageLoop: source: "session" の read 失敗では昇格も通知も行わない', async () => {
  const ctx = createControlLoopContext();
  ctx.start();
  ctx.errorControl(Object.assign(new Error("transport closed"), { source: "session" }));
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

  assert.isUndefined(ctx.sessionError.current);
});

/**
 * draft-ietf-moq-transport-23 §6.3:
 * アプリコールバック (callbacks.goaway 等) の throw ではセッションを閉じない。
 * 制御メッセージ処理は読み取りループの try 内にあるため throw は catch に
 * 到達するが、ピア起因ではないため INTERNAL_ERROR に昇格させない。
 */
test("startControlMessageLoop: アプリコールバックの throw ではセッションを閉じない", async () => {
  const sessionError: { current: Error | undefined } = { current: undefined };
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
  } as unknown as WebTransport;
  const session = new SessionImpl(transport, {
    goaway: () => {
      throw new Error("goaway コールバックが失敗した");
    },
    error: (error) => {
      sessionError.current = error;
    },
  });
  const internal = session as unknown as {
    sessionState: SessionState;
    controlReceiveStream?: ReadableStream<Uint8Array>;
    controlReader?: ControlStreamReader;
    startControlMessageLoop(): void;
  };
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  internal.controlReceiveStream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  internal.controlReader = new ControlStreamReader();
  internal.sessionState = "connected";
  internal.startControlMessageLoop();

  // GOAWAY を流して goaway コールバックの throw を制御ループの catch に到達させる
  const goawayPayload = encodeGoawayPayload({
    type: MessageType.GOAWAY,
    newSessionUri: "moqt://new.example.com",
    timeout: 0n,
  });
  controller.enqueue(new ControlStreamWriter().encode(MessageType.GOAWAY, goawayPayload));
  await yieldToMacrotask();

  // セッションは INTERNAL_ERROR に昇格しない (callbacks.error にはアプリ例外が渡る)
  const currentSessionError = sessionError.current;
  assert.instanceOf(currentSessionError, Error);
  assert.notInstanceOf(currentSessionError, SessionError);
  assert.equal(currentSessionError.message, "goaway コールバックが失敗した");
});

/**
 * 完了条件: 制御ストリームの GOAWAY の新しい Session URI がアプリの goaway
 * コールバックへそのまま渡る。
 */
test("startControlMessageLoop: GOAWAY の新しい Session URI を goaway コールバックへ渡す", async () => {
  const goawayUris: string[] = [];
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
  } as unknown as WebTransport;
  const session = new SessionImpl(transport, {
    goaway: (newSessionUri) => {
      goawayUris.push(newSessionUri);
    },
  });
  const internal = session as unknown as {
    sessionState: SessionState;
    controlReceiveStream?: ReadableStream<Uint8Array>;
    controlReader?: ControlStreamReader;
    startControlMessageLoop(): void;
  };
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  internal.controlReceiveStream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  internal.controlReader = new ControlStreamReader();
  internal.sessionState = "connected";
  internal.startControlMessageLoop();

  const goawayPayload = encodeGoawayPayload({
    type: MessageType.GOAWAY,
    newSessionUri: "moqt://new.example.com",
    timeout: 0n,
  });
  controller.enqueue(new ControlStreamWriter().encode(MessageType.GOAWAY, goawayPayload));
  await yieldToMacrotask();

  assert.deepEqual(goawayUris, ["moqt://new.example.com"]);
});

/**
 * draft-ietf-moq-transport-23 §12.1:
 * FETCH 応答で同一 Group・同一 Subgroup の Publisher Priority 不一致を検出しても
 * セッションが閉じず、対象 FETCH がキャンセルされることを検証する。
 *
 * - 受信データストリームは STOP_SENDING 相当 (cancelStreamQuiet) で打ち切られる
 * - draft-ietf-moq-transport-23 §3.2.4 の MUST に従い、bidi リクエストストリームへ
 *   STOP_SENDING (readable.cancel) が送られる
 * - fetchers / requestStreams から削除される
 * - error コールバックが MalformedTrackError で呼ばれる
 *
 * この検証は fetch() で登録された FETCH に適用される。fetch() は
 * requestsSendRequest で新規 bidi ストリームを開き、送信の完了後に requestStreams に
 * 登録するため (§9.11「A subscriber sends FETCH as the first message on a new
 * bidi stream」)、FETCH のデータストリームで検出した場合は
 * §3.2.4 の MUST どおり bidi リクエストストリームへ STOP_SENDING が送られる
 * (この判断を本テストで固定する)。
 */
test("FETCH 応答の Priority 不一致でセッションは閉じず FETCH がキャンセルされ error コールバックが呼ばれる", async () => {
  const requestId = 1n;
  const ctx = createFetchPriorityMismatchContext(requestId);
  const chunks = buildPriorityMismatchFetchChunks(requestId);

  // ヘッダー + 先頭オブジェクト + 不一致オブジェクトを 1 チャンクで流し込む
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays(chunks));
  await handlePromise;

  assertFetchCancelledOnPriorityMismatch(ctx);
});

/**
 * draft-ietf-moq-transport-23 §12.1:
 * Priority 不一致のオブジェクトが 2 チャンク目 (fetchContext を永続化してから)
 * で検出される場合も、セッションは閉じず FETCH がキャンセルされることを検証する。
 *
 * FETCH オブジェクトは prior context を参照するシリアライゼーションフラグを持つため、
 * デコードコンテキストはチャンクを跨いで永続化される。不一致の検出がチャンク境界の
 * どちら側でも同じキャンセル経路を通ることを固定する。
 */
test("FETCH 応答の Priority 不一致 (2 チャンク分割) でも FETCH がキャンセルされ error コールバックが呼ばれる", async () => {
  const requestId = 1n;
  const ctx = createFetchPriorityMismatchContext(requestId);
  const chunks = buildPriorityMismatchFetchChunks(requestId);

  // ヘッダー + 先頭オブジェクトと不一致オブジェクトを別チャンクに分割して流し込む
  const handlePromise = ctx.run();
  for (const chunk of chunks) {
    ctx.enqueue(chunk);
  }
  await handlePromise;

  assertFetchCancelledOnPriorityMismatch(ctx);
});

/**
 * draft-ietf-moq-transport-23 §3.7 / §12.1:
 * Mandatory Track Property (0x4000-0x7FFF) を含む Object Property を持つ FETCH
 * Object の受信は malformed Track の検出に当たる。decodeFetchObjectFields の
 * 単体テストは存在するが、session レベルの handleMalformedFetchTrack 経路
 * (fetcher の cancel・セッションは閉じない) を通す結合テストが無かった。
 */
test("FETCH データストリーム: Mandatory Track Property で FETCH を cancel しセッションを閉じない", async () => {
  const requestId = 1n;
  const ctx = createFetchPriorityMismatchContext(requestId);

  // 先頭 Object の Object Property に Mandatory Track Property を含める
  const properties = encodeProperties([{ id: 0x4000n, value: 0n }]);
  const parts = buildFetchStreamParts(requestId, properties);

  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload]));
  await handlePromise;
  // cross-cancel は fire-and-forget のため到達を待つ
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

  // セッションは閉じない
  assert.isUndefined(ctx.sessionError.current);
  // 受信データストリームは STOP_SENDING 相当で打ち切られる
  assert.isDefined(ctx.dataCancelledReason.current);
  assert.isTrue(ctx.dataCancelledReason.current!.includes("malformed track"));
  // draft-ietf-moq-transport-23 §3.2.4 の MUST に従い bidi リクエストストリームへ
  // STOP_SENDING が送られる
  assert.equal(ctx.bidiCancelledReason.current, "fetch cancelled");
  // fetchers / requestStreams から削除される
  assert.equal(ctx.internal.fetchers.size, 0);
  assert.equal(ctx.internal.requestStreams.size, 0);
  // error コールバックが MalformedTrackError で呼ばれる
  assert.instanceOf(ctx.receivedError.current, MalformedTrackError);
});

// ============================================================================
// データストリームの FIN 時の未完成 Object 検証 (§11.3)
// ============================================================================

/** 受信データストリーム (Subgroup / Fetch) 1 本分の操作 */
interface DataStreamHandle {
  /** 受信方向が cancel されたか (STOP_SENDING 相当の打ち切りの検証用) */
  isCancelled: () => boolean;
  /** cancel の reason (打ち切りの診断内容の検証用) */
  cancelReasons: unknown[];
  enqueue: (data: Uint8Array) => void;
  fin: () => void;
  /** peer 起点のストリーム reset (RESET_STREAM 相当) を再現する */
  reset: (error: Error) => void;
  run: () => Promise<void>;
}

/** createDataStreamFinContext が返す検証用コンテキスト */
interface DataStreamFinContext extends DataStreamHandle {
  session: SessionImpl;
  internal: {
    fetchers: Map<bigint, FetcherImpl>;
    subscribersByAlias: Map<bigint, SubscriberImpl[]>;
    // malformed 検出時の cross-cancel (STOP_SENDING 相当) を検証するテストが
    // 登録する。登録が無いテストでは空 Map のまま使われない。
    requestStreams: Map<bigint, RequestStreamEntry>;
    // draft-ietf-moq-transport-23 §10.8 / §10.9 の Track 単位追跡
    priorGapTrackingByTrack: Map<FullTrackNameKey, PriorGapTracking>;
    // draft-ietf-moq-transport-23 §12.1 条件 4 の Group 単位の最終 Object ID 追跡
    receivedEndOfGroupFinalObjectIds: EndOfGroupTracking;
    // draft-ietf-moq-transport-23 §12.2 (タイムアウト) / §12.5 (バッファ上限)
    dataStreamTimeoutMs: number;
    dataStreamMaxBufferBytes: number;
    dataStreamMaxTotalBufferBytes: number;
    // 受信データストリーム全体が保持しているバイト数の合計 (§12.5)
    dataStreamBufferedBytesTotal: number;
    handleIncomingStream(stream: ReadableStream<Uint8Array>): Promise<void>;
  };
  sessionError: { current: Error | undefined };
  /** debug コールバックが受け取った記録 (fill 失敗通知などの検証用) */
  debugRecords: { typeName: string; decoded?: Record<string, unknown> }[];
  /** peer 起点のセッション終了 (transport.closed) を再現する */
  closeTransport: () => Promise<void>;
  /**
   * 同じセッションに 2 本目以降の受信データストリームを開く
   *
   * セッションに載る追跡 (draft-ietf-moq-transport-23 §12.1 条件 4 の Group 単位の
   * 最終 Object ID など) は Subgroup ストリームをまたいで共有されるため、SessionImpl
   * を共有したまま複数のデータストリームを別々に駆動できるようにする。
   */
  openStream: () => DataStreamHandle;
}

/**
 * 受信データストリーム (Subgroup / Fetch) を handleIncomingStream で駆動し、
 * 実 W3C ReadableStream への chunk 注入と close (FIN) でピアの graceful
 * 終了を再現するためのコンテキストを構築する。
 *
 * セッションが閉じられたことは callbacks.error に記録された SessionError と
 * session.state の両方で判定する (closeWithError は callbacks.error 通知後に
 * close を呼び、close は同期先頭で sessionState を closed にする)。
 *
 * 返るコンテキスト自身が 1 本目のストリームの操作であり、2 本目以降は
 * openStream() で同じセッションに追加する。
 */
function createDataStreamFinContext(
  options: {
    dataStreamTimeoutMs?: number;
    dataStreamMaxBufferBytes?: number;
    dataStreamMaxTotalBufferBytes?: number;
    pendingSubgroupTimeoutMs?: number;
    // 打ち切り (readable の cancel) の完了を保留する。打ち切りの await 中に
    // 他のストリームを進めるテストで使う
    holdCancel?: Promise<void>;
  } = {},
): DataStreamFinContext {
  const sessionError: { current: Error | undefined } = { current: undefined };
  let resolveClosed!: (info: WebTransportCloseInfo) => void;
  const closedPromise = new Promise<WebTransportCloseInfo>((resolve) => {
    resolveClosed = resolve;
  });
  const transport = { closed: closedPromise } as unknown as WebTransport;
  const debugRecords: { typeName: string; decoded?: Record<string, unknown> }[] = [];
  const session = new SessionImpl(
    transport,
    {
      error: (error) => {
        sessionError.current = error;
      },
      debug: (message) => {
        debugRecords.push(message);
      },
    },
    options.pendingSubgroupTimeoutMs === undefined
      ? {}
      : { pendingSubgroup: { timeoutMs: options.pendingSubgroupTimeoutMs } },
  );
  const internal = session as unknown as {
    fetchers: Map<bigint, FetcherImpl>;
    subscribersByAlias: Map<bigint, SubscriberImpl[]>;
    requestStreams: Map<bigint, RequestStreamEntry>;
    // draft-ietf-moq-transport-23 §10.8 / §10.9 の Track 単位追跡
    priorGapTrackingByTrack: Map<FullTrackNameKey, PriorGapTracking>;
    // draft-ietf-moq-transport-23 §12.1 条件 4 の Group 単位の最終 Object ID 追跡
    receivedEndOfGroupFinalObjectIds: EndOfGroupTracking;
    // draft-ietf-moq-transport-23 §12.2 (タイムアウト) / §12.5 (バッファ上限)
    dataStreamTimeoutMs: number;
    dataStreamMaxBufferBytes: number;
    dataStreamMaxTotalBufferBytes: number;
    // 受信データストリーム全体が保持しているバイト数の合計 (§12.5)
    dataStreamBufferedBytesTotal: number;
    handleIncomingStream(stream: ReadableStream<Uint8Array>): Promise<void>;
  };
  // initialize() を経由せずタイムアウト値とバッファ上限だけを差し替える
  if (options.dataStreamTimeoutMs !== undefined) {
    internal.dataStreamTimeoutMs = options.dataStreamTimeoutMs;
  }
  if (options.dataStreamMaxBufferBytes !== undefined) {
    internal.dataStreamMaxBufferBytes = options.dataStreamMaxBufferBytes;
  }
  if (options.dataStreamMaxTotalBufferBytes !== undefined) {
    internal.dataStreamMaxTotalBufferBytes = options.dataStreamMaxTotalBufferBytes;
  }

  const openStream = (): DataStreamHandle => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    // 受信方向の打ち切り (STOP_SENDING 相当) を観測する。
    // reason も記録し、打ち切りの診断内容 (EXCESSIVE_LOAD のコード) を検証できるようにする
    let cancelled = false;
    const cancelReasons: unknown[] = [];
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
      cancel(reason) {
        cancelled = true;
        cancelReasons.push(reason);
        // 打ち切りの await 中に他のストリームを進めるテストのために、
        // 完了を保留できるようにする (未指定なら即座に完了する)
        return options.holdCancel;
      },
    });

    return {
      isCancelled: () => cancelled,
      cancelReasons,
      enqueue: (data: Uint8Array) => {
        controller.enqueue(data);
      },
      fin: () => {
        controller.close();
      },
      // ピアの RESET_STREAM は readable の read() を reject させる
      reset: (error: Error) => {
        controller.error(error);
      },
      run: () => internal.handleIncomingStream(stream),
    };
  };
  const firstStream = openStream();

  return {
    ...firstStream,
    session,
    internal,
    sessionError,
    debugRecords,
    openStream,
    // transport.closed ハンドラは close() を経ずに sessionState を closed へ
    // 遷移させ、sessionFinishTermination で request 系の state を閉じ、
    // 保留中のリクエストを reject する。sessionClose の Map clear・ストリーム
    // 解放・transport.close は行わない。ハンドラの .then は resolve 時に
    // マイクロタスク 1 回で走るため、await Promise.resolve() で遷移完了を
    // 確定できる (直後の state アサートで前提も検証する)
    closeTransport: async () => {
      resolveClosed({});
      await Promise.resolve();
    },
  };
}

/** データストリーム構成部品 (ヘッダー / Object フィールド / 宣言どおりの完成 payload) */
interface StreamParts {
  headerBytes: Uint8Array;
  fieldsBytes: Uint8Array;
  payload: Uint8Array;
}

/**
 * Subgroup データストリーム (BASE 0x10, trackAlias 7, Group 1) の構成バイト列を
 * 構築する。Object は payload 宣言長 10 バイトが 1 つ。
 * テスト側は payload の切り分けと FIN のタイミングを制御して
 * 未完成 FIN / 分割後に完成 FIN の両ケースを組み立てる。
 */
function buildSubgroupStreamParts(properties?: Uint8Array): StreamParts {
  // Property を含める場合は Properties Present のヘッダタイプを使う
  const headerType =
    properties === undefined ? SubgroupHeaderType.BASE : SubgroupHeaderType.BASE_EXT;
  const headerBytes = encodeSubgroupHeader({
    type: headerType,
    trackAlias: 7n,
    groupId: 1n,
    publisherPriority: 128,
    firstObject: false,
  });
  const fieldsBytes = encodeObjectFields(0n, 10n, headerType, ObjectStatus.NORMAL, properties);
  const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  return { headerBytes, fieldsBytes, payload };
}

/**
 * Track Alias と payload 長を指定して Subgroup データストリームの構成バイト列を構築する
 *
 * セッション全体のバッファ合計の上限 (draft-ietf-moq-transport-23 §12.5) は複数の
 * ストリームを同時に開いて検証するため、Track Alias と、ストリームが保持するバイト数
 * (Object の payload 長) を変えたストリームを組み立てられるようにする。Object は
 * payload 宣言長が payloadLength の 1 つである。
 */
function buildSubgroupStreamPartsForAlias(trackAlias: bigint, payloadLength: number): StreamParts {
  const headerBytes = encodeSubgroupHeader({
    type: SubgroupHeaderType.BASE,
    trackAlias,
    groupId: 1n,
    publisherPriority: 128,
    firstObject: false,
  });
  const fieldsBytes = encodeObjectFields(
    0n,
    BigInt(payloadLength),
    SubgroupHeaderType.BASE,
    ObjectStatus.NORMAL,
  );
  return { headerBytes, fieldsBytes, payload: new Uint8Array(payloadLength).fill(1) };
}

/**
 * Subgroup データストリーム (Object 1 つ) の構成バイト列を構築する
 *
 * Subgroup ID を明示するヘッダタイプを使うため、同じ Track Alias / Group ID の
 * まま Subgroup ID だけを変えたストリームを複数作れる。Object は payload 0
 * バイトであり、Object Status に END_OF_GROUP も指定できる。ストリームの先頭
 * Object は Object ID Delta がそのまま Object ID になる。
 */
function buildSingleObjectSubgroupStreamBytes(options: {
  trackAlias: bigint;
  groupId: bigint;
  subgroupId: bigint;
  objectId: bigint;
  status: ObjectStatus;
  publisherPriority?: number;
}): Uint8Array {
  const headerBytes = encodeSubgroupHeader({
    type: SubgroupHeaderType.EXPLICIT,
    trackAlias: options.trackAlias,
    groupId: options.groupId,
    subgroupId: options.subgroupId,
    publisherPriority: options.publisherPriority ?? 128,
    firstObject: false,
  });
  const fieldsBytes = encodeObjectFields(
    options.objectId,
    0n,
    SubgroupHeaderType.EXPLICIT,
    options.status,
  );
  return concatUint8Arrays([headerBytes, fieldsBytes]);
}

/**
 * Fetch データストリームの構成バイト列を構築する。Object は payload
 * 宣言長 10 バイトが 1 つ。切り分けの制御方法は Subgroup と同じ。
 */
function buildFetchStreamParts(requestId: bigint, properties?: Uint8Array): StreamParts {
  const first: FetchObjectFields = {
    serializationFlags: createFirstFetchObjectFlags(properties !== undefined),
    groupId: 10n,
    subgroupId: 1n,
    objectId: 0n,
    publisherPriority: 100,
    properties,
    payloadLength: 10n,
  };
  const headerBytes = encodeFetchHeader({ type: FetchHeaderType, requestId });
  const fieldsBytes = encodeFetchObjectFields(first);
  const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  return { headerBytes, fieldsBytes, payload };
}

/** マクロタスク 1 回分待ち、ストリーム読み取りループを進行させる */
async function yieldToMacrotask(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/**
 * draft-ietf-moq-transport-23 §11.3.1:
 * SUBGROUP_HEADER と Object が同じ chunk で届いても、FIN を待たずに Object を
 * 配信することを検証する。
 *
 * 受信側は header をデコードした残りを initialBuffer として読み出しループへ渡す。
 * ループが次の chunk を待ってから buffer を処理すると、同じ chunk で届いた
 * Object は次の chunk か FIN まで配信されない。ピアが続きを送らない場合、
 * DATA_STREAM_TIMEOUT (§12.2) の期限まで Object が届かないままになる。
 */
test("Subgroup データストリーム: header と同じ chunk の Object を FIN 無しで配信する", async () => {
  const ctx = createDataStreamFinContext();
  const received: MoqtObject[] = [];
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, (object) => {
    received.push(object);
  });
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const parts = buildSubgroupStreamParts();
  const runPromise = ctx.run();
  await Promise.resolve();

  // header と完成した Object を 1 つの chunk にまとめて届ける。FIN は送らない
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload]));
  await yieldToMacrotask();

  assert.equal(received.length, 1);
  assert.equal(received[0]!.groupId, 1n);
  assert.equal(received[0]!.objectId, 0n);
  assert.deepEqual(received[0]!.payload, parts.payload);

  // 読み出しループを終わらせる
  ctx.fin();
  await runPromise;
});

/**
 * draft-ietf-moq-transport-23 §11.3.1:
 * header と Object が別の chunk で届く場合も従来どおり配信すること。
 * 同一 chunk の経路だけを直して分割到着を壊していないことを確かめる。
 */
test("Subgroup データストリーム: header と Object が別の chunk でも配信する", async () => {
  const ctx = createDataStreamFinContext();
  const received: MoqtObject[] = [];
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, (object) => {
    received.push(object);
  });
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const parts = buildSubgroupStreamParts();
  const runPromise = ctx.run();
  await Promise.resolve();

  ctx.enqueue(parts.headerBytes);
  await yieldToMacrotask();
  assert.equal(received.length, 0);

  ctx.enqueue(concatUint8Arrays([parts.fieldsBytes, parts.payload]));
  await yieldToMacrotask();
  assert.equal(received.length, 1);
  assert.equal(received[0]!.objectId, 0n);

  ctx.fin();
  await runPromise;
});

/**
 * draft-ietf-moq-transport-23 §3.7 / §12.1:
 * Object Property に Mandatory Track Property (0x4000-0x7FFF) を含む subgroup
 * ストリームは malformed であり、当該購読を cancel してセッションは閉じないことを
 * 検証する。
 */
test("Subgroup データストリーム: Mandatory Track Property で購読を cancel しセッションを閉じない", async () => {
  const ctx = createDataStreamFinContext();
  let delivered = 0;
  let notified: Error | undefined;
  const subscriber = new SubscriberImpl(
    ["live"],
    "video",
    1n,
    7n,
    () => {
      delivered++;
    },
    undefined,
    undefined,
    (error) => {
      notified = error;
    },
  );
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  // bidi リクエストストリームを登録し、cross-cancel が STOP_SENDING 相当
  // (readable.cancel) と RESET_STREAM 相当 (writer.abort) を送ることを観測する
  const bidiCancelReasons: unknown[] = [];
  const bidiAbortReasons: unknown[] = [];
  const bidiReadable = new ReadableStream<Uint8Array>({
    cancel(reason) {
      bidiCancelReasons.push(reason);
    },
  });
  const bidiWritable = new WritableStream<Uint8Array>({
    abort(reason) {
      bidiAbortReasons.push(reason);
    },
  });
  ctx.internal.requestStreams.set(1n, {
    stream: {
      readable: bidiReadable,
      writable: bidiWritable,
    } as unknown as WebTransportBidirectionalStream,
    writer: bidiWritable.getWriter(),
    controlReader: new ControlStreamReader(),
  });

  const headerBytes = encodeSubgroupHeader({
    type: SubgroupHeaderType.BASE_EXT,
    trackAlias: 7n,
    groupId: 1n,
    publisherPriority: 128,
    firstObject: false,
  });
  const properties = encodeProperties([{ id: 0x4000n, value: 0n }]);
  const fieldsBytes = encodeObjectFields(
    0n,
    10n,
    SubgroupHeaderType.BASE_EXT,
    ObjectStatus.NORMAL,
    properties,
  );
  const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([headerBytes, fieldsBytes, payload]));
  ctx.fin();
  await handlePromise;

  // 配送されず、error が通知され、セッションは閉じない
  assert.equal(delivered, 0);
  assert.isDefined(notified);
  assert.isUndefined(ctx.sessionError.current);
  // alias から購読が外れる
  assert.equal((ctx.internal.subscribersByAlias.get(7n) ?? []).length, 0);
  // 購読は closed になる
  assert.equal(subscriber.state, "closed");
  // bidi リクエストストリームの両方向が cancel される
  // (draft-ietf-moq-transport-23 §12.1 の MUST cancel / §3.1 の STOP_SENDING 相当)
  assert.deepEqual(bidiCancelReasons, ["subscription cancelled"]);
  assert.deepEqual(bidiAbortReasons, ["subscription cancelled"]);
  assert.isFalse(ctx.internal.requestStreams.has(1n));
});

// ============================================================================
// Track 横断の Prior ID Gap 追跡 (§10.8 / §10.9)
// ============================================================================

/**
 * draft-ietf-moq-transport-23 §10.9 / §12.1:
 * 同一 Group の受信済み Object を Prior Object ID Gap が覆う場合、malformed track
 * として同一 Track の購読と FETCH を cancel する。セッションは閉じない。
 * 追跡は Track 単位であり、購読も FETCH も尽きた時点で破棄される。
 */
test("Subgroup データストリーム: Prior Object ID Gap が受信済み Object を覆うと購読と FETCH を cancel する", async () => {
  const ctx = createDataStreamFinContext();
  let delivered = 0;
  let notified: Error | undefined;
  const subscriber = new SubscriberImpl(
    ["live"],
    "video",
    1n,
    7n,
    () => {
      delivered++;
    },
    undefined,
    undefined,
    (error) => {
      notified = error;
    },
  );
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  // 同一 Track の FETCH も §12.1 の cancel 対象である
  const fetcherError: { current: Error | undefined } = { current: undefined };
  const fetcher = new FetcherImpl(
    ["live"],
    "video",
    3n,
    () => {},
    undefined,
    (error) => {
      fetcherError.current = error;
    },
  );
  // fetch() 実装と同じ挙動になるよう onCancel を bidiCancelFetch に配線する
  fetcher.onCancel = async () => {
    await bidiCancelFetch(asBidiSessionInternal(ctx.internal), fetcher);
  };
  ctx.internal.fetchers.set(3n, fetcher);

  // bidi リクエストストリームを登録し、cross-cancel が STOP_SENDING 相当
  // (readable.cancel) と RESET_STREAM 相当 (writer.abort) を送ることを観測する
  const bidiCancelReasons: unknown[] = [];
  const bidiAbortReasons: unknown[] = [];
  const bidiReadable = new ReadableStream<Uint8Array>({
    cancel(reason) {
      bidiCancelReasons.push(reason);
    },
  });
  const bidiWritable = new WritableStream<Uint8Array>({
    abort(reason) {
      bidiAbortReasons.push(reason);
    },
  });
  ctx.internal.requestStreams.set(1n, {
    stream: {
      readable: bidiReadable,
      writable: bidiWritable,
    } as unknown as WebTransportBidirectionalStream,
    writer: bidiWritable.getWriter(),
    controlReader: new ControlStreamReader(),
  });

  // 同一 Group 3 の Object 8 (Gap 無し) の後に、Object 8 と 9 の不在を通知する
  // Object 10 (Prior Object ID Gap = 2) を流す
  const headerBytes = encodeSubgroupHeader({
    type: SubgroupHeaderType.BASE_EXT,
    trackAlias: 7n,
    groupId: 3n,
    publisherPriority: 128,
    firstObject: false,
  });
  const firstFields = encodeObjectFields(8n, 1n, SubgroupHeaderType.BASE_EXT);
  const secondFields = encodeObjectFields(
    1n,
    1n,
    SubgroupHeaderType.BASE_EXT,
    ObjectStatus.NORMAL,
    priorObjectIdGapProperties(2n),
  );

  const handlePromise = ctx.run();
  ctx.enqueue(
    concatUint8Arrays([
      headerBytes,
      firstFields,
      new Uint8Array([1]),
      secondFields,
      new Uint8Array([2]),
    ]),
  );
  ctx.fin();
  await handlePromise;
  // bidi ストリームの cancel 完了 (bidiCancelFetch の後始末) を待つ
  await yieldToMacrotask();

  // malformed の Object は配送されず、error が通知され、セッションは閉じない
  assert.equal(delivered, 1);
  assert.instanceOf(notified, MalformedTrackError);
  assert.isUndefined(ctx.sessionError.current);
  // 購読は cancel され alias から外れる
  assert.equal(subscriber.state, "closed");
  assert.equal((ctx.internal.subscribersByAlias.get(7n) ?? []).length, 0);
  assert.deepEqual(bidiCancelReasons, ["subscription cancelled"]);
  assert.deepEqual(bidiAbortReasons, ["subscription cancelled"]);
  // 同一 Track の FETCH も cancel される
  assert.instanceOf(fetcherError.current, MalformedTrackError);
  assert.equal(fetcher.state, "closed");
  assert.equal(ctx.internal.fetchers.size, 0);
  // 購読も FETCH も尽きたため Track の追跡状態は破棄される
  assert.equal(ctx.internal.priorGapTrackingByTrack.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §10.8 / §12.1:
 * FETCH データストリームでも Track 横断の Prior ID Gap 条件を検出し、同一 Track の
 * 購読と FETCH を cancel する。セッションは閉じない。
 */
test("Fetch データストリーム: Prior Group ID Gap が受信済み Group を覆うと購読と FETCH を cancel する", async () => {
  const ctx = createDataStreamFinContext();
  const requestId = 3n;
  let delivered = 0;
  let notified: Error | undefined;
  const subscriber = new SubscriberImpl(
    ["live"],
    "video",
    1n,
    7n,
    () => {
      delivered++;
    },
    undefined,
    undefined,
    (error) => {
      notified = error;
    },
  );
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const fetcherError: { current: Error | undefined } = { current: undefined };
  const fetcher = new FetcherImpl(
    ["live"],
    "video",
    requestId,
    () => {
      delivered++;
    },
    undefined,
    (error) => {
      fetcherError.current = error;
    },
  );
  fetcher.onCancel = async () => {
    await bidiCancelFetch(asBidiSessionInternal(ctx.internal), fetcher);
  };
  ctx.internal.fetchers.set(requestId, fetcher);

  // 先頭 Object は Group 9、2 件目は Group 10 (Prior Group ID Gap = 1 で
  // Group 9 の不在を通知する) を流す。Group 9 は受信済みであり矛盾する
  const first: FetchObjectFields = {
    serializationFlags: createFirstFetchObjectFlags(),
    groupId: 9n,
    subgroupId: 1n,
    objectId: 0n,
    publisherPriority: 100,
    payloadLength: 1n,
  };
  const firstEncoded = encodeFetchObjectFields(first);
  // コンテキスト (差分計算用) を先頭オブジェクトのデコード結果から求める
  const [, , firstContext] = decodeFetchObjectFields(firstEncoded, null, 0, true);
  const second: FetchObjectFields = {
    serializationFlags:
      FetchSerializationFlags.SUBGROUP_SAME |
      FetchSerializationFlags.GROUP_ID_PRESENT |
      FetchSerializationFlags.OBJECT_ID_PRESENT |
      FetchSerializationFlags.PROPERTIES_PRESENT,
    groupId: 10n,
    objectId: 0n,
    properties: priorGroupIdGapProperties(1n),
    payloadLength: 1n,
  };
  const secondEncoded = encodeFetchObjectFields(second, false, firstContext);

  const handlePromise = ctx.run();
  ctx.enqueue(
    concatUint8Arrays([
      encodeFetchHeader({ type: FetchHeaderType, requestId }),
      firstEncoded,
      new Uint8Array([1]),
      secondEncoded,
      new Uint8Array([2]),
    ]),
  );
  ctx.fin();
  await handlePromise;
  await yieldToMacrotask();

  // 1 件目だけが配送され、error が通知され、セッションは閉じない
  assert.equal(delivered, 1);
  assert.instanceOf(notified, MalformedTrackError);
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(subscriber.state, "closed");
  assert.instanceOf(fetcherError.current, MalformedTrackError);
  assert.equal(fetcher.state, "closed");
  assert.equal(ctx.internal.fetchers.size, 0);
  assert.equal(ctx.internal.priorGapTrackingByTrack.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §10.8 / §12.1:
 * fill fetch ストリームでも Track 横断の Prior ID Gap 条件を検出し、同一 Track の
 * 購読を cancel する。セッションは閉じない。
 */
test("fill fetch ストリーム: Prior Group ID Gap が受信済み Group を覆うと購読を cancel しセッションを閉じない", async () => {
  const { ctx, internals } = createFillFetchStreamContext();
  const requestId = 2n;
  let delivered = 0;
  let notified: Error | undefined;
  const subscriber = new SubscriberImpl(
    ["live"],
    "video",
    requestId,
    7n,
    () => {
      delivered++;
    },
    undefined,
    undefined,
    (error) => {
      notified = error;
    },
  );
  internals.subscribers.set(requestId, subscriber);
  internals.subscribersByAlias.set(7n, [subscriber]);
  internals.fillFetchTargets.set(requestId, {
    subscriber,
    groupOrder: GroupOrder.ASCENDING,
  });

  // 先頭 Object は Group 9、2 件目は Group 10 (Prior Group ID Gap = 1 で
  // Group 9 の不在を通知する) を流す
  const first: FetchObjectFields = {
    serializationFlags: createFirstFetchObjectFlags(),
    groupId: 9n,
    subgroupId: 1n,
    objectId: 0n,
    publisherPriority: 100,
    payloadLength: 1n,
  };
  const firstEncoded = encodeFetchObjectFields(first);
  const [, , firstContext] = decodeFetchObjectFields(firstEncoded, null, 0, true);
  const second: FetchObjectFields = {
    serializationFlags:
      FetchSerializationFlags.SUBGROUP_SAME |
      FetchSerializationFlags.GROUP_ID_PRESENT |
      FetchSerializationFlags.OBJECT_ID_PRESENT |
      FetchSerializationFlags.PROPERTIES_PRESENT,
    groupId: 10n,
    objectId: 0n,
    properties: priorGroupIdGapProperties(1n),
    payloadLength: 1n,
  };
  const secondEncoded = encodeFetchObjectFields(second, false, firstContext);

  const handlePromise = ctx.run();
  ctx.enqueue(
    concatUint8Arrays([
      encodeFetchHeader({ type: FetchHeaderType, requestId }),
      firstEncoded,
      new Uint8Array([1]),
      secondEncoded,
      new Uint8Array([2]),
    ]),
  );
  ctx.fin();
  await handlePromise;

  // 1 件目だけが配送され、error が通知され、セッションは閉じない
  assert.equal(delivered, 1);
  assert.instanceOf(notified, MalformedTrackError);
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  // 購読は cancel され fill の関連付けも消える
  assert.equal(subscriber.state, "closed");
  assert.equal((internals.subscribersByAlias.get(7n) ?? []).length, 0);
  assert.equal(internals.fillFetchTargets.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §10.8 / §10.9:
 * 追跡状態を破棄できるのは、その Track の購読と FETCH が 1 つも残っていない時点
 * だけである。FETCH は Track Alias を持たないため、購読の消滅だけでは Track の
 * 生存を判定できない。
 */
test("Prior ID Gap 追跡: 同一 Track の FETCH が残っている間は購読の終了で破棄しない", async () => {
  const ctx = createDataStreamFinContext();
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {});
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  // 実ストリームで Object 1 件を受信し、Track の追跡状態を作る
  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload]));
  ctx.fin();
  await handlePromise;

  const trackKey = subscriber.getFullTrackNameKey();
  assert.isTrue(ctx.internal.priorGapTrackingByTrack.has(trackKey));

  // 同一 Track の FETCH を登録してから購読を終了する
  const fetcher = new FetcherImpl(["live"], "video", 3n, () => {});
  ctx.internal.fetchers.set(3n, fetcher);
  await bidiCancelSubscription(asBidiSessionInternal(ctx.session), subscriber);
  // FETCH が残っているため破棄しない
  assert.isTrue(ctx.internal.priorGapTrackingByTrack.has(trackKey));

  // FETCH を終了すると購読も FETCH も尽きるため破棄される
  await bidiCancelFetch(asBidiSessionInternal(ctx.session), fetcher);
  assert.isFalse(ctx.internal.priorGapTrackingByTrack.has(trackKey));
});

/**
 * draft-ietf-moq-transport-23 §6.4.1 / §11.3.1 / §12.2:
 * 未知の単方向ストリーム型と予約された Subgroup Header の Type Flags は、
 * データストリームの Type 不正として INVALID_STREAM_HEADER でセッションを閉じる。
 * データストリームの実入力から到達することを検証する。
 */
test("データストリーム: 未知の単方向ストリーム型は INVALID_STREAM_HEADER で閉じる", async () => {
  const ctx = createDataStreamFinContext();
  const handlePromise = ctx.run();
  // 0x2A は FETCH_HEADER (0x05) / SUBGROUP_HEADER の範囲 / PADDING のいずれでもない
  ctx.enqueue(new Uint8Array([0x2a, 0x01, 0x02]));
  ctx.fin();
  await handlePromise;

  assert.instanceOf(ctx.sessionError.current, SessionError);
  assert.equal(ctx.sessionError.current.code, SessionErrorCode.INVALID_STREAM_HEADER);
  assert.equal(ctx.session.state, "closed");
});

test("データストリーム: 予約された Subgroup Header Type Flags は INVALID_STREAM_HEADER で閉じる", async () => {
  const ctx = createDataStreamFinContext();
  const handlePromise = ctx.run();
  // SUBGROUP_ID_MODE 0b11 (0x16) は予約値 (§11.3.1)
  ctx.enqueue(new Uint8Array([0x16, 0x07, 0x01, 0x80]));
  ctx.fin();
  await handlePromise;

  assert.instanceOf(ctx.sessionError.current, SessionError);
  assert.equal(ctx.sessionError.current.code, SessionErrorCode.INVALID_STREAM_HEADER);
  assert.equal(ctx.session.state, "closed");
});

/**
 * draft-ietf-moq-transport-23 §8.3:
 * "If a receiver understands a Type, and the following Value or Length/Value
 *  does not match the serialization defined by that Type, the receiver MUST
 *  close the session with MALFORMED_KEY_VALUE."
 * Subgroup データストリームの Object Properties でも既知 Type の Length 宣言超過は
 * エラーコードを保持してセッションを閉じる。
 */
test("Subgroup データストリーム: 既知 Type の Length 宣言超過で MALFORMED_KEY_VALUE", async () => {
  const ctx = createDataStreamFinContext();
  let delivered = 0;
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {
    delivered++;
  });
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const parts = buildSubgroupStreamParts(new Uint8Array([0x0b, 0x05, 0xaa, 0xbb]));
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload]));
  ctx.fin();
  await handlePromise;

  assert.instanceOf(ctx.sessionError.current, SessionError);
  assert.equal(ctx.sessionError.current.code, SessionErrorCode.MALFORMED_KEY_VALUE);
  assert.equal(delivered, 0);
});

/**
 * draft-ietf-moq-transport-23 §11.3 (Streams):
 * "If a stream ends gracefully (i.e., the stream terminates with a FIN) in
 *  the middle of a serialized Object, the receiver SHOULD close the session
 *  with TRUNCATED_OBJECT."
 *
 * Subgroup データストリームが未完成 Object の途中でピア FIN された場合、
 * 黙殺せず TRUNCATED_OBJECT でセッションを閉じることを検証する。
 * 宣言 payloadLength (10) が実際の到達バイト数 (4) より大きい場合、
 * processSubgroupObjects は Object 途中のバイト列を remainingBuffer と
 * して返す (IncompleteDataError ではなく totalNeeded > buffer.length の
 * break 経由)。未達 Object があるままの FIN は §11.3.2 の reset MUST に
 * 反する違反ワイヤであり、FIN 検出時点で残バッファが非空になる。
 */
test("Subgroup データストリーム: 未完成 Object の途中でピア FIN されると TRUNCATED_OBJECT でセッションを閉じる", async () => {
  const ctx = createDataStreamFinContext();
  let delivered = 0;
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {
    delivered++;
  });
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]));
  ctx.fin();
  await handlePromise;

  // TRUNCATED_OBJECT の SessionError でセッションが閉じられる
  assert.instanceOf(ctx.sessionError.current, SessionError);
  assert.equal(ctx.sessionError.current.code, SessionErrorCode.TRUNCATED_OBJECT);
  assert.match(
    ctx.sessionError.current.message,
    /subgroup data stream ended with incomplete object/,
  );
  assert.equal(ctx.session.state, "closed");
  // 未完成 Object は配信されない
  assert.equal(delivered, 0);
});

/**
 * draft-ietf-moq-transport-23 §6.6 (Termination):
 * closeWithError() はアプリ登録の error コールバックが throw しても
 * close() を必ず実行し、セッションを閉じることを検証する。
 * Subgroup 未完成 FIN の TRUNCATED_OBJECT 経路で駆動する。
 */
test("closeWithError: error コールバックが throw してもセッションが閉じる", async () => {
  const notified: Error[] = [];
  const debugRecords: { typeName: string; decoded?: Record<string, unknown> }[] = [];
  const transportCloseCalls: unknown[] = [];
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    close: (info?: WebTransportCloseInfo) => {
      transportCloseCalls.push(info);
    },
  } as unknown as WebTransport;
  const session = new SessionImpl(transport, {
    error: (error) => {
      notified.push(error);
      throw new Error("コールバックからの例外");
    },
    debug: (message) => {
      debugRecords.push(message);
    },
  });
  const internal = session as unknown as {
    subscribers: Map<bigint, SubscriberImpl>;
    subscribersByAlias: Map<bigint, SubscriberImpl[]>;
    pendingPublish: Map<bigint, { resolve: () => void; reject: (error: Error) => void }>;
    handleIncomingStream(stream: ReadableStream<Uint8Array>): Promise<void>;
  };
  let delivered = 0;
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {
    delivered++;
  });
  internal.subscribers.set(1n, subscriber);
  internal.subscribersByAlias.set(7n, [subscriber]);
  let rejected: Error | undefined;
  internal.pendingPublish.set(0n, {
    resolve: () => {},
    reject: (error) => {
      rejected = error;
    },
  });

  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const parts = buildSubgroupStreamParts();
  const handlePromise = internal.handleIncomingStream(stream);
  controller.enqueue(
    concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]),
  );
  controller.close();
  await handlePromise;

  // 通知コールバックの throw に関わらずセッションが閉じる
  assert.equal(session.state, "closed");
  // 本来の違反コードが通知される (INTERNAL_ERROR 化しない)
  assert.equal(notified.length, 1);
  assert.instanceOf(notified[0], SessionError);
  assert.equal((notified[0] as SessionError).code, SessionErrorCode.TRUNCATED_OBJECT);
  // close() の終了処理が実行される
  assert.equal(transportCloseCalls.length, 1);
  // 本来の違反コードで閉じる (INTERNAL_ERROR 化しない)
  assert.equal(
    (transportCloseCalls[0] as { closeCode?: unknown } | undefined)?.closeCode,
    SessionErrorCode.TRUNCATED_OBJECT,
  );
  assert.isDefined(rejected);
  assert.equal(subscriber.state, "closed");
  // 未完成 Object は配信されない
  assert.equal(delivered, 0);
  // throw の事実はデバッグ記録に残る
  const dataStreamErrors = debugRecords.filter((record) => record.typeName === "DATA_STREAM_ERROR");
  assert.equal(dataStreamErrors.length, 1);
  assert.isTrue(String(dataStreamErrors[0].decoded?.error).includes("コールバックからの例外"));
});

/**
 * draft-ietf-moq-transport-23 §6.6 (Termination):
 * error コールバックと debug コールバックの両方が throw しても、close() は
 * 実行され、例外は呼び出し元へ伝播しないことを検証する。
 */
test("closeWithError: error と debug の両方が throw しても閉じて伝播しない", async () => {
  const transportCloseCalls: unknown[] = [];
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    close: (info?: WebTransportCloseInfo) => {
      transportCloseCalls.push(info);
    },
  } as unknown as WebTransport;
  const session = new SessionImpl(transport, {
    error: () => {
      throw new Error("コールバックからの例外");
    },
    debug: () => {
      throw new Error("debug コールバックからの例外");
    },
  });
  const internal = session as unknown as {
    subscribersByAlias: Map<bigint, SubscriberImpl[]>;
    handleIncomingStream(stream: ReadableStream<Uint8Array>): Promise<void>;
  };
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {});
  internal.subscribersByAlias.set(7n, [subscriber]);

  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const parts = buildSubgroupStreamParts();
  const handlePromise = internal.handleIncomingStream(stream);
  controller.enqueue(
    concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]),
  );
  controller.close();
  // 例外が伝播せず解決する
  await handlePromise;

  assert.equal(session.state, "closed");
  assert.equal(transportCloseCalls.length, 1);
});

/**
 * draft-ietf-moq-transport-23 §6.6 (Termination):
 * 正常系 (コールバックが throw しない) では先に callbacks.error、
 * 後に close の順で実行されることを検証する (回帰ガード)。
 */
test("closeWithError: 正常時は error 通知の後に close が実行される", async () => {
  const order: string[] = [];
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    close: () => {
      order.push("transport-close");
    },
  } as unknown as WebTransport;
  const session = new SessionImpl(transport, {
    error: () => {
      order.push("error");
    },
  });
  const internal = session as unknown as {
    subscribersByAlias: Map<bigint, SubscriberImpl[]>;
    handleIncomingStream(stream: ReadableStream<Uint8Array>): Promise<void>;
  };
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {});
  internal.subscribersByAlias.set(7n, [subscriber]);

  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const parts = buildSubgroupStreamParts();
  const handlePromise = internal.handleIncomingStream(stream);
  controller.enqueue(
    concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]),
  );
  controller.close();
  await handlePromise;

  assert.deepEqual(order, ["error", "transport-close"]);
  assert.equal(session.state, "closed");
});

// ============================================================================
// ピア起点のセッション終了時の request 系オブジェクトの state 遷移
// ============================================================================

/**
 * ピア起点のセッション終了 (transport.closed) で state を閉じるための
 * セッションを構築する。closed Promise は呼び出し側で resolve / reject できる。
 */
function createPeerCloseSession(): {
  session: SessionImpl;
  closeCalls: WebTransportCloseInfo[];
  resolveClosed: (info: WebTransportCloseInfo) => void;
  rejectClosed: (reason?: unknown) => void;
} {
  const closeCalls: WebTransportCloseInfo[] = [];
  let resolveClosed!: (info: WebTransportCloseInfo) => void;
  let rejectClosed!: (reason?: unknown) => void;
  const closedPromise = new Promise<WebTransportCloseInfo>((resolve, reject) => {
    resolveClosed = resolve;
    rejectClosed = reject;
  });
  const transport = {
    closed: closedPromise,
  } as unknown as WebTransport;
  const session = new SessionImpl(transport, {
    close: (info) => {
      closeCalls.push(info);
    },
  });
  return { session, closeCalls, resolveClosed, rejectClosed };
}

/**
 * draft-ietf-moq-transport-23 §6.6 (Termination):
 * ピア起点で transport.closed が resolve した場合、登録済みの Publisher /
 * Subscriber / Fetcher の state が closed になることを検証する。
 * Namespace 系の state も closed になる。ConnectCallbacks.close は 1 回だけ
 * 呼ばれ、request 系の handleEnd / handleError は呼ばない。
 */
test("ピア起点の終了で Publisher / Subscriber / Fetcher の state が closed になる", async () => {
  const { session, closeCalls, resolveClosed } = createPeerCloseSession();
  const internal = session as unknown as {
    publishers: Map<bigint, PublisherImpl>;
    subscribers: Map<bigint, SubscriberImpl>;
    fetchers: Map<bigint, FetcherImpl>;
    namespaceSubscriptions: Map<bigint, { state: "active" | "closed" }>;
    tracksSubscriptions: Map<bigint, { state: "active" | "closed" }>;
    namespacePublications: Map<bigint, { state: "active" | "closed" }>;
  };
  const publisher = new PublisherImpl(["live"], "video", 0n, 1n);
  internal.publishers.set(0n, publisher);
  let notifiedError: Error | undefined;
  let ended = false;
  const subscriber = new SubscriberImpl(
    ["live"],
    "video",
    2n,
    3n,
    () => {},
    undefined,
    () => {
      ended = true;
    },
    (error) => {
      notifiedError = error;
    },
  );
  internal.subscribers.set(2n, subscriber);
  const fetcher = new FetcherImpl(
    ["live"],
    "video",
    4n,
    () => {},
    () => {},
    () => {},
  );
  internal.fetchers.set(4n, fetcher);
  internal.namespaceSubscriptions.set(5n, { state: "active" });
  internal.tracksSubscriptions.set(6n, { state: "active" });
  internal.namespacePublications.set(7n, { state: "active" });

  // ピアの終了でも、FETCH_OK より先にデータが届いた場合の登録待ちを解放する。
  const pending = new FetcherImpl(["live"], "video", 8n, () => {});
  session.pendingFetch.set(8n, { impl: pending, resolve: () => {}, reject: () => {} });
  const waiting = session.waitForFetcher(8n);

  resolveClosed({ closeCode: 0, reason: "" });
  await Promise.resolve();

  assert.equal(session.state, "closed");
  assert.equal(publisher.state, "closed");
  assert.equal(subscriber.state, "closed");
  assert.equal(fetcher.state, "closed");
  assert.equal(internal.namespaceSubscriptions.get(5n)?.state, "closed");
  assert.equal(internal.tracksSubscriptions.get(6n)?.state, "closed");
  assert.equal(internal.namespacePublications.get(7n)?.state, "closed");
  // 通知は 1 回だけで、request 系の end / error は呼ばない
  assert.equal(closeCalls.length, 1);
  assert.isFalse(ended);
  assert.isUndefined(notifiedError);
  assert.isEmpty(session.fetcherReadyCallbacks);
  assert.isNull(await waiting);
});

/**
 * draft-ietf-moq-transport-23 §13 (Grease):
 * 未知の Session Termination コードは INTERNAL_ERROR として通知する。
 */
test("ピア起点の終了で未知の closeCode は INTERNAL_ERROR に正規化される", async () => {
  const { session, closeCalls, resolveClosed } = createPeerCloseSession();

  resolveClosed({ closeCode: 0x99, reason: "grease" });
  await Promise.resolve();

  assert.equal(session.state, "closed");
  assert.equal(closeCalls.length, 1);
  assert.equal(closeCalls[0].closeCode, SessionErrorCode.INTERNAL_ERROR);
});

/**
 * draft-ietf-moq-transport-23 §6.6 (Termination):
 * transport.closed が reject した場合も同様に state が閉じることを検証する。
 */
test("ピア起点の終了 (reject) でも request 系の state が closed になる", async () => {
  const { session, closeCalls, rejectClosed } = createPeerCloseSession();
  const internal = session as unknown as {
    subscribers: Map<bigint, SubscriberImpl>;
  };
  const subscriber = new SubscriberImpl(["live"], "video", 2n, 3n, () => {});
  internal.subscribers.set(2n, subscriber);

  rejectClosed(new Error("transport error"));
  // reject 経路は then 素通し + catch の 2 ホップでハンドラに届くため 2 tick 待つ
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(session.state, "closed");
  assert.equal(subscriber.state, "closed");
  assert.equal(closeCalls.length, 1);
});

/**
 * draft-ietf-moq-transport-23 §6.6 (Termination):
 * ピア起点の終了後は Subscriber.update() が "Subscriber is closed" で
 * reject すること (state ガードが効くこと) を検証する。
 */
test("ピア起点の終了後は Subscriber.update() が reject する", async () => {
  const { session, resolveClosed } = createPeerCloseSession();
  const internal = session as unknown as {
    subscribers: Map<bigint, SubscriberImpl>;
  };
  const subscriber = new SubscriberImpl(["live"], "video", 2n, 3n, () => {});
  internal.subscribers.set(2n, subscriber);

  resolveClosed({ closeCode: 0, reason: "" });
  await Promise.resolve();

  let thrown: Error | undefined;
  try {
    await subscriber.update({ paused: true });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }
  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("Subscriber is closed"));
});

/**
 * 回帰ガード: 自前起点の close() でも request 系の state が閉じることは
 * 従来どおりである (抽出前後で挙動が変わらないこと)。
 */
test("自前起点の close() でも request 系の state が閉じる", async () => {
  const { session } = createPeerCloseSession();
  const internal = session as unknown as {
    publishers: Map<bigint, PublisherImpl>;
    subscribers: Map<bigint, SubscriberImpl>;
    fetchers: Map<bigint, FetcherImpl>;
  };
  const publisher = new PublisherImpl(["live"], "video", 0n, 1n);
  internal.publishers.set(0n, publisher);
  const subscriber = new SubscriberImpl(["live"], "video", 2n, 3n, () => {});
  internal.subscribers.set(2n, subscriber);
  const fetcher = new FetcherImpl(
    ["live"],
    "video",
    4n,
    () => {},
    () => {},
    () => {},
  );
  internal.fetchers.set(4n, fetcher);

  await session.close();

  assert.equal(session.state, "closed");
  assert.equal(publisher.state, "closed");
  assert.equal(subscriber.state, "closed");
  assert.equal(fetcher.state, "closed");
});

/**
 * 回帰ガード: Object を 3 チャンクに分割配信する間 (FIN なし) は、
 * Object が未完成のままでも「次チャンク待ち」でありセッションは閉じない
 * ことを中間時点のアサートで固定する。完成後に FIN されたなら従来どおり
 * 正常完了である。
 */
test("Subgroup データストリーム: チャンク分割中は閉じず Object 完成後の FIN で閉じない", async () => {
  const ctx = createDataStreamFinContext();
  let delivered = 0;
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {
    delivered++;
  });
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  // payload 2/10 (FIN なし): 次チャンク待ちのまま進行しない
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 2)]));
  await yieldToMacrotask();
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(delivered, 0);
  // payload 5/10 (依然未完成・FIN なし): ここでも閉じない
  ctx.enqueue(parts.payload.slice(2, 5));
  await yieldToMacrotask();
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(delivered, 0);
  // 残りを配信して完成、その後に FIN
  ctx.enqueue(parts.payload.slice(5));
  ctx.fin();
  await handlePromise;

  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(delivered, 1);
});

/**
 * draft-ietf-moq-transport-23 §11.3.2 (Closing Subgroup Streams):
 * "If a sender has delivered all objects in a Subgroup ... it MUST close
 *  the stream with a FIN."
 * Object 0 個 (empty Subgroup) を含む全ストリームが対象であり、
 * ヘッダーのみ FIN は未完成 Object を含まないため §11.3 の判定は
 * 誤検出しないことを検証する。
 */
test("Subgroup データストリーム: ヘッダーのみの FIN はセッションを閉じない", async () => {
  const ctx = createDataStreamFinContext();
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {});
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  ctx.enqueue(parts.headerBytes);
  ctx.fin();
  await handlePromise;

  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
});

/**
 * draft-ietf-moq-transport-23 §11.3.2 (Closing Subgroup Streams):
 * 送信側は Subgroup の残りを配らずに閉じるとき MUST で RESET_STREAM する。
 * 受信側は配信済みの Object を保ち、セッションを閉じずにこの stream だけを
 * 終えること (続きは別の Subgroup / Group の stream で届く)。
 */
test("Subgroup データストリーム: ピアの RESET_STREAM ではセッションを閉じず配信済み Object を保つ", async () => {
  const ctx = createDataStreamFinContext();
  const received: MoqtObject[] = [];
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, (object) => {
    received.push(object);
  });
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  await Promise.resolve();

  // 完成した Object を 1 つ配信してから RESET_STREAM で閉じる
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload]));
  await yieldToMacrotask();
  assert.equal(received.length, 1);

  ctx.reset(Object.assign(new Error("reset by publisher"), { source: "stream" }));
  await handlePromise;

  assert.equal(received.length, 1);
  assert.deepEqual(received[0]!.payload, parts.payload);
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
});

/**
 * Subgroup の stream の終わり (FIN) を、その stream の最後の Object を渡した後に
 * subgroupEnd でアプリへ知らせる。
 *
 * draft-ietf-moq-transport-23 Section 2.1: Object は順不同で届きうる。Group ごとに別の
 * stream で届くため、前の Group の末尾が次の Group の先頭より後にアプリへ渡ることがある。
 * アプリは前の Group の stream が終わったことを知れば、それ以上前の Group の Object が
 * 届かないと判断できる (GroupSwitchGate)。
 */
test("Subgroup データストリーム: FIN で終わると最後の Object の後に subgroupEnd を fin で知らせる", async () => {
  const ctx = createDataStreamFinContext();
  const events: string[] = [];
  const ends: SubgroupStreamEnd[] = [];
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, (object) => {
    events.push(`object ${object.groupId}:${object.objectId}`);
  });
  subscriber.subgroupEndCallback = (end) => {
    events.push(`end ${end.groupId}`);
    ends.push(end);
  };
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload]));
  ctx.fin();
  await handlePromise;

  assert.deepEqual(events, ["object 1:0", "end 1"]);
  assert.equal(ends.length, 1);
  assert.equal(ends[0]?.groupId, 1n);
  assert.equal(ends[0]?.reason, "fin");
  // 渡した Object と同じ Subgroup ID を知らせる
  assert.equal(ends[0]?.subgroupId, 0n);
  // FIN には error code が無い
  assert.isFalse(ends[0] !== undefined && "errorCode" in ends[0]);
});

/**
 * draft-ietf-moq-transport-23 §11.3.2: ピアの RESET_STREAM で終わった場合も、subgroupEnd を
 * reset で知らせる (以降その stream の Object は届かない)。
 */
test("Subgroup データストリーム: RESET_STREAM で終わると subgroupEnd を reset で知らせる", async () => {
  const ctx = createDataStreamFinContext();
  const ends: SubgroupStreamEnd[] = [];
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {});
  subscriber.subgroupEndCallback = (end) => {
    ends.push(end);
  };
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  await Promise.resolve();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload]));
  await yieldToMacrotask();
  assert.deepEqual(ends, []);

  ctx.reset(Object.assign(new Error("reset by publisher"), { source: "stream" }));
  await handlePromise;

  assert.equal(ends.length, 1);
  assert.equal(ends[0]?.groupId, 1n);
  assert.equal(ends[0]?.reason, "reset");
  // 失敗値が code を持たなければ error code は知らせない
  assert.isFalse(ends[0] !== undefined && "errorCode" in ends[0]);
  assert.isUndefined(ctx.sessionError.current);
});

/**
 * draft-ietf-moq-transport-23 Section 12.5: RESET_STREAM の error code は reset の理由を表す
 * (期限切れは DELIVERY_TIMEOUT、停滞の打ち切りは TOO_FAR_BEHIND など)。subgroupEnd の
 * errorCode で知らせれば、アプリは Object の欠落の経路を絞れる。未知の code は
 * INTERNAL_ERROR として扱う (Section 13)。
 */
test("Subgroup データストリーム: RESET_STREAM の error code を subgroupEnd の errorCode で知らせる", async () => {
  const cases: [number, DataStreamErrorCode][] = [
    [0x0, DataStreamErrorCode.INTERNAL_ERROR],
    [0x1, DataStreamErrorCode.CANCELLED],
    [0x2, DataStreamErrorCode.DELIVERY_TIMEOUT],
    [0x5, DataStreamErrorCode.TOO_FAR_BEHIND],
    [0x99, DataStreamErrorCode.INTERNAL_ERROR],
  ];
  for (const [streamErrorCode, expected] of cases) {
    const ctx = createDataStreamFinContext();
    const ends: SubgroupStreamEnd[] = [];
    const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {});
    subscriber.subgroupEndCallback = (end) => {
      ends.push(end);
    };
    ctx.internal.subscribersByAlias.set(7n, [subscriber]);

    const parts = buildSubgroupStreamParts();
    const handlePromise = ctx.run();
    await Promise.resolve();
    ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload]));
    await yieldToMacrotask();
    ctx.reset(Object.assign(new Error("reset by relay"), { source: "stream", streamErrorCode }));
    await handlePromise;

    assert.equal(ends.length, 1, `code 0x${streamErrorCode.toString(16)} の通知は 1 回`);
    assert.equal(ends[0]?.reason, "reset");
    assert.equal(
      ends[0]?.errorCode,
      expected,
      `code 0x${streamErrorCode.toString(16)} は 0x${expected.toString(16)} として知らせる`,
    );
    assert.isUndefined(ctx.sessionError.current);
  }
});

/**
 * draft-ietf-moq-transport-23 §11.3.2:
 * Object の途中で RESET_STREAM された場合も、その Object は配らずに残りバイトを
 * 捨て、セッションは閉じない (未完成 Object の途中で FIN されたときの
 * TRUNCATED_OBJECT とは異なる)。
 */
test("Subgroup データストリーム: Object 途中の RESET_STREAM は残りを捨ててセッションを閉じない", async () => {
  const ctx = createDataStreamFinContext();
  const received: MoqtObject[] = [];
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, (object) => {
    received.push(object);
  });
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  await Promise.resolve();

  ctx.enqueue(parts.headerBytes);
  await yieldToMacrotask();
  // Object の field の途中まで送ってから RESET_STREAM で閉じる
  ctx.enqueue(parts.fieldsBytes.slice(0, 3));
  await yieldToMacrotask();

  ctx.reset(Object.assign(new Error("reset by publisher"), { source: "stream" }));
  await handlePromise;

  assert.equal(received.length, 0);
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
});

/**
 * draft-ietf-moq-transport-23 §11.3.2:
 * 購読が未登録 (pending mode) の Subgroup ストリームが RESET_STREAM されても
 * abandon し、セッションは閉じない。
 */
test("Subgroup pending mode: RESET_STREAM で abandon しセッションを閉じない", async () => {
  const ctx = createDataStreamFinContext();
  const internals = ctx.session as unknown as { pendingSubgroupBuffer: { streamCount: number } };

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  await Promise.resolve();

  ctx.enqueue(parts.headerBytes);
  await yieldToMacrotask();

  ctx.reset(Object.assign(new Error("reset by publisher"), { source: "stream" }));
  await handlePromise;

  // pending entry は削除され、セッションは閉じない
  assert.equal(internals.pendingSubgroupBuffer.streamCount, 0);
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
});

test("Subgroup pending mode: Alias の確立後に空の Subgroup の FIN を通知する", async () => {
  const ctx = createDataStreamFinContext();
  const ends: SubgroupStreamEnd[] = [];
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {});
  subscriber.subgroupEndCallback = (end) => ends.push(end);

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  ctx.enqueue(parts.headerBytes);
  ctx.fin();
  await yieldToMacrotask();

  // §9.9 の Stream Count には Object がない Subgroup も含まれる。
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);
  ctx.session.pendingSubgroupBuffer.notifyAlias(7n, "subscriber");
  await handlePromise;
  assert.lengthOf(ends, 1);
  assert.equal(ends[0]?.reason, "fin");
  assert.equal(ctx.session.pendingSubgroupBuffer.streamCount, 0);
  assert.isUndefined(ctx.sessionError.current);
});

test("Subgroup pending mode: Alias が確立しないまま期限切れになった未完成 Object は破棄する", async () => {
  const ctx = createDataStreamFinContext({ pendingSubgroupTimeoutMs: 25 });
  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]));
  ctx.fin();
  await handlePromise;

  // 確立通知を受けなかったストリームの Object は復号せず、保持資源だけを解放する。
  assert.equal(ctx.session.pendingSubgroupBuffer.streamCount, 0);
  assert.equal(ctx.session.pendingSubgroupBuffer.totalBytes, 0);
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
});

test("Subgroup pending mode: Alias 確立前の未完成 FIN も合流後に TRUNCATED_OBJECT と判定する", async () => {
  const ctx = createDataStreamFinContext();
  let delivered = 0;
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => delivered++);
  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]));
  ctx.fin();
  await yieldToMacrotask();

  assert.equal(ctx.session.state, "connected");
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);
  ctx.session.pendingSubgroupBuffer.notifyAlias(7n, "subscriber");
  await handlePromise;
  assert.equal(delivered, 0);
  assert.instanceOf(ctx.sessionError.current, SessionError);
  assert.equal(ctx.sessionError.current.code, SessionErrorCode.TRUNCATED_OBJECT);
  assert.equal(ctx.session.pendingSubgroupBuffer.totalBytes, 0);
  assert.equal(ctx.session.state, "closed");
});

/**
 * draft-ietf-moq-transport-23 §11.3.1:
 * pending 中に subscriber が登録された場合は pending chunks を結合して
 * subscriber mode へ合流し、後続 Object が配信されることを検証する。
 * 本テストは逐次登録の合流を検証する。確立通知と同時に届いたチャンクは
 * pending read ごと引き継ぎ、通常の受信ループで 1 回だけ処理する。
 */
test("Subgroup pending mode: 待機中に subscriber 登録で合流し Object が配信される", async () => {
  const ctx = createDataStreamFinContext();
  let delivered = 0;
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {
    delivered++;
  });
  const internals = ctx.session as unknown as {
    pendingSubgroupBuffer: {
      streamCount: number;
      notifyAlias: (trackAlias: bigint, reason: "subscriber") => void;
    };
  };

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  ctx.enqueue(parts.headerBytes);
  await yieldToMacrotask();
  // pending 到達を確認する (到達前の notifyAlias は no-op になるため)
  assert.equal(internals.pendingSubgroupBuffer.streamCount, 1);
  // pending 中に subscriber を登録して通知する (SUBSCRIBE_OK 到着の再現)
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);
  internals.pendingSubgroupBuffer.notifyAlias(7n, "subscriber");
  // 残りの Object と FIN を流す
  ctx.enqueue(concatUint8Arrays([parts.fieldsBytes, parts.payload]));
  ctx.fin();
  await handlePromise;

  // 合流して Object 1 件が配信され、entry は削除される
  assert.equal(delivered, 1);
  assert.equal(internals.pendingSubgroupBuffer.streamCount, 0);
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
});

/**
 * Subgroup ヘッダーが途中で切れた FIN (done) は Object が開始する前であり、
 * handleIncomingStream のヘッダーパース部で黙殺される (§11.3 の判定対象外)。
 * この break が無いと解決済み read() の無限周回になるため、ハングしない
 * (= handlePromise が解決する) こととセッションを閉じないことを固定する。
 */
test("Subgroup データストリーム: ヘッダー途中切れの FIN は黙殺され閉じない", async () => {
  const ctx = createDataStreamFinContext();
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {});
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  // ヘッダーの最後の 1 バイトを欠落させて FIN
  ctx.enqueue(parts.headerBytes.slice(0, -1));
  ctx.fin();
  await handlePromise;

  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
});

/**
 * Fetch ヘッダー途中切れの FIN も Subgroup と同じく黙殺経路
 * (ヘッダーパース部の done break) であり、閉じないことを固定する。
 */
test("Fetch データストリーム: ヘッダー途中切れの FIN は黙殺され閉じない", async () => {
  const ctx = createDataStreamFinContext();
  const requestId = 1n;
  const fetcher = new FetcherImpl(
    ["live"],
    "video",
    requestId,
    () => {},
    () => {},
  );
  ctx.internal.fetchers.set(requestId, fetcher);

  const parts = buildFetchStreamParts(requestId);
  const handlePromise = ctx.run();
  // ヘッダーの最後の 1 バイトを欠落させて FIN
  ctx.enqueue(parts.headerBytes.slice(0, -1));
  ctx.fin();
  await handlePromise;

  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  // ヘッダー未確定のため fetchers の削除も handleEnd も行われない
  assert.equal(ctx.internal.fetchers.size, 1);
});

/**
 * draft-ietf-moq-transport-23 §11.3 (Streams):
 * Fetch データストリームでも未完成 Object の途中のピア FIN は
 * INVALID_PARAMETER でセッションを閉じることを検証する。
 * 加えて fetcher.handleEnd() が呼ばれない (正常終了として扱われない) ことを
 * end コールバックの未発火で検証し、fetcher が close() の markClosed で
 * 閉じられること (fetchers の Map エントリは削除されない) を検証する。
 */
test("Fetch データストリーム: 未完成 Object の途中でピア FIN されると TRUNCATED_OBJECT でセッションを閉じる", async () => {
  const ctx = createDataStreamFinContext();
  const requestId = 1n;
  let delivered = 0;
  let ended = false;
  const fetcher = new FetcherImpl(
    ["live"],
    "video",
    requestId,
    () => {
      delivered++;
    },
    () => {
      ended = true;
    },
  );
  ctx.internal.fetchers.set(requestId, fetcher);

  const parts = buildFetchStreamParts(requestId);
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]));
  ctx.fin();
  await handlePromise;

  assert.instanceOf(ctx.sessionError.current, SessionError);
  assert.equal(ctx.sessionError.current.code, SessionErrorCode.TRUNCATED_OBJECT);
  assert.match(ctx.sessionError.current.message, /fetch data stream ended with incomplete object/);
  assert.equal(ctx.session.state, "closed");
  // handleEnd() は呼ばれない (欠落を正常終了として通知しない)
  assert.isFalse(ended);
  assert.equal(delivered, 0);
  // fetcher は close() の markClosed で閉じられる (Map エントリは残る)
  assert.equal(fetcher.state, "closed");
  assert.equal(ctx.internal.fetchers.size, 1);
});

/**
 * draft-ietf-moq-transport-23 §9.11 (FETCH):
 * Object 0 件の FETCH 応答は FETCH_HEADER + FIN が正当な形
 * ("If no Objects exist in the requested range, the publisher opens the
 *  unidirectional stream, sends the FETCH_HEADER (see Section 11.4.1)
 *  and closes the stream with a FIN.")。
 * Fetch 側もヘッダーのみ FIN では handleEnd() による正常終了が通り、
 * セッションが閉じられないことを検証する。
 */
test("Fetch データストリーム: ヘッダーのみの FIN は正常終了しセッションは閉じない", async () => {
  const ctx = createDataStreamFinContext();
  const requestId = 1n;
  let ended = false;
  const fetcher = new FetcherImpl(
    ["live"],
    "video",
    requestId,
    () => {},
    () => {
      ended = true;
    },
  );
  ctx.internal.fetchers.set(requestId, fetcher);

  const parts = buildFetchStreamParts(requestId);
  const handlePromise = ctx.run();
  ctx.enqueue(parts.headerBytes);
  ctx.fin();
  await handlePromise;

  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.isTrue(ended);
  assert.equal(ctx.internal.fetchers.size, 0);
});

/**
 * 回帰ガード: Fetch データストリームで Object を完成させた状態の FIN は
 * 従来どおり正常終了 (handleEnd による end コールバック通知 + fetchers 削除)
 * であり、セッションは閉じられない。
 */
test("Fetch データストリーム: Object 完成後の FIN は正常終了しセッションは閉じない", async () => {
  const ctx = createDataStreamFinContext();
  const requestId = 1n;
  let delivered = 0;
  let ended = false;
  const fetcher = new FetcherImpl(
    ["live"],
    "video",
    requestId,
    () => {
      delivered++;
    },
    () => {
      ended = true;
    },
  );
  ctx.internal.fetchers.set(requestId, fetcher);

  const parts = buildFetchStreamParts(requestId);
  const handlePromise = ctx.run();
  // 途中チャンク (FIN なし) を経由して Object を完成させる
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]));
  ctx.enqueue(parts.payload.slice(4));
  ctx.fin();
  await handlePromise;

  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(delivered, 1);
  assert.isTrue(ended);
  assert.equal(ctx.internal.fetchers.size, 0);
});

// ============================================================================
// fill fetch ストリームの受信テスト
// draft-ietf-moq-transport-23 §3.4 (Fill Semantics)
// ============================================================================

/**
 * fill fetch ストリームの受信駆動コンテキストを構築する
 *
 * 購読 (SubscriberImpl) と fill 関連付けを登録し、FETCH_HEADER 形式の
 * fill ストリームを handleIncomingStream で駆動できるようにする。
 */
function createFillFetchStreamContext(
  options: { dataStreamMaxBufferBytes?: number; dataStreamMaxTotalBufferBytes?: number } = {},
): {
  ctx: ReturnType<typeof createDataStreamFinContext>;
  internals: {
    subscribers: Map<bigint, SubscriberImpl>;
    subscribersByAlias: Map<bigint, SubscriberImpl[]>;
    fillFetchTargets: Map<bigint, { subscriber: SubscriberImpl; groupOrder: GroupOrder }>;
  };
} {
  const ctx = createDataStreamFinContext(options);
  const internals = ctx.internal as unknown as {
    subscribers: Map<bigint, SubscriberImpl>;
    subscribersByAlias: Map<bigint, SubscriberImpl[]>;
    fillFetchTargets: Map<bigint, { subscriber: SubscriberImpl; groupOrder: GroupOrder }>;
  };
  return { ctx, internals };
}

/**
 * draft-ietf-moq-transport-23 §3.4:
 * SUBSCRIBE の Request ID を運ぶ fill fetch ストリーム (初期 fill) が、
 * 購読に紐付けて受信できることを検証する。FIN は fill 完了であり、
 * 関連付けが消え、購読自体は継続する。
 */
test("fill fetch ストリーム: 初期 fill (SUBSCRIBE Request ID) が購読に紐付けて受信される", async () => {
  const { ctx, internals } = createFillFetchStreamContext();
  const requestId = 2n;
  const received: MoqtObject[] = [];
  const subscriber = new SubscriberImpl(["live"], "video", requestId, 1n, (object) => {
    received.push(object);
  });
  internals.subscribers.set(requestId, subscriber);
  internals.fillFetchTargets.set(requestId, {
    subscriber,
    groupOrder: GroupOrder.ASCENDING,
  });
  // subscription では落とされる Location ({11, 0} 以降が通過し {10, 0} は不通過。
  // fill 経由は再適用を通さないため届く)
  subscriber.setLocationFilter({ startGroup: 0n });
  subscriber.setLargestLocation({ group: 10n, object: 0n });
  subscriber.resolveLocationFilter();

  // subscription 経由では Location Filter 再適用で {10, 0} が落ちる
  subscriber.handleObject({
    groupId: 10n,
    objectId: 0n,
    status: ObjectStatus.NORMAL,
    payload: new Uint8Array(),
  });
  assert.equal(received.length, 0);

  const parts = buildFetchStreamParts(requestId);
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload]));
  ctx.fin();
  await handlePromise;

  // fill オブジェクトが購読に配信され、関連付けが消える
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(received.length, 1);
  assert.equal(received[0].groupId, 10n);
  assert.equal(received[0].objectId, 0n);
  assert.deepEqual(received[0].payload, parts.payload);
  // fill 配線 (handleFillObject 経由) の回帰ガード
  assert.isTrue(received[0].fillDelivered);
  assert.equal(internals.fillFetchTargets.size, 0);
  // 購読自体は継続する
  assert.equal(subscriber.state, "active");
});

test("初回 fill の取り消しはそのストリームだけを止める", async () => {
  const subscriber = new SubscriberImpl(["live"], "video", 2n, 1n, () => {});
  let resolveCancelled!: (reason: unknown) => void;
  const cancelled = new Promise<unknown>((resolve) => {
    resolveCancelled = resolve;
  });
  const reader = new ReadableStream<Uint8Array>({
    cancel: resolveCancelled,
  }).getReader();
  const initial = createInitialFillFetchTarget(subscriber, "Ascending", undefined);
  initial.reader = reader;
  // 先に受理した更新の fill は初回 fill だけを取り消しても残る。
  const updated = createInitialFillFetchTarget(subscriber, "Ascending", undefined);
  const fillFetchTargets = new Map([
    [2n, initial],
    [4n, updated],
  ]);

  cancelFillFetchTarget({ fillFetchTargets }, 2n, "initial fill cancelled");

  assert.equal(await cancelled, "initial fill cancelled");
  assert.isUndefined(initial.reader);
  assert.isFalse(fillFetchTargets.has(2n));
  assert.equal(fillFetchTargets.get(4n), updated);
  assert.equal(subscriber.state, "active");
});

/**
 * draft-ietf-moq-transport-23 §3.4:
 * REQUEST_UPDATE の Request ID を運ぶ fill fetch ストリーム (後続 fill) が、
 * 応答済み (pending なし) でも購読に紐付けて受信できることを検証する。
 */
test("fill fetch ストリーム: 後続 fill (REQUEST_UPDATE Request ID、応答済み) が購読に紐付けて受信される", async () => {
  const { ctx, internals } = createFillFetchStreamContext();
  const subscribeRequestId = 2n;
  const updateRequestId = 100n;
  const received: MoqtObject[] = [];
  const subscriber = new SubscriberImpl(["live"], "video", subscribeRequestId, 1n, (object) => {
    received.push(object);
  });
  internals.subscribers.set(subscribeRequestId, subscriber);
  // REQUEST_OK 受理済みを模して pending なしで関連付けだけを残す
  internals.fillFetchTargets.set(updateRequestId, {
    subscriber,
    groupOrder: GroupOrder.ASCENDING,
  });

  const parts = buildFetchStreamParts(updateRequestId);
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload]));
  ctx.fin();
  await handlePromise;

  // fill オブジェクトが購読に配信され、関連付けが消える
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(received.length, 1);
  assert.equal(received[0].groupId, 10n);
  // fill 配線 (handleFillObject 経由) の回帰ガード
  assert.isTrue(received[0].fillDelivered);
  assert.isTrue(internals.fillFetchTargets.size === 0);
  assert.equal(subscriber.state, "active");
});

/**
 * draft-ietf-moq-transport-23 §11.3 (Streams):
 * fill fetch ストリームでも未完成 Object の途中の FIN は TRUNCATED_OBJECT で
 * セッションを閉じることを検証する (FETCH と同一の完全性規則)。
 */
test("fill fetch ストリーム: 未完成 Object の途中で FIN されるとセッションを閉じる", async () => {
  const { ctx, internals } = createFillFetchStreamContext();
  const requestId = 2n;
  let delivered = 0;
  const subscriber = new SubscriberImpl(["live"], "video", requestId, 1n, () => {
    delivered++;
  });
  internals.subscribers.set(requestId, subscriber);
  internals.fillFetchTargets.set(requestId, {
    subscriber,
    groupOrder: GroupOrder.ASCENDING,
  });

  const parts = buildFetchStreamParts(requestId);
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]));
  ctx.fin();
  await handlePromise;

  assert.instanceOf(ctx.sessionError.current, SessionError);
  assert.equal(ctx.sessionError.current.code, SessionErrorCode.TRUNCATED_OBJECT);
  assert.equal(delivered, 0);
});

/**
 * draft-ietf-moq-transport-23 §8.3:
 * "If a receiver understands a Type, and the following Value or Length/Value
 *  does not match the serialization defined by that Type, the receiver MUST
 *  close the session with MALFORMED_KEY_VALUE."
 * fill fetch ストリームの Object Properties でも既知 Type の Length 宣言超過は
 * セッションを閉じる (エラーコードを保持する)。
 */
test("fill fetch ストリーム: 既知 Type の Length 宣言超過で MALFORMED_KEY_VALUE", async () => {
  const { ctx, internals } = createFillFetchStreamContext();
  const requestId = 2n;
  let delivered = 0;
  const subscriber = new SubscriberImpl(["live"], "video", requestId, 1n, () => {
    delivered++;
  });
  internals.subscribers.set(requestId, subscriber);
  internals.fillFetchTargets.set(requestId, {
    subscriber,
    groupOrder: GroupOrder.ASCENDING,
  });

  // deltaId=0x0B (IMMUTABLE_PROPERTIES), length=5 宣言 + 2 バイトの切り詰め
  const parts = buildFetchStreamParts(requestId, new Uint8Array([0x0b, 0x05, 0xaa, 0xbb]));
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload]));
  ctx.fin();
  await handlePromise;

  assert.instanceOf(ctx.sessionError.current, SessionError);
  assert.equal(ctx.sessionError.current.code, SessionErrorCode.MALFORMED_KEY_VALUE);
  assert.equal(delivered, 0);
});

// ============================================================================
// データストリームの受信タイムアウト
// draft-ietf-moq-transport-23 §12.2 (DATA_STREAM_TIMEOUT)
// ============================================================================

/**
 * draft-ietf-moq-transport-23 §12.2:
 * DATA_STREAM_TIMEOUT (0x12) は「ピアが開いたデータストリームで送るべき
 * データを送るのに時間をかけすぎた」ことを示す。Object の途中バイトを保持した
 * ままピアが送信を止めた場合、期限でセッションを閉じる。
 */
test("データストリーム: 途中バイトを保持したままタイムアウトすると DATA_STREAM_TIMEOUT で閉じる", async () => {
  const ctx = createDataStreamFinContext({ dataStreamTimeoutMs: 20 });
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {});
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  // payload 宣言長 10 バイトに対し 4 バイトだけ送って止める
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]));
  await new Promise((resolve) => {
    setTimeout(resolve, 80);
  });
  // 期限切れで reader が cancel され読み取りループが終わる
  await handlePromise;

  assert.isDefined(ctx.sessionError.current);
  assert.instanceOf(ctx.sessionError.current, SessionError);
  assert.equal(
    (ctx.sessionError.current as SessionError).code,
    SessionErrorCode.DATA_STREAM_TIMEOUT,
  );
  assert.isTrue(ctx.sessionError.current!.message.includes("data stream timed out"));
});

test("fill FETCH: Object の境界ではタイムアウトせず、途中で止まると DATA_STREAM_TIMEOUT で閉じる", async () => {
  const ctx = createDataStreamFinContext({ dataStreamTimeoutMs: 20 });
  const received: bigint[] = [];
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, (object) => {
    received.push(object.objectId);
  });
  ctx.session.subscribers.set(1n, subscriber);
  ctx.session.fillFetchTargets.set(
    1n,
    createInitialFillFetchTarget(subscriber, "Ascending", undefined),
  );
  const reading = ctx.run();
  try {
    ctx.enqueue(
      concatUint8Arrays([
        encodeFetchHeader({ type: FetchHeaderType, requestId: 1n }),
        encodeFetchObjectFields({
          serializationFlags: createFirstFetchObjectFlags(),
          groupId: 0n,
          subgroupId: 0n,
          objectId: 0n,
          publisherPriority: 128,
          payloadLength: 1n,
        }),
        Uint8Array.of(1),
      ]),
    );
    // 次の Object が始まっていない待機は DATA_STREAM_TIMEOUT の対象外。
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    assert.deepEqual(received, [0n]);
    assert.equal(ctx.session.state, "connected");

    // Object ID の増分は暗黙の +1。宣言した 2 バイトのうち 1 バイトだけ送る。
    ctx.enqueue(Uint8Array.of(0, 2, 1));
    await waitForCondition(ctx.isCancelled, "fill の未完成 Object がタイムアウトする");
    assert.instanceOf(ctx.sessionError.current, SessionError);
    assert.equal(ctx.sessionError.current.code, SessionErrorCode.DATA_STREAM_TIMEOUT);
    assert.deepEqual(received, [0n]);
  } finally {
    if (!ctx.isCancelled()) ctx.fin();
    await reading;
  }
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);
  assert.isFalse(ctx.session.fillFetchTargets.has(1n));
});

test("fill FETCH: Group Order の確立待ちに入る前にバッファ上限を適用する", async () => {
  const ctx = createDataStreamFinContext({ dataStreamMaxTotalBufferBytes: 16 });
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {});
  const fillErrors: Error[] = [];
  subscriber.fillErrorCallback = (error) => fillErrors.push(error);
  const target = createInitialFillFetchTarget(subscriber, undefined, undefined);
  ctx.session.fillFetchTargets.set(1n, target);
  const reading = ctx.run();
  try {
    // 順序が分かるまで復号は保留するが、超過分をセッションの集計に残さない。
    ctx.enqueue(
      concatUint8Arrays([
        encodeFetchHeader({ type: FetchHeaderType, requestId: 1n }),
        new Uint8Array(17),
      ]),
    );
    await waitForMacrotask();
    assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);
    assert.isTrue(ctx.isCancelled());
    assert.lengthOf(fillErrors, 1);
    assert.match(fillErrors[0]!.message, /EXCESSIVE_LOAD/);
    assert.equal(subscriber.state, "active");
    assert.equal(ctx.session.state, "connected");
  } finally {
    deleteFillFetchTarget(ctx.session, 1n);
    await reading;
  }
});

test("fill FETCH: Group Order 待ちのリセットを SUBSCRIBE_OK より先に処理する", async () => {
  const ctx = createDataStreamFinContext();
  const delivered: MoqtObject[] = [];
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, (object) => {
    delivered.push(object);
  });
  const fillErrors: Error[] = [];
  subscriber.fillErrorCallback = (error) => fillErrors.push(error);
  const target = createInitialFillFetchTarget(subscriber, undefined, undefined);
  ctx.session.fillFetchTargets.set(1n, target);
  const reading = ctx.run();
  try {
    ctx.enqueue(buildInitialFillStreamChunk(1n));
    await yieldToMacrotask();
    assert.isDefined(target.reader);
    assert.isAbove(ctx.internal.dataStreamBufferedBytesTotal, 0);

    // 購読の応答や終了を待たずに fill の失敗を伝え、未処理バイトを解放する。
    const reset = Object.assign(new Error("fill reset before SUBSCRIBE_OK"), {
      source: "stream",
    });
    ctx.reset(reset);
    await yieldToMacrotask();
    assert.deepEqual(fillErrors, [reset]);
    assert.isEmpty(delivered);
    assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);
    assert.isFalse(ctx.session.fillFetchTargets.has(1n));
    assert.isUndefined(target.reader);
    assert.equal(subscriber.state, "active");
    assert.equal(ctx.session.state, "connected");
  } finally {
    deleteFillFetchTarget(ctx.session, 1n);
    await reading;
  }
});

// ============================================================================
// draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD): 受信バッファの上限
// ============================================================================

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9):
 * 確立後の受信データストリームのバッファが上限を超えたら当該ストリームを
 * 打ち切り、セッションは閉じない (Track 単位の失敗として購読へ通知する)。
 */
test("Subgroup データストリーム: バッファ上限を超えると打ち切られ購読が closed になる", async () => {
  // Object の payload 宣言長 10 バイトに対し上限 4 バイトを指定する
  // (ヘッダー解析直後の残バッファが既に上限を超える)
  const ctx = createDataStreamFinContext({ dataStreamMaxBufferBytes: 4 });
  const received: MoqtObject[] = [];
  const errors: Error[] = [];
  let endCalled = false;
  const subscriber = new SubscriberImpl(
    ["live"],
    "video",
    1n,
    7n,
    (object) => {
      received.push(object);
    },
    undefined,
    () => {
      endCalled = true;
    },
    (error) => {
      errors.push(error);
    },
  );
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);
  // 打ち切りで購読 (bidi リクエストストリーム) も終了することを検証するための参照
  const authoritativeInternals = ctx.internal as unknown as {
    subscribers: Map<bigint, unknown>;
    subscribersByAlias: Map<bigint, unknown[]>;
  };
  authoritativeInternals.subscribers.set(1n, subscriber);
  const subscribeWritable = new WritableStream<Uint8Array>();
  ctx.internal.requestStreams.set(1n, {
    stream: {
      readable: new ReadableStream<Uint8Array>(),
      writable: subscribeWritable,
    } as unknown as WebTransportBidirectionalStream,
    writer: subscribeWritable.getWriter(),
    controlReader: new ControlStreamReader(),
  });

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  // header + Object フィールド + payload の一部を 1 チャンクで送る (上限超過)
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]));
  await handlePromise;

  // セッションは閉じない (Track 単位の失敗である)
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  // Object は配信されず、正常終了も通知されない
  assert.equal(received.length, 0);
  assert.isFalse(endCalled);
  // 購読は error 通知を受けて closed になり、理由 (EXCESSIVE_LOAD) を判別できる
  assert.equal(errors.length, 1);
  assert.equal(
    (errors[0] as Error & { streamErrorCode?: number }).streamErrorCode,
    DataStreamErrorCode.EXCESSIVE_LOAD,
  );
  assert.isTrue(errors[0]!.message.includes("data stream buffer limit exceeded"));
  assert.equal(subscriber.state, "closed");
  // 受信方向は cancel (STOP_SENDING 相当) されている。reason に EXCESSIVE_LOAD の
  // コードが含まれる (cancelStreamQuiet は文字列 reason しか渡せないため)
  assert.isTrue(ctx.isCancelled());
  assert.equal(ctx.cancelReasons.length, 1);
  assert.isTrue(String(ctx.cancelReasons[0]).includes("code=9"));
  assert.isTrue(String(ctx.cancelReasons[0]).includes("trackAlias=7"));
  // 購読は bidi リクエストストリームごと終了する (STOP_SENDING + Map の掃除)
  assert.isFalse(authoritativeInternals.subscribersByAlias.has(7n));
});

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9):
 * 同一 Track Alias に複数の購読がある場合、上限超過では全購読へ失敗を通知する
 * (1 件目の通知中に unsubscribe されても取りこぼさない)。
 */
test("Subgroup データストリーム: バッファ上限超過で同一 alias の全購読が失敗する", async () => {
  const ctx = createDataStreamFinContext({ dataStreamMaxBufferBytes: 4 });
  const firstErrors: Error[] = [];
  const secondErrors: Error[] = [];
  // 1 件目は error コールバックの中で unsubscribe する (bidiCancelSubscription の
  // 同期 splice と合わせて、走査中の配列が縮む状況を作る)
  const first = new SubscriberImpl(
    ["live"],
    "video",
    1n,
    7n,
    () => {},
    undefined,
    undefined,
    (error) => {
      firstErrors.push(error);
      void first.unsubscribe();
    },
  );
  const second = new SubscriberImpl(
    ["live"],
    "video",
    3n,
    7n,
    () => {},
    undefined,
    undefined,
    (error) => {
      secondErrors.push(error);
    },
  );
  ctx.internal.subscribersByAlias.set(7n, [first, second]);

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]));
  await handlePromise;

  assert.equal(ctx.session.state, "connected");
  assert.equal(firstErrors.length, 1);
  assert.equal(secondErrors.length, 1);
  assert.equal(first.state, "closed");
  assert.equal(second.state, "closed");
  // alias のエントリは掃除される (購読が残らない)
  assert.isFalse(ctx.internal.subscribersByAlias.has(7n));
});

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9) / §3.2.4:
 * FETCH データストリームでバッファ上限を超えたら打ち切り、ピアの
 * RESET_STREAM と同じ後始末 (error 通知・fetchers からの削除) を行う。
 * 正常終了 (handleEnd) は通知しない。
 */
test("Fetch データストリーム: バッファ上限を超えると打ち切られ fetcher が失敗する", async () => {
  const ctx = createDataStreamFinContext({ dataStreamMaxBufferBytes: 8 });
  const requestId = 4n;
  const errors: Error[] = [];
  let endCalled = false;
  const fetcher = new FetcherImpl(
    ["live"],
    "video",
    requestId,
    () => {},
    () => {
      endCalled = true;
    },
    (error) => {
      errors.push(error);
    },
  );
  // requestsFetch が設定する onCancel 相当。実経路と同じ後始末
  // (bidi リクエストストリームへの STOP_SENDING、requestStreams / fetchers の削除)
  // を通すため、bidiCancelFetch を注入する
  fetcher.onCancel = async () => {
    await bidiCancelFetch(asBidiSessionInternal(ctx.session), fetcher);
  };
  ctx.internal.fetchers.set(requestId, fetcher);

  // draft-ietf-moq-transport-23 §10.8 / §10.9:
  // FETCH の終了で購読も尽きた Track の Prior ID Gap 追跡が捨てられることを検証する
  const trackKey = fetcher.getFullTrackNameKey();
  ctx.internal.priorGapTrackingByTrack.set(trackKey, {
    lastGroupId: 1n,
    lastObjectId: 0n,
    gaps: new Map(),
  } as unknown as PriorGapTracking);

  // bidi リクエストストリームを登録し、STOP_SENDING 相当 (reader.cancel) を観測する
  const bidiCancels: unknown[] = [];
  const bidiWritable = new WritableStream<Uint8Array>();
  const bidiReadable = new ReadableStream<Uint8Array>({
    cancel(reason) {
      bidiCancels.push(reason);
    },
  });
  ctx.internal.requestStreams.set(requestId, {
    stream: {
      readable: bidiReadable,
      writable: bidiWritable,
    } as unknown as WebTransportBidirectionalStream,
    writer: bidiWritable.getWriter(),
    controlReader: new ControlStreamReader(),
  });

  const parts = buildFetchStreamParts(requestId);
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]));
  await handlePromise;

  // セッションは閉じない (FETCH 単位の失敗である)
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.isFalse(endCalled);
  assert.equal(errors.length, 1);
  assert.equal(
    (errors[0] as Error & { streamErrorCode?: number }).streamErrorCode,
    DataStreamErrorCode.EXCESSIVE_LOAD,
  );
  assert.equal(fetcher.state, "closed");
  // draft-ietf-moq-transport-23 §3.2.4:
  // ローカル判断で FETCH state を破棄する場合は bidi リクエストストリームへ
  // STOP_SENDING を送る MUST であり、cancel() 経由で実行される
  assert.equal(bidiCancels.length, 1);
  assert.equal(bidiCancels[0], "fetch cancelled");
  // fetchers / requestStreams から削除される (cancel の後始末)
  assert.isFalse(ctx.internal.fetchers.has(requestId));
  assert.isFalse(ctx.internal.requestStreams.has(requestId));
  // 購読も尽きた Track の Prior ID Gap 追跡も捨てられる
  assert.isFalse(ctx.internal.priorGapTrackingByTrack.has(trackKey));
  // 受信方向は cancel (STOP_SENDING 相当) されている。reason に EXCESSIVE_LOAD の
  // コードと対象の Request ID が含まれる
  assert.isTrue(ctx.isCancelled());
  assert.equal(ctx.cancelReasons.length, 1);
  assert.isTrue(String(ctx.cancelReasons[0]).includes("code=9"));
  assert.isTrue(String(ctx.cancelReasons[0]).includes(`requestId=${requestId}`));
});

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9) / §3.4.1:
 * fill fetch ストリームでバッファ上限を超えたら打ち切り、関連付けを消して
 * アプリへ fillError で伝える。購読は継続する (終了通知は出さない)。
 */
test("fill fetch ストリーム: バッファ上限を超えると打ち切られ購読は継続する", async () => {
  const { ctx, internals } = createFillFetchStreamContext({ dataStreamMaxBufferBytes: 8 });
  const requestId = 2n;
  const fillErrors: Error[] = [];
  let endCalled = false;
  let notifiedSubscriptionError: Error | undefined;
  const subscriber = new SubscriberImpl(
    ["live"],
    "video",
    requestId,
    1n,
    () => {},
    undefined,
    () => {
      endCalled = true;
    },
    (error) => {
      notifiedSubscriptionError = error;
    },
  );
  subscriber.fillErrorCallback = (error) => {
    fillErrors.push(error);
  };
  internals.subscribers.set(requestId, subscriber);
  internals.fillFetchTargets.set(requestId, {
    subscriber,
    groupOrder: GroupOrder.ASCENDING,
  });

  const parts = buildFetchStreamParts(requestId);
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]));
  await handlePromise;

  // セッションは閉じない。fill の失敗は購読に波及しない (§3.4.1)
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.isUndefined(notifiedSubscriptionError);
  assert.isFalse(endCalled);
  assert.equal(subscriber.state, "active");
  // アプリへは fillError で失敗を伝え、関連付けを消す
  assert.equal(fillErrors.length, 1);
  assert.equal(
    (fillErrors[0] as Error & { streamErrorCode?: number }).streamErrorCode,
    DataStreamErrorCode.EXCESSIVE_LOAD,
  );
  assert.isFalse(internals.fillFetchTargets.has(requestId));
  // 受信方向は cancel (STOP_SENDING 相当) されている。reason に EXCESSIVE_LOAD の
  // コードと上限・実測値が含まれる
  assert.isTrue(ctx.isCancelled());
  assert.equal(ctx.cancelReasons.length, 1);
  assert.isTrue(String(ctx.cancelReasons[0]).includes("code=9"));
  assert.isTrue(String(ctx.cancelReasons[0]).includes("limit=8"));
  assert.isTrue(String(ctx.cancelReasons[0]).includes("buffered="));
});

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9):
 * バッファ長が上限と等しい場合は打ち切らない (超過のみが対象)。
 */
test("Subgroup データストリーム: バッファ長が上限ちょうどなら打ち切らない", async () => {
  // ヘッダー解析後の残バッファは Object フィールド 2 バイト + payload 10 バイト
  // になるため、上限にその値を指定する (チャンク追記直後の検査を通過させる)
  const ctx = createDataStreamFinContext({ dataStreamMaxBufferBytes: 12 });
  const received: MoqtObject[] = [];
  const errors: Error[] = [];
  const subscriber = new SubscriberImpl(
    ["live"],
    "video",
    1n,
    7n,
    (object) => {
      received.push(object);
    },
    undefined,
    undefined,
    (error) => {
      errors.push(error);
    },
  );
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload]));
  await yieldToMacrotask();
  ctx.fin();
  await handlePromise;

  assert.isUndefined(ctx.sessionError.current);
  assert.equal(errors.length, 0);
  assert.isFalse(ctx.isCancelled());
  assert.equal(received.length, 1);
});

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9):
 * 上限に 0 以下を指定すると上限判定を無効にする (打ち切らない)。
 */
test("Subgroup データストリーム: 上限 0 以下なら打ち切らない", async () => {
  const ctx = createDataStreamFinContext({ dataStreamMaxBufferBytes: 0 });
  const received: MoqtObject[] = [];
  const errors: Error[] = [];
  const subscriber = new SubscriberImpl(
    ["live"],
    "video",
    1n,
    7n,
    (object) => {
      received.push(object);
    },
    undefined,
    undefined,
    (error) => {
      errors.push(error);
    },
  );
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload]));
  await yieldToMacrotask();
  ctx.fin();
  await handlePromise;

  assert.isUndefined(ctx.sessionError.current);
  assert.equal(errors.length, 0);
  assert.isFalse(ctx.isCancelled());
  assert.equal(received.length, 1);
});

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9):
 * fill fetch ストリームでも、チャンクを追記した直後の検査で上限超過を検出する
 * (初回チャンクがヘッダーのみで、次のチャンクで上限を超える場合)。
 */
test("fill fetch ストリーム: 追記直後に上限を超えると打ち切られる", async () => {
  const { ctx, internals } = createFillFetchStreamContext({ dataStreamMaxBufferBytes: 8 });
  const requestId = 2n;
  const received: MoqtObject[] = [];
  const fillErrors: Error[] = [];
  const subscriber = new SubscriberImpl(["live"], "video", requestId, 1n, (object) => {
    received.push(object);
  });
  subscriber.fillErrorCallback = (error) => {
    fillErrors.push(error);
  };
  internals.subscribers.set(requestId, subscriber);
  internals.fillFetchTargets.set(requestId, {
    subscriber,
    groupOrder: GroupOrder.ASCENDING,
  });

  const parts = buildFetchStreamParts(requestId);
  const handlePromise = ctx.run();
  // 初回チャンクはヘッダーのみ (ループ先頭の検査は通過する)
  ctx.enqueue(parts.headerBytes);
  await yieldToMacrotask();
  // 2 回目のチャンクで完成した Object (フィールド 6 バイト + payload 10 バイト) が
  // 届き、上限 (8) を超える。追記直後に検査しないと、この Object は配信されてしまう
  ctx.enqueue(concatUint8Arrays([parts.fieldsBytes, parts.payload]));
  await handlePromise;

  assert.equal(ctx.session.state, "connected");
  // Object は配信されず、fillError で失敗が伝わる
  assert.equal(received.length, 0);
  assert.equal(fillErrors.length, 1);
  assert.equal(
    (fillErrors[0] as Error & { streamErrorCode?: number }).streamErrorCode,
    DataStreamErrorCode.EXCESSIVE_LOAD,
  );
  assert.isFalse(internals.fillFetchTargets.has(requestId));
  assert.isTrue(ctx.isCancelled());
});

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9):
 * 上限以下の受信は従来どおり配信される (打ち切らない)。
 */
test("Subgroup データストリーム: バッファ上限以下なら従来どおり配信される", async () => {
  // 1 チャンクの追記が上限を超えない範囲に収める
  const ctx = createDataStreamFinContext({ dataStreamMaxBufferBytes: 1024 });
  const received: MoqtObject[] = [];
  const errors: Error[] = [];
  const subscriber = new SubscriberImpl(
    ["live"],
    "video",
    1n,
    7n,
    (object) => {
      received.push(object);
    },
    undefined,
    undefined,
    (error) => {
      errors.push(error);
    },
  );
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  // header + Object フィールドを先に送り、payload を別チャンクで送る
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes]));
  await yieldToMacrotask();
  ctx.enqueue(parts.payload);
  await yieldToMacrotask();
  ctx.fin();
  await handlePromise;

  assert.isUndefined(ctx.sessionError.current);
  assert.equal(errors.length, 0);
  assert.equal(subscriber.state, "active");
  assert.equal(received.length, 1);
  assert.equal(received[0]!.payload.byteLength, 10);
});

// ============================================================================
// draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD): セッション全体の合計上限
// ============================================================================

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9):
 * ストリーム単位の上限に収まっていても、セッション全体の合計が上限を超えたら、
 * 超過の原因になったストリームだけを打ち切り、他のストリームとセッションは継続する。
 */
test("データストリーム: 合計のバッファ上限を超えると超過の原因になった 1 本だけが打ち切られる", async () => {
  // ヘッダー解析後は Object のフィールドと payload の先頭 4 バイトがバッファに残る
  const firstParts = buildSubgroupStreamPartsForAlias(7n, 10);
  const secondParts = buildSubgroupStreamPartsForAlias(8n, 10);
  const heldBytes = firstParts.fieldsBytes.byteLength + 4;
  // ストリーム単位の上限は十分大きく取り、合計の上限だけで打ち切る。
  // 合計の上限は 2 本が保持する合計ちょうどにし、そこまでは打ち切らない
  const ctx = createDataStreamFinContext({
    dataStreamMaxBufferBytes: 1024,
    dataStreamMaxTotalBufferBytes: heldBytes * 2,
  });

  const firstReceived: MoqtObject[] = [];
  const firstErrors: Error[] = [];
  const firstSubscriber = new SubscriberImpl(
    ["live"],
    "video",
    1n,
    7n,
    (object) => {
      firstReceived.push(object);
    },
    undefined,
    undefined,
    (error) => {
      firstErrors.push(error);
    },
  );
  ctx.internal.subscribersByAlias.set(7n, [firstSubscriber]);

  const secondReceived: MoqtObject[] = [];
  const secondErrors: Error[] = [];
  const secondSubscriber = new SubscriberImpl(
    ["live"],
    "video",
    2n,
    8n,
    (object) => {
      secondReceived.push(object);
    },
    undefined,
    undefined,
    (error) => {
      secondErrors.push(error);
    },
  );
  ctx.internal.subscribersByAlias.set(8n, [secondSubscriber]);

  // 1 本目が Object の途中まで保持する (合計は上限の半分)
  const firstPromise = ctx.run();
  ctx.enqueue(
    concatUint8Arrays([
      firstParts.headerBytes,
      firstParts.fieldsBytes,
      firstParts.payload.slice(0, 4),
    ]),
  );
  await yieldToMacrotask();
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, heldBytes);
  assert.isFalse(ctx.isCancelled());

  // 2 本目も Object の途中まで保持する (合計は上限ちょうど。ここでは打ち切らない)
  const second = ctx.openStream();
  const secondPromise = second.run();
  second.enqueue(
    concatUint8Arrays([
      secondParts.headerBytes,
      secondParts.fieldsBytes,
      secondParts.payload.slice(0, 4),
    ]),
  );
  await yieldToMacrotask();
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, heldBytes * 2);
  assert.isFalse(second.isCancelled());

  // 2 本目が残りの payload を追記すると合計が上限を超える。超過の原因は追記した
  // 2 本目であるため、2 本目だけが打ち切られる
  second.enqueue(secondParts.payload.slice(4));
  await secondPromise;

  assert.isTrue(second.isCancelled());
  assert.equal(second.cancelReasons.length, 1);
  assert.isTrue(String(second.cancelReasons[0]).includes("code=9"));
  assert.isTrue(String(second.cancelReasons[0]).includes("trackAlias=8"));
  assert.isTrue(String(second.cancelReasons[0]).includes(`totalLimit=${heldBytes * 2}`));
  // 2 本目の購読は EXCESSIVE_LOAD で失敗し、Object は配信されない
  assert.equal(secondErrors.length, 1);
  assert.equal(
    (secondErrors[0] as Error & { streamErrorCode?: number }).streamErrorCode,
    DataStreamErrorCode.EXCESSIVE_LOAD,
  );
  assert.equal(secondSubscriber.state, "closed");
  assert.equal(secondReceived.length, 0);
  // 打ち切られた 2 本目の保持バイトは合計から減り、1 本目の分だけが残る
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, heldBytes);

  // 1 本目は打ち切られず、残りの payload と FIN で Object が配信される
  assert.isFalse(ctx.isCancelled());
  assert.equal(firstErrors.length, 0);
  ctx.enqueue(firstParts.payload.slice(4));
  await yieldToMacrotask();
  assert.equal(firstReceived.length, 1);
  ctx.fin();
  await firstPromise;

  // セッションは閉じず、1 本目の終了で合計は 0 に戻る
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(firstSubscriber.state, "active");
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);
});

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9):
 * 打ち切りを決めたストリームの計上分は、打ち切りの await の前に解放される。
 * 解放をストリーム終了の finally まで遅らせると、await 中も合計が上限超過のままに
 * なり、その間に追記した無関係なストリームが巻き添えで打ち切られる。
 */
test("データストリーム: 打ち切りの await 中に追記した他のストリームは巻き添えで打ち切られない", async () => {
  const firstParts = buildSubgroupStreamPartsForAlias(7n, 10);
  const secondParts = buildSubgroupStreamPartsForAlias(8n, 10);
  // ヘッダー解析後は Object のフィールドと payload の先頭 4 バイトがバッファに残る
  const heldBytes = firstParts.fieldsBytes.byteLength + 4;
  // 打ち切りの完了 (readable の cancel) をテストが解放するまで保留する
  let releaseCancel: () => void = () => {};
  const holdCancel = new Promise<void>((resolve) => {
    releaseCancel = resolve;
  });
  const ctx = createDataStreamFinContext({
    dataStreamMaxBufferBytes: 1024,
    dataStreamMaxTotalBufferBytes: heldBytes,
    holdCancel,
  });

  const firstErrors: Error[] = [];
  ctx.internal.subscribersByAlias.set(7n, [
    new SubscriberImpl(
      ["live"],
      "video",
      1n,
      7n,
      () => {},
      undefined,
      undefined,
      (error) => {
        firstErrors.push(error);
      },
    ),
  ]);
  const secondReceived: MoqtObject[] = [];
  ctx.internal.subscribersByAlias.set(8n, [
    new SubscriberImpl(
      ["live"],
      "video",
      2n,
      8n,
      (object) => {
        secondReceived.push(object);
      },
      undefined,
      undefined,
      () => {},
    ),
  ]);

  // 1 本目: 上限ちょうどまで保持する
  const firstPromise = ctx.run();
  ctx.enqueue(
    concatUint8Arrays([
      firstParts.headerBytes,
      firstParts.fieldsBytes,
      firstParts.payload.slice(0, 4),
    ]),
  );
  await yieldToMacrotask();
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, heldBytes);
  assert.isFalse(ctx.isCancelled());

  // 1 本目が 1 バイト追記して上限を超えると打ち切りが始まるが、cancel は保留中である
  ctx.enqueue(firstParts.payload.slice(4, 5));
  await yieldToMacrotask();
  assert.isTrue(ctx.isCancelled());
  // 打ち切りが終わる前に計上分が解放されていること (解放が遅れると合計が残る)
  assert.isBelow(ctx.internal.dataStreamBufferedBytesTotal, heldBytes);

  // 2 本目が同じだけ保持しても、合計は上限以下であり巻き添えで打ち切られない
  const second = ctx.openStream();
  const secondPromise = second.run();
  second.enqueue(
    concatUint8Arrays([
      secondParts.headerBytes,
      secondParts.fieldsBytes,
      secondParts.payload.slice(0, 4),
    ]),
  );
  await yieldToMacrotask();
  assert.isFalse(second.isCancelled());
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, heldBytes);

  // 保留していた打ち切りを解放すると、超過の原因である 1 本目だけが EXCESSIVE_LOAD で終わる
  releaseCancel();
  await firstPromise;
  assert.equal(firstErrors.length, 1);
  assert.equal(
    (firstErrors[0] as Error & { streamErrorCode?: number }).streamErrorCode,
    DataStreamErrorCode.EXCESSIVE_LOAD,
  );
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, heldBytes);

  // 後始末のため 2 本目をピアの RESET_STREAM で終える (終了で合計から減る)
  second.reset(Object.assign(new Error("reset by publisher"), { source: "stream" }));
  await secondPromise;
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);
});

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9) / §11.5.1 (Padding Streams):
 * padding ストリームのデータは読み捨てるため保持しない。計上を drain の終わりまで
 * 残すと、FIN しない padding ストリームを開くだけで合計が上限超過のまま固定され、
 * その間に追記した他のストリームが巻き添えで打ち切られる。
 */
test("データストリーム: FIN しない padding ストリームのバイトは合計に残らない", async () => {
  const parts = buildSubgroupStreamPartsForAlias(7n, 10);
  const heldBytes = parts.fieldsBytes.byteLength + 4;
  // 1 本の Subgroup ストリームが保持する分を上限にする
  const ctx = createDataStreamFinContext({
    dataStreamMaxBufferBytes: 1024,
    dataStreamMaxTotalBufferBytes: heldBytes,
  });
  ctx.internal.subscribersByAlias.set(7n, [
    new SubscriberImpl(["live"], "video", 1n, 7n, () => {}),
  ]);

  // 1 本目: padding ストリームを開き、FIN せずに読み捨てさせる
  const paddingPromise = ctx.run();
  ctx.enqueue(encodeVarint(0x132b3e28));
  await yieldToMacrotask();
  // 読み捨てた分は合計に残らない
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);

  // 2 本目が上限ちょうどまで保持しても、巻き添えで打ち切られない
  const second = ctx.openStream();
  const secondPromise = second.run();
  second.enqueue(
    concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]),
  );
  await yieldToMacrotask();
  assert.isFalse(second.isCancelled());
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, heldBytes);

  // 後始末: FIN せずに読み捨てていた padding ストリームをピアの FIN で終える
  ctx.fin();
  await paddingPromise;
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");

  // 2 本目は上限ちょうどの保持のまま Object を完成させられないため、
  // ピアの RESET_STREAM で終える (終了で合計から減る)
  second.reset(Object.assign(new Error("reset by publisher"), { source: "stream" }));
  await secondPromise;
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);
});

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9):
 * 合計が上限と等しい場合は打ち切らない (超過のみが対象)。2 本が同時に保持する合計が
 * 上限ちょうどでも打ち切らず、上限ちょうどの Object も従来どおり配信される。
 */
test("データストリーム: 合計が上限ちょうどなら打ち切らない", async () => {
  const firstParts = buildSubgroupStreamPartsForAlias(7n, 10);
  const secondParts = buildSubgroupStreamPartsForAlias(8n, 10);
  const heldBytes = firstParts.fieldsBytes.byteLength + 4;
  // 2 本が保持する合計ちょうどを上限にする
  const ctx = createDataStreamFinContext({
    dataStreamMaxBufferBytes: 1024,
    dataStreamMaxTotalBufferBytes: heldBytes * 2,
  });

  const firstReceived: MoqtObject[] = [];
  const secondReceived: MoqtObject[] = [];
  const firstSubscriber = new SubscriberImpl(["live"], "video", 1n, 7n, (object) => {
    firstReceived.push(object);
  });
  const secondSubscriber = new SubscriberImpl(["live"], "video", 2n, 8n, (object) => {
    secondReceived.push(object);
  });
  ctx.internal.subscribersByAlias.set(7n, [firstSubscriber]);
  ctx.internal.subscribersByAlias.set(8n, [secondSubscriber]);

  const firstPromise = ctx.run();
  ctx.enqueue(
    concatUint8Arrays([
      firstParts.headerBytes,
      firstParts.fieldsBytes,
      firstParts.payload.slice(0, 4),
    ]),
  );
  await yieldToMacrotask();
  const second = ctx.openStream();
  const secondPromise = second.run();
  second.enqueue(
    concatUint8Arrays([
      secondParts.headerBytes,
      secondParts.fieldsBytes,
      secondParts.payload.slice(0, 4),
    ]),
  );
  await yieldToMacrotask();

  // 合計は上限ちょうどであり、どちらも打ち切られていない
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, heldBytes * 2);
  assert.isFalse(ctx.isCancelled());
  assert.isFalse(second.isCancelled());
  assert.equal(firstReceived.length, 0);
  assert.equal(secondReceived.length, 0);

  // 後始末のため両方をピアの RESET_STREAM で終える (終了で合計から減る)
  ctx.reset(Object.assign(new Error("reset by publisher"), { source: "stream" }));
  second.reset(Object.assign(new Error("reset by publisher"), { source: "stream" }));
  await Promise.all([firstPromise, secondPromise]);
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);

  // 1 本だけで送ると、追記直後 (ヘッダー解析後) の合計は上限ちょうどになり、
  // 打ち切られずに Object が配信される
  const third = ctx.openStream();
  const thirdPromise = third.run();
  third.enqueue(
    concatUint8Arrays([firstParts.headerBytes, firstParts.fieldsBytes, firstParts.payload]),
  );
  await yieldToMacrotask();
  assert.equal(firstReceived.length, 1);
  assert.isFalse(third.isCancelled());
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);
  third.fin();
  await thirdPromise;
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
});

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9):
 * ストリームがピアの RESET_STREAM で終わっても、ピア起因でない読み取りエラーで
 * 終わっても、そのストリームが保持していたバイトは合計から減る (合計が単調増加しない)。
 */
test("データストリーム: peer reset と読み取り例外で保持バイトが合計から減る", async () => {
  const parts = buildSubgroupStreamPartsForAlias(7n, 10);
  const heldBytes = parts.fieldsBytes.byteLength + 4;
  const ctx = createDataStreamFinContext({
    dataStreamMaxBufferBytes: 1024,
    dataStreamMaxTotalBufferBytes: 1024,
  });
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {});
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  // 1 本目: 未完成 Object を保持したままピアの RESET_STREAM で終わる
  const firstPromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]));
  await yieldToMacrotask();
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, heldBytes);
  ctx.reset(Object.assign(new Error("reset by publisher"), { source: "stream" }));
  await firstPromise;
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);

  // 2 本目: 未完成 Object を保持したまま、ピア起因でない読み取りエラーで終わる。
  // ヘッダー解析中の catch が INTERNAL_ERROR でセッションを閉じる既存の挙動だが、
  // 閉じる前にストリームが保持していたバイトは合計から解放される
  const second = ctx.openStream();
  const secondPromise = second.run();
  second.enqueue(
    concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]),
  );
  await yieldToMacrotask();
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, heldBytes);
  second.reset(new Error("stream read failed"));
  await secondPromise;
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);
  assert.instanceOf(ctx.sessionError.current, SessionError);
  assert.equal(ctx.sessionError.current.code, SessionErrorCode.INTERNAL_ERROR);
  assert.equal(ctx.session.state, "closed");
});

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9) / §11.3 (Streams):
 * 未完成 Object の途中の FIN は TRUNCATED_OBJECT でセッションを閉じるが、
 * その前にストリームが保持していたバイトは合計から減る (FIN でも単調増加しない)。
 */
test("データストリーム: 未完成 Object の FIN でも保持バイトが合計から減る", async () => {
  const parts = buildSubgroupStreamPartsForAlias(7n, 10);
  const heldBytes = parts.fieldsBytes.byteLength + 4;
  const ctx = createDataStreamFinContext({
    dataStreamMaxBufferBytes: 1024,
    dataStreamMaxTotalBufferBytes: 1024,
  });
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {});
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]));
  await yieldToMacrotask();
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, heldBytes);

  ctx.fin();
  await handlePromise;

  // 未完成 Object の FIN はセッションを閉じるが、保持していたバイトは解放される
  assert.instanceOf(ctx.sessionError.current, SessionError);
  assert.equal(ctx.sessionError.current.code, SessionErrorCode.TRUNCATED_OBJECT);
  assert.equal(ctx.session.state, "closed");
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);
});

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9) / §3.1.3.1:
 * Track Alias 未確立 (pending mode) の保持バイトは pendingSubgroupBuffer の
 * per-session 上限が管理するため、セッションの合計には二重計上しない。
 * subscriber mode へ合流した時点で合計へ載せる。
 */
test("Subgroup pending mode: 保持バイトが合計へ二重計上されない", async () => {
  const ctx = createDataStreamFinContext({
    dataStreamMaxBufferBytes: 1024,
    dataStreamMaxTotalBufferBytes: 1024,
  });
  const internals = ctx.session as unknown as {
    pendingSubgroupBuffer: {
      streamCount: number;
      totalBytes: number;
      notifyAlias: (trackAlias: bigint, reason: "subscriber") => void;
    };
  };

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]));
  await yieldToMacrotask();

  // pending entry が保持しているが、セッションの合計には載っていない
  assert.equal(internals.pendingSubgroupBuffer.streamCount, 1);
  const pendingHeldBytes = internals.pendingSubgroupBuffer.totalBytes;
  assert.isTrue(pendingHeldBytes > 0);
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);

  // subscriber を登録して合流すると、pending が保持していたバイトが合計へ載る
  const received: MoqtObject[] = [];
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, (object) => {
    received.push(object);
  });
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);
  internals.pendingSubgroupBuffer.notifyAlias(7n, "subscriber");
  await yieldToMacrotask();
  assert.equal(internals.pendingSubgroupBuffer.streamCount, 0);
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, pendingHeldBytes);

  // 残りの payload と FIN で Object が配信され、終了で合計が 0 に戻る
  ctx.enqueue(parts.payload.slice(4));
  ctx.fin();
  await handlePromise;

  assert.equal(received.length, 1);
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);
});

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9) / §3.1.3.1:
 * pending mode から subscriber mode へ合流したストリームの計上を呼び出し元の Subgroup
 * ループ先頭まで判定しないと、その間 (async 関数の解決を待つ間) に追記した別の
 * ストリームが超過の原因と誤判定されて巻き添えで打ち切られる。合流の直後の同期区間で
 * 判定し、超過の原因である合流したストリームだけを打ち切る。
 */
test("Subgroup pending mode: 合流で上限を超えても追記した他のストリームは巻き添えで打ち切られない", async () => {
  const pendingParts = buildSubgroupStreamPartsForAlias(7n, 10);
  const secondParts = buildSubgroupStreamPartsForAlias(8n, 10);
  // pending と 2 本目が最初に保持する payload のバイト数と、合流の窓で 2 本目が
  // 追記する payload のバイト数 (payload は 10 バイトで、この時点では Object が未完成)
  const splitBytes = 6;
  const windowBytes = 2;
  const secondHeldBytes = secondParts.fieldsBytes.byteLength + splitBytes;
  const secondPartialHeldBytes = secondHeldBytes + windowBytes;
  // 2 本目が完成した Object まで保持しても上限に収まる値にする
  const secondFullHeldBytes = secondParts.fieldsBytes.byteLength + secondParts.payload.byteLength;
  const ctx = createDataStreamFinContext({
    dataStreamMaxBufferBytes: 1024,
    // 合流で載る pending のバイト (secondHeldBytes と同じ) と 2 本目の保持の合計は
    // 上限を超え、2 本目が単独で保持する分 (secondFullHeldBytes) は超えない値
    dataStreamMaxTotalBufferBytes: secondFullHeldBytes + 2,
  });
  const internals = ctx.session as unknown as {
    pendingSubgroupBuffer: {
      streamCount: number;
      totalBytes: number;
      notifyAlias: (trackAlias: bigint, reason: "subscriber") => void;
    };
  };

  // 1 本目: 購読が未登録のまま Subgroup ストリームを開き、pending mode で保持させる
  const pendingPromise = ctx.run();
  ctx.enqueue(
    concatUint8Arrays([
      pendingParts.headerBytes,
      pendingParts.fieldsBytes,
      pendingParts.payload.slice(0, splitBytes),
    ]),
  );
  await yieldToMacrotask();
  assert.equal(internals.pendingSubgroupBuffer.streamCount, 1);
  const pendingHeldBytes = internals.pendingSubgroupBuffer.totalBytes;
  assert.equal(pendingHeldBytes, secondHeldBytes);
  // pending mode のバイトはセッションの合計には載らない
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);

  // 2 本目: subscriber mode で保持バイトを計上する
  const secondReceived: MoqtObject[] = [];
  const secondErrors: Error[] = [];
  const secondSubscriber = new SubscriberImpl(
    ["live"],
    "video",
    2n,
    8n,
    (object) => {
      secondReceived.push(object);
    },
    undefined,
    undefined,
    (error) => {
      secondErrors.push(error);
    },
  );
  ctx.internal.subscribersByAlias.set(8n, [secondSubscriber]);
  const second = ctx.openStream();
  const secondPromise = second.run();
  second.enqueue(
    concatUint8Arrays([
      secondParts.headerBytes,
      secondParts.fieldsBytes,
      secondParts.payload.slice(0, splitBytes),
    ]),
  );
  await yieldToMacrotask();
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, secondHeldBytes);
  assert.isFalse(second.isCancelled());

  // 1 本目に購読を登録して合流させる。合流の通知は Promise.race の解決を挟むため、
  // その分のマイクロタスク (2 回) を先に進めてから 2 本目の追記を積む。こうすると
  // 2 本目の追記は、合流で合計を押し上げた後に呼び出し元のループ先頭の判定へ到達
  // するまでの窓 (async 関数の解決を待つ間) に処理される。判定を合流の直後に同期で
  // 行わないと、この追記が超過の原因と誤判定されて 2 本目が巻き添えで打ち切られる。
  // 窓に入ったことは下の reason の total= (合流の計上を含む値) で確認する
  const pendingErrors: Error[] = [];
  const pendingSubscriber = new SubscriberImpl(
    ["live"],
    "video",
    1n,
    7n,
    () => {},
    undefined,
    undefined,
    (error) => {
      pendingErrors.push(error);
    },
  );
  ctx.internal.subscribersByAlias.set(7n, [pendingSubscriber]);
  internals.pendingSubgroupBuffer.notifyAlias(7n, "subscriber");
  await Promise.resolve();
  await Promise.resolve();
  second.enqueue(secondParts.payload.slice(splitBytes, splitBytes + windowBytes));
  await yieldToMacrotask();

  // 2 本目は巻き添えで打ち切られず、追記したバイトを保持したまま受信を継続する。
  // 判定が合流の直後でないと、合流で合計を押し上げた後に追記したこのストリームが
  // 超過の原因と誤判定されて打ち切られる
  assert.isFalse(second.isCancelled());
  assert.equal(secondErrors.length, 0);
  assert.equal(secondSubscriber.state, "active");
  assert.equal(secondReceived.length, 0);
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, secondPartialHeldBytes);

  // 打ち切られたのは合流で合計を押し上げた 1 本目だけである。診断の total= は
  // 解放後の値ではなく判定時の合計であり、この値が pending と 2 本目の保持の合計に
  // なることが「合流の計上の後に 2 本目が追記した」順序の証明でもある
  assert.isTrue(ctx.isCancelled());
  assert.equal(ctx.cancelReasons.length, 1);
  assert.isTrue(String(ctx.cancelReasons[0]).includes("code=9"));
  assert.isTrue(String(ctx.cancelReasons[0]).includes("trackAlias=7"));
  assert.isTrue(
    String(ctx.cancelReasons[0]).includes(`total=${secondHeldBytes + pendingHeldBytes}`),
  );
  assert.equal(pendingErrors.length, 1);
  assert.equal(
    (pendingErrors[0] as Error & { streamErrorCode?: number }).streamErrorCode,
    DataStreamErrorCode.EXCESSIVE_LOAD,
  );
  assert.equal(pendingSubscriber.state, "closed");
  await pendingPromise;
  // 合流した pending entry は取り除かれ、二重計上も残らない
  assert.equal(internals.pendingSubgroupBuffer.streamCount, 0);
  assert.equal(internals.pendingSubgroupBuffer.totalBytes, 0);

  // 残りの payload と FIN で Object が配信され、終了で合計が 0 に戻る
  second.enqueue(secondParts.payload.slice(splitBytes + windowBytes));
  await yieldToMacrotask();
  assert.equal(secondReceived.length, 1);
  assert.equal(secondReceived[0]!.payload.byteLength, secondParts.payload.byteLength);
  second.fin();
  await secondPromise;
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);
});

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9) / §3.4.1:
 * fill fetch ストリームでも、セッション全体の合計が上限を超えたら、その時点で
 * 追記した fill ストリームだけを打ち切り、他のストリームと購読は継続する。
 */
test("fill fetch ストリーム: 合計のバッファ上限を超えると打ち切られ購読は継続する", async () => {
  const subgroupParts = buildSubgroupStreamPartsForAlias(7n, 10);
  const subgroupHeldBytes = subgroupParts.fieldsBytes.byteLength + 4;
  // 合計の上限は、Subgroup が保持する分と、その Object の残り (payload の後半) の
  // 合計ちょうどにする。fill の Object はフィールドと payload をまとめて追記するため、
  // この上限を超えるのは fill ストリームだけである
  const { ctx, internals } = createFillFetchStreamContext({
    dataStreamMaxBufferBytes: 1024,
    dataStreamMaxTotalBufferBytes: subgroupHeldBytes + (subgroupParts.payload.byteLength - 4),
  });

  // Subgroup ストリームが subscriber mode で保持バイトを計上できるよう購読を登録する
  const subgroupReceived: MoqtObject[] = [];
  const subgroupSubscriber = new SubscriberImpl(["live"], "video", 3n, 7n, (object) => {
    subgroupReceived.push(object);
  });
  ctx.internal.subscribersByAlias.set(7n, [subgroupSubscriber]);

  const requestId = 2n;
  const fillErrors: Error[] = [];
  const subscriber = new SubscriberImpl(["live"], "video", requestId, 1n, () => {});
  subscriber.fillErrorCallback = (error) => {
    fillErrors.push(error);
  };
  internals.subscribers.set(requestId, subscriber);
  internals.fillFetchTargets.set(requestId, {
    subscriber,
    groupOrder: GroupOrder.ASCENDING,
  });

  // fill ストリームは FETCH_HEADER だけを送り、ヘッダーの消費後は 0 バイトで待つ
  const fillParts = buildFetchStreamParts(requestId);
  const fillPromise = ctx.run();
  ctx.enqueue(fillParts.headerBytes);
  await yieldToMacrotask();
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);

  // Subgroup ストリームが Object の途中まで保持する
  const subgroup = ctx.openStream();
  const subgroupPromise = subgroup.run();
  subgroup.enqueue(
    concatUint8Arrays([
      subgroupParts.headerBytes,
      subgroupParts.fieldsBytes,
      subgroupParts.payload.slice(0, 4),
    ]),
  );
  await yieldToMacrotask();
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, subgroupHeldBytes);
  assert.isFalse(subgroup.isCancelled());

  // fill ストリームが Object のフィールドと payload を追記すると合計が上限を超える
  ctx.enqueue(concatUint8Arrays([fillParts.fieldsBytes, fillParts.payload]));
  await fillPromise;

  // 打ち切られたのは fill ストリームだけである
  assert.isTrue(ctx.isCancelled());
  assert.equal(ctx.cancelReasons.length, 1);
  assert.isTrue(String(ctx.cancelReasons[0]).includes("code=9"));
  assert.isTrue(String(ctx.cancelReasons[0]).includes(`requestId=${requestId}`));
  // アプリへは fillError で伝え、関連付けを消す。購読は継続する (§3.4.1)
  assert.equal(fillErrors.length, 1);
  assert.equal(
    (fillErrors[0] as Error & { streamErrorCode?: number }).streamErrorCode,
    DataStreamErrorCode.EXCESSIVE_LOAD,
  );
  assert.equal(subscriber.state, "active");
  assert.isFalse(internals.fillFetchTargets.has(requestId));
  // Subgroup ストリームは打ち切られず、その保持バイトだけが合計に残る
  assert.isFalse(subgroup.isCancelled());
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, subgroupHeldBytes);
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");

  // Subgroup ストリームは残りの payload と FIN で Object を配信できる
  subgroup.enqueue(subgroupParts.payload.slice(4));
  await yieldToMacrotask();
  assert.equal(subgroupReceived.length, 1);
  subgroup.fin();
  await subgroupPromise;
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);
});

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9) / §3.2.4:
 * FETCH データストリームでも、セッション全体の合計が上限を超えたら、その時点で
 * 追記した FETCH ストリームだけを打ち切り、ピアの RESET_STREAM と同じ後始末
 * (error 通知・fetchers からの削除・bidi リクエストストリームへの STOP_SENDING) をする。
 */
test("Fetch データストリーム: 合計のバッファ上限を超えると打ち切られ fetcher が失敗する", async () => {
  const subgroupParts = buildSubgroupStreamPartsForAlias(7n, 10);
  const subgroupHeldBytes = subgroupParts.fieldsBytes.byteLength + 4;
  // 合計の上限は Subgroup が保持する分より少しだけ大きくし、FETCH が追記すると超える値にする
  const ctx = createDataStreamFinContext({
    dataStreamMaxBufferBytes: 1024,
    dataStreamMaxTotalBufferBytes: subgroupHeldBytes + 1,
  });
  // Subgroup ストリームが subscriber mode で保持バイトを計上できるよう購読を登録する
  const subgroupSubscriber = new SubscriberImpl(["live"], "video", 3n, 7n, () => {});
  ctx.internal.subscribersByAlias.set(7n, [subgroupSubscriber]);

  const requestId = 4n;
  const errors: Error[] = [];
  const fetcher = new FetcherImpl(
    ["live"],
    "video",
    requestId,
    () => {},
    () => {},
    (error) => {
      errors.push(error);
    },
  );
  // requestsFetch が設定する onCancel 相当。実経路と同じ後始末
  // (bidi リクエストストリームへの STOP_SENDING、requestStreams / fetchers の削除)
  // を通すため、bidiCancelFetch を注入する
  fetcher.onCancel = async () => {
    await bidiCancelFetch(asBidiSessionInternal(ctx.session), fetcher);
  };
  ctx.internal.fetchers.set(requestId, fetcher);

  // Subgroup ストリームが Object の途中まで保持する
  const subgroupPromise = ctx.run();
  ctx.enqueue(
    concatUint8Arrays([
      subgroupParts.headerBytes,
      subgroupParts.fieldsBytes,
      subgroupParts.payload.slice(0, 4),
    ]),
  );
  await yieldToMacrotask();
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, subgroupHeldBytes);

  // FETCH ストリームが Object の途中まで追記すると合計が上限を超える
  const fetchParts = buildFetchStreamParts(requestId);
  const fetch = ctx.openStream();
  const fetchPromise = fetch.run();
  fetch.enqueue(
    concatUint8Arrays([
      fetchParts.headerBytes,
      fetchParts.fieldsBytes,
      fetchParts.payload.slice(0, 4),
    ]),
  );
  await fetchPromise;

  // 打ち切られたのは FETCH ストリームだけである
  assert.isTrue(fetch.isCancelled());
  assert.equal(fetch.cancelReasons.length, 1);
  assert.isTrue(String(fetch.cancelReasons[0]).includes("code=9"));
  assert.isTrue(String(fetch.cancelReasons[0]).includes(`requestId=${requestId}`));
  assert.isTrue(String(fetch.cancelReasons[0]).includes(`totalLimit=${subgroupHeldBytes + 1}`));
  // アプリへは error で伝え、fetcher は closed になり Map からも消える
  assert.equal(errors.length, 1);
  assert.equal(
    (errors[0] as Error & { streamErrorCode?: number }).streamErrorCode,
    DataStreamErrorCode.EXCESSIVE_LOAD,
  );
  assert.equal(fetcher.state, "closed");
  assert.isFalse(ctx.internal.fetchers.has(requestId));
  // Subgroup ストリームとセッションは継続する
  assert.isFalse(ctx.isCancelled());
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, subgroupHeldBytes);

  // 後始末のため Subgroup ストリームをピアの RESET_STREAM で終える
  ctx.reset(Object.assign(new Error("reset by publisher"), { source: "stream" }));
  await subgroupPromise;
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);
});

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9):
 * 上限の判定は追記したチャンクの直後の同期区間で行う。FETCH ストリームは Fetcher が
 * 登録済みでも、FETCH_OK の解決を含むどの await よりも前に判定する。判定が await を
 * またぐと、同じタスクで届いた別のストリームの追記が先に判定され、そちらが超過の
 * 原因と誤判定されて巻き添えで打ち切られる。
 */
test("Fetch データストリーム: Fetcher が登録済みでも同じタスクの他ストリームが巻き添えにならない", async () => {
  const subgroupParts = buildSubgroupStreamPartsForAlias(7n, 10);
  // Subgroup が保持する分 (フィールド + payload の先頭 4 バイト) を上限にする
  const subgroupHeldBytes = subgroupParts.fieldsBytes.byteLength + 4;
  const ctx = createDataStreamFinContext({
    dataStreamMaxBufferBytes: 1024,
    dataStreamMaxTotalBufferBytes: subgroupHeldBytes,
  });
  const subgroupSubscriber = new SubscriberImpl(["live"], "video", 3n, 7n, () => {});
  ctx.internal.subscribersByAlias.set(7n, [subgroupSubscriber]);

  const requestId = 4n;
  const errors: Error[] = [];
  const fetcher = new FetcherImpl(
    ["live"],
    "video",
    requestId,
    () => {},
    () => {},
    (error) => {
      errors.push(error);
    },
  );
  fetcher.onCancel = async () => {
    await bidiCancelFetch(asBidiSessionInternal(ctx.session), fetcher);
  };
  // Fetcher が登録済みの経路 (通常経路) を作る
  ctx.internal.fetchers.set(requestId, fetcher);

  // 同じタスクで FETCH と Subgroup のチャンクを積む。FETCH の保持 (フィールド + 6 バイト)
  // は上限を超えるが、FETCH の判定が同期区間で行われるため Subgroup は巻き添えにならない
  const fetchParts = buildFetchStreamParts(requestId);
  const fetch = ctx.openStream();
  const fetchPromise = fetch.run();
  fetch.enqueue(
    concatUint8Arrays([
      fetchParts.headerBytes,
      fetchParts.fieldsBytes,
      fetchParts.payload.slice(0, 6),
    ]),
  );
  const subgroupPromise = ctx.run();
  ctx.enqueue(
    concatUint8Arrays([
      subgroupParts.headerBytes,
      subgroupParts.fieldsBytes,
      subgroupParts.payload.slice(0, 4),
    ]),
  );
  await yieldToMacrotask();

  // 超過の原因である FETCH ストリームだけが打ち切られる
  assert.isTrue(fetch.isCancelled());
  assert.isTrue(String(fetch.cancelReasons[0]).includes("code=9"));
  assert.isTrue(String(fetch.cancelReasons[0]).includes(`requestId=${requestId}`));
  assert.equal(errors.length, 1);
  assert.equal(fetcher.state, "closed");

  // Subgroup ストリームは打ち切られず、上限ちょうどまで受信を継続する
  assert.isFalse(ctx.isCancelled());
  assert.equal(subgroupSubscriber.state, "active");
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, subgroupHeldBytes);
  assert.isUndefined(ctx.sessionError.current);

  // 後始末: Subgroup をピアの RESET_STREAM で終えると合計が 0 に戻る
  ctx.reset(Object.assign(new Error("reset by publisher"), { source: "stream" }));
  await subgroupPromise;
  await fetchPromise;
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);
});

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9) / §3.2 (Fetch):
 * FETCH_OK を待っている FETCH ストリームの計上を await をまたいで残すと、待っている間に
 * 追記した別のストリームが超過の原因と誤判定されて巻き添えで打ち切られる。上限判定は
 * FETCH_OK 待ちの前に同期区間で行い、超過の原因である FETCH ストリームだけを打ち切る。
 */
test("Fetch データストリーム: FETCH_OK 待ちの間に上限を超えても他のストリームは巻き添えで打ち切られない", async () => {
  const subgroupParts = buildSubgroupStreamPartsForAlias(8n, 10);
  const subgroupHeldBytes = subgroupParts.fieldsBytes.byteLength + 4;
  const requestId = 6n;
  const fetchParts = buildFetchStreamParts(requestId);
  const fetchHeldBytes = fetchParts.fieldsBytes.byteLength + 4;
  // 打ち切りの完了 (readable の cancel) をテストが解放するまで保留する
  let releaseCancel: () => void = () => {};
  const holdCancel = new Promise<void>((resolve) => {
    releaseCancel = resolve;
  });
  // FETCH ストリームが保持するバイト (fetchHeldBytes) が上限を超え、
  // Subgroup ストリームが保持するバイト (subgroupHeldBytes) は上限以下になる値にする
  const ctx = createDataStreamFinContext({
    dataStreamMaxBufferBytes: 1024,
    dataStreamMaxTotalBufferBytes: subgroupHeldBytes + 1,
    holdCancel,
  });
  ctx.internal.subscribersByAlias.set(8n, [
    new SubscriberImpl(["live"], "video", 2n, 8n, () => {}),
  ]);
  // FETCH_OK が未着であることを表す pendingFetch のエントリを登録する。
  // エントリが無いと waitForFetcher はその場で null を返すため、FETCH_OK 待ちの
  // 窓ができず、このテストが対象にしている await が存在しなくなる
  const internals = ctx.session as unknown as {
    pendingFetch: Map<
      bigint,
      { resolve: (fetcher: FetcherImpl) => void; reject: (err: Error) => void; impl: FetcherImpl }
    >;
  };
  internals.pendingFetch.set(requestId, {
    resolve: () => {},
    reject: () => {},
    impl: new FetcherImpl(["live"], "video", requestId, () => {}),
  });

  // 1 本目 (FETCH ストリーム) がヘッダー解析後の残バッファで上限を超える
  const fetchPromise = ctx.run();
  ctx.enqueue(
    concatUint8Arrays([
      fetchParts.headerBytes,
      fetchParts.fieldsBytes,
      fetchParts.payload.slice(0, 4),
    ]),
  );

  // 2 本目: 上限以下しか保持しない Subgroup ストリーム。FETCH ストリームが上限判定に
  // 到達しない実装では、この追記が巻き添えで打ち切られる
  const second = ctx.openStream();
  const secondPromise = second.run();
  second.enqueue(
    concatUint8Arrays([
      subgroupParts.headerBytes,
      subgroupParts.fieldsBytes,
      subgroupParts.payload.slice(0, 4),
    ]),
  );
  await yieldToMacrotask();

  // 2 本目は巻き添えで打ち切られない
  assert.isFalse(second.isCancelled());
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, subgroupHeldBytes);

  // 1 本目は FETCH_OK 待ちへ入る前に打ち切られ、計上分は解放されている。診断の
  // total= は解放後の値ではなく判定時の合計である (超過を示す値が残る)
  assert.isTrue(ctx.isCancelled());
  assert.equal(ctx.cancelReasons.length, 1);
  assert.isTrue(String(ctx.cancelReasons[0]).includes("code=9"));
  assert.isTrue(String(ctx.cancelReasons[0]).includes(`requestId=${requestId}`));
  assert.isTrue(String(ctx.cancelReasons[0]).includes(`total=${fetchHeldBytes}`));
  assert.isTrue(String(ctx.cancelReasons[0]).includes(`buffered=${fetchHeldBytes}`));

  // 保留していた打ち切りを解放し、超過の原因である 1 本目だけが終わる
  releaseCancel();
  await fetchPromise;
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, subgroupHeldBytes);

  // 後始末のため 2 本目をピアの RESET_STREAM で終える (終了で合計から減る)
  second.reset(Object.assign(new Error("reset by publisher"), { source: "stream" }));
  await secondPromise;
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);
});

/**
 * draft-ietf-moq-transport-23 §12.5 (EXCESSIVE_LOAD 0x9):
 * 合計の上限に 0 以下を指定すると上限判定を無効にする (打ち切らない)。
 */
test("データストリーム: 合計の上限が 0 以下なら打ち切らない", async () => {
  const firstParts = buildSubgroupStreamPartsForAlias(7n, 10);
  const secondParts = buildSubgroupStreamPartsForAlias(8n, 10);
  const ctx = createDataStreamFinContext({
    dataStreamMaxBufferBytes: 1024,
    dataStreamMaxTotalBufferBytes: 0,
  });

  const firstReceived: MoqtObject[] = [];
  const secondReceived: MoqtObject[] = [];
  const firstSubscriber = new SubscriberImpl(["live"], "video", 1n, 7n, (object) => {
    firstReceived.push(object);
  });
  const secondSubscriber = new SubscriberImpl(["live"], "video", 2n, 8n, (object) => {
    secondReceived.push(object);
  });
  ctx.internal.subscribersByAlias.set(7n, [firstSubscriber]);
  ctx.internal.subscribersByAlias.set(8n, [secondSubscriber]);

  const firstPromise = ctx.run();
  ctx.enqueue(
    concatUint8Arrays([
      firstParts.headerBytes,
      firstParts.fieldsBytes,
      firstParts.payload.slice(0, 4),
    ]),
  );
  await yieldToMacrotask();
  const second = ctx.openStream();
  const secondPromise = second.run();
  second.enqueue(
    concatUint8Arrays([
      secondParts.headerBytes,
      secondParts.fieldsBytes,
      secondParts.payload.slice(0, 4),
    ]),
  );
  await yieldToMacrotask();

  // 合計が正の値になっても、上限 0 以下では打ち切らない
  assert.isTrue(ctx.internal.dataStreamBufferedBytesTotal > 0);
  assert.isFalse(ctx.isCancelled());
  assert.isFalse(second.isCancelled());

  ctx.enqueue(firstParts.payload.slice(4));
  second.enqueue(secondParts.payload.slice(4));
  await yieldToMacrotask();
  assert.equal(firstReceived.length, 1);
  assert.equal(secondReceived.length, 1);

  ctx.fin();
  second.fin();
  await Promise.all([firstPromise, secondPromise]);
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(ctx.internal.dataStreamBufferedBytesTotal, 0);
});

/**
 * draft-ietf-moq-transport-23 §12.2:
 * Object が完成してバッファが空になったら期限を解除する。FIN を待つ間も
 * タイムアウトしない (ストリームは正常に開いたまま次の Object を待てる)。
 */
test("データストリーム: 完成した Object の処理後にタイムアウトしない", async () => {
  const ctx = createDataStreamFinContext({ dataStreamTimeoutMs: 20 });
  let delivered = 0;
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {
    delivered++;
  });
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  // 読み取りループはチャンク到着ごとにバッファを処理するため、
  // ヘッダー + Object フィールドと payload を別チャンクで送る
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes]));
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  ctx.enqueue(parts.payload);
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  // 完成後も FIN を送らずに待つ
  await new Promise((resolve) => {
    setTimeout(resolve, 80);
  });

  // バッファが空なので期限は解除されており、セッションは閉じない
  assert.equal(delivered, 1);
  assert.isUndefined(ctx.sessionError.current);

  // 後始末のため FIN する
  ctx.fin();
  await handlePromise;
  assert.isUndefined(ctx.sessionError.current);
});

// ============================================================================
// 統計の受信経路別区分のテスト
// draft-ietf-moq-transport-23 §3.4 (Fill Semantics)
// ============================================================================

/**
 * draft-ietf-moq-transport-23 §3.4 (Fill Semantics):
 * "An object delivered on the fill fetch stream is *fill-delivered*."
 * fill-delivered は通常 FETCH とも subscription-delivered とも別経路であるため、
 * 統計も fill 側の区分に計上し、fetch 側 / subscribe 側には計上しない。
 */
test("統計: fill fetch ストリームのオブジェクトは fill 側に計上する", async () => {
  const { ctx, internals } = createFillFetchStreamContext();
  const requestId = 2n;
  const subscriber = new SubscriberImpl(["live"], "video", requestId, 1n, () => {});
  internals.subscribers.set(requestId, subscriber);
  internals.fillFetchTargets.set(requestId, {
    subscriber,
    groupOrder: GroupOrder.ASCENDING,
  });

  const parts = buildFetchStreamParts(requestId);
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload]));
  ctx.fin();
  await handlePromise;

  const stats = ctx.session.getStatistics();
  assert.equal(stats.objectsReceivedViaFill, 1);
  assert.equal(stats.bytesReceivedViaFill, parts.payload.byteLength);
  // fill は通常 FETCH でも購読でもない
  assert.equal(stats.objectsReceivedViaFetch, 0);
  assert.equal(stats.bytesReceivedViaFetch, 0);
  assert.equal(stats.objectsReceivedViaSubscribe, 0);
  assert.equal(stats.bytesReceivedViaSubscribe, 0);
});

/**
 * 通常 FETCH のデータストリームのオブジェクトは fetch 側の区分に計上し、
 * fill 側には計上しない (回帰ガード)。fill 側区分の追加で通常 FETCH の
 * 計上先が変わっていないことを固定する。
 */
test("統計: 通常 FETCH のオブジェクトは fetch 側に計上し fill 側には計上しない", async () => {
  const ctx = createDataStreamFinContext();
  const requestId = 1n;
  const fetcher = new FetcherImpl(
    ["live"],
    "video",
    requestId,
    () => {},
    () => {},
  );
  ctx.internal.fetchers.set(requestId, fetcher);

  const parts = buildFetchStreamParts(requestId);
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload]));
  ctx.fin();
  await handlePromise;

  const stats = ctx.session.getStatistics();
  assert.equal(stats.objectsReceivedViaFetch, 1);
  assert.equal(stats.bytesReceivedViaFetch, parts.payload.byteLength);
  assert.equal(stats.objectsReceivedViaFill, 0);
  assert.equal(stats.bytesReceivedViaFill, 0);
  assert.equal(stats.objectsReceivedViaSubscribe, 0);
  assert.equal(stats.bytesReceivedViaSubscribe, 0);
});

/**
 * draft-ietf-moq-transport-23 §3.4 (Fill Semantics):
 * "When the fill range overlaps the subscription's Location filter, an object
 *  can be both fill-delivered and subscription-delivered."
 * 重なった範囲のオブジェクトは publisher が fill fetch ストリームと
 * Subgroup / Datagram の両方で送るため、受信側は受信したストリームの種別
 * どおりに 1 回ずつ計上する (片方に寄せない)。
 */
test("統計: fill と subscription の両経路で届いたオブジェクトは経路ごとに計上する", async () => {
  const { ctx, internals } = createFillFetchStreamContext();
  const requestId = 2n;
  const trackAlias = 7n;
  const subscriber = new SubscriberImpl(["live"], "video", requestId, trackAlias, () => {});
  internals.subscribers.set(requestId, subscriber);
  internals.subscribersByAlias.set(trackAlias, [subscriber]);
  internals.fillFetchTargets.set(requestId, {
    subscriber,
    groupOrder: GroupOrder.ASCENDING,
  });

  // fill fetch ストリームで 1 オブジェクト届ける
  const fillParts = buildFetchStreamParts(requestId);
  const fillPromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([fillParts.headerBytes, fillParts.fieldsBytes, fillParts.payload]));
  ctx.fin();
  await fillPromise;

  // subscription の Subgroup ストリームでも 1 オブジェクト届ける
  const subgroupParts = buildSubgroupStreamParts();
  let subgroupController!: ReadableStreamDefaultController<Uint8Array>;
  const subgroupStream = new ReadableStream<Uint8Array>({
    start(controller) {
      subgroupController = controller;
    },
  });
  const subgroupPromise = ctx.internal.handleIncomingStream(subgroupStream);
  subgroupController.enqueue(
    concatUint8Arrays([
      subgroupParts.headerBytes,
      subgroupParts.fieldsBytes,
      subgroupParts.payload,
    ]),
  );
  subgroupController.close();
  await subgroupPromise;

  const stats = ctx.session.getStatistics();
  // 受信ストリームの種別ごとに 1 回ずつ計上する
  assert.equal(stats.objectsReceivedViaFill, 1);
  assert.equal(stats.bytesReceivedViaFill, fillParts.payload.byteLength);
  assert.equal(stats.objectsReceivedViaSubscribe, 1);
  assert.equal(stats.bytesReceivedViaSubscribe, subgroupParts.payload.byteLength);
  // 通常 FETCH は 1 件も受信していない
  assert.equal(stats.objectsReceivedViaFetch, 0);
  assert.equal(stats.bytesReceivedViaFetch, 0);
});

/**
 * draft-ietf-moq-transport-23 §3.4.1 (Opening and Closing Fill Fetch Streams):
 * "Because there is no REQUEST_ERROR associated with a fill fetch stream, the
 *  publisher signals a fill failure by resetting the stream" および
 * "Resetting or cancelling a fill fetch stream, by either endpoint, does not
 *  affect the subscription, which continues to deliver objects using
 *  subscribe subgroups and datagrams."
 * fill の失敗は購読の終了ではないため、購読の error ではなく fillError で通知し、
 * 購読とセッションが継続することを検証する。reset 前に受信したオブジェクトは
 * 配信される。
 */
test("fill fetch ストリーム: reset で fillError に通知し購読は継続する", async () => {
  const { ctx, internals } = createFillFetchStreamContext();
  const requestId = 2n;
  let delivered = 0;
  const fillErrors: Error[] = [];
  let subscriptionErrors = 0;
  const subscriber = new SubscriberImpl(
    ["live"],
    "video",
    requestId,
    1n,
    () => {
      delivered++;
    },
    undefined,
    undefined,
    () => {
      subscriptionErrors++;
    },
  );
  subscriber.fillErrorCallback = (error) => {
    fillErrors.push(error);
  };
  internals.subscribers.set(requestId, subscriber);
  internals.fillFetchTargets.set(requestId, {
    subscriber,
    groupOrder: GroupOrder.ASCENDING,
  });

  const parts = buildFetchStreamParts(requestId);
  const handlePromise = ctx.run();
  // handleFillFetchStream はチャンク到着ごとにバッファを処理するため、
  // ヘッダー + Object フィールドと payload を別チャンクで送り、
  // reset の前にオブジェクトを完成させる
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes]));
  await yieldToMacrotask();
  ctx.enqueue(parts.payload);
  await yieldToMacrotask();
  // ピアが fill fetch ストリームを reset する (RESET_STREAM 相当)
  ctx.reset(Object.assign(new Error("fill reset by publisher"), { source: "stream" }));
  await handlePromise;

  // fill 失敗は fillError で通知され、購読終了の通知は出ない
  assert.equal(fillErrors.length, 1);
  assert.equal(fillErrors[0].message, "fill reset by publisher");
  assert.equal(subscriptionErrors, 0);
  // セッションは閉じず、reset 前のオブジェクトは配信されている
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(delivered, 1);
  // fill 関連付けは消え、購読は継続する
  assert.equal(internals.fillFetchTargets.size, 0);
  assert.equal(subscriber.state, "active");
});

/**
 * draft-ietf-moq-transport-23 §3.4.1:
 * "The publisher signals that the fill is complete by closing the stream with
 *  a FIN once all objects in the fill range have been delivered."
 * FIN は fill の正常完了であるため fillError を通知しない。
 */
test("fill fetch ストリーム: FIN 正常完了では fillEnd に Request ID を通知する", async () => {
  const { ctx, internals } = createFillFetchStreamContext();
  const requestId = 2n;
  const fillErrors: Error[] = [];
  const ended: bigint[] = [];
  const subscriber = new SubscriberImpl(["live"], "video", requestId, 1n, () => {});
  subscriber.setSessionCallbacks({
    fillError: (error) => fillErrors.push(error),
    fillEnd: (id) => ended.push(id),
  });
  internals.subscribers.set(requestId, subscriber);
  internals.fillFetchTargets.set(requestId, {
    subscriber,
    groupOrder: GroupOrder.ASCENDING,
  });

  const parts = buildFetchStreamParts(requestId);
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload]));
  ctx.fin();
  await handlePromise;

  assert.equal(fillErrors.length, 0);
  assert.deepEqual(ended, [requestId]);
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(subscriber.state, "active");
});

/**
 * draft-ietf-moq-transport-23 §12.1 (Malformed Tracks):
 * Malformed Track の検出は購読自体の cancel を伴うため、アプリへの通知は
 * 購読の error コールバックが担う。fill の失敗通知 (fillError) は購読の継続を
 * 前提とするため呼ばない (二重通知を防ぐ)。
 */
test("fill fetch ストリーム: Malformed Track は fillError ではなく購読の error で通知する", async () => {
  const { ctx, internals } = createFillFetchStreamContext();
  const requestId = 2n;
  const trackAlias = 1n;
  let subscriptionError: Error | undefined;
  let fillNotified = 0;
  const subscriber = new SubscriberImpl(
    ["live"],
    "video",
    requestId,
    trackAlias,
    () => {},
    undefined,
    undefined,
    (error) => {
      subscriptionError = error;
    },
  );
  subscriber.fillErrorCallback = () => {
    fillNotified++;
  };
  internals.subscribers.set(requestId, subscriber);
  internals.subscribersByAlias.set(trackAlias, [subscriber]);
  internals.fillFetchTargets.set(requestId, {
    subscriber,
    groupOrder: GroupOrder.ASCENDING,
  });

  // Mandatory Track Property (0x4000-0x7FFF) を含む Object Property は malformed
  const properties = encodeProperties([{ id: 0x4000n, value: 0n }]);
  const parts = buildFetchStreamParts(requestId, properties);
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload]));
  ctx.fin();
  await handlePromise;

  assert.instanceOf(subscriptionError, MalformedTrackError);
  assert.equal(fillNotified, 0);
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(subscriber.state, "closed");
});

/**
 * fillError コールバックの throw は後始末を止めないが、無音にはしない。
 * 握り潰した例外をデバッグ記録に残すことを検証する。
 */
test("fill fetch ストリーム: fillError コールバックの throw は握り潰して記録する", async () => {
  const { ctx, internals } = createFillFetchStreamContext();
  const requestId = 2n;
  const subscriber = new SubscriberImpl(["live"], "video", requestId, 1n, () => {});
  subscriber.fillErrorCallback = () => {
    throw new Error("アプリの fillError コールバックの失敗");
  };
  internals.subscribers.set(requestId, subscriber);
  internals.fillFetchTargets.set(requestId, {
    subscriber,
    groupOrder: GroupOrder.ASCENDING,
  });

  const parts = buildFetchStreamParts(requestId);
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes]));
  ctx.reset(Object.assign(new Error("fill reset by publisher"), { source: "stream" }));
  await handlePromise;

  // throw しても購読は継続し、セッションも閉じない
  assert.equal(subscriber.state, "active");
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(internals.fillFetchTargets.size, 0);
  // 握り潰した例外はデバッグ記録に残る
  const records = ctx.debugRecords.filter(
    (record) => record.typeName === "FILL_ERROR_CALLBACK_ERROR",
  );
  assert.equal(records.length, 1);
  assert.equal(records[0].decoded?.error, "アプリの fillError コールバックの失敗");
});

/**
 * アプリの object コールバックの throw を fill ストリーム自体の失敗と誤認しない
 * ことを検証する。subgroup 経路が SUBGROUP_CALLBACK_ERROR として記録しつつ配送を
 * 継続するのと同じ扱いにし、fillError は通知しない。
 */
test("fill fetch ストリーム: object コールバックの throw でも受信を継続し fillError を通知しない", async () => {
  const { ctx, internals } = createFillFetchStreamContext();
  const requestId = 2n;
  let delivered = 0;
  let fillNotified = 0;
  const subscriber = new SubscriberImpl(["live"], "video", requestId, 1n, () => {
    delivered++;
    throw new Error("アプリの object コールバックの失敗");
  });
  subscriber.fillErrorCallback = () => {
    fillNotified++;
  };
  internals.subscribers.set(requestId, subscriber);
  internals.fillFetchTargets.set(requestId, {
    subscriber,
    groupOrder: GroupOrder.ASCENDING,
  });

  const parts = buildFetchStreamParts(requestId);
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload]));
  ctx.fin();
  await handlePromise;

  // オブジェクトは配信され (コールバックの throw は記録のみ)、fill は正常完了する
  assert.equal(delivered, 1);
  assert.equal(fillNotified, 0);
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(internals.fillFetchTargets.size, 0);
  const records = ctx.debugRecords.filter((record) => record.typeName === "FILL_CALLBACK_ERROR");
  assert.equal(records.length, 1);
  assert.equal(records[0].decoded?.error, "アプリの object コールバックの失敗");
});

/**
 * draft-ietf-moq-transport-23 §11.1.1 (Object Status):
 * Subgroup の終わりは status ではなく FIN で通知される
 * ("The end of a Subgroup is signaled by closing its stream with a FIN
 *  (see Section 11.3.2).")。
 * END_OF_GROUP status Object を最後に配信して FIN する形は status varint
 * が decodeObjectFields で必ず消費されるため残バッファは空になり、
 * §11.3 の判定は誤検出しない。先頭の完成 Object と合わせて両方配信される
 * ことも固定する。
 */
test("Subgroup データストリーム: END_OF_GROUP status 配信後の FIN はセッションを閉じない", async () => {
  const ctx = createDataStreamFinContext();
  let delivered = 0;
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {
    delivered++;
  });
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const parts = buildSubgroupStreamParts();
  // 完成 Object の後に END_OF_GROUP status Object (payload 0 バイト) を続ける
  const statusBytes = encodeObjectFields(
    1n,
    0n,
    SubgroupHeaderType.BASE,
    ObjectStatus.END_OF_GROUP,
  );
  const handlePromise = ctx.run();
  ctx.enqueue(
    concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload, statusBytes]),
  );
  ctx.fin();
  await handlePromise;

  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  // 完成 Object と status Object の両方配信される
  assert.equal(delivered, 2);
});

/**
 * §11.3 のもう一方の境界: status varint が途中で切れた FIN は
 * 「シリアライズされた Object の途中」であり TRUNCATED_OBJECT で閉じる。
 * 上記テスト (status 配信済み + FIN) と対にすることで、status varint の
 * 消費における誤検出 / 見逃しの双方を固定する。
 */
test("Subgroup データストリーム: END_OF_GROUP status 途中切れの FIN は TRUNCATED_OBJECT でセッションを閉じる", async () => {
  const ctx = createDataStreamFinContext();
  let delivered = 0;
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {
    delivered++;
  });
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  const parts = buildSubgroupStreamParts();
  const statusBytes = encodeObjectFields(
    1n,
    0n,
    SubgroupHeaderType.BASE,
    ObjectStatus.END_OF_GROUP,
  );
  const handlePromise = ctx.run();
  // status varint の最終 1 バイトを欠落させて FIN (IncompleteDataError 経由の break)
  ctx.enqueue(
    concatUint8Arrays([
      parts.headerBytes,
      parts.fieldsBytes,
      parts.payload,
      statusBytes.slice(0, -1),
    ]),
  );
  ctx.fin();
  await handlePromise;

  assert.instanceOf(ctx.sessionError.current, SessionError);
  assert.equal(ctx.sessionError.current.code, SessionErrorCode.TRUNCATED_OBJECT);
  assert.match(
    ctx.sessionError.current.message,
    /subgroup data stream ended with incomplete object/,
  );
  assert.equal(ctx.session.state, "closed");
  // 先頭の完成 Object は FIN 前に配信済み
  assert.equal(delivered, 1);
});

/**
 * draft-ietf-moq-transport-23 §12.1 条件 4:
 * "An Object is received in a Group whose Object ID is larger than the final
 *  Object in the Group. The final Object in a Group is the Object with Status
 *  END_OF_GROUP, or the last Object before a FIN in a Subgroup which has the
 *  END_OF_GROUP bit set."
 *
 * Group の最終 Object は Subgroup ストリームをまたいで既知になる。同じ Group の
 * 1 本目の Subgroup ストリームで Object Status が END_OF_GROUP の Object を
 * 受信すると、その Group の最終 Object ID がセッションの追跡 Map に記録され、
 * 2 本目の Subgroup ストリームでそれを超える Object ID は malformed になる。
 *
 * 本テストは実 SessionImpl を 2 本のストリームで駆動し、記録側
 * (dataStreamHandleSubgroupStream の記録) と読み出し側
 * (incomingProcessSubgroupObjects の判定) を 1 本の経路として固定する。
 * Track Alias と Group ID には 0 以外の異なる値を使うため、記録の引数が
 * 取り違えられると追跡 Map のキーが変わり、このテストは落ちる。
 */
test("Subgroup データストリーム: 別 Subgroup で既知の最終 Object を超える Object ID を受信すると malformed として cancel する", async () => {
  const ctx = createDataStreamFinContext();
  let delivered = 0;
  let notified: Error | undefined;
  const subscriber = new SubscriberImpl(
    ["live"],
    "video",
    1n,
    7n,
    () => {
      delivered++;
    },
    undefined,
    undefined,
    (error) => {
      notified = error;
    },
  );
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  // 1 本目: Track Alias 7 / Group 1 の Subgroup 1。Object ID 5 が END_OF_GROUP
  const firstRun = ctx.run();
  ctx.enqueue(
    buildSingleObjectSubgroupStreamBytes({
      trackAlias: 7n,
      groupId: 1n,
      subgroupId: 1n,
      objectId: 5n,
      status: ObjectStatus.END_OF_GROUP,
    }),
  );
  ctx.fin();
  await firstRun;

  // 1 本目は正常に終わり、Group 1 の最終 Object ID 5 だけが記録されている
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(delivered, 1);
  assert.isFalse(ctx.isCancelled());
  assert.equal(ctx.internal.receivedEndOfGroupFinalObjectIds.size, 1);
  assert.equal(ctx.internal.receivedEndOfGroupFinalObjectIds.get(7n)?.size, 1);
  assert.equal(ctx.internal.receivedEndOfGroupFinalObjectIds.get(7n)?.get(1n), 5n);
  // Track Alias と Group ID を取り違えたキーでは記録されていない
  assert.isUndefined(ctx.internal.receivedEndOfGroupFinalObjectIds.get(1n));

  // 2 本目: 同じ Group 1 の別 Subgroup 2。Object ID 6 は既知の最終 Object 5 を超える。
  // malformed として打ち切られた時点で読み出しループが終わり handleIncomingStream は
  // 解決する。打ち切られなければ次の chunk を待ち続けるため、タイムアウトで落とす
  const secondStream = ctx.openStream();
  const secondRun = secondStream.run();
  secondStream.enqueue(
    buildSingleObjectSubgroupStreamBytes({
      trackAlias: 7n,
      groupId: 1n,
      subgroupId: 2n,
      objectId: 6n,
      status: ObjectStatus.NORMAL,
    }),
  );
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => {
      reject(new Error("2 本目の malformed 検出がタイムアウトしました"));
    }, 5000);
  });
  try {
    await Promise.race([secondRun, timeout]);
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
  }

  // 超過した Object は配送されず、malformed track として購読が cancel される
  assert.equal(delivered, 1);
  assert.instanceOf(notified, MalformedTrackError);
  assert.match(notified.message, /object id 6 exceeds final object 5 in group 1/);
  assert.equal(subscriber.state, "closed");
  assert.equal((ctx.internal.subscribersByAlias.get(7n) ?? []).length, 0);
  // セッションは閉じず、1 本目も打ち切られていない
  assert.isUndefined(ctx.sessionError.current);
  assert.isFalse(ctx.isCancelled());
  // 2 本目は STOP_SENDING 相当で打ち切られる。診断内容に Track Alias が入る
  assert.isTrue(secondStream.isCancelled());
  assert.equal(secondStream.cancelReasons.length, 1);
  const cancelReason = secondStream.cancelReasons[0];
  assert.isTrue(
    typeof cancelReason === "string" && cancelReason.startsWith("malformed track: trackAlias=7,"),
  );
  // malformed を検出しても追跡 Map の中身は読み出しで変化しない。cancel で
  // Track Alias 7 の購読が尽きたため、最後に bidi 層がエントリを破棄する
  assert.equal(ctx.internal.receivedEndOfGroupFinalObjectIds.size, 0);
});

/**
 * セッション終了済み経路の抑制 (Subgroup): transport.closed ハンドラは
 * close() を経ずに sessionState を closed へ遷移させ、sessionFinishTermination で
 * request 系の state を閉じて保留中のリクエストを reject する。sessionClose の
 * Map clear・ストリーム解放・transport.close は行わないため、未完成 Object の
 * 途中 FIN を検出しても closeWithError は呼ばれない (セッションは既に終了しており、
 * ここでの TRUNCATED_OBJECT 通知は spurious になる)。判定自体は通るため
 * end 相当の進行は発生しないことも併せて固定する。
 */
test("Subgroup データストリーム: セッション close 済み経路の未完成 Object FIN は通知しない", async () => {
  const ctx = createDataStreamFinContext();
  let delivered = 0;
  const subscriber = new SubscriberImpl(["live"], "video", 1n, 7n, () => {
    delivered++;
  });
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  await ctx.closeTransport();
  assert.equal(ctx.session.state, "closed");

  const parts = buildSubgroupStreamParts();
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]));
  ctx.fin();
  await handlePromise;

  // 新たな通知はしない (黙殺)。subscriber は subscribersByAlias にのみ登録
  // (subscribers Map には無い) ので sessionMarkRequestObjectsClosed の対象外であり、
  // state は変わらない
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(delivered, 0);
  assert.equal(subscriber.state, "active");
});

/**
 * セッション終了済み経路の抑制 (Fetch): transport.closed ハンドラ経由で
 * sessionState が closed になり fetcher も closed になった状態で
 * 未完成 Object の途中 FIN を受け取ると、closeWithError (新たな
 * TRUNCATED_OBJECT 通知) はスキップされ、fetcher.handleEnd() で
 * 正常終了も通知しないことを検証する。
 */
test("Fetch データストリーム: セッション close 済み経路でも未完成 Object の FIN は end を通知しない", async () => {
  const ctx = createDataStreamFinContext();
  const requestId = 1n;
  let delivered = 0;
  let ended = false;
  const fetcher = new FetcherImpl(
    ["live"],
    "video",
    requestId,
    () => {
      delivered++;
    },
    () => {
      ended = true;
    },
  );
  ctx.internal.fetchers.set(requestId, fetcher);

  // peer 起点のセッション終了を再現し、sessionState を closed へ遷移させる
  await ctx.closeTransport();
  assert.equal(ctx.session.state, "closed");

  const parts = buildFetchStreamParts(requestId);
  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([parts.headerBytes, parts.fieldsBytes, parts.payload.slice(0, 4)]));
  ctx.fin();
  await handlePromise;

  // 通知は抑制されるが、handleEnd() も呼ばない (正常終了として扱わない)
  assert.isUndefined(ctx.sessionError.current);
  assert.isFalse(ended);
  assert.equal(delivered, 0);
  // transport.closed 由来の遷移でも fetcher は closed になる
  // (close() 経由と同じく markClosed が走る。 Map には残る)
  assert.equal(fetcher.state, "closed");
  assert.equal(ctx.internal.fetchers.size, 1);
});

/**
 * draft-ietf-moq-transport-23 §9.10:
 * 受信 PUBLISH で確立した購読のストリーム上で publisher 発の
 * PUBLISH_STATE_NOTIFY を受信した場合、subscriber 状態に反映されることを
 * 検証する。応答は送信しない。
 */
test("受信 PUBLISH ストリーム上の PUBLISH_STATE_NOTIFY で subscriber 状態が反映される", async () => {
  const session = createSessionImpl();
  let notifiedError: Error | undefined;
  let subscriber: SubscriberImpl | undefined;
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: (error: Error) => {
      notifiedError = error;
      // error コールバックは requestStreams / subscribers の削除より前に呼ばれるため、
      // ここで引き取った SubscriberImpl の state を await 後に検証できる
      subscriber = internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID);
    },
  });

  // LARGEST_OBJECT ({7, 2}) + PAUSED=1 (paused) を通知し、その後 FIN する
  const writer = new ControlStreamWriter();
  const notifyFramed = writer.encode(
    MessageType.PUBLISH_STATE_NOTIFY,
    encodePublishStateNotifyPayload({
      type: MessageType.PUBLISH_STATE_NOTIFY,
      parameters: [
        {
          type: MessageParameterType.LARGEST_OBJECT,
          value: new Uint8Array([0x07, 0x02]),
        },
        { type: MessageParameterType.PAUSED, value: new Uint8Array([1]) },
      ],
    }),
  );
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [notifyFramed],
    ),
  );

  // 通知内容が反映される。後続 FIN による error 通知は別経路の既存挙動
  assert.isDefined(subscriber);
  assert.deepEqual(subscriber!.largestLocation, { group: 7n, object: 2n });
  assert.isTrue(subscriber!.paused);
  assert.isDefined(notifiedError);
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §9.10 / §9.19.1:
 * 受信 PUBLISH ストリーム上で許可外パラメータを含む PUBLISH_STATE_NOTIFY を
 * 受信した場合、INVALID_PARAMETER でセッションを閉じることを検証する。
 */
test("受信 PUBLISH ストリーム上の許可外パラメータの PUBLISH_STATE_NOTIFY でセッションが閉じる", async () => {
  const errors: Error[] = [];
  const session = createSessionImpl({
    error: (error) => {
      errors.push(error);
    },
  });
  const sessionInternal = session as unknown as {
    sessionState: SessionState;
  };
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
  });

  // SUBSCRIBER_PRIORITY (0x20) は本メッセージに許可されない
  const writer = new ControlStreamWriter();
  const notifyFramed = writer.encode(
    MessageType.PUBLISH_STATE_NOTIFY,
    encodePublishStateNotifyPayload({
      type: MessageType.PUBLISH_STATE_NOTIFY,
      parameters: [{ type: MessageParameterType.SUBSCRIBER_PRIORITY, value: new Uint8Array([10]) }],
    }),
  );
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [notifyFramed],
    ),
  );

  assert.equal(sessionInternal.sessionState, "closed");
  // スコープ違反の具体エラーで閉じていることが code とメッセージから分かる
  assert.equal(errors.length, 1);
  assert.instanceOf(errors[0], SessionError);
  assert.equal((errors[0] as SessionError).code, SessionErrorCode.INVALID_PARAMETER);
  assert.isTrue(
    errors[0].message.includes("parameter type 0x20 not allowed in PUBLISH_STATE_NOTIFY"),
  );
});

/**
 * draft-ietf-moq-transport-23 §9.5 (REQUEST_UPDATE):
 * "The receiver of a REQUEST_UPDATE MUST respond with exactly one
 *  REQUEST_UPDATE_OK or REQUEST_UPDATE_ERROR message indicating if the update
 *  was successful, unless it is coalescing failed updates to produce just one
 *  REQUEST_UPDATE_ERROR for multiple REQUEST_UPDATE messages."
 * 受信 PUBLISH ストリーム上の REQUEST_OK は自 endpoint が送った REQUEST_UPDATE への
 * 応答である。対応する未応答の REQUEST_UPDATE が無い REQUEST_OK は 2 通目以降の
 * 応答であり、UNEXPECTED_MESSAGE でセッションを閉じる。
 */
test("受信 PUBLISH ストリーム上の未対応 REQUEST_OK で UNEXPECTED_MESSAGE で閉じる", async () => {
  const errors: Error[] = [];
  const session = createSessionImpl({
    error: (error: Error) => {
      errors.push(error);
    },
  });
  const sessionInternal = session as unknown as {
    sessionState: SessionState;
  };
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
  });

  // 自 endpoint は REQUEST_UPDATE を送っていないため、REQUEST_OK は対応が無い
  const writer = new ControlStreamWriter();
  const okFramed = writer.encode(
    MessageType.REQUEST_OK,
    encodeRequestOkPayload({
      type: MessageType.REQUEST_OK,
      parameters: [],
      trackProperties: [],
    }),
  );
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [okFramed],
    ),
  );

  assert.equal(sessionInternal.sessionState, "closed");
  // 同一チャンク内で閉じた後に残りのメッセージを処理しないため、通知は 1 回だけ
  assert.equal(errors.length, 1);
  assert.instanceOf(errors[0], SessionError);
  assert.equal((errors[0] as SessionError).code, SessionErrorCode.UNEXPECTED_MESSAGE);
  assert.isTrue(errors[0].message.includes("no outstanding REQUEST_UPDATE"));
});

/**
 * セッション終了後に同一チャンクの残りメッセージを処理しない検証。
 * 1 通目の REQUEST_OK がパラメータスコープ違反でセッションを閉じた場合、
 * 同一チャンクに連結された 2 通目を処理すると、そこでも違反が検出されて
 * callbacks.error が二重に通知される。
 */
test("受信 PUBLISH ストリーム上の REQUEST_OK で閉じた後は同一チャンクの残りを処理しない", async () => {
  const errors: Error[] = [];
  const session = createSessionImpl({
    error: (error: Error) => {
      errors.push(error);
    },
  });
  const sessionInternal = session as unknown as {
    sessionState: SessionState;
  };
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
  });

  // REQUEST_OK は自 endpoint が送った REQUEST_UPDATE への応答でなければならない。
  // 未応答の REQUEST_UPDATE が無いため 1 通目はこの判定でセッションを閉じる
  // (REQUEST_UPDATE_OK に SUBSCRIBER_PRIORITY が許可されないことも同時に成立するが、
  // 判定は未応答チェックが先)。
  const writer = new ControlStreamWriter();
  const invalidOk = writer.encode(
    MessageType.REQUEST_OK,
    encodeRequestOkPayload({
      type: MessageType.REQUEST_OK,
      parameters: [{ type: MessageParameterType.SUBSCRIBER_PRIORITY, value: new Uint8Array([10]) }],
      trackProperties: [],
    }),
  );
  // 2 通を 1 チャンクに連結する (同一チャンクの残りメッセージを再現する)
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [concatUint8Arrays([invalidOk, invalidOk])],
    ),
  );

  assert.equal(sessionInternal.sessionState, "closed");
  // 1 通目で閉じた後に 2 通目を処理しないため、通知は 1 回だけ
  assert.equal(errors.length, 1);
  assert.instanceOf(errors[0], SessionError);
  assert.equal((errors[0] as SessionError).code, SessionErrorCode.UNEXPECTED_MESSAGE);
  assert.isTrue(errors[0].message.includes("no outstanding REQUEST_UPDATE"));
});

/**
 * draft-ietf-moq-transport-23 §9.8:
 * 受信 PUBLISH に Subscription Parameters (PAUSED / timeouts /
 * SUBSCRIBER_PRIORITY / LOCATION_FILTER) が含まれても、スコープ検証を通過し
 * セッションが閉じないことを検証する。
 */
test("受信 PUBLISH の Subscription Parameters は PROTOCOL_VIOLATION にならない", async () => {
  const session = createSessionImpl();
  let subscriber: SubscriberImpl | undefined;
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: () => {
      // error コールバックは登録削除より前に呼ばれるため、ここで購読を引き取る
      subscriber = internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID);
    },
  });

  // PAUSED + 新規 4 種 (timeouts 2 種 / PRIORITY / LOCATION_FILTER) を
  // 含む PUBLISH を注入し、その後 FIN する
  const parameters = [
    { type: MessageParameterType.PAUSED, value: new Uint8Array([1]) },
    { type: MessageParameterType.OBJECT_DELIVERY_TIMEOUT, value: new Uint8Array([0x05]) },
    { type: MessageParameterType.SUBGROUP_DELIVERY_TIMEOUT, value: new Uint8Array([0x06]) },
    { type: MessageParameterType.SUBSCRIBER_PRIORITY, value: new Uint8Array([10]) },
    encodeLocationFilterParameter({ startGroup: 3n }),
  ];
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      parameters,
    ),
  );

  // スコープ違反ではないためセッションは閉じず、購読が確立する
  assert.isDefined(subscriber);
  assert.isTrue(subscriber!.paused);
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §9.8 / §3.3.1:
 * 受信 PUBLISH の LOCATION_FILTER が subscriber の初期フィルタとして
 * 反映されることを検証する。
 */
test("受信 PUBLISH の LOCATION_FILTER が subscriber に反映される", async () => {
  const session = createSessionImpl();
  let subscriber: SubscriberImpl | undefined;
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
    error: () => {
      subscriber = internal.subscribers.get(INCOMING_PUBLISH_REQUEST_ID);
    },
  });

  const filter = encodeLocationFilterParameter({ startGroup: 10n, startObject: 2n });
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [],
      [filter],
    ),
  );

  // 初期フィルタとして反映される
  // (LocationFilter の公開取得子がないため内部フィールドを直接確認する)
  assert.isDefined(subscriber);
  const locationFilter = (subscriber as unknown as { locationFilter: unknown }).locationFilter as {
    startGroup?: bigint;
    startObject?: bigint;
  };
  assert.isDefined(locationFilter);
  assert.equal(locationFilter.startGroup, 10n);
  assert.equal(locationFilter.startObject, 2n);
  assert.equal(internal.sessionState, "connected");
});

/**
 * draft-ietf-moq-transport-23 §9.19.17 / §3.3.1 / §9.19.9:
 * 受信 PUBLISH が LARGEST_OBJECT と Next Object (Location Filter Type 0x05) を
 * 同時に運ぶ場合、フィルタは PUBLISH の LARGEST_OBJECT 基準で一度だけ解決される。
 * LARGEST_OBJECT {7, 2} のとき開始位置は {7, 3} になる。
 */
test("受信 PUBLISH の Next Object フィルタが PUBLISH の LARGEST_OBJECT で解決される", async () => {
  const session = createSessionImpl();
  const delivered: Array<[bigint, bigint]> = [];
  const internal = setupIncomingPublishStreamSession(session, {
    object: (object) => {
      delivered.push([object.groupId, object.objectId]);
    },
  });

  // 購読が active の間に handleObject を検証するため、PUBLISH 後の終端を保持する
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const parameters = [
    encodeLocationFilterParameter({ nextObject: true }),
    { type: MessageParameterType.LARGEST_OBJECT, value: encodeLocation({ group: 7n, object: 2n }) },
  ];
  const handlePromise = internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        streamController = controller;
      },
      [],
      parameters,
    ),
  );

  const subscriber = await waitForIncomingPublishSubscriber(internal);
  // LARGEST_OBJECT が購読へ反映される
  assert.deepEqual(subscriber.largestLocation, { group: 7n, object: 2n });

  // 開始位置 {7, 3} より前の {7, 2} は不通過、{7, 3} は配信される
  subscriber.handleObject({
    groupId: 7n,
    objectId: 2n,
    status: ObjectStatus.NORMAL,
    payload: new Uint8Array(),
  });
  subscriber.handleObject({
    groupId: 7n,
    objectId: 3n,
    status: ObjectStatus.NORMAL,
    payload: new Uint8Array(),
  });
  assert.deepEqual(delivered, [[7n, 3n]]);

  // 後始末: FIN でストリームを閉じ、ハンドリングを完了させる
  if (streamController === undefined) {
    throw new Error("受信 PUBLISH ストリームの終端操作が取得できていない");
  }
  streamController.close();
  await handlePromise;
});

/**
 * draft-ietf-moq-transport-23 §9.19.17 / §3.3.1 / §9.19.9:
 * 1 フィールドの相対 LOCATION_FILTER も PUBLISH の LARGEST_OBJECT 基準で解決される。
 * LARGEST_OBJECT {7, 2} のとき開始位置は {8, 0} になる。
 */
test("受信 PUBLISH の相対 LOCATION_FILTER が PUBLISH の LARGEST_OBJECT で解決される", async () => {
  const session = createSessionImpl();
  const delivered: Array<[bigint, bigint]> = [];
  const internal = setupIncomingPublishStreamSession(session, {
    object: (object) => {
      delivered.push([object.groupId, object.objectId]);
    },
  });

  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const parameters = [
    encodeLocationFilterParameter({ startGroup: 0n }),
    { type: MessageParameterType.LARGEST_OBJECT, value: encodeLocation({ group: 7n, object: 2n }) },
  ];
  const handlePromise = internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        streamController = controller;
      },
      [],
      parameters,
    ),
  );

  const subscriber = await waitForIncomingPublishSubscriber(internal);
  assert.deepEqual(subscriber.largestLocation, { group: 7n, object: 2n });

  // 開始位置 {8, 0} より前の {7, 3} は不通過、{8, 0} は配信される
  subscriber.handleObject({
    groupId: 7n,
    objectId: 3n,
    status: ObjectStatus.NORMAL,
    payload: new Uint8Array(),
  });
  subscriber.handleObject({
    groupId: 8n,
    objectId: 0n,
    status: ObjectStatus.NORMAL,
    payload: new Uint8Array(),
  });
  assert.deepEqual(delivered, [[8n, 0n]]);

  // 後始末: FIN でストリームを閉じ、ハンドリングを完了させる
  if (streamController === undefined) {
    throw new Error("受信 PUBLISH ストリームの終端操作が取得できていない");
  }
  streamController.close();
  await handlePromise;
});

/**
 * draft-ietf-moq-transport-23 §9.19.17:
 * 受信 PUBLISH が LARGEST_OBJECT のみを運ぶ場合 (LOCATION_FILTER なし)、
 * 購読の largestLocation に反映され、フィルタ未指定のため全 Object が配信される。
 */
test("受信 PUBLISH の LARGEST_OBJECT のみが購読に反映される", async () => {
  const session = createSessionImpl();
  const delivered: Array<[bigint, bigint]> = [];
  const internal = setupIncomingPublishStreamSession(session, {
    object: (object) => {
      delivered.push([object.groupId, object.objectId]);
    },
  });

  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const parameters = [
    { type: MessageParameterType.LARGEST_OBJECT, value: encodeLocation({ group: 7n, object: 2n }) },
  ];
  const handlePromise = internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        streamController = controller;
      },
      [],
      parameters,
    ),
  );

  const subscriber = await waitForIncomingPublishSubscriber(internal);
  assert.deepEqual(subscriber.largestLocation, { group: 7n, object: 2n });

  // LOCATION_FILTER が無いため、LARGEST_OBJECT 以前の Object も含めて全通過する
  subscriber.handleObject({
    groupId: 7n,
    objectId: 0n,
    status: ObjectStatus.NORMAL,
    payload: new Uint8Array(),
  });
  subscriber.handleObject({
    groupId: 7n,
    objectId: 2n,
    status: ObjectStatus.NORMAL,
    payload: new Uint8Array(),
  });
  assert.deepEqual(delivered, [
    [7n, 0n],
    [7n, 2n],
  ]);

  // 後始末: FIN でストリームを閉じ、ハンドリングを完了させる
  if (streamController === undefined) {
    throw new Error("受信 PUBLISH ストリームの終端操作が取得できていない");
  }
  streamController.close();
  await handlePromise;
});

/**
 * draft-ietf-moq-transport-23 §9.8 / §9.19.1:
 * 受信 PUBLISH に許可外パラメータ (NEW_GROUP_REQUEST / Range Filters /
 * TRACK_NAMESPACE_PREFIX) が含まれる場合、INVALID_PARAMETER でセッションを
 * 閉じることを検証する。FILL_PARAMETERS は §3.4 の初期 fill を要求するため
 * 許可される (別テストで受理を検証する)。
 */
test("受信 PUBLISH の許可外パラメータでセッションが閉じる", async () => {
  const prohibited = [
    [{ type: MessageParameterType.NEW_GROUP_REQUEST, value: new Uint8Array([0x01]) }],
    [{ type: MessageParameterType.SUBGROUP_FILTER, value: new Uint8Array([0x00]) }],
    [{ type: MessageParameterType.TRACK_NAMESPACE_PREFIX, value: new Uint8Array([0x00]) }],
  ];
  for (const parameters of prohibited) {
    const errors: Error[] = [];
    const session = createSessionImpl({
      error: (error) => {
        errors.push(error);
      },
    });
    const sessionInternal = session as unknown as {
      sessionState: SessionState;
    };
    const internal = setupIncomingPublishStreamSession(session, {
      object: () => {},
    });

    await internal.handleIncomingBidirectionalStream(
      createIncomingPublishStream(
        (controller) => {
          controller.close();
        },
        [],
        parameters,
      ),
    );

    assert.equal(sessionInternal.sessionState, "closed");
    // スコープ違反の具体エラーで閉じていることが code とメッセージから分かる
    assert.equal(errors.length, 1);
    assert.instanceOf(errors[0], SessionError);
    assert.equal((errors[0] as SessionError).code, SessionErrorCode.INVALID_PARAMETER);
    assert.isTrue(errors[0].message.includes("not allowed in PUBLISH"));
  }
});

/**
 * draft-ietf-moq-transport-23 §9.19.17 (LARGEST OBJECT) / §9.19.8 (GROUP ORDER) /
 * §9.19.18 (PAUSED) / §3.3.1:
 * 受信 PUBLISH に値域外の PAUSED / GROUP_ORDER、End Group 超過の
 * LOCATION_FILTER、Location 構造が不正な LARGEST_OBJECT が含まれる場合、
 * それぞれ §12.2 の対応するコードでセッションを閉じることを検証する。
 * PAUSED / GROUP_ORDER の値域違反は INVALID_PARAMETER、LARGEST_OBJECT の
 * 構造欠落は MALFORMED_MESSAGE、LOCATION_FILTER の End Group 超過は
 * DELTA_ENCODING_OVERFLOW になる (§12.2 の優先順位)。
 * PAUSED / GROUP_ORDER / LARGEST_OBJECT はデコード層で先に検出され、
 * LOCATION_FILTER 超過は初期パラメータ反映時に検出される。
 * どの検証で落ちたかをメッセージで固定する。
 */
test("受信 PUBLISH の不正なパラメータでセッションが閉じる", async () => {
  // 不正値ごとに、assert の説明に使う日本語の名前と、期待メッセージの断片
  // (ライブラリ側の英語メッセージ) を固定する
  const invalidCases: Array<{
    name: string;
    parameters: { type: number; value: Uint8Array }[];
    message: string;
    code: SessionErrorCode;
  }> = [
    {
      name: "PAUSED の値域外",
      parameters: [{ type: MessageParameterType.PAUSED, value: new Uint8Array([2]) }],
      message: "invalid PAUSED value",
      code: SessionErrorCode.INVALID_PARAMETER,
    },
    {
      name: "GROUP_ORDER の値域外",
      parameters: [{ type: MessageParameterType.GROUP_ORDER, value: new Uint8Array([0x03]) }],
      message: "invalid GROUP_ORDER value",
      code: SessionErrorCode.INVALID_PARAMETER,
    },
    // StartGroup=MAX_VARINT + StartObject=0 + EndGroupDelta=1 で End Group 超過
    // (Location Filter Type 0x03)。§9.19.9 の MUST により
    // DELTA_ENCODING_OVERFLOW (§12.2 の優先順位で他のコードより優先)。
    {
      name: "LOCATION_FILTER の End Group 超過",
      parameters: [buildOverflowingLocationFilterParameter()],
      message: "absolute range end group exceeds maximum",
      code: SessionErrorCode.DELTA_ENCODING_OVERFLOW,
    },
    // Location の 2 つ目の varint (Object) が欠落した LARGEST_OBJECT。
    // 完全な制御メッセージの decode 不足は MALFORMED_MESSAGE (§9)。
    {
      name: "LARGEST_OBJECT の Object 欠落",
      parameters: [{ type: MessageParameterType.LARGEST_OBJECT, value: new Uint8Array([0x07]) }],
      message: "insufficient data",
      code: SessionErrorCode.MALFORMED_MESSAGE,
    },
  ];
  for (const { name, parameters, message, code } of invalidCases) {
    const errors: Error[] = [];
    const session = createSessionImpl({
      error: (error) => {
        errors.push(error);
      },
    });
    const sessionInternal = session as unknown as {
      sessionState: SessionState;
    };
    const internal = setupIncomingPublishStreamSession(session, {
      object: () => {},
    });

    await internal.handleIncomingBidirectionalStream(
      createIncomingPublishStream(
        (controller) => {
          controller.close();
        },
        [],
        parameters,
      ),
    );

    assert.equal(sessionInternal.sessionState, "closed", name);
    assert.equal(errors.length, 1, name);
    assert.instanceOf(errors[0], SessionError);
    assert.equal(errors[0].code, code, name);
    assert.isTrue(errors[0].message.includes(message), name);
  }
});

// ============================================================================
// namespace 系 3 API の送信失敗時の後始末と、publishNamespace の未確立待ち
// 取得済み streamReader / writer のロックを残さず、確立前の登録も残さない
// ============================================================================

/**
 * namespace 系送信テスト用の transport を構築する。
 *
 * 実ストリーム (ReadableStream / WritableStream) を使うため、
 * ロックの残留は getReader / getWriter の再取得可否で検証できる。
 */
function createNamespaceSendFailureTransport(failWrites: boolean): {
  transport: WebTransport;
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  cancelled: unknown[];
  aborted: unknown[];
  closed: unknown[];
} {
  const cancelled: unknown[] = [];
  const aborted: unknown[] = [];
  // cancel / abort の呼び出しを記録し、実処理に委譲する。
  // reader の cancel は readable 側の underlying で観測する。
  // writer の abort は API 取得の writer をラップして観測する
  // (エラー状態のストリームでは sink の abort が呼ばれないため)。
  const readable = new ReadableStream<Uint8Array>({
    cancel: (reason?: unknown) => {
      cancelled.push(reason);
    },
  });
  const writable = new WritableStream<Uint8Array>({
    write: async () => {
      if (failWrites) {
        throw new Error("write に失敗した");
      }
    },
  });
  const closed: unknown[] = [];
  const originalGetWriter = writable.getWriter.bind(writable);
  writable.getWriter = () => {
    const writer = originalGetWriter();
    const originalAbort = writer.abort.bind(writer);
    writer.abort = async (reason?: unknown) => {
      aborted.push(reason);
      return originalAbort(reason);
    };
    const originalClose = writer.close.bind(writer);
    writer.close = async () => {
      closed.push("close");
      return originalClose();
    };
    return writer;
  };
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    createBidirectionalStream: async (): Promise<WebTransportBidirectionalStream> =>
      ({ readable, writable }) as unknown as WebTransportBidirectionalStream,
  } as unknown as WebTransport;
  return {
    transport,
    readable,
    writable,
    cancelled,
    aborted,
    closed,
  };
}

test("subscribeNamespace: write 失敗時にストリームリソースを掃除して Map に登録しない", async () => {
  // 送信失敗時は reader / writer のロックを残さず、登録も行わない
  const { transport, readable, writable, cancelled, aborted, closed } =
    createNamespaceSendFailureTransport(true);
  const session = new SessionImpl(transport, {});

  let thrown: Error | undefined;
  try {
    await session.subscribeNamespace(["live"], {});
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  // 呼び出し元には送信エラーが伝播する
  assert.instanceOf(thrown, Error);
  assert.isTrue((thrown?.message ?? "").includes("write に失敗した"));
  // 送信待ちの登録の削除と reject をストリームの解放より先に行うため、解放は reject の
  // 後に続く。解放の完了を待ってから検証する
  await waitForCondition(
    () => cancelled.length > 0 && aborted.length > 0 && !readable.locked && !writable.locked,
    "ストリームの解放",
  );
  // RESET 相当 (cancel / abort) で閉じ、FIN である close は使わない
  assert.deepEqual(cancelled, ["namespace request send failed"]);
  assert.deepEqual(aborted, ["namespace request send failed"]);
  assert.deepEqual(closed, []);
  // reader / writer を再取得できる (ロックが残らない。解放の完了は待ちの条件でも
  // 確かめている)
  readable.getReader().releaseLock();
  writable.getWriter().releaseLock();
  // Map に登録されない
  assert.equal(
    (session as unknown as { namespaceSubscriptions: Map<bigint, unknown> }).namespaceSubscriptions
      .size,
    0,
  );
});

/**
 * draft-ietf-moq-msf-02 §11.5.3:
 * 購読に紐づくトークンは REQUEST_UPDATE にも付与する MUST のため、初回要求の
 * REGISTER を USE_ALIAS に変換した値を購読状態に保持する
 * (再 REGISTER は DUPLICATE_AUTH_TOKEN_ALIAS でセッションを閉じるため)。
 */
test("subscribeNamespace: REGISTER のトークンは USE_ALIAS に変換して購読状態に保持する", async () => {
  const { transport, readable, writable } = createNamespaceSendFailureTransport(false);
  const session = new SessionImpl(transport, {});
  session.peerMaxAuthTokenCacheSize = 1024n;

  // REQUEST_OK が届かないため Promise は解決しない。購読状態の検証だけを行う
  void session
    .subscribeNamespace(
      ["live"],
      {},
      {
        authorizationToken: {
          aliasType: AuthorizationTokenAliasType.REGISTER,
          tokenAlias: 3n,
          tokenType: 1n,
          tokenValue: new Uint8Array(2).fill(0x01),
        },
      },
    )
    .catch(() => {});

  // 送信と登録が終わるまで待つ
  for (let i = 0; i < 20 && session.namespaceSubscriptions.size === 0; i++) {
    await waitForMacrotask();
  }
  const subscription = session.namespaceSubscriptions.get(0n);
  assert.isDefined(subscription);
  // 初回要求で送信済みの Alias を再利用する (REGISTER を再送しない)
  assert.deepEqual(subscription!.authorizationToken, {
    aliasType: AuthorizationTokenAliasType.USE_ALIAS,
    tokenAlias: 3n,
  });

  // ストリームのロックを解放して後始末する
  // ストリームを閉じて受信ループを終わらせる
  await readable.cancel().catch(() => {});
  await writable.abort().catch(() => {});
});

/**
 * SUBSCRIBE_TRACKS でも同じく USE_ALIAS に変換して保持する。
 */
test("subscribeTracks: REGISTER のトークンは USE_ALIAS に変換して購読状態に保持する", async () => {
  const { transport, readable, writable } = createNamespaceSendFailureTransport(false);
  const session = new SessionImpl(transport, {});
  session.peerMaxAuthTokenCacheSize = 1024n;

  const namespacePrefix = ["live\uD800"];
  void session
    .subscribeTracks(
      namespacePrefix,
      {},
      {
        authorizationToken: {
          aliasType: AuthorizationTokenAliasType.REGISTER,
          tokenAlias: 5n,
          tokenType: 1n,
          tokenValue: new Uint8Array(2).fill(0x01),
        },
      },
    )
    .catch(() => {});
  // アプリが入力配列を再利用しても、照合には送信した UTF-8 の名前を使う。
  namespacePrefix[0] = "vod";

  for (let i = 0; i < 20 && session.tracksSubscriptions.size === 0; i++) {
    await waitForMacrotask();
  }
  const subscription = session.tracksSubscriptions.get(0n);
  assert.isDefined(subscription);
  assert.deepEqual(subscription!.namespacePrefix, ["live\uFFFD"]);
  assert.deepEqual(subscription!.authorizationToken, {
    aliasType: AuthorizationTokenAliasType.USE_ALIAS,
    tokenAlias: 5n,
  });

  // ストリームを閉じて受信ループを終わらせる
  await readable.cancel().catch(() => {});
  await writable.abort().catch(() => {});
});

/**
 * draft-ietf-moq-transport-23 §8.9:
 * DELETE は Alias の退役を指示するものであり、購読状態に保持して REQUEST_UPDATE へ
 * 引き継ぐと UNKNOWN_AUTH_TOKEN_ALIAS と解され得るため、引き継がない。
 */
test("subscribeNamespace: DELETE のトークンは購読状態に保持しない", async () => {
  const { transport, readable, writable } = createNamespaceSendFailureTransport(false);
  const session = new SessionImpl(transport, {});

  void session
    .subscribeNamespace(
      ["live"],
      {},
      {
        authorizationToken: {
          aliasType: AuthorizationTokenAliasType.DELETE,
          tokenAlias: 4n,
        },
      },
    )
    .catch(() => {});

  for (let i = 0; i < 20 && session.namespaceSubscriptions.size === 0; i++) {
    await waitForMacrotask();
  }
  const subscription = session.namespaceSubscriptions.get(0n);
  assert.isDefined(subscription);
  assert.isUndefined(subscription!.authorizationToken);

  await readable.cancel().catch(() => {});
  await writable.abort().catch(() => {});
});

test("subscribeTracks: write 失敗時にストリームリソースを掃除して Map に登録しない", async () => {
  // 送信失敗時は reader / writer のロックを残さず、登録も行わない
  const { transport, readable, writable, cancelled, aborted, closed } =
    createNamespaceSendFailureTransport(true);
  const session = new SessionImpl(transport, {});

  let thrown: Error | undefined;
  try {
    await session.subscribeTracks(["live"], {});
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.instanceOf(thrown, Error);
  assert.isTrue((thrown?.message ?? "").includes("write に失敗した"));
  // 送信待ちの登録の削除と reject をストリームの解放より先に行うため、解放は reject の
  // 後に続く。解放の完了を待ってから検証する
  await waitForCondition(
    () => cancelled.length > 0 && aborted.length > 0 && !readable.locked && !writable.locked,
    "ストリームの解放",
  );
  // RESET 相当 (cancel / abort) で閉じ、FIN である close は使わない
  assert.deepEqual(cancelled, ["namespace request send failed"]);
  assert.deepEqual(aborted, ["namespace request send failed"]);
  assert.deepEqual(closed, []);
  // reader / writer を再取得できる (ロックが残らない。解放の完了は待ちの条件でも
  // 確かめている)
  readable.getReader().releaseLock();
  writable.getWriter().releaseLock();
  assert.equal(
    (session as unknown as { tracksSubscriptions: Map<bigint, unknown> }).tracksSubscriptions.size,
    0,
  );
});

test("publishNamespace: write 失敗時にストリームリソースを掃除して Map に残さない", async () => {
  // 送信失敗時は reader / writer のロックを残さず、登録も行わない
  const { transport, readable, writable, cancelled, aborted, closed } =
    createNamespaceSendFailureTransport(true);
  const session = new SessionImpl(transport, {});

  let thrown: Error | undefined;
  try {
    await session.publishNamespace(["live"], {});
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue((thrown?.message ?? "").includes("write に失敗した"));
  // 後始末は reject の後に続くため、解放が完了するまで待つ
  await waitForMacrotask();
  assert.isFalse(readable.locked);
  assert.isFalse(writable.locked);
  // RESET 相当 (cancel / abort) で閉じ、FIN である close は使わない
  assert.deepEqual(cancelled, ["namespace request send failed"]);
  assert.deepEqual(aborted, ["namespace request send failed"]);
  assert.deepEqual(closed, []);
  readable.getReader().releaseLock();
  writable.getWriter().releaseLock();
  const internal = session as unknown as {
    namespacePublications: Map<bigint, unknown>;
    pendingNamespacePublication: Map<bigint, unknown>;
  };
  assert.equal(internal.namespacePublications.size, 0);
  // 送信待ちの登録も残らない
  assert.equal(internal.pendingNamespacePublication.size, 0);
});

/**
 * 送信に失敗した REGISTER トークンの予約は取り消され、後続の REGISTER が送れる。
 * publishNamespace の write 失敗経路でも予約が残らないことを固定する。
 */
test("publishNamespace: write 失敗時に REGISTER の予約を取り消す", async () => {
  // write を保留して、予約されたことを観測してから失敗させる
  const { transport, releaseWrite } = createHeldBidiStreamTransport({ failWrite: true });
  const session = new SessionImpl(transport, {});
  session.peerMaxAuthTokenCacheSize = 18n;
  const token = {
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: 1n,
    tokenType: 1n,
    tokenValue: new Uint8Array(2).fill(0x01),
  };

  const settled = session.publishNamespace(["live"], {}, { authorizationToken: token }).then(
    () => null,
    (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  );
  await waitForMacrotask();
  // 送信前に予約されている
  assert.equal(session.peerRegisteredAuthTokenSize, 18n);

  // write を失敗させると予約が取り消され、同じ Alias を再予約できる
  releaseWrite();
  const rejected = await settled;
  assert.instanceOf(rejected, Error);
  await waitForMacrotask();
  assert.equal(session.peerRegisteredAuthTokenSize, 0n);
  session.reserveAuthorizationTokenForSend(token, 200n);
  assert.equal(session.peerRegisteredAuthTokenSize, 18n);
});

/**
 * 未確立の PUBLISH_NAMESPACE / SUBSCRIBE_NAMESPACE / SUBSCRIBE_TRACKS を保持するための
 * WebTransport の代わり
 *
 * 双方向ストリームの readable は何も流さないため、publishNamespace / subscribeNamespace /
 * subscribeTracks は登録後に応答 (REQUEST_OK) を待ち続ける。closed はテストから解決でき、
 * ピア起点の close を再現できる。
 */
function createPendingNamespaceTransport(): {
  transport: WebTransport;
  closeFromPeer: (info: WebTransportCloseInfo) => void;
} {
  const readable = new ReadableStream<Uint8Array>({});
  const writable = new WritableStream<Uint8Array>({
    write: async () => {},
  });
  let closeFromPeer: (info: WebTransportCloseInfo) => void = () => {};
  const closed = new Promise<WebTransportCloseInfo>((resolve) => {
    closeFromPeer = resolve;
  });
  const transport = {
    closed,
    createBidirectionalStream: async (): Promise<WebTransportBidirectionalStream> =>
      ({ readable, writable }) as unknown as WebTransportBidirectionalStream,
  } as unknown as WebTransport;
  return { transport, closeFromPeer };
}

/**
 * 双方向ストリームの作成と書き込みを保留できる transport
 *
 * publishNamespace と、request 系 4 API (publish / subscribe / fetch / trackStatus) と、
 * 購読系 2 API (subscribeNamespace / subscribeTracks) の送信待ちのテストで使う。いずれも
 * Promise の reject を登録してからストリームの作成と最初のメッセージの書き込みを
 * await する。既定では write をテストが解放するまで保留し、送信待ちの間の Session 終了を
 * 再現する。holdCreate を指定するとストリームの作成も保留し、failCreate を指定すると
 * ストリームの作成を失敗させ、failWrite を指定すると解放後に write を失敗させる。
 * holdCancel を指定すると readable の cancel (送信側の後始末) をテストが releaseCancel で
 * 解放するまで保留する。
 *
 * 観測点: writeStarted は transport の write が呼ばれると解決し、isWriteStarted は
 * 同じことを同期的に返す (write しない経路の検証に使う)。cancelStarted は readable の
 * cancel が呼ばれると解決する (holdCancel と組み合わせて、送信側の後始末が保留された
 * 時点を待つのに使う)。cancelled / aborted は cancel / abort に渡された理由を記録する。
 */
function createHeldBidiStreamTransport(
  options: {
    holdCreate?: boolean;
    failCreate?: boolean;
    failWrite?: boolean;
    holdCancel?: boolean;
  } = {},
): {
  transport: WebTransport;
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  cancelled: unknown[];
  aborted: unknown[];
  releaseWrite: () => void;
  releaseCreate: () => void;
  releaseCancel: () => void;
  writeStarted: Promise<void>;
  isWriteStarted: () => boolean;
  cancelStarted: Promise<void>;
  closeFromPeer: (info: WebTransportCloseInfo) => void;
} {
  const cancelled: unknown[] = [];
  const aborted: unknown[] = [];
  let releaseCancel: () => void = () => {};
  const cancelGate = new Promise<void>((resolve) => {
    releaseCancel = resolve;
  });
  let notifyCancelStarted: () => void = () => {};
  const cancelStarted = new Promise<void>((resolve) => {
    notifyCancelStarted = resolve;
  });
  const readable = new ReadableStream<Uint8Array>({
    cancel: async (reason?: unknown) => {
      cancelled.push(reason);
      notifyCancelStarted();
      if (options.holdCancel === true) {
        await cancelGate;
      }
    },
  });
  let releaseWrite: () => void = () => {};
  const writeGate = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  let notifyWriteStarted: () => void = () => {};
  const writeStarted = new Promise<void>((resolve) => {
    notifyWriteStarted = resolve;
  });
  // transport の write が呼ばれたかを同期的に読めるようにする
  let writeStartedSynchronously = false;
  const writable = new WritableStream<Uint8Array>({
    write: async () => {
      writeStartedSynchronously = true;
      notifyWriteStarted();
      await writeGate;
      if (options.failWrite === true) {
        throw new Error("write に失敗した");
      }
    },
    abort: (reason?: unknown) => {
      aborted.push(reason);
    },
  });
  let releaseCreate: () => void = () => {};
  const createGate =
    options.holdCreate === true
      ? new Promise<void>((resolve) => {
          releaseCreate = resolve;
        })
      : null;
  let closeFromPeer: (info: WebTransportCloseInfo) => void = () => {};
  const closed = new Promise<WebTransportCloseInfo>((resolve) => {
    closeFromPeer = resolve;
  });
  const transport = {
    closed,
    createBidirectionalStream: async (): Promise<WebTransportBidirectionalStream> => {
      if (createGate !== null) {
        await createGate;
      }
      if (options.failCreate === true) {
        throw new Error("ストリームの作成に失敗した");
      }
      return { readable, writable } as unknown as WebTransportBidirectionalStream;
    },
  } as unknown as WebTransport;
  return {
    transport,
    readable,
    writable,
    cancelled,
    aborted,
    releaseWrite,
    releaseCreate,
    releaseCancel,
    writeStarted,
    isWriteStarted: () => writeStartedSynchronously,
    cancelStarted,
    closeFromPeer,
  };
}

/**
 * publishNamespace が namespacePublications にエントリを登録するまで待つ
 *
 * 登録済みの未確立 publication の reject 経路 (sessionRejectPendingRequests) を
 * 固定するため、テストは登録を待ってから Session を終了させる。送信前の reject は
 * pendingNamespacePublication が別に担う。
 */
async function waitForNamespacePublicationRegistered(session: SessionImpl): Promise<void> {
  const internal = session as unknown as {
    namespacePublications: Map<bigint, unknown>;
  };
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (internal.namespacePublications.size > 0) {
      return;
    }
    await Promise.resolve();
  }
  throw new Error("namespace publication が登録されていない");
}

/**
 * draft-ietf-moq-transport-23 §6.6 (Termination):
 * Session の終了時に、未確立の PUBLISH_NAMESPACE の Promise を reject して
 * アプリを待たせ続けない。状態の closed 化だけでは Promise は settled にならない。
 */
test("publishNamespace: Session の close で未確立の待ちが reject する", async () => {
  const { transport } = createPendingNamespaceTransport();
  const session = new SessionImpl(transport, {});

  // close の解放より先に reject が届いても未処理の rejection にしないよう、
  // 先に結果を受け取る Promise を組み立てる
  const settled = session.publishNamespace(["live"], {}).then(
    () => null,
    (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  );
  // 登録済みの未確立 publication の reject 経路を固定するため、登録を待つ
  await waitForNamespacePublicationRegistered(session);
  // handoff が完了しており、送信待ちの登録は残っていない
  const pendingInternal = session as unknown as {
    pendingNamespacePublication: Map<bigint, unknown>;
  };
  assert.equal(pendingInternal.pendingNamespacePublication.size, 0);

  await session.close();

  const rejected = await settled;
  assert.instanceOf(rejected, Error);
  assert.equal(rejected?.message, "session closed");
});

/**
 * draft-ietf-moq-transport-23 §6.6 (Termination):
 * ピア起点の close でも、未確立の PUBLISH_NAMESPACE の Promise を reject する。
 */
test("publishNamespace: ピア起点の close で未確立の待ちが reject する", async () => {
  const { transport, closeFromPeer } = createPendingNamespaceTransport();
  const session = new SessionImpl(transport, {});

  const settled = session.publishNamespace(["live"], {}).then(
    () => null,
    (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  );
  await waitForNamespacePublicationRegistered(session);

  // ピア起点の close は transport.closed の解決で通知される
  closeFromPeer({ closeCode: 0, reason: "" });

  const rejected = await settled;
  assert.instanceOf(rejected, Error);
  assert.equal(rejected?.message, "session closed by peer");
});

/**
 * draft-ietf-moq-transport-23 §6.6 (Termination):
 * 送信待ち (ストリーム作成 / write の await) の間に Session を close しても、
 * publishNamespace の Promise が reject して待ち続けない。
 */
test("publishNamespace: 送信待ちの間の close でも reject する", async () => {
  const { transport, readable, writable, releaseWrite, writeStarted } =
    createHeldBidiStreamTransport();
  const session = new SessionImpl(transport, {});

  const settled = session.publishNamespace(["live"], {}).then(
    () => null,
    (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  );

  // write が開始されて保留されるまで待ってから close する
  await writeStarted;
  await session.close();

  const rejected = await settled;
  assert.instanceOf(rejected, Error);
  assert.equal(rejected?.message, "session closed");

  // write の await が解けたら、Session が終了しているためストリームを解放する
  releaseWrite();
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (!readable.locked && !writable.locked) {
      break;
    }
    await waitForMacrotask();
  }
  assert.isFalse(readable.locked);
  assert.isFalse(writable.locked);
});

/**
 * draft-ietf-moq-transport-23 §6.6 (Termination):
 * ピア起点の close でも、送信待ちの間の publishNamespace の Promise を reject する。
 */
test("publishNamespace: 送信待ちの間のピア起点の close でも reject する", async () => {
  const { transport, readable, writable, releaseWrite, closeFromPeer } =
    createHeldBidiStreamTransport();
  const session = new SessionImpl(transport, {});

  const settled = session.publishNamespace(["live"], {}).then(
    () => null,
    (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  );

  // ピア起点の close は transport.closed の解決で通知される
  closeFromPeer({ closeCode: 0, reason: "" });

  const rejected = await settled;
  assert.instanceOf(rejected, Error);
  assert.equal(rejected?.message, "session closed by peer");

  // write の await が解けたら、Session が終了しているためストリームを解放する
  releaseWrite();
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (!readable.locked && !writable.locked) {
      break;
    }
    await waitForMacrotask();
  }
  assert.isFalse(readable.locked);
  assert.isFalse(writable.locked);
});

/**
 * draft-ietf-moq-transport-23 §6.6 (Termination):
 * 送信待ちの間に Session が終了したら、完了した write のあとにストリームを解放し、
 * 送信前の登録を残さない。
 */
test("publishNamespace: close 後に write が完了したらストリームを解放する", async () => {
  const { transport, readable, writable, cancelled, aborted, releaseWrite, writeStarted } =
    createHeldBidiStreamTransport();
  const session = new SessionImpl(transport, {});

  const settled = session.publishNamespace(["live"], {}).then(
    () => null,
    (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  );

  // write が開始されて保留されるまで待ってから close する
  await writeStarted;
  await session.close();
  const rejected = await settled;
  assert.instanceOf(rejected, Error);

  // write の await が解けたら、Session が終了しているためストリームを解放する。
  // 解放は非同期に進むため、ロックが解けるまでマクロタスクを回す
  releaseWrite();
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (!readable.locked && !writable.locked) {
      break;
    }
    await waitForMacrotask();
  }

  assert.isFalse(readable.locked, "reader のロックが解放されていない");
  assert.isFalse(writable.locked, "writer のロックが解放されていない");
  // RESET 相当 (cancel / abort) で閉じ、FIN である close は使わない。
  // write が完了した時点で Session が終了しているため、理由は session closed になる
  assert.deepEqual(cancelled, ["session closed"]);
  assert.deepEqual(aborted, ["session closed"]);
  const internal = session as unknown as {
    namespacePublications: Map<bigint, unknown>;
    pendingNamespacePublication: Map<bigint, unknown>;
  };
  assert.equal(internal.namespacePublications.size, 0);
  assert.equal(internal.pendingNamespacePublication.size, 0);
});

/**
 * デバッグコールバックが同期的に Session を閉じても、publishNamespace の Promise は
 * reject する。送信前の登録より前に閉じるため、登録しないまま settle させる必要がある。
 */
test("publishNamespace: debug コールバックの同期 close でも reject する", async () => {
  const { transport, getCreatedCount } = createCountingBidirectionalStreamTransport();
  let session: SessionImpl | undefined;
  const created = new SessionImpl(transport, {
    debug: () => {
      void session?.close();
    },
  });
  session = created;

  const settled = created.publishNamespace(["live"], {}).then(
    () => null,
    (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  );

  const rejected = await settled;
  assert.instanceOf(rejected, Error);
  assert.equal(rejected?.message, "session closed");
  // executor の再確認で閉じていると判定し、ストリームを作らない
  assert.equal(getCreatedCount(), 0);
  const internal = created as unknown as {
    pendingNamespacePublication: Map<bigint, unknown>;
  };
  assert.equal(internal.pendingNamespacePublication.size, 0);
});

/**
 * ストリーム作成の await 中に Session を close すると、publishNamespace の Promise が
 * reject し、作成されたストリームはロックを取らずに解放される。
 */
test("publishNamespace: ストリーム作成待ちの間の close でも reject しストリームを解放する", async () => {
  const { transport, cancelled, aborted, releaseCreate } = createHeldBidiStreamTransport({
    holdCreate: true,
  });
  const session = new SessionImpl(transport, {});

  const settled = session.publishNamespace(["live"], {}).then(
    () => null,
    (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  );

  // ストリーム作成が保留されている間に close する
  await session.close();
  const rejected = await settled;
  assert.instanceOf(rejected, Error);
  assert.equal(rejected?.message, "session closed");

  // ストリーム作成が解決すると、ロックを取らずに解放される
  releaseCreate();
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (cancelled.length > 0 && aborted.length > 0) {
      break;
    }
    await waitForMacrotask();
  }
  assert.deepEqual(cancelled, ["session closed"]);
  assert.deepEqual(aborted, ["session closed"]);
  const internal = session as unknown as {
    namespacePublications: Map<bigint, unknown>;
    pendingNamespacePublication: Map<bigint, unknown>;
  };
  assert.equal(internal.namespacePublications.size, 0);
  assert.equal(internal.pendingNamespacePublication.size, 0);
});

/**
 * getReader 自体が失敗した場合も、作成済みの raw ストリームを解放して
 * 元のエラーで reject する。
 */
test("publishNamespace: getReader 失敗時に raw ストリームを解放する", async () => {
  const { transport, readable, aborted } = createHeldBidiStreamTransport();
  // readable を事前にロックして getReader を失敗させる
  const lockedReader = readable.getReader();
  const session = new SessionImpl(transport, {});

  let thrown: Error | undefined;
  try {
    await session.publishNamespace(["live"], {});
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.match(thrown?.message ?? "", /lock/i);
  await waitForMacrotask();
  // 取得済みでない raw ストリームも abort される
  assert.deepEqual(aborted, ["namespace request send failed"]);
  const internal = session as unknown as {
    pendingNamespacePublication: Map<bigint, unknown>;
  };
  assert.equal(internal.pendingNamespacePublication.size, 0);
  lockedReader.releaseLock();
});

/**
 * reader を取得した後に writer の取得が失敗したら、取得済みの reader を解放し、
 * 元のエラーで reject する。
 */
test("publishNamespace: writer 取得失敗時に reader を解放して reject する", async () => {
  const { transport, readable, writable, cancelled } = createHeldBidiStreamTransport();
  // writable を先にロックして getWriter を失敗させる
  const lockedWriter = writable.getWriter();
  const session = new SessionImpl(transport, {});

  let thrown: Error | undefined;
  try {
    await session.publishNamespace(["live"], {});
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.match(thrown?.message ?? "", /lock/i);
  await waitForMacrotask();
  // 取得済みの reader は解放され、元のエラーで reject される
  assert.isFalse(readable.locked);
  assert.deepEqual(cancelled, ["namespace request send failed"]);
  const internal = session as unknown as {
    pendingNamespacePublication: Map<bigint, unknown>;
  };
  assert.equal(internal.pendingNamespacePublication.size, 0);
  lockedWriter.releaseLock();
});

test("subscribeNamespace: debug コールバックの throw でもストリームリソースを掃除する", async () => {
  // debug コールバックの throw で、ストリームの作成後かつ write の前の失敗を起こす。
  // debug コールバックはストリームの作成と reader / writer の取得の後に呼ぶため、
  // 作成済みのストリームを掃除する必要がある。encode / build の失敗はストリームを開かない
  // 同期の throw になるため、この経路の代理にはならない (フレーミングの失敗は
  // 「フレーミングの失敗ではストリームを開かずに reject する」のテストが固定する)
  const { transport, readable, writable, cancelled, aborted, closed } =
    createNamespaceSendFailureTransport(false);
  const session = new SessionImpl(transport, {
    debug: () => {
      throw new Error("debug コールバックからの例外");
    },
  });

  let thrown: Error | undefined;
  try {
    await session.subscribeNamespace(["live"], {});
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  // 元のエラーで reject される
  assert.instanceOf(thrown, Error);
  assert.isTrue((thrown?.message ?? "").includes("debug コールバックからの例外"));
  // 送信待ちの登録の削除と reject をストリームの解放より先に行うため、解放は reject の
  // 後に続く。解放の完了を待ってから検証する
  await waitForCondition(
    () => cancelled.length > 0 && aborted.length > 0 && !readable.locked && !writable.locked,
    "ストリームの解放",
  );
  // RESET 相当 (cancel / abort) で閉じ、FIN である close は使わない
  assert.deepEqual(cancelled, ["namespace request send failed"]);
  assert.deepEqual(aborted, ["namespace request send failed"]);
  assert.deepEqual(closed, []);
  // reader / writer を再取得できる (ロックが残らない。解放の完了は待ちの条件でも
  // 確かめている)
  readable.getReader().releaseLock();
  writable.getWriter().releaseLock();
  assert.equal(
    (session as unknown as { namespaceSubscriptions: Map<bigint, unknown> }).namespaceSubscriptions
      .size,
    0,
  );
});

test("subscribeTracks: debug コールバックの throw でもストリームリソースを掃除する", async () => {
  // debug コールバックの throw で、ストリームの作成後かつ write の前の失敗を起こす。
  // debug コールバックはストリームの作成と reader / writer の取得の後に呼ぶため、
  // 作成済みのストリームを掃除する必要がある。encode / build の失敗はストリームを開かない
  // 同期の throw になるため、この経路の代理にはならない (フレーミングの失敗は
  // 「フレーミングの失敗ではストリームを開かずに reject する」のテストが固定する)
  const { transport, readable, writable, cancelled, aborted, closed } =
    createNamespaceSendFailureTransport(false);
  const session = new SessionImpl(transport, {
    debug: () => {
      throw new Error("debug コールバックからの例外");
    },
  });

  let thrown: Error | undefined;
  try {
    await session.subscribeTracks(["live"], {});
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.instanceOf(thrown, Error);
  assert.isTrue((thrown?.message ?? "").includes("debug コールバックからの例外"));
  // 送信待ちの登録の削除と reject をストリームの解放より先に行うため、解放は reject の
  // 後に続く。解放の完了を待ってから検証する
  await waitForCondition(
    () => cancelled.length > 0 && aborted.length > 0 && !readable.locked && !writable.locked,
    "ストリームの解放",
  );
  // RESET 相当 (cancel / abort) で閉じ、FIN である close は使わない
  assert.deepEqual(cancelled, ["namespace request send failed"]);
  assert.deepEqual(aborted, ["namespace request send failed"]);
  assert.deepEqual(closed, []);
  // reader / writer を再取得できる (ロックが残らない。解放の完了は待ちの条件でも
  // 確かめている)
  readable.getReader().releaseLock();
  writable.getWriter().releaseLock();
  assert.equal(
    (session as unknown as { tracksSubscriptions: Map<bigint, unknown> }).tracksSubscriptions.size,
    0,
  );
});

test("publishNamespace: 送信前の throw ではストリームを作らない", async () => {
  // debug コールバックの throw で送信前失敗を起こす (encode / build 失敗の代理)
  const { transport, getCreatedCount } = createCountingBidirectionalStreamTransport();
  const session = new SessionImpl(transport, {
    debug: () => {
      throw new Error("debug コールバックからの例外");
    },
  });

  let thrown: Error | undefined;
  try {
    await session.publishNamespace(["live"], {});
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.isTrue((thrown?.message ?? "").includes("debug コールバックからの例外"));
  // 検証・encode・デバッグコールバックは Promise の作成と送信より前に行うため、
  // ストリーム自体を作らない
  assert.equal(getCreatedCount(), 0);
  const internal = session as unknown as {
    namespacePublications: Map<bigint, unknown>;
    pendingNamespacePublication: Map<bigint, unknown>;
  };
  assert.equal(internal.namespacePublications.size, 0);
  // 送信待ちの登録も残らない
  assert.equal(internal.pendingNamespacePublication.size, 0);
});

// ============================================================================
// request 系 4 API (publish / subscribe / fetch / trackStatus) の送信待ちの間の
// Session 終了と、送信の各段階の失敗の後始末
// ============================================================================

/**
 * 送信待ちのテストで request 系 API と購読系 2 API (subscribeNamespace / subscribeTracks) に
 * 渡す指定
 *
 * authorizationToken は §9.1.3 の予約を観測するテストだけが指定する。
 * fill は HeldRequestApi.supportsFill が true の API だけが使い、他の API は無視する
 * (購読系 2 API も使わない)。
 */
interface HeldRequestOptions {
  authorizationToken?: AuthorizationToken;
  fill?: boolean;
}

/**
 * 送信待ちのテストで 4 API を同じテスト本体で扱うための記述
 */
interface HeldRequestApi {
  /** テスト名の接頭辞 (API 名) */
  name: string;
  /**
   * SessionImpl の公開メソッドをそのまま呼び、返った Promise を返す
   *
   * 同期では throw しない契約 (SessionImpl の async メソッドが同期部の throw を
   * rejection に変換する) を確かめるテストだけが直接使う。他のテストは
   * startHeldRequest で settle の結果を受け取る。
   */
  request: (session: SessionImpl, options: HeldRequestOptions) => Promise<unknown>;
  /** 応答待ちの登録 (pendingPublish / pendingSubscribe / pendingFetch / pendingTrackStatus) の件数 */
  pendingSize: (session: SessionImpl) => number;
  /**
   * fill を指定できるか
   *
   * draft-ietf-moq-transport-23 §9.19.15: FILL_PARAMETERS は SUBSCRIBE /
   * SUBSCRIBE_TRACKS / PUBLISH / REQUEST_UPDATE に載る。このうち 4 API で fill を
   * 指定できるのは subscribe() だけ (PublishOptions は fill を持たず、FETCH /
   * TRACK_STATUS は FILL_PARAMETERS を運べない) のため、subscribe() だけが true になる。
   */
  supportsFill: boolean;
  /**
   * 受信ループを開始しない場合に Track 単位の追跡 (§12.1 条件 10) の解放を判定するか
   * (購読と FETCH の追跡を持つ subscribe() / fetch() だけが true)
   */
  clearsPriorGapTracking: boolean;
}

/**
 * 要求の Promise の settle を Error | null で受け取る
 */
function settleHeldRequest(promise: Promise<unknown>): Promise<Error | null> {
  return promise.then(
    () => null,
    (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  );
}

/**
 * 要求を開始し、settle の結果 (成功なら null、失敗なら Error) を返す
 *
 * Session の終了で先に reject が届いても未処理の rejection にしないよう、
 * 呼び出しと同時に結果を受け取る Promise を組み立てる。request 系 4 API と
 * 購読系 2 API (HeldNamespaceSubscriptionApi) で共用するため、request だけを受け取る。
 */
function startHeldRequest(
  api: Pick<HeldRequestApi, "request">,
  session: SessionImpl,
  options: HeldRequestOptions,
): Promise<Error | null> {
  return settleHeldRequest(api.request(session, options));
}

/**
 * HeldRequestOptions の authorizationToken を API の options の形にする
 *
 * exactOptionalPropertyTypes のため、未指定のときはキー自体を載せない。
 */
function heldRequestTokenOption(options: HeldRequestOptions): {
  authorizationToken?: AuthorizationToken;
} {
  return options.authorizationToken === undefined
    ? {}
    : { authorizationToken: options.authorizationToken };
}

/**
 * 予約を観測するテストで使う REGISTER トークン (Alias 1)
 *
 * draft-ietf-moq-transport-23 §9.1.3 の登録サイズは 16 バイト + Token Value 長
 * (reserveAuthorizationTokenForSend の JSDoc) であり、このトークンは 18 バイトになる。
 */
function heldRequestRegisterToken(): AuthorizationToken {
  return {
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: 1n,
    tokenType: 1n,
    tokenValue: new Uint8Array(2).fill(0x01),
  };
}

/** heldRequestRegisterToken の登録サイズ (16 バイト + Token Value 2 バイト) */
const HELD_REQUEST_REGISTER_TOKEN_SIZE = 18n;

/**
 * 4 API の記述
 *
 * 送信内容は検証に関係しないため、送信前の検証を通る最小の指定にする (FETCH の
 * Location Filter も省略する)。
 */
const HELD_REQUEST_APIS: readonly HeldRequestApi[] = [
  {
    name: "publish",
    request: (session, options) =>
      session.publish(["live"], "video", {}, heldRequestTokenOption(options)),
    pendingSize: (session) => session.pendingPublish.size,
    supportsFill: false,
    clearsPriorGapTracking: false,
  },
  {
    name: "subscribe",
    request: (session, options) =>
      session.subscribe(
        ["live"],
        "video",
        { object: () => {} },
        {
          ...heldRequestTokenOption(options),
          ...(options.fill === true
            ? { fill: { filter: { startGroup: 10n, startObject: 2n } } }
            : {}),
        },
      ),
    pendingSize: (session) => session.pendingSubscribe.size,
    supportsFill: true,
    clearsPriorGapTracking: true,
  },
  {
    name: "fetch",
    request: (session, options) =>
      session.fetch(["live"], "video", heldRequestTokenOption(options), { object: () => {} }),
    pendingSize: (session) => session.pendingFetch.size,
    supportsFill: false,
    clearsPriorGapTracking: true,
  },
  {
    name: "trackStatus",
    request: (session, options) =>
      session.trackStatus(["live"], "video", heldRequestTokenOption(options)),
    pendingSize: (session) => session.pendingTrackStatus.size,
    supportsFill: false,
    clearsPriorGapTracking: false,
  },
];

/**
 * 送信待ちを保留できる transport で request 系 API 用の SessionImpl を作る
 *
 * request 系の送信は controlWriter でフレーミングするため、initialize() を経由せずに
 * 既定上限 (65535) の writer を設定する (createWriteFailureSession と同じ)。
 */
function createHeldRequestSession(
  options: Parameters<typeof createHeldBidiStreamTransport>[0] = {},
  callbacks: ConnectCallbacks = {},
): ReturnType<typeof createHeldBidiStreamTransport> & { session: SessionImpl } {
  const held = createHeldBidiStreamTransport(options);
  const session = new SessionImpl(held.transport, callbacks);
  session.controlWriter = new ControlStreamWriter();
  return { ...held, session };
}

for (const api of HELD_REQUEST_APIS) {
  /**
   * requestsSendRequest より前の同期部: SessionImpl の async メソッドは、同期部の
   * throw (Session の終了・フレーミングの失敗) を rejection に変換する。呼び出しは
   * 同期で throw せずに、reject する Promise を返す。try の外で呼ぶため、同期で
   * throw すればテストはその時点で失敗する。
   */
  test(`${api.name}: 同期部の失敗は同期で throw せずに reject する Promise を返す`, async () => {
    // controlWriter が未設定の Session では、フレーミングの前に失敗する
    const withoutWriter = new SessionImpl(createHeldBidiStreamTransport().transport, {});
    const framingFailure = api.request(withoutWriter, {});
    assert.instanceOf(framingFailure, Promise);
    const framingRejected = await settleHeldRequest(framingFailure);
    assert.instanceOf(framingRejected, Error);
    assert.equal(framingRejected?.message, "Control writer not initialized");

    // 閉じた Session では、最初の状態確認で失敗する
    const { session } = createHeldRequestSession();
    await session.close();
    const closedFailure = api.request(session, {});
    assert.instanceOf(closedFailure, Promise);
    const closedRejected = await settleHeldRequest(closedFailure);
    assert.instanceOf(closedRejected, Error);
    assert.equal(closedRejected?.message, "Session is closed");
  });

  /**
   * requestsSendRequest の手順 1: ストリームの作成が失敗した場合は、Session が
   * 開いたままでも元のエラーで reject し、応答待ちの登録と fill の関連付け
   * (SUBSCRIBE) を残さない。作成されたストリームが無いため、解放するものは無い。
   */
  test(`${api.name}: ストリーム作成の失敗で元のエラーで reject し登録を残さない`, async () => {
    const { session, cancelled, aborted } = createHeldRequestSession({ failCreate: true });

    const rejected = await startHeldRequest(api, session, { fill: api.supportsFill });
    assert.instanceOf(rejected, Error);
    assert.isTrue((rejected?.message ?? "").includes("ストリームの作成に失敗した"));
    // Session は開いたままで、終了の理由ではなく元のエラーで reject している
    assert.equal(session.state, "connected");
    assert.equal(api.pendingSize(session), 0);
    assert.equal(session.fillFetchTargets.size, 0);
    // transport のストリームは返されていないため、cancel / abort は起きない
    assert.deepEqual(cancelled, []);
    assert.deepEqual(aborted, []);
  });

  /**
   * requestsSendRequest の手順 2: draft-ietf-moq-transport-23 §6.6 (Termination):
   * ストリーム作成の await が解決しないまま close すると、要求の Promise は
   * "session closed" で reject する。作成が後から完了したストリームは、ロックを
   * 取らずに "session closed" で readable を cancel (STOP_SENDING 相当) / writable を
   * abort (RESET_STREAM 相当) する。
   */
  test(`${api.name}: ストリーム作成の待ちの間に close すると "session closed" で reject し作成後のストリームを解放する`, async () => {
    const { session, readable, writable, cancelled, aborted, releaseCreate } =
      createHeldRequestSession({ holdCreate: true });

    const settled = startHeldRequest(api, session, {});
    // ストリーム作成が保留されている間に close する
    await session.close();
    const rejected = await settled;
    assert.instanceOf(rejected, Error);
    assert.equal(rejected?.message, "session closed");

    // ストリーム作成を完了させると、Session が終了しているためストリームを解放する
    releaseCreate();
    await waitForCondition(() => cancelled.length > 0 && aborted.length > 0, "ストリームの解放");
    assert.deepEqual(cancelled, ["session closed"]);
    assert.deepEqual(aborted, ["session closed"]);
    // reader / writer のロックを取っていない
    assert.isFalse(readable.locked);
    assert.isFalse(writable.locked);
    // 応答待ちの登録は残らない
    assert.equal(api.pendingSize(session), 0);
  });

  /**
   * requestsSendRequest の手順 2: 内部状態を直接代入して状態だけを "closed" にし、
   * ストリーム作成の完了後に状態を確認して Promise を "session closed" で reject し、
   * pending を削除することを固定する。状態だけを閉じる本番の経路は無く、
   * セッション終了時は sessionClose と sessionFinishTermination が pending を
   * 先に reject する。この確認は、先に reject された後に await が解けた送信側が
   * 登録を残さずストリームを解放するための防御である。
   */
  test(`${api.name}: ストリーム作成の待ちの間に状態だけが閉じても "session closed" で reject し pending を残さない`, async () => {
    const { session, readable, writable, cancelled, aborted, releaseCreate } =
      createHeldRequestSession({ holdCreate: true });

    const settled = startHeldRequest(api, session, {});
    // ストリーム作成が保留されている間に、状態だけを閉じる
    (session as unknown as { sessionState: string }).sessionState = "closed";
    // 状態の変更だけでは pending は残っている (この時点で reject する主体はいない)
    assert.equal(api.pendingSize(session), 1);

    releaseCreate();
    const rejected = await settled;
    assert.instanceOf(rejected, Error);
    assert.equal(rejected?.message, "session closed");
    // 応答待ちの登録は detached な送信が削除する
    assert.equal(api.pendingSize(session), 0);

    // ストリームはロックを取らずに "session closed" で解放する
    await waitForCondition(() => cancelled.length > 0 && aborted.length > 0, "ストリームの解放");
    assert.deepEqual(cancelled, ["session closed"]);
    assert.deepEqual(aborted, ["session closed"]);
    assert.isFalse(readable.locked);
    assert.isFalse(writable.locked);
  });

  /**
   * requestsSendRequest の手順 3: getWriter() が throw した場合 (writable が他で
   * ロック済み) は、元のエラーで reject し、作成済みのストリームをロックを取らずに
   * "request send failed" で解放する。writable はテストがロックを持つため abort は
   * 失敗し、無視される。
   */
  test(`${api.name}: writer 取得失敗時に元のエラーで reject し "request send failed" でストリームを解放する`, async () => {
    const { session, readable, writable, cancelled, aborted } = createHeldRequestSession();
    // writable を先にロックして getWriter を失敗させる
    const lockedWriter = writable.getWriter();

    const rejected = await startHeldRequest(api, session, {});
    // ロック済みの writable に対する getWriter の元のエラーで reject する
    assert.instanceOf(rejected, Error);
    assert.match(rejected?.message ?? "", /lock/i);

    // 解放は reject の後に続くため、完了を待ってから検証する
    await waitForCondition(() => cancelled.length > 0, "readable の cancel");
    assert.deepEqual(cancelled, ["request send failed"]);
    // テストが writable のロックを持つため abort は失敗する
    assert.deepEqual(aborted, []);
    assert.isFalse(readable.locked);
    assert.equal(api.pendingSize(session), 0);
    lockedWriter.releaseLock();
  });

  /**
   * requestsSendRequest の手順 4-1: draft-ietf-moq-transport-23 §9.1.3 / §8.9:
   * 認可トークンの予約がローカルに失敗した場合 (登録サイズの総和がピアの
   * MAX_AUTH_TOKEN_CACHE_SIZE を超える) は、元のエラーで reject する。予約は
   * ストリームの作成の後に行うため、作成済みのストリームを "request send failed" で
   * 解放する。予約より後に置いた統計の加算と debug の send イベントは起こさず、
   * write もしない。
   */
  test(`${api.name}: 認可トークンの予約の失敗で送信せずに元のエラーで reject し "request send failed" でストリームを解放する`, async () => {
    const debugMessages: DebugMessage[] = [];
    const { session, readable, writable, cancelled, aborted, isWriteStarted } =
      createHeldRequestSession(
        {},
        {
          debug: (message) => {
            debugMessages.push(message);
          },
        },
      );
    // ピアが MAX_AUTH_TOKEN_CACHE_SIZE を広告していない (既定 0) ため、REGISTER は
    // 1 件目から上限を超える
    session.peerMaxAuthTokenCacheSize = 0n;
    const sentBefore = session.getStatistics().controlMessagesSent;

    const rejected = await startHeldRequest(api, session, {
      authorizationToken: heldRequestRegisterToken(),
      fill: api.supportsFill,
    });
    assert.instanceOf(rejected, Error);
    assert.match(rejected?.message ?? "", /exceeds peer MAX_AUTH_TOKEN_CACHE_SIZE 0/);

    await waitForCondition(
      () => cancelled.length > 0 && aborted.length > 0 && !writable.locked,
      "ストリームの解放",
    );
    // 予約の失敗では統計の加算も debug の send イベントも起こさず、write もしない
    assert.equal(session.getStatistics().controlMessagesSent, sentBefore);
    assert.deepEqual(
      debugMessages.filter((message) => message.direction === "send"),
      [],
    );
    assert.isFalse(isWriteStarted());
    // 作成済みのストリームは RESET 相当で解放し、ロックを残さない (writer のロックの
    // 解放は待ちの条件で確かめている)
    assert.deepEqual(cancelled, ["request send failed"]);
    assert.deepEqual(aborted, ["request send failed"]);
    assert.isFalse(readable.locked);
    // 登録も予約も残らない
    assert.equal(api.pendingSize(session), 0);
    assert.equal(session.fillFetchTargets.size, 0);
    assert.equal(session.peerRegisteredAuthTokenSize, 0n);
  });

  /**
   * requestsSendRequest の手順 4-1: draft-ietf-moq-transport-23 §8.9:
   * 同じ Alias の REGISTER を 2 件並行して送ると、後から予約する 2 件目は
   * 再 REGISTER としてローカルに失敗する。2 件目は予約していないため、取り消しで
   * 1 件目の予約 (登録サイズの総和) を減らしてはならない。ストリームを要求ごとに
   * 作る transport を使い、2 件の送信が別々のストリームで進むようにする。
   */
  test(`${api.name}: 同じ Alias の REGISTER を並行して送ると 2 件目の予約の失敗は 1 件目の予約を取り消さない`, async () => {
    const testTransport = createTestWebTransport();
    const session = new SessionImpl(testTransport.transport, {});
    session.controlWriter = new ControlStreamWriter();
    session.peerMaxAuthTokenCacheSize = 1024n;

    // 2 件を同期的に開始する。ストリームの作成は開始順に完了するため、1 件目が先に予約する
    const first = startHeldRequest(api, session, {
      authorizationToken: heldRequestRegisterToken(),
    });
    const second = startHeldRequest(api, session, {
      authorizationToken: heldRequestRegisterToken(),
    });

    const secondRejected = await second;
    assert.instanceOf(secondRejected, Error);
    assert.match(secondRejected?.message ?? "", /alias 1 is already registered/);
    // 1 件目の予約は残り、応答待ちも 1 件残る
    assert.equal(session.peerRegisteredAuthTokenSize, HELD_REQUEST_REGISTER_TOKEN_SIZE);
    assert.equal(api.pendingSize(session), 1);

    // 後始末: Session を閉じて 1 件目を settle させ、受信ループを終わらせる
    await session.close();
    const firstRejected = await first;
    assert.equal(firstRejected?.message, "session closed");
    for (const created of testTransport.bidirectionalStreams) {
      try {
        created.readableController.close();
      } catch {
        // 既に cancel / close されたストリームは無視する
      }
    }
  });

  /**
   * requestsSendRequest の手順 4-2: debug コールバックが throw した場合は、元の
   * エラーで reject し、作成済みのストリームを "request send failed" で解放する
   * (RESET 相当の cancel / abort)。reject は解放より先に届くため、解放の完了を
   * 待ってから検証する。
   */
  test(`${api.name}: debug コールバックの throw で元のエラーで reject し "request send failed" でストリームを解放する`, async () => {
    const { session, readable, writable, cancelled, aborted } = createHeldRequestSession(
      {},
      {
        debug: () => {
          throw new Error("debug コールバックからの例外");
        },
      },
    );

    const rejected = await startHeldRequest(api, session, {});
    assert.instanceOf(rejected, Error);
    assert.isTrue((rejected?.message ?? "").includes("debug コールバックからの例外"));

    await waitForCondition(
      () => cancelled.length > 0 && aborted.length > 0 && !writable.locked,
      "ストリームの解放",
    );
    assert.equal(api.pendingSize(session), 0);
    assert.deepEqual(cancelled, ["request send failed"]);
    assert.deepEqual(aborted, ["request send failed"]);
    // readable のロックも残らない (writer のロックの解放は待ちの条件で確かめている)
    assert.isFalse(readable.locked);
  });

  /**
   * requestsSendRequest の手順 4-3: debug コールバックが同期的に Session を閉じた
   * 場合は、閉じた Session へ write せず、要求の Promise を "session closed" で
   * reject する。まだ送っていないため REGISTER の予約を取り消し (sessionClose は
   * 登録サイズの総和をリセットしないため、取り消しは送信側が行う)、ストリームは
   * "session closed" で解放する。
   */
  test(`${api.name}: debug コールバックの同期 close で write せずに "session closed" で reject し予約を取り消す`, async () => {
    let target: SessionImpl | undefined;
    const { session, readable, writable, cancelled, aborted, isWriteStarted } =
      createHeldRequestSession(
        {},
        {
          debug: () => {
            void target?.close();
          },
        },
      );
    target = session;
    session.peerMaxAuthTokenCacheSize = HELD_REQUEST_REGISTER_TOKEN_SIZE;

    const rejected = await startHeldRequest(api, session, {
      authorizationToken: heldRequestRegisterToken(),
    });
    assert.instanceOf(rejected, Error);
    assert.equal(rejected?.message, "session closed");

    await waitForCondition(
      () => cancelled.length > 0 && aborted.length > 0 && !writable.locked,
      "ストリームの解放",
    );
    // 閉じた Session へ write しておらず、予約も取り消している
    assert.isFalse(isWriteStarted());
    assert.equal(session.peerRegisteredAuthTokenSize, 0n);
    assert.deepEqual(cancelled, ["session closed"]);
    assert.deepEqual(aborted, ["session closed"]);
    assert.isFalse(readable.locked);
    assert.equal(api.pendingSize(session), 0);
  });

  /**
   * requestsSendRequest の手順 4-4: draft-ietf-moq-transport-23 §9.1.3:
   * 予約は送信直前に行い、write が失敗した場合は取り消す。REGISTER の予約が
   * write の前に成立していることを観測してから write を失敗させ、元のエラーで
   * reject し、pending と予約が残らないことを検証する。SUBSCRIBE は fill を指定し、
   * fill の関連付け (draft-ietf-moq-transport-23 §3.4) も残らないことを固定する。
   */
  test(`${api.name}: write 失敗時に元のエラーで reject し REGISTER の予約を取り消す`, async () => {
    const { session, writable, cancelled, releaseWrite, writeStarted } = createHeldRequestSession({
      failWrite: true,
    });
    // 1 件がちょうど収まる上限
    session.peerMaxAuthTokenCacheSize = HELD_REQUEST_REGISTER_TOKEN_SIZE;

    const settled = startHeldRequest(api, session, {
      authorizationToken: heldRequestRegisterToken(),
      fill: api.supportsFill,
    });
    await writeStarted;
    // write の前に予約されている
    assert.equal(session.peerRegisteredAuthTokenSize, HELD_REQUEST_REGISTER_TOKEN_SIZE);
    if (api.supportsFill) {
      // fill の関連付けは Promise の作成と同時に登録されている
      assert.equal(session.fillFetchTargets.size, 1);
    }

    // write を失敗させると、元のエラーで reject する
    releaseWrite();
    const rejected = await settled;
    assert.instanceOf(rejected, Error);
    assert.isTrue((rejected?.message ?? "").includes("write に失敗した"));
    // settle を受け取った時点で、応答待ちの登録と予約は取り消されている
    // (登録の解除と reject を解放より先に行う順序は、解放の保留中に close する
    // テストが固定する)
    assert.equal(api.pendingSize(session), 0);
    assert.equal(session.peerRegisteredAuthTokenSize, 0n);
    assert.equal(session.fillFetchTargets.size, 0);

    // 後始末: ストリームの解放を待つ
    await waitForCondition(() => cancelled.length > 0 && !writable.locked, "ストリームの解放");
    assert.deepEqual(cancelled, ["request send failed"]);
  });

  /**
   * requestsSendRequest の手順 4-4 の順序: write の失敗では、登録の解除と元の
   * エラーでの reject をストリームの解放 (await を伴う) より先に行う。解放の await
   * (readable の cancel) を保留している間に close() しても、呼び出し元は close() の
   * 汎用の終了の理由 ("session closed") ではなく元のエラーで settle しており、
   * 未処理の rejection も残らない。
   */
  test(`${api.name}: write 失敗後の解放の保留中に close しても元のエラーで settle する`, async () => {
    await withUnhandledRejectionWatch(async (unhandled) => {
      const { session, writable, releaseWrite, releaseCancel, writeStarted, cancelStarted } =
        createHeldRequestSession({ failWrite: true, holdCancel: true });

      let result: Error | null | undefined;
      void startHeldRequest(api, session, {}).then((settledResult) => {
        result = settledResult;
      });
      await writeStarted;
      // write を失敗させ、送信側の後始末 (readable の cancel) が保留されるまで待つ
      releaseWrite();
      await cancelStarted;

      // 解放の保留中に close する
      await session.close();
      await waitForMacrotask();
      // 解放はまだ終わっていないが、呼び出し元は元のエラーで settle している
      assert.isTrue(writable.locked, "解放が保留されていない");
      assert.instanceOf(result, Error);
      assert.isTrue((result?.message ?? "").includes("write に失敗した"));
      assert.equal(api.pendingSize(session), 0);

      // 後始末: cancel を解放して、ストリームの解放の完了を待つ
      releaseCancel();
      await waitForCondition(() => !writable.locked, "writer のロックの解放");
      await waitForUnhandledRejectionDetection();
      assert.equal(unhandled.length, 0);
    });
  });

  /**
   * requestsSendRequest の手順 4-4 (close の後の write の失敗): close の後に write が
   * 失敗しても、未処理の rejection が発生しない。要求の Promise は close の時点で
   * 1 回だけ settle し、write の失敗による後からの reject は no-op になる。Session の
   * 終了と write の失敗が重なった場合は 4-4 の catch が後始末し (手順 5 の状態確認には
   * 進まない)、"request send failed" で解放して REGISTER の予約を取り消す。
   */
  test(`${api.name}: close 後に write が失敗しても unhandled rejection が発生しない`, async () => {
    await withUnhandledRejectionWatch(async (unhandled) => {
      const { session, writable, cancelled, releaseWrite, writeStarted } = createHeldRequestSession(
        { failWrite: true },
      );
      session.peerMaxAuthTokenCacheSize = HELD_REQUEST_REGISTER_TOKEN_SIZE;

      const settled = startHeldRequest(api, session, {
        authorizationToken: heldRequestRegisterToken(),
      });
      await writeStarted;
      await session.close();
      // close の後に write を失敗させる
      releaseWrite();

      // Promise は close の時点の理由で settle している
      const rejected = await settled;
      assert.instanceOf(rejected, Error);
      assert.equal(rejected?.message, "session closed");

      await waitForCondition(() => cancelled.length > 0 && !writable.locked, "ストリームの解放");
      // Session の終了と write の失敗が重なった場合は、write の失敗 (手順 4-4 の catch) と
      // して扱い、"request send failed" で解放して送信に至らなかった予約を取り消す
      assert.deepEqual(cancelled, ["request send failed"]);
      assert.equal(session.peerRegisteredAuthTokenSize, 0n);
      await waitForUnhandledRejectionDetection();
      assert.equal(unhandled.length, 0);
    });
  });

  /**
   * requestsSendRequest の手順 4-4 の await の間の終了: draft-ietf-moq-transport-23
   * §6.6 (Termination): write の await が解決しないまま自分から close しても、要求の
   * Promise は Session の終了の理由 ("session closed") で reject して待ち続けない。
   * write を後から完了させると手順 5 で "session closed" で解放する。
   */
  test(`${api.name}: write の待ちの間に close すると "session closed" で reject する`, async () => {
    const { session, writable, cancelled, aborted, releaseWrite, writeStarted } =
      createHeldRequestSession();

    const settled = startHeldRequest(api, session, {});
    // write が開始されて保留されるまで待ってから close する
    await writeStarted;
    await session.close();

    // write は保留されたままだが、Promise は終了の理由で reject している
    const rejected = await settled;
    assert.instanceOf(rejected, Error);
    assert.equal(rejected?.message, "session closed");

    // write を完了させると、手順 5 で Session が閉じているためストリームを解放する
    releaseWrite();
    await waitForCondition(
      () => cancelled.length > 0 && aborted.length > 0 && !writable.locked,
      "ストリームの解放",
    );
    assert.deepEqual(cancelled, ["session closed"]);
    assert.deepEqual(aborted, ["session closed"]);
  });

  /**
   * requestsSendRequest の手順 4-4 の await の間の終了: draft-ietf-moq-transport-23
   * §6.6 (Termination): write の await が解決しないままピア起点で close しても、要求の
   * Promise はピア起点の終了の理由 ("session closed by peer") で reject する。
   * write を後から完了させると手順 5 で "session closed" で解放する。
   */
  test(`${api.name}: write の待ちの間にピア起点で close すると "session closed by peer" で reject する`, async () => {
    const { session, writable, cancelled, aborted, releaseWrite, writeStarted, closeFromPeer } =
      createHeldRequestSession();

    const settled = startHeldRequest(api, session, {});
    await writeStarted;
    // ピア起点の close は transport.closed の解決で通知される
    closeFromPeer({ closeCode: 0, reason: "" });

    const rejected = await settled;
    assert.instanceOf(rejected, Error);
    assert.equal(rejected?.message, "session closed by peer");

    // write を完了させると、手順 5 で Session が閉じているためストリームを解放する
    releaseWrite();
    await waitForCondition(
      () => cancelled.length > 0 && aborted.length > 0 && !writable.locked,
      "ストリームの解放",
    );
    assert.deepEqual(cancelled, ["session closed"]);
    assert.deepEqual(aborted, ["session closed"]);
  });

  /**
   * requestsSendRequest の手順 5: draft-ietf-moq-transport-23 §6.6 (Termination):
   * 自分から close した後に write が完了した場合は、requestStreams に登録せず、
   * 受信ループも開始せずに、ストリームを "session closed" で解放して writer の
   * ロックを外す。REGISTER は送信済みのため予約を取り消さない (sessionClose は
   * 登録サイズの総和をリセットしない)。
   */
  test(`${api.name}: close 後に write が完了したら登録せずに "session closed" でストリームを解放する`, async () => {
    const { session, writable, cancelled, aborted, releaseWrite, writeStarted } =
      createHeldRequestSession();
    session.peerMaxAuthTokenCacheSize = HELD_REQUEST_REGISTER_TOKEN_SIZE;

    const settled = startHeldRequest(api, session, {
      authorizationToken: heldRequestRegisterToken(),
      fill: api.supportsFill,
    });
    await writeStarted;
    await session.close();
    const rejected = await settled;
    assert.instanceOf(rejected, Error);
    assert.equal(rejected?.message, "session closed");

    // write を完了させると、Session が終了しているためストリームを解放する
    releaseWrite();
    await waitForCondition(
      () => cancelled.length > 0 && aborted.length > 0 && !writable.locked,
      "ストリームの解放",
    );
    assert.equal(session.requestStreams.size, 0);
    // 受信ループの後始末ではなく、送信の完了時点の状態確認で解放している
    assert.deepEqual(cancelled, ["session closed"]);
    assert.deepEqual(aborted, ["session closed"]);
    assert.equal(api.pendingSize(session), 0);
    // セッションが終了した時点で Alias の予約は破棄される。
    assert.equal(session.peerRegisteredAuthTokenSize, 0n);
  });

  /**
   * requestsSendRequest の手順 5: draft-ietf-moq-transport-23 §6.6 (Termination):
   * ピア起点の close は requestStreams / fillFetchTargets / priorGapTrackingByTrack を
   * clear しないため、write の完了後に送信側がこれらへ登録を残さないことを検証できる。
   * SUBSCRIBE は fill を指定し、fill の関連付け (§3.4) も送信側が削除することを
   * 固定する。SUBSCRIBE / FETCH は、pending が clear された後でも送信側が保持する
   * Track の比較キーで Track 単位の追跡 (§12.1 条件 10。解放時期は実装判断) を
   * 解放することを固定する。PUBLISH / TRACK_STATUS は追跡の解放の対象ではない。
   */
  test(`${api.name}: ピア起点の close 後に write が完了したら登録を残さずに "session closed" でストリームを解放する`, async () => {
    const { session, writable, cancelled, aborted, releaseWrite, writeStarted, closeFromPeer } =
      createHeldRequestSession();
    // 要求の対象 Track の追跡状態を実装の生成関数で作っておく
    const trackKey = fullTrackNameKey(["live"], "video");
    getOrCreatePriorGapTracking(session.priorGapTrackingByTrack, trackKey);

    const settled = startHeldRequest(api, session, { fill: api.supportsFill });
    await writeStarted;
    closeFromPeer({ closeCode: 0, reason: "" });
    const rejected = await settled;
    assert.instanceOf(rejected, Error);
    assert.equal(rejected?.message, "session closed by peer");
    if (api.supportsFill) {
      // ピア起点の close は fill の関連付けを clear しない
      assert.equal(session.fillFetchTargets.size, 1);
    }

    // ピア起点の close は Track 単位の追跡を clear しない
    assert.isTrue(session.priorGapTrackingByTrack.has(trackKey));

    releaseWrite();
    await waitForCondition(
      () => cancelled.length > 0 && aborted.length > 0 && !writable.locked,
      "ストリームの解放",
    );
    assert.equal(session.requestStreams.size, 0);
    assert.equal(session.fillFetchTargets.size, 0);
    // SUBSCRIBE / FETCH は Track の利用者が尽きたため追跡を解放し、PUBLISH /
    // TRACK_STATUS は追跡に触れない
    assert.equal(session.priorGapTrackingByTrack.has(trackKey), !api.clearsPriorGapTracking);
    assert.deepEqual(cancelled, ["session closed"]);
    assert.deepEqual(aborted, ["session closed"]);
    assert.equal(api.pendingSize(session), 0);
  });
}

// ============================================================================
// 購読系 2 API (subscribeNamespace / subscribeTracks) の送信待ちの間と、登録後から
// REQUEST_OK までの間の Session 終了と、送信の各段階の失敗の後始末
// ============================================================================

/**
 * SUBSCRIBE_NAMESPACE / SUBSCRIBE_TRACKS 共用の、送信待ちのテストで購読系 2 API を同じ
 * テスト本体で扱うための記述
 *
 * 送信の手順 (namespacesSendSubscription の手順 1〜5) は 2 API で共通のため、
 * 同じテスト本体を回す。
 */
interface HeldNamespaceSubscriptionApi {
  /** テスト名の接頭辞 (API 名) */
  name: string;
  /**
   * SessionImpl の公開メソッドをそのまま呼び、返った Promise を返す
   *
   * authorizationToken は §9.1.3 の予約を観測するテストだけが指定する (fill は使わない)。
   * HeldRequestApi.request と同じ型にして、startHeldRequest を共用する。
   */
  request: HeldRequestApi["request"];
  /** 送信待ちの登録 (pendingNamespaceSubscription / pendingTracksSubscription) の件数 */
  pendingSize: (session: SessionImpl) => number;
  /** 送信の完了後の購読の登録 (namespaceSubscriptions / tracksSubscriptions) の件数 */
  subscriptionsSize: (session: SessionImpl) => number;
}

/**
 * SUBSCRIBE_NAMESPACE / SUBSCRIBE_TRACKS 共用のテスト本体で回す、購読系 2 API の記述
 *
 * 送信内容は検証に関係しないため、送信前の検証を通る最小の指定にする。
 */
const HELD_NAMESPACE_SUBSCRIPTION_APIS: readonly HeldNamespaceSubscriptionApi[] = [
  {
    name: "subscribeNamespace",
    request: (session, options) =>
      session.subscribeNamespace(["live"], {}, heldRequestTokenOption(options)),
    pendingSize: (session) => session.pendingNamespaceSubscription.size,
    subscriptionsSize: (session) => session.namespaceSubscriptions.size,
  },
  {
    name: "subscribeTracks",
    request: (session, options) =>
      session.subscribeTracks(["live"], {}, heldRequestTokenOption(options)),
    pendingSize: (session) => session.pendingTracksSubscription.size,
    subscriptionsSize: (session) => session.tracksSubscriptions.size,
  },
];

/**
 * SUBSCRIBE_NAMESPACE / SUBSCRIBE_TRACKS 共用の、送信待ちを保留できる transport で購読系
 * API 用の SessionImpl を作る
 *
 * 購読系の送信はピアの MAX_CONTROL_MESSAGE_SIZE を上限に持つ ControlStreamWriter を
 * 自前で作ってフレーミングするため、request 系と違って controlWriter の設定は要らない。
 */
function createHeldNamespaceSubscriptionSession(
  options: Parameters<typeof createHeldBidiStreamTransport>[0] = {},
  callbacks: ConnectCallbacks = {},
): ReturnType<typeof createHeldBidiStreamTransport> & { session: SessionImpl } {
  const held = createHeldBidiStreamTransport(options);
  const session = new SessionImpl(held.transport, callbacks);
  return { ...held, session };
}

for (const api of HELD_NAMESPACE_SUBSCRIPTION_APIS) {
  /**
   * 同期部: draft-ietf-moq-transport-23 §9 / §9.1.8: 本文長がピアの
   * MAX_CONTROL_MESSAGE_SIZE を超えるメッセージは送らない。フレーミングは Promise の
   * 作成より前の同期部で行うため、その失敗ではストリームを開かず、送信待ちの登録もしない。
   * SessionImpl の async メソッドが同期の throw を rejection に変換するため、呼び出しは
   * 同期で throw せずに reject する Promise を返す (try の外で呼ぶため、同期で throw
   * すればテストはその時点で失敗する)。
   */
  test(`${api.name}: フレーミングの失敗ではストリームを開かずに reject する`, async () => {
    const { transport, getCreatedCount } = createCountingBidirectionalStreamTransport();
    const session = new SessionImpl(transport, {});
    // ピアの MAX_CONTROL_MESSAGE_SIZE を本文長より小さくして、フレーミングを失敗させる
    session.peerMaxControlMessageSize = 1;

    const promise = api.request(session, {});
    assert.instanceOf(promise, Promise);
    const rejected = await settleHeldRequest(promise);
    assert.instanceOf(rejected, Error);
    assert.match(rejected?.message ?? "", /exceeds peer maximum 1/);
    // ストリームを開かず、送信待ちの登録も購読の登録も残さない
    assert.equal(getCreatedCount(), 0);
    assert.equal(api.pendingSize(session), 0);
    assert.equal(api.subscriptionsSize(session), 0);
  });

  /**
   * namespacesSendSubscription の手順 1: ストリームの作成が失敗した場合は、Session が
   * 開いたままでも元のエラーで reject し、送信待ちの登録を残さない。作成された
   * ストリームが無いため、解放するものは無い。
   */
  test(`${api.name}: ストリーム作成の失敗で元のエラーで reject し送信待ちの登録を残さない`, async () => {
    const { session, cancelled, aborted } = createHeldNamespaceSubscriptionSession({
      failCreate: true,
    });

    const rejected = await startHeldRequest(api, session, {});
    assert.instanceOf(rejected, Error);
    assert.isTrue((rejected?.message ?? "").includes("ストリームの作成に失敗した"));
    // Session は開いたままで、終了の理由ではなく元のエラーで reject している
    assert.equal(session.state, "connected");
    assert.equal(api.pendingSize(session), 0);
    assert.equal(api.subscriptionsSize(session), 0);
    // transport のストリームは返されていないため、cancel / abort は起きない
    assert.deepEqual(cancelled, []);
    assert.deepEqual(aborted, []);
  });

  /**
   * namespacesSendSubscription の手順 4-4 の await の間の終了:
   * draft-ietf-moq-transport-23 §6.6 (Termination): write の await が解決しないまま
   * 自分から close しても、購読の Promise は Session の終了の理由 ("session closed") で
   * reject して待ち続けない。close が送信待ちの登録を reject して clear する。
   */
  test(`${api.name}: write の待ちの間に close すると "session closed" で reject する`, async () => {
    const { session, readable, writable, cancelled, aborted, releaseWrite, writeStarted } =
      createHeldNamespaceSubscriptionSession();

    const settled = startHeldRequest(api, session, {});
    // write が開始されて保留されるまで待ってから close する
    await writeStarted;
    // 送信待ちの間は送信待ちの登録だけがあり、購読の登録はまだ無い
    assert.equal(api.pendingSize(session), 1);
    assert.equal(api.subscriptionsSize(session), 0);
    await session.close();

    // write は保留されたままだが、Promise は終了の理由で reject している
    const rejected = await settled;
    assert.instanceOf(rejected, Error);
    assert.equal(rejected?.message, "session closed");
    assert.equal(api.pendingSize(session), 0);

    // write を完了させると、手順 5 で Session が閉じているためストリームを解放する
    releaseWrite();
    await waitForCondition(
      () => cancelled.length > 0 && aborted.length > 0 && !readable.locked && !writable.locked,
      "ストリームの解放",
    );
    assert.deepEqual(cancelled, ["session closed"]);
    assert.deepEqual(aborted, ["session closed"]);
  });

  /**
   * namespacesSendSubscription の手順 4-4 の await の間の終了:
   * draft-ietf-moq-transport-23 §6.6 (Termination): write の await が解決しないまま
   * ピア起点で close しても、購読の Promise はピア起点の終了の理由
   * ("session closed by peer") で reject する。
   */
  test(`${api.name}: write の待ちの間にピア起点で close すると "session closed by peer" で reject する`, async () => {
    const {
      session,
      readable,
      writable,
      cancelled,
      aborted,
      releaseWrite,
      writeStarted,
      closeFromPeer,
    } = createHeldNamespaceSubscriptionSession();

    const settled = startHeldRequest(api, session, {});
    await writeStarted;
    // ピア起点の close は transport.closed の解決で通知される
    closeFromPeer({ closeCode: 0, reason: "" });

    const rejected = await settled;
    assert.instanceOf(rejected, Error);
    assert.equal(rejected?.message, "session closed by peer");
    assert.equal(api.pendingSize(session), 0);

    // 後始末: write を完了させると、手順 5 で Session が閉じているためストリームを解放する
    releaseWrite();
    await waitForCondition(
      () => cancelled.length > 0 && aborted.length > 0 && !readable.locked && !writable.locked,
      "ストリームの解放",
    );
    assert.deepEqual(cancelled, ["session closed"]);
    assert.deepEqual(aborted, ["session closed"]);
    // 購読の state を登録せず、受信ループも開始していない
    assert.equal(api.subscriptionsSize(session), 0);
  });

  /**
   * namespacesSendSubscription の手順 2: draft-ietf-moq-transport-23 §6.6 (Termination):
   * ストリーム作成の await が解決しないまま close すると、購読の Promise は
   * "session closed" で reject する。作成が後から完了したストリームは、手順 2 の状態確認で
   * ロックを取らずに "session closed" で readable を cancel (STOP_SENDING 相当) / writable を
   * abort (RESET_STREAM 相当) する。解放の後ではロックの有無を区別できない (手順 3 で
   * reader / writer を取得してから 4-3 の確認で解放しても、解放の後はロックが残らない) ため、
   * readable の cancel を保留し、解放の途中の時点でロックを取っていないことを確かめる。
   */
  test(`${api.name}: ストリーム作成の待ちの間に close すると "session closed" で reject し作成後のストリームを解放する`, async () => {
    const {
      session,
      readable,
      writable,
      cancelled,
      aborted,
      releaseCreate,
      releaseCancel,
      cancelStarted,
    } = createHeldNamespaceSubscriptionSession({ holdCreate: true, holdCancel: true });

    const settled = startHeldRequest(api, session, {});
    // ストリーム作成が保留されている間に close する
    await session.close();
    const rejected = await settled;
    assert.instanceOf(rejected, Error);
    assert.equal(rejected?.message, "session closed");

    // ストリーム作成を完了させると、Session が終了しているためストリームを解放する。
    // 解放の readable の cancel が保留された時点で、reader / writer のロックを取っていない
    releaseCreate();
    await cancelStarted;
    assert.isFalse(readable.locked, "解放の前に reader のロックを取っている");
    assert.isFalse(writable.locked, "解放の前に writer のロックを取っている");

    // cancel を解放して、writable の abort まで進める
    releaseCancel();
    await waitForCondition(() => cancelled.length > 0 && aborted.length > 0, "ストリームの解放");
    assert.deepEqual(cancelled, ["session closed"]);
    assert.deepEqual(aborted, ["session closed"]);
    // 送信待ちの登録も購読の登録も残らない
    assert.equal(api.pendingSize(session), 0);
    assert.equal(api.subscriptionsSize(session), 0);
  });

  /**
   * namespacesSendSubscription の手順 2: 内部状態を直接代入して状態だけを "closed" にし、
   * ストリーム作成の完了後に状態を確認して Promise を "session closed" で reject し、
   * 送信待ちの登録を削除することを固定する。状態だけを閉じる本番の経路は無く、
   * セッション終了時は sessionClose と sessionFinishTermination が送信待ちを
   * 先に reject する。この確認は、先に reject された後に await が解けた送信側が
   * 登録を残さずストリームを解放するための防御である。手順 2 の状態確認で
   * 解放したことを区別するため、readable の cancel を保留した時点でロックを
   * 取っていないことを確かめる (前のテストと同じ理由)。
   */
  test(`${api.name}: ストリーム作成の待ちの間に状態だけが閉じても "session closed" で reject し送信待ちの登録を残さない`, async () => {
    const {
      session,
      readable,
      writable,
      cancelled,
      aborted,
      releaseCreate,
      releaseCancel,
      cancelStarted,
    } = createHeldNamespaceSubscriptionSession({ holdCreate: true, holdCancel: true });

    const settled = startHeldRequest(api, session, {});
    // ストリーム作成が保留されている間に、状態だけを閉じる
    (session as unknown as { sessionState: string }).sessionState = "closed";
    // 状態の変更だけでは送信待ちの登録は残っている (この時点で reject する主体はいない)
    assert.equal(api.pendingSize(session), 1);

    releaseCreate();
    const rejected = await settled;
    assert.instanceOf(rejected, Error);
    assert.equal(rejected?.message, "session closed");
    // 送信待ちの登録は detached な送信が削除する
    assert.equal(api.pendingSize(session), 0);

    // ストリームは手順 2 の状態確認でロックを取らずに "session closed" で解放する。
    // 解放の readable の cancel が保留された時点で、reader / writer のロックを取っていない
    await cancelStarted;
    assert.isFalse(readable.locked, "解放の前に reader のロックを取っている");
    assert.isFalse(writable.locked, "解放の前に writer のロックを取っている");

    // cancel を解放して、writable の abort まで進める
    releaseCancel();
    await waitForCondition(() => cancelled.length > 0 && aborted.length > 0, "ストリームの解放");
    assert.deepEqual(cancelled, ["session closed"]);
    assert.deepEqual(aborted, ["session closed"]);
  });

  /**
   * namespacesSendSubscription の手順 3 (reader の取得後の失敗): getWriter() が throw
   * した場合 (writable が他でロック済み) は、元のエラーで reject し、取得済みの reader を
   * "namespace request send failed" で cancel して releaseLock する。writer は取得して
   * いないため abort しない (「publishNamespace: writer 取得失敗時に reader を解放して
   * reject する」と同じ形)。
   */
  test(`${api.name}: writer 取得失敗時に reader を解放して元のエラーで reject する`, async () => {
    const { session, readable, writable, cancelled, aborted } =
      createHeldNamespaceSubscriptionSession();
    // writable を先にロックして getWriter を失敗させる
    const lockedWriter = writable.getWriter();

    const rejected = await startHeldRequest(api, session, {});
    // ロック済みの writable に対する getWriter の元のエラーで reject する
    assert.instanceOf(rejected, Error);
    assert.match(rejected?.message ?? "", /lock/i);

    // 解放は reject の後に続くため、完了を待ってから検証する
    await waitForCondition(() => cancelled.length > 0 && !readable.locked, "reader の解放");
    // 取得済みの reader を cancel して releaseLock する (ロックの解放は待ちの条件で
    // 確かめている)
    assert.deepEqual(cancelled, ["namespace request send failed"]);
    // writer は取得していないため abort しない (writable のロックはテストが持つ)
    assert.deepEqual(aborted, []);
    assert.equal(api.pendingSize(session), 0);
    assert.equal(api.subscriptionsSize(session), 0);
    lockedWriter.releaseLock();
  });

  /**
   * namespacesSendSubscription の手順 3 (reader の取得前の失敗): getReader() が throw
   * した場合 (readable が他でロック済み) は、元のエラーで reject し、作成済みのストリームを
   * ロックを取らずに "namespace request send failed" で解放する。readable はテストが
   * ロックを持つため cancel は失敗し、無視される (「publishNamespace: getReader 失敗時に
   * raw ストリームを解放する」と同じ形)。
   */
  test(`${api.name}: getReader 失敗時に元のエラーで reject し raw ストリームを解放する`, async () => {
    const { session, readable, cancelled, aborted } = createHeldNamespaceSubscriptionSession();
    // readable を事前にロックして getReader を失敗させる
    const lockedReader = readable.getReader();

    const rejected = await startHeldRequest(api, session, {});
    assert.instanceOf(rejected, Error);
    assert.match(rejected?.message ?? "", /lock/i);

    // 解放は reject の後に続くため、完了を待ってから検証する
    await waitForCondition(() => aborted.length > 0, "writable の abort");
    // 取得済みでない raw ストリームの writable を abort する
    assert.deepEqual(aborted, ["namespace request send failed"]);
    // テストが readable のロックを持つため cancel は失敗する
    assert.deepEqual(cancelled, []);
    assert.equal(api.pendingSize(session), 0);
    assert.equal(api.subscriptionsSize(session), 0);
    lockedReader.releaseLock();
  });

  /**
   * namespacesSendSubscription の手順 4-1: draft-ietf-moq-transport-23 §9.1.3 / §8.9:
   * 認可トークンの予約がローカルに失敗した場合 (登録サイズの総和がピアの
   * MAX_AUTH_TOKEN_CACHE_SIZE を超える) は、元のエラーで reject する。予約は
   * ストリームの作成の後に行うため、作成済みのストリームを
   * "namespace request send failed" で解放する。予約より後に置いた debug の send
   * イベントは起こさず、write もしない。
   */
  test(`${api.name}: 認可トークンの予約の失敗で送信せずに元のエラーで reject し "namespace request send failed" でストリームを解放する`, async () => {
    const debugMessages: DebugMessage[] = [];
    const { session, readable, writable, cancelled, aborted, isWriteStarted } =
      createHeldNamespaceSubscriptionSession(
        {},
        {
          debug: (message) => {
            debugMessages.push(message);
          },
        },
      );
    // ピアが MAX_AUTH_TOKEN_CACHE_SIZE を広告していない (既定 0) ため、REGISTER は
    // 1 件目から上限を超える
    session.peerMaxAuthTokenCacheSize = 0n;

    const rejected = await startHeldRequest(api, session, {
      authorizationToken: heldRequestRegisterToken(),
    });
    assert.instanceOf(rejected, Error);
    assert.match(rejected?.message ?? "", /exceeds peer MAX_AUTH_TOKEN_CACHE_SIZE 0/);

    await waitForCondition(
      () => cancelled.length > 0 && aborted.length > 0 && !readable.locked && !writable.locked,
      "ストリームの解放",
    );
    // 予約の失敗では debug コールバックを呼ばず (この経路で debug コールバックを呼ぶ
    // のは送信の send イベントだけのため、記録は空になる)、write もしない
    assert.deepEqual(debugMessages, []);
    assert.isFalse(isWriteStarted());
    // 作成済みのストリームは RESET 相当で解放し、ロックを残さない (ロックの解放は
    // 待ちの条件で確かめている)
    assert.deepEqual(cancelled, ["namespace request send failed"]);
    assert.deepEqual(aborted, ["namespace request send failed"]);
    // 登録も予約も残らない
    assert.equal(api.pendingSize(session), 0);
    assert.equal(api.subscriptionsSize(session), 0);
    assert.equal(session.peerRegisteredAuthTokenSize, 0n);
  });

  /**
   * namespacesSendSubscription の手順 4-2: debug コールバックが throw した場合は、元の
   * エラーで reject し、作成済みのストリームを "namespace request send failed" で解放する
   * (RESET 相当の cancel / abort)。reject は解放より先に届くため、解放の完了を待って
   * から検証する。
   */
  test(`${api.name}: debug コールバックの throw で元のエラーで reject し "namespace request send failed" でストリームを解放する`, async () => {
    const { session, readable, writable, cancelled, aborted } =
      createHeldNamespaceSubscriptionSession(
        {},
        {
          debug: () => {
            throw new Error("debug コールバックからの例外");
          },
        },
      );

    const rejected = await startHeldRequest(api, session, {});
    assert.instanceOf(rejected, Error);
    assert.isTrue((rejected?.message ?? "").includes("debug コールバックからの例外"));

    await waitForCondition(
      () => cancelled.length > 0 && aborted.length > 0 && !readable.locked && !writable.locked,
      "ストリームの解放",
    );
    // RESET 相当 (cancel / abort) で解放し、reader / writer のロックは残らない (ロックの
    // 解放は待ちの条件で確かめている)
    assert.deepEqual(cancelled, ["namespace request send failed"]);
    assert.deepEqual(aborted, ["namespace request send failed"]);
    assert.equal(api.pendingSize(session), 0);
    assert.equal(api.subscriptionsSize(session), 0);
  });

  /**
   * namespacesSendSubscription の手順 3 の順序: writer の取得の失敗では、送信待ちの登録の
   * 削除と元のエラーでの reject を、取得済みの reader の解放 (await を伴う) より先に行う。
   * 解放の await (readable の cancel) を保留している間に close() しても、呼び出し元は
   * close() の汎用の終了の理由 ("session closed") ではなく元のエラー (ロック由来の
   * getWriter のエラー) で settle しており、未処理の rejection も残らない。
   */
  test(`${api.name}: writer 取得失敗後の解放の保留中に close しても元のエラーで settle する`, async () => {
    await withUnhandledRejectionWatch(async (unhandled) => {
      const { session, readable, writable, releaseCancel, cancelStarted } =
        createHeldNamespaceSubscriptionSession({ holdCancel: true });
      // writable を先にロックして getWriter を失敗させる
      const lockedWriter = writable.getWriter();

      let result: Error | null | undefined;
      void startHeldRequest(api, session, {}).then((settledResult) => {
        result = settledResult;
      });
      // 送信側の後始末 (取得済みの reader の cancel) が保留されるまで待つ
      await cancelStarted;

      // 解放の保留中に close する
      await session.close();
      await waitForMacrotask();
      // 解放はまだ終わっていないが、呼び出し元は元のエラーで settle している
      assert.isTrue(readable.locked, "解放が保留されていない");
      assert.instanceOf(result, Error);
      assert.match(result?.message ?? "", /lock/i);
      assert.equal(api.pendingSize(session), 0);

      // 後始末: cancel を解放して、reader の解放の完了を待つ
      releaseCancel();
      await waitForCondition(() => !readable.locked, "reader のロックの解放");
      lockedWriter.releaseLock();
      await waitForUnhandledRejectionDetection();
      assert.equal(unhandled.length, 0);
    });
  });

  /**
   * namespacesSendSubscription の手順 4-3: debug コールバックが同期的に Session を閉じた
   * 場合は、閉じた Session へ write せず、購読の Promise を "session closed" で reject
   * する。まだ送っていないため REGISTER の予約を取り消し (sessionClose は登録サイズの
   * 総和をリセットしないため、取り消しは送信側が行う)、ストリームは "session closed" で
   * 解放する。
   */
  test(`${api.name}: debug コールバックの同期 close で write せずに "session closed" で reject し予約を取り消す`, async () => {
    let target: SessionImpl | undefined;
    const { session, readable, writable, cancelled, aborted, isWriteStarted } =
      createHeldNamespaceSubscriptionSession(
        {},
        {
          debug: () => {
            void target?.close();
          },
        },
      );
    target = session;
    session.peerMaxAuthTokenCacheSize = HELD_REQUEST_REGISTER_TOKEN_SIZE;

    const rejected = await startHeldRequest(api, session, {
      authorizationToken: heldRequestRegisterToken(),
    });
    assert.instanceOf(rejected, Error);
    assert.equal(rejected?.message, "session closed");

    await waitForCondition(
      () => cancelled.length > 0 && aborted.length > 0 && !readable.locked && !writable.locked,
      "ストリームの解放",
    );
    // 閉じた Session へ write しておらず、予約も取り消している
    assert.isFalse(isWriteStarted());
    assert.equal(session.peerRegisteredAuthTokenSize, 0n);
    assert.deepEqual(cancelled, ["session closed"]);
    assert.deepEqual(aborted, ["session closed"]);
    assert.equal(api.pendingSize(session), 0);
    assert.equal(api.subscriptionsSize(session), 0);
  });

  /**
   * namespacesSendSubscription の手順 4-3 (状態だけが閉じる状態の防御): debug コールバックの
   * 中で内部状態を直接 "closed" にし、閉じた Session へ write せず、購読の Promise を
   * "session closed" で reject し、ストリームを "session closed" で解放することを固定する。
   * 状態だけを閉じる本番の経路は無く、受信ループが先に終了を検出する経路への防御である。
   */
  test(`${api.name}: debug コールバックの中で状態だけが閉じても write せずに "session closed" で reject する`, async () => {
    let target: SessionImpl | undefined;
    const { session, readable, writable, cancelled, aborted, isWriteStarted } =
      createHeldNamespaceSubscriptionSession(
        {},
        {
          debug: () => {
            if (target !== undefined) {
              (target as unknown as { sessionState: string }).sessionState = "closed";
            }
          },
        },
      );
    target = session;

    // 送信側が settle させない場合でもテストが止まらないよう、結果は then で受け取る
    let result: Error | null | undefined;
    void startHeldRequest(api, session, {}).then((settledResult) => {
      result = settledResult;
    });
    await waitForCondition(
      () => cancelled.length > 0 && aborted.length > 0 && !readable.locked && !writable.locked,
      "ストリームの解放",
    );
    // reject は解放より先に行うため、解放の完了時点で settle している
    assert.instanceOf(result, Error);
    assert.equal(result?.message, "session closed");
    // 閉じた Session へ write しない
    assert.isFalse(isWriteStarted());
    // ストリームは "session closed" で解放する (ロックの解放は待ちの条件で確かめている)
    assert.deepEqual(cancelled, ["session closed"]);
    assert.deepEqual(aborted, ["session closed"]);
    assert.equal(api.pendingSize(session), 0);
    assert.equal(api.subscriptionsSize(session), 0);
  });

  /**
   * namespacesSendSubscription の手順 4-4: draft-ietf-moq-transport-23 §9.1.3:
   * 予約は送信直前に行い、write が失敗した場合は取り消す。REGISTER の予約が write の
   * 前に成立していることを観測してから write を失敗させ、元のエラーで reject し、
   * 送信待ちの登録と予約が残らないことを検証する。
   */
  test(`${api.name}: write 失敗時に元のエラーで reject し REGISTER の予約を取り消す`, async () => {
    const { session, readable, writable, cancelled, releaseWrite, writeStarted } =
      createHeldNamespaceSubscriptionSession({ failWrite: true });
    // 1 件がちょうど収まる上限
    session.peerMaxAuthTokenCacheSize = HELD_REQUEST_REGISTER_TOKEN_SIZE;

    const settled = startHeldRequest(api, session, {
      authorizationToken: heldRequestRegisterToken(),
    });
    await writeStarted;
    // write の前に予約されており、送信待ちの登録もある
    assert.equal(session.peerRegisteredAuthTokenSize, HELD_REQUEST_REGISTER_TOKEN_SIZE);
    assert.equal(api.pendingSize(session), 1);

    // write を失敗させると、元のエラーで reject する
    releaseWrite();
    const rejected = await settled;
    assert.instanceOf(rejected, Error);
    assert.isTrue((rejected?.message ?? "").includes("write に失敗した"));
    // settle を受け取った時点で、送信待ちの登録と予約は取り消されている
    assert.equal(api.pendingSize(session), 0);
    assert.equal(session.peerRegisteredAuthTokenSize, 0n);

    // 後始末: ストリームの解放を待つ
    await waitForCondition(
      () => cancelled.length > 0 && !readable.locked && !writable.locked,
      "ストリームの解放",
    );
    assert.deepEqual(cancelled, ["namespace request send failed"]);
    assert.equal(api.subscriptionsSize(session), 0);
  });

  /**
   * namespacesSendSubscription の手順 4-4 の順序: write の失敗では、送信待ちの登録の削除と
   * 元のエラーでの reject を、ストリームの解放 (await を伴う) より先に行う。解放の await
   * (readable の cancel) を保留している間に close() しても、呼び出し元は close() の汎用の
   * 終了の理由 ("session closed") ではなく元のエラーで settle しており、未処理の
   * rejection も残らない (request 系の「write 失敗後の解放の保留中に close しても元の
   * エラーで settle する」と同じ形)。
   */
  test(`${api.name}: write 失敗後の解放の保留中に close しても元のエラーで settle する`, async () => {
    await withUnhandledRejectionWatch(async (unhandled) => {
      const { session, writable, releaseWrite, releaseCancel, writeStarted, cancelStarted } =
        createHeldNamespaceSubscriptionSession({ failWrite: true, holdCancel: true });

      let result: Error | null | undefined;
      void startHeldRequest(api, session, {}).then((settledResult) => {
        result = settledResult;
      });
      await writeStarted;
      // write を失敗させ、送信側の後始末 (readable の cancel) が保留されるまで待つ
      releaseWrite();
      await cancelStarted;

      // 解放の保留中に close する
      await session.close();
      await waitForMacrotask();
      // 解放はまだ終わっていないが、呼び出し元は元のエラーで settle している
      assert.isTrue(writable.locked, "解放が保留されていない");
      assert.instanceOf(result, Error);
      assert.isTrue((result?.message ?? "").includes("write に失敗した"));
      assert.equal(api.pendingSize(session), 0);

      // 後始末: cancel を解放して、ストリームの解放の完了を待つ
      releaseCancel();
      await waitForCondition(() => !writable.locked, "writer のロックの解放");
      await waitForUnhandledRejectionDetection();
      assert.equal(unhandled.length, 0);
    });
  });

  /**
   * namespacesSendSubscription の手順 5: draft-ietf-moq-transport-23 §6.6 (Termination):
   * 自分から close した後に write が完了した場合は、購読の state を登録せず、受信
   * ループも開始せずに、ストリームを "session closed" で解放して reader / writer の
   * ロックを外す。受信ループを開始していないため、cancel / abort は送信側の 1 回だけになる。
   * REGISTER は送信済みのため予約を取り消さない (sessionClose は登録サイズの総和を
   * リセットしない)。
   */
  test(`${api.name}: close 後に write が完了したら登録せずに "session closed" でストリームを解放する`, async () => {
    const { session, readable, writable, cancelled, aborted, releaseWrite, writeStarted } =
      createHeldNamespaceSubscriptionSession();
    session.peerMaxAuthTokenCacheSize = HELD_REQUEST_REGISTER_TOKEN_SIZE;

    const settled = startHeldRequest(api, session, {
      authorizationToken: heldRequestRegisterToken(),
    });
    await writeStarted;
    await session.close();
    const rejected = await settled;
    assert.instanceOf(rejected, Error);
    assert.equal(rejected?.message, "session closed");

    // write を完了させると、Session が終了しているためストリームを解放する
    releaseWrite();
    await waitForCondition(
      () => cancelled.length > 0 && aborted.length > 0 && !readable.locked && !writable.locked,
      "ストリームの解放",
    );
    // sessionClose が片付けた後の Map に登録しない
    assert.equal(api.subscriptionsSize(session), 0);
    // 受信ループの後始末ではなく、送信の完了時点の状態確認で解放している (ロックの
    // 解放は待ちの条件で確かめている)
    assert.deepEqual(cancelled, ["session closed"]);
    assert.deepEqual(aborted, ["session closed"]);
    assert.equal(api.pendingSize(session), 0);
    // セッションが終了した時点で Alias の予約は破棄される。
    assert.equal(session.peerRegisteredAuthTokenSize, 0n);
  });

  /**
   * namespacesSendSubscription の手順 5 (状態だけが閉じる状態の防御): write の await の間に
   * 内部状態を直接 "closed" にし、write の完了後に状態を確認して購読の Promise を
   * "session closed" で reject し、購読の state を登録せずにストリームを "session closed" で
   * 解放することを固定する。状態だけを閉じる本番の経路は無く、受信ループが先に終了を
   * 検出する経路への防御である。
   */
  test(`${api.name}: write の待ちの間に状態だけが閉じても "session closed" で reject し登録を残さない`, async () => {
    const { session, readable, writable, cancelled, aborted, releaseWrite, writeStarted } =
      createHeldNamespaceSubscriptionSession();

    // 送信側が settle させない場合でもテストが止まらないよう、結果は then で受け取る
    let result: Error | null | undefined;
    void startHeldRequest(api, session, {}).then((settledResult) => {
      result = settledResult;
    });
    await writeStarted;
    // write が保留されている間に、状態だけを閉じる
    (session as unknown as { sessionState: string }).sessionState = "closed";
    // 状態の変更だけでは送信待ちの登録は残っている (この時点で reject する主体はいない)
    assert.equal(api.pendingSize(session), 1);

    // write を完了させると、手順 5 の状態確認で reject してストリームを解放する
    releaseWrite();
    await waitForCondition(
      () => cancelled.length > 0 && aborted.length > 0 && !readable.locked && !writable.locked,
      "ストリームの解放",
    );
    // reject は解放より先に行うため、解放の完了時点で settle している
    assert.instanceOf(result, Error);
    assert.equal(result?.message, "session closed");
    // 送信待ちの登録も購読の登録も残らない
    assert.equal(api.pendingSize(session), 0);
    assert.equal(api.subscriptionsSize(session), 0);
    // ストリームは "session closed" で解放する (ロックの解放は待ちの条件で確かめている)
    assert.deepEqual(cancelled, ["session closed"]);
    assert.deepEqual(aborted, ["session closed"]);
  });

  /**
   * namespacesSendSubscription の手順 4-4 (close の後の write の失敗): close の後に
   * write が失敗しても、未処理の rejection が発生しない。close が送信待ちの登録を先に
   * reject するため、購読の Promise は close の時点で 1 回だけ settle し、write の失敗に
   * よる後からの reject は no-op になる。Session の終了と write の失敗が重なった場合は
   * 4-4 の catch が後始末し (手順 5 の状態確認には進まない)、
   * "namespace request send failed" で解放して REGISTER の予約を取り消す。write の失敗で
   * errored になった writable では sink の abort が呼ばれないため、aborted は検証しない。
   */
  test(`${api.name}: close 後に write が失敗しても unhandled rejection が発生しない`, async () => {
    await withUnhandledRejectionWatch(async (unhandled) => {
      const { session, readable, writable, cancelled, releaseWrite, writeStarted } =
        createHeldNamespaceSubscriptionSession({ failWrite: true });
      session.peerMaxAuthTokenCacheSize = HELD_REQUEST_REGISTER_TOKEN_SIZE;

      const settled = startHeldRequest(api, session, {
        authorizationToken: heldRequestRegisterToken(),
      });
      await writeStarted;
      await session.close();
      // close の後に write を失敗させる
      releaseWrite();

      // Promise は close の時点の理由で settle している
      const rejected = await settled;
      assert.instanceOf(rejected, Error);
      assert.equal(rejected?.message, "session closed");

      await waitForCondition(
        () => cancelled.length > 0 && !readable.locked && !writable.locked,
        "ストリームの解放",
      );
      // Session の終了と write の失敗が重なった場合は、write の失敗 (手順 4-4 の catch) と
      // して扱い、"namespace request send failed" で解放して送信に至らなかった予約を
      // 取り消す
      assert.deepEqual(cancelled, ["namespace request send failed"]);
      assert.equal(session.peerRegisteredAuthTokenSize, 0n);
      await waitForUnhandledRejectionDetection();
      assert.equal(unhandled.length, 0);
    });
  });

  /**
   * 登録後から REQUEST_OK までの窓: draft-ietf-moq-transport-23 §6.6 (Termination):
   * 購読の state を登録して受信ループを開始した後、REQUEST_OK を受ける前に自分から
   * close すると、購読の Promise は終了の理由 ("session closed") で reject する。受信
   * ループの読み取りの終了 ("stream closed before receiving response") より先に、
   * sessionRejectPendingRequests が購読の state の reject を呼ぶ (「publishNamespace:
   * Session の close で未確立の待ちが reject する」と同じ形)。
   */
  test(`${api.name}: 登録後で REQUEST_OK を受ける前の close で "session closed" で reject する`, async () => {
    const { transport } = createPendingNamespaceTransport();
    const session = new SessionImpl(transport, {});

    const settled = startHeldRequest(api, session, {});
    // 登録済みの未確立購読の reject 経路を固定するため、登録を待ってから終了させる
    await waitForCondition(() => api.subscriptionsSize(session) > 0, "購読の state の登録");
    // 送信待ちの登録から購読の登録へ移っており、送信待ちの登録は残っていない
    assert.equal(api.pendingSize(session), 0);

    await session.close();

    const rejected = await settled;
    assert.instanceOf(rejected, Error);
    assert.equal(rejected?.message, "session closed");
  });

  /**
   * 登録後から REQUEST_OK までの窓: draft-ietf-moq-transport-23 §6.6 (Termination):
   * ピア起点の close でも、未確立の購読の Promise を終了の理由 ("session closed by peer")
   * で reject する。transport.closed の処理が先に購読の state を "closed" にするため、
   * 確立前かどうかは state ではなく購読の state の reject の有無で判定する
   * (「publishNamespace: ピア起点の close で未確立の待ちが reject する」と同じ形)。
   */
  test(`${api.name}: 登録後で REQUEST_OK を受ける前のピア起点の close で "session closed by peer" で reject する`, async () => {
    const { transport, closeFromPeer } = createPendingNamespaceTransport();
    const session = new SessionImpl(transport, {});

    const settled = startHeldRequest(api, session, {});
    await waitForCondition(() => api.subscriptionsSize(session) > 0, "購読の state の登録");

    // ピア起点の close は transport.closed の解決で通知される
    closeFromPeer({ closeCode: 0, reason: "" });

    const rejected = await settled;
    assert.instanceOf(rejected, Error);
    assert.equal(rejected?.message, "session closed by peer");
  });
}

/**
 * draft-ietf-moq-transport-23 §6.4.2.1 (Request ID):
 * 実 SessionImpl で validateIncomingRequestId 消費後に未対応リクエストを処理すると、
 * 同一 receivedRequestIds の共有により重複検出して INVALID_REQUEST_ID で
 * 閉じることを検証する (validate 委譲と未対応経路の同一 Set 共有の配線ガード。
 * 受信 PUBLISH ハンドラ自体の呼出しは含まない)。
 */
test("SessionImpl の validateIncomingRequestId 消費後に未対応リクエストで重複検出して閉じる", async () => {
  // 生産委譲 (SessionImpl.validateIncomingRequestId) で Request ID を消費する
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    close: () => {},
  } as unknown as WebTransport;
  const notified: Error[] = [];
  const session = new SessionImpl(transport, {
    error: (error) => {
      notified.push(error);
    },
  });

  assert.isNull(session.validateIncomingRequestId(1n));

  // 同一インスタンスに未対応 SUBSCRIBE (Request ID 1) を処理させる
  const stream = {
    readable: new ReadableStream<Uint8Array>({}),
    writable: new WritableStream<Uint8Array>(),
  } as unknown as WebTransportBidirectionalStream;
  const result = await incomingHandleFirstBidiMessage(asSessionInternal(session), stream, {
    type: MessageType.SUBSCRIBE,
    payload: new Uint8Array([0x01]),
  });

  // 重複検出で INVALID_REQUEST_ID によりセッションが閉じる
  assert.isTrue(result);
  assert.equal(session.state, "closed");
  assert.equal(notified.length, 1);
  assert.instanceOf(notified[0], SessionError);
  assert.equal((notified[0] as SessionError).code, SessionErrorCode.INVALID_REQUEST_ID);
});

// ============================================================================
// SETUP の上限広告と localMaxFilterRanges
// ============================================================================

/**
 * SessionImpl の localMaxFilterRanges の既定値は 0 (未広告 = Range Filter
 * 受信拒否) であることを検証する (draft-ietf-moq-transport-23 §9.1.6)。
 */
test("SessionImpl: localMaxFilterRanges の既定値は 0", () => {
  const session = createSessionImpl();
  assert.equal(session.localMaxFilterRanges, 0);
});

/**
 * SessionImpl の localMaxRequestUpdates の既定値は 0 (未広告 = 無制限) である
 * ことを検証する (draft-ietf-moq-transport-23 §9.1.7)。
 * §9.1.6 の MAX_FILTER_RANGES の 0 が「受信拒否」なのとは意味が逆である。
 */
test("SessionImpl: localMaxRequestUpdates の既定値は 0", () => {
  const session = createSessionImpl();
  assert.equal(session.localMaxRequestUpdates, 0);
});

/**
 * SessionImpl の dataStreamMaxBufferBytes の既定値は 32 MiB であることを検証する
 * (draft-ietf-moq-transport-23 §12.5 EXCESSIVE_LOAD 0x9)。
 * 媒体フレームは通常 1 MiB 未満であり、16 MiB の Object を受ける余裕を持たせた値。
 */
test("SessionImpl: dataStreamMaxBufferBytes の既定値は 32 MiB", () => {
  const session = createSessionImpl();
  assert.equal(session.dataStreamMaxBufferBytes, 32 << 20);
});

/**
 * SessionImpl の dataStreamMaxTotalBufferBytes の既定値は 64 MiB であることを検証する
 * (draft-ietf-moq-transport-23 §12.5 EXCESSIVE_LOAD 0x9)。
 * ストリーム単位の既定 32 MiB を 2 本ぶん同時に受けられる値である。
 * 受信データストリームが 1 本も無い初期状態では合計は 0 である。
 */
test("SessionImpl: dataStreamMaxTotalBufferBytes の既定値は 64 MiB", () => {
  const session = createSessionImpl();
  assert.equal(session.dataStreamMaxTotalBufferBytes, 64 << 20);
  assert.equal(session.dataStreamBufferedBytesTotal, 0);
});

/**
 * initialize() が MAX_AUTH_TOKEN_CACHE_SIZE / MAX_REQUEST_UPDATES /
 * MAX_FILTER_RANGES を SETUP で広告し、自 endpoint の MAX_FILTER_RANGES を
 * localMaxFilterRanges に保持することを検証する
 * (draft-ietf-moq-transport-23 §9.1.3 / §9.1.6 / §9.1.7)。
 */
test("initialize: SETUP で上限を広告し localMaxFilterRanges と受信バッファ上限を保持する", async () => {
  const sentChunks: Uint8Array[] = [];
  const clientWritable = new WritableStream<Uint8Array>({
    write(chunk) {
      sentChunks.push(chunk);
    },
  });
  // サーバー制御ストリーム: フレーミング済み SETUP 1 通だけを流す
  // (先頭の Type 0x2F00 がストリーム種別を兼ねる)
  const serverSetup = encodeSetupPayload(createSetup({ moqtImplementation: false }));
  const serverControlWriter = new ControlStreamWriter();
  const serverControlStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(serverControlWriter.encode(MessageType.SETUP, serverSetup));
    },
  });
  const incomingUnidirectionalStreams = new ReadableStream<ReadableStream<Uint8Array>>({
    start(controller) {
      controller.enqueue(serverControlStream);
    },
  });
  const incomingBidirectionalStreams = new ReadableStream<WebTransportBidirectionalStream>({
    start() {},
  });
  const datagramsReadable = new ReadableStream<Uint8Array>({ start() {} });
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    createUnidirectionalStream: async () => clientWritable,
    incomingUnidirectionalStreams,
    incomingBidirectionalStreams,
    datagrams: {
      readable: datagramsReadable,
      writable: new WritableStream<Uint8Array>(),
    },
  } as unknown as WebTransport;

  const session = new SessionImpl(transport, {});
  // 未広告の既定値は 0 (無制限)。§9.1.6 の MAX_FILTER_RANGES の 0 = 受信拒否とは
  // 意味が逆であるため、受信側のガードでも 0 を拒否として扱わない
  assert.equal(session.localMaxRequestUpdates, 0);
  await session.initialize({
    maxAuthTokenCacheSize: 1024,
    maxRequestUpdates: 8,
    maxFilterRanges: 4,
    // draft-ietf-moq-transport-23 §12.5: 受信データストリームのバッファ上限
    dataStreamMaxBufferBytes: 1024,
    dataStreamMaxTotalBufferBytes: 2048,
  });

  // 自 endpoint の上限を保持する
  assert.equal(session.localMaxFilterRanges, 4);
  assert.equal(session.localMaxRequestUpdates, 8);
  // initialize のオプションが受信バッファ上限として session に反映される
  assert.equal(session.dataStreamMaxBufferBytes, 1024);
  assert.equal(session.dataStreamMaxTotalBufferBytes, 2048);

  // 送信した SETUP から広告値を取得する (先頭 varint を含む全体を読ませる)
  const sent = concatUint8Arrays(sentChunks);
  const messages = new ControlStreamReader().feed(sent);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, MessageType.SETUP);
  const setup = decodeSetupPayload(messages[0].payload);
  assert.equal(getSetupMaxAuthTokenCacheSize(setup), 1024n);
  assert.equal(getSetupMaxRequestUpdates(setup), 8);
  assert.equal(getSetupMaxFilterRanges(setup), 4);
});

/**
 * draft-ietf-moq-msf-02 §11.5.3: track に紐づくトークンは、そのトラックに関係する
 * AUTHORIZATION TOKEN パラメータを受け付けるすべての制御メッセージ (SUBSCRIBE / FETCH など)
 * へ MUST 付与する。SETUP に載せたかどうかは無関係であり、高レベル API とアプリが
 * 同じトークンを再利用できるよう、initialize() は送ったトークンをセッションに保持する。
 */
/**
 * draft-ietf-moq-transport-23 §8.9 / §9.1.3 / §9.1.4:
 * ピアの SETUP を受信して MAX_AUTH_TOKEN_CACHE_SIZE が判明した時点で、自 SETUP の
 * REGISTER が登録されたかを確定する。上限に収まれば登録成功、収まらなければ
 * 登録失敗 (以降は USE_VALUE へ purge する) として保持する。
 */
test("initialize: ピアの MAX_AUTH_TOKEN_CACHE_SIZE から SETUP の登録成否を確定する", async () => {
  const setupToken: AuthorizationToken = {
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: 7n,
    tokenType: 1n,
    tokenValue: new Uint8Array([0x01, 0x02]),
  };

  const createSession = async (peerMaxAuthTokenCacheSize: bigint) => {
    const serverSetup = encodeSetupPayload(
      createSetup({
        maxAuthTokenCacheSize: Number(peerMaxAuthTokenCacheSize),
        moqtImplementation: false,
      }),
    );
    const serverControlWriter = new ControlStreamWriter();
    const transport = {
      closed: new Promise<WebTransportCloseInfo>(() => {}),
      createUnidirectionalStream: async () => new WritableStream<Uint8Array>(),
      incomingUnidirectionalStreams: new ReadableStream<ReadableStream<Uint8Array>>({
        start(controller) {
          controller.enqueue(
            new ReadableStream<Uint8Array>({
              start(c) {
                // 先頭の Type 0x2F00 がストリーム種別を兼ねる
                c.enqueue(serverControlWriter.encode(MessageType.SETUP, serverSetup));
              },
            }),
          );
        },
      }),
      incomingBidirectionalStreams: new ReadableStream<WebTransportBidirectionalStream>({
        start() {},
      }),
      datagrams: {
        readable: new ReadableStream<Uint8Array>({ start() {} }),
        writable: new WritableStream<Uint8Array>(),
      },
    } as unknown as WebTransport;

    const session = new SessionImpl(transport, {});
    await session.initialize({ maxAuthTokenCacheSize: 1024, authorizationToken: setupToken });
    return session;
  };

  // 16 + 2 = 18 バイト。上限 18 は登録成功
  const registered = await createSession(18n);
  assert.equal(registered.peerMaxAuthTokenCacheSize, 18n);
  assert.deepEqual(registered.setupTokenRegistration, { tokenAlias: 7n, registered: true });
  // §9.1.3: 登録に成功した SETUP の REGISTER は総和の初期値になる
  assert.equal(registered.peerRegisteredAuthTokenSize, 18n);

  // 上限 17 と未広告 (既定 0) は登録失敗 (総和は 0 のまま)
  const failed = await createSession(17n);
  assert.deepEqual(failed.setupTokenRegistration, { tokenAlias: 7n, registered: false });
  assert.equal(failed.peerRegisteredAuthTokenSize, 0n);

  const unadvertised = await createSession(0n);
  assert.equal(unadvertised.peerMaxAuthTokenCacheSize, 0n);
  assert.deepEqual(unadvertised.setupTokenRegistration, { tokenAlias: 7n, registered: false });
  assert.equal(unadvertised.peerRegisteredAuthTokenSize, 0n);
});

test("initialize: SETUP に載せた Authorization Token を setupAuthorizationToken として保持する", async () => {
  const sentChunks: Uint8Array[] = [];
  const clientWritable = new WritableStream<Uint8Array>({
    write(chunk) {
      sentChunks.push(chunk);
    },
  });
  // サーバー制御ストリーム: フレーミング済み SETUP 1 通だけを流す
  // (先頭の Type 0x2F00 がストリーム種別を兼ねる)
  const serverSetup = encodeSetupPayload(createSetup({ moqtImplementation: false }));
  const serverControlWriter = new ControlStreamWriter();
  const serverControlStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(serverControlWriter.encode(MessageType.SETUP, serverSetup));
    },
  });
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    createUnidirectionalStream: async () => clientWritable,
    incomingUnidirectionalStreams: new ReadableStream<ReadableStream<Uint8Array>>({
      start(controller) {
        controller.enqueue(serverControlStream);
      },
    }),
    incomingBidirectionalStreams: new ReadableStream<WebTransportBidirectionalStream>({
      start() {},
    }),
    datagrams: {
      readable: new ReadableStream<Uint8Array>({ start() {} }),
      writable: new WritableStream<Uint8Array>(),
    },
  } as unknown as WebTransport;

  const session = new SessionImpl(transport, {});
  // initialize() の前は SETUP を送っていないため undefined
  assert.strictEqual(session.setupAuthorizationToken, undefined);

  const token: AuthorizationToken = {
    aliasType: AuthorizationTokenAliasType.USE_VALUE,
    tokenType: 1n,
    tokenValue: new Uint8Array([1, 2, 3]),
  };
  const initializing = session.initialize({ authorizationToken: token });
  // ストリームが開く前にアプリが値を書き換えても、送信と保持の両方で元の値を使う。
  token.tokenValue.fill(0);
  await initializing;

  const expected = { ...token, tokenValue: Uint8Array.of(1, 2, 3) };
  const exposed = session.setupAuthorizationToken;
  assert.deepEqual(exposed, expected);
  if (exposed?.aliasType === AuthorizationTokenAliasType.USE_VALUE) {
    exposed.tokenValue.fill(0);
  }
  assert.deepEqual(session.setupAuthorizationToken, expected);
  const setup = decodeSentSetupPayload(sentChunks);
  const authOption = setup.parameters.find(
    ({ type }) => type === SetupOptionType.AUTHORIZATION_TOKEN,
  );
  if (authOption === undefined) throw new Error("送信した SETUP にトークンがありません");
  assert.deepEqual(decodeAuthorizationToken(authOption.value), expected);
});

// ============================================================================
// 受信 PUBLISH 経路の MAX_REQUEST_UPDATES 強制 (§9.1.7)
// ============================================================================

/**
 * 受信 PUBLISH の REQUEST_UPDATE を連結した 1 チャンクを作る
 *
 * draft-ietf-moq-transport-23 §9.1.7 の上限超過は 1 回の read に上限 + 1 通が
 * 含まれる場合に検出するため、テストでは複数通を 1 チャンクに連結して届ける。
 */
function encodeIncomingRequestUpdateChunk(requestIds: bigint[]): Uint8Array {
  const writer = new ControlStreamWriter();
  return concatUint8Arrays(
    requestIds.map((requestId) =>
      writer.encode(
        MessageType.REQUEST_UPDATE,
        encodeRequestUpdatePayload({ type: MessageType.REQUEST_UPDATE, requestId, parameters: [] }),
      ),
    ),
  );
}

/**
 * draft-ietf-moq-transport-23 §9.1.7 (MAX_REQUEST_UPDATES):
 * 受信 PUBLISH ストリームのサブループ (SessionImpl.runPublishStreamSubLoop) で、
 * 自 endpoint が広告した上限 N を超える N+1 通の REQUEST_UPDATE を 1 チャンクで
 * 受信した場合、N+1 通目の処理で TOO_MANY_REQUEST_UPDATES によりセッションが
 * 閉じる MUST を検証する。上限は initialize() を経ないテストのため直接設定する。
 */
test("受信 PUBLISH ストリーム上の MAX_REQUEST_UPDATES 超過で TOO_MANY_REQUEST_UPDATES により閉じる", async () => {
  const errors: Error[] = [];
  const session = createSessionImpl({
    error: (error) => {
      errors.push(error);
    },
  });
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
  });
  // 自 endpoint が上限 2 を広告した状態にする
  session.localMaxRequestUpdates = 2;

  // 1 回の read に 3 通 (上限 2 + 1) を連結した 1 チャンクを届ける。
  // update() ではなくピアが送る REQUEST_UPDATE のため Request ID は奇数を直接使う。
  const updateChunk = encodeIncomingRequestUpdateChunk([101n, 103n, 105n]);
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [updateChunk],
    ),
  );

  // 3 通目の処理でセッションが閉じ、error コールバックは 1 回だけ呼ばれる
  assert.equal(internal.sessionState, "closed");
  assert.equal(errors.length, 1);
  assert.instanceOf(errors[0], SessionError);
  assert.equal((errors[0] as SessionError).code, SessionErrorCode.TOO_MANY_REQUEST_UPDATES);
  // ストリーム終了時にストリーム単位の未応答数は破棄される
  assert.equal(session.receivedRequestUpdateCounts.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §9.1.7 (MAX_REQUEST_UPDATES):
 * 「A value of 0 means the endpoint does not limit REQUEST_UPDATE concurrency.」
 * 未広告 (既定値 0) では上限 + 1 通のチャンクを届けてもセッションは閉じず、
 * すべての REQUEST_UPDATE が処理されることを検証する。§9.1.6 の
 * MAX_FILTER_RANGES の 0 が「受信拒否」なのとは意味が逆である。
 */
test("受信 PUBLISH ストリーム上の REQUEST_UPDATE は未広告 (0 = 無制限) なら何通でも閉じない", async () => {
  const errors: Error[] = [];
  const session = createSessionImpl({
    error: (error) => {
      errors.push(error);
    },
  });
  const internal = setupIncomingPublishStreamSession(session, {
    object: () => {},
  });
  // 未広告 (既定値 0 = 無制限) のまま 4 通を 1 チャンクで届ける
  const updateChunk = encodeIncomingRequestUpdateChunk([101n, 103n, 105n, 107n]);
  await internal.handleIncomingBidirectionalStream(
    createIncomingPublishStream(
      (controller) => {
        controller.close();
      },
      [updateChunk],
    ),
  );

  // 上限判定を行わないためセッションは閉じず、エラーも通知されない
  assert.equal(internal.sessionState, "connected");
  assert.equal(errors.length, 0);
  // 各チャンクの処理後とストリーム終了時に未応答数は破棄される
  assert.equal(session.receivedRequestUpdateCounts.size, 0);
});

// ============================================================================
// 適合修正の回帰テスト
// ============================================================================

/**
 * draft-ietf-moq-transport-23 §6.3 (Session initialization):
 * データストリーム (Object) が制御ストリームより先に到着しても
 * PROTOCOL_VIOLATION で閉じず、SETUP 完了後にバッファリングして処理する。
 */
test("initialize: 制御ストリームより先にデータストリームが到着しても PROTOCOL_VIOLATION にしない", async () => {
  const clientWritable = new WritableStream<Uint8Array>();
  const serverSetup = encodeSetupPayload(createSetup({ moqtImplementation: false }));
  const serverControlWriter = new ControlStreamWriter();
  const serverControlStream = new ReadableStream<Uint8Array>({
    start(controller) {
      // 先頭の Type 0x2F00 がストリーム種別を兼ねる
      controller.enqueue(serverControlWriter.encode(MessageType.SETUP, serverSetup));
    },
  });

  let dataController!: ReadableStreamDefaultController<Uint8Array>;
  const headerBytes = encodeSubgroupHeader({
    type: SubgroupHeaderType.BASE,
    trackAlias: 7n,
    groupId: 1n,
    publisherPriority: 128,
    firstObject: false,
  });
  const fieldsBytes = encodeObjectFields(0n, 0n, SubgroupHeaderType.BASE);
  const dataStream = new ReadableStream<Uint8Array>({
    start(controller) {
      dataController = controller;
      controller.enqueue(concatUint8Arrays([headerBytes, fieldsBytes]));
    },
  });

  const incomingUnidirectionalStreams = new ReadableStream<ReadableStream<Uint8Array>>({
    start(controller) {
      // データストリームを制御ストリームより先に流す
      controller.enqueue(dataStream);
      controller.enqueue(serverControlStream);
    },
  });
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    createUnidirectionalStream: async () => clientWritable,
    incomingUnidirectionalStreams,
    incomingBidirectionalStreams: new ReadableStream<WebTransportBidirectionalStream>({
      start() {},
    }),
    datagrams: {
      readable: new ReadableStream<Uint8Array>({ start() {} }),
      writable: new WritableStream<Uint8Array>(),
    },
  } as unknown as WebTransport;

  const errors: Error[] = [];
  const session = new SessionImpl(transport, {
    error: (error) => {
      errors.push(error);
    },
  });
  await session.initialize();

  // データストリーム先着でも制御ストリームを特定して SETUP を処理する
  assert.equal(session.state, "connected");
  assert.equal(errors.length, 0);

  // バッファリングしたデータストリームが handleIncomingStream へ渡される
  await yieldToMacrotask();
  const stats = session.getStatistics();
  assert.equal(stats.unidirectionalStreamsReceived, 1);
  assert.equal(stats.subgroupHeadersReceived, 1);

  // 開いたストリームを閉じて後始末する
  dataController.close();
});

/**
 * draft-ietf-moq-transport-23 §6.2 (Session establishment) / §6.2.1 (WebTransport):
 * WebTransport では WT-Available-Protocols に MOQT プロトコル識別子を提示する。
 * ドラフト版の識別子は "moqt-" + ドラフト番号であるため、draft-23 の実装は
 * "moqt-23" を提示する。
 */
test("connect: WebTransport に protocols ['moqt-23'] を渡す", async () => {
  const originalWebTransport = (globalThis as { WebTransport?: unknown }).WebTransport;
  const recordedOptions: WebTransportOptions[] = [];
  class RecordingWebTransport {
    readonly ready: Promise<void>;
    constructor(_url: string, options?: WebTransportOptions) {
      recordedOptions.push(options ?? {});
      // initialize まで進めないよう ready を reject させる
      this.ready = Promise.reject(new Error("stop before initialize"));
    }
  }
  (globalThis as { WebTransport?: unknown }).WebTransport = RecordingWebTransport;
  let thrown: Error | undefined;
  try {
    await connect("moqt://example.com/moqt");
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  } finally {
    (globalThis as { WebTransport?: unknown }).WebTransport = originalWebTransport;
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown!.message.includes("stop before initialize"));
  assert.equal(recordedOptions.length, 1);
  assert.deepEqual(recordedOptions[0].protocols, ["moqt-23"]);
});

/** namespace 系解除テスト用のストリームを構築する (cancel / abort を観測する) */
function createCancelObservingStream(): {
  streamReader: ReadableStreamDefaultReader<Uint8Array>;
  writer: WritableStreamDefaultWriter<Uint8Array>;
  cancelled: unknown[];
  aborted: unknown[];
} {
  const cancelled: unknown[] = [];
  const aborted: unknown[] = [];
  const readable = new ReadableStream<Uint8Array>({
    cancel: (reason?: unknown) => {
      cancelled.push(reason);
    },
  });
  const writable = new WritableStream<Uint8Array>({
    abort: (reason?: unknown) => {
      aborted.push(reason);
    },
  });
  return { streamReader: readable.getReader(), writer: writable.getWriter(), cancelled, aborted };
}

/**
 * draft-ietf-moq-transport-23 §4.2 / §6.4.2.3:
 * SUBSCRIBE_NAMESPACE の解除は送信方向 RESET (writer.abort()) と
 * 受信方向 STOP_SENDING (reader.cancel()) で行う (FIN ではない)。
 */
test("namespace の unsubscribe() は送信方向 abort と受信方向 cancel で解除する", async () => {
  const session = createSessionImpl();
  const internal = session as unknown as {
    namespaceSubscriptions: Map<
      bigint,
      {
        callbacks: object;
        state: "active" | "closed";
        namespacePrefix: string[];
        streamReader: ReadableStreamDefaultReader<Uint8Array>;
        controlReader: ControlStreamReader;
        writer: WritableStreamDefaultWriter<Uint8Array>;
      }
    >;
  };
  const { streamReader, writer, cancelled, aborted } = createCancelObservingStream();
  internal.namespaceSubscriptions.set(1n, {
    callbacks: {},
    state: "active",
    namespacePrefix: ["live"],
    streamReader,
    controlReader: new ControlStreamReader(),
    writer,
  });

  await session.createNamespaceSubscription(1n).unsubscribe();

  assert.deepEqual(cancelled, ["namespace subscription cancelled"]);
  assert.deepEqual(aborted, ["namespace subscription cancelled"]);
  assert.isFalse(internal.namespaceSubscriptions.has(1n));
});

/**
 * draft-ietf-moq-transport-23 §3.6 / §6.4.2.3:
 * SUBSCRIBE_TRACKS の解除も namespace と同様に RESET / STOP_SENDING で行う。
 */
test("tracks の unsubscribe() は送信方向 abort と受信方向 cancel で解除する", async () => {
  const session = createSessionImpl();
  const internal = session as unknown as {
    tracksSubscriptions: Map<
      bigint,
      {
        callbacks: object;
        state: "active" | "closed";
        namespacePrefix: string[];
        streamReader: ReadableStreamDefaultReader<Uint8Array>;
        controlReader: ControlStreamReader;
        writer: WritableStreamDefaultWriter<Uint8Array>;
      }
    >;
  };
  const { streamReader, writer, cancelled, aborted } = createCancelObservingStream();
  internal.tracksSubscriptions.set(1n, {
    callbacks: {},
    state: "active",
    namespacePrefix: ["live"],
    streamReader,
    controlReader: new ControlStreamReader(),
    writer,
  });

  await session.createTracksSubscription(1n).unsubscribe();

  assert.deepEqual(cancelled, ["tracks subscription cancelled"]);
  assert.deepEqual(aborted, ["tracks subscription cancelled"]);
  assert.isFalse(internal.tracksSubscriptions.has(1n));
});

/**
 * draft-ietf-moq-transport-23 §4.1 / §6.4.2.3:
 * PUBLISH_NAMESPACE の撤回も RESET / STOP_SENDING で行う。
 */
test("publishNamespace の done() は送信方向 abort と受信方向 cancel で撤回する", async () => {
  const session = createSessionImpl();
  const internal = session as unknown as {
    namespacePublications: Map<
      bigint,
      {
        callbacks: object;
        state: "pending" | "active" | "closed";
        namespace: string[];
        stream: WebTransportBidirectionalStream;
        streamReader: ReadableStreamDefaultReader<Uint8Array>;
        controlReader: ControlStreamReader;
        writer: WritableStreamDefaultWriter<Uint8Array>;
      }
    >;
  };
  const { streamReader, writer, cancelled, aborted } = createCancelObservingStream();
  internal.namespacePublications.set(1n, {
    callbacks: {},
    state: "active",
    namespace: ["live"],
    stream: {} as WebTransportBidirectionalStream,
    streamReader,
    controlReader: new ControlStreamReader(),
    writer,
  });

  const publication = session.createNamespacePublication(1n);
  await publication.done();

  assert.deepEqual(cancelled, ["namespace publication cancelled"]);
  assert.deepEqual(aborted, ["namespace publication cancelled"]);
  assert.isFalse(internal.namespacePublications.has(1n));
  // done() はエントリを削除するが、生成時の namespace を返し続ける
  assert.equal(publication.state, "closed");
  assert.deepEqual(publication.namespace, ["live"]);
});

/**
 * draft-ietf-moq-transport-23 §6.6.1:
 * GOAWAY_TIMEOUT は未完了の購読・fetch がある場合のみ張る。
 */
test("goaway: 未完了の購読・fetch が無い場合は GOAWAY_TIMEOUT タイマーを張らない", async () => {
  const session = createSessionImpl();
  const internal = session as unknown as {
    controlSendStream?: WritableStream<Uint8Array>;
    controlWriter?: ControlStreamWriter;
    goawayTimeoutId: ReturnType<typeof setTimeout> | null;
  };
  internal.controlSendStream = new WritableStream<Uint8Array>();
  internal.controlWriter = new ControlStreamWriter();

  await session.goaway(undefined, 1000n);

  assert.isNull(internal.goawayTimeoutId);
});

/**
 * draft-ietf-moq-transport-23 §6.6.1:
 * 未完了の購読がある場合は GOAWAY_TIMEOUT タイマーを張る。
 */
test("goaway: 未完了の購読がある場合は GOAWAY_TIMEOUT タイマーを張る", async () => {
  const session = createSessionImpl();
  const internal = session as unknown as {
    controlSendStream?: WritableStream<Uint8Array>;
    controlWriter?: ControlStreamWriter;
    goawayTimeoutId: ReturnType<typeof setTimeout> | null;
    subscribers: Map<bigint, SubscriberImpl>;
  };
  internal.controlSendStream = new WritableStream<Uint8Array>();
  internal.controlWriter = new ControlStreamWriter();
  internal.subscribers.set(1n, new SubscriberImpl(["live"], "video", 1n, 1n, () => {}));

  await session.goaway(undefined, 1000n);

  assert.isNotNull(internal.goawayTimeoutId);
  // テスト後にタイマーを残さない
  clearTimeout(internal.goawayTimeoutId as ReturnType<typeof setTimeout>);
  internal.goawayTimeoutId = null;
});

/**
 * draft-ietf-moq-transport-23 §6.6.1:
 * GOAWAY 受信後は Established 購読が無くなるまで NO_ERROR クローズを待つ。
 */
test("handleGoaway: Established 購読が残っている間は閉じず、購読終了後に閉じる", async () => {
  let closeCalled = false;
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    close: () => {
      closeCalled = true;
    },
  } as unknown as WebTransport;
  const session = new SessionImpl(transport, {});
  const internal = session as unknown as {
    subscribers: Map<bigint, SubscriberImpl>;
    handleGoaway(payload: Uint8Array): Record<string, unknown>;
  };
  internal.subscribers.set(1n, new SubscriberImpl(["live"], "video", 1n, 1n, () => {}));

  const payload = encodeGoawayPayload({
    type: MessageType.GOAWAY,
    newSessionUri: "",
    timeout: 0n,
  });
  internal.handleGoaway(payload);

  // 購読が残っている間は閉じない
  assert.equal(session.state, "connected");
  assert.isFalse(closeCalled);

  // 購読を除去して drain 通知すると NO_ERROR で閉じる
  internal.subscribers.clear();
  session.onRequestDrained();
  assert.equal(session.state, "closed");
  assert.isTrue(closeCalled);
});

/**
 * draft-ietf-moq-transport-23 §6.6 (Termination):
 * ピア起点で transport.closed が解決した場合も、保留中のリクエスト Promise を
 * reject してアプリを待たせ続けない。
 */
test("transport.closed で保留中のリクエスト Promise を reject する", async () => {
  let resolveClosed!: (info: WebTransportCloseInfo) => void;
  const closedPromise = new Promise<WebTransportCloseInfo>((resolve) => {
    resolveClosed = resolve;
  });
  const transport = { closed: closedPromise } as unknown as WebTransport;
  const session = new SessionImpl(transport, {});
  const internal = session as unknown as {
    pendingSubscribe: Map<
      bigint,
      {
        resolve: () => void;
        reject: (err: Error) => void;
        impl: SubscriberImpl;
        objectCallback: () => void;
      }
    >;
  };
  let rejected: Error | undefined;
  internal.pendingSubscribe.set(1n, {
    resolve: () => {},
    reject: (error: Error) => {
      rejected = error;
    },
    impl: new SubscriberImpl(["live"], "video", 1n, 0n, () => {}),
    objectCallback: () => {},
  });

  resolveClosed({ closeCode: 0, reason: "peer closed" });
  await yieldToMacrotask();

  assert.isDefined(rejected);
  assert.equal(rejected!.message, "session closed by peer");
  assert.equal(session.state, "closed");
  assert.equal(internal.pendingSubscribe.size, 0);
});

/**
 * テスト用に Uint8Array チャンクを連結する
 */
// ============================================================================
// draft-ietf-moq-transport-23 §8.9 / §9.1.4: 受信 SETUP の Authorization Token
// ============================================================================

/**
 * 受信 SETUP に Authorization Token を載せて initialize() するためのセッションを作る
 *
 * §9.1.4 の DELETE / USE_ALIAS は送信側の createSetup が拒否するため、
 * Setup Options を直接組み立ててサーバー制御ストリームに流す。
 * 制御ストリームはフレーミング済み SETUP 1 通だけを流す
 * (先頭の Type 0x2F00 がストリーム種別を兼ねる)。
 */
function createIncomingSetupSession(
  parameters: { type: number; value: Uint8Array }[],
): SessionImpl {
  const clientWritable = new WritableStream<Uint8Array>({});
  const serverControlWriter = new ControlStreamWriter();
  const serverControlStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        serverControlWriter.encode(
          MessageType.SETUP,
          encodeSetupPayload({ type: MessageType.SETUP, parameters }),
        ),
      );
    },
  });
  const incomingUnidirectionalStreams = new ReadableStream<ReadableStream<Uint8Array>>({
    start(controller) {
      controller.enqueue(serverControlStream);
    },
  });
  const incomingBidirectionalStreams = new ReadableStream<WebTransportBidirectionalStream>({
    start() {},
  });
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    createUnidirectionalStream: async () => clientWritable,
    incomingUnidirectionalStreams,
    incomingBidirectionalStreams,
    datagrams: {
      readable: new ReadableStream<Uint8Array>({ start() {} }),
      writable: new WritableStream<Uint8Array>(),
    },
  } as unknown as WebTransport;
  return new SessionImpl(transport, {});
}

/**
 * 受信 SETUP の違反検証用セッションを作る
 *
 * transport.close の呼び出し (回数と closeCode) とアプリの error コールバックを記録する。
 * `controlBytes` は制御ストリームの生バイト列 (フレーミング済み SETUP。先頭の
 * Type がストリーム種別を兼ねる) で、SETUP のデコード失敗も再現できる。
 */
function createSetupViolationSession(controlBytes: Uint8Array): {
  session: SessionImpl;
  closeCalls: { closeCode?: number; reason?: string }[];
  notified: Error[];
} {
  const clientWritable = new WritableStream<Uint8Array>({});
  const closeCalls: { closeCode?: number; reason?: string }[] = [];
  const notified: Error[] = [];
  const serverControlStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(controlBytes);
    },
  });
  const incomingUnidirectionalStreams = new ReadableStream<ReadableStream<Uint8Array>>({
    start(controller) {
      controller.enqueue(serverControlStream);
    },
  });
  const incomingBidirectionalStreams = new ReadableStream<WebTransportBidirectionalStream>({
    start() {},
  });
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    createUnidirectionalStream: async () => clientWritable,
    incomingUnidirectionalStreams,
    incomingBidirectionalStreams,
    datagrams: {
      readable: new ReadableStream<Uint8Array>({ start() {} }),
      writable: new WritableStream<Uint8Array>(),
    },
    // W3C WebTransport の close() は単一の WebTransportCloseInfo を取る
    close: async (info?: WebTransportCloseInfo) => {
      closeCalls.push({ closeCode: info?.closeCode, reason: info?.reason });
    },
  } as unknown as WebTransport;
  const session = new SessionImpl(transport, {
    error: (error: Error) => {
      notified.push(error);
    },
  });
  return { session, closeCalls, notified };
}

/**
 * closeWithError からの close() 完了を待つ
 *
 * closeWithError は close() を fire-and-forget で呼ぶため、initialize() の reject を
 * await しただけでは transport.close が未実行のことがある。
 */
async function waitForTransportClose(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
}

/**
 * 制御ストリームの生バイト列 (フレーミング済みメッセージ) を組み立てる
 *
 * 先頭の Type 0x2F00 が制御ストリームのストリーム種別を兼ねるため、
 * ストリームタイプ用の varint を別に前置しない。
 */
function buildControlStreamBytes(body: Uint8Array): Uint8Array {
  const writer = new ControlStreamWriter();
  return writer.encode(MessageType.SETUP, body);
}

/**
 * SETUP の AUTHORIZATION TOKEN Setup Option を組み立てる
 *
 * draft-ietf-moq-transport-23 §9.1.4: オプション値は §8.9 の Token 構造。
 */
function authTokenSetupOption(token: AuthorizationToken): {
  type: number;
  value: Uint8Array;
} {
  return {
    type: SetupOptionType.AUTHORIZATION_TOKEN,
    value: encodeAuthorizationToken(token),
  };
}

/**
 * initialize() が指定コードの SessionError で失敗することを検証する
 *
 * 本テストランナーの assert には rejects が無いため、try/catch で捕捉して
 * 未捕捉 (成功してしまった) 場合も失敗として検出する。
 */
async function assertInitializeFailsWith(
  session: SessionImpl,
  expectedCode: SessionErrorCode,
): Promise<void> {
  let thrown: unknown;
  try {
    await session.initialize({ maxAuthTokenCacheSize: 1024 });
  } catch (error) {
    thrown = error;
  }
  assert.instanceOf(thrown, SessionError);
  assert.equal((thrown as SessionError).code, expectedCode);
}

/**
 * draft-ietf-moq-transport-23 §9.1.1 (AUTHORITY):
 * "When an AUTHORITY option is received from a server, or when an AUTHORITY option
 *  is received while WebTransport is used, ... the session MUST be closed with
 *  INVALID_AUTHORITY."
 * initialize() の失敗だけでなく、トランスポートも閉じてピアへコードを伝えることを検証する。
 */
test("initialize: 受信 SETUP の AUTHORITY で INVALID_AUTHORITY で閉じる", async () => {
  const ctx = createSetupViolationSession(
    buildControlStreamBytes(
      encodeSetupPayload({
        type: MessageType.SETUP,
        parameters: [
          { type: SetupOptionType.AUTHORITY, value: new TextEncoder().encode("example.com") },
        ],
      }),
    ),
  );

  await assertInitializeFailsWith(ctx.session, SessionErrorCode.INVALID_AUTHORITY);
  await waitForTransportClose();
  // transport.close は 1 回だけ、同じコードで呼ばれる
  assert.equal(ctx.closeCalls.length, 1);
  assert.equal(ctx.closeCalls[0].closeCode, SessionErrorCode.INVALID_AUTHORITY);
  // アプリの error 通知も 1 回だけ
  assert.equal(ctx.notified.length, 1);
  const notifiedError = ctx.notified[0];
  assert.instanceOf(notifiedError, SessionError);
  assert.equal(notifiedError.code, SessionErrorCode.INVALID_AUTHORITY);
});

/**
 * draft-ietf-moq-transport-23 §9.1.2 (PATH):
 * "When a PATH setup option is received from a server, or when a PATH parameter is
 *  received while WebTransport is used, ... the session MUST be closed with INVALID_PATH."
 */
test("initialize: 受信 SETUP の PATH で INVALID_PATH で閉じる", async () => {
  const ctx = createSetupViolationSession(
    buildControlStreamBytes(
      encodeSetupPayload({
        type: MessageType.SETUP,
        parameters: [{ type: SetupOptionType.PATH, value: new TextEncoder().encode("/moqt") }],
      }),
    ),
  );

  await assertInitializeFailsWith(ctx.session, SessionErrorCode.INVALID_PATH);
  await waitForTransportClose();
  assert.equal(ctx.closeCalls.length, 1);
  assert.equal(ctx.closeCalls[0].closeCode, SessionErrorCode.INVALID_PATH);
  assert.equal(ctx.notified.length, 1);
  const notifiedError = ctx.notified[0];
  assert.instanceOf(notifiedError, SessionError);
  assert.equal(notifiedError.code, SessionErrorCode.INVALID_PATH);
});

/**
 * draft-ietf-moq-transport-23 §8.3 / §9.1:
 * KVP の Length が残りデータを超える場合、Type を認識していれば
 * MALFORMED_KEY_VALUE、未知なら SETUP の構造不正として MALFORMED_MESSAGE で閉じる。
 */
test("initialize: SETUP の Value 不足を認識済み Option と未知 Option で区別する", async () => {
  for (const [type, code] of [
    [SetupOptionType.MAX_CONTROL_MESSAGE_SIZE, SessionErrorCode.MALFORMED_KEY_VALUE],
    [0x0f, SessionErrorCode.MALFORMED_MESSAGE],
  ] as const) {
    // SETUP に件数はなく、Type Delta と宣言 Length 10 の後ろに値が 2 バイトだけある。
    const malformedBody = Uint8Array.of(type, 10, 1, 2);
    const ctx = createSetupViolationSession(buildControlStreamBytes(malformedBody));
    const thrown = await ctx.session.initialize().catch((error: unknown) => error);
    assert.instanceOf(thrown, Error);
    await waitForTransportClose();
    // 閉鎖コードはピアとアプリの双方に通知される。
    assert.equal(ctx.closeCalls.length, 1);
    assert.equal(ctx.closeCalls[0].closeCode, code);
    assert.equal(ctx.notified.length, 1);
    assert.instanceOf(ctx.notified[0], SessionError);
    assert.equal((ctx.notified[0] as SessionError).code, code);
  }
});

/**
 * 既存の AUTHORIZATION TOKEN 経路 (DUPLICATE_AUTH_TOKEN_ALIAS) でも、
 * reject する例外の code と
 * transport.close / error 通知が 1 回ずつであることが変わらないことを検証する。
 */
test("initialize: 同一 Alias 再 REGISTER でトランスポートも 1 回だけ閉じる", async () => {
  const registerToken: AuthorizationToken = {
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: 5n,
    tokenType: 1n,
    tokenValue: new Uint8Array([1]),
  };
  const ctx = createSetupViolationSession(
    buildControlStreamBytes(
      encodeSetupPayload({
        type: MessageType.SETUP,
        parameters: [authTokenSetupOption(registerToken), authTokenSetupOption(registerToken)],
      }),
    ),
  );

  await assertInitializeFailsWith(ctx.session, SessionErrorCode.DUPLICATE_AUTH_TOKEN_ALIAS);
  await waitForTransportClose();
  assert.equal(ctx.closeCalls.length, 1);
  assert.equal(ctx.closeCalls[0].closeCode, SessionErrorCode.DUPLICATE_AUTH_TOKEN_ALIAS);
  assert.equal(ctx.notified.length, 1);
  const notifiedError = ctx.notified[0];
  assert.instanceOf(notifiedError, SessionError);
  assert.equal(notifiedError.code, SessionErrorCode.DUPLICATE_AUTH_TOKEN_ALIAS);
});

/**
 * draft-ietf-moq-transport-23 §9.1.4 / §8.9:
 * 受信 SETUP の REGISTER が自 endpoint のトークンキャッシュへ登録されることを
 * 検証する。上限は広告した MAX_AUTH_TOKEN_CACHE_SIZE (§9.1.3)。
 */
test("initialize: 受信 SETUP の REGISTER がトークンキャッシュへ登録される", async () => {
  const session = createIncomingSetupSession([
    authTokenSetupOption({
      aliasType: AuthorizationTokenAliasType.REGISTER,
      tokenAlias: 3n,
      tokenType: 7n,
      tokenValue: new Uint8Array([0xaa, 0xbb]),
    }),
  ]);

  await session.initialize({ maxAuthTokenCacheSize: 1024 });

  // 自 endpoint が広告した上限を保持する
  assert.equal(session.localMaxAuthTokenCacheSize, 1024);
  // ピアが REGISTER した Alias を解決できる
  assert.deepEqual(session.receivedAuthTokens.resolve(3n), {
    status: "resolved",
    tokenType: 7n,
    tokenValue: new Uint8Array([0xaa, 0xbb]),
  });
  // §9.1.3: エントリサイズは 16 バイト + Token Value 長
  assert.equal(session.receivedAuthTokens.size, 18);
});

/**
 * draft-ietf-moq-transport-23 §9.1.4 / §8.9:
 * 受信 SETUP で登録済み Alias を再 REGISTER した場合は
 * DUPLICATE_AUTH_TOKEN_ALIAS でセッションを閉じる MUST を検証する。
 */
test("initialize: 受信 SETUP の同一 Alias 再 REGISTER は DUPLICATE_AUTH_TOKEN_ALIAS で閉じる", async () => {
  const registerToken: AuthorizationToken = {
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: 5n,
    tokenType: 1n,
    tokenValue: new Uint8Array([1]),
  };
  const session = createIncomingSetupSession([
    authTokenSetupOption(registerToken),
    authTokenSetupOption(registerToken),
  ]);

  await assertInitializeFailsWith(session, SessionErrorCode.DUPLICATE_AUTH_TOKEN_ALIAS);
});

/**
 * draft-ietf-moq-transport-23 §9.1.4:
 * SETUP の DELETE は server 宛の MUST だが、client である moqt-js も
 * 防御的検査として ROLE_VIOLATION でセッションを閉じることを検証する。
 */
test("initialize: 受信 SETUP の DELETE は ROLE_VIOLATION で閉じる", async () => {
  const session = createIncomingSetupSession([
    authTokenSetupOption({ aliasType: AuthorizationTokenAliasType.DELETE, tokenAlias: 1n }),
  ]);

  await assertInitializeFailsWith(session, SessionErrorCode.ROLE_VIOLATION);
});

/**
 * draft-ietf-moq-transport-23 §9.1.4:
 * SETUP の USE_ALIAS も同様に ROLE_VIOLATION でセッションを閉じることを検証する。
 * SETUP 時点で解決できる Alias は存在しないため、登録済みでも拒否する。
 */
test("initialize: 受信 SETUP の USE_ALIAS は ROLE_VIOLATION で閉じる", async () => {
  const session = createIncomingSetupSession([
    authTokenSetupOption({
      aliasType: AuthorizationTokenAliasType.REGISTER,
      tokenAlias: 1n,
      tokenType: 1n,
      tokenValue: new Uint8Array([1]),
    }),
    authTokenSetupOption({ aliasType: AuthorizationTokenAliasType.USE_ALIAS, tokenAlias: 1n }),
  ]);

  await assertInitializeFailsWith(session, SessionErrorCode.ROLE_VIOLATION);
});

/**
 * draft-ietf-moq-transport-23 §9.1.4:
 * 受信 SETUP の REGISTER が MAX_AUTH_TOKEN_CACHE_SIZE を超える場合、
 * AUTH_TOKEN_CACHE_OVERFLOW でセッションを失敗させず USE_VALUE として扱う MUST を
 * 検証する。MAX_AUTH_TOKEN_CACHE_SIZE を広告しない既定 (0) が上限になる。
 */
test("initialize: 受信 SETUP の上限超過 REGISTER は USE_VALUE 扱いで閉じない", async () => {
  const session = createIncomingSetupSession([
    authTokenSetupOption({
      aliasType: AuthorizationTokenAliasType.REGISTER,
      tokenAlias: 1n,
      tokenType: 1n,
      tokenValue: new Uint8Array([1]),
    }),
  ]);

  // 上限を広告しない (既定 0 = Alias 使用禁止)
  await session.initialize();

  // キャッシュへ登録されず、Alias は解決できない
  assert.equal(session.receivedAuthTokens.size, 0);
  assert.deepEqual(session.receivedAuthTokens.resolve(1n), { status: "unknown-alias" });
  // セッションは閉じない
  assert.equal(session.state, "connected");
});

/**
 * draft-ietf-moq-transport-23 §8.9:
 * Token 構造がデコードできない場合は MALFORMED_KEY_VALUE で
 * セッションを閉じる MUST を検証する。0x04 は未定義の Alias Type。
 */
test("initialize: 受信 SETUP のデコード不能 Token は MALFORMED_AUTH_TOKEN で閉じる", async () => {
  const session = createIncomingSetupSession([
    { type: SetupOptionType.AUTHORIZATION_TOKEN, value: new Uint8Array([0x04]) },
  ]);

  await assertInitializeFailsWith(session, SessionErrorCode.MALFORMED_AUTH_TOKEN);
});

// ============================================================================
// draft-ietf-moq-transport-23 §8.9 / §9.19.2: 受信 PUBLISH の Authorization Token
// ============================================================================

/**
 * 受信 PUBLISH に AUTHORIZATION TOKEN パラメータを載せて処理させるハーネス
 *
 * トークンキャッシュの上限は自 endpoint が広告した MAX_AUTH_TOKEN_CACHE_SIZE
 * (§9.1.3) である。initialize() を経ずに SessionImpl を直接組み立てるテストでは
 * 広告値とキャッシュを直接設定する。
 *
 * @param authTokenCacheSize - 自 endpoint が広告する上限 (0 = Alias 使用禁止)
 */
function createPublishAuthTokenContext(authTokenCacheSize: number): {
  session: SessionImpl;
  errors: Error[];
  written: Uint8Array[];
  handle: (parameters: { type: number; value: Uint8Array }[], requestId?: bigint) => Promise<void>;
} {
  const errors: Error[] = [];
  const session = createSessionImpl({
    error: (error) => {
      errors.push(error);
    },
  });
  const sessionInternal = session as unknown as {
    tracksSubscriptions: Map<bigint, TracksSubscriptionEntryView>;
    receivedRequestIds: Set<bigint>;
    subscribersByAlias: Map<bigint, unknown[]>;
    handleIncomingBidirectionalStream: (stream: WebTransportBidirectionalStream) => Promise<void>;
  };

  // 受信 PUBLISH を購読へマッチさせるため、namespace 前方一致する購読を登録する。
  // §8.9 の MUST (REGISTER はメッセージが他の理由で失敗しても登録を維持する) を
  // 検証できるよう、トークン処理はマッチングより前に走る。
  sessionInternal.tracksSubscriptions.set(1n, {
    callbacks: {
      onPublish: async () => ({ object: () => {} }),
      onNamespaceDone: () => {},
      onPublishSkipped: () => {},
    } as TracksSubscriptionCallbacks,
    state: "active",
    namespacePrefix: ["live"],
    rangeFilters: [],
  });
  sessionInternal.receivedRequestIds = new Set();
  sessionInternal.subscribersByAlias = new Map();

  session.localMaxAuthTokenCacheSize = authTokenCacheSize;
  session.receivedAuthTokens = new AuthTokenCache(authTokenCacheSize);

  const written: Uint8Array[] = [];
  return {
    session,
    errors,
    written,
    handle: async (parameters, requestId = 1n) => {
      const publishPayload = encodePublishPayload({
        type: MessageType.PUBLISH,
        requestId,
        trackNamespace: createTrackNamespace(["live"]),
        trackName: new TextEncoder().encode("track"),
        trackAlias: 1n,
        parameters,
        trackProperties: [],
      });
      const framed = new ControlStreamWriter().encode(MessageType.PUBLISH, publishPayload);
      const readable = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(framed);
          controller.close();
        },
      });
      const writable = new WritableStream<Uint8Array>({
        write(chunk) {
          written.push(chunk);
        },
      });
      const stream = { readable, writable } as unknown as WebTransportBidirectionalStream;
      await sessionInternal.handleIncomingBidirectionalStream(stream);
    },
  };
}

/**
 * draft-ietf-moq-transport-23 §9.19.2 / §8.9:
 * 受信 PUBLISH の AUTHORIZATION TOKEN パラメータの REGISTER が
 * トークンキャッシュへ登録されることを検証する。
 */
test("受信 PUBLISH: AUTHORIZATION TOKEN の REGISTER がトークンキャッシュへ登録される", async () => {
  const ctx = createPublishAuthTokenContext(1024);

  await ctx.handle([
    {
      type: MessageParameterType.AUTHORIZATION_TOKEN,
      value: encodeAuthorizationToken({
        aliasType: AuthorizationTokenAliasType.REGISTER,
        tokenAlias: 2n,
        tokenType: 9n,
        tokenValue: new Uint8Array([0x11, 0x22]),
      }),
    },
  ]);

  // §9.1.3: エントリサイズは 16 バイト + Token Value 長
  assert.deepEqual(ctx.session.receivedAuthTokens.resolve(2n), {
    status: "resolved",
    tokenType: 9n,
    tokenValue: new Uint8Array([0x11, 0x22]),
  });
  assert.equal(ctx.session.receivedAuthTokens.size, 18);
  assert.equal(ctx.session.state, "connected");
  assert.equal(ctx.errors.length, 0);
});

test("受信 PUBLISH: 同じ Token の REGISTER と USE_ALIAS を要求単位で拒否する", async () => {
  const ctx = createPublishAuthTokenContext(17);
  const tokenType = 9n;
  const tokenValue = Uint8Array.of(255);
  await ctx.handle([
    {
      type: MessageParameterType.AUTHORIZATION_TOKEN,
      value: encodeAuthorizationToken({
        aliasType: AuthorizationTokenAliasType.REGISTER,
        tokenAlias: 2n,
        tokenType,
        tokenValue,
      }),
    },
    {
      type: MessageParameterType.AUTHORIZATION_TOKEN,
      value: encodeAuthorizationToken({
        aliasType: AuthorizationTokenAliasType.USE_ALIAS,
        tokenAlias: 2n,
      }),
    },
  ]);

  // 同じ値を二重に使った PUBLISH を拒否しても、登録済み Alias は保持する。
  const messages = new ControlStreamReader().feed(concatUint8Arrays(ctx.written));
  assert.lengthOf(messages, 1);
  assert.equal(messages[0].type, MessageType.REQUEST_ERROR);
  assert.equal(
    decodeRequestErrorPayload(messages[0].payload).errorCode,
    BigInt(RequestErrorCode.MALFORMED_AUTH_TOKEN),
  );
  assert.deepEqual(ctx.session.receivedAuthTokens.resolve(2n), {
    status: "resolved",
    tokenType,
    tokenValue,
  });
  assert.equal(ctx.session.state, "connected");
});

/**
 * draft-ietf-moq-transport-23 §9.19.2 / §8.9:
 * 受信 PUBLISH の USE_ALIAS が登録済みの Token Type / Value を解決し、
 * セッションを閉じないことを検証する。
 */
test("受信 PUBLISH: 登録済み Alias の USE_ALIAS は解決されセッションを閉じない", async () => {
  const ctx = createPublishAuthTokenContext(1024);

  await ctx.handle([
    {
      type: MessageParameterType.AUTHORIZATION_TOKEN,
      value: encodeAuthorizationToken({
        aliasType: AuthorizationTokenAliasType.REGISTER,
        tokenAlias: 4n,
        tokenType: 5n,
        tokenValue: new Uint8Array([0x33]),
      }),
    },
  ]);
  await ctx.handle(
    [
      {
        type: MessageParameterType.AUTHORIZATION_TOKEN,
        value: encodeAuthorizationToken({
          aliasType: AuthorizationTokenAliasType.USE_ALIAS,
          tokenAlias: 4n,
        }),
      },
    ],
    3n,
  );

  assert.equal(ctx.session.state, "connected");
  assert.equal(ctx.errors.length, 0);
});

/**
 * draft-ietf-moq-transport-23 §8.9 / §6.6 / §12.2:
 * 未登録 Alias を参照する USE_ALIAS は Session Termination の
 * UNKNOWN_AUTH_TOKEN_ALIAS (0x17) でセッションを閉じることを検証する。
 * 0x17 は §16.12.2 (REQUEST_ERROR Codes) に収載されていないため、
 * REQUEST_ERROR では送らない。REQUEST_ERROR も PUBLISH_DONE も書かれない。
 */
test("受信 PUBLISH: 未登録 Alias の USE_ALIAS は UNKNOWN_AUTH_TOKEN_ALIAS でセッションを閉じる", async () => {
  const ctx = createPublishAuthTokenContext(1024);

  await ctx.handle([
    {
      type: MessageParameterType.AUTHORIZATION_TOKEN,
      value: encodeAuthorizationToken({
        aliasType: AuthorizationTokenAliasType.USE_ALIAS,
        tokenAlias: 99n,
      }),
    },
  ]);

  // セッションを閉じるため REQUEST_ERROR も PUBLISH_DONE も送らない
  const messages = new ControlStreamReader().feed(concatUint8Arrays(ctx.written));
  assert.equal(messages.length, 0);
  assert.equal(ctx.session.state, "closed");
  assert.equal(ctx.errors.length, 1);
  assert.instanceOf(ctx.errors[0], SessionError);
  assert.equal((ctx.errors[0] as SessionError).code, SessionErrorCode.UNKNOWN_AUTH_TOKEN_ALIAS);
});

/**
 * draft-ietf-moq-transport-23 §8.9 / §9.1.3:
 * Message Parameter の REGISTER が MAX_AUTH_TOKEN_CACHE_SIZE を超える場合は
 * AUTH_TOKEN_CACHE_OVERFLOW でセッションを終了する MUST を検証する。
 * SETUP 経路 (§9.1.4) と異なり USE_VALUE へ降格しない。
 */
test("受信 PUBLISH: 上限超過 REGISTER は AUTH_TOKEN_CACHE_OVERFLOW でセッションを閉じる", async () => {
  // 上限 0 (未広告) では Alias を 1 つも登録できない
  const ctx = createPublishAuthTokenContext(0);

  await ctx.handle([
    {
      type: MessageParameterType.AUTHORIZATION_TOKEN,
      value: encodeAuthorizationToken({
        aliasType: AuthorizationTokenAliasType.REGISTER,
        tokenAlias: 1n,
        tokenType: 1n,
        tokenValue: new Uint8Array([0x44]),
      }),
    },
  ]);

  assert.equal(ctx.session.state, "closed");
  assert.equal(ctx.errors.length, 1);
  assert.instanceOf(ctx.errors[0], SessionError);
  assert.equal((ctx.errors[0] as SessionError).code, SessionErrorCode.AUTH_TOKEN_CACHE_OVERFLOW);
});

/**
 * draft-ietf-moq-transport-23 §8.9 / §6.6 / §12.2:
 * 1 通の PUBLISH 内で REGISTER → DELETE → USE_ALIAS の順に現れる場合、
 * DELETE まで適用されたうえで USE_ALIAS が未登録として扱われ、
 * UNKNOWN_AUTH_TOKEN_ALIAS (0x17) の Session Termination でセッションが
 * 閉じることを検証する。
 */
test("受信 PUBLISH: 同一メッセージ内の DELETE で退役した Alias への USE_ALIAS は Session Termination になる", async () => {
  const ctx = createPublishAuthTokenContext(1024);

  await ctx.handle([
    {
      type: MessageParameterType.AUTHORIZATION_TOKEN,
      value: encodeAuthorizationToken({
        aliasType: AuthorizationTokenAliasType.REGISTER,
        tokenAlias: 6n,
        tokenType: 1n,
        tokenValue: new Uint8Array([0x55]),
      }),
    },
    {
      type: MessageParameterType.AUTHORIZATION_TOKEN,
      value: encodeAuthorizationToken({
        aliasType: AuthorizationTokenAliasType.DELETE,
        tokenAlias: 6n,
      }),
    },
    {
      type: MessageParameterType.AUTHORIZATION_TOKEN,
      value: encodeAuthorizationToken({
        aliasType: AuthorizationTokenAliasType.USE_ALIAS,
        tokenAlias: 6n,
      }),
    },
  ]);

  // セッションが閉じるため、REQUEST_OK / REQUEST_ERROR も PUBLISH_DONE も送らない。
  // 受信トークンキャッシュはセッション終了時に破棄される (§8.9) ので size は 0 になる。
  // DELETE が適用されたこと自体の検証は、セッションを閉じないキャッシュ層の
  // authTokenCache.test.ts (DELETE → USE_ALIAS のテスト) が担う。
  const messages = new ControlStreamReader().feed(concatUint8Arrays(ctx.written));
  assert.equal(messages.length, 0);
  assert.equal(ctx.session.state, "closed");
  assert.equal(ctx.session.receivedAuthTokens.size, 0);
  assert.equal(ctx.errors.length, 1);
  assert.instanceOf(ctx.errors[0], SessionError);
  assert.equal((ctx.errors[0] as SessionError).code, SessionErrorCode.UNKNOWN_AUTH_TOKEN_ALIAS);
  // 原因の Alias 値が診断メッセージに含まれる
  assert.match((ctx.errors[0] as SessionError).message, /alias=6/);
});

/**
 * draft-ietf-moq-transport-23 §8.9:
 * Token 構造がデコードできない AUTHORIZATION TOKEN パラメータは
 * MALFORMED_KEY_VALUE でセッションを閉じる MUST を検証する。
 */
test("受信 PUBLISH: デコード不能な Token は MALFORMED_AUTH_TOKEN で閉じる", async () => {
  const ctx = createPublishAuthTokenContext(1024);

  // 未知の Alias Type (0x04) は Token 構造としてデコードできない
  await ctx.handle([
    { type: MessageParameterType.AUTHORIZATION_TOKEN, value: new Uint8Array([0x04]) },
  ]);

  assert.equal(ctx.session.state, "closed");
  assert.equal(ctx.errors.length, 1);
  assert.instanceOf(ctx.errors[0], SessionError);
  assert.equal((ctx.errors[0] as SessionError).code, SessionErrorCode.MALFORMED_AUTH_TOKEN);
});

// ============================================================================
// 送信側の Authorization Token の正規化
// draft-ietf-moq-transport-23 §8.9 / §9.1.3 / §9.1.4
// ============================================================================

/**
 * draft-ietf-moq-transport-23 §8.9 / §9.1.4: 自 SETUP の REGISTER で登録に成功した
 * Alias は USE_ALIAS に、登録に失敗した Alias は USE_VALUE に変換される。
 */
test("normalizeAuthorizationTokenForSend: SETUP の登録成否で USE_ALIAS / USE_VALUE に正規化する", () => {
  const session = createSessionImpl();
  const setupToken: AuthorizationToken = {
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: 3n,
    tokenType: 1n,
    tokenValue: new Uint8Array([0x01, 0x02]),
  };
  // SETUP のトークンは connectionInitialize が設定する内部状態のため、ここでは直接設定する
  (session as unknown as { setupAuthToken: AuthorizationToken }).setupAuthToken = setupToken;
  session.peerMaxAuthTokenCacheSize = 18n;

  // 登録成功 (18 バイト = 上限)
  session.setupTokenRegistration = { tokenAlias: 3n, registered: true };
  assert.deepEqual(session.normalizeAuthorizationTokenForSend(setupToken), {
    aliasType: AuthorizationTokenAliasType.USE_ALIAS,
    tokenAlias: 3n,
  });

  // 登録失敗
  session.setupTokenRegistration = { tokenAlias: 3n, registered: false };
  assert.deepEqual(session.normalizeAuthorizationTokenForSend(setupToken), {
    aliasType: AuthorizationTokenAliasType.USE_VALUE,
    tokenType: 1n,
    tokenValue: new Uint8Array([0x01, 0x02]),
  });
});

/**
 * draft-ietf-moq-transport-23 §9.1.4:
 * "the sender MUST handle registration failures of this kind by purging any Token
 *  Aliases that failed to register based on the peer's MAX_AUTH_TOKEN_CACHE_SIZE
 *  option in SETUP (or the default value of 0)."
 * 登録に失敗した SETUP の REGISTER を後続メッセージへ再付与してもエラーにせず、
 * USE_VALUE に変換して送る (ローカルエラーの対象は SETUP 以外の REGISTER だけ)。
 */
test("normalizeAuthorizationTokenForSend: 登録失敗した SETUP の REGISTER は再付与してもエラーにしない", () => {
  const session = createSessionImpl();
  const setupToken: AuthorizationToken = {
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: 3n,
    tokenType: 1n,
    tokenValue: new Uint8Array([0x01, 0x02]),
  };
  (session as unknown as { setupAuthToken: AuthorizationToken }).setupAuthToken = setupToken;
  // ピアが MAX_AUTH_TOKEN_CACHE_SIZE を広告しない (既定 0) ため登録に失敗する
  session.peerMaxAuthTokenCacheSize = 0n;
  session.setupTokenRegistration = { tokenAlias: 3n, registered: false };

  assert.deepEqual(session.normalizeAuthorizationTokenForSend(setupToken), {
    aliasType: AuthorizationTokenAliasType.USE_VALUE,
    tokenType: 1n,
    tokenValue: new Uint8Array([0x01, 0x02]),
  });
});

/**
 * draft-ietf-moq-transport-23 §8.9 / §9.1.3: SETUP 以外の REGISTER がピアの
 * MAX_AUTH_TOKEN_CACHE_SIZE を 1 件で超えると、ピアは
 * AUTH_TOKEN_CACHE_OVERFLOW でセッションを閉じる。送信前にローカルエラーにする。
 */
test("reserveAuthorizationTokenForSend: ピアの上限を超える REGISTER はローカルエラー", () => {
  const session = createSessionImpl();
  const token = {
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: 3n,
    tokenType: 1n,
    tokenValue: new Uint8Array([0x01, 0x02]),
  } as const;

  // 16 + 2 = 18 バイト。上限 17 では超過
  session.peerMaxAuthTokenCacheSize = 17n;
  assert.throws(
    () => session.reserveAuthorizationTokenForSend(token, 200n),
    /exceeds peer MAX_AUTH_TOKEN_CACHE_SIZE 17/,
  );

  // 上限ちょうどは送れる
  session.peerMaxAuthTokenCacheSize = 18n;
  session.reserveAuthorizationTokenForSend(token, 200n);
});

/**
 * draft-ietf-moq-transport-23 §9.1.3:
 * "The total size as restricted by the MAX_AUTH_TOKEN_CACHE_SIZE option is
 *  calculated as the sum of the token sizes for all registered tokens ... minus
 *  the sum of the token sizes for all deregistered tokens ..., since Session
 *  initiation."
 * 送信側の判定は 1 件単位ではなく、登録済みサイズの総和で行う。
 */
test("reserveAuthorizationTokenForSend: 登録サイズの総和で上限を判定する", () => {
  const session = createSessionImpl();
  const register = (alias: bigint, size: number) => ({
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: alias,
    tokenType: 1n,
    tokenValue: new Uint8Array(size).fill(0x01),
  });
  // 1 件 18 バイト (16 + 2)。上限 30 では 1 件目は通り、2 件目 (合計 36) で超過
  session.peerMaxAuthTokenCacheSize = 30n;

  session.reserveAuthorizationTokenForSend(register(1n, 2), 2n);
  assert.throws(
    () => session.reserveAuthorizationTokenForSend(register(2n, 2), 4n),
    /registration total size 36 exceeds peer MAX_AUTH_TOKEN_CACHE_SIZE 30/,
  );

  // 単発で超える場合もローカルエラー
  assert.throws(
    () => session.reserveAuthorizationTokenForSend(register(3n, 15), 6n),
    /registration total size 49 exceeds peer MAX_AUTH_TOKEN_CACHE_SIZE 30/,
  );
});

/**
 * draft-ietf-moq-transport-23 §9.1.3: 上限ちょうどは登録できる。
 */
test("reserveAuthorizationTokenForSend: 総和が上限ちょうどなら送れる", () => {
  const session = createSessionImpl();
  session.peerMaxAuthTokenCacheSize = 36n;
  const register = (alias: bigint) => ({
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: alias,
    tokenType: 1n,
    tokenValue: new Uint8Array(2).fill(0x01),
  });

  session.reserveAuthorizationTokenForSend(register(1n), 2n);
  session.reserveAuthorizationTokenForSend(register(2n), 4n);
  assert.equal(session.peerRegisteredAuthTokenSize, 36n);
});

/**
 * 送信に至らなかった REGISTER の予約は取り消され、後続の REGISTER が送れる。
 */
test("releaseAuthorizationTokenForSend: 送信しなかった予約を取り消す", () => {
  const session = createSessionImpl();
  session.peerMaxAuthTokenCacheSize = 30n;
  const register = (alias: bigint) => ({
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: alias,
    tokenType: 1n,
    tokenValue: new Uint8Array(2).fill(0x01),
  });

  const first = register(1n);
  session.reserveAuthorizationTokenForSend(first, 2n);
  // 予約済みのため 2 件目は超過する
  assert.throws(() => session.reserveAuthorizationTokenForSend(register(2n), 4n));
  // 1 件目を送らなかったため取り消すと、2 件目が送れる
  session.releaseAuthorizationTokenForSend(2n);
  assert.equal(session.peerRegisteredAuthTokenSize, 0n);
  session.reserveAuthorizationTokenForSend(register(2n), 4n);

  // 予約していないトークンの取り消しは何もしない
  session.releaseAuthorizationTokenForSend(18n);
  assert.equal(session.peerRegisteredAuthTokenSize, 18n);
});

/**
 * draft-ietf-moq-transport-23 §9.1.3: 予約は送信直前に行うため、送信前の検証で
 * throw した場合は登録サイズの総和が増えない (予約が残らない)。
 */
test("subscribe: 送信前の検証エラーで REGISTER の登録サイズが増えない", async () => {
  const session = createSessionImpl();
  session.peerMaxAuthTokenCacheSize = 1024n;
  // ピアが MAX_FILTER_RANGES を広告していないため、Range Filter 付きの SUBSCRIBE は throw する
  session.peerMaxFilterRanges = 0;

  let thrown: Error | undefined;
  try {
    await session.subscribe(
      ["live"],
      "video",
      { object: () => {} },
      {
        rangeFilters: [{ type: "subgroup", setId: 0, ranges: [{ start: 0n, end: 1n }] }],
        authorizationToken: {
          aliasType: AuthorizationTokenAliasType.REGISTER,
          tokenAlias: 1n,
          tokenType: 1n,
          tokenValue: new Uint8Array(2).fill(0x01),
        },
      },
    );
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  // 予約していないため総和は 0 のまま (後続の REGISTER が送れる)
  assert.equal(session.peerRegisteredAuthTokenSize, 0n);
});

/**
 * draft-ietf-moq-transport-23 §9.1.3: 予約は送信直前 (ストリームの作成後、write の
 * 直前) に行う。controlWriter 未初期化による送信前の失敗は Promise の作成より前の
 * 同期部で起きるため、REGISTER を予約しないまま throw し、登録サイズの総和が
 * 増えないことを検証する (予約を取り消す経路は write 失敗のテストが固定する)。
 */
test("publish: 送信前の失敗では REGISTER を予約しない", async () => {
  const session = createSessionImpl();
  session.peerMaxAuthTokenCacheSize = 1024n;

  let thrown: Error | undefined;
  try {
    await session.publish(
      ["live"],
      "track",
      {},
      {
        authorizationToken: {
          aliasType: AuthorizationTokenAliasType.REGISTER,
          tokenAlias: 1n,
          tokenType: 1n,
          tokenValue: new Uint8Array(2).fill(0x01),
        },
      },
    );
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  // controlWriter 未初期化で同期部が失敗するため、予約していない
  assert.equal(session.peerRegisteredAuthTokenSize, 0n);
});

/**
 * draft-ietf-moq-transport-23 §9.1.3: SUBSCRIBE でも、controlWriter 未初期化による
 * 送信前の失敗では REGISTER を予約しないため、登録サイズの総和が増えず、
 * 同じ Alias を後から登録できることを検証する。
 */
test("subscribe: 送信前の失敗では REGISTER を予約しない", async () => {
  const session = createSessionImpl();
  session.peerMaxAuthTokenCacheSize = 1024n;
  const token = {
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: 1n,
    tokenType: 1n,
    tokenValue: new Uint8Array(2).fill(0x01),
  } as const;

  let thrown: Error | undefined;
  try {
    await session.subscribe(
      ["live"],
      "video",
      { object: () => {} },
      {
        authorizationToken: token,
      },
    );
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  // 同期部が失敗するため、予約していない
  assert.equal(session.peerRegisteredAuthTokenSize, 0n);
  // 予約が無いため、同じ Alias を登録できる
  session.reserveAuthorizationTokenForSend(token, 200n);
  assert.equal(session.peerRegisteredAuthTokenSize, 18n);
});

/**
 * draft-ietf-moq-transport-23 §9.1.3: 同じく FETCH の送信前の失敗でも REGISTER を
 * 予約しない。
 */
test("fetch: 送信前の失敗では REGISTER を予約しない", async () => {
  const session = createSessionImpl();
  session.peerMaxAuthTokenCacheSize = 1024n;
  const token = {
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: 2n,
    tokenType: 1n,
    tokenValue: new Uint8Array(2).fill(0x01),
  } as const;

  let thrown: Error | undefined;
  try {
    await session.fetch(
      ["live"],
      "video",
      { filter: { startGroup: 0n, startObject: 0n }, authorizationToken: token },
      { object: () => {} },
    );
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  // 同期部が失敗するため、予約していない
  assert.equal(session.peerRegisteredAuthTokenSize, 0n);
  // 予約が無いため、同じ Alias を登録できる
  session.reserveAuthorizationTokenForSend(token, 200n);
  assert.equal(session.peerRegisteredAuthTokenSize, 18n);
});

// ============================================================================
// draft-ietf-moq-transport-23 §9.1.8: MAX_CONTROL_MESSAGE_SIZE の交渉
// ============================================================================

/**
 * initialize() の SETUP 交換を最後まで駆動するテスト用 WebTransport を作る
 *
 * connect.test.ts / 既存の initialize テストと同じ方式で、connect() と
 * initialize() が使う API だけを持つ WebTransport (ブラウザ API の境界の代役) を
 * 組み立てる (モックライブラリは使わない)。サーバーの制御ストリームには、呼び出し側が
 * 組み立てたバイト列のチャンク列 (SETUP のフレーミング。先頭の Type がストリーム種別を
 * 兼ねる) を順に流す。先頭 varint の分割到着も再現できる。
 * transport.close で渡された終了コードは closeCalls に記録する。
 *
 * @param serverControlChunks - サーバーの制御ストリームへ順に流すバイト列
 * @param options.finishServerControl - true ならチャンク送出後に制御ストリームを FIN する
 * @param options.closeIncomingUnidirectionalStreams - true なら受信単方向ストリームの
 *   列挙も終了する (制御ストリームが現れないまま接続が終わった状況を作る)
 */
function createSetupExchangeTransport(
  serverControlChunks: Uint8Array[],
  options: {
    readonly finishServerControl?: boolean;
    readonly closeIncomingUnidirectionalStreams?: boolean;
  } = {},
): {
  transport: WebTransport;
  sentChunks: Uint8Array[];
  closeCalls: WebTransportCloseInfo[];
} {
  const serverControlStream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of serverControlChunks) {
        controller.enqueue(chunk);
      }
      if (options.finishServerControl === true) {
        controller.close();
      }
    },
  });
  return createSetupExchangeTransportFromServerControlStream(serverControlStream, {
    closeIncomingUnidirectionalStreams: options.closeIncomingUnidirectionalStreams === true,
  });
}

/**
 * サーバー制御ストリームを外から渡して SETUP 交換用のテスト用 WebTransport を作る
 *
 * サーバーの制御ストリームは呼び出し側が閉じるかエラーにした状態を渡す。
 * transport.closed は解決せず、transport.close の呼び出しは closeCalls に記録する。
 *
 * @param serverControlStream - サーバーの制御ストリーム
 * @param options.closeIncomingUnidirectionalStreams - true なら受信単方向ストリームの
 *   列挙も終了する
 */
function createSetupExchangeTransportFromServerControlStream(
  serverControlStream: ReadableStream<Uint8Array>,
  options: { readonly closeIncomingUnidirectionalStreams?: boolean } = {},
): {
  transport: WebTransport;
  sentChunks: Uint8Array[];
  closeCalls: WebTransportCloseInfo[];
} {
  const sentChunks: Uint8Array[] = [];
  const closeCalls: WebTransportCloseInfo[] = [];
  const clientControlStream = new WritableStream<Uint8Array>({
    write(chunk) {
      sentChunks.push(chunk);
    },
  });
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    createUnidirectionalStream: async () => clientControlStream,
    incomingUnidirectionalStreams: new ReadableStream<ReadableStream<Uint8Array>>({
      start(controller) {
        controller.enqueue(serverControlStream);
        if (options.closeIncomingUnidirectionalStreams === true) {
          controller.close();
        }
      },
    }),
    incomingBidirectionalStreams: new ReadableStream<WebTransportBidirectionalStream>({
      start() {},
    }),
    datagrams: {
      readable: new ReadableStream<Uint8Array>({ start() {} }),
      writable: new WritableStream<Uint8Array>(),
    },
    close: (info?: WebTransportCloseInfo) => {
      if (info !== undefined) {
        closeCalls.push(info);
      }
    },
  } as unknown as WebTransport;
  return { transport, sentChunks, closeCalls };
}

/**
 * initialChunks をすべて返した後に read を指定のエラーで失敗させる制御ストリーム
 *
 * initialChunks が空の場合は最初の read で失敗する。
 *
 * @param initialChunks - エラー前に順に返すチャンク
 * @param error - 後続の read で失敗させるエラー
 */
function createFailingSetupControlStream(
  initialChunks: readonly Uint8Array[],
  error: Error,
): ReadableStream<Uint8Array> {
  let nextIndex = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = initialChunks[nextIndex];
      if (chunk !== undefined) {
        nextIndex += 1;
        controller.enqueue(chunk);
        return;
      }
      controller.error(error);
    },
  });
}

/**
 * サーバーの制御ストリームのバイト列 (フレーミング済み SETUP) を組み立てる
 *
 * 先頭の Type 0x2F00 がストリーム種別を兼ねるため、ストリームタイプ用の varint は
 * 別に前置しない。
 */
function buildServerSetupControlBytes(serverSetupPayload: Uint8Array): Uint8Array {
  const serverControlWriter = new ControlStreamWriter();
  return serverControlWriter.encode(MessageType.SETUP, serverSetupPayload);
}

/**
 * クライアントが送信した SETUP のペイロードを復号する
 *
 * 制御ストリームの先頭 varint は SETUP メッセージの Type 0x2F00 であり、
 * ストリーム種別を兼ねる。先頭 varint を切り落とさず全体を ControlStreamReader に渡す。
 */
function decodeSentSetupPayload(sentChunks: Uint8Array[]): ReturnType<typeof decodeSetupPayload> {
  const sent = concatUint8Arrays(sentChunks);
  const [streamType, consumed] = decodeVarint(sent, 0);
  assert.equal(Number(streamType), MessageType.SETUP);
  const messages = new ControlStreamReader().feed(sent);
  assert.equal(messages.length, 1);
  const message = messages[0];
  if (message === undefined) {
    throw new Error("送信した SETUP メッセージが見つからない");
  }
  assert.equal(message.type, MessageType.SETUP);
  // 先頭 varint の直後が Message Length で、宣言長と本文長が一致することも確認する
  const [declaredLength, lengthSize] = decodeVarint(sent, consumed);
  assert.equal(sent.length, consumed + lengthSize + Number(declaredLength));
  return decodeSetupPayload(message.payload);
}

/**
 * draft-ietf-moq-transport-23 §9.1.8:
 * MAX_CONTROL_MESSAGE_SIZE の既定値は送受信とも 65535 である。
 * ピアの SETUP を受信する前から既定値を適用するため、initialize() 前の
 * SessionImpl のフィールドも既定値で初期化される。
 */
test("SessionImpl: MAX_CONTROL_MESSAGE_SIZE の既定値は送受信とも 65535", () => {
  const session = createSessionImpl();
  assert.equal(session.localMaxControlMessageSize, 65535);
  assert.equal(session.peerMaxControlMessageSize, 65535);
});

/**
 * draft-ietf-moq-transport-23 §9.1.8:
 * ローカル受信上限は SETUP Option 0x09 で広告し、自 endpoint の受信上限として
 * 保持する。ピアが広告しない場合の送信上限は既定値 65535 のままである。
 * 送信側 writer はピアの上限 (65535) を超えるメッセージを送信前に拒否する。
 */
test("initialize: MAX_CONTROL_MESSAGE_SIZE を広告してローカル上限と writer 上限を保持する", async () => {
  const serverSetupPayload = encodeSetupPayload(createSetup({ moqtImplementation: false }));
  const { transport, sentChunks } = createSetupExchangeTransport([
    buildServerSetupControlBytes(serverSetupPayload),
  ]);
  const session = new SessionImpl(transport, {});

  await session.initialize({ maxControlMessageSize: 131072 });

  // 自 endpoint の受信上限は広告値、ピアの送信上限は未広告の既定値になる
  assert.equal(session.localMaxControlMessageSize, 131072);
  assert.equal(session.peerMaxControlMessageSize, 65535);
  assert.equal(session.controlWriter?.maxMessageSize, 65535);

  // 送信した SETUP の Option 0x09 に広告値が載る
  const sentSetup = decodeSentSetupPayload(sentChunks);
  assert.equal(getSetupMaxControlMessageSize(sentSetup), 131072);

  // ピアの上限 (65535) を超えるメッセージは送信前に拒否する
  assert.throws(
    () => session.controlWriter?.encode(0x10, new Uint8Array(65536)),
    "exceeds peer maximum 65535",
  );
});

/**
 * draft-ietf-moq-transport-23 §6.4.1 (Table 2) / §9.1:
 * 制御ストリームの先頭 varint は SETUP メッセージの Type 0x2F00 そのものであり、
 * ストリーム種別を兼ねる (0x2F00 はワイヤに 1 回だけ現れる)。
 * WebTransport の read() はチャンク境界を保証しないため、先頭 varint が 1 バイトずつ
 * 分割して届いても全体をバッファして SETUP を 1 通だけ読めることを検証する。
 */
test("initialize: 制御ストリームの先頭 varint が分割されても SETUP を 1 通読む", async () => {
  // SETUP の本文まで正しく解析されたことを、広告された Setup Option の反映で確認する
  const serverSetupPayload = encodeSetupPayload(
    createSetup({ maxAuthTokenCacheSize: 1024, moqtImplementation: false }),
  );
  const serverSetupMessage = buildServerSetupControlBytes(serverSetupPayload);
  // 先頭 2 バイト (0xaf 0x00) を 1 バイトずつ、残りを最後のチャンクで届ける
  const { transport } = createSetupExchangeTransport([
    serverSetupMessage.slice(0, 1),
    serverSetupMessage.slice(1, 2),
    serverSetupMessage.slice(2),
  ]);
  const session = new SessionImpl(transport, {});

  await session.initialize();

  assert.equal(session.peerMaxAuthTokenCacheSize, 1024n);
});

/**
 * draft-ietf-moq-transport-23 §9.1 / §6.4.1:
 * SETUP の Type・Length・本文のすべての境界をまたいでバイト列が分割されても、
 * ControlStreamReader がメッセージを組み立てて SETUP を 1 通受理する。
 */
test("initialize: SETUP の Type・Length・本文が 1 バイトずつ分割されても受理する", async () => {
  const serverSetupPayload = encodeSetupPayload(
    createSetup({ maxAuthTokenCacheSize: 1024, moqtImplementation: false }),
  );
  const serverSetupMessage = buildServerSetupControlBytes(serverSetupPayload);
  // Type の varint、Message Length の varint、本文のすべてのバイト境界で分割する
  const { transport } = createSetupExchangeTransport(
    Array.from(serverSetupMessage, (byte) => Uint8Array.of(byte)),
  );
  const session = new SessionImpl(transport, {});

  await session.initialize();

  assert.equal(session.peerMaxAuthTokenCacheSize, 1024n);
});

/**
 * draft-ietf-moq-transport-23 §9.1.8:
 * ピアの SETUP が広告した MAX_CONTROL_MESSAGE_SIZE を送信上限として保持し、
 * writer の上限を SETUP 受信後に更新する。ローカル受信上限とピア送信上限は
 * 独立して保持できる (非対称な上限)。
 */
test("initialize: ピアの MAX_CONTROL_MESSAGE_SIZE を交渉して送信上限を更新する", async () => {
  const serverSetupPayload = encodeSetupPayload(
    createSetup({ maxControlMessageSize: 131072, moqtImplementation: false }),
  );
  const { transport, sentChunks } = createSetupExchangeTransport([
    buildServerSetupControlBytes(serverSetupPayload),
  ]);
  const session = new SessionImpl(transport, {});

  await session.initialize({ maxControlMessageSize: 200000 });

  // ローカル受信上限とピア送信上限が非対称に保持される
  assert.equal(session.localMaxControlMessageSize, 200000);
  assert.equal(session.peerMaxControlMessageSize, 131072);
  assert.equal(session.controlWriter?.maxMessageSize, 131072);

  // 自 endpoint の広告値も送信した SETUP に載る
  const sentSetup = decodeSentSetupPayload(sentChunks);
  assert.equal(getSetupMaxControlMessageSize(sentSetup), 200000);

  // ピアの上限ちょうどは送信でき、1 バイト超えると拒否される
  assert.equal(session.controlWriter?.encode(0x10, new Uint8Array(131072)).length, 131072 + 4);
  assert.throws(
    () => session.controlWriter?.encode(0x10, new Uint8Array(131073)),
    "exceeds peer maximum 131072",
  );
});

/**
 * draft-ietf-moq-transport-23 §9.1.8:
 * MAX_CONTROL_MESSAGE_SIZE は 65535 以上でなければならない。ピアが最小値未満を
 * 広告した場合は Setup Option の Value が定義に一致しないため
 * MALFORMED_KEY_VALUE (0x6) でセッションを閉じる。
 */
test("initialize: ピアの MAX_CONTROL_MESSAGE_SIZE が最小値未満なら MALFORMED_KEY_VALUE で閉じる", async () => {
  // createSetup は最小値未満を拒否するため、ピアのワイヤを直接組み立てる
  const serverSetupPayload = encodeSetupPayload({
    type: MessageType.SETUP,
    parameters: [
      { type: SetupOptionType.MAX_CONTROL_MESSAGE_SIZE, value: encodeVarint(65534) },
      { type: SetupOptionType.MOQT_IMPLEMENTATION, value: new TextEncoder().encode("peer") },
    ],
  });
  const { transport, closeCalls } = createSetupExchangeTransport([
    buildServerSetupControlBytes(serverSetupPayload),
  ]);
  const session = new SessionImpl(transport, {});

  let rejected: unknown;
  try {
    await session.initialize();
  } catch (error) {
    rejected = error;
  }

  assert.instanceOf(rejected, SessionError);
  assert.equal((rejected as SessionError).code, SessionErrorCode.MALFORMED_KEY_VALUE);
  await waitForMacrotask();
  assert.equal(closeCalls.length, 1);
  assert.equal(closeCalls[0]?.closeCode, SessionErrorCode.MALFORMED_KEY_VALUE);
});

/**
 * draft-ietf-moq-transport-23 §9.1 / §9.1.8 / §12.2:
 * ピアの SETUP に MAX_CONTROL_MESSAGE_SIZE が複数あり、先頭が正常でも後続に
 * 65535 未満の値があれば MALFORMED_KEY_VALUE でセッションを閉じる。
 */
test("initialize: 正常な MAX_CONTROL_MESSAGE_SIZE の後続の不正値でも MALFORMED_KEY_VALUE で閉じる", async () => {
  const serverSetupPayload = encodeSetupPayload({
    type: MessageType.SETUP,
    parameters: [
      { type: SetupOptionType.MAX_CONTROL_MESSAGE_SIZE, value: encodeVarint(65535) },
      { type: SetupOptionType.MAX_CONTROL_MESSAGE_SIZE, value: encodeVarint(65534) },
      { type: SetupOptionType.MOQT_IMPLEMENTATION, value: new TextEncoder().encode("peer") },
    ],
  });
  const { transport, closeCalls } = createSetupExchangeTransport([
    buildServerSetupControlBytes(serverSetupPayload),
  ]);
  const session = new SessionImpl(transport, {});

  let rejected: unknown;
  try {
    await session.initialize();
  } catch (error) {
    rejected = error;
  }

  assert.instanceOf(rejected, SessionError);
  assert.equal((rejected as SessionError).code, SessionErrorCode.MALFORMED_KEY_VALUE);
  await waitForMacrotask();
  assert.equal(closeCalls.length, 1);
  assert.equal(closeCalls[0]?.closeCode, SessionErrorCode.MALFORMED_KEY_VALUE);
});

/**
 * draft-ietf-moq-transport-23 §9:
 * SETUP 自身も受信上限の対象である。ピアの SETUP が宣言した Message Length が
 * ローカル上限 (既定値 65535) を超えた場合は FIELD_LENGTH_EXCEEDED でセッションを閉じる。
 */
test("initialize: SETUP の Message Length がローカル上限を超えたら FIELD_LENGTH_EXCEEDED で閉じる", async () => {
  // 先頭の Type 0x2F00 (ストリーム種別を兼ねる) + 上限を超える Message Length
  // (本文なし) だけを流す。本文が揃う前でも宣言時点で FIELD_LENGTH_EXCEEDED になる。
  const serverControlBytes = concatUint8Arrays([
    encodeVarint(MessageType.SETUP),
    encodeVarint(65536),
  ]);
  const { transport, closeCalls } = createSetupExchangeTransport([serverControlBytes]);
  const session = new SessionImpl(transport, {});

  let rejected: unknown;
  try {
    await session.initialize();
  } catch (error) {
    rejected = error;
  }

  assert.instanceOf(rejected, SessionError);
  assert.equal((rejected as SessionError).code, SessionErrorCode.FIELD_LENGTH_EXCEEDED);
  await waitForMacrotask();
  assert.equal(closeCalls.length, 1);
  assert.equal(closeCalls[0]?.closeCode, SessionErrorCode.FIELD_LENGTH_EXCEEDED);
});

/**
 * draft-ietf-moq-transport-23 §6.3:
 * SETUP の Type 0x2F00 を受信して制御ストリームと識別した後、SETUP が完成する前に
 * FIN が届いた場合は、ピアがセッション中に制御ストリームを閉じたものとして
 * CLOSED_CONTROL_STREAM でセッションを閉じる。
 */
test("initialize: SETUP の Type 確定後に制御ストリームが FIN したら CLOSED_CONTROL_STREAM で閉じる", async () => {
  const serverSetupMessage = buildServerSetupControlBytes(
    encodeSetupPayload(createSetup({ moqtImplementation: "peer" })),
  );
  const cases: { readonly name: string; readonly bytes: Uint8Array }[] = [
    // Type の varint だけを受信した後に FIN する
    { name: "Type のみ", bytes: encodeVarint(MessageType.SETUP) },
    // SETUP の宣言 Length と本文の一部を受信した後に FIN する
    {
      name: "本文の途中まで",
      bytes: serverSetupMessage.slice(0, -1),
    },
  ];
  for (const { name, bytes } of cases) {
    const { transport, closeCalls } = createSetupExchangeTransport([bytes], {
      finishServerControl: true,
    });
    const notified: Error[] = [];
    const session = new SessionImpl(transport, {
      error: (error: Error) => {
        notified.push(error);
      },
    });

    let rejected: unknown;
    try {
      await session.initialize();
    } catch (error) {
      rejected = error;
    }

    assert.instanceOf(rejected, SessionError);
    assert.equal(
      (rejected as SessionError).code,
      SessionErrorCode.CLOSED_CONTROL_STREAM,
      `${name}: 初期化は CLOSED_CONTROL_STREAM の SessionError で失敗する`,
    );
    assert.equal(session.state, "closed", `${name}: セッションが閉じる`);
    assert.equal(
      session.controlReceiveStream?.locked,
      false,
      `${name}: reader のロックが解放される`,
    );
    await waitForCondition(() => closeCalls.length > 0, `${name}: transport.close が呼ばれる`);
    assert.equal(closeCalls.length, 1, `${name}: transport.close は 1 回だけ`);
    assert.equal(
      closeCalls[0]?.closeCode,
      SessionErrorCode.CLOSED_CONTROL_STREAM,
      `${name}: transport.close の終了コード`,
    );
    assert.equal(notified.length, 1, `${name}: error 通知は 1 回だけ`);
    assert.instanceOf(notified[0], SessionError);
    assert.equal(
      (notified[0] as SessionError).code,
      SessionErrorCode.CLOSED_CONTROL_STREAM,
      `${name}: error 通知の終了コード`,
    );
    assert.strictEqual(rejected, notified[0], `${name}: 初期化の失敗と error 通知に同じ例外を使う`);
  }
});

/**
 * draft-ietf-moq-transport-23 §6.3:
 * 制御ストリームと識別した後にピアの RESET_STREAM に該当する read 失敗が起きた場合も、
 * CLOSED_CONTROL_STREAM でセッションを閉じる。
 */
test("initialize: SETUP の Type 確定後にピアのストリームエラーで CLOSED_CONTROL_STREAM で閉じる", async () => {
  const serverSetupMessage = buildServerSetupControlBytes(
    encodeSetupPayload(createSetup({ moqtImplementation: "peer" })),
  );
  // WebTransport の WebTransportError と同じく、source: "stream" はピアの
  // ストリーム終了 (RESET_STREAM) を表す。Node のテスト環境には
  // WebTransportError が無いため、同じプロパティを持つ Error を使う。
  const cases: { readonly name: string; readonly chunks: Uint8Array[] }[] = [
    { name: "Type のみ", chunks: [encodeVarint(MessageType.SETUP)] },
    { name: "本文の途中まで", chunks: [serverSetupMessage.slice(0, -1)] },
  ];
  for (const { name, chunks } of cases) {
    const streamError = Object.assign(new Error("stream reset by peer"), { source: "stream" });
    const serverControlStream = createFailingSetupControlStream(chunks, streamError);
    const { transport, closeCalls } =
      createSetupExchangeTransportFromServerControlStream(serverControlStream);
    const notified: Error[] = [];
    const session = new SessionImpl(transport, {
      error: (error: Error) => {
        notified.push(error);
      },
    });

    let rejected: unknown;
    try {
      await session.initialize();
    } catch (error) {
      rejected = error;
    }

    assert.instanceOf(rejected, SessionError);
    assert.equal(
      (rejected as SessionError).code,
      SessionErrorCode.CLOSED_CONTROL_STREAM,
      `${name}: 初期化は CLOSED_CONTROL_STREAM の SessionError で失敗する`,
    );
    assert.equal(
      session.controlReceiveStream?.locked,
      false,
      `${name}: reader のロックが解放される`,
    );
    await waitForCondition(() => closeCalls.length > 0, `${name}: transport.close が呼ばれる`);
    assert.equal(closeCalls.length, 1, `${name}: transport.close は 1 回だけ`);
    assert.equal(closeCalls[0]?.closeCode, SessionErrorCode.CLOSED_CONTROL_STREAM);
    assert.equal(notified.length, 1, `${name}: error 通知は 1 回だけ`);
    assert.instanceOf(notified[0], SessionError);
    assert.equal((notified[0] as SessionError).code, SessionErrorCode.CLOSED_CONTROL_STREAM);
    assert.strictEqual(rejected, notified[0], `${name}: 初期化の失敗と error 通知に同じ例外を使う`);
  }
});

/**
 * WebTransport セッション全体の終了による read 失敗は、ピアが制御ストリームだけを
 * 閉じたものではないため CLOSED_CONTROL_STREAM に変換せず、元の例外を伝播する。
 */
test("initialize: WebTransport セッション終了による read 失敗は元の例外を伝播する", async () => {
  const sessionReadError = Object.assign(new Error("session closed by peer"), {
    source: "session",
  });
  const serverControlStream = createFailingSetupControlStream(
    [encodeVarint(MessageType.SETUP)],
    sessionReadError,
  );
  const { transport, closeCalls } =
    createSetupExchangeTransportFromServerControlStream(serverControlStream);
  const notified: Error[] = [];
  const session = new SessionImpl(transport, {
    error: (error: Error) => {
      notified.push(error);
    },
  });

  let rejected: unknown;
  try {
    await session.initialize();
  } catch (error) {
    rejected = error;
  }

  assert.strictEqual(rejected, sessionReadError);
  await waitForMacrotask();
  assert.equal(closeCalls.length, 0);
  assert.equal(notified.length, 0);
});

/**
 * 既に終了したセッションでは、制御ストリームの FIN を CLOSED_CONTROL_STREAM として
 * 再通知せず、これまでどおり FIN は NO_ERROR、read 失敗は元の例外で初期化を失敗させる。
 */
test("initialize: 終了済みのセッションでは制御ストリームの閉鎖を再通知しない", async () => {
  const finTransport = createSetupExchangeTransport([encodeVarint(MessageType.SETUP)], {
    finishServerControl: true,
  });
  const finNotified: Error[] = [];
  const finSession = new SessionImpl(finTransport.transport, {
    error: (error: Error) => {
      finNotified.push(error);
    },
  });
  (finSession as unknown as { sessionState: SessionState }).sessionState = "closed";

  let finRejected: unknown;
  try {
    await finSession.initialize();
  } catch (error) {
    finRejected = error;
  }

  assert.instanceOf(finRejected, SessionError);
  assert.equal((finRejected as SessionError).code, SessionErrorCode.NO_ERROR);
  await waitForMacrotask();
  assert.equal(finTransport.closeCalls.length, 0);
  assert.equal(finNotified.length, 0);

  const streamError = Object.assign(new Error("stream reset by peer"), { source: "stream" });
  const failingStream = createFailingSetupControlStream(
    [encodeVarint(MessageType.SETUP)],
    streamError,
  );
  const readTransport = createSetupExchangeTransportFromServerControlStream(failingStream);
  const readNotified: Error[] = [];
  const readSession = new SessionImpl(readTransport.transport, {
    error: (error: Error) => {
      readNotified.push(error);
    },
  });
  (readSession as unknown as { sessionState: SessionState }).sessionState = "closed";

  let readRejected: unknown;
  try {
    await readSession.initialize();
  } catch (error) {
    readRejected = error;
  }

  assert.strictEqual(readRejected, streamError);
  await waitForMacrotask();
  assert.equal(readTransport.closeCalls.length, 0);
  assert.equal(readNotified.length, 0);
});

/**
 * draft-ietf-moq-transport-23 §6.3:
 * 制御ストリームの Type を識別する前の終了は従来どおり扱い、CLOSED_CONTROL_STREAM に
 * しない。FIN では NO_ERROR の SessionError、read 失敗では元の例外で失敗させる。
 */
test("initialize: 制御ストリームの Type 確定前の終了は CLOSED_CONTROL_STREAM にしない", async () => {
  // 0x2F00 の先頭 1 バイトだけを受信した後に FIN する。Type が揃っていないため
  // 制御ストリームとして識別せず、次の受信ストリームを待つ。
  const partialType = encodeVarint(MessageType.SETUP).slice(0, 1);
  const finTransport = createSetupExchangeTransport([partialType], {
    finishServerControl: true,
    closeIncomingUnidirectionalStreams: true,
  });
  const finSession = new SessionImpl(finTransport.transport, {});

  let finRejected: unknown;
  try {
    await finSession.initialize();
  } catch (error) {
    finRejected = error;
  }

  assert.instanceOf(finRejected, SessionError);
  assert.equal((finRejected as SessionError).code, SessionErrorCode.NO_ERROR);
  await waitForMacrotask();
  assert.equal(finTransport.closeCalls.length, 0);

  const streamError = Object.assign(new Error("stream reset before type"), {
    source: "stream",
  });
  const failingStream = createFailingSetupControlStream([], streamError);
  const readTransport = createSetupExchangeTransportFromServerControlStream(failingStream);
  const readSession = new SessionImpl(readTransport.transport, {});

  let readRejected: unknown;
  try {
    await readSession.initialize();
  } catch (error) {
    readRejected = error;
  }

  assert.strictEqual(readRejected, streamError);
  await waitForMacrotask();
  assert.equal(readTransport.closeCalls.length, 0);
});

/**
 * 送信上限超過のテスト用に、65535 バイトを超える要求 payload を作る
 *
 * 仕様上有効なピア上限 (65535 以上) のままフレーミングを失敗させるため、
 * Message Parameter の length-prefixed 値に収まる大きな REGISTER トークンと
 * 長い namespace を組み合わせる。tokenValue 65500 + token 構造 + namespace で
 * 確実に 65535 バイトを超える。
 */
const LARGE_TOKEN_NAMESPACE = ["live", "p".repeat(100)];

function largeRegisterToken(): AuthorizationToken {
  return {
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: 9n,
    tokenType: 1n,
    tokenValue: new Uint8Array(65500).fill(0x01),
  };
}

/**
 * 送信上限超過のテスト用セッションを作る (ピア上限は仕様どおり既定値 65535)
 */
function createEncodeFailureSession(): { session: SessionImpl; createdStreamCount: () => number } {
  let createdStreamCount = 0;
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    createBidirectionalStream: async () => {
      createdStreamCount++;
      throw new Error("呼ばれてはいけない処理が呼ばれた");
    },
  } as unknown as WebTransport;
  const session = new SessionImpl(transport, {});
  // REGISTER の予約が成立する上限を広告済みの状態にする
  session.peerMaxAuthTokenCacheSize = 200000n;
  // initialize() を経由しないため、既定上限 65535 の writer を明示的に用意する
  session.controlWriter = new ControlStreamWriter();
  return { session, createdStreamCount: () => createdStreamCount };
}

/**
 * draft-ietf-moq-transport-23 §9:
 * 送信する制御メッセージの Message Length がピアの MAX_CONTROL_MESSAGE_SIZE を
 * 超える場合、フレーミング (ControlStreamWriter.encode) で送信前に失敗する。
 * フレーミングは Promise の作成より前の同期部で行うため、双方向ストリームを開かず、
 * REGISTER のトークン予約も pending の登録もしないまま失敗することを検証する。
 */
test("subscribe: ピアの MAX_CONTROL_MESSAGE_SIZE を超える送信前の失敗で pending と予約を残さない", async () => {
  const { session, createdStreamCount } = createEncodeFailureSession();
  const token = largeRegisterToken();

  let rejected: unknown;
  try {
    await session.subscribe(
      LARGE_TOKEN_NAMESPACE,
      "video",
      { object: () => {} },
      {
        authorizationToken: token,
      },
    );
  } catch (error) {
    rejected = error;
  }

  // フレーミングで失敗したことを確認する (ストリーム作成より前)
  assert.isDefined(rejected);
  assert.instanceOf(rejected, Error);
  assert.isTrue((rejected as Error).message.includes("exceeds peer maximum 65535"));
  assert.equal(createdStreamCount(), 0);
  // 同期部で失敗するため、REGISTER の予約も pending の登録もしていない
  assert.equal(session.pendingSubscribe.size, 0);
  assert.equal(session.peerRegisteredAuthTokenSize, 0n);
});

/**
 * draft-ietf-moq-transport-23 §9:
 * PUBLISH でも送信上限超過は同期部のフレーミングで送信前に失敗し、トークンの予約も
 * pending の登録もせず、双方向ストリームも開かない。
 */
test("publish: ピアの MAX_CONTROL_MESSAGE_SIZE を超える送信前の失敗で pending と予約を残さない", async () => {
  const { session, createdStreamCount } = createEncodeFailureSession();
  const token = largeRegisterToken();

  let rejected: unknown;
  try {
    await session.publish(LARGE_TOKEN_NAMESPACE, "video", {}, { authorizationToken: token });
  } catch (error) {
    rejected = error;
  }

  assert.isDefined(rejected);
  assert.instanceOf(rejected, Error);
  assert.isTrue((rejected as Error).message.includes("exceeds peer maximum 65535"));
  assert.equal(createdStreamCount(), 0);
  assert.equal(session.pendingPublish.size, 0);
  assert.equal(session.peerRegisteredAuthTokenSize, 0n);
});

/**
 * draft-ietf-moq-transport-23 §9:
 * FETCH でも送信上限超過は同期部のフレーミングで送信前に失敗し、トークンの予約も
 * pending の登録もせず、双方向ストリームも開かない。
 */
test("fetch: ピアの MAX_CONTROL_MESSAGE_SIZE を超える送信前の失敗で pending と予約を残さない", async () => {
  const { session, createdStreamCount } = createEncodeFailureSession();
  const token = largeRegisterToken();

  let rejected: unknown;
  try {
    await session.fetch(
      LARGE_TOKEN_NAMESPACE,
      "video",
      { filter: { startGroup: 0n, startObject: 0n }, authorizationToken: token },
      { object: () => {} },
    );
  } catch (error) {
    rejected = error;
  }

  assert.isDefined(rejected);
  assert.instanceOf(rejected, Error);
  assert.isTrue((rejected as Error).message.includes("exceeds peer maximum 65535"));
  assert.equal(createdStreamCount(), 0);
  assert.equal(session.pendingFetch.size, 0);
  assert.equal(session.peerRegisteredAuthTokenSize, 0n);
});

/**
 * draft-ietf-moq-transport-23 §9:
 * TRACK_STATUS でも送信上限超過は同期部のフレーミングで送信前に失敗し、トークンの予約も
 * pending の登録もせず、双方向ストリームも開かない。
 */
test("trackStatus: ピアの MAX_CONTROL_MESSAGE_SIZE を超える送信前の失敗で pending と予約を残さない", async () => {
  const { session, createdStreamCount } = createEncodeFailureSession();
  const token = largeRegisterToken();

  let rejected: unknown;
  try {
    await session.trackStatus(LARGE_TOKEN_NAMESPACE, "video", { authorizationToken: token });
  } catch (error) {
    rejected = error;
  }

  assert.isDefined(rejected);
  assert.instanceOf(rejected, Error);
  assert.isTrue((rejected as Error).message.includes("exceeds peer maximum 65535"));
  assert.equal(createdStreamCount(), 0);
  assert.equal(session.pendingTrackStatus.size, 0);
  assert.equal(session.peerRegisteredAuthTokenSize, 0n);
});

/**
 * draft-ietf-moq-transport-23 §9.1.8:
 * ローカルに指定する MAX_CONTROL_MESSAGE_SIZE が 65535 未満、または安全な整数で
 * ない場合は、制御ストリームを開く前に初期化を失敗させる (公開設定の誤り)。
 * WebTransport 接続を開いた後に検出すると、connect() が reject しても接続が
 * 残るため、initialize の先頭で検証する。
 */
test("initialize: ローカルの MAX_CONTROL_MESSAGE_SIZE が最小値未満なら制御ストリームを開かずに失敗する", async () => {
  const session = createSessionImpl();
  let rejected: unknown;
  try {
    await session.initialize({ maxControlMessageSize: 65534 });
  } catch (error) {
    rejected = error;
  }

  assert.instanceOf(rejected, Error);
  assert.isTrue((rejected as Error).message.includes("maxControlMessageSize"));
  // 制御ストリームを開く前 (initialize の冒頭) で失敗するため、状態は connected のまま
  assert.equal(session.state, "connected");
});

/**
 * draft-ietf-moq-transport-23 §8.3 / §9.1.8:
 * MAX_CONTROL_MESSAGE_SIZE の Length 0 は vi64 として解釈できない Value であり、
 * SETUP のデコード検証で MALFORMED_KEY_VALUE (0x6) としてセッションを閉じる。
 */
test("initialize: 空の MAX_CONTROL_MESSAGE_SIZE で MALFORMED_KEY_VALUE として閉じる", async () => {
  const serverSetupPayload = encodeSetupPayload({
    type: MessageType.SETUP,
    parameters: [{ type: SetupOptionType.MAX_CONTROL_MESSAGE_SIZE, value: new Uint8Array(0) }],
  });
  const { transport, closeCalls } = createSetupExchangeTransport([
    buildServerSetupControlBytes(serverSetupPayload),
  ]);
  const session = new SessionImpl(transport, {});

  let rejected: unknown;
  try {
    await session.initialize();
  } catch (error) {
    rejected = error;
  }

  assert.instanceOf(rejected, SessionError);
  assert.equal((rejected as SessionError).code, SessionErrorCode.MALFORMED_KEY_VALUE);
  await waitForMacrotask();
  assert.equal(closeCalls.length, 1);
  assert.equal(closeCalls[0]?.closeCode, SessionErrorCode.MALFORMED_KEY_VALUE);
});

/**
 * draft-ietf-moq-transport-23 §9:
 * 制御ストリームの受信ループでも、Message Length がローカル上限
 * (既定値 65535) を超えたら FIELD_LENGTH_EXCEEDED でセッションを閉じる。
 * 本文が揃う前の宣言時点で判定する。error コールバックの通知だけでなく、
 * セッションが閉じ、そのコードが peer に伝わることまで検証する。
 */
test("startControlMessageLoop: ローカル上限を超える制御メッセージで FIELD_LENGTH_EXCEEDED で閉じる", async () => {
  const ctx = createControlLoopContext(20);
  ctx.start();
  // Type 0x10 + Message Length 65536 (vi64 の [0xc1, 0x00, 0x00]) を本文なしで流す
  ctx.enqueue(new Uint8Array([0x10, 0xc1, 0x00, 0x00]));
  await waitForMacrotask();

  assert.isDefined(ctx.sessionError.current);
  assert.instanceOf(ctx.sessionError.current, SessionError);
  assert.equal(
    (ctx.sessionError.current as SessionError).code,
    SessionErrorCode.FIELD_LENGTH_EXCEEDED,
  );
  // MUST のセッション終了まで到達していること (通知だけでは通らない)
  assert.equal(ctx.session.state, "closed");
  assert.equal(ctx.closeCalls.length, 1);
  assert.equal(ctx.closeCalls[0]?.closeCode, SessionErrorCode.FIELD_LENGTH_EXCEEDED);
});

/**
 * draft-ietf-moq-transport-23 §9:
 * FIELD_LENGTH_EXCEEDED の処理ヘルパーの契約を検証する。
 * セッションを閉じるのは connected のときの 1 回だけだが、戻り値は閉鎖済みでも
 * 「FLE として処理済み」を返す (呼び出し側を汎用 close 経路へフォールバックさせず、
 * error コールバックの二重通知を防ぐ)。
 */
test("sessionHandleFieldLengthExceeded: FLE は閉鎖済みでも処理済みとして扱う", () => {
  const closedWith: SessionError[] = [];
  let state: "connected" | "closed" = "connected";
  const session = {
    get sessionState() {
      return state;
    },
  };
  const closeWithError = (error: SessionError): void => {
    closedWith.push(error);
    state = "closed";
  };
  const fieldLengthExceeded = new SessionError(
    "control message too long",
    SessionErrorCode.FIELD_LENGTH_EXCEEDED,
  );

  // 1 回目は同じエラーでセッションを閉じる
  assert.isTrue(sessionHandleFieldLengthExceeded(session, closeWithError, fieldLengthExceeded));
  assert.equal(closedWith.length, 1);
  assert.equal(closedWith[0], fieldLengthExceeded);
  // 閉鎖済みでも「処理済み」を返し、呼び出し側を汎用の close 経路へ
  // フォールバックさせない (error コールバックの二重通知を防ぐ)
  assert.isTrue(sessionHandleFieldLengthExceeded(session, closeWithError, fieldLengthExceeded));
  assert.equal(closedWith.length, 1);

  // FIELD_LENGTH_EXCEEDED 以外のエラーでは閉じない
  state = "connected";
  const protocolViolation = new SessionError(
    "protocol violation",
    SessionErrorCode.PROTOCOL_VIOLATION,
  );
  assert.isFalse(sessionHandleFieldLengthExceeded(session, closeWithError, protocolViolation));
  // SessionError でない値でも閉じない
  assert.isFalse(sessionHandleFieldLengthExceeded(session, closeWithError, new Error("boom")));
  assert.equal(closedWith.length, 1);
});

/**
 * draft-ietf-moq-transport-23 §3.2.2 (Gaps in a Fetch Stream) / §12.1 条件 10:
 * "Gaps at the end of a stream are only detectable when the stream is terminated
 *  by a FIN."
 * Range Filter を含まない FETCH 応答が FIN で終わったとき、最後にシリアライズ
 * された位置から End Location までのマークされていない範囲は存在しない Object を
 * 示す。同じ Track の別経路で受信済みの Object がその範囲に含まれる場合、
 * malformed Track として同一 Track の購読 / FETCH を cancel し、セッションは
 * 閉じない。
 */
test("Fetch データストリーム: FIN 時の末尾 gap が受信済み Object と矛盾すると Track を cancel する", async () => {
  const ctx = createDataStreamFinContext();
  const requestId = 1n;
  const errorCallbackErrors: Error[] = [];
  const fetcher = new FetcherImpl(
    ["live"],
    "video",
    requestId,
    () => {},
    () => {},
    (error) => {
      errorCallbackErrors.push(error);
    },
  );
  fetcher.setGroupOrder(GroupOrder.ASCENDING);
  fetcher.setFetchRequestRange({
    startLocation: { group: 10n, object: 0n },
    endLocation: { group: 10n, object: 9n },
  });
  fetcher.setFetchRequestRangeFiltersPresent(false);
  // FETCH_OK の受理で確定する End Location (通常のセッションでは
  // resolveFetchResponseEndLocation が設定する値)
  fetcher.setFetchOkInfo({ group: 10n, object: 9n }, []);
  // fetch() 実装と同じ挙動になるよう onCancel を bidiCancelFetch に配線する
  // (cancel で fetchers から削除される経路を実セッションと同じにする)
  fetcher.onCancel = async () => {
    await bidiCancelFetch(asBidiSessionInternal(ctx.session), fetcher);
  };
  ctx.internal.fetchers.set(requestId, fetcher);

  // 同じ Track の購読経路で Object (Group 10, Object 7) を先に受信済みにしておく
  const trackKey = fetcher.getFullTrackNameKey();
  assertNoPriorIdGapTrackViolation(
    { trackingByTrack: ctx.internal.priorGapTrackingByTrack, trackKey },
    10n,
    7n,
    undefined,
  );

  // FETCH 応答: Group 10 / Object 0 の 1 件だけで FIN する
  const first: FetchObjectFields = {
    serializationFlags: createFirstFetchObjectFlags(),
    groupId: 10n,
    subgroupId: 1n,
    objectId: 0n,
    publisherPriority: 100,
    payloadLength: 0n,
  };
  const headerBytes = encodeFetchHeader({ type: FetchHeaderType, requestId });
  const fieldsBytes = encodeFetchObjectFields(first);

  const handlePromise = ctx.run();
  ctx.enqueue(concatUint8Arrays([headerBytes, fieldsBytes]));
  ctx.fin();
  await handlePromise;

  // セッションは閉じず、fetcher の error コールバックへ MalformedTrackError が届く
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(errorCallbackErrors.length, 1);
  assert.instanceOf(errorCallbackErrors[0], MalformedTrackError);
  // 対象 Track の FETCH は状態を破棄して cancel される
  assert.equal(ctx.internal.fetchers.size, 0);
});

// ============================================================================
// Subgroup Header の END_OF_GROUP ビット + FIN による Group 終端の追跡
// draft-ietf-moq-transport-23 §12.1 条件 4 / §2.1.2 / §3.2.2
// ============================================================================

/**
 * END_OF_GROUP ビット付き Subgroup データストリームのバイト列を構築する
 *
 * draft-ietf-moq-transport-23 §11.3.1: END_OF_GROUP ビットは、その Subgroup が
 * Group の最大 Object を含むことを示し、FIN で終わった時点で Group の最終 Object
 * が確定する。Object ID Delta は先頭 Object が絶対値、以降は前の Object との差 -
 * 1 である。
 *
 * @param objectIds - 配送する Object ID の列 (昇順)。空配列は Object 0 件。
 */
function buildEndOfGroupSubgroupStreamBytes(
  trackAlias: bigint,
  groupId: bigint,
  subgroupId: bigint,
  objectIds: readonly bigint[],
): Uint8Array {
  const headerType = SubgroupHeaderType.EXPLICIT;
  const parts: Uint8Array[] = [
    encodeSubgroupHeader({
      type: headerType,
      trackAlias,
      groupId,
      subgroupId,
      publisherPriority: 128,
      firstObject: false,
      endOfGroup: true,
    }),
  ];
  let previousObjectId: bigint | undefined;
  for (const objectId of objectIds) {
    const objectIdDelta =
      previousObjectId === undefined ? objectId : objectId - previousObjectId - 1n;
    parts.push(encodeObjectFields(objectIdDelta, 0n, headerType, ObjectStatus.NORMAL));
    previousObjectId = objectId;
  }
  return concatUint8Arrays(parts);
}

test("別 Alias でも同じ Track の Subgroup の優先度と FIN の最終 Object を照合する", async () => {
  const cases = [
    { nextId: 6n, priority: 127, expected: /subgroup.*priority/, received: [8n] },
    { nextId: 9n, priority: 128, expected: /exceeds final object.*subgroup/, received: [8n] },
    { nextId: 6n, priority: 128, expected: /different final object.*subgroup/, received: [8n, 6n] },
    {
      nextId: 6n,
      priority: 128,
      resetFirst: true,
      expected: /final object.*precedes received object/,
      received: [8n, 6n],
    },
    { nextId: 9n, priority: 128, resetFirst: true, received: [8n, 9n] },
    { nextId: 8n, priority: 128, received: [8n, 8n] },
    { nextId: 9n, priority: 127, nextGroup: 11n, received: [8n, 9n] },
  ];

  for (const { nextId, priority, expected, received, resetFirst, nextGroup } of cases) {
    const ctx = createDataStreamFinContext();
    const delivered: bigint[] = [];
    const errors: Error[] = [];
    // §2.2 / §12.1: Alias が異なっても同じ Full Track Name は同じ Subgroup 履歴を使う。
    for (const alias of [7n, 9n]) {
      const subscriber = new SubscriberImpl(
        ["live"],
        "video",
        alias,
        alias,
        (object) => delivered.push(object.objectId),
        undefined,
        undefined,
        (error) => errors.push(error),
      );
      ctx.internal.subscribersByAlias.set(alias, [subscriber]);
    }

    const send = async (
      stream: DataStreamHandle,
      alias: bigint,
      groupId: bigint,
      id: bigint,
      priority: number,
      reset = false,
    ) => {
      const run = stream.run();
      stream.enqueue(
        buildSingleObjectSubgroupStreamBytes({
          trackAlias: alias,
          groupId,
          subgroupId: 4n,
          objectId: id,
          status: ObjectStatus.NORMAL,
          publisherPriority: priority,
        }),
      );
      if (reset) {
        // 完成した Object を受信した後の RESET は終端を確定させない。
        await waitForMacrotask();
        stream.reset(Object.assign(new Error("配信元がリセットした"), { source: "stream" }));
      } else {
        stream.fin();
      }
      await run;
    };

    await send(ctx, 7n, 10n, 8n, 128, resetFirst);
    await send(ctx.openStream(), 9n, nextGroup ?? 10n, nextId, priority);
    assert.deepEqual(delivered, received);
    if (expected === undefined) {
      assert.isEmpty(errors);
    } else {
      assert.lengthOf(errors, 2);
      for (const error of errors) {
        assert.instanceOf(error, MalformedTrackError);
        assert.match(error.message, expected);
      }
    }
    assert.isUndefined(ctx.sessionError.current);
    assert.equal(ctx.session.state, "connected");
  }
});

/**
 * draft-ietf-moq-transport-23 §12.1 条件 4:
 * "The final Object in a Group is ... the last Object before a FIN in a Subgroup
 *  which has the END_OF_GROUP bit set."
 * END_OF_GROUP ビット付き Subgroup を FIN で閉じると Group の最終 Object が確定し、
 * それより後は Group に存在しない。同じ Track の別 Subgroup で後続 Object を
 * 受信すると malformed Track として購読を cancel し、セッションは閉じない。
 */
test("Subgroup データストリーム: END_OF_GROUP ビット付き FIN の後の Object で Track を cancel する", async () => {
  const ctx = createDataStreamFinContext();
  let delivered = 0;
  let notified: Error | undefined;
  const subscriber = new SubscriberImpl(
    ["live"],
    "video",
    1n,
    7n,
    () => {
      delivered++;
    },
    undefined,
    undefined,
    (error) => {
      notified = error;
    },
  );
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  // 1 本目: Group 10 の Object 5 を最終 Object として FIN で閉じる
  const firstPromise = ctx.run();
  ctx.enqueue(buildEndOfGroupSubgroupStreamBytes(7n, 10n, 1n, [5n]));
  ctx.fin();
  await firstPromise;
  assert.equal(delivered, 1);
  assert.isUndefined(notified);
  // FIN 時点で Group の最終 Object が非存在通知として記録されている
  const trackKey = subscriber.getFullTrackNameKey();
  assert.isTrue(ctx.internal.priorGapTrackingByTrack.has(trackKey));

  // 2 本目: 別 Subgroup で最終 Object の次の Object 6 を受信する
  const second = ctx.openStream();
  const secondPromise = second.run();
  second.enqueue(
    buildSingleObjectSubgroupStreamBytes({
      trackAlias: 7n,
      groupId: 10n,
      subgroupId: 2n,
      objectId: 6n,
      status: ObjectStatus.NORMAL,
    }),
  );
  second.fin();
  await secondPromise;

  // malformed として購読を cancel し、セッションは閉じない
  assert.equal(delivered, 1);
  assert.instanceOf(notified, MalformedTrackError);
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(subscriber.state, "closed");
  assert.equal((ctx.internal.subscribersByAlias.get(7n) ?? []).length, 0);
  // 購読が尽きたため Track 単位の追跡状態も残らない
  assert.isFalse(ctx.internal.priorGapTrackingByTrack.has(trackKey));
});

/**
 * draft-ietf-moq-transport-23 §12.1 条件 4:
 * END_OF_GROUP ビット付きでも Object を 1 件も受信していない stream では、FIN を
 * 観測しても Group の最終 Object を定められない。したがって非存在範囲を記録せず、
 * 同じ Group の Object を後から受信しても拒否しない。
 */
test("Subgroup データストリーム: Object の無い END_OF_GROUP ビット付き FIN は非存在を記録しない", async () => {
  const ctx = createDataStreamFinContext();
  let delivered = 0;
  let notified: Error | undefined;
  const subscriber = new SubscriberImpl(
    ["live"],
    "video",
    1n,
    7n,
    () => {
      delivered++;
    },
    undefined,
    undefined,
    (error) => {
      notified = error;
    },
  );
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);
  const trackKey = subscriber.getFullTrackNameKey();

  // 1 本目: END_OF_GROUP ビット付きヘッダーだけを送って FIN する (Object 0 件)
  const firstPromise = ctx.run();
  ctx.enqueue(buildEndOfGroupSubgroupStreamBytes(7n, 10n, 1n, []));
  ctx.fin();
  await firstPromise;
  // 最終 Object が定まらないため、非存在範囲も追跡エントリも作られない
  assert.equal(delivered, 0);
  assert.isUndefined(notified);
  assert.isFalse(ctx.internal.priorGapTrackingByTrack.has(trackKey));

  // 2 本目: 同じ Group の Object 5 は正当に受理される
  const second = ctx.openStream();
  const secondPromise = second.run();
  second.enqueue(
    buildSingleObjectSubgroupStreamBytes({
      trackAlias: 7n,
      groupId: 10n,
      subgroupId: 2n,
      objectId: 5n,
      status: ObjectStatus.NORMAL,
    }),
  );
  second.fin();
  await secondPromise;

  assert.equal(delivered, 1);
  assert.isUndefined(notified);
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(subscriber.state, "active");
});

/**
 * draft-ietf-moq-transport-23 §12.1 条件 4:
 * END_OF_GROUP ビット付き Subgroup の FIN で確定するのは「最後に受信した Object が
 * Group の最終 Object」である。FIN までに受信した Object は最終 Object 以前の
 * 位置であり正当に受理され、非存在範囲は最終 Object より後に限られる。
 */
test("Subgroup データストリーム: END_OF_GROUP ビット付き FIN は最終 Object より後だけを非存在にする", async () => {
  const ctx = createDataStreamFinContext();
  let delivered = 0;
  let notified: Error | undefined;
  const subscriber = new SubscriberImpl(
    ["live"],
    "video",
    1n,
    7n,
    () => {
      delivered++;
    },
    undefined,
    undefined,
    (error) => {
      notified = error;
    },
  );
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);

  // 1 本目: Group 10 の Object 5 と 7 を配送して FIN。最終 Object は 10:7
  const firstPromise = ctx.run();
  ctx.enqueue(buildEndOfGroupSubgroupStreamBytes(7n, 10n, 1n, [5n, 7n]));
  ctx.fin();
  await firstPromise;
  // FIN までに受信した Object は正当に受理される
  assert.equal(delivered, 2);
  assert.isUndefined(notified);

  // 2 本目: 最終 Object より前の Object 6 は別 Subgroup でも受理される
  const second = ctx.openStream();
  const secondPromise = second.run();
  second.enqueue(
    buildSingleObjectSubgroupStreamBytes({
      trackAlias: 7n,
      groupId: 10n,
      subgroupId: 2n,
      objectId: 6n,
      status: ObjectStatus.NORMAL,
    }),
  );
  second.fin();
  await secondPromise;
  assert.equal(delivered, 3);
  assert.isUndefined(notified);
  assert.equal(subscriber.state, "active");

  // 3 本目: 最終 Object より後の Object 8 は malformed として購読を cancel する
  const third = ctx.openStream();
  const thirdPromise = third.run();
  third.enqueue(
    buildSingleObjectSubgroupStreamBytes({
      trackAlias: 7n,
      groupId: 10n,
      subgroupId: 3n,
      objectId: 8n,
      status: ObjectStatus.NORMAL,
    }),
  );
  third.fin();
  await thirdPromise;

  assert.equal(delivered, 3);
  assert.instanceOf(notified, MalformedTrackError);
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(subscriber.state, "closed");
});

/**
 * draft-ietf-moq-transport-23 §12.1 条件 10:
 * "or is signalled as not existing after it was received"
 * END_OF_GROUP ビット付き Subgroup の FIN が確定する Group の最終 Object が、同じ
 * Track の別経路で受信済みの Object より前にある場合、終端宣言が受信済み Object を
 * 覆うため malformed Track である。FIN 時点で検出し、同一 Track の購読を cancel
 * してセッションは閉じない。
 */
test("Subgroup データストリーム: FIN の END_OF_GROUP 終端が受信済み Object を覆うと Track を cancel する", async () => {
  const ctx = createDataStreamFinContext();
  let delivered = 0;
  let notified: Error | undefined;
  const subscriber = new SubscriberImpl(
    ["live"],
    "video",
    1n,
    7n,
    () => {
      delivered++;
    },
    undefined,
    undefined,
    (error) => {
      notified = error;
    },
  );
  ctx.internal.subscribersByAlias.set(7n, [subscriber]);
  const trackKey = subscriber.getFullTrackNameKey();

  // 1 本目: EOG ビットなしの Subgroup で Group 10 の Object 7 を先に受信する
  const firstPromise = ctx.run();
  ctx.enqueue(
    buildSingleObjectSubgroupStreamBytes({
      trackAlias: 7n,
      groupId: 10n,
      subgroupId: 1n,
      objectId: 7n,
      status: ObjectStatus.NORMAL,
    }),
  );
  ctx.fin();
  await firstPromise;
  assert.equal(delivered, 1);
  assert.isUndefined(notified);

  // 2 本目: END_OF_GROUP ビット付き Subgroup で Object 5 を配送して FIN する。
  // 最終 Object は 10:5 となり、受信済みの 10:7 を覆う
  const second = ctx.openStream();
  const secondPromise = second.run();
  second.enqueue(buildEndOfGroupSubgroupStreamBytes(7n, 10n, 2n, [5n]));
  second.fin();
  await secondPromise;

  // malformed として購読を cancel し、セッションは閉じない
  assert.equal(delivered, 2);
  assert.instanceOf(notified, MalformedTrackError);
  assert.isUndefined(ctx.sessionError.current);
  assert.equal(ctx.session.state, "connected");
  assert.equal(subscriber.state, "closed");
  assert.equal((ctx.internal.subscribersByAlias.get(7n) ?? []).length, 0);
  // 購読が尽きたため Track 単位の追跡状態も残らない
  assert.isFalse(ctx.internal.priorGapTrackingByTrack.has(trackKey));
});

// ============================================================================
// SUBSCRIBE 初期 fill の Group Order 確定
// draft-ietf-moq-transport-23 §9.19.8 / §10.5 / §11.4.1.1
// ============================================================================

/**
 * SUBSCRIBE 応答と初期 fill を実ストリームで駆動するコンテキストを構築する
 *
 * SUBSCRIBE の送信には制御ストリームの writer が必要なため、initialize() を
 * 経由しないテストでは controlWriter を注入する。応答の双方向ストリームは
 * 実 W3C ストリーム (ReadableStream + WritableStream) で構成し、テスト側が
 * SUBSCRIBE_OK を任意のタイミングで流せるようにする。
 */
function createSubscribeFillContext(): {
  session: SessionImpl;
  subscribeResponseController: ReadableStreamDefaultController<Uint8Array>;
} {
  let subscribeResponseController!: ReadableStreamDefaultController<Uint8Array>;
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      subscribeResponseController = controller;
    },
  });
  const writable = new WritableStream<Uint8Array>();
  const transport = {
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    createBidirectionalStream: async (): Promise<WebTransportBidirectionalStream> =>
      ({ readable, writable }) as unknown as WebTransportBidirectionalStream,
  } as unknown as WebTransport;
  const session = new SessionImpl(transport, {});
  // SUBSCRIBE の書き込みは controlWriter のフレーミングを使う
  (session as unknown as { controlWriter: ControlStreamWriter }).controlWriter =
    new ControlStreamWriter();
  return { session, subscribeResponseController };
}

/**
 * draft-ietf-moq-transport-23 §9.19.8 / §10.5 / §11.4.1.1:
 * SUBSCRIBE で GROUP_ORDER を省略した場合、Group Order は SUBSCRIBE_OK の
 * Track Properties (DEFAULT_PUBLISHER_GROUP_ORDER) で決まる。SUBSCRIBE_OK より
 * 先に fill fetch ストリームが届いても、確定前にデコードしてはならない。
 *
 * buildGroupOrderProbeFetchStream は 2 件目の Group ID を Descending では 7、
 * Ascending では 13 と復号するワイヤである。fill を先に流してから Descending を
 * 通知し、配送された Group ID が 10 → 7 になることで確定待ちと復号の配線を
 * 1 本のストリームで検証する。
 */
test.each([
  { finBeforeOk: false, timing: "未到着" },
  { finBeforeOk: true, timing: "応答より先に到着" },
])(
  "subscribe: 先行する fill を Descending で復号する (FIN が $timing)",
  async ({ finBeforeOk }) => {
    const { session, subscribeResponseController } = createSubscribeFillContext();
    const received: MoqtObject[] = [];
    // SUBSCRIBE_OK まで解決しない Promise のため、意図しない reject を
    // unhandled rejection にしないよう catch を付ける
    const subscribePromise = session.subscribe(
      ["live"],
      "video",
      {
        object: (object) => {
          received.push(object);
        },
      },
      {
        // FILL_PARAMETERS 内にも SUBSCRIBE にも GROUP_ORDER を指定しない。
        // publisher の既定が Descending であることは SUBSCRIBE_OK で初めて分かる
        fill: { filter: { startGroup: 10n, startObject: 0n } },
      },
    );
    subscribePromise.catch(() => {});

    // SUBSCRIBE の送信と保留登録を待つ
    await waitForMacrotask();
    assert.equal(session.pendingSubscribe.size, 1);
    const requestId = [...session.pendingSubscribe.keys()][0];
    if (requestId === undefined) {
      assert.fail("SUBSCRIBE の Request ID が登録されていない");
    }

    // SUBSCRIBE_OK より先に fill fetch ストリームを流す
    let fillController!: ReadableStreamDefaultController<Uint8Array>;
    const fillReadable = new ReadableStream<Uint8Array>({
      start(controller) {
        fillController = controller;
      },
    });
    const fillRun = session.handleIncomingStream(fillReadable);
    fillController.enqueue(buildGroupOrderProbeFetchStream(requestId));
    if (finBeforeOk) fillController.close();
    await waitForMacrotask();

    // Group Order が未確定のため、まだ 1 件もデコード・配送しない
    assert.equal(received.length, 0);
    const pendingTarget = session.fillFetchTargets.get(requestId);
    assert.isDefined(pendingTarget);
    assert.isDefined(pendingTarget?.groupOrderWaiter);

    // SUBSCRIBE_OK で DEFAULT_PUBLISHER_GROUP_ORDER = Descending (0x02) を通知する
    subscribeResponseController.enqueue(
      new ControlStreamWriter().encode(
        MessageType.SUBSCRIBE_OK,
        encodeSubscribeOkPayload({
          type: MessageType.SUBSCRIBE_OK,
          trackAlias: 1n,
          parameters: [],
          trackProperties: [{ id: TrackPropertyId.DEFAULT_PUBLISHER_GROUP_ORDER, value: 0x02n }],
        }),
      ),
    );
    const subscriber = await subscribePromise;
    // 確定したら保留済みの Object を読み取り、次のチャンクや FIN を待たず配送する。
    await waitForMacrotask();

    // Descending の式 (prior - (delta + 1)) で Group 10 → 7 の順に復号される
    assert.equal(received.length, 2);
    assert.equal(received[0]?.groupId, 10n);
    assert.equal(received[1]?.groupId, 7n);
    assert.isTrue(received.every((object) => object.fillDelivered === true));
    // 確定後は待機状態を残さない (後続の fill ストリームは即座に復号できる)
    assert.isUndefined(session.fillFetchTargets.get(requestId)?.groupOrderWaiter);

    // FIN は fill 完了であり、購読は継続する (§3.4.1)
    if (!finBeforeOk) fillController.close();
    await fillRun;
    assert.equal(session.state, "connected");
    assert.isUndefined(session.fillFetchTargets.get(requestId));
    assert.equal(subscriber.state, "active");
  },
);

/**
 * draft-ietf-moq-transport-23 §3.4.1 / §9.4:
 * fill ストリームが先に届いたまま SUBSCRIBE が REQUEST_ERROR で失敗した場合、
 * Group Order は永久に確定しない。待機を失敗で解決して fill ストリームを cancel
 * し、購読の失敗とセッションの継続を保つことを検証する。
 */
test("subscribe: fill 待機中に SUBSCRIBE が失敗すると待機を解除して fill を cancel する", async () => {
  const { session, subscribeResponseController } = createSubscribeFillContext();
  const received: MoqtObject[] = [];
  const subscribePromise = session.subscribe(
    ["live"],
    "video",
    {
      object: (object) => {
        received.push(object);
      },
    },
    {
      fill: { filter: { startGroup: 10n, startObject: 0n } },
    },
  );
  const subscribeResult = subscribePromise.then(
    () => undefined,
    (error: unknown) => error,
  );

  await waitForMacrotask();
  const requestId = [...session.pendingSubscribe.keys()][0];
  if (requestId === undefined) {
    assert.fail("SUBSCRIBE の Request ID が登録されていない");
  }

  // fill fetch ストリームを先に流し、cancel の理由を観測できるようにする
  const fillCancelReasons: unknown[] = [];
  let fillController!: ReadableStreamDefaultController<Uint8Array>;
  const fillReadable = new ReadableStream<Uint8Array>({
    start(controller) {
      fillController = controller;
    },
    cancel(reason) {
      fillCancelReasons.push(reason);
    },
  });
  const fillRun = session.handleIncomingStream(fillReadable);
  fillController.enqueue(buildGroupOrderProbeFetchStream(requestId));
  await waitForMacrotask();
  assert.equal(received.length, 0);

  // SUBSCRIBE の失敗を REQUEST_ERROR で通知する
  subscribeResponseController.enqueue(
    new ControlStreamWriter().encode(
      MessageType.REQUEST_ERROR,
      encodeRequestErrorPayload({
        type: MessageType.REQUEST_ERROR,
        errorCode: BigInt(RequestErrorCode.NOT_SUPPORTED),
        reasonPhrase: "not supported",
        retryInterval: 0n,
      }),
    ),
  );
  const subscribeError = await subscribeResult;
  assert.instanceOf(subscribeError, RequestError);
  await fillRun;

  // fill は 1 件も配送せず cancel され、購読の失敗だけが通知される
  assert.equal(received.length, 0);
  assert.equal(fillCancelReasons.length, 1);
  assert.isTrue(String(fillCancelReasons[0]).includes("unresolved fill group order"));
  assert.isUndefined(session.fillFetchTargets.get(requestId));
  // fill の cancel は購読やセッションに波及しない (§3.4.1)
  assert.equal(session.state, "connected");
});

/**
 * draft-ietf-moq-transport-23 §9.19.8 / §9.19.22:
 * INCLUDE_PROPERTIES=0 は SUBSCRIBE_OK の Track Properties を空にするため、
 * GROUP_ORDER を省略した fill の Group Order を確定できない。送信前に
 * InvalidFilterError で拒否し、Request ID の消費も fill 関連付けの登録も
 * 起こさないことを検証する。
 */
test("subscribe: includeProperties=false と fill で GROUP_ORDER を省略すると送信前に拒否する", async () => {
  const session = createSessionImpl();
  let thrown: unknown;
  try {
    await session.subscribe(
      ["live"],
      "video",
      { object: () => {} },
      {
        fill: { filter: { startGroup: 10n, startObject: 0n } },
        includeProperties: false,
      },
    );
  } catch (error) {
    thrown = error;
  }

  assert.instanceOf(thrown, InvalidFilterError);
  assert.isTrue(thrown.message.includes("includeProperties=false"));
  // 送信前に拒否するため、Request ID も pending も fill 関連付けも残らない
  assert.equal(session.nextRequestId, 0n);
  assert.equal(session.pendingSubscribe.size, 0);
  assert.equal(session.fillFetchTargets.size, 0);
});

/**
 * リクエストストリーム上の PUBLISH_DONE を指定ロールで駆動する
 *
 * draft-ietf-moq-transport-23 §9.9 は PUBLISH_DONE を publisher が送るメッセージと
 * 定める。ロールごとの違反コードを検証するため、実ストリームと実 SessionImpl で
 * 読み取りループを起動する。
 */
function createPublishDoneRoleContext(role: "publish" | "fetch"): {
  session: SessionImpl;
  readableController: ReadableStreamDefaultController<Uint8Array>;
  readPromise: Promise<void>;
  sessionErrors: Error[];
} {
  let readableController!: ReadableStreamDefaultController<Uint8Array>;
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      readableController = controller;
    },
  });
  const writable = new WritableStream<Uint8Array>();
  const stream = { readable, writable } as unknown as WebTransportBidirectionalStream;
  const controlReader = new ControlStreamReader();
  const sessionErrors: Error[] = [];
  const session = new SessionImpl(
    { closed: new Promise<WebTransportCloseInfo>(() => {}) } as unknown as WebTransport,
    {
      error: (error) => {
        sessionErrors.push(error);
      },
    },
  );
  const requestId = 10n;
  session.requestStreams.set(requestId, {
    stream,
    writer: writable.getWriter(),
    controlReader,
  });
  const readPromise = bidiReadRequestStreamMessages(
    asBidiSessionInternal(session),
    requestId,
    stream,
    controlReader,
    role,
  );
  return { session, readableController, readPromise, sessionErrors };
}

/**
 * draft-ietf-moq-transport-23 §9.9 / §12.2:
 * PUBLISH_DONE は publisher だけが送る。fetch ロール (FETCH は subscription では
 * ない) で受信した場合は、メッセージが定義されていないストリーム上の受信として
 * UNEXPECTED_MESSAGE でセッションを閉じる。
 */
test("bidiReadRequestStreamMessages: fetch ロールの PUBLISH_DONE は UNEXPECTED_MESSAGE で閉じる", async () => {
  const { session, readableController, readPromise, sessionErrors } =
    createPublishDoneRoleContext("fetch");
  readableController.enqueue(
    new ControlStreamWriter().encode(
      MessageType.PUBLISH_DONE,
      encodePublishDonePayload({
        type: MessageType.PUBLISH_DONE,
        statusCode: BigInt(PublishDoneStatusCode.TRACK_ENDED),
        streamCount: 0n,
        reasonPhrase: "",
      }),
    ),
  );
  await readPromise;

  assert.equal(session.state, "closed");
  assert.equal(sessionErrors.length, 1);
  const sessionError = sessionErrors[0];
  if (!(sessionError instanceof SessionError)) {
    assert.fail("SessionError が通知されていない");
  }
  assert.equal(sessionError.code, SessionErrorCode.UNEXPECTED_MESSAGE);
  assert.isTrue(sessionError.message.includes("PUBLISH_DONE"));
});

/**
 * draft-ietf-moq-transport-23 §9.9 / §12.2:
 * publish ロール (自側が publisher) で subscriber から PUBLISH_DONE を受信するのは
 * ロール違反であるため ROLE_VIOLATION でセッションを閉じる。
 */
test("bidiReadRequestStreamMessages: publish ロールの PUBLISH_DONE は ROLE_VIOLATION で閉じる", async () => {
  const { session, readableController, readPromise, sessionErrors } =
    createPublishDoneRoleContext("publish");
  readableController.enqueue(
    new ControlStreamWriter().encode(
      MessageType.PUBLISH_DONE,
      encodePublishDonePayload({
        type: MessageType.PUBLISH_DONE,
        statusCode: BigInt(PublishDoneStatusCode.TRACK_ENDED),
        streamCount: 0n,
        reasonPhrase: "",
      }),
    ),
  );
  await readPromise;

  assert.equal(session.state, "closed");
  assert.equal(sessionErrors.length, 1);
  const sessionError = sessionErrors[0];
  if (!(sessionError instanceof SessionError)) {
    assert.fail("SessionError が通知されていない");
  }
  assert.equal(sessionError.code, SessionErrorCode.ROLE_VIOLATION);
  assert.isTrue(sessionError.message.includes("PUBLISH_DONE"));
});
