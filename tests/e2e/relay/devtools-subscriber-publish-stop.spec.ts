import { expect, test, type Page } from "@playwright/test";
import { formatTrackNamespace } from "../../../src/fullTrackName";
import type { MoqtDevToolsApi } from "../../../devtools/src/testApi";
import { DEVTOOLS_URL } from "../urls";
import { RELAY_TEST_TIMEOUT_MS, createTestNamespace, requireRelayUri } from "./support";

// devtools の publisher を既定の publish-done で停止した後も、SubscriberPanel が
// 購読とセッションを維持し、最後のフレームを画面に残すことを実リレーで確認する
//
// draft-ietf-moq-transport-23 §9.9 (PUBLISH_DONE)
//
// 低レベル API の購読者が PUBLISH_DONE を受けても購読を維持することは
// tests/e2e/relay/devtools-publish-stop.spec.ts が確認している。しかし、devtools の
// SubscriberPanel が PUBLISH_DONE を受けたときに後始末をしてしまうと、最後のフレームが
// 消え、Stop も押せなくなる。この配線は単体テストのフックの外にあり、実リレーを
// 経由した画面の状態でしか確認できない。
//
// 接続先は TEST_MOQT_URI で渡す。未設定の環境では skip する。

/** テスト全体の上限 (配信、購読、停止、観測を見込む) */
const TEST_TIMEOUT_MS = RELAY_TEST_TIMEOUT_MS * 2;

/** 購読が確立して最初のフレームが描かれるまで待つ上限 (ミリ秒) */
const RECEIVE_TIMEOUT_MS = 30_000;

/** 停止の後で状態を観測するまでの待ち (ミリ秒) */
const OBSERVE_AFTER_STOP_MS = 1_000;

/** 映像の canvas の背景色 (devtools が後始末で塗る色)。この色以外を描画済みとみなす */
const CANVAS_BACKGROUND = { red: 0x1e, green: 0x29, blue: 0x3b } as const;

/** 背景色との差がこの値より大きければ、映像が描いた画素とみなす */
const CANVAS_COLOR_TOLERANCE = 8;

interface CanvasPixelSummary {
  width: number;
  height: number;
  /** 背景色と異なる画素の数 */
  nonBackgroundPixels: number;
}

/** devtools のテスト API が公開されるまで待つ */
async function waitForDevtoolsApi(page: Page): Promise<void> {
  await page.waitForFunction(() =>
    Boolean((window as unknown as { moqtDevTools?: unknown }).moqtDevTools),
  );
}

/**
 * 映像の canvas の画素を数える
 *
 * canvas の描画は DOM からは読めないため、実際の画素を読む。後始末が走ると canvas は
 * 背景色で塗られるため、背景色と異なる画素が残っているかで最終フレームの保持を判定できる。
 */
function readCanvasPixels(page: Page): Promise<CanvasPixelSummary> {
  return page.evaluate(
    (options) => {
      const canvas = document.querySelector<HTMLCanvasElement>(
        '[data-testid="subscriber-video-canvas"]',
      );
      const context = canvas?.getContext("2d");
      if (canvas === null || context === null || context === undefined) {
        throw new Error("映像の canvas を読めなかった");
      }
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      let nonBackgroundPixels = 0;
      for (let index = 0; index < pixels.length; index += 4) {
        const red = pixels[index] ?? 0;
        const green = pixels[index + 1] ?? 0;
        const blue = pixels[index + 2] ?? 0;
        if (
          Math.abs(red - options.background.red) > options.tolerance ||
          Math.abs(green - options.background.green) > options.tolerance ||
          Math.abs(blue - options.background.blue) > options.tolerance
        ) {
          nonBackgroundPixels += 1;
        }
      }
      return { width: canvas.width, height: canvas.height, nonBackgroundPixels };
    },
    { background: CANVAS_BACKGROUND, tolerance: CANVAS_COLOR_TOLERANCE },
  );
}

test("devtools の subscriber は publish-done の後も購読と最後のフレームを維持する", async ({
  page,
}) => {
  test.setTimeout(TEST_TIMEOUT_MS);

  const moqtUri = requireRelayUri();
  if (moqtUri === null) {
    return;
  }

  // 映像だけを配信する。音声を含めると停止時の状態が音声の終了にも依存し、
  // この spec が確かめたい映像の canvas の保持と関係ない待ちが増える
  const params = new URLSearchParams({
    url: moqtUri,
    namespace: formatTrackNamespace(createTestNamespace()),
    mode: "both",
    codec: "vp8",
    resolution: "640x360",
    bitrate: "1000000",
    audioSource: "none",
    publishStop: "publish-done",
  });
  await page.goto(`${DEVTOOLS_URL}?${params.toString()}`);
  await waitForDevtoolsApi(page);

  // Publisher を開始し、映像の Object が実際に流れ始めるまで待つ
  const publishButton = page.getByTestId("publisher-publish-button");

  await expect(publishButton).toHaveText("Publish");

  await publishButton.click();

  await expect
    .poll(
      async () => {
        const counts = await readSubscriberCounts(page);
        return counts.publisherObjectsSent;
      },
      {
        message: "Publisher が映像の Object を送信し始めるのを待つ",
        timeout: RECEIVE_TIMEOUT_MS,
      },
    )
    .toBeGreaterThan(0);

  // Subscriber を開始し、catalog と映像の購読が確立してフレームが描かれるまで待つ
  await page.getByTestId("subscriber-subscribe-button").click();

  await expect
    .poll(
      async () => {
        const counts = await readSubscriberCounts(page);
        return counts.subscriberFramesDecoded;
      },
      {
        message: "Subscriber が映像フレームを復号して描くのを待つ",
        timeout: RECEIVE_TIMEOUT_MS,
      },
    )
    .toBeGreaterThan(0);
  await expect
    .poll(
      async () => {
        const canvas = await readCanvasPixels(page);
        return canvas.nonBackgroundPixels;
      },
      {
        message: "Subscriber の canvas に映像が描かれるのを待つ",
        timeout: RECEIVE_TIMEOUT_MS,
      },
    )
    .toBeGreaterThan(0);

  // publish-done で Publisher を停止する。PUBLISH_DONE は relay を経由して
  // Subscriber へ届き、SubscriberPanel は購読を維持したままトラックの終了を表示する
  await page.getByTestId("publisher-stop-button").click();

  await expect(page.getByTestId("publisher-stop-button")).toHaveCount(0);
  await expect(page.getByTestId("publisher-publish-button")).toHaveText("Publish");

  await expect(page.getByTestId("subscriber-status-message")).toContainText(
    "video ended: TRACK_ENDED (0x2)",
  );
  // 購読とセッションが維持されていれば Stop を押せる
  await expect(page.getByTestId("subscriber-stop-button")).toBeEnabled();

  // 後始末が走っていれば canvas は背景色で塗られる。少し待ってから画素を読み、
  // 最後のフレームが残っていることを確かめる
  await page.waitForTimeout(OBSERVE_AFTER_STOP_MS);
  const canvas = await readCanvasPixels(page);

  expect(
    canvas.nonBackgroundPixels,
    `停止後に canvas の映像が消えている (${canvas.width}x${canvas.height})`,
  ).toBeGreaterThan(0);

  // 検証の後は購読を止める。Stop が押せたことは上で確認済み
  await page.getByTestId("subscriber-stop-button").click();

  await expect(page.getByTestId("subscriber-setup-button")).toBeEnabled();
});

/** Publisher と Subscriber の観測値をまとめて読む */
async function readSubscriberCounts(
  page: Page,
): Promise<{ publisherObjectsSent: number; subscriberFramesDecoded: number }> {
  return page.evaluate(() => {
    const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
    const publisher = api.getPublisher();
    const subscriber = api.getSubscribers()[0];
    return {
      publisherObjectsSent: publisher.objectsSent,
      subscriberFramesDecoded: subscriber?.framesDecoded ?? 0,
    };
  });
}
