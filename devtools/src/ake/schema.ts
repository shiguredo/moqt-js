import type { JsonSchema } from "@shiguredo/ake";

/**
 * Ake の保存先とテーブル定義
 *
 * 記録側 (MOQT DevTools) と閲覧側 (session-history) が同じ定義を使う。
 * 定義が食い違うと、同じストアを開いたときに Ake がスキーマ不一致で拒否する。
 */

/** OPFS に作るストアのディレクトリ名 */
export const AKE_STORE_DIRECTORY = "moqt-devtools";

/**
 * Ake がストアのディレクトリ名から作る Iceberg のカタログ名
 *
 * Ake の既定のカタログ名は `ake-${directory}` である。閲覧ページがストアの存在を
 * 確かめるときに IndexedDB のデータベース名として使う。Ake の既定が変わったら
 * ここも合わせる。
 */
export const AKE_CATALOG_NAME = `ake-${AKE_STORE_DIRECTORY}`;

/** すべての行に入れるアプリの識別子 */
export const AKE_APP_NAME = "moqt-devtools";

/** 1 秒ごとの統計スナップショット */
export const STATS_TABLE = "moqt_stats";

/** デバッグログ */
export const DEBUG_LOGS_TABLE = "moqt_debug_logs";

/** セッションの開始 (再開を含む)・heartbeat・終了 */
export const SESSIONS_TABLE = "moqt_sessions";

/** 統計スナップショットの JSON テーブル定義 */
export const STATS_SCHEMA: JsonSchema = {
  columns: {
    recorded_at: { key: "recorded_at", type: "timestampUnixMilliseconds" },
    session_id: { key: "session_id", type: "string" },
    sequence: { key: "sequence", type: "int64" },
    app: { key: "app", type: "string" },
    publisher_status: { key: "publisher_status", type: "string?" },
    subscriber_count: { key: "subscriber_count", type: "int64" },
    warning_count: { key: "warning_count", type: "int64" },
  },
  payload: "payload",
};

/** デバッグログの JSON テーブル定義 */
export const DEBUG_LOGS_SCHEMA: JsonSchema = {
  columns: {
    recorded_at: { key: "recorded_at", type: "timestampUnixMilliseconds" },
    session_id: { key: "session_id", type: "string" },
    sequence: { key: "sequence", type: "int64" },
    app: { key: "app", type: "string" },
    level: { key: "level", type: "string" },
    source: { key: "source", type: "string?" },
    message: { key: "message", type: "string" },
  },
  payload: "payload",
};

/** セッションの JSON テーブル定義 */
export const SESSIONS_SCHEMA: JsonSchema = {
  columns: {
    recorded_at: { key: "recorded_at", type: "timestampUnixMilliseconds" },
    session_id: { key: "session_id", type: "string" },
    sequence: { key: "sequence", type: "int64" },
    app: { key: "app", type: "string" },
    event: { key: "event", type: "string" },
    stats_rows: { key: "stats_rows", type: "int64" },
    log_rows: { key: "log_rows", type: "int64" },
    publisher_status: { key: "publisher_status", type: "string?" },
    subscriber_count: { key: "subscriber_count", type: "int64" },
  },
  payload: "payload",
};
