/**
 * オーディオデコーダーラッパー
 *
 * Worker モードと直接実行モードを抽象化する
 */

import type { AudioCodecType, AudioDecoderWrapperCallbacks } from "./types";
import { getAudioDecoderConfig } from "./config";
import {
  ConfigureGenerationTracker,
  configureWrapperWorker,
  disposeWorker,
  wrapperWorkerSlot,
} from "./workerConfigure";
import {
  closeCodecQuiet,
  codecStateLabel,
  isCodecConfigured,
  replaceCodec,
  warnCodecNotConfigured,
} from "./codecLifecycle";
import type { AudioDecoderWorkerData, AudioDecoderWorkerDecodeRequest } from "./workerMessages";
import { AudioDecoderTimestamps, audioDecoderTimestampsForConfig } from "./audioDecoderTimestamps";

/**
 * オーディオデコーダーラッパークラス
 */
export class AudioDecoderWrapper {
  private useWorker: boolean;
  private decoder: AudioDecoder | null = null;
  private worker: Worker | null = null;
  private callbacks: AudioDecoderWrapperCallbacks;
  private configured = false;
  private timestamps = new AudioDecoderTimestamps(false);
  // 直近に configure() へ渡した設定。追いつきの作り直し (reset) で使い回す
  private lastConfig: AudioDecoderConfig | null = null;
  // configure() 発行ごとの世代管理 (並行 configure の所有権分離用)
  private readonly generationTracker = new ConfigureGenerationTracker();

  constructor(useWorker: boolean, callbacks: AudioDecoderWrapperCallbacks) {
    this.useWorker = useWorker;
    this.callbacks = callbacks;
  }

  /**
   * デコーダーを設定する
   *
   * @param description - AAC の AudioSpecificConfig (draft-ietf-moq-loc-05 §2.3.3.1)。
   *   opus では不要。
   */
  async configure(
    codec: AudioCodecType,
    sampleRate?: number,
    channels?: number,
    description?: Uint8Array,
  ): Promise<void> {
    const config = getAudioDecoderConfig(codec, sampleRate, channels, description);

    this.lastConfig = config;
    if (this.useWorker) {
      await this.configureWorker(config);
    } else {
      this.configureDirect(config);
    }
    this.configured = true;
  }

  /**
   * 復号器を捨てて、同じ設定で作り直す
   *
   * 受信側の音声の追いつきで使う (src/playout/audioReceiveCatchUp.ts)。WebCodecs の
   * `AudioDecoder` は、溜まった音を実時間と同じ速さでしか出さないため、遅れは固定される。
   * 作り直すと、中に溜まっていた音 (未処理の投入と、まだ届いていない出力) が捨てられ、
   * 次に復号されるのは最後に届いた Object になる。
   *
   * 実測 (手元の 1 台、実リレーへ同じページから配信と購読を行い、CPU を 6 倍に遅くして
   * メインスレッドを 60 ms 占有 / 40 ms 明け渡す負荷を 10 秒) では、復号の出力の遅れは
   * 負荷の間 145 ms から 2788 ms へ伸び続け、負荷をやめても 23 秒間戻らなかった。
   * 追いつき (1 秒ごとに作り直す) を重ねると、負荷が去った後に遅れは 24.9 ms へ戻った。
   *
   * 設定は `configure()` に渡されたものを使い回す (`configure()` が毎回新しい設定で
   * 呼ばれるため、最後の設定が使いたい設定である)。まだ構成していなければ何もしない。
   * 作り直しに失敗した場合は throw する (呼び出し側が onError やログへ流す)。
   */
  async reset(): Promise<void> {
    const config = this.lastConfig;
    if (config === null) {
      return;
    }
    if (this.useWorker) {
      await this.configureWorker(config);
    } else {
      this.configureDirect(config);
    }
    this.configured = true;
  }

  private async configureWorker(config: AudioDecoderConfig): Promise<void> {
    await configureWrapperWorker({
      config,
      tracker: this.generationTracker,
      slot: wrapperWorkerSlot(
        () => this.worker,
        (worker) => {
          this.worker = worker;
        },
      ),
      dataTypes: ["decoded"],
      loadWorkerModule: () => import("./workers/audioDecoder.worker?worker"),
      // dataTypes で "decoded" のみを受け取るため、種別の分岐は不要
      handleWorkerData: (response) => {
        const message = response as AudioDecoderWorkerData;
        this.callbacks.output({
          data: message.data,
          timestampMicroseconds: message.timestampMicroseconds,
        });
      },
      notifyError: (error) => this.callbacks.error(error),
    });
  }

  private configureDirect(config: AudioDecoderConfig): void {
    // 旧世代の出力が新世代の入力記録を消費しないよう、callback は同じ記録を捕捉する。
    const timestamps = audioDecoderTimestampsForConfig(config);
    this.timestamps = timestamps;
    this.decoder = replaceCodec(
      this.decoder,
      new AudioDecoder({
        output: (audioData: AudioData) => {
          // 波形は複製せず、復号器の timestamp も書き換えない。入力の媒体時刻は
          // 付加値として別に渡す
          this.callbacks.output({
            data: audioData,
            timestampMicroseconds: timestamps.resolveTimestamp(audioData),
          });
        },
        error: (error: DOMException) => {
          this.callbacks.error(new Error(error.message));
        },
      }),
    );

    this.decoder.configure(config);
  }

  /**
   * デコーダーの状態を取得する
   */
  get state(): string {
    return codecStateLabel(this.useWorker, this.configured, this.decoder);
  }

  /**
   * エンコードされたオーディオチャンクをデコードする
   *
   * LOC (draft-ietf-moq-loc-05 §2.2、§6.1 Table 1) は Object に再生長を運ばないため、chunk には
   * duration を載せない。W3C WebCodecs (Working Draft 2026-11-09) 8.1.2 Constructors は
   * duration を省略した EncodedAudioChunk の duration を null とする。AudioData.duration は
   * chunk の duration ではなく、復号結果のフレーム数とサンプルレートから求まる
   * (同 9.2.3 Attributes)。どちらの仕様も草案であり将来変更され得る。
   */
  decode(data: Uint8Array, type: "key" | "delta", timestamp: number | null): void {
    if (!this.configured) {
      warnCodecNotConfigured("AudioDecoderWrapper");
      return;
    }

    // 公開中の最新世代に送る (待機中の未公開世代には送らない)。
    // 再 configure() 待機中は旧公開が受け、公開切り替え後に新世代へ切り替わる。
    if (this.useWorker && this.worker) {
      // SharedArrayBuffer のビューも、transfer できる独立した ArrayBuffer へコピーする。
      const buffer = Uint8Array.from(data).buffer;
      this.worker.postMessage(
        {
          type: "decode",
          data: buffer,
          chunkType: type,
          timestamp,
        } satisfies AudioDecoderWorkerDecodeRequest,
        [buffer],
      );
    } else if (isCodecConfigured(this.decoder)) {
      const chunk = new EncodedAudioChunk({
        type,
        timestamp: timestamp ?? 0,
        data,
      });
      try {
        this.timestamps.submit(timestamp);
        this.decoder.decode(chunk);
      } catch (error) {
        this.timestamps.rejectLast();
        this.callbacks.error(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  /**
   * デコーダーを閉じる
   */
  close(): void {
    // 待機中の configure 世代を無効化する。
    // 遅延成功した旧世代は破棄・reject される (中断扱い)。
    this.generationTracker.invalidateAll();
    if (this.useWorker && this.worker) {
      const closing = this.worker;
      this.worker = null;
      disposeWorker(closing);
    } else if (this.decoder) {
      closeCodecQuiet(this.decoder);
      this.decoder = null;
    }
    this.configured = false;
  }
}
