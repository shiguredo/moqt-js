/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "@playwright/test";
import { formatTrackNamespace } from "../../../src/fullTrackName";
import { DEVTOOLS_URL, SHAKA_PLAYER_URL } from "../urls";
import { createTestNamespace, requireRelayUri, setMoqtUri, RELAY_TEST_TIMEOUT_MS } from "./support";
import { applyShakaPlayerPreset } from "./shakaPresets";

test("Shaka Player は LOC preset の AV1 映像と Opus 音声を再生できる", async ({
  page: publisher,
  context,
}) => {
  test.setTimeout(RELAY_TEST_TIMEOUT_MS);

  const relayUri = requireRelayUri();
  if (relayUri === null) return;
  const namespace = createTestNamespace();
  // URL では LOC / VP9 / AAC / datagram を選んでおき、Shaka Player preset で
  // LOC / AV1 / Opus / Subgroup に切り替える。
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
  await applyShakaPlayerPreset(publisher, "loc");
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
