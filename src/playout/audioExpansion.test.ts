/** 未着時の補間を先に用意し、有声音だけでなく非周期音でも有限の続き音を作る。 */
import { test, assert } from "vite-plus/test";
import { expandAudio, generateUnvoiced } from "./audioExpansion";
import { concealSamples } from "./audioTimeStretch";

function noise(length: number): Float32Array<ArrayBuffer> {
  let state = 731;
  let previous = 0;
  return Float32Array.from({ length }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    previous = previous * 0.6 + (state / 0xffffffff - 0.5) * 0.1;
    return previous;
  });
}
const rms = (samples: Float32Array): number =>
  Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);

test("低い有声音の静かな位相を発声の終了とみなさない", () => {
  const frequency = 68;
  for (const sampleRate of [44_100, 48_000]) {
    const availableFrames = Math.round(sampleRate * 0.04);
    const historyFrames = Math.round(sampleRate * 0.03);
    const currentFrames = Math.round(sampleRate * 0.02);
    const sampleAt = (frame: number): number => {
      const phase = (2 * Math.PI * frequency * frame) / sampleRate;
      return 0.2 * Math.sin(phase) + 0.06 * Math.sin(2 * phase) + 0.03 * Math.sin(3 * phase);
    };
    const history = Float32Array.from({ length: historyFrames }, (_, index) =>
      sampleAt(availableFrames - historyFrames + index),
    );
    const current = history.subarray(-currentFrames);
    const [predicted] = expandAudio([current], sampleRate, [history]);
    assert.isDefined(predicted);
    if (predicted === undefined) return;
    assert.lengthOf(predicted, Math.round(sampleRate * 0.1));
    assert.isBelow(
      Math.abs((predicted[0] ?? 0) - (history.at(-1) ?? 0)),
      0.01,
      "補間の先頭が急に跳ばないこと",
    );
    // 最後の 5 ms は約 15 ms の周期の一部にすぎない。倍音の山を含まない位相のレベルで
    // 予測を制限すると、波形の一部だけで補間全体が弱くなる。欠落の中央で真の続きと比べる。
    let referenceEnergy = 0;
    let errorEnergy = 0;
    for (
      let index = Math.round(sampleRate * 0.002);
      index < Math.round(sampleRate * 0.018);
      index++
    ) {
      const expected = sampleAt(availableFrames + index);
      referenceEnergy += expected ** 2;
      errorEnergy += ((predicted[index] ?? 0) - expected) ** 2;
    }
    assert.isBelow(10 * Math.log10(errorEnergy / referenceEnergy), -15, "低い周期の波形を保つこと");
  }
});

test("周期を推定できない音でも、元のスペクトルと振幅を使う非周期の補間を生成する", () => {
  const input = noise(1440);
  assert.equal(
    concealSamples([input], 48000, 0.1).generatedSamples,
    0,
    "周期反復では補間できない入力を使うこと",
  );
  const result = expandAudio([input], 48000)[0];
  assert.isDefined(result);
  if (result === undefined) return;
  assert.equal(result.length, 4800);
  assert.isTrue(result.every((value) => Number.isFinite(value)));
  // 単発欠落の接続に使う続き音は残すが、予測が長引いても同じ強さの摩擦音を鳴らさない。
  const firstLevel = rms(result.subarray(0, 960));
  assert.isAbove(firstLevel, rms(input) * 0.5, "短い欠落を無音で置き換えないこと");
  assert.isBelow(
    rms(result.subarray(-960)),
    firstLevel * 0.3,
    "長い欠落では短い欠落より予測の非周期音を減衰させること",
  );
  assert.isAtMost(
    Math.max(...result.map((value) => Math.abs(value))),
    Math.max(...input.map((value) => Math.abs(value))) + 1e-6,
    "予測音で過去のピークを超えないこと",
  );
  // 最後の 20 ms で元の 20 ms を周期的に繰り返していないことを確かめる。
  let product = 0;
  let energy = 0;
  for (let index = 960; index < result.length; index++) {
    product += (result[index] ?? 0) * (result[index - 960] ?? 0);
    energy += (result[index] ?? 0) ** 2;
  }
  assert.isBelow(Math.abs(product / energy), 0.2);
});

test("同一と逆相のチャンネルを、異なる雑音へばらさない", () => {
  const input = noise(1440);
  const result = expandAudio([input, input.slice(), input.map((value) => -value)], 48000);
  assert.deepEqual(result[0], result[1]);
  const left = result[0];
  const opposite = result[2];
  assert.isDefined(left);
  assert.isDefined(opposite);
  if (left === undefined || opposite === undefined) return;
  for (let index = 0; index < left.length; index++)
    assert.closeTo(left[index] ?? 0, -(opposite[index] ?? 0), 1e-6);
});

test("摩擦音のあとに静かになった片側から、欠落時に雑音を作り直さない", () => {
  const sampleRate = 48_000;
  const recentFrames = 240;
  const packetFrames = 960;
  const active = noise(1440);
  for (const quietGain of [0, 0.01]) {
    // 静かになったのは最後の 5 ms だけで、20 ms と 30 ms の解析範囲には摩擦音が残る。
    const fading = active.slice();
    const tail = fading.subarray(-recentFrames);
    for (const [index, value] of tail.entries()) tail[index] = value * quietGain;
    const [quiet, unchanged] = expandAudio(
      [fading.subarray(-packetFrames), active.subarray(-packetFrames)],
      sampleRate,
      [fading, active],
    );
    assert.isDefined(quiet);
    assert.isDefined(unchanged);
    if (quiet === undefined || unchanged === undefined) return;
    assert.lengthOf(quiet, unchanged.length, "片側の静音で出力の長さを変えないこと");
    assert.isAtMost(
      rms(quiet.subarray(0, packetFrames)),
      rms(tail),
      "静音に入った直後の欠落で過去の音量を戻さないこと",
    );
    assert.isAbove(
      rms(unchanged.subarray(0, packetFrames)),
      rms(active.subarray(-recentFrames)) * 0.5,
      "もう片側で続く非周期音まで消さないこと",
    );
  }
});

test("無音から勝手に音を作らず、壊れた入力を拒否する", () => {
  const silent = expandAudio([new Float32Array(1440)], 48000)[0];
  assert.isTrue(silent?.every((value) => value === 0));
  assert.deepEqual(expandAudio([], 48000), []);
  assert.throws(() => expandAudio([noise(1440).map(() => Number.NaN)], 48000));
});

test("補間に未対応の有効なレートは、実音を再生できるよう補間だけを省く", () => {
  for (const sampleRate of [3000, 192000])
    assert.deepEqual(expandAudio([noise(960)], sampleRate), []);
});

test("周期補間の末尾の振幅は先頭の半分まで下げる", () => {
  // 200 Hz (周期 5 ms) の 30 ms の履歴。末尾の周期の相関が高く、周期補間の経路を通る
  const sampleRate = 48000;
  const history = Float32Array.from(
    { length: Math.round(sampleRate * 0.03) },
    (_, index) => Math.sin((index * 2 * Math.PI * 200) / sampleRate) * 0.2,
  );
  const expanded = expandAudio([history], sampleRate)[0];
  assert.isDefined(expanded);
  if (expanded === undefined) return;
  // 振幅は 1 から 0.5 まで直線で下がる。先頭と末尾の各 1 周期のピークには、周期の幅の分だけ誤差を許す。
  const periodFrames = Math.round(sampleRate / 200);
  const peakOf = (samples: Float32Array): number =>
    Math.max(...samples.map((value) => Math.abs(value)));
  const ratio =
    peakOf(expanded.subarray(-periodFrames)) / peakOf(expanded.subarray(0, periodFrames));
  assert.closeTo(ratio, 0.5, 0.06, "末尾の振幅が先頭の半分まで下がること");
});

test("予測器は 1 次の減衰の解析解と一致し、呼び出しごとに新しい配列を返す", () => {
  // 係数が 1 つ (0.5) だけで励振が 0 なら、出力は直前の値を 0.5 倍し続ける等比数列になる
  const coefficients = new Float64Array(12);
  coefficients[0] = 0.5;
  const options = { state: 731, innovation: 0, limit: 1, polarity: 1 };
  const output = generateUnvoiced(coefficients, [0.25], 64, options);
  const expected = Float32Array.from({ length: 64 }, (_, index) => 0.25 * 0.5 ** (index + 1));
  assert.deepEqual(output, expected, "単一係数の減衰を解析解で確かめること");
  const second = generateUnvoiced(coefficients, [0.5], 64, options);
  assert.deepEqual(
    second,
    expected.map((value) => value * 2),
  );
  assert.deepEqual(output, expected, "前の結果を次の呼び出しで上書きしないこと");
});

test("予測器は実音のピークで打ち切り、係数の数と生成数の誤りを拒否する", () => {
  const coefficients = new Float64Array(12);
  const options = { state: 731, innovation: 0.1, limit: 0.3, polarity: 1 };
  const output = generateUnvoiced(coefficients, new Float32Array(16), 128, options);
  assert.isTrue(output.every((value) => Number.isFinite(value) && Math.abs(value) <= 0.3));
  assert.isTrue(
    output.some((value) => value !== 0),
    "励振があるのに無音を返さないこと",
  );
  // 逆相チャンネルは励振の極性だけが反転し、同じ種から同じ大きさの音になる
  const opposite = generateUnvoiced(coefficients, new Float32Array(16), 128, {
    ...options,
    polarity: -1,
  });
  for (let index = 0; index < output.length; index++)
    assert.closeTo(output[index] ?? 0, -(opposite[index] ?? 0), 1e-9);
  assert.throws(() => generateUnvoiced(coefficients.subarray(1), [], 128, options));
  assert.throws(() => generateUnvoiced(coefficients, [], -1, options));
  assert.throws(() => generateUnvoiced(coefficients, [], 1.5, options));
  assert.equal(generateUnvoiced(coefficients, [], 0, options).length, 0);
});
