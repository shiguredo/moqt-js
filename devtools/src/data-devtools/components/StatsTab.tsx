import { Fragment } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { StoredStatsRow } from "../../ake/serialization";
import { formatByteCount, formatCount, formatTime } from "../format";

const PAGE_SIZE = 200;

/** 統計タブ */
export function StatsTab(props: { readonly stats: readonly StoredStatsRow[] }) {
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [expandedSequence, setExpandedSequence] = useState<number | null>(null);

  // 別のセッションへ移ったら表示件数と開いている行を戻す
  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
    setExpandedSequence(null);
  }, [props.stats]);

  if (props.stats.length === 0) {
    return (
      <div class="rounded-lg border border-dashed border-slate-300 bg-slate-50 px-4 py-8 text-center">
        <p class="text-sm font-medium text-slate-700">No statistics snapshots yet</p>
        <p class="mt-2 text-sm text-slate-500">
          Start a Publisher or Subscriber to record one snapshot per second.
        </p>
      </div>
    );
  }

  const ordered = [...props.stats].reverse();
  const visible = ordered.slice(0, visibleCount);

  return (
    <div>
      <div class="overflow-x-auto">
        <table class="min-w-full border-collapse text-left text-sm">
          <thead>
            <tr class="border-b border-slate-200 text-xs uppercase tracking-wide text-slate-500">
              <th class="whitespace-nowrap px-3 py-2 font-medium">Time</th>
              <th class="px-3 py-2 font-medium">Publisher</th>
              <th class="px-3 py-2 font-medium">Subscribers</th>
              <th class="whitespace-nowrap px-3 py-2 font-medium">Warnings</th>
              <th class="whitespace-nowrap px-3 py-2 text-right font-medium">Details</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100">
            {visible.map((row) => {
              const expanded = expandedSequence === row.sequence;
              const connectedSubscribers = row.subscribers.filter(
                (subscriber) => subscriber.status === "connected",
              ).length;
              const framesDecoded = row.subscribers.reduce(
                (count, subscriber) => count + subscriber.framesDecoded,
                0,
              );
              const bytesReceived = row.subscribers.reduce(
                (count, subscriber) => count + subscriber.bytesReceived,
                0,
              );
              return (
                <Fragment key={row.sequence}>
                  <tr class="align-top hover:bg-slate-50">
                    <td class="whitespace-nowrap px-3 py-2 tabular-nums text-slate-700">
                      {formatTime(row.recorded_at)}
                    </td>
                    <td class="px-3 py-2">
                      {row.publisher === null ? (
                        <span class="text-slate-400">—</span>
                      ) : (
                        <>
                          <p class="font-medium text-slate-800">{row.publisher.status}</p>
                          <p class="mt-0.5 text-xs tabular-nums text-slate-500">
                            {formatCount(row.publisher.framesEncoded)} frames ·{" "}
                            {formatByteCount(row.publisher.bytesSent)}
                          </p>
                        </>
                      )}
                    </td>
                    <td class="px-3 py-2">
                      {row.subscribers.length === 0 ? (
                        <span class="text-slate-400">—</span>
                      ) : (
                        <>
                          <p class="font-medium text-slate-800">
                            <span class="tabular-nums">{connectedSubscribers}</span> connected
                            {" / "}
                            <span class="tabular-nums">{row.subscribers.length}</span> total
                          </p>
                          <p class="mt-0.5 text-xs tabular-nums text-slate-500">
                            {formatCount(framesDecoded)} frames · {formatByteCount(bytesReceived)}
                          </p>
                        </>
                      )}
                    </td>
                    <td class="whitespace-nowrap px-3 py-2 tabular-nums">
                      {row.warning_count === 0 ? (
                        <span class="text-slate-500">0</span>
                      ) : (
                        <span class="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
                          {row.warning_count}
                        </span>
                      )}
                    </td>
                    <td class="whitespace-nowrap px-3 py-2 text-right">
                      <button
                        type="button"
                        aria-expanded={expanded}
                        onClick={() => setExpandedSequence(expanded ? null : row.sequence)}
                        class="rounded-md px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50"
                      >
                        {expanded ? "Hide" : "Show"}
                      </button>
                    </td>
                  </tr>
                  {expanded && (
                    <tr>
                      <td colSpan={5} class="bg-slate-50 px-3 py-3">
                        <pre class="max-h-96 overflow-auto rounded-lg bg-slate-900 p-3 text-xs leading-relaxed text-slate-100">
                          {JSON.stringify(row, null, 2)}
                        </pre>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      {visibleCount < ordered.length && (
        <div class="mt-3 flex justify-center">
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
