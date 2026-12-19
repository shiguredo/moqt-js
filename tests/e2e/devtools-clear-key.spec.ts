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

  // 2 行目を追加して別の KID を選択できる
  await page.getByTestId("clear-key-add").click();
  await page.getByTestId("clear-key-kid-1").fill(secondKid);
  await page.getByTestId("clear-key-key-1").fill(secondKey);
  await publisherKid.selectOption({ label: secondKid });
  await expect(publisherKid).toHaveValue(secondKidHex);

  // 選択中の行を削除すると、同じ KID の行が残っていないので選択は None に戻る
  await page.getByTestId("clear-key-remove-1").click();
  await expect(page.getByTestId("clear-key-kid-1")).toHaveCount(0);
  await expect(publisherKid).toHaveValue("");

  // 残った行を削除すると入力欄が無い状態になる
  await page.getByTestId("clear-key-remove-0").click();
  await expect(page.getByText("No ClearKey keys.")).toBeVisible();
});
