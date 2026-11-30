import { expect, test } from "@playwright/test";
import { evaluatePlayout, openPlayoutPage } from "./playoutTestPage";

test.use({ launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] } });

test("逆順の音は既存の予約を遅らせずに差し込み、再生後の再投入を拒む", async ({ page }) => {
  test.setTimeout(10_000);
  await openPlayoutPage(page);
  const result = await evaluatePlayout(page, async ({ moduleUrl, harnessUrl }) => {
    const { createMediaPlayout } = (await import(moduleUrl)) as typeof import("../../src/index");
    const harness = (await import(harnessUrl)) as typeof import("./playoutBrowserHarness");
    const output = await harness.createSilentAudioOutput({ latencyHint: "interactive" });
    const playout = createMediaPlayout({
      audio: { context: output.context, destination: output.destination, minDelayMs: 100 },
    });
    const submit = (offsetMs: number) => {
      const timestamp = offsetMs * 1000;
      const audio = harness.createAudioData(timestamp, { fill: 0.2 });
      try {
        playout.trackAudioDecodeInput(timestamp, { timestampKind: "mediaTime" });
        return playout.pushAudio(audio);
      } finally {
        audio.close();
      }
    };
    try {
      await playout.prepareAudio();
      // 全部を同じターンで投入して描画期限までの余裕を残す。先着した 40 ms の予約を
      // 20 ms の到着で動かさず、描画側で実音の空きが消えることを計器で確認する。
      const first = submit(0);
      const later = submit(40);
      const repaired = submit(20);
      await playout.drainAudio();
      const expired = submit(20);
      const stats = playout.getStats().audio;
      return { first, later, repaired, expired, stats };
    } finally {
      playout.clearAll();
      await harness.closeSilentAudioOutput(output);
    }
  });
  expect(result.first.status).toBe("played");
  expect(result.later.status).toBe("played");
  expect(result.repaired.status).toBe("played");
  expect(result.expired).toMatchObject({ status: "dropped", reason: "staleMedia" });
  expect(result.stats?.timing.repairScheduledFrames).toBe(1);
  expect(result.stats?.timing.repairRejectedFrames).toBe(0);
  expect(result.stats?.timing.missedByReason.staleMedia.count).toBe(1);
  expect(result.stats?.concealments, "差し込んだ区間に補間は生じないこと").toBe(0);
});
