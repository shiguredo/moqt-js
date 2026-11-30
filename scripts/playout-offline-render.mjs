/** 決めた到着と目標で、本番の予約、時間伸縮、Worklet の出力を実際に通す。 */
import { AudioPlayoutSession } from "../src/playout/audioPlayoutSession.ts";
import { AudioPlayoutTimingStats } from "../src/playout/audioPlayoutTimingStats.ts";

export async function renderAudioFrames({
  contextRate,
  sampleRate,
  frames,
  firstStartSeconds,
  loseFrameAfterCompression = false,
}) {
  const last = frames.at(-1);
  if (last === undefined) throw new Error("Offline playout requires audio frames");
  const expectedEndSeconds =
    firstStartSeconds + last.timestamp / 1_000_000 + last.samples.length / sampleRate;
  const context = new OfflineAudioContext(
    1,
    Math.ceil((expectedEndSeconds + 0.5) * contextRate),
    contextRate,
  );
  const timing = new AudioPlayoutTimingStats(10_000, performance.timeOrigin);
  const session = new AudioPlayoutSession({ timing });
  const output = { context, destination: context.destination };
  // 描画前は Context の時刻が 0 のままなので、到着時刻を予約器へ明示する。
  // 出力は差し替えず、予約した PCM を実際の Worklet と OfflineAudioContext で描画する。
  await session.prepareOutput(output);
  let endSeconds = 0;
  let skipNext = false;
  let dropsAfterCompression = 0;
  for (const { timestamp, samples, targetOffsetSeconds = 0 } of frames) {
    if (skipNext) {
      dropsAfterCompression++;
      skipNext = false;
      continue;
    }
    const atSeconds = timestamp / 1_000_000;
    const target = firstStartSeconds + atSeconds + targetOffsetSeconds;
    const durationSeconds = samples.length / sampleRate;
    const delaySeconds = Math.max(firstStartSeconds, target - atSeconds);
    const decision = session.playout.schedule(atSeconds, timestamp, durationSeconds, {
      targetStartSeconds: target,
      enforceTarget: true,
      arrivalSeconds: atSeconds,
      delaySeconds,
      arrivalDelaySeconds: firstStartSeconds,
      presentationDelaySeconds: delaySeconds,
    });
    if (decision.kind !== "play") throw new Error(`Offline audio was dropped: ${timestamp} µs`);
    const data = new AudioData({
      format: "f32-planar",
      sampleRate,
      numberOfChannels: 1,
      numberOfFrames: samples.length,
      timestamp: Math.round(timestamp),
      data: samples,
    });
    try {
      const played = session.playSound(
        output,
        decision,
        data,
        session.copyChannels(data),
        data.timestamp,
      );
      session.playout.commit(decision, {
        startAt: played.startAtSeconds,
        playedSeconds: played.playedSeconds,
      });
      // 圧縮の要求だけではなく、実際に短くなったフレームの直後だけを落とす。
      skipNext = loseFrameAfterCompression && played.playedSeconds < durationSeconds;
      endSeconds = played.startAtSeconds + played.playedSeconds;
    } finally {
      data.close();
    }
  }
  if (endSeconds > context.length / contextRate - 0.1)
    throw new Error("Offline playout exceeded the capture duration");

  // 末尾以降の無音は欠落と数えない。実際の描画統計 (1024 サンプル周期) が届くまで進める。
  session.renderer.stop(endSeconds);
  await session.prepareOutput(output);
  const suspension = context.suspend(endSeconds + 0.05);
  const rendering = context.startRendering();
  const [rendered] = await Promise.all([
    rendering,
    suspension.then(async () => {
      try {
        await session.prepareOutput(output);
      } finally {
        await context.resume();
      }
    }),
  ]);
  const statistics = timing.snapshot(performance.now());
  const samples = rendered.getChannelData(0);
  if (
    !samples.every((sample) => Number.isFinite(sample)) ||
    !samples.some((sample) => Math.abs(sample) > 1e-7)
  )
    throw new Error("Offline audio did not produce finite active PCM");
  return {
    samples,
    endSeconds,
    expectedEndSeconds,
    compressedMs: session.playout.compressed * 1000,
    expandedMs: session.playout.expanded * 1000,
    dropsAfterCompression,
    concealedMs: session.playout.concealed * 1000,
    gapMs: statistics.gapMs,
    boundaryStepMax: statistics.boundaryStepMax,
  };
}
