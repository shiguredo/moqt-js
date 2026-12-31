/**
 * 欠落補間と、時間伸縮と共有するピッチ周期の解析。4 kHz へ間引いた自己相関から周期を
 * 探し、前後 1 格子の相関を放物線で補間する。AudioWorklet へ時間伸縮のメインスレッド
 * 専用コードを持ち込まないため、共通部品もここに置く。単位はサンプル数。
 */

/** 相関を測る長さ (4 kHz のサンプル数)。NetEq の `TimeStretch::kCorrelationLen` と同じ 12.5 ms */
export const TIME_STRETCH_CORRELATION_LEN = 50;
/** ピッチ周期の下限 (4 kHz のサンプル数)。NetEq の `kMinLag` と同じ 2.5 ms */
export const TIME_STRETCH_MIN_LAG = 10;
/** ピッチ周期の上限 (4 kHz のサンプル数)。NetEq の `kMaxLag` と同じ 15 ms */
export const TIME_STRETCH_MAX_LAG = 60;
/** 操作を行う相関の下限。NetEq の `kCorrelationThreshold` (Q14 の 14746 = 0.9) と同じ */
export const TIME_STRETCH_CORRELATION_THRESHOLD = 0.9;
/** 無音とみなす振幅 (dBFS)。NetEq は有効な音声でないとき相関が無くても操作する */
export const TIME_STRETCH_SILENCE_DBFS = -60;

/** 4 kHz へ間引くときのフィルタ。NetEq の `DspHelper::DownsampleTo4kHz` と同じ係数 */
interface DownsampleFilter {
  readonly coefficients: readonly number[];
  readonly factor: number;
  readonly delay: number;
}

/** NetEq の `kDownsample*Tbl` と同じ係数。`delay` は間引きの遅れを補正する */
const DOWNSAMPLE_FILTERS: ReadonlyMap<number, DownsampleFilter> = new Map([
  [8_000, { coefficients: [1229, 1638, 1229], factor: 2, delay: 2 }],
  [16_000, { coefficients: [614, 819, 1229, 819, 614], factor: 4, delay: 3 }],
  [32_000, { coefficients: [584, 512, 625, 667, 625, 512, 584], factor: 8, delay: 4 }],
  [48_000, { coefficients: [1019, 390, 427, 440, 427, 390, 1019], factor: 12, delay: 4 }],
]);

/** 時間圧縮と補間を使えるサンプルレートか (8 / 16 / 24 / 32 / 44.1 / 48 kHz) */
export function isTimeStretchAvailable(sampleRate: number): boolean {
  return (
    sampleRate > 0 &&
    (sampleRate === 24_000 ||
      sampleRate === 44_100 ||
      DOWNSAMPLE_FILTERS.has(Math.round(sampleRate / 4_000) * 4_000))
  );
}

/** 音声のサンプル列 (1 チャンネル分)。`AudioBuffer.copyToChannel` の型に合わせる */
export type AudioSamples = Float32Array<ArrayBuffer>;

/** 4 kHz の 1 サンプルあたりの入力サンプル数。44.1 kHz は 11.025 と端数を保つ */
export function samplesPer4kHzFactor(sampleRate: number): number {
  return sampleRate === 44_100 ? sampleRate / 4_000 : Math.round(sampleRate / 4_000);
}

/** 4 kHz へ間引く (NetEq の `DspHelper::DownsampleTo4kHz` と同じ係数と遅延補正) */
export function downsampleTo4kHz(signal: AudioSamples, samplesPer4kHzSample: number): AudioSamples {
  if (samplesPer4kHzSample === 24_000 / 4_000 || samplesPer4kHzSample === 44_100 / 4_000) {
    // 係数表にない入力は解析用だけ 48 kHz の格子へ移す
    const sampleRate = samplesPer4kHzSample * 4_000;
    const resampled = Float32Array.from(
      { length: Math.floor((signal.length * 48_000) / sampleRate) },
      (_, index) => sampleAt(signal, (index * sampleRate) / 48_000),
    );
    return downsampleTo4kHz(resampled, 12);
  }
  const filter = DOWNSAMPLE_FILTERS.get(samplesPer4kHzSample * 4_000);
  if (filter === undefined) {
    return new Float32Array(0);
  }
  const length = filter.coefficients.length;
  const coefficientSum = filter.coefficients.reduce((sum, value) => sum + value, 0);
  // NetEq と同じく、フィルタ長 - 1 + 遅延の分だけ後ろから始める
  const start = length - 1 + filter.delay;
  const count = Math.max(0, Math.floor((signal.length - start) / filter.factor));
  const output = new Float32Array(count);
  for (let index = 0; index < count; index++) {
    let sum = 0;
    for (let tap = 0; tap < length; tap++) {
      const position = start + index * filter.factor - tap;
      sum += (filter.coefficients[tap] ?? 0) * (signal[position] ?? 0);
    }
    output[index] = sum / coefficientSum;
  }
  return output;
}

/** 信号が無音に近いか (NetEq の「有効な音声でない」判定の代わり) */
export function isSilent(channels: readonly AudioSamples[]): boolean {
  let peak = 0;
  for (const channel of channels) {
    for (const sample of channel) {
      peak = Math.max(peak, Math.abs(sample));
    }
  }
  return 20 * Math.log10(Math.max(peak, 1e-10)) < TIME_STRETCH_SILENCE_DBFS;
}

/** 端数の位置を線形補間で読む。末尾をまたぐときは最後のサンプルを返す */
export function sampleAt(signal: AudioSamples, position: number): number {
  const lower = Math.floor(position);
  const fraction = position - lower;
  const before = signal[lower] ?? 0;
  const after = signal[lower + 1] ?? before;
  return before + (after - before) * fraction;
}

/** 2 区間の内積と前後のエネルギー */
interface CorrelationSums {
  readonly dot: number;
  readonly beforeEnergy: number;
  readonly afterEnergy: number;
}

/** `end` を末尾とする長さ `window` の区間と、そこから `lag` だけ前の区間の内積とエネルギー */
export function correlationSums(
  signal: AudioSamples,
  end: number,
  window: number,
  lag: number,
): CorrelationSums {
  let dot = 0;
  let beforeEnergy = 0;
  let afterEnergy = 0;
  for (let index = 0; index < window; index++) {
    const before = signal[end - lag - window + index] ?? 0;
    const after = signal[end - window + index] ?? 0;
    dot += before * after;
    beforeEnergy += before * before;
    afterEnergy += after * after;
  }
  return { dot, beforeEnergy, afterEnergy };
}

/** 2 区間の正規化した相関 (-1 から 1)。窓長は候補ラグに比例させず呼び出し側が決める */
export function normalizedCorrelation(
  signal: AudioSamples,
  end: number,
  window: number,
  lag: number,
): number {
  const sums = correlationSums(signal, end, window, lag);
  const denominator = Math.sqrt(sums.beforeEnergy * sums.afterEnergy);
  return denominator === 0 ? 0 : sums.dot / denominator;
}

/** 4 kHz の粗い探索の結果 */
export interface CoarseLag {
  readonly lag: number;
  readonly correlation: number;
}

/** ラグごとの相関を評価し、最も強いラグと相関を返す (`TIME_STRETCH_MIN_LAG` から `maxLag`) */
export function findBestLag(maxLag: number, correlationAt: (lag: number) => number): CoarseLag {
  let bestLag = TIME_STRETCH_MIN_LAG;
  let bestCorrelation = -Infinity;
  for (let lag = TIME_STRETCH_MIN_LAG; lag <= maxLag; lag++) {
    const correlation = correlationAt(lag);
    if (correlation > bestCorrelation) {
      bestCorrelation = correlation;
      bestLag = lag;
    }
  }
  return { lag: bestLag, correlation: bestCorrelation };
}

/** ピーク前後の相関から放物線の頂点の端数位置を求める。完全相関・非上に凸・隣接点無しは 0 */
export function parabolicPeakOffset(
  before: number,
  peak: number,
  after: number,
  exactPeriod: boolean,
): number {
  if (exactPeriod) return 0;
  const curvature = before - 2 * peak + after;
  if (!(curvature < 0)) return 0;
  const offset = (0.5 * (before - after)) / curvature;
  return Math.max(-0.5, Math.min(0.5, offset));
}

/** 継ぎ目の段差を許す、末尾の周期の自然な段差に対する倍率 */
export const TIME_STRETCH_MAX_SEAM_STEP_RATIO = 2;
/** 補間の相関窓の長さ (4 kHz のサンプル数)。固定長で、窓長 + 最大ラグ <= フレーム長を満たす */
export const TIME_STRETCH_TAIL_CORRELATION_LEN = 39;
/** 生成音の末尾を無音へ落とす長さ (ミリ秒)。周期の相関が低い音の段差を消す */
export const TIME_STRETCH_CONCEAL_FADE_MS = 2;
/** 生成した音の末尾を無音へ落とし始める相関。これ未満は周期の推定が確かでない */
export const TIME_STRETCH_CONCEAL_FADE_CORRELATION = 0.95;

/** 末尾で繰り返しているピッチ周期の探索の結果 */
interface TailPeriod {
  readonly samples: number;
  readonly correlation: number;
  readonly windowSamples: number;
}

/** 補間した音 (直前の音の末尾を伸ばした分だけ) */
export interface ConcealResult {
  readonly channels: AudioSamples[];
  readonly generatedSamples: number;
}

/**
 * 直前の音の末尾を、ピッチ周期を繰り返して伸ばす (欠落した区間の補間)。
 * 相関が足りない音と継ぎ目の段差が大きい音では補間しない (無音は補間する)。
 * 生成音の末尾は `endGain` まで下げ、周期の推定が確かでないときはさらに 2 ms で 0 へ落とす。
 * @param channels - 直前の音のチャンネルごとのサンプル (すべて同じ長さ)
 * @param sampleRate - サンプルレート (Hz)
 * @param seconds - 伸ばす長さ (秒)
 * @param endGain - 生成した音の末尾の振幅 (1 で減衰なし。省略時は 1)
 * @returns 生成した音と、生成した長さ。補間できないときは長さ 0
 */
export function concealSamples(
  channels: readonly AudioSamples[],
  sampleRate: number,
  seconds: number,
  endGain = 1,
): ConcealResult {
  const reference = channels[0];
  const length = reference?.length ?? 0;
  const target = Math.max(0, Math.round(seconds * sampleRate));
  if (reference === undefined || length === 0 || !Number.isFinite(target) || target <= 0) {
    return { channels: [], generatedSamples: 0 };
  }
  const tail = findTailPeriod(reference, samplesPer4kHzFactor(sampleRate));
  if (tail === null || tail.samples <= 0 || tail.samples > length) {
    return { channels: [], generatedSamples: 0 };
  }
  if (tail.correlation < TIME_STRETCH_CORRELATION_THRESHOLD && !isSilent(channels)) {
    return { channels: [], generatedSamples: 0 };
  }
  // 他のチャンネルの末尾の相関も確かめ、別の周期音を内部に作らない。
  const commonLag = Math.round(tail.samples);
  for (const channel of channels.slice(1)) {
    if (isSilent([channel])) continue;
    const window = Math.min(tail.windowSamples, channel.length - commonLag);
    if (
      normalizedCorrelation(channel, channel.length, window, commonLag) <
      TIME_STRETCH_CORRELATION_THRESHOLD
    ) {
      return { channels: [], generatedSamples: 0 };
    }
  }
  if (!isSeamSmooth(channels, tail.samples)) {
    return { channels: [], generatedSamples: 0 };
  }
  const clampedEndGain = Math.min(1, Math.max(0, endGain));
  const fade =
    tail.correlation < TIME_STRETCH_CONCEAL_FADE_CORRELATION
      ? Math.min(
          target,
          Math.max(1, Math.round((TIME_STRETCH_CONCEAL_FADE_MS / 1_000) * sampleRate)),
        )
      : 0;
  const output: AudioSamples[] = [];
  for (const channel of channels) {
    // 末尾のピッチ周期 1 つ分を、端数周期の位相を保ったまま必要な長さまで繰り返す
    const start = length - tail.samples;
    const generated = new Float32Array(target);
    for (let index = 0; index < target; index++) {
      const phase = index - Math.floor(index / tail.samples) * tail.samples;
      generated[index] = readRepeated(channel, start, phase);
    }
    if (clampedEndGain < 1) {
      for (let index = 0; index < target; index++) {
        const gain = 1 - (1 - clampedEndGain) * ((index + 1) / target);
        generated[index] = (generated[index] ?? 0) * gain;
      }
    }
    if (fade > 0) {
      // 末尾を 0 へ落とす (最後のサンプルが 0 になる)
      for (let index = 0; index < fade; index++) {
        const gain = 1 - (index + 1) / fade;
        const position = target - fade + index;
        generated[position] = (generated[position] ?? 0) * gain;
      }
    }
    output.push(generated);
  }
  return { channels: output, generatedSamples: target };
}

/** 末尾の周期 1 つ分を繰り返して読む。端数は線形補間し、末尾をまたぐと周期の先頭を読む */
function readRepeated(signal: AudioSamples, start: number, phase: number): number {
  const position = start + phase;
  const lower = Math.floor(position);
  const fraction = position - lower;
  const before = signal[lower] ?? 0;
  const after = lower + 1 < signal.length ? (signal[lower + 1] ?? before) : sampleAt(signal, start);
  return before + (after - before) * fraction;
}

/** 末尾のピッチ周期を、4 kHz の粗い探索と元のレートの正規化相関・放物線補間で求める */
function findTailPeriod(reference: AudioSamples, samplesPer4kHzSample: number): TailPeriod | null {
  const downsampled = downsampleTo4kHz(reference, samplesPer4kHzSample);
  const end = downsampled.length;
  const window = Math.min(TIME_STRETCH_TAIL_CORRELATION_LEN, end - TIME_STRETCH_MIN_LAG);
  if (window <= 0) return null;
  const maxLag = Math.min(TIME_STRETCH_MAX_LAG, end - window);
  if (maxLag < TIME_STRETCH_MIN_LAG) return null;
  const coarse = findBestLag(maxLag, (lag) => normalizedCorrelation(downsampled, end, window, lag));
  const length = reference.length;
  const fullWindow = Math.floor(
    Math.min(window * samplesPer4kHzSample, length - TIME_STRETCH_MIN_LAG * samplesPer4kHzSample),
  );
  const center = coarse.lag * samplesPer4kHzSample;
  // 下限を ceil すると 44.1 kHz / 399 Hz の真の周期 110.526 サンプルが探索の外になる。
  // 外側へ丸め、放物線補間に必要な隣接 1 サンプルも実際に評価する。
  const firstLag = Math.max(
    1,
    Math.floor(
      Math.max(TIME_STRETCH_MIN_LAG * samplesPer4kHzSample, center - samplesPer4kHzSample),
    ) - 1,
  );
  const lastLag = Math.min(length - fullWindow, Math.ceil(center + samplesPer4kHzSample) + 1);
  if (fullWindow <= 0 || lastLag < firstLag) {
    return { samples: center, correlation: coarse.correlation, windowSamples: fullWindow };
  }
  const correlations: number[] = [];
  let bestLag = firstLag;
  let bestCorrelation = -Infinity;
  for (let lag = firstLag; lag <= lastLag; lag++) {
    const correlation = normalizedCorrelation(reference, length, fullWindow, lag);
    correlations.push(correlation);
    if (correlation > bestCorrelation) {
      bestCorrelation = correlation;
      bestLag = lag;
    }
  }
  const peak = bestLag - firstLag;
  const hasBothNeighbors = peak > 0 && peak + 1 < correlations.length;
  const before = hasBothNeighbors ? (correlations[peak - 1] ?? bestCorrelation) : bestCorrelation;
  const after = hasBothNeighbors ? (correlations[peak + 1] ?? bestCorrelation) : bestCorrelation;
  const exactPeriod = bestCorrelation >= 1 - 1e-12;
  const samples = bestLag + parabolicPeakOffset(before, bestCorrelation, after, exactPeriod);
  return { samples, correlation: bestCorrelation, windowSamples: fullWindow };
}

/** 繰り返しの継ぎ目の段差が、末尾の周期の自然な段差と比べて大きすぎないかを全チャンネルで確かめる */
function isSeamSmooth(channels: readonly AudioSamples[], period: number): boolean {
  for (const channel of channels) {
    if (!isChannelSeamSmooth(channel, period)) {
      return false;
    }
  }
  return true;
}

/** 1 つのチャンネルの継ぎ目の段差を確かめる */
function isChannelSeamSmooth(channel: AudioSamples, period: number): boolean {
  const length = channel.length;
  let naturalStep = 0;
  for (let index = Math.max(1, Math.ceil(length - period)); index < length; index++) {
    naturalStep = Math.max(
      naturalStep,
      Math.abs((channel[index] ?? 0) - (channel[index - 1] ?? 0)),
    );
  }
  const seamStep = Math.abs(sampleAt(channel, length - period) - (channel[length - 1] ?? 0));
  return seamStep <= naturalStep * TIME_STRETCH_MAX_SEAM_STEP_RATIO;
}
