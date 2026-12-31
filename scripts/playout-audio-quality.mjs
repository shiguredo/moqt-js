/** 実ブラウザだけで読み込む調査用の音源、解析、収録。モックは使わない。 */
import { compressSamples, preemptivelyExpandSamples } from "../src/playout/audioTimeStretch.ts";
import { concealSamples } from "../src/playout/audioConcealment.ts";
import { createMediaPlayout } from "../src/playout/mediaPlayout.ts";
import {
  AUDIO_PLAYOUT_MIN_LEAD_SECONDS,
  AudioPlayoutScheduler,
} from "../src/playout/audioPlayout.ts";

import { frameAt, opusFrames, loadSpeech } from "./playout-audio-input.mjs";
import { renderAudioFrames } from "./playout-offline-render.mjs";
import {
  requireAudioFrame,
  joinCaptureBlocks,
  watchProcessorErrors,
} from "./playout-measurement-guards.mjs";

const RATE = 48000;
const FRAME = 960;

const db = (ratio) => 10 * Math.log10(Math.max(1e-16, ratio));
const energy = (samples) => samples.reduce((sum, sample) => sum + sample * sample, 0);
const percentile = (values, fraction) => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0;
};

/** 同じ媒体位置に対応する波形との差。全体の遅延や伸縮を音質の誤差へ混ぜない。 */
function frameError(actual, expected) {
  let squaredError = 0;
  let referenceEnergy = 0;
  for (let index = 0; index < actual.length; index++) {
    const reference = expected[index] ?? 0;
    squaredError += ((actual[index] ?? 0) - reference) ** 2;
    referenceEnergy += reference ** 2;
  }
  return { squaredError, referenceEnergy };
}

/** 50 Hz の音量変動を、1 ms ごとの RMS の複素振幅で測る。 */
function envelope50(samples, rate, frequency = 50) {
  const block = Math.round(rate / 1000);
  let sum = 0;
  let real = 0;
  let imaginary = 0;
  let count = 0;
  for (let index = 0; index + block <= samples.length; index += block) {
    const rms = Math.sqrt(energy(samples.subarray(index, index + block)) / block);
    const phase = (2 * Math.PI * frequency * (index + block / 2)) / rate;
    sum += rms;
    real += rms * Math.cos(phase);
    imaginary += rms * Math.sin(phase);
    count++;
  }
  return {
    modulationDb: db((4 * (real ** 2 + imaginary ** 2)) / Math.max(1e-30, sum ** 2)),
    meanRms: sum / count,
  };
}

/** 連続 0.5 ms 以上の無音と、不連続候補を数える。音声の自然な無音も区別して解釈する。 */
function summarize(samples, rate) {
  let silenceSamples = 0;
  let silenceRuns = 0;
  let run = 0;
  const steps = [];
  for (let index = 0; index < samples.length; index++) {
    if (Math.abs(samples[index] ?? 0) < 1e-7) {
      run++;
    } else {
      if (run >= rate * 0.0005) {
        silenceSamples += run;
        silenceRuns++;
      }
      run = 0;
    }
    if (index > 0) steps.push(Math.abs((samples[index] ?? 0) - (samples[index - 1] ?? 0)));
  }
  // 収録の先頭と末尾の無音は、呼び出し側で有効区間へ切り詰めてから渡す。
  return {
    rms: Math.sqrt(energy(samples) / samples.length),
    stepMax: steps.reduce((maximum, value) => Math.max(maximum, value), 0),
    stepP999: percentile(steps, 0.999),
    silenceRuns,
    silenceMs: (silenceSamples / rate) * 1000,
    ...envelope50(samples, rate),
  };
}

export function dsp() {
  const compression = [];
  const concealment = [];
  const stereo = [];
  const recordings = [];
  for (const rate of [44100, 48000]) {
    for (const frequency of [
      80, 100, 120, 140, 150, 160, 170, 180, 200, 220, 240, 260, 300, 390, 440,
    ]) {
      for (const kind of ["sine", "voiced", "speech"]) {
        let accepted = 0;
        let removed = 0;
        let squaredError = 0;
        let referenceEnergy = 0;
        const output = [];
        const periodErrors = [];
        for (let index = 0; index < 100; index++) {
          const input = frameAt(index, rate, frequency, kind);
          const result = compressSamples([input], rate, input.length / 2);
          const actual = result.channels[0];
          if (result.lengthChangeSamples < 0) {
            accepted++;
            periodErrors.push(Math.abs(-result.lengthChangeSamples - rate / frequency));
          }
          removed -= result.lengthChangeSamples;
          const error = frameError(actual, input);
          squaredError += error.squaredError;
          referenceEnergy += error.referenceEnergy;
          output.push(...actual);
        }
        compression.push({
          rate,
          frequency,
          kind,
          accepted,
          removedMs: (removed / rate) * 1000,
          errorDb: db(squaredError / Math.max(1e-30, referenceEnergy)),
          periodErrorP50: percentile(periodErrors, 0.5),
          ...envelope50(Float32Array.from(output), rate),
        });
        if (rate === RATE && kind === "voiced" && [80, 140, 150, 180, 220].includes(frequency)) {
          recordings.push({
            name: `compress-${String(frequency)}`,
            sampleRate: rate,
            samples: output,
          });
        }
      }
      // 圧縮前後の 20 ms の材料で、5 ms の穴を補間できる割合を比較する。
      for (const kind of ["sine", "voiced"]) {
        let rawSuccess = 0;
        let compressedSuccess = 0;
        let compressedFrames = 0;
        for (let index = 0; index < 100; index++) {
          const input = frameAt(index, rate, frequency, kind);
          const result = compressSamples([input], rate, input.length / 2);
          if (result.lengthChangeSamples < 0) compressedFrames++;
          if (concealSamples([input], rate, 0.005).generatedSamples > 0) rawSuccess++;
          if (concealSamples(result.channels, rate, 0.005).generatedSamples > 0)
            compressedSuccess++;
        }
        concealment.push({
          rate,
          frequency,
          kind,
          rawSuccess,
          compressedSuccess,
          compressedFrames,
        });
      }
    }
  }
  // 左右が違う周期でも、左だけで決めた圧縮を右へ適用してしまわないか調べる。
  for (const rightFrequency of [200, 233, 333, 400, 440]) {
    let rightError = 0;
    let rightReference = 0;
    let leftError = 0;
    let leftReference = 0;
    let rightEnergy = 0;
    let unprocessedEnergy = 0;
    const reconstruction = { accepted: 0, squaredError: 0, referenceEnergy: 0 };
    for (let index = 0; index < 100; index++) {
      const left = frameAt(index, RATE, 200);
      const right = frameAt(index, RATE, rightFrequency);
      const result = compressSamples([left, right], RATE, FRAME / 2);
      const leftMetrics = frameError(result.channels[0], left);
      const rightMetrics = frameError(result.channels[1], right);
      leftError += leftMetrics.squaredError;
      leftReference += leftMetrics.referenceEnergy;
      rightError += rightMetrics.squaredError;
      rightReference += rightMetrics.referenceEnergy;
      rightEnergy += energy(result.channels[1]);
      unprocessedEnergy += energy(right.subarray(0, result.channels[1].length));
      const generated = concealSamples([left, right], RATE, 0.02);
      if (generated.generatedSamples === 0) continue;
      reconstruction.accepted++;
      const error = frameError(generated.channels[1], frameAt(index + 1, RATE, rightFrequency));
      reconstruction.squaredError += error.squaredError;
      reconstruction.referenceEnergy += error.referenceEnergy;
    }
    stereo.push({
      leftFrequency: 200,
      rightFrequency,
      leftErrorDb: db(leftError / leftReference),
      rightErrorDb: db(rightError / rightReference),
      rightEnergyDb: db(rightEnergy / unprocessedEnergy),
      concealment: {
        accepted: reconstruction.accepted,
        rightErrorDb:
          reconstruction.accepted === 0
            ? null
            : db(reconstruction.squaredError / reconstruction.referenceEnergy),
      },
    });
  }
  return { compression, concealment, stereo, recordings };
}

/** 波形計測の条件に応じて、決めた媒体位置だけを欠落させる。 */
function isMissingFrame(pattern, index) {
  return (
    (pattern === "loss20" && index > 0 && index % 20 === 0) ||
    (pattern === "loss-voice" && index % 20 === 7)
  );
}

/** 決めた到着列を現在の予約器と実出力に通して、加工量と波形を測る。 */
async function renderCase(kind, pattern, opus, speechName) {
  const frames = [];
  for (let index = 0; index < (speechName === null ? 150 : 300); index++) {
    if (isMissingFrame(pattern, index)) continue;
    const source = kind === "opus" ? opus[index] : undefined;
    // Datagram が失われた位置を 0 の PCM で埋めず、実際に Worklet に欠けを見せる。
    if (kind === "opus" && source === undefined) continue;
    const targetOffsetSeconds =
      pattern === "target-rise"
        ? index * 0.001
        : pattern === "target-fall" || pattern === "compress-then-loss"
          ? -index * 0.0002
          : 0;
    frames.push({
      timestamp: index * 20_000,
      samples: source?.samples ?? frameAt(index, RATE, 170, kind),
      targetOffsetSeconds,
    });
  }
  const rendered = await renderAudioFrames({
    contextRate: RATE,
    sampleRate: RATE,
    frames,
    firstStartSeconds: 0.12,
    loseFrameAfterCompression: pattern === "compress-then-loss",
  });
  const samples = rendered.samples.slice(0, Math.ceil(rendered.endSeconds * RATE));
  const active = samples.subarray(
    Math.round(0.14 * RATE),
    samples.length - Math.round(0.02 * RATE),
  );
  if (active.length === 0 || !active.some((sample) => Math.abs(sample) > 1e-7))
    throw new Error(`Offline audio output is empty: ${kind}/${pattern}`);
  return {
    metrics: {
      kind,
      pattern,
      compressedMs: rendered.compressedMs,
      expandedMs: rendered.expandedMs,
      dropsAfterCompression: rendered.dropsAfterCompression,
      gapMs: rendered.gapMs,
      concealedMs: rendered.concealedMs,
      boundaryStepMax: rendered.boundaryStepMax,
      frameCadenceModulationDb: envelope50(active, RATE, pattern === "target-rise" ? 1000 / 21 : 50)
        .modulationDb,
      ...summarize(active, RATE),
    },
    recording: {
      name: `render-${speechName ?? kind}-${pattern}`,
      sampleRate: RATE,
      samples: Array.from(samples),
    },
  };
}

export async function render(speechName = null) {
  const cases = [];
  const recordings = [];
  const opus =
    speechName === null
      ? await opusFrames()
      : await opusFrames(170, 300, await loadSpeech(speechName));
  const kinds = speechName === null ? ["sine", "voiced", "opus"] : ["opus"];
  for (const kind of kinds) {
    for (const pattern of [
      "clean",
      "loss20",
      "loss-voice",
      "target-rise",
      "target-fall",
      "compress-then-loss",
    ]) {
      const { metrics, recording } = await renderCase(kind, pattern, opus, speechName);
      cases.push(metrics);
      if (kind === "opus" || (kind === "sine" && pattern === "target-rise")) {
        recordings.push(recording);
      }
    }
  }
  return { speechName, opusFrames: opus.length, cases, recordings };
}

export async function speech(name) {
  return render(name);
}

/** 復号前の実 Object Datagram を欠落させ、codec の状態も含めて比較する。 */
export async function datagram(caseName) {
  const [name, pattern, copies] = caseName.split("|");
  const input = await loadSpeech(name);
  const reference = await opusFrames(170, 300, input);
  const decoded = await opusFrames(170, 300, input, { pattern, copies: Number(copies) });
  let squaredError = 0;
  let referenceEnergy = 0;
  for (const frame of decoded) {
    const original = reference[frame.packetIndex];
    if (original === undefined) throw new Error("Decoder packet correspondence changed");
    const error = frameError(frame.samples, original.samples);
    squaredError += error.squaredError;
    referenceEnergy += error.referenceEnergy;
  }
  const sparseFrames = [];
  for (const frame of decoded) sparseFrames[frame.packetIndex] = frame;
  const missing = new Set(
    Array.from({ length: 300 }, (_, index) => index).filter(
      (index) => sparseFrames[index] === undefined,
    ),
  );
  if (
    decoded.length !== decoded.transportStats.objects - decoded.transportStats.lostObjects ||
    missing.size !== decoded.transportStats.lostObjects
  )
    throw new Error("Lost Datagram positions do not match decoded output");
  const { metrics, recording } = await renderCase(
    "opus",
    "clean",
    sparseFrames,
    `${name}-${pattern}-copies${copies}`,
  );
  return {
    caseName,
    transport: decoded.transportStats,
    decodedFrames: decoded.length,
    decodedWaveformErrorDb: db(squaredError / Math.max(referenceEnergy, 1e-30)),
    cases: [metrics],
    recordings: [recording],
  };
}

/** 表示時計と収録連番を別に検査し、自然な前後の無音だけを評価区間から除く。 */
function summarizeLiveCapture(capture, rate) {
  const joined = joinCaptureBlocks(capture, rate);
  const samples = joined.samples;
  const firstActive = samples.findIndex((sample) => Math.abs(sample) > 1e-5);
  let end = samples.length;
  while (end > 0 && Math.abs(samples[end - 1] ?? 0) <= 1e-5) end--;
  const captureGaps = capture.slice(1).flatMap((block, index) => {
    const previous = capture[index];
    const missingFrames = block.renderFrame - previous.renderFrame - previous.samples.length;
    return missingFrames === 0 ? [] : [{ frame: block.renderFrame, missingFrames }];
  });
  const lastCapture = capture.at(-1);
  return {
    active: samples.slice(firstActive, end),
    discontinuities: joined.discontinuities,
    captureSequenceGaps: joined.gaps,
    capturedSamples: samples.length,
    captureGaps,
    capturedThroughFrame: (lastCapture?.renderFrame ?? 0) + (lastCapture?.samples.length ?? 0),
  };
}

export async function live(caseName) {
  const frameCount = caseName.includes("long") ? 3000 : 300;
  const rate = caseName === "rate-mismatch" ? 44100 : RATE;
  const context = new AudioContext({ sampleRate: rate });
  let tap = null;
  let mute = null;
  let canvas = null;
  let playout = null;
  try {
    const capture = [];
    // AudioWorklet は source の出力を直接観測する。出力のミュートより手前で収録する。
    const source = `class Capture extends AudioWorkletProcessor {
    constructor() { super(); this.frames = 0; }
    process(inputs, outputs) {
      const channel = inputs[0]?.[0];
      const samples = channel?.slice() ?? new Float32Array(outputs[0]?.[0]?.length ?? 128);
      this.port.postMessage({ frame: this.frames, renderFrame: currentFrame, connected: channel !== undefined, samples });
      this.frames += samples.length;
      return true;
    }
  } registerProcessor("playout-quality-capture", Capture);`;
    const moduleUrl = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    try {
      await context.audioWorklet.addModule(moduleUrl);
    } finally {
      URL.revokeObjectURL(moduleUrl);
    }
    tap = new AudioWorkletNode(context, "playout-quality-capture");
    const captureErrors = watchProcessorErrors(tap);
    tap.port.onmessage = (event) => capture.push(event.data);
    mute = context.createGain();
    mute.gain.value = 0;
    tap.connect(mute).connect(context.destination);
    canvas = document.createElement("canvas");
    canvas.width = 16;
    canvas.height = 16;
    document.body.append(canvas);
    const drawing = canvas.getContext("2d");
    playout = createMediaPlayout({
      audio: { context, destination: tap },
      ...(caseName.startsWith("av")
        ? {
            video: {
              output: {
                presentationLatencyTicks: 0,
                isAvailable: () => canvas.isConnected,
                present: (frame) => {
                  drawing.drawImage(frame, 0, 0);
                  frame.close();
                  return true;
                },
              },
            },
          }
        : {}),
    });
    await playout.prepareAudio();
    let decoded = null;
    if (caseName.startsWith("datagram")) {
      const [, name, pattern, copies] = caseName.split("|");
      decoded = await opusFrames(170, frameCount, await loadSpeech(name, frameCount / 50), {
        pattern,
        copies: Number(copies),
      });
    } else if (caseName.startsWith("japanese")) {
      const name = caseName.includes("julius")
        ? "julius"
        : caseName.includes("eddy")
          ? "eddy"
          : "kyoko";
      decoded = await opusFrames(170, frameCount, await loadSpeech(name, frameCount / 50));
    } else if (caseName.startsWith("voice")) {
      decoded = await opusFrames(170, 300);
    }
    await context.resume();
    const sleep = (ms) =>
      new Promise((accept) => {
        setTimeout(accept, ms);
      });
    // 初期化中の出力時計を再生開始の基準にせず、有効な観測を待つ。
    const mappingDeadline = performance.now() + 1000;
    while (!(context.getOutputTimestamp().performanceTime > 0)) {
      if (performance.now() > mappingDeadline)
        throw new Error("Output timestamp did not become available");
      await sleep(10);
    }
    await sleep(100);
    const results = [];
    const statsSeries = [];
    const origin = performance.now() + 50;
    const epoch = Math.round((performance.timeOrigin + origin) * 1000);
    const decodedByPacket =
      decoded === null ? null : new Map(decoded.map((frame) => [frame.packetIndex, frame]));
    for (let index = 0; index < frameCount; index++) {
      // 受信コールバックが 180 ms 停滞し、溜まった音が順に届く実入力を与える。
      const cycleIndex = index % 1500;
      const stall =
        caseName.endsWith("stall") && cycleIndex >= 50 && cycleIndex < 59
          ? origin + Math.floor(index / 1500) * 30000 + 1180
          : 0;
      await sleep(Math.max(0, Math.max(origin + index * 20, stall) - performance.now()));
      if (caseName === "tone-gap" && index > 0 && index % 20 === 0) continue;
      if (caseName.startsWith("datagram") && !decodedByPacket.has(index)) continue;
      const timestamp = epoch + index * 20000;
      const samples =
        decodedByPacket === null
          ? frameAt(index, RATE, 170)
          : requireAudioFrame(decodedByPacket.get(index), index, FRAME);
      const data = new AudioData({
        format: "f32-planar",
        sampleRate: RATE,
        numberOfChannels: 1,
        numberOfFrames: samples.length,
        timestamp,
        data: samples,
      });
      playout.trackAudioDecodeInput(timestamp, {
        timestampKind: "wallClock",
        inputLagMs: Math.max(0, performance.timeOrigin + performance.now() - timestamp / 1000),
      });
      const result = playout.pushAudio(data);
      data.close();
      results.push(result.status);
      if (caseName.startsWith("av") && index % 2 === 0) {
        const frame = new VideoFrame(canvas, { timestamp });
        playout.trackVideoDecodeInput(timestamp, {
          timestampKind: "wallClock",
          location: { group: BigInt(index / 2), object: 0n },
        });
        playout.pushVideo(frame);
      }
      if (index % 25 === 0) statsSeries.push({ index, stats: playout.getStats() });
    }
    const drain = await playout.drainAudio({ maxWaitMs: 500 });
    await sleep(100);
    const stats = playout.getStats();
    await context.suspend();
    // 表示時計の重複と、実際の収録メッセージの欠落を別に検査する。
    // 連番が欠けた PCM を単に連結して、音切れがなかったように見せない。
    const { active, discontinuities, ...captureMetrics } = summarizeLiveCapture(capture, rate);
    const rendererError = playout.audio.session.renderer?.failure?.message ?? null;
    const requiredEndFrame = Math.ceil(playout.audio.session.lastRenderEndSeconds * rate);
    const valid = [
      discontinuities === 0,
      captureErrors.length === 0,
      rendererError === null,
      drain.cutMs === 0,
      captureMetrics.capturedThroughFrame >= requiredEndFrame,
    ].every(Boolean);
    return {
      caseName,
      valid,
      captureErrors,
      rendererError,
      ...captureMetrics,
      drain,
      requiredEndFrame,
      transport: caseName.startsWith("datagram") ? decoded.transportStats : null,
      contextRate: rate,
      inputRate: RATE,
      results,
      statsSeries,
      stats,
      activeSamples: active.length,
      metrics: summarize(active, rate),
      recordings: [{ name: `live-${caseName}`, sampleRate: rate, samples: Array.from(active) }],
    };
  } finally {
    playout?.clearAll();
    playout?.setAudioOutput(null);
    tap?.port.close();
    tap?.disconnect();
    mute?.disconnect();
    canvas?.remove();
    await context.close();
  }
}

export async function long(caseName) {
  return live(caseName);
}

export async function datagramLive(caseName) {
  return live(caseName);
}

/** 実リレー、実高レベル API、実 MediaStream 出力を通す。損失だけを受信境界で注入する。 */
export async function relay(caseName, relayUrl) {
  if (!relayUrl) throw new Error("PLAYOUT_RELAY_URI is required for relay measurement");
  const { createMediaPublisher } = await import("../src/createMediaPublisher.ts");
  const { createMediaSubscriber } = await import("../src/createMediaSubscriber.ts");
  const { playoutAudioSchedulerOf } = await import("../src/testSupport/mediaPlayoutInternals.ts");
  const [, name, pattern, copies] = caseName.split("|");
  const speech = await loadSpeech(name);
  const context = new AudioContext({ sampleRate: RATE });
  const destination = context.createMediaStreamDestination();
  const buffer = context.createBuffer(1, RATE * 6, RATE);
  buffer.copyToChannel(speech, 0);
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.loop = true;
  source.connect(destination);
  const namespace = ["playout-quality", crypto.randomUUID()];
  const errors = [];
  const callbacks = { onError: (error) => errors.push(error.message) };
  const publisher = await createMediaPublisher(
    relayUrl,
    {
      namespace,
      useWorker: true,
      audio: {
        codec: "opus",
        bitrate: 64000,
        channels: 1,
        delivery: "datagram",
        redundancy: Number(copies),
      },
    },
    callbacks,
  );
  const subscriber = await createMediaSubscriber(
    relayUrl,
    { namespace, useWorker: true, audio: {} },
    callbacks,
  );
  const receive = subscriber.receiveAudioObject.bind(subscriber);
  // 同じ実到着列で待ちの深さだけを変えるため、実復号出力と scheduler の入力を記録する。
  const trace = [];
  let decodedChannels = [];
  const handleDecoded = subscriber.handleAudioDecodedData.bind(subscriber);
  subscriber.handleAudioDecodedData = (output) => {
    decodedChannels = Array.from({ length: output.data.numberOfChannels }, (_, planeIndex) => {
      const samples = new Float32Array(output.data.numberOfFrames);
      output.data.copyTo(samples, { planeIndex, format: "f32-planar" });
      return samples;
    });
    handleDecoded(output);
  };
  const scheduler = playoutAudioSchedulerOf(subscriber.playout);
  const schedule = scheduler.schedule.bind(scheduler);
  scheduler.schedule = (now, timestamp, duration, target) => {
    trace.push({ now, timestamp, duration, target, channels: decodedChannels });
    return schedule(now, timestamp, duration, target);
  };
  /** @type {bigint | null} 最初に観測した Group の位置 */
  let firstGroup = null;
  let randomState = 0x74219;
  let packets = 0;
  let droppedPackets = 0;
  const droppedGroups = new Set();
  const deliveredGroups = new Set();
  // 出力や通信を代替しない。実 QUIC で届いた音声 Object の一部だけを復号前で落とす。
  subscriber.receiveAudioObject = (
    /** @type {import("../src/dataStream").MoqtObject} */ object,
    delivery,
  ) => {
    if (delivery === "datagram") {
      packets++;
      firstGroup ??= object.groupId;
      const index = Number(object.groupId - firstGroup);
      randomState = (randomState * 1664525 + 1013904223) >>> 0;
      const randomLoss =
        pattern.startsWith("random") && randomState / 4294967296 < Number(pattern.slice(6)) / 100;
      const burstLength = pattern.startsWith("burst") ? Number(pattern.slice(5)) : 0;
      const burstLoss = burstLength > 0 && index % 50 >= 20 && index % 50 < 20 + burstLength;
      if (randomLoss || burstLoss) {
        droppedPackets++;
        droppedGroups.add(object.groupId.toString());
        return;
      }
      deliveredGroups.add(object.groupId.toString());
    }
    receive(object, delivery);
  };
  let reader = null;
  let captureTask = null;
  const capture = [];
  const statsSeries = [];
  let capturedFormat = null;
  const sleep = (ms) =>
    new Promise((accept) => {
      setTimeout(accept, ms);
    });
  try {
    await context.resume();
    source.start();
    await publisher.start(destination.stream);
    await subscriber.start();
    const track = subscriber.mediaStream?.getAudioTracks()[0];
    if (track === undefined) throw new Error("Relay audio output track is unavailable");
    const processor = new MediaStreamTrackProcessor({ track });
    reader = processor.readable.getReader();
    captureTask = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        capturedFormat ??= { sampleRate: value.sampleRate, channels: value.numberOfChannels };
        const samples = new Float32Array(value.numberOfFrames);
        value.copyTo(samples, { planeIndex: 0, format: "f32-planar" });
        capture.push(samples);
        value.close();
      }
    })();
    for (let second = 0; second < 20; second++) {
      await sleep(1000);
      statsSeries.push({
        second: second + 1,
        subscriber: subscriber.getStats(),
        publisher: publisher.getStats(),
        playout: subscriber.playout.getStats(),
      });
    }
    const stats = subscriber.getStats();
    const publisherStats = publisher.getStats();
    // 配信中の失敗と停止通知を分け、close が返却結果の配列を書き換えないようにする。
    const activeErrors = errors.slice();
    await subscriber.stop();
    const afterStop = subscriber.getStats();
    await reader.cancel();
    await captureTask;
    const samples = new Float32Array(capture.reduce((sum, block) => sum + block.length, 0));
    let offset = 0;
    for (const block of capture) {
      samples.set(block, offset);
      offset += block.length;
    }
    let inputFrameStepMax = 0;
    for (const frame of trace) {
      const channel = frame.channels[0];
      if (channel === undefined) continue;
      for (let index = 1; index < channel.length; index++)
        inputFrameStepMax = Math.max(
          inputFrameStepMax,
          Math.abs(channel[index] - channel[index - 1]),
        );
    }
    if (samples.length < RATE * 19 || (stats.audio?.datagramFramesReceived ?? 0) < 500)
      throw new Error("Relay did not produce the required measured audio");
    await Promise.allSettled([subscriber.close(), publisher.close()]);
    return {
      caseName,
      seconds: samples.length / RATE,
      valid: activeErrors.length === 0,
      activeErrors,
      shutdownErrors: errors.slice(activeErrors.length),
      packets,
      droppedPackets,
      lostGroups: [...droppedGroups].filter((group) => !deliveredGroups.has(group)).length,
      statsSeries,
      stats,
      afterStop,
      publisherStats,
      capturedFormat,
      inputFrameStepMax,
      budgetReplay: [50, 80, 100, 140].map((budgetMs) => replayArrivalTrace(trace, budgetMs)),
      arrivalTrace: trace.map(({ channels, ...entry }) => ({
        ...entry,
        channels: channels.map((channel) => Array.from(channel)),
      })),
      metrics: summarize(samples, RATE),
      recordings: [{ name: caseName, sampleRate: RATE, samples: Array.from(samples) }],
    };
  } catch (error) {
    throw new Error(`Relay measurement failed: ${errors.join("; ")}`, { cause: error });
  } finally {
    if (reader !== null) await reader.cancel().catch(() => {});
    if (captureTask !== null) await captureTask.catch(() => {});
    await Promise.allSettled([subscriber.close(), publisher.close()]);
    source.stop();
    destination.stream.getTracks().forEach((track) => track.stop());
    await context.close();
  }
}

/** 実リレーの到着列を予約器へ再投入する。出力を描画しないため補間量や音切れは推定しない。 */
function replayArrivalTrace(trace, budgetMs, backlogSeconds) {
  const scheduler = new AudioPlayoutScheduler(
    backlogSeconds === undefined ? {} : { backlogSeconds },
  );
  const delays = [];
  let reservationGapMs = 0;
  let rejectedCompression = 0;
  let drops = 0;
  for (const frame of trace) {
    const decision = scheduler.schedule(frame.now, frame.timestamp, frame.duration, {
      ...frame.target,
      enforceTarget: false,
      arrivalDelaySeconds: budgetMs / 1000,
    });
    if (decision.kind !== "play") {
      drops++;
      continue;
    }
    const compressed =
      decision.compressSeconds > 0
        ? compressSamples(frame.channels, RATE, Math.round(decision.compressSeconds * RATE))
        : { channels: frame.channels, lengthChangeSamples: 0 };
    const output =
      decision.expandSeconds > 0
        ? preemptivelyExpandSamples(
            compressed.channels,
            RATE,
            Math.floor(decision.expandSeconds * RATE),
          ).channels
        : compressed.channels;
    if (decision.compressSeconds > 0 && compressed.lengthChangeSamples === 0) rejectedCompression++;
    reservationGapMs += decision.totalGapSeconds * 1000;
    delays.push((decision.startAt - frame.target.arrivalSeconds) * 1000);
    scheduler.commit(decision, {
      startAt: decision.startAt,
      playedSeconds: output[0].length / RATE,
    });
  }
  return {
    budgetMs,
    ...(backlogSeconds === undefined ? {} : { backlogMs: backlogSeconds * 1000 }),
    frames: trace.length,
    drops,
    reservationGapMs,
    compressedMs: scheduler.compressed * 1000,
    expandedMs: scheduler.expanded * 1000,
    rejectedCompression,
    delayP50Ms: percentile(delays, 0.5),
    delayP95Ms: percentile(delays, 0.95),
    delayMaxMs: Math.max(0, ...delays),
  };
}

/** 予約できる最早時刻とキューの余裕を、保存した同一の到着列で切り分ける。 */
export function replay(savedTrace) {
  const trace = savedTrace.map((frame) => ({
    ...frame,
    channels: frame.channels.map((channel) => Float32Array.from(channel)),
  }));
  const earliest = trace.map(
    (frame) => (frame.now + AUDIO_PLAYOUT_MIN_LEAD_SECONDS - frame.target.arrivalSeconds) * 1000,
  );
  return {
    frames: trace.length,
    // currentTime と出力時計の対応を含む予約の下限であり、機器の物理遅延ではない。
    earliestDelayP50Ms: percentile(earliest, 0.5),
    earliestDelayP95Ms: percentile(earliest, 0.95),
    earliestDelayMaxMs: Math.max(0, ...earliest),
    budgetReplay: [50, 80, 100, 140].map((budgetMs) => replayArrivalTrace(trace, budgetMs)),
    // 既存の backlog 判定の余裕だけを短縮する対照。採用する前に音の棄却と待ちを測る。
    backlogReplay: [0, 0.02, 0.05].map((seconds) => replayArrivalTrace(trace, 50, seconds)),
  };
}
