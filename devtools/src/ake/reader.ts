import { Store, type JsonTable } from "@shiguredo/ake";
import type {
  StoredLogRow,
  StoredSessionEvent,
  StoredSessionRow,
  StoredStatsRow,
} from "./serialization";
import { AKE_STORE_DIRECTORY, DEBUG_LOGS_TABLE, SESSIONS_TABLE, STATS_TABLE } from "./schema";
import { isSessionOpen, readSessionLiveness } from "./sessionLiveness";
import {
  hasAkeStore,
  openAkeStore,
  openExistingAkeTables,
  readAkeStoragePresence,
  type AkeStore,
  type ExistingAkeTables,
} from "./store";

/**
 * 保存したデータを読む
 *
 * 閲覧ページは記録側と同じストアを使うが、ストアが無ければ作らない。既存の
 * ストアとテーブルだけを開き、行は追記しない。操作ごとにストアを開いて閉じるため、
 * 閲覧ページを閉じても記録側のタブはそのまま動き続ける。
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
  /** 接続中の Subscriber の数 */
  readonly connectedSubscriberCount: number;
  readonly event: StoredSessionEvent;
  /** close イベントが無く、記録中のページが生きていてセッションが開いているか */
  readonly open: boolean;
  /** Publisher または Subscriber が接続中か */
  readonly active: boolean;
}

/** 選択したセッションの統計とログ */
export interface SessionData {
  readonly stats: readonly StoredStatsRow[];
  readonly logs: readonly StoredLogRow[];
}

/** 選択したセッションの、Iceberg に書き出す 3 テーブルの行 */
export interface SessionArchiveData {
  readonly stats: readonly StoredStatsRow[];
  readonly logs: readonly StoredLogRow[];
  readonly sessions: readonly StoredSessionRow[];
}

/** ストレージの利用状況 */
export interface AkeStorageSummary {
  readonly persisted: boolean;
  readonly usageBytes: number | undefined;
  readonly quotaBytes: number | undefined;
  /** Ake のストアが存在するか */
  readonly hasStore: boolean;
}

/** 古いデータを削除した結果 */
export interface AkePurgeResult {
  /** 削除した旧いセッションの数 */
  readonly removedSessions: number;
  /** 削除した行の数。ストアごと削除したときは数えない */
  readonly removedRows: number;
  /** ストアごと削除したか */
  readonly destroyedStore: boolean;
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

/** 閲覧のストア操作を順番に実行するための待ち行列 */
let storeOperationQueue: Promise<void> = Promise.resolve();

/**
 * 閲覧のストア操作を直列に実行する
 *
 * Ake は同じタブで同じカタログのストアを同時に 2 つ開けない。セッションを素早く
 * 切り替えると前の読み込みが終わる前に次の読み込みが始まり、ストアを開くところで
 * 失敗する。操作を待ち行列に並べ、ストアを開いている区間が重ならないようにする。
 * 前の操作が失敗しても次の操作は実行する。
 */
function serializeStoreOperation<Result>(operation: () => Promise<Result>): Promise<Result> {
  const result = storeOperationQueue.then(operation, operation);
  storeOperationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/**
 * セッションの行かどうか
 *
 * active と connected_subscriber_count は Live / Idle の判定に必須であり、これらを
 * 持たない旧い行は読み飛ばす。旧い行の統計とログはセッションの一覧に現れず、
 * Ake の保持期間で消える。
 */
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
    typeof row["active"] === "boolean" &&
    typeof row["connected_subscriber_count"] === "number" &&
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

/**
 * 1 つのテーブルから、指定したセッションの行だけを読む
 *
 * テーブルが無い場合は空を返す。読み取った行がそのテーブルの形に合わない場合は
 * 読み飛ばし、壊れた行を画面や書き出しに混ぜない。
 */
async function readSessionTableRows<Row>(
  store: AkeStore,
  table: JsonTable | null,
  tableName: string,
  sessionId: string,
  isRow: (row: Readonly<Record<string, unknown>>) => boolean,
): Promise<Row[]> {
  if (table === null) {
    return [];
  }
  const rows: Row[] = [];
  for await (const row of store.readStream(tableName)) {
    if (readString(row, "session_id") === sessionId && isRow(row)) {
      rows.push(row as unknown as Row);
    }
  }
  return rows;
}

/**
 * 1 つのセッションの統計とログを読む
 *
 * 画面表示と Iceberg の書き出しで同じ読み方を共有する。どちらも sequence の
 * 昇順に並べる。テーブルが無い場合は空を返す。
 */
async function readSessionStatsAndLogs(
  store: AkeStore,
  tables: ExistingAkeTables,
  sessionId: string,
): Promise<SessionData> {
  const stats = await readSessionTableRows<StoredStatsRow>(
    store,
    tables.stats,
    STATS_TABLE,
    sessionId,
    isStatsRow,
  );
  const logs = await readSessionTableRows<StoredLogRow>(
    store,
    tables.logs,
    DEBUG_LOGS_TABLE,
    sessionId,
    isLogRow,
  );
  stats.sort((left, right) => left.sequence - right.sequence);
  logs.sort((left, right) => left.sequence - right.sequence);
  return { stats, logs };
}

/**
 * 既存のストアを開き、処理が終わったら必ず閉じる
 *
 * ストアが無ければ開かずに null を返す。Store.open() はストアが無いときに
 * 新しいストアを作るため、閲覧ページはここで存在を確かめてから開く。
 */
async function withStore<Result>(
  operation: (store: AkeStore) => Promise<Result>,
): Promise<Result | null> {
  return serializeStoreOperation(async () => {
    if (!(await hasAkeStore())) {
      return null;
    }
    const store = await openAkeStore();
    try {
      return await operation(store);
    } finally {
      await store.close();
    }
  });
}

/**
 * セッションの一覧を読む
 *
 * 各セッションの最新の行を代表として、開いているかどうかを判定する。Web Locks で
 * 記録中のページが生きていると分かれば、背景タブで heartbeat が間引かれていても
 * 開いているとみなす。ロックが無いセッションは最後の heartbeat からの時間で判定する。
 */
export async function readSessions(): Promise<readonly SessionSummary[]> {
  const rows = await withStore(async (store) => {
    const tables = await openExistingAkeTables(store);
    return tables.sessions === null ? [] : store.read(SESSIONS_TABLE);
  });
  if (rows === null) {
    return [];
  }
  const liveness = await readSessionLiveness();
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
    .map((row): SessionSummary => {
      const open = isSessionOpen(row.session_id, row.event, row.recorded_at, liveness, now);
      return {
        sessionId: row.session_id,
        startedAt: row.started_at,
        lastRecordedAt: row.recorded_at,
        endedAt: row.event === "close" ? row.recorded_at : null,
        statsRows: row.stats_rows,
        logRows: row.log_rows,
        publisherStatus: row.publisher_status ?? null,
        subscriberCount: row.subscriber_count,
        connectedSubscriberCount: row.connected_subscriber_count,
        event: row.event,
        open,
        active: row.active,
      };
    })
    .sort((left, right) => right.lastRecordedAt - left.lastRecordedAt);
}

/** 1 つのセッションの統計とログを読む */
export async function readSession(sessionId: string): Promise<SessionData> {
  const result = await withStore(async (store) => {
    const tables = await openExistingAkeTables(store);
    return readSessionStatsAndLogs(store, tables, sessionId);
  });
  return result ?? { stats: [], logs: [] };
}

/**
 * 選択したセッションの、3 テーブルの行をすべて読む
 *
 * Iceberg の tar を作るときに使う。統計とログは画面に表示する行と同じ形で返し、
 * セッションの行も含める。どのテーブルも sequence の昇順に並べる。
 */
export async function readSessionArchiveData(sessionId: string): Promise<SessionArchiveData> {
  const result = await withStore(async (store) => {
    const tables = await openExistingAkeTables(store);
    const { stats, logs } = await readSessionStatsAndLogs(store, tables, sessionId);
    const sessions = await readSessionTableRows<StoredSessionRow>(
      store,
      tables.sessions,
      SESSIONS_TABLE,
      sessionId,
      isSessionRow,
    );
    sessions.sort((left, right) => left.sequence - right.sequence);
    return { stats, logs, sessions };
  });
  return result ?? { stats: [], logs: [], sessions: [] };
}

/** 1 つのセッションを削除する */
export async function deleteSession(sessionId: string): Promise<void> {
  await withStore(async (store) => {
    const tables = await openExistingAkeTables(store);
    const matches = (row: Readonly<Record<string, unknown>>): boolean =>
      row["session_id"] === sessionId;
    let deletedRows = 0;
    if (tables.stats !== null) {
      deletedRows += await store.deleteWhere(STATS_TABLE, matches);
    }
    if (tables.logs !== null) {
      deletedRows += await store.deleteWhere(DEBUG_LOGS_TABLE, matches);
    }
    if (tables.sessions !== null) {
      deletedRows += await store.deleteWhere(SESSIONS_TABLE, matches);
    }
    if (deletedRows > 0) {
      await store.commit();
    }
  });
}

/** 保存したデータをすべて削除する。ストアが無ければ何もしない */
export async function deleteAllAkeData(): Promise<void> {
  await serializeStoreOperation(async () => {
    const presence = await readAkeStoragePresence();
    // 片方だけが残っている場合も、削除は両方を片付ける。どちらも無ければ何もしない
    if (!presence.directory && !presence.database) {
      return;
    }
    await Store.destroy(AKE_STORE_DIRECTORY);
  });
}

/** 古いデータを削除できなかったときの結果 */
const EMPTY_PURGE_RESULT: AkePurgeResult = {
  removedSessions: 0,
  removedRows: 0,
  destroyedStore: false,
};

/**
 * Session History に表示できない古いデータを削除する
 *
 * 旧い形式のセッションの行と、そのセッションに紐づく統計・ログを削除する。表示できる
 * セッションは残す。有効なセッションが 1 つも無く、記録中のページも無いときは、容量を
 * 空けるためにストアごと削除する。記録中のページがあるかは Web Lock で確かめ、
 * 生きているページがあればストアは残して行だけを削除する。
 */
export async function purgeOldAkeData(): Promise<AkePurgeResult> {
  return serializeStoreOperation(async () => {
    if (!(await hasAkeStore())) {
      return EMPTY_PURGE_RESULT;
    }
    const store = await openAkeStore();
    let closed = false;
    try {
      const tables = await openExistingAkeTables(store);
      const rows = tables.sessions === null ? [] : await store.read(SESSIONS_TABLE);
      const validSessionIds = new Set<string>();
      const sessionIds = new Set<string>();
      for (const row of rows) {
        const sessionId = readString(row, "session_id");
        if (sessionId === undefined) {
          continue;
        }
        sessionIds.add(sessionId);
        if (isSessionRow(row)) {
          validSessionIds.add(sessionId);
        }
      }
      const invalidSessionIds = new Set<string>();
      for (const sessionId of sessionIds) {
        if (!validSessionIds.has(sessionId)) {
          invalidSessionIds.add(sessionId);
        }
      }

      if (validSessionIds.size === 0 && invalidSessionIds.size > 0) {
        const liveness = await readSessionLiveness();
        // 記録中のページが生きていれば、まだ確定していないセッションを消さないよう
        // ストアは残す。Web Locks が使えない環境でも、ストアは残して行だけを削除する
        if (liveness.lockSupported && liveness.liveSessionIds.size === 0) {
          await store.close();
          closed = true;
          await Store.destroy(AKE_STORE_DIRECTORY);
          return {
            removedSessions: invalidSessionIds.size,
            removedRows: 0,
            destroyedStore: true,
          };
        }
      }

      const matchesOldSession = (row: Readonly<Record<string, unknown>>): boolean => {
        const sessionId = row["session_id"];
        return typeof sessionId === "string" && invalidSessionIds.has(sessionId);
      };
      const statsRows =
        tables.stats === null ? 0 : await store.deleteWhere(STATS_TABLE, matchesOldSession);
      const logRows =
        tables.logs === null ? 0 : await store.deleteWhere(DEBUG_LOGS_TABLE, matchesOldSession);
      const sessionRows =
        tables.sessions === null ? 0 : await store.deleteWhere(SESSIONS_TABLE, matchesOldSession);
      const removedRows = statsRows + logRows + sessionRows;
      if (removedRows > 0) {
        await store.commit();
        try {
          // 削除ベクターだけでは容量が空かないことがあるため、まとめ直しも試す
          await store.compact();
        } catch (error) {
          console.warn("failed to compact after purge", error);
        }
      }
      return {
        removedSessions: invalidSessionIds.size,
        removedRows,
        destroyedStore: false,
      };
    } finally {
      if (!closed) {
        await store.close();
      }
    }
  });
}

/** ストレージの利用状況を読む */
export async function readStorageSummary(): Promise<AkeStorageSummary> {
  const [status, presence] = await Promise.all([Store.storageStatus(), readAkeStoragePresence()]);
  return {
    persisted: status.persisted,
    usageBytes: status.usageBytes,
    quotaBytes: status.quotaBytes,
    hasStore: presence.directory && presence.database,
  };
}
