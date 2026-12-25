import { useEffect, useMemo, useState } from "preact/hooks";
import type { StoredLogRow } from "../../ake/serialization";
import type { LogLevel } from "../../signals/debugLog";
import {
  LOG_LEVEL_OPTIONS,
  buildLogSearchText,
  createDefaultLogLevels,
  createLogFilter,
  isLogFilterActive,
  matchesLogFilter,
} from "../../utils/logFilter";
import { formatDateTime, formatTime } from "../format";

const PAGE_SIZE = 100;
const NO_SOURCE = "__none__";

const LEVEL_LABELS: Readonly<Record<LogLevel, string>> = {
  info: "Info",
  warn: "Warn",
  error: "Error",
  debug: "Debug",
};

const LEVEL_CLASSES: Readonly<Record<LogLevel, string>> = {
  info: "bg-blue-50 text-blue-700",
  warn: "bg-amber-100 text-amber-800",
  error: "bg-red-100 text-red-800",
  debug: "bg-slate-100 text-slate-600",
};

/** 検索対象の文字列を作る */
function searchTextOf(row: StoredLogRow): string {
  // ライブのデバッグパネルと同じ関数を使い、検索対象を message と data の整形結果に揃える。
  // data を保存できないログは data_text に退避しているため、そちらを検索する
  return buildLogSearchText(row.message, row.data ?? row.data_text);
}

/** デバッグログタブ */
export function LogsTab(props: { readonly logs: readonly StoredLogRow[] }) {
  const [search, setSearch] = useState("");
  const [levels, setLevels] = useState<ReadonlySet<LogLevel>>(createDefaultLogLevels);
  const [sourceFilter, setSourceFilter] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  const sourceOptions = useMemo(() => {
    const sources = new Set<string>();
    for (const row of props.logs) {
      sources.add(row.source ?? NO_SOURCE);
    }
    return [...sources];
  }, [props.logs]);

  // 検索用の文字列は行ごとに作る。data が大きいログを検索のたびに整形し直すと、
  // 入力のたびに全行の整形が走るため、ログの一覧が変わったときだけ作る
  const searchTexts = useMemo(
    () => new Map(props.logs.map((row) => [row, searchTextOf(row)])),
    [props.logs],
  );

  const filter = useMemo(
    () => createLogFilter(search, levels, sourceFilter === NO_SOURCE ? null : sourceFilter),
    [search, levels, sourceFilter],
  );

  const filteredLogs = useMemo(() => {
    return props.logs
      .filter((row) => {
        // 「接続元なし」は共通の条件では null (絞り込みなし) と区別できないため、
        // ここで接続元の有無だけ先に確かめる
        if (sourceFilter === NO_SOURCE && row.source !== undefined) {
          return false;
        }
        return matchesLogFilter(
          {
            level: row.level,
            source: row.source ?? null,
            searchText: searchTexts.get(row) ?? "",
          },
          filter,
        );
      })
      .reverse();
  }, [props.logs, filter, sourceFilter, searchTexts]);

  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [props.logs, search, levels, sourceFilter]);

  const toggleLevel = (level: LogLevel) => {
    setLevels((previous) => {
      const next = new Set(previous);
      if (next.has(level)) {
        next.delete(level);
      } else {
        next.add(level);
      }
      return next;
    });
  };

  const resetFilter = () => {
    setSearch("");
    setLevels(createDefaultLogLevels());
    setSourceFilter(null);
  };

  const isFilterActive = isLogFilterActive(filter) || sourceFilter === NO_SOURCE;

  if (props.logs.length === 0) {
    return (
      <div class="rounded-lg border border-dashed border-slate-300 bg-slate-50 px-4 py-8 text-center">
        <p class="text-sm font-medium text-slate-700">No debug logs were saved for this session</p>
        <p class="mt-2 text-sm text-slate-500">
          Logs appear here as soon as MOQT DevTools records a protocol message or warning.
        </p>
      </div>
    );
  }

  const visibleLogs = filteredLogs.slice(0, visibleCount);

  return (
    <div class="space-y-3">
      <div class="flex flex-wrap items-center gap-2">
        <input
          type="search"
          value={search}
          onInput={(event) => setSearch(event.currentTarget.value)}
          placeholder="Filter logs..."
          aria-label="Filter saved logs"
          data-testid="session-log-filter"
          class="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
        />
        <select
          value={sourceFilter ?? ""}
          onChange={(event) => {
            const value = event.currentTarget.value;
            setSourceFilter(value === "" ? null : value);
          }}
          aria-label="Filter by source"
          data-testid="session-log-source"
          class="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
        >
          <option value="">All sources</option>
          {sourceOptions.map((source) => (
            <option value={source} key={source}>
              {source === NO_SOURCE ? "No source" : source}
            </option>
          ))}
        </select>
        {isFilterActive && (
          <button
            type="button"
            onClick={resetFilter}
            class="rounded-lg bg-slate-200 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-300"
          >
            Reset
          </button>
        )}
      </div>

      <div class="flex flex-wrap items-center gap-3 text-sm text-slate-600">
        <span class="text-xs font-medium uppercase tracking-wide text-slate-500">Levels</span>
        {LOG_LEVEL_OPTIONS.map((level) => (
          <label class="flex items-center gap-1" key={level}>
            <input
              type="checkbox"
              checked={levels.has(level)}
              onChange={() => toggleLevel(level)}
              class="rounded"
            />
            {LEVEL_LABELS[level]}
          </label>
        ))}
        <span class="ml-auto text-xs tabular-nums text-slate-500">
          Showing {visibleLogs.length} of {filteredLogs.length} (total {props.logs.length})
        </span>
      </div>

      {filteredLogs.length === 0 ? (
        <div class="rounded-lg border border-dashed border-slate-300 bg-slate-50 px-4 py-8 text-center">
          <p class="text-sm font-medium text-slate-700">No logs match the current filters</p>
          <button
            type="button"
            onClick={resetFilter}
            class="mt-3 rounded-lg bg-slate-200 px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-300"
          >
            Reset filters
          </button>
        </div>
      ) : (
        <div class="overflow-hidden rounded-xl border border-slate-200 bg-white">
          {visibleLogs.map((row) => (
            <details
              key={row.sequence}
              data-testid="stored-log-row"
              class="group border-b border-slate-100 last:border-b-0"
            >
              <summary class="flex cursor-pointer list-none items-start gap-3 px-3 py-2 hover:bg-slate-50">
                <span class="w-20 shrink-0 pt-0.5 text-xs tabular-nums text-slate-500">
                  {formatTime(row.recorded_at)}
                </span>
                <span
                  class={`w-14 shrink-0 rounded-full px-1.5 py-0.5 text-center text-xs font-medium ${LEVEL_CLASSES[row.level]}`}
                >
                  {row.level.toUpperCase()}
                </span>
                <span class="w-24 shrink-0 truncate pt-0.5 text-xs text-slate-500">
                  {row.source ?? "—"}
                </span>
                <span class="min-w-0 flex-1 break-words text-sm text-slate-800">{row.message}</span>
              </summary>
              <div class="border-t border-slate-100 bg-slate-50 px-3 py-3">
                <p class="text-xs text-slate-500">
                  Recorded {formatDateTime(row.recorded_at)} · Sequence{" "}
                  <span class="tabular-nums">{row.sequence}</span>
                </p>
                {row.data !== undefined && (
                  <pre class="mt-2 max-h-80 overflow-auto rounded-lg bg-slate-900 p-3 text-xs leading-relaxed text-slate-100">
                    {JSON.stringify(row.data, null, 2)}
                  </pre>
                )}
                {row.data_text !== undefined && (
                  <pre class="mt-2 max-h-80 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-900 p-3 text-xs leading-relaxed text-slate-100">
                    {row.data_text}
                  </pre>
                )}
                {row.payload_base64 !== undefined && (
                  <div class="mt-2">
                    <p class="text-xs text-slate-500">
                      Payload: <span class="tabular-nums">{row.payload_size ?? 0}</span> bytes
                      (Base64)
                    </p>
                    <pre class="mt-1 max-h-40 overflow-auto break-all rounded-lg bg-slate-900 p-3 text-xs text-slate-100">
                      {row.payload_base64}
                    </pre>
                  </div>
                )}
                {row.data === undefined &&
                  row.data_text === undefined &&
                  row.payload_base64 === undefined && (
                    <p class="mt-2 text-xs text-slate-500">No additional data.</p>
                  )}
              </div>
            </details>
          ))}
        </div>
      )}

      {visibleCount < filteredLogs.length && (
        <div class="flex justify-center">
          <button
            type="button"
            onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}
            class="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
          >
            Show more
          </button>
        </div>
      )}
    </div>
  );
}
