import type { ConnectionSettingsSnapshot } from "../signals/connectionSettingsSnapshot";
import type { LogEntry, LogLevel } from "../signals/debugLog";
import type { PublisherStats, SubscriberStats } from "../signals/statsSnapshot";
import { maskC4mValue } from "../utils/c4m";
import { formatMessageData } from "../utils/logFormatters";
import { AKE_APP_NAME } from "./schema";

/**
 * Ake に渡す行を作る純粋関数
 *
 * Ake は JSON テキストをワーカーで解釈するため、ここで JSON にできない値
 * (bigint、Uint8Array、循環参照) を残さない。また、デバッグログには認可トークンが
 * 含まれうるため、保存する前に C4M トークンを伏せる。
 */

/** 統計スナップショットの 1 行 */
export interface StoredStatsRow {
  readonly recorded_at: number;
  readonly session_id: string;
  readonly sequence: number;
  readonly app: string;
  readonly publisher_status?: string;
  readonly subscriber_count: number;
  readonly warning_count: number;
  readonly connection: ConnectionSettingsSnapshot;
  readonly publisher: PublisherStats | null;
  readonly subscribers: readonly SubscriberStats[];
}

/** デバッグログの 1 行 */
export interface StoredLogRow {
  readonly recorded_at: number;
  readonly session_id: string;
  readonly sequence: number;
  readonly app: string;
  readonly level: LogLevel;
  readonly source?: string;
  readonly message: string;
  readonly data?: unknown;
  readonly data_text?: string;
  readonly payload_base64?: string;
  readonly payload_size?: number;
}

/** セッションの状態遷移 */
export type StoredSessionEvent = "start" | "heartbeat" | "close";

/** セッションの 1 行 */
export interface StoredSessionRow {
  readonly recorded_at: number;
  readonly session_id: string;
  readonly sequence: number;
  readonly app: string;
  readonly event: StoredSessionEvent;
  readonly stats_rows: number;
  readonly log_rows: number;
  readonly publisher_status?: string;
  readonly subscriber_count: number;
  /**
   * 記録時に Publisher または Subscriber が接続中だったか
   *
   * SESSIONS_SCHEMA の型付きカラムには含めず payload にだけ入れる。既存のストアの
   * テーブル定義を変えずに Live / Idle を判定するため
   */
  readonly active: boolean;
  /** 記録時に接続していた Subscriber の数 */
  readonly connected_subscriber_count: number;
  readonly started_at: number;
}

/** バイト列を Base64 にする */
export function bytesToBase64(bytes: Uint8Array): string {
  // 4096 バイト程度の payload が主だが、data に大きな型付き配列が来ても
  // apply の引数上限に当たらないよう分割して変換する
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize);
    for (const byte of chunk) {
      binary += String.fromCharCode(byte);
    }
  }
  return btoa(binary);
}

/**
 * JSON に保存できる形へ変換し、文字列の中の C4M トークンを伏せる
 *
 * 循環参照は `"[Circular]"` に置き換える。オブジェクトの getter が例外を投げる
 * ような値は呼び出し側で捕捉し、`data_text` に退避する。
 */
export function maskStorageValue(value: unknown, seen = new Set<object>()): unknown {
  if (typeof value === "string") {
    return maskC4mValue(value);
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value === undefined) {
    return null;
  }
  if (typeof value === "function" || typeof value === "symbol") {
    return String(value);
  }
  if (value instanceof Uint8Array) {
    return { type: "Uint8Array", base64: bytesToBase64(value) };
  }
  if (ArrayBuffer.isView(value)) {
    return {
      type: value.constructor.name,
      base64: bytesToBase64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)),
    };
  }
  if (value instanceof ArrayBuffer) {
    return { type: "ArrayBuffer", base64: bytesToBase64(new Uint8Array(value)) };
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: maskC4mValue(value.message),
      ...(value.stack === undefined ? {} : { stack: maskC4mValue(value.stack) }),
    };
  }
  if (value instanceof Map) {
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);
    const entries: Record<string, unknown> = {};
    for (const [key, child] of value) {
      entries[maskC4mValue(String(key))] = maskStorageValue(child, seen);
    }
    seen.delete(value);
    return entries;
  }
  if (value instanceof Set) {
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);
    const items = [...value].map((item) => maskStorageValue(item, seen));
    seen.delete(value);
    return items;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);
    const items = value.map((item) => maskStorageValue(item, seen));
    seen.delete(value);
    return items;
  }
  if (typeof value === "object") {
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (child === undefined) {
        continue;
      }
      result[maskC4mValue(key)] = maskStorageValue(child, seen);
    }
    seen.delete(value);
    return result;
  }
  return "[Unsupported value]";
}

/**
 * ログの data を保存できる形にする
 *
 * JSON 化に失敗した場合でもログ自体は落とさず、表示用の文字列を data_text に残す。
 */
function buildStoredData(data: unknown): { data?: unknown; data_text?: string } {
  if (data === undefined) {
    return {};
  }
  try {
    const masked = maskStorageValue(data);
    if (JSON.stringify(masked) !== undefined) {
      return { data: masked };
    }
  } catch {
    // 下の data_text へ退避する
  }
  try {
    return { data_text: maskC4mValue(formatMessageData(data)) };
  } catch {
    return { data_text: "(unserializable)" };
  }
}

/** デバッグログの 1 行を作る */
export function buildLogRow(entry: LogEntry, sessionId: string, sequence: number): StoredLogRow {
  const storedData = buildStoredData(entry.data);
  return {
    recorded_at: entry.timestamp,
    session_id: sessionId,
    sequence,
    app: AKE_APP_NAME,
    level: entry.level,
    ...(entry.source === null ? {} : { source: maskC4mValue(entry.source) }),
    message: maskC4mValue(entry.message),
    ...storedData,
    ...(entry.payload === undefined
      ? {}
      : {
          payload_base64: bytesToBase64(entry.payload),
          payload_size: entry.payload.length,
        }),
  };
}

/** 統計スナップショットの 1 行を作る */
export function buildStatsRow(input: {
  readonly recordedAt: number;
  readonly sessionId: string;
  readonly sequence: number;
  readonly connection: ConnectionSettingsSnapshot;
  readonly publisher: PublisherStats | null;
  readonly subscribers: readonly SubscriberStats[];
}): StoredStatsRow {
  const warningCount =
    (input.publisher?.warnings.length ?? 0) +
    input.subscribers.reduce((count, subscriber) => count + subscriber.warnings.length, 0);
  return {
    recorded_at: input.recordedAt,
    session_id: input.sessionId,
    sequence: input.sequence,
    app: AKE_APP_NAME,
    ...(input.publisher === null ? {} : { publisher_status: input.publisher.status }),
    subscriber_count: input.subscribers.length,
    warning_count: warningCount,
    connection: input.connection,
    publisher: input.publisher,
    subscribers: input.subscribers,
  };
}

/** セッションの 1 行を作る */
export function buildSessionRow(input: {
  readonly recordedAt: number;
  readonly sessionId: string;
  readonly sequence: number;
  readonly startedAt: number;
  readonly event: StoredSessionEvent;
  readonly statsRows: number;
  readonly logRows: number;
  readonly publisherStatus: string | null;
  readonly subscriberCount: number;
  readonly active: boolean;
  readonly connectedSubscriberCount: number;
}): StoredSessionRow {
  return {
    recorded_at: input.recordedAt,
    session_id: input.sessionId,
    sequence: input.sequence,
    app: AKE_APP_NAME,
    event: input.event,
    stats_rows: input.statsRows,
    log_rows: input.logRows,
    ...(input.publisherStatus === null ? {} : { publisher_status: input.publisherStatus }),
    subscriber_count: input.subscriberCount,
    active: input.active,
    connected_subscriber_count: input.connectedSubscriberCount,
    started_at: input.startedAt,
  };
}
