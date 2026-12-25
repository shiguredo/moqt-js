import { test, expect } from "@playwright/test";
import { DEVTOOLS_URL } from "./urls";

// ClearKey 欄の行追加・削除と Publisher KID の選択は、接続前の画面だけで確認できる。
// 入力途中の行編集で選択中の KID が無言で解除されないこと、行を削除したときだけ
// 選択が解除されることを固定する。
test("ClearKey 欄は複数の KID を追加・削除でき、Publisher KID の選択を編集途中に解除しない", async ({
  page,
}) => {
  await page.goto(DEVTOOLS_URL);
  await page.getByTestId("shaka-player-preset").selectOption("locmaf");

  const publisherKid = page.getByTestId("publisher-clear-key-kid");
  const firstKid = "01234567-89ab-cdef-0123-456789abcdef";
  const firstKidHex = "0123456789abcdef0123456789abcdef";
  const firstKey = "00112233445566778899aabbccddeeff";
  const secondKid = "fedcba98-7654-3210-fedc-ba9876543210";
  const secondKidHex = "fedcba9876543210fedcba9876543210";
  const secondKey = "ffeeddccbbaa99887766554433221100";
  const editedKid = "00000000-0000-0000-0000-000000000001";

  await expect(publisherKid).toHaveValue("");

  await page.getByTestId("clear-key-kid-0").fill(firstKid);
  await page.getByTestId("clear-key-key-0").fill(firstKey);
  await publisherKid.selectOption({ label: firstKid });

  await expect(publisherKid).toHaveValue(firstKidHex);

  // 鍵の入力途中で行が一時的に不正になっても、Publisher KID の選択は解除しない。
  // この状態のまま Publish すると接続前にエラーになる
  await page.getByTestId("clear-key-key-0").fill("invalid");

  await expect(publisherKid).toHaveValue(firstKidHex);
  await expect(page.getByText("The selected Publisher KID is unavailable")).toBeVisible();

  await page.getByTestId("clear-key-key-0").fill(firstKey);

  await expect(page.getByText("The selected Publisher KID is unavailable")).toBeHidden();

  // 選択していない行を削除しても、選択中の KID は維持される。別の行が未完成でも
  // 選択中の KID 自体は利用可能だが、Publish は全行を検証するため警告を出す
  await page.getByTestId("clear-key-add").click();
  await page.getByTestId("clear-key-kid-1").fill(secondKid);

  await expect(page.getByText("Some ClearKey rows are invalid")).toBeVisible();

  await page.getByTestId("clear-key-key-1").fill(secondKey);

  await expect(page.getByText("Some ClearKey rows are invalid")).toBeHidden();

  await page.getByTestId("clear-key-remove-1").click();

  await expect(publisherKid).toHaveValue(firstKidHex);

  // 2 行目を追加して別の KID を選択できる
  await page.getByTestId("clear-key-add").click();
  await page.getByTestId("clear-key-kid-1").fill(secondKid);
  await page.getByTestId("clear-key-key-1").fill(secondKey);
  await publisherKid.selectOption({ label: secondKid });

  await expect(publisherKid).toHaveValue(secondKidHex);

  // Packaging を LOC に変えると Publisher KID は暗号化に使われなくなる。選択が
  // 残ったまま無言で暗号化が外れないよう、警告を表示する
  await page.getByTestId("packaging").selectOption("loc");

  await expect(page.getByText("Publishing as LOC will not encrypt")).toBeVisible();

  // LOC では Publish は ClearKey を検証しないが、Subscriber は検証する。不正な行は
  // Subscribe の失敗として警告し、Publish の失敗と誤って表示しない
  await page.getByTestId("clear-key-key-1").fill("invalid");

  await expect(page.getByText("Subscribe will fail until every row has a valid KID")).toBeVisible();
  await expect(page.getByText("Publish will fail until every row has a valid KID")).toHaveCount(0);

  await page.getByTestId("clear-key-key-1").fill(secondKey);

  await expect(page.getByText("Subscribe will fail until every row has a valid KID")).toBeHidden();

  await page.getByTestId("packaging").selectOption("locmaf");

  await expect(page.getByText("Publishing as LOC will not encrypt")).toBeHidden();
  await expect(publisherKid).toHaveValue(secondKidHex);

  // 選択中の行を削除すると、同じ KID の行が残っていないので選択は None に戻る
  await page.getByTestId("clear-key-remove-1").click();

  await expect(page.getByTestId("clear-key-kid-1")).toHaveCount(0);
  await expect(publisherKid).toHaveValue("");

  // 選択中の行の KID を編集してから削除しても、残りの行に選択中の KID が無ければ
  // 選択を解除する
  await publisherKid.selectOption({ label: firstKid });

  await expect(publisherKid).toHaveValue(firstKidHex);

  await page.getByTestId("clear-key-kid-0").fill(editedKid);

  await expect(publisherKid).toHaveValue(firstKidHex);
  await expect(page.getByText("The selected Publisher KID is unavailable")).toBeVisible();

  await page.getByTestId("clear-key-remove-0").click();

  await expect(publisherKid).toHaveValue("");
  await expect(page.getByText("No ClearKey keys.")).toBeVisible();
});

// Subscriber は Publisher KID の選択や packaging に関係なく全行の ClearKey を検証する。
// 不正な行があれば Subscribe が失敗することを、subscriber 単独モードと both モードで固定する。
test("ClearKey 欄は Subscriber の行検証を画面に警告する", async ({ page }) => {
  const key = "00112233445566778899aabbccddeeff";
  const kid = "01234567-89ab-cdef-0123-456789abcdef";

  await page.goto(`${DEVTOOLS_URL}?mode=subscriber`);

  await expect(page.getByTestId("publisher-clear-key-kid")).toHaveCount(0);

  await page.getByTestId("clear-key-key-0").fill(key);

  await expect(page.getByText("Subscribe will fail until every row has a valid KID")).toBeVisible();

  await page.getByTestId("clear-key-kid-0").fill(kid);

  await expect(page.getByText("Subscribe will fail until every row has a valid KID")).toBeHidden();

  await page.goto(DEVTOOLS_URL);
  await page.getByTestId("clear-key-key-0").fill(key);

  await expect(page.getByText("Subscribe will fail until every row has a valid KID")).toBeVisible();
});

// サンプルボタンは値の準備を省くためのテスト用の入力である。空の行へ入り、
// Publisher の LOCMAF 暗号化にそのまま使えるよう KID の選択も合わせ、連打で
// 同じ行を増やさないことを固定する。
test("ClearKey 欄はサンプル値を入力でき、Publisher KID の選択も合わせる", async ({ page }) => {
  await page.goto(DEVTOOLS_URL);
  await page.getByTestId("shaka-player-preset").selectOption("locmaf");

  const publisherKid = page.getByTestId("publisher-clear-key-kid");

  await expect(publisherKid).toHaveValue("");

  await page.getByTestId("clear-key-use-sample").click();

  await expect(page.getByTestId("clear-key-kid-0")).toHaveValue(
    "01234567-89ab-cdef-0123-456789abcdef",
  );
  await expect(page.getByTestId("clear-key-key-0")).toHaveValue("00112233445566778899aabbccddeeff");
  await expect(publisherKid).toHaveValue("0123456789abcdef0123456789abcdef");

  // 同じ KID の行を二重に作らず、選択も保つ
  await page.getByTestId("clear-key-use-sample").click();

  await expect(page.getByTestId("clear-key-kid-1")).toHaveCount(0);
  await expect(publisherKid).toHaveValue("0123456789abcdef0123456789abcdef");
});
