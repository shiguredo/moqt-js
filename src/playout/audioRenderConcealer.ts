import { expandAudio } from "./audioExpansion";
import {
  AUDIO_RENDER_BOUNDARY_STEP_THRESHOLD,
  type AudioRenderCounters,
} from "./audioRenderStatistics";
import { crossFadeHead, smoothSpliceHead } from "../audioSpliceFade";
import type { AudioSamples } from "./audioConcealment";
import {
  audioRenderBlockEnd,
  audioRenderFrameAtOrAfter,
  audioSourceChannelForOutput,
  type AudioRenderBlock,
  type AudioRenderQueue,
} from "./audioRenderQueue";
import {
  AudioRenderPosition,
  EMPTY_AUDIO_RENDERED_POSITIONS,
  type AudioRenderMediaAnchor,
  type AudioRenderPositionSource,
  type AudioRenderedPositionSpan,
} from "./audioRenderPosition";

export interface AudioRenderRange {
  readonly start: number;
  readonly end: number;
  readonly channels?: number;
  readonly media?: AudioRenderMediaAnchor;
}

export interface AudioRenderOptions {
  readonly ranges?: readonly AudioRenderRange[];
  readonly stopFrame?: number;
  readonly trackPositions?: boolean;
}
export type AudioRenderControl =
  | ({ readonly type: "range" } & AudioRenderRange)
  | { readonly type: "stop"; readonly frame: number }
  | { readonly type: "reset" };

/** 実音を通す整数サンプルの範囲と、端数を保った媒体時刻の対応を求める。 */
export function audioRenderRangeOf(
  block: AudioRenderBlock,
  outputRate: number,
): Extract<AudioRenderControl, { type: "range" }> {
  const { presentation } = block;
  return {
    type: "range",
    start: audioRenderFrameAtOrAfter(block.start),
    end: audioRenderFrameAtOrAfter(audioRenderBlockEnd(block, outputRate)),
    channels: block.channels.length,
    ...(presentation?.unmodified === true
      ? {
          media: {
            epoch: presentation.epoch,
            frame: block.start,
            timestampMicroseconds: presentation.timestampMicroseconds,
          },
        }
      : {}),
  };
}

/**
 * 出力時計で実音と欠落を選ぶ。正常区間は入力をそのまま通し、実際の欠落時だけ補間する。
 * NetEq の GetAudio / Expand / Merge を参考にするが上流の移植ではない
 * (WebRTC 031cc215615895d7ae039d4098c2716d7acf2dc3 の neteq_impl.cc と merge.cc)。
 */
export class AudioRenderConcealer implements AudioRenderCounters {
  private nextFrame = 0;
  private ranges: AudioRenderRange[];
  private stopFrame: number;
  private history: AudioSamples[] = [];
  private historyHead = 0;
  private historyFrames = 0;
  private expansion: AudioSamples[] = [];
  private expansionIndex = 0;
  // 予測できないときの接続用の短い減衰は、媒体時刻のある補間として扱わない。
  private hasPrediction = false;
  private readonly position: AudioRenderPosition | null;
  private started = false;
  private wasReal = false;
  private formatChannels = 0;
  private headRemaining = 0;
  private headFrames = 1;
  // 残数が 0 になった直後のサンプルも、まだ全振幅ではない。
  private lastRealUsedHeadFade = false;
  private mergeRemaining = 0;
  readonly fadeFrames: number;
  readonly historyLimit: number;
  concealedFrames = 0;
  uncoveredFrames = 0;
  uncoveredMaxFrames = 0;
  boundaryStepMax = 0;
  boundaryStepCount = 0;
  concealments = 0;
  gaps = 0;
  private uncovered = false;
  private uncoveredRunFrames = 0;
  private lastOutput = new Float32Array(0);
  private stopFadeValues = new Float32Array(0);
  private stopFadeRemaining = 0;

  /** 遅れて受け取った停止を滑らかに終えるまで、プロセッサーを破棄しない。 */
  get fadingStop(): boolean {
    return this.stopFadeRemaining > 0;
  }

  constructor(
    readonly sampleRate: number,
    options: AudioRenderOptions = {},
  ) {
    this.ranges = [...(options.ranges ?? [])];
    this.stopFrame = options.stopFrame ?? Infinity;
    this.position = options.trackPositions === true ? new AudioRenderPosition(sampleRate) : null;
    this.fadeFrames = Math.max(1, Math.round(sampleRate * 0.002));
    this.historyLimit = Math.round(sampleRate * 0.03);
  }

  control(message: AudioRenderControl): void {
    if (message.type === "range") {
      this.ranges.push(message);
      // drain 中に届いた実音は鳴らし切るが、その後に新しい予測音は足さない
      if (Number.isFinite(this.stopFrame)) this.stopFrame = Math.max(this.stopFrame, message.end);
    } else if (message.type === "stop") {
      const stopFrame = Math.min(this.stopFrame, message.frame);
      if (
        stopFrame < this.stopFrame &&
        this.started &&
        stopFrame < this.nextFrame + this.fadeFrames
      ) {
        // 遅い停止で過去へフェードを予約できないため、最後の出力値から短く下げる
        this.stopFadeValues = this.lastOutput.slice();
        this.stopFadeRemaining = this.fadeFrames;
      }
      this.stopFrame = stopFrame;
    } else {
      this.ranges = [];
      this.stopFrame = Infinity;
      this.historyFrames = 0;
      this.historyHead = 0;
      this.started = false;
      this.wasReal = false;
      this.formatChannels = 0;
      this.expansion = [];
      this.expansionIndex = 0;
      this.hasPrediction = false;
      this.position?.reset();
      this.headRemaining = 0;
      this.lastRealUsedHeadFade = false;
      this.mergeRemaining = 0;
      this.stopFadeRemaining = 0;
      this.uncoveredRunFrames = 0;
    }
  }

  /** 停止は動かさず、対応する PCM の採用が確定した区間だけを登録する。 */
  insertRepairRange(range: AudioRenderRange, insertPcm: () => boolean): boolean {
    if (this.fadingStop || range.end > this.stopFrame || !insertPcm()) return false;

    // PCM 側はフィルター用に消費済みの領域も保持するため、配列の添字を共有しない。
    let index = this.ranges.length;
    while (index > 0 && (this.ranges[index - 1]?.start ?? -Infinity) > range.start) index--;
    this.ranges.splice(index, 0, range);
    return true;
  }

  /** 保持済みの末尾を時系列へ戻す。欠落を検出したときだけ割り当てる。 */
  private predict(): void {
    const channels = this.history.map((ring) => {
      const samples = new Float32Array(this.historyFrames);
      for (let index = 0; index < samples.length; index++)
        samples[index] =
          ring[(this.historyHead - samples.length + index + ring.length) % ring.length] ?? 0;
      return samples;
    });
    const currentFrames = Math.min(this.historyFrames, Math.round(this.sampleRate * 0.02));
    const current = channels.map((channel) => channel.subarray(channel.length - currentFrames));
    this.expansion = expandAudio(current, this.sampleRate, channels);
    this.hasPrediction = (this.expansion[0]?.length ?? 0) > 0;
    if (this.expansion.length === 0)
      this.expansion = channels.map((channel) =>
        new Float32Array(this.fadeFrames).fill(channel.at(-1) ?? 0),
      );
    // 復帰途中の再度の欠落では、未加工の PCM ではなく最後に描画した値から接続する
    this.expansion =
      this.mergeRemaining > 0
        ? crossFadeHead(
            this.expansion.map((channel, index) =>
              new Float32Array(channel.length).fill(this.lastOutput[index] ?? 0),
            ),
            this.expansion,
            this.sampleRate,
          )
        : smoothSpliceHead(channels, this.expansion, this.sampleRate);
    this.mergeRemaining = 0;
    this.expansionIndex = 0;
  }

  /** 欠落と復帰で同じ波形を読むため、予測の末尾を描画前に減衰させる。 */
  private fadeExpansionTail(): void {
    for (const samples of this.expansion) {
      for (let remaining = Math.min(this.fadeFrames, samples.length); remaining > 0; remaining--) {
        const index = samples.length - remaining;
        samples[index] = (samples[index] ?? 0) * (remaining / this.fadeFrames);
      }
    }
  }

  /** 実音の開始と形式変更だけを処理し、サンプルの混合と履歴更新から分ける。 */
  private beginReal(range: AudioRenderRange, outputChannels: number): void {
    const formatChannels = range.channels ?? outputChannels;
    const formatChanged = this.started && formatChannels !== this.formatChannels;
    if (!this.started) {
      this.headFrames = Math.min(
        this.fadeFrames,
        Math.max(1, Math.floor((range.end - range.start) / 2)),
      );
      this.headRemaining = this.headFrames;
    } else if (!this.wasReal || formatChanged) {
      // チャンネル数の変更でも、直前の実音と新しい実音を出力側で接続する。
      if (this.wasReal && formatChanged) this.predict();
      this.mergeRemaining = this.fadeFrames;
    }
    this.formatChannels = formatChannels;
    this.started = true;
    this.uncovered = false;
    this.uncoveredRunFrames = 0;
  }

  /** 先行予約で出力幅が増えても、実際に描画している予測と停止フェードを引き継ぐ。 */
  private resizeOutputChannels(channels: number): void {
    const previousChannels = this.history.length;
    if (previousChannels > 0 && channels > previousChannels) {
      const sources = Array.from({ length: channels }, (_, channel) =>
        audioSourceChannelForOutput(previousChannels, channels, channel),
      );
      const history = this.history;
      const expansion = this.expansion;
      const expansionFrames = expansion[0]?.length ?? 0;
      // 左右へ広げた履歴は独立して更新される (配列を共有すると後続のステレオが混ざる)
      this.history = sources.map(
        (source) => history[source]?.slice() ?? new Float32Array(this.historyLimit),
      );
      this.expansion = sources.map(
        (source) => expansion[source]?.slice() ?? new Float32Array(expansionFrames),
      );
      this.lastOutput = Float32Array.from(sources, (source) => this.lastOutput[source] ?? 0);
      this.stopFadeValues = Float32Array.from(
        sources,
        (source) => this.stopFadeValues[source] ?? 0,
      );
      return;
    }
    // 出力幅は通常経路で減らない。初回の確保と幅を減らした場合は履歴を取り直す
    this.history = Array.from({ length: channels }, () => new Float32Array(this.historyLimit));
    this.historyFrames = 0;
    this.historyHead = 0;
    this.expansion = [];
    this.hasPrediction = false;
    this.lastOutput = new Float32Array(channels);
  }

  /** 実音を描画し、混合や減衰をしなかったサンプルだけを媒体位置へ結びつける。 */
  private renderReal(
    input: readonly Float32Array[],
    output: readonly Float32Array[],
    index: number,
    frame: number,
    range: AudioRenderRange,
  ): AudioRenderMediaAnchor | null {
    this.beginReal(range, output.length);
    // 開始フェード・復帰の混合・停止フェードが無い通常の実音再生ではゲイン計算と予測音参照を省く。
    const plain =
      this.headRemaining === 0 &&
      this.mergeRemaining === 0 &&
      this.stopFrame - frame >= this.fadeFrames;
    const headGain =
      plain || this.headRemaining === 0 ? 1 : 1 - this.headRemaining / this.headFrames;
    const realGain =
      plain || this.mergeRemaining === 0 ? 1 : 1 - this.mergeRemaining / this.fadeFrames;
    const stopGain = plain
      ? 1
      : Math.max(0, Math.min(1, (this.stopFrame - frame) / this.fadeFrames));
    for (let channel = 0; channel < output.length; channel++) {
      const value = input[channel]?.[index] ?? 0;
      const samples = output[channel];
      if (samples !== undefined) {
        if (plain) samples[index] = value;
        else {
          const prediction = this.expansion[channel]?.[this.expansionIndex] ?? 0;
          samples[index] = (value * realGain + prediction * (1 - realGain)) * headGain * stopGain;
        }
      }
      const history = this.history[channel];
      if (history !== undefined) history[this.historyHead] = value;
    }
    this.historyHead = (this.historyHead + 1) % this.historyLimit;
    this.historyFrames = Math.min(this.historyLimit, this.historyFrames + 1);
    this.lastRealUsedHeadFade = this.headRemaining > 0;
    if (this.lastRealUsedHeadFade) this.headRemaining--;
    if (this.mergeRemaining > 0) {
      this.mergeRemaining--;
      this.expansionIndex++;
    }
    return plain ? (range.media ?? null) : null;
  }

  /** 補間音を描画し、予測波形が実際に存在したかを返す。 */
  private renderGap(output: readonly Float32Array[], index: number): boolean {
    if (this.wasReal) {
      if (this.lastRealUsedHeadFade) {
        // 開始フェードの途中で欠落へ移ったら、未加工の振幅へ戻らず最後の出力値から 2 ms で減衰する
        this.expansion = Array.from({ length: output.length }, (_, channel) =>
          new Float32Array(this.fadeFrames).fill(this.lastOutput[channel] ?? 0),
        );
        this.expansionIndex = 0;
        this.hasPrediction = false;
        this.headRemaining = 0;
        this.mergeRemaining = 0;
      } else {
        this.predict();
      }
      this.fadeExpansionTail();
      this.concealments++;
    }
    const length = this.expansion[0]?.length ?? 0;
    const covered = this.expansionIndex < length;
    for (let channel = 0; channel < output.length; channel++) {
      const samples = output[channel];
      if (samples !== undefined)
        samples[index] = this.expansion[channel]?.[this.expansionIndex] ?? 0;
    }
    this.expansionIndex++;
    if (covered) {
      this.concealedFrames++;
      return this.hasPrediction;
    }
    this.uncoveredFrames++;
    this.uncoveredRunFrames++;
    this.uncoveredMaxFrames = Math.max(this.uncoveredMaxFrames, this.uncoveredRunFrames);
    if (!this.uncovered) {
      this.uncovered = true;
      this.gaps++;
    }
    return false;
  }

  /** 128 サンプルに固定せず、実レンダリング量子の長さで処理する。 */
  process(
    input: readonly Float32Array[],
    output: readonly Float32Array[],
    reportedFrame: number,
  ): void {
    if (output.length !== this.history.length) this.resizeOutputChannels(output.length);
    const frames = output[0]?.length ?? 0;
    // Chrome は currentFrame が一量子前を返す場合があるため、処理済み位置へ戻らず実描画量で進める
    const firstFrame = Math.max(reportedFrame, this.nextFrame);
    this.nextFrame = firstFrame + frames;
    const position = this.position;
    let previousSource: AudioRenderPositionSource = null;
    let spanStart = firstFrame;
    for (let index = 0; index < frames; index++) {
      const frame = firstFrame + index;
      while (this.ranges[0] !== undefined && frame >= this.ranges[0].end) this.ranges.shift();
      const range = this.ranges[0];
      const real = range !== undefined && frame >= range.start && frame < this.stopFrame;
      const boundary = real !== this.wasReal || (real && frame === range.start);
      // 境界計測と予測音の接続は直前のサンプルを参照するため、境界のときだけ書き出す。
      if (boundary && index > 0) this.captureLastOutput(output, index - 1);
      let source: AudioRenderPositionSource = null;
      if (this.stopFadeRemaining > 0) {
        const gain = --this.stopFadeRemaining / this.fadeFrames;
        for (let channel = 0; channel < output.length; channel++) {
          const samples = output[channel];
          if (samples !== undefined) samples[index] = (this.stopFadeValues[channel] ?? 0) * gain;
        }
      } else if (real) {
        source = this.renderReal(input, output, index, frame, range);
      } else if (this.started && frame < this.stopFrame) {
        if (this.renderGap(output, index)) source = "concealed";
      } else for (const channel of output) channel[index] = 0;
      // サンプルごとには分類だけを比較し、位置の算術と通知は連続区間ごとに行う。
      if (position !== null && source !== previousSource) {
        position.record(previousSource, spanStart, frame);
        previousSource = source;
        spanStart = frame;
      }
      if (boundary) this.measureBoundary(output, index);
      this.wasReal = real;
    }
    if (frames > 0) this.captureLastOutput(output, frames - 1);
    position?.record(previousSource, spanStart, this.nextFrame);
  }

  takePositions(): readonly AudioRenderedPositionSpan[] {
    return this.position?.takePositions() ?? EMPTY_AUDIO_RENDERED_POSITIONS;
  }

  /** 出力の指定位置を、次の境界計測と予測音の接続に使う直前の値として控える。 */
  private captureLastOutput(output: readonly Float32Array[], index: number): void {
    for (let channel = 0; channel < output.length; channel++) {
      this.lastOutput[channel] = output[channel]?.[index] ?? 0;
    }
  }

  /** 描画した境界を測り、予約時点の予測値と混同しない。 */
  private measureBoundary(output: readonly Float32Array[], index: number): void {
    let step = 0;
    for (let channel = 0; channel < output.length; channel++) {
      const value = output[channel]?.[index] ?? 0;
      step = Math.max(step, Math.abs(value - (this.lastOutput[channel] ?? 0)));
    }
    this.boundaryStepMax = Math.max(this.boundaryStepMax, step);
    if (step > AUDIO_RENDER_BOUNDARY_STEP_THRESHOLD) this.boundaryStepCount++;
  }
}

/** 通常は末尾へ追加し、修復の場合だけ PCM と実音区間を一緒に時刻順へ差し込む。 */
export function enqueueAudioRenderBlock(
  queue: AudioRenderQueue,
  concealer: AudioRenderConcealer,
  block: AudioRenderBlock,
  firstWritableFrame?: number,
): boolean {
  const range = audioRenderRangeOf(block, concealer.sampleRate);
  if (firstWritableFrame !== undefined)
    return concealer.insertRepairRange(range, () => queue.insertRepair(block, firstWritableFrame));
  queue.enqueue(block);
  concealer.control(range);
  return true;
}
