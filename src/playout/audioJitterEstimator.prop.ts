/**
 * 音声の揺らぎの推定が、繰り返す遅着だけを覆い、まれな出来事と水準の変化では動かないこと
 *
 * 実クラスへ時刻と「復号の出力の時刻 - TIMESTAMP」だけを与える。20 ms 間隔の音声を想定する。
 */
import { assert } from "vite-plus/test";
import { test, fc } from "@fast-check/vitest";
import {
  AUDIO_JITTER_PEAK_INTERVAL_MS,
  AUDIO_JITTER_STEP_MS,
  AudioJitterEstimator,
} from "./audioJitterEstimator";

/** 音声フレームの間隔 (ミリ秒) */
const FRAME_MS = 20;
/** 学習する遅れの上限 (ミリ秒)。時間軸が渡す値と同じにする */
const MAX_JITTER_MS = 500;

/** 遅れの幅 `valueMs` に対して許す目標の上限。刻み 1 つまでは 1 ms 単位、超えたら刻みの倍数 */
function ceilToStep(valueMs: number): number {
  return valueMs <= AUDIO_JITTER_STEP_MS
    ? Math.ceil(valueMs)
    : Math.ceil(valueMs / AUDIO_JITTER_STEP_MS) * AUDIO_JITTER_STEP_MS;
}

// 刻みを超える目標は「聞こえる単位で安定した待ち」であるため、刻みの倍数でしか動かない。
// 刻み 1 つまでの目標は 1 ms 単位にする (静かな経路へ刻み 1 つ分の待ちを足さないため)。
// どちらも、与えた遅れの幅より大きな待ちを作らない (推定が入力に無い遅れを足さないこと)。
// 通常の周期でない出力 (regular = false) を混ぜても同じである
test.prop(
  [
    fc.array(
      fc.record({
        advanceMs: fc.integer({ min: 1, max: 60 }),
        offsetMs: fc.integer({ min: 0, max: 400 }),
        regular: fc.boolean(),
      }),
      { minLength: 50, maxLength: 400 },
    ),
  ],
  { numRuns: 100 },
)("目標は決まった単位でしか動かず、与えた遅れの幅を超えない", (outputs) => {
  const estimator = new AudioJitterEstimator(MAX_JITTER_MS);
  let atMs = 0;
  let minOffsetMs = Infinity;
  let maxOffsetMs = -Infinity;
  for (const output of outputs) {
    atMs += output.advanceMs;
    minOffsetMs = Math.min(minOffsetMs, output.offsetMs);
    maxOffsetMs = Math.max(maxOffsetMs, output.offsetMs);
    estimator.observe(atMs, output.offsetMs, output.regular);
    const targetMs = estimator.targetMs();
    if (targetMs === null) continue;
    const unitMs = targetMs > AUDIO_JITTER_STEP_MS ? AUDIO_JITTER_STEP_MS : 1;
    assert.equal(targetMs % unitMs, 0, "刻みを超えたら刻みの倍数、それ以下は 1 ms 単位であること");
    assert.isAtLeast(targetMs, 0);
    assert.isAtMost(targetMs, ceilToStep(maxOffsetMs - minOffsetMs), "遅れの幅を超えないこと");
  }
});

// 1 回だけの遅着と、戻らない水準の段差 (経路の遅れの変化、TIMESTAMP の段差) は、どちらも
// 大きな標本を多くて 2 つしか作らない。これで目標を上げると、まれな出来事の大きさの待ちを
// 約 30 秒持ち続け、映像も同じだけ遅らせる。起動直後 (記録が少ない間) でも同じである
test.prop(
  [
    fc.constantFrom("spike" as const, "step" as const),
    fc.integer({ min: 20, max: 450 }),
    fc.integer({ min: 0, max: 20_000 }),
    fc.integer({ min: 0, max: 5 }),
  ],
  { numRuns: 100 },
)("1 回の遅着と戻らない水準の段差では目標を上げない", (kind, sizeMs, eventAtMs, noiseMs) => {
  const estimator = new AudioJitterEstimator(MAX_JITTER_MS);
  const eventIndex = Math.floor(eventAtMs / FRAME_MS);
  for (let index = 0; index * FRAME_MS < 30_000; index++) {
    // 通常の揺らぎは noiseMs 以下の決まった並びにする (乱数を使わず再現できるようにする)
    const noise = noiseMs === 0 ? 0 : (index * 7) % (noiseMs + 1);
    const shifted = kind === "step" ? index >= eventIndex : index === eventIndex;
    const offsetMs = 40 + noise + (shifted ? sizeMs : 0);
    // 到着の時刻は遅れの分だけ後ろへずれる
    estimator.observe(index * FRAME_MS + offsetMs, offsetMs, true);
    // 通常の揺らぎが刻み 1 つに満たなければ、切り上げずにその幅までにする。切り上げると、
    // 揺らぎがほぼ無い経路でも低遅延の設定へ刻み 1 つ分 (10 ms) の待ちが乗る
    assert.isAtMost(estimator.targetMs() ?? 0, noiseMs, "通常の揺らぎの幅を超えないこと");
  }
});

// 遅着が 5 秒に 1 回より多く繰り返すなら、その大きさを覆う目標になる。覆わなければ、
// 遅着のたびに予約の締切を過ぎて補間が入る。遅着の後は、溜まった音がまとめて届く
// (regular = false) 形にする
test.prop(
  [
    fc.integer({ min: 1, max: 10 }),
    fc.integer({ min: 20, max: 300 }),
    fc.integer({ min: 0, max: 24 }),
  ],
  { numRuns: 60 },
)("繰り返す遅着は、その大きさを覆う目標になる", (everyIntervals, sizeMs, phase) => {
  const estimator = new AudioJitterEstimator(MAX_JITTER_MS);
  const framesPerEvent = (everyIntervals * AUDIO_JITTER_PEAK_INTERVAL_MS) / FRAME_MS;
  let previousAtMs = -Infinity;
  for (let index = 0; index * FRAME_MS < 60_000; index++) {
    const late = index % framesPerEvent === phase;
    const scheduledMs = index * FRAME_MS + 40 + (late ? sizeMs : 0);
    // 遅れた音より後の音は、遅れた音の直後にまとめて届く
    const atMs = Math.max(scheduledMs, previousAtMs + 0.1);
    const bunched = atMs > scheduledMs;
    previousAtMs = atMs;
    estimator.observe(atMs, atMs - index * FRAME_MS, !bunched);
  }
  const targetMs = estimator.targetMs();
  assert.isNotNull(targetMs);
  assert.isAtLeast(targetMs ?? -1, sizeMs, "遅着の大きさを覆うこと");
  assert.isAtMost(targetMs ?? Infinity, ceilToStep(sizeMs), "刻みへの切り上げより増やさないこと");
});
