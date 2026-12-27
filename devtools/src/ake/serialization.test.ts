import { test, assert, beforeEach } from "vite-plus/test";
import { buildConnectionSettingsSnapshot } from "../signals/connectionSettingsSnapshot";
import { __resetLogStateForTest, addLog, getLogBuffer } from "../signals/debugLog";
import { buildPublisherStats, buildSubscriberStats } from "../signals/statsSnapshot";
import { createSubscriberInstance } from "../signals/subscriber";
import {
  buildLogRow,
  buildSessionRow,
  buildStatsRow,
  bytesToBase64,
  maskStorageValue,
} from "./serialization";

beforeEach(() => {
  __resetLogStateForTest();
});

test("bytesToBase64: バイト列を Base64 にする", () => {
  assert.equal(bytesToBase64(new Uint8Array([1, 2, 3])), "AQID");
  assert.equal(bytesToBase64(new Uint8Array()), "");
});

test("maskStorageValue: bigint と Uint8Array を JSON にできる形へ変換する", () => {
  const value = maskStorageValue({
    count: 123n,
    bytes: new Uint8Array([1, 2, 3]),
  });
  assert.deepEqual(value, {
    count: "123",
    bytes: { type: "Uint8Array", base64: "AQID" },
  });
});

test("maskStorageValue: 循環参照を目印に置き換えて処理を止めない", () => {
  const circular: Record<string, unknown> = { name: "root" };
  circular["self"] = circular;

  const value = maskStorageValue(circular);

  assert.deepEqual(value, { name: "root", self: "[Circular]" });
});

test("maskStorageValue: オブジェクトの文字列に含まれる C4M トークンを伏せる", () => {
  // ログの data には接続先の URI などが入りうる。Copy for LLM と同じく、
  // 保存する JSON の文字列からも cat の値を消す
  const value = maskStorageValue({
    url: "moqt://example.com/moqt#msf:room--catalog&cat=secret-token",
    nested: ["cat=another-token"],
  });

  assert.deepEqual(value, {
    url: "moqt://example.com/moqt#msf:room--catalog&cat=<redacted>",
    nested: ["cat=<redacted>"],
  });
});

test("buildLogRow: 保存するログの本文と data の C4M トークンを伏せ、payload を Base64 にする", () => {
  addLog(
    "warn",
    "[publisher] failed cat=secret-token",
    { detail: "cat=secret-token", count: 123n },
    new Uint8Array([1, 2, 3]),
  );
  const entry = getLogBuffer()[0];
  assert.isDefined(entry);

  const row = buildLogRow(entry, "session-1", 7);

  assert.equal(row.session_id, "session-1");
  assert.equal(row.sequence, 7);
  assert.equal(row.level, "warn");
  assert.equal(row.source, "publisher");
  assert.equal(row.message, "[publisher] failed cat=<redacted>");
  assert.deepEqual(row.data, { detail: "cat=<redacted>", count: "123" });
  assert.equal(row.payload_base64, "AQID");
  assert.equal(row.payload_size, 3);
});

test("buildLogRow: JSON にできない data は data_text に退避する", () => {
  // getter が例外を投げる値は maskStorageValue が途中で失敗する。
  // その場合でもログ自体は保存し、表示用の文字列を残す
  const data = {
    get broken(): unknown {
      throw new Error("getter failed");
    },
  };
  addLog("info", "unserializable", data);
  const entry = getLogBuffer()[0];
  assert.isDefined(entry);

  const row = buildLogRow(entry, "session-1", 8);

  assert.isUndefined(row.data);
  assert.equal(row.data_text, "(unserializable)");
});

test("buildStatsRow: Subscriber 数と警告数を数え、Publisher の状態を型付きカラムに写す", () => {
  const publisher = buildPublisherStats();
  publisher.status = "connected";
  publisher.warnings = [
    {
      id: "audioContextNotRunning",
      decision: "check audio playout",
      message: "audio playout is behind",
      values: ["delay=100ms"],
    },
  ];
  const subscriber = buildSubscriberStats(createSubscriberInstance("subscriber-1"));
  subscriber.warnings = [
    {
      id: "audioSampleRateMismatch",
      decision: "check video playout",
      message: "video playout is behind",
      values: ["delay=200ms"],
    },
  ];

  const row = buildStatsRow({
    recordedAt: 123456,
    sessionId: "session-1",
    sequence: 3,
    connection: buildConnectionSettingsSnapshot(),
    publisher,
    subscribers: [subscriber],
  });

  assert.equal(row.recorded_at, 123456);
  assert.equal(row.session_id, "session-1");
  assert.equal(row.sequence, 3);
  assert.equal(row.publisher_status, "connected");
  assert.equal(row.subscriber_count, 1);
  assert.equal(row.warning_count, 2);
  assert.equal(row.publisher, publisher);
  assert.deepEqual(row.subscribers, [subscriber]);
});

test("buildStatsRow: Publisher が無いときは publisher_status を省く", () => {
  const row = buildStatsRow({
    recordedAt: 1,
    sessionId: "session-1",
    sequence: 0,
    connection: buildConnectionSettingsSnapshot(),
    publisher: null,
    subscribers: [],
  });

  assert.isFalse("publisher_status" in row);
  assert.equal(row.subscriber_count, 0);
  assert.equal(row.warning_count, 0);
});

test("buildSessionRow: 開始時刻・累積の行数・接続状態を保存する", () => {
  const row = buildSessionRow({
    recordedAt: 2000,
    sessionId: "session-1",
    sequence: 4,
    startedAt: 1000,
    event: "heartbeat",
    statsRows: 10,
    logRows: 20,
    publisherStatus: "connected",
    subscriberCount: 2,
    active: true,
    connectedSubscriberCount: 1,
  });

  assert.deepEqual(row, {
    recorded_at: 2000,
    session_id: "session-1",
    sequence: 4,
    app: "moqt-devtools",
    event: "heartbeat",
    stats_rows: 10,
    log_rows: 20,
    publisher_status: "connected",
    subscriber_count: 2,
    active: true,
    connected_subscriber_count: 1,
    started_at: 1000,
  });
});
