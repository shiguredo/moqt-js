/**
 * session/bidi.ts の単体テスト: 初回応答の失敗時と確立前 GOAWAY の FIN
 *
 * draft-ietf-moq-transport-23 §6.4.2.2 / §9.2:
 * PUBLISH / SUBSCRIBE / FETCH の初回 REQUEST_ERROR と確立前 GOAWAY で送信方向を
 * FIN し、close() の完了や close() の失敗、送信方向が既に閉じている状態でも
 * 元のエラーで要求を失敗させること、確立前 GOAWAY の通知が同期例外を投げても
 * 重複 GOAWAY の検出を続けることを検証する。
 *
 * 実 SessionImpl・実 W3C ストリーム・実 Map を使い、モックやスタブは使わない。
 */

import { test, assert } from "vite-plus/test";
import { PublisherImpl } from "../publisher";
import { SubscriberImpl } from "../subscriber";
import { FetcherImpl } from "../fetcher";
import { encodeGoawayPayload, encodeRequestErrorPayload } from "../message/session";
import { MessageType } from "../message/types";
import { RequestError, RequestErrorCode, SessionErrorCode } from "../error";
import { concatUint8Arrays } from "../testSupport/helpers";
import { createOkResponseReadTestContext, waitForCondition } from "../testSupport/bidi";
import { bidiReadFetchResponse, bidiReadPublishResponse, bidiReadSubscribeResponse } from "./bidi";

type OkResponseContext = ReturnType<typeof createOkResponseReadTestContext>;
type RequestKind = "publish" | "subscribe" | "fetch";
type FailureKind = "requestError" | "goaway";
type ChunkMode = "same" | "later";
type CloseCondition = "pending" | "reject" | "alreadyClosed";

const REQUEST_KINDS: readonly RequestKind[] = ["publish", "subscribe", "fetch"];
const FAILURE_KINDS: readonly FailureKind[] = ["requestError", "goaway"];
const CHUNK_MODES: readonly ChunkMode[] = ["same", "later"];
const CLOSE_CONDITIONS: readonly CloseCondition[] = ["pending", "reject", "alreadyClosed"];
const REQUEST_ERROR_REASON = "not found";
const GOAWAY_ERROR_MESSAGE = "request stream goaway";
const GOAWAY_URI = "moqt://new.example.com";

/**
 * 要求種別に対応する pending 登録と応答読み取りを開始する
 *
 * pending の型は要求種別ごとに異なるが、初回応答の失敗経路はどれも同じ
 * FIN と削除の対象である。テストの関心を要求種別の差から切り離す。
 */
function startResponseRead(
  kind: RequestKind,
  ctx: OkResponseContext,
  onReject: (error: Error) => void,
  goawayCallback?: (newSessionUri: string) => void,
): Promise<void> {
  if (kind === "publish") {
    const publisher = new PublisherImpl(["test"], "track", ctx.requestId, 1n, () => {});
    publisher.goawayCallback = goawayCallback;
    ctx.session.pendingPublish.set(ctx.requestId, {
      resolve: () => {},
      reject: onReject,
      impl: publisher,
    });
    return bidiReadPublishResponse(ctx.session, ctx.requestId, ctx.stream, ctx.controlReader);
  }
  if (kind === "subscribe") {
    const subscriber = new SubscriberImpl(["test"], "track", ctx.requestId, 1n, () => {});
    subscriber.goawayCallback = goawayCallback;
    ctx.session.pendingSubscribe.set(ctx.requestId, {
      resolve: () => {},
      reject: onReject,
      impl: subscriber,
      objectCallback: () => {},
    });
    return bidiReadSubscribeResponse(ctx.session, ctx.requestId, ctx.stream, ctx.controlReader);
  }
  const fetcher = new FetcherImpl(["test"], "track", ctx.requestId, () => {});
  fetcher.goawayCallback = goawayCallback;
  ctx.session.pendingFetch.set(ctx.requestId, {
    resolve: () => {},
    reject: onReject,
    impl: fetcher,
  });
  return bidiReadFetchResponse(ctx.session, ctx.requestId, ctx.stream, ctx.controlReader);
}

/** REQUEST_ERROR のメッセージを要求ストリーム用に符号化する */
function buildRequestErrorMessage(ctx: OkResponseContext): Uint8Array {
  const payload = encodeRequestErrorPayload({
    type: MessageType.REQUEST_ERROR,
    errorCode: BigInt(RequestErrorCode.DOES_NOT_EXIST),
    reasonPhrase: REQUEST_ERROR_REASON,
    retryInterval: 0n,
  });
  return ctx.controlWriter.encode(MessageType.REQUEST_ERROR, payload);
}

/** GOAWAY のメッセージを要求ストリーム用に符号化する */
function buildGoawayMessage(ctx: OkResponseContext): Uint8Array {
  const payload = encodeGoawayPayload({
    type: MessageType.GOAWAY,
    newSessionUri: GOAWAY_URI,
    timeout: 0n,
  });
  return ctx.controlWriter.encode(MessageType.GOAWAY, payload);
}

/** 失敗理由が元の REQUEST_ERROR / GOAWAY のままであることを確認する */
function assertOriginalFailure(errorKind: FailureKind, rejected: Error | undefined): void {
  assert.isDefined(rejected, "要求が失敗すること");
  if (errorKind === "requestError") {
    assert.instanceOf(rejected, RequestError);
    assert.equal(rejected.message, REQUEST_ERROR_REASON);
    assert.equal((rejected as RequestError).code, RequestErrorCode.DOES_NOT_EXIST);
    return;
  }
  assert.equal(rejected?.message, GOAWAY_ERROR_MESSAGE);
}

/** 要求種別ごとの保留状態と requestStreams が削除されていることを確認する */
function assertRequestCleanedUp(kind: RequestKind, ctx: OkResponseContext): void {
  assert.isFalse(ctx.session.requestStreams.has(ctx.requestId), "requestStreams の登録を残さない");
  if (kind === "publish") {
    assert.isFalse(
      ctx.session.pendingPublish.has(ctx.requestId),
      "pendingPublish の登録を残さない",
    );
  } else if (kind === "subscribe") {
    assert.isFalse(
      ctx.session.pendingSubscribe.has(ctx.requestId),
      "pendingSubscribe の登録を残さない",
    );
  } else {
    assert.isFalse(ctx.session.pendingFetch.has(ctx.requestId), "pendingFetch の登録を残さない");
  }
}

/**
 * draft-ietf-moq-transport-23 §6.4.2.2:
 * PUBLISH / SUBSCRIBE / FETCH の初回 REQUEST_ERROR と確立前 GOAWAY で、
 * 送信方向に FIN を 1 回だけ発行し、RESET しない。要求は元のエラーで失敗し、
 * 保留状態と requestStreams の登録を残さない。
 */
for (const errorKind of FAILURE_KINDS) {
  test(`${errorKind === "requestError" ? "初回 REQUEST_ERROR" : "確立前 GOAWAY"} で PUBLISH / SUBSCRIBE / FETCH の送信方向を FIN する`, async () => {
    for (const kind of REQUEST_KINDS) {
      const ctx = createOkResponseReadTestContext();
      let rejected: Error | undefined;
      let goawayUri: string | undefined;
      const readPromise = startResponseRead(
        kind,
        ctx,
        (error) => {
          rejected = error;
        },
        (uri) => {
          goawayUri = uri;
        },
      );
      ctx.readableController.enqueue(
        errorKind === "requestError" ? buildRequestErrorMessage(ctx) : buildGoawayMessage(ctx),
      );
      ctx.readableController.close();
      await readPromise;
      await waitForCondition(() => ctx.events.includes("close"), "失敗時の FIN の発行");

      assertOriginalFailure(errorKind, rejected);
      assert.deepEqual(ctx.events, ["close"], "FIN を 1 回だけ発行する");
      assert.isEmpty(ctx.aborted, "RESET しない");
      assert.isUndefined(ctx.getClosedWithError(), "要求単位の失敗でセッションを閉じない");
      if (errorKind === "goaway") {
        assert.equal(goawayUri, GOAWAY_URI, "goawayCallback へ新しい URI を通知する");
      }
      assertRequestCleanedUp(kind, ctx);
    }
  });
}

/**
 * draft-ietf-moq-transport-23 §6.4.2.2:
 * FIN の close() が完了しない、失敗する、送信方向が既に閉じているのいずれでも、
 * close() の完了を待たずに元のエラーで要求を失敗させ、保留状態と requestStreams の
 * 登録を残さない。
 */
for (const errorKind of FAILURE_KINDS) {
  test(`${errorKind === "requestError" ? "REQUEST_ERROR" : "確立前 GOAWAY"} は close() の完了を待たず、close 失敗や既閉でも元のエラーで失敗する`, async () => {
    for (const kind of REQUEST_KINDS) {
      for (const condition of CLOSE_CONDITIONS) {
        let closeStarted = false;
        const closeFailure = new Error("close failed");
        const bidiSink =
          condition === "pending"
            ? () => ({
                close() {
                  closeStarted = true;
                  return new Promise<void>(() => {});
                },
              })
            : condition === "reject"
              ? () => ({
                  close() {
                    closeStarted = true;
                    throw closeFailure;
                  },
                })
              : undefined;
        const ctx = createOkResponseReadTestContext(bidiSink);
        if (condition === "alreadyClosed") {
          const streamInfo = ctx.session.requestStreams.get(ctx.requestId);
          if (streamInfo === undefined) {
            throw new Error("要求ストリームが登録されていない");
          }
          await streamInfo.writer.close();
        }
        let rejected: Error | undefined;
        const readPromise = startResponseRead(kind, ctx, (error) => {
          rejected = error;
        });
        ctx.readableController.enqueue(
          errorKind === "requestError" ? buildRequestErrorMessage(ctx) : buildGoawayMessage(ctx),
        );
        ctx.readableController.close();
        await readPromise;
        await waitForCondition(() => ctx.events.includes("close"), "失敗時の FIN の発行");

        assertOriginalFailure(errorKind, rejected);
        assert.isUndefined(ctx.getClosedWithError(), "要求単位の失敗でセッションを閉じない");
        assert.deepEqual(ctx.events, ["close"], "FIN を 1 回だけ発行する");
        assert.isEmpty(ctx.aborted, "RESET しない");
        assertRequestCleanedUp(kind, ctx);
        if (condition !== "alreadyClosed") {
          assert.isTrue(closeStarted, "close() を呼び出す");
        }
      }
    }
  });
}

/**
 * draft-ietf-moq-transport-23 §9.2:
 * 確立前 GOAWAY の後も読み取りを継続し、同一チャンクでも後続チャンクでも
 * 2 通目の GOAWAY で UNEXPECTED_MESSAGE としてセッションを閉じる。
 * goawayCallback が同期例外を投げても、1 通目の要求は元のエラーで失敗し、
 * 重複 GOAWAY の検出を続ける。close() は未完了のままにする。
 */
for (const chunkMode of CHUNK_MODES) {
  test(`確立前 GOAWAY の 2 通目を${chunkMode === "same" ? "同一チャンク" : "後続チャンク"}で検出し、通知の同期例外で妨げられない`, async () => {
    for (const kind of REQUEST_KINDS) {
      for (const throws of [true, false]) {
        let closeStarted = false;
        const ctx = createOkResponseReadTestContext(() => ({
          close() {
            closeStarted = true;
            return new Promise<void>(() => {});
          },
        }));
        let goawayCalls = 0;
        let rejected: Error | undefined;
        const readPromise = startResponseRead(
          kind,
          ctx,
          (error) => {
            rejected = error;
          },
          () => {
            goawayCalls += 1;
            if (throws) {
              throw new Error("goaway callback failed");
            }
          },
        );
        const goaway = buildGoawayMessage(ctx);
        if (chunkMode === "same") {
          ctx.readableController.enqueue(concatUint8Arrays([goaway, goaway]));
          ctx.readableController.close();
          await readPromise;
        } else {
          ctx.readableController.enqueue(goaway);
          await readPromise;
          assertOriginalFailure("goaway", rejected);
          ctx.readableController.enqueue(goaway);
          ctx.readableController.close();
        }

        await waitForCondition(
          () => ctx.getClosedWithError() !== undefined,
          "2 通目の GOAWAY の検出",
        );
        const closed = ctx.getClosedWithError();
        if (closed === undefined) {
          assert.fail("UNEXPECTED_MESSAGE の SessionError を期待したが undefined だった");
        }
        assert.equal(closed.code, SessionErrorCode.UNEXPECTED_MESSAGE);
        assert.isTrue(closed.message.includes("received duplicate goaway on request stream"));
        assertOriginalFailure("goaway", rejected);
        assert.equal(goawayCalls, 1, "通知は 1 通目の GOAWAY で 1 回だけ呼ぶ");
        assert.isTrue(closeStarted, "close() の完了を待たずに読み取りを続ける");
        assert.deepEqual(ctx.events, ["close"], "FIN を 1 回だけ発行する");
        assert.isEmpty(ctx.aborted, "RESET しない");
      }
    }
  });
}

// 確立後の REQUEST_UPDATE へのエラーを初回要求の失敗として扱わないこと、
// 確立後の PUBLISH_DONE → FIN の順序、通常の成功応答と更新の継続は、
// bidiReadRequestStreamMessages.test.ts / bidiRequestStreamInitialMessages.test.ts /
// bidiRequestUpdateOk.test.ts / bidiFetchRequestStreamMessages.test.ts の既存テストで
// 確認している。
