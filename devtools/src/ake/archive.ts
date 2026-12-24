import { Store, type CatalogSnapshot, type JsonSchema, type JsonTable } from "@shiguredo/ake";
import { buildIcebergJsonTable, type IcebergTableData } from "@shiguredo/ake/api";
import { zipSync } from "fflate";
import { rewriteAvroManifestPaths } from "./avro";
import { readSessionArchiveData, type SessionArchiveData } from "./reader";
import {
  AKE_STORE_DIRECTORY,
  DEBUG_LOGS_SCHEMA,
  DEBUG_LOGS_TABLE,
  SESSIONS_SCHEMA,
  SESSIONS_TABLE,
  STATS_SCHEMA,
  STATS_TABLE,
} from "./schema";
import { openAkeTables, type AkeStore, type AkeTables } from "./store";

/**
 * 選択したセッションの Iceberg テーブルを無圧縮 ZIP にまとめる
 *
 * 保存側のストアとは別の一時ストアへ、選択したセッションの行だけを書き直す。
 * Ake の Iceberg の組み立て API で metadata.json と manifest を作り、ZIP の
 * ルートに `tables/<テーブル名>/metadata/` と `tables/<テーブル名>/data/` の形で
 * 入れる。展開するとそのまま Iceberg のテーブルとして読める。行が 1 行も無い
 * テーブルは含めない。
 *
 * 根拠: Apache Iceberg Table Spec の "Table Metadata" と "Manifests"。metadata には
 * 保存側のストアと同じ `opfs://moqt-devtools` を場所として書くため、展開先へ移動した
 * テーブルとして読み手で解決する (DuckDB では `allow_moved_paths = true`)。
 */

/** 書き出した metadata に書くストアの場所 */
const ARCHIVE_STORE_PATH = `opfs://${AKE_STORE_DIRECTORY}`;

/**
 * 書き出しを組み立てる間だけ使うストアの場所
 *
 * Ake はデータファイルを p/ に置く。ZIP では data/ に移すため manifest のパスを
 * 書き換えるとファイルの長さが変わる。manifest list の manifest_length と食い違わない
 * よう、組み立て時だけストアの場所を 3 バイト長くし、p/ (3 バイト) を data/ (6 バイト) に
 * 置き換えても長さが変わらないようにする。
 */
const ARCHIVE_BUILD_STORE_PATH = `${ARCHIVE_STORE_PATH}/v1`;

/** ZIP のルートに置くテーブルのディレクトリ */
const TABLE_DIRECTORY_PREFIX = "tables/";

/** 書き出し用の一時ストアのディレクトリ名に付ける接頭辞 */
const TEMPORARY_STORE_PREFIX = "moqt-devtools-export-";

/** 1 つのテーブルを書き出すための定義 */
interface ArchiveTableDefinition {
  readonly name: string;
  readonly jsonSchema: JsonSchema;
  readonly rows: (data: SessionArchiveData) => readonly unknown[];
  readonly table: (tables: AkeTables) => JsonTable;
}

/** 書き出す 3 テーブル。ZIP にもこの順で入れる */
const ARCHIVE_TABLES: readonly ArchiveTableDefinition[] = [
  {
    name: STATS_TABLE,
    jsonSchema: STATS_SCHEMA,
    rows: (data) => data.stats,
    table: (tables) => tables.stats,
  },
  {
    name: DEBUG_LOGS_TABLE,
    jsonSchema: DEBUG_LOGS_SCHEMA,
    rows: (data) => data.logs,
    table: (tables) => tables.logs,
  },
  {
    name: SESSIONS_TABLE,
    jsonSchema: SESSIONS_SCHEMA,
    rows: (data) => data.sessions,
    table: (tables) => tables.sessions,
  },
];

/** 選択したセッションの Iceberg テーブルをまとめた ZIP */
export interface SessionIcebergArchive {
  readonly blob: Blob;
  readonly fileName: string;
}

/** ファイル名に使う UTC の時刻を秒まででまとめる */
export function formatArchiveTimestamp(date: Date): string {
  return `${date.toISOString().slice(0, 19).replaceAll("-", "").replaceAll(":", "")}Z`;
}

/** セッションの Iceberg テーブルをまとめた ZIP のファイル名を返す */
export function sessionIcebergArchiveFileName(sessionId: string, now: Date): string {
  return `moqt-devtools-${sessionId.slice(0, 8)}-${formatArchiveTimestamp(now)}.zip`;
}

/** 書き出し用の一時ストアのディレクトリ名を作る */
function temporaryStoreDirectory(): string {
  return `${TEMPORARY_STORE_PREFIX}${crypto.randomUUID()}`;
}

/**
 * Iceberg のパスを ZIP の中のパスにする
 *
 * metadata と manifest にはストアの場所を含むパスが書かれる。ZIP はストアのルートを
 * 基準にした構成にするため、ストアの場所の接頭辞を取り除く。
 */
function archiveEntryPath(storePath: string, path: string): string {
  const prefix = `${storePath}/`;
  if (!path.startsWith(prefix)) {
    throw new Error(`iceberg path is outside the archive store: path=${path}, store=${storePath}`);
  }
  const relativePath = path.slice(prefix.length);
  if (!relativePath.startsWith(TABLE_DIRECTORY_PREFIX)) {
    throw new Error(`iceberg path is outside the tables directory: path=${path}`);
  }
  return relativePath;
}

/** Iceberg の相対パスが ZIP の tables ディレクトリの下にあることを確かめる */
function archiveDataPath(relativePath: string): string {
  if (!relativePath.startsWith(TABLE_DIRECTORY_PREFIX)) {
    throw new Error(`iceberg data file is outside the tables directory: path=${relativePath}`);
  }
  return relativePath;
}

/**
 * Ake のパーティションディレクトリを ZIP の data ディレクトリへ移した相対パスを返す
 *
 * DuckDB の allow_moved_paths は manifest のデータファイルのパスを /data/ の位置で
 * テーブルの場所へ付け替える。そのため書き出しでは Ake の p/ ではなく data/ に置く。
 */
function archiveDataRelativePath(relativePath: string, tableName: string): string {
  const partitionPrefix = `${TABLE_DIRECTORY_PREFIX}${tableName}/p/`;
  if (!relativePath.startsWith(partitionPrefix)) {
    throw new Error(
      `iceberg data file is outside the table partition directory: path=${relativePath}`,
    );
  }
  return archiveDataPath(
    `${TABLE_DIRECTORY_PREFIX}${tableName}/data/${relativePath.slice(partitionPrefix.length)}`,
  );
}

/** manifest list のエントリーのうち、manifest のファイル数を数えるために使う部分 */
interface ManifestListEntrySummary {
  readonly content: number;
  readonly manifestPath: string;
  readonly manifestLength: string;
  readonly addedDataFiles: number;
  readonly existingDataFiles: number;
}

/** metadata.json に書かれた組み立て時のストアの場所を、書き出すストアの場所へ変える */
function rewriteMetadataStorePath(metadataBytes: Uint8Array, tableName: string): Uint8Array {
  const decoder = new TextDecoder();
  const text = decoder.decode(metadataBytes);
  if (!text.includes(`${ARCHIVE_BUILD_STORE_PATH}/`)) {
    throw new Error(`metadata does not contain the build store path: table=${tableName}`);
  }
  const rewritten = text.replaceAll(`${ARCHIVE_BUILD_STORE_PATH}/`, `${ARCHIVE_STORE_PATH}/`);
  if (rewritten.includes(ARCHIVE_BUILD_STORE_PATH)) {
    throw new Error(`metadata still contains the build store path: table=${tableName}`);
  }
  const metadata = JSON.parse(rewritten) as { readonly location?: unknown };
  if (metadata.location !== `${ARCHIVE_STORE_PATH}/${TABLE_DIRECTORY_PREFIX}${tableName}`) {
    throw new Error(
      `metadata location is invalid: table=${tableName}, location=${String(metadata.location)}`,
    );
  }
  return new TextEncoder().encode(rewritten);
}

/** 組み立てた Iceberg テーブルのファイルを ZIP のエントリーへ入れる */
async function addIcebergTableEntries(
  entries: Map<string, Uint8Array>,
  built: IcebergTableData,
  snapshot: CatalogSnapshot,
  tableName: string,
): Promise<void> {
  const put = (path: string, bytes: Uint8Array): void => {
    entries.set(archiveEntryPath(ARCHIVE_BUILD_STORE_PATH, path), bytes);
  };
  const manifestSummaries = JSON.parse(
    built.manifestEntriesJson,
  ) as readonly ManifestListEntrySummary[];
  const manifestSummariesByPath = new Map<string, ManifestListEntrySummary>();
  for (const summary of manifestSummaries) {
    if (summary.content === 0) {
      manifestSummariesByPath.set(summary.manifestPath, summary);
    }
  }
  put(built.metadataPath, rewriteMetadataStorePath(built.metadataBytes, tableName));
  put(
    built.manifestListPath,
    rewriteAvroManifestPaths(
      built.manifestListBytes,
      `${ARCHIVE_BUILD_STORE_PATH}/${TABLE_DIRECTORY_PREFIX}${tableName}/metadata/`,
      `${ARCHIVE_STORE_PATH}/${TABLE_DIRECTORY_PREFIX}${tableName}/metadata/`,
      ".avro",
      manifestSummaries.length,
    ),
  );
  for (const manifest of built.manifests) {
    const summary = manifestSummariesByPath.get(manifest.path);
    if (summary === undefined) {
      throw new Error(`missing manifest list entry for manifest: path=${manifest.path}`);
    }
    const rewrittenManifest = rewriteAvroManifestPaths(
      manifest.bytes,
      `${ARCHIVE_BUILD_STORE_PATH}/${TABLE_DIRECTORY_PREFIX}${tableName}/p/`,
      `${ARCHIVE_STORE_PATH}/${TABLE_DIRECTORY_PREFIX}${tableName}/data/`,
      ".parquet",
      summary.addedDataFiles + summary.existingDataFiles,
    );
    const expectedManifestLength = Number(summary.manifestLength);
    if (
      Number.isNaN(expectedManifestLength) ||
      rewrittenManifest.byteLength !== expectedManifestLength
    ) {
      throw new Error(
        `manifest length changed after rewriting paths: path=${manifest.path}, expected=${expectedManifestLength}, actual=${rewrittenManifest.byteLength}`,
      );
    }
    put(manifest.path, rewrittenManifest);
  }
  for (const manifest of built.deleteManifests) {
    put(manifest.path, manifest.bytes);
  }
  if (built.deleteManifestPath !== undefined && built.deleteManifestBytes !== undefined) {
    put(built.deleteManifestPath, built.deleteManifestBytes);
  }
  for (const deleteFile of built.deleteFiles ?? []) {
    const file = await snapshot.getDeleteFile(deleteFile);
    entries.set(
      archiveDataPath(deleteFile.puffinRelativePath),
      new Uint8Array(await file.arrayBuffer()),
    );
  }
  put(built.versionHintPath, new TextEncoder().encode(built.versionHint));
  for (const dataFile of built.dataFiles) {
    const data = new Uint8Array(await dataFile.file.arrayBuffer());
    entries.set(archiveDataRelativePath(dataFile.relativePath, tableName), data);
  }
}

/**
 * 選択したセッションの Iceberg テーブルを無圧縮 ZIP にまとめる
 *
 * 一時ストアは処理の成否にかかわらず閉じて破棄する。ZIP には選択したセッションの
 * 行だけを持つテーブルが入り、行が無いテーブルと他のセッションの行は入らない。
 */
export async function createSessionIcebergArchive(
  sessionId: string,
  now: Date = new Date(),
): Promise<SessionIcebergArchive> {
  const data = await readSessionArchiveData(sessionId);
  if (data.stats.length === 0 && data.logs.length === 0 && data.sessions.length === 0) {
    throw new Error(`no rows to export for session: sessionId=${sessionId}`);
  }

  const directory = temporaryStoreDirectory();
  const entries = new Map<string, Uint8Array>();
  let store: AkeStore | null = null;
  try {
    store = await Store.open({ directory });
    const tables = await openAkeTables(store);
    for (const definition of ARCHIVE_TABLES) {
      const rows = definition.rows(data);
      if (rows.length === 0) {
        continue;
      }
      const table = definition.table(tables);
      for (const row of rows) {
        table.appendJson(JSON.stringify(row));
      }
    }
    await store.commit();
    await store.withSnapshot(async (snapshot) => {
      for (const definition of ARCHIVE_TABLES) {
        const rows = definition.rows(data);
        const record = snapshot.records.get(definition.name);
        if (record === undefined) {
          if (rows.length === 0) {
            continue;
          }
          throw new Error(`missing snapshot catalog record for table: table=${definition.name}`);
        }
        const built = await buildIcebergJsonTable({
          directory,
          storePath: ARCHIVE_BUILD_STORE_PATH,
          table: definition.name,
          jsonSchema: definition.jsonSchema,
          snapshot,
        });
        await addIcebergTableEntries(entries, built, snapshot, definition.name);
      }
    });
  } finally {
    try {
      if (store !== null) {
        await store.close();
      }
    } finally {
      if (store !== null) {
        await Store.destroy(directory);
      }
    }
  }

  // ZIP のエントリーの並びを実行のたびに変えない
  const sorted = [...entries.entries()].sort(([left], [right]) => left.localeCompare(right));
  const zippable: Record<string, Uint8Array> = {};
  for (const [path, bytes] of sorted) {
    zippable[path] = bytes;
  }
  // Parquet は既に Zstandard で圧縮されているため、ZIP では再圧縮しない (level 0)
  const zipped = zipSync(zippable, { level: 0 });
  return {
    blob: new Blob([new Uint8Array(zipped)], { type: "application/zip" }),
    fileName: sessionIcebergArchiveFileName(sessionId, now),
  };
}
