/** 実 QUIC Datagram、Worker 復号、実音声と canvas で A/V を測る。 */
import { createMediaPublisher } from "../src/createMediaPublisher.ts";
import { createMediaSubscriber } from "../src/createMediaSubscriber.ts";
import { loadSpeech } from "./playout-audio-input.mjs";

import { hasAvCoverage, watchProcessorErrors } from "./playout-measurement-guards.mjs";
import { pairPresentationDelays } from "./devtools-latency-trace.mjs";

const RATE = 48000;
const sleep = (ms) =>
  new Promise((accept) => {
    setTimeout(accept, ms);
  });

function distribution(values) {
  const sorted = values
    .filter((value) => Number.isFinite(value))
    .sort((left, right) => left - right);
  const percentile = (fraction) =>
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? null;
  return {
    samples: sorted.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    max: sorted.at(-1) ?? null,
  };
}

/**
 * 実音の記録に使う媒体時刻を決める。
 *
 * 復号器が付けた `AudioData.timestamp` は、パケットの欠落や順序の逆転のあとに元の
 * 媒体時刻からずれる (`src/codec/AudioDecoder.ts`)。復号層は波形を複製せず対応表から
 * 戻した元の媒体時刻を `pushAudio` の第 2 引数で返すため、その値があれば優先する。
 * 媒体時刻 0 は有効な値であり、省略 (`undefined`) と区別する。
 *
 * @param decoderTimestampMicros - 復号器が付けた時刻 (マイクロ秒)
 * @param restoredTimestampMicros - 復号層が復元した元の媒体時刻。無いときは undefined
 * @returns 照合と再投入に使う媒体時刻 (マイクロ秒)
 */
export function playedAudioTimestampMicros(decoderTimestampMicros, restoredTimestampMicros) {
  return restoredTimestampMicros ?? decoderTimestampMicros;
}

/**
 * 実音と実表示の記録から、同じ媒体時刻の組を求める。
 *
 * 実音は復号層が復元した媒体時刻 (`playedAudioTimestampMicros`) から実音の長さの間だけ
 * 鳴っている。映像の時刻がその区間の外にあるとき (音声が欠落した区間) は組にせず、
 * 欠測として数える。
 *
 * @param audio - 実音の記録。`timestamp` は媒体時刻 (マイクロ秒)、`durationMs` は実音の長さ
 * @param video - 実表示の記録。`timestamp` は媒体時刻 (マイクロ秒)
 * @param timeOriginMs - `performance.timeOrigin` (ミリ秒)
 * @returns 同じ媒体時刻の組と、実音の区間が無かった映像の数
 */
export function pairRelayPresentations(audio, video, timeOriginMs) {
  const age = (row, atMs) => timeOriginMs + atMs - row.timestamp / 1000;
  const { pairs, uncoveredVideoCount } = pairPresentationDelays(
    audio.map((row) => ({
      timestampMs: row.timestamp / 1000,
      durationMs: row.durationMs,
      atMs: row.receivedMs,
      delayMs: age(row, row.startMs),
    })),
    video.map((row) => ({
      timestampMs: row.timestamp / 1000,
      atMs: row.presentedMs,
      delayMs: age(row, row.presentedMs),
    })),
  );
  return {
    pairs: pairs.map((row) => ({
      timestamp: Math.round(row.timestampMs * 1000),
      distanceMicros: Math.round((row.timestampMs - row.audioTimestampMs) * 1000),
      skewMs: row.delayMs,
    })),
    uncoveredVideoCount,
  };
}

/** 同一の実 MediaStream を配信し、計測後に解放できるよう出力をまとめる。 */
export async function prepareSource(name) {
  const speech = await loadSpeech(name);
  const context = new AudioContext({ sampleRate: RATE });
  const destination = context.createMediaStreamDestination();
  const buffer = context.createBuffer(1, RATE * 6, RATE);
  buffer.copyToChannel(speech, 0);
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.loop = true;
  source.connect(destination);
  const inputCanvas = document.createElement("canvas");
  const outputCanvas = document.createElement("canvas");
  inputCanvas.width = 320;
  outputCanvas.width = 320;
  inputCanvas.height = 180;
  outputCanvas.height = 180;
  document.body.append(inputCanvas, outputCanvas);
  const paint = inputCanvas.getContext("2d");
  const drawing = outputCanvas.getContext("2d");
  let paintedFrames = 0;
  const paintFrame = () => {
    paint.fillStyle = `rgb(${paintedFrames++ % 256}, 100, 180)`;
    paint.fillRect(0, 0, 320, 180);
  };
  paintFrame();
  const paintTimer = setInterval(paintFrame, 1000 / 30);
  const videoStream = inputCanvas.captureStream(30);
  const stream = new MediaStream([...destination.stream.getTracks(), ...videoStream.getTracks()]);
  return { context, destination, source, stream, inputCanvas, outputCanvas, drawing, paintTimer };
}

/** 収録自体の欠けを分離し、連続して得られた波形の段差を測る。 */
function summarizeCapture(capture) {
  const samples = new Float32Array(capture.reduce((sum, block) => sum + block.samples.length, 0));
  let offset = 0;
  let stepMax = 0;
  let captureMissingMs = 0;
  let captureMaxGapMs = 0;
  let previousCapture = null;
  const captureFrames = [];
  for (const block of capture) {
    const gapFrames = previousCapture === null ? 0 : block.frame - previousCapture.endFrame;
    const gapMicros = (gapFrames * 1000000) / RATE;
    if (gapMicros > 1) {
      captureMissingMs += gapMicros / 1000;
      captureMaxGapMs = Math.max(captureMaxGapMs, gapMicros / 1000);
    }
    // 実サンプル位置が欠けた境界を、再生波形のクリックと誤認しない。
    if (previousCapture !== null && Math.abs(gapMicros) <= 1)
      stepMax = Math.max(stepMax, Math.abs(block.samples[0] - previousCapture.tail));
    for (let index = 1; index < block.samples.length; index++)
      stepMax = Math.max(stepMax, Math.abs(block.samples[index] - block.samples[index - 1]));
    samples.set(block.samples, offset);
    offset += block.samples.length;
    previousCapture = {
      endFrame: block.frame + block.samples.length,
      tail: block.samples.at(-1),
    };
    captureFrames.push({
      frame: block.frame,
      renderFrame: block.renderFrame,
      sequence: block.sequence,
      frames: block.samples.length,
      gapMicros,
    });
  }
  return { samples, stepMax, captureMissingMs, captureMaxGapMs, captureFrames };
}

/** 実出力の AudioContext へ pass-through の収録点を付け、サンプル位置も記録する。 */
async function captureOutput(subscriber, capture) {
  const output = subscriber.playout.audioOutput;
  if (!output || output.context.sampleRate !== RATE)
    throw new Error("A 48000 Hz relay audio output is required");
  const url = URL.createObjectURL(
    new Blob(
      [
        `class RelayCapture extends AudioWorkletProcessor {
      process(inputs, outputs) {
        const channel = outputs[0][0];
        if (inputs[0]?.[0]) channel.set(inputs[0][0]);
        this.frames ??= 0;
        this.sequence ??= 0;
        this.port.postMessage({samples: channel.slice(), frame: this.frames, renderFrame: currentFrame, sequence: this.sequence++});
        this.frames += channel.length;
        return true;
      }
    } registerProcessor("relay-av-capture", RelayCapture);`,
      ],
      { type: "text/javascript" },
    ),
  );
  try {
    await output.context.audioWorklet.addModule(url);
  } finally {
    URL.revokeObjectURL(url);
  }
  const tap = new AudioWorkletNode(output.context, "relay-av-capture");
  const captureErrors = watchProcessorErrors(tap);
  tap.port.onmessage = (event) => capture.push(event.data);
  tap.connect(output.destination);
  // 同じ Context の出力先だけを公開 API で差し替え、時計と媒体の観測は保つ。
  // 測定の開始前に接続し、その後の最初の 1 秒も分布から除く。
  subscriber.playout.setAudioOutput({ context: output.context, destination: tap });
  await subscriber.playout.prepareAudio();
  return { tap, captureErrors };
}

export async function measure(caseName, { seconds, relayUrl, certificateHash }) {
  if (!relayUrl) throw new Error("PLAYOUT_RELAY_URI is required for A/V relay measurement");
  const [, name, pattern, copies] = caseName.split("|");
  // 開発用の証明書を使う実リレーだけ、明示された公開ハッシュを渡す。
  const certificateOptions = certificateHash
    ? {
        serverCertificateHashes: [
          Uint8Array.from(atob(certificateHash), (character) => character.charCodeAt(0)).buffer,
        ],
      }
    : {};
  const { context, source, stream, inputCanvas, outputCanvas, drawing, paintTimer } =
    await prepareSource(name);
  const namespace = ["playout-av-quality", crypto.randomUUID()];
  const errors = [];
  const states = [];
  const callbacks = (role) => ({
    onError: (error) => errors.push({ role, message: error.message, atMs: performance.now() }),
    onStateChange: (state) => states.push({ role, state, atMs: performance.now() }),
  });
  const publisher = await createMediaPublisher(
    relayUrl,
    {
      namespace,
      useWorker: true,
      ...certificateOptions,
      audio: {
        codec: "opus",
        bitrate: 64000,
        channels: 1,
        delivery: "datagram",
        redundancy: Number(copies),
      },
      video: { codec: "vp8", bitrate: 300000, width: 320, height: 180, framerate: 30 },
    },
    callbacks("publisher"),
  );
  const subscriber = await createMediaSubscriber(
    relayUrl,
    {
      namespace,
      useWorker: true,
      audio: {},
      video: {},
      ...certificateOptions,
    },
    callbacks("subscriber"),
  );
  const audio = [];
  const video = [];
  // 実際の復号出力の到着を保存し、同じ列を修正前後の playout へ再投入できるようにする。
  const decodedArrivals = [];
  let inputStepMax = 0;
  let previousInput = null;
  const pushAudio = subscriber.playout.pushAudio.bind(subscriber.playout);
  // 実 API の前後を記録するだけで、復号、予約、所有権の処理を置き換えない。
  subscriber.playout.pushAudio = (data, ...args) => {
    // 復号器の時刻は欠落のあとに元の媒体時刻からずれるため、復号層が復元した時刻を使う。
    const timestampMicros = playedAudioTimestampMicros(data.timestamp, args[0]);
    // 実音の長さは、復号した音が媒体として占める長さである (時間伸縮の出力の長さではない)。
    const durationMs = (data.numberOfFrames / data.sampleRate) * 1000;
    const samples = new Float32Array(data.numberOfFrames);
    data.copyTo(samples, { planeIndex: 0, format: "f32-planar" });
    for (let index = 1; index < samples.length; index++)
      inputStepMax = Math.max(inputStepMax, Math.abs(samples[index] - samples[index - 1]));
    // フレーム内部だけでなく、欠落の無い入力境界も比較元へ含める。
    if (previousInput !== null && Math.abs(timestampMicros - previousInput.endTimestamp) <= 1)
      inputStepMax = Math.max(inputStepMax, Math.abs(samples[0] - previousInput.tail));
    previousInput = {
      endTimestamp: timestampMicros + durationMs * 1000,
      tail: samples.at(-1),
    };
    const receivedMs = performance.now();
    decodedArrivals.push({
      stream: "audio",
      timestampMs: timestampMicros / 1000,
      wallClockMs: performance.timeOrigin + receivedMs,
    });
    const playoutBeforeMs = performance.now();
    const result = pushAudio(data, ...args);
    const playoutHandlingMs = performance.now() - playoutBeforeMs;
    const timing = subscriber.playout.getStats().audio.timing;
    audio.push({
      timestamp: timestampMicros,
      durationMs,
      receivedMs,
      status: result.status,
      startMs: timing.lastStartMs,
      playoutHandlingMs,
    });
    return result;
  };
  const pushVideo = subscriber.playout.pushVideo.bind(subscriber.playout);
  subscriber.playout.pushVideo = (frame, ...args) => {
    decodedArrivals.push({
      stream: "video",
      timestampMs: frame.timestamp / 1000,
      wallClockMs: performance.timeOrigin + performance.now(),
    });
    return pushVideo(frame, ...args);
  };
  const videoOutput = subscriber.playout.video.session.output;
  const present = videoOutput.present.bind(videoOutput);
  videoOutput.present = (frame, plannedMs) => {
    drawing.drawImage(frame, 0, 0);
    video.push({ timestamp: frame.timestamp, presentedMs: performance.now(), plannedMs });
    return present(frame, plannedMs);
  };
  const receive = subscriber.receiveAudioObject.bind(subscriber);
  /** @type {bigint | null} 最初の実 Datagram の Group */
  let firstGroup = null;
  let randomState = 0x74219;
  let packets = 0;
  let droppedPackets = 0;
  const droppedGroups = new Set();
  const deliveredGroups = new Set();
  // 実回線で届いた Object の一部を、重複排除と復号の前で落とす。
  subscriber.receiveAudioObject = (
    /** @type {import("../src/dataStream").MoqtObject} */ object,
    delivery,
  ) => {
    if (delivery === "datagram") {
      packets++;
      firstGroup ??= object.groupId;
      const index = Number(object.groupId - firstGroup);
      randomState = (randomState * 1664525 + 1013904223) >>> 0;
      const lost =
        (pattern === "random5" && randomState / 4294967296 < 0.05) ||
        (pattern === "burst3" && index % 50 >= 20 && index % 50 < 23);
      if (lost) {
        droppedPackets++;
        droppedGroups.add(object.groupId.toString());
        return;
      }
      deliveredGroups.add(object.groupId.toString());
    }
    receive(object, delivery);
  };
  const element = document.createElement("video");
  element.muted = true;
  element.autoplay = true;
  document.body.append(element);
  const videoCallbacks = [];
  let videoCallback = null;
  const frameCallback = (now, metadata) => {
    videoCallbacks.push({
      now,
      mediaTime: metadata.mediaTime,
      expectedDisplayTime: metadata.expectedDisplayTime,
    });
    videoCallback = element.requestVideoFrameCallback(frameCallback);
  };
  let tap = null;
  let captureErrors = [];
  const capture = [];
  const statsSeries = [];
  let sourceStarted = false;
  try {
    await context.resume();
    source.start();
    sourceStarted = true;
    await publisher.start(stream);
    await subscriber.start();
    element.srcObject = subscriber.mediaStream;
    await element.play();
    videoCallback = element.requestVideoFrameCallback(frameCallback);
    ({ tap, captureErrors } = await captureOutput(subscriber, capture));
    const startedMs = performance.now();
    for (let second = 0; second < seconds; second++) {
      await sleep(1000);
      statsSeries.push({
        second: second + 1,
        subscriber: subscriber.getStats(),
        playout: subscriber.playout.getStats(),
      });
    }
    const stats = subscriber.getStats();
    const playoutStats = subscriber.playout.getStats();
    const publisherStats = publisher.getStats();
    // 停止で接続を閉じた通知を、配信中のエラーと混ぜない。
    const activeErrors = [...errors];
    if (subscriber.state === "active") await subscriber.stop();
    await sleep(50);
    const { samples, stepMax, captureMissingMs, captureMaxGapMs, captureFrames } =
      summarizeCapture(capture);
    const playedAudio = audio.filter((row) => row.status === "played");
    const activeAudio = playedAudio.filter((row) => row.receivedMs >= startedMs + 1000);
    const activeVideo = video.filter((row) => row.presentedMs >= startedMs + 1000);
    // 映像は表示時刻で集計を開始する。その時点で鳴る音は集計開始前に届いていることが
    // あるため、照合には受信時刻で切る前の実音を使う。
    const { pairs, uncoveredVideoCount } = pairRelayPresentations(
      playedAudio,
      activeVideo,
      performance.timeOrigin,
    );
    const enoughOutput = hasAvCoverage({
      seconds,
      sampleRate: RATE,
      capturedSamples: samples.length,
      audioCount: activeAudio.length,
      videoCount: activeVideo.length,
      pairCount: pairs.filter((row) => Number.isFinite(row.skewMs)).length,
    });
    const age = (row, at) => performance.timeOrigin + at - row.timestamp / 1000;
    // close 中の通知も停止時の記録へ含めてから、配列の snapshot を返す。
    await Promise.allSettled([subscriber.close(), publisher.close()]);
    return {
      caseName,
      seconds,
      timeOriginMs: performance.timeOrigin,
      timingTrace: { arrivals: decodedArrivals },
      packets,
      droppedPackets,
      lostGroups: [...droppedGroups].filter((group) => !deliveredGroups.has(group)).length,
      audioAgeMs: distribution(activeAudio.map((row) => age(row, row.startMs))),
      videoAgeMs: distribution(activeVideo.map((row) => age(row, row.presentedMs))),
      estimatedAbsoluteSkewMs: distribution(pairs.map((row) => Math.abs(row.skewMs))),
      // 実音が欠落した区間の映像は同期の組にしない。組にできなかった数を残す。
      uncoveredVideoCount,
      captureMethod: "audio-worklet-native-context",
      capturedSeconds: samples.length / RATE,
      captureMissingMs,
      captureMaxGapMs,
      captureFrames,
      stepMax,
      inputStepMax,
      stats,
      playoutStats,
      publisherStats,
      statsSeries,
      audio,
      video,
      pairs,
      videoCallbacks,
      valid:
        activeErrors.length === 0 &&
        enoughOutput &&
        captureMissingMs === 0 &&
        stepMax > 0 &&
        captureErrors.length === 0,
      captureErrors: [...captureErrors],
      activeErrors,
      shutdownErrors: errors.slice(activeErrors.length),
      states,
      recordings: [{ name: caseName, sampleRate: RATE, samples: Array.from(samples) }],
    };
  } finally {
    clearInterval(paintTimer);
    if (videoCallback !== null) element.cancelVideoFrameCallback(videoCallback);
    if (tap !== null) {
      tap.port.close();
      tap.disconnect();
    }
    await Promise.allSettled([subscriber.close(), publisher.close()]);
    if (sourceStarted) source.stop();
    stream.getTracks().forEach((track) => track.stop());
    element.srcObject = null;
    element.remove();
    inputCanvas.remove();
    outputCanvas.remove();
    await context.close();
  }
}
