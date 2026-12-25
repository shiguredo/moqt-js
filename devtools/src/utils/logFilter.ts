import type { LogEntry, LogLevel } from "../signals/debugLog";
import { formatMessageData } from "./logFormatters";

/**
 * デバッグパネルと Session History のログ絞り込み
 *
 * 検索欄・重要度・接続元から条件を組み立て、表示に使うログだけを残す。
 * 保持しているログ (`signals/debugLog.ts`) や保存したログは変えない。
 */

/** 重要度の選択肢。表示順を固定する */
export const LOG_LEVEL_OPTIONS: readonly LogLevel[] = ["info", "warn", "error", "debug"];

/** 既定で表示する重要度 (すべて) */
export function createDefaultLogLevels(): ReadonlySet<LogLevel> {
  return new Set(LOG_LEVEL_OPTIONS);
}

/** ログの絞り込み条件 */
export interface LogFilter {
  /** 小文字化済みの検索語。空文字列なら本文で絞らない */
  readonly query: string;
  /** 表示する重要度 */
  readonly levels: ReadonlySet<LogLevel>;
  /** 接続元 (`publisher` / `subscriber-...`)。null なら接続元で絞らない */
  readonly source: string | null;
}

/** 検索欄の入力を検索語へ正規化する (前後の空白を落とし、小文字にする) */
export function normalizeLogQuery(query: string): string {
  return query.trim().toLowerCase();
}

/**
 * 検索用の文字列の上限 (文字数)
 *
 * Catalog のように data が大きいログを 1,000 件保持しても、検索用の文字列で
 * メモリを圧迫しないようにする。上限を超えた分は検索対象にしない (本文の行頭は残る)。
 */
export const MAX_SEARCH_TEXT_LENGTH = 4096;

/**
 * 検索欄で使う文字列を作る
 *
 * 表示している本文 (メッセージと data の整形結果) を小文字化して連結する。
 * `formatMessageData` は bigint を含む Catalog でも例外にならないが、トップレベルに
 * 循環参照があると再帰が止まらない。整形に失敗してもログ自体を失わないよう、
 * そのときはメッセージ本文だけを検索対象にする。
 */
export function buildLogSearchText(message: string, data: unknown): string {
  if (data === undefined) {
    return message.slice(0, MAX_SEARCH_TEXT_LENGTH).toLowerCase();
  }
  let formattedData: string;
  try {
    formattedData = formatMessageData(data);
  } catch {
    // 循環参照など整形できない data でも、追加するログを落とさない
    formattedData = "";
  }
  return `${message}\n${formattedData}`.slice(0, MAX_SEARCH_TEXT_LENGTH).toLowerCase();
}

/** 絞り込み条件を組み立てる。検索語はここで正規化する */
export function createLogFilter(
  query: string,
  levels: ReadonlySet<LogLevel>,
  source: string | null,
): LogFilter {
  return {
    query: normalizeLogQuery(query),
    levels,
    source,
  };
}

/**
 * 絞り込みの判定に使う値
 *
 * ライブの `LogEntry` と保存した `StoredLogRow` は形が違うため、判定に必要な
 * 重要度・接続元・検索用の文字列だけを受け取る。
 */
export interface LogFilterTarget {
  /** 重要度 */
  readonly level: LogLevel;
  /** 接続元。無ければ null */
  readonly source: string | null;
  /** 検索用の文字列。小文字化済み */
  readonly searchText: string;
}

/** ログ 1 件が条件に一致するか */
export function matchesLogFilter(entry: LogFilterTarget, filter: LogFilter): boolean {
  if (!filter.levels.has(entry.level)) {
    return false;
  }
  if (filter.source !== null && entry.source !== filter.source) {
    return false;
  }
  return filter.query === "" || entry.searchText.includes(filter.query);
}

/**
 * 条件に一致するログだけを残す
 *
 * 1 件も落とさないときは渡された配列をそのまま返す。呼び出し側が
 * 「絞り込みで表示が変わったか」を参照の比較で判定できるようにする。
 */
export function filterLogEntries(
  entries: readonly LogEntry[],
  filter: LogFilter,
): readonly LogEntry[] {
  const filtered = entries.filter((entry) => matchesLogFilter(entry, filter));
  return filtered.length === entries.length ? entries : filtered;
}

/** 条件に一致するログの件数 */
export function countMatchingLogEntries(entries: readonly LogEntry[], filter: LogFilter): number {
  let count = 0;
  for (const entry of entries) {
    if (matchesLogFilter(entry, filter)) {
      count += 1;
    }
  }
  return count;
}

/** 既定の条件から変更されているか (絞り込みの表示を出すかの判定) */
export function isLogFilterActive(filter: LogFilter): boolean {
  return (
    filter.query !== "" || filter.source !== null || filter.levels.size !== LOG_LEVEL_OPTIONS.length
  );
}
