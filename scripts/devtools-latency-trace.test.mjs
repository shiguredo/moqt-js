/** 起動時の遅れを除外せず、実出力の記録を集計できることを確かめる。 */
import { test, assert } from "vite-plus/test";
import * as fc from "fast-check";
import { pairPresentationDelays, summarizeTimingTrace } from "./devtools-latency-trace.mjs";

/** 実音の記録を、20 ms の音声が連続した列として作る補助。 */
function audioPresentations(count, { frameMs = 20, lost = new Set(), delayMs = 100 } = {}) {
  return Array.from({ length: count }, (_, index) => index)
    .filter((index) => !lost.has(index))
    .map((index) => ({
      stream: "audio",
      atMs: index * frameMs + 10,
      timestampMs: index * frameMs,
      presentedMs: index * frameMs + delayMs,
      delayMs,
      // 長さは記録時に復号した AudioData のフレーム数から測った値である。
      durationMs: frameMs,
    }));
}

/** 30 fps の映像の記録を作る補助。 */
function videoPresentations(count, { delayMs = 105 } = {}) {
  return Array.from({ length: count }, (_, index) => {
    const timestampMs = (index * 1000) / 30;
    return {
      stream: "video",
      atMs: timestampMs + 10,
      timestampMs,
      presentedMs: timestampMs + delayMs,
      delayMs,
    };
  });
}

test("起動と定常の境界で標本を落としたり二重に数えたりしない", () => {
  // 分布は実測記録と同じ形式の数値列であり、音声出力 API の代用品は使わない。
  fc.assert(
    fc.property(fc.array(fc.integer({ min: 0, max: 10000 }), { minLength: 1 }), (times) => {
      const presentations = times.map((time) => ({
        stream: "audio",
        atMs: 100 + time,
        timestampMs: time,
        presentedMs: time + 80,
        delayMs: 80,
      }));
      const summary = summarizeTimingTrace({ presentations, arrivals: [], startedMs: 0 });
      assert.equal(summary.audio.whole.count, times.length);
      assert.equal(summary.audio.startup.count + summary.audio.steady.count, times.length);
    }),
  );
  const presentations = [0, 2999, 3000].map((time) => ({
    stream: "audio",
    atMs: time,
    timestampMs: time,
    presentedMs: time + 80,
    delayMs: 80,
  }));
  const summary = summarizeTimingTrace({ presentations, arrivals: [], startedMs: 0 });
  assert.equal(summary.audio.startup.count, 2);
  assert.equal(summary.audio.steady.count, 1);
});

test("無い記録や非有限の時刻を良好な分布として採用しない", () => {
  assert.isFalse(summarizeTimingTrace({ presentations: [], arrivals: [], startedMs: 0 }).valid);
  const record = {
    stream: "audio",
    atMs: 0,
    timestampMs: 0,
    presentedMs: 80,
    delayMs: 80,
  };
  for (const field of ["atMs", "timestampMs", "presentedMs", "delayMs"])
    assert.isFalse(
      summarizeTimingTrace({
        presentations: [{ ...record, [field]: Number.NaN }],
        arrivals: [],
        startedMs: 0,
      }).valid,
    );
});

test("音声と映像の媒体時刻の差を補正して同じ媒体時刻の同期を比較する", () => {
  // 音声は 20 ms、映像は 33 ms 間隔でも、表示の差は一定の 5 ms とする。
  const audio = audioPresentations(250, { delayMs: 80 });
  const video = videoPresentations(150, { delayMs: 85 });
  const summary = summarizeTimingTrace({
    presentations: [...audio, ...video],
    arrivals: [],
    startedMs: 0,
  });
  assert.isTrue(summary.valid);
  assert.equal(summary.audioFrameMs, 20, "実音 1 つの長さを記録の間隔から求めること");
  assert.equal(summary.uncoveredVideoCount, 0, "実音が続く間は欠測を作らないこと");
  assert.equal(summary.skew.whole.count, video.length);
  assert.equal(summary.skew.whole.p95, 5);
  assert.equal(summary.absoluteSkew.whole.p95, 5);
  assert.equal(summary.audio.whole.over200, 0);
  // 映像が音声より先に出る負のずれも、絶対値では同じ大きさとして検査する。
  for (const frame of video) frame.delayMs = 75;
  const leading = summarizeTimingTrace({
    presentations: [...audio, ...video],
    arrivals: [],
    startedMs: 0,
  });
  assert.equal(leading.skew.whole.p95, -5);
  assert.equal(leading.absoluteSkew.whole.p95, 5);
});

test("音声が欠落した区間の映像を実音の区間外で照合せず、欠測として数える", () => {
  // 20 ms の実音を 30 fps の映像と組にする。5% の音を欠落させると、実音の区間は
  // 20 ms より長い穴を持つ。従来の 40 ms 以内という照合は、その穴の映像まで
  // 直前の音と組にして、鳴っていない時刻の同期を測ったことにしていた。
  const lost = new Set([3, 9, 27, 41, 58, 73, 96, 118, 147, 171, 205, 233, 268, 291]);
  const audio = audioPresentations(300, { lost });
  const video = videoPresentations(180);
  const { pairs, uncoveredVideoCount } = pairPresentationDelays(audio, video);
  assert.equal(pairs.length + uncoveredVideoCount, video.length, "全映像を組か欠測に分けること");
  for (const pair of pairs) {
    const offsetMs = pair.timestampMs - pair.audioTimestampMs;
    assert.isAtLeast(offsetMs, 0, "組になった音声は映像より後から始まっていないこと");
    assert.isBelow(offsetMs, 20, "組になった音声は映像の時刻を実音として覆っていること");
  }
  // 40 ms 以内で照合していた規則なら組になった、欠落区間の映像の数を求める。
  const withinOldTolerance = video.filter((frame) => {
    const sound = audio.findLast((row) => row.timestampMs <= frame.timestampMs);
    return sound !== undefined && frame.timestampMs - sound.timestampMs <= 40;
  }).length;
  assert.isAbove(
    withinOldTolerance,
    pairs.length,
    "従来の 40 ms 以内の照合が実音の外まで組にしていたこと",
  );
  assert.isAbove(uncoveredVideoCount, 0, "欠落した音の区間を欠測として数えること");
  const summary = summarizeTimingTrace({
    presentations: [...audio, ...video],
    arrivals: [],
    startedMs: 0,
  });
  assert.equal(summary.audioFrameMs, 20);
  assert.equal(summary.uncoveredVideoCount, uncoveredVideoCount);
  assert.equal(summary.skew.whole.count, pairs.length);
  assert.isTrue(summary.valid, "95% 程度の実音が残る欠落なら同期の分布を採用すること");

  // 実音の欠落が大きい測定は、同期の分布を良好な結果として採用しない。
  const heavyLoss = new Set(
    Array.from({ length: 300 }, (_, index) => index).filter((index) => index % 5 !== 0),
  );
  const sparse = summarizeTimingTrace({
    presentations: [...audioPresentations(300, { lost: heavyLoss }), ...video],
    arrivals: [],
    startedMs: 0,
  });
  assert.isBelow(sparse.skew.whole.count, video.length * 0.9);
  assert.isFalse(sparse.valid, "実音を覆う映像が少ない測定は良好としないこと");
});

test("実音の長さが変わっても、組は実音の区間の中だけで作る", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(10, 20, 40),
      fc.array(fc.boolean(), { minLength: 1, maxLength: 60 }),
      fc.array(fc.double({ min: 0, max: 2400, noNaN: true }), { maxLength: 60 }),
      (frameMs, kept, videoTimes) => {
        const audio = kept.flatMap((keep, index) =>
          keep
            ? [
                {
                  timestampMs: index * frameMs,
                  atMs: index * frameMs,
                  presentedMs: index * frameMs + 80,
                  delayMs: 80,
                  durationMs: frameMs,
                },
              ]
            : [],
        );
        const video = videoTimes.map((timestampMs) => ({
          timestampMs,
          atMs: timestampMs,
          presentedMs: timestampMs + 85,
          delayMs: 85,
        }));
        const { pairs, uncoveredVideoCount } = pairPresentationDelays(audio, video);
        // 組になった映像と欠測の合計が、対象の全映像になる。
        assert.equal(pairs.length + uncoveredVideoCount, video.length);
        for (const pair of pairs) {
          const offsetMs = pair.timestampMs - pair.audioTimestampMs;
          assert.isAtLeast(offsetMs, 0);
          assert.isBelow(offsetMs, frameMs);
          assert.equal(pair.delayMs, 5);
        }
      },
    ),
  );
});

test("未来の音声予約も出力時刻で区切り、観測時刻と初回出力を区別する", () => {
  const trace = {
    startedMs: 0,
    stoppedMs: 5000,
    timeOriginMs: 100000,
    arrivals: [],
    presentations: [
      // 実音は 20 ms 間隔で続く。起動直後の 2 つは起動の区間へ入る。
      {
        stream: "audio",
        atMs: 50,
        timestampMs: 100000,
        presentedMs: 100100,
        delayMs: 100,
        durationMs: 20,
      },
      {
        stream: "audio",
        atMs: 55,
        timestampMs: 100020,
        presentedMs: 100120,
        delayMs: 100,
        durationMs: 20,
      },
      { stream: "video", atMs: 100, timestampMs: 100000, presentedMs: 100100, delayMs: 100 },
      // 長い欠落のあとの実音は定常の区間へ入る。
      {
        stream: "audio",
        atMs: 2900,
        timestampMs: 102880,
        presentedMs: 103200,
        delayMs: 320,
        durationMs: 20,
      },
      { stream: "video", atMs: 3200, timestampMs: 102890, presentedMs: 103210, delayMs: 320 },
      // 停止後が出力時刻になる予約は、まだ鳴った標本として扱わない。
      {
        stream: "audio",
        atMs: 4900,
        timestampMs: 104880,
        presentedMs: 105100,
        delayMs: 220,
        durationMs: 20,
      },
    ],
  };
  const summary = summarizeTimingTrace(trace);
  assert.isTrue(summary.valid);
  assert.equal(summary.audioFrameMs, 20);
  assert.equal(summary.uncoveredVideoCount, 0);
  assert.equal(summary.firstObservationAfterSubscribeMs, 50);
  assert.equal(summary.firstOutputAfterSubscribeMs, 100);
  assert.equal(summary.pendingAudioReservations, 1);
  assert.equal(summary.audio.whole.count, 3);
  assert.equal(summary.audio.startup.count, 2);
  assert.equal(summary.audio.steady.count, 1);
  assert.equal(summary.video.startup.count, 1);
  assert.equal(summary.absoluteSkew.steady.count, 1);
});
