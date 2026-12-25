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
import { holdSessionLock } from "./sessionLiveness";
import { openAkeStore, openAkeTables, type AkeStore, type AkeTables } from "./store";

/**
 * Ake への記録
 *
 * MOQT DevTools のページでだけ動かす。閲覧ページ (session-history) はこのモジュールを
 * 使わず、reader.ts から同じストアを読む。
 */

/** 接続が無い状態がこの時間続いたらセッションを閉じる (ミリ秒) */
const SESSION_IDLE_CLOSE_MS = 30_000;

/** セッションが閉じている間に溜めるログの上限 */
const MAX_PENDING_LOGS = 1000;

/** 統計を記録する間隔 (ミリ秒) */
const STATS_INTERVAL_MS = 1000;

/** セッションの heartbeat を記録する間隔 (ミリ秒) */
const HEARTBEAT_INTERVAL_MS = 5000;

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
  /** 記録中のセッションが開いているか */
  readonly sessionOpen: boolean;
}

/** 保存状態の signal */
export const akeRecorderState = signal<AkeRecorderState>({
  status: "idle",
  error: null,
  statsRows: 0,
  logRows: 0,
  sessionRows: 0,
  droppedRows: 0,
  sessionOpen: false,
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
let pageHideHandler: ((event: PageTransitionEvent) => void) | null = null;
let unsubscribeLog: (() => void) | null = null;

let storedStatsSequence = 0;
let storedLogSequence = 0;
let storedSessionSequence = 0;
let storedStatsRows = 0;
let storedLogRows = 0;
let storedSessionRows = 0;
let previousActive = false;
/** 記録中のセッションが開いているか。閉じた後も同じページで再開できる */
let sessionOpen = false;
/** 最後に Publisher または Subscriber が接続していた時刻 */
let lastActiveAt = 0;

/** 開く前と、セッションが閉じている間に追加されたログを溜める */
const pendingLogs: LogEntry[] = [];

/**
 * Ake に統計とログを保存し始める
 *
 * Publisher または Subscriber の実行を開始するときに呼ぶ。ページを開いただけでは
 * 呼ばず、Ake のストアも作らない。最初の呼び出しでストアを開いてセッションを始める。
 * 2 回目以降は、セッションが閉じていれば同じセッションを再開し、開いていれば何もしない。
 * ストアを開けなかった場合は状態をエラーにし、次の実行開始で再試行する。
 */
export async function activateAkeRecorder(): Promise<void> {
  if (started) {
    // ストアを開いている途中や、セッションが開いているときは何もしない
    reopenSession();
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
    if (tables === null || !sessionOpen) {
      bufferPendingLog(entry);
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
    holdSessionLock(sessionId);
    sessionOpen = true;
    lastActiveAt = Date.now();
    updateState({ status: "ready", sessionOpen: true });
    appendSessionRow("start");
    flushPendingLogs();

    setInterval(recordStats, STATS_INTERVAL_MS);
    setInterval(() => {
      if (sessionOpen) {
        appendSessionRow("heartbeat");
      }
    }, HEARTBEAT_INTERVAL_MS);

    pageHideHandler = (event) => {
      // bfcache へ入るときはページが戻る可能性があるため close を書かない。戻った後に
      // heartbeat が再開すれば、同じセッションのまま記録を続けられる
      if (!event.persisted && sessionOpen) {
        appendSessionRow("close");
        sessionOpen = false;
        updateState({ sessionOpen: false });
      }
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
    sessionOpen = false;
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
    updateState({ status: "error", error: describeError(error), sessionOpen: false });
    console.warn("failed to open Ake store", error);
  }
}

/** セッションが開いていない間に追加されたログを溜める */
function bufferPendingLog(entry: LogEntry): void {
  pendingLogs.push(entry);
  if (pendingLogs.length > MAX_PENDING_LOGS) {
    // 上限を超えた分は最古から捨てる。長く閉じたセッションでメモリを圧迫しないため
    pendingLogs.shift();
  }
}

/** 溜めているログを保存する */
function flushPendingLogs(): void {
  for (const entry of pendingLogs.splice(0)) {
    appendLogRow(entry);
  }
}

/**
 * 接続が無い状態が続いたのでセッションを閉じる
 *
 * close はページが生きている間に書いて確定を試みる。pagehide まで待つと、ページの
 * 破棄と commit が競合して close が残らないことがある
 */
function closeSession(): void {
  if (!sessionOpen) {
    return;
  }
  appendSessionRow("close");
  sessionOpen = false;
  previousActive = false;
  updateState({ sessionOpen: false });
  tables?.stats.flush();
  tables?.logs.flush();
  tables?.sessions.flush();
  if (store !== null) {
    void store.commit().catch((error: unknown) => {
      updateState({ error: `Ake commit failed: ${describeError(error)}` });
      console.warn("Ake commit after idle close failed", error);
    });
  }
}

/**
 * 閉じているセッションを再開する
 *
 * 同じセッションに start を追記し、heartbeat とログの記録を再開する。ページを
 * 開いている間は 1 つのセッションとして扱うため、セッション ID は変えない
 */
function reopenSession(): void {
  if (tables === null || sessionOpen) {
    return;
  }
  sessionOpen = true;
  lastActiveAt = Date.now();
  updateState({ sessionOpen: true });
  appendSessionRow("start");
  flushPendingLogs();
}

/** ログを 1 件保存する */
function appendLogRow(entry: LogEntry): void {
  if (tables === null) {
    bufferPendingLog(entry);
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
    const sessionActive = isSessionActive(publisherStats.status, subscribers);
    if (sessionOpen) {
      if (sessionActive) {
        lastActiveAt = Date.now();
      } else if (Date.now() - lastActiveAt >= SESSION_IDLE_CLOSE_MS) {
        closeSession();
      }
    } else if (sessionActive) {
      // Publisher や Subscriber が接続したら、閉じていたセッションを再開する
      reopenSession();
    }
    if (!sessionOpen) {
      return;
    }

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
