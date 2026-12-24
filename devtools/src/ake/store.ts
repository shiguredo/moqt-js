import { Store, type JsonTable } from "@shiguredo/ake";
import {
  AKE_CATALOG_NAME,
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

/** 既存のストアにあるテーブルだけを開いた結果 */
export interface ExistingAkeTables {
  readonly stats: JsonTable | null;
  readonly logs: JsonTable | null;
  readonly sessions: JsonTable | null;
}

/** Ake のストアを構成する保存先の存在 */
export interface AkeStoragePresence {
  readonly directory: boolean;
  readonly database: boolean;
}

/** Ake のストアを開く (無ければ作る) */
export function openAkeStore(): Promise<AkeStore> {
  return Store.open({ directory: AKE_STORE_DIRECTORY });
}

/**
 * Ake のストアを構成する OPFS のディレクトリと IndexedDB のカタログの存在を読む
 *
 * 閲覧ページは、保存したデータが無いときに Ake のストアを作らない。Store.open() は
 * ストアが無くても OPFS のディレクトリと IndexedDB のカタログを作るため、開く前に
 * この関数で存在を確かめる。確認は読み取りだけで、どちらも作らない。API が無い
 * 環境や確認に失敗した場合は、どちらも無いものとして扱う。
 */
export async function readAkeStoragePresence(): Promise<AkeStoragePresence> {
  if (typeof navigator === "undefined" || navigator.storage?.getDirectory === undefined) {
    return { directory: false, database: false };
  }
  if (typeof indexedDB === "undefined" || typeof indexedDB.databases !== "function") {
    return { directory: false, database: false };
  }
  try {
    const origin = await navigator.storage.getDirectory();
    let directory = false;
    try {
      await origin.getDirectoryHandle(AKE_STORE_DIRECTORY);
      directory = true;
    } catch {
      directory = false;
    }
    const databases = await indexedDB.databases();
    return {
      directory,
      database: databases.some((database) => database.name === AKE_CATALOG_NAME),
    };
  } catch {
    return { directory: false, database: false };
  }
}

/**
 * Ake のストアがこのブラウザに存在するかを確かめる
 *
 * OPFS のディレクトリと Iceberg のカタログの両方があるときだけ true にする。
 * 片方だけが残っている状態では、開くと新しいカタログやディレクトリを作るため、
 * 既存のストアとして扱わない。
 */
export async function hasAkeStore(): Promise<boolean> {
  const presence = await readAkeStoragePresence();
  return presence.directory && presence.database;
}

/**
 * 3 つのテーブルを開く (無ければ作る)
 *
 * 記録側だけで使う。閲覧側は openExistingAkeTables() で既存のテーブルだけを開き、
 * ストアやテーブルを作らない。記録側と閲覧側で同じスキーマを使い、閲覧側も
 * openJsonTable を呼んで、カタログに登録済みの定義と同じであることを確かめてから読む。
 */
export async function openAkeTables(store: AkeStore): Promise<AkeTables> {
  const [stats, logs, sessions] = await Promise.all([
    store.openJsonTable(STATS_TABLE, STATS_SCHEMA),
    store.openJsonTable(DEBUG_LOGS_TABLE, DEBUG_LOGS_SCHEMA),
    store.openJsonTable(SESSIONS_TABLE, SESSIONS_SCHEMA),
  ]);
  return { stats, logs, sessions };
}

/**
 * 既存のストアにあるテーブルだけを開く
 *
 * openJsonTable() はテーブルが無ければ作るため、閲覧ページではカタログに登録済みの
 * 名前だけを開く。テーブルが無い場合は null を返し、閲覧側は空として扱う。
 * 開いたテーブルのスキーマはカタログの定義と照合される。
 */
export async function openExistingAkeTables(store: AkeStore): Promise<ExistingAkeTables> {
  const names = new Set(await store.tables());
  const [stats, logs, sessions] = await Promise.all([
    names.has(STATS_TABLE) ? store.openJsonTable(STATS_TABLE, STATS_SCHEMA) : null,
    names.has(DEBUG_LOGS_TABLE) ? store.openJsonTable(DEBUG_LOGS_TABLE, DEBUG_LOGS_SCHEMA) : null,
    names.has(SESSIONS_TABLE) ? store.openJsonTable(SESSIONS_TABLE, SESSIONS_SCHEMA) : null,
  ]);
  return { stats, logs, sessions };
}
