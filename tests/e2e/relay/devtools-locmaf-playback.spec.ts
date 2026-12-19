/// <reference types="node" />
import { expect, test } from "@playwright/test";
import { formatTrackNamespace } from "../../../src/fullTrackName";
import type { MoqtDevToolsApi } from "../../../devtools/src/testApi";
import { DEVTOOLS_URL } from "../urls";
import { applyShakaPlayerPreset } from "./shakaPresets";
import { createTestNamespace, requireRelayUri, setMoqtUri, RELAY_TEST_TIMEOUT_MS } from "./support";

// 配信は実 Web Audio と canvas のダミー生成器を使い、購読は実リレーを経由して
// devtools の Subscriber で映像と音声を再生する。LOCMAF の publishing 設定は
// Shaka Player preset で切り替える。ClearKey で保護した LOCMAF の配信と購読も、
// 実リレーを経由した暗号化と復号の往復として確認する。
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

// Publisher が ClearKey (cenc) で暗号化した LOCMAF を、Subscriber が同じ KID と鍵で
// 復号して再生できることを、実リレーと実エンコーダー・デコーダーで確認する。配信側の
// ClearKey 選択と購読側の ClearKey 入力は同じ画面の設定を共有する。
test("devtools Subscriber は ClearKey で保護された LOCMAF の VP9 映像と Opus 音声を購読して再生する", async ({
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
  // ClearKey の KID は UUID、鍵は 16 バイトの 16 進数で入力する。鍵の値はテスト専用
  const keyId = "01234567-89ab-cdef-0123-456789abcdef";
  const key = "00112233445566778899aabbccddeeff";
  await page.goto(`${DEVTOOLS_URL}?${params.toString()}`);
  await setMoqtUri(page, relayUri);
  await applyShakaPlayerPreset(page, "locmaf");
  await page.getByTestId("clear-key-kid-0").fill(keyId);
  await page.getByTestId("clear-key-key-0").fill(key);
  await page.getByTestId("publisher-clear-key-kid").selectOption({ label: keyId });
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
  // 購読した catalog の contentProtection が、Publisher で選んだ KID と cenc を指すことを
  // オブジェクトとして確かめる。JSON 文字列の部分一致では KID の一致を確認できない
  const catalog = JSON.parse(stats.catalog) as {
    contentProtections?: {
      refID?: string;
      defaultKID?: string[];
      scheme?: string;
      drmSystem?: { systemID?: string };
    }[];
    tracks?: { packaging?: string; contentProtectionRefIDs?: string[] }[];
  };
  expect(catalog.contentProtections?.[0]?.refID).toBe("clearkey");
  expect(catalog.contentProtections?.[0]?.defaultKID).toEqual([keyId]);
  expect(catalog.contentProtections?.[0]?.scheme).toBe("cenc");
  expect(catalog.contentProtections?.[0]?.drmSystem?.systemID).toBe(
    "e2719d58-a985-b3c9-781a-b030af78d30e",
  );
  const protectedTracks = catalog.tracks?.filter((track) => track.packaging === "locmaf") ?? [];
  expect(protectedTracks.length).toBeGreaterThan(0);
  for (const track of protectedTracks) {
    expect(track.contentProtectionRefIDs).toEqual(["clearkey"]);
  }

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

  await page.getByTestId("subscriber-stop-button").click();
  await page.getByTestId("publisher-stop-button").click();
});
