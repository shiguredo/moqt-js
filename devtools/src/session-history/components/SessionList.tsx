import type { SessionSummary } from "../../ake/reader";
import { formatCount, formatDateTime, formatDuration } from "../format";
import { sessionStateLabel, sessionStateOf } from "../sessionState";

/** セッション一覧 */
export function SessionList(props: {
  readonly sessions: readonly SessionSummary[];
  readonly selectedSessionId: string | null;
  readonly onSelect: (sessionId: string) => void;
}) {
  if (props.sessions.length === 0) {
    return (
      <div class="px-4 py-8 text-center">
        <p class="text-sm font-medium text-slate-700">No saved sessions yet</p>
        <p class="mt-2 text-sm text-slate-500">
          Open MOQT DevTools and start a Publisher or Subscriber. Statistics and debug logs will
          appear here automatically.
        </p>
        <a
          href="/"
          class="mt-4 inline-flex rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-700"
        >
          Open MOQT DevTools
        </a>
      </div>
    );
  }

  return (
    <div class="divide-y divide-slate-100">
      {props.sessions.map((session) => {
        const selected = session.sessionId === props.selectedSessionId;
        const end = session.endedAt ?? session.lastRecordedAt;
        const state = sessionStateOf(session);
        const publisherLabel =
          session.publisherStatus === null
            ? "No publisher"
            : `Publisher: ${session.publisherStatus}`;
        return (
          <button
            type="button"
            key={session.sessionId}
            data-testid="session-item"
            data-session-id={session.sessionId}
            aria-current={selected ? "true" : undefined}
            onClick={() => props.onSelect(session.sessionId)}
            class={`block w-full border-l-4 px-4 py-3 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 ${
              selected
                ? "border-blue-500 bg-blue-50"
                : "border-transparent bg-white hover:bg-slate-50"
            }`}
          >
            <div class="flex items-start justify-between gap-3">
              <span class="text-sm font-medium text-slate-800">
                {formatDateTime(session.startedAt)}
              </span>
              <span
                class={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${
                  state === "live"
                    ? "bg-emerald-100 text-emerald-800"
                    : state === "idle"
                      ? "bg-sky-100 text-sky-800"
                      : state === "closed"
                        ? "bg-slate-100 text-slate-600"
                        : "bg-amber-100 text-amber-800"
                }`}
              >
                {sessionStateLabel(state)}
              </span>
            </div>
            <p class="mt-1 text-xs text-slate-500">
              {formatDuration(session.startedAt, end)}
              {" · "}
              <span class="tabular-nums">{formatCount(session.statsRows)} stats</span>
              {" · "}
              <span class="tabular-nums">{formatCount(session.logRows)} logs</span>
            </p>
            <p class="mt-1 text-xs text-slate-500">
              {publisherLabel}
              {" · "}
              <span class="tabular-nums">{session.connectedSubscriberCount} subscribers</span>
            </p>
          </button>
        );
      })}
    </div>
  );
}
