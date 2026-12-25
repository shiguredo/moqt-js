/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "@playwright/test";
import { formatTrackNamespace } from "../../../src/fullTrackName";
import { DEVTOOLS_URL, SHAKA_PLAYER_URL } from "../urls";
import { createTestNamespace, requireRelayUri, setMoqtUri, RELAY_TEST_TIMEOUT_MS } from "./support";
import {
  observeShakaPlaybackAfterKeyframe,
  readShakaPublisherObservation,
} from "./shakaPlaybackObservation";

test("Shaka Player は既定設定でキーフレーム間隔 10 秒の LOC 映像を再生し続ける", async ({
  page: publisher,
  context,
}) => {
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
  await publisher.goto(`${DEVTOOLS_URL}?${publisherQuery.toString()}`);
  await setMoqtUri(publisher, relayUri);
  await publisher.getByTestId("publisher-publish-button").click();
  await publisher.waitForFunction(() => {
    const keyframes = document.querySelector('[data-testid="publisher-video-keyframes"]');
    return Number(keyframes?.textContent) > 0;
  });

  const player = await context.newPage();
  const playerQuery = new URLSearchParams({ namespace: namespace.join("/"), version: "draft-23" });
  // URL にしきい値を載せず、ページの既定値が再生に使われる経路を通す。
  await player.goto(`${SHAKA_PLAYER_URL}?${playerQuery.toString()}`);
  await player.getByTestId("relay-url").fill(relayUri);
  await player.getByTestId("load").click();
  await player.waitForFunction(() => {
    const video = document.querySelector("video");
    return video !== null && video.getVideoPlaybackQuality().totalVideoFrames > 0;
  });

  // 再生開始直後のキーフレーム境界待ちを周期停止と混同しないよう、キーフレームを
  // 1 つ越えてから観測する。待ちが長引いた場合も観測と失敗メッセージに残す。
  const publisherAtStart = await readShakaPublisherObservation(publisher);
  const playback = await observeShakaPlaybackAfterKeyframe(player, 10);
  const publisherAtEnd = await readShakaPublisherObservation(publisher);
  console.log(
    `映像の周期停止の観測: ${JSON.stringify({ ...playback, publisherAtStart, publisherAtEnd })}`,
  );
  assert.ok(
    playback.presentedFrames > 0,
    `実際に映像が提示されること: ${JSON.stringify(playback)}`,
  );
  // 短いスケジューリングのゆらぎは許し、従来の約 4 秒の欠落は検出する。
  assert.ok(
    playback.longestFrameGapMs < 2_000,
    `映像が周期停止しないこと: ${JSON.stringify({ ...playback, publisherAtStart, publisherAtEnd })}`,
  );
});
