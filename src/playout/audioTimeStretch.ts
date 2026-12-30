/**
 * 復号した音声を、波形の周期性を使って時間圧縮・補間する
 *
 * NetEq (`time_stretch.cc` と `accelerate.cc`) を参考に、遅れて届いた音を捨てずに済むよう
 * 周期 1 つ分を削る (時間圧縮) または足す (時間伸長) ために使う。第 1 チャンネルを
 * 4 kHz へ間引いた自己相関で周期を探し、放物線補間で端数まで求める。切れ目の相関が
 * `TIME_STRETCH_CORRELATION_THRESHOLD` (0.9) 以上のときだけ操作する。
 * 欠落した区間の補間と共通の周期解析は `audioConcealment.ts` にある。
 */
import {
  type AudioSamples,
  type CoarseLag,
  TIME_STRETCH_CORRELATION_LEN,
  TIME_STRETCH_CORRELATION_THRESHOLD,
  TIME_STRETCH_MAX_LAG,
  TIME_STRETCH_MIN_LAG,
  TIME_STRETCH_SILENCE_DBFS,
  correlationSums,
  downsampleTo4kHz,
  findBestLag,
  isSilent,
  isTimeStretchAvailable,
  normalizedCorrelation,
  parabolicPeakOffset,
  sampleAt,
  samplesPer4kHzFactor,
} from "./audioConcealment";

// 外部の呼び出し側が参照する型と判定関数だけを従来のモジュールからも使えるようにする。
export { isTimeStretchAvailable, type AudioSamples } from "./audioConcealment";

/** 時間伸縮の結果 */
export interface TimeStretchResult {
  /** 時間伸縮した音声 (チャンネルごと)。操作しなかったときは元の配列 */
  readonly channels: AudioSamples[];
  /** 長さの変化 (サンプル数)。正が時間伸長、負が時間圧縮、0 が操作なし */
  readonly lengthChangeSamples: number;
}

/** ピッチ周期の探索結果。samples は元のレートのサンプル数、correlation は切れ目の一致度 */
interface PitchPeriod {
  readonly samples: number;
  readonly correlation: number;
}

/** 4 kHz の信号の、ラグ `lag` だけずらした 2 区間の生の内積。窓長は固定する */
function lagCorrelation(downsampled: AudioSamples, lag: number): number {
  return correlationSums(
    downsampled,
    lag + TIME_STRETCH_CORRELATION_LEN,
    TIME_STRETCH_CORRELATION_LEN,
    lag,
  ).dot;
}

/** 4 kHz の粗いラグを放物線補間で端数まで求める。前後 1 格子を評価できない・上に凸でない・
 * 完全相関のときは整数ラグのままにする */
function refineLag(downsampled: AudioSamples, coarse: CoarseLag): number {
  const lag = coarse.lag;
  // 後ろ側が窓ごと信号に収まるか。前側は lag >= TIME_STRETCH_MIN_LAG なので評価できる
  if (lag + 1 + TIME_STRETCH_CORRELATION_LEN > downsampled.length) {
    return lag;
  }
  // 生の相関を窓のエネルギーで正規化し、完全相関なら整数ラグを保つ
  const peakSums = correlationSums(
    downsampled,
    lag + TIME_STRETCH_CORRELATION_LEN,
    TIME_STRETCH_CORRELATION_LEN,
    lag,
  );
  const denominator = Math.sqrt(peakSums.beforeEnergy * peakSums.afterEnergy);
  const exactPeriod = denominator > 0 && coarse.correlation >= denominator * (1 - 1e-12);
  if (exactPeriod) {
    return lag;
  }
  const before = lagCorrelation(downsampled, lag - 1);
  const after = lagCorrelation(downsampled, lag + 1);
  return lag + parabolicPeakOffset(before, coarse.correlation, after, false);
}

/** ピッチ周期と切れ目の一致度を求める。4 kHz の探索のあと、元のレートで ±1 格子を
 * 正規化相関で比べて整数サンプルの削る長さを決める */
function analyze(
  reference: AudioSamples,
  sampleRate: number,
  spliceSamples: number,
): PitchPeriod | null {
  const samplesPer4kHzSample = samplesPer4kHzFactor(sampleRate);
  if (samplesPer4kHzSample <= 0) {
    return null;
  }
  const downsampled = downsampleTo4kHz(reference, samplesPer4kHzSample);
  if (downsampled.length < TIME_STRETCH_CORRELATION_LEN + TIME_STRETCH_MIN_LAG + 1) {
    return null;
  }
  const maxLag = Math.min(TIME_STRETCH_MAX_LAG, downsampled.length - TIME_STRETCH_CORRELATION_LEN);
  if (maxLag < TIME_STRETCH_MIN_LAG) {
    return null;
  }
  const coarse = findBestLag(maxLag, (lag) => lagCorrelation(downsampled, lag));
  // 44.1 kHz はラグに 11.025 を掛けると元のレートのサブ格子の周期になる
  const lag = refineLag(downsampled, coarse);
  let samples = Math.round(lag * samplesPer4kHzSample);
  // 4 kHz の格子をそのまま切断位置にせず、元のレートで ±1 格子を比べて最大化する
  if (!isSilent([reference])) {
    const first = Math.max(
      Math.round(TIME_STRETCH_MIN_LAG * samplesPer4kHzSample),
      Math.floor(samples - samplesPer4kHzSample),
    );
    const last = Math.min(spliceSamples, Math.ceil(samples + samplesPer4kHzSample));
    const window = reference.length - last;
    let bestCorrelation = -Infinity;
    for (let candidate = first; candidate <= last; candidate++) {
      const correlation = normalizedCorrelation(reference, reference.length, window, candidate);
      if (correlation > bestCorrelation) {
        bestCorrelation = correlation;
        samples = candidate;
      }
    }
  }
  if (samples <= 0 || samples > spliceSamples || spliceSamples + samples > reference.length) {
    return null;
  }
  const correlation = normalizedCorrelation(reference, spliceSamples + samples, samples, samples);
  return { samples, correlation };
}

/** 切れ目の前後をクロスフェードする (NetEq の `AudioVector::CrossFade` と同じ重み)。
 * 1 サンプルずつ `1 / (fade + 1)` ずつ動かし、`target` の先頭 `fade` サンプルを書く */
function crossFade(
  target: AudioSamples,
  targetOffset: number,
  source: AudioSamples,
  sourceOffset: number,
  fade: number,
): void {
  const step = 1 / (fade + 1);
  for (let index = 0; index < fade; index++) {
    const weight = (index + 1) * step;
    const mixed =
      (1 - weight) * (target[targetOffset + index] ?? 0) +
      weight * (source[sourceOffset + index] ?? 0);
    target[targetOffset + index] = mixed;
  }
}

/** 伸縮の対象になるピッチ周期を求める (操作しないときは null) */
function pitchPeriodOf(
  channels: readonly AudioSamples[],
  sampleRate: number,
  spliceSamples: number,
): PitchPeriod | null {
  const reference = channels[0];
  if (reference === undefined) {
    return null;
  }
  const pitch = analyze(reference, sampleRate, spliceSamples);
  if (pitch === null) {
    return null;
  }
  // 相関が足りない場所で切ると耳につくため操作しない (無音は除く)
  if (pitch.correlation < TIME_STRETCH_CORRELATION_THRESHOLD && !isSilent(channels)) {
    return null;
  }
  // 短い 1 周期だけで低い声の倍音を誤認しないよう、全チャンネルの全体でも一致を確かめる
  for (const channel of channels) {
    if (isSilent([channel])) continue;
    const correlation = normalizedCorrelation(
      channel,
      channel.length,
      channel.length - pitch.samples,
      pitch.samples,
    );
    if (correlation < TIME_STRETCH_CORRELATION_THRESHOLD) return null;
  }
  return pitch;
}

/** クロスフェードする 2 区間の一致度と、混ぜることで失われるエネルギー */
function compressionSpliceScore(channel: AudioSamples, start: number, period: number) {
  let loss = 0;
  let dot = 0;
  let beforeEnergy = 0;
  let afterEnergy = 0;
  let peak = 0;
  for (let index = 0; index < period; index++) {
    const before = channel[start + index] ?? 0;
    const after = channel[start + period + index] ?? 0;
    const weight = (index + 1) / (period + 1);
    const difference = before - after;
    // 線形混合で失うエネルギー。絶対量を比べ、声の強まりを潰す位置より一致した弱い音を優先する
    loss += weight * (1 - weight) * difference * difference;
    dot += before * after;
    beforeEnergy += before * before;
    afterEnergy += after * after;
    peak = Math.max(peak, Math.abs(before), Math.abs(after));
  }
  const denominator = Math.sqrt(beforeEnergy * afterEnergy);
  return {
    loss,
    correlated: denominator > 0 && dot >= TIME_STRETCH_CORRELATION_THRESHOLD * denominator,
    silent: 20 * Math.log10(Math.max(peak, 1e-10)) < TIME_STRETCH_SILENCE_DBFS,
  };
}

/** 削る時間を保ち、中央より波形を打ち消さない切断位置を選ぶ。追加の入力は待たない。 */
function compressionSplice(channels: readonly AudioSamples[], period: number, center: number) {
  const length = channels[0]?.length ?? 0;
  // 先頭と末尾は隣接フレームへ繋がるため、移動先でも原音を 1 サンプル以上残す
  const first = 1;
  const last = length - 2 * period - 1;
  const originalStart = center - period;
  if (first > originalStart || last < originalStart) return center;
  const baseline = channels.map((channel) =>
    compressionSpliceScore(channel, originalStart, period),
  );
  let bestLoss = baseline.reduce((sum, score) => sum + score.loss, 0);
  let bestStart = originalStart;
  // 中央と左右 4 点ずつに制限する。同点や丸め誤差程度の差では中央を保つ
  for (let step = 1; step <= 4; step++) {
    for (const start of [
      Math.round(originalStart - ((originalStart - first) * step) / 4),
      Math.round(originalStart + ((last - originalStart) * step) / 4),
    ]) {
      if (start === originalStart) continue;
      let loss = 0;
      let eligible = true;
      for (const [index, channel] of channels.entries()) {
        const score = compressionSpliceScore(channel, start, period);
        // 大きいチャンネルの改善で静かなチャンネルの劣化を隠さず、逆相なら混ぜない
        if (score.loss > (baseline[index]?.loss ?? 0) || (!score.silent && !score.correlated)) {
          eligible = false;
          break;
        }
        loss += score.loss;
      }
      if (eligible && bestLoss - loss > Math.max(1e-18, bestLoss * 1e-6)) {
        bestLoss = loss;
        bestStart = start;
      }
    }
  }
  return bestStart + period;
}

/**
 * 音声を時間圧縮する (ピッチ周期 1 つ分を削る)。上限より長い周期しか無いときは操作しない。
 *
 * @param channels - チャンネルごとの音声 (すべて同じ長さ)
 * @param sampleRate - サンプルレート (Hz)
 * @param maxLengthChangeSamples - 削ってよいサンプル数の上限 (省略時は無制限)
 * @param history - 同じ形式で連続する直前の実音。短フレームの周期推定だけに使う
 * @returns 圧縮した音声と、削ったサンプル数 (負)。操作しなかったときは変化なし
 */
export function compressSamples(
  channels: readonly AudioSamples[],
  sampleRate: number,
  maxLengthChangeSamples: number = Number.POSITIVE_INFINITY,
  history: readonly AudioSamples[] = [],
): TimeStretchResult {
  const length = channels[0]?.length ?? 0;
  if (length === 0) {
    return { channels: [...channels], lengthChangeSamples: 0 };
  }
  // 圧縮の可否と削る周期は中央で決め、位置の選択で遅延制御を変えない
  const center = length >> 1;
  let pitch = pitchPeriodOf(channels, sampleRate, center);
  if (pitch === null && length < sampleRate * 0.02 && history.length === channels.length) {
    const combined = withHistory(channels, history, Math.round(sampleRate * 0.03));
    pitch = pitchPeriodOf(combined, sampleRate, (combined[0]?.length ?? 0) >> 1);
    const period = pitch?.samples ?? 0;
    if (
      pitch !== null &&
      (period > center ||
        channels.some((channel) => {
          const score = compressionSpliceScore(channel, center - period, period);
          // 解析履歴が強い周期音でも、現在の切断位置と現在の全体が一致しなければ使わない
          return (
            !score.silent &&
            (!score.correlated ||
              normalizedCorrelation(channel, length, length - period, period) <
                TIME_STRETCH_CORRELATION_THRESHOLD)
          );
        }))
    )
      pitch = null;
  }
  if (pitch === null) {
    return { channels: [...channels], lengthChangeSamples: 0 };
  }
  const removed = pitch.samples;
  if (removed > maxLengthChangeSamples) {
    return { channels: [...channels], lengthChangeSamples: 0 };
  }
  const splice = compressionSplice(channels, removed, center);
  const output: AudioSamples[] = [];
  for (const channel of channels) {
    const compressed = new Float32Array(length - removed);
    compressed.set(channel.subarray(0, splice - removed), 0);
    compressed.set(channel.subarray(splice - removed, splice), splice - removed);
    crossFade(compressed, splice - removed, channel, splice, removed);
    compressed.set(channel.subarray(splice + removed), splice);
    output.push(compressed);
  }
  return { channels: output, lengthChangeSamples: -removed };
}

/** 再同期で浅くなった到着基準の深さを、音を止めずに 1 周期ずつ戻す。NetEq の
 * PreemptiveExpand::CheckCriteriaAndStretch の 15 ms の位置での overlap-add を採用する
 * (WebRTC 031cc215615895d7ae039d4098c2716d7acf2dc3 の preemptive_expand.cc)。
 * 20 ms 以上は直前の実音 10 ms、短フレームは最大 30 ms の履歴で周期を推定する */
export function preemptivelyExpandSamples(
  channels: readonly AudioSamples[],
  sampleRate: number,
  maxLengthChangeSamples: number,
  history: readonly AudioSamples[] = [],
): TimeStretchResult {
  const length = channels[0]?.length ?? 0;
  const unchanged = { channels: [...channels], lengthChangeSamples: 0 };
  const limit = Math.max(0, Math.floor(maxLengthChangeSamples));
  if (length === 0 || limit === 0 || !Number.isFinite(limit) || !isTimeStretchAvailable(sampleRate))
    return unchanged;
  if (isSilent(channels)) {
    const added = Math.min(length, limit);
    return {
      channels: channels.map((channel) => {
        const output = new Float32Array(length + added);
        output.set(channel);
        output.fill(channel.at(-1) ?? 0, length);
        return output;
      }),
      lengthChangeSamples: added,
    };
  }
  if (history.length !== channels.length) return unchanged;
  const short = length < Math.round(sampleRate * 0.02);
  const oldLength = Math.min(
    history[0]?.length ?? 0,
    Math.round(sampleRate * (short ? 0.03 : 0.01)),
  );
  const splice = short ? oldLength : Math.round(sampleRate * 0.015);
  if (oldLength + length < Math.round(sampleRate * 0.03) || splice === 0) return unchanged;
  const combined = withHistory(channels, history, oldLength);
  const pitch = pitchPeriodOf(combined, sampleRate, splice);
  if (pitch === null || pitch.samples > limit || splice + pitch.samples > oldLength + length)
    return unchanged;
  const period = pitch.samples;
  if (
    combined.some((channel) => {
      const score = compressionSpliceScore(channel, splice - period, period);
      return !score.silent && !score.correlated;
    })
  )
    return unchanged;
  return {
    channels: combined.map((channel) => {
      const output = new Float32Array(channel.length + period);
      output.set(channel.subarray(0, splice + period));
      crossFade(output, splice, channel, splice - period, period);
      output.set(channel.subarray(splice), splice + period);
      return output.slice(oldLength);
    }),
    lengthChangeSamples: period,
  };
}

/**
 * 予約器が許した範囲で実音の長さを変える。周期単位の伸縮を優先し、できない音は
 * 連続した実音だけを最大 2.5 % ずつ伸縮する (両端を固定し全チャンネルを同じ位置で読む)
 */
export function stretchForPlayout(
  channels: AudioSamples[],
  sampleRate: number,
  plan: { compressSeconds: number; expandSeconds: number },
  history: readonly AudioSamples[],
): AudioSamples[] {
  const compress = plan.compressSeconds > 0;
  const limit = Math.floor((compress ? plan.compressSeconds : plan.expandSeconds) * sampleRate);
  if (limit < 1 || !Number.isFinite(limit)) return channels;
  const result = compress
    ? compressSamples(channels, sampleRate, limit, history)
    : preemptivelyExpandSamples(channels, sampleRate, limit, history);
  if (result.lengthChangeSamples !== 0) return result.channels;
  if (history.length !== channels.length) return channels;
  const length = channels[0]?.length ?? 0;
  const change = Math.min(limit, Math.floor(length * 0.025));
  if (change === 0) return channels;
  const frames = length + (compress ? -change : change);
  return channels.map((channel) => {
    const output = new Float32Array(frames);
    for (let index = 0; index < frames; index++) {
      output[index] = sampleAt(channel, (index * (length - 1)) / (frames - 1));
    }
    return output;
  });
}

/** 履歴は解析用の範囲に切り、現在の音と同じ連続したサンプル列にする。 */
function withHistory(
  channels: readonly AudioSamples[],
  history: readonly AudioSamples[],
  limit: number,
): AudioSamples[] {
  const oldLength = Math.min(history[0]?.length ?? 0, limit);
  return channels.map((channel, index) => {
    const output = new Float32Array(oldLength + channel.length);
    if (oldLength > 0) output.set(history[index]?.subarray(-oldLength) ?? []);
    output.set(channel, oldLength);
    return output;
  });
}
