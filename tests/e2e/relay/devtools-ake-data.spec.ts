import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { formatTrackNamespace } from "../../../src/fullTrackName";
import { expectAkeStore, expectNoAkeStore } from "../akeStorage";
import { DEVTOOLS_URL, SESSION_HISTORY_URL } from "../urls";
import { readDownloadBytes, readTarEntries } from "../tarArchive";
import { RELAY_TEST_TIMEOUT_MS, createTestNamespace, requireRelayUri } from "./support";

/**
 * 実リレーへ接続する devtools で、Ake への保存を始める条件と保存したデータを確かめる
 *
 * 保存は Publisher または Subscriber の実行を開始したときだけ始まる。SETUP だけでは
 * 始まらず、ページを開いただけでも始まらない。閲覧ページを開いただけでもストアを
 * 作らない。実際に保存されたデータを閲覧・削除できるところまで確かめる。
 *
 * 接続先は他の relay の spec と同じく `TEST_MOQT_URI` で渡す。未設定の環境では skip する。
 */

/** devtools の Publisher がダミー映像の Object を送り始めるまでの待ち */
const PUBLISH_START_TIMEOUT_MS = 30_000;

/** テスト全体の上限 (SETUP、配信開始、閲覧、削除を 1 本で確かめる) */
const TEST_TIMEOUT_MS = RELAY_TEST_TIMEOUT_MS * 3;

/** devtools の publisher の統計 (window.moqtDevTools.getPublisher()) の必要な部分 */
interface DevtoolsPublisherStats {
  status: string;
  objectsSent: number;
  framesEncoded: number;
}

/** devtools を実リレーへ向けて開き、publisher の URL パラメータを組み立てる */
async function openPublisherDevtools(context: BrowserContext, moqtUri: string): Promise<Page> {
  const page = await context.newPage();
  const params = new URLSearchParams({
    url: moqtUri,
    namespace: formatTrackNamespace(createTestNamespace()),
    mode: "publisher",
    codec: "vp8",
    resolution: "640x360",
    bitrate: "1000000",
    audioSource: "none",
  });
  await page.goto(`${DEVTOOLS_URL}?${params.toString()}`);

  await expect(page.getByTestId("moqt-uri")).toHaveValue(moqtUri);
  await expect(page.getByTestId("namespace-warning")).toHaveCount(0);

  return page;
}

/** デバッグパネルを開く */
async function openDebugPanel(page: Page): Promise<void> {
  await page.getByRole("button", { name: /^Debug/ }).click();

  await expect(page.getByTestId("debug-panel")).toBeVisible();
}

/** デバッグパネルを閉じる */
async function closeDebugPanel(page: Page): Promise<void> {
  await page.keyboard.press("Escape");

  await expect(page.getByTestId("debug-panel")).toHaveCount(0);
}

/** devtools の Publisher が Object を送り始めるまで待つ */
async function waitForPublisherSending(page: Page): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const api = (
            window as unknown as {
              moqtDevTools: { getPublisher(): DevtoolsPublisherStats };
            }
          ).moqtDevTools;
          const stats = api.getPublisher();
          return stats.status === "connected" && stats.objectsSent > 0 && stats.framesEncoded > 0;
        }),
      {
        message: "moqt-devtools の publisher がダミー映像の Object を送り始めるのを待つ",
        timeout: PUBLISH_START_TIMEOUT_MS,
      },
    )
    .toBe(true);
}

/** 記録側とは別のタブから、保存したセッションが見えることを確かめる */
async function waitForSavedSession(dataPage: Page): Promise<void> {
  // Ake の自動コミットは約 5 秒ごとに行われる。閲覧ページは自動更新しないため、
  // コミットされるまで Refresh を押して一覧に出ることを確かめる
  await expect(async () => {
    await dataPage.getByTestId("refresh-session-history").click();

    await expect(dataPage.getByTestId("session-item")).toHaveCount(1, { timeout: 1000 });
  }).toPass({ timeout: 30_000 });
}

test("Publisher は SETUP だけでは保存せず、Publish を開始してから保存したデータを閲覧できる", async ({
  browser,
}) => {
  test.setTimeout(TEST_TIMEOUT_MS);

  const moqtUri = requireRelayUri();
  if (moqtUri === null) {
    return;
  }

  const context = await browser.newContext();
  try {
    const page = await openPublisherDevtools(context, moqtUri);
    // 開いただけでは Ake のストアを作らない
    await openDebugPanel(page);

    await expect(page.getByTestId("ake-storage-status")).toContainText("Ake: Idle");

    await expectNoAkeStore(page);
    await closeDebugPanel(page);

    // SETUP だけでも保存は始まらない
    await page.getByTestId("publisher-setup-button").click();

    await expect(page.getByTestId("publisher-status-message")).toHaveText("Connected (SETUP only)");

    await openDebugPanel(page);

    await expect(page.getByTestId("ake-storage-status")).toContainText("Ake: Idle");

    await expectNoAkeStore(page);
    await closeDebugPanel(page);

    // Publish を開始すると保存が始まる
    await page.getByTestId("publisher-publish-button").click();
    await waitForPublisherSending(page);
    await openDebugPanel(page);

    await expect(page.getByTestId("ake-storage-status")).toContainText("Ake: Saving", {
      timeout: 15_000,
    });

    await expectAkeStore(page);

    await expect(page.getByTestId("ake-storage-status")).toContainText(/Stats: [1-9]/, {
      timeout: 15_000,
    });
    await expect(page.getByTestId("ake-storage-status")).toContainText(/Logs: [1-9]/);

    const dataPage = await context.newPage();
    await dataPage.goto(SESSION_HISTORY_URL);
    await waitForSavedSession(dataPage);

    await expect(dataPage.getByTestId("download-session")).toBeEnabled({ timeout: 15_000 });

    // ダウンロードした Iceberg の tar が無圧縮で、統計とログのテーブルが入っている
    const [download] = await Promise.all([
      dataPage.waitForEvent("download"),
      dataPage.getByTestId("download-session").click(),
    ]);

    expect(download.suggestedFilename()).toMatch(/\.tar$/u);

    const entries = readTarEntries(await readDownloadBytes(download));
    for (const table of ["moqt_stats", "moqt_debug_logs", "moqt_sessions"]) {
      expect(
        entries.has(`tables/${table}/metadata/v1.metadata.json`),
        `${table} の metadata.json が tar にある`,
      ).toBe(true);
    }
    for (const table of ["moqt_stats", "moqt_debug_logs"]) {
      expect(
        [...entries.keys()].some(
          (path) => path.startsWith(`tables/${table}/data/`) && path.endsWith(".parquet"),
        ),
        `${table} の Parquet が tar にある`,
      ).toBe(true);
    }

    // デバッグログと統計を閲覧ページのタブで読める
    await dataPage.getByRole("tab", { name: "Debug Logs" }).click();

    await expect(dataPage.getByTestId("stored-log-row").first()).toBeVisible({ timeout: 15_000 });

    await dataPage.getByRole("tab", { name: "Statistics" }).click();

    await expect(dataPage.getByRole("button", { name: "Show" }).first()).toBeVisible({
      timeout: 15_000,
    });
  } finally {
    await context.close();
  }
});

test("Subscriber を開始したときだけ Ake への保存が始まる", async ({ browser }) => {
  test.setTimeout(RELAY_TEST_TIMEOUT_MS);

  const moqtUri = requireRelayUri();
  if (moqtUri === null) {
    return;
  }

  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    const params = new URLSearchParams({
      url: moqtUri,
      namespace: formatTrackNamespace(createTestNamespace()),
      mode: "subscriber",
      codec: "vp8",
      audioSource: "none",
    });
    await page.goto(`${DEVTOOLS_URL}?${params.toString()}`);

    await expect(page.getByTestId("moqt-uri")).toHaveValue(moqtUri);
    await expect(page.getByTestId("namespace-warning")).toHaveCount(0);

    // 開いただけでは保存を始めない
    await openDebugPanel(page);

    await expect(page.getByTestId("ake-storage-status")).toContainText("Ake: Idle");

    await expectNoAkeStore(page);
    await closeDebugPanel(page);

    // Subscribe を開始すると、接続と購読の前に保存が始まる
    await page.getByTestId("subscriber-subscribe-button").click();
    await openDebugPanel(page);

    await expect(page.getByTestId("ake-storage-status")).toContainText("Ake: Saving", {
      timeout: 15_000,
    });

    await expectAkeStore(page);
  } finally {
    await context.close();
  }
});

/** 削除は保存済みの行を消すだけで、別タブからの統計や heartbeat の追記は止めない */
async function saveSessionAndClosePublisher(dataPage: Page, moqtUri: string): Promise<string> {
  const publisherPage = await openPublisherDevtools(dataPage.context(), moqtUri);
  await publisherPage.getByTestId("publisher-publish-button").click();
  await waitForPublisherSending(publisherPage);
  await openDebugPanel(publisherPage);

  const status = publisherPage.getByTestId("ake-storage-status");
  await expect(status).toContainText("Ake: Saving", { timeout: 15_000 });
  await expect(status).toContainText(/Stats: [1-9]/, { timeout: 15_000 });
  await waitForSavedSession(dataPage);
  const sessionId = await dataPage.getByTestId("session-item").getAttribute("data-session-id");
  if (!sessionId) {
    throw new Error("Missing data-session-id on the saved session");
  }

  // タブを閉じても最後の heartbeat が新しいうちは一覧で Live と判定され得る。
  // 表示や固定時間ではなく、記録中に保持していた Web Lock が解放されたことを確かめる。
  const holdsSessionLock = () =>
    dataPage.evaluate(async (name) => {
      const { held } = await navigator.locks.query();
      return (held ?? []).some((lock) => lock.name === name);
    }, `moqt-devtools-session:${sessionId}`);
  await expect.poll(holdsSessionLock, { message: `記録中の ${sessionId} のロック` }).toBe(true);
  await publisherPage.close();
  await expect.poll(holdsSessionLock, { message: `${sessionId} のロックの解放` }).toBe(false);
  return sessionId;
}

/** 一覧の更新漏れと保存行の残存を区別する。統計やログの内容はタブから取り出さない */
async function readSavedRows(dataPage: Page, sessionId: string) {
  return dataPage.evaluate(async (id) => {
    const readerUrl = "/src/ake/reader.ts";
    const reader = (await import(readerUrl)) as typeof import("../../../devtools/src/ake/reader");
    const { stats, logs, sessions } = await reader.readSessionArchiveData(id);
    const latest = sessions.at(-1);
    return {
      stats: stats.length,
      logs: logs.length,
      sessions: sessions.length,
      lastEvent: latest?.event,
      lastSequence: latest?.sequence,
    };
  }, sessionId);
}

/** 削除操作そのものによる一覧の更新と、対象の 3 テーブルからの削除を確かめる */
async function deleteSavedData(
  dataPage: Page,
  sessionId: string,
  button: "delete-session" | "delete-all-data",
): Promise<void> {
  const before = await readSavedRows(dataPage, sessionId);
  console.log(`Ake の削除前 (${button}) 対象 ${sessionId}`, before);
  expect(before.sessions, `削除前に ${sessionId} が保存されている`).toBeGreaterThan(0);
  await dataPage.getByTestId(button).click();
  await expect(dataPage.getByTestId("confirm-dialog")).toBeVisible();
  await dataPage.getByTestId("confirm-delete").click();

  // 手動で更新せず、削除処理による一覧の更新を待つ。失敗した場合も判定を残したまま、
  // 一覧に残った ID とストアに残った行をそれぞれ記録する。
  const sessionItems = dataPage.getByTestId("session-item");
  await expect.soft(sessionItems).toHaveCount(0, { timeout: 10_000 });
  const remainingIds = await sessionItems.evaluateAll((items) =>
    items.map(({ dataset: { sessionId: remainingId } }) => remainingId),
  );
  console.log(`Ake の削除後 (${button}) 一覧に残った ID`, remainingIds);
  const after = await readSavedRows(dataPage, sessionId);
  console.log(`Ake の削除後 (${button}) 対象 ${sessionId}`, after);
  await expect(dataPage.getByTestId("session-history-action-error")).toHaveCount(0);
  await expect(dataPage.getByTestId("session-history-error")).toHaveCount(0);
  expect(after).toMatchObject({ stats: 0, logs: 0, sessions: 0 });
  await expect(dataPage.getByTestId("session-history-page")).toContainText("No saved sessions yet");
}

test("保存したセッションと全データを削除できる", async ({ page: dataPage }) => {
  test.setTimeout(TEST_TIMEOUT_MS);

  const moqtUri = requireRelayUri();
  if (moqtUri === null) {
    return;
  }

  await dataPage.goto(SESSION_HISTORY_URL);
  const firstSessionId = await saveSessionAndClosePublisher(dataPage, moqtUri);
  await deleteSavedData(dataPage, firstSessionId, "delete-session");
  await expectAkeStore(dataPage);

  // 同じストアに新しいセッションを保存し、今度はストアごと削除する。
  const secondSessionId = await saveSessionAndClosePublisher(dataPage, moqtUri);
  expect(secondSessionId).not.toBe(firstSessionId);
  await deleteSavedData(dataPage, secondSessionId, "delete-all-data");
  await expectNoAkeStore(dataPage);
});
