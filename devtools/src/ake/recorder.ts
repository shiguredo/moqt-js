import { signal } from "@preact/signals";
import { buildConnectionSettingsSnapshot } from "../signals/connectionSettingsSnapshot";
import { subscribeLog, type LogEntry } from "../signals/debugLog";
import {
  buildPublisherStats,
  buildSubscriberStats,
  isPublisherUsed,
} from "../signals/statsSnapshot";
import { subscriberInstances } from "../signals/subscriber";
import { describeError } from "../utils/describeError";
import {
  buildLogRow,
  buildSessionRow,
  buildStatsRow,
  type StoredSessionEvent,
} from "./serialization";
import { countConnectedSubscribers, isSessionActive } from "./sessionActivity";
import { openAkeStore, openAkeTables, type AkeStore, type AkeTables } from "./store";

/**
 * Ake への記録
 *
 * MOQT DevTools のページでだけ動かす。閲覧ページ (data-devtools) はこのモジュールを
 * 使わず、reader.ts から同じストアを読む。
 */

/** Ake へ保存する処理の状態 */
export type AkeRecorderStatus = "idle" | "opening" | "ready" | "error";

/** デバッグパネルに出す保存状態 */
export interface AkeRecorderState {
  readonly status: AkeRecorderStatus;
  readonly error: string | null;
  readonly statsRows: number;
  readonly logRows: number;
  readonly sessionRows: number;
  readonly droppedRows: number;
}

/** 保存状態の signal */
export const akeRecorderState = signal<AkeRecorderState>({
  status: "idle",
  error: null,
  statsRows: 0,
  logRows: 0,
  sessionRows: 0,
  droppedRows: 0,
});

/** 状態の一部を更新する */
function updateState(patch: Partial<AkeRecorderState>): void {
  akeRecorderState.value = { ...akeRecorderState.value, ...patch };
}

let started = false;
let sessionId = "";
let startedAt = 0;
let store: AkeStore | null = null;
let tables: AkeTables | null = null;
let pageHideHandler: (() => void) | null = null;
let unsubscribeLog: (() => void) | null = null;

let storedStatsSequence = 0;
let storedLogSequence = 0;
let storedSessionSequence = 0;
let storedStatsRows = 0;
let storedLogRows = 0;
let storedSessionRows = 0;
let previousActive = false;

/** 開く前に追加されたログを溜める。開けたら順に保存する */
const pendingLogs: LogEntry[] = [];

/**
 * Ake に統計とログを保存し始める
 *
 * Publisher または Subscriber の実行を開始するときに呼ぶ。ページを開いただけでは
 * 呼ばず、Ake のストアも作らない。最初の 1 回だけ動き、2 回目以降の呼び出しは
 * 何もしない。ストアを開けなかった場合は状態をエラーにし、次の実行開始で再試行する。
 */
export async function activateAkeRecorder(): Promise<void> {
  if (started) {
    return;
  }
  // 単体テストの Node 環境には window が無く、OPFS も IndexedDB も使えない。
  // 実行開始の経路をテストしても、保存を始めずに済ませる。
  if (typeof window === "undefined") {
    return;
  }
  started = true;
  sessionId = crypto.randomUUID();
  startedAt = Date.now();
  updateState({ status: "opening", error: null });

  // ストアを開く前に追加されたログも落とさない
  unsubscribeLog = subscribeLog((entry) => {
    if (tables === null) {
      pendingLogs.push(entry);
      return;
    }
    appendLogRow(entry);
  });

  try {
    const openedStore = await openAkeStore();
    store = openedStore;
    openedStore.onDropped = (dropped) => {
      const current = akeRecorderState.peek();
      updateState({
        droppedRows: current.droppedRows + dropped.rows,
        error: `dropped ${dropped.rows} rows from ${dropped.table}: ${dropped.reason}`,
      });
      console.warn("Ake dropped rows", dropped);
    };
    openedStore.onCommitError = (error) => {
      updateState({ error: `Ake commit failed: ${describeError(error)}` });
      console.warn("Ake commit failed", error);
    };
    openedStore.onStorageError = (failure) => {
      updateState({
        error: `Ake storage error at ${failure.path}: ${failure.message}`,
      });
      console.warn("Ake storage error", failure);
    };

    const openedTables = await openAkeTables(openedStore);
    tables = openedTables;
    updateState({ status: "ready" });

    appendSessionRow("start");
    for (const entry of pendingLogs.splice(0)) {
      appendLogRow(entry);
    }

    setInterval(recordStats, 1000);
    setInterval(() => {
      appendSessionRow("heartbeat");
    }, 5000);

    pageHideHandler = () => {
      appendSessionRow("close");
      tables?.stats.flush();
      tables?.logs.flush();
      tables?.sessions.flush();
      if (store !== null) {
        void store.commit().catch((error: unknown) => {
          console.warn("Ake commit on pagehide failed", error);
        });
      }
    };
    window.addEventListener("pagehide", pageHideHandler);
  } catch (error) {
    // 失敗したら、次に実行を開始したときにやり直せるよう状態を戻す
    unsubscribeLog?.();
    unsubscribeLog = null;
    pendingLogs.length = 0;
    if (store !== null) {
      const failedStore = store;
      store = null;
      // 次の実行開始で開き直せるよう、閉じ終えるまで待つ
      await failedStore.close().catch(() => {
        // 閉じる途中の失敗は、次に開き直したときの失敗として報告する
      });
    }
    tables = null;
    started = false;
    updateState({ status: "error", error: describeError(error) });
    console.warn("failed to open Ake store", error);
  }
}

/** ログを 1 件保存する */
function appendLogRow(entry: LogEntry): void {
  if (tables === null) {
    pendingLogs.push(entry);
    return;
  }
  try {
    const row = buildLogRow(entry, sessionId, storedLogSequence);
    tables.logs.appendJson(JSON.stringify(row));
    storedLogSequence += 1;
    storedLogRows += 1;
    updateState({ logRows: storedLogRows });
  } catch (error) {
    updateState({ error: `failed to save debug log: ${describeError(error)}` });
    console.warn("failed to save debug log", error);
  }
}

/** 現在の Publisher と Subscriber の統計を 1 行保存する */
function recordStats(): void {
  if (tables === null) {
    return;
  }
  try {
    const publisherStats = buildPublisherStats();
    const subscribers = Array.from(subscriberInstances.value.values()).map((subscriber) =>
      buildSubscriberStats(subscriber),
    );
    const publisher = isPublisherUsed(publisherStats) ? publisherStats : null;
    const active =
      publisherStats.status !== "disconnected" ||
      subscribers.some((subscriber) => subscriber.status !== "disconnected");

    // 何も接続していない間は記録しない。接続が切れた最初の 1 回だけ最終状態を残す
    if (!active && !previousActive) {
      return;
    }
    previousActive = active;

    const row = buildStatsRow({
      recordedAt: Date.now(),
      sessionId,
      sequence: storedStatsSequence,
      connection: buildConnectionSettingsSnapshot(),
      publisher,
      subscribers,
    });
    tables.stats.appendJson(JSON.stringify(row));
    storedStatsSequence += 1;
    storedStatsRows += 1;
    updateState({ statsRows: storedStatsRows });
  } catch (error) {
    updateState({ error: `failed to save statistics: ${describeError(error)}` });
    console.warn("failed to save statistics", error);
  }
}

/** セッションの状態遷移を 1 行保存する */
function appendSessionRow(event: StoredSessionEvent): void {
  if (tables === null) {
    return;
  }
  try {
    const publisherStats = buildPublisherStats();
    const subscribers = Array.from(subscriberInstances.value.values()).map((subscriber) =>
      buildSubscriberStats(subscriber),
    );
    // Live / Idle の判定に使う。Publisher または Subscriber が connected のときだけ
    // 稼働中とみなし、エラーや切断は Idle として記録する
    const active = isSessionActive(publisherStats.status, subscribers);
    const connectedSubscriberCount = countConnectedSubscribers(subscribers);
    const row = buildSessionRow({
      recordedAt: Date.now(),
      sessionId,
      sequence: storedSessionSequence,
      startedAt,
      event,
      statsRows: storedStatsRows,
      logRows: storedLogRows,
      publisherStatus: isPublisherUsed(publisherStats) ? publisherStats.status : null,
      subscriberCount: subscribers.length,
      active,
      connectedSubscriberCount,
    });
    tables.sessions.appendJson(JSON.stringify(row));
    storedSessionSequence += 1;
    storedSessionRows += 1;
    updateState({ sessionRows: storedSessionRows });
  } catch (error) {
    updateState({ error: `failed to save session: ${describeError(error)}` });
    console.warn("failed to save session", error);
  }
}
