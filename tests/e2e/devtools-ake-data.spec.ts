import { expect, test, type Page } from "@playwright/test";
import { expectAkeStore, expectNoAkeStore } from "./akeStorage";
import { DEVTOOLS_URL, SESSION_HISTORY_URL } from "./urls";
import { readDownloadBytes, readTarEntries } from "./tarArchive";

// Ake への保存を始める条件を確かめる。
//
// 保存は Publisher または Subscriber の実行を開始したときだけ始める。ページを開いた
// だけ、Session History を開いただけ、入力の検証で開始に失敗しただけでは、Ake の
// ストアを作らない。実リレーへ接続して保存と閲覧を確かめるテストは relay/ に置く。

/** デバッグパネルを開く */
async function openDebugPanel(page: Page): Promise<void> {
  await page.getByRole("button", { name: /^Debug/ }).click();

  await expect(page.getByTestId("debug-panel")).toBeVisible();
}

test("デバッグパネルの開閉で本文のレイアウトが動かない", async ({ page }) => {
  await page.goto(DEVTOOLS_URL);
  const heading = page.locator("h1");
  const before = await heading.boundingBox();

  expect(before).not.toBeNull();

  await page.getByRole("button", { name: /^Debug/ }).click();

  await expect(page.getByTestId("debug-panel")).toBeVisible();

  const whileOpen = await heading.boundingBox();

  expect(whileOpen).toEqual(before);

  await page.getByRole("button", { name: /^Debug/ }).click();

  await expect(page.getByTestId("debug-panel")).toHaveCount(0);

  const after = await heading.boundingBox();

  expect(after).toEqual(before);
});

test("MOQT DevTools を開いただけでは Ake のストアを作らない", async ({ page }) => {
  await page.goto(DEVTOOLS_URL);
  // 接続していないので保存は始まらない。デバッグパネルは待機中を表示する
  await openDebugPanel(page);

  await expect(page.getByTestId("ake-storage-status")).toContainText("Ake: Idle");

  await expectNoAkeStore(page);

  // 少し待っても、ページの読み込みを契機に保存が始まらないことを確かめる
  await page.waitForTimeout(1500);

  await expect(page.getByTestId("ake-storage-status")).toContainText("Ake: Idle");

  await expectNoAkeStore(page);
});

test("Session History を開いただけでは Ake のストアを作らない", async ({ page }) => {
  await page.goto(SESSION_HISTORY_URL);

  await expect(page.getByTestId("session-history-page")).toContainText("No saved sessions yet");

  await expectNoAkeStore(page);

  // 一覧を読み直しても、存在しないストアを作らない
  await page.getByTestId("refresh-session-history").click();

  await expect(page.getByTestId("session-history-page")).toContainText("No saved sessions yet");

  await expectNoAkeStore(page);
});

test("開始の入力が不正なだけでは Ake のストアを作らない", async ({ page }) => {
  await page.goto(DEVTOOLS_URL);
  // 解析できない Namespace はネットワーク接続より前に拒否される
  await page.getByTestId("namespace").fill("invalid/namespace");

  await expect(page.getByTestId("namespace-warning")).toBeVisible();

  await page.getByTestId("publisher-publish-button").click();

  await expect(page.getByTestId("publisher-status-message")).toHaveText(/^Failed:/);

  await page.getByTestId("subscriber-subscribe-button").click();

  await expect(page.getByTestId("subscriber-status-message").nth(0)).toHaveText(/^Failed:/);

  // 開始の操作はしたが、実行には進んでいないため保存は始まらない
  await openDebugPanel(page);

  await expect(page.getByTestId("ake-storage-status")).toContainText("Ake: Idle");

  await expectNoAkeStore(page);
});

test("記録中のページが Web Lock を保持しているセッションは heartbeat が古くても Idle と表示する", async ({
  page,
}) => {
  test.setTimeout(60_000);

  await page.goto(DEVTOOLS_URL);

  const sessionId = "9c1f2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b";
  const lockName = `moqt-devtools-session:${sessionId}`;

  // 背景タブで heartbeat が間引かれ、最後の heartbeat が 15 秒より古くなったセッションを
  // 書き込む。記録中のページを模して Web Lock を保持し、ページが生きていることを表す
  await page.evaluate(
    async ({ targetSessionId, targetLockName }) => {
      const storeModuleUrl = "/src/ake/store.ts";
      const storeModule = (await import(storeModuleUrl)) as {
        openAkeStore: () => Promise<{
          commit(): Promise<void>;
          close(): Promise<void>;
        }>;
        openAkeTables: (store: unknown) => Promise<{
          sessions: { appendJson(text: string): void };
        }>;
      };
      const store = await storeModule.openAkeStore();
      try {
        const tables = await storeModule.openAkeTables(store);
        const recordedAt = Date.now() - 60_000;
        tables.sessions.appendJson(
          JSON.stringify({
            recorded_at: recordedAt,
            session_id: targetSessionId,
            sequence: 0,
            app: "moqt-devtools",
            event: "heartbeat",
            stats_rows: 0,
            log_rows: 0,
            subscriber_count: 0,
            active: false,
            connected_subscriber_count: 0,
            started_at: recordedAt,
          }),
        );
        await store.commit();
      } finally {
        await store.close();
      }
      // callback の promise を解決せず、ページが閉じるまでロックを保持する
      void navigator.locks.request(targetLockName, () => new Promise<void>(() => {}));
    },
    { targetSessionId: sessionId, targetLockName: lockName },
  );

  // ロックを取得してから閲覧ページを開く
  await expect
    .poll(async () =>
      page.evaluate(async (name) => {
        const snapshot = await navigator.locks.query();
        return (snapshot.held ?? []).some((lock) => lock.name === name);
      }, lockName),
    )
    .toBe(true);

  const dataPage = await page.context().newPage();

  try {
    await dataPage.goto(SESSION_HISTORY_URL);

    const item = dataPage.locator(`[data-session-id="${sessionId}"]`);

    await expect(item).toHaveCount(1, { timeout: 15_000 });

    // heartbeat は 15 秒より古いが、記録中のページがロックを保持しているので
    // Interrupted にせず、接続が無い Idle のままにする
    await expect(item).toContainText("Idle");
    await expect(item).not.toContainText("Interrupted");
  } finally {
    await dataPage.close();
  }
});

test("一覧に表示できない古いセッションを Purge で削除できる", async ({ page }) => {
  test.setTimeout(60_000);

  await page.goto(SESSION_HISTORY_URL);

  const sessionId = "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d";

  // active を持たない旧形式のセッションの行を書き込む。一覧には表示されないが、
  // ストレージには残るため Purge で削除できる
  await page.evaluate(async (targetSessionId) => {
    const storeModuleUrl = "/src/ake/store.ts";
    const storeModule = (await import(storeModuleUrl)) as {
      openAkeStore: () => Promise<{
        commit(): Promise<void>;
        close(): Promise<void>;
      }>;
      openAkeTables: (store: unknown) => Promise<{
        sessions: { appendJson(text: string): void };
      }>;
    };
    const store = await storeModule.openAkeStore();
    try {
      const tables = await storeModule.openAkeTables(store);
      const recordedAt = Date.now() - 60_000;
      tables.sessions.appendJson(
        JSON.stringify({
          recorded_at: recordedAt,
          session_id: targetSessionId,
          sequence: 0,
          app: "moqt-devtools",
          event: "start",
          stats_rows: 1,
          log_rows: 1,
          subscriber_count: 0,
          started_at: recordedAt,
        }),
      );
      await store.commit();
    } finally {
      await store.close();
    }
  }, sessionId);

  await page.getByTestId("refresh-session-history").click();

  await expect(page.getByTestId("session-history-page")).toContainText("No saved sessions yet");
  await expect(page.getByTestId("purge-old-data")).toBeEnabled();

  await page.getByTestId("purge-old-data").click();
  await expect(page.getByTestId("confirm-dialog")).toBeVisible();
  await page.getByTestId("confirm-delete").click();

  await expect(page.getByTestId("session-history-notice")).toContainText("Purged");
  await expect(page.getByTestId("session-history-page")).toContainText("No saved sessions yet");
  // 表示中のセッションが無いので、ストアごと削除されて容量が空く
  await expectNoAkeStore(page);
});

test("一覧に表示できるセッションを残して古いセッションだけを Purge で削除できる", async ({
  page,
}) => {
  test.setTimeout(60_000);

  await page.goto(SESSION_HISTORY_URL);

  const validSessionId = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
  const oldSessionId = "8f9a0b1c-2d3e-4f5a-8b6c-7d8e9f0a1b2c";

  // 表示できるセッションと、active を持たない旧形式のセッションを 1 つずつ書き込む
  await page.evaluate(
    async ({ validId, oldId }) => {
      const storeModuleUrl = "/src/ake/store.ts";
      const storeModule = (await import(storeModuleUrl)) as {
        openAkeStore: () => Promise<{
          commit(): Promise<void>;
          close(): Promise<void>;
        }>;
        openAkeTables: (store: unknown) => Promise<{
          stats: { appendJson(text: string): void };
          logs: { appendJson(text: string): void };
          sessions: { appendJson(text: string): void };
        }>;
      };
      const store = await storeModule.openAkeStore();
      try {
        const tables = await storeModule.openAkeTables(store);
        const recordedAt = Date.now() - 1_000;
        const connection = {
          url: "moqt://example.com",
          mode: "publisher",
          codec: "vp8",
          resolution: "640x360",
          audioCodec: "none",
          packaging: "loc",
        };
        const statsRow = (sessionId: string): string =>
          JSON.stringify({
            recorded_at: recordedAt,
            session_id: sessionId,
            sequence: 0,
            app: "moqt-devtools",
            subscriber_count: 0,
            warning_count: 0,
            connection,
            publisher: null,
            subscribers: [],
          });
        const logRow = (sessionId: string, message: string): string =>
          JSON.stringify({
            recorded_at: recordedAt,
            session_id: sessionId,
            sequence: 0,
            app: "moqt-devtools",
            level: "info",
            message,
          });

        tables.sessions.appendJson(
          JSON.stringify({
            recorded_at: recordedAt,
            session_id: validId,
            sequence: 0,
            app: "moqt-devtools",
            event: "start",
            stats_rows: 1,
            log_rows: 1,
            subscriber_count: 0,
            active: false,
            connected_subscriber_count: 0,
            started_at: recordedAt,
          }),
        );
        tables.stats.appendJson(statsRow(validId));
        tables.logs.appendJson(logRow(validId, "valid"));

        tables.sessions.appendJson(
          JSON.stringify({
            recorded_at: recordedAt,
            session_id: oldId,
            sequence: 0,
            app: "moqt-devtools",
            event: "start",
            stats_rows: 1,
            log_rows: 1,
            subscriber_count: 0,
            started_at: recordedAt,
          }),
        );
        tables.stats.appendJson(statsRow(oldId));
        tables.logs.appendJson(logRow(oldId, "old"));
        await store.commit();
      } finally {
        await store.close();
      }
    },
    { validId: validSessionId, oldId: oldSessionId },
  );

  await page.getByTestId("refresh-session-history").click();

  await expect(page.getByTestId("session-item")).toHaveCount(1);
  await expect(page.locator(`[data-session-id="${validSessionId}"]`)).toHaveCount(1);

  await page.getByTestId("purge-old-data").click();
  await expect(page.getByTestId("confirm-dialog")).toBeVisible();
  await page.getByTestId("confirm-delete").click();

  await expect(page.getByTestId("session-history-notice")).toContainText("Purged");
  await expect(page.getByTestId("session-item")).toHaveCount(1);
  await expect(page.locator(`[data-session-id="${validSessionId}"]`)).toHaveCount(1);
  await expectAkeStore(page);

  // 別のタブでストアを開き、古いセッションの行だけが消えて表示中のセッションが残ることを確かめる。
  // 閲覧ページ自身は読み込みでストアを開くため、ストアを開かない MOQT DevTools を使う
  const inspectPage = await page.context().newPage();
  try {
    await inspectPage.goto(DEVTOOLS_URL);
    const remainingSessionIds = await inspectPage.evaluate(async () => {
      const storeModuleUrl = "/src/ake/store.ts";
      const storeModule = (await import(storeModuleUrl)) as {
        openAkeStore: () => Promise<{
          read(tableName: string): Promise<readonly Record<string, unknown>[]>;
          close(): Promise<void>;
        }>;
        openAkeTables: (store: unknown) => Promise<unknown>;
      };
      const store = await storeModule.openAkeStore();
      try {
        await storeModule.openAkeTables(store);
        const readSessionIds = async (tableName: string): Promise<string[]> => {
          const rows = await store.read(tableName);
          return [...new Set(rows.map((row) => String(row.session_id)))].sort();
        };
        return {
          stats: await readSessionIds("moqt_stats"),
          logs: await readSessionIds("moqt_debug_logs"),
          sessions: await readSessionIds("moqt_sessions"),
        };
      } finally {
        await store.close();
      }
    });
    expect(remainingSessionIds).toEqual({
      stats: [validSessionId],
      logs: [validSessionId],
      sessions: [validSessionId],
    });
  } finally {
    await inspectPage.close();
  }
});

/** 書き出した Iceberg の metadata.json の必要な部分 */
interface IcebergMetadata {
  readonly "format-version": number;
  readonly location: string;
  readonly snapshots: readonly {
    readonly "manifest-list": string;
    readonly summary: Readonly<Record<string, string>>;
  }[];
}

/** tar の中からテーブルの metadata.json を読む */
function readIcebergMetadata(
  entries: ReadonlyMap<string, Uint8Array>,
  table: string,
): IcebergMetadata {
  const bytes = entries.get(`tables/${table}/metadata/v1.metadata.json`);

  expect(bytes, `${table} の metadata.json が tar にある`).not.toBeUndefined();

  if (bytes === undefined) {
    throw new Error(`metadata.json が無い: table=${table}`);
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as IcebergMetadata;
}

/** tar に入っている Iceberg のテーブル名を集める */
function tableNamesOf(entries: ReadonlyMap<string, Uint8Array>): string[] {
  const tableNames = new Set<string>();
  for (const path of entries.keys()) {
    const match = /^tables\/([^/]+)\//u.exec(path);
    if (match === null || match[1] === undefined) {
      throw new Error(`tar のエントリーがテーブルのディレクトリにない: path=${path}`);
    }
    tableNames.add(match[1]);
  }
  return [...tableNames].sort();
}

test("選択したセッションを無圧縮 tar の Iceberg テーブルとしてダウンロードできる", async ({
  page,
}) => {
  test.setTimeout(120_000);

  const sessionA = "0f3c2a1b-4d5e-4f60-8a7b-9c8d7e6f5a4b";
  const sessionB = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

  await page.goto(DEVTOOLS_URL);

  await expect(page.getByTestId("moqt-uri")).toBeVisible();

  // 実リレーなしで確かめるため、アプリと同じ Ake のストアへ 2 セッション分の行を
  // 実ストレージへ書き込む。セッション A は統計・ログ・セッションの 3 テーブル、
  // セッション B はセッションの行だけを持つ
  await page.evaluate(
    async ({ firstSessionId, secondSessionId }) => {
      // リテラルの import にすると、このファイルを型検査するときにパスを解決しようとする。
      // devtools の Vite が配信する URL であり、テストの TypeScript からは見えない
      const storeModuleUrl = "/src/ake/store.ts";
      const storeModule = (await import(storeModuleUrl)) as {
        openAkeStore: () => Promise<{
          commit(): Promise<void>;
          close(): Promise<void>;
        }>;
        openAkeTables: (store: unknown) => Promise<{
          stats: { appendJson(text: string): void };
          logs: { appendJson(text: string): void };
          sessions: { appendJson(text: string): void };
        }>;
      };
      const store = await storeModule.openAkeStore();
      try {
        const tables = await storeModule.openAkeTables(store);
        const baseTime = Date.now() - 60_000;
        const connection = {
          url: "moqt://example.com",
          mode: "publisher",
          codec: "vp8",
          resolution: "640x360",
          audioCodec: "none",
          packaging: "loc",
        };
        for (const sequence of [0, 1]) {
          tables.stats.appendJson(
            JSON.stringify({
              recorded_at: baseTime + 1_000 + sequence * 1_000,
              session_id: firstSessionId,
              sequence,
              app: "moqt-devtools",
              publisher_status: "connected",
              subscriber_count: 0,
              warning_count: 0,
              connection,
              publisher: null,
              subscribers: [],
            }),
          );
          tables.logs.appendJson(
            JSON.stringify({
              recorded_at: baseTime + 500 + sequence * 1_000,
              session_id: firstSessionId,
              sequence,
              app: "moqt-devtools",
              level: "info",
              source: "test",
              message: `Session A log ${sequence}`,
            }),
          );
        }
        tables.sessions.appendJson(
          JSON.stringify({
            recorded_at: baseTime,
            session_id: firstSessionId,
            sequence: 0,
            app: "moqt-devtools",
            event: "start",
            stats_rows: 2,
            log_rows: 2,
            publisher_status: "connected",
            subscriber_count: 0,
            active: true,
            connected_subscriber_count: 0,
            started_at: baseTime,
          }),
        );
        tables.sessions.appendJson(
          JSON.stringify({
            recorded_at: baseTime + 3_000,
            session_id: firstSessionId,
            sequence: 1,
            app: "moqt-devtools",
            event: "close",
            stats_rows: 2,
            log_rows: 2,
            publisher_status: "connected",
            subscriber_count: 0,
            active: true,
            connected_subscriber_count: 0,
            started_at: baseTime,
          }),
        );
        tables.sessions.appendJson(
          JSON.stringify({
            recorded_at: baseTime + 10_000,
            session_id: secondSessionId,
            sequence: 0,
            app: "moqt-devtools",
            event: "start",
            stats_rows: 0,
            log_rows: 0,
            subscriber_count: 0,
            active: false,
            connected_subscriber_count: 0,
            started_at: baseTime + 10_000,
          }),
        );
        await store.commit();
      } finally {
        await store.close();
      }
    },
    { firstSessionId: sessionA, secondSessionId: sessionB },
  );

  const dataPage = await page.context().newPage();

  try {
    await dataPage.goto(SESSION_HISTORY_URL);

    await expect(dataPage.getByTestId("session-item")).toHaveCount(2, { timeout: 15_000 });

    await dataPage.locator(`[data-session-id="${sessionA}"]`).click();

    await expect(dataPage.getByTestId("download-session")).toBeEnabled({ timeout: 15_000 });
    await expect(dataPage.getByTestId("download-session")).toHaveText("Download Iceberg tar");

    const [download] = await Promise.all([
      dataPage.waitForEvent("download"),
      dataPage.getByTestId("download-session").click(),
    ]);

    expect(download.suggestedFilename()).toMatch(/^moqt-devtools-0f3c2a1b-\d{8}T\d{6}Z\.tar$/u);

    const entries = readTarEntries(await readDownloadBytes(download));

    expect(tableNamesOf(entries)).toEqual(["moqt_debug_logs", "moqt_sessions", "moqt_stats"]);

    for (const [table, records] of [
      ["moqt_stats", "2"],
      ["moqt_debug_logs", "2"],
      ["moqt_sessions", "2"],
    ] as const) {
      const metadata = readIcebergMetadata(entries, table);

      expect(metadata["format-version"]).toBe(3);
      expect(metadata.location).toBe(`opfs://moqt-devtools/tables/${table}`);

      const metadataBytes = entries.get(`tables/${table}/metadata/v1.metadata.json`);

      expect(metadataBytes, `${table} の metadata.json を読める`).not.toBeUndefined();

      if (metadataBytes !== undefined) {
        expect(new TextDecoder().decode(metadataBytes)).not.toContain("opfs://moqt-devtools/v1");
      }

      const snapshot = metadata.snapshots.at(-1);

      expect(snapshot, `${table} のスナップショットがある`).not.toBeUndefined();

      if (snapshot !== undefined) {
        expect(snapshot.summary["total-records"]).toBe(records);

        const manifestListBytes = entries.get(
          snapshot["manifest-list"].replace("opfs://moqt-devtools/", ""),
        );

        expect(manifestListBytes, `${table} の manifest list が tar にある`).not.toBeUndefined();

        if (manifestListBytes !== undefined) {
          const manifestListText = new TextDecoder().decode(manifestListBytes);

          expect(manifestListText).toContain(`opfs://moqt-devtools/tables/${table}/metadata/`);
          expect(manifestListText).not.toContain("opfs://moqt-devtools/v1");
        }
      }
      const versionHint = entries.get(`tables/${table}/metadata/version-hint.text`);

      expect(versionHint, `${table} の version-hint.text がある`).not.toBeUndefined();

      if (versionHint !== undefined) {
        expect(new TextDecoder().decode(versionHint)).toBe("1");
      }
      const tableEntries = [...entries.keys()].filter((path) =>
        path.startsWith(`tables/${table}/`),
      );

      expect(tableEntries.some((path) => path.endsWith(".avro"))).toBe(true);

      // data manifest はデータファイルのパスを data/ に書き換えて持つ。DuckDB は
      // allow_moved_paths のときに /data/ 以降をテーブルの場所へ付け替える
      const dataManifestPath = tableEntries.find((path) =>
        /\/metadata\/[^/]+-m0-[^/]+\.avro$/u.test(path),
      );

      expect(dataManifestPath, `${table} のデータ manifest がある`).not.toBeUndefined();

      if (dataManifestPath !== undefined) {
        const manifestBytes = entries.get(dataManifestPath);

        expect(manifestBytes, `${table} のデータ manifest を読める`).not.toBeUndefined();

        if (manifestBytes !== undefined) {
          const manifestText = new TextDecoder().decode(manifestBytes);

          expect(manifestText).toContain(`opfs://moqt-devtools/tables/${table}/data/`);
          expect(manifestText).not.toContain(`opfs://moqt-devtools/tables/${table}/p/`);
        }
      }

      expect(tableEntries.some((path) => path.startsWith(`tables/${table}/p/`))).toBe(false);

      const dataPath = tableEntries.find(
        (path) => path.startsWith(`tables/${table}/data/`) && path.endsWith(".parquet"),
      );

      expect(dataPath, `${table} の Parquet がある`).not.toBeUndefined();

      if (dataPath !== undefined) {
        const parquet = entries.get(dataPath);

        expect(parquet, `${table} の Parquet を読める`).not.toBeUndefined();

        if (parquet !== undefined) {
          expect(new TextDecoder().decode(parquet.subarray(0, 4))).toBe("PAR1");
        }
      }
    }

    // 書き出し用の一時ストアは処理の後に残さない
    const leftoverDatabases = await dataPage.evaluate(async () => {
      const databases = await indexedDB.databases();
      return databases
        .map((database) => database.name ?? "")
        .filter((name) => name.startsWith("ake-moqt-devtools-export-"));
    });

    expect(leftoverDatabases).toEqual([]);

    // 統計もログも無いセッション B は、セッションの行だけを書き出す
    await dataPage.locator(`[data-session-id="${sessionB}"]`).click();

    await expect(dataPage.getByTestId("download-session")).toBeEnabled({ timeout: 15_000 });

    const [downloadB] = await Promise.all([
      dataPage.waitForEvent("download"),
      dataPage.getByTestId("download-session").click(),
    ]);

    expect(downloadB.suggestedFilename()).toMatch(/^moqt-devtools-1a2b3c4d-\d{8}T\d{6}Z\.tar$/u);

    const entriesB = readTarEntries(await readDownloadBytes(downloadB));

    expect(tableNamesOf(entriesB)).toEqual(["moqt_sessions"]);

    const metadataB = readIcebergMetadata(entriesB, "moqt_sessions");

    expect(metadataB.snapshots.at(-1)?.summary["total-records"]).toBe("1");
  } finally {
    await dataPage.close();
  }
});
