import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { DATA_DEVTOOLS_URL, DEVTOOLS_URL } from "./urls";

interface InjectedLog {
  readonly level: "info" | "warn" | "error" | "debug";
  readonly message: string;
  readonly data?: unknown;
  readonly payload?: readonly number[];
}

/** アプリが読み込んだモジュールの URL を探す */
async function moduleUrl(page: Page, pattern: RegExp): Promise<string> {
  return page.evaluate((patternSource) => {
    const regex = new RegExp(patternSource);
    const names = performance.getEntriesByType("resource").map((entry) => entry.name);
    const found = names.reverse().find((name) => regex.test(name));
    if (found === undefined) {
      throw new Error(`module was not loaded: ${patternSource}`);
    }
    return found;
  }, pattern.source);
}

/** 画面と同じモジュール実体からログを追加する */
async function addLog(page: Page, entry: InjectedLog): Promise<void> {
  const url = await moduleUrl(page, /\/src\/signals\/debugLog\.ts/);
  await page.evaluate(
    async ({ moduleUrl, log }) => {
      const debugLog = (await import(moduleUrl)) as {
        addLog: (
          level: InjectedLog["level"],
          message: string,
          data?: unknown,
          payload?: Uint8Array,
        ) => void;
      };
      debugLog.addLog(
        log.level,
        log.message,
        log.data,
        log.payload === undefined ? undefined : new Uint8Array(log.payload),
      );
    },
    { moduleUrl: url, log: entry },
  );
}

/** 統計の保存対象になるよう、Publisher の signal を接続中の値にする */
async function activatePublisherStats(page: Page): Promise<void> {
  const url = await moduleUrl(page, /\/src\/signals\/publisher\.ts/);
  await page.evaluate(async (moduleUrl) => {
    const publisher = (await import(moduleUrl)) as {
      pubStatus: { value: string };
      pubCodec: { value: string };
      framesEncoded: { value: number };
    };
    publisher.pubStatus.value = "connected";
    publisher.pubCodec.value = "vp8";
    publisher.framesEncoded.value = 1;
  }, url);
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

test("保存した統計とログを data-devtools で閲覧できる", async ({ page, context }) => {
  await page.goto(DEVTOOLS_URL);
  await page.getByRole("button", { name: /^Debug/ }).click();
  await expect(page.getByTestId("ake-storage-status")).toContainText("Ake: Saving", {
    timeout: 15_000,
  });

  await addLog(page, {
    level: "warn",
    message: "[publisher] ake-e2e-log cat=secret-token",
    data: { count: 123, nested: "cat=secret-token" },
    payload: [1, 2, 3],
  });
  await activatePublisherStats(page);

  await expect(page.getByTestId("ake-storage-status")).toContainText(/Stats: [1-9]/, {
    timeout: 15_000,
  });
  await expect(page.getByTestId("ake-storage-status")).toContainText(/Logs: [1-9]/);

  const dataPage = await context.newPage();
  await dataPage.goto(DATA_DEVTOOLS_URL);
  // Ake の自動コミットは約 5 秒ごとに行われる。閲覧ページは自動更新しないため、
  // コミットされるまで Refresh を押して一覧に出ることを確かめる
  await expect(async () => {
    await dataPage.getByTestId("refresh-saved-data").click();
    await expect(dataPage.getByTestId("session-item")).toHaveCount(1, { timeout: 1000 });
  }).toPass({ timeout: 20_000 });
  await expect(dataPage.getByTestId("download-session")).toBeEnabled({ timeout: 15_000 });

  const [download] = await Promise.all([
    dataPage.waitForEvent("download"),
    dataPage.getByTestId("download-session").click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^moqt-devtools-[0-9a-f]{8}\.jsonl$/);
  const downloadPath = await download.path();
  expect(downloadPath).not.toBeNull();
  if (downloadPath !== null) {
    const jsonl = await readFile(downloadPath, "utf8");
    expect(jsonl).toContain('"table":"moqt_stats"');
    expect(jsonl).toContain('"table":"moqt_debug_logs"');
    expect(jsonl).not.toContain("secret-token");
  }

  await dataPage.getByRole("tab", { name: "Debug Logs" }).click();
  const logRow = dataPage.getByTestId("stored-log-row");
  await expect(logRow).toHaveCount(1, { timeout: 15_000 });
  await expect(logRow).toContainText("ake-e2e-log");
  await expect(logRow).toContainText("cat=<redacted>");
  await expect(logRow).not.toContainText("secret-token");
  await logRow.locator("summary").click();
  await expect(logRow).toContainText('"count": 123');
  await expect(logRow).toContainText("AQID");

  await dataPage.getByRole("tab", { name: "Statistics" }).click();
  await expect(dataPage.getByRole("button", { name: "Show" }).first()).toBeVisible({
    timeout: 15_000,
  });
  await expect(dataPage.getByRole("tabpanel")).toContainText("connected");
});

test("保存したセッションと全データを削除できる", async ({ page, context }) => {
  await page.goto(DEVTOOLS_URL);
  await page.getByRole("button", { name: /^Debug/ }).click();
  await expect(page.getByTestId("ake-storage-status")).toContainText("Ake: Saving", {
    timeout: 15_000,
  });
  await addLog(page, { level: "info", message: "[publisher] delete-session-e2e" });

  const dataPage = await context.newPage();
  await dataPage.goto(DATA_DEVTOOLS_URL);
  await expect(async () => {
    await dataPage.getByTestId("refresh-saved-data").click();
    await expect(dataPage.getByTestId("session-item")).toHaveCount(1, { timeout: 1000 });
  }).toPass({ timeout: 20_000 });

  await dataPage.getByTestId("delete-session").click();
  await expect(dataPage.getByTestId("confirm-dialog")).toBeVisible();
  await dataPage.getByTestId("confirm-delete").click();
  await expect(dataPage.getByTestId("session-item")).toHaveCount(0, { timeout: 10_000 });
  await expect(dataPage.getByTestId("data-page")).toContainText("No saved sessions yet");

  // 削除した後に新しいセッションを作り、全削除も確かめる
  await page.reload();
  await page.getByRole("button", { name: /^Debug/ }).click();
  await expect(page.getByTestId("ake-storage-status")).toContainText("Ake: Saving", {
    timeout: 15_000,
  });
  await addLog(page, { level: "info", message: "[publisher] delete-all-e2e" });
  await expect(page.getByTestId("ake-storage-status")).toContainText(/Logs: [1-9]/);

  await expect(async () => {
    await dataPage.getByTestId("refresh-saved-data").click();
    await expect(dataPage.getByTestId("session-item")).toHaveCount(1, { timeout: 1000 });
  }).toPass({ timeout: 20_000 });

  // 記録側のタブがストアを開いたままだと全削除できないため、コミットを確認してから閉じる
  await page.close();
  await dataPage.waitForTimeout(500);

  await dataPage.getByTestId("delete-all-data").click();
  await expect(dataPage.getByTestId("confirm-dialog")).toBeVisible();
  await dataPage.getByTestId("confirm-delete").click();
  await expect(dataPage.getByTestId("session-item")).toHaveCount(0, { timeout: 10_000 });
  await expect(dataPage.getByTestId("data-page")).toContainText("No saved sessions yet");
});
