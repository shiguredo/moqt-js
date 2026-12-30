import {
  AudioRenderConcealer,
  enqueueAudioRenderBlock,
  type AudioRenderControl,
  type AudioRenderOptions,
} from "./audioRenderConcealer";
import {
  AudioRenderQueue,
  type AudioRenderBlock,
  type AudioRenderBlockMessage,
} from "./audioRenderQueue";
import type {
  AudioRenderedPositionMessage,
  AudioRenderRepairResult,
  AudioRenderedPresentation,
} from "./audioOutputRenderer";
import {
  type AudioRenderCounters,
  audioRenderCountersOf,
  emptyAudioRenderCounters,
  sameAudioRenderCounters,
} from "./audioRenderStatistics";

// AudioWorklet 専用のグローバルだけを宣言し、メインスレッドの DOM 型へ追加しない。
declare const sampleRate: number;
declare const currentFrame: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioRenderProcessor): void;

/** 描画の統計を確かめる間隔 (出力サンプル数)。48 kHz で約 21 ms ごとである */
const REPORT_INTERVAL_FRAMES = 1024;

/** 初回の解析と予測の実行を、媒体の投入前のモジュール登録時に済ませる。 */
function prepareSignalProcessing(): void {
  const frames = Math.round(sampleRate * 0.03);
  const input = new Float32Array(frames);
  let state = 731;
  for (const mode of ["noise", "periodic", "silence"]) {
    for (let index = 0; index < frames; index++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      input[index] =
        mode === "periodic"
          ? Math.sin((index * 2 * Math.PI * 80) / sampleRate) * 0.1
          : mode === "noise"
            ? (state / 0xffffffff - 0.5) * 0.1
            : 0;
    }
    const renderer = new AudioRenderConcealer(sampleRate, { ranges: [{ start: 0, end: frames }] });
    const output = [new Float32Array(frames), new Float32Array(frames)];
    const channels = [input, input.map((value) => -value)];
    const queue = new AudioRenderQueue(sampleRate);
    queue.enqueue({ start: 0, sampleRate, channels });
    queue.process(output, 0);
    // 実際の DSP の開始、未着、復帰を準備する。本番と同じく出力バッファを補間器の入出力に渡す
    renderer.process(output, output, 0);
    const quantum = [new Float32Array(128), new Float32Array(128)];
    renderer.process([], quantum, frames);
    renderer.control({ type: "range", start: frames + 128, end: frames + 256 });
    renderer.process(
      channels.map((channel) => channel.subarray(0, 128)),
      quantum,
      frames + 128,
    );
  }
}
prepareSignalProcessing();

/** 実音を通す処理と欠落の補間を、同じ出力時計で行う。 */
class AudioRenderProcessor extends AudioWorkletProcessor {
  private readonly concealer: AudioRenderConcealer;
  private readonly queue = new AudioRenderQueue(sampleRate);
  private nextFrame = 0;
  private nextReport = 0;
  private disposeFrame = Infinity;
  private presentation: AudioRenderedPresentation | null = null;
  private readonly recordPresentation = (block: AudioRenderBlock): void => {
    if (block.presentation === undefined) return;
    const { epoch, timestampMicroseconds, targetPerformanceMs } = block.presentation;
    this.presentation = {
      epoch,
      timestampMicroseconds,
      targetPerformanceMs,
      contextTimeSeconds: block.start / sampleRate,
    };
  };
  // 直近に通知した統計。受け側も同じ初期値から差分を取るため、0 のままの間は送らない
  private lastReported: AudioRenderCounters = emptyAudioRenderCounters();

  constructor(options: AudioWorkletNodeOptions) {
    super();
    this.concealer = new AudioRenderConcealer(
      sampleRate,
      options.processorOptions as AudioRenderOptions | undefined,
    );
    this.port.onmessage = (
      event: MessageEvent<
        | Exclude<AudioRenderControl, { type: "range" }>
        | AudioRenderBlockMessage
        | { type: "dispose"; frame: number }
        | { type: "synchronize" }
      >,
    ) => {
      if (event.data.type === "synchronize") {
        // 先行する制御を処理してから返す。初期化を時間待ちで推測しない。
        event.ports[0]?.postMessage(null);
        event.ports[0]?.close();
      } else if (event.data.type === "block") {
        const { block, repairId } = event.data;
        // 既に出力したサンプルには、報告された時計が後ろにあっても書き戻さない。
        const firstWritableFrame =
          repairId === undefined ? undefined : Math.max(currentFrame, this.nextFrame);
        const accepted = enqueueAudioRenderBlock(
          this.queue,
          this.concealer,
          block,
          firstWritableFrame,
        );
        // 同じ port が予約を投入順に処理する。完了の通知は差し込み 1 件につき 1 回だけ送る。
        if (repairId !== undefined)
          this.port.postMessage({
            type: "repairResult",
            repairId,
            accepted,
          } satisfies AudioRenderRepairResult);
      } else if (event.data.type === "dispose") {
        this.disposeFrame = event.data.frame;
        this.concealer.control({ type: "stop", frame: event.data.frame });
      } else if (event.data.type === "reset") {
        this.queue.clear();
        this.presentation = null;
        this.concealer.control(event.data);
      } else if (event.data.type === "stop") {
        this.concealer.control(event.data);
      }
    };
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const output = outputs[0] ?? [];
    const frames = output[0]?.length ?? 0;
    const firstFrame = Math.max(currentFrame, this.nextFrame);
    this.nextFrame = firstFrame + frames;
    // キューが描いた PCM を出力バッファへ直接書き、補間器にも同じバッファを入出力として渡す
    this.queue.process(output, firstFrame, this.recordPresentation);
    this.concealer.process(output, output, firstFrame);
    const finished = firstFrame >= this.disposeFrame && !this.concealer.fadingStop;
    if (currentFrame >= this.nextReport || finished) {
      this.nextReport = currentFrame + REPORT_INTERVAL_FRAMES;
      this.report(finished);
    }
    if (finished) this.port.postMessage({ type: "finished" });
    return !finished;
  }

  /**
   * 統計が変わったときだけメインスレッドへ通知する。定常状態で毎回送ると音声 1 本あたり
   * 毎秒約 47 回のメッセージになるため、受け側は前回との差分を取り、終了時は必ず送る。
   */
  private report(force: boolean): void {
    const sample = this.presentation;
    const spans = this.concealer.takePositions();
    if (sample !== null || spans.length > 0) {
      // 実績と位置を 1 通にまとめ、正常時にメインスレッドへの通知回数を増やさない。
      this.port.postMessage({
        type: "renderedPosition",
        ...(sample === null ? {} : { sample }),
        ...(spans.length === 0 ? {} : { spans }),
      } satisfies AudioRenderedPositionMessage);
      this.presentation = null;
    }
    const counters = audioRenderCountersOf(this.concealer);
    if (!force && sameAudioRenderCounters(counters, this.lastReported)) return;
    this.lastReported = counters;
    this.port.postMessage({ type: "rendered", ...counters });
  }
}
registerProcessor("moqt-audio-renderer", AudioRenderProcessor);
