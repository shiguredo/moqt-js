/** 予約は計画と確定を分離し、実際に投入した PCM だけが次の予約を動かす。 */
import { test, assert } from "vite-plus/test";
import {
  AudioPlayoutScheduler,
  AudioClockBridge,
  AUDIO_CLOCK_MAX_CHANGE_MS,
  AUDIO_CLOCK_STALL_MS,
  type AudioPlayoutDecision,
  type AudioPlayoutTarget,
} from "./audioPlayout";

const EPSILON = 1e-9;
function valueOf(value: number | null): number {
  assert.isNotNull(value);
  return value ?? 0;
}
function target(now: number, timestamp: number | null = null): AudioPlayoutTarget {
  return {
    arrivalSeconds: now,
    targetStartSeconds: timestamp,
    enforceTarget: timestamp !== null,
    delaySeconds: 0.05,
    arrivalDelaySeconds: 0.05,
    presentationDelaySeconds: 0.05,
  };
}
function play(decision: AudioPlayoutDecision): Extract<AudioPlayoutDecision, { kind: "play" }> {
  assert.equal(decision.kind, "play");
  if (decision.kind !== "play") throw new Error("再生計画が必要です");
  return decision;
}

test("投入に失敗した計画は予約位置・時間伸縮・再同期の実績を変更しない", () => {
  const scheduler = new AudioPlayoutScheduler();
  const failed = play(scheduler.schedule(1, 0, 0.02, target(1)));
  const accepted = play(scheduler.schedule(1, 20000, 0.02, target(1)));
  assert.equal(accepted.startAt, failed.startAt);
  assert.equal(scheduler.compressed, 0);
  assert.equal(scheduler.rebases, 0);
  assert.throws(() => scheduler.commit(failed, { startAt: failed.startAt, playedSeconds: 0.02 }));
  scheduler.commit(accepted, { startAt: accepted.startAt, playedSeconds: 0.02 });
  assert.throws(() =>
    scheduler.commit(accepted, { startAt: accepted.startAt, playedSeconds: 0.02 }),
  );
  assert.closeTo(play(scheduler.schedule(1, 40000, 0.02, target(1))).startAt, 1.07, EPSILON);
});

test("実際の開始と長さを一度に確定し、サンプル丸めと媒体の欠落を保つ", () => {
  const scheduler = new AudioPlayoutScheduler();
  const first = play(scheduler.schedule(1, 0, 0.02, target(1)));
  const actualStart = first.startAt + 0.012;
  const actualDuration = 881 / 44100;
  scheduler.commit(first, { startAt: actualStart, playedSeconds: actualDuration });
  const next = play(scheduler.schedule(1, 40000, 0.02, target(1)));
  assert.closeTo(next.startAt, actualStart + actualDuration + 0.02, EPSILON);
  assert.closeTo(next.totalGapSeconds, 0.02, EPSILON);
});

test("過去の 10 秒分を一括投入しても圧縮の成功を仮定せず終端を 300 ms 以内に保つ", () => {
  for (const timestampBasis of [false, true]) {
    const scheduler = new AudioPlayoutScheduler();
    let end = 20;
    for (let index = 0; index < 1000; index++) {
      const decision = scheduler.schedule(
        20,
        index * 10000,
        0.01,
        target(20, timestampBasis ? 10 + index * 0.01 : null),
      );
      if (decision.kind === "drop") continue;
      end = decision.startAt + 0.01;
      assert.isAtMost(end, 20.3 + EPSILON);
      scheduler.commit(decision, { startAt: decision.startAt, playedSeconds: 0.01 });
    }
    assert.isAbove(scheduler.drops, 0);
    assert.equal(scheduler.schedule(end, 10000000, 0.01, target(end)).kind, "play");
  }
});

test("終端超過で破棄した音は到着基準を移動しない", () => {
  const scheduler = new AudioPlayoutScheduler();
  const first = play(scheduler.schedule(0, 0, 0.02, target(0)));
  scheduler.commit(first, { startAt: first.startAt, playedSeconds: 0.02 });
  assert.equal(scheduler.schedule(0, 10000000, 0.02, target(0.24)).kind, "drop");
  assert.equal(scheduler.rebases, 0);
  assert.closeTo(play(scheduler.schedule(0, 20000, 0.02, target(0))).startAt, 0.07, EPSILON);
});

test("曖昧な音は出力の末尾へ並べ、次の音に時刻差の穴を残さない", () => {
  const scheduler = new AudioPlayoutScheduler();
  const first = play(scheduler.schedule(1, 0, 0.02, target(1)));
  scheduler.commit(first, { startAt: first.startAt, playedSeconds: 0.02 });
  const untimed = play(scheduler.schedule(1, null, 0.02, target(1)));
  assert.closeTo(untimed.startAt, 1.07, EPSILON);
  scheduler.commit(untimed, { startAt: untimed.startAt, playedSeconds: 0.02 });

  // 直前の音とどの媒体区間が連続するかは分からない。偽の時刻を起点に穴を予約しない。
  const next = play(scheduler.schedule(1.04, 100_000, 0.02, target(1.04)));
  assert.closeTo(next.startAt, 1.09, EPSILON);
  assert.closeTo(next.totalGapSeconds, 0, EPSILON);
});

test("到着基準と時刻基準の両方で実適用した圧縮量だけを引き継ぐ", () => {
  for (const timestampBasis of [false, true]) {
    const scheduler = new AudioPlayoutScheduler();
    const first = play(scheduler.schedule(1, 0, 0.02, target(1, 1.2)));
    scheduler.commit(first, { startAt: first.startAt, playedSeconds: 0.02 });
    const second = play(
      scheduler.schedule(1.02, 20000, 0.02, target(1.02, timestampBasis ? 1.07 : null)),
    );
    assert.isAbove(second.compressSeconds, 0);
    scheduler.commit(second, { startAt: second.startAt, playedSeconds: 0.015 });
    assert.closeTo(scheduler.compressed, 0.005, EPSILON);
    assert.closeTo(
      play(scheduler.schedule(1.04, 40000, 0.02, target(1.04, timestampBasis ? 1.09 : null)))
        .startAt,
      1.235,
      EPSILON,
    );
  }
});

test("到着が途切れた後は即時に再開し、伸長を実適用した場合だけ深さを戻す", () => {
  const scheduler = new AudioPlayoutScheduler();
  const first = play(scheduler.schedule(0, 0, 0.02, target(0)));
  scheduler.commit(first, { startAt: first.startAt, playedSeconds: 0.02 });
  const recovery = play(scheduler.schedule(0.2, 20000, 0.02, target(0.2)));
  assert.closeTo(recovery.startAt, 0.21, EPSILON);
  assert.isAbove(recovery.expandSeconds, 0);
  scheduler.commit(recovery, { startAt: recovery.startAt, playedSeconds: 0.025 });
  assert.closeTo(scheduler.expanded, 0.005, EPSILON);
  assert.equal(scheduler.rebases, 1);
  assert.closeTo(play(scheduler.schedule(0.22, 40000, 0.02, target(0.22))).startAt, 0.235, EPSILON);
});

test("現在の出力先行量が下限なら圧縮による穴を作らない", () => {
  const scheduler = new AudioPlayoutScheduler();
  for (let index = 0; index < 100; index++) {
    const now = 1 + index * 0.02;
    const decision = play(scheduler.schedule(now, index * 20000, 0.02, target(now, now - 0.03)));
    assert.equal(decision.compressSeconds, 0);
    scheduler.commit(decision, { startAt: decision.startAt, playedSeconds: 0.02 });
  }
});

test("微小な目標移動は前の終端に接続し、大きな媒体の隙間は残す", () => {
  const scheduler = new AudioPlayoutScheduler();
  const first = play(scheduler.schedule(0, 0, 0.02, target(0, 0.05)));
  scheduler.commit(first, { startAt: first.startAt, playedSeconds: 0.02 });
  const next = play(scheduler.schedule(0.02, 20000, 0.02, target(0.02, 0.0704)));
  assert.closeTo(next.startAt, 0.07, EPSILON);
  assert.equal(next.totalGapSeconds, 0);
});

test("媒体が連続していれば目標が後ろへ動いても穴を作らず、足りない深さは伸長で戻す", () => {
  const scheduler = new AudioPlayoutScheduler();
  const first = play(scheduler.schedule(0, 0, 0.02, target(0, 0.05)));
  scheduler.commit(first, { startAt: first.startAt, playedSeconds: 0.02 });
  // 目標が 30 ms 後ろへ動いた (揺らぎの推定や同期の補償が増えた) が、媒体は直前の音の続きで
  // ある。目標の位置へ置くと、欠けていない音の間に 30 ms の穴ができて補間が入る
  const next = play(scheduler.schedule(0.02, 20000, 0.02, target(0.02, 0.1)));
  assert.closeTo(next.startAt, 0.07, EPSILON, "直前の音の終端へつなぐこと");
  assert.equal(next.totalGapSeconds, 0, "穴を作らないこと");
  assert.isAbove(next.expandSeconds, 0, "足りない深さは時間伸長で戻すこと");
  scheduler.commit(next, { startAt: next.startAt, playedSeconds: 0.02 + next.expandSeconds });

  // 媒体が実際に 1 フレーム欠けたときは、その長さの穴を残して目標の位置へ置く。つなぐと
  // 欠けた分だけ再生位置が早まり、後から届いた音を差し込む場所も無くなる
  const afterLoss = play(scheduler.schedule(0.06, 60000, 0.02, target(0.06, 0.14)));
  assert.closeTo(afterLoss.startAt, 0.14, EPSILON, "欠けた後は目標の位置へ置くこと");
  assert.isAbove(afterLoss.totalGapSeconds, 0, "欠けた媒体の分の穴を残すこと");
});

/**
 * 予算 200 ms の時刻基準の目標
 *
 * 到着は `now` と同じ時刻とする。到着から予算の深さを保つ位置は `now + 0.2` になる。
 */
function timedTarget(now: number, targetStartSeconds: number): AudioPlayoutTarget {
  return {
    arrivalSeconds: now,
    targetStartSeconds,
    enforceTarget: true,
    delaySeconds: 0.2,
    arrivalDelaySeconds: 0.1,
    presentationDelaySeconds: 0.2,
  };
}

/**
 * 予定どおりの 1 フレームを鳴らした後、次のフレームが予定を約 300 ms 過ぎて届く状態を作る
 *
 * 媒体は 20 ms ごとに連続し、添字 i のフレームの予定は `1.2 + i * 0.02` 秒である。
 * 戻り値の時点で、遅着で予約が尽きた回数は 1 回 (時刻 1.5 秒) である。
 */
function startWithOneLateUnderrun(scheduler: AudioPlayoutScheduler): void {
  const first = play(scheduler.schedule(1, 0, 0.02, timedTarget(1, 1.2)));
  scheduler.commit(first, { startAt: first.startAt, playedSeconds: 0.02 });
  // 予定 (1.22 秒) を過ぎた 1.5 秒に届く。予約は 1.22 秒で尽きている
  const late = play(scheduler.schedule(1.5, 20_000, 0.02, timedTarget(1.5, 1.22)));
  assert.closeTo(late.startAt, 1.51, EPSILON, "尽きた後の音は書ける最も早い位置へ置くこと");
  assert.equal(late.expandSeconds, 0, "1 回目の遅着では伸長しないこと");
  scheduler.commit(late, { startAt: late.startAt, playedSeconds: 0.02 });
}

test("遅着で予約が尽きることが続く間は、圧縮を止めて到着から予算の深さへ戻す", () => {
  const scheduler = new AudioPlayoutScheduler();
  startWithOneLateUnderrun(scheduler);
  // 1 回目の遅着と一緒に届いた続きは、従来どおり予定へ戻すために圧縮を求める
  const firstClump = play(scheduler.schedule(1.5, 40_000, 0.02, timedTarget(1.5, 1.24)));
  assert.isAbove(firstClump.compressSeconds, 0, "1 回だけの遅着では予定へ戻すこと");
  scheduler.commit(firstClump, { startAt: firstClump.startAt, playedSeconds: 0.02 });
  assert.equal(scheduler.starvations, 0);

  // 100 ms 後に再び予約が尽きてから届く。到着が再生に追い付いていない (供給不足)。
  // 書ける最も早い位置 (1.61 秒) へ置くと、次に届くまでにまた尽きる
  const second = play(scheduler.schedule(1.6, 60_000, 0.02, timedTarget(1.6, 1.26)));
  assert.closeTo(second.startAt, 1.63, EPSILON, "1 フレーム分だけ深く置くこと");
  assert.closeTo(second.totalGapSeconds, 0.08, EPSILON);
  assert.equal(second.compressSeconds, 0);
  assert.closeTo(second.expandSeconds, 0.02, EPSILON, "尽きた直後の音から伸長を求めること");
  scheduler.commit(second, { startAt: second.startAt, playedSeconds: 0.025 });
  assert.equal(scheduler.starvations, 1);

  // 溜まっていた続きがまとめて届く。時刻基準の予定は過去にあるが、到着から予算の深さ
  // (1.6 + 0.2 = 1.8 秒) に届くまでは圧縮せず、伸長を求める。伸長は成立しなかったとする
  let compressedAt: number | null = null;
  for (let index = 4; index < 16; index++) {
    const decision = play(
      scheduler.schedule(1.6, index * 20_000, 0.02, timedTarget(1.6, 1.2 + index * 0.02)),
    );
    assert.equal(decision.totalGapSeconds, 0, "連続する媒体の間に穴を作らないこと");
    if (decision.startAt < 1.8 - 0.02 - 1e-6) {
      assert.equal(decision.compressSeconds, 0, "深さが足りない間は圧縮しないこと");
      assert.isAbove(decision.expandSeconds, 0, "深さが足りない間は伸長を求めること");
    }
    if (decision.compressSeconds > 0) compressedAt ??= decision.startAt;
    scheduler.commit(decision, { startAt: decision.startAt, playedSeconds: 0.02 });
  }
  // 予算の深さ (1.8 秒) を不感帯 (20 ms) 以上超えた最初の音 (1.835 秒) から圧縮する
  assert.closeTo(valueOf(compressedAt), 1.835, 1e-6, "予算を超えた分から圧縮を始めること");

  // 供給不足の間にまた尽きた。予算が 25 ms しか無いときは、予算の深さ (1.9 + 0.025 秒) を
  // 超えてまで深くは置かない
  const shallow = play(
    scheduler.schedule(1.9, 320_000, 0.02, { ...timedTarget(1.9, 1.52), delaySeconds: 0.025 }),
  );
  assert.closeTo(shallow.startAt, 1.925, EPSILON, "予算より深く置かないこと");
  assert.equal(scheduler.starvations, 1, "続いている間は 1 回と数えること");
});

test("遅着直後に予約の先行量だけが少し不足しても、供給不足にしない", () => {
  const scheduler = new AudioPlayoutScheduler();
  startWithOneLateUnderrun(scheduler);
  // 前回の音は 1.53 秒まで残っている。書き込みの先行量には 1 ms 足りないが、
  // ここで再び尽きたとみなすと、20 ms の補間と伸長を自ら作ってしまう。
  const next = play(scheduler.schedule(1.521, 40_000, 0.02, timedTarget(1.521, 1.24)));
  assert.closeTo(next.startAt, 1.531, EPSILON);
  assert.closeTo(next.totalGapSeconds, 0.001, EPSILON);
  assert.equal(next.expandSeconds, 0);
  scheduler.commit(next, { startAt: next.startAt, playedSeconds: 0.02 });
  assert.equal(scheduler.starvations, 0);
});

test("1 秒を超えて離れた遅着は供給不足とみなさない", () => {
  const scheduler = new AudioPlayoutScheduler();
  startWithOneLateUnderrun(scheduler);
  // 1.1 秒後に、媒体が飛んだ後の音が予定 (2.3 秒) を過ぎて届く。予約は尽きている
  const second = play(scheduler.schedule(2.6, 1_100_000, 0.02, timedTarget(2.6, 2.3)));
  assert.closeTo(second.startAt, 2.61, EPSILON);
  assert.equal(second.expandSeconds, 0, "伸長を求めないこと");
  scheduler.commit(second, { startAt: second.startAt, playedSeconds: 0.02 });
  const clump = play(scheduler.schedule(2.6, 1_120_000, 0.02, timedTarget(2.6, 2.32)));
  assert.isAbove(clump.compressSeconds, 0, "従来どおり圧縮で予定へ戻すこと");
  assert.equal(scheduler.starvations, 0);
});

test("遅着が 1 秒無ければ供給不足を解除し、時刻基準の目標だけへ戻す", () => {
  const scheduler = new AudioPlayoutScheduler();
  startWithOneLateUnderrun(scheduler);
  const second = play(scheduler.schedule(1.6, 40_000, 0.02, timedTarget(1.6, 1.24)));
  assert.isAbove(second.expandSeconds, 0);
  scheduler.commit(second, { startAt: second.startAt, playedSeconds: 0.02 });

  // 最後の遅着 (1.6 秒) から 0.8 秒後。予定には間に合っているが、到着からの深さは
  // 50 ms しか無い。解除までは到着から予算の深さを保つ
  const held = play(scheduler.schedule(2.4, 2_000_000, 0.02, timedTarget(2.4, 2.45)));
  assert.closeTo(held.startAt, 2.45, EPSILON, "間に合った音は予定の位置へ置くこと");
  assert.isAbove(held.expandSeconds, 0, "解除までは深さを戻すこと");
  scheduler.commit(held, { startAt: held.startAt, playedSeconds: 0.02 });

  // 最後の遅着から 1.1 秒後。同じ深さでも、時刻基準の目標どおりなら伸縮しない
  const released = play(scheduler.schedule(2.7, 2_300_000, 0.02, timedTarget(2.7, 2.75)));
  assert.closeTo(released.startAt, 2.75, EPSILON);
  assert.equal(released.expandSeconds, 0, "解除後は時刻基準の目標だけを使うこと");
  assert.equal(released.compressSeconds, 0);
});

test("投入に失敗した計画と reset の前の遅着は、供給不足の判定に数えない", () => {
  const scheduler = new AudioPlayoutScheduler();
  const first = play(scheduler.schedule(1, 0, 0.02, timedTarget(1, 1.2)));
  scheduler.commit(first, { startAt: first.startAt, playedSeconds: 0.02 });
  // 遅着で予約が尽きた音の計画を作るが、投入に失敗して確定しない
  play(scheduler.schedule(1.5, 20_000, 0.02, timedTarget(1.5, 1.22)));
  // 同じ音を 100 ms 後に計画し直す。確定した遅着はまだ無いため、これが 1 回目である
  const retried = play(scheduler.schedule(1.6, 20_000, 0.02, timedTarget(1.6, 1.22)));
  assert.equal(retried.expandSeconds, 0, "確定していない遅着を数えないこと");
  scheduler.commit(retried, { startAt: retried.startAt, playedSeconds: 0.02 });

  // 出力を作り直す。作り直した後の最初の音は、前の予約が無いため尽きた扱いにならない
  scheduler.reset();
  const restarted = play(scheduler.schedule(1.7, 400_000, 0.02, timedTarget(1.7, 1.6)));
  scheduler.commit(restarted, { startAt: restarted.startAt, playedSeconds: 0.02 });
  // reset の前の遅着 (1.6 秒) から 1 秒以内に尽きても、作り直した後では 1 回目である
  const afterReset = play(scheduler.schedule(1.9, 420_000, 0.02, timedTarget(1.9, 1.62)));
  assert.closeTo(afterReset.startAt, 1.91, EPSILON);
  assert.equal(afterReset.expandSeconds, 0, "reset の前の遅着を数えないこと");
  assert.equal(scheduler.starvations, 0);
});

test("reset は未確定の計画を失効させるが累積実績を消さない", () => {
  const scheduler = new AudioPlayoutScheduler();
  const old = play(scheduler.schedule(0, 0, 0.02, target(0)));
  scheduler.recordRenderedConcealment(0.01, 1);
  scheduler.reset();
  assert.throws(() => scheduler.commit(old, { startAt: old.startAt, playedSeconds: 0.02 }));
  assert.equal(scheduler.concealed, 0.01);
  assert.equal(scheduler.concealments, 1);
  assert.closeTo(play(scheduler.schedule(1, 1000000, 0.02, target(1))).startAt, 1.05, EPSILON);
});

test("AudioClockBridge: 代用と実出力時計の切り替えでは不感帯を適用しない", () => {
  const clock = new AudioClockBridge();
  clock.update(null, 1, 1000);
  // 有効な出力時計は代用より 20 ms 遅い。不感帯未満でも初回の実測値を採用する。
  clock.update({ contextTime: 1, performanceTime: 1020 }, 1.02, 1020);
  assert.isFalse(clock.usingFallback);
  assert.equal(clock.toPerformanceMs(1), 1020);
  // 実時計が一時的に失われた場合も、代用という表示と対応の値を一致させる。
  clock.update(null, 1.04, 1040);
  assert.isTrue(clock.usingFallback);
  assert.equal(clock.toPerformanceMs(1.04), 1040);
});

test("AudioClockBridge: 対応を取る前は換算できない", () => {
  const bridge = new AudioClockBridge();
  assert.isNull(bridge.toAudioSeconds(0));
  assert.isNull(bridge.toPerformanceMs(0));
});

test("AudioClockBridge: 対応から換算して元の軸へ戻す", () => {
  const bridge = new AudioClockBridge();
  // 対応: AudioContext の 100 秒が performance.now() の 5000 ms である
  bridge.update({ contextTime: 100, performanceTime: 5_000 }, 100, 5_000);
  assert.isFalse(bridge.usingFallback);
  const presentationMs = 5_250;
  const audioSeconds = valueOf(bridge.toAudioSeconds(presentationMs));
  assert.closeTo(audioSeconds, 100.25, EPSILON);
  assert.closeTo(valueOf(bridge.toPerformanceMs(audioSeconds)), presentationMs, EPSILON);
});

test("AudioClockBridge: 対応が無いときは currentTime で代用する", () => {
  const bridge = new AudioClockBridge();
  // 代用: AudioContext の 12.5 秒が performance.now() の 4000 ms である
  bridge.update(null, 12.5, 4_000);
  assert.isTrue(bridge.usingFallback);
  assert.closeTo(valueOf(bridge.toAudioSeconds(5_000)), 13.5, EPSILON);
  // 対応が取れると同じ値のまま代用をやめる
  bridge.update({ contextTime: 12.51, performanceTime: 4_010 }, 12.51, 4_010);
  assert.isFalse(bridge.usingFallback);
  assert.closeTo(valueOf(bridge.toAudioSeconds(5_000)), 13.5, EPSILON);
});

test("AudioClockBridge: 小さな実時計の変化も 1 秒以内に 1 ms 未満へ収束する", () => {
  // 30 ms 未満の恒常誤差を残さず、急な 20 ms の変更も一度に予約へ反映しない。
  for (const offsetMs of [-20, 20]) {
    const bridge = new AudioClockBridge();
    bridge.update({ contextTime: 1, performanceTime: 1000 }, 1.03, 1000);
    for (let elapsed = 10; elapsed <= 1000; elapsed += 10) {
      bridge.update(
        { contextTime: (1000 + elapsed + offsetMs) / 1000, performanceTime: 1000 + elapsed },
        (1030 + elapsed) / 1000,
        1000 + elapsed,
      );
      const actual = -valueOf(bridge.toPerformanceMs(0));
      assert.isAtMost(Math.abs(actual), Math.abs(offsetMs));
      if (elapsed === 10) assert.isBelow(Math.abs(actual), 5);
    }
    assert.closeTo(-valueOf(bridge.toPerformanceMs(0)), offsetMs, 1);
  }
});

test("AudioClockBridge: 同じ出力観測を再読しても重みを増やさない", () => {
  const bridge = new AudioClockBridge();
  bridge.update({ contextTime: 1, performanceTime: 1000 }, 1.03, 1000);
  bridge.update({ contextTime: 1.03, performanceTime: 1020 }, 1.05, 1020);
  const mappedMs = bridge.toPerformanceMs(1.03);
  // 音声投入と描画通知が同じ getOutputTimestamp を読む場合も 1 観測として扱う。
  for (let repeat = 0; repeat < 20; repeat++)
    bridge.update(
      { contextTime: 1.03, performanceTime: 1020 },
      1.05 + repeat / 1000,
      1020 + repeat,
    );
  assert.equal(bridge.toPerformanceMs(1.03), mappedMs);
  bridge.update({ contextTime: 1.5, performanceTime: 1010 }, 1.08, 1050);
  assert.equal(bridge.toPerformanceMs(1.03), mappedMs, "古い対応を採らないこと");
});

test("AudioClockBridge: 1 回の観測で動かす幅は上限を越えない", () => {
  const bridge = new AudioClockBridge();
  bridge.update({ contextTime: 1, performanceTime: 1000 }, 1.03, 1000);
  bridge.update({ contextTime: 2, performanceTime: 1020 }, 1.05, 1020);
  const offsetMs = -valueOf(bridge.toPerformanceMs(0));
  assert.isAbove(offsetMs, 0);
  assert.isAtMost(offsetMs, AUDIO_CLOCK_MAX_CHANGE_MS);
});

test("AudioClockBridge: 停止を検出したら対応をそのまま取り直す", () => {
  const bridge = new AudioClockBridge();
  bridge.update({ contextTime: 1, performanceTime: 2_000 }, 1, 2_000);
  assert.closeTo(valueOf(bridge.toPerformanceMs(1)), 2_000, EPSILON);

  // 停止中は同じ出力位置に新しい時刻が付いても、それを再開後の観測にしない。
  bridge.update({ contextTime: 1, performanceTime: 3_000 }, 1, 3_000);
  assert.isFalse(bridge.hasFreshOutputClock(3_000));
  // 1 秒の停止から復帰し、両方の音声時計が 20 ms 進んだ最初の点で対応を採る。
  bridge.update({ contextTime: 1.02, performanceTime: 3_020 }, 1.02, 3_020);
  assert.closeTo(
    valueOf(bridge.toPerformanceMs(1)),
    3_000,
    EPSILON,
    "停止の段差を上限まで分割せず、観測値をそのまま採ること",
  );
  // 停止を検出した幅は 250 ms 以上であること (閾値を下回ると 80 ms/回の補正に戻る)
  assert.isAtLeast(AUDIO_CLOCK_STALL_MS, AUDIO_CLOCK_MAX_CHANGE_MS * 2);
  // 再開直後の予約 (performance 軸で 3,090 ms) が未来にならないこと
  assert.closeTo(valueOf(bridge.toAudioSeconds(3_090)), 1.09, EPSILON);

  // 停止していない (2 つの時計が同じだけ進んだ) ときは対応を変えない
  bridge.update({ contextTime: 2, performanceTime: 4_000 }, 2, 4_000);
  assert.closeTo(valueOf(bridge.toPerformanceMs(1)), 3_000, EPSILON);
});

test("AudioClockBridge: 入力が続いても出力だけの停止を検出し、新しい対応で再開する", () => {
  const bridge = new AudioClockBridge();
  const stoppedMapping = { contextTime: 1, performanceTime: 1000 };
  bridge.update(stoppedMapping, 1.02, 1000);
  assert.isTrue(bridge.hasFreshOutputClock(1000));
  // 入力の 20 ms ごとの読み出しでは、停止の全長を前回の呼び出しとの差からは得られない。
  for (let nowMs = 1020; nowMs <= 1600; nowMs += 20) {
    bridge.update(stoppedMapping, 1.02, nowMs);
  }
  // 描画は先に動き出しても、機器の対応は次の読み出しまで古い場合がある。
  assert.equal(bridge.update(stoppedMapping, 1.04, 1620), "unchanged");
  assert.isFalse(bridge.hasFreshOutputClock(1620));
  assert.equal(bridge.toPerformanceMs(0), 0, "古い組を再開時の対応として採らないこと");
  assert.equal(bridge.update({ contextTime: 1.04, performanceTime: 1640 }, 1.06, 1640), "rebased");
  assert.isTrue(bridge.hasFreshOutputClock(1640));
  // 遅れて届いた旧実音の先頭を新しい対応で読むと、停止前の音を最近の実績に変えてしまう。
  assert.isFalse(bridge.hasFreshOutputClock(1640, 1));
  assert.isTrue(bridge.hasFreshOutputClock(1640, 1.06));
  assert.isFalse(bridge.hasFreshOutputClock(1640 + AUDIO_CLOCK_STALL_MS));
  assert.closeTo(valueOf(bridge.toAudioSeconds(1690)), 1.09, EPSILON);
});

test("AudioClockBridge: 供給が続いても出力時計の停止を検出し、再開後の 1 回の観測で取り直す", () => {
  const bridge = new AudioClockBridge();
  const startContextSeconds = 1;
  const startPerformanceMs = 1_000;
  bridge.update(
    { contextTime: startContextSeconds, performanceTime: startPerformanceMs },
    startContextSeconds + 0.02,
    startPerformanceMs,
  );
  assert.isTrue(bridge.hasFreshOutputClock(startPerformanceMs));

  // 供給 (currentTime) は 20 ms ごとに進むが、getOutputTimestamp は停止したまま同じ組を返す。
  // 描画だけが止まり、AudioContext の時計は進む環境 (WebKit) を表す。
  const stallMs = 500;
  for (let elapsedMs = 20; elapsedMs <= stallMs; elapsedMs += 20) {
    const change = bridge.update(
      { contextTime: startContextSeconds, performanceTime: startPerformanceMs },
      startContextSeconds + elapsedMs / 1_000,
      startPerformanceMs + elapsedMs,
    );
    assert.equal(change, "unchanged", "同じ観測の再読で対応を動かさないこと");
  }
  assert.isFalse(
    bridge.hasFreshOutputClock(startPerformanceMs + stallMs),
    "停止した古い観測を実出力の位置に使わないこと",
  );

  // 再開後は出力位置が停止前の近くから進み、観測の時刻だけが停止した長さだけ進む。
  // 前回の呼び出しとの差 (供給の 20 ms) では停止の全長を得られないため、観測の進みと
  // 音声時計の進みの差で判定する。
  const resumedPerformanceMs = startPerformanceMs + stallMs;
  const resumedContextSeconds = startContextSeconds + 0.02;
  const resumedCurrentTimeSeconds = startContextSeconds + (stallMs + 20) / 1_000;
  const change = bridge.update(
    { contextTime: resumedContextSeconds, performanceTime: resumedPerformanceMs },
    resumedCurrentTimeSeconds,
    resumedPerformanceMs + 20,
  );
  assert.equal(change, "rebased", "停止の段差を上限まで分割せず、新しい対応を採ること");
  assert.closeTo(
    valueOf(bridge.toAudioSeconds(resumedPerformanceMs + 60)),
    resumedContextSeconds + 0.06,
    EPSILON,
  );
  // 再開後の描画位置だけを使い、停止前の描画位置は新しい対応で読まない。
  assert.isFalse(
    bridge.hasFreshOutputClock(resumedPerformanceMs + 20, resumedCurrentTimeSeconds - 0.02),
  );
  assert.isTrue(bridge.hasFreshOutputClock(resumedPerformanceMs + 20, resumedCurrentTimeSeconds));
  assert.isFalse(bridge.hasFreshOutputClock(resumedPerformanceMs + 20 + AUDIO_CLOCK_STALL_MS));
});

test("AudioClockBridge: 出力位置が止まったまま観測時刻だけが更新されても実出力として扱わない", () => {
  const clock = new AudioClockBridge();
  clock.update({ contextTime: 1, performanceTime: 1_000 }, 1.045, 1_000);
  // 同じ位置に新しい performanceTime が付いても、音声が進むまでは再開ではない。
  for (let nowMs = 1_020; nowMs <= 1_500; nowMs += 20)
    clock.update({ contextTime: 1, performanceTime: nowMs }, nowMs / 1_000 + 0.045, nowMs);
  assert.isFalse(clock.hasFreshOutputClock(1_500));
  assert.equal(
    clock.update({ contextTime: 1.01, performanceTime: 1_520 }, 1.565, 1_520),
    "rebased",
  );
  assert.isTrue(clock.hasFreshOutputClock(1_520));
  assert.isFalse(clock.hasFreshOutputClock(1_520, 1.4));
});

test("AudioClockBridge: 音声時計が戻る観測を停止として扱わない", () => {
  const bridge = new AudioClockBridge();
  bridge.update({ contextTime: 1, performanceTime: 1_000 }, 1.02, 1_000);
  // 音声時計だけが戻る入力 (時計の巻き戻し) は停止ではない。平滑化の対象に留める。
  const change = bridge.update({ contextTime: 0.98, performanceTime: 1_020 }, 1.02, 1_020);
  assert.notEqual(change, "rebased", "戻る観測を停止として扱わないこと");
});

test("AudioClockBridge: reset で対応と代用の印を消す", () => {
  const bridge = new AudioClockBridge();
  // 代用 (currentTime と performance.now の差) で対応を作る
  bridge.update(null, 12.5, 4_000);
  assert.isTrue(bridge.usingFallback);
  assert.closeTo(valueOf(bridge.toAudioSeconds(5_000)), 13.5, EPSILON);

  bridge.reset();

  // 対応が無くなり、換算もできなくなること
  assert.isFalse(bridge.usingFallback);
  assert.isNull(bridge.toAudioSeconds(5_000));
  assert.isNull(bridge.toPerformanceMs(12.5));

  // 次の予約で取り直すこと (古い対応との差の補正を待たない)
  bridge.update({ contextTime: 500, performanceTime: 400_000 }, 500, 400_000);
  assert.isFalse(bridge.usingFallback);
  assert.closeTo(valueOf(bridge.toAudioSeconds(401_000)), 501, EPSILON);
});
