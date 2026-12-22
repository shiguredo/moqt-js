/** 映像を購読しない音声で、復号後の到着から実際に描画した波形までを検証する。 */
import { assert, test } from "vite-plus/test";
import { AudioPlayoutSession, updateAudioOutputClock } from "./audioPlayoutSession";
import { AudioPlayoutTimingStats } from "./audioPlayoutTimingStats";
import { AudioRenderConcealer, enqueueAudioRenderBlock } from "./audioRenderConcealer";
import { AudioRenderQueue } from "./audioRenderQueue";
import { stretchForPlayout } from "./audioTimeStretch";
import type { PlayoutTimestampKind } from "./decodeInputTimestamps";
import { PlayoutTimeline } from "./timeline";

const SAMPLE_RATE = 48_000;
const FRAME_MS = 20;
const FRAME_SAMPLES = (SAMPLE_RATE * FRAME_MS) / 1_000;
// 200 Hz の音を使う。1 フレームにちょうど 4 周期入り、どの境界も元の波形は連続している。
const tone = Float32Array.from({ length: FRAME_SAMPLES }, (_, index) =>
  Math.sin((2 * Math.PI * index * 200) / SAMPLE_RATE),
);

/**
 * 一時的に配送が止まっても、その間の音を捨てずに元の順序でまとめて受け取る。
 * 予約の見込みだけでなく、周期の解析と伸縮を通した長さで次の音を並べる。
 * 出力の時計は実際に鳴っている位置より 31 ms 先を進み、配送余裕と合わせて 34 ms になる。
 */
function playAudioOnly(
  extraDelayMs: (mediaMs: number) => number | null,
  { useTimeline = true, minDelayMs = 50, durationMs = 12_000 } = {},
  timestampKind: PlayoutTimestampKind = "wallClock",
) {
  const timeOriginMs = performance.timeOrigin;
  const timeline = new PlayoutTimeline({
    timeOriginMs,
    audioMinDelayMs: minDelayMs,
    maxQueuedFrames: 24,
  });
  const timing = new AudioPlayoutTimingStats(10_000, timeOriginMs);
  const session = new AudioPlayoutSession({ timing, minDelayMs });
  const queue = new AudioRenderQueue(SAMPLE_RATE);
  const renderer = new AudioRenderConcealer(SAMPLE_RATE);
  let rendered = 0;
  let arrivalMs = 0;
  let previousMediaMs = -Infinity;
  let stretches = 0;
  const frames = [];
  for (let mediaMs = 0; mediaMs < durationMs; mediaMs += FRAME_MS) {
    const delayMs = extraDelayMs(mediaMs);
    if (delayMs === null) continue;
    arrivalMs = Math.max(arrivalMs, mediaMs + 100 + delayMs);
    const contextNowSeconds = (arrivalMs + 31) / 1_000;
    // 到着時点で既に描画した位置へは書き戻せない。一括到着の途中では時計を進めない。
    const end = Math.round(contextNowSeconds * SAMPLE_RATE);
    const outputStart = rendered;
    const output = new Float32Array(end - rendered);
    if (end > rendered) {
      const input = new Float32Array(end - rendered);
      queue.process([input], rendered);
      renderer.process([input], [output], rendered);
      rendered = end;
    }
    const timestamp =
      timestampKind === "wallClock"
        ? Math.round((timeOriginMs + mediaMs) * 1_000)
        : mediaMs * 1_000;
    const wallClockTimestamp = useTimeline && timestampKind === "wallClock" ? timestamp : null;
    updateAudioOutputClock(
      session.clock,
      timeline,
      null,
      { contextTime: arrivalMs / 1_000, performanceTime: arrivalMs },
      contextNowSeconds,
      arrivalMs,
      SAMPLE_RATE,
      wallClockTimestamp,
    );
    const targetMs =
      wallClockTimestamp === null
        ? null
        : timeline.presentationPerformanceMs("audio", wallClockTimestamp);
    const decision = session.scheduleAudio(
      { timeline, useTimeline, enforceTarget: false, timestampKind },
      { arrivalMs, targetMs, durationSeconds: FRAME_MS / 1_000 },
      contextNowSeconds,
      timestamp,
    );
    assert.equal(decision.kind, "play", "遅着を破棄して穴を減らさないこと");
    if (decision.kind !== "play") continue;
    assert.equal(decision.basis, "arrival");
    const history = mediaMs - previousMediaMs === FRAME_MS ? [tone] : [];
    const channels = stretchForPlayout([tone], SAMPLE_RATE, decision, history);
    const length = channels[0].length;
    if (length !== FRAME_SAMPLES) stretches++;
    const start = Math.round(decision.startAt * SAMPLE_RATE);
    assert.isAtLeast(start, rendered);
    enqueueAudioRenderBlock(queue, renderer, { start, sampleRate: SAMPLE_RATE, channels });
    session.playout.commit(decision, {
      startAt: decision.startAt,
      playedSeconds: length / SAMPLE_RATE,
    });
    // 波形の伸縮は通常の到着水準に合わせても、統計は実際の到着から予算を超えた分を数える。
    const startDelayMs = decision.startAt * 1_000 - arrivalMs;
    assert.closeTo(
      session.playout.lateness * 1_000,
      Math.max(0, startDelayMs - session.targetDelayMs),
      0.001,
      "吸収した遅着を予約の目標超過に含めないこと",
    );
    previousMediaMs = mediaMs;
    frames.push({
      mediaMs,
      start,
      outputStart,
      output,
      targetMs: session.targetDelayMs,
      depthMs: decision.startAt * 1_000 - mediaMs - 100,
      stretches,
      concealments: renderer.concealments,
      uncovered: renderer.uncoveredFrames,
    });
  }
  return frames;
}

test("音声だけでも反復する遅着を吸収し、届くたびに伸ばして縮める加工をしない", () => {
  // 毎秒 1 回だけ 65 ms 遅れる。固定 50 ms では出力の先行量を引くと余裕は 16 ms しかない。
  const repeated = (mediaMs: number) => (mediaMs % 1_000 === 500 ? 65 : 0);
  for (const useTimeline of [false, true]) {
    const settled = playAudioOnly(repeated, { useTimeline }).filter(
      (frame) => frame.mediaMs >= 6_000,
    );
    const first = settled[0];
    const last = settled[settled.length - 1];
    const concealments = last.concealments - first.concealments;
    const stretches = last.stretches - first.stretches;
    console.log(
      `自動調整 ${useTimeline ? "あり" : "なし"} の 6 秒間: 予算 ${last.targetMs.toFixed(1)} ms、補間 ${concealments} 回、伸縮 ${stretches} 回`,
    );
    if (!useTimeline) {
      assert.equal(last.targetMs, 50, "無効時は学習した予算を使わないこと");
      assert.isAtLeast(concealments, 5, "固定の深さでは繰り返し予約が尽きる条件であること");
      continue;
    }
    assert.closeTo(last.targetMs, 104, 0.01, "遅着の幅 70 ms に先行量 34 ms を 1 度だけ足すこと");
    assert.equal(concealments, 0, "予算が確保できた後に補間を繰り返さないこと");
    assert.equal(stretches, 0, "予算内の一括遅着では元の PCM を保つこと");
  }
});

test("一括遅着の幅が毎回違っても、学習後に描画した波形が元の音と連続して一致する", () => {
  // 通常の到着にも 0〜3 ms の揺れを加える。遅着のたびに深さを往復させると、
  // 破棄や補間がなくても波形の一部が重複したり、抜けたりする。
  const delays = [50, 62, 57, 65];
  const frames = playAudioOnly(
    (mediaMs) => {
      if (mediaMs % 1_000 === 500) return delays[Math.floor(mediaMs / 1_000) % delays.length];
      return (mediaMs / FRAME_MS) % 4;
    },
    { durationMs: 20_000 },
  );
  const settled = frames.slice(12_000 / FRAME_MS);
  const first = settled[0];
  const last = settled[settled.length - 1];
  assert.equal(last.concealments, first.concealments);
  assert.equal(last.stretches, first.stretches);
  // 予約の計算とは別に、観測開始後の出力をフレーム境界も含めて全サンプル比較する。
  let compared = 0;
  for (const { outputStart, output } of settled) {
    for (let index = Math.max(0, first.start - outputStart); index < output.length; index++) {
      if (output[index] !== tone[compared % FRAME_SAMPLES])
        assert.fail(`${compared} サンプル目で波形が変わった`);
      compared++;
    }
  }
  assert.isAbove(compared, 7 * SAMPLE_RATE);
});

test("壁時計を持たない音には出力先行量から推測した予算を適用しない", () => {
  // 最小値を出力の先行量より短くし、実際に間に合う位置と設定した予算を区別する。
  for (const kind of ["none", "mediaTime"] as const) {
    const frames = playAudioOnly(() => 0, { minDelayMs: 10, durationMs: 500 }, kind);
    const last = frames[frames.length - 1];
    assert.equal(last.targetMs, 10);
    assert.isAtLeast(last.depthMs, 33.99);
  }
});

test("安定時と単発の停滞では待ちを増やさず、媒体の欠落だけは補間に残す", () => {
  const frames = playAudioOnly((mediaMs) => {
    if (mediaMs === 1_000) return 240;
    if (mediaMs % 1_000 === 500) return null;
    return 0;
  });
  assert.isTrue(frames.every((frame) => frame.targetMs === 50));
  assert.isAtLeast(frames[frames.length - 1].concealments, 12, "欠けた音を詰めないこと");
  const quiet = playAudioOnly(() => 0, { minDelayMs: 10 });
  assert.closeTo(
    quiet[quiet.length - 1].targetMs,
    34,
    0.01,
    "先行量より浅い位置を目標にしないこと",
  );
  assert.equal(quiet[quiet.length - 1].stretches, 0);
});

test("補間しきれない停滞が 2 回続いたら深さを保ち、回線の回復後は下限へ戻す", () => {
  // 4 秒ごとの 180 ms の滞留では、後続が追いつく前に圧縮すると次の停滞でも予約が切れる。
  // 3 回目までに深さを確保し、その後は遅れが分布から外れるまで安定した音を送り続ける。
  const frames = playAudioOnly((mediaMs) => ([4_000, 8_000, 12_000].includes(mediaMs) ? 180 : 0), {
    durationMs: 50_000,
  });
  const learned = frames[9_000 / FRAME_MS];
  const repeated = frames[13_000 / FRAME_MS];
  const recovered = frames[frames.length - 1];
  assert.isAbove(learned.uncovered, 0, "最初は 100 ms の補間で覆えない停滞であること");
  assert.closeTo(learned.targetMs, 214, 0.01);
  assert.equal(repeated.uncovered, learned.uncovered);
  assert.equal(repeated.concealments, learned.concealments, "3 回目は補間を作らないこと");
  assert.equal(repeated.stretches, learned.stretches, "学習済みの一括遅着で伸縮しないこと");
  assert.equal(recovered.targetMs, 50);
  assert.closeTo(recovered.depthMs, 50, 5, "計器上の目標だけでなく、実際の待ちも戻ること");
});
