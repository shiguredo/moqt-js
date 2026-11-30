/**
 * 実際の未着時に出力側で生成する、最大 100 ms の続き音。
 * NetEq Expand の有声 / 無声の分離を参考に、周期が確かな場合は既存の周期補間を使い、
 * それ以外は線形予測フィルターに非周期の励振を入れる。周期音の音量は周期全体を含む区間で、
 * 非周期音の音量は末尾の短い区間で求める。上流とビット一致する移植ではない。
 * 根拠: WebRTC 031cc215615895d7ae039d4098c2716d7acf2dc3 の Expand::AnalyzeSignal / Process。
 * 上流の処理は変更され得るため、係数だけの一致を互換性の根拠にしない。
 */
import { concealSamples, type AudioSamples } from "./audioTimeStretch";

export const AUDIO_EXPANSION_SECONDS = 0.1;
const AUDIO_EXPANSION_END_GAIN = 0.5;
/** 数 ms で終わる摩擦音の末尾を、周期やスペクトルの解析に使う 20〜30 ms と分ける。 */
const RECENT_SIGNAL_SECONDS = 0.005;
/** NetEq Expand の主に無声の場合の減衰を、粒度に依存しない連続した包絡として使う。 */
const UNVOICED_DECAY_REFERENCE_SECONDS = 0.00625;
const UNVOICED_DECAY_REFERENCE_GAIN = 0.9;
const PREDICTOR_ORDER = 12;
const HISTORY_SIZE = 16;
const HISTORY_MASK = HISTORY_SIZE - 1;
/** [-1, 1] の一様雑音の RMS は 1 / √3 であるため、√3 を掛けて励振の RMS を残差に合わせる。 */
const UNIFORM_NOISE_GAIN = Math.sqrt(3);

interface SignalLevel {
  readonly rms: number;
  readonly peak: number;
}

/** 一時配列を作らず、指定した区間の音量を集計する。 */
function signalLevel(samples: AudioSamples, start = 0, end = samples.length): SignalLevel {
  let energy = 0;
  let peak = 0;
  for (let index = start; index < end; index++) {
    const value = samples[index] ?? 0;
    energy += value * value;
    peak = Math.max(peak, Math.abs(value));
  }
  return { rms: Math.sqrt(energy / Math.max(1, end - start)), peak };
}

/** 長い履歴の自己相関から、安定性を制約した線形予測係数を求める。 */
function predictor(samples: AudioSamples): Float64Array {
  const correlations = new Float64Array(PREDICTOR_ORDER + 1);
  for (let lag = 0; lag <= PREDICTOR_ORDER; lag++) {
    let sum = 0;
    for (let index = lag; index < samples.length; index++)
      sum += (samples[index] ?? 0) * (samples[index - lag] ?? 0);
    correlations[lag] = sum;
  }
  let error = (correlations[0] ?? 0) * 1.0001;
  const coefficients = new Float64Array(PREDICTOR_ORDER);
  for (let order = 0; order < PREDICTOR_ORDER && error > 1e-20; order++) {
    let residual = correlations[order + 1] ?? 0;
    for (let index = 0; index < order; index++)
      residual -= (coefficients[index] ?? 0) * (correlations[order - index] ?? 0);
    const reflection = Math.max(-0.98, Math.min(0.98, residual / error));
    const previous = coefficients.slice();
    for (let index = 0; index < order; index++)
      coefficients[index] =
        (previous[index] ?? 0) - reflection * (previous[order - index - 1] ?? 0);
    coefficients[order] = reflection;
    error *= 1 - reflection * reflection;
  }
  return coefficients;
}

/** 励振の強さは、解析履歴全体の残差ではなく実音末尾の残差から推定する。 */
function recentInnovation(
  samples: AudioSamples,
  start: number,
  coefficients: Float64Array,
): number {
  let energy = 0;
  for (let index = start; index < samples.length; index++) {
    let residual = samples[index] ?? 0;
    for (let order = 0; order < PREDICTOR_ORDER; order++)
      residual -= (coefficients[order] ?? 0) * (samples[index - order - 1] ?? 0);
    energy += residual * residual;
  }
  return Math.sqrt(energy / (samples.length - start));
}

/**
 * 線形予測フィルターに非周期の励振を入れて、無声の続き音を合成する。
 *
 * 励振は線形合同法の一様雑音であり、RMS を残差の大きさ (`innovation`) に合わせる。
 * 各サンプルは励振に直前 `PREDICTOR_ORDER` 個の出力 (最初は実音の末尾 `tail`) の
 * 予測を足し、実音のピーク (`limit`) で打ち切る。予測の積和は係数の順に倍精度で足し、
 * 出力だけを Float32 へ丸める。音量の制約と減衰は呼び出し側で行う。
 *
 * @param coefficients - 線形予測係数 (`PREDICTOR_ORDER` 個)
 * @param tail - 直前の実音 (時系列順)。末尾 `PREDICTOR_ORDER` 個を予測の履歴にする
 * @param frames - 生成するサンプル数
 * @param options - 励振の種 (`state`)、残差の大きさ、ピークの上限、励振の極性
 */
export function generateUnvoiced(
  coefficients: Float64Array,
  tail: ArrayLike<number>,
  frames: number,
  options: { state: number; innovation: number; limit: number; polarity: number },
): Float32Array<ArrayBuffer> {
  if (coefficients.length !== PREDICTOR_ORDER)
    throw new Error(
      `Expected ${PREDICTOR_ORDER} predictor coefficients, got ${coefficients.length}`,
    );
  if (!Number.isInteger(frames) || frames < 0)
    throw new Error(`Expected a non-negative integer frame count, got ${frames}`);
  // 直前の出力をリングで持ち、各サンプルで履歴をコピーしない。最初は実音の末尾で埋める
  const history = new Float64Array(HISTORY_SIZE);
  for (let index = 0; index < PREDICTOR_ORDER; index++)
    history[(-1 - index) & HISTORY_MASK] = tail[tail.length - 1 - index] ?? 0;
  let head = 0;
  let state = options.state >>> 0;
  const { innovation, limit, polarity } = options;
  const samples = new Float32Array(frames);
  for (let index = 0; index < frames; index++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    let value = ((state / 4294967295) * 2 - 1) * UNIFORM_NOISE_GAIN * innovation * polarity;
    for (let order = 0; order < PREDICTOR_ORDER; order++)
      value += (coefficients[order] ?? 0) * (history[(head - 1 - order) & HISTORY_MASK] ?? 0);
    if (value > limit) value = limit;
    if (value < -limit) value = -limit;
    history[head] = value;
    head = (head + 1) & HISTORY_MASK;
    samples[index] = value;
  }
  return samples;
}

/** 無声成分を周期的に繰り返さず、過去のスペクトルを使って合成する。 */
function unvoiced(
  reference: AudioSamples,
  current: AudioSamples,
  frames: number,
  recentFrames: number,
  activity: SignalLevel,
  defaultDecay: number,
): AudioSamples {
  const { rms, peak } = activity;
  if (rms < 1e-8) return new Float32Array(frames);
  const recentStart = current.length - recentFrames;
  const coefficients = predictor(reference);
  const innovation = recentInnovation(current, recentStart, coefficients);
  const earlierRms = signalLevel(current, Math.max(0, recentStart - recentFrames), recentStart).rms;
  // 実音が減衰中ならその傾きを引き継ぐ。定常音でも予測を続けるほど音量を下げ、増幅はしない。
  const decay = Math.min(
    defaultDecay,
    earlierRms > rms ? (rms / earlierRms) ** (1 / recentFrames) : 1,
  );
  // 同一チャンネルは同じ励振、逆相チャンネルは逆の励振にして定位を変えない。
  const polarity = (reference.find((value) => Math.abs(value) > 1e-8) ?? 1) < 0 ? -1 : 1;
  let state = 2166136261;
  for (const value of reference)
    state = Math.imul(state ^ Math.round(Math.abs(value) * 1e7), 16777619) >>> 0;
  const result = generateUnvoiced(coefficients, current, frames, {
    state,
    innovation,
    limit: peak,
    polarity,
  });
  const { rms: generatedRms } = signalLevel(result);
  // フィルターの過渡で直前の実音より音量を増やさない。
  let gain = generatedRms > rms ? rms / generatedRms : 1;
  for (let index = 0; index < frames; index++) {
    result[index] = (result[index] ?? 0) * gain;
    gain *= decay;
  }
  return result;
}

/** 周期の谷を発声の終わりと誤認しないよう、実音の周期全体を含む区間で音量を制限する。 */
function constrainPeriodicLevel(
  expansion: AudioSamples[],
  channels: readonly AudioSamples[],
  recentLevels: readonly SignalLevel[],
): AudioSamples[] {
  return expansion.map((samples, index) => {
    const channel = channels[index];
    // 短い実音の窓は、周期音の振幅ではなく、出力を完全に無音にする判定だけに使う。
    if (channel === undefined || recentLevels[index]?.peak === 0)
      return new Float32Array(samples.length);
    const current = signalLevel(channel);
    const { rms: expandedRms, peak: expandedPeak } = signalLevel(samples);
    const scale = Math.min(
      1,
      expandedRms > 0 ? current.rms / expandedRms : 1,
      expandedPeak > 0 ? current.peak / expandedPeak : 1,
    );
    if (scale >= 1) return samples;
    const result = new Float32Array(samples.length);
    for (let index = 0; index < samples.length; index++)
      result[index] = (samples[index] ?? 0) * scale;
    return result;
  });
}

export function expandAudio(
  channels: readonly AudioSamples[],
  sampleRate: number,
  history: readonly AudioSamples[] = channels,
): AudioSamples[] {
  if (channels.length === 0 || (channels[0]?.length ?? 0) === 0) return [];
  if (
    !Number.isInteger(sampleRate) ||
    sampleRate <= 0 ||
    channels.some(
      (channel) =>
        channel.length !== channels[0]?.length || !channel.every((value) => Number.isFinite(value)),
    )
  )
    throw new Error(
      `Expected finite matching audio channels and a positive sample rate: sampleRate=${sampleRate}, channels=${channels.length}`,
    );
  // 実音の再生は補間の対応範囲で制限しない。範囲外は従来どおり素の PCM を鳴らす。
  if (sampleRate < 8000 || sampleRate > 96000) return [];
  if ((channels[0]?.length ?? 0) < sampleRate * 0.01) return [];
  const frames = Math.round(sampleRate * AUDIO_EXPANSION_SECONDS);
  const recentFrames = Math.round(sampleRate * RECENT_SIGNAL_SECONDS);
  const levels = channels.map((channel) => signalLevel(channel, channel.length - recentFrames));
  // 無音の続きは無音として扱い、補間の長さや描画上の媒体位置の扱いは変えない。
  if (levels.every(({ peak }) => peak === 0)) return channels.map(() => new Float32Array(frames));
  // 周期が確かな音は、その周期を使って繋ぎ、長い欠落の間は振幅を下げる。
  let periodic = concealSamples(
    channels,
    sampleRate,
    AUDIO_EXPANSION_SECONDS,
    AUDIO_EXPANSION_END_GAIN,
  );
  const reference =
    history.length === channels.length && (history[0]?.length ?? 0) > (channels[0]?.length ?? 0)
      ? history
      : channels;
  if (periodic.generatedSamples === 0 && reference !== channels)
    periodic = concealSamples(
      reference,
      sampleRate,
      AUDIO_EXPANSION_SECONDS,
      AUDIO_EXPANSION_END_GAIN,
    );
  if (periodic.generatedSamples > 0)
    return constrainPeriodicLevel(periodic.channels, channels, levels);
  const defaultDecay =
    UNVOICED_DECAY_REFERENCE_GAIN ** (1 / (sampleRate * UNVOICED_DECAY_REFERENCE_SECONDS));
  return channels.map((channel, index) => {
    const activity = levels[index];
    return activity === undefined
      ? new Float32Array(frames)
      : unvoiced(
          reference[index] ?? channel,
          channel,
          frames,
          recentFrames,
          activity,
          defaultDecay,
        );
  });
}
