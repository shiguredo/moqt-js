/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type Page } from "@playwright/test";
import { formatTrackNamespace } from "../../../src/fullTrackName";
import type { MoqtDevToolsApi } from "../../../devtools/src/testApi";
import { DEVTOOLS_URL, SHAKA_PLAYER_URL } from "../urls";
import { createTestNamespace, requireRelayUri, setMoqtUri, RELAY_TEST_TIMEOUT_MS } from "./support";
import { applyShakaPlayerPreset } from "./shakaPresets";

/**
 * Publisher の catalog が ClearKey の保護情報を持つことを確認する
 *
 * Shaka Player は平文の LOCMAF も再生できるため、保護情報の検査がないと
 * ClearKey の選択や暗号化が無効なままでも再生テストが成功してしまう。
 */
async function assertPublisherCatalogProtected(page: Page, keyId: string): Promise<void> {
  const catalog = await page.evaluate(() => {
    const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
    return api.getPublisher().catalog;
  });
  assert.ok(catalog !== null, "Publisher の catalog が取得できること");
  const catalogShape = catalog as {
    contentProtections?: {
      refID?: string;
      defaultKID?: string[];
      scheme?: string;
      drmSystem?: { systemID?: string };
    }[];
    tracks?: { packaging?: string; contentProtectionRefIDs?: string[] }[];
  };
  assert.equal(catalogShape.contentProtections?.[0]?.refID, "clearkey");
  assert.equal(catalogShape.contentProtections?.[0]?.scheme, "cenc");
  assert.deepEqual(catalogShape.contentProtections?.[0]?.defaultKID, [keyId]);
  assert.equal(
    catalogShape.contentProtections?.[0]?.drmSystem?.systemID,
    "e2719d58-a985-b3c9-781a-b030af78d30e",
  );
  const protectedTracks =
    catalogShape.tracks?.filter((track) => track.packaging === "locmaf") ?? [];
  assert.ok(protectedTracks.length > 0, "保護された LOCMAF track があること");
  for (const track of protectedTracks) {
    assert.deepEqual(track.contentProtectionRefIDs, ["clearkey"]);
  }
}

test("Shaka Player は LOCMAF の VP9 映像を再生し続ける", async ({ page: publisher, context }) => {
  test.setTimeout(RELAY_TEST_TIMEOUT_MS);

  const relayUri = requireRelayUri();
  if (relayUri === null) return;
  const namespace = createTestNamespace();
  const publisherQuery = new URLSearchParams({
    mode: "publisher",
    namespace: formatTrackNamespace(namespace),
    videoSource: "dummy",
    audioSource: "none",
    codec: "av1",
    resolution: "320x240",
    keyframeInterval: "10",
  });
  // URL では LOC / AV1 を選んでおき、Shaka Player preset で LOCMAF / VP9 / Opus /
  // Subgroup に切り替えてから、Shaka Player の LOCMAF packaging で購読する。
  await publisher.goto(`${DEVTOOLS_URL}?${publisherQuery.toString()}`);
  await setMoqtUri(publisher, relayUri);
  await applyShakaPlayerPreset(publisher, "locmaf");
  await publisher.getByTestId("publisher-publish-button").click();
  await publisher.waitForFunction(() => {
    const keyframes = document.querySelector('[data-testid="publisher-video-keyframes"]');
    return Number(keyframes?.textContent) > 0;
  });

  const player = await context.newPage();
  const playerQuery = new URLSearchParams({ namespace: namespace.join("/"), version: "draft-23" });
  await player.goto(`${SHAKA_PLAYER_URL}?${playerQuery.toString()}`);
  await player.getByTestId("relay-url").fill(relayUri);
  await player.getByTestId("load").click();
  await player.waitForFunction(() => {
    const video = document.querySelector("video") as
      | (HTMLVideoElement & { webkitAudioDecodedByteCount: number })
      | null;
    return video !== null && video.getVideoPlaybackQuality().totalVideoFrames > 0;
  });

  // 再生開始後に 10 秒以上を観測し、キーフレームをまたぐ。再生時刻ではなく実際の
  // 映像提示を計測するため、次のキーフレームへシークしても停止時間を見落とさない。
  const playback = await player.evaluate(async () => {
    const video = document.querySelector("video");
    if (video === null) throw new Error("再生を観測する映像要素が見つからない");
    let presentedFrames = 0;
    let lastFrameAt = performance.now();
    let longestFrameGapMs = 0;
    let callback = video.requestVideoFrameCallback(function observe(now) {
      longestFrameGapMs = Math.max(longestFrameGapMs, now - lastFrameAt);
      lastFrameAt = now;
      presentedFrames += 1;
      callback = video.requestVideoFrameCallback(observe);
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 15_000);
    });
    video.cancelVideoFrameCallback(callback);
    return {
      presentedFrames,
      // 最後の提示以降ずっと停止した場合も、観測結果に含める。
      longestFrameGapMs: Math.max(longestFrameGapMs, performance.now() - lastFrameAt),
    };
  });
  assert.ok(playback.presentedFrames > 0, "実際に映像が提示されること");
  // 短いスケジューリングのゆらぎは許し、周期停止を検出する。
  assert.ok(
    playback.longestFrameGapMs < 2_000,
    `映像が周期停止しないこと: ${JSON.stringify(playback)}`,
  );
});

test("Shaka Player は LOCMAF の VP9 映像と Opus 音声を再生できる", async ({
  page: publisher,
  context,
}) => {
  test.setTimeout(RELAY_TEST_TIMEOUT_MS);

  const relayUri = requireRelayUri();
  if (relayUri === null) return;
  const namespace = createTestNamespace();
  // URL では LOC / AV1 / AAC / datagram を選んでおき、Shaka Player preset で
  // LOCMAF / VP9 / Opus / Subgroup に切り替える。音声が Subgroup で届くことも確認する。
  const publisherQuery = new URLSearchParams({
    mode: "publisher",
    namespace: formatTrackNamespace(namespace),
    videoSource: "dummy",
    audioSource: "dummy",
    codec: "av1",
    audioCodec: "aac",
    audioDelivery: "datagram",
    resolution: "320x240",
  });
  await publisher.goto(`${DEVTOOLS_URL}?${publisherQuery.toString()}`);
  await setMoqtUri(publisher, relayUri);
  await applyShakaPlayerPreset(publisher, "locmaf");
  await publisher.getByTestId("publisher-publish-button").click();
  await publisher.waitForFunction(() => {
    const keyframes = document.querySelector('[data-testid="publisher-video-keyframes"]');
    return Number(keyframes?.textContent) > 0;
  });

  const player = await context.newPage();
  const playerQuery = new URLSearchParams({ namespace: namespace.join("/"), version: "draft-23" });
  await player.goto(`${SHAKA_PLAYER_URL}?${playerQuery.toString()}`);
  await player.getByTestId("relay-url").fill(relayUri);
  await player.getByTestId("load").click();
  await player.waitForFunction(() => {
    const video = document.querySelector("video") as
      | (HTMLVideoElement & { webkitAudioDecodedByteCount: number })
      | null;
    return (
      video !== null &&
      video.getVideoPlaybackQuality().totalVideoFrames > 0 &&
      video.webkitAudioDecodedByteCount > 0
    );
  });
  // 音声トラックが active になっており、音声なしのフォールバックへ落ちていないこと。
  await player.waitForFunction(() => document.body.textContent?.includes("Audio: opus") ?? false);
  const state = await player.evaluate(() => {
    const video = document.querySelector("video") as
      | (HTMLVideoElement & { webkitAudioDecodedByteCount: number })
      | null;
    if (video === null) throw new Error("再生を観測する映像要素が見つからない");
    return {
      audioDecodedBytes: video.webkitAudioDecodedByteCount,
      videoDecodedFrames: video.getVideoPlaybackQuality().totalVideoFrames,
    };
  });
  assert.ok(state.videoDecodedFrames > 0, "映像がデコードされること");
  assert.ok(state.audioDecodedBytes > 0, "音声がデコードされること");
});

test("Shaka Player は LOCMAF preset の AV1 映像と Opus 音声を再生できる", async ({
  page: publisher,
  context,
}) => {
  test.setTimeout(RELAY_TEST_TIMEOUT_MS);

  const relayUri = requireRelayUri();
  if (relayUri === null) return;
  const namespace = createTestNamespace();
  // URL では LOC / VP9 / AAC / datagram を選んでおき、Shaka Player preset で
  // LOCMAF / AV1 / Opus / Subgroup に切り替える。
  const publisherQuery = new URLSearchParams({
    mode: "publisher",
    namespace: formatTrackNamespace(namespace),
    videoSource: "dummy",
    audioSource: "dummy",
    codec: "vp9",
    audioCodec: "aac",
    audioDelivery: "datagram",
    resolution: "320x240",
  });
  await publisher.goto(`${DEVTOOLS_URL}?${publisherQuery.toString()}`);
  await setMoqtUri(publisher, relayUri);
  await applyShakaPlayerPreset(publisher, "locmaf-av1");
  await publisher.getByTestId("publisher-publish-button").click();
  await publisher.waitForFunction(() => {
    const keyframes = document.querySelector('[data-testid="publisher-video-keyframes"]');
    return Number(keyframes?.textContent) > 0;
  });

  const player = await context.newPage();
  const playerQuery = new URLSearchParams({ namespace: namespace.join("/"), version: "draft-23" });
  await player.goto(`${SHAKA_PLAYER_URL}?${playerQuery.toString()}`);
  await player.getByTestId("relay-url").fill(relayUri);
  await player.getByTestId("load").click();
  await player.waitForFunction(() => {
    const video = document.querySelector("video") as
      | (HTMLVideoElement & { webkitAudioDecodedByteCount: number })
      | null;
    return (
      video !== null &&
      video.getVideoPlaybackQuality().totalVideoFrames > 0 &&
      video.webkitAudioDecodedByteCount > 0
    );
  });
  // 音声トラックが active になっており、音声なしのフォールバックへ落ちていないこと。
  await player.waitForFunction(() => document.body.textContent?.includes("Audio: opus") ?? false);
  const state = await player.evaluate(() => {
    const video = document.querySelector("video") as
      | (HTMLVideoElement & { webkitAudioDecodedByteCount: number })
      | null;
    if (video === null) throw new Error("再生を観測する映像要素が見つからない");
    return {
      audioDecodedBytes: video.webkitAudioDecodedByteCount,
      videoDecodedFrames: video.getVideoPlaybackQuality().totalVideoFrames,
    };
  });
  assert.ok(state.videoDecodedFrames > 0, "映像がデコードされること");
  assert.ok(state.audioDecodedBytes > 0, "音声がデコードされること");
});

// Publisher の ClearKey (cenc) で保護した LOCMAF を Shaka Player が drm.clearKeys で
// 復号して再生できることを確認する。Publisher は CMAF Header の tenc.default_KID と
// catalog の contentProtections に同じ KID を載せ、sample は per-sample IV で暗号化する。
test("Shaka Player は ClearKey で保護された LOCMAF の VP9 映像と Opus 音声を再生できる", async ({
  page: publisher,
  context,
}) => {
  test.setTimeout(RELAY_TEST_TIMEOUT_MS);

  const relayUri = requireRelayUri();
  if (relayUri === null) return;
  const namespace = createTestNamespace();
  const keyId = "01234567-89ab-cdef-0123-456789abcdef";
  const key = "00112233445566778899aabbccddeeff";
  // URL では LOC / AV1 / AAC / datagram を選んでおき、Shaka Player preset で
  // LOCMAF / VP9 / Opus / Subgroup に切り替える。
  const publisherQuery = new URLSearchParams({
    mode: "publisher",
    namespace: formatTrackNamespace(namespace),
    videoSource: "dummy",
    audioSource: "dummy",
    codec: "av1",
    audioCodec: "aac",
    audioDelivery: "datagram",
    resolution: "320x240",
  });
  await publisher.goto(`${DEVTOOLS_URL}?${publisherQuery.toString()}`);
  await setMoqtUri(publisher, relayUri);
  await applyShakaPlayerPreset(publisher, "locmaf");
  await publisher.getByTestId("clear-key-kid-0").fill(keyId);
  await publisher.getByTestId("clear-key-key-0").fill(key);
  await publisher.getByTestId("publisher-clear-key-kid").selectOption({ label: keyId });
  await publisher.getByTestId("publisher-publish-button").click();
  await publisher.waitForFunction(() => {
    const keyframes = document.querySelector('[data-testid="publisher-video-keyframes"]');
    return Number(keyframes?.textContent) > 0;
  });
  await assertPublisherCatalogProtected(publisher, keyId);

  const player = await context.newPage();
  const playerQuery = new URLSearchParams({ namespace: namespace.join("/"), version: "draft-23" });
  await player.goto(`${SHAKA_PLAYER_URL}?${playerQuery.toString()}`);
  await player.getByTestId("relay-url").fill(relayUri);
  await player.getByTestId("clear-key-kid-0").fill(keyId);
  await player.getByTestId("clear-key-key-0").fill(key);
  await player.getByTestId("load").click();
  await player.waitForFunction(() => {
    const video = document.querySelector("video") as
      | (HTMLVideoElement & { webkitAudioDecodedByteCount: number })
      | null;
    return (
      video !== null &&
      video.getVideoPlaybackQuality().totalVideoFrames > 0 &&
      video.webkitAudioDecodedByteCount > 0
    );
  });
  // 音声トラックが active になっており、音声なしのフォールバックへ落ちていないこと。
  await player.waitForFunction(() => document.body.textContent?.includes("Audio: opus") ?? false);
  const state = await player.evaluate(() => {
    const video = document.querySelector("video") as
      | (HTMLVideoElement & { webkitAudioDecodedByteCount: number })
      | null;
    if (video === null) throw new Error("再生を観測する映像要素が見つからない");
    return {
      audioDecodedBytes: video.webkitAudioDecodedByteCount,
      videoDecodedFrames: video.getVideoPlaybackQuality().totalVideoFrames,
    };
  });
  assert.ok(state.videoDecodedFrames > 0, "映像がデコードされること");
  assert.ok(state.audioDecodedBytes > 0, "音声がデコードされること");
});

// AV1 も VP9 と同じく subsample 暗号化が必須である。実際の AV1 encoder の出力を
// ClearKey で暗号化し、Shaka Player が復号して映像をデコードできることを確認する。
// 音声は付けず、映像の subsample 範囲だけで経路を通す。
test("Shaka Player は ClearKey で保護された LOCMAF の AV1 映像を再生できる", async ({
  page: publisher,
  context,
}) => {
  test.setTimeout(RELAY_TEST_TIMEOUT_MS);

  const relayUri = requireRelayUri();
  if (relayUri === null) return;
  const namespace = createTestNamespace();
  const keyId = "01234567-89ab-cdef-0123-456789abcdef";
  const key = "00112233445566778899aabbccddeeff";
  const publisherQuery = new URLSearchParams({
    mode: "publisher",
    namespace: formatTrackNamespace(namespace),
    videoSource: "dummy",
    audioSource: "none",
    codec: "vp9",
    resolution: "320x240",
  });
  await publisher.goto(`${DEVTOOLS_URL}?${publisherQuery.toString()}`);
  await setMoqtUri(publisher, relayUri);
  await applyShakaPlayerPreset(publisher, "locmaf-av1");
  await publisher.getByTestId("clear-key-kid-0").fill(keyId);
  await publisher.getByTestId("clear-key-key-0").fill(key);
  await publisher.getByTestId("publisher-clear-key-kid").selectOption({ label: keyId });
  await publisher.getByTestId("publisher-publish-button").click();
  await publisher.waitForFunction(() => {
    const keyframes = document.querySelector('[data-testid="publisher-video-keyframes"]');
    return Number(keyframes?.textContent) > 0;
  });
  await assertPublisherCatalogProtected(publisher, keyId);

  const player = await context.newPage();
  const playerQuery = new URLSearchParams({ namespace: namespace.join("/"), version: "draft-23" });
  await player.goto(`${SHAKA_PLAYER_URL}?${playerQuery.toString()}`);
  await player.getByTestId("relay-url").fill(relayUri);
  await player.getByTestId("clear-key-kid-0").fill(keyId);
  await player.getByTestId("clear-key-key-0").fill(key);
  await player.getByTestId("load").click();
  await player.waitForFunction(() => {
    const video = document.querySelector("video");
    return video !== null && video.getVideoPlaybackQuality().totalVideoFrames > 0;
  });
  const state = await player.evaluate(() => {
    const video = document.querySelector("video");
    if (video === null) throw new Error("再生を観測する映像要素が見つからない");
    return { videoDecodedFrames: video.getVideoPlaybackQuality().totalVideoFrames };
  });
  assert.ok(state.videoDecodedFrames > 0, "AV1 映像がデコードされること");
});
