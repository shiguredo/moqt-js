import { assert, test } from "vite-plus/test";
import * as fc from "fast-check";
import {
  AudioPlayoutScheduler,
  arrivalPlayoutDelaySeconds,
  AUDIO_PLAYOUT_BACKLOG_SECONDS,
} from "./audioPlayout";
import { AudioReceiveCatchUp } from "./audioReceiveCatchUp";
import { AudioPlayoutTimingStats } from "./audioPlayoutTimingStats";
import { compressSamples, stretchForPlayout } from "./audioTimeStretch";
import { PlayoutTimeline } from "./timeline";

test("周期のない音でも、連続した予約を途切れさせずに目標の増減に追従する", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(24_000, 44_100, 48_000, 96_000),
      fc.integer({ min: 40, max: 70 }),
      fc.integer(),
      (rate, stepMs, seed) => {
        const scheduler = new AudioPlayoutScheduler();
        const length = rate / 50;
        let state = seed;
        const nextSample = () => {
          state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
          return state / 2 ** 32 - 0.5;
        };
        let previousEnd = 0;
        let history: Float32Array<ArrayBuffer>[] = [];
        // 最初は 50 ms、続いて映像の分だけ目標を遅らせ、最後に元の遅延へ戻す。
        for (let index = 0; index <= 300; index++) {
          const now = index / 50;
          const delay = index > 0 && index <= 150 ? 0.05 + stepMs / 1000 : 0.05;
          const decision = scheduler.schedule(now, index * 20_000, 0.02, {
            targetStartSeconds: now + delay,
            enforceTarget: true,
            stretchMinSeconds: 0.005,
            arrivalSeconds: now,
            delaySeconds: 0.05,
            arrivalDelaySeconds: 0.05,
            presentationDelaySeconds: delay,
          });
          assert.equal(decision.kind, "play");
          if (decision.kind !== "play") return;
          if (index > 0) assert.closeTo(decision.startAt, previousEnd, 1e-9);
          const left = Float32Array.from({ length }, nextSample);
          const input = [left, left.map((value) => -value)];
          const output = stretchForPlayout(input, rate, decision, history);
          history = input;
          const [first, second] = output;
          assert.isDefined(first);
          assert.isDefined(second);
          assert.isAtMost(Math.abs(first.length - length), length * 0.025);
          assert.equal(first[0], left[0]);
          assert.equal(first.at(-1), left.at(-1));
          assert.equal(first.length, second.length);
          assert.isTrue(first.every((value, at) => value === -(second[at] ?? Number.NaN)));
          const playedSeconds = first.length / rate;
          scheduler.commit(decision, { startAt: decision.startAt, playedSeconds });
          previousEnd = decision.startAt + playedSeconds;
          const error = previousEnd - (now + delay + 0.02);
          if (index <= 150) assert.isAtMost(error, 1e-9);
          else assert.isAtLeast(error, -1e-9);
          if (index === 150 || index === 300) assert.closeTo(error, 0, 0.005 + 1e-9);
        }
      },
    ),
    { numRuns: 12 },
  );
});

// 実 PCM と各制御クラスを Session と同じ順で結ぶ。圧縮要求が成功したことにはせず、
// 波形処理が実際に削った長さだけを返す。ネットワークだけの停滞は decoder の再作成で
// 救済されないため、正常入力へ戻った後に再生の予約そのものが追いつく必要がある。
test("44.1 kHz でも通信停滞後に音声と映像が通常の遅延へ戻る", () => {
  fc.assert(
    fc.property(fc.integer({ min: 10, max: 50 }), (burstFrames) => {
      const timeline = new PlayoutTimeline({ timeOriginMs: 0, maxQueuedFrames: 24 });
      const scheduler = new AudioPlayoutScheduler();
      const timing = new AudioPlayoutTimingStats(1_000, 0);
      const catchUp = new AudioReceiveCatchUp();
      const sampleRate = 44_100;
      let lastAudioLagMs = 0;
      let dropped = 0;
      let dropsAfterBurst = 0;
      let recovering = false;
      const feed = (atMs: number, mediaMs: number): void => {
        timeline.observe("video", atMs, (atMs - 20) * 1_000);
        timeline.observe("audio", atMs, mediaMs * 1_000);
        catchUp.observe({
          nowMs: atMs,
          lagMs: atMs - mediaMs,
          inputLagMs: atMs - mediaMs,
          durationMs: 20,
          timestampMicros: mediaMs * 1_000,
        });
        timeline.observeAudioOutputLead(10, atMs);
        const targetMs = timeline.presentationPerformanceMs("audio", mediaMs * 1_000);
        const delaySeconds = (timeline.playoutDelayMs ?? 50) / 1_000;
        const decision = scheduler.schedule(atMs / 1_000, mediaMs * 1_000, 0.02, {
          targetStartSeconds: targetMs === null ? null : targetMs / 1_000,
          enforceTarget: true,
          stretchMinSeconds: timeline.compressionDeadbandSeconds(0.02),
          arrivalSeconds: atMs / 1_000,
          delaySeconds,
          arrivalDelaySeconds: arrivalPlayoutDelaySeconds(delaySeconds),
          presentationDelaySeconds: (timeline.presentationExtraDelayMs ?? 50) / 1_000,
        });
        if (decision.kind === "drop") {
          dropped++;
          if (recovering) dropsAfterBurst++;
          return;
        }
        const samples = Float32Array.from(
          { length: 882 },
          (_, index) => 0.3 * Math.sin(2 * Math.PI * 200 * (mediaMs / 1_000 + index / sampleRate)),
        );
        const compressed = compressSamples(
          [samples],
          sampleRate,
          Math.round(decision.compressSeconds * sampleRate),
        );
        scheduler.commit(decision, {
          startAt: decision.startAt,
          playedSeconds: (compressed.channels[0]?.length ?? 0) / sampleRate,
        });
        // 圧縮できた量にかかわらず、実音の終端は今回の予算と backlog の上限を守る。
        const endSeconds = decision.startAt + (compressed.channels[0]?.length ?? 0) / sampleRate;
        const budgetSeconds =
          decision.basis === "arrival"
            ? arrivalPlayoutDelaySeconds(delaySeconds)
            : Math.max(delaySeconds, (timeline.presentationExtraDelayMs ?? 50) / 1000);
        assert.isAtMost(
          endSeconds - atMs / 1000,
          budgetSeconds + AUDIO_PLAYOUT_BACKLOG_SECONDS + 1e-9,
        );
        const startMs = decision.startAt * 1_000;
        timing.recordPlay(
          atMs,
          targetMs,
          startMs,
          20 + (compressed.lengthChangeSamples * 1_000) / sampleRate,
          decision.basis,
          { startMs, outputPositionMs: atMs },
        );
        if (targetMs !== null)
          timeline.recordPresentation(
            "audio",
            mediaMs * 1_000,
            BigInt(Math.round(startMs * 1_000)),
            BigInt(Math.round(targetMs * 1_000)),
          );
        lastAudioLagMs = startMs - mediaMs;
      };
      for (let atMs = 1_000; atMs < 3_000; atMs += 20) feed(atMs, atMs - 20);
      const resumedAtMs = 3_000 + burstFrames * 20;
      for (let index = 0; index <= burstFrames; index++) feed(resumedAtMs, 2_980 + index * 20);
      recovering = true;
      // 停滞後も 10 秒間送り続け、余分な待ちが通常の予算へ戻ることを確かめる。
      for (let elapsed = 20; elapsed <= 10_000; elapsed += 20)
        feed(resumedAtMs + elapsed, resumedAtMs + elapsed - 20);
      // 上限を超える一括投入は破棄するが、通常到着へ戻った後に破棄を繰り返さない。
      assert.isAtMost(dropped, burstFrames);
      assert.equal(dropsAfterBurst, 0, "正常復帰後の音を破棄しないこと");
      assert.equal(
        catchUp.snapshot().catchUpStarts,
        0,
        "ネットワークの停滞で decoder を作り直さないこと",
      );
      assert.isAbove(scheduler.compressed, 0, "実際に音声を時間圧縮したこと");
      assert.isBelow(lastAudioLagMs, 100, "正常復帰後は通常の深さへ戻ること");
      assert.isBelow(
        Math.abs(lastAudioLagMs - (timeline.delayBreakdown.video.presentationDelayMs ?? 0)),
        30,
        "既存予約の遅れを解消し、映像と揃うこと",
      );
    }),
    { numRuns: 8 },
  );
});
