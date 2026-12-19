import { test, expect } from "@playwright/test";
import { SHAKA_PLAYER_URL } from "./urls";

// shaka-player アプリの UI テスト。
// shaka のビルドが無い環境でも、フォームの検証と URL 共有は動く。
test("shaka-player の接続フォームを検証する", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(SHAKA_PLAYER_URL);

  await expect(page.getByRole("heading", { name: "Shaka Player" })).toBeVisible();
  await expect(page.getByTestId("shaka-version")).toContainText(/^v/);
  await expect(page.getByTestId("shaka-version-link")).toHaveAttribute(
    "href",
    /shaka-project\/shaka-player\/releases\/tag\/v/,
  );
  await expect(page.getByTestId("version").locator("option", { hasText: "draft-23" })).toHaveCount(
    1,
  );

  // 空の relay URL は shaka の有無より先に入力検証で止まる
  await page.getByTestId("load").click();
  await expect(page.getByTestId("error")).toContainText("relay URL is empty");

  // relay URL だけでは namespace が無いため開始できない
  await page.getByTestId("relay-url").fill("moqt://example.com/");
  // おめめボタンは表示だけを切り替え、値は変えない。
  // パスワード input は使わず、scheme と port を残した *** 表示にする
  await expect(page.getByTestId("relay-url")).toHaveValue("moqt://example.com/");
  await page.getByTestId("relay-url-visibility").click();
  await expect(page.getByTestId("relay-url")).toHaveValue("moqt://***/");
  await expect(page.getByTestId("relay-url")).toHaveAttribute("readonly", "");
  await page.getByTestId("relay-url-visibility").click();
  await expect(page.getByTestId("relay-url")).toHaveValue("moqt://example.com/");
  await page.getByTestId("load").click();
  await expect(page.getByTestId("error")).toContainText("Track Namespace is empty");

  await page.getByTestId("namespace").fill("shaka-demo/abc123");
  // しきい値の初期値は 8 秒。不正な入力では接続せず、修正できる。
  const evictionGoal = page.getByLabel("Buffer Eviction Goal (seconds)");
  await expect(evictionGoal).toHaveValue("8");
  await evictionGoal.fill("0");
  await page.getByTestId("load").click();
  await expect(page.getByTestId("error")).toContainText("Buffer Eviction Goal");

  // 有効なしきい値へ戻したうえで、ClearKey の入力が不正なら relay へ接続せずに
  // 形式のエラーを返す。
  await evictionGoal.fill("12");
  const clearKeys = page.getByTestId("clear-keys");
  const clearKeyId = "01234567-89ab-cdef-0123-456789abcdef";
  const clearKey = "00112233445566778899aabbccddeeff";
  await clearKeys.getByTestId("clear-key-kid-0").fill("not-a-kid");
  await clearKeys.getByTestId("clear-key-key-0").fill("not-a-key");
  await page.getByTestId("load").click();

  await expect(page.getByTestId("error")).toContainText("invalid ClearKey key ID on row 1");

  await clearKeys.getByTestId("clear-key-kid-0").fill(clearKeyId);
  await clearKeys.getByTestId("clear-key-key-0").fill(clearKey);

  // Copy URL は token と ClearKey の鍵を載せず、URL、namespace、変更したしきい値を共有する。
  await page.getByTestId("authorization-token").fill("secret-token");
  await page.getByTestId("copy-url").click();
  await expect(page.getByTestId("copy-url")).toHaveText("Copied!");
  const clipboard = await page.evaluate(() => navigator.clipboard.readText());
  expect(clipboard).toContain("url=moqt%3A%2F%2Fexample.com%2F");
  expect(clipboard).toContain("namespace=shaka-demo%2Fabc123");
  expect(clipboard).toContain("evictionGoal=12");
  expect(clipboard).not.toContain("secret-token");
  expect(clipboard).not.toContain("authorizationToken");
  expect(clipboard).not.toContain(clearKeyId);
  expect(clipboard).not.toContain(clearKey);
  expect(new URL(clipboard).searchParams.has("clearKeys")).toBe(false);

  await page.goto(clipboard);

  await expect(evictionGoal).toHaveValue("12");
  await expect(clearKeys.getByTestId("clear-key-kid-0")).toHaveValue("");
  await expect(clearKeys.getByTestId("clear-key-key-0")).toHaveValue("");
});

// ClearKey の行追加と削除は Shaka Player のフォームでも同じ共通コンポーネントを使う。
// 削除で行が消え、最後の行を消すと空の表示になることを確認する。
test("shaka-player の ClearKey 欄は行を追加・削除できる", async ({ page }) => {
  await page.goto(SHAKA_PLAYER_URL);

  const clearKeys = page.getByTestId("clear-keys");
  await clearKeys.getByTestId("clear-key-add").click();
  await expect(clearKeys.getByTestId("clear-key-kid-1")).toBeVisible();
  await clearKeys.getByTestId("clear-key-remove-1").click();
  await expect(clearKeys.getByTestId("clear-key-kid-1")).toHaveCount(0);
  await clearKeys.getByTestId("clear-key-remove-0").click();
  await expect(clearKeys.getByText("No ClearKey keys.")).toBeVisible();
});

// devtools の shaka-player.html から Shaka Player の画面へ移動できること。
test("devtools の Shaka Player リンクで shaka アプリへ移動する", async ({ page }) => {
  await page.goto("/");
  const [shakaPage] = await Promise.all([
    page.context().waitForEvent("page"),
    page.getByRole("link", { name: "Shaka Player" }).click(),
  ]);
  await shakaPage.waitForLoadState("load");
  await expect(shakaPage).toHaveURL(/\/shaka-player\.html(?:\?.*)?$/);
  await expect(shakaPage.getByRole("heading", { name: "Shaka Player" })).toBeVisible();
});

// devtools の namespace-name 文字列 (ハイフン区切り) を、Shaka Player の
// namespace 入力 (スラッシュ区切り) に変換してリンクへ載せる。
test("devtools の namespace を Shaka のフィールド区切りに変換する", async ({ page }) => {
  await page.goto("/?url=moqt%3A%2F%2Fexample.com%2F&namespace=moqt-devtools-abc");
  const href = await page.getByTestId("shaka-player-link").getAttribute("href");
  expect(href).toContain("namespace=moqt%2Fdevtools%2Fabc");
});

// 候補プールに複数の MOQT URI があるときも、Shaka Player のリンクには
// 接続に使える URL を 1 つ載せる。
test("候補が複数あるとき Shaka Player のリンクに MOQT URI を載せる", async ({ page }) => {
  const candidates = ["moqt://relay-a.example:4443/", "moqt://relay-b.example:4443/"];
  const query = new URLSearchParams({
    urlCandidates: JSON.stringify(candidates),
    namespace: "moqt-devtools-abc",
  });
  await page.goto(`/?${query.toString()}`);
  const href = await page.getByTestId("shaka-player-link").getAttribute("href");
  if (href === null) {
    throw new Error("Shaka Player のリンクに href がありません");
  }
  const link = new URL(href, "http://localhost");
  expect(link.pathname).toBe("/shaka-player.html");
  expect(link.searchParams.get("url")).toBe(candidates[0]);
  expect(link.searchParams.get("namespace")).toBe("moqt/devtools/abc");
});
