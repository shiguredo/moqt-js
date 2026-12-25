import { useCallback, useEffect, useState } from "preact/hooks";
import { createSessionIcebergArchive } from "../ake/archive";
import {
  deleteAllAkeData,
  deleteSession,
  readSession,
  readSessions,
  readStorageSummary,
  type AkeStorageSummary,
  type SessionData,
  type SessionSummary,
} from "../ake/reader";
import { countConnectedSubscribers, isSessionActive } from "../ake/sessionActivity";
import { describeError } from "../utils/describeError";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { LogsTab } from "./components/LogsTab";
import { OverviewTab } from "./components/OverviewTab";
import { SessionList } from "./components/SessionList";
import { StatsTab } from "./components/StatsTab";
import { SummaryCards } from "./components/SummaryCards";
import { formatByteCount, formatCount, formatDateTime, formatDuration } from "./format";
import { sessionStateLabel, sessionStateOf } from "./sessionState";

type TabId = "overview" | "statistics" | "logs";

const TABS: readonly { readonly id: TabId; readonly label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "statistics", label: "Statistics" },
  { id: "logs", label: "Debug Logs" },
];

/** Session History ページ */
export function App() {
  const [sessions, setSessions] = useState<readonly SessionSummary[] | null>(null);
  const [storage, setStorage] = useState<AkeStorageSummary | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [sessionData, setSessionData] = useState<{
    readonly sessionId: string;
    readonly data: SessionData;
  } | null>(null);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<TabId>("overview");
  const [lastRefreshedAt, setLastRefreshedAt] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [deleteTarget, setDeleteTarget] = useState<"session" | "all" | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [downloading, setDownloading] = useState(false);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    setListError(null);
    setActionError(null);
    try {
      const [nextSessions, nextStorage] = await Promise.all([readSessions(), readStorageSummary()]);
      setSessions(nextSessions);
      setStorage(nextStorage);
      setLastRefreshedAt(Date.now());
      setSelectedSessionId((previous) => {
        if (previous !== null && nextSessions.some((session) => session.sessionId === previous)) {
          return previous;
        }
        return nextSessions[0]?.sessionId ?? null;
      });
      setReloadToken((token) => token + 1);
    } catch (error) {
      setListError(describeError(error));
      setSessions([]);
      setSelectedSessionId(null);
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (selectedSessionId === null) {
      setSessionData(null);
      setSessionLoading(false);
      setSessionError(null);
      return undefined;
    }
    let cancelled = false;
    setSessionLoading(true);
    setSessionError(null);
    void readSession(selectedSessionId)
      .then((data) => {
        if (cancelled) {
          return;
        }
        setSessionData({ sessionId: selectedSessionId, data });
        // セッションの heartbeat は 5 秒ごとなので、選択したセッションの実際の行数と
        // 最新の統計に合わせて一覧とサマリーの表示を更新する
        const latestStats = data.stats.at(-1);
        const latestActive =
          latestStats === undefined
            ? undefined
            : isSessionActive(latestStats.publisher?.status, latestStats.subscribers);
        const latestConnectedSubscriberCount =
          latestStats === undefined
            ? undefined
            : countConnectedSubscribers(latestStats.subscribers);
        setSessions((previous) =>
          previous === null
            ? previous
            : previous.map((session) =>
                session.sessionId === selectedSessionId
                  ? {
                      ...session,
                      statsRows: data.stats.length,
                      logRows: data.logs.length,
                      publisherStatus: latestStats?.publisher?.status ?? session.publisherStatus,
                      subscriberCount: latestStats?.subscribers.length ?? session.subscriberCount,
                      connectedSubscriberCount:
                        latestConnectedSubscriberCount ?? session.connectedSubscriberCount,
                      active: latestActive ?? session.active,
                    }
                  : session,
              ),
        );
        setSessionLoading(false);
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        setSessionError(describeError(error));
        setSessionData(null);
        setSessionLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedSessionId, reloadToken]);

  const selectedSession =
    sessions?.find((session) => session.sessionId === selectedSessionId) ?? null;
  const visibleSessionData =
    sessionData !== null && sessionData.sessionId === selectedSessionId ? sessionData.data : null;

  const downloadSession = async () => {
    if (selectedSession === null || downloading) {
      return;
    }
    setDownloading(true);
    setActionError(null);
    try {
      const archive = await createSessionIcebergArchive(selectedSession.sessionId);
      const url = URL.createObjectURL(archive.blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = archive.fileName;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (error) {
      setActionError(describeError(error));
    } finally {
      setDownloading(false);
    }
  };

  const confirmDelete = async () => {
    if (deleteTarget === null) {
      return;
    }
    setDeleting(true);
    setActionError(null);
    try {
      if (deleteTarget === "session" && selectedSessionId !== null) {
        await deleteSession(selectedSessionId);
      } else if (deleteTarget === "all") {
        await deleteAllAkeData();
      }
      setDeleteTarget(null);
      setSelectedSessionId(null);
      setSessionData(null);
      await refresh();
    } catch (error) {
      setDeleteTarget(null);
      setActionError(describeError(error));
    } finally {
      setDeleting(false);
    }
  };

  const sessionCount = sessions?.length ?? 0;
  const statsRows = sessions?.reduce((count, session) => count + session.statsRows, 0) ?? 0;
  const logRows = sessions?.reduce((count, session) => count + session.logRows, 0) ?? 0;

  return (
    <div class="min-h-screen bg-slate-100 text-slate-800" data-testid="session-history-page">
      <header class="border-b border-slate-200 bg-white">
        <div class="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-4">
          <div>
            <h1 class="text-xl font-semibold text-slate-800">Session History</h1>
            <p class="mt-0.5 text-sm text-slate-500">
              Statistics and debug logs saved by MOQT DevTools in this browser
            </p>
          </div>
          <a
            href="/"
            class="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
          >
            Open MOQT DevTools
          </a>
        </div>
      </header>

      <main class="mx-auto max-w-7xl px-4 py-6">
        <section class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm text-slate-600">
              <span data-testid="session-history-storage-status" class="font-medium">
                {storage === null
                  ? "Loading storage..."
                  : storage.persisted
                    ? "Saving locally"
                    : "Saving best effort"}
              </span>
              <span>
                Used <strong class="tabular-nums">{formatByteCount(storage?.usageBytes)}</strong>
                {" / "}
                <span class="tabular-nums">{formatByteCount(storage?.quotaBytes)}</span>
              </span>
              <span>
                Retention <strong>30 days</strong>
              </span>
              <span>
                Updated{" "}
                <span class="tabular-nums">
                  {lastRefreshedAt === null ? "—" : formatDateTime(lastRefreshedAt)}
                </span>
              </span>
            </div>
            <div class="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void refresh()}
                disabled={refreshing}
                data-testid="refresh-session-history"
                class="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                {refreshing ? "Refreshing..." : "Refresh"}
              </button>
              <button
                type="button"
                onClick={() => setDeleteTarget("all")}
                disabled={sessionCount === 0 || refreshing}
                data-testid="delete-all-data"
                class="rounded-lg border border-red-200 bg-white px-3 py-2 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"
              >
                Delete All
              </button>
            </div>
          </div>
        </section>

        <div class="mt-4">
          <SummaryCards
            sessionCount={sessionCount}
            statsRows={statsRows}
            logRows={logRows}
            usageBytes={storage?.usageBytes}
          />
        </div>

        {listError !== null && (
          <div
            role="alert"
            data-testid="session-history-error"
            class="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
          >
            <span>Could not load saved data: {listError}</span>
            <button
              type="button"
              onClick={() => void refresh()}
              class="rounded-lg border border-red-300 bg-white px-3 py-1.5 text-sm font-medium text-red-700 hover:bg-red-100"
            >
              Retry
            </button>
          </div>
        )}

        {actionError !== null && (
          <div
            role="alert"
            data-testid="session-history-action-error"
            class="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
          >
            {actionError}
          </div>
        )}

        {sessions === null ? (
          <div class="mt-6 flex min-h-[280px] items-center justify-center rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">
            Loading saved data...
          </div>
        ) : sessions.length === 0 && listError === null ? (
          <div class="mt-6 rounded-xl border border-slate-200 bg-white px-4 py-12 text-center shadow-sm">
            <h2 class="text-lg font-semibold text-slate-800">No saved sessions yet</h2>
            <p class="mx-auto mt-2 max-w-xl text-sm text-slate-500">
              Open MOQT DevTools and start a Publisher or Subscriber. Statistics and debug logs are
              saved automatically and will appear here.
            </p>
            <a
              href="/"
              class="mt-4 inline-flex rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-700"
            >
              Open MOQT DevTools
            </a>
          </div>
        ) : (
          <div class="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-[20rem_minmax(0,1fr)]">
            <aside class="lg:sticky lg:top-6 lg:self-start">
              <div class="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
                <div class="flex items-center justify-between border-b border-slate-200 px-4 py-3">
                  <h2 class="text-sm font-semibold text-slate-800">Sessions</h2>
                  <span class="text-xs tabular-nums text-slate-500">
                    {formatCount(sessions.length)}
                  </span>
                </div>
                <div class="max-h-[calc(100vh-12rem)] overflow-y-auto">
                  <SessionList
                    sessions={sessions}
                    selectedSessionId={selectedSessionId}
                    onSelect={setSelectedSessionId}
                  />
                </div>
              </div>
            </aside>

            <section class="min-w-0">
              {selectedSession === null ? (
                <div class="flex min-h-[280px] items-center justify-center rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">
                  Select a session to view its details.
                </div>
              ) : (
                <div class="rounded-xl border border-slate-200 bg-white shadow-sm">
                  <div class="border-b border-slate-200 p-4">
                    <div class="flex flex-wrap items-start justify-between gap-3">
                      <div class="min-w-0">
                        <h2 class="text-lg font-semibold text-slate-800">Session</h2>
                        <p class="mt-1 text-sm text-slate-500">
                          {formatDateTime(selectedSession.startedAt)}
                          {" · "}
                          {formatDuration(
                            selectedSession.startedAt,
                            selectedSession.endedAt ?? selectedSession.lastRecordedAt,
                          )}
                          {" · "}
                          {sessionStateLabel(sessionStateOf(selectedSession))}
                        </p>
                        <p class="mt-1 break-all font-mono text-xs text-slate-500">
                          {selectedSession.sessionId}
                        </p>
                      </div>
                      <div class="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => void downloadSession()}
                          disabled={visibleSessionData === null || downloading}
                          data-testid="download-session"
                          class="min-w-48 rounded-lg border border-slate-300 bg-white px-3 py-2 text-center text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                        >
                          {downloading ? "Preparing tar..." : "Download Iceberg tar"}
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeleteTarget("session")}
                          data-testid="delete-session"
                          class="rounded-lg border border-red-200 bg-white px-3 py-2 text-sm font-medium text-red-700 hover:bg-red-50"
                        >
                          Delete
                        </button>
                      </div>
                    </div>
                  </div>

                  <div class="border-b border-slate-200 px-4">
                    <div role="tablist" aria-label="Session details" class="flex gap-5">
                      {TABS.map((tab) => (
                        <button
                          type="button"
                          role="tab"
                          id={`session-tab-${tab.id}`}
                          aria-selected={activeTab === tab.id}
                          aria-controls="session-tab-panel"
                          key={tab.id}
                          onClick={() => setActiveTab(tab.id)}
                          class={`border-b-2 px-1 py-3 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                            activeTab === tab.id
                              ? "border-blue-600 text-blue-700"
                              : "border-transparent text-slate-500 hover:text-slate-700"
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div
                    id="session-tab-panel"
                    role="tabpanel"
                    aria-labelledby={`session-tab-${activeTab}`}
                    class="min-h-[320px] p-4"
                  >
                    {sessionLoading || visibleSessionData === null ? (
                      sessionError === null ? (
                        <div class="flex min-h-[280px] items-center justify-center text-sm text-slate-500">
                          Loading session data...
                        </div>
                      ) : (
                        <div class="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
                          Could not load session data: {sessionError}
                        </div>
                      )
                    ) : activeTab === "overview" ? (
                      <OverviewTab stats={visibleSessionData.stats} />
                    ) : activeTab === "statistics" ? (
                      <StatsTab stats={visibleSessionData.stats} />
                    ) : (
                      <LogsTab logs={visibleSessionData.logs} />
                    )}
                  </div>
                </div>
              )}
            </section>
          </div>
        )}
      </main>

      {deleteTarget !== null && (
        <ConfirmDialog
          title={deleteTarget === "session" ? "Delete this session?" : "Delete all saved data?"}
          message={
            deleteTarget === "session"
              ? "This removes the selected session's statistics, debug logs, and metadata from this browser. This cannot be undone."
              : "This removes all saved MOQT DevTools data from this browser. This cannot be undone. Close other MOQT DevTools tabs first if the deletion fails."
          }
          confirmLabel={deleteTarget === "session" ? "Delete session" : "Delete all"}
          busy={deleting}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={() => void confirmDelete()}
        />
      )}
    </div>
  );
}
