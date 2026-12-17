/**
 * 到着が再生より遅い状態が続くときの、音声の再生の受け入れ条件
 *
 * 実会議 (2026-12-08、約 14 分、相手は同時に 5 人前後) の統計では、補間の 78 % が
 * 「1 秒に 5 回以上の補間が入った秒」に集中していた。この秒は全体の 4.8 % であり、1〜4 秒
 * 続く。その間、音声の到着は毎秒 50 フレームから 31〜46 フレームへ細り、送信側の TIMESTAMP
 * からの遅れは数百 ms から数秒まで伸びていた。完全に止まった秒はほとんど無い。細った後は
 * 溜まった音がまとめて届く。受信側の主スレッドと復号は遅れていない。
 *
 * 原因は予約の規則にあった。時刻基準の予定を過ぎて届いた音は、書ける最も早い位置へ置く。
 * 一緒に届いた続きは、予定へ戻すために圧縮する。到着が実時間の 80〜90 % しか無いと、
 * 届くたびに予約が尽き、わずかに溜まった音も圧縮で削るため、1 かたまりごとに補間が入る。
 *
 * このファイルは、細る到着列を、時間軸 (`PlayoutTimeline`)、時計の対応
 * (`AudioClockBridge`)、鳴らす時刻の決定 (`AudioPlayoutScheduler`) を本物のまま繋いで
 * 再現し、次の受け入れ条件を固定する。
 *
 * - 繰り返す遅れを予算が学習した後の細りでは、1 秒に 5 回以上の補間が入る秒が無い
 * - 同じ細りの補間の回数が、1 回の細りにつき 12 回以下になる (変更前は 31 回で、1 秒に
 *   最大 10 回)
 * - 細りが終わって溜まった音が届いた後は、時刻基準の予定へ戻る
 * - 到着が乱れていない間は、供給不足とみなさず、伸縮もしない
 * - 繰り返す一括遅着では 3 回目から予約が切れず、単発や媒体の欠落では待ちを増やさない
 *
 * 到着列は実測の分布に似せて作ったものであり、実会議の到着の再生ではない。時間伸縮は
 * 「周期 1 つ分 (6 ms) だけ、4 フレームに 3 回成立する」とする。実装
 * (`preemptivelyExpandSamples` / `compressSamples`) が 1 回に動かせるのは周期 1 つ分であり、
 * 周期が確かでない音では成立しないためである。
 */
import { test, assert } from "vite-plus/test";
import {
  AUDIO_PLAYOUT_PUSH_START_LEAD_SECONDS,
  AUDIO_PLAYOUT_STRETCH_MIN_SECONDS,
  arrivalPlayoutDelaySeconds,
  AudioClockBridge,
  AudioPlayoutScheduler,
} from "./audioPlayout";
import {
  AUDIO_PLAYOUT_TIMING_WINDOW_MS,
  type AudioPlayoutTimingSnapshot,
  AudioPlayoutTimingStats,
} from "./audioPlayoutTimingStats";
import { AudioRenderConcealer } from "./audioRenderConcealer";
import { AudioReservationOrder } from "./audioReservationOrder";
import { AUDIO_PLAYOUT_DELAY_FLOOR_MS, PlayoutTimeline } from "./timeline";

/** Opus の 1 フレーム (20 ms) */
const AUDIO_FRAME_MS = 20;
/** 映像のフレーム間隔 (30 fps、ミリ秒) */
const VIDEO_FRAME_MS = 1_000 / 30;
/** 経路が細っていないときの、到着 - TIMESTAMP (ミリ秒) */
const BASE_LAG_MS = 15;
/**
 * `AudioContext.currentTime` が、実際に鳴る位置より先に進んでいる分 (ミリ秒)
 *
 * 実会議の統計の出力の先行量 (約 34 ms) から、予約の先行量
 * (`AUDIO_PLAYOUT_PUSH_START_LEAD_SECONDS` = 3 ms) を引いた値である
 */
const CONTEXT_LEAD_MS = 31;
/** 模擬する長さ (ミリ秒) */
const SCENARIO_MS = 110_000;
/** 細りが始まる時刻 (ミリ秒)。1 回目で予算が遅れを学習し、2 回目以降を受け入れ条件にする */
const THIN_STARTS_MS = [30_000, 60_000, 90_000] as const;
/** 1 回の細りの長さ (ミリ秒) */
const THIN_MS = 4_000;
/** 細っている間と、その後に溜まった分が届く間の、かたまりの間隔 (ミリ秒) */
const CLUMP_INTERVAL_MS = 100;
/** 細っている間に 1 かたまりで届くフレーム数 (実時間の 80 %) */
const THIN_CLUMP_FRAMES = 4;
/** 溜まった分が届く間に 1 かたまりで届くフレーム数 (実時間の 160 %) */
const BURST_CLUMP_FRAMES = 8;
/** 1 回の時間伸縮で動かせる長さ (秒)。有声音の周期 1 つ分 */
const STRETCH_PERIOD_SECONDS = 0.006;

/**
 * フレームごとの到着時刻 (ミリ秒)
 *
 * 添字 i のフレームは `i * 20` ms に送られ、経路が細っていなければ 15 ms 後に届く。細りの
 * 間は 100 ms ごとに 4 フレームだけ届き、細りが終わると 100 ms ごとに 8 フレームずつ届いて
 * 追い付く。乱数を使わず、同じ入力で同じ結果になるようにする。
 */
function generateArrivals(): number[] {
  const frames = Math.floor(SCENARIO_MS / AUDIO_FRAME_MS);
  const arrivals: number[] = [];
  let next = 0;
  let behind = false;
  for (let nowMs = 0; next < frames; nowMs++) {
    const thinning = THIN_STARTS_MS.some(
      (startMs) => nowMs >= startMs && nowMs < startMs + THIN_MS,
    );
    if (thinning) behind = true;
    if (!behind) {
      while (next < frames && next * AUDIO_FRAME_MS + BASE_LAG_MS <= nowMs) {
        arrivals.push(nowMs);
        next++;
      }
      continue;
    }
    if (nowMs % CLUMP_INTERVAL_MS !== 0) continue;
    const clumpFrames = thinning ? THIN_CLUMP_FRAMES : BURST_CLUMP_FRAMES;
    for (
      let count = 0;
      count < clumpFrames && next < frames && next * AUDIO_FRAME_MS + BASE_LAG_MS <= nowMs;
      count++
    ) {
      // 同じかたまりの音も、復号の出力は少しずつ遅れて届く
      arrivals.push(nowMs + count * 0.3);
      next++;
    }
    // 送られた分をすべて届け終えたら、元の経路へ戻る
    if (!thinning && (next >= frames || next * AUDIO_FRAME_MS + BASE_LAG_MS > nowMs)) {
      behind = false;
    }
  }
  return arrivals;
}

/** 予約した 1 フレームの記録 */
interface PlayedFrame {
  /** 届いた時刻 (ミリ秒) */
  readonly arrivalMs: number;
  /** 媒体の時刻と平常時の経路の遅れを除いた、実際の予約の深さ (ミリ秒) */
  readonly delayMs: number;
  /** 音声の揺らぎと出力の先行量から求めた予算 (ミリ秒) */
  readonly budgetMs: number;
  /** 直前の予約の終端からの穴 (ミリ秒)。0 なら穴は無い */
  readonly gapMs: number;
  /** 時刻基準の予定からの遅れ (ミリ秒) */
  readonly latenessMs: number;
  /** 実際に成立した伸縮 (ミリ秒)。正が伸長、負が圧縮 */
  readonly stretchMs: number;
  /** この音までに供給不足とみなした回数 (累積) */
  readonly starvations: number;
}

interface ScenarioResult {
  readonly frames: readonly PlayedFrame[];
  readonly drops: number;
  readonly timing: AudioPlayoutTimingSnapshot;
}

/**
 * 到着列を、時間軸・時計の対応・予約を本物のまま繋いで流す
 *
 * 呼び出す順序は `AudioPlayoutSession.handleDecodedAudio` と同じにする。映像は同じ経路を
 * 通り、同じ時刻に送られた音声と一緒に届くものとして時間軸へ渡す。
 */
function runScenario(arrivals: readonly (number | null)[]): ScenarioResult {
  const timeline = new PlayoutTimeline({ timeOriginMs: 0, maxQueuedFrames: 24 });
  const playout = new AudioPlayoutScheduler({
    minLeadSeconds: AUDIO_PLAYOUT_PUSH_START_LEAD_SECONDS,
  });
  const clock = new AudioClockBridge();
  const reservations = new AudioReservationOrder();
  const timing = new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, 0);
  const frames: PlayedFrame[] = [];
  let nextVideoIndex = 0;
  for (let index = 0; index < arrivals.length; index++) {
    const arrivalMs = arrivals[index];
    const sendMs = index * AUDIO_FRAME_MS;
    while (nextVideoIndex * VIDEO_FRAME_MS <= sendMs) {
      timeline.observe(
        "video",
        arrivalMs ?? sendMs + BASE_LAG_MS,
        (nextVideoIndex * VIDEO_FRAME_MS - 2) * 1_000,
      );
      nextVideoIndex++;
    }
    // 音声だけが欠けた場合も映像と送信時刻を詰めない。
    if (arrivalMs === null || arrivalMs === undefined) continue;
    const timestampMicros = sendMs * 1_000;
    const contextNowSeconds = (arrivalMs + CONTEXT_LEAD_MS) / 1_000;
    const observation = clock.observeOutputTimestamp(
      { contextTime: arrivalMs / 1_000, performanceTime: arrivalMs },
      contextNowSeconds,
      arrivalMs,
    );
    if (observation.invalidate) timeline.discardAudioOutputObservations();
    timeline.observe("audio", arrivalMs, timestampMicros);
    if (observation.recordLead) {
      const outputSeconds = clock.toAudioSeconds(arrivalMs) ?? contextNowSeconds;
      timeline.observeAudioOutputLead(
        (contextNowSeconds + AUDIO_PLAYOUT_PUSH_START_LEAD_SECONDS - outputSeconds) * 1_000,
        arrivalMs,
      );
    }
    const targetMs = timeline.presentationPerformanceMs("audio", timestampMicros);
    const targetStartSeconds = targetMs === null ? null : clock.toAudioSeconds(targetMs);
    const playoutDelaySeconds =
      Math.max(
        timeline.playoutDelayMs ?? AUDIO_PLAYOUT_DELAY_FLOOR_MS,
        AUDIO_PLAYOUT_DELAY_FLOOR_MS,
      ) / 1_000;
    const decision = playout.schedule(contextNowSeconds, timestampMicros, AUDIO_FRAME_MS / 1_000, {
      targetStartSeconds,
      holdCompression: timeline.awaitingAudioBurstRepeat,
      stretchMinSeconds: timeline.compressionDeadbandSeconds(
        Math.min(
          AUDIO_PLAYOUT_STRETCH_MIN_SECONDS,
          Math.max(0.005, AUDIO_PLAYOUT_DELAY_FLOOR_MS / 2_000),
        ),
      ),
      arrivalSeconds: clock.toAudioSeconds(arrivalMs) ?? contextNowSeconds,
      enforceTarget: targetStartSeconds !== null,
      delaySeconds: playoutDelaySeconds,
      arrivalDelaySeconds: arrivalPlayoutDelaySeconds(playoutDelaySeconds),
      presentationDelaySeconds:
        (timeline.presentationExtraDelayMs ?? AUDIO_PLAYOUT_DELAY_FLOOR_MS) / 1_000,
    });
    if (decision.kind === "drop") continue;
    // 周期 1 つ分に届かない要求と、4 フレームに 1 回の周期が確かでない音では成立しない
    const stretchable = index % 4 !== 3;
    const compressSeconds =
      stretchable && decision.compressSeconds >= STRETCH_PERIOD_SECONDS
        ? STRETCH_PERIOD_SECONDS
        : 0;
    const expandSeconds =
      stretchable && decision.expandSeconds >= STRETCH_PERIOD_SECONDS ? STRETCH_PERIOD_SECONDS : 0;
    const playedSeconds = AUDIO_FRAME_MS / 1_000 - compressSeconds + expandSeconds;
    playout.commit(decision, { startAt: decision.startAt, playedSeconds });
    // 媒体時刻は伸縮前の長さで比較し、実際の予約の終端は伸縮後の長さで進める。
    const mediaGapMs = reservations.commitAppend(
      {
        kind: "wallClock",
        timestampMicroseconds: timestampMicros,
        durationSeconds: AUDIO_FRAME_MS / 1_000,
        sampleRate: 48_000,
        channelCount: 1,
        epoch: timeline.audioPresentationEpoch,
      },
      decision.startAt,
      playedSeconds,
      decision.basis,
    );
    timing.recordReservationGap(mediaGapMs, decision.totalGapSeconds * 1_000);
    frames.push({
      arrivalMs,
      delayMs: decision.startAt * 1_000 - sendMs - BASE_LAG_MS,
      budgetMs: playoutDelaySeconds * 1_000,
      gapMs: decision.totalGapSeconds * 1_000,
      latenessMs: playout.lateness * 1_000,
      stretchMs: (expandSeconds - compressSeconds) * 1_000,
      starvations: playout.starvations,
    });
    timeline.observeAudioArrivalDelay(
      decision.basis === "arrival"
        ? (clock.toPerformanceMs(decision.startAt) ?? arrivalMs) - arrivalMs
        : null,
      arrivalMs,
    );
  }
  return { frames, drops: playout.drops, timing: timing.snapshot(frames.at(-1)?.arrivalMs ?? 0) };
}

/** 指定した区間に届いたフレームのうち、穴を伴ったものを 1 秒ごとに数える */
function holesPerSecond(
  frames: readonly PlayedFrame[],
  fromMs: number,
  toMs: number,
): Map<number, number> {
  const counts = new Map<number, number>();
  for (const frame of frames) {
    if (frame.arrivalMs < fromMs || frame.arrivalMs >= toMs || frame.gapMs <= 1e-3) continue;
    const second = Math.floor(frame.arrivalMs / 1_000);
    counts.set(second, (counts.get(second) ?? 0) + 1);
  }
  return counts;
}

const result = runScenario(generateArrivals());
/** 予算が遅れを学習した後の細り (2 回目と 3 回目)。溜まった分が届き終わるまでを含める */
const LEARNED_EPISODES = THIN_STARTS_MS.slice(1).map((startMs) => ({
  fromMs: startMs,
  toMs: startMs + THIN_MS + 3_000,
}));

test("予算が遅れを学習した後の細りでは、補間が連発しない", () => {
  for (const { fromMs, toMs } of LEARNED_EPISODES) {
    const counts = [...holesPerSecond(result.frames, fromMs, toMs).values()];
    const total = counts.reduce((sum, count) => sum + count, 0);
    console.log(
      `${fromMs / 1_000} 秒からの細り: 補間 ${total} 回、1 秒あたり最大 ${Math.max(0, ...counts)} 回`,
    );
    assert.isBelow(Math.max(0, ...counts), 5, "1 秒に 5 回以上の補間が入る秒が無いこと");
    assert.isAtMost(total, 12, "1 回の細りの補間が 12 回以下であること");
  }
});

test("細りが終わって溜まった音が届いた後は、時刻基準の予定へ戻る", () => {
  for (const startMs of THIN_STARTS_MS) {
    // 細りの終わりから 10 秒後の 5 秒間。次の細りはまだ始まっていない
    const settled = result.frames.filter(
      (frame) =>
        frame.arrivalMs >= startMs + THIN_MS + 10_000 &&
        frame.arrivalMs < startMs + THIN_MS + 15_000,
    );
    assert.isAbove(settled.length, 200);
    const maxLatenessMs = Math.max(...settled.map((frame) => frame.latenessMs));
    console.log(
      `${startMs / 1_000} 秒からの細りの後: 予定からの遅れは最大 ${maxLatenessMs.toFixed(1)} ms`,
    );
    assert.isBelow(maxLatenessMs, AUDIO_PLAYOUT_STRETCH_MIN_SECONDS * 1_000);
    assert.isTrue(
      settled.every((frame) => frame.gapMs <= 1e-3 && frame.stretchMs === 0),
      "予定へ戻った後は、穴も伸縮も無いこと",
    );
  }
});

test("到着が乱れていない間は、供給不足とみなさず、伸縮もしない", () => {
  const firstThinMs = THIN_STARTS_MS[0];
  // 開始直後の 2 秒は、時計の対応と到着の分布がまだ揃っていない
  const quiet = result.frames.filter(
    (frame) => frame.arrivalMs >= 2_000 && frame.arrivalMs < firstThinMs,
  );
  assert.isAbove(quiet.length, 1_000);
  assert.equal(quiet.at(-1)?.starvations, 0, "供給不足とみなさないこと");
  assert.isTrue(
    quiet.every((frame) => frame.gapMs <= 1e-3 && frame.stretchMs === 0),
    "穴も伸縮も無いこと",
  );
  // 細りは 3 回あり、それぞれを 1 回の供給不足として扱う
  const starvations = result.frames.at(-1)?.starvations ?? 0;
  console.log(`供給不足とみなした回数: ${starvations}、破棄: ${result.drops}`);
  assert.equal(starvations, THIN_STARTS_MS.length);
});

/** 4 秒ごとに 200 ms 分を最後の音の到着まで溜める。欠落の対照では最後の音しか届かない。 */
function burstArrivals(count: number, loss = false): (number | null)[] {
  return Array.from({ length: (count * 4_000 + 40_000) / AUDIO_FRAME_MS }, (_, index) => {
    const sendMs = index * AUDIO_FRAME_MS;
    const burst = Math.floor(sendMs / 4_000);
    const lastMs = burst * 4_000 + 180;
    if (burst > 0 && burst <= count && sendMs < lastMs) return loss ? null : lastMs + BASE_LAG_MS;
    return sendMs + BASE_LAG_MS;
  });
}

/** 各停滞の直前に十分な周期音がある条件で、実際の出力側が埋められなかった時間を測る。 */
function uncoveredMs(gapMs: number): number {
  const rate = 48_000;
  const history = Float32Array.from({ length: rate * 0.03 }, (_, i) =>
    Math.sin((2 * Math.PI * i) / (rate * STRETCH_PERIOD_SECONDS)),
  );
  const renderer = new AudioRenderConcealer(rate, { ranges: [{ start: 0, end: history.length }] });
  renderer.process([history], [new Float32Array(history.length)], 0);
  renderer.process([], [new Float32Array(Math.round((gapMs * rate) / 1_000))], history.length);
  return (renderer.uncoveredFrames * 1_000) / rate;
}

test("通常の到着、単発の停滞、音声の欠落では反復する遅着の待ちを加えない", () => {
  // 欠落では 180 ms ずつ 6 回、媒体そのものが欠ける。待ちを足しても届く音は増えない。
  for (const [arrivals, missing, late, expectedUncoveredMs] of [
    [burstArrivals(0), 0, 0, 0],
    [burstArrivals(1), 0, 1, 64],
    [burstArrivals(6, true), 6, 0, 480],
  ] as const) {
    const { frames, drops, timing } = runScenario(arrivals);
    const holes = frames.filter((frame) => frame.gapMs > 1e-3);
    assert.lengthOf(holes, missing + late);
    assert.equal(timing.mediaIntervalCount, frames.length - 1);
    assert.equal(timing.mediaGapCount, missing);
    assert.equal(timing.mediaGapMs, missing * 180);
    assert.equal(timing.lateReservationGapCount, late);
    assert.closeTo(timing.lateReservationGapMs, late * 164, 1e-3);
    assert.equal(
      holes.reduce((sum, frame) => sum + uncoveredMs(frame.gapMs), 0),
      expectedUncoveredMs,
    );
    assert.equal(drops, 0);
    assert.equal(Math.max(...frames.map((frame) => frame.budgetMs)), AUDIO_PLAYOUT_DELAY_FLOOR_MS);
  }
});

test("音声が欠けずに一括で遅れるときは、繰り返しを確認した後の予約を切らさない", () => {
  const { frames, drops, timing } = runScenario(burstArrivals(6));
  assert.equal(drops, 0, "遅着した音もすべて鳴らすこと");
  const holes = frames.filter((frame) => frame.gapMs > 1e-3);
  // 初回は予測できない。従来は 4 回目まで計 650 ms の穴があり、周期音でも 250 ms 残った。
  assert.deepEqual(
    holes.map((frame) => frame.arrivalMs),
    [4_195, 8_195],
  );
  assert.equal(timing.mediaIntervalCount, frames.length - 1);
  assert.equal(timing.mediaGapCount, 0);
  assert.equal(timing.lateReservationGapCount, 2);
  assert.closeTo(timing.lateReservationGapMs, 326, 1e-3);
  assert.isAtMost(
    holes.reduce((sum, frame) => sum + uncoveredMs(frame.gapMs), 0),
    126,
  );
  // 180 ms の遅れと 34 ms の出力先行量を覆う。圧縮して伸長し直すと、20 ms の不感帯の
  // 内側に深さの不足が残る。2 回目の後は、溜まった分を加工せずにそのまま保つ。
  const protectedFrames = frames.filter(
    (frame) => frame.arrivalMs >= 8_195 && frame.arrivalMs < 24_200,
  );
  assert.isTrue(protectedFrames.every((frame) => frame.stretchMs === 0));
  assert.closeTo(Math.max(...frames.map((frame) => frame.budgetMs)), 214, 1e-3);
  assert.closeTo(Math.max(...frames.map((frame) => frame.delayMs)), 214, 1e-3);
  // 通常の到着へ戻った後まで待ちを引き延ばさない。
  assert.equal(frames.at(-1)?.budgetMs, AUDIO_PLAYOUT_DELAY_FLOOR_MS);
  assert.closeTo(frames.at(-1)?.delayMs ?? Infinity, AUDIO_PLAYOUT_DELAY_FLOOR_MS, 5);
});
