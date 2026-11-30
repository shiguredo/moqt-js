/** ブラウザー API を置き換えず、実 Context の準備、初期化、終了と失敗通知を検証する。 */
import { test } from "@playwright/test";
import assert from "node:assert/strict";
import { evaluatePlayout, openPlayoutPage } from "./playoutTestPage";

test.use({ launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] } });

test("SDK の音声を MediaStream に含め、終了時に出力を解放する", async ({ page }) => {
  await openPlayoutPage(page);
  const result = await evaluatePlayout(page, async ({ moduleUrl }) => {
    const { MediaSubscriberImpl } = await import(
      new URL("./createMediaSubscriber.ts", moduleUrl).href
    );
    const subscriber = new MediaSubscriberImpl(
      "https://localhost.invalid",
      { namespace: ["audio-output"], audio: { minDelayMs: 10 } },
      {},
    );
    const control = subscriber as unknown as {
      createOutputStream(): Promise<void>;
      audioTrackInfo: object;
      audioOutput: { context: AudioContext; destination: MediaStreamAudioDestinationNode };
      playout: import("../../src/playout/mediaPlayout").MediaPlayout;
    };
    control.audioTrackInfo = {
      name: "audio",
      packaging: "loc",
      isLive: true,
      codec: "opus",
      samplerate: 48000,
    };
    try {
      await control.createOutputStream();
      const { context, destination } = control.audioOutput;
      const tracks = subscriber.mediaStream?.getAudioTracks() ?? [];
      const targetMs = control.playout.getStats().audio?.delay.targetMs;
      const sameTrack = tracks[0] === destination.stream.getAudioTracks()[0];
      await subscriber.close();
      return {
        targetMs,
        tracks: tracks.length,
        sameTrack,
        contextState: context.state,
        trackState: tracks[0]?.readyState,
        cleared: subscriber.mediaStream === null,
      };
    } finally {
      await subscriber.close();
    }
  });
  // 高レベル API は出力を所有する。MediaStream への接続と終了時の解放を実 API で検証する。
  assert.equal(result.targetMs, 10, "待ち時間の下限を再生へ渡すこと");
  assert.equal(result.tracks, 1);
  assert.equal(result.sameTrack, true);
  assert.equal(result.contextState, "closed");
  assert.equal(result.trackState, "ended");
  assert.equal(result.cleared, true);
});

test("購読者の実 Context を準備し、時計を初期化して累積の圧縮量を残す", async ({ page }) => {
  await openPlayoutPage(page);
  const result = await evaluatePlayout(page, async ({ moduleUrl }) => {
    const { MediaSubscriberImpl } = await import(
      new URL("./createMediaSubscriber.ts", moduleUrl).href
    );
    const subscriber = new MediaSubscriberImpl(
      "https://localhost.invalid",
      { namespace: ["audio-output"], audio: {} },
      {},
    );
    const control = subscriber as unknown as {
      createOutputStream(): Promise<void>;
      audioTrackInfo: object;
      audioOutput: { context: AudioContext; destination: MediaStreamAudioDestinationNode };
      playout: import("../../src/playout/mediaPlayout").MediaPlayout;
    };
    const playout = control.playout as unknown as {
      audio: { session: import("../../src/playout/audioPlayoutSession").AudioPlayoutSession };
    };
    const scheduler = playout.audio.session.playout;
    const first = scheduler.schedule(10, 0, 0.02, {
      targetStartSeconds: 10.2,
      enforceTarget: true,
      arrivalSeconds: 10,
      delaySeconds: 0.3,
      arrivalDelaySeconds: 0.05,
      presentationDelaySeconds: 0.05,
    });
    if (first.kind === "play")
      scheduler.commit(first, { startAt: first.startAt, playedSeconds: 0.02 });
    const second = scheduler.schedule(10, 20000, 0.02, {
      targetStartSeconds: 10.1,
      enforceTarget: true,
      arrivalSeconds: 10,
      delaySeconds: 0.3,
      arrivalDelaySeconds: 0.05,
      presentationDelaySeconds: 0.05,
    });
    if (second.kind === "play")
      scheduler.commit(second, { startAt: second.startAt, playedSeconds: 0.015 });
    const before = scheduler.compressed;
    playout.audio.session.clock.update(null, 12.5, 4000);
    control.audioTrackInfo = {
      name: "audio",
      packaging: "loc",
      isLive: true,
      codec: "opus",
      samplerate: 44100,
    };
    try {
      await control.createOutputStream();
      const mappedMs = playout.audio.session.clock.toPerformanceMs(0);
      const data = new AudioData({
        format: "f32",
        sampleRate: 48000,
        numberOfFrames: 960,
        numberOfChannels: 1,
        timestamp: 0,
        data: new Float32Array(960).fill(0.1),
      });
      control.playout.trackAudioDecodeInput(0, { timestampKind: "mediaTime" });
      const status = control.playout.pushAudio(data).status;
      data.close();
      return {
        before,
        after: scheduler.compressed,
        mappedMs,
        status,
        sampleRate: control.audioOutput.context.sampleRate,
        tracks: control.audioOutput.destination.stream.getAudioTracks().length,
      };
    } finally {
      await subscriber.close();
    }
  });
  assert.ok(result.before > 0, "初期化前に圧縮の実績を持つこと");
  assert.equal(result.after, result.before, "Context を作り直しても実績を消さないこと");
  assert.equal(result.mappedMs, null, "旧 Context の時計を残さないこと");
  assert.equal(result.status, "played", "準備した実音声出力へ投入できること");
  assert.equal(result.sampleRate, 48000, "Opus の実際の復号レートで出力すること");
  assert.equal(result.tracks, 1, "実 MediaStream に音声トラックを持つこと");
});

for (const notificationThrows of [false, true]) {
  test(`実 Context の resume 失敗を通知し、通知が throw しても rejection を残さない ${notificationThrows}`, async ({
    page,
  }) => {
    await openPlayoutPage(page);
    const result = await evaluatePlayout(
      page,
      async ({ moduleUrl, notificationThrows }) => {
        const { resumeAudioOutput } = await import(
          new URL("./playout/audioOutputRenderer.ts", moduleUrl).href
        );
        const context = new AudioContext();
        await context.close();
        const errors: string[] = [],
          unhandled: string[] = [];
        const listener = (event: PromiseRejectionEvent): void => {
          unhandled.push(String(event.reason));
          event.preventDefault();
        };
        window.addEventListener("unhandledrejection", listener);
        try {
          resumeAudioOutput(context, (error: Error) => {
            errors.push(error.name);
            if (notificationThrows) throw new Error("通知に失敗した");
          });
          const deadline = performance.now() + 2000;
          while (errors.length === 0) {
            if (performance.now() > deadline)
              throw new Error("resume の失敗通知を受け取れませんでした");
            await new Promise((resolve) => {
              setTimeout(resolve, 1);
            });
          }
          await new Promise((resolve) => {
            setTimeout(resolve, 20);
          });
          return { errors, unhandled };
        } finally {
          window.removeEventListener("unhandledrejection", listener);
        }
      },
      { notificationThrows },
    );
    assert.equal(result.errors.length, 1, "実 API の失敗を 1 回通知すること");
    assert.deepEqual(result.unhandled, [], "未処理の rejection を残さないこと");
  });
}

test("準備前と非有限 PCM の失敗で、後続の正常音に余分な遅延を残さない", async ({ page }) => {
  await openPlayoutPage(page);
  const result = await evaluatePlayout(page, async ({ moduleUrl }) => {
    const { createMediaPlayout } = await import(moduleUrl);
    const context = new AudioContext({ sampleRate: 48000 });
    const playout = createMediaPlayout({ audio: { context, destination: context.destination } });
    const push = (timestamp: number, value: number): string => {
      const data = new AudioData({
        format: "f32",
        sampleRate: 48000,
        numberOfFrames: 960,
        numberOfChannels: 1,
        timestamp,
        data: new Float32Array(960).fill(value),
      });
      try {
        playout.trackAudioDecodeInput(timestamp, { timestampKind: "mediaTime" });
        return playout.pushAudio(data).status;
      } finally {
        data.close();
      }
    };
    try {
      await context.resume();
      const before = push(0, 0.1);
      await playout.prepareAudio();
      const invalid = push(20000, Number.NaN);
      const valid = push(40000, 0.1);
      const stats = playout.getStats().audio;
      await playout.drainAudio();
      return {
        before,
        invalid,
        valid,
        delay: stats?.timing.lastStartDelayMs,
        played: stats?.timing.playedFrames,
      };
    } finally {
      playout.setAudioOutput(null);
      await context.close();
    }
  });
  assert.equal(result.before, "error", "準備前の入力を成功した再生として扱わないこと");
  assert.equal(result.invalid, "error", "非有限 PCM を出力しないこと");
  assert.equal(result.valid, "played");
  assert.equal(result.played, 1, "正常な音だけを予約すること");
  assert.ok((result.delay ?? Infinity) < 65, `失敗した音の予約を持ち越さないこと: ${result.delay}`);
});

// 出力のレート解決も実 Context で確認する。グローバルの API を置き換えない。
for (const setting of [
  { codec: "mp4a.40.2", sampleRate: 44100, expected: 44100 },
  { codec: null, sampleRate: null, expected: 48000 },
]) {
  test(`Catalog の音声形式に対応する実出力レートを選ぶ ${setting.codec ?? "未解決"}`, async ({
    page,
  }) => {
    await openPlayoutPage(page);
    const result = await evaluatePlayout(
      page,
      async ({ moduleUrl, setting }) => {
        const { MediaSubscriberImpl } = await import(
          new URL("./createMediaSubscriber.ts", moduleUrl).href
        );
        const subscriber = new MediaSubscriberImpl(
          "https://localhost.invalid",
          { namespace: ["audio-rate"], audio: {} },
          {},
        );
        const control = subscriber as unknown as {
          createOutputStream(): Promise<void>;
          audioTrackInfo: object;
          audioOutput: { context: AudioContext };
        };
        control.audioTrackInfo = {
          name: "audio",
          packaging: "loc",
          isLive: true,
          ...(setting.codec === null
            ? {}
            : { codec: setting.codec, samplerate: setting.sampleRate }),
        };
        try {
          await control.createOutputStream();
          return control.audioOutput.context.sampleRate;
        } finally {
          await subscriber.close();
        }
      },
      { setting },
    );
    assert.equal(result, setting.expected, "Catalog と復号形式に対応するレートで作ること");
  });
}

for (const invalid of ["closed", "different-context"] as const) {
  test(`無効な直接音声出力を拒否し、利用者の Context を解放しない ${invalid}`, async ({ page }) => {
    await openPlayoutPage(page);
    const result = await evaluatePlayout(
      page,
      async ({ moduleUrl, invalid }) => {
        const { MediaSubscriberImpl } = (await import(
          new URL("./createMediaSubscriber.ts", moduleUrl).href
        )) as typeof import("../../src/createMediaSubscriber");
        const context = new AudioContext();
        const other = new AudioContext();
        const destination = invalid === "closed" ? context.createGain() : other.createGain();
        if (invalid === "closed") await context.close();
        const subscriber = new MediaSubscriberImpl(
          "https://localhost.invalid",
          {
            namespace: ["invalid-output"],
            audio: { output: { context, destination } },
          },
          {},
        );
        const control = subscriber as unknown as {
          createOutputStream(): Promise<void>;
          audioTrackInfo: object;
        };
        control.audioTrackInfo = { name: "audio", packaging: "loc", isLive: true, codec: "opus" };
        let message = "";
        try {
          try {
            await control.createOutputStream();
          } catch (error) {
            message = error instanceof Error ? error.message : String(error);
          }
          await subscriber.close();
          return {
            message,
            contextClosed: context.state === "closed",
            otherClosed: other.state === "closed",
          };
        } finally {
          await subscriber.close();
          if (context.state !== "closed") await context.close();
          await other.close();
        }
      },
      { invalid },
    );
    assert.match(
      result.message,
      invalid === "closed" ? /open context/ : /matching destination.context/,
    );
    assert.equal(result.contextClosed, invalid === "closed");
    assert.equal(result.otherClosed, false);
  });
}
