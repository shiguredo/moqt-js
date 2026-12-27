/**
 * createMedia/connect.ts の接続コールバックのテスト
 *
 * connectMediaSession が高レベルの接続設定を低レベルの ConnectCallbacks へ渡すことを、
 * 実 WebTransport の境界だけを差し替えて確認する。
 */

import { test, assert } from "vite-plus/test";
import { connectMediaSession } from "./connect";
import { ControlStreamWriter } from "../controlStream";
import { MessageType } from "../message";
import { createSetup, encodeSetupPayload } from "../message/setup";
import type { ConnectCallbacks } from "../session/publicTypes";

/**
 * connectMediaSession を最後まで駆動するテスト用 WebTransport を差し込む
 */
function installSetupHandshakeTransport(): { restore(): void } {
  const serverSetup = encodeSetupPayload(createSetup({ moqtImplementation: false }));
  const serverControlWriter = new ControlStreamWriter();
  const serverControlStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(serverControlWriter.encode(MessageType.SETUP, serverSetup));
    },
  });
  const transport = {
    protocol: "moqt-23",
    ready: Promise.resolve(),
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    createUnidirectionalStream: async () => new WritableStream<Uint8Array>(),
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
    close() {},
  } as unknown as WebTransport;

  const originalWebTransport = (globalThis as { WebTransport?: unknown }).WebTransport;
  (globalThis as { WebTransport?: unknown }).WebTransport = function WebTransport(): WebTransport {
    return transport;
  } as unknown as typeof WebTransport;

  return {
    restore: () => {
      (globalThis as { WebTransport?: unknown }).WebTransport = originalWebTransport;
    },
  };
}

/**
 * UTF-8 文字列に変換できない SUBSCRIBE_TRACKS の通知先を、高レベル接続設定から
 * 低レベルの ConnectCallbacks へ渡す。
 */
test("connectMediaSession: unsupportedSubscribeTracks を接続コールバックへ渡す", async () => {
  const fake = installSetupHandshakeTransport();
  const handler = (): void => {};

  try {
    const session = await connectMediaSession({
      url: "moqt://example.com/moqt",
      unsupportedSubscribeTracks: handler,
      onSessionClose() {},
      onSessionError() {},
      onSessionGoaway() {},
    });
    const callbacks = (session as unknown as { callbacks: ConnectCallbacks }).callbacks;
    assert.strictEqual(callbacks.unsupportedSubscribeTracks, handler);
  } finally {
    fake.restore();
  }
});

/**
 * 通知先が省略された場合は、低レベルの ConnectCallbacks にも登録しない。
 */
test("connectMediaSession: unsupportedSubscribeTracks 未指定なら設定しない", async () => {
  const fake = installSetupHandshakeTransport();

  try {
    const session = await connectMediaSession({
      url: "moqt://example.com/moqt",
      onSessionClose() {},
      onSessionError() {},
      onSessionGoaway() {},
    });
    const callbacks = (session as unknown as { callbacks: ConnectCallbacks }).callbacks;
    assert.isUndefined(callbacks.unsupportedSubscribeTracks);
  } finally {
    fake.restore();
  }
});
