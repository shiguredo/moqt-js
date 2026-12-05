/**
 * Session の状態と停止待ちを実クラス・実時計で検証する。
 * AudioData / Web Audio は tests/e2e/media-playout-audio.spec.ts で実 API を使う。
 * 予約・圧縮・補間の境界値は各処理の単体テストと PBT が担当する。
 */
import { assert, test } from "vite-plus/test";
import {
  audioDrainPositionMs,
  AudioPlayoutSession,
  recordRenderedPosition,
  updateAudioOutputClock,
} from "./audioPlayoutSession";
import { AudioPlayoutTimingStats } from "./audioPlayoutTimingStats";
import { PlayoutTimeline } from "./timeline";
import { AudioOutputSync } from "./audioOutputSync";

function createSession(): { session: AudioPlayoutSession; timing: AudioPlayoutTimingStats } {
  const timing = new AudioPlayoutTimingStats(10_000, performance.timeOrigin);
  return { session: new AudioPlayoutSession({ timing }), timing };
}

// 出力時計と予約は AudioContext ごとに異なる。次の Context へ以前の予約位置を
// 持ち越さないことを、実 scheduler の状態で確かめる。
test("drainReserved: コールバックが throw しても結果を返す", async () => {
  // 注入されたコールバックは throw しない契約だが、throw しても drain を失敗させず、
  // 記録 (lastDrain) を残す。待ち終えた / 残り 0 として扱う
  const { session } = createSession();
  const result = await session.drainReserved({
    maxWaitMs: 30,
    flushedObjects: 1,
    isFlushSettled: () => {
      throw new Error("isFlushSettled が失敗した");
    },
    remainingFlushedObjects: () => {
      throw new Error("remainingFlushedObjects が失敗した");
    },
  });
  assert.strictEqual(result.flushedObjects, 1);
  assert.strictEqual(result.undecodedFlushedObjects, 0);
  assert.strictEqual(result.requestedMs, 30);
});

test("reset: 予約と出力時計と追いつきの状態を取り直す", () => {
  const { session } = createSession();
  session.clock.update({ contextTime: 10, performanceTime: 1_000 }, 10, 1_000);
  session.playout.schedule(10, 0, 0.02, {
    targetStartSeconds: 10.1,
    enforceTarget: true,
    delaySeconds: 0.1,
    arrivalSeconds: 10,
    arrivalDelaySeconds: 0.1,
    presentationDelaySeconds: 0.1,
  });
  session.catchUp.observe({ nowMs: 1_000, lagMs: 100, durationMs: 20, timestampMicros: 900_000 });
  session.reset();
  assert.isNull(session.clock.toPerformanceMs(0));
  assert.isNull(session.catchUp.snapshot().lagMs);
  const decision = session.playout.schedule(0, 0, 0.02, {
    targetStartSeconds: 0.1,
    enforceTarget: true,
    delaySeconds: 0.1,
    arrivalSeconds: 0,
    arrivalDelaySeconds: 0.1,
    presentationDelaySeconds: 0.1,
  });
  assert.equal(decision.kind, "play");
  if (decision.kind === "play")
    assert.closeTo(decision.startAt, 0.1, 1e-9, "旧 Context の終端を使わないこと");
});

test("releaseAudioContext: 出力時計を消し、累積の計器を残す", () => {
  const { session, timing } = createSession();
  timing.recordPlay(0, 50, 50, 20, "timestamp", { startMs: 50, outputPositionMs: 0 });
  session.clock.update({ contextTime: 10, performanceTime: 1_000 }, 10, 1_000);
  session.releaseAudioContext();
  assert.isNull(session.clock.toPerformanceMs(0));
  assert.equal(timing.snapshot(0).playedFrames, 1);
  // 出力を外した直後にも停止を記録できる。新しい出力へ備えた reset では予約を持ち越さない。
  assert.equal(timing.pendingMs(0), 20);
  session.reset();
  assert.equal(timing.pendingMs(0), 0);
});

test("代用時計への切り替えと実時計の復帰は、旧時計の残差と描画位置を失効させる", () => {
  const { session } = createSession();
  const timeOriginMs = performance.timeOrigin;
  const timeline = new PlayoutTimeline({ timeOriginMs, maxQueuedFrames: 24 });
  const history = new AudioOutputSync(48_000);
  const epoch = timeline.audioPresentationEpoch;
  const timestampMicroseconds = Math.round((timeOriginMs + 1_000) * 1_000);
  timeline.observe("audio", timeOriginMs + 1_000, timestampMicroseconds);
  timeline.observe("video", timeOriginMs + 1_000, timestampMicroseconds);
  // 実時計で観測した残差を入れる。次の 0 の組は Chrome の再開直後と同じ代用条件。
  updateAudioOutputClock(
    session.clock,
    timeline,
    history,
    { contextTime: 1, performanceTime: 1_000 },
    1.02,
    1_000,
    48_000,
  );
  timeline.recordPresentation(
    "audio",
    timestampMicroseconds,
    BigInt(timestampMicroseconds + 80_000),
    BigInt(timestampMicroseconds + 50_000),
  );
  assert.isAbove(timeline.delayBreakdown.audioPlayoutCorrectionMs, 0);
  const oldSpan = {
    kind: "real" as const,
    epoch,
    firstFrame: 49_000,
    endFrame: 49_100,
    timestampMicroseconds: 1_000_000,
  };
  history.record([oldSpan], epoch);
  assert.isNotNull(history.positionAt(49_000, epoch));

  updateAudioOutputClock(
    session.clock,
    timeline,
    history,
    { contextTime: 1.02, performanceTime: 0 },
    1.04,
    1_020,
    48_000,
  );
  assert.isTrue(session.clock.usingFallback);
  assert.equal(timeline.delayBreakdown.audioPlayoutCorrectionMs, 0);
  assert.isNull(history.positionAt(49_000, epoch));

  // 復帰時に旧描画通知が運ばれても、新しい出力の座標より前は使わない。
  updateAudioOutputClock(
    session.clock,
    timeline,
    history,
    { contextTime: 1.05, performanceTime: 1_050 },
    1.07,
    1_055,
    48_000,
  );
  history.record([oldSpan], epoch);
  assert.isTrue(session.clock.hasFreshOutputClock(1_055));
  assert.isFalse(session.clock.hasFreshOutputClock(1_055, 1.02));
  assert.isNull(history.positionAt(49_000, epoch));
});

test("描画報告は実績と位置を分けたまま、同じ観測で記録して旧世代と代用時計を採らない", () => {
  const { session } = createSession();
  const timeOriginMs = performance.timeOrigin;
  const timeline = new PlayoutTimeline({ timeOriginMs, maxQueuedFrames: 24 });
  const outputSync = new AudioOutputSync(48_000);
  const epoch = timeline.audioPresentationEpoch;
  const timestampMicroseconds = Math.round((timeOriginMs + 1_000) * 1_000);
  timeline.observe("audio", timeOriginMs + 1_000, timestampMicroseconds);
  // 実出力の時計を鮮度のある状態にする。報告の処理はこの観測時刻を使う。
  updateAudioOutputClock(
    session.clock,
    timeline,
    outputSync,
    { contextTime: 0.9, performanceTime: 900 },
    0.95,
    900,
    48_000,
  );
  const sample = {
    epoch,
    timestampMicroseconds,
    targetPerformanceMs: 950,
    contextTimeSeconds: 1,
  };
  const microsecondsPerFrame = 1_000_000 / 48_000;
  const realSpan = {
    kind: "real" as const,
    epoch,
    firstFrame: 49_000,
    endFrame: 49_100,
    timestampMicroseconds: 1_000_000,
  };
  const concealedSpan = {
    kind: "concealed" as const,
    epoch,
    firstFrame: 49_100,
    endFrame: 49_200,
    timestampMicroseconds: 1_000_000 + 100 * microsecondsPerFrame,
  };

  // 位置だけの報告でも、実音と補間の区別を保って記録する。
  recordRenderedPosition(session.clock, timeline, outputSync, { spans: [realSpan] }, 900);
  assert.deepEqual(outputSync.positionAt(49_000, epoch), {
    kind: "real",
    timestampMicroseconds: 1_000_000,
  });
  const correctionBefore = timeline.delayBreakdown.audioPlayoutCorrectionMs;

  // 実績と位置が同じ報告で届いても、実績を記録し、補間は補間のまま残す。
  recordRenderedPosition(
    session.clock,
    timeline,
    outputSync,
    { sample, spans: [concealedSpan] },
    900,
  );
  assert.isAbove(
    timeline.delayBreakdown.audioPlayoutCorrectionMs,
    correctionBefore,
    "実績を記録すること",
  );
  assert.equal(
    outputSync.positionAt(49_150, epoch)?.kind,
    "concealed",
    "補間を実音と区別して記録すること",
  );

  // 世代をまたぐ量子が届いても、旧世代の時刻と位置だけを捨てる。
  timeline.resetStream("audio");
  const currentEpoch = timeline.audioPresentationEpoch;
  const currentSpan = { ...realSpan, epoch: currentEpoch, firstFrame: 50_500, endFrame: 50_600 };
  outputSync.clear(0);
  recordRenderedPosition(
    session.clock,
    timeline,
    outputSync,
    { sample, spans: [realSpan, currentSpan] },
    900,
  );
  assert.equal(timeline.delayBreakdown.audioPlayoutCorrectionMs, 0, "旧世代の実績を採らないこと");
  assert.isNull(outputSync.positionAt(49_000, currentEpoch), "旧世代の位置を採らないこと");
  assert.isNotNull(outputSync.positionAt(50_500, currentEpoch), "新世代の範囲は捨てないこと");

  // 代用時計の観測は、実績にも位置にも使わない。
  updateAudioOutputClock(
    session.clock,
    timeline,
    outputSync,
    { contextTime: 1.04, performanceTime: 0 },
    1.05,
    1_040,
    48_000,
  );
  assert.isTrue(session.clock.usingFallback);
  recordRenderedPosition(
    session.clock,
    timeline,
    outputSync,
    { sample: { ...sample, epoch: currentEpoch }, spans: [currentSpan] },
    1_040,
  );
  assert.equal(timeline.delayBreakdown.audioPlayoutCorrectionMs, 0, "代用時計で実績を採らないこと");
  assert.isNull(outputSync.positionAt(50_500, currentEpoch), "代用時計で位置を採らないこと");

  // 実時計が戻った後は、同じ報告を受け付ける。
  updateAudioOutputClock(
    session.clock,
    timeline,
    outputSync,
    { contextTime: 1.06, performanceTime: 1_060 },
    1.08,
    1_065,
    48_000,
  );
  assert.isFalse(session.clock.usingFallback);
  const recoveredSpan = {
    ...currentSpan,
    firstFrame: 52_000,
    endFrame: 52_100,
  };
  recordRenderedPosition(session.clock, timeline, outputSync, { spans: [recoveredSpan] }, 1_065);
  assert.isNotNull(outputSync.positionAt(52_000, currentEpoch), "実時計の復帰後は記録すること");
});

test("代用時計へ切り替えた音の到着を、失効した予算で共有解除しない", () => {
  const { session } = createSession();
  const timeOriginMs = performance.timeOrigin;
  const timeline = new PlayoutTimeline({ timeOriginMs, maxQueuedFrames: 24 });
  const toTimestamp = (ms: number): number => Math.round((timeOriginMs + ms) * 1000);
  // 60 fps の映像で、キュー 24 枚のうち 20 枚分 (約 333.3 ms) が遅れの上限になる。
  // 音声と映像の到着基準の差は -220 ms で、音声の出力予算が 100 ms でも共有できる。
  const videoTimestamp = toTimestamp(800 + 1000 / 60);
  timeline.observe("video", timeOriginMs + 1020, toTimestamp(800));
  timeline.observe("video", timeOriginMs + 1020 + 1000 / 60, videoTimestamp);
  timeline.observe("audio", timeOriginMs + 1040, toTimestamp(1040));
  updateAudioOutputClock(
    session.clock,
    timeline,
    null,
    { contextTime: 1, performanceTime: 1040 },
    1.097,
    1040,
    48_000,
  );
  assert.closeTo(timeline.delayBreakdown.presentationDelayCapMs, 1000 / 3, 0.03);
  assert.closeTo(timeline.audioDelayStats().targetMs, 100, 1e-6);
  assert.closeTo(timeline.delayBreakdown.baseDifferenceMs ?? Number.NaN, -220, 0.001);
  assert.isTrue(timeline.sharingBases);

  // 次の音で基準の差が -250 ms へ動き、同時に時計が代用へ切り替わる。古い 100 ms を
  // 使って一度共有を解除すると、予算を 50 ms へ戻しても hold が残って映像の時刻が失われる。
  updateAudioOutputClock(
    session.clock,
    timeline,
    null,
    { contextTime: 1.02, performanceTime: 0 },
    1.117,
    1060,
    48_000,
    toTimestamp(1090),
  );
  assert.isTrue(session.clock.usingFallback);
  assert.closeTo(timeline.delayBreakdown.baseDifferenceMs ?? Number.NaN, -250, 0.001);
  assert.isNull(timeline.audioDelayStats().outputLeadMs);
  assert.equal(timeline.delayBreakdown.unsharedReason, "none");
  assert.isNotNull(timeline.presentationPerformanceMs("video", videoTimestamp));
});

// 出力をまだ観測していない状態で、経過時間だけから再生済みとは判定しない。
// 実 Context での鳴り切りはブラウザー試験で確認する。
test("drainReserved: 実出力を観測していなければ時刻だけで再生済みにしない", async () => {
  const { session, timing } = createSession();
  const nowMs = performance.now();
  timing.recordPlay(nowMs, null, nowMs, 20, "arrival", { startMs: 0, outputPositionMs: 0 });
  const result = await session.drainReserved({ maxWaitMs: 40 });
  assert.equal(result.pendingMsAtStart, 20);
  assert.equal(result.cutMs, 20);
  assert.equal(result.playedMs, 0);
  assert.equal(timing.snapshot(performance.now()).missedByReason.stopped.ms, 20);
});

test("drainReserved: 待つ上限で打ち切り、予約の残りを stopped にする", async () => {
  const { session, timing } = createSession();
  const nowMs = performance.now();
  timing.recordPlay(nowMs, nowMs + 10_000, nowMs + 10_000, 20, "timestamp", {
    startMs: 10_000,
    outputPositionMs: 0,
  });
  const result = await session.drainReserved({ maxWaitMs: 5 });
  assert.equal(result.cutMs, 20);
  assert.equal(result.requestedMs, 5);
  assert.equal(timing.snapshot(performance.now()).missedByReason.stopped.ms, 20);
});

test("停止位置は音声の時計だけを使い、実出力の観測が無効なら前進しない", () => {
  // 未観測の currentTime はレンダラーの先行位置なので、聴こえた位置として採らない。
  assert.equal(audioDrainPositionMs({ contextTime: 0, performanceTime: 0 }, 1.08, 0), 0);
  const positionMs = audioDrainPositionMs({ contextTime: 1.05, performanceTime: 1_000 }, 1.08, 0);
  assert.equal(positionMs, 1_050);
  // 時計が代用になっても、また再開時に古い位置が返っても、確認済みの位置だけを維持する。
  assert.equal(
    audioDrainPositionMs({ contextTime: 1.15, performanceTime: 0 }, 1.2, positionMs),
    1_050,
  );
  assert.equal(
    audioDrainPositionMs({ contextTime: 1, performanceTime: 1_100 }, 1.2, positionMs),
    1_050,
  );
  // 実時計復帰時は performanceTime の対応が変わっても Context の位置をそのまま採る。
  assert.equal(
    audioDrainPositionMs({ contextTime: 1.12, performanceTime: 1_250 }, 1.2, positionMs),
    1_120,
  );
});

test("drainReserved: 待ち合わせ中の受理だけを開始時の予約に含める", async () => {
  const { session, timing } = createSession();
  const nowMs = performance.now();
  const futureMs = nowMs + 10_000;
  timing.recordRepairScheduled(1, nowMs, null, futureMs, 20, "arrival", {
    startMs: 10_000,
    outputPositionMs: 0,
  });
  timing.recordRepairScheduled(2, nowMs, null, futureMs + 20, 20, "arrival", {
    startMs: 10_020,
    outputPositionMs: 0,
  });
  timing.recordPlay(nowMs, null, futureMs + 40, 20, "arrival", {
    startMs: 10_040,
    outputPositionMs: 0,
  });
  // drain が開始位置を読んだ後に、Worklet の判定と同じ順で結果を記録する。
  const result = session.drainReserved({ maxWaitMs: 5 });
  timing.recordRepairResult(1, false);
  timing.recordRepairResult(2, true);
  const drain = await result;

  assert.equal(drain.pendingMsAtStart, 40);
  assert.equal(drain.cutMs, 40);
  assert.equal(drain.playedMs, 0, "拒否で減った予約残を再生量と見なさないこと");
  const snapshot = timing.snapshot(performance.now());
  assert.deepEqual(snapshot.missedByReason.stopped, { count: 2, ms: 40 });
  assert.equal(snapshot.repairRejectedFrames, 1);
});

test("drainReserved: 結果待ちの差し込みは期限で打ち切り、停止量を後から増やさない", async () => {
  const { session, timing } = createSession();
  const nowMs = performance.now();
  const futureMs = nowMs + 10_000;
  timing.recordRepairScheduled(1, nowMs, null, futureMs, 20, "arrival", {
    startMs: 10_000,
    outputPositionMs: 0,
  });
  timing.recordRepairScheduled(2, nowMs, null, futureMs + 20, 20, "arrival", {
    startMs: 10_020,
    outputPositionMs: 0,
  });

  // 上限で結果がまだ無いときは、受理も拒否も推測しない。後で受け取った拒否は専用の計器に
  // 残すが、受理を受け取っても確定済みの停止台帳に登録し直さない。
  let settled = false;
  const drain = session.drainReserved({ maxWaitMs: 50 }).then((result) => {
    settled = true;
    return result;
  });
  await Promise.resolve();
  assert.isFalse(settled, "通常の予約が無くても、差し込みの応答は待ち合わせること");
  const result = await drain;
  assert.equal(result.requestedMs, 50);
  assert.equal(result.pendingMsAtStart, 0);
  assert.equal(result.cutMs, 0);
  assert.equal(result.playedMs, 0);
  assert.equal(timing.snapshot(performance.now()).repairRejectedFrames, 0);

  timing.recordRepairResult(1, true);
  timing.recordRepairResult(2, false);
  session.recordStopped();
  const snapshot = timing.snapshot(performance.now());
  assert.equal(snapshot.repairRejectedFrames, 1);
  assert.equal(snapshot.repairRejectedMs, 20);
  assert.equal(snapshot.missedByReason.stopped.ms, 0);
});

test("drainReserved: 実際の非同期完了を待ってから終了する", async () => {
  const { session } = createSession();
  let settled = false;
  const completion = new Promise<void>((resolve) => {
    setTimeout(() => {
      settled = true;
      resolve();
    }, 20);
  });
  const result = await session.drainReserved({ isFlushSettled: () => settled, flushedObjects: 1 });
  assert.isTrue(settled, "非同期の完了を待つこと");
  assert.equal(result.flushedObjects, 1);
  assert.equal(result.cutMs, 0);
  await completion;
});

test("drainReserved: 待ち時間内に終わらなかった処理の件数を残す", async () => {
  const { session } = createSession();
  let remaining = 3;
  const completion = new Promise<void>((resolve) => {
    setTimeout(() => {
      remaining = 0;
      resolve();
    }, 100);
  });
  const result = await session.drainReserved({
    maxWaitMs: 5,
    isFlushSettled: () => remaining === 0,
    remainingFlushedObjects: () => remaining,
    flushedObjects: 3,
  });
  assert.equal(result.undecodedFlushedObjects, 3);
  assert.equal(result.cutMs, 0);
  await completion;
});

test("drainReserved: 予約も未完了処理も無ければ待たない", async () => {
  const { session } = createSession();
  const result = await session.drainReserved();
  assert.equal(result.cutMs, 0);
  assert.equal(result.playedMs, 0);
});
