import { test, expect } from "@playwright/test";
import { DEVTOOLS_URL } from "./urls";

// devtools の Publisher が持つ Shaka Player preset の UI テスト。設定を切り替えるだけで
// 配信は開始しないため、実リレーも映像 encoder も要らない。
test("Shaka Player preset の LOCMAF / H.265 が packaging / codec / audio を切り替える", async ({
  page,
}) => {
  await page.goto(DEVTOOLS_URL);

  // preset を押した後に、packaging / 映像 codec / 音声 codec / 音声配送が Shaka Player 向けに
  // 切り替わることを確かめる
  await page.getByTestId("shaka-player-locmaf-h265-preset").click();

  await expect(page.getByTestId("packaging")).toHaveValue("locmaf");
  await expect(page.getByTestId("video-codec")).toHaveValue("h265");
  await expect(page.getByTestId("audio-codec")).toHaveValue("opus");
  await expect(page.getByTestId("audio-delivery")).toHaveValue("subgroup");
});
