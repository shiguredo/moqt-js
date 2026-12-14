/** 実際の時間軸への観測、出力予約、実音の長さを記録する。元の処理と返り値は維持する。 */
export async function installTimingTrace({ moduleUrl, stallMs = 0 }) {
  const { PlayoutTimeline } = await import(moduleUrl);
  // 実音 1 つの長さは、時間軸の記録 (鳴り始める媒体時刻だけ) からは分からない。
  // 20 ms の音が 5 つ連続したのか 100 ms の音が 1 つなのかを区別できないため、
  // 復号した `AudioData` を受け取る再生の入口で測る。モジュールは時間軸と同じ場所から読む。
  const { MediaPlayout } = await import(new URL("./mediaPlayout.ts", moduleUrl).href);
  const trace = {
    timeOriginMs: performance.timeOrigin,
    startedMs: null,
    stoppedMs: null,
    arrivals: [],
    presentations: [],
    leads: [],
  };
  const originals = new Map();
  // 媒体時刻 (マイクロ秒) から、その実音の長さ (ミリ秒) への対応。
  const audioDurations = new Map();
  const observation = { stallTimer: undefined, audioCount: 0 };
  const prototype = PlayoutTimeline.prototype;
  const active = () => trace.startedMs !== null && trace.stoppedMs === null;
  for (const name of ["observe", "recordPresentation", "observeAudioOutputLead"]) {
    const original = prototype[name];
    originals.set(name, original);
    prototype[name] = function recordObservedTiming(...arguments_) {
      const result = Reflect.apply(original, this, arguments_);
      if (!active()) return result;
      const atMs = performance.now();
      if (name === "observe") {
        const [stream, wallClockMs, timestampMicros] = arguments_;
        trace.arrivals.push({ stream, atMs, timestampMs: timestampMicros / 1000, wallClockMs });
      } else if (name === "recordPresentation") {
        const [stream, timestampMicros, presentedMicros, targetMicros] = arguments_;
        trace.presentations.push({
          stream,
          atMs,
          timestampMs: timestampMicros / 1000,
          presentedMs: Number(presentedMicros) / 1000,
          delayMs: Number(presentedMicros - BigInt(Math.round(timestampMicros))) / 1000,
          targetDelayMs:
            targetMicros === undefined
              ? null
              : Number(targetMicros - BigInt(Math.round(timestampMicros))) / 1000,
          // 実音の長さを測れなかった記録は null にし、映像を覆っているとみなさない。
          durationMs: stream === "audio" ? (audioDurations.get(timestampMicros) ?? null) : null,
        });
        if (stream === "audio" && ++observation.audioCount === 5 && stallMs > 0) {
          // API を置き換えず、起動時のメインスレッド負荷を実際に発生させる。
          observation.stallTimer = setTimeout(() => {
            const startedMs = performance.now();
            while (performance.now() - startedMs < stallMs) {
              // 指定時間だけ処理を占有する。音声のレンダリングと QUIC の Worker は動き続ける。
            }
            trace.stall = { startedMs, endedMs: performance.now(), requestedMs: stallMs };
          }, 0);
        }
      } else trace.leads.push({ atMs, leadMs: arguments_[0] });
      return result;
    };
  }
  // 実音の長さは、時間伸縮の出力の長さではなく、媒体として占める長さで測る。
  const originalPushAudio = MediaPlayout.prototype.pushAudio;
  MediaPlayout.prototype.pushAudio = function pushAudio(data, mediaTimestampMicroseconds) {
    if (active()) {
      try {
        const durationMs = (data.numberOfFrames / data.sampleRate) * 1000;
        // 予約と描画の記録は復号層が復元した媒体時刻で行われるため、同じ値を鍵にする。
        const timestampMicros = mediaTimestampMicroseconds ?? data.timestamp;
        if (durationMs > 0) audioDurations.set(timestampMicros, durationMs);
      } catch {
        // 閉じた AudioData は寸法を読めない。長さ不明として記録しない。
      }
    }
    return originalPushAudio.call(this, data, mediaTimestampMicroseconds);
  };
  window.devtoolsTimingTrace = {
    start() {
      trace.startedMs = performance.now();
    },
    stop() {
      clearTimeout(observation.stallTimer);
      trace.stoppedMs = performance.now();
      for (const [name, original] of originals) prototype[name] = original;
      MediaPlayout.prototype.pushAudio = originalPushAudio;
      return trace;
    },
  };
}

/**
 * 記録した実音 1 つの長さ (ミリ秒) の最頻値を返す。
 *
 * 長さは `AudioData` のフレーム数とサンプルレートから測った実測値であり、
 * 記録の間隔から推測した値ではない。最も多く鳴った長さを、測定の前提として残す。
 *
 * @param audio - 実音の記録 (媒体時刻の昇順でなくてよい)
 * @returns 実音 1 つの長さ。長さを 1 つも測れていないときは null
 */
export function measuredAudioFrameMs(audio) {
  const counts = new Map();
  for (const { durationMs } of audio)
    if (Number.isFinite(durationMs) && durationMs > 0)
      counts.set(durationMs, (counts.get(durationMs) ?? 0) + 1);
  let frameMs = null;
  let most = 0;
  for (const [durationMs, count] of counts) {
    if (count > most || (count === most && frameMs !== null && durationMs < frameMs)) {
      frameMs = durationMs;
      most = count;
    }
  }
  return frameMs;
}

/**
 * 異なる周期の実出力を、直前の実音の有効区間から同じ媒体時刻へ換算して照合する。
 *
 * 実音は `timestampMs` から `durationMs` の間だけ鳴っている。映像の時刻がその区間の
 * 外にあるときは、直前の音と組にせず欠測として数える。20 ms の実音を 40 ms まで
 * 照合すると、音声が欠落した区間の映像まで「鳴っている音」と組にしてしまい、
 * 実音の無い時刻の同期を測ったことにしてしまう。
 *
 * @param audio - 実音の記録。`durationMs` はその音が占める媒体の長さで、測れていない
 *   記録は映像を覆っているとみなさない
 * @param video - 映像の記録
 * @returns 同じ媒体時刻の組と、実音の区間が無かった映像の数
 */
export function pairPresentationDelays(audio, video) {
  const orderedAudio = audio.toSorted((left, right) => left.timestampMs - right.timestampMs);
  let audioIndex = 0;
  const pairs = [];
  let uncoveredVideoCount = 0;
  for (const frame of video.toSorted((left, right) => left.timestampMs - right.timestampMs)) {
    while (orderedAudio[audioIndex + 1]?.timestampMs <= frame.timestampMs) audioIndex++;
    const sound = orderedAudio[audioIndex];
    const offsetMs = sound === undefined ? Number.NaN : frame.timestampMs - sound.timestampMs;
    // 実音が鳴っている区間の外の映像は、遅い音で代用せず欠測として残す。長さを測れて
    // いない実音も、映像を覆っているとはみなさない。
    if (
      sound === undefined ||
      !(Number.isFinite(sound.durationMs) && sound.durationMs > 0) ||
      offsetMs < 0 ||
      offsetMs >= sound.durationMs
    ) {
      uncoveredVideoCount++;
      continue;
    }
    pairs.push({
      atMs: frame.atMs,
      presentedMs: frame.presentedMs,
      timestampMs: frame.timestampMs,
      audioTimestampMs: sound.timestampMs,
      delayMs: frame.delayMs - sound.delayMs,
    });
  }
  return { pairs, uncoveredVideoCount };
}

/** 空の区間を 0 ms と表示せず、全標本と起動 3 秒、定常を分ける。 */
export function summarizeTimingTrace(trace) {
  const records = trace.presentations;
  const finite = records.every(
    (record) =>
      ["audio", "video"].includes(record.stream) &&
      [record.atMs, record.timestampMs, record.presentedMs, record.delayMs].every((value) =>
        Number.isFinite(value),
      ),
  );
  const stopWallMs =
    Number.isFinite(trace.timeOriginMs) && Number.isFinite(trace.stoppedMs)
      ? trace.timeOriginMs + trace.stoppedMs
      : null;
  // 予約を記録しただけで出力時刻がまだ来ていない音声は、停止時の分布から分ける。
  const completed = finite
    ? records.filter((record) => stopWallMs === null || record.presentedMs <= stopWallMs)
    : [];
  const firstMs = completed.length === 0 ? null : Math.min(...completed.map((r) => r.presentedMs));
  const distribution = (values) => {
    const sorted = values.toSorted((left, right) => left - right);
    const percentile = (point) => sorted[Math.max(0, Math.ceil(sorted.length * point) - 1)] ?? null;
    return {
      count: values.length,
      p50: percentile(0.5),
      p95: percentile(0.95),
      p99: percentile(0.99),
      max: sorted.at(-1) ?? null,
      over200: values.filter((value) => value > 200).length,
    };
  };
  const phases = (samples, value = (record) => record.delayMs) => ({
    whole: distribution(samples.map((record) => value(record))),
    startup: distribution(
      samples.filter((r) => r.presentedMs < firstMs + 3000).map((record) => value(record)),
    ),
    steady: distribution(
      samples.filter((r) => r.presentedMs >= firstMs + 3000).map((record) => value(record)),
    ),
  });
  const audio = completed.filter((r) => r.stream === "audio");
  const video = completed.filter((r) => r.stream === "video");
  // 実音の長さは、鳴った音ごとに測った値を使う。測れていない音は映像を覆っていると
  // みなさないため、その分は欠測として残る。
  const audioFrameMs = measuredAudioFrameMs(audio);
  const { pairs, uncoveredVideoCount } = pairPresentationDelays(audio, video);
  return {
    valid: finite && audio.length > 0 && video.length > 0 && pairs.length >= video.length * 0.9,
    phaseBoundaryMs: 3000,
    audioFrameMs,
    uncoveredVideoCount,
    firstObservationAfterSubscribeMs:
      records.length === 0 || !finite
        ? null
        : Math.min(...records.map((r) => r.atMs)) - trace.startedMs,
    firstOutputAfterSubscribeMs:
      firstMs === null || !Number.isFinite(trace.timeOriginMs)
        ? null
        : firstMs - trace.timeOriginMs - trace.startedMs,
    pendingAudioReservations:
      stopWallMs === null
        ? null
        : records.filter((r) => r.stream === "audio" && r.presentedMs > stopWallMs).length,
    audio: phases(audio),
    video: phases(video),
    skew: phases(pairs),
    absoluteSkew: phases(pairs, (record) => Math.abs(record.delayMs)),
    seconds: Array.from(
      {
        length:
          firstMs === null
            ? 0
            : Math.floor((Math.max(...completed.map((r) => r.presentedMs)) - firstMs) / 1000) + 1,
      },
      (_, second) => ({
        second,
        audio: distribution(
          audio
            .filter(
              (r) =>
                r.presentedMs >= firstMs + second * 1000 &&
                r.presentedMs < firstMs + (second + 1) * 1000,
            )
            .map((r) => r.delayMs),
        ),
        video: distribution(
          video
            .filter(
              (r) =>
                r.presentedMs >= firstMs + second * 1000 &&
                r.presentedMs < firstMs + (second + 1) * 1000,
            )
            .map((r) => r.delayMs),
        ),
      }),
    ),
  };
}
