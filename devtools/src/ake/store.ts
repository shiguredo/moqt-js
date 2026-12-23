import { Store, type JsonTable } from "@shiguredo/ake";
import {
  AKE_STORE_DIRECTORY,
  DEBUG_LOGS_SCHEMA,
  DEBUG_LOGS_TABLE,
  SESSIONS_SCHEMA,
  SESSIONS_TABLE,
  STATS_SCHEMA,
  STATS_TABLE,
} from "./schema";

/** 開いた Ake のストア */
export type AkeStore = Awaited<ReturnType<typeof Store.open>>;

/** 記録と閲覧で使う 3 つの JSON テーブル */
export interface AkeTables {
  readonly stats: JsonTable;
  readonly logs: JsonTable;
  readonly sessions: JsonTable;
}

/** Ake のストアを開く */
export function openAkeStore(): Promise<AkeStore> {
  return Store.open({ directory: AKE_STORE_DIRECTORY });
}

/**
 * 3 つのテーブルを開く
 *
 * 記録側と閲覧側で同じスキーマを使う。閲覧側も openJsonTable を呼び、
 * カタログに登録済みの定義と同じであることを確かめてから読む。
 */
export async function openAkeTables(store: AkeStore): Promise<AkeTables> {
  const [stats, logs, sessions] = await Promise.all([
    store.openJsonTable(STATS_TABLE, STATS_SCHEMA),
    store.openJsonTable(DEBUG_LOGS_TABLE, DEBUG_LOGS_SCHEMA),
    store.openJsonTable(SESSIONS_TABLE, SESSIONS_SCHEMA),
  ]);
  return { stats, logs, sessions };
}
