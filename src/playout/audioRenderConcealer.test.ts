/** 到着前の見込みではなく、出力した補間と停止を実クラスで検証する。 */
import { test, assert } from "vite-plus/test";
import { AUDIO_EXPANSION_SECONDS } from "./audioExpansion";
import { AudioOutputSync } from "./audioOutputSync";
import { AudioRenderConcealer, enqueueAudioRenderBlock } from "./audioRenderConcealer";
import { AudioRenderQueue } from "./audioRenderQueue";

function tone(length: number, offset = 0): Float32Array {
  return Float32Array.from(
    { length },
    (_, index) => Math.sin(((offset + index) * 2 * Math.PI) / 240) * 0.1,
  );
}

test("正常区間では補間を作らず、各サンプルをそのまま出力する", () => {
  const renderer = new AudioRenderConcealer(48000, {
    ranges: [{ start: 0, end: 1920 }],
    stopFrame: 1920,
  });
  const input = tone(1920),
    output = new Float32Array(1920);
  renderer.process([input], [output], 0);
  assert.deepEqual(output.subarray(96, 1824), input.subarray(96, 1824));
  assert.equal(renderer.concealedFrames, 0);
  assert.equal(renderer.concealments, 0, "正常到着では補間の解析や生成へ入らないこと");
});

test("間に合った修復を空き区間で実音として描画し、単独の提示実績にはしない", () => {
  const sampleRate = 48000;
  const queue = new AudioRenderQueue(sampleRate);
  const renderer = new AudioRenderConcealer(sampleRate, { trackPositions: true });
  const positions = new AudioOutputSync(sampleRate);
  const block = (start: number) => ({
    start,
    sampleRate,
    channels: [tone(960, start)],
    presentation: {
      epoch: 7,
      timestampMicroseconds: 1000000 + (start * 1000000) / sampleRate,
      targetPerformanceMs: 50 + (start * 1000) / sampleRate,
      unmodified: true,
    },
  });
  enqueueAudioRenderBlock(queue, renderer, block(0));
  enqueueAudioRenderBlock(queue, renderer, block(1920));
  renderer.control({ type: "stop", frame: 2880 });
  const presented: number[] = [];
  const render = (start: number, length: number): Float32Array => {
    const pcm = new Float32Array(length);
    const output = new Float32Array(length);
    queue.process([pcm], start, (record) => {
      presented.push(record.start);
    });
    renderer.process([pcm], [output], start);
    positions.record(renderer.takePositions(), 7);
    return output;
  };
  render(0, 960);
  assert.isNull(positions.positionAt(1200, 7), "予約前後を描画実績として扱わないこと");
  assert.isTrue(enqueueAudioRenderBlock(queue, renderer, block(960), 960));
  assert.isFalse(enqueueAudioRenderBlock(queue, renderer, block(960), 960), "重複を鳴らさないこと");
  assert.isNull(positions.positionAt(1200, 7), "差し込んだだけでは媒体位置を通知しないこと");
  const output = render(960, 2016);
  // 初回と終了のフェードを除けば、差し込み前の予約も含めてもともとの連続した波形になる。
  assert.deepEqual(output.subarray(0, 1824), tone(1824, 960));
  assert.isTrue(
    output.subarray(1920).every((sample) => sample === 0),
    "停止位置を延ばさないこと",
  );
  assert.equal(renderer.concealedFrames, 0, "差し込んだ PCM を補間と扱わないこと");
  assert.deepEqual(positions.positionAt(1200, 7), { kind: "real", timestampMicroseconds: 1025000 });
  assert.deepEqual(presented, [0, 1920], "単独の提示実績は通常予約だけに残すこと");
});

test("一部が描画済みか停止後になる修復は PCM と区間の両方で全体を拒否する", () => {
  const sampleRate = 48000;
  const queue = new AudioRenderQueue(sampleRate);
  const renderer = new AudioRenderConcealer(sampleRate);
  const block = (start: number, length: number, value: number) => ({
    start,
    sampleRate,
    channels: [new Float32Array(length).fill(value)],
  });
  enqueueAudioRenderBlock(queue, renderer, block(0, 960, 0.25));
  enqueueAudioRenderBlock(queue, renderer, block(1920, 960, -0.25));
  const consumed = new Float32Array(1000);
  queue.process([consumed], 0);
  renderer.process([consumed], [new Float32Array(1000)], 0);
  // 空いている部分まで飛ばして PCM が鳴ると、既に確定した補間の区間を意図しない位置で切る。
  assert.isFalse(enqueueAudioRenderBlock(queue, renderer, block(960, 480, 0.75), 1000));
  renderer.control({ type: "stop", frame: 1600 });
  assert.isFalse(enqueueAudioRenderBlock(queue, renderer, block(1500, 200, 0.75), 1000));
  const pcm = new Float32Array(920);
  queue.process([pcm], 1000);
  assert.isTrue(
    pcm.every((sample) => sample === 0),
    "拒否した PCM を片側にも生かさないこと",
  );
  const output = new Float32Array(920);
  renderer.process([pcm], [output], 1000);
  assert.isTrue(
    output.subarray(600).every((sample) => sample === 0),
    "拒否で停止を延ばさないこと",
  );
});

test("出力した欠落だけを数え、停止を繰り返しても予測音を再開しない", () => {
  const renderer = new AudioRenderConcealer(48000, { ranges: [{ start: 0, end: 1440 }] });
  renderer.process([tone(1440)], [new Float32Array(1440)], 0);
  renderer.process([], [new Float32Array(960)], 1440);
  assert.equal(renderer.concealedFrames, 960);
  assert.equal(renderer.concealments, 1);
  renderer.control({ type: "stop", frame: 2400 });
  renderer.control({ type: "stop", frame: 2880 });
  const stopped = new Float32Array(480);
  renderer.process([], [stopped], 2400);
  assert.isTrue(
    stopped.subarray(renderer.fadeFrames).every((value) => value === 0),
    "停止が届くまでに出した音の短いフェードだけで終了すること",
  );
});

test("予測音を使い切ったときは、末尾を短く 0 へ落としてから無音にする", () => {
  // 30 ms の正弦波 (周期 5 ms) の後に、予測音の上限 (100 ms) を 10 ms 超える欠落を作る。
  // 上限で切れた予測音が振幅を残したまま無音へ切り替わると、その段差がクリックになる
  const renderer = new AudioRenderConcealer(48000, { ranges: [{ start: 0, end: 1440 }] });
  renderer.process([tone(1440)], [new Float32Array(1440)], 0);
  const expansionFrames = Math.round(48000 * AUDIO_EXPANSION_SECONDS);
  const output = new Float32Array(expansionFrames + 480);
  renderer.process([], [output], 1440);
  assert.equal(renderer.concealedFrames, expansionFrames, "上限まで予測音で埋めること");
  assert.equal(renderer.uncoveredFrames, 480, "上限を超えた分だけを未補間に数えること");
  const fade = renderer.fadeFrames;
  // 減衰の手前では予測音が鳴っている (末尾の振幅は入力の半分までしか下げない)
  let peakBeforeFade = 0;
  for (const value of output.subarray(expansionFrames - fade - 240, expansionFrames - fade))
    peakBeforeFade = Math.max(peakBeforeFade, Math.abs(value));
  assert.isAbove(peakBeforeFade, 0.03, "減衰の手前まで予測音の振幅を保つこと");
  // 末尾の 2 ms は線形に 0 へ向かい、上限より後は無音になる
  for (let index = 0; index < fade; index++) {
    const gain = (fade - index) / fade;
    assert.isAtMost(
      Math.abs(output[expansionFrames - fade + index] ?? 0),
      0.1 * gain + 1e-6,
      `末尾の ${index} 番目の振幅を減衰の係数の範囲に収めること`,
    );
  }
  assert.isTrue(
    output.subarray(expansionFrames).every((value) => value === 0),
    "上限より後は無音にすること",
  );
});

test("補間末尾の減衰中に実音へ戻っても減衰前の波形へ跳ばない", () => {
  const sampleRate = 48_000;
  const input = Float32Array.from(
    { length: 1440 },
    (_, index) => 0.3 * Math.cos((index * 2 * Math.PI) / 240),
  );
  const gapFrames = 4788;
  const resumeFrame = input.length + gapFrames;
  const resumedInput = new Float32Array(128).fill(0.07);
  const initialRange = { start: 0, end: input.length };
  const renderer = new AudioRenderConcealer(sampleRate, {
    ranges: [initialRange, { start: resumeFrame, end: resumeFrame + resumedInput.length }],
  });
  const reference = new AudioRenderConcealer(sampleRate, { ranges: [initialRange] });
  for (const current of [renderer, reference])
    current.process([input], [new Float32Array(input.length)], 0);

  // 99.75 ms の欠落は、予測音を使い切る直前の減衰中に終わる。
  // 実音が戻った最初のサンプルは、欠落が続いた場合と同じ減衰済みの予測値になる。
  const predicted = new Float32Array(gapFrames + 1);
  reference.process([], [predicted], input.length);
  const gap = new Float32Array(gapFrames);
  renderer.process([], [gap], input.length);
  const boundaryStepsBefore = renderer.boundaryStepCount;
  const resumed = new Float32Array(resumedInput.length);
  renderer.process([resumedInput], [resumed], resumeFrame);

  assert.equal(resumed[0], predicted[gapFrames], "既に始まった減衰を復帰側でも続けること");
  assert.isBelow(Math.abs((resumed[0] ?? 0) - (gap.at(-1) ?? 0)), 0.004);
  assert.equal(renderer.boundaryStepCount, boundaryStepsBefore, "復帰で大きな段差を数えないこと");
  assert.equal(renderer.concealedFrames, gapFrames, "実音に復帰した区間は補間時間に含めないこと");
  assert.equal(renderer.uncoveredFrames, 0);
  assert.deepEqual(
    resumed.subarray(renderer.fadeFrames),
    resumedInput.subarray(renderer.fadeFrames),
  );
});

test("予測できない短い履歴の減衰中に実音へ戻っても減衰前の値へ跳ばない", () => {
  const input = new Float32Array(120).fill(0.3);
  const gapFrames = 48;
  const resumeFrame = input.length + gapFrames;
  const renderer = new AudioRenderConcealer(48_000, {
    ranges: [
      { start: 0, end: input.length },
      { start: resumeFrame, end: resumeFrame + 128 },
    ],
  });
  renderer.process([input], [new Float32Array(input.length)], 0);
  renderer.process([], [new Float32Array(gapFrames)], input.length);
  const resumed = new Float32Array(128);
  renderer.process([new Float32Array(128)], [resumed], resumeFrame);

  // 履歴が 2.5 ms しかないので周期や音色を予測せず、直前の値を 2 ms でゼロへ落とす。
  // その半分で無音の実音が戻っても、最後の値 0.3 ではなく減衰した 0.15 から繋ぐ。
  assert.closeTo(resumed[0] ?? 0, 0.15, 1e-6);
  assert.equal(renderer.concealedFrames, gapFrames);
  assert.equal(renderer.uncoveredFrames, 0);
});

test("初回の開始フェードが終わらないうちに欠落へ移っても、未加工の PCM へ跳ばない", () => {
  // 実ブラウザーでは 128 サンプルの量子が連続する。9 量子を無音で描画した後に、
  // 20 ms の初回実音区間が遅れて届くと、開始フェードを終える前に実音が途切れる。
  // 48 kHz と 44.1 kHz のどちらでも、描画できる実音と欠落が同じ長さになる位置で固定する。
  const cases = [
    {
      sampleRate: 48000,
      renderedFrames: 1152,
      startFrame: 216,
      endFrame: 1176,
      resumeFrame: 1200,
    },
    {
      sampleRate: 44100,
      renderedFrames: 1058,
      startFrame: 198,
      endFrame: 1080,
      resumeFrame: 1102,
    },
  ];
  for (const { sampleRate, renderedFrames, startFrame, endFrame, resumeFrame } of cases) {
    const renderer = new AudioRenderConcealer(sampleRate);
    // 実音が届いていない間は無音を描画し、その後で遅延到着した実音区間を登録する。
    renderer.process([new Float32Array(renderedFrames)], [new Float32Array(renderedFrames)], 0);
    renderer.control({ type: "range", start: startFrame, end: endFrame, channels: 1 });
    // 途切れた実音と同じ PCM が欠落の後に戻るが、復帰の混合が終わる前に再度途切れる。
    const reGapFrames = 16;
    renderer.control({
      type: "range",
      start: resumeFrame,
      end: resumeFrame + reGapFrames,
      channels: 1,
    });
    renderer.control({
      type: "range",
      start: resumeFrame + reGapFrames * 2,
      end: resumeFrame + reGapFrames * 2 + 192,
      channels: 1,
    });

    const headFrames = renderer.fadeFrames;
    const realFrames = endFrame - renderedFrames;
    const gapFrames = resumeFrame - endFrame;
    const transition = new Float32Array(realFrames + gapFrames);
    // 実音として描画できるのは区間の末尾だけで、それより前の入力サンプルは使われない。
    renderer.process(
      [new Float32Array(transition.length).fill(0.25)],
      [transition],
      renderedFrames,
    );
    const lastReal = transition[realFrames - 1] ?? 0;
    // 開始フェードは実音の末尾で 0.25 倍までしか進まず、そこで実音が途切れる。
    const expectedLastReal = 0.25 * ((realFrames - 1) / headFrames);
    assert.closeTo(lastReal, expectedLastReal, 1e-6, "開始フェードの途中で欠落へ移ること");
    // 欠落の先頭は直前の出力へ接続し、未加工の 0.25 へ戻さない。
    assert.isBelow(
      Math.abs((transition[realFrames] ?? 0) - lastReal),
      0.001,
      "欠落の先頭で未加工の PCM へ跳ばないこと",
    );
    // 開始フェードを終えられなかった分は、直前の出力から 2 ms の減衰で埋める。
    for (let index = 0; index < gapFrames; index++) {
      assert.closeTo(
        transition[realFrames + index] ?? 0,
        lastReal * ((headFrames - index) / headFrames),
        1e-6,
        "欠落を直前の出力からの減衰で埋めること",
      );
    }

    // 復帰は既存の混合で直前の減衰値から実音へ戻り、残った開始ゲインを掛け直さない。
    const resumed = new Float32Array(192);
    renderer.process([new Float32Array(192).fill(0.25)], [resumed], resumeFrame);
    assert.isBelow(
      Math.abs((resumed[0] ?? 0) - (transition.at(-1) ?? 0)),
      0.001,
      "復帰の先頭を欠落の末尾へ接続すること",
    );
    // 復帰の混合中に再度欠落しても、描画済みの値から接続し直す。
    assert.isBelow(
      Math.abs((resumed[reGapFrames] ?? 0) - (resumed[reGapFrames - 1] ?? 0)),
      0.001,
      "復帰中の再欠落で描画済みの値から跳ばないこと",
    );
    // 再欠落から戻った実音にも、残った開始ゲインを掛け直さない。
    assert.isBelow(
      Math.abs((resumed[reGapFrames * 2] ?? 0) - (resumed[reGapFrames * 2 - 1] ?? 0)),
      0.001,
      "再欠落からの復帰でも段差を作らないこと",
    );
    // 混合が終わった後は、連続する同じ実音を一切加工しない。
    assert.isTrue(
      resumed.subarray(reGapFrames * 2 + headFrames).every((value) => value === 0.25),
      "混合が終わった実音を加工しないこと",
    );
    assert.equal(renderer.boundaryStepCount, 0, "クリックになる段差を数えないこと");
    assert.equal(
      renderer.concealedFrames,
      gapFrames + reGapFrames,
      "減衰で埋めた欠落だけを補間に数えること",
    );
    assert.equal(renderer.uncoveredFrames, 0, "減衰を未補間に数えないこと");
  }
});

test("初回フェードの最後がまだ全振幅でないなら欠落を実出力につなぐ", () => {
  const renderer = new AudioRenderConcealer(48_000, { ranges: [{ start: 0, end: 1 }] });
  const output = new Float32Array(128);
  // 一つしか描画しない予約では開始ゲインは 0 になる。残数が 0 でも実音はまだ全振幅ではない。
  renderer.process([new Float32Array([0.25])], [output], 0);
  assert.isTrue(
    output.every((sample) => sample === 0),
    "未加工の値を欠落へ持ち込まないこと",
  );
});

test("reset 後は古い声を補間せず、次の実音まで無音にする", () => {
  const renderer = new AudioRenderConcealer(48000, { ranges: [{ start: 0, end: 1440 }] });
  renderer.process([tone(1440)], [new Float32Array(1440)], 0);
  renderer.control({ type: "reset" });
  const output = new Float32Array(1920);
  renderer.process([], [output], 1440);
  assert.isTrue(output.every((value) => value === 0));
  assert.equal(renderer.concealedFrames, 0);
});

test("停止の制御が出力より遅れても、途中の予測音を段差で切らない", () => {
  const renderer = new AudioRenderConcealer(48000, { ranges: [{ start: 0, end: 120 }] });
  const first = new Float32Array(128);
  renderer.process([new Float32Array(128).fill(0.3)], [first], 0);
  // 実音は既に終わり、予測音を出力中に過去の停止時刻が届いた場合を固定する。
  renderer.control({ type: "stop", frame: 120 });
  const tail = new Float32Array(256);
  renderer.process([], [tail], 128);
  let previous = first.at(-1) ?? 0;
  for (const value of tail) {
    assert.isBelow(Math.abs(value - previous), 0.006, "停止通知の遅れでクリックを作らないこと");
    previous = value;
  }
  assert.isTrue(
    tail.subarray(96).every((value) => value === 0),
    "停止後は短いフェードだけで終了すること",
  );
  renderer.control({ type: "stop", frame: 120 });
  const after = new Float32Array(128);
  renderer.process([], [after], 384);
  assert.isTrue(
    after.every((value) => value === 0),
    "停止の再通知で音を再開しないこと",
  );
});

test("チャンネル形式の変更は欠落に数えず、後続の実音へ接続する", () => {
  const renderer = new AudioRenderConcealer(48000, {
    ranges: [
      { start: 0, end: 4800, channels: 2 },
      { start: 4800, end: 9600, channels: 1 },
    ],
    stopFrame: 9600,
  });
  renderer.process(
    [new Float32Array(4800).fill(0.2), new Float32Array(4800).fill(-0.2)],
    [new Float32Array(4800), new Float32Array(4800)],
    0,
  );
  const output = [new Float32Array(4800), new Float32Array(4800)];
  renderer.process(
    [new Float32Array(4800).fill(0.1), new Float32Array(4800).fill(0.1)],
    output,
    4800,
  );
  assert.closeTo(output[0]?.[960] ?? 0, 0.1, 1e-6);
  assert.closeTo(output[1]?.[960] ?? 0, 0.1, 1e-6);
  assert.equal(renderer.concealments, 0);
  assert.equal(renderer.concealedFrames, 0);
});

test("報告時計が一量子遅れても、実入力のサンプル位置を後退させない", () => {
  const renderer = new AudioRenderConcealer(48000, {
    ranges: [
      { start: 0, end: 64 },
      { start: 64, end: 384 },
    ],
  });
  renderer.process([tone(128)], [new Float32Array(128)], 0);
  const second = new Float32Array(128);
  renderer.process([tone(128, 128)], [second], 0);
  assert.deepEqual(second, tone(128, 128), "入力は次の量子なので、古い出力を繰り返さないこと");
  assert.equal(renderer.concealments, 0, "正常区間を欠落へ変えないこと");
  const next = new Float32Array(128);
  renderer.process([tone(128, 256)], [next], 256);
  assert.deepEqual(next, tone(128, 256), "報告時計が追いついた後も実音を変更しないこと");
});

test("非周期音の欠落開始で、予測の励振をクリックとして出さない", () => {
  let state = 731;
  let previous = 0;
  const input = Float32Array.from({ length: 1440 }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    previous = previous * 0.98 + (state / 0xffffffff - 0.5) * 0.01;
    return previous;
  });
  const renderer = new AudioRenderConcealer(48000, { ranges: [{ start: 0, end: input.length }] });
  const real = new Float32Array(input.length);
  renderer.process([input], [real], 0);
  const continuation = new Float32Array(128);
  renderer.process([], [continuation], input.length);
  let naturalStep = 0;
  for (let index = 1; index < input.length; index++)
    naturalStep = Math.max(naturalStep, Math.abs((input[index] ?? 0) - (input[index - 1] ?? 0)));
  assert.isAtMost(
    Math.abs((continuation[0] ?? 0) - (real.at(-1) ?? 0)),
    naturalStep,
    "入力の最大変化幅を超える予測開始の段差を接続すること",
  );
});

test("復帰フェードの途中で再度欠落しても、描画済みの音から補間を始める", () => {
  const renderer = new AudioRenderConcealer(48000, {
    ranges: [
      { start: 0, end: 1440 },
      { start: 1488, end: 1512 },
    ],
  });
  renderer.process([new Float32Array(1440).fill(0.3)], [new Float32Array(1440)], 0);
  renderer.process([], [new Float32Array(48)], 1440);
  const resumed = new Float32Array(24);
  renderer.process([new Float32Array(24).fill(-0.3)], [resumed], 1488);
  const continuation = new Float32Array(128);
  renderer.process([], [continuation], 1512);
  assert.isBelow(
    Math.abs((continuation[0] ?? 0) - (resumed.at(-1) ?? 0)),
    0.01,
    "直前の描画値を未加工の PCM へ跳ばさないこと",
  );
});

test("欠落補間中に出力がステレオへ広がっても、既に鳴っている予測音を切らない", () => {
  const renderer = new AudioRenderConcealer(48000, {
    ranges: [{ start: 0, end: 1440, channels: 1 }],
  });
  renderer.process([new Float32Array(1440).fill(0.3)], [new Float32Array(1440)], 0);
  const mono = new Float32Array(128);
  renderer.process([], [mono], 1440);
  const stereo = [new Float32Array(128), new Float32Array(128)];
  // 後続のステレオを先行予約すると、実音の開始前に Worklet の出力幅が変わる。
  // 欠落が続いている間も、モノラルの予測を両側へ同じレベルで引き継ぐ必要がある。
  renderer.process([], stereo, 1568);
  assert.isAbove(stereo[0]?.[0] ?? 0, 0.28, "チャンネルの増加で補間を無音へ落とさないこと");
  assert.closeTo(stereo[0]?.[0] ?? 0, mono.at(-1) ?? 0, 0.001, "描画済みの末尾から接続すること");
  assert.deepEqual(stereo[0], stereo[1], "モノラルの定位とレベルを保つこと");
});

test("停止のフェード中に出力が広がっても、描画した値からの減衰を引き継ぐ", () => {
  const renderer = new AudioRenderConcealer(48000, {
    ranges: [{ start: 0, end: 1440, channels: 1 }],
  });
  renderer.process([new Float32Array(1440).fill(0.3)], [new Float32Array(1440)], 0);
  renderer.control({ type: "stop", frame: 1440 });
  const mono = new Float32Array(32);
  renderer.process([], [mono], 1440);
  const stereo = [new Float32Array(128), new Float32Array(128)];
  renderer.process([], stereo, 1472);
  assert.closeTo(stereo[0]?.[0] ?? 0, mono.at(-1) ?? 0, 0.004, "停止の途中で値を捨てないこと");
  assert.deepEqual(stereo[0], stereo[1]);
  assert.isTrue(
    stereo[0]?.subarray(64).every((value) => value === 0),
    "停止を延長しないこと",
  );
});

test("予約キューの出力を補間器の入出力にそのまま使っても、入力 PCM を変えず同じ波形を出す", () => {
  const sampleRate = 48_000;
  const input = tone(1440);
  const saved = input.slice();
  const block = { start: 0, sampleRate, channels: [input] };
  const createRenderer = () =>
    new AudioRenderConcealer(sampleRate, { ranges: [{ start: 0, end: 1440 }] });
  // 従来どおり、キュー用と補間器用に別のバッファを使う経路
  const separateQueue = new AudioRenderQueue(sampleRate);
  const separateRenderer = createRenderer();
  separateQueue.enqueue(block);
  const queuePcm = new Float32Array(1440);
  separateQueue.process([queuePcm], 0);
  const separateReal = new Float32Array(1440);
  separateRenderer.process([queuePcm], [separateReal], 0);
  const separateGap = new Float32Array(128);
  separateQueue.process([separateGap], 1440);
  const separateGapOut = new Float32Array(128);
  separateRenderer.process([separateGap], [separateGapOut], 1440);
  // キューが描いた出力バッファを、そのまま補間器の入力と出力に使う経路
  const sharedQueue = new AudioRenderQueue(sampleRate);
  const sharedRenderer = createRenderer();
  sharedQueue.enqueue(block);
  const sharedReal = new Float32Array(1440);
  sharedQueue.process([sharedReal], 0);
  assert.deepEqual(sharedReal, queuePcm, "キューは予約した PCM をそのまま出力へ写すこと");
  sharedRenderer.process([sharedReal], [sharedReal], 0);
  const sharedGap = new Float32Array(128);
  sharedQueue.process([sharedGap], 1440);
  sharedRenderer.process([sharedGap], [sharedGap], 1440);
  assert.deepEqual(sharedReal, separateReal, "実音の描画が別バッファの経路と一致すること");
  assert.deepEqual(sharedGap, separateGapOut, "欠落の描画が別バッファの経路と一致すること");
  assert.deepEqual(input, saved, "予約した入力 PCM を変更しないこと");
});
