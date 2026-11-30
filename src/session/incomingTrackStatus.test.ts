/**
 * session/incomingTrackStatus.ts の単体テスト
 *
 * 受信 TRACK_STATUS の検証と TRACK_STATUS_OK / REQUEST_ERROR の組み立てを、
 * 実際の SessionImpl・公開済み Track registry・W3C ストリームで確認する。
 */

import { assert, test } from "vite-plus/test";
import { decodeLocation, encodeTrackName, createTrackNamespace } from "../message";
import { MessageParameterType, MessageType, encodeTrackStatusPayload } from "../message";
import { decodeRequestErrorPayload, decodeRequestOkPayload } from "../message/session";
import { ControlStreamReader, ControlStreamWriter } from "../controlStream";
import { RequestErrorCode, SessionError, SessionErrorCode } from "../error";
import { PublisherImpl } from "../publisher";
import { TrackPropertyId, type Property } from "../properties";
import { createTestBidirectionalStream, createTestSessionInternal } from "../testSupport/bidi";
import { concatUint8Arrays } from "../testSupport/helpers";
import { incomingHandleFirstBidiMessage } from "./incoming";
import {
  incomingPublishHandleBidirectionalStream,
  type IncomingPublishSessionInternal,
} from "./incomingPublish";
import { publishedTracksRegisterPublisher } from "./publishedTracks";
import type { SessionInternal } from "./types";

interface TrackStatusTestContext {
  session: SessionInternal;
  closed: { error?: SessionError };
}

/**
 * 公開済み Track registry に 1 件登録したテスト用セッションを作る
 *
 * 実際の PublisherImpl と publishedTracksRegisterPublisher を使う。Track の
 * LARGEST_OBJECT は共有状態へ直接記録し、TRACK_STATUS 応答の材料にする。
 */
function createTrackStatusTestContext(options: {
  expires?: bigint;
  largest?: { group: bigint; object: bigint } | null;
  trackProperties?: Property[];
}): TrackStatusTestContext & { track: ReturnType<typeof publishedTracksRegisterPublisher> } {
  const closed: { error?: SessionError } = {};
  const { session } = createTestSessionInternal({
    error(error) {
      if (error instanceof SessionError) {
        closed.error = error;
      }
    },
  });
  const publisher = new PublisherImpl(["live"], "track", 0n, 1n);
  const track = publishedTracksRegisterPublisher(
    session,
    publisher,
    ["live"],
    "track",
    options.trackProperties ?? [],
    options.expires,
  );
  track.sharedLargestLocation.largest = options.largest ?? null;
  return { session, closed, track };
}

/** TRACK_STATUS のメッセージ本文を組み立てる */
function buildTrackStatusPayload(options: {
  requestId?: bigint;
  namespace?: string[];
  trackName?: string;
  parameters?: { type: number; value: Uint8Array }[];
}): Uint8Array {
  return encodeTrackStatusPayload({
    type: MessageType.TRACK_STATUS,
    requestId: options.requestId ?? 1n,
    trackNamespace: createTrackNamespace(options.namespace ?? ["live"]),
    trackName: encodeTrackName(options.trackName ?? "track"),
    parameters: options.parameters ?? [],
  });
}

/** 応答のメッセージ列を読む */
function readResponse(written: Uint8Array[]): ReturnType<ControlStreamReader["feed"]> {
  return new ControlStreamReader().feed(concatUint8Arrays(written));
}

test("incomingTrackStatus: 公開済み Track に LARGEST_OBJECT / EXPIRES と Track Properties を返す", async () => {
  const trackProperties = [{ id: TrackPropertyId.DEFAULT_PUBLISHER_PRIORITY, value: 128n }];
  const { session, closed } = createTrackStatusTestContext({
    expires: 5_000n,
    largest: { group: 3n, object: 7n },
    trackProperties,
  });
  const { stream, written, cancelled } = createTestBidirectionalStream();

  const handled = await incomingHandleFirstBidiMessage(session, stream, {
    type: MessageType.TRACK_STATUS,
    payload: buildTrackStatusPayload({}),
  });

  assert.isTrue(handled);
  assert.isUndefined(closed.error);
  const [response] = readResponse(written);
  assert.isDefined(response);
  assert.equal(response.type, MessageType.REQUEST_OK);
  const decoded = decodeRequestOkPayload(response.payload, 0, "track");
  assert.deepEqual(
    decoded.parameters.map((parameter) => parameter.type),
    [MessageParameterType.EXPIRES, MessageParameterType.LARGEST_OBJECT],
  );
  assert.deepEqual(decoded.trackProperties, trackProperties);
  assert.deepEqual(cancelled, ["request completed"]);
});

test("incomingTrackStatus: INCLUDE_PROPERTIES=0 では Track Properties を空にする", async () => {
  const { session, closed } = createTrackStatusTestContext({
    trackProperties: [{ id: TrackPropertyId.DEFAULT_PUBLISHER_PRIORITY, value: 128n }],
  });
  const { stream, written } = createTestBidirectionalStream();

  await incomingHandleFirstBidiMessage(session, stream, {
    type: MessageType.TRACK_STATUS,
    payload: buildTrackStatusPayload({
      parameters: [
        {
          type: MessageParameterType.INCLUDE_PROPERTIES,
          value: new Uint8Array([0]),
        },
      ],
    }),
  });

  assert.isUndefined(closed.error);
  const [response] = readResponse(written);
  assert.isDefined(response);
  assert.equal(response.type, MessageType.REQUEST_OK);
  const decoded = decodeRequestOkPayload(response.payload, 0, "track");
  assert.deepEqual(decoded.trackProperties, []);
});

test("incomingTrackStatus: 未知の Track は REQUEST_ERROR (DOES_NOT_EXIST)", async () => {
  const closed: { error?: SessionError } = {};
  const { session } = createTestSessionInternal({
    error(error) {
      if (error instanceof SessionError) {
        closed.error = error;
      }
    },
  });
  const { stream, written } = createTestBidirectionalStream();

  await incomingHandleFirstBidiMessage(session, stream, {
    type: MessageType.TRACK_STATUS,
    payload: buildTrackStatusPayload({}),
  });

  assert.isUndefined(closed.error);
  const [response] = readResponse(written);
  assert.isDefined(response);
  assert.equal(response.type, MessageType.REQUEST_ERROR);
  const decoded = decodeRequestErrorPayload(response.payload);
  assert.equal(decoded.errorCode, BigInt(RequestErrorCode.DOES_NOT_EXIST));
});

test("incomingTrackStatus: 予約 namespace は REQUEST_ERROR (DOES_NOT_EXIST)", async () => {
  const { session, closed } = createTrackStatusTestContext({});
  const { stream, written } = createTestBidirectionalStream();

  await incomingHandleFirstBidiMessage(session, stream, {
    type: MessageType.TRACK_STATUS,
    payload: buildTrackStatusPayload({ namespace: ["."] }),
  });

  assert.isUndefined(closed.error);
  const [response] = readResponse(written);
  assert.isDefined(response);
  assert.equal(response.type, MessageType.REQUEST_ERROR);
  assert.equal(
    decodeRequestErrorPayload(response.payload).errorCode,
    BigInt(RequestErrorCode.DOES_NOT_EXIST),
  );
});

test("incomingTrackStatus: 許可外 parameter は INVALID_PARAMETER でセッションを閉じる", async () => {
  const { session, closed } = createTrackStatusTestContext({});
  const { stream, written } = createTestBidirectionalStream();

  await incomingHandleFirstBidiMessage(session, stream, {
    type: MessageType.TRACK_STATUS,
    payload: buildTrackStatusPayload({
      parameters: [
        {
          type: MessageParameterType.SUBSCRIBER_PRIORITY,
          value: new Uint8Array([1]),
        },
      ],
    }),
  });

  assert.equal(closed.error?.code, SessionErrorCode.INVALID_PARAMETER);
  assert.deepEqual(written, []);
});

test("incomingTrackStatus: Request ID の重複は INVALID_REQUEST_ID でセッションを閉じる", async () => {
  const { session, closed } = createTrackStatusTestContext({});
  const first = createTestBidirectionalStream();
  await incomingHandleFirstBidiMessage(session, first.stream, {
    type: MessageType.TRACK_STATUS,
    payload: buildTrackStatusPayload({ requestId: 1n }),
  });

  const second = createTestBidirectionalStream();
  await incomingHandleFirstBidiMessage(session, second.stream, {
    type: MessageType.TRACK_STATUS,
    payload: buildTrackStatusPayload({ requestId: 1n }),
  });

  assert.equal(closed.error?.code, SessionErrorCode.INVALID_REQUEST_ID);
  assert.deepEqual(second.written, []);
});

test("incomingTrackStatus: 壊れた本文は MALFORMED_MESSAGE でセッションを閉じる", async () => {
  const { session, closed } = createTrackStatusTestContext({});
  const { stream, written } = createTestBidirectionalStream();

  await incomingHandleFirstBidiMessage(session, stream, {
    type: MessageType.TRACK_STATUS,
    payload: new Uint8Array([0x01]),
  });

  assert.equal(closed.error?.code, SessionErrorCode.MALFORMED_MESSAGE);
  assert.deepEqual(written, []);
});

test("incomingTrackStatus: LARGEST_OBJECT と EXPIRES が無ければ省略する", async () => {
  const { session, closed } = createTrackStatusTestContext({});
  const { stream, written } = createTestBidirectionalStream();

  await incomingHandleFirstBidiMessage(session, stream, {
    type: MessageType.TRACK_STATUS,
    payload: buildTrackStatusPayload({}),
  });

  assert.isUndefined(closed.error);
  const [response] = readResponse(written);
  assert.isDefined(response);
  const decoded = decodeRequestOkPayload(response.payload, 0, "track");
  assert.deepEqual(decoded.parameters, []);
});

test("incomingTrackStatus: 応答の LARGEST_OBJECT は Track の最大位置を表す", async () => {
  const { session } = createTrackStatusTestContext({
    largest: { group: 9n, object: 11n },
  });
  const { stream, written } = createTestBidirectionalStream();

  await incomingHandleFirstBidiMessage(session, stream, {
    type: MessageType.TRACK_STATUS,
    payload: buildTrackStatusPayload({}),
  });

  const [response] = readResponse(written);
  const decoded = decodeRequestOkPayload(response.payload, 0, "track");
  const largestParameter = decoded.parameters.find(
    (parameter) => parameter.type === MessageParameterType.LARGEST_OBJECT,
  );
  assert.isDefined(largestParameter);
  const [location] = decodeLocation(largestParameter.value);
  assert.deepEqual(location, { group: 9n, object: 11n });
});

test("incomingPublishHandleBidirectionalStream: TRACK_STATUS を PUBLISH と誤認せず応答する", async () => {
  const { session, closed } = createTrackStatusTestContext({
    largest: { group: 1n, object: 2n },
  });
  const { stream, readableController, written } = createTestBidirectionalStream();
  const payload = buildTrackStatusPayload({});
  // 実際の受信経路と同じく、メッセージをフレーミングして readable へ流す
  readableController.enqueue(new ControlStreamWriter().encode(MessageType.TRACK_STATUS, payload));
  readableController.close();

  await incomingPublishHandleBidirectionalStream(
    session as unknown as IncomingPublishSessionInternal,
    stream,
  );

  assert.isUndefined(closed.error);
  const [response] = readResponse(written);
  assert.isDefined(response);
  assert.equal(response.type, MessageType.REQUEST_OK);
});
