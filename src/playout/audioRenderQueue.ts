import { AudioResampleKernel } from "./audioResampleKernel";

/** 予約した媒体先頭と、その時点の目標。描画するまで同期実績には使わない。 */
export interface AudioRenderPresentation {
  readonly epoch: number;
  readonly timestampMicroseconds: number;
  readonly targetPerformanceMs: number;
  /** 時間伸縮や継ぎ目の加工をしていない PCM なら、内部の媒体位置も観測できる。 */
  readonly unmodified?: boolean;
}

/** PCM と予約を同じメッセージで渡し、制御と実音の到着を分離しない。start は出力サンプル単位。 */
export interface AudioRenderBlock {
  readonly start: number;
  readonly sampleRate: number;
  readonly channels: readonly Float32Array[];
  readonly presentation?: AudioRenderPresentation;
}

export interface AudioRenderBlockMessage {
  readonly type: "block";
  readonly block: AudioRenderBlock;
  /** 差し込みの場合だけ持つ予約 ID。Worklet は同じ ID で受理・拒否を通知する。 */
  readonly repairId?: number;
}

interface QueuedBlock extends AudioRenderBlock {
  readonly end: number;
  readonly kernel: AudioResampleKernel | null;
  readonly repair: boolean;
}

/** 欠落や形式変更を越えてフィルターの材料を読み取らない。 */
function isContinuous(before: QueuedBlock, after: QueuedBlock): boolean {
  return (
    Math.abs(after.start - before.end) <= frameTolerance(before.end) &&
    before.sampleRate === after.sampleRate &&
    before.channels.length === after.channels.length
  );
}

/** 秒とサンプル位置の往復で生じる数 ULP を許し、長時間の時計でも同じ境界を使う。 */
function frameTolerance(frame: number): number {
  return Math.max(1e-7, Math.abs(frame) * Number.EPSILON * 8);
}

/** 指定時刻以降の最初の出力サンプル。整数位置の丸め誤差を 1 サンプルの穴にしない。 */
export function audioRenderFrameAtOrAfter(frame: number): number {
  return Math.ceil(frame - frameTolerance(frame));
}

/** PCM の端数を含む終端。区間の登録と PCM の走査で同じ座標を使う。 */
export function audioRenderBlockEnd(block: AudioRenderBlock, outputRate: number): number {
  return block.start + ((block.channels[0]?.length ?? 0) * outputRate) / block.sampleRate;
}

/** PCM の重なりと、丸め後の描画サンプルの重なりをともに認めない。 */
function rangesOverlap(previousEnd: number, nextStart: number): boolean {
  return (
    previousEnd - nextStart > frameTolerance(previousEnd) ||
    audioRenderFrameAtOrAfter(previousEnd) > audioRenderFrameAtOrAfter(nextStart)
  );
}

/**
 * 出力数は先行予約を含む最大チャンネル数であり、少ない形式を speakers の配置へ広げる。
 * 根拠: Web Audio API §4.4 (Up Mixing Speaker Layouts)。仕様は将来変わる可能性がある。
 * 規定のない配置は discrete と同じく、入力順を維持して余りを無音にする。
 */
export function audioSourceChannelForOutput(
  inputChannels: number,
  outputChannels: number,
  channel: number,
): number {
  if (inputChannels === 1) {
    if (outputChannels === 6) return channel === 2 ? 0 : -1;
    if (outputChannels === 2 || outputChannels === 4) return channel < 2 ? 0 : -1;
  }
  if (inputChannels === 4 && outputChannels === 6)
    return channel < 2 ? channel : channel >= 4 ? channel - 2 : -1;
  return channel < inputChannels ? channel : -1;
}

/**
 * 復号フレームを連続した PCM として読む。
 *
 * フレームごとに AudioBufferSourceNode を開始・停止すると、端数サンプルの境界で
 * 補間に必要な隣のサンプルが失われる。ここでは出力時計から入力位置を求め、連続する
 * 次フレームの先頭も補間に使う。通常の境界でフェードや音の加算は行わない。
 * ダウンサンプリングは前後の予約済み PCM を使う帯域制限補間とし、追加の待機や
 * 群遅延を加えない。前後が未着なら端点を延長する。同率とアップサンプリングは
 * 線形補間を使う。形式変更・欠落の境界で別の音を混ぜない。
 */
export class AudioRenderQueue {
  private blocks: QueuedBlock[] = [];
  private head = 0;
  private kernel: AudioResampleKernel | null = null;
  private presentedBlock: QueuedBlock | null = null;

  constructor(private readonly outputRate: number) {}

  enqueue(block: AudioRenderBlock): void {
    if ((block.channels[0]?.length ?? 0) === 0) return;
    this.blocks.push(this.queuedBlock(block, audioRenderBlockEnd(block, this.outputRate), false));
  }

  /** 通常の予約を動かさず、次の予約より前の未描画の空きに PCM を全体で差し込む。 */
  insertRepair(block: AudioRenderBlock, firstWritableFrame: number): boolean {
    const end = audioRenderBlockEnd(block, this.outputRate);
    const firstFrame = audioRenderFrameAtOrAfter(block.start);
    const endFrame = audioRenderFrameAtOrAfter(end);
    if (
      !Number.isFinite(firstFrame) ||
      !Number.isFinite(endFrame) ||
      firstFrame < firstWritableFrame ||
      firstFrame >= endFrame
    )
      return false;

    // 消費済みの PCM は、リサンプラーの履歴として残っていても並べ替えない。
    let index = this.blocks.length;
    while (index > this.head && (this.blocks[index - 1]?.start ?? -Infinity) > block.start) index--;
    const previous = this.blocks[index - 1];
    const next = this.blocks[index];
    if (
      next === undefined ||
      rangesOverlap(end, next.start) ||
      (previous !== undefined && rangesOverlap(previous.end, block.start))
    )
      return false;

    this.blocks.splice(index, 0, this.queuedBlock(block, end, true));
    return true;
  }

  private queuedBlock(block: AudioRenderBlock, end: number, repair: boolean): QueuedBlock {
    const ratio = this.outputRate / block.sampleRate;
    if (ratio < 1 && this.kernel?.ratio !== ratio) this.kernel = new AudioResampleKernel(ratio);
    return {
      ...block,
      end,
      kernel: ratio < 1 ? this.kernel : null,
      repair,
    };
  }

  clear(): void {
    this.blocks = [];
    this.head = 0;
    this.presentedBlock = null;
  }

  /** 既に描画した PCM は解放し、未来の予約だけを保持する。 */
  process(
    output: readonly Float32Array[],
    firstFrame: number,
    onPresentation?: (block: AudioRenderBlock) => void,
  ): void {
    for (const channel of output) channel.fill(0);
    const frames = output[0]?.length ?? 0;
    for (let index = 0; index < frames; index++) {
      const frame = firstFrame + index;
      while (
        this.blocks[this.head] !== undefined &&
        frame >= (this.blocks[this.head]?.end ?? Infinity) - frameTolerance(frame)
      )
        this.head++;
      const block = this.blocks[this.head];
      if (block === undefined || frame < block.start - frameTolerance(frame)) continue;
      if (block !== this.presentedBlock) {
        this.presentedBlock = block;
        // 全体を描けた媒体先頭だけを通知する。遅れて途中から描いた音に、欠けた先頭の
        // 時刻を割り当てない。圧縮後の内部位置を線形に近似して同期精度を偽らない。
        // 逆順で届いた修復の先頭は、到着順に学習する単独の提示実績へ戻さない。
        if (
          !block.repair &&
          block.presentation !== undefined &&
          frame - block.start < 1 + frameTolerance(frame)
        )
          onPresentation?.(block);
      }
      const position = Math.max(0, ((frame - block.start) * block.sampleRate) / this.outputRate);
      // 整数位置の丸め誤差で前のサンプルへ戻らない。
      const rounded = Math.round(position);
      const sourcePosition =
        Math.abs(position - rounded) < (frameTolerance(frame) * block.sampleRate) / this.outputRate
          ? rounded
          : position;
      const sourceIndex = Math.floor(sourcePosition);
      const fraction = sourcePosition - sourceIndex;
      const following = this.blocks[this.head + 1];
      const continuous = following !== undefined && isContinuous(block, following);
      for (let channel = 0; channel < output.length; channel++) {
        const sourceChannel = audioSourceChannelForOutput(
          block.channels.length,
          output.length,
          channel,
        );
        const source = block.channels[sourceChannel];
        const destination = output[channel];
        if (source === undefined || destination === undefined) continue;
        if (block.kernel !== null) {
          destination[index] = this.filteredSample(block, sourceChannel, sourceIndex, fraction);
          continue;
        }
        const before = source[sourceIndex] ?? source.at(-1) ?? 0;
        const after =
          source[sourceIndex + 1] ??
          (continuous ? following.channels[sourceChannel]?.[0] : undefined) ??
          before;
        destination[index] = before + (after - before) * fraction;
      }
    }
    // 過去の PCM はフィルターの半幅だけ残す。短いフレームが続く場合も必要な履歴を保つ。
    const historyStart = firstFrame + frames - AudioResampleKernel.OUTPUT_RADIUS - 2;
    while (this.head > 0 && (this.blocks[0]?.end ?? Infinity) < historyStart) {
      this.blocks.shift();
      this.head--;
    }
    if (this.blocks[this.head] === undefined) this.presentedBlock = null;
  }

  private filteredSample(
    block: QueuedBlock,
    channel: number,
    sourceIndex: number,
    fraction: number,
  ): number {
    const kernel = block.kernel;
    if (kernel === null) return 0;
    let blockIndex = this.head;
    let sampleIndex = sourceIndex - kernel.radius;
    // 最初のタップだけ過去へ遡り、その後はサンプル順に進む。
    while (sampleIndex < 0) {
      const previous = this.blocks[blockIndex - 1];
      if (previous === undefined || !isContinuous(previous, block)) break;
      sampleIndex += previous.channels[channel]?.length ?? 0;
      block = previous;
      blockIndex--;
    }
    let source = block.channels[channel];
    if (source === undefined) return 0;
    const phase = fraction * AudioResampleKernel.PHASES;
    const phaseIndex = Math.floor(phase);
    const phaseFraction = phase - phaseIndex;
    const weightOffset = phaseIndex * kernel.taps;
    let value = 0;
    for (let tap = 0; tap < kernel.taps; tap++, sampleIndex++) {
      while (sampleIndex >= source.length) {
        const following = this.blocks[blockIndex + 1];
        if (following === undefined || !isContinuous(block, following)) break;
        sampleIndex -= source.length;
        block = following;
        blockIndex++;
        source = block.channels[channel] ?? source;
      }
      const sample = source[Math.max(0, Math.min(sampleIndex, source.length - 1))] ?? 0;
      const weight = kernel.weights[weightOffset + tap] ?? 0;
      const nextWeight = kernel.weights[weightOffset + kernel.taps + tap] ?? 0;
      value += sample * (weight + (nextWeight - weight) * phaseFraction);
    }
    return value;
  }
}
