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

test("遅着が止まっても約 30 秒は覚えており、十分に経てば忘れる", () => {
  const estimator = new AudioJitterEstimator(500);
  let index = feed(estimator, 0, 60, 60);
  assert.equal(estimator.targetMs(), 60, "繰り返す 60 ms の遅着を覆うこと");

  // 遅着が止まった直後に下げると、次の遅着で再び補間が入る。重みは 30 秒で約 1/e になる
  index = feed(estimator, index, 30, 0);
  assert.equal(estimator.targetMs(), 60, "30 秒後もまだ覚えていること");

  // 遅着の重みが全体の 5 % を下回れば目標から外れる (すべての区間が遅れていた場合で約 90 秒)
  feed(estimator, index, 90, 0);
  assert.equal(estimator.targetMs(), 0, "十分に経てば待ちを戻すこと");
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
