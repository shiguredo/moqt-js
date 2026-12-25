import { test, expect } from "@playwright/test";
import { DEVTOOLS_URL } from "./urls";

// devtools の Publisher が持つ Shaka Player preset の UI テスト。設定を切り替えるだけで
// 配信は開始しないため、実リレーも映像 encoder も要らない。
test("Shaka Player preset の LOCMAF / H.265 が packaging / codec / audio を切り替える", async ({
  page,
}) => {
  await page.goto(DEVTOOLS_URL);

  // preset の select で選ぶと、packaging / 映像 codec / 音声 codec / 音声配送が Shaka Player
  // 向けに切り替わり、select 自身も選んだ preset を表示する
  await page.getByTestId("shaka-player-preset").selectOption("locmaf-h265");

  await expect(page.getByTestId("shaka-player-preset")).toHaveValue("locmaf-h265");
  await expect(page.getByTestId("packaging")).toHaveValue("locmaf");
  await expect(page.getByTestId("video-codec")).toHaveValue("h265");
  await expect(page.getByTestId("audio-codec")).toHaveValue("opus");
  await expect(page.getByTestId("audio-delivery")).toHaveValue("subgroup");
  await expect(page.getByText("H.265 requires WebCodecs HEVC encoder support.")).toBeVisible();

  // preset の select が Tracks の横幅いっぱいに広がらず、1 行に収まる大きさであること
  const selectBox = await page.getByTestId("shaka-player-preset").boundingBox();

  expect(selectBox?.width ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(240);
});

test("Shaka Player preset は個別設定の変更で Custom に戻り、選び直すと再適用される", async ({
  page,
}) => {
  await page.goto(DEVTOOLS_URL);

  await page.getByTestId("shaka-player-preset").selectOption("locmaf-av1");

  await expect(page.getByTestId("shaka-player-preset")).toHaveValue("locmaf-av1");

  // 音声 codec を個別に AAC へ変えると、現在の設定はどの preset とも一致しなくなる
  await page.getByTestId("audio-codec").selectOption("aac");

  await expect(page.getByTestId("shaka-player-preset")).toHaveValue("custom");

  // もう一度 preset を選ぶと、変更した項目も含めて preset の値へ戻る
  await page.getByTestId("shaka-player-preset").selectOption("locmaf-h265");

  await expect(page.getByTestId("shaka-player-preset")).toHaveValue("locmaf-h265");
  await expect(page.getByTestId("audio-codec")).toHaveValue("opus");
});
