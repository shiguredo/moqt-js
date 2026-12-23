import type { StoredStatsRow } from "../../ake/serialization";
import { formatByteCount, formatCount, formatDateTime } from "../format";

/** 値とラベルの組 */
function Metric(props: { readonly label: string; readonly value: string }) {
  return (
    <div>
      <dt class="text-xs text-slate-500">{props.label}</dt>
      <dd class="mt-0.5 text-sm font-medium tabular-nums text-slate-800">{props.value}</dd>
    </div>
  );
}

/** 概要タブ */
export function OverviewTab(props: { readonly stats: readonly StoredStatsRow[] }) {
  const latest = props.stats.at(-1);
  if (latest === undefined) {
    return (
      <div class="rounded-lg border border-dashed border-slate-300 bg-slate-50 px-4 py-8 text-center">
        <p class="text-sm font-medium text-slate-700">No statistics snapshots yet</p>
        <p class="mt-2 text-sm text-slate-500">
          Statistics are saved once per second while a Publisher or Subscriber is connected.
        </p>
      </div>
    );
  }

  const warnings = [
    ...(latest.publisher?.warnings ?? []).map((warning) => ({
      target: "publisher",
      warning,
    })),
    ...latest.subscribers.flatMap((subscriber) =>
      subscriber.warnings.map((warning) => ({
        target: subscriber.id,
        warning,
      })),
    ),
  ];

  return (
    <div class="space-y-4">
      <p class="text-xs text-slate-500">
        Latest snapshot: <span class="tabular-nums">{formatDateTime(latest.recorded_at)}</span>
      </p>

      <div class="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <section class="rounded-xl border border-slate-200 bg-slate-50 p-4">
          <h3 class="text-sm font-semibold text-slate-800">Publisher</h3>
          {latest.publisher === null ? (
            <p class="mt-3 text-sm text-slate-500">No Publisher statistics in this snapshot.</p>
          ) : (
            <dl class="mt-3 grid grid-cols-2 gap-x-4 gap-y-3">
              <Metric label="Status" value={latest.publisher.status} />
              <Metric label="Encoder" value={latest.publisher.encoderState || "—"} />
              <Metric label="Frames encoded" value={formatCount(latest.publisher.framesEncoded)} />
              <Metric label="Objects sent" value={formatCount(latest.publisher.objectsSent)} />
              <Metric label="Bytes sent" value={formatByteCount(latest.publisher.bytesSent)} />
              <Metric label="Encode errors" value={formatCount(latest.publisher.encodeErrors)} />
            </dl>
          )}
        </section>

        <section class="rounded-xl border border-slate-200 bg-slate-50 p-4">
          <h3 class="text-sm font-semibold text-slate-800">
            Subscribers{" "}
            <span class="font-normal tabular-nums text-slate-500">
              ({latest.subscribers.length})
            </span>
          </h3>
          {latest.subscribers.length === 0 ? (
            <p class="mt-3 text-sm text-slate-500">No Subscriber statistics in this snapshot.</p>
          ) : (
            <div class="mt-3 space-y-3">
              {latest.subscribers.map((subscriber) => (
                <div class="rounded-lg border border-slate-200 bg-white p-3" key={subscriber.id}>
                  <div class="flex items-center justify-between gap-3">
                    <span class="text-sm font-medium text-slate-800">{subscriber.id}</span>
                    <span class="text-xs text-slate-500">{subscriber.status}</span>
                  </div>
                  <dl class="mt-2 grid grid-cols-2 gap-x-4 gap-y-2">
                    <Metric label="Frames decoded" value={formatCount(subscriber.framesDecoded)} />
                    <Metric
                      label="Bytes received"
                      value={formatByteCount(subscriber.bytesReceived)}
                    />
                  </dl>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <section class="rounded-xl border border-slate-200 bg-white p-4">
        <h3 class="text-sm font-semibold text-slate-800">
          Warnings <span class="font-normal tabular-nums text-slate-500">({warnings.length})</span>
        </h3>
        {warnings.length === 0 ? (
          <p class="mt-2 text-sm text-slate-500">
            No precondition warnings in the latest snapshot.
          </p>
        ) : (
          <ul class="mt-3 space-y-3">
            {warnings.map(({ target, warning }) => (
              <li
                class="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2"
                key={`${target}-${warning.id}`}
              >
                <p class="text-xs font-medium text-amber-800">{target}</p>
                <p class="mt-0.5 text-sm text-amber-900">{warning.message}</p>
                <p class="mt-1 break-words text-xs text-amber-800">{warning.values.join(" · ")}</p>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section class="rounded-xl border border-slate-200 bg-white p-4">
        <h3 class="text-sm font-semibold text-slate-800">Connection settings</h3>
        <dl class="mt-3 grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
          <Metric label="MOQT URI" value={latest.connection.url || "—"} />
          <Metric label="Mode" value={latest.connection.mode} />
          <Metric label="Video codec" value={latest.connection.codec} />
          <Metric label="Resolution" value={latest.connection.resolution} />
          <Metric label="Audio codec" value={latest.connection.audioCodec} />
          <Metric label="Packaging" value={latest.connection.packaging} />
        </dl>
      </section>
    </div>
  );
}
