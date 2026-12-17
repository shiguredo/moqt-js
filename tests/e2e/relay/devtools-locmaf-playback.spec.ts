/// <reference types="node" />
import { expect, test } from "@playwright/test";
import { formatTrackNamespace } from "../../../src/fullTrackName";
import type { MoqtDevToolsApi } from "../../../devtools/src/testApi";
import { DEVTOOLS_URL } from "../urls";
import { applyShakaPlayerPreset } from "./shakaPresets";
import { createTestNamespace, requireRelayUri, setMoqtUri, RELAY_TEST_TIMEOUT_MS } from "./support";

// 配信は実 Web Audio と canvas のダミー生成器を使い、購読は実リレーを経由して
// devtools の Subscriber で映像と音声を再生する。LOCMAF の publishing 設定は
// Shaka Player preset で切り替える。ClearKey の保護は配信側が対応していないため、
// 暗号化の復号は単体テストで確認する。
test.use({ launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] } });

test("devtools Subscriber は LOCMAF の VP9 映像と Opus 音声を購読して再生する", async ({
  page,
}) => {
  test.setTimeout(RELAY_TEST_TIMEOUT_MS);
  const relayUri = requireRelayUri();
  if (relayUri === null) return;

  const namespace = formatTrackNamespace(createTestNamespace());
  const params = new URLSearchParams({
    mode: "both",
    namespace,
    codec: "vp9",
    resolution: "640x360",
    keyframeInterval: "10",
    audioSource: "dummy",
  });
  await page.goto(`${DEVTOOLS_URL}?${params.toString()}`);
  await setMoqtUri(page, relayUri);
  await applyShakaPlayerPreset(page, "locmaf");
  await page.getByTestId("publisher-publish-button").click();
  await page.waitForFunction(
    () => {
      const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
      return api.getPublisher().objectsSent > 0;
    },
    undefined,
    { timeout: 30_000 },
  );
  await page.getByTestId("subscriber-subscribe-button").click();
  await page.waitForFunction(
    () => {
      const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
      const subscriber = api.getSubscribers()[0];
      return (
        subscriber !== undefined &&
        subscriber.framesDecoded > 10 &&
        subscriber.chunksDecoded > 10 &&
        subscriber.audio.objectsReceived > 0 &&
        subscriber.audio.chunksDecoded > 0
      );
    },
    undefined,
    { timeout: 30_000 },
  );

  const stats = await page.evaluate(() => {
    const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
    const subscriber = api.getSubscribers()[0];
    if (subscriber === undefined) throw new Error("購読の統計が取得できない");
    return {
      decodeErrors: subscriber.decodeErrors,
      framesDecoded: subscriber.framesDecoded,
      audioChunksDecoded: subscriber.audio.chunksDecoded,
      catalog: JSON.stringify(subscriber.catalog),
      subscriberId: subscriber.id,
    };
  });
  expect(stats.decodeErrors).toBe(0);
  expect(stats.framesDecoded).toBeGreaterThan(10);
  expect(stats.audioChunksDecoded).toBeGreaterThan(0);
  // 購読した catalog が CMSF の locmaf track を含むことを確かめる
  expect(stats.catalog).toContain('"packaging":"locmaf"');

  // 音声を再生し、映像が実際に表示されたことも連続性の計器で確かめる
  await page.getByTestId("subscriber-audio-playback-toggle").click();
  await page.waitForFunction(
    () => {
      const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
      const subscriber = api.getSubscribers()[0];
      return (
        subscriber !== undefined &&
        subscriber.audio.playbackEnabled &&
        subscriber.audio.playoutTiming.playedFrames > 0
      );
    },
    undefined,
    { timeout: 30_000 },
  );
  await page.waitForFunction(
    (subscriberId) => {
      const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
      return (api.getVideoContinuity(subscriberId, 0)?.display.count ?? 0) > 0;
    },
    stats.subscriberId,
    { timeout: 30_000 },
  );
  const displayFrames = await page.evaluate((subscriberId) => {
    const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
    return api.getVideoContinuity(subscriberId, 0)?.display.count ?? 0;
  }, stats.subscriberId);
  expect(displayFrames).toBeGreaterThan(0);

  await page.getByTestId("subscriber-stop-button").click();
  await page.getByTestId("publisher-stop-button").click();
});
