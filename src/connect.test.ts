/**
 * connect() の SETUP 配線のテスト
 *
 * draft-ietf-moq-msf-02 §11.1.1 (cat) / §11.5.2 / §11.5.3 (Presenting Authorization):
 * MOQT URI の msf fragment が持つ cat は Base64 でエンコードされた C4M トークンであり、
 * クライアントが取り出して SETUP の AUTHORIZATION TOKEN として送る。
 * fragment はサーバーへ送信されない (draft-ietf-moq-transport-23 §6.1.1)。
 *
 * connect() は WebTransport の実体を必要とするため、connect() と initialize() が使う
 * API だけを持つ WebTransport の代役を globalThis に差し替えて最後まで駆動する
 * (モックライブラリは使わない)。
 */

import { test, assert } from "vite-plus/test";
import { connect } from "./connect";
import { SessionError, SessionErrorCode } from "./error";
import { ControlStreamReader, ControlStreamWriter } from "./controlStream";
import { concatUint8Arrays } from "./testSupport/helpers";
import { decodeVarint, encodeVarint } from "./varint";
import {
  type AuthorizationToken,
  type AuthorizationTokenUseValue,
  AuthorizationTokenAliasType,
  MessageType,
  getSetupAuthorizationTokens,
} from "./message";
import {
  createSetup,
  decodeSetupPayload,
  encodeSetupPayload,
  getSetupMaxControlMessageSize,
} from "./message/setup";

/**
 * クライアントの SETUP 送信まで connect() を駆動する WebTransport の代役を差し込む
 *
 * - `ready` は解決済みで、`new WebTransport` の後も止まらない
 * - `protocol` はサーバーが選択したプロトコル (既定は draft-23 の "moqt-23")
 * - `createUnidirectionalStream()` が返すストリームでクライアントの送信バイト列を記録する
 * - `incomingUnidirectionalStreams` はサーバーの制御ストリームを返す。既定では
 *   フレーミング済みの SETUP メッセージ 1 通 (先頭 varint がストリーム種別を兼ねる) を
 *   流し、options で任意のチャンク列と終了を指定できる
 * - `closed` はテストの間ずっと解決しない
 *
 * @param protocol - サーバーが選択したプロトコル。空文字列は「選択なし」を表す
 * @param options.serverControlChunks - サーバーの制御ストリームへ流すバイト列。
 *   省略すると正常な SETUP メッセージ 1 通を流す
 * @param options.finishServerControl - true ならチャンク送出後に制御ストリームを FIN する
 * @param options.holdControlSendStreamClose - true ならクライアントの制御送信ストリームの
 *   close 完了を保留し、connect() の後始末が先に走る状況を作る
 * @returns 差し替えを戻す `restore`、`new WebTransport` に渡された URL、送信バイト列
 */
function installSetupHandshakeTransport(
  protocol = "moqt-23",
  options: {
    readonly serverControlChunks?: readonly Uint8Array[];
    readonly finishServerControl?: boolean;
    readonly holdControlSendStreamClose?: boolean;
  } = {},
): {
  restore(): void;
  createdUrls: string[];
  sentChunks: Uint8Array[];
  closeCalls: WebTransportCloseInfo[];
} {
  const createdUrls: string[] = [];
  const sentChunks: Uint8Array[] = [];
  const closeCalls: WebTransportCloseInfo[] = [];
  const clientControlStream = new WritableStream<Uint8Array>({
    write(chunk) {
      sentChunks.push(chunk);
    },
    ...(options.holdControlSendStreamClose === true
      ? {
          close: () => new Promise<void>(() => {}),
        }
      : {}),
  });

  // サーバーの SETUP はクライアント側の検証を通る最小の内容にする
  const serverSetup = encodeSetupPayload(createSetup({ moqtImplementation: false }));
  const serverControlWriter = new ControlStreamWriter();
  const serverControlChunks = options.serverControlChunks ?? [
    serverControlWriter.encode(MessageType.SETUP, serverSetup),
  ];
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

  const transport = {
    protocol,
    closed: new Promise<WebTransportCloseInfo>(() => {}),
    ready: Promise.resolve(),
    close: (info?: WebTransportCloseInfo): void => {
      if (info !== undefined) {
        closeCalls.push(info);
      }
    },
    createUnidirectionalStream: async () => clientControlStream,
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

  const originalWebTransport = (globalThis as { WebTransport?: unknown }).WebTransport;
  // connect() は new WebTransport(url, options) を呼ぶため、関数を差し替えて URL を記録する
  (globalThis as { WebTransport?: unknown }).WebTransport = function WebTransport(
    this: unknown,
    url: string,
  ): WebTransport {
    createdUrls.push(url);
    return transport;
  } as unknown as typeof WebTransport;

  return {
    restore: () => {
      (globalThis as { WebTransport?: unknown }).WebTransport = originalWebTransport;
    },
    createdUrls,
    sentChunks,
    closeCalls,
  };
}

/**
 * クライアントが送った制御ストリームのバイト列から SETUP のペイロードをデコードする
 *
 * draft-ietf-moq-transport-23 §6.4.1 (Table 2) / §9.1:
 * 制御ストリームの先頭 varint は SETUP メッセージの Type 0x2F00 であり、
 * ストリーム種別を兼ねる。ストリームタイプ用の varint を別に前置してはならない。
 * 制御メッセージのフレーミング (Type (vi64) + Message Length (vi64) + Body) は
 * ControlStreamReader に先頭 varint を含む全体を渡して外す。
 */
function decodeSentSetup(sentChunks: Uint8Array[]): ReturnType<typeof decodeSetupPayload> {
  const sent = concatUint8Arrays(sentChunks);

  // 先頭 2 バイトが SETUP の Type (0x2F00) で、その直後が Message Length である。
  // ストリームタイプを別に書いていた場合はここが 2 個目の 0x2F00 になり、
  // 宣言 Length と実バイト数の不一致で検出できる。
  assert.deepEqual(sent.slice(0, 2), encodeVarint(MessageType.SETUP));
  const [declaredLength, lengthSize] = decodeVarint(sent, 2);
  assert.equal(sent.length, 2 + lengthSize + Number(declaredLength));

  // 先頭 varint を切り落とさず、受信バイト列全体をそのまま読ませる
  const messages = new ControlStreamReader().feed(sent);
  assert.strictEqual(messages.length, 1);
  const [message] = messages;
  assert.isDefined(message);
  assert.strictEqual(message.type, MessageType.SETUP);

  return decodeSetupPayload(message.payload);
}

/**
 * クライアントが送った制御ストリームのバイト列から SETUP の Authorization Token を取り出す
 *
 * Setup Options の AUTHORIZATION TOKEN (0x03) をデコードする
 * (draft-ietf-moq-transport-23 §9.1.4 / §8.9)。
 */
function decodeSentAuthorizationTokens(sentChunks: Uint8Array[]): AuthorizationToken[] {
  return getSetupAuthorizationTokens(decodeSentSetup(sentChunks));
}

/**
 * USE_VALUE 形式の Authorization Token であることを確かめて中身を取り出す
 *
 * draft-ietf-moq-transport-23 §9.1.4: SETUP で送れるのは REGISTER (0x1) と USE_VALUE (0x3)。
 */
function requireUseValueToken(token: AuthorizationToken | undefined): AuthorizationTokenUseValue {
  assert.isDefined(token);
  if (token.aliasType !== AuthorizationTokenAliasType.USE_VALUE) {
    throw new Error(`USE_VALUE (0x3) を期待したが alias type ${token.aliasType} だった`);
  }
  return token;
}

test("connect: msf fragment の cat を SETUP の AUTHORIZATION TOKEN として送る", async () => {
  const fake = installSetupHandshakeTransport();
  try {
    // "3q2-7w" は [0xde, 0xad, 0xbe, 0xef] の base64url (パディング無し)
    await connect("moqt://example.com/moqt#msf:room-123--catalog&cat=3q2-7w");
  } finally {
    fake.restore();
  }

  const tokens = decodeSentAuthorizationTokens(fake.sentChunks);
  assert.strictEqual(tokens.length, 1);
  const token = requireUseValueToken(tokens[0]);
  // draft-ietf-moq-c4m-02 §8.2 Table 4: Token Type 0x01 は CAT
  assert.strictEqual(token.tokenType, 1n);
  // cat の Base64 を復号した生バイト列をそのまま Token Value にする
  assert.deepEqual(token.tokenValue, new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
});

test("connect: cat を持つ URI でも WebTransport へ fragment を渡さない", async () => {
  const fake = installSetupHandshakeTransport();
  try {
    await connect("moqt://example.com/moqt#msf:room-123--catalog&cat=AQID");
  } finally {
    fake.restore();
  }

  // draft-ietf-moq-transport-23 §6.1.1: fragment はサーバーへ送信せず、クライアントが
  // ローカルで処理する。認可トークンが fragment のままサーバーへ漏れないこと
  assert.strictEqual(fake.createdUrls.length, 1);
  const [createdUrl] = fake.createdUrls;
  assert.strictEqual(createdUrl, "https://example.com/moqt");
});

test("connect: cat が無い URI では AUTHORIZATION TOKEN を送らない", async () => {
  const fake = installSetupHandshakeTransport();
  try {
    await connect("moqt://example.com/moqt#msf:room-123--catalog&connection=wt");
  } finally {
    fake.restore();
  }

  assert.deepEqual(decodeSentAuthorizationTokens(fake.sentChunks), []);
});

test("connect: options.authorizationToken を指定した場合は URI の cat より優先する", async () => {
  const fake = installSetupHandshakeTransport();
  try {
    await connect(
      "moqt://example.com/moqt#msf:room-123--catalog&cat=AQID",
      {},
      {
        authorizationToken: {
          aliasType: AuthorizationTokenAliasType.USE_VALUE,
          tokenType: 0n,
          tokenValue: new Uint8Array([0x09]),
        },
      },
    );
  } finally {
    fake.restore();
  }

  const tokens = decodeSentAuthorizationTokens(fake.sentChunks);
  assert.strictEqual(tokens.length, 1);
  const token = requireUseValueToken(tokens[0]);
  // 明示したトークンがそのまま送られ、URI の cat は使われない
  assert.strictEqual(token.tokenType, 0n);
  assert.deepEqual(token.tokenValue, new Uint8Array([0x09]));
});

test("connect: 復号できない cat は WebTransport を作る前に throw する", async () => {
  const fake = installSetupHandshakeTransport();
  let thrown: Error | undefined;
  try {
    await connect("moqt://example.com/moqt#msf:room-123--catalog&cat=not base64!!");
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  } finally {
    fake.restore();
  }

  assert.isDefined(thrown);
  assert.strictEqual(
    thrown?.message,
    "msf fragment cat must be a Base64 encoded C4M token (draft-ietf-moq-msf-02 Section 11.1.1)",
  );
  // 接続を始めない (WebTransport を作らない)
  assert.deepEqual(fake.createdUrls, []);
  assert.deepEqual(fake.sentChunks, []);
});

/**
 * draft-ietf-moq-transport-23 §9.1.8:
 * ConnectOptions.maxControlMessageSize が SETUP Option 0x09 として広告されること
 * (connect から initialize への配線) を検証する。
 */
test("connect: maxControlMessageSize を SETUP で広告する", async () => {
  const fake = installSetupHandshakeTransport();
  try {
    await connect("moqt://example.com/moqt", {}, { maxControlMessageSize: 131072 });
  } finally {
    fake.restore();
  }

  const setup = decodeSentSetup(fake.sentChunks);
  assert.strictEqual(getSetupMaxControlMessageSize(setup), 131072);
});

/**
 * draft-ietf-moq-transport-23 §9.1.8:
 * 65535 未満の MAX_CONTROL_MESSAGE_SIZE は、WebTransport 接続を作る前に拒否する。
 * 接続を確立してから initialize() で検出すると、connect() が reject しても
 * 接続が開いたまま残るためである。
 */
test("connect: maxControlMessageSize が安全な整数でなければ WebTransport を作る前に throw する", async () => {
  const fake = installSetupHandshakeTransport();
  let thrown: Error | undefined;
  try {
    await connect("moqt://example.com/moqt", {}, { maxControlMessageSize: 1.5 });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  } finally {
    fake.restore();
  }

  assert.isDefined(thrown);
  assert.isTrue(
    thrown?.message.includes("maxControlMessageSize must be a safe integer of at least 65535"),
  );
  assert.deepEqual(fake.createdUrls, []);
});

test("connect: 不正な maxControlMessageSize は WebTransport を作る前に throw する", async () => {
  const fake = installSetupHandshakeTransport();
  let thrown: Error | undefined;
  try {
    await connect("moqt://example.com/moqt", {}, { maxControlMessageSize: 65534 });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  } finally {
    fake.restore();
  }

  assert.isDefined(thrown);
  assert.isTrue(
    thrown?.message.includes("maxControlMessageSize must be a safe integer of at least 65535"),
  );
  // 接続を始めない (WebTransport を作らない)
  assert.deepEqual(fake.createdUrls, []);
  assert.deepEqual(fake.sentChunks, []);
});

/**
 * SETUP の生成がローカル設定の誤りで失敗した場合 (ここでは KVP の値上限を超える
 * moqtImplementation)、connect() は Session を返せない。WebTransport を開いたまま
 * 残さないよう、初期化失敗時に transport を閉じることを検証する。
 */
test("connect: 初期化に失敗したら WebTransport を閉じて reject する", async () => {
  const fake = installSetupHandshakeTransport();
  let thrown: Error | undefined;
  try {
    // moqtImplementation は SETUP Option の Value になる。65535 バイト超は
    // §8.3 の KVP 上限違反であり、SETUP の生成時に送信前拒否される。
    await connect("moqt://example.com/moqt", {}, { moqtImplementation: "x".repeat(65536) });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  } finally {
    fake.restore();
  }

  assert.isDefined(thrown);
  assert.isTrue(thrown?.message.includes("exceeds maximum 65535"));
  // Session を返せないため、接続を開いたままにせず閉じている
  assert.equal(fake.closeCalls.length, 1);
  assert.equal(fake.closeCalls[0]?.closeCode, SessionErrorCode.INTERNAL_ERROR);
});

/**
 * draft-ietf-moq-transport-23 §6.2 (Session establishment) / §6.2.1 (WebTransport):
 * クライアントが WT-Available-Protocols で提示した "moqt-23" をサーバーが選択した
 * 場合は、そのまま MOQT セッションを確立する。
 */
test("connect: WebTransport が moqt-23 を選択すると接続する", async () => {
  const fake = installSetupHandshakeTransport("moqt-23");
  try {
    await connect("moqt://example.com/moqt");
  } finally {
    fake.restore();
  }

  // ALPN 不一致による close は行わない
  assert.deepEqual(fake.closeCalls, []);
  // SETUP まで進み、クライアントの制御ストリームへ書き込んでいる
  const setup = decodeSentSetup(fake.sentChunks);
  assert.strictEqual(setup.type, MessageType.SETUP);
});

/**
 * draft-ietf-moq-transport-23 §6.2 / §6.2.1:
 * WebTransport はサーバーがプロトコルを選択しなくても接続が成立し、その場合
 * transport.protocol は空文字列になる。バージョン未交渉のまま draft-23 の
 * SETUP を送らないよう、connect() は接続を閉じて reject する。
 */
test("connect: WebTransport がプロトコルを選択しない場合は reject して接続を閉じる", async () => {
  const fake = installSetupHandshakeTransport("");
  let thrown: Error | undefined;
  try {
    await connect("moqt://example.com/moqt");
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  } finally {
    fake.restore();
  }

  assert.isDefined(thrown);
  assert.strictEqual(
    thrown?.message,
    'MOQT protocol negotiation failed: the server did not select "moqt-23"',
  );
  // SETUP を送っていない (バージョン未交渉のまま制御ストリームを開かない)
  assert.deepEqual(fake.sentChunks, []);
  // 接続を開いたまま残さない
  assert.equal(fake.closeCalls.length, 1);
  assert.equal(fake.closeCalls[0]?.closeCode, SessionErrorCode.PROTOCOL_VIOLATION);
  assert.isTrue(fake.closeCalls[0]?.reason?.includes("moqt-23"));
});

/**
 * draft-ietf-moq-transport-23 §6.2 / §6.2.1:
 * 提示していないプロトコルが選択された場合も、そのバージョンで SETUP を送ると
 * 解釈が食い違うため、接続を閉じて reject する。
 */
test("connect: WebTransport が想定外のプロトコルを選択した場合は reject する", async () => {
  const fake = installSetupHandshakeTransport("moqt-22");
  let thrown: Error | undefined;
  try {
    await connect("moqt://example.com/moqt");
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  } finally {
    fake.restore();
  }

  assert.isDefined(thrown);
  assert.strictEqual(
    thrown?.message,
    'MOQT protocol negotiation failed: the server selected "moqt-22" instead of "moqt-23"',
  );
  assert.deepEqual(fake.sentChunks, []);
  assert.equal(fake.closeCalls.length, 1);
  assert.equal(fake.closeCalls[0]?.closeCode, SessionErrorCode.PROTOCOL_VIOLATION);
});

/**
 * draft-ietf-moq-transport-23 §6.3:
 * SETUP の Type を識別した後に制御ストリームが FIN した場合、connect() の後始末が
 * sessionClose の制御送信ストリーム終了待ちより先に transport.close を呼んでも、
 * 最初の終了コードを INTERNAL_ERROR にせず CLOSED_CONTROL_STREAM にする。
 */
test("connect: SETUP 受信中の制御ストリーム閉鎖は最初の終了コードを CLOSED_CONTROL_STREAM にする", async () => {
  const fake = installSetupHandshakeTransport("moqt-23", {
    serverControlChunks: [encodeVarint(MessageType.SETUP)],
    finishServerControl: true,
    holdControlSendStreamClose: true,
  });
  let thrown: Error | undefined;
  try {
    await connect("moqt://example.com/moqt");
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  } finally {
    fake.restore();
  }

  assert.isDefined(thrown);
  assert.instanceOf(thrown, SessionError);
  assert.equal((thrown as SessionError).code, SessionErrorCode.CLOSED_CONTROL_STREAM);
  // 制御送信ストリームの close は未完了のままなので、sessionClose からの
  // transport.close はまだ呼ばれておらず、connect() の後始末が最初の 1 回になる
  assert.equal(fake.closeCalls.length, 1);
  assert.equal(fake.closeCalls[0]?.closeCode, SessionErrorCode.CLOSED_CONTROL_STREAM);
});
