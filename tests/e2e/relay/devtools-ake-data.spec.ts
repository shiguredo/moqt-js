import { expect, test, type Browser, type Page } from "@playwright/test";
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
async function openPublisherDevtools(
  browser: Browser,
  moqtUri: string,
): Promise<{ page: Page; context: Awaited<ReturnType<Browser["newContext"]>> }> {
  const context = await browser.newContext();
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

  return { page, context };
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

/** 閲覧ページを開き、セッションが一覧に出るまで Refresh を押す */
async function openDataPageWithSession(page: Page): Promise<Page> {
  const dataPage = await page.context().newPage();
  await dataPage.goto(SESSION_HISTORY_URL);

  // Ake の自動コミットは約 5 秒ごとに行われる。閲覧ページは自動更新しないため、
  // コミットされるまで Refresh を押して一覧に出ることを確かめる
  await expect(async () => {
    await dataPage.getByTestId("refresh-session-history").click();

    await expect(dataPage.getByTestId("session-item")).toHaveCount(1, { timeout: 1000 });
  }).toPass({ timeout: 30_000 });

  return dataPage;
}

test("Publisher は SETUP だけでは保存せず、Publish を開始してから保存したデータを閲覧できる", async ({
  browser,
}) => {
  test.setTimeout(TEST_TIMEOUT_MS);

  const moqtUri = requireRelayUri();
  if (moqtUri === null) {
    return;
  }

  const { page, context } = await openPublisherDevtools(browser, moqtUri);
  try {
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

    const dataPage = await openDataPageWithSession(page);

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

test("保存したセッションと全データを削除できる", async ({ browser }) => {
  test.setTimeout(TEST_TIMEOUT_MS);

  const moqtUri = requireRelayUri();
  if (moqtUri === null) {
    return;
  }

  const { page, context } = await openPublisherDevtools(browser, moqtUri);
  try {
    await page.getByTestId("publisher-publish-button").click();
    await waitForPublisherSending(page);
    await openDebugPanel(page);

    await expect(page.getByTestId("ake-storage-status")).toContainText("Ake: Saving", {
      timeout: 15_000,
    });
    await expect(page.getByTestId("ake-storage-status")).toContainText(/Stats: [1-9]/, {
      timeout: 15_000,
    });

    const dataPage = await openDataPageWithSession(page);
    await dataPage.getByTestId("delete-session").click();

    await expect(dataPage.getByTestId("confirm-dialog")).toBeVisible();

    await dataPage.getByTestId("confirm-delete").click();

    await expect(dataPage.getByTestId("session-item")).toHaveCount(0, { timeout: 10_000 });
    await expect(dataPage.getByTestId("session-history-page")).toContainText(
      "No saved sessions yet",
    );

    // 削除した後に新しいセッションを作り、全削除も確かめる
    await page.reload();
    await page.getByTestId("publisher-publish-button").click();
    await waitForPublisherSending(page);
    await openDebugPanel(page);

    await expect(page.getByTestId("ake-storage-status")).toContainText("Ake: Saving", {
      timeout: 15_000,
    });
    await expect(page.getByTestId("ake-storage-status")).toContainText(/Stats: [1-9]/, {
      timeout: 15_000,
    });

    await expect(async () => {
      await dataPage.getByTestId("refresh-session-history").click();

      await expect(dataPage.getByTestId("session-item")).toHaveCount(1, { timeout: 1000 });
    }).toPass({ timeout: 30_000 });

    // 記録側のタブがストアを開いたままだと全削除できないため、コミットを確認してから閉じる
    await page.close();
    await dataPage.waitForTimeout(500);

    await dataPage.getByTestId("delete-all-data").click();

    await expect(dataPage.getByTestId("confirm-dialog")).toBeVisible();

    await dataPage.getByTestId("confirm-delete").click();

    await expect(dataPage.getByTestId("session-item")).toHaveCount(0, { timeout: 10_000 });
    await expect(dataPage.getByTestId("session-history-page")).toContainText(
      "No saved sessions yet",
    );
  } finally {
    await context.close();
  }
});
