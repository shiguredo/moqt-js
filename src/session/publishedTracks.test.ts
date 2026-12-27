/**
 * src/session/publishedTracks.ts の単体テスト
 *
 * draft-ietf-moq-transport-23 §3.6 (Subscribing to Tracks by Prefix):
 * publisher 側のデータ面 (公開済み Track registry、受信 SUBSCRIBE_TRACKS への
 * 一致判定、結果 PUBLISH、PUBLISH_SKIPPED、複数 subscription への fan-out) を、
 * 実 SessionImpl と実 W3C Streams で検証する。
 *
 * セッション・WebTransport は src/testSupport/bidi.ts のテスト用実装を使い、
 * PublisherImpl / IncomingTracksSubscriptionState は本番と同じオブジェクトを
 * 直接組み立てる。モック / スタブは使わない。
 */

import { test, assert } from "vite-plus/test";
import { SessionImpl, type ConnectCallbacks } from "../session";
import { ObjectStatus } from "../message";
import { ProtocolViolationError } from "../error";
import { reservePublishedSend } from "./publishedSendHistory";
import { ControlStreamReader, ControlStreamWriter } from "../controlStream";
import { MessageParameterType, MessageType, PublishDoneStatusCode } from "../message/types";
import { decodePublishPayload } from "../message/publish";
import { decodePublishSkippedPayload, encodeSubscribeTracksPayload } from "../message/namespace";
import {
  decodeRequestErrorPayload,
  encodeRequestErrorPayload,
  encodeRequestOkPayload,
} from "../message/session";
import { encodeRequestUpdatePayload } from "../message/subscribe";
import {
  createTrackNamespace,
  encodeLocationFilterParameter,
  encodeTrackNamespace,
  getParameterLocationValue,
  trackNamespaceToStrings,
  type Parameter,
  type RangeFilterSpec,
} from "../message/parameter";
import { decodeVarint } from "../varint";
import { ClosedSubgroupError, RequestError, RequestErrorCode } from "../error";
import {
  AuthorizationTokenAliasType,
  decodeAuthorizationToken,
  encodeAuthorizationToken,
  type AuthorizationToken,
  type AuthorizationTokenRegister,
} from "../message/authorizationToken";
import { fullTrackNameKey } from "../fullTrackName";
import { PublisherImpl } from "../publisher";
import {
  decodeObjectDatagram,
  decodeObjectFields,
  decodeSubgroupHeader,
  SubgroupHeaderType,
} from "../dataStream";
import { buildSubscribeTracksParameters } from "./params";
import {
  asBidiSessionInternal,
  asIncomingPublishSessionInternal,
  createTestBidirectionalStream,
  createTestWebTransport,
  waitForCondition,
  waitForMacrotask,
  type SubgroupStreamRecord,
  type TestBidirectionalStream,
} from "../testSupport/bidi";
import type { BidiSessionInternal } from "./bidi";
import type { IncomingTracksSubscriptionState } from "./types";
import {
  publishedTrackSendSkipped,
  publishedTracksHasMatch,
  publishedTracksOnSubscriptionAccepted,
} from "./publishedTracks";
import { incomingPublishHandleBidirectionalStream } from "./incomingPublish";
import { publishResetPublisherStream } from "./publish";

/**
 * テスト用セッションの構成
 *
 * testTransport は実 SessionImpl に渡した WebTransport の境界実装であり、
 * 生成された双方向 / 単方向ストリームの実 WritableStream の書き込みを観測する。
 */
interface PublishedTracksTestContext {
  impl: SessionImpl;
  session: BidiSessionInternal;
  testTransport: ReturnType<typeof createTestWebTransport>;
}

/**
 * 実 SessionImpl と実ストリームでテスト用セッションを構築する
 *
 * initialize() を呼ばずに controlWriter だけを設定する。requestsPublish 系は
 * controlWriter が無いとフレーミングできないため、bidi テストと同じ前提を置く。
 */
function createPublishedTracksTestContext(
  callbacks: ConnectCallbacks = {},
  unidirectionalStream?: (
    record: SubgroupStreamRecord,
  ) => WritableStream<Uint8Array> | Promise<WritableStream<Uint8Array>>,
  datagramWritable?: WritableStream<Uint8Array>,
): PublishedTracksTestContext {
  const testTransport = createTestWebTransport({
    ...(unidirectionalStream === undefined ? {} : { unidirectionalStream }),
    ...(datagramWritable === undefined ? {} : { datagramWritable }),
  });
  const impl = new SessionImpl(testTransport.transport, callbacks);
  impl.controlWriter = new ControlStreamWriter();
  return {
    impl,
    session: asBidiSessionInternal(impl),
    testTransport,
  };
}

/**
 * 双方向ストリームを添字で取り出す (存在しない場合はテスト失敗にする)
 */
function requireBidirectionalStream(
  context: PublishedTracksTestContext,
  index: number,
): TestBidirectionalStream {
  const stream = context.testTransport.bidirectionalStreams[index];
  if (stream === undefined) {
    throw new Error(
      `双方向ストリーム ${index} が存在しない: 生成数 ${context.testTransport.bidirectionalStreams.length}`,
    );
  }
  return stream;
}

/**
 * 実 WritableStream に書かれた制御メッセージ列をデコードする
 *
 * 書き込みはメッセージ単位で行われるため、到着順に連結して ControlStreamReader へ
 * 渡せばフレーミング済みのメッセージ列になる。
 */
function decodeWrittenMessages(stream: TestBidirectionalStream): {
  type: number;
  payload: Uint8Array;
}[] {
  if (stream.written.length === 0) {
    return [];
  }
  const totalLength = stream.written.reduce((sum, chunk) => sum + chunk.length, 0);
  const bytes = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of stream.written) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new ControlStreamReader().feed(bytes);
}

/**
 * 指定した型の制御メッセージのうち最初の 1 通を返す
 */
function findWrittenMessage(
  stream: TestBidirectionalStream,
  messageType: number,
): { type: number; payload: Uint8Array } | undefined {
  return decodeWrittenMessages(stream).find((message) => message.type === messageType);
}

/**
 * 指定した型の制御メッセージをすべて返す
 */
function findWrittenMessages(
  stream: TestBidirectionalStream,
  messageType: number,
): { type: number; payload: Uint8Array }[] {
  return decodeWrittenMessages(stream).filter((message) => message.type === messageType);
}

/**
 * PUBLISH_OK (REQUEST_OK) をピアから受け取ったことにする
 *
 * 実 readable に実フレームを enqueue し、bidiReadPublishResponse に
 * 購読確立の処理をさせる。
 */
function feedPublishOk(stream: TestBidirectionalStream): void {
  const payload = encodeRequestOkPayload({
    type: MessageType.REQUEST_OK,
    parameters: [],
    trackProperties: [],
  });
  stream.readableController.enqueue(
    new ControlStreamWriter().encode(MessageType.REQUEST_OK, payload),
  );
}

/**
 * SUBSCRIBE_TRACKS_ID を持つ結果 PUBLISH が書かれた双方向ストリームを待つ
 *
 * 新しい公開 (Session.publish) は、登録処理の中で一致する受信 SUBSCRIBE_TRACKS へ
 * 結果 PUBLISH を送るため、公開の完了時点で結果 PUBLISH ストリームが既に
 * 生成されていることがある。生成順に依存せず、SUBSCRIBE_TRACKS_ID の有無で
 * アプリ自身の PUBLISH と区別する。
 */
async function waitForResultPublishStream(
  context: PublishedTracksTestContext,
  fromIndex: number,
): Promise<TestBidirectionalStream> {
  let found: TestBidirectionalStream | undefined;
  await waitForCondition(() => {
    for (
      let index = fromIndex;
      index < context.testTransport.bidirectionalStreams.length;
      index += 1
    ) {
      const stream = requireBidirectionalStream(context, index);
      let messages: { type: number; payload: Uint8Array }[];
      try {
        messages = decodeWrittenMessages(stream);
      } catch {
        continue;
      }
      for (const message of messages) {
        if (message.type !== MessageType.PUBLISH) {
          continue;
        }
        const decoded = decodePublishPayload(message.payload);
        if (
          findParameter(decoded.parameters, MessageParameterType.SUBSCRIBE_TRACKS_ID) !== undefined
        ) {
          found = stream;
          return true;
        }
      }
    }
    return false;
  }, "SUBSCRIBE_TRACKS_ID を持つ結果 PUBLISH ストリームが生成される");
  if (found === undefined) {
    throw new Error("結果 PUBLISH ストリームが見つからない");
  }
  return found;
}

/**
 * 指定した Request ID の PUBLISH が書かれた双方向ストリームを待つ
 *
 * アプリの Session.publish は非同期にストリームを生成する。同じ公開処理の中で
 * 受信 SUBSCRIBE_TRACKS への結果 PUBLISH も生成され得るため、生成順ではなく
 * フレーム化済み PUBLISH の Request ID でアプリ自身のストリームを特定する。
 */
async function waitForPublishStream(
  context: PublishedTracksTestContext,
  requestId: bigint,
  fromIndex: number,
): Promise<TestBidirectionalStream> {
  let found: TestBidirectionalStream | undefined;
  await waitForCondition(() => {
    for (
      let index = fromIndex;
      index < context.testTransport.bidirectionalStreams.length;
      index += 1
    ) {
      const stream = requireBidirectionalStream(context, index);
      let messages: { type: number; payload: Uint8Array }[];
      try {
        messages = decodeWrittenMessages(stream);
      } catch {
        // 書き込み途中のフレームはまだ判定できない
        continue;
      }
      for (const message of messages) {
        if (message.type !== MessageType.PUBLISH) {
          continue;
        }
        const decoded = decodePublishPayload(message.payload);
        if (decoded.requestId === requestId) {
          found = stream;
          return true;
        }
      }
    }
    return false;
  }, `Request ID ${requestId} の PUBLISH ストリームが生成される`);
  if (found === undefined) {
    throw new Error(`Request ID ${requestId} の PUBLISH ストリームが見つからない`);
  }
  return found;
}

/**
 * アプリの Session.publish を実行し、PUBLISH_OK を返して確立させる
 *
 * 実 SessionImpl.publish の送信経路 (requestsSendRequest) がストリームを生成する
 * のを待ち、そのストリームに PUBLISH_OK を feed する。戻り値は公開 API の
 * Publisher ではなく、内部状態を検証するための実 PublisherImpl である。
 */
async function publishTestTrack(
  context: PublishedTracksTestContext,
  namespace: string[],
  trackName: string,
  options?: Parameters<SessionImpl["publish"]>[3],
  callbacks?: Parameters<SessionImpl["publish"]>[2],
): Promise<PublisherImpl> {
  const streamCountBefore = context.testTransport.bidirectionalStreams.length;
  // requestsPublish は同期部で Request ID を採番する。呼び出し直後の nextRequestId を
  // 読むことで、アプリ自身の PUBLISH を結果 PUBLISH と取り違えない。
  const requestId = context.impl.nextRequestId;
  const promise = context.impl.publish(namespace, trackName, callbacks, options);
  const publishStream = await waitForPublishStream(context, requestId, streamCountBefore);
  feedPublishOk(publishStream);
  const publisher = await promise;
  // 公開 API の戻り値は実 PublisherImpl である。publishedTracks の内部 API を
  // 検証するため、実装型として参照する (オブジェクトの偽装はしない)。
  assert.instanceOf(publisher, PublisherImpl);
  return publisher;
}

/**
 * 受信 SUBSCRIBE_TRACKS の状態を実ストリーム付きで構築する
 *
 * 受信側ハンドラと同じ形で requestStreams に応答ストリームを登録し、
 * incomingTracksSubscriptions に状態を置く。応答ストリームの writer は
 * PUBLISH_SKIPPED の送信先として本番と同じものを渡す。
 */
function createIncomingTracksSubscription(
  context: PublishedTracksTestContext,
  requestId: bigint,
  namespacePrefix: string[],
  parameters: Parameter[] = [],
  rangeFilters: RangeFilterSpec[] = [],
  paused = false,
): { state: IncomingTracksSubscriptionState; responseStream: TestBidirectionalStream } {
  const responseStream = context.testTransport.createBidirectionalStream();
  const controlReader = new ControlStreamReader();
  context.impl.requestStreams.set(requestId, {
    stream: responseStream.stream,
    writer: responseStream.writer,
    controlReader,
  });
  const state: IncomingTracksSubscriptionState = {
    requestId,
    state: "active",
    namespacePrefix,
    writer: responseStream.writer,
    controlReader,
    parameters,
    paused,
    rangeFilters,
    publishedTracks: new Set(),
    publishSkipped: new Set(),
  };
  context.impl.incomingTracksSubscriptions.set(requestId, state);
  return { state, responseStream };
}

/**
 * 受信 SUBSCRIBE_TRACKS を受理し、生成された結果 PUBLISH ストリームを返す
 *
 * @param expectedCount - 期待する結果 PUBLISH の本数。0 の場合は非同期的な生成が
 *   無いことを確かめるためマクロタスクを回してから戻る。
 */
async function acceptSubscribeTracks(
  context: PublishedTracksTestContext,
  state: IncomingTracksSubscriptionState,
  expectedCount: number,
): Promise<TestBidirectionalStream[]> {
  const streamCountBefore = context.testTransport.bidirectionalStreams.length;
  publishedTracksOnSubscriptionAccepted(context.session, state);
  if (expectedCount === 0) {
    await waitForMacrotask();
    await waitForMacrotask();
    assert.equal(
      context.testTransport.bidirectionalStreams.length,
      streamCountBefore,
      "一致しない要求では結果 PUBLISH のストリームを生成しない",
    );
    return [];
  }
  await waitForCondition(
    () => context.testTransport.bidirectionalStreams.length === streamCountBefore + expectedCount,
    `結果 PUBLISH の双方向ストリームが ${expectedCount} 本生成される`,
  );
  const result: TestBidirectionalStream[] = [];
  for (let index = 0; index < expectedCount; index += 1) {
    result.push(requireBidirectionalStream(context, streamCountBefore + index));
  }
  return result;
}

/**
 * 結果 PUBLISH ストリームから PUBLISH の Request ID と Track Alias を取り出す
 */
function decodeResultPublish(
  stream: TestBidirectionalStream,
): ReturnType<typeof decodePublishPayload> {
  const message = findWrittenMessage(stream, MessageType.PUBLISH);
  if (message === undefined) {
    throw new Error("結果 PUBLISH ストリームに PUBLISH が書かれていない");
  }
  return decodePublishPayload(message.payload);
}

/**
 * 結果 PUBLISH の AUTHORIZATION_TOKEN を復号して期待値と比較する
 */
function assertResultPublishToken(
  stream: TestBidirectionalStream,
  expectedToken: AuthorizationToken,
  message: string,
): void {
  const decoded = decodeResultPublish(stream);
  const parameter = findParameter(decoded.parameters, MessageParameterType.AUTHORIZATION_TOKEN);
  assert.isDefined(parameter, `${message}: 結果 PUBLISH に AUTHORIZATION_TOKEN が載る`);
  if (parameter === undefined) {
    throw new Error(`${message}: AUTHORIZATION_TOKEN が無い`);
  }
  assert.deepEqual(decodeAuthorizationToken(parameter.value), expectedToken, message);
}

/**
 * SETUP に載せた Authorization Token の登録状態を設定する
 *
 * initialize() を経由しないテストで、ピアの SETUP を受信した後の状態を作る。
 * SessionImpl.normalizeAuthorizationTokenForSend が参照する setupTokenRegistration と
 * SETUP トークンを設定する。登録に成功した場合は送信側の Alias キャッシュにも登録する
 * (USE_ALIAS の予約に必要)。
 */
function setSetupAuthorizationToken(
  context: PublishedTracksTestContext,
  token: AuthorizationTokenRegister,
  registered: boolean,
): void {
  (context.impl as unknown as { setupAuthToken: AuthorizationToken }).setupAuthToken = token;
  context.impl.setupTokenRegistration = { tokenAlias: token.tokenAlias, registered };
  // registered=false はピアの上限に収まらなかった状態なので、上限は 0 にする。
  // registered=true でも、退役後の再 REGISTER を予約できるよう十分な上限を与える。
  context.impl.peerMaxAuthTokenCacheSize = registered ? 1024n : 0n;
  if (registered) {
    context.impl.pendingAuthTokenRequests.rememberSetup(token);
  }
}

/**
 * SETUP の Alias を DELETE で退役させる
 *
 * 送信側の予約と確定の経路を通し、normalizeAuthorizationTokenForSend が
 * 退役済みの SETUP Alias を REGISTER のまま返す状態を作る。
 */
function retireSetupAuthorizationToken(
  context: PublishedTracksTestContext,
  tokenAlias: bigint,
): void {
  const requestId = 999n;
  const reserved = context.impl.pendingAuthTokenRequests.reserve(
    [{ aliasType: AuthorizationTokenAliasType.DELETE, tokenAlias }],
    requestId,
    requestId,
    context.impl.peerMaxAuthTokenCacheSize,
  );
  assert.isTrue(reserved, "DELETE の予約が成功する");
  context.impl.pendingAuthTokenRequests.finish(requestId);
}

/**
 * 結果 PUBLISH に PUBLISH_OK を返して購読を確立し、実 PublisherImpl を返す
 */
async function establishResultPublish(
  context: PublishedTracksTestContext,
  stream: TestBidirectionalStream,
): Promise<PublisherImpl> {
  const decoded = decodeResultPublish(stream);
  feedPublishOk(stream);
  await waitForCondition(
    () => context.impl.publishers.has(decoded.requestId),
    `結果 PUBLISH の購読 (requestId=${decoded.requestId}) が確立する`,
  );
  const publisher = context.impl.publishers.get(decoded.requestId);
  if (publisher === undefined) {
    throw new Error(`結果 PUBLISH の Publisher が見つからない: requestId=${decoded.requestId}`);
  }
  // PUBLISH_OK の解決後に registry へ追加する処理 (Promise の .then) が走るのを待つ。
  // これを待たずに送信すると fan-out の対象に購読が入っていない。
  await waitForCondition(() => {
    for (const track of context.impl.publishedTracks.values()) {
      if (track.subscriptions.has(publisher)) {
        return true;
      }
    }
    return false;
  }, `結果 PUBLISH の購読 (requestId=${decoded.requestId}) が公開 Track registry に登録される`);
  return publisher;
}

/**
 * Parameter の一覧から指定 Type のものを取り出す
 */
function findParameter(parameters: Parameter[], parameterType: number): Parameter | undefined {
  return parameters.find((parameter) => parameter.type === parameterType);
}

/**
 * bigint の配列を昇順に並べ替える (Set 由来の値の比較用)
 */
function sortBigints(values: bigint[]): bigint[] {
  return [...values].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/** §3.6 / §9.5.2: 認可と更新の応答が成功した条件だけで再照合する。 */
test.each(["accepted", "rejected", "write-failed"] as const)(
  "SUBSCRIBE_TRACKS の prefix 更新は認可後に公開を反映する (%s)",
  async (outcome) => {
    let authorizationStarted = false;
    let finishAuthorization!: (decision: { accept: boolean }) => void;
    const authorization = new Promise<{ accept: boolean }>((resolve) => {
      finishAuthorization = resolve;
    });
    let finishAcknowledgment!: () => void;
    let failAcknowledgment!: (error: Error) => void;
    const acknowledgment = new Promise<void>((resolve, reject) => {
      finishAcknowledgment = resolve;
      failAcknowledgment = reject;
    });
    const context = createPublishedTracksTestContext({
      authorizeSubscribeTracks({ trackNamespacePrefix }) {
        if (trackNamespacePrefix[1] === "old") return { accept: true };
        assert.deepEqual(trackNamespacePrefix, ["current"]);
        authorizationStarted = true;
        return authorization;
      },
    });
    let writeCount = 0;
    const stream = createTestBidirectionalStream({
      async write() {
        writeCount++;
        if (writeCount === 2 && outcome !== "rejected") await acknowledgment;
      },
    });
    const writer = new ControlStreamWriter();
    stream.readableController.enqueue(
      writer.encode(
        MessageType.SUBSCRIBE_TRACKS,
        encodeSubscribeTracksPayload({
          type: MessageType.SUBSCRIBE_TRACKS,
          requestId: 1n,
          trackNamespacePrefix: createTrackNamespace(["current", "old"]),
          parameters: [],
        }),
      ),
    );
    await incomingPublishHandleBidirectionalStream(
      asIncomingPublishSessionInternal(context.impl),
      stream.stream,
    );
    const subscription = context.impl.incomingTracksSubscriptions.get(1n);
    assert.isDefined(subscription);

    const update = encodeRequestUpdatePayload({
      type: MessageType.REQUEST_UPDATE,
      requestId: 3n,
      parameters: [
        {
          type: MessageParameterType.TRACK_NAMESPACE_PREFIX,
          value: encodeTrackNamespace(createTrackNamespace(["current"])),
        },
        { type: MessageParameterType.PAUSED, value: Uint8Array.of(1) },
        // トークンを付けなくても、変更先の prefix は認可を要求する。
        ...(outcome !== "rejected"
          ? [
              {
                type: MessageParameterType.AUTHORIZATION_TOKEN,
                value: encodeAuthorizationToken({
                  aliasType: AuthorizationTokenAliasType.USE_VALUE,
                  tokenType: 1n,
                  tokenValue: Uint8Array.of(42),
                }),
              },
            ]
          : []),
      ],
    });
    stream.readableController.enqueue(writer.encode(MessageType.REQUEST_UPDATE, update));

    // 実際のアプリの公開を認可待ちと並行させる。新しい条件で派生 PUBLISH は作られない。
    await waitForCondition(
      () => authorizationStarted || stream.written.length === 2,
      "更新の処理が始まること",
    );
    assert.lengthOf(stream.written, 1, "応答は認可判定が完了するまで送らない");
    await publishTestTrack(context, ["current", "next"], "video");
    assert.deepEqual(subscription.namespacePrefix, ["current", "old"]);
    assert.isFalse(subscription.paused);
    assert.equal(context.impl.getStatistics().subscribeTracksPublishSent, 0);

    finishAuthorization({ accept: outcome !== "rejected" });
    await waitForCondition(() => stream.written.length === 2, "更新に対する応答が届くこと");
    const response = decodeWrittenMessages(stream)[1]!;
    if (outcome === "rejected") {
      assert.equal(response.type, MessageType.REQUEST_ERROR);
      assert.equal(
        decodeRequestErrorPayload(response.payload).errorCode,
        BigInt(RequestErrorCode.UNAUTHORIZED),
      );
    } else {
      assert.equal(response.type, MessageType.REQUEST_OK);
      // 書き込み待ちの間も確定済みの条件で照合する。
      assert.deepEqual(subscription.namespacePrefix, ["current", "old"]);
      assert.equal(context.impl.getStatistics().subscribeTracksPublishSent, 0);
      if (outcome === "accepted") {
        // REQUEST_OK より後にキューへ入る通知は、更新後の prefix を基準にする。
        publishedTrackSendSkipped(
          context.session,
          subscription,
          ["current", "old", "leaf"],
          "unavailable",
        );
        finishAcknowledgment();
        const result = decodeResultPublish(await waitForResultPublishStream(context, 0));
        assert.deepEqual(trackNamespaceToStrings(result.trackNamespace), ["current", "next"]);
        assert.deepEqual(
          findParameter(result.parameters, MessageParameterType.PAUSED)?.value,
          Uint8Array.of(1),
        );
        assert.equal(context.impl.getStatistics().subscribeTracksPublishSent, 1);
        const skipped = findWrittenMessage(stream, MessageType.PUBLISH_SKIPPED);
        assert.isDefined(skipped);
        assert.deepEqual(
          trackNamespaceToStrings(
            decodePublishSkippedPayload(skipped.payload).trackNamespaceSuffix,
          ),
          ["old", "leaf"],
        );
        return;
      }
      failAcknowledgment(new Error("更新応答を書き込めない"));
    }
    await waitForCondition(
      () => !context.impl.incomingTracksSubscriptions.has(1n),
      "更新を完了できなかった購読が閉じること",
    );
    assert.deepEqual(subscription.namespacePrefix, ["current", "old"]);
    assert.isFalse(subscription.paused);
    assert.equal(context.impl.getStatistics().subscribeTracksPublishSent, 0);
  },
);

/**
 * (a) Track Namespace Prefix の一致判定
 *
 * 複数の公開済み Track のうち、prefix に一致する Track にだけ結果 PUBLISH を
 * 送る。一致しない Track には PUBLISH も PUBLISH_SKIPPED も送らない。
 */
test("publishedTracks: Track Namespace Prefix に一致する Track にだけ結果 PUBLISH を送る", async () => {
  const context = createPublishedTracksTestContext();
  await publishTestTrack(context, ["ns"], "alpha");
  await publishTestTrack(context, ["other"], "beta");

  // 既定認可の一致判定は、公開済み Track の namespace 前方一致で行う。
  assert.isTrue(
    publishedTracksHasMatch(context.session, ["ns"]),
    "公開済み Track の prefix は一致する",
  );
  assert.isFalse(
    publishedTracksHasMatch(context.session, ["missing"]),
    "公開済み Track に一致しない prefix は既定認可で拒否される",
  );

  const { state } = createIncomingTracksSubscription(context, 11n, ["ns"]);
  const resultStreams = await acceptSubscribeTracks(context, state, 1);
  const resultStream = resultStreams[0];
  if (resultStream === undefined) {
    throw new Error("結果 PUBLISH ストリームが生成されていない");
  }
  const decoded = decodeResultPublish(resultStream);
  assert.deepEqual(
    trackNamespaceToStrings(decoded.trackNamespace),
    ["ns"],
    "prefix に一致する Track の namespace で PUBLISH を送る",
  );
  assert.equal(
    new TextDecoder().decode(decoded.trackName),
    "alpha",
    "prefix に一致する Track の Track Name で PUBLISH を送る",
  );
});

/**
 * (b) TRACK_PROPERTY_FILTER の評価
 *
 * draft-ietf-moq-transport-23 §3.6.1 / §3.3.2:
 * TRACK_PROPERTY_FILTER を通過しない Track には PUBLISH も PUBLISH_SKIPPED も
 * 送らない。通過する Track には PUBLISH を送る。
 */
test("publishedTracks: TRACK_PROPERTY_FILTER を通過しない Track には PUBLISH も PUBLISH_SKIPPED も送らない", async () => {
  const context = createPublishedTracksTestContext();
  // OBJECT_DELIVERY_TIMEOUT = 100 の Track Property を持つ Track を公開する。
  await publishTestTrack(context, ["ns"], "alpha", { deliveryTimeout: 100n });

  // 通過しないフィルタ: OBJECT_DELIVERY_TIMEOUT (0x02) が 200-300。
  const notMatchingFilters: RangeFilterSpec[] = [
    {
      type: "trackProperty",
      setId: 0,
      propertyType: 0x02n,
      ranges: [{ start: 200n, end: 300n }],
    },
  ];
  const notMatching = createIncomingTracksSubscription(
    context,
    10n,
    ["ns"],
    [],
    notMatchingFilters,
  );
  await acceptSubscribeTracks(context, notMatching.state, 0);
  assert.isTrue(
    notMatching.state.publishedTracks.size === 0 && notMatching.state.publishSkipped.size === 0,
    "フィルタ不通過の Track は PUBLISH も PUBLISH_SKIPPED も記録しない",
  );

  // 通過するフィルタ: OBJECT_DELIVERY_TIMEOUT (0x02) が 100-100。
  const matchingFilters: RangeFilterSpec[] = [
    {
      type: "trackProperty",
      setId: 0,
      propertyType: 0x02n,
      ranges: [{ start: 100n, end: 100n }],
    },
  ];
  const matching = createIncomingTracksSubscription(context, 13n, ["ns"], [], matchingFilters);
  const resultStreams = await acceptSubscribeTracks(context, matching.state, 1);
  assert.equal(resultStreams.length, 1, "フィルタを通過する Track には PUBLISH を送る");
});

test("publishedTracks: Track 条件と Object 条件の SetID を fan-out まで保持する", async () => {
  for (const objectOnlySet of [false, true]) {
    const context = createPublishedTracksTestContext();
    const application = await publishTestTrack(context, ["ns"], "alpha", { deliveryTimeout: 100n });
    const filters: RangeFilterSpec[] = [
      {
        type: "trackProperty",
        setId: 0,
        propertyType: 0x02n,
        ranges: [{ start: objectOnlySet ? 200n : 100n, end: objectOnlySet ? 200n : 100n }],
      },
      { type: "objectId", setId: 0, ranges: [{ start: 1n, end: 1n }] },
      ...(objectOnlySet
        ? []
        : [
            {
              type: "trackProperty" as const,
              setId: 1,
              propertyType: 0x02n,
              ranges: [{ start: 200n, end: 200n }],
            },
          ]),
      { type: "objectId", setId: 1, ranges: [{ start: 2n, end: 2n }] },
    ];
    // INCLUDE_PROPERTIES=0 でも元の Track 条件を評価する。純 Object の組は Track を拒否しない。
    const parameters = buildSubscribeTracksParameters({
      rangeFilters: filters,
      includeProperties: false,
    });
    const { state } = createIncomingTracksSubscription(context, 11n, ["ns"], parameters, filters);
    const streams = await acceptSubscribeTracks(context, state, 1);
    const stream = streams[0];
    assert.isDefined(stream);
    if (stream === undefined) throw new Error("結果 PUBLISH が生成されていない");
    assert.deepEqual(decodeResultPublish(stream).trackProperties, []);
    const derived = await establishResultPublish(context, stream);
    for (const objectId of [1, 2]) {
      await application.sendDatagram({ groupId: 0, objectId, payload: new Uint8Array([objectId]) });
    }
    await waitForCondition(
      () => context.testTransport.datagramChunks.length >= 3,
      "アプリの 2 件と条件に合う派生購読の 1 件が届く",
    );
    await waitForMacrotask();
    const delivered = context.testTransport.datagramChunks.map(
      (chunk) => decodeObjectDatagram(chunk)[0],
    );
    assert.equal(delivered.length, 3);
    assert.deepEqual(
      delivered
        .filter((object) => object.trackAlias === derived.getTrackAlias())
        .map((object) => object.objectId),
      [objectOnlySet ? 2n : 1n],
    );
  }
});

/**
 * (c) 結果 PUBLISH の parameter
 *
 * draft-ietf-moq-transport-23 §3.6.2 / §9.8 / §9.19.2 / §9.19.21 / §9.19.22:
 * - §9.8 の一覧にある SUBSCRIBE_TRACKS の parameter を載せる
 * - SUBSCRIBE_TRACKS_ID に受信 SUBSCRIBE_TRACKS の Request ID を載せる
 * - SUBSCRIBE_TRACKS の AUTHORIZATION_TOKEN はコピーしない (§9.19.2 の MUST NOT)
 * - INCLUDE_PROPERTIES は載せない
 * - Range Filters / TRACK_PROPERTY_FILTER は載せない
 * - FILL_PARAMETERS は載せない (fill fetch ストリームを送る実装が無いため)
 * - INCLUDE_PROPERTIES=0 のときは Track Properties を空にする
 */
test("publishedTracks: 結果 PUBLISH に §9.8 の parameter と SUBSCRIBE_TRACKS_ID を載せる", async () => {
  const context = createPublishedTracksTestContext();
  await publishTestTrack(context, ["ns"], "alpha", {
    deliveryTimeout: 111n,
    subgroupDeliveryTimeout: 222n,
    maxCacheDuration: 333n,
    publisherPriority: 7,
  });

  const rangeFilters: RangeFilterSpec[] = [{ type: "objectId", setId: 0, ranges: [{ start: 0n }] }];
  const parameters = buildSubscribeTracksParameters({
    filter: { startGroup: 1n },
    deliveryTimeout: 444n,
    subgroupDeliveryTimeout: 555n,
    subscriberPriority: 8,
    groupOrder: "Descending",
    paused: true,
    fill: { fillTimeout: 999n },
    rangeFilters,
    includeProperties: false,
    authorizationToken: {
      aliasType: AuthorizationTokenAliasType.USE_VALUE,
      tokenType: 1n,
      tokenValue: new Uint8Array([0x01, 0x02]),
    },
  });
  const requestId = 11n;
  const { state } = createIncomingTracksSubscription(
    context,
    requestId,
    ["ns"],
    parameters,
    rangeFilters,
    true,
  );
  const resultStreams = await acceptSubscribeTracks(context, state, 1);
  const resultStream = resultStreams[0];
  if (resultStream === undefined) {
    throw new Error("結果 PUBLISH ストリームが生成されていない");
  }
  const decoded = decodeResultPublish(resultStream);

  // 結果 PUBLISH の送信開始を統計へ記録する (§3.6 の PUBLISH 送信数)。
  assert.equal(
    context.impl.getStatistics().subscribeTracksPublishSent,
    1,
    "結果 PUBLISH の送信数を統計へ加算する",
  );

  // SUBSCRIBE_TRACKS_ID は受信 SUBSCRIBE_TRACKS の Request ID である。
  const subscribeTracksId = findParameter(
    decoded.parameters,
    MessageParameterType.SUBSCRIBE_TRACKS_ID,
  );
  assert.isDefined(subscribeTracksId, "SUBSCRIBE_TRACKS_ID が結果 PUBLISH に載る");
  if (subscribeTracksId === undefined) {
    throw new Error("SUBSCRIBE_TRACKS_ID が無い");
  }
  const [decodedRequestId] = decodeVarint(subscribeTracksId.value);
  assert.equal(decodedRequestId, requestId, "SUBSCRIBE_TRACKS_ID は受信要求の Request ID である");

  // §9.8 の一覧にある subscription 初期条件の parameter が載る。
  for (const parameterType of [
    MessageParameterType.PAUSED,
    MessageParameterType.LOCATION_FILTER,
    MessageParameterType.GROUP_ORDER,
    MessageParameterType.OBJECT_DELIVERY_TIMEOUT,
    MessageParameterType.SUBGROUP_DELIVERY_TIMEOUT,
    MessageParameterType.SUBSCRIBER_PRIORITY,
  ]) {
    assert.isDefined(
      findParameter(decoded.parameters, parameterType),
      `parameter 0x${parameterType.toString(16)} が結果 PUBLISH に載る`,
    );
  }

  // §9.19.2 の MUST NOT: SUBSCRIBE_TRACKS の AUTHORIZATION_TOKEN を結果 PUBLISH に
  // コピーしない。元の PUBLISH にもトークンを指定していないため、ここには載らない。
  assert.isUndefined(
    findParameter(decoded.parameters, MessageParameterType.AUTHORIZATION_TOKEN),
    "SUBSCRIBE_TRACKS の AUTHORIZATION_TOKEN は結果 PUBLISH にコピーされない",
  );
  // §3.4: FILL_PARAMETERS を載せた PUBLISH は fill fetch ストリームを開く義務を
  // 負うが、結果 PUBLISH の送信経路は fill に対応していないため載せない。
  // 要求側は fill を指定しているが、結果 PUBLISH には引き継がない。
  assert.isUndefined(
    findParameter(decoded.parameters, MessageParameterType.FILL_PARAMETERS),
    "FILL_PARAMETERS は結果 PUBLISH に載らない",
  );
  // §9.19.22: INCLUDE_PROPERTIES は PUBLISH の parameter ではない。
  assert.isUndefined(
    findParameter(decoded.parameters, MessageParameterType.INCLUDE_PROPERTIES),
    "INCLUDE_PROPERTIES は結果 PUBLISH に載らない",
  );
  // Range Filters / TRACK_PROPERTY_FILTER は送信時の評価にだけ使う。
  for (const parameter of decoded.parameters) {
    assert.isFalse(
      parameter.type >= 0x25 && parameter.type <= 0x29,
      `Range Filter 0x${parameter.type.toString(16)} は結果 PUBLISH に載らない`,
    );
  }

  // INCLUDE_PROPERTIES=0 のため、結果 PUBLISH の Track Properties は空である。
  assert.deepEqual(
    decoded.trackProperties,
    [],
    "INCLUDE_PROPERTIES=0 のときは Track Properties を空にする",
  );

  // 派生 subscription の PublisherImpl には PAUSED と LOCATION_FILTER が反映される。
  const derivedPublisher = await establishResultPublish(context, resultStream);
  assert.isTrue(derivedPublisher.paused, "結果 PUBLISH の PAUSED=1 が購読状態に反映される");
  assert.deepEqual(
    derivedPublisher.getLocationFilter(),
    { startGroup: 1n },
    "LOCATION_FILTER が購読ごとの送信状態に反映される",
  );
});

/**
 * 結果 PUBLISH の配信者自身のトークン
 *
 * draft-ietf-moq-msf-02 §11.5.3 (Presenting Authorization):
 * track に紐づくトークンは、その track に関係し AUTHORIZATION_TOKEN を受け付ける
 * すべての制御メッセージへ MUST で載せる。結果 PUBLISH は配信者が送る PUBLISH
 * なので、元の PUBLISH に指定されたトークンを載せる。
 * draft-ietf-moq-transport-23 §9.19.2 (AUTHORIZATION TOKEN Parameter):
 * SUBSCRIBE_TRACKS のトークンを結果 PUBLISH へコピーしてはならない。
 */
test("publishedTracks: 結果 PUBLISH に配信者自身のトークンを載せ、SUBSCRIBE_TRACKS のトークンは使わない", async () => {
  const context = createPublishedTracksTestContext();
  const publishTokenValue = new Uint8Array([0x0a, 0x0b]);
  const originalPublishTokenValue = publishTokenValue.slice();
  const publishToken: AuthorizationToken = {
    aliasType: AuthorizationTokenAliasType.USE_VALUE,
    tokenType: 1n,
    tokenValue: publishTokenValue,
  };
  const subscribeTracksToken: AuthorizationToken = {
    aliasType: AuthorizationTokenAliasType.USE_VALUE,
    tokenType: 1n,
    tokenValue: new Uint8Array([0x0c, 0x0d]),
  };
  await publishTestTrack(context, ["ns"], "alpha", { authorizationToken: publishToken });
  // アプリが publish 後にトークン値を書き換えても、保持したコピーは変わらない。
  publishTokenValue.fill(0x00);
  const parameters = buildSubscribeTracksParameters({
    authorizationToken: subscribeTracksToken,
  });
  const incoming = createIncomingTracksSubscription(context, 11n, ["ns"], parameters);
  const resultStreams = await acceptSubscribeTracks(context, incoming.state, 1);
  const resultStream = resultStreams[0];
  if (resultStream === undefined) {
    throw new Error("結果 PUBLISH ストリームが生成されていない");
  }
  assertResultPublishToken(
    resultStream,
    {
      aliasType: AuthorizationTokenAliasType.USE_VALUE,
      tokenType: 1n,
      tokenValue: originalPublishTokenValue,
    },
    "配信者自身のトークン A が結果 PUBLISH に載る",
  );
  // SUBSCRIBE_TRACKS のトークン B は使わず、A だけを 1 つ載せる。
  const resultPublish = decodeResultPublish(resultStream);
  assert.lengthOf(
    resultPublish.parameters.filter(
      (parameter) => parameter.type === MessageParameterType.AUTHORIZATION_TOKEN,
    ),
    1,
    "結果 PUBLISH に AUTHORIZATION_TOKEN は 1 つだけ載る",
  );
});

/**
 * REGISTER のトークンを結果 PUBLISH に載せる場合
 *
 * draft-ietf-moq-transport-23 §8.9 (Authorization Token Compression):
 * REGISTER を残したまま送ると、元の PUBLISH と同じ Alias の再登録になり、受信側は
 * DUPLICATE_AUTH_TOKEN_ALIAS でセッションを閉じる。USE_ALIAS への変換も、元の
 * PUBLISH の応答を受け取る前はその REGISTER とは別のストリームで使えない。
 * 結果 PUBLISH は元の PUBLISH の PUBLISH_OK より先に送られ得るため、値が手元にある
 * REGISTER は USE_VALUE に変換する。
 */
test("publishedTracks: REGISTER のトークンは結果 PUBLISH で USE_VALUE に変換する", async () => {
  const context = createPublishedTracksTestContext();
  // 元の PUBLISH の PUBLISH_OK を返す前に結果 PUBLISH を生成させるため、
  // 受信 SUBSCRIBE_TRACKS を先に用意してから publish する。
  createIncomingTracksSubscription(context, 11n, ["ns"]);
  const registerToken: AuthorizationToken = {
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: 5n,
    tokenType: 1n,
    tokenValue: new Uint8Array([0x21, 0x22, 0x23]),
  };
  // 元の PUBLISH の REGISTER がピアの MAX_AUTH_TOKEN_CACHE_SIZE に収まるようにする。
  // 結果 PUBLISH は USE_VALUE に変換されるため、この上限を消費しない。
  context.impl.peerMaxAuthTokenCacheSize = 1024n;
  const originalRequestId = context.impl.nextRequestId;
  const originalPublish = context.impl.publish(["ns"], "alpha", undefined, {
    authorizationToken: registerToken,
  });

  // 元の PUBLISH はまだ PUBLISH_OK を受けていない。結果 PUBLISH はこの時点で送られる。
  const resultStream = await waitForResultPublishStream(context, 0);
  assertResultPublishToken(
    resultStream,
    {
      aliasType: AuthorizationTokenAliasType.USE_VALUE,
      tokenType: 1n,
      tokenValue: new Uint8Array([0x21, 0x22, 0x23]),
    },
    "REGISTER は USE_VALUE に変換されて結果 PUBLISH に載る",
  );

  // 元の PUBLISH を確立して、pending のまま残さない。
  const originalStream = await waitForPublishStream(context, originalRequestId, 0);
  feedPublishOk(originalStream);
  await originalPublish;
});

/**
 * 同じ Track を複数回 publish した場合のトークン選択
 *
 * 最初の Publisher のトークンに固定すると、最初の Publisher の終了後や、アプリが
 * 新しいトークンで同じ Track を再 publish して更新した後に古いトークンを送り続ける。
 * 生存中の最後に登録された Publisher のトークンを使い、トークンを持たない Publisher
 * は飛ばす。トークンを持つ生存中の Publisher がなければ AUTHORIZATION_TOKEN を付けない。
 */
test("publishedTracks: 結果 PUBLISH は最後に登録された生存 Publisher のトークンを使う", async () => {
  const context = createPublishedTracksTestContext();
  const tokenA: AuthorizationToken = {
    aliasType: AuthorizationTokenAliasType.USE_VALUE,
    tokenType: 1n,
    tokenValue: new Uint8Array([0x0a]),
  };
  const tokenB: AuthorizationToken = {
    aliasType: AuthorizationTokenAliasType.USE_VALUE,
    tokenType: 1n,
    tokenValue: new Uint8Array([0x0b]),
  };
  const firstPublisher = await publishTestTrack(context, ["ns"], "alpha", {
    authorizationToken: tokenA,
  });
  const secondPublisher = await publishTestTrack(context, ["ns"], "alpha", {
    authorizationToken: tokenB,
  });

  const firstIncoming = createIncomingTracksSubscription(context, 11n, ["ns"]);
  const firstStreams = await acceptSubscribeTracks(context, firstIncoming.state, 1);
  const firstStream = firstStreams[0];
  if (firstStream === undefined) {
    throw new Error("結果 PUBLISH ストリームが生成されていない");
  }
  assertResultPublishToken(firstStream, tokenB, "最後に登録された Publisher のトークン B を使う");

  await secondPublisher.done();
  const trackAfterSecondDone = context.session.publishedTracks.get(
    fullTrackNameKey(["ns"], "alpha"),
  );
  assert.isDefined(trackAfterSecondDone, "他の Publisher が残る間は Track の registry を維持する");
  assert.isFalse(
    trackAfterSecondDone?.publisherAuthorizationTokens.has(secondPublisher) === true,
    "終了した Publisher のトークンは選択対象から外す",
  );
  const secondIncoming = createIncomingTracksSubscription(context, 13n, ["ns"]);
  const secondStreams = await acceptSubscribeTracks(context, secondIncoming.state, 1);
  const secondStream = secondStreams[0];
  if (secondStream === undefined) {
    throw new Error("結果 PUBLISH ストリームが生成されていない");
  }
  assertResultPublishToken(
    secondStream,
    tokenA,
    "B の Publisher が終了した後は残っている A のトークンを使う",
  );

  // トークンを持たない Publisher を追加しても、生存中のトークンを持つ Publisher の
  // トークンを使う。
  await publishTestTrack(context, ["ns"], "alpha");
  const thirdIncoming = createIncomingTracksSubscription(context, 15n, ["ns"]);
  const thirdStreams = await acceptSubscribeTracks(context, thirdIncoming.state, 1);
  const thirdStream = thirdStreams[0];
  if (thirdStream === undefined) {
    throw new Error("結果 PUBLISH ストリームが生成されていない");
  }
  assertResultPublishToken(thirdStream, tokenA, "トークンを持たない Publisher は飛ばす");

  // トークンを持つ最後の Publisher が終了すると、トークンを持たない Publisher が
  // 残っていても結果 PUBLISH に AUTHORIZATION_TOKEN を付けない。
  await firstPublisher.done();
  const trackAfterFirstDone = context.session.publishedTracks.get(
    fullTrackNameKey(["ns"], "alpha"),
  );
  assert.isDefined(
    trackAfterFirstDone,
    "トークンを持たない Publisher が残る間は registry を維持する",
  );
  assert.isFalse(
    trackAfterFirstDone?.publisherAuthorizationTokens.has(firstPublisher) === true,
    "終了した Publisher のトークンは選択対象から外す",
  );
  const fourthIncoming = createIncomingTracksSubscription(context, 17n, ["ns"]);
  const fourthStreams = await acceptSubscribeTracks(context, fourthIncoming.state, 1);
  const fourthStream = fourthStreams[0];
  if (fourthStream === undefined) {
    throw new Error("結果 PUBLISH ストリームが生成されていない");
  }
  const fourthPublish = decodeResultPublish(fourthStream);
  assert.isUndefined(
    findParameter(fourthPublish.parameters, MessageParameterType.AUTHORIZATION_TOKEN),
    "トークンを持つ生存中の Publisher がなければ AUTHORIZATION_TOKEN を載せない",
  );
});

/**
 * SETUP に登録した Alias の正規化
 *
 * draft-ietf-moq-transport-23 §9.1.4 (AUTHORIZATION TOKEN): SETUP の REGISTER は
 * 登録に成功すると USE_ALIAS、失敗すると USE_VALUE に正規化する。結果 PUBLISH でも
 * 同じ正規化を通す。
 */
test("publishedTracks: SETUP の Alias を結果 PUBLISH で正規化する", async () => {
  // 登録成功: USE_ALIAS
  const registered = createPublishedTracksTestContext();
  const registeredToken: AuthorizationTokenRegister = {
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: 7n,
    tokenType: 1n,
    tokenValue: new Uint8Array([0x31, 0x32]),
  };
  setSetupAuthorizationToken(registered, registeredToken, true);
  await publishTestTrack(registered, ["ns"], "alpha", {
    authorizationToken: registeredToken,
  });
  const registeredIncoming = createIncomingTracksSubscription(registered, 11n, ["ns"]);
  const registeredStreams = await acceptSubscribeTracks(registered, registeredIncoming.state, 1);
  const registeredStream = registeredStreams[0];
  if (registeredStream === undefined) {
    throw new Error("結果 PUBLISH ストリームが生成されていない");
  }
  assertResultPublishToken(
    registeredStream,
    { aliasType: AuthorizationTokenAliasType.USE_ALIAS, tokenAlias: 7n },
    "登録に成功した SETUP の Alias は USE_ALIAS で結果 PUBLISH に載る",
  );

  // 登録失敗: USE_VALUE
  const failed = createPublishedTracksTestContext();
  const failedToken: AuthorizationTokenRegister = {
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: 8n,
    tokenType: 1n,
    tokenValue: new Uint8Array([0x41, 0x42]),
  };
  setSetupAuthorizationToken(failed, failedToken, false);
  await publishTestTrack(failed, ["ns"], "alpha", {
    authorizationToken: failedToken,
  });
  const failedIncoming = createIncomingTracksSubscription(failed, 11n, ["ns"]);
  const failedStreams = await acceptSubscribeTracks(failed, failedIncoming.state, 1);
  const failedStream = failedStreams[0];
  if (failedStream === undefined) {
    throw new Error("結果 PUBLISH ストリームが生成されていない");
  }
  assertResultPublishToken(
    failedStream,
    {
      aliasType: AuthorizationTokenAliasType.USE_VALUE,
      tokenType: 1n,
      tokenValue: failedToken.tokenValue,
    },
    "登録に失敗した SETUP の REGISTER は USE_VALUE で結果 PUBLISH に載る",
  );
});

/**
 * SETUP のトークンだけでは結果 PUBLISH に付けない
 *
 * draft-ietf-moq-msf-02 §11.5.3 は track に紐づくトークンを PUBLISH に MUST で載せるが、
 * 元の PUBLISH にトークンを渡していない場合、ライブラリは SETUP のトークンを自動で
 * 補わない。結果 PUBLISH のトークンは元の PUBLISH に指定されたものだけを使う。
 */
test("publishedTracks: SETUP のトークンがあっても元の PUBLISH に指定しなければ結果 PUBLISH に付けない", async () => {
  const context = createPublishedTracksTestContext();
  const setupToken: AuthorizationTokenRegister = {
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: 10n,
    tokenType: 1n,
    tokenValue: new Uint8Array([0x61, 0x62]),
  };
  setSetupAuthorizationToken(context, setupToken, true);
  await publishTestTrack(context, ["ns"], "alpha");
  const incoming = createIncomingTracksSubscription(context, 11n, ["ns"]);
  const streams = await acceptSubscribeTracks(context, incoming.state, 1);
  const stream = streams[0];
  if (stream === undefined) {
    throw new Error("結果 PUBLISH ストリームが生成されていない");
  }
  const decoded = decodeResultPublish(stream);
  assert.isUndefined(
    findParameter(decoded.parameters, MessageParameterType.AUTHORIZATION_TOKEN),
    "SETUP のトークンは結果 PUBLISH に自動で補わない",
  );
});

/**
 * DELETE で退役した SETUP の Alias
 *
 * draft-ietf-moq-transport-23 §8.9 (Authorization Token Compression):
 * DELETE は Alias の退役指示であり、認可トークンではない。退役後の REGISTER を
 * 結果 PUBLISH に出すと、元の PUBLISH の応答を受け取る前の再 REGISTER と
 * 同じく扱いが難しくなるため、値が手元にある USE_VALUE に変換する。
 */
test("publishedTracks: DELETE で退役した SETUP の Alias を結果 PUBLISH で正規化する", async () => {
  const context = createPublishedTracksTestContext();
  const setupToken: AuthorizationTokenRegister = {
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: 9n,
    tokenType: 1n,
    tokenValue: new Uint8Array([0x51, 0x52]),
  };
  setSetupAuthorizationToken(context, setupToken, true);
  retireSetupAuthorizationToken(context, 9n);
  await publishTestTrack(context, ["ns"], "alpha", { authorizationToken: setupToken });
  const incoming = createIncomingTracksSubscription(context, 11n, ["ns"]);
  const streams = await acceptSubscribeTracks(context, incoming.state, 1);
  const stream = streams[0];
  if (stream === undefined) {
    throw new Error("結果 PUBLISH ストリームが生成されていない");
  }
  assertResultPublishToken(
    stream,
    {
      aliasType: AuthorizationTokenAliasType.USE_VALUE,
      tokenType: 1n,
      tokenValue: setupToken.tokenValue,
    },
    "DELETE 後の SETUP の REGISTER は USE_VALUE で結果 PUBLISH に載る",
  );
});

/**
 * DELETE のトークンを指定した publish
 *
 * draft-ietf-moq-transport-23 §8.9 (Authorization Token Compression):
 * DELETE は Alias の退役指示であり、認可トークンではない。結果 PUBLISH には
 * 引き継がない。
 */
test("publishedTracks: DELETE を指定した publish の結果 PUBLISH に AUTHORIZATION_TOKEN を載せない", async () => {
  const context = createPublishedTracksTestContext();
  const deleteToken: AuthorizationToken = {
    aliasType: AuthorizationTokenAliasType.DELETE,
    tokenAlias: 6n,
  };
  await publishTestTrack(context, ["ns"], "alpha", { authorizationToken: deleteToken });
  const incoming = createIncomingTracksSubscription(context, 11n, ["ns"]);
  const streams = await acceptSubscribeTracks(context, incoming.state, 1);
  const stream = streams[0];
  if (stream === undefined) {
    throw new Error("結果 PUBLISH ストリームが生成されていない");
  }
  const decoded = decodeResultPublish(stream);
  assert.isUndefined(
    findParameter(decoded.parameters, MessageParameterType.AUTHORIZATION_TOKEN),
    "DELETE は結果 PUBLISH に載せない",
  );
});

/**
 * (d) 複数の SUBSCRIBE_TRACKS が同じ Track に一致する場合
 *
 * draft-ietf-moq-transport-23 §3.6:
 * 要求ごとに新しい PUBLISH を送り、SUBSCRIBE_TRACKS_ID で要求を対応付ける。
 * Track Alias は要求ごとに別の値を割り当てる。
 */
test("publishedTracks: 2 つの SUBSCRIBE_TRACKS が同じ Track に一致すると 2 本の PUBLISH を送る", async () => {
  const context = createPublishedTracksTestContext();
  await publishTestTrack(context, ["ns"], "alpha");

  const first = createIncomingTracksSubscription(context, 11n, ["ns"]);
  const second = createIncomingTracksSubscription(context, 13n, ["ns"]);
  const firstResults = await acceptSubscribeTracks(context, first.state, 1);
  const secondResults = await acceptSubscribeTracks(context, second.state, 1);

  const firstStream = firstResults[0];
  const secondStream = secondResults[0];
  if (firstStream === undefined || secondStream === undefined) {
    throw new Error("2 本の結果 PUBLISH ストリームが生成されていない");
  }
  const firstPublish = decodeResultPublish(firstStream);
  const secondPublish = decodeResultPublish(secondStream);

  const firstSubscribeTracksId = findParameter(
    firstPublish.parameters,
    MessageParameterType.SUBSCRIBE_TRACKS_ID,
  );
  const secondSubscribeTracksId = findParameter(
    secondPublish.parameters,
    MessageParameterType.SUBSCRIBE_TRACKS_ID,
  );
  assert.isDefined(firstSubscribeTracksId, "1 本目の PUBLISH に SUBSCRIBE_TRACKS_ID が載る");
  assert.isDefined(secondSubscribeTracksId, "2 本目の PUBLISH に SUBSCRIBE_TRACKS_ID が載る");
  if (firstSubscribeTracksId === undefined || secondSubscribeTracksId === undefined) {
    throw new Error("SUBSCRIBE_TRACKS_ID が無い");
  }
  assert.equal(decodeVarint(firstSubscribeTracksId.value)[0], 11n, "1 本目は要求 11 に対応する");
  assert.equal(decodeVarint(secondSubscribeTracksId.value)[0], 13n, "2 本目は要求 13 に対応する");
  assert.notEqual(
    firstPublish.trackAlias,
    secondPublish.trackAlias,
    "要求ごとに別の Track Alias を割り当てる",
  );
  assert.notEqual(
    firstPublish.requestId,
    secondPublish.requestId,
    "要求ごとに別の Request ID を割り当てる",
  );
});

/**
 * (e) fan-out が購読ごとの PAUSED / Location Filter を評価する
 *
 * draft-ietf-moq-transport-23 §3.1 / §3.3.1:
 * アプリの Publisher.sendObject / sendDatagram は、その Track の全 subscription の
 * うち PAUSED でなく Location Filter を通る subscription にだけ送る。
 * このテストでは 3 つの派生 subscription のうち 1 つだけが送信対象になることを、
 * 生成された単方向ストリームと datagram の数と Track Alias で確かめる。
 */
test("publishedTracks: fan-out が購読ごとの PAUSED と Location Filter を評価する", async () => {
  const context = createPublishedTracksTestContext();
  const applicationPublisher = await publishTestTrack(context, ["ns"], "alpha");

  // 購読 1: 通常の購読。Object / Datagram を受け取る。
  const normal = createIncomingTracksSubscription(context, 11n, ["ns"]);
  // 購読 2: PAUSED=1。Object / Datagram を受け取らない。
  const paused = createIncomingTracksSubscription(context, 13n, ["ns"], [], [], true);
  // 購読 3: Location Filter が Group 10 から。Group 0 の Object は範囲外。
  const filtered = createIncomingTracksSubscription(context, 15n, ["ns"]);
  filtered.state.parameters = buildSubscribeTracksParameters({
    filter: { startGroup: 10n, startObject: 0n },
  });

  // 購読 4: OBJECTID_FILTER が Object 10 から。Object 0 は不通過。
  const rangeFiltered = createIncomingTracksSubscription(
    context,
    17n,
    ["ns"],
    [],
    [{ type: "objectId", setId: 0, ranges: [{ start: 10n }] }],
  );

  const normalResult = await acceptSubscribeTracks(context, normal.state, 1);
  const pausedResult = await acceptSubscribeTracks(context, paused.state, 1);
  const filteredResult = await acceptSubscribeTracks(context, filtered.state, 1);
  const rangeFilteredResult = await acceptSubscribeTracks(context, rangeFiltered.state, 1);
  const normalPublisher = await establishResultPublish(
    context,
    normalResult[0] as TestBidirectionalStream,
  );
  const pausedPublisher = await establishResultPublish(
    context,
    pausedResult[0] as TestBidirectionalStream,
  );
  const filteredPublisher = await establishResultPublish(
    context,
    filteredResult[0] as TestBidirectionalStream,
  );
  const rangeFilteredPublisher = await establishResultPublish(
    context,
    rangeFilteredResult[0] as TestBidirectionalStream,
  );

  // 購読ごとの PublisherImpl が registry に登録されている。
  const track = context.session.publishedTracks.get(fullTrackNameKey(["ns"], "alpha"));
  assert.isDefined(track, "公開済み Track が registry に登録されている");
  assert.equal(
    track?.subscriptions.size,
    5,
    "アプリ 1 + 派生 4 の subscription が registry にある",
  );

  // Object を送る。アプリ自身と購読 1 の 2 本だけが単方向ストリームを開く。
  await applicationPublisher.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0xaa]),
  });
  await waitForCondition(
    () => context.testTransport.unidirectionalStreams.length === 2,
    "PAUSED でも Location Filter 範囲外でもない 2 つの購読にだけ Object を送る",
  );
  assert.isTrue(pausedPublisher.paused, "購読 2 は paused のままである");
  assert.isTrue(
    normalPublisher.getTrackAlias() !== pausedPublisher.getTrackAlias(),
    "購読ごとに別の Track Alias を割り当てる",
  );
  assert.isTrue(
    normalPublisher.getTrackAlias() !== filteredPublisher.getTrackAlias(),
    "購読ごとに別の Track Alias を割り当てる",
  );
  assert.isTrue(
    normalPublisher.getTrackAlias() !== rangeFilteredPublisher.getTrackAlias(),
    "購読ごとに別の Track Alias を割り当てる",
  );

  // 単方向ストリームの Subgroup Header から、送信先の Track Alias を確認する。
  const openedAliases = new Set<bigint>();
  for (const record of context.testTransport.unidirectionalStreams) {
    const firstWrite = record.writes[0];
    if (firstWrite === undefined) {
      continue;
    }
    const [header] = decodeSubgroupHeader(firstWrite);
    openedAliases.add(header.trackAlias);
  }
  assert.deepEqual(
    sortBigints([...openedAliases]),
    sortBigints([applicationPublisher.getTrackAlias(), normalPublisher.getTrackAlias()]),
    "Object はアプリ自身と購読 1 にだけ届く",
  );

  // Datagram も同じ subscription 集合にだけ送る。
  await applicationPublisher.sendDatagram({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([0xbb]),
  });
  await waitForCondition(
    () => context.testTransport.datagramChunks.length === 2,
    "fan-out の Datagram が 2 つの購読にだけ送られる",
  );
  const datagramAliases = new Set<bigint>();
  for (const chunk of context.testTransport.datagramChunks) {
    const [datagram] = decodeObjectDatagram(chunk);
    datagramAliases.add(datagram.trackAlias);
  }
  assert.deepEqual(
    sortBigints([...datagramAliases]),
    sortBigints([applicationPublisher.getTrackAlias(), normalPublisher.getTrackAlias()]),
    "Datagram はアプリ自身と購読 1 にだけ届く",
  );
});

/** §9.19.17: 後から追加した購読でも、公開済み Track の最大位置を通知する。 */
test("publishedTracks: 結果 PUBLISH と相対フィルタは公開 Track の Largest Object を共有する", async () => {
  const context = createPublishedTracksTestContext();
  const application = await publishTestTrack(context, ["ns"], "alpha");
  await application.sendObject({ groupId: 7, objectId: 3, payload: Uint8Array.of(1) });
  // 既に公開された Track に対して新しい購読を確立する。
  const late = createIncomingTracksSubscription(
    context,
    11n,
    ["ns"],
    [encodeLocationFilterParameter({ nextObject: true })],
  );
  const [stream] = await acceptSubscribeTracks(context, late.state, 1);
  if (stream === undefined) throw new Error("結果 PUBLISH が見つからない");
  const publish = decodeResultPublish(stream);
  const largest = findParameter(publish.parameters, MessageParameterType.LARGEST_OBJECT);
  assert.deepEqual(largest && getParameterLocationValue(largest), { group: 7n, object: 3n });

  const derived = await establishResultPublish(context, stream);
  assert.deepEqual(derived.getResolvedLocationFilter()?.start, { group: 7n, object: 4n });
  derived.setPaused(true);
  await application.sendDatagram({ groupId: 8, objectId: 2, payload: Uint8Array.of(2) });
  // 停止中の購読への配送がなくても、Track の最大位置は両方の購読から見える。
  assert.deepEqual(derived.getLargestLocation(), { group: 8n, object: 2n });
  await application.done();
});

/**
 * (g) Group の途中から確立した subscription への fan-out
 *
 * draft-ietf-moq-transport-23 §7.1 / §12.1:
 * 同じ Track の同じ (Group, Object) を複数の PUBLISH subscription へ送るとき、
 * Subgroup ID / Publisher Priority が subscription 間で食い違うと、relay は
 * その Track を Malformed として扱い PUBLISH_DONE (MALFORMED_TRACK) を送る。
 * Group の途中から確立した subscription は、Track で最初に開いた Subgroup ID を
 * EXPLICIT_EXT で明示し、Priority も Track で固定した値を使わなければならない。
 */
test("publishedTracks: Group の途中から確立した subscription は同じ Subgroup ID / Priority で fan-out を受ける", async () => {
  const context = createPublishedTracksTestContext();
  const applicationPublisher = await publishTestTrack(context, ["ns"], "alpha");

  // Object 0 を送って、Track の Subgroup 0 / Publisher Priority 7 を確定する。
  await applicationPublisher.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0x00]),
    priority: 7,
  });
  await waitForCondition(
    () => context.testTransport.unidirectionalStreams.length === 1,
    "アプリ自身の subscription が Subgroup ストリームを開く",
  );

  // 同じ Group の途中で SUBSCRIBE_TRACKS の結果 PUBLISH を確立する。
  // この時点では既に Object 0 を送っているため、確立後は Group の途中からになる。
  const late = createIncomingTracksSubscription(context, 11n, ["ns"]);
  const lateResult = await acceptSubscribeTracks(context, late.state, 1);
  const latePublisher = await establishResultPublish(
    context,
    lateResult[0] as TestBidirectionalStream,
  );

  // Object 1 を、Subgroup を開いたときと違う Priority を指定して送る。
  // wire に載る Priority は Track で固定した 7 のままでなければならない
  // (§5.1.1: 1 つの Subgroup は 1 つの Publisher Priority を持つ)。
  await applicationPublisher.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([0x01]),
    priority: 200,
  });
  await waitForCondition(
    () => context.testTransport.unidirectionalStreams.length === 2,
    "Group の途中から確立した subscription も同じ Group の Object を受ける",
  );

  // 各 subscription の Subgroup Header を Track Alias で引く。
  const headerByAlias = new Map<bigint, ReturnType<typeof decodeSubgroupHeader>[0]>();
  for (const record of context.testTransport.unidirectionalStreams) {
    const firstWrite = record.writes[0];
    if (firstWrite === undefined) {
      continue;
    }
    const [header] = decodeSubgroupHeader(firstWrite);
    headerByAlias.set(header.trackAlias, header);
  }
  const applicationHeader = headerByAlias.get(applicationPublisher.getTrackAlias());
  const lateHeader = headerByAlias.get(latePublisher.getTrackAlias());
  assert.isDefined(applicationHeader, "アプリ自身の subscription の Header がある");
  assert.isDefined(lateHeader, "途中から確立した subscription の Header がある");

  // アプリ自身は先頭 Object 0 から Subgroup を開いたため、FIRST_OBJ_EXT に
  // FIRST_OBJECT ビットが付く。
  assert.equal(applicationHeader?.type, SubgroupHeaderType.FIRST_OBJ_EXT_FIRST);
  assert.isUndefined(
    applicationHeader?.subgroupId,
    "FIRST_OBJ_EXT は Subgroup ID をフィールドに持たない",
  );
  // 途中から確立した subscription は Subgroup ID 0 を明示する EXPLICIT_EXT を使う。
  // FIRST_OBJECT ビットは、そのストリームの先頭 Object が Subgroup の最初の
  // Object ではないため立てない (§2.2)。
  assert.equal(lateHeader?.type, SubgroupHeaderType.EXPLICIT_EXT);
  assert.equal(lateHeader?.subgroupId, 0n, "Track 共通の Subgroup ID 0 を明示する");
  assert.isFalse(lateHeader?.firstObject, "Subgroup の先頭 Object ではない");
  // Priority はどちらの subscription も Track で固定した 7 になる。
  assert.equal(applicationHeader?.publisherPriority, 7);
  assert.equal(lateHeader?.publisherPriority, 7, "Track で固定した Priority を共有する");

  // Datagram も Subscription 間で Priority を食い違わせない (§7.1)。
  // Datagram は Subgroup を持たないため、Priority だけを比べる。
  await applicationPublisher.sendDatagram({
    groupId: 0,
    objectId: 2,
    payload: new Uint8Array([0x02]),
    priority: 9,
  });
  await waitForCondition(
    () => context.testTransport.datagramChunks.length === 2,
    "Datagram が 2 つの subscription へ届く",
  );
  const datagramPriorities = context.testTransport.datagramChunks.map(
    (chunk) => decodeObjectDatagram(chunk)[0].publisherPriority,
  );
  assert.deepEqual(datagramPriorities, [9, 9], "Datagram の Priority も subscription 間で一致する");
});

/** 送信済みの単方向ストリームとその Subgroup Header */
interface PublishedDataStream {
  header: ReturnType<typeof decodeSubgroupHeader>[0];
  record: SubgroupStreamRecord;
}

/**
 * 同じ Track を 2 つのアプリ購読で公開する
 *
 * 同じ Full Track Name の PublisherImpl は 1 つの PublishedTrackState を共有し、
 * どちらの sendObject からでも他の購読へ fan-out する。
 */
async function publishSameTrackTwice(
  context: PublishedTracksTestContext,
): Promise<[PublisherImpl, PublisherImpl]> {
  const first = await publishTestTrack(context, ["ns"], "alpha");
  const second = await publishTestTrack(context, ["ns"], "alpha");
  return [first, second];
}

/**
 * 送信済みの単方向ストリームを Track Alias ごとに Header と記録へ対応付ける
 *
 * このヘルパーを使うテストでは 1 つの Track Alias につき 1 本の Subgroup ストリームだけを送る。
 */
function publishedDataStreamsByTrackAlias(
  context: PublishedTracksTestContext,
): Map<bigint, PublishedDataStream> {
  const streams = new Map<bigint, PublishedDataStream>();
  for (const record of context.testTransport.unidirectionalStreams) {
    const firstWrite = record.writes[0];
    if (firstWrite === undefined) {
      continue;
    }
    const [header] = decodeSubgroupHeader(firstWrite);
    streams.set(header.trackAlias, { header, record });
  }
  return streams;
}

/**
 * 指定した Track Alias と Group の単方向ストリームを取り出す
 *
 * 同じ Track Alias が複数の Group のストリームを開くテストで使う。
 */
function publishedDataStreamForGroup(
  context: PublishedTracksTestContext,
  trackAlias: bigint,
  groupId: bigint,
): PublishedDataStream | undefined {
  for (const record of context.testTransport.unidirectionalStreams) {
    const firstWrite = record.writes[0];
    if (firstWrite === undefined) {
      continue;
    }
    const [header] = decodeSubgroupHeader(firstWrite);
    if (header.trackAlias === trackAlias && header.groupId === groupId) {
      return { header, record };
    }
  }
  return undefined;
}

/** 単方向ストリームが期待本数だけ終了するまで待つ。 */
async function waitForDataStreamTerminations(
  context: PublishedTracksTestContext,
  expectedCount: number,
): Promise<void> {
  await waitForCondition(() => {
    const streams = context.testTransport.unidirectionalStreams;
    return (
      streams.length === expectedCount &&
      streams.every((stream) => stream.closeCount + stream.abortCount > 0)
    );
  }, `単方向ストリーム ${expectedCount} 本が終了する`);
}

/**
 * 一方の購読が Group 0 を FIN で完了させた後、別の購読が同じ Group へ送れないことを
 * 確かめる。もう一方の購読は一時停止して FIN を受け取らないため、Track 共通の完了
 * 状態だけが後続送信を拒否する。
 *
 * @param useEndOfGroupStatus true なら ObjectStatus.END_OF_GROUP、false なら
 *   endOfSubgroup で FIN を出す
 */
async function assertGroupFinRejectsOtherSubscription(useEndOfGroupStatus: boolean): Promise<void> {
  const context = createPublishedTracksTestContext();
  const [first, second] = await publishSameTrackTwice(context);
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  await waitForCondition(
    () => context.testTransport.unidirectionalStreams.length === 2,
    "2 つの購読が Group 0 のストリームを開く",
  );
  const firstStream = publishedDataStreamForGroup(context, first.getTrackAlias(), 0n);
  const secondStream = publishedDataStreamForGroup(context, second.getTrackAlias(), 0n);
  if (firstStream === undefined || secondStream === undefined) {
    throw new Error("Group 0 の Subgroup ストリームが揃っていない");
  }
  await waitForCondition(
    () => secondStream.record.writes.length === 2,
    "2 つ目の購読が Group 0 の Object 0 を書く",
  );

  second.setPaused(true);
  await first.sendObject({
    groupId: 0,
    objectId: 1,
    payload: useEndOfGroupStatus ? new Uint8Array() : new Uint8Array([1]),
    priority: 7,
    ...(useEndOfGroupStatus ? { status: ObjectStatus.END_OF_GROUP } : { endOfSubgroup: true }),
  });
  await waitForCondition(
    () => firstStream.record.closeCount === 1,
    "1 つ目の購読の Group 0 が FIN で閉じる",
  );
  second.setPaused(false);
  await second.sendObject({
    groupId: 0,
    objectId: 2,
    payload: new Uint8Array([2]),
    priority: 7,
  });
  await waitForMacrotask();
  await waitForCondition(
    () => secondStream.record.closeCount + secondStream.record.abortCount > 0,
    "2 つ目の購読の Group 0 が閉じる",
  );

  assert.lengthOf(context.testTransport.unidirectionalStreams, 2);
  assert.lengthOf(secondStream.record.writes, 2);
  assert.equal(secondStream.record.closeCount, 0);
  assert.equal(secondStream.record.abortCount, 1);
  assert.deepEqual(secondStream.record.abortReasons, ["subgroup omitted objects"]);
  await second.done();
}

/**
 * draft-ietf-moq-transport-23 §2.2 / §11.3.2:
 * 全購読が Object 0 を見送った場合は Subgroup を確定しない。Object 1 が Subgroup 1 を
 * 新しく開き、元の Publisher がその Subgroup で最初に発行した Object なので
 * FIRST_OBJECT=1、見送りは別 Subgroup のものなので FIN になる。
 */
test("publishedTracks: 全購読が先頭 Object を見送ると次の Object が新しい Subgroup を FIRST_OBJECT=1 で開き FIN する", async () => {
  const context = createPublishedTracksTestContext();
  const [first, second] = await publishSameTrackTwice(context);
  first.setPaused(true);
  second.setPaused(true);
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  assert.isEmpty(context.testTransport.unidirectionalStreams);

  first.setPaused(false);
  second.setPaused(false);
  await first.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([1]),
    priority: 200,
    endOfSubgroup: true,
  });
  await waitForDataStreamTerminations(context, 2);

  const streams = publishedDataStreamsByTrackAlias(context);
  assert.equal(streams.size, 2);
  for (const trackAlias of [first.getTrackAlias(), second.getTrackAlias()]) {
    const stream = streams.get(trackAlias);
    if (stream === undefined) {
      throw new Error(`Track Alias ${trackAlias} の Subgroup ストリームが無い`);
    }
    assert.equal(stream.header.type, SubgroupHeaderType.FIRST_OBJ_EXT_FIRST);
    assert.equal(stream.header.groupId, 0n);
    assert.isTrue(stream.header.firstObject);
    // Object 0 の見送りだけでは Priority を確定しない。Object 1 の受付で 200 になる。
    assert.equal(stream.header.publisherPriority, 200);
    // FIRST_OBJ_EXT では Subgroup ID は先頭 Object ID になる。
    const [fields] = decodeObjectFields(
      stream.record.writes[1] ?? new Uint8Array(),
      stream.header.type,
    );
    assert.equal(fields.objectIdDelta, 1n);
    assert.equal(stream.record.closeCount, 1);
    assert.equal(stream.record.abortCount, 0);
  }
});

/**
 * draft-ietf-moq-transport-23 §2.2 / §7.1 / §11.3.2:
 * 同じ sendObject で片方だけが Object 0 を受け付け、両方が Object 1 を送る場合は、
 * どちらが呼び出し元でも Track 共通の Subgroup ID 0 と Publisher Priority を共有する。
 * 先頭から送った購読は FIRST_OBJECT=1 のストリームを FIN し、先頭を見送った購読は
 * FIRST_OBJECT=0 で同じ Subgroup に途中参加して RESET する。
 */
async function assertSharedSubgroupWithFirstObjectOmission(
  pausedPublisherIndex: 0 | 1,
  secondObjectCallerIndex: 0 | 1,
): Promise<void> {
  const context = createPublishedTracksTestContext();
  const [first, second] = await publishSameTrackTwice(context);
  const pausedPublisher = pausedPublisherIndex === 0 ? first : second;
  const acceptingPublisher = pausedPublisherIndex === 0 ? second : first;

  pausedPublisher.setPaused(true);
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  pausedPublisher.setPaused(false);
  await (secondObjectCallerIndex === 0 ? first : second).sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([1]),
    priority: 200,
    endOfSubgroup: true,
  });
  await waitForDataStreamTerminations(context, 2);

  const streams = publishedDataStreamsByTrackAlias(context);
  assert.equal(streams.size, 2);
  const acceptingStream = streams.get(acceptingPublisher.getTrackAlias());
  const omittingStream = streams.get(pausedPublisher.getTrackAlias());
  if (acceptingStream === undefined || omittingStream === undefined) {
    throw new Error("2 つの購読の Subgroup ストリームが揃っていない");
  }

  assert.equal(acceptingStream.header.type, SubgroupHeaderType.FIRST_OBJ_EXT_FIRST);
  assert.equal(acceptingStream.header.groupId, 0n);
  assert.isTrue(acceptingStream.header.firstObject);
  assert.equal(acceptingStream.header.publisherPriority, 7);
  const [acceptingFields] = decodeObjectFields(
    acceptingStream.record.writes[1] ?? new Uint8Array(),
    acceptingStream.header.type,
  );
  assert.equal(acceptingFields.objectIdDelta, 0n);
  assert.equal(acceptingStream.record.closeCount, 1);
  assert.equal(acceptingStream.record.abortCount, 0);

  assert.equal(omittingStream.header.type, SubgroupHeaderType.EXPLICIT_EXT);
  assert.equal(omittingStream.header.groupId, 0n);
  assert.equal(omittingStream.header.subgroupId, 0n);
  assert.isFalse(omittingStream.header.firstObject);
  assert.equal(omittingStream.header.publisherPriority, 7);
  const [omittingFields] = decodeObjectFields(
    omittingStream.record.writes[1] ?? new Uint8Array(),
    omittingStream.header.type,
  );
  assert.equal(omittingFields.objectIdDelta, 1n);
  assert.equal(omittingStream.record.closeCount, 0);
  assert.equal(omittingStream.record.abortCount, 1);
  assert.deepEqual(omittingStream.record.abortReasons, ["subgroup omitted objects"]);
}

test("publishedTracks: 先頭を見送った購読が呼び出しても共有 Subgroup に途中参加して RESET する", async () => {
  await assertSharedSubgroupWithFirstObjectOmission(0, 0);
});

test("publishedTracks: 先頭を見送った購読が別の呼び出しで加わっても共有 Subgroup に途中参加して RESET する", async () => {
  await assertSharedSubgroupWithFirstObjectOmission(1, 1);
});

test("publishedTracks: 1 つ目の購読が先頭を見送り 2 つ目が Object 1 を送る場合も共有 Subgroup に途中参加して RESET する", async () => {
  await assertSharedSubgroupWithFirstObjectOmission(0, 1);
});

test("publishedTracks: 2 つ目の購読が先頭を見送り 1 つ目が Object 1 を送る場合も共有 Subgroup に途中参加して RESET する", async () => {
  await assertSharedSubgroupWithFirstObjectOmission(1, 0);
});

/**
 * draft-ietf-moq-transport-23 §11.3.2:
 * 別 Group の送信をキュー内で見送った後も、同じ Group のストリームが開いている間は、
 * そのストリームの Subgroup を見送り先として記録する。paused 中の見送りがあるのに
 * FIN で閉じると、購読者は欠落を検出できない。
 */
test("publishedTracks: 別 Group のキュー内見送り後も開いている Subgroup の見送りとして RESET する", async () => {
  const context = createPublishedTracksTestContext();
  const publisher = await publishTestTrack(context, ["ns"], "alpha");
  await publisher.sendObject({ groupId: 0, objectId: 0, payload: new Uint8Array([0]) });

  // Group 1 の送信を受け付けた直後に一時停止し、キュー内で見送らせる。
  const groupOne = publisher.sendObject({
    groupId: 1,
    objectId: 0,
    payload: new Uint8Array([1]),
  });
  publisher.setPaused(true);
  await groupOne;
  // paused のまま、開いている Group 0 Subgroup 0 の Object 1 を見送る。
  await publisher.sendObject({ groupId: 0, objectId: 1, payload: new Uint8Array([2]) });
  publisher.setPaused(false);
  await publisher.sendObject({
    groupId: 0,
    objectId: 2,
    payload: new Uint8Array([3]),
    endOfSubgroup: true,
  });
  await waitForDataStreamTerminations(context, 1);

  const stream = publishedDataStreamsByTrackAlias(context).get(publisher.getTrackAlias());
  if (stream === undefined) {
    throw new Error("Group 0 の Subgroup ストリームが無い");
  }
  assert.equal(stream.header.type, SubgroupHeaderType.FIRST_OBJ_EXT_FIRST);
  assert.equal(stream.header.groupId, 0n);
  assert.isTrue(stream.header.firstObject);
  assert.equal(stream.record.abortCount, 1);
  assert.equal(stream.record.closeCount, 0);
  assert.deepEqual(stream.record.abortReasons, ["subgroup omitted objects"]);
});

/**
 * draft-ietf-moq-transport-23 §7.1:
 * 同じ Track の同じ (Group, Object) を購読間で異なる Subgroup へ送ってはならない。
 * 片方のキュー内 Group 切替見送りで current/shared が進んだ後に元 Group へ戻っても、
 * fan-out 先は同じ Subgroup 0 を使う。先頭を一時停止で見送った購読は RESET する。
 */
test("publishedTracks: キュー内の Group 切替見送り後も fan-out 先と共有 Subgroup を一致させる", async () => {
  const context = createPublishedTracksTestContext();
  const [first, second] = await publishSameTrackTwice(context);
  second.setPaused(true);
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });

  // first の Group 1 送信を受け付けた直後に一時停止し、キュー内で見送らせる。
  // この間、first の Group 0 Subgroup 0 のストリームは開いたままである。
  const groupOne = first.sendObject({
    groupId: 1,
    objectId: 0,
    payload: new Uint8Array([1]),
    priority: 7,
  });
  first.setPaused(true);
  await groupOne;
  first.setPaused(false);
  second.setPaused(false);

  await first.sendObject({
    groupId: 0,
    objectId: 2,
    payload: new Uint8Array([2]),
    priority: 7,
    endOfSubgroup: true,
  });
  await waitForDataStreamTerminations(context, 2);

  const streams = publishedDataStreamsByTrackAlias(context);
  const firstStream = streams.get(first.getTrackAlias());
  const secondStream = streams.get(second.getTrackAlias());
  if (firstStream === undefined || secondStream === undefined) {
    throw new Error("2 つの購読の Subgroup ストリームが揃っていない");
  }
  assert.equal(firstStream.header.type, SubgroupHeaderType.FIRST_OBJ_EXT_FIRST);
  assert.equal(firstStream.header.groupId, 0n);
  assert.isTrue(firstStream.header.firstObject);
  assert.equal(firstStream.header.publisherPriority, 7);
  assert.equal(firstStream.record.closeCount, 1);
  assert.equal(firstStream.record.abortCount, 0);

  assert.equal(secondStream.header.type, SubgroupHeaderType.EXPLICIT_EXT);
  assert.equal(secondStream.header.groupId, 0n);
  assert.equal(secondStream.header.subgroupId, 0n);
  assert.isFalse(secondStream.header.firstObject);
  assert.equal(secondStream.header.publisherPriority, 7);
  const [secondFields] = decodeObjectFields(
    secondStream.record.writes[1] ?? new Uint8Array(),
    secondStream.header.type,
  );
  assert.equal(secondFields.objectIdDelta, 2n);
  assert.equal(secondStream.record.closeCount, 0);
  assert.equal(secondStream.record.abortCount, 1);
  assert.deepEqual(secondStream.record.abortReasons, ["subgroup omitted objects"]);
});

/**
 * draft-ietf-moq-transport-23 §11.3.2:
 * 送信元がまだその Group のストリームを持たなくても、別の購読が同じ Group の
 * Subgroup 0 を開いていれば、paused で見送った Object はその Subgroup 0 の不足になる。
 * 送信元自身のストリームだけを見て候補 Subgroup に記録すると、後に Subgroup 0 へ
 * 参加して FIN で閉じてしまう。
 */
test("publishedTracks: 別購読が開いている Subgroup を送信元の見送り先にする", async () => {
  const context = createPublishedTracksTestContext();
  const [first, second] = await publishSameTrackTwice(context);
  second.setLocationFilter({ startGroup: 0n, startObject: 1n });
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });

  // first の Group 1 送信は paused で見送り、second が Group 1 Subgroup 0 を開く。
  first.setPaused(true);
  await first.sendObject({
    groupId: 1,
    objectId: 0,
    payload: new Uint8Array([1]),
    priority: 7,
  });
  second.setPaused(true);
  first.setPaused(false);
  // second は Group 0 のストリームを持たないが、first が Group 0 Subgroup 0 を
  // 開いているため、paused で見送った Object 1 はその Subgroup 0 に記録される。
  await second.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([2]),
    priority: 7,
  });
  second.setPaused(false);
  await second.sendObject({
    groupId: 0,
    objectId: 2,
    payload: new Uint8Array([3]),
    priority: 7,
    endOfSubgroup: true,
  });
  await waitForDataStreamTerminations(context, 3);

  const firstGroupZero = publishedDataStreamForGroup(context, first.getTrackAlias(), 0n);
  const secondGroupZero = publishedDataStreamForGroup(context, second.getTrackAlias(), 0n);
  if (firstGroupZero === undefined || secondGroupZero === undefined) {
    throw new Error("Group 0 の Subgroup ストリームが揃っていない");
  }
  assert.equal(firstGroupZero.header.type, SubgroupHeaderType.FIRST_OBJ_EXT_FIRST);
  assert.equal(firstGroupZero.header.groupId, 0n);
  assert.isTrue(firstGroupZero.header.firstObject);
  assert.equal(firstGroupZero.record.closeCount, 1);
  assert.equal(firstGroupZero.record.abortCount, 0);

  assert.equal(secondGroupZero.header.type, SubgroupHeaderType.EXPLICIT_EXT);
  assert.equal(secondGroupZero.header.groupId, 0n);
  assert.equal(secondGroupZero.header.subgroupId, 0n);
  assert.isFalse(secondGroupZero.header.firstObject);
  assert.equal(secondGroupZero.header.publisherPriority, 7);
  const [secondFields] = decodeObjectFields(
    secondGroupZero.record.writes[1] ?? new Uint8Array(),
    secondGroupZero.header.type,
  );
  assert.equal(secondFields.objectIdDelta, 2n);
  assert.equal(secondGroupZero.record.closeCount, 0);
  assert.equal(secondGroupZero.record.abortCount, 1);
  assert.deepEqual(secondGroupZero.record.abortReasons, ["subgroup omitted objects"]);
});

/**
 * draft-ietf-moq-transport-23 §7.1:
 * 同じ Track で Group 0 と Group 1 のストリームが同時に開いていても、送信先 Group の
 * 開いている Subgroup を基準にする。別 Group の見送りで shared が動いた後に Group 1 へ
 * 送っても、既存の Group 1 Subgroup 0 を無視して新しい Subgroup 2 を開かない。
 */
test("publishedTracks: 複数 Group のストリームが開いていても送信先 Group の既存 Subgroup へ揃える", async () => {
  const context = createPublishedTracksTestContext();
  const [first, second] = await publishSameTrackTwice(context);
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });

  // first を paused にして Group 1 の先頭を送ると、second が Group 1 Subgroup 0 を開く。
  first.setPaused(true);
  await first.sendObject({
    groupId: 1,
    objectId: 0,
    payload: new Uint8Array([1]),
    priority: 7,
  });
  await waitForCondition(
    () => publishedDataStreamForGroup(context, second.getTrackAlias(), 1n) !== undefined,
    "2 つ目の購読が Group 1 のストリームを開く",
  );
  second.setPaused(true);
  // paused のまま Group 0 の Object 1 を見送ると、first の Group 0 Subgroup 0 に記録される。
  await first.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([2]),
    priority: 7,
  });
  first.setPaused(false);

  // first は Group 1 のストリームを持たないが、second が Group 1 Subgroup 0 を開いている。
  await first.sendObject({
    groupId: 1,
    objectId: 2,
    payload: new Uint8Array([3]),
    priority: 7,
  });
  second.setPaused(false);
  await first.sendObject({
    groupId: 1,
    objectId: 3,
    payload: new Uint8Array([4]),
    priority: 7,
    endOfSubgroup: true,
  });
  await waitForDataStreamTerminations(context, 4);

  const firstGroupOne = publishedDataStreamForGroup(context, first.getTrackAlias(), 1n);
  const secondGroupOne = publishedDataStreamForGroup(context, second.getTrackAlias(), 1n);
  if (firstGroupOne === undefined || secondGroupOne === undefined) {
    throw new Error("Group 1 の Subgroup ストリームが揃っていない");
  }
  assert.equal(firstGroupOne.header.type, SubgroupHeaderType.EXPLICIT_EXT);
  assert.equal(firstGroupOne.header.groupId, 1n);
  assert.equal(firstGroupOne.header.subgroupId, 0n);
  assert.isFalse(firstGroupOne.header.firstObject);
  assert.equal(firstGroupOne.header.publisherPriority, 7);
  const [firstFields] = decodeObjectFields(
    firstGroupOne.record.writes[1] ?? new Uint8Array(),
    firstGroupOne.header.type,
  );
  assert.equal(firstFields.objectIdDelta, 2n);
  assert.equal(firstGroupOne.record.closeCount, 0);
  assert.equal(firstGroupOne.record.abortCount, 1);
  assert.deepEqual(firstGroupOne.record.abortReasons, ["subgroup omitted objects"]);

  assert.equal(secondGroupOne.header.type, SubgroupHeaderType.FIRST_OBJ_EXT_FIRST);
  assert.equal(secondGroupOne.header.groupId, 1n);
  assert.isTrue(secondGroupOne.header.firstObject);
  assert.equal(secondGroupOne.header.publisherPriority, 7);
  assert.equal(secondGroupOne.record.closeCount, 0);
  assert.equal(secondGroupOne.record.abortCount, 1);
  assert.deepEqual(secondGroupOne.record.abortReasons, ["subgroup omitted objects"]);
});

/**
 * draft-ietf-moq-transport-23 §2.2 / §7.1:
 * 両購読が Group 0 の先頭 Object を受け付けた後にキュー内で見送られ、ストリームを
 * 開いていなくても、受付で確定した Subgroup 0 は別 Group の受付で失わない。
 * 後から Group 0 の Object 1 を送ると、両購読とも Subgroup 0 で送る。
 */
test("publishedTracks: 受付済みで未オープンの Subgroup を別 Group の受付後も共有する", async () => {
  const context = createPublishedTracksTestContext();
  const [first, second] = await publishSameTrackTwice(context);

  // 両購読が Group 0 Object 0 を受け付けてから、内部送信が始まる前に一時停止する。
  const accepted = first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  first.setPaused(true);
  second.setPaused(true);
  await accepted;
  await waitForMacrotask();
  assert.isEmpty(context.testTransport.unidirectionalStreams);

  // second だけ再開して Group 1 の先頭を送る。first は paused のままで Group 0 の
  // 受付だけが残る。別 Group の受付で Group 0 の確定値が失われないことを確かめる。
  second.setPaused(false);
  await second.sendObject({
    groupId: 1,
    objectId: 0,
    payload: new Uint8Array([1]),
    priority: 7,
  });
  first.setPaused(false);
  await second.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([2]),
    priority: 7,
  });
  await second.sendObject({
    groupId: 0,
    objectId: 2,
    payload: new Uint8Array([3]),
    priority: 7,
    endOfSubgroup: true,
  });
  await waitForDataStreamTerminations(context, 3);

  const firstGroupZero = publishedDataStreamForGroup(context, first.getTrackAlias(), 0n);
  const secondGroupZero = publishedDataStreamForGroup(context, second.getTrackAlias(), 0n);
  const secondGroupOne = publishedDataStreamForGroup(context, second.getTrackAlias(), 1n);
  if (
    firstGroupZero === undefined ||
    secondGroupZero === undefined ||
    secondGroupOne === undefined
  ) {
    throw new Error("Group 0 と Group 1 の Subgroup ストリームが揃っていない");
  }
  assert.equal(secondGroupOne.header.type, SubgroupHeaderType.FIRST_OBJ_EXT_FIRST);
  assert.equal(secondGroupOne.header.groupId, 1n);
  assert.equal(secondGroupOne.record.closeCount, 1);
  assert.equal(secondGroupOne.record.abortCount, 0);

  for (const stream of [firstGroupZero, secondGroupZero]) {
    assert.equal(stream.header.type, SubgroupHeaderType.EXPLICIT_EXT);
    assert.equal(stream.header.groupId, 0n);
    assert.equal(stream.header.subgroupId, 0n);
    assert.isFalse(stream.header.firstObject);
    assert.equal(stream.header.publisherPriority, 7);
    const [fields] = decodeObjectFields(
      stream.record.writes[1] ?? new Uint8Array(),
      stream.header.type,
    );
    assert.equal(fields.objectIdDelta, 1n);
    assert.equal(stream.record.closeCount, 0);
    assert.equal(stream.record.abortCount, 1);
    assert.deepEqual(stream.record.abortReasons, ["subgroup omitted objects"]);
  }
});

/**
 * draft-ietf-moq-transport-23 §3.1 / §9.9:
 * 購読 A が Group 0 を FIN で閉じても、その前に受け付けられていた購読 B の
 * Object は配信しなければならない。B の送信を書き込み途中で止め、A の FIN の
 * 完了後に再開させても、B のストリームに最終 Object が届いて両ストリームの
 * 最終 Object が一致することを確かめる。
 */
test("publishedTracks: Group の FIN 前に受け付けた別購読の Object は FIN 後も配信する", async () => {
  let targetTrackAlias: bigint | undefined;
  let releaseWrite!: () => void;
  let notifyHeld!: () => void;
  const writeGate = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  const held = new Promise<void>((resolve) => {
    notifyHeld = resolve;
  });
  let holdOnce = true;
  const context = createPublishedTracksTestContext({}, (record) => {
    return new WritableStream<Uint8Array>({
      async write(chunk) {
        record.writes.push(chunk);
        if (holdOnce && targetTrackAlias !== undefined && record.writes.length === 1) {
          const [header] = decodeSubgroupHeader(chunk);
          if (header.trackAlias === targetTrackAlias) {
            holdOnce = false;
            notifyHeld();
            await writeGate;
          }
        }
      },
      close() {
        record.closeCount += 1;
      },
      abort(reason) {
        record.abortCount += 1;
        record.abortReasons.push(reason);
      },
    });
  });
  const [first, second] = await publishSameTrackTwice(context);
  targetTrackAlias = second.getTrackAlias();

  // 1 つ目の購読の Object 0 は 2 つ目の購読にも fan-out され、2 つ目の購読の
  // ストリームは Header の書き込みで止まる。
  const firstObjectZero = first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  await held;

  // 2 つ目の購読が止まっている間に、1 つ目の購読が Group 0 の最終 Object を送って
  // FIN を完了する。2 つ目の購読の Object 1 は、この FIN より前に fan-out で
  // 受け付けられている。
  await first.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([1, 2]),
    priority: 7,
    endOfSubgroup: true,
  });
  await firstObjectZero;
  const firstStream = publishedDataStreamForGroup(context, first.getTrackAlias(), 0n);
  if (firstStream === undefined) {
    throw new Error("1 つ目の購読の Group 0 ストリームが無い");
  }
  await waitForCondition(
    () => firstStream.record.closeCount === 1,
    "1 つ目の購読の Group 0 が FIN で閉じる",
  );

  // 2 つ目の購読を再開する。受付済みの Object 0 と Object 1 は、Group 全体が
  // FIN で閉じた後も自分のストリームへ配信される。
  releaseWrite();
  const secondStream = publishedDataStreamForGroup(context, second.getTrackAlias(), 0n);
  if (secondStream === undefined) {
    throw new Error("2 つ目の購読の Group 0 ストリームが無い");
  }
  await waitForCondition(
    () => secondStream.record.writes.length === 3 && secondStream.record.closeCount === 1,
    "2 つ目の購読が Group 0 の Object 0 と Object 1 を書いて FIN で閉じる",
  );

  assert.equal(secondStream.header.type, SubgroupHeaderType.FIRST_OBJ_EXT_FIRST);
  assert.equal(secondStream.header.groupId, 0n);
  assert.isTrue(secondStream.header.firstObject);
  assert.equal(secondStream.record.abortCount, 0);
  const [firstLast] = decodeObjectFields(
    firstStream.record.writes[2] ?? new Uint8Array(),
    firstStream.header.type,
  );
  const [secondLast] = decodeObjectFields(
    secondStream.record.writes[2] ?? new Uint8Array(),
    secondStream.header.type,
  );
  assert.equal(secondLast.objectIdDelta, firstLast.objectIdDelta);
  assert.equal(firstLast.objectIdDelta, 0n);
  assert.equal(firstLast.payloadLength, 2n);
  assert.equal(secondLast.payloadLength, 2n);
});

/**
 * draft-ietf-moq-transport-23 §11.3.2 / §12.1:
 * closeSubgroup が FIN で閉じた Group は Track 全体で完了する。別の購読が同じ
 * Group の Subgroup を継続して Object を送らず、新しいストリームも開かない。
 */
test("publishedTracks: closeSubgroup の FIN 後は別購読も同じ Group へ送らない", async () => {
  const context = createPublishedTracksTestContext();
  const [first, second] = await publishSameTrackTwice(context);
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  await waitForCondition(
    () => context.testTransport.unidirectionalStreams.length === 2,
    "2 つの購読が Group 0 のストリームを開く",
  );
  const secondStream = publishedDataStreamForGroup(context, second.getTrackAlias(), 0n);
  if (secondStream === undefined) {
    throw new Error("2 つ目の購読の Group 0 ストリームが無い");
  }
  const firstStream = publishedDataStreamForGroup(context, first.getTrackAlias(), 0n);
  if (firstStream === undefined) {
    throw new Error("1 つ目の購読の Group 0 ストリームが無い");
  }
  await waitForCondition(
    () => secondStream.record.writes.length === 2,
    "2 つ目の購読が Group 0 の Object 0 を書く",
  );

  await first.closeSubgroup();
  await waitForCondition(
    () => firstStream.record.closeCount === 1,
    "1 つ目の購読の Group 0 が FIN で閉じる",
  );
  await second.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([1]),
    priority: 7,
  });
  await waitForMacrotask();
  await waitForCondition(
    () => secondStream.record.closeCount === 1,
    "2 つ目の購読の Group 0 が FIN で閉じる",
  );

  assert.lengthOf(context.testTransport.unidirectionalStreams, 2);
  assert.lengthOf(secondStream.record.writes, 2);
  assert.equal(secondStream.record.closeCount, 1);
  assert.equal(secondStream.record.abortCount, 0);
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §9.9 / §11.3.2 / §12.1:
 * done が開いている Subgroup を FIN で閉じた場合も、Track 全体でその Group が
 * 完了する。残った購読から同じ Group の Subgroup へ送信しない。
 */
test("publishedTracks: done の FIN 後は別購読も同じ Group へ送らない", async () => {
  const context = createPublishedTracksTestContext();
  const [first, second] = await publishSameTrackTwice(context);
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  await waitForCondition(
    () => context.testTransport.unidirectionalStreams.length === 2,
    "2 つの購読が Group 0 のストリームを開く",
  );
  const secondStream = publishedDataStreamForGroup(context, second.getTrackAlias(), 0n);
  if (secondStream === undefined) {
    throw new Error("2 つ目の購読の Group 0 ストリームが無い");
  }
  const firstStream = publishedDataStreamForGroup(context, first.getTrackAlias(), 0n);
  if (firstStream === undefined) {
    throw new Error("1 つ目の購読の Group 0 ストリームが無い");
  }
  await waitForCondition(
    () => secondStream.record.writes.length === 2,
    "2 つ目の購読が Group 0 の Object 0 を書く",
  );

  await first.done();
  assert.equal(firstStream.record.closeCount, 1);
  await second.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([1]),
    priority: 7,
  });
  await waitForMacrotask();
  await waitForCondition(
    () => secondStream.record.closeCount === 1,
    "2 つ目の購読の Group 0 が FIN で閉じる",
  );

  assert.lengthOf(context.testTransport.unidirectionalStreams, 2);
  assert.lengthOf(secondStream.record.writes, 2);
  assert.equal(secondStream.record.closeCount, 1);
  assert.equal(secondStream.record.abortCount, 0);
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §9.5.1 / §11.3.2:
 * REQUEST_UPDATE 拒否による購読終了 (UPDATE_FAILED) は購読単位の早期終了であり、
 * 開いている Subgroup を RESET で閉じる。Track 全体の Group 完了にしないため、
 * 同じ Track の他の購読は同じ Group へ送信し続けられる。
 */
test("publishedTracks: UPDATE_FAILED の購読終了は他購読の Group を閉じず RESET する", async () => {
  const context = createPublishedTracksTestContext();
  const [first, second] = await publishSameTrackTwice(context);
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  await waitForCondition(
    () => context.testTransport.unidirectionalStreams.length === 2,
    "2 つの購読が Group 0 のストリームを開く",
  );
  const firstStream = publishedDataStreamForGroup(context, first.getTrackAlias(), 0n);
  const secondStream = publishedDataStreamForGroup(context, second.getTrackAlias(), 0n);
  if (firstStream === undefined || secondStream === undefined) {
    throw new Error("Group 0 の Subgroup ストリームが揃っていない");
  }
  await waitForCondition(
    () => secondStream.record.writes.length === 2,
    "2 つ目の購読が Group 0 の Object 0 を書く",
  );

  // 2 つ目の購読を UPDATE_FAILED で早期終了する。
  await second.terminate(PublishDoneStatusCode.UPDATE_FAILED);
  await waitForCondition(
    () => secondStream.record.abortCount === 1,
    "2 つ目の購読の Group 0 が RESET で閉じる",
  );
  assert.equal(secondStream.record.closeCount, 0);
  assert.deepEqual(secondStream.record.abortReasons, ["subscription update failed"]);
  assert.equal(firstStream.record.closeCount, 0);
  assert.equal(firstStream.record.abortCount, 0);

  // 1 つ目の購読は同じ Group 0 へ送信し続けられる。
  await first.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([1]),
    priority: 7,
  });
  await waitForCondition(
    () => firstStream.record.writes.length === 3,
    "1 つ目の購読が Group 0 の Object 1 を書く",
  );
  assert.lengthOf(context.testTransport.unidirectionalStreams, 2);
  await first.done();
});

/**
 * draft-ietf-moq-transport-23 §9.9 / §11.3.2 / §12.4:
 * done(EXPIRED_AUTH_TOKEN) は認可トークン期限切れによる購読単位の早期終了であり、
 * 開いている Subgroup を RESET で閉じる。Track 全体の Group 完了にしないため、
 * 同じ Track の他の購読は同じ Group へ送信し続けられる。
 */
test("publishedTracks: EXPIRED_AUTH_TOKEN の done は他購読の Group を閉じず RESET する", async () => {
  const context = createPublishedTracksTestContext();
  const [first, second] = await publishSameTrackTwice(context);
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  await waitForCondition(
    () => context.testTransport.unidirectionalStreams.length === 2,
    "2 つの購読が Group 0 のストリームを開く",
  );
  const firstStream = publishedDataStreamForGroup(context, first.getTrackAlias(), 0n);
  const secondStream = publishedDataStreamForGroup(context, second.getTrackAlias(), 0n);
  if (firstStream === undefined || secondStream === undefined) {
    throw new Error("Group 0 の Subgroup ストリームが揃っていない");
  }
  await waitForCondition(
    () => secondStream.record.writes.length === 2,
    "2 つ目の購読が Group 0 の Object 0 を書く",
  );

  // 2 つ目の購読を EXPIRED_AUTH_TOKEN の done で早期終了する。
  await second.done(PublishDoneStatusCode.EXPIRED_AUTH_TOKEN);
  await waitForCondition(
    () => secondStream.record.abortCount === 1,
    "2 つ目の購読の Group 0 が RESET で閉じる",
  );
  assert.equal(secondStream.record.closeCount, 0);
  assert.deepEqual(secondStream.record.abortReasons, ["authorization token expired"]);
  assert.equal(firstStream.record.closeCount, 0);
  assert.equal(firstStream.record.abortCount, 0);

  // 1 つ目の購読は同じ Group 0 へ送信し続けられる。
  await first.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([1]),
    priority: 7,
  });
  await waitForCondition(
    () => firstStream.record.writes.length === 3,
    "1 つ目の購読が Group 0 の Object 1 を書く",
  );
  assert.lengthOf(context.testTransport.unidirectionalStreams, 2);
  await first.done();
});

/**
 * draft-ietf-moq-transport-23 §11.3.1 / §11.2:
 * 不正な Object ID / Publisher Priority は、Track 共通の Subgroup の確定値や
 * ストリームを残さずに拒否される。後続の正当な送信がその値に影響されない。
 */
test("publishedTracks: 不正な送信パラメータは Track 共通の確定値を残さない", async () => {
  const context = createPublishedTracksTestContext();
  const [first, second] = await publishSameTrackTwice(context);
  const track = context.session.publishedTracks.get(fullTrackNameKey(["ns"], "alpha"));
  if (track === undefined) {
    throw new Error("公開済み Track が registry に無い");
  }

  for (const params of [
    { groupId: 0, objectId: 2 ** 64, payload: new Uint8Array([0]), priority: 7 },
    { groupId: 0, objectId: 0, payload: new Uint8Array([0]), priority: 256 },
  ]) {
    let rejection: Error | undefined;
    try {
      await first.sendObject(params);
    } catch (error) {
      rejection = error instanceof Error ? error : new Error(String(error));
    }
    assert.isDefined(rejection);
    assert.isTrue(rejection!.message.startsWith("invalid "));
  }
  assert.isFalse(track.sharedSubgroup.subgroups?.has(0n) ?? false);
  assert.isNull(track.sharedSubgroup.groupId);
  assert.isNull(track.sharedSubgroup.subgroupId);
  assert.isNull(track.sharedSubgroup.publisherPriority);
  assert.isNull(track.sharedSubgroup.firstObjectId);
  assert.isEmpty(context.testTransport.unidirectionalStreams);

  // 正当な送信は両方の購読へ配信され、Group 0 の確定値は Object 0 で始まる。
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([1]),
    priority: 7,
  });
  await waitForCondition(
    () => context.testTransport.unidirectionalStreams.length === 2,
    "2 つの購読が Group 0 のストリームを開く",
  );
  assert.isTrue(track.sharedSubgroup.subgroups?.has(0n) ?? false);
  assert.equal(track.sharedSubgroup.subgroupId, 0n);
  assert.equal(track.sharedSubgroup.publisherPriority, 7);
  await first.done();
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §11.3.2 / §12.1:
 * endOfSubgroup の FIN で完了した Group は Track 全体で閉じる。同時に閉じなかった
 * 別購読も、後から同じ Group の Subgroup を継続しない。
 */
test("publishedTracks: endOfSubgroup の FIN 後は別購読も同じ Group へ送らない", async () => {
  await assertGroupFinRejectsOtherSubscription(false);
});

/**
 * draft-ietf-moq-transport-23 §11.1.1 / §11.3.2 / §12.1:
 * ObjectStatus.END_OF_GROUP で FIN を出した場合も、Group の完了は Track 全体に及ぶ。
 * 同時に閉じなかった別購読が同じ Group へ後続 Object を送らない。
 */
test("publishedTracks: END_OF_GROUP の FIN 後は別購読も同じ Group へ送らない", async () => {
  await assertGroupFinRejectsOtherSubscription(true);
});

/**
 * draft-ietf-moq-transport-23 §11.3.2 / §12.1:
 * 1 つの購読の FIN が完了するまでの間、同じ Group へ受け付けた別購読の送信は
 * 待機する。FIN が完了したら閉じた Group への送信として拒否し、FIN の前に
 * 書き込みを始めない。
 */
test("publishedTracks: Group の FIN 完了まで同じ Group への後続送信を待つ", async () => {
  let targetTrackAlias: bigint | undefined;
  let releaseClose!: () => void;
  let notifyCloseHeld!: () => void;
  const closeGate = new Promise<void>((resolve) => {
    releaseClose = resolve;
  });
  const closeHeld = new Promise<void>((resolve) => {
    notifyCloseHeld = resolve;
  });
  let holdOnce = true;
  const context = createPublishedTracksTestContext({}, (record) => {
    return new WritableStream<Uint8Array>({
      write(chunk) {
        record.writes.push(chunk);
      },
      async close() {
        record.closeCount += 1;
        if (!holdOnce || targetTrackAlias === undefined) return;
        const firstWrite = record.writes[0];
        if (firstWrite === undefined) return;
        const [header] = decodeSubgroupHeader(firstWrite);
        if (header.trackAlias !== targetTrackAlias) return;
        holdOnce = false;
        notifyCloseHeld();
        await closeGate;
      },
      abort(reason) {
        record.abortCount += 1;
        record.abortReasons.push(reason);
      },
    });
  });
  const errors: Error[] = [];
  const callbacks = {
    error: (error: Error) => {
      errors.push(error);
    },
  };
  const first = await publishTestTrack(context, ["ns"], "alpha");
  const second = await publishTestTrack(context, ["ns"], "alpha", undefined, callbacks);
  targetTrackAlias = first.getTrackAlias();
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  await waitForCondition(
    () => context.testTransport.unidirectionalStreams.length === 2,
    "2 つの購読が Group 0 のストリームを開く",
  );
  const firstStream = publishedDataStreamForGroup(context, first.getTrackAlias(), 0n);
  const secondStream = publishedDataStreamForGroup(context, second.getTrackAlias(), 0n);
  if (firstStream === undefined || secondStream === undefined) {
    throw new Error("Group 0 の Subgroup ストリームが揃っていない");
  }
  await waitForCondition(
    () => secondStream.record.writes.length === 2,
    "2 つ目の購読が Group 0 の Object 0 を書く",
  );

  // 2 つ目の購読は止めたまま、1 つ目の購読が Group 0 の FIN を始める。
  // 1 つ目のストリームの close はゲートで止め、FIN を完了させない。
  second.setPaused(true);
  await first.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([1]),
    priority: 7,
    endOfSubgroup: true,
  });
  await closeHeld;

  // FIN の完了を待っている間に、close を実行中の購読がピアキャンセルで終了する。
  // この場合も close の完了時に Group の終了結果が共有状態へ届く。
  publishResetPublisherStream(context.session, first.getTrackAlias());
  first.markClosed();
  assert.equal(first.state, "closed");

  // 2 つ目の購読が同じ Group へ送ると、FIN の完了を待つため書き込まない。
  second.setPaused(false);
  const retry = second.sendObject({
    groupId: 0,
    objectId: 2,
    payload: new Uint8Array([2]),
    priority: 7,
  });
  let retrySettled = false;
  void retry.then(() => {
    retrySettled = true;
  });
  await waitForMacrotask();
  assert.isFalse(retrySettled, "FIN の完了前は待機したままである");
  assert.lengthOf(context.testTransport.unidirectionalStreams, 2);
  assert.lengthOf(secondStream.record.writes, 2);
  assert.equal(secondStream.record.abortCount, 0);

  // FIN を完了させると、待っていた送信は閉じた Group への送信として処理を終える。
  releaseClose();
  await retry;
  await waitForMacrotask();
  assert.lengthOf(errors, 1, "閉じた Group への送信は error 通知になる");
  assert.instanceOf(errors[0], ClosedSubgroupError);
  await waitForCondition(
    () => secondStream.record.abortCount === 1,
    "2 つ目の購読の Group 0 が RESET で閉じる",
  );
  assert.lengthOf(context.testTransport.unidirectionalStreams, 2);
  assert.lengthOf(secondStream.record.writes, 2);
  assert.equal(secondStream.record.abortCount, 1);
  assert.equal(secondStream.record.closeCount, 0);
  assert.equal(firstStream.record.closeCount, 1);
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §11.3.2 / §12.1:
 * 別購読が Group の終了処理中に受け付けた送信は、終了方法が RESET に確定した後に
 * 送信を続ける。同じ Group へ再び送れるよう、RESET は Group を閉じたままにしない。
 */
test("publishedTracks: 終了処理中に受け付けた送信は RESET の完了後に送信する", async () => {
  let targetTrackAlias: bigint | undefined;
  let releaseAbort!: () => void;
  let notifyAbortHeld!: () => void;
  const abortGate = new Promise<void>((resolve) => {
    releaseAbort = resolve;
  });
  const abortHeld = new Promise<void>((resolve) => {
    notifyAbortHeld = resolve;
  });
  let holdOnce = true;
  const context = createPublishedTracksTestContext({}, (record) => {
    return new WritableStream<Uint8Array>({
      write(chunk) {
        record.writes.push(chunk);
      },
      close() {
        record.closeCount += 1;
      },
      async abort(reason) {
        record.abortCount += 1;
        record.abortReasons.push(reason);
        if (!holdOnce || targetTrackAlias === undefined) return;
        const firstWrite = record.writes[0];
        if (firstWrite === undefined) return;
        const [header] = decodeSubgroupHeader(firstWrite);
        if (header.trackAlias !== targetTrackAlias) return;
        holdOnce = false;
        notifyAbortHeld();
        await abortGate;
      },
    });
  });
  const [first, second] = await publishSameTrackTwice(context);
  targetTrackAlias = first.getTrackAlias();
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  await waitForCondition(
    () => context.testTransport.unidirectionalStreams.length === 2,
    "2 つの購読が Group 0 のストリームを開く",
  );
  const firstStream = publishedDataStreamForGroup(context, first.getTrackAlias(), 0n);
  const secondStream = publishedDataStreamForGroup(context, second.getTrackAlias(), 0n);
  if (firstStream === undefined || secondStream === undefined) {
    throw new Error("Group 0 の Subgroup ストリームが揃っていない");
  }
  await waitForCondition(
    () => secondStream.record.writes.length === 2,
    "2 つ目の購読が Group 0 の Object 0 を書く",
  );

  // 1 つ目の購読は Object 1 を見送って省略を残し、Group 0 を RESET で閉じる。
  first.setPaused(true);
  await first.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([1]),
    priority: 7,
  });
  await waitForCondition(
    () => secondStream.record.writes.length === 3,
    "2 つ目の購読が Group 0 の Object 1 を書く",
  );
  await first.closeSubgroup();
  await abortHeld;

  // 2 つ目の購読が Group 0 へ送ると、RESET の完了まで待つ。
  const retry = second.sendObject({
    groupId: 0,
    objectId: 2,
    payload: new Uint8Array([2]),
    priority: 7,
  });
  let retrySettled = false;
  void retry.then(() => {
    retrySettled = true;
  });
  await waitForMacrotask();
  assert.isFalse(retrySettled, "RESET の完了前は待機したままである");
  assert.lengthOf(secondStream.record.writes, 3);

  releaseAbort();
  await retry;
  await waitForCondition(
    () => secondStream.record.writes.length === 4,
    "2 つ目の購読が Group 0 の Object 2 を書く",
  );
  assert.equal(firstStream.record.abortCount, 1);
  assert.equal(firstStream.record.closeCount, 0);
  assert.equal(secondStream.record.abortCount, 0);
  assert.equal(secondStream.record.closeCount, 0);
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §11.3.2 / §12.1:
 * Group の終了処理中に受け付けた送信が FIN で拒否された場合、その受付で記録した
 * 現在値と Track 共通の確定値を残さない。残すと、終了処理中の受付のたびに
 * Subgroup の記録が蓄積する。
 */
test("publishedTracks: 終了処理中に受け付けて FIN で拒否した送信は状態を残さない", async () => {
  const context = createPublishedTracksTestContext();
  const errors: Error[] = [];
  const callbacks = {
    error: (error: Error) => {
      errors.push(error);
    },
  };
  const first = await publishTestTrack(context, ["ns"], "alpha", undefined, callbacks);
  const second = await publishTestTrack(context, ["ns"], "alpha", undefined, callbacks);
  const track = context.session.publishedTracks.get(fullTrackNameKey(["ns"], "alpha"));
  if (track === undefined) {
    throw new Error("公開済み Track が registry に無い");
  }

  // 1 つ目の購読の Group 0 が終了処理中である状態を作る。2 つ目の購読が Group 0 へ
  // 送ると、受付で確定値と現在値を記録してから終了結果を待つ。
  first.setPaused(true);
  first.beginSharedGroupClose(0n);
  const pending = second.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  await waitForMacrotask();
  assert.isTrue(track.sharedSubgroup.subgroups?.has(0n));

  // FIN で完了すると送信は拒否され、受付で記録した状態は残らない。
  first.endSharedGroupClose(0n, true);
  await pending;
  await waitForMacrotask();
  assert.lengthOf(errors, 1);
  assert.instanceOf(errors[0], ClosedSubgroupError);
  assert.isFalse(track.sharedSubgroup.subgroups?.has(0n));
  assert.isNull(track.sharedSubgroup.groupId);
  assert.isNull(track.sharedSubgroup.subgroupId);
  assert.isNull(track.sharedSubgroup.publisherPriority);
  assert.isNull(track.sharedSubgroup.firstObjectId);
  assert.isFalse(second.usesCurrentSubgroup(0n, 0n));
  first.setPaused(false);
  await first.done();
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §11.3.2 / §12.1:
 * Group の FIN 完了中に一時停止で見送られた送信も、受付時に記録した現在値と確定値を
 * 残さない。ストリームが開いていないため、送信の完了時に片付ける。
 */
test("publishedTracks: FIN 完了中に見送られた送信も受付状態を残さない", async () => {
  const context = createPublishedTracksTestContext();
  const [first, second] = await publishSameTrackTwice(context);
  const track = context.session.publishedTracks.get(fullTrackNameKey(["ns"], "alpha"));
  if (track === undefined) {
    throw new Error("公開済み Track が registry に無い");
  }

  // 2 つ目の購読が Group 0 の Object 0 を受け付けてから、キュー実行前に一時停止する。
  // 1 つ目の購読は paused にして fan-out を受けない。
  first.setPaused(true);
  const pending = second.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  second.setPaused(true);
  first.beginSharedGroupClose(0n);
  first.endSharedGroupClose(0n, true);
  await pending;
  await waitForMacrotask();

  assert.isEmpty(context.testTransport.unidirectionalStreams);
  assert.isFalse(track.sharedSubgroup.subgroups?.has(0n));
  assert.isNull(track.sharedSubgroup.groupId);
  assert.isNull(track.sharedSubgroup.subgroupId);
  assert.isFalse(second.usesCurrentSubgroup(0n, 0n));
  first.setPaused(false);
  await first.done();
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §11.3.2 / §12.1:
 * 終了処理開始前に受け付けた送信がストリームを開かずに見送られ、その完了後に
 * 別購読の FIN が完了する順序でも、FIN 完了時に現在値と確定値を解放する。
 */
test("publishedTracks: 見送りが先に完了して後から FIN が完了しても状態を解放する", async () => {
  let targetTrackAlias: bigint | undefined;
  let releaseClose!: () => void;
  let notifyCloseHeld!: () => void;
  const closeGate = new Promise<void>((resolve) => {
    releaseClose = resolve;
  });
  const closeHeld = new Promise<void>((resolve) => {
    notifyCloseHeld = resolve;
  });
  let holdOnce = true;
  const context = createPublishedTracksTestContext({}, (record) => {
    return new WritableStream<Uint8Array>({
      write(chunk) {
        record.writes.push(chunk);
      },
      async close() {
        record.closeCount += 1;
        if (!holdOnce || targetTrackAlias === undefined) return;
        const firstWrite = record.writes[0];
        if (firstWrite === undefined) return;
        const [header] = decodeSubgroupHeader(firstWrite);
        if (header.trackAlias !== targetTrackAlias) return;
        holdOnce = false;
        notifyCloseHeld();
        await closeGate;
      },
      abort(reason) {
        record.abortCount += 1;
        record.abortReasons.push(reason);
      },
    });
  });
  const [first, second] = await publishSameTrackTwice(context);
  const track = context.session.publishedTracks.get(fullTrackNameKey(["ns"], "alpha"));
  if (track === undefined) {
    throw new Error("公開済み Track が registry に無い");
  }
  targetTrackAlias = first.getTrackAlias();

  // 2 つ目の購読を止めたまま、1 つ目の購読が Group 0 の Object 0 を送る。
  second.setPaused(true);
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  const firstStream = publishedDataStreamForGroup(context, first.getTrackAlias(), 0n);
  if (firstStream === undefined) {
    throw new Error("1 つ目の購読の Group 0 ストリームが無い");
  }
  await waitForCondition(
    () => firstStream.record.writes.length === 2,
    "1 つ目の購読が Group 0 の Object 0 を書く",
  );

  // 2 つ目の購読を一時的に再開して Object 1 を受け付けさせ、キュー実行前に
  // 一時停止する。2 つ目の購読はストリームを開かずに見送りを完了する。
  second.setPaused(false);
  const firstObjectOne = first.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([1]),
    priority: 7,
  });
  second.setPaused(true);
  await firstObjectOne;
  await waitForCondition(
    () => !second.hasPendingSubgroupSendInGroup(0n),
    "2 つ目の購読の見送り送信が完了する",
  );
  assert.isTrue(track.sharedSubgroup.subgroups?.has(0n));
  assert.isTrue(second.usesCurrentSubgroup(0n, 0n));
  assert.lengthOf(context.testTransport.unidirectionalStreams, 1);

  // 1 つ目の購読は省略のない Group 0 を FIN で閉じる。FIN の完了はゲートで止める。
  await first.closeSubgroup();
  await closeHeld;
  releaseClose();
  await waitForCondition(
    () => !context.session.publisherPendingCloses.has(first.getTrackAlias()),
    "1 つ目の購読の FIN が完了する",
  );
  await waitForMacrotask();

  assert.isFalse(track.sharedSubgroup.subgroups?.has(0n));
  assert.isNull(track.sharedSubgroup.groupId);
  assert.isNull(track.sharedSubgroup.subgroupId);
  assert.isFalse(second.usesCurrentSubgroup(0n, 0n));
  assert.lengthOf(context.testTransport.unidirectionalStreams, 1);
  await first.done();
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §3.1.2 / §11.3.2:
 * 他の Group の FIN 完了を待っている間に、購読がピアキャンセルで終了した場合は、
 * 待機をすぐに終わらせ、終了済みの購読へ遅れて error 通知を送らない。
 */
test("publishedTracks: Group の終了待ち中に購読が終了したら通知せず終わる", async () => {
  const context = createPublishedTracksTestContext();
  const errors: Error[] = [];
  const callbacks = {
    error: (error: Error) => {
      errors.push(error);
    },
  };
  const first = await publishTestTrack(context, ["ns"], "alpha", undefined, callbacks);
  const second = await publishTestTrack(context, ["ns"], "alpha", undefined, callbacks);
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  await waitForCondition(
    () => context.testTransport.unidirectionalStreams.length === 2,
    "2 つの購読が Group 0 のストリームを開く",
  );
  const secondStream = publishedDataStreamForGroup(context, second.getTrackAlias(), 0n);
  if (secondStream === undefined) {
    throw new Error("2 つ目の購読の Group 0 ストリームが無い");
  }
  await waitForCondition(
    () => secondStream.record.writes.length === 2,
    "2 つ目の購読が Group 0 の Object 0 を書く",
  );

  // 1 つ目の購読の Group 0 が終了処理中である状態を作る。2 つ目の購読が
  // Group 0 へ送ると、その終了結果を待つ。
  first.setPaused(true);
  first.beginSharedGroupClose(0n);
  const pendingSend = second.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([1]),
    priority: 7,
  });
  await waitForMacrotask();
  assert.lengthOf(secondStream.record.writes, 2);
  assert.lengthOf(context.testTransport.unidirectionalStreams, 2);

  // 2 つ目の購読のピアキャンセルを再現する。開いているストリームを RESET し、
  // Publisher を closed にして、待機中の送信が終了することを確かめる。
  publishResetPublisherStream(context.session, second.getTrackAlias());
  second.markClosed();
  await pendingSend;
  await waitForMacrotask();

  assert.deepEqual(errors, [], "終了済みの購読へ遅れて error 通知しない");
  assert.lengthOf(context.testTransport.unidirectionalStreams, 2);
  assert.lengthOf(secondStream.record.writes, 2);
  assert.equal(secondStream.record.abortCount, 1);
  first.endSharedGroupClose(0n, false);
  first.setPaused(false);
  await first.done();
});

/**
 * draft-ietf-moq-transport-23 §7.1 / §12.1:
 * ストリームを開かないまま終了した購読が確定させた Group の値を残さない。
 * 残すと、残った購読が同じ Group へ送るときに、実際には使われなかった
 * Subgroup の値を引き継いでしまう。
 */
test("publishedTracks: ストリームを開かずに終了した購読の確定値を解放する", async () => {
  const context = createPublishedTracksTestContext();
  const [first, second] = await publishSameTrackTwice(context);
  const track = context.session.publishedTracks.get(fullTrackNameKey(["ns"], "alpha"));
  if (track === undefined) {
    throw new Error("公開済み Track が registry に無い");
  }

  // 2 つ目の購読は止めておき、1 つ目の購読だけが Group 0 の Object 0 を受け付けてから
  // 送信前に一時停止する。ストリームは開かず、確定値だけが Track に残る。
  second.setPaused(true);
  const accepted = first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  first.setPaused(true);
  await accepted;
  await waitForMacrotask();
  assert.isEmpty(context.testTransport.unidirectionalStreams);
  assert.isTrue(track.sharedSubgroup.subgroups?.has(0n));

  // 1 つ目の購読が終了すると、2 つ目の購読が使っていない Group 0 の確定値は解放される。
  await first.done();
  assert.isFalse(track.sharedSubgroup.subgroups?.has(0n));

  // 2 つ目の購読が同じ Group 0 の Object 5 を送ると、使われなかった Subgroup 0 ではなく
  // Object 5 を先頭とする新しい Subgroup 5 を開く。
  second.setPaused(false);
  await second.sendObject({
    groupId: 0,
    objectId: 5,
    payload: new Uint8Array([5]),
    priority: 7,
    endOfSubgroup: true,
  });
  const stream = publishedDataStreamForGroup(context, second.getTrackAlias(), 0n);
  if (stream === undefined) {
    throw new Error("2 つ目の購読の Group 0 ストリームが無い");
  }
  assert.equal(stream.header.type, SubgroupHeaderType.FIRST_OBJ_EXT_FIRST);
  assert.equal(stream.header.groupId, 0n);
  assert.isTrue(stream.header.firstObject);
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §11.3.2 / §12.1:
 * FIN で完了した Group への後続送信を拒否するとき、確定値や最新値を記録し直さない。
 * 拒否される送信が Group の状態を作り直すと、解放済みの確定値が再び残ってしまう。
 */
test("publishedTracks: FIN 済み Group への送信は確定値を作り直さない", async () => {
  const context = createPublishedTracksTestContext();
  const [first, second] = await publishSameTrackTwice(context);
  const track = context.session.publishedTracks.get(fullTrackNameKey(["ns"], "alpha"));
  if (track === undefined) {
    throw new Error("公開済み Track が registry に無い");
  }
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  await waitForCondition(
    () => context.testTransport.unidirectionalStreams.length === 2,
    "2 つの購読が Group 0 のストリームを開く",
  );
  const firstStream = publishedDataStreamForGroup(context, first.getTrackAlias(), 0n);
  const secondStream = publishedDataStreamForGroup(context, second.getTrackAlias(), 0n);
  if (firstStream === undefined || secondStream === undefined) {
    throw new Error("Group 0 の Subgroup ストリームが揃っていない");
  }
  await waitForCondition(
    () => secondStream.record.writes.length === 2,
    "2 つ目の購読が Group 0 の Object 0 を書く",
  );

  // 2 つ目の購読を止めたまま 1 つ目の購読が FIN を完了し、その後 2 つ目の
  // ストリームも省略を含むため RESET で閉じる。これで確定値は解放される。
  second.setPaused(true);
  await first.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([1]),
    priority: 7,
    endOfSubgroup: true,
  });
  await waitForCondition(
    () => firstStream.record.closeCount === 1,
    "1 つ目の購読の Group 0 が FIN で閉じる",
  );
  second.setPaused(false);
  await second.closeSubgroup();
  await waitForCondition(
    () => secondStream.record.abortCount === 1,
    "2 つ目の購読の Group 0 が RESET で閉じる",
  );
  assert.isFalse(track.sharedSubgroup.subgroups?.has(0n));

  // FIN 済みの Group 0 へ送ると拒否され、確定値は再登録されない。
  await second.sendObject({
    groupId: 0,
    objectId: 2,
    payload: new Uint8Array([2]),
    priority: 7,
  });
  await waitForMacrotask();
  assert.lengthOf(context.testTransport.unidirectionalStreams, 2);
  assert.lengthOf(secondStream.record.writes, 2);
  assert.isFalse(track.sharedSubgroup.subgroups?.has(0n));
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §2.2 / §7.1 / §11.3.2:
 * 確定 Subgroup を使う送信がストリーム生成を待っている間に別購読が RESET を完了しても、
 * その送信が使う確定値を解放しない。待機中の送信がストリームを開いた後、別購読が
 * 同じ Group を再訪しても、同じ Object を異なる Subgroup ID で送らない。
 */
test("publishedTracks: ストリーム生成待ちの送信がある間は確定 Subgroup を解放しない", async () => {
  let holdNextStream = false;
  let releaseStream!: () => void;
  let notifyStreamHeld!: () => void;
  const streamGate = new Promise<void>((resolve) => {
    releaseStream = resolve;
  });
  const streamHeld = new Promise<void>((resolve) => {
    notifyStreamHeld = resolve;
  });
  const context = createPublishedTracksTestContext({}, async (record) => {
    if (holdNextStream) {
      holdNextStream = false;
      notifyStreamHeld();
      await streamGate;
    }
    return new WritableStream<Uint8Array>({
      write(chunk) {
        record.writes.push(chunk);
      },
      close() {
        record.closeCount += 1;
      },
      abort(reason) {
        record.abortCount += 1;
        record.abortReasons.push(reason);
      },
    });
  });
  const [first, second] = await publishSameTrackTwice(context);

  // 2 つ目の購読を止めたまま、1 つ目の購読が Group 0 の先頭 Object を送る。
  second.setPaused(true);
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  const firstGroupZero = publishedDataStreamForGroup(context, first.getTrackAlias(), 0n);
  if (firstGroupZero === undefined) {
    throw new Error("1 つ目の購読の Group 0 ストリームが無い");
  }
  await waitForCondition(
    () => firstGroupZero.record.writes.length === 2,
    "1 つ目の購読が Group 0 の Object 0 を書く",
  );

  // 1 つ目の購読は Object 1 を見送り、Group 0 のストリームに省略を残す。
  first.setPaused(true);
  await first.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([1]),
    priority: 7,
  });

  // 2 つ目の購読は Group 0 の Object 1 を先に受け付け、続けて Group 1 の
  // Object 0 を受け付ける。Group 0 のストリーム生成は次のストリームで止める。
  holdNextStream = true;
  second.setPaused(false);
  const secondGroupZeroSend = second.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([2]),
    priority: 7,
  });
  const secondGroupOneSend = second.sendObject({
    groupId: 1,
    objectId: 0,
    payload: new Uint8Array([3]),
    priority: 7,
  });
  await streamHeld;
  // Group 1 の Object は実行時に絞り込まれて見送られ、Group 0 のストリームを
  // 切り替えないようにする。
  second.setLocationFilter({ startGroup: 0n, startObject: 0n, endGroupDelta: 0n });

  // 1 つ目の購読は Group 0 を RESET で閉じる。この時点で 2 つ目の購読の Group 0
  // 送信は受付済みで、ストリーム生成待ちである。
  await first.closeSubgroup();
  await waitForCondition(
    () => firstGroupZero.record.abortCount === 1,
    "1 つ目の購読の Group 0 が RESET で閉じる",
  );

  // 1 つ目の購読が Group 0 の Object 2 を再送する。Group 0 の確定値が残っていれば
  // Subgroup 0 を再利用し、消えていれば新しい Subgroup を開く。
  first.setPaused(false);
  const firstRevisit = first.sendObject({
    groupId: 0,
    objectId: 2,
    payload: new Uint8Array([4]),
    priority: 7,
    endOfSubgroup: true,
  });
  await firstRevisit;
  releaseStream();
  await Promise.all([secondGroupZeroSend, secondGroupOneSend]);
  await waitForDataStreamTerminations(context, 3);

  const firstGroupZeroStreams = context.testTransport.unidirectionalStreams.filter((record) => {
    const firstWrite = record.writes[0];
    if (firstWrite === undefined) return false;
    const [header] = decodeSubgroupHeader(firstWrite);
    return header.groupId === 0n && header.trackAlias === first.getTrackAlias();
  });
  assert.lengthOf(firstGroupZeroStreams, 2, "1 つ目の購読は Group 0 のストリームを 2 本開く");
  const revisited = firstGroupZeroStreams[1];
  const secondGroupZero = publishedDataStreamForGroup(context, second.getTrackAlias(), 0n);
  if (revisited === undefined || secondGroupZero === undefined) {
    throw new Error("再訪後の Group 0 ストリームが揃っていない");
  }
  assert.lengthOf(context.testTransport.unidirectionalStreams, 3);
  assert.lengthOf(revisited.writes, 2, "再訪したストリームには Object 2 だけが載る");
  assert.lengthOf(
    secondGroupZero.record.writes,
    3,
    "2 つ目の購読のストリームには Object 1 と Object 2 が載る",
  );
  const [revisitedHeader] = decodeSubgroupHeader(revisited.writes[0] ?? new Uint8Array());
  assert.equal(revisitedHeader.type, SubgroupHeaderType.EXPLICIT_EXT);
  assert.equal(revisitedHeader.groupId, 0n);
  assert.equal(revisitedHeader.subgroupId, 0n);
  assert.isFalse(revisitedHeader.firstObject);
  assert.equal(secondGroupZero.header.type, SubgroupHeaderType.EXPLICIT_EXT);
  assert.equal(secondGroupZero.header.groupId, 0n);
  assert.equal(secondGroupZero.header.subgroupId, 0n);
  assert.isFalse(secondGroupZero.header.firstObject);
  await first.done();
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §11.3.2 / §12.1:
 * 一方の購読が Group を FIN で完了した時点で、別の購読の Group ストリームがまだ
 * 生成待ちでも、終了処理開始前に受け付けられた送信を配信した後にそのストリームを閉じる。別の Group の
 * ストリームは閉じない。
 */
test("publishedTracks: FIN 完了時点で未オープンの他購読ストリームも後から閉じる", async () => {
  let holdNextStream = false;
  let releaseStream!: () => void;
  let notifyStreamHeld!: () => void;
  const streamGate = new Promise<void>((resolve) => {
    releaseStream = resolve;
  });
  const streamHeld = new Promise<void>((resolve) => {
    notifyStreamHeld = resolve;
  });
  const context = createPublishedTracksTestContext({}, async (record) => {
    if (holdNextStream) {
      holdNextStream = false;
      notifyStreamHeld();
      await streamGate;
    }
    return new WritableStream<Uint8Array>({
      write(chunk) {
        record.writes.push(chunk);
      },
      close() {
        record.closeCount += 1;
      },
      abort(reason) {
        record.abortCount += 1;
        record.abortReasons.push(reason);
      },
    });
  });
  const [first, second] = await publishSameTrackTwice(context);

  // 2 つ目の購読を止めたまま、1 つ目の購読が Group 0 の Object 0 を送る。
  second.setPaused(true);
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  const firstStream = publishedDataStreamForGroup(context, first.getTrackAlias(), 0n);
  if (firstStream === undefined) {
    throw new Error("1 つ目の購読の Group 0 ストリームが無い");
  }
  await waitForCondition(
    () => firstStream.record.writes.length === 2,
    "1 つ目の購読が Group 0 の Object 0 を書く",
  );

  // 2 つ目の購読を再開し、1 つ目の購読が Object 1 を送る。2 つ目の購読への fan-out で
  // Group 0 のストリーム生成を止め、受付だけを先に進める。
  holdNextStream = true;
  second.setPaused(false);
  await first.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([1]),
    priority: 7,
  });
  await streamHeld;

  // 1 つ目の購読は省略のない Group 0 を FIN で閉じる。この時点で 2 つ目の購読の
  // Group 0 ストリームはまだ開いていない。
  await first.closeSubgroup();
  await waitForCondition(
    () => firstStream.record.closeCount === 1,
    "1 つ目の購読の Group 0 が FIN で閉じる",
  );
  await waitForMacrotask();

  releaseStream();
  const secondRecord = context.testTransport.unidirectionalStreams[1];
  if (secondRecord === undefined) {
    throw new Error("2 つ目の購読の Group 0 ストリームの記録が無い");
  }
  await waitForCondition(
    () => secondRecord.writes.length === 2 && secondRecord.abortCount === 1,
    "2 つ目の購読が受付済みの Object 1 を書いて RESET で閉じる",
  );
  const secondStream = publishedDataStreamForGroup(context, second.getTrackAlias(), 0n);
  if (secondStream === undefined) {
    throw new Error("2 つ目の購読の Group 0 ストリームが無い");
  }

  assert.lengthOf(context.testTransport.unidirectionalStreams, 2);
  assert.lengthOf(secondStream.record.writes, 2);
  assert.equal(secondStream.record.closeCount, 0);
  assert.equal(secondStream.record.abortCount, 1);
  assert.deepEqual(secondStream.record.abortReasons, ["subgroup omitted objects"]);
  const [secondHeader] = decodeSubgroupHeader(secondStream.record.writes[0] ?? new Uint8Array());
  assert.equal(secondHeader.type, SubgroupHeaderType.EXPLICIT_EXT);
  assert.equal(secondHeader.groupId, 0n);
  assert.equal(secondHeader.subgroupId, 0n);
  assert.isFalse(secondHeader.firstObject);
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §11.3.2 / §12.1:
 * FIN で完了した Group の終了処理を別の Group のストリームを開いている購読の
 * 送信キューへ載せても、その購読の現在ストリームが別 Group なら閉じない。
 */
test("publishedTracks: FIN 時の他購読クローズは別 Group のストリームを閉じない", async () => {
  let targetTrackAlias: bigint | undefined;
  let releaseClose!: () => void;
  let notifyCloseHeld!: () => void;
  const closeGate = new Promise<void>((resolve) => {
    releaseClose = resolve;
  });
  const closeHeld = new Promise<void>((resolve) => {
    notifyCloseHeld = resolve;
  });
  let holdOnce = true;
  const context = createPublishedTracksTestContext({}, (record) => {
    return new WritableStream<Uint8Array>({
      write(chunk) {
        record.writes.push(chunk);
      },
      async close() {
        record.closeCount += 1;
        if (!holdOnce || targetTrackAlias === undefined) return;
        const firstWrite = record.writes[0];
        if (firstWrite === undefined) return;
        const [header] = decodeSubgroupHeader(firstWrite);
        if (header.trackAlias !== targetTrackAlias) return;
        holdOnce = false;
        notifyCloseHeld();
        await closeGate;
      },
      abort(reason) {
        record.abortCount += 1;
        record.abortReasons.push(reason);
      },
    });
  });
  const [first, second] = await publishSameTrackTwice(context);
  const track = context.session.publishedTracks.get(fullTrackNameKey(["ns"], "alpha"));
  if (track === undefined) {
    throw new Error("公開済み Track が registry に無い");
  }
  targetTrackAlias = first.getTrackAlias();

  // 2 つ目の購読を止めたまま、1 つ目の購読が Group 0 のストリームを開く。
  second.setPaused(true);
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  const firstGroupZero = publishedDataStreamForGroup(context, first.getTrackAlias(), 0n);
  if (firstGroupZero === undefined) {
    throw new Error("1 つ目の購読の Group 0 ストリームが無い");
  }
  await waitForCondition(
    () => firstGroupZero.record.writes.length === 2,
    "1 つ目の購読が Group 0 の Object 0 を書く",
  );

  // 1 つ目の購読を止めたまま、2 つ目の購読に Group 1 のストリームを開かせる。
  first.setPaused(true);
  second.setPaused(false);
  await second.sendObject({
    groupId: 1,
    objectId: 0,
    payload: new Uint8Array([1]),
    priority: 7,
  });
  const secondGroupOne = publishedDataStreamForGroup(context, second.getTrackAlias(), 1n);
  if (secondGroupOne === undefined) {
    throw new Error("2 つ目の購読の Group 1 ストリームが無い");
  }
  await waitForCondition(
    () => secondGroupOne.record.writes.length === 2,
    "2 つ目の購読が Group 1 の Object 0 を書く",
  );

  // 1 つ目の購読が Group 0 の FIN を開始し、完了をゲートで止める。
  await first.closeSubgroup();
  await closeHeld;

  // 2 つ目の購読が Group 0 の Object 1 を受け付ける。2 つ目の現在ストリームは
  // Group 1 のままで、送信は FIN 完了を待つ。
  const secondGroupZeroSend = second.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([2]),
    priority: 7,
  });
  await waitForMacrotask();
  assert.lengthOf(secondGroupOne.record.writes, 2);

  releaseClose();
  await waitForCondition(
    () => !context.session.publisherPendingCloses.has(first.getTrackAlias()),
    "1 つ目の購読の Group 0 の FIN が完了する",
  );
  await secondGroupZeroSend;
  await waitForCondition(
    () => !second.hasPendingSubgroupSendInGroup(0n),
    "2 つ目の購読の Group 0 送信が終わる",
  );
  await waitForMacrotask();
  await waitForMacrotask();

  assert.equal(secondGroupOne.record.closeCount, 0, "別 Group のストリームは閉じない");
  assert.equal(secondGroupOne.record.abortCount, 0, "別 Group のストリームは RESET しない");
  assert.lengthOf(secondGroupOne.record.writes, 2);
  assert.isFalse(track.sharedSubgroup.subgroups?.has(0n));
  assert.lengthOf(context.testTransport.unidirectionalStreams, 2);
  await second.done();
  first.setPaused(false);
  await first.done();
});

/**
 * draft-ietf-moq-transport-23 §7.1 / §12.1:
 * 同じ Full Track Name の旧 Track の終了処理中に新しい Track が publish されても、
 * 旧 Track の FIN 完了が新しい Track の同じ Group のストリームを閉じない。
 * 終了処理は登録時に属していた Track state だけを対象にする。
 */
test("publishedTracks: 旧 Track の FIN 完了が再 publish した Track のストリームを閉じない", async () => {
  let targetTrackAlias: bigint | undefined;
  let releaseClose!: () => void;
  let notifyCloseHeld!: () => void;
  const closeGate = new Promise<void>((resolve) => {
    releaseClose = resolve;
  });
  const closeHeld = new Promise<void>((resolve) => {
    notifyCloseHeld = resolve;
  });
  let holdOnce = true;
  const context = createPublishedTracksTestContext({}, (record) => {
    return new WritableStream<Uint8Array>({
      write(chunk) {
        record.writes.push(chunk);
      },
      async close() {
        record.closeCount += 1;
        if (!holdOnce || targetTrackAlias === undefined) return;
        const firstWrite = record.writes[0];
        if (firstWrite === undefined) return;
        const [header] = decodeSubgroupHeader(firstWrite);
        if (header.trackAlias !== targetTrackAlias) return;
        holdOnce = false;
        notifyCloseHeld();
        await closeGate;
      },
      abort(reason) {
        record.abortCount += 1;
        record.abortReasons.push(reason);
      },
    });
  });
  const oldPublisher = await publishTestTrack(context, ["ns"], "alpha");
  targetTrackAlias = oldPublisher.getTrackAlias();
  await oldPublisher.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  const oldStream = publishedDataStreamForGroup(context, oldPublisher.getTrackAlias(), 0n);
  if (oldStream === undefined) {
    throw new Error("旧 Track の Group 0 ストリームが無い");
  }
  await waitForCondition(
    () => oldStream.record.writes.length === 2,
    "旧 Track が Group 0 の Object 0 を書く",
  );

  await oldPublisher.closeSubgroup();
  await closeHeld;

  // 旧 Track を registry から外して同じ名前を publish し直し、新しい Track で
  // Group 0 のストリームを開く。
  const key = fullTrackNameKey(["ns"], "alpha");
  assert.isTrue(context.session.publishedTracks.delete(key));
  const freshPublisher = await publishTestTrack(context, ["ns"], "alpha");
  await freshPublisher.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([1]),
    priority: 7,
  });
  const freshStream = publishedDataStreamForGroup(context, freshPublisher.getTrackAlias(), 0n);
  if (freshStream === undefined) {
    throw new Error("新しい Track の Group 0 ストリームが無い");
  }
  await waitForCondition(
    () => freshStream.record.writes.length === 2,
    "新しい Track が Group 0 の Object 0 を書く",
  );

  releaseClose();
  await waitForCondition(
    () => !context.session.publisherPendingCloses.has(oldPublisher.getTrackAlias()),
    "旧 Track の FIN が完了する",
  );
  await waitForMacrotask();
  await waitForMacrotask();

  assert.equal(oldStream.record.closeCount, 1);
  assert.equal(freshStream.record.closeCount, 0, "新しい Track のストリームは閉じない");
  assert.equal(freshStream.record.abortCount, 0, "新しい Track のストリームは RESET しない");
  await freshPublisher.done();
});

/**
 * draft-ietf-moq-transport-23 §11.3.2 / §12.1:
 * すべての購読が省略を含む Group 0 のストリームを RESET で閉じたら、Group 0 の
 * 確定値も解放する。同じ Group を再訪するときは、前の Subgroup を引き継がず
 * 新しい Object を先頭とする Subgroup を開く。
 */
test("publishedTracks: 全購読の RESET 後に同じ Group を再訪すると確定値を使わない", async () => {
  const context = createPublishedTracksTestContext();
  const [first, second] = await publishSameTrackTwice(context);
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  await waitForCondition(
    () => context.testTransport.unidirectionalStreams.length === 2,
    "2 つの購読が Group 0 のストリームを開く",
  );
  const firstGroupZero = publishedDataStreamForGroup(context, first.getTrackAlias(), 0n);
  const secondGroupZero = publishedDataStreamForGroup(context, second.getTrackAlias(), 0n);
  if (firstGroupZero === undefined || secondGroupZero === undefined) {
    throw new Error("Group 0 の Subgroup ストリームが揃っていない");
  }
  await waitForCondition(
    () => firstGroupZero.record.writes.length === 2 && secondGroupZero.record.writes.length === 2,
    "2 つの購読が Group 0 の Object 0 を書く",
  );

  // 両購読が一時停止した状態で Object 1 を見送り、その後に Object 2 で閉じる。
  // 省略が残るため、両方の Subgroup ストリームが RESET になる。
  first.setPaused(true);
  second.setPaused(true);
  await first.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([1]),
    priority: 7,
  });
  first.setPaused(false);
  second.setPaused(false);
  await first.sendObject({
    groupId: 0,
    objectId: 2,
    payload: new Uint8Array([2]),
    priority: 7,
    endOfSubgroup: true,
  });
  await waitForCondition(
    () => firstGroupZero.record.abortCount === 1 && secondGroupZero.record.abortCount === 1,
    "2 つの購読が Group 0 の Subgroup 0 を RESET する",
  );

  // Group 0 を再訪する。前の Subgroup 0 ではなく、Object 5 を先頭とする
  // Subgroup 5 を開く。
  await first.sendObject({
    groupId: 0,
    objectId: 5,
    payload: new Uint8Array([5]),
    priority: 7,
    endOfSubgroup: true,
  });
  await waitForCondition(
    () =>
      context.testTransport.unidirectionalStreams.filter((record) => {
        const firstWrite = record.writes[0];
        return firstWrite !== undefined && decodeSubgroupHeader(firstWrite)[0].groupId === 0n;
      }).length === 4,
    "2 つの購読が Group 0 の新しいストリームを開く",
  );

  const revisited = context.testTransport.unidirectionalStreams.filter((record) => {
    const firstWrite = record.writes[0];
    return firstWrite !== undefined && decodeSubgroupHeader(firstWrite)[0].groupId === 0n;
  });
  for (const record of revisited) {
    const [header] = decodeSubgroupHeader(record.writes[0] ?? new Uint8Array());
    assert.equal(header.type, SubgroupHeaderType.FIRST_OBJ_EXT_FIRST);
    assert.equal(header.groupId, 0n);
    assert.equal(header.subgroupId, undefined);
    assert.isTrue(header.firstObject);
  }
  await first.done();
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §11.3.2 / §12.1:
 * 一方の購読が Group 0 Subgroup 0 を FIN で完了した後、遅れて再開した別購読が同じ
 * Group の Subgroup 0 を継続して Object を送ってはならない。Track 共通の Group 完了を
 * 共有し、同じ Group への後続送信を拒否する。
 */
test("publishedTracks: 別購読の FIN 後は同じ Group の Subgroup を継続しない", async () => {
  const context = createPublishedTracksTestContext();
  const [first, second] = await publishSameTrackTwice(context);
  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  await waitForCondition(
    () => context.testTransport.unidirectionalStreams.length === 2,
    "2 つの購読が Group 0 のストリームを開く",
  );

  // second を paused にしてから first が Group 1 へ進む。first の Group 0 Subgroup 0 は
  // 省略がないため FIN で閉じる。
  second.setPaused(true);
  await first.sendObject({
    groupId: 1,
    objectId: 0,
    payload: new Uint8Array([1]),
    priority: 7,
  });
  await waitForCondition(() => {
    const stream = publishedDataStreamForGroup(context, first.getTrackAlias(), 0n);
    return stream?.record.closeCount === 1;
  }, "1 つ目の購読の Group 0 ストリームが FIN で閉じる");

  // second は Group 0 のストリームを開いたまま再開するが、Track 全体で Group 0 が
  // FIN 済みのため、同じ Subgroup を継続する Object は送られない。
  second.setPaused(false);
  await second.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([2]),
    priority: 7,
  });
  const secondGroupZero = publishedDataStreamForGroup(context, second.getTrackAlias(), 0n);
  if (secondGroupZero === undefined) {
    throw new Error("2 つ目の購読の Group 0 ストリームが無い");
  }
  assert.lengthOf(secondGroupZero.record.writes, 2);
  assert.lengthOf(context.testTransport.unidirectionalStreams, 3);

  await first.done();
  await second.done();
  await waitForDataStreamTerminations(context, 3);
});

/**
 * draft-ietf-moq-transport-23 §11.3.2:
 * 先頭を見送った購読の Start Location が Group 0 の Object 1 なら、見送った Object 0 は
 * FIN の判断対象から除外される。その購読は同じ Subgroup に途中参加し、FIRST_OBJECT=0 の
 * ストリームを FIN で閉じる。
 */
test("publishedTracks: Start Location より前の見送りは FIN の判定に数えない", async () => {
  const context = createPublishedTracksTestContext();
  const [first, second] = await publishSameTrackTwice(context);
  second.setLocationFilter({ startGroup: 0n, startObject: 1n });
  second.setPaused(true);

  await first.sendObject({
    groupId: 0,
    objectId: 0,
    payload: new Uint8Array([0]),
    priority: 7,
  });
  second.setPaused(false);
  await first.sendObject({
    groupId: 0,
    objectId: 1,
    payload: new Uint8Array([1]),
    priority: 200,
    endOfSubgroup: true,
  });
  await waitForDataStreamTerminations(context, 2);

  const streams = publishedDataStreamsByTrackAlias(context);
  const firstStream = streams.get(first.getTrackAlias());
  const secondStream = streams.get(second.getTrackAlias());
  if (firstStream === undefined || secondStream === undefined) {
    throw new Error("2 つの購読の Subgroup ストリームが揃っていない");
  }
  assert.equal(secondStream.header.type, SubgroupHeaderType.EXPLICIT_EXT);
  assert.equal(secondStream.header.groupId, 0n);
  assert.equal(secondStream.header.subgroupId, 0n);
  assert.isFalse(secondStream.header.firstObject);
  assert.equal(secondStream.header.publisherPriority, 7);
  const [secondFields] = decodeObjectFields(
    secondStream.record.writes[1] ?? new Uint8Array(),
    secondStream.header.type,
  );
  assert.equal(secondFields.objectIdDelta, 1n);
  assert.equal(secondStream.record.closeCount, 1);
  assert.equal(secondStream.record.abortCount, 0);
  assert.equal(firstStream.record.closeCount, 1);
  assert.equal(firstStream.record.abortCount, 0);
});

/**
 * (f)(h) 同じ Full Track Name の registry 共有と、最後の Publisher の終了
 *
 * draft-ietf-moq-transport-23 §3.1.1 / §3.6:
 * 同じ Full Track Name を複数回 publish しても 1 つの PublishedTrackState を共有する。
 * Publisher.done() はその Publisher の PUBLISH subscription だけを閉じ、
 * 最後の Publisher が終了したら SUBSCRIBE_TRACKS 由来の subscription にも
 * PUBLISH_DONE (TRACK_ENDED) を送って registry から削除する。
 */
test("publishedTracks: 複数 publish で registry を共有し、最後の Publisher の終了で派生 subscription を閉じる", async () => {
  const context = createPublishedTracksTestContext();
  // TextEncoder が同じバイト列にする 2 つの名前は、registry と prefix 照合を共有する。
  const wireNamespace = ["ns\uFFFD"];
  const firstPublisher = await publishTestTrack(context, ["ns\uD800"], "alpha");
  const secondPublisher = await publishTestTrack(context, wireNamespace, "alpha");

  const key = fullTrackNameKey(wireNamespace, "alpha");
  const track = context.session.publishedTracks.get(key);
  assert.isDefined(track, "同じ Full Track Name の registry エントリがある");
  assert.equal(track?.publishers.size, 2, "2 回の publish が同じ PublishedTrackState を共有する");
  assert.strictEqual(
    track,
    context.session.publishedTracks.get(key),
    "2 回目の publish でも同じ registry エントリを引ける",
  );

  const incoming = createIncomingTracksSubscription(context, 11n, wireNamespace);
  const resultStreams = await acceptSubscribeTracks(context, incoming.state, 1);
  const resultStream = resultStreams[0];
  if (resultStream === undefined) {
    throw new Error("結果 PUBLISH ストリームが生成されていない");
  }
  const derivedPublisher = await establishResultPublish(context, resultStream);
  assert.equal(
    track?.subscriptions.size,
    3,
    "アプリ 2 + 派生 1 の subscription が registry にある",
  );

  // 1 つ目の Publisher.done() では registry も派生 subscription も維持する。
  await firstPublisher.done();
  const remainingTrack = context.session.publishedTracks.get(key);
  assert.isDefined(remainingTrack, "Publisher が残っている間は registry を維持する");
  assert.isFalse(
    remainingTrack?.publishers.has(firstPublisher) === true,
    "終了した Publisher は publishers から外れる",
  );
  assert.equal(
    derivedPublisher.state,
    "active",
    "最後の Publisher が終了するまで派生 subscription は active である",
  );

  // 最後の Publisher.done() で派生 subscription に PUBLISH_DONE を送る。
  await secondPublisher.done();
  assert.isUndefined(
    context.session.publishedTracks.get(key),
    "最後の Publisher の終了で registry から削除する",
  );
  assert.equal(derivedPublisher.state, "closed", "派生 subscription は closed になる");
  const doneMessage = findWrittenMessage(resultStream, MessageType.PUBLISH_DONE);
  assert.isDefined(doneMessage, "派生 subscription のストリームに PUBLISH_DONE が書かれる");
  if (doneMessage !== undefined) {
    const statusCode = decodeVarint(doneMessage.payload)[0];
    assert.equal(
      statusCode,
      BigInt(PublishDoneStatusCode.TRACK_ENDED),
      "派生 subscription の PUBLISH_DONE は TRACK_ENDED である",
    );
  }
  assert.isTrue(
    resultStream.events.includes("close"),
    "PUBLISH_DONE の後にストリームを FIN で閉じる",
  );
});

/**
 * (g) PUBLISH_SKIPPED の Track Namespace Suffix と再 PUBLISH の抑止
 *
 * draft-ietf-moq-transport-23 §3.6.3 / §9.18:
 * - Suffix は要求の prefix を除いた部分
 * - PUBLISH_SKIPPED を送った Track には、アプリが新たに公開するまで PUBLISH を送らない
 * - アプリが新たに公開したら、PUBLISH_SKIPPED の抑止を解除して PUBLISH を送る
 */
test("publishedTracks: PUBLISH_SKIPPED の Suffix を送り、新しい公開まで PUBLISH を抑止する", async () => {
  const context = createPublishedTracksTestContext();
  await publishTestTrack(context, ["ns", "child"], "track");
  const incoming = createIncomingTracksSubscription(context, 11n, ["ns"]);

  publishedTrackSendSkipped(context.session, incoming.state, ["ns", "child"], "track");
  // 更新の反映で公開済み Track を再照合しても、書き込み中の通知と PUBLISH を重ねない。
  publishedTracksOnSubscriptionAccepted(context.session, incoming.state);
  assert.isEmpty(incoming.state.publishedTracks);
  await waitForCondition(
    () => incoming.responseStream.written.length > 0,
    "PUBLISH_SKIPPED が応答ストリームへ書き込まれる",
  );
  const skipMessage = findWrittenMessage(incoming.responseStream, MessageType.PUBLISH_SKIPPED);
  assert.isDefined(skipMessage, "応答ストリームに PUBLISH_SKIPPED が書かれる");
  if (skipMessage === undefined) {
    throw new Error("PUBLISH_SKIPPED が無い");
  }
  const decodedSkip = decodePublishSkippedPayload(
    skipMessage.payload,
    0,
    createTrackNamespace(["ns"]),
  );
  assert.deepEqual(
    trackNamespaceToStrings(decodedSkip.trackNamespaceSuffix),
    ["child"],
    "Track Namespace Suffix は要求の prefix を除いた部分である",
  );
  assert.equal(
    new TextDecoder().decode(decodedSkip.trackName),
    "track",
    "PUBLISH_SKIPPED の Track Name は公開対象の Track Name である",
  );
  const skippedKey = fullTrackNameKey(["ns", "child"], "track");
  assert.isTrue(
    incoming.state.publishSkipped.has(skippedKey),
    "PUBLISH_SKIPPED を送った Full Track Name を記録する",
  );

  // アプリが新たに公開するまでは、同じ要求を再受理しても PUBLISH を送らない。
  await acceptSubscribeTracks(context, incoming.state, 0);
  assert.isTrue(
    incoming.state.publishSkipped.has(skippedKey),
    "新しい公開まで PUBLISH_SKIPPED の記録を維持する",
  );

  // アプリがその Track を新たに公開すると、PUBLISH_SKIPPED の抑止が解除され PUBLISH を送る。
  // 新しい公開の登録処理が受信 SUBSCRIBE_TRACKS への結果 PUBLISH も開始する。
  const streamCountBeforePublish = context.testTransport.bidirectionalStreams.length;
  await publishTestTrack(context, ["ns", "child"], "track");
  assert.isFalse(
    incoming.state.publishSkipped.has(skippedKey),
    "新しい公開で PUBLISH_SKIPPED の記録を消す",
  );
  assert.isTrue(
    incoming.state.publishedTracks.has(skippedKey),
    "新しい公開では派生 subscription へ PUBLISH を送る",
  );
  const resultStream = await waitForResultPublishStream(context, streamCountBeforePublish);
  assert.equal(
    findWrittenMessages(resultStream, MessageType.PUBLISH).length,
    1,
    "新しい公開で結果 PUBLISH を 1 本送る",
  );

  // 同じ要求で同じ Track を再 PUBLISH しない (§9.5.2)。
  await acceptSubscribeTracks(context, incoming.state, 0);
  assert.equal(
    findWrittenMessages(resultStream, MessageType.PUBLISH).length,
    1,
    "同じ SUBSCRIBE_TRACKS で同じ Track を再 PUBLISH しない",
  );
});

/**
 * (g) 結果 PUBLISH のフレーミングに失敗した場合の PUBLISH_SKIPPED
 *
 * draft-ietf-moq-transport-23 §3.6.3:
 * PUBLISH を送れない場合 (フレーミングの同期失敗) は、応答ストリームへ
 * PUBLISH_SKIPPED を送り、以後その要求について PUBLISH を送らない。
 * controlWriter のメッセージ上限を PUBLISH より大きく PUBLISH_SKIPPED より
 * 小さく設定し、フレーミングの失敗を実際の送信経路で起こす。
 */
test("publishedTracks: 結果 PUBLISH をフレーミングできなければ PUBLISH_SKIPPED を送る", async () => {
  const context = createPublishedTracksTestContext();
  await publishTestTrack(context, ["ns"], "track", { deliveryTimeout: 111n });

  const incoming = createIncomingTracksSubscription(context, 11n, ["ns"]);
  const controlWriter = context.impl.controlWriter;
  if (controlWriter === undefined) {
    throw new Error("controlWriter が設定されていない");
  }
  // PUBLISH のフレーム (namespace / Track Name / Track Properties を含む) は
  // 12 バイトを超え、PUBLISH_SKIPPED のフレーム (空 suffix + Track Name) は
  // 12 バイト以下になる上限を設定する。
  controlWriter.setMaxMessageSize(12);
  try {
    const streamCountBefore = context.testTransport.bidirectionalStreams.length;
    publishedTracksOnSubscriptionAccepted(context.session, incoming.state);
    await waitForMacrotask();
    assert.equal(
      context.testTransport.bidirectionalStreams.length,
      streamCountBefore,
      "フレーミングに失敗した PUBLISH は双方向ストリームを開かない",
    );
    const skipMessage = findWrittenMessage(incoming.responseStream, MessageType.PUBLISH_SKIPPED);
    assert.isDefined(skipMessage, "代わりに PUBLISH_SKIPPED を応答ストリームへ書く");
    assert.isTrue(
      incoming.state.publishSkipped.has(fullTrackNameKey(["ns"], "track")),
      "PUBLISH を送れなかった Track を PUBLISH_SKIPPED として記録する",
    );
  } finally {
    controlWriter.setMaxMessageSize(Number.MAX_SAFE_INTEGER);
  }
});

/**
 * peer cancel はその subscription だけを閉じる
 *
 * draft-ietf-moq-transport-23 §3.1.2 / §3.6:
 * 派生 subscription のピアキャンセル (RESET_STREAM) では、その subscription だけを
 * registry から外し、同じ Track のアプリ subscription と他の派生 subscription は
 * 維持する。
 */
test("publishedTracks: 派生 subscription の peer cancel はその subscription だけを閉じる", async () => {
  const context = createPublishedTracksTestContext();
  const applicationPublisher = await publishTestTrack(context, ["ns"], "alpha");

  const first = createIncomingTracksSubscription(context, 11n, ["ns"]);
  const second = createIncomingTracksSubscription(context, 13n, ["ns"]);
  const firstResults = await acceptSubscribeTracks(context, first.state, 1);
  const secondResults = await acceptSubscribeTracks(context, second.state, 1);
  const firstStream = firstResults[0];
  const secondStream = secondResults[0];
  if (firstStream === undefined || secondStream === undefined) {
    throw new Error("結果 PUBLISH ストリームが生成されていない");
  }
  const firstPublisher = await establishResultPublish(context, firstStream);
  const secondPublisher = await establishResultPublish(context, secondStream);

  // ピアの RESET_STREAM 相当 (source: "stream" の reject) を readable に起こす。
  firstStream.readableController.error(
    Object.assign(new Error("stream reset by peer"), { source: "stream" }),
  );
  await waitForCondition(
    () => firstPublisher.state === "closed",
    "peer cancel された派生 subscription が closed になる",
  );

  const track = context.session.publishedTracks.get(fullTrackNameKey(["ns"], "alpha"));
  assert.isDefined(track, "同じ Track の registry は残る");
  assert.isFalse(
    track?.subscriptions.has(firstPublisher) === true,
    "peer cancel された derived subscription は registry から外れる",
  );
  assert.isTrue(
    track?.subscriptions.has(applicationPublisher) === true,
    "アプリの subscription は維持される",
  );
  assert.isTrue(
    track?.subscriptions.has(secondPublisher) === true,
    "他の派生 subscription も維持される",
  );
});

/**
 * アプリ Publisher の peer cancel は最後の Publisher の終了として扱う
 *
 * draft-ietf-moq-transport-23 §3.1.2 / §3.6:
 * アプリの PUBLISH subscription が peer にキャンセルされた場合も、その
 * Full Track Name の最後の Publisher が終了したものとして扱い、SUBSCRIBE_TRACKS
 * 由来の subscription を PUBLISH_DONE で閉じて registry から削除する。
 */
test("publishedTracks: アプリ Publisher の peer cancel で派生 subscription を閉じる", async () => {
  const context = createPublishedTracksTestContext();
  const applicationPublisher = await publishTestTrack(context, ["ns"], "alpha");
  const incoming = createIncomingTracksSubscription(context, 11n, ["ns"]);
  const resultStreams = await acceptSubscribeTracks(context, incoming.state, 1);
  const resultStream = resultStreams[0];
  if (resultStream === undefined) {
    throw new Error("結果 PUBLISH ストリームが生成されていない");
  }
  const derivedPublisher = await establishResultPublish(context, resultStream);

  // アプリの PUBLISH ストリームを Request ID から特定し、ピアの RESET_STREAM
  // 相当 (source: "stream" の reject) を readable に起こす。
  const applicationStream = await waitForPublishStream(
    context,
    applicationPublisher.getRequestId(),
    0,
  );
  applicationStream.readableController.error(
    Object.assign(new Error("stream reset by peer"), { source: "stream" }),
  );
  await waitForCondition(
    () => applicationPublisher.state === "closed",
    "peer cancel されたアプリ Publisher が closed になる",
  );
  await waitForCondition(
    () => derivedPublisher.state === "closed",
    "最後の Publisher の終了として派生 subscription も閉じる",
  );
  assert.isUndefined(
    context.session.publishedTracks.get(fullTrackNameKey(["ns"], "alpha")),
    "最後の Publisher の終了で registry から削除する",
  );
  const doneMessage = findWrittenMessage(resultStream, MessageType.PUBLISH_DONE);
  assert.isDefined(doneMessage, "派生 subscription に PUBLISH_DONE を送る");
  if (doneMessage !== undefined) {
    const statusCode = decodeVarint(doneMessage.payload)[0];
    assert.equal(
      statusCode,
      BigInt(PublishDoneStatusCode.TRACK_ENDED),
      "peer cancel で閉じる派生 subscription は TRACK_ENDED である",
    );
  }
});

/**
 * draft-ietf-moq-transport-23 §3.6 / §9.5.2:
 * アプリの PUBLISH が PUBLISH_ERROR (REQUEST_ERROR) で拒否された場合、
 * その subscription を公開 Track registry から解除する。確立できなかった
 * subscription を registry に残すと、以後の Object fan-out の対象になってしまう。
 */
test("publishedTracks: アプリ PUBLISH の PUBLISH_ERROR で registry から解除する", async () => {
  const context = createPublishedTracksTestContext();
  const key = fullTrackNameKey(["ns"], "alpha");
  const streamCountBefore = context.testTransport.bidirectionalStreams.length;
  const requestId = context.impl.nextRequestId;
  const publishPromise = context.impl.publish(["ns"], "alpha");
  const publishStream = await waitForPublishStream(context, requestId, streamCountBefore);
  assert.isDefined(
    context.session.publishedTracks.get(key),
    "PUBLISH の送信開始時点で registry に登録する",
  );

  // PUBLISH_ERROR (REQUEST_ERROR) を実 readable へ enqueue する。
  const errorPayload = encodeRequestErrorPayload({
    type: MessageType.REQUEST_ERROR,
    errorCode: BigInt(RequestErrorCode.NOT_SUPPORTED),
    retryInterval: 0n,
    reasonPhrase: "publish is not supported",
  });
  publishStream.readableController.enqueue(
    new ControlStreamWriter().encode(MessageType.REQUEST_ERROR, errorPayload),
  );

  const rejection = await publishPromise.then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.instanceOf(rejection, RequestError, "PUBLISH の Promise は PUBLISH_ERROR で reject する");
  await waitForCondition(
    () => context.session.publishedTracks.get(key) === undefined,
    "PUBLISH_ERROR で registry から解除されること",
  );
});

/**
 * draft-ietf-moq-transport-23 §3.6.3 (Skipped Tracks):
 * 双方向ストリームを確保できないなど結果 PUBLISH を送れない場合は、
 * SUBSCRIBE_TRACKS の応答ストリームへ PUBLISH_SKIPPED を送り、以後その要求に
 * ついて PUBLISH を送らない。createBidirectionalStream() の失敗をテスト用
 * transport に注入して、実際の送信経路で確かめる。
 */
test("publishedTracks: 結果 PUBLISH の双方向ストリームを確保できなければ PUBLISH_SKIPPED を送る", async () => {
  const context = createPublishedTracksTestContext();
  await publishTestTrack(context, ["ns"], "alpha");

  // アプリの PUBLISH を確立した後に、双方向ストリームの作成失敗を注入する。
  context.testTransport.setCreateBidirectionalStreamError(
    new Error("bidirectional stream limit reached"),
  );
  const incoming = createIncomingTracksSubscription(context, 11n, ["ns"]);
  const streamCountBefore = context.testTransport.bidirectionalStreams.length;
  publishedTracksOnSubscriptionAccepted(context.session, incoming.state);

  await waitForCondition(
    () => incoming.responseStream.written.length > 0,
    "PUBLISH_SKIPPED が応答ストリームへ書き込まれること",
  );
  const skipMessage = findWrittenMessage(incoming.responseStream, MessageType.PUBLISH_SKIPPED);
  assert.isDefined(skipMessage, "代わりに PUBLISH_SKIPPED を送る");
  assert.equal(
    context.testTransport.bidirectionalStreams.length,
    streamCountBefore,
    "PUBLISH 用の双方向ストリームは生成されない",
  );
  await waitForCondition(
    () => incoming.state.publishSkipped.has(fullTrackNameKey(["ns"], "alpha")),
    "PUBLISH を送れなかった Track を PUBLISH_SKIPPED として記録する",
  );
  assert.equal(
    findWrittenMessages(incoming.responseStream, MessageType.PUBLISH).length,
    0,
    "PUBLISH_SKIPPED を送った Track には PUBLISH を送らない",
  );
});

/**
 * draft-ietf-moq-transport-23 §2.1.2 / §11.1.1 / §11.2.1 / §12.1 (条件 10):
 * Datagram の END_OF_GROUP ビットで宣言した終端と、同じ Track の別購読が送る
 * より大きい ID の Object が矛盾する場合、送信を通知付きで拒否する。
 */
test("publishedTracks: Datagram の終端ビットを超える Object を別購読で送らない", async () => {
  const context = createPublishedTracksTestContext();
  const secondErrors: Error[] = [];
  const first = await publishTestTrack(context, ["ns"], "alpha");
  const second = await publishTestTrack(context, ["ns"], "alpha", undefined, {
    error: (error) => secondErrors.push(error),
  });
  // Datagram の終端ビット ID 5 を送る。両購読への書き込みが成功して確定する。
  await first.sendDatagram({
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array([1]),
    endOfGroup: true,
  });
  await waitForCondition(
    () => context.testTransport.datagramChunks.length === 2,
    "2 つの購読へ終端ビットの Datagram が届く",
  );
  // 同じ Group の ID 6 の Object は、別購読から送っても拒否される。
  let rejected: unknown = null;
  try {
    await second.sendObject({ groupId: 5, objectId: 6, payload: new Uint8Array([2]) });
  } catch (error) {
    rejected = error;
  }
  assert.instanceOf(rejected, ProtocolViolationError);
  assert.deepEqual(secondErrors, [rejected]);
  assert.lengthOf(context.testTransport.unidirectionalStreams, 0, "拒否した Object は書き込まない");
  // 終端より小さい ID 4 は送信できる。
  await second.sendObject({ groupId: 5, objectId: 4, payload: new Uint8Array([3]) });
  assert.lengthOf(context.testTransport.unidirectionalStreams, 2, "ID 4 は 2 つの購読へ送る");
  // 別 Group の ID 6 は送信できる。
  await second.sendObject({ groupId: 6, objectId: 6, payload: new Uint8Array([4]) });
  assert.lengthOf(context.testTransport.unidirectionalStreams, 4, "別 Group は 2 つの購読へ送る");
  // Datagram の ID 6 も同期 throw で拒否する。
  let datagramThrown: unknown = null;
  try {
    void second.sendDatagram({ groupId: 5, objectId: 6, payload: new Uint8Array([5]) });
  } catch (error) {
    datagramThrown = error;
  }
  assert.instanceOf(datagramThrown, ProtocolViolationError);
  assert.deepEqual(secondErrors, [rejected, datagramThrown]);
  assert.lengthOf(context.testTransport.datagramChunks, 2, "拒否した Datagram は書き込まない");
  await first.done();
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §2.1.2 / §11.1.1 / §11.2.1 / §12.1 (条件 10):
 * 既知の実 Object より小さい ID での終端ビットの宣言は、別の購読が先に送った
 * Object と矛盾するため拒否する。
 */
test("publishedTracks: 既知の Object より小さい ID の終端ビットを拒否する", async () => {
  const context = createPublishedTracksTestContext();
  const firstErrors: Error[] = [];
  const first = await publishTestTrack(context, ["ns"], "alpha", undefined, {
    error: (error) => firstErrors.push(error),
  });
  const second = await publishTestTrack(context, ["ns"], "alpha");
  // 通常 Object ID 6 を先に送る。
  await second.sendObject({ groupId: 5, objectId: 6, payload: new Uint8Array([1]) });
  await waitForCondition(
    () => context.testTransport.unidirectionalStreams.length === 2,
    "2 つの購読が Object 6 を受け取る",
  );
  // 既知の実 Object 6 より小さい ID 5 の終端ビットは拒否する。
  let thrown: unknown = null;
  try {
    void first.sendDatagram({
      groupId: 5,
      objectId: 5,
      payload: new Uint8Array([2]),
      endOfGroup: true,
    });
  } catch (error) {
    thrown = error;
  }
  assert.instanceOf(thrown, ProtocolViolationError);
  assert.deepEqual(firstErrors, [thrown]);
  assert.lengthOf(context.testTransport.datagramChunks, 0, "拒否した Datagram は書き込まない");
  await first.done();
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §11.1.1 / §2.1.2 / §12.1 (条件 10):
 * END_OF_GROUP ステータスが宣言した範囲にある終端ビットは、後から送っても拒否する。
 * 2 つ目の購読は paused で END_OF_GROUP ステータスの配送を見送らせ、既存の
 * guard ではなく共有履歴の検査で拒否されることを確認する。
 */
test("publishedTracks: END_OF_GROUP ステータスの範囲内の終端ビットを後から拒否する", async () => {
  const context = createPublishedTracksTestContext();
  const secondErrors: Error[] = [];
  const first = await publishTestTrack(context, ["ns"], "alpha");
  const second = await publishTestTrack(context, ["ns"], "alpha", undefined, {
    error: (error) => secondErrors.push(error),
  });
  second.setPaused(true);
  await first.sendObject({
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_GROUP,
  });
  second.setPaused(false);
  let thrown: unknown = null;
  try {
    void second.sendDatagram({
      groupId: 5,
      objectId: 5,
      payload: new Uint8Array([1]),
      endOfGroup: true,
    });
  } catch (error) {
    thrown = error;
  }
  assert.instanceOf(thrown, ProtocolViolationError);
  assert.deepEqual(secondErrors, [thrown]);
  assert.lengthOf(context.testTransport.datagramChunks, 0, "拒否した Datagram は書き込まない");
  await first.done();
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §11.1.1 / §2.1.2 / §12.1 (条件 10):
 * 先に終端ビットを確定した後は、END_OF_GROUP ステータスの範囲と矛盾するため
 * ステータスを拒否する。fan-out 先の購読にも同じ違反として通知される。
 */
test("publishedTracks: 終端ビットの範囲内の END_OF_GROUP ステータスを後から拒否する", async () => {
  const context = createPublishedTracksTestContext();
  const firstErrors: Error[] = [];
  const secondErrors: Error[] = [];
  const first = await publishTestTrack(context, ["ns"], "alpha", undefined, {
    error: (error) => firstErrors.push(error),
  });
  const second = await publishTestTrack(context, ["ns"], "alpha", undefined, {
    error: (error) => secondErrors.push(error),
  });
  await first.sendDatagram({
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array([1]),
    endOfGroup: true,
  });
  await waitForCondition(
    () => context.testTransport.datagramChunks.length === 2,
    "2 つの購読へ終端ビットの Datagram が届く",
  );
  let rejected: unknown = null;
  try {
    await second.sendObject({
      groupId: 5,
      objectId: 5,
      payload: new Uint8Array(0),
      status: ObjectStatus.END_OF_GROUP,
    });
  } catch (error) {
    rejected = error;
  }
  assert.instanceOf(rejected, ProtocolViolationError);
  assert.deepEqual(secondErrors, [rejected]);
  assert.lengthOf(firstErrors, 1, "fan-out 先の購読にも同じ違反を通知する");
  assert.instanceOf(firstErrors[0], ProtocolViolationError);
  assert.lengthOf(
    context.testTransport.unidirectionalStreams,
    0,
    "拒否したステータスは書き込まない",
  );
  await first.done();
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §11.2.1 / §12.1 (条件 10):
 * 全購読が paused で終端ビットを見送った場合、書き込みは起きず予約も残さない。
 */
test("publishedTracks: 全購読で終端ビットを見送った場合は制約を残さない", async () => {
  const context = createPublishedTracksTestContext();
  const first = await publishTestTrack(context, ["ns"], "alpha");
  const second = await publishTestTrack(context, ["ns"], "alpha");
  first.setPaused(true);
  second.setPaused(true);
  await first.sendDatagram({
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array([1]),
    endOfGroup: true,
  });
  assert.lengthOf(context.testTransport.datagramChunks, 0, "paused の購読へは書き込まない");
  first.setPaused(false);
  second.setPaused(false);
  // 見送った終端ビットの制約は残っておらず、同じ Group の ID 6 を送れる。
  await second.sendObject({ groupId: 5, objectId: 6, payload: new Uint8Array([2]) });
  assert.lengthOf(context.testTransport.unidirectionalStreams, 2, "ID 6 を 2 つの購読へ送る");
  await first.done();
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §11.1.1 / §12.1 (条件 10):
 * 終端ビットを送った購読が終了しても、Track の共有履歴は残る。
 */
test("publishedTracks: 終端ビットの購読が終了しても別購読で矛盾を検出する", async () => {
  const context = createPublishedTracksTestContext();
  const secondErrors: Error[] = [];
  const first = await publishTestTrack(context, ["ns"], "alpha");
  const second = await publishTestTrack(context, ["ns"], "alpha", undefined, {
    error: (error) => secondErrors.push(error),
  });
  await first.sendDatagram({
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array([1]),
    endOfGroup: true,
  });
  await waitForCondition(
    () => context.testTransport.datagramChunks.length === 2,
    "2 つの購読へ終端ビットの Datagram が届く",
  );
  // 1 つ目の購読を終了しても、Track の共有履歴は残る。
  await first.done();
  let rejected: unknown = null;
  try {
    await second.sendObject({ groupId: 5, objectId: 6, payload: new Uint8Array([2]) });
  } catch (error) {
    rejected = error;
  }
  assert.instanceOf(rejected, ProtocolViolationError);
  assert.deepEqual(secondErrors, [rejected]);
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §11.1.1 / §12.1 (条件 10):
 * 送信履歴は同じ Full Track Name の購読で共有し、別の Track とは共有しない。
 */
test("publishedTracks: 別の Track は終端ビットの履歴を共有しない", async () => {
  const context = createPublishedTracksTestContext();
  const first = await publishTestTrack(context, ["ns"], "alpha");
  const other = await publishTestTrack(context, ["ns"], "beta");
  await first.sendDatagram({
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array([1]),
    endOfGroup: true,
  });
  await waitForCondition(
    () => context.testTransport.datagramChunks.length === 1,
    "alpha の終端ビットが届く",
  );
  // 別 Track の同じ Group / ID は拒否されない。
  await other.sendObject({ groupId: 5, objectId: 6, payload: new Uint8Array([2]) });
  assert.lengthOf(context.testTransport.unidirectionalStreams, 1, "別 Track の ID 6 を送る");
  await first.done();
  await other.done();
});

/**
 * draft-ietf-moq-transport-23 §11.1.1 / §12.1 (条件 10):
 * 最後の購読が終了して Track が閉じると共有履歴も解放され、同じ Full Track Name を
 * 再 publish したときは新しい履歴になる。
 */
test("publishedTracks: Track の終了後は再 publish した Track で新しい履歴を使う", async () => {
  const context = createPublishedTracksTestContext();
  const first = await publishTestTrack(context, ["ns"], "alpha");
  await first.sendDatagram({
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array([1]),
    endOfGroup: true,
  });
  await waitForCondition(
    () => context.testTransport.datagramChunks.length === 1,
    "終端ビットの Datagram が届く",
  );
  // 最後の購読を終了すると Track が閉じられ、共有履歴も解放される。
  await first.done();
  assert.equal(context.session.publishedTracks.size, 0, "Track の registry から削除される");
  // 同じ Full Track Name を再 publish する。新しい Track の履歴は空である。
  const second = await publishTestTrack(context, ["ns"], "alpha");
  await second.sendObject({ groupId: 5, objectId: 6, payload: new Uint8Array([2]) });
  assert.lengthOf(
    context.testTransport.unidirectionalStreams,
    1,
    "再 publish した Track の ID 6 を送る",
  );
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §3.6 / §11.1.1 / §12.1 (条件 10):
 * SUBSCRIBE_TRACKS 由来の購読も同じ Track の送信履歴を共有する。
 */
test("publishedTracks: SUBSCRIBE_TRACKS 由来の購読も終端ビットの矛盾を検出する", async () => {
  const context = createPublishedTracksTestContext();
  const application = await publishTestTrack(context, ["ns"], "alpha");
  const incoming = createIncomingTracksSubscription(context, 11n, ["ns"]);
  const [stream] = await acceptSubscribeTracks(context, incoming.state, 1);
  if (stream === undefined) throw new Error("結果 PUBLISH が見つからない");
  const derived = await establishResultPublish(context, stream);
  await waitForCondition(
    () =>
      context.session.publishedTracks
        .get(fullTrackNameKey(["ns"], "alpha"))
        ?.subscriptions.has(derived) === true,
    "派生購読が Track に追加される",
  );
  await application.sendDatagram({
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array([1]),
    endOfGroup: true,
  });
  await waitForCondition(
    () => context.testTransport.datagramChunks.length === 2,
    "アプリと派生購読へ終端ビットの Datagram が届く",
  );
  // 派生購読から同じ Group の ID 6 を送ると拒否される。
  let rejected: unknown = null;
  try {
    await derived.sendObject({ groupId: 5, objectId: 6, payload: new Uint8Array([2]) });
  } catch (error) {
    rejected = error;
  }
  assert.instanceOf(rejected, ProtocolViolationError);
  await application.done();
});

/**
 * draft-ietf-moq-transport-23 §11.2.1 / §12.1 (条件 10):
 * 全購読で終端ビットの書き込みが失敗した場合、送信は確定せず予約も残さない。
 */
test("publishedTracks: 全購読で終端ビットの書き込みが失敗した場合は制約を残さない", async () => {
  const failure = new Error("Datagram の書き込みが失敗した");
  const datagramWritable = new WritableStream<Uint8Array>({
    write() {
      throw failure;
    },
  });
  const context = createPublishedTracksTestContext({}, undefined, datagramWritable);
  const errors: Error[] = [];
  const first = await publishTestTrack(context, ["ns"], "alpha", undefined, {
    error: (error) => errors.push(error),
  });
  const second = await publishTestTrack(context, ["ns"], "alpha", undefined, {
    error: (error) => errors.push(error),
  });
  await first.sendDatagram({
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array([1]),
    endOfGroup: true,
  });
  assert.deepEqual(errors, [failure, failure], "2 つの購読で書き込み失敗を通知する");
  const track = context.session.publishedTracks.get(fullTrackNameKey(["ns"], "alpha"));
  if (track === undefined) throw new Error("Track が見つからない");
  assert.equal(track.sharedSendHistory.reservations.size, 0, "失敗した送信の予約を残さない");
  assert.equal(track.sharedSendHistory.groups.size, 0, "失敗した送信を確定しない");
  // 終端ビットは確定していないため、同じ Group の ID 6 を送信できる。
  await second.sendObject({ groupId: 5, objectId: 6, payload: new Uint8Array([2]) });
  assert.lengthOf(context.testTransport.unidirectionalStreams, 2, "ID 6 を 2 つの購読へ送る");
  await first.done();
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §2.1.2 / §11.1.1 / §12.1 (条件 10):
 * 書き込みが終わる前の未確定の予約とも矛盾を検査し、先の送信を待たない
 * 呼び出しを拒否する。
 */
test("publishedTracks: 書き込みが終わる前の終端ビットの予約と矛盾する送信を拒否する", async () => {
  let releaseWrite!: () => void;
  const writeGate = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  let heldWrites = 0;
  const datagramWritable = new WritableStream<Uint8Array>({
    async write() {
      heldWrites += 1;
      if (heldWrites <= 2) await writeGate;
    },
  });
  const context = createPublishedTracksTestContext({}, undefined, datagramWritable);
  const firstErrors: Error[] = [];
  const secondErrors: Error[] = [];
  const first = await publishTestTrack(context, ["ns"], "alpha", undefined, {
    error: (error) => firstErrors.push(error),
  });
  const second = await publishTestTrack(context, ["ns"], "alpha", undefined, {
    error: (error) => secondErrors.push(error),
  });
  // 書き込みを止めたまま、終端ビットの Datagram を送る。
  const pending = first.sendDatagram({
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array([1]),
    endOfGroup: true,
  });
  // 書き込みが終わる前 (確定前) でも、予約と矛盾する送信を拒否する。
  let rejected: unknown = null;
  try {
    await second.sendObject({ groupId: 5, objectId: 6, payload: new Uint8Array([2]) });
  } catch (error) {
    rejected = error;
  }
  assert.instanceOf(rejected, ProtocolViolationError);
  assert.deepEqual(secondErrors, [rejected]);
  assert.lengthOf(firstErrors, 1, "fan-out 先の購読にも同じ違反を通知する");
  releaseWrite();
  await pending;
  // 確定後も同じ Group の ID 6 は拒否される。
  let confirmedRejected: unknown = null;
  try {
    await second.sendObject({ groupId: 5, objectId: 6, payload: new Uint8Array([2]) });
  } catch (error) {
    confirmedRejected = error;
  }
  assert.instanceOf(confirmedRejected, ProtocolViolationError);
  assert.deepEqual(secondErrors, [rejected, confirmedRejected]);
  await first.done();
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §11.1.1 / §12.1 (条件 10):
 * ピア起点のセッション終了でも共有履歴を解放し、遅れて完了した書き込みで
 * 履歴を復活させない。
 */
test("publishedTracks: ピア起点のセッション終了で共有履歴を解放し、遅れた確定で復活させない", async () => {
  const context = createPublishedTracksTestContext();
  const first = await publishTestTrack(context, ["ns"], "alpha");
  await first.sendDatagram({
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array([1]),
    endOfGroup: true,
  });
  await waitForCondition(
    () => context.testTransport.datagramChunks.length === 1,
    "終端ビットの Datagram が届く",
  );
  const track = context.session.publishedTracks.get(fullTrackNameKey(["ns"], "alpha"));
  if (track === undefined) throw new Error("Track が見つからない");
  // 別 Group の未確定の予約を作っておき、セッション終了後に確定しても履歴を復活させない。
  const pending = reservePublishedSend(track.sharedSendHistory, "object", 6n, 0n);
  if (!pending.ok) throw new Error(`予約が拒否された: ${pending.detail}`);
  // transport.closed の解決 (ピア起点の終了) で共通後始末が走る。
  context.testTransport.resolveClosed();
  await waitForCondition(
    () => track.sharedSendHistory.disposed,
    "セッション終了で共有履歴が解放される",
  );
  pending.reservation.commit();
  assert.equal(track.sharedSendHistory.groups.size, 0, "遅れた確定で履歴を復活させない");
  assert.equal(track.sharedSendHistory.reservations.size, 0);
});

/**
 * draft-ietf-moq-transport-23 §11.1.1 / §12.1 (条件 10):
 * 公開 Track の終了で共有履歴を解放し、遅れて完了した書き込みで復活させない。
 */
test("publishedTracks: Track の終了で共有履歴を解放し、遅れた確定で復活させない", async () => {
  const context = createPublishedTracksTestContext();
  const first = await publishTestTrack(context, ["ns"], "alpha");
  await first.sendDatagram({
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array([1]),
    endOfGroup: true,
  });
  await waitForCondition(
    () => context.testTransport.datagramChunks.length === 1,
    "終端ビットの Datagram が届く",
  );
  // 終端ビットより後ろの Location に END_OF_TRACK を送り、Track 全体の終端境界も
  // 確定させる。
  await first.sendObject({
    groupId: 5,
    objectId: 6,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_TRACK,
  });
  const track = context.session.publishedTracks.get(fullTrackNameKey(["ns"], "alpha"));
  if (track === undefined) throw new Error("Track が見つからない");
  assert.deepEqual(track.sharedSendHistory.endOfTrackLocation, { group: 5n, object: 6n });
  // 未確定の予約を作っておき、Track 終了後の確定で履歴を復活させない。
  const pending = reservePublishedSend(track.sharedSendHistory, "object", 4n, 0n);
  if (!pending.ok) throw new Error(`予約が拒否された: ${pending.detail}`);
  // 最後の購読を終了すると Track が閉じられ、共有履歴が解放される。
  await first.done();
  assert.isTrue(track.sharedSendHistory.disposed, "Track 終了で共有履歴を解放する");
  assert.equal(track.sharedSendHistory.groups.size, 0);
  assert.equal(track.sharedSendHistory.reservations.size, 0);
  assert.isNull(track.sharedSendHistory.endOfTrackLocation);
  pending.reservation.commit();
  assert.equal(track.sharedSendHistory.groups.size, 0, "遅れた確定で履歴を復活させない");
});

/**
 * draft-ietf-moq-transport-23 §2.1.2 / §11.1.1 / §11.2.1 / §12.1 (条件 10):
 * 同じ購読で宣言した終端ビットの後に、同じ Group のより大きい ID の Object と
 * Datagram を送れないことを確認する。
 */
test("publishedTracks: 単一購読でも自分の終端ビットを超える Object を送れない", async () => {
  const context = createPublishedTracksTestContext();
  const errors: Error[] = [];
  const publisher = await publishTestTrack(context, ["ns"], "alpha", undefined, {
    error: (error) => errors.push(error),
  });
  await publisher.sendDatagram({
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array([1]),
    endOfGroup: true,
  });
  await waitForCondition(
    () => context.testTransport.datagramChunks.length === 1,
    "終端ビットの Datagram が届く",
  );
  let rejected: unknown = null;
  try {
    await publisher.sendObject({ groupId: 5, objectId: 6, payload: new Uint8Array([2]) });
  } catch (error) {
    rejected = error;
  }
  assert.instanceOf(rejected, ProtocolViolationError);
  let datagramThrown: unknown = null;
  try {
    void publisher.sendDatagram({ groupId: 5, objectId: 6, payload: new Uint8Array([3]) });
  } catch (error) {
    datagramThrown = error;
  }
  assert.instanceOf(datagramThrown, ProtocolViolationError);
  assert.deepEqual(errors, [rejected, datagramThrown]);
  assert.lengthOf(context.testTransport.datagramChunks, 1, "拒否した Datagram は書き込まない");
  assert.lengthOf(context.testTransport.unidirectionalStreams, 0, "拒否した Object は書き込まない");
  await publisher.done();
});

/**
 * draft-ietf-moq-transport-23 §2.1.2 / §11.1.1 / §12.1 (条件 10):
 * 通常 Datagram を先に送った後は、既知の実 Object より小さい ID の終端ビットを
 * 同じ購読から宣言できないことを確認する。
 */
test("publishedTracks: 単一購読でも通常 Datagram の後に小さい ID の終端ビットを拒否する", async () => {
  const context = createPublishedTracksTestContext();
  const errors: Error[] = [];
  const publisher = await publishTestTrack(context, ["ns"], "alpha", undefined, {
    error: (error) => errors.push(error),
  });
  await publisher.sendDatagram({ groupId: 5, objectId: 6, payload: new Uint8Array([1]) });
  await waitForCondition(
    () => context.testTransport.datagramChunks.length === 1,
    "通常 Datagram が届く",
  );
  let thrown: unknown = null;
  try {
    void publisher.sendDatagram({
      groupId: 5,
      objectId: 5,
      payload: new Uint8Array([2]),
      endOfGroup: true,
    });
  } catch (error) {
    thrown = error;
  }
  assert.instanceOf(thrown, ProtocolViolationError);
  assert.deepEqual(errors, [thrown]);
  assert.lengthOf(context.testTransport.datagramChunks, 1, "拒否した Datagram は書き込まない");
  await publisher.done();
});

/**
 * draft-ietf-moq-transport-23 §11.1.1 / §2.1.2 / §12.1 (条件 10):
 * END_OF_TRACK ステータスが宣言した Location 以上にある終端ビットは、後から
 * 送っても拒否する。
 */
test("publishedTracks: END_OF_TRACK ステータスの範囲内の終端ビットを後から拒否する", async () => {
  const context = createPublishedTracksTestContext();
  const secondErrors: Error[] = [];
  const first = await publishTestTrack(context, ["ns"], "alpha");
  const second = await publishTestTrack(context, ["ns"], "alpha", undefined, {
    error: (error) => secondErrors.push(error),
  });
  second.setPaused(true);
  await first.sendObject({
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array(0),
    status: ObjectStatus.END_OF_TRACK,
  });
  second.setPaused(false);
  let thrown: unknown = null;
  try {
    void second.sendDatagram({
      groupId: 5,
      objectId: 5,
      payload: new Uint8Array([1]),
      endOfGroup: true,
    });
  } catch (error) {
    thrown = error;
  }
  assert.instanceOf(thrown, ProtocolViolationError);
  assert.deepEqual(secondErrors, [thrown]);
  assert.lengthOf(context.testTransport.datagramChunks, 0, "拒否した Datagram は書き込まない");
  await first.done();
  await second.done();
});

/**
 * draft-ietf-moq-transport-23 §11.1.1 / §2.1.2 / §12.1 (条件 10):
 * 先に終端ビットを確定した後は、END_OF_TRACK ステータスの Location と矛盾するため、
 * END_OF_TRACK ステータスを拒否する。
 */
test("publishedTracks: 終端ビットの Location 以前の END_OF_TRACK ステータスを後から拒否する", async () => {
  const context = createPublishedTracksTestContext();
  const firstErrors: Error[] = [];
  const secondErrors: Error[] = [];
  const first = await publishTestTrack(context, ["ns"], "alpha", undefined, {
    error: (error) => firstErrors.push(error),
  });
  const second = await publishTestTrack(context, ["ns"], "alpha", undefined, {
    error: (error) => secondErrors.push(error),
  });
  await first.sendDatagram({
    groupId: 5,
    objectId: 5,
    payload: new Uint8Array([1]),
    endOfGroup: true,
  });
  await waitForCondition(
    () => context.testTransport.datagramChunks.length === 2,
    "2 つの購読へ終端ビットの Datagram が届く",
  );
  let rejected: unknown = null;
  try {
    await second.sendObject({
      groupId: 5,
      objectId: 5,
      payload: new Uint8Array(0),
      status: ObjectStatus.END_OF_TRACK,
    });
  } catch (error) {
    rejected = error;
  }
  assert.instanceOf(rejected, ProtocolViolationError);
  assert.deepEqual(secondErrors, [rejected]);
  assert.lengthOf(firstErrors, 1, "fan-out 先の購読にも同じ違反を通知する");
  assert.instanceOf(firstErrors[0], ProtocolViolationError);
  assert.lengthOf(
    context.testTransport.unidirectionalStreams,
    0,
    "拒否したステータスは書き込まない",
  );
  await first.done();
  await second.done();
});
