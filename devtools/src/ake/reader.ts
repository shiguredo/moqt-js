import { Store } from "@shiguredo/ake";
import type {
  StoredLogRow,
  StoredSessionEvent,
  StoredSessionRow,
  StoredStatsRow,
} from "./serialization";
import { AKE_STORE_DIRECTORY, DEBUG_LOGS_TABLE, SESSIONS_TABLE, STATS_TABLE } from "./schema";
import { openAkeStore, openAkeTables, type AkeStore, type AkeTables } from "./store";

/**
 * 保存したデータを読む
 *
 * 閲覧ページは記録側と同じストアを開くが、行は追記しない。操作ごとにストアを
 * 開いて閉じるため、閲覧ページを閉じても記録側のタブはそのまま動き続ける。
 */

/** セッション一覧に出す概要 */
export interface SessionSummary {
  readonly sessionId: string;
  readonly startedAt: number;
  readonly lastRecordedAt: number;
  readonly endedAt: number | null;
  readonly statsRows: number;
  readonly logRows: number;
  readonly publisherStatus: string | null;
  readonly subscriberCount: number;
  readonly event: StoredSessionEvent;
  readonly live: boolean;
}

/** 選択したセッションの統計とログ */
export interface SessionData {
  readonly stats: readonly StoredStatsRow[];
  readonly logs: readonly StoredLogRow[];
}

/** ストレージの利用状況 */
export interface AkeStorageSummary {
  readonly persisted: boolean;
  readonly usageBytes: number | undefined;
  readonly quotaBytes: number | undefined;
}

/** レコードから文字列を読む */
function readString(row: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = row[key];
  return typeof value === "string" ? value : undefined;
}

/** レコードから数値を読む */
function readNumber(row: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const value = row[key];
  return typeof value === "number" ? value : undefined;
}

/** セッションの行かどうか */
function isSessionRow(row: Readonly<Record<string, unknown>>): boolean {
  const event = readString(row, "event");
  return (
    readNumber(row, "recorded_at") !== undefined &&
    readString(row, "session_id") !== undefined &&
    readNumber(row, "sequence") !== undefined &&
    readString(row, "app") !== undefined &&
    (event === "start" || event === "heartbeat" || event === "close") &&
    readNumber(row, "stats_rows") !== undefined &&
    readNumber(row, "log_rows") !== undefined &&
    readNumber(row, "subscriber_count") !== undefined &&
    readNumber(row, "started_at") !== undefined
  );
}

/** 統計の行かどうか */
function isStatsRow(row: Readonly<Record<string, unknown>>): boolean {
  return (
    readNumber(row, "recorded_at") !== undefined &&
    readString(row, "session_id") !== undefined &&
    readNumber(row, "sequence") !== undefined &&
    readString(row, "app") !== undefined &&
    readNumber(row, "subscriber_count") !== undefined &&
    readNumber(row, "warning_count") !== undefined &&
    (row["publisher"] === null || typeof row["publisher"] === "object") &&
    Array.isArray(row["subscribers"]) &&
    typeof row["connection"] === "object" &&
    row["connection"] !== null
  );
}

/** デバッグログの行かどうか */
function isLogRow(row: Readonly<Record<string, unknown>>): boolean {
  return (
    readNumber(row, "recorded_at") !== undefined &&
    readString(row, "session_id") !== undefined &&
    readNumber(row, "sequence") !== undefined &&
    readString(row, "app") !== undefined &&
    readString(row, "level") !== undefined &&
    readString(row, "message") !== undefined
  );
}

/** ストアを開き、処理が終わったら必ず閉じる */
async function withStore<Result>(
  operation: (store: AkeStore, tables: AkeTables) => Promise<Result>,
): Promise<Result> {
  const store = await openAkeStore();
  try {
    const tables = await openAkeTables(store);
    return await operation(store, tables);
  } finally {
    await store.close();
  }
}

/** セッションの一覧を読む。最新の heartbeat の行をセッションの代表とする */
export async function readSessions(): Promise<readonly SessionSummary[]> {
  const rows = await withStore((store) => store.read(SESSIONS_TABLE));
  const latestBySession = new Map<string, StoredSessionRow>();
  for (const row of rows) {
    if (!isSessionRow(row)) {
      continue;
    }
    const sessionRow = row as unknown as StoredSessionRow;
    const previous = latestBySession.get(sessionRow.session_id);
    if (previous === undefined || sessionRow.sequence >= previous.sequence) {
      latestBySession.set(sessionRow.session_id, sessionRow);
    }
  }
  const now = Date.now();
  return [...latestBySession.values()]
    .map((row): SessionSummary => ({
      sessionId: row.session_id,
      startedAt: row.started_at,
      lastRecordedAt: row.recorded_at,
      endedAt: row.event === "close" ? row.recorded_at : null,
      statsRows: row.stats_rows,
      logRows: row.log_rows,
      publisherStatus: row.publisher_status ?? null,
      subscriberCount: row.subscriber_count,
      event: row.event,
      live: row.event !== "close" && now - row.recorded_at < 15_000,
    }))
    .sort((left, right) => right.lastRecordedAt - left.lastRecordedAt);
}

/** 1 つのセッションの統計とログを読む */
export async function readSession(sessionId: string): Promise<SessionData> {
  const stats: StoredStatsRow[] = [];
  const logs: StoredLogRow[] = [];
  await withStore(async (store) => {
    for await (const row of store.readStream(STATS_TABLE)) {
      if (row["session_id"] === sessionId && isStatsRow(row)) {
        stats.push(row as unknown as StoredStatsRow);
      }
    }
    for await (const row of store.readStream(DEBUG_LOGS_TABLE)) {
      if (row["session_id"] === sessionId && isLogRow(row)) {
        logs.push(row as unknown as StoredLogRow);
      }
    }
  });
  stats.sort((left, right) => left.sequence - right.sequence);
  logs.sort((left, right) => left.sequence - right.sequence);
  return { stats, logs };
}

/** 1 つのセッションを削除する */
export async function deleteSession(sessionId: string): Promise<void> {
  await withStore(async (store) => {
    const matches = (row: Readonly<Record<string, unknown>>): boolean =>
      row["session_id"] === sessionId;
    await store.deleteWhere(STATS_TABLE, matches);
    await store.deleteWhere(DEBUG_LOGS_TABLE, matches);
    await store.deleteWhere(SESSIONS_TABLE, matches);
    await store.commit();
  });
}

/** 保存したデータをすべて削除する */
export async function deleteAllAkeData(): Promise<void> {
  await Store.destroy(AKE_STORE_DIRECTORY);
}

/** ストレージの利用状況を読む */
export async function readStorageSummary(): Promise<AkeStorageSummary> {
  const status = await Store.storageStatus();
  return {
    persisted: status.persisted,
    usageBytes: status.usageBytes,
    quotaBytes: status.quotaBytes,
  };
}
