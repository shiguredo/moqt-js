/** 音声の揺らぎの推定のうち、時間の経過と目標の下げ方に関する挙動を確かめる。 */
import { assert, test } from "vite-plus/test";
import { AUDIO_JITTER_PEAK_INTERVAL_MS, AudioJitterEstimator } from "./audioJitterEstimator";

/** 音声フレームの間隔 (ミリ秒) */
const FRAME_MS = 20;
/** 遅着が無いときの「復号の出力の時刻 - TIMESTAMP」(ミリ秒) */
const LEVEL_MS = 40;

/**
 * 区間ごとに 1 フレームだけ `lateMs` 遅れる到着を `seconds` 秒分与える
 *
 * @returns 次に与えるフレームの番号
 */
function feed(
  estimator: AudioJitterEstimator,
  fromIndex: number,
  seconds: number,
  lateMs: number,
): number {
  const framesPerInterval = AUDIO_JITTER_PEAK_INTERVAL_MS / FRAME_MS;
  const untilIndex = fromIndex + (seconds * 1_000) / FRAME_MS;
  for (let index = fromIndex; index < untilIndex; index++) {
    // 区間の中ほどの 1 フレームだけを遅らせる (区間の境界に掛からないようにする)
    const offsetMs = LEVEL_MS + (index % framesPerInterval === 10 ? lateMs : 0);
    estimator.observe(index * FRAME_MS + offsetMs, offsetMs, true);
  }
  return untilIndex;
}

test("目の前の遅着分は前の区間をまたいで測り、一括到着の途中でも音ごとに減る", () => {
  const estimator = new AudioJitterEstimator(500);
  assert.equal(estimator.currentJitterMs, 0);
  // 正常な音の直後、次の区間の先頭に 3 フレームがまとめて遅れてくる。
  estimator.observe(0, LEVEL_MS, true);
  estimator.observe(440, LEVEL_MS, true);
  estimator.observe(520, LEVEL_MS + 60, true);
  assert.equal(estimator.currentJitterMs, 60);
  estimator.observe(520, LEVEL_MS + 40, false);
  assert.equal(estimator.currentJitterMs, 40);
  estimator.observe(520, LEVEL_MS, false);
  assert.equal(estimator.currentJitterMs, 0);
  // 長い無着時間の後やリセット後は、古い区間の水準を引かない。
  estimator.observe(2_000, LEVEL_MS + 300, true);
  assert.equal(estimator.currentJitterMs, 0);
  estimator.observe(2_040, LEVEL_MS + 320, true);
  estimator.reset();
  assert.equal(estimator.currentJitterMs, 0);
});

test("遅着が止まっても約 30 秒は覚えており、十分に経てば忘れる", () => {
  const estimator = new AudioJitterEstimator(500);
  let index = feed(estimator, 0, 60, 60);
  assert.equal(estimator.targetMs(), 60, "繰り返す 60 ms の遅着を覆うこと");

  // 遅着が止まった直後に下げると、次の遅着で再び補間が入る。重みは 30 秒で約 1/e になる
  index = feed(estimator, index, 30, 0);
  assert.equal(estimator.targetMs(), 60, "30 秒後もまだ覚えていること");

  // すべての区間が遅れていた場合、減衰だけでは約 90 秒かかる。通常の到着が
  // 約 30 秒続いた後は、古い経路の遅着が再生位置を押し続けないようにする。
  index = feed(estimator, index, 3, 0);
  assert.equal(estimator.targetMs(), 0, "通常の到着だけが続いたら待ちを戻すこと");
  feed(estimator, index, 0.5, 60);
  assert.equal(estimator.targetMs(), 0, "単発の遅着で以前の経路の分布を復活させないこと");
});

test("通常の出力が無い区間は経路の改善に数えない", () => {
  const estimator = new AudioJitterEstimator(500);
  const index = feed(estimator, 0, 60, 120);
  for (let offset = 0; offset < 100_000; offset += FRAME_MS) {
    estimator.observe(index * FRAME_MS + offset + LEVEL_MS, LEVEL_MS, false);
  }
  assert.equal(estimator.targetMs(), 120);
});

test("10 秒ごとに続く遅着を短い窓で忘れない", () => {
  const estimator = new AudioJitterEstimator(500);
  let index = 0;
  for (let count = 0; count < 18; count++) {
    index = feed(estimator, index, 0.5, 60);
    index = feed(estimator, index, 9.5, 0);
  }
  index = feed(estimator, index, 0.5, 60);
  assert.equal(estimator.targetMs(), 60);
  feed(estimator, index, 3, 0);
  assert.equal(estimator.targetMs(), 60);
});

test("短時間に繰り返す遅着は 3 回目の予約から覆う", () => {
  const estimator = new AudioJitterEstimator(500);
  let index = feed(estimator, 0, 10, 0);
  for (let count = 1; count <= 3; count++) {
    index = feed(estimator, index, 0.5, 120);
    assert.equal(estimator.targetMs(), count < 3 ? 0 : 120);
    index = feed(estimator, index, 1, 0);
  }
});

/** 先頭だけ通常の学習対象になり、残りがほぼ同時に追いつく停滞を 1 回与える。 */
function burst(estimator: AudioJitterEstimator, atMs: number, delayMs: number): void {
  estimator.observe(atMs - delayMs - FRAME_MS, LEVEL_MS, true);
  estimator.observe(atMs, LEVEL_MS + delayMs, true);
  for (let remaining = delayMs - FRAME_MS; remaining >= 0; remaining -= FRAME_MS) {
    estimator.observe(atMs + 1, LEVEL_MS + remaining + 1, false);
  }
}

test("一括遅着の反復は小さい方の遅れまでを一時的に覆い、再発しなければ忘れる", () => {
  const estimator = new AudioJitterEstimator(500);
  // 先頭と後続が 500 ms の区間境界をまたいでも 1 回の停滞である。
  estimator.observe(0, LEVEL_MS, true);
  burst(estimator, 499, 200);
  assert.equal(estimator.targetMs(), 0);
  burst(estimator, 4_499, 160);
  assert.equal(estimator.targetMs(), 160, "2 回に共通する分だけ広げること");
  estimator.observe(9_500, LEVEL_MS, true);
  assert.equal(estimator.targetMs(), 0, "分位の重みを増やして長く待たせないこと");
});

test("一括遅着が続く間に遅れの大きさが変わっても、最初の 2 回で決めた予算を維持する", () => {
  const estimator = new AudioJitterEstimator(500);
  estimator.observe(0, LEVEL_MS, true);
  burst(estimator, 499, 200);
  burst(estimator, 4_499, 160);
  assert.equal(estimator.targetMs(), 160, "最初の反復を覆うこと");

  // 反復の最中に大きい遅着が来ても予算を増やさない。増減を繰り返すと、目標が上下する
  // たびに再生側が時間伸縮と圧縮を行い、音質を落とすためである。
  burst(estimator, 6_000, 320);
  assert.equal(estimator.targetMs(), 160, "反復中は大きい遅着で予算を増やさないこと");
  burst(estimator, 7_500, 120);
  assert.equal(estimator.targetMs(), 160, "反復中は小さい遅着で予算を下げないこと");
});

test("補間の範囲内と予算の上限を超える停滞、遅すぎる追いつきでは予算を先に広げない", () => {
  // 反復を 2 回で学習するのは、補間で覆えず、かつ待ちを増やせば覆える遅れに限る。
  for (const delayMs of [100, 520]) {
    const estimator = new AudioJitterEstimator(500);
    burst(estimator, 500, 180);
    burst(estimator, 2_000, delayMs);
    assert.equal(estimator.targetMs(), 0, `${delayMs} ms の停滞は対象外であること`);
  }
  // 元の水準に戻った音でも、先頭から 1 区間を過ぎたら同じ一括遅着とはみなさない。
  const estimator = new AudioJitterEstimator(500);
  burst(estimator, 500, 180);
  estimator.observe(1_500, LEVEL_MS, true);
  estimator.observe(1_700, LEVEL_MS + 180, true);
  assert.isTrue(estimator.awaitingRepeat);
  estimator.observe(1_700 + AUDIO_JITTER_PEAK_INTERVAL_MS + 1, LEVEL_MS, false);
  assert.isFalse(estimator.awaitingRepeat, "期限切れで圧縮の保留も解くこと");
  assert.equal(estimator.targetMs(), 0);
});

test("単発の一括遅着と、元へ戻らない水準の変化を組み合わせても反復としない", () => {
  const estimator = new AudioJitterEstimator(500);
  burst(estimator, 500, 180);
  // 経路の水準が 180 ms 上がり、直後の 1 フレームだけが先頭に追いつく。
  estimator.observe(1_300, LEVEL_MS, true);
  estimator.observe(1_500, LEVEL_MS + 180, true);
  estimator.observe(1_500, LEVEL_MS + 160, false);
  assert.isTrue(estimator.awaitingRepeat, "反復かを判別する間は追いついてきた音を圧縮しないこと");
  assert.equal(estimator.targetMs(), 0, "判別中に同期先を動かさないこと");
  estimator.observe(1_540, LEVEL_MS + 180, true);
  assert.isFalse(estimator.awaitingRepeat, "通常出力で候補を取り消すこと");
  assert.equal(estimator.targetMs(), 0, "遅れが戻らなければ待ちを残さないこと");
  estimator.reset();
  burst(estimator, 2_500, 180);
  assert.equal(estimator.targetMs(), 0, "リセット前の停滞と組み合わせないこと");
  burst(estimator, 8_500, 180);
  assert.equal(estimator.targetMs(), 0, "離れた単発の停滞を反復にしないこと");
});

test("巻き戻った時計をまたいで一括遅着を学習しない", () => {
  const estimator = new AudioJitterEstimator(500);
  burst(estimator, 500, 180);
  estimator.observe(1_000, LEVEL_MS, true);
  estimator.observe(1_200, LEVEL_MS + 180, true);
  // 巻き戻しを挟んだ後続は、元と同じ水準へ戻っても同じ停滞の続きではない。
  estimator.observe(1_100, LEVEL_MS + 20, false);
  estimator.observe(1_200, LEVEL_MS, false);
  assert.equal(estimator.targetMs(), 0);
  assert.isFalse(estimator.awaitingRepeat);
});

test("下げるときは、分位が刻みの半分を下回るまで 1 つ上の刻みに留まる", () => {
  const estimator = new AudioJitterEstimator(500);
  let index = feed(estimator, 0, 60, 28);
  assert.equal(estimator.targetMs(), 30);

  // 分位が 28 ms から 19 ms へ下がる。切り上げた値は 20 ms だが、刻みの上半分 (15 ms 超) に
  // いる間は 30 ms に留まる。境界のすぐ下の値で目標と再生位置を往復させないためである
  index = feed(estimator, index, 180, 19);
  assert.equal(estimator.targetMs(), 30, "刻みの上半分では下げないこと");

  // 14 ms まで下がれば刻みの下半分に入るため、20 ms へ下げる
  feed(estimator, index, 180, 14);
  assert.equal(estimator.targetMs(), 20, "刻みの下半分へ入ったら下げること");
});

test("追いつき中の古い出力は遅着として学習せず、水準の判定にだけ使う", () => {
  const estimator = new AudioJitterEstimator(500);
  for (let index = 0; index * FRAME_MS < 60_000; index++) {
    // 4 フレームに 1 つ、通常の周期でない出力 (追いつき中の古い音) が 300 ms 遅れて出る
    const catchingUp = index % 4 === 3;
    const offsetMs = LEVEL_MS + (catchingUp ? 300 : 0);
    estimator.observe(index * FRAME_MS + offsetMs, offsetMs, !catchingUp);
  }
  assert.equal(estimator.targetMs(), 0, "通常の周期の出力に遅れが無ければ待ちを足さないこと");
});
