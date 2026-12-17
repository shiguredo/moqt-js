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
  // 直近に configure() へ渡した設定。追いつきと復帰の作り直し (reset) で使い回す
  private lastConfig: AudioDecoderConfig | null = null;
  // configure() 発行ごとの世代管理 (並行 configure の所有権分離用)
  private readonly generationTracker = new ConfigureGenerationTracker();
  // configure / reset の発行ごとの世代。await を挟んだ完了が新しい構成を上書きしない
  private configureGeneration = 0;
  // 直接復号の復号器インスタンスの世代。差し替え後の旧世代の出力とエラーを捨てる
  private decoderGeneration = 0;
  // 作り直しの進行中。構成済みでない間の decode() を、設定漏れの警告なしで捨てる
  private reconfiguring = false;

  constructor(useWorker: boolean, callbacks: AudioDecoderWrapperCallbacks) {
    this.useWorker = useWorker;
    this.callbacks = callbacks;
  }

  /**
   * デコーダーを設定する
   *
   * codec 種別から LOC 用の設定を組み立て、configureConfig() に委譲する。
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
    return this.configureConfig(config);
  }

  /**
   * 任意の WebCodecs 設定でデコーダーを設定する
   *
   * LOCMAF 再生のように CMSF catalog の完全な codec 文字列と CMAF Header の description を
   * そのまま AudioDecoderConfig として渡す経路で使う。渡された設定は codec 文字列や
   * description を補正せず、Worker / 直接実行の configure へそのまま渡す。
   * 世代管理と reconfiguring の扱いは configure() と共通である。
   */
  async configureConfig(config: AudioDecoderConfig): Promise<void> {
    this.lastConfig = config;
    const generation = ++this.configureGeneration;
    this.reconfiguring = false;
    if (this.useWorker) {
      await this.configureWorker(config);
    } else {
      this.configureDirect(config);
    }
    // await の間に閉じた / 新しい構成に追い越された場合は、古い完了で状態を戻さない
    if (generation === this.configureGeneration) {
      this.configured = true;
    }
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
   * 復号器のエラー後の復帰でも使う。WebCodecs の `AudioDecoder` はエラーで `closed` に
   * なり、以後の `decode()` を復号しないため、同じ設定で作り直すまで音は戻らない。
   *
   * 設定は `configure()` に渡されたものを使い回す (`configure()` が毎回新しい設定で
   * 呼ばれるため、最後の設定が使いたい設定である)。まだ構成していなければ何もしない。
   *
   * 作り直しの間は `configured` を false にして、構成済みとして入力を渡さない。成功した
   * ときだけ true に戻す。失敗時は throw する (呼び出し側が onError やログへ流す)。await の
   * 間に閉じた / 新しい構成に追い越された場合は、古い完了で状態を戻さない。
   */
  async reset(): Promise<void> {
    const config = this.lastConfig;
    if (config === null) {
      return;
    }
    const generation = ++this.configureGeneration;
    this.configured = false;
    this.reconfiguring = true;
    try {
      if (this.useWorker) {
        await this.configureWorker(config);
      } else {
        this.configureDirect(config);
      }
    } finally {
      if (generation === this.configureGeneration) {
        this.reconfiguring = false;
      }
    }
    if (generation === this.configureGeneration) {
      this.configured = true;
    }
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
    // 差し替え後に旧世代の callback が遅れて呼ばれても、新しい世代の状態を壊さない
    const generation = ++this.decoderGeneration;
    this.decoder = replaceCodec(
      this.decoder,
      new AudioDecoder({
        output: (audioData: AudioData) => {
          // 差し替え後の旧世代の出力は再生へ渡さず、AudioData の所有権だけ手放す
          if (generation !== this.decoderGeneration) {
            audioData.close();
            return;
          }
          // 波形は複製せず、復号器の timestamp も書き換えない。入力の媒体時刻は
          // 付加値として別に渡す
          this.callbacks.output({
            data: audioData,
            timestampMicroseconds: timestamps.resolveTimestamp(audioData),
          });
        },
        error: (error: DOMException) => {
          // 差し替え後の旧世代のエラーは、新しい世代の障害として通知しない
          if (generation !== this.decoderGeneration) {
            return;
          }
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
    // 作り直しの間に届いた入力は、どの復号器にも渡さず捨てる (設定漏れではない)
    if (this.reconfiguring) {
      return;
    }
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
    // 遅延成功した旧世代は破棄・reject される (中断扱い)。configureGeneration も進め、
    // 進行中の reset の完了で configured を戻さない
    this.generationTracker.invalidateAll();
    this.configureGeneration += 1;
    this.reconfiguring = false;
    // 閉じた後に届いた旧世代の出力とエラーも捨てる
    this.decoderGeneration += 1;
    // 閉じた後に作り直さない (reset が最後の設定で復号器を再生成しない)
    this.lastConfig = null;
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
