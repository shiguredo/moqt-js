import { test, type Page } from "@playwright/test";
import assert from "node:assert/strict";
import { evaluatePlayout, openPlayoutPage } from "./playoutTestPage";

test.use({ launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] } });

async function submitReorderedAudio(page: Page, arrival: "beforeDeadline" | "afterDeadline") {
  await openPlayoutPage(page);
  return evaluatePlayout(
    page,
    async ({ moduleUrl, harnessUrl, arrival }) => {
      const { createMediaPlayout } = (await import(moduleUrl)) as typeof import("../../src/index");
      const harness = (await import(harnessUrl)) as typeof import("./playoutBrowserHarness");
      const output = await harness.createSilentAudioOutput({ latencyHint: "interactive" });
      const playout = createMediaPlayout({
        audio: { context: output.context, destination: output.destination, minDelayMs: 100 },
      });
      // 音声のみでは壁時計の目標を計算できても、実際の予約には到着基準を使う。
      const timestampKind = arrival === "beforeDeadline" ? "wallClock" : "mediaTime";
      let epochMicros = 0;
      const submit = (offsetMs: number, fill: number) => {
        const timestamp = epochMicros + offsetMs * 1000;
        const audio = harness.createAudioData(timestamp, { fill });
        try {
          playout.trackAudioDecodeInput(timestamp, { timestampKind });
          return playout.pushAudio(audio);
        } finally {
          audio.close();
        }
      };
      try {
        await playout.prepareAudio();
        if (timestampKind === "wallClock")
          epochMicros = Math.round((performance.timeOrigin + performance.now()) * 1000);
        const first = submit(0, 0.125);
        const later = submit(40, 0.375);
        if (arrival === "afterDeadline") {
          // 未着の音は一度も投入しないまま、Worklet が実際に欠落を描画するまで待つ。
          // 停止や重複ではなく、再生位置が進んだことだけを理由に拒否させる。
          await harness.waitFor(
            () => (playout.getStats().audio?.concealments ?? 0) > 0,
            3000,
            "未着区間の出力側での補間開始",
          );
        }
        // 期限内の経路は先行・後続の予約と同じターンで投入する。
        const repair = submit(20, -0.5);
        if (arrival === "beforeDeadline") await playout.drainAudio();
        return { first, later, repair, stats: playout.getStats().audio };
      } finally {
        playout.clearAll();
        await harness.closeSilentAudioOutput(output);
      }
    },
    { arrival },
  );
}

test("MediaPlayout は期限に間に合った逆順の音を既存の空きへ予約する", async ({ page }) => {
  test.setTimeout(10_000);

  const result = await submitReorderedAudio(page, "beforeDeadline");
  assert.equal(result.first.status, "played");
  assert.equal(result.later.status, "played");
  assert.equal(result.repair.status, "played");
  assert.equal(result.stats?.timing.repairScheduledFrames, 1, "通常の追加ではなく修復を送ること");
  assert.equal(result.stats?.timing.repairRejectedFrames, 0);
  assert.equal(
    result.stats?.timing.arrivalPlannedFrames,
    3,
    "壁時計の比較目標を予約基準としないこと",
  );
  assert.equal(result.stats?.concealments, 0, "修復した区間に補間を作らないこと");
});

test("MediaPlayout は描画期限を過ぎて初めて届いた音を修復に使わない", async ({ page }) => {
  test.setTimeout(10_000);

  const result = await submitReorderedAudio(page, "afterDeadline");
  assert.equal(result.first.status, "played");
  assert.equal(result.later.status, "played");
  assert.partialDeepStrictEqual(result.repair, {
    status: "dropped",
    reason: "staleMedia",
    timestampKind: "mediaTime",
  });
  assert.equal(
    result.stats?.timing.repairScheduledFrames,
    0,
    "期限切れの音を Worklet に送らないこと",
  );
  assert.equal(result.stats?.timing.missedByReason.staleMedia.count, 1);
});
