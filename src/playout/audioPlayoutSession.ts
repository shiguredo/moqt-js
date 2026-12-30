/**
 * 復号した音声の再生の組み立て (時間軸への記録・目標の決定・予約・計器への記録)
 *
 * 受信した復号済みの音声 (`AudioData`) と、その音の TIMESTAMP の種類 (壁時計かメディア時刻か)
 * を入れると、共有の時間軸 (`src/playout/timeline.ts`) への記録から
 * `AudioPlayoutScheduler` での予約、計器 (`src/playout/audioPlayoutTimingStats.ts`) への記録までを
 * 行う。鳴らす時刻の目標は、時間軸が決めた表示時刻と `AudioClockBridge` の対応から求める。
 *
 * 同じ組み立てを `src/createMediaSubscriber.ts` (ライブラリ) と
 * `devtools/src/hooks/useSubscriber.ts` (devtools) が別々に持つと、到着基準の遅れ・
 * 出力時計の観測・計器の修正を 2 か所へ入れる必要があり、片方だけを直すと挙動がずれる。
 * 組み立てはここ 1 か所に置き、両方がこれを使う。
 *
 * ブラウザ依存 (Web Audio の `AudioContext` とその時計) は `AudioPlayoutOutput` として
 * 注入する。`AudioContext` の時計と `performance.now()` の対応は既存の `AudioClockBridge` を
 * 境界に使う。予約の計算は実クラスの単体テストで、出力との結合は実ブラウザで検証する。
 * 呼び出し側が devtools 固有の判断 (relay の cache から追いつく途中の音を
 * 鳴らさない、音声だけを購読している、再生の有効・無効、UI への反映) を持つ。
 *
 * 内部実装である (src/index.ts からは公開していない)。公開 API は再生の入口
 * (`MediaPlayout`) である。docs/ARCHITECTURE.md の「音声の再生の組み立て」を
 * 参照。
 */

import type { PlayoutTimestampKind } from "./decodeInputTimestamps";
import {
  AUDIO_PLAYOUT_PUSH_START_LEAD_SECONDS,
  AUDIO_PLAYOUT_STRETCH_MIN_SECONDS,
  AudioClockBridge,
  AudioPlayoutScheduler,
  arrivalPlayoutDelaySeconds,
  type AudioPlayoutDecision,
} from "./audioPlayout";
import { AUDIO_JITTER_BUFFER_DECODE_LEAD_MS } from "./audioJitterBuffer";
import { smoothSpliceHead } from "../audioSpliceFade";
import { isTimeStretchAvailable, stretchForPlayout, type AudioSamples } from "./audioTimeStretch";
import type {
  AudioPlayoutTimingStats,
  MediaPlayoutDrainOptions,
  MediaPlayoutDrainStats,
} from "./audioPlayoutTimingStats";
import { AudioReceiveCatchUp } from "./audioReceiveCatchUp";
import { AudioOutputRenderer, type AudioRenderedPositionReport } from "./audioOutputRenderer";
import {
  AUDIO_OUTPUT_HISTORY_MS,
  AudioOutputSync,
  type AudioOutputMediaPosition,
} from "./audioOutputSync";
import type { AudioRenderPresentation } from "./audioRenderQueue";
import {
  AudioReservationOrder,
  type AudioRecoverySuccessor,
  type AudioReservationPlacement,
  type OrderedAudioMedia,
} from "./audioReservationOrder";
import { AUDIO_PLAYOUT_DELAY_FLOOR_MS, type PlayoutTimeline } from "./timeline";
import type { Location } from "../message/types";

/** フレーム長の半分以上の媒体欠落は、予約が連続していても実音の継ぎ目を接続する。 */
const MEDIA_GAP_SPLICE_FRAME_RATIO = 0.5;

/**
 * Web Audio のうち、音声の再生で使う部分
 *
 * `AudioContext` の実物をそのまま渡せる (必要なメソッドだけを持つ構造の型である)。
 * 出力を使うテストでも実際の AudioContext を渡す。
 */
export interface AudioPlayoutContext {
  /** `AudioContext.currentTime` (秒)。予約の基準であり、時計の対応を作るのにも使う */
  readonly currentTime: number;
  /**
   * `AudioContext` のサンプルレート (Hz)
   *
   * 復号フレーム (`AudioData`) のレートと違うときは、出力側で連続した PCM として
   * レート変換する。入力と出力の条件は `recordSampleRate` へ記録する。
   */
  readonly sampleRate: number;
  /**
   * `AudioContext.getOutputTimestamp()`
   *
   * まだ音を出していない / 再開直後で performanceTime が 0 のときは対応を作らない
   * (内部の `AudioClockBridge` が判定する)
   */
  getOutputTimestamp(): AudioTimestamp;
}

/**
 * 音声を鳴らす先
 *
 * `AudioContext` と、予約した音を繋ぐ出力 (`MediaStreamAudioDestinationNode` など) の組。
 * ブラウザ依存 (Web Audio) はこの境界に閉じ込める。まだ `AudioContext` が無い
 * (音声を再生しない) ときは null を渡す。
 */
export interface AudioPlayoutOutput {
  readonly context: AudioPlayoutContext;
  readonly destination: AudioNode;
}

/** 時計を取り直す境界では、旧出力の観測を捨てた後で復号の到着を同期へ渡す。 */
export function updateAudioOutputClock(
  clock: AudioClockBridge,
  timeline: PlayoutTimeline,
  outputSync: AudioOutputSync | null,
  timestamp: AudioTimestamp,
  currentTime: number,
  nowMs: number,
  sampleRate: number,
  wallClockTimestamp: number | null = null,
): void {
  const observation = clock.observeOutputTimestamp(timestamp, currentTime, nowMs);
  if (observation.invalidate) {
    outputSync?.clear(Math.ceil(currentTime * sampleRate));
    timeline.discardAudioOutputObservations();
  }
  // 古い予算で新しい基準差を判定すると、共有解除の保持が残り、後から予算を戻しても解けない。
  if (wallClockTimestamp !== null)
    timeline.observe("audio", performance.timeOrigin + nowMs, wallClockTimestamp);
  if (observation.recordLead) {
    const outputSeconds = clock.toAudioSeconds(nowMs) ?? currentTime;
    timeline.observeAudioOutputLead(
      (currentTime + AUDIO_PLAYOUT_PUSH_START_LEAD_SECONDS - outputSeconds) * 1000,
      performance.timeOrigin + nowMs,
    );
  }
}

/**
 * 1 回の描画報告から、実音の提示実績と、実音と補間を区別した描画位置を記録する。
 *
 * 時計の観測と鮮度の判定は呼び出し側が同じ `nowMs` で 1 回だけ行い、この関数は
 * その観測をそのまま使う。実績と位置は別の条件で採否を決める。
 */
export function recordRenderedPosition(
  clock: AudioClockBridge,
  timeline: PlayoutTimeline,
  outputSync: AudioOutputSync | null,
  report: AudioRenderedPositionReport,
  nowMs: number,
): void {
  const { sample, spans } = report;
  if (!clock.hasFreshOutputClock(nowMs)) return;
  const epoch = timeline.audioPresentationEpoch;
  if (
    sample !== undefined &&
    sample.epoch === epoch &&
    clock.hasFreshOutputClock(nowMs, sample.contextTimeSeconds)
  ) {
    const presentedMs = clock.toPerformanceMs(sample.contextTimeSeconds);
    if (presentedMs !== null)
      timeline.recordPresentation(
        "audio",
        sample.timestampMicroseconds,
        BigInt(Math.round((performance.timeOrigin + presentedMs) * 1_000)),
        BigInt(Math.round((performance.timeOrigin + sample.targetPerformanceMs) * 1_000)),
      );
  }
  // 再基準化の境界では、提示サンプルと媒体の範囲が別の世代を示し得る。範囲は個別に選ぶ。
  if (spans !== undefined) outputSync?.record(spans, epoch);
}

/** 未観測の currentTime や壁時計の経過を、出力済みの位置として採らない。 */
export function audioDrainPositionMs(
  timestamp: AudioTimestamp,
  currentTimeSeconds: number,
  lastPositionMs: number,
): number {
  const contextTime = timestamp.contextTime ?? -1;
  const performanceTime = timestamp.performanceTime ?? 0;
  return Number.isFinite(contextTime) &&
    contextTime >= 0 &&
    contextTime <= currentTimeSeconds &&
    Number.isFinite(performanceTime) &&
    performanceTime > 0
    ? Math.max(lastPositionMs, contextTime * 1_000)
    : lastPositionMs;
}

/** 停止時に予約済みの音を鳴らし切るとき、最後の予約の終わりに足す余裕 (ミリ秒) */
export const AUDIO_PLAYOUT_DRAIN_MARGIN_MS = 100;

/** 通常の停止 (購読の stop) で drain を待つ上限 (ミリ秒) */
export const AUDIO_PLAYOUT_DRAIN_MAX_MS = 300;

/**
 * 終端の停止 (close / ピア起点の close) で drain を待つ上限 (ミリ秒)
 *
 * 終端は利用者やピアが再生を終える操作であり、エラー後の後始末でも通る。通常の停止より
 * 短くして、後始末が長くブロックしないようにする。この時間で鳴らし切れなかった分だけが
 * `missedByReason.stopped` に残る
 */
export const AUDIO_PLAYOUT_DRAIN_CLOSE_MAX_MS = 150;

/** drain の待ち合わせで残りの予約を確認する間隔 (ミリ秒) */
export const AUDIO_PLAYOUT_DRAIN_POLL_MS = 25;

/**
 * drain の待ちを終えたとみなす許容誤差 (ミリ秒)
 *
 * 実時計 (`performance.now()`) の大きな値へポーリング間隔を足すと、浮動小数点の
 * 丸めで残り時間が 0 よりごくわずかに大きいまま時計が進まなくなる (例: 上限 300 ms
 * に対して 299.99999999999994 ms)。そのままでは待ちループが終わらず、ワーカーが
 * 止まる。この誤差以内なら待ち終えたものとして扱う
 */
const AUDIO_PLAYOUT_DRAIN_WAIT_EPSILON_MS = 1e-6;

/** 指定した時間だけ待つ (drain の待ち合わせで使う) */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** 復号した音 1 つ分の再生の依頼 */
export interface AudioPlayoutRequest {
  /**
   * 復号した音
   *
   * 所有権は呼び出し側に残る (この中では `close()` しない)
   */
  readonly data: AudioData;
  /**
   * 音の TIMESTAMP の種類
   *
   * `wallClock` のときだけ、共有の時間軸へ記録して目標の開始時刻を決める
   */
  readonly timestampKind: PlayoutTimestampKind;
  /**
   * 復号層が復元した元の媒体時刻 (マイクロ秒)。省略したときは `data.timestamp` を使う
   *
   * 復号器が付けた `AudioData.timestamp` は、パケットの欠落や順序の逆転のあとに元の媒体時刻
   * からずれることがある。復号層は波形を複製せず、対応表から戻した元の媒体時刻を sidecar と
   * して返す (`src/codec/AudioDecoder.ts`)。この値があるときは、予約順・時間軸の観測・
   * 追いつきの判定・描画位置の通知のすべてでこの値を使う。0 は有効な媒体時刻であり、
   * 省略と区別する。
   */
  readonly mediaTimestampMicroseconds?: number;
  /** 対応する Object の位置を引けた場合、TIMESTAMP の段差と配送順の逆転を区別する。 */
  readonly location: Location | null;
  /** 同じ時刻に複数の入力が対応する音は、順序や壁時計の観測に使わない。 */
  readonly ambiguousTimestamp: boolean;
  /**
   * 受信の入口で測った入力の遅れ (ミリ秒)。測れないときは null / 省略
   *
   * Object の到着の壁時計 - LOC TIMESTAMP である。受信側の追いつき (`catchUp`) が、出力の
   * 遅れからこの値と `intentionalDelayMs` を引いた「復号が足している遅れ」で復号器の
   * 作り直しを決めるために使う (src/playout/audioReceiveCatchUp.ts の先頭のコメントを
   * 参照)。経路が遅いだけの状態
   * (入力の遅れも出力の遅れも同じだけ上がる) では作り直さず、受信側が溜めたまま戻らない
   * 状態 (入力の遅れは健全で出力の遅れだけが大きい) で作り直す。
   *
   * TIMESTAMP が無い / Timescale がある (メディア時刻である) 音では測れないため、呼び出し
   * 側が null を渡す。省略したときは出力の遅れだけを使う (入力の遅れを導入する前と同じ挙動)
   */
  readonly inputLagMs?: number | null;
  /**
   * 意図した復号前の遅延 (ミリ秒)。省略したときは 0
   *
   * 購読側が `MediaSubscriberOptions.preDecodeDelayMs` で復号を意図的に遅らせているとき、
   * その分は復号器に溜まった遅れではない。受信側の追いつきは、出力の遅れから入力の遅れと
   * この値を引いた「復号が足している遅れ」で復号器の作り直しを決める
   */
  readonly intentionalDelayMs?: number;
  /** パケットレベル jitter buffer から復号へ渡した音か。到着の観測をパケット側で行う */
  readonly packetBuffered?: boolean;
  /** 音声と映像で共有する表示時刻の時間軸 */
  readonly timeline: PlayoutTimeline;
  /**
   * 時間軸を使って鳴らすか (jitter buffer が有効なとき)
   *
   * false のときは共有の時間軸へ記録せず、到着基準で並べる (目標の開始時刻も使わない)。
   * jitter buffer が無効な購読では映像も時間軸へ記録しないため、音声だけを目標へ合わせると
   * 映像とずれる
   */
  readonly useTimeline: boolean;
  /**
   * 目標の開始時刻を守るか (揃える相手がいるか)
   *
   * false のとき (音声だけを購読していて揃える相手がいないとき、jitter buffer が無効な
   * とき) は、鳴らす時刻を過ぎて届いた音は基準を取り直して鳴らす。目標の開始時刻を
   * 決められなかったときも到着基準になる (結果は同じ)
   */
  readonly enforceTarget: boolean;
  /** 鳴らす先。出力を構成していない場合は MediaPlayout からこの処理を呼ばない。 */
  readonly output: AudioPlayoutOutput;
}

/**
 * 復号した音 1 つ分の再生の結果
 *
 * 計器への記録 (鳴るはずの時刻・鳴り始める時刻・鳴らなかった量) はこのクラスが済ませている。
 *
 * `catchUpStarted` が true のときは、受信側の追いつきを始めているため、呼び出し側は復号器を
 * 作り直す (`AudioDecoderWrapper.reset()`)。復号器の中に溜まった古い音は、鳴らさずに捨てる
 * だけでは減らないためである。鳴らす音は捨てない (音を飛ばすのは復号器であり、飛んだ分は
 * `AudioPlayoutSession.catchUp` の観測値に出る)。詳しい根拠は src/playout/audioReceiveCatchUp.ts の
 * 先頭のコメントを参照
 */
export type AudioPlayoutResult =
  | {
      /** 鳴らすと決めて Worklet へ送った。差し込みは描画側で拒否されることがある。 */
      readonly status: "played";
      /** この音の予約で基準を取り直したか (`AudioPlayoutScheduler.rebases` が増えたか) */
      readonly rebased: boolean;
      /** 受信側の追いつきを始めたか (`catchUpStarted` の説明を参照) */
      readonly catchUpStarted: boolean;
    }
  | {
      /** 予約上限を超えるか、古い媒体を差し込めずに捨てた */
      readonly status: "dropped";
      /** この音の予約で基準を取り直したか (捨てる判断と基準の取り直しは同時に起きない) */
      readonly rebased: boolean;
      /** 捨てた理由 */
      readonly reason: "backlog" | "staleMedia";
      /** 受信側の追いつきを始めたか (`catchUpStarted` の説明を参照) */
      readonly catchUpStarted: boolean;
    }
  | {
      /** 鳴らす準備の途中で失敗した (計器には「鳴らなかった」として記録済み) */
      readonly status: "error";
      /** この音の予約で基準を取り直したか */
      readonly rebased: boolean;
      /** 受信側の追いつきを始めたか (`catchUpStarted` の説明を参照) */
      readonly catchUpStarted: boolean;
      /** 失敗の内容。呼び出し側が onError やログへ流す */
      readonly error: Error;
    };

interface PlayoutTiming {
  readonly arrivalMs: number;
  readonly targetMs: number | null;
  readonly durationSeconds: number;
}

/** `AudioPlayoutSession` の設定 */
export interface AudioPlayoutSessionOptions {
  /** 音声の待ち時間の下限 (ミリ秒)。公開入口で検証済みの値を渡す。 */
  readonly minDelayMs?: number;
  /** 鳴らした音と鳴らなかった音の記録の入れ先 (計器) */
  readonly timing: AudioPlayoutTimingStats;
  /** 直接出力に限り、描画した音の媒体位置を観測する。 */
  readonly trackOutputPosition?: boolean;
}

/**
 * 復号した音声の再生
 *
 * 1 つの音声の購読 (または再生) に対して 1 つ作る。`AudioContext` を作り直すときは
 * `reset()` で基準を消してから使い続ける (作り直すたびに作り直してもよい)。
 */
export class AudioPlayoutSession {
  /**
   * 鳴らす時刻の予約。基準を取り直した回数と捨てた音の数を読む
   *
   * 検証 (基準の取り直しと捨ての数を直接駆動する) と統計 (`AudioReceiverStats`) が読む
   */
  readonly playout: AudioPlayoutScheduler;
  /**
   * `AudioContext` の時計と `performance.now()` の対応
   *
   * 同期の推定 (`AvSyncStats.audioClockFallback`) が読む
   */
  readonly clock: AudioClockBridge;
  /**
   * 受信側の音声の追いつきの判定と観測 (src/playout/audioReceiveCatchUp.ts)
   *
   * 復号の出力が送られた TIMESTAMP から遅れ続けたときに、復号器を作り直して live へ戻す。
   * 作り直しそのものは、結果 (`AudioPlayoutResult.catchUpStarted`) を受けた呼び出し側が行う
   * (復号器を持っているのは呼び出し側である)。表示とテスト用 API は `snapshot()` を読む
   */
  readonly catchUp: AudioReceiveCatchUp;
  /** 鳴らした音と鳴らなかった音の記録の入れ先 (計器) */
  private readonly timing: AudioPlayoutTimingStats;
  private readonly reservations = new AudioReservationOrder();
  // 直前に鳴らした音のサンプルとサンプルレート。欠落した区間の補間を作るために保持する
  private previousChannels: AudioSamples[] | null = null;
  // パケットの長さに依存せず周期を解析するための、連続した実音の末尾 30 ms。
  private stretchHistory: AudioSamples[] = [];
  private previousSampleRate = 0;
  // 媒体の欠落が遅れたキューに吸収された場合も、非連続な波形だけを接続する。
  private previousMediaEndTimestampMicros: number | null = null;
  private renderer: AudioOutputRenderer | null = null;
  private outputSync: AudioOutputSync | null = null;
  private readonly trackOutputPosition: boolean;
  private presentationTimeline: PlayoutTimeline | null = null;
  private lastRenderEndSeconds = 0;
  private lastDrainPositionMs = 0;
  private nextRepairId = 1;
  private draining = false;
  // パケットレベル jitter buffer が時間軸へ到着を記録しているか
  private packetTimeline = false;
  // 共有の推定値と、実際に使った予約の深さを計器で混同しない。
  private readonly minDelayMs: number;
  private targetDelayValueMs: number;

  get targetDelayMs(): number {
    return this.targetDelayValueMs;
  }

  /** パケットレベル jitter buffer が時間軸へ到着を記録する。順序回復の締切計算にも使う */
  enablePacketTimeline(): void {
    this.packetTimeline = true;
  }

  constructor(options: AudioPlayoutSessionOptions) {
    this.minDelayMs = options.minDelayMs ?? AUDIO_PLAYOUT_DELAY_FLOOR_MS;
    this.targetDelayValueMs = this.minDelayMs;
    this.timing = options.timing;
    this.trackOutputPosition = options.trackOutputPosition ?? false;
    // 実投入の直前に時計を読み直すため、計画も同じ配送余裕を使う。
    // 別の 10 ms を予算へ足すと、直接出力でも不要な待ちが常に残る。
    this.playout = new AudioPlayoutScheduler({
      minLeadSeconds: AUDIO_PLAYOUT_PUSH_START_LEAD_SECONDS,
    });
    this.clock = new AudioClockBridge();
    this.catchUp = new AudioReceiveCatchUp();
  }

  /** 時計の観測を済ませた音を予約する。実際に投入した長さの確定は PCM の加工後に行う。 */
  scheduleAudio(
    request: Pick<
      AudioPlayoutRequest,
      "timeline" | "useTimeline" | "enforceTarget" | "timestampKind"
    >,
    { arrivalMs, targetMs, durationSeconds }: PlayoutTiming,
    contextNowSeconds: number,
    mediaTimestamp: number | null,
  ): AudioPlayoutDecision {
    const targetStartSeconds = targetMs === null ? null : this.clock.toAudioSeconds(targetMs);
    // AudioContext の時計は出力バッファの分だけ進んでいる。到着基準の遅れは今の currentTime
    // ではなく、到着した時点で聞こえていた位置から数える。
    const arrivalSeconds = this.clock.toAudioSeconds(arrivalMs) ?? contextNowSeconds;
    const playoutDelaySeconds =
      Math.max(request.timeline.playoutDelayMs ?? this.minDelayMs, this.minDelayMs) / 1_000;
    // 映像と揃えるときの代替予算は、時計のずれを長い待ちに変えないよう上限を設ける。
    // 音声単独なら、映像との時刻差を含まない反復遅着の推定で深さを決められる。
    const adaptiveArrival =
      request.useTimeline &&
      !request.enforceTarget &&
      request.timestampKind === "wallClock" &&
      mediaTimestamp !== null;
    const arrivalDelaySeconds = request.enforceTarget
      ? arrivalPlayoutDelaySeconds(playoutDelaySeconds, this.minDelayMs)
      : (adaptiveArrival ? request.timeline.audioOnlyDelayMs : this.minDelayMs) / 1_000;
    const enforceTarget = request.enforceTarget && targetStartSeconds !== null;
    this.targetDelayValueMs = (enforceTarget ? playoutDelaySeconds : arrivalDelaySeconds) * 1_000;
    return this.playout.schedule(contextNowSeconds, mediaTimestamp, durationSeconds, {
      targetStartSeconds,
      holdCompression:
        (enforceTarget || adaptiveArrival) && request.timeline.awaitingAudioBurstRepeat,
      // 低遅延の指定より大きい不感帯で、停止後の余分な待ちを固定しない。
      // 学習が揃う前も指定下限の半分までとし、5 ms 未満の常時加工は避ける。
      stretchMinSeconds: request.timeline.compressionDeadbandSeconds(
        Math.min(AUDIO_PLAYOUT_STRETCH_MIN_SECONDS, Math.max(0.005, this.minDelayMs / 2_000)),
      ),
      arrivalSeconds,
      enforceTarget,
      delaySeconds: playoutDelaySeconds,
      arrivalDelaySeconds,
      bufferedJitterSeconds: adaptiveArrival ? request.timeline.bufferedAudioJitterMs / 1_000 : 0,
      presentationDelaySeconds:
        (request.timeline.presentationExtraDelayMs ?? this.minDelayMs) / 1_000,
    });
  }

  /**
   * 復号した音を鳴らす
   *
   * 到着 (復号の出力を受け取った) 時刻から、時間軸へ記録し、目標の開始時刻を決め、
   * `AudioContext` の秒へ予約し、計器へ記録する。鳴らなかった音は理由と長さを計器へ残す。
   * 併せて受信側の追いつきを判定する (`AudioPlayoutResult.catchUpStarted`)。
   * 失敗しても throw せず、結果 (`status: "error"`) で返す (呼び出し側が onError や
   * ログへ流す)。`AudioData` は閉じない。
   *
   * @param request - 復号した音と、その音の TIMESTAMP の種類、鳴らす先
   * @returns 予約した / 捨てた / 失敗したの別
   */
  handleDecodedAudio(request: AudioPlayoutRequest): AudioPlayoutResult {
    const output = request.output;
    const { context } = output;
    const data = request.data;
    // 鳴らすと決めたが鳴らし始める前に失敗した音を数えるための状態。失敗はこれまで
    // onError にしか現れず、鳴らなかった量として数えられていなかった
    let planned: PlayoutTiming | null = null;
    let played = false;
    // この音で受信側の追いつきを始めたか (呼び出し側が復号器を作り直すきっかけにする)
    let catchUpStarted = false;
    // 基準を取り直したかをこの音の前後で比べる (呼び出し側が回数として数える)
    const rebasesBefore = this.playout.rebases;

    try {
      const numberOfChannels = data.numberOfChannels;
      const sampleRate = data.sampleRate;
      const numberOfFrames = data.numberOfFrames;
      // close 済みの AudioData は各寸法が 0 になる。0 / 0 の長さを予約へ渡すと
      // 終端と計器が NaN になり、後続の正常な音も再生できなくなる。時間軸・予約の
      // 副作用より前に拒否し、長さが不明な失敗として件数だけを記録する。
      if (!(numberOfChannels > 0 && sampleRate > 0 && numberOfFrames > 0)) {
        planned = { arrivalMs: performance.now(), targetMs: null, durationSeconds: 0 };
        throw new Error("AudioData must be open and contain audio frames");
      }
      // 出力側のレート変換を調べるため、復号フレームと Context のレートを残す。
      if (Number.isFinite(context.sampleRate) && context.sampleRate > 0) {
        this.timing.recordSampleRate(context.sampleRate, sampleRate);
      }
      const durationSeconds = numberOfFrames / sampleRate;
      // 周期に基づく伸縮を使えない復号レートを数える。微小な速度補正と出力側の補間は別に行う。
      if (!isTimeStretchAvailable(sampleRate)) {
        this.timing.recordStretchUnavailable();
      }
      // 到着 (復号の出力を受け取った) 時刻。時間軸への記録と観測値の両方に同じ値を使う
      const arrivalMs = performance.now();
      planned = { arrivalMs, targetMs: null, durationSeconds };
      const renderer = this.getRenderer(output);
      renderer.assertReady();

      // 復号層が元の媒体時刻を返していればそちらを使う (省略時は復号器の時刻)。
      // 予約順・時間軸・追いつき・描画位置のすべてで同じ値を使う。0 は有効な媒体時刻であり、
      // `??` で省略と区別する
      const mediaTimestampMicroseconds = request.mediaTimestampMicroseconds ?? data.timestamp;
      const orderedMedia = this.getOrderedMedia(
        request,
        mediaTimestampMicroseconds,
        durationSeconds,
        sampleRate,
        numberOfChannels,
      );
      // メディア時刻 (TIMESCALE あり) と TIMESTAMP 無しの音は映像の表示時刻と対応しない。
      const wallClockTimestamp =
        orderedMedia?.kind === "wallClock" ? orderedMedia.timestampMicroseconds : null;
      const placement = this.planReservation(
        orderedMedia,
        context.currentTime + AUDIO_PLAYOUT_PUSH_START_LEAD_SECONDS,
        request.timeline,
        arrivalMs,
      );
      if (placement.kind !== "append") {
        planned = {
          arrivalMs,
          targetMs:
            wallClockTimestamp === null
              ? null
              : request.timeline.presentationPerformanceMs("audio", wallClockTimestamp),
          durationSeconds,
        };
        return this.playReorderedAudio(placement, renderer, request, planned, wallClockTimestamp);
      }

      const channels = this.copyChannels(data);
      // 受信側の追いつき。復号の出力が送られた TIMESTAMP から遅れ続けたら、復号器を作り直して
      // live へ戻す (src/playout/audioReceiveCatchUp.ts)。ここでは作り直すかどうかだけを決め、鳴らす
      // 音は捨てない (捨てても復号器の中の分は減らない)。壁時計の TIMESTAMP を持つ音でだけ
      // 測れる (メディア時刻は壁時計と対応しない)
      //
      // 後から届いた復旧の分を推定から除く案は、TIMESTAMP の古さでも位置の順序でも
      // 改善しなかった (docs/archive/playout/AUDIO_PLAYOUT_LATENCY.md)
      if (wallClockTimestamp !== null) {
        // パケットレベル jitter buffer が意図的に待たせた分は復号器の遅れではない。
        // 出力の遅れから jitter buffer の予算を引いた残りを復号器の遅れとして観測する
        const rawLagMs = performance.timeOrigin + arrivalMs - wallClockTimestamp / 1_000;
        const bufferedDelayMs =
          request.packetBuffered === true
            ? (request.timeline.playoutDelayMs ?? this.minDelayMs)
            : 0;
        catchUpStarted = this.catchUp.observe({
          nowMs: arrivalMs,
          lagMs: Math.max(0, rawLagMs - bufferedDelayMs),
          // 復号が足している遅れ (出力の遅れ - 入力の遅れ - 意図した遅延) で作り直しを
          // 決める。入力の遅れは呼び出し側が Object の到着時点で測り、復号の出力で引いて
          // ここへ渡す。
          // 測れないとき (TIMESTAMP が無い、Timescale がある、対応が引けない) は null に
          // なっており、そのときは出力の遅れだけを使う
          inputLagMs: request.inputLagMs ?? null,
          // 意図した復号前の遅延は復号器に溜まった遅れではない。追いつきの判定から差し引く
          intentionalDelayMs: request.intentionalDelayMs ?? 0,
          durationMs: durationSeconds * 1_000,
          timestampMicros: wallClockTimestamp,
        }).rebuildDecoder;
      }

      this.updateOutputClock(
        context,
        request.timeline,
        arrivalMs,
        request.packetBuffered === true ? null : wallClockTimestamp,
      );
      const targetMs =
        wallClockTimestamp === null
          ? null
          : request.timeline.presentationPerformanceMs("audio", wallClockTimestamp);
      // 予約に使う今の時刻 (`AudioContext.currentTime`)。鳴り始める時刻を performance 軸へ
      // 換算するときの基準にも使う
      const contextNowSeconds = context.currentTime;
      // 対応が曖昧なラベルから、到着順の予約に新たな穴を作らない。
      const mediaTimestamp = request.ambiguousTimestamp ? null : mediaTimestampMicroseconds;
      const timing = { arrivalMs, targetMs, durationSeconds };
      const decision = this.scheduleAudio(request, timing, contextNowSeconds, mediaTimestamp);
      if (decision.kind === "drop") {
        // 鳴らさなかった音を、理由と長さと一緒に数える。累積のカウンタ (`playoutDrops`) は
        // 件数しか持たず、何ミリ秒分の音が鳴らなかったかが分からない
        const missedAtMs = performance.now();
        this.timing.recordMiss({
          atMs: missedAtMs,
          reason: "backlog",
          durationMs: durationSeconds * 1_000,
          targetMs,
          arrivalMs,
        });
        return { status: "dropped", rebased: false, reason: "backlog", catchUpStarted };
      }
      // 鳴らすと決めたが、鳴らし始める前に失敗したら数える (catch 句)
      planned = timing;
      // 時間圧縮・補間・フェードを行い、実際に鳴らすバッファを予約する
      this.presentationTimeline = request.timeline;
      const playResult = this.playSound(
        output,
        decision,
        data,
        channels,
        mediaTimestamp,
        targetMs !== null && wallClockTimestamp !== null
          ? {
              epoch: request.timeline.audioPresentationEpoch,
              timestampMicroseconds: wallClockTimestamp,
              targetPerformanceMs: targetMs,
            }
          : undefined,
      );
      this.playout.commit(decision, {
        startAt: playResult.startAtSeconds,
        playedSeconds: playResult.playedSeconds,
      });
      const mediaGapMs = this.reservations.commitAppend(
        orderedMedia === null
          ? null
          : { ...orderedMedia, epoch: request.timeline.audioPresentationEpoch },
        playResult.startAtSeconds,
        playResult.playedSeconds,
        decision.basis,
      );
      // 予約の空白は計画時点で測る。投入中に生じた押し直しと、後からの差し込みは別に数える。
      this.timing.recordReservationGap(mediaGapMs, decision.totalGapSeconds * 1_000);
      played = true;
      const rebased = this.playout.rebases !== rebasesBefore;
      // 鳴り始める時刻 (performance 軸)。開始を押し直したときは押し直した後の時刻を使う。
      // 時計の対応がまだ無いときは、予約に使った (performance.now(), currentTime) の組で
      // 換算する (`AudioClockBridge` の代用と同じ求め方)
      const startMs =
        this.clock.toPerformanceMs(playResult.startAtSeconds) ??
        arrivalMs + (playResult.startAtSeconds - contextNowSeconds) * 1_000;
      // 鳴らすと決めた音を記録する。長さは詰めた後 (実際に鳴る長さ) である
      this.timing.recordPlay(
        arrivalMs,
        targetMs,
        startMs,
        playResult.playedSeconds * 1_000,
        decision.basis,
        {
          startMs: playResult.startAtSeconds * 1_000,
          outputPositionMs: this.lastDrainPositionMs,
        },
      );
      if (
        !request.ambiguousTimestamp &&
        this.clock.hasFreshOutputClock(arrivalMs, playResult.startAtSeconds)
      ) {
        const presentedMs = this.clock.toPerformanceMs(playResult.startAtSeconds);
        if (presentedMs !== null)
          request.timeline.observeAudioArrivalDelay(
            decision.basis === "arrival" ? presentedMs - arrivalMs : null,
            performance.timeOrigin + arrivalMs,
          );
      }
      return { status: "played", rebased, catchUpStarted };
    } catch (error) {
      // 鳴らす準備の途中で失敗した音は、これまで onError にしか現れなかった
      if (planned !== null && !played) {
        this.timing.recordMiss({
          atMs: performance.now(),
          reason: "error",
          durationMs: planned.durationSeconds * 1_000,
          targetMs: planned.targetMs,
          arrivalMs: planned.arrivalMs,
        });
      }
      return {
        status: "error",
        rebased: this.playout.rebases !== rebasesBefore,
        catchUpStarted,
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  }

  /** 位置付きの壁時計 TIMESTAMP だけに、配送順と独立した段差の判定を渡す。 */
  private planReservation(
    media: OrderedAudioMedia | null,
    writableFromSeconds: number,
    timeline: PlayoutTimeline,
    arrivalMs: number,
  ): AudioReservationPlacement {
    const timestampDiscontinuity =
      media?.kind === "wallClock" &&
      media.location !== undefined &&
      timeline.hasTimestampDiscontinuity(
        "audio",
        performance.timeOrigin + arrivalMs,
        media.timestampMicroseconds,
      );
    return this.reservations.plan(media, writableFromSeconds, timestampDiscontinuity);
  }

  /** 可聴時点ではなく、実音の PCM がまだ予約可能な出力時計を締切に使う。 */
  missingAudioDecodeDeadline(
    output: AudioPlayoutOutput,
    timeline: PlayoutTimeline,
    preceding: Location,
    successor: AudioRecoverySuccessor,
  ): number | null {
    if (
      this.draining ||
      this.renderer?.output.context !== output.context ||
      this.renderer.output.destination !== output.destination ||
      output.destination.context.state !== "running"
    )
      return null;
    const nowMs = performance.now();
    if (
      successor.kind === "wallClock" &&
      timeline.hasTimestampDiscontinuity(
        "audio",
        performance.timeOrigin + nowMs,
        successor.timestampMicroseconds,
      )
    )
      return null;
    // 欠けた音の再生位置ではなく、その後続の再生位置を締切にする。欠けた音が再生位置を
    // 過ぎて届いても、その後続を媒体順に復号できれば、後続の PCM に差を残さない。
    const start = this.reservations.successorStartSeconds(preceding, {
      ...successor,
      epoch: timeline.audioPresentationEpoch,
    });
    if (start === null) {
      if (!this.packetTimeline || successor.kind !== "wallClock") return null;
      const targetMs = timeline.presentationPerformanceMs("audio", successor.timestampMicroseconds);
      if (targetMs === null) return null;
      // jitter buffer が後続を復号へ渡す時刻より前に、欠けた音を戻せる期限を返す
      const deadlineMs =
        targetMs -
        AUDIO_JITTER_BUFFER_DECODE_LEAD_MS -
        AUDIO_PLAYOUT_PUSH_START_LEAD_SECONDS * 1_000;
      return deadlineMs > nowMs ? deadlineMs : null;
    }
    // 予約の先行量 (3 ms) だけを引いた後続の再生位置を締切にする。欠けた Object の後着を
    // 1 ms でも長く待つため、復号のための追加の余裕は引かない。復号が数 ms 遅れた分は
    // 再生側の押し直しで吸収する。間に合うことは保証しない。
    const slackMs =
      (start - output.context.currentTime - AUDIO_PLAYOUT_PUSH_START_LEAD_SECONDS) * 1_000;
    return slackMs > 0 ? nowMs + slackMs : null;
  }

  /** 時間軸を使うときだけ、入力が確定した時刻を順序と同期の根拠にする。 */
  private getOrderedMedia(
    request: AudioPlayoutRequest,
    mediaTimestampMicroseconds: number,
    durationSeconds: number,
    sampleRate: number,
    channelCount: number,
  ): OrderedAudioMedia | null {
    if (!request.useTimeline || request.ambiguousTimestamp || request.timestampKind === "none")
      return null;
    return {
      kind: request.timestampKind,
      timestampMicroseconds: mediaTimestampMicroseconds,
      durationSeconds,
      sampleRate,
      channelCount,
      epoch: request.timeline.audioPresentationEpoch,
      location: request.location ?? undefined,
    };
  }

  /** 逆順の復号出力で到着分布や追いつきを学習せず、既に決まった空きだけを使う。 */
  private playReorderedAudio(
    placement: Exclude<AudioReservationPlacement, { kind: "append" }>,
    renderer: AudioOutputRenderer,
    request: AudioPlayoutRequest,
    timing: PlayoutTiming,
    wallClockTimestamp: number | null,
  ): AudioPlayoutResult {
    const { arrivalMs, targetMs, durationSeconds } = timing;
    if (placement.kind === "drop" || this.draining)
      return this.dropStaleMedia(arrivalMs, targetMs, durationSeconds);

    const { context } = renderer.output;
    const channels = this.copyChannels(request.data);
    this.updateOutputClock(context, request.timeline, arrivalMs);
    const contextNowSeconds = context.currentTime;
    if (contextNowSeconds + AUDIO_PLAYOUT_PUSH_START_LEAD_SECONDS > placement.startAtSeconds + 1e-9)
      return this.dropStaleMedia(arrivalMs, targetMs, durationSeconds);

    this.presentationTimeline = request.timeline;
    const repairId = this.nextRepairId++;
    renderer.enqueue(
      placement.startAtSeconds,
      channels,
      request.data.sampleRate,
      false,
      targetMs !== null && wallClockTimestamp !== null && this.trackOutputPosition
        ? {
            epoch: request.timeline.audioPresentationEpoch,
            timestampMicroseconds: wallClockTimestamp,
            targetPerformanceMs: targetMs,
            unmodified: true,
          }
        : undefined,
      repairId,
    );
    this.reservations.commitRepair(placement);
    this.timing.recordRepairScheduled(
      repairId,
      arrivalMs,
      targetMs,
      this.clock.toPerformanceMs(placement.startAtSeconds) ??
        arrivalMs + (placement.startAtSeconds - contextNowSeconds) * 1000,
      durationSeconds * 1000,
      placement.gap.basis,
      {
        startMs: placement.startAtSeconds * 1_000,
        outputPositionMs: this.lastDrainPositionMs,
      },
    );
    return { status: "played", rebased: false, catchUpStarted: false };
  }

  private dropStaleMedia(
    arrivalMs: number,
    targetMs: number | null,
    durationSeconds: number,
  ): AudioPlayoutResult {
    this.playout.recordMediaDrop();
    this.timing.recordMiss({
      atMs: performance.now(),
      reason: "staleMedia",
      durationMs: durationSeconds * 1000,
      targetMs,
      arrivalMs,
    });
    return { status: "dropped", rebased: false, reason: "staleMedia", catchUpStarted: false };
  }

  /** 出力の実時計を予約の軸へ対応付け、有効な観測だけを再生予算へ渡す。 */
  private updateOutputClock(
    context: AudioPlayoutContext,
    timeline: PlayoutTimeline,
    arrivalMs: number,
    wallClockTimestamp: number | null = null,
  ): void {
    const timestamp = context.getOutputTimestamp();
    const currentTime = context.currentTime;
    this.observeDrainPosition(timestamp, currentTime);
    updateAudioOutputClock(
      this.clock,
      timeline,
      this.outputSync,
      timestamp,
      currentTime,
      arrivalMs,
      context.sampleRate,
      wallClockTimestamp,
    );
  }

  /** 予約を変更する前に PCM をコピーし、非有限値を出力側へ渡さない。 */
  private copyChannels(data: AudioData): AudioSamples[] {
    const { numberOfChannels, numberOfFrames } = data;
    const channels: AudioSamples[] = [];
    for (let channel = 0; channel < numberOfChannels; channel++) {
      const channelData = new Float32Array(numberOfFrames);
      data.copyTo(channelData, { planeIndex: channel, format: "f32-planar" });
      const invalid = channelData.findIndex((value) => !Number.isFinite(value));
      if (invalid !== -1)
        throw new Error(
          `Expected finite audio samples: channel=${channel}, sample=${invalid}, actual=${channelData[invalid]}`,
        );
      channels.push(channelData);
    }
    return channels;
  }

  /**
   * 検証済みの実音を時間圧縮し、AudioWorklet の PCM キューへ予約する。
   * 未着と復帰の接続は出力側が所有し、到着時に補間を作る別経路は持たない。
   * AudioData とコピーした PCM は同期処理中だけ参照し、元の AudioData は閉じない。
   */
  private playSound(
    output: AudioPlayoutOutput,
    decision: Extract<AudioPlayoutDecision, { kind: "play" }>,
    data: AudioData,
    channels: AudioSamples[],
    mediaTimestamp: number | null,
    presentation?: AudioRenderPresentation,
  ): { playedSeconds: number; startAtSeconds: number } {
    const { sampleRate, numberOfFrames } = data;
    const mediaGapMicros =
      mediaTimestamp === null || this.previousMediaEndTimestampMicros === null
        ? null
        : mediaTimestamp - this.previousMediaEndTimestampMicros;
    // AAC などの整数マイクロ秒への丸めは欠落に数えない。
    const missingMediaMs =
      mediaGapMicros !== null && mediaGapMicros > 1 ? mediaGapMicros / 1000 : 0;
    const history =
      mediaGapMicros !== null &&
      Math.abs(mediaGapMicros) <= 1 &&
      this.previousSampleRate === sampleRate &&
      this.stretchHistory.length === channels.length
        ? this.stretchHistory
        : [];
    const stretchedChannels = stretchForPlayout(channels, sampleRate, decision, history);

    // 欠落は出力側が判断する。未着に備えた補間を毎フレーム作らず、実音の予約を先に済ませる。
    // 媒体が飛んでも予約に穴が無い場合は、その波形の非連続だけを短く接続する。
    const playChannels =
      decision.totalGapSeconds <= 1e-9 &&
      missingMediaMs >= (1000 * MEDIA_GAP_SPLICE_FRAME_RATIO * numberOfFrames) / sampleRate &&
      this.previousChannels !== null &&
      this.previousChannels.length === channels.length &&
      this.previousSampleRate === sampleRate
        ? smoothSpliceHead(this.previousChannels, stretchedChannels, sampleRate)
        : stretchedChannels;
    const frames = playChannels[0]?.length ?? numberOfFrames;
    const startAtSeconds = this.enqueueSamples(
      output,
      playChannels,
      frames,
      sampleRate,
      decision.startAt,
      presentation !== undefined &&
        this.trackOutputPosition &&
        numberOfFrames === frames &&
        playChannels === stretchedChannels
        ? { ...presentation, unmodified: true }
        : presentation,
    );
    const result = { playedSeconds: frames / sampleRate, startAtSeconds };
    // 曖昧な時刻では前後の媒体の連続性を判断できない。次の通常音へも履歴を引き継がない。
    if (mediaTimestamp === null) {
      this.clearStretchHistory();
      return result;
    }
    this.previousChannels = channels;
    const historyLimit = Math.round(sampleRate * 0.03);
    this.stretchHistory = channels.map((channel, index) => {
      if (channel.length >= historyLimit) return channel.slice(-historyLimit);
      const previous = history[index];
      const oldLength = Math.min(previous?.length ?? 0, historyLimit - channel.length);
      const accumulated = new Float32Array(oldLength + channel.length);
      if (oldLength > 0 && previous !== undefined) accumulated.set(previous.subarray(-oldLength));
      accumulated.set(channel, oldLength);
      return accumulated;
    });
    this.previousSampleRate = sampleRate;
    this.previousMediaEndTimestampMicros = mediaTimestamp + (numberOfFrames / sampleRate) * 1000000;
    return result;
  }

  /** 最初の音から出力側の補間を使うため、非同期のモジュール準備を待つ。 */
  async prepareOutput(output: AudioPlayoutOutput): Promise<void> {
    if (this.renderer === null || this.usesOutput(output)) {
      await this.getRenderer(output).prepare();
      return;
    }
    // 切替候補の準備は現在の graph、予約、描画位置に影響させない。登録済みの Worklet は
    // Context 単位で再利用されるので、実際に切り替えたときは同期的に graph を作れる。
    const candidate = new AudioOutputRenderer(output, () => {});
    try {
      await candidate.prepare();
    } finally {
      candidate.dispose(output.context.currentTime);
    }
  }

  private usesOutput(output: AudioPlayoutOutput): boolean {
    return (
      this.renderer?.output.context === output.context &&
      this.renderer.output.destination === output.destination
    );
  }

  /** 出力 graph を 1 つだけ所有し、Context の変更では旧 graph を実音の終端で閉じる。 */
  private getRenderer(output: AudioPlayoutOutput): AudioOutputRenderer {
    if (this.renderer !== null && this.usesOutput(output)) return this.renderer;
    if (this.renderer !== null) {
      this.renderer.dispose(
        Math.max(this.renderer.output.context.currentTime, this.lastRenderEndSeconds),
      );
    }
    this.clearOutputReservations();
    const outputSync = this.trackOutputPosition
      ? new AudioOutputSync(output.context.sampleRate)
      : null;
    const renderer = new AudioOutputRenderer(
      output,
      (statistics) => {
        this.playout.recordRenderedConcealment(
          statistics.concealedFrames / output.context.sampleRate,
          statistics.concealments,
        );
        this.timing.recordRenderedGap(
          (statistics.uncoveredFrames * 1000) / output.context.sampleRate,
          statistics.gaps,
          (statistics.uncoveredMaxFrames * 1000) / output.context.sampleRate,
        );
        this.timing.recordRenderedBoundary(
          statistics.boundaryStepMax,
          statistics.boundaryStepCount,
        );
      },
      // 実績と位置は同じ報告で届く。時計の読み直しと鮮度の判定を 1 回で済ませる。
      (report) => {
        const timeline = this.presentationTimeline;
        if (this.renderer !== renderer || timeline === null) return;
        const nowMs = performance.now();
        this.updateOutputClock(output.context, timeline, nowMs);
        recordRenderedPosition(this.clock, timeline, outputSync, report, nowMs);
      },
      outputSync !== null,
      (result) => {
        if (this.renderer === renderer)
          this.timing.recordRepairResult(result.repairId, result.accepted);
      },
    );
    this.renderer = renderer;
    this.outputSync = outputSync;
    return this.renderer;
  }

  /** 提示時刻に対応する出力サンプルが描画済みで、時計が有効な場合だけ媒体位置を返す。 */
  outputMediaPositionAt(
    output: AudioPlayoutOutput,
    epoch: number,
    targetMs: number,
    nowMs: number,
  ): AudioOutputMediaPosition | null {
    const activeOutput = this.renderer?.output;
    if (
      this.outputSync === null ||
      activeOutput?.context !== output.context ||
      activeOutput.destination !== output.destination ||
      activeOutput.destination.context.state !== "running" ||
      nowMs - targetMs > AUDIO_OUTPUT_HISTORY_MS ||
      !this.clock.hasFreshOutputClock(nowMs)
    )
      return null;
    const outputSeconds = this.clock.toAudioSeconds(targetMs);
    return outputSeconds === null
      ? null
      : this.outputSync.positionAt(outputSeconds * output.context.sampleRate, epoch);
  }

  /** drain が分かったら、予測音を止める位置を出力時計で知らせる。 */
  private stopContinuation(): void {
    if (this.renderer !== null)
      this.renderer.stop(
        Math.max(this.renderer.output.context.currentTime, this.lastRenderEndSeconds),
      );
  }

  /** 再生の基準を取り直すときは TIMESTAMP 順だけを捨て、配送済みの位置は残す。 */
  resetTimestampOrder(): void {
    this.reservations.resetTimestampOrder();
  }

  /** 購読の終了では TIMESTAMP 順と配送済みの位置をどちらも捨てる。 */
  resetMediaOrder(): void {
    this.reservations.reset();
  }

  /**
   * 予約の基準と時計の対応と直前の音を消す (AudioContext を作り直したとき)
   *
   * 予約の基準は `AudioContext.currentTime` の秒であり、作り直した `AudioContext` では
   * 0 から始まる。古い基準を使い続けると目標の時刻がずれる (`AudioClockBridge.reset` の
   * JSDoc を参照)。予約の統計の累積 (基準を取り直した回数、捨てた音、詰めた合計、補間した
   * 合計) は消さない (購読をやり直しても引き継ぐ)。受信側の追いつきの観測と累積
   * (`AudioReceiveCatchUp.reset`) は消す。再生そのものをやり直すためであり、遅れの床も
   * 作り直した `AudioContext` では意味を持たない
   */
  reset(): void {
    this.playout.reset();
    this.catchUp.reset();
    this.forgetAudioContext();
    this.clearOutputReservations();
  }

  /**
   * `AudioContext` を閉じた後始末をする (時計の対応と直前の音を消す)
   *
   * 開いたままの `AudioContext` を閉じる直前に呼ぶ。時計の対応は `AudioContext` ごとに
   * 異なるため残さず、直前の音も残さない (閉じた `AudioContext` の音を補間に使わない)。
   * 予約の基準は消さない (統計の `playoutLatenessMs` が読む最後の値を残す)。
   * 直後の `recordStopped` に限り、外した出力の最終位置と残りの確定予約を使えるようにする。
   */
  releaseAudioContext(): void {
    this.drainPositionMs();
    this.forgetAudioContext();
  }

  /**
   * 予約した音のうち、まだ鳴っていない分を鳴らなかった音として数える
   *
   * `AudioContext` を閉じると、予約した音は鳴らないまま切り捨てられる。この分はどの統計にも
   * 現れないため、閉じる直前に呼ぶ。既に鳴り始めている音は、残りの長さだけを数える
   * (`AudioPlayoutTimingStats.recordStopped` を参照)。
   */
  recordStopped(): void {
    const nowMs = performance.now();
    this.timing.recordStopped(nowMs, this.drainPositionMs());
  }

  /** 実出力の位置は、再基準化する時計対応を通さず、予約と同じ AudioContext 座標で読む。 */
  private drainPositionMs(): number {
    const context = this.renderer?.output.context;
    if (context === undefined) return this.lastDrainPositionMs;
    return this.observeDrainPosition(context.getOutputTimestamp(), context.currentTime);
  }

  private observeDrainPosition(timestamp: AudioTimestamp, currentTime: number): number {
    this.lastDrainPositionMs = audioDrainPositionMs(
      timestamp,
      currentTime,
      this.lastDrainPositionMs,
    );
    return this.lastDrainPositionMs;
  }

  /**
   * 予約済みの音を鳴らし切ってから止める (停止時の drain)
   *
   * 停止の要求時点で予約されている音の最後が鳴り終わるまで待ち、そのあとに
   * `recordStopped` で切った量を計器へ残す。待ち時間は「最後の予約の終わり - 現在 +
   * 余裕」を上限 (`maxWaitMs`。既定は通常の停止の 300 ms) で切った値である。
   * `isFlushSettled` が false の間は、復号前の段から flush した Object の復号出力が
   * まだ届いていないため、予約が尽きていても終えない。差し込みの応答も同じ期限まで待つ。
   *
   * 待って鳴らせた量と上限で切った量は、計器の `lastDrain` に残す。
   * `missedByReason.stopped` の意味 (切った量) は変えない。
   *
   * @param options - 待ちの上限と、flush した Object の復号出力を待つ条件
   * @returns 待った結果 (鳴らせた量と切った量)
   */
  async drainReserved(options: MediaPlayoutDrainOptions = {}): Promise<MediaPlayoutDrainStats> {
    this.draining = true;
    this.stopContinuation();
    const maxWaitMs = Math.max(0, options.maxWaitMs ?? AUDIO_PLAYOUT_DRAIN_MAX_MS);
    const flushedObjects = Math.max(0, options.flushedObjects ?? 0);
    // 注入されたコールバックは throw しない契約である。それでも drain を失敗させず、
    // 記録 (`lastDrain`) を残すため、throw は「待ち終えた / 残り 0」として扱う
    const isFlushSettled = (): boolean => {
      try {
        return options.isFlushSettled?.() ?? true;
      } catch {
        return true;
      }
    };
    const remainingFlushedObjects = (): number => {
      try {
        return options.remainingFlushedObjects?.() ?? 0;
      } catch {
        return 0;
      }
    };
    const startMs = performance.now();
    const startPositionMs = this.drainPositionMs();
    const pendingAtStart = this.timing.capturePendingMs(startPositionMs);
    const pendingEndMs = this.timing.pendingEndMs(startPositionMs);
    const playedMsAtStart = this.timing.snapshot(startMs).playedMs;
    // 最後の予約が鳴り終わるまでの時間に余裕を足す。flush した Object があるときは、
    // その復号出力の予約がこれから増えるため、余裕の分は必ず待つ (復号の速さに依存させない)
    let requestedMs = Math.max(
      0,
      (pendingEndMs === null ? 0 : pendingEndMs - startPositionMs) + AUDIO_PLAYOUT_DRAIN_MARGIN_MS,
    );
    if (flushedObjects > 0 || !isFlushSettled()) {
      // flush した Object の復号は非同期に済む。予約が無くても復号の出力を待てるよう、
      // 上限まで待つ (復号が終われば isFlushSettled が true になり早く終わる)
      requestedMs = Math.max(requestedMs, maxWaitMs);
    }
    requestedMs = Math.min(maxWaitMs, requestedMs);

    for (;;) {
      const nowMs = performance.now();
      const elapsedMs = nowMs - startMs;
      const positionMs = this.drainPositionMs();
      const endMs = this.timing.pendingEndMs(positionMs);
      const renderedDone =
        this.renderer === null || positionMs >= this.lastRenderEndSeconds * 1_000;
      const reservedDone =
        (endMs === null || endMs <= positionMs) &&
        renderedDone &&
        !this.timing.hasUnconfirmedRepairs;
      if (isFlushSettled()) this.stopContinuation();
      if (reservedDone && isFlushSettled()) {
        break;
      }
      if (elapsedMs >= requestedMs - AUDIO_PLAYOUT_DRAIN_WAIT_EPSILON_MS) {
        break;
      }
      await sleep(Math.min(AUDIO_PLAYOUT_DRAIN_POLL_MS, requestedMs - elapsedMs));
    }

    const finishedMs = performance.now();
    const finishedPositionMs = this.drainPositionMs();
    // 待っても鳴り終わらなかった予約が、切った量である (`recordStopped` が数える)
    const cutMs = this.timing.pendingMs(finishedPositionMs);
    // drain 中は差し込みを送らない。受理された差し込みは最初に送った予約として扱い、
    // playedMs の増分はこの間に新しく送った通常予約の長さだけを表す。
    const pendingMsAtStart = pendingAtStart();
    const reservedDuringDrainMs = Math.max(
      0,
      this.timing.snapshot(finishedMs).playedMs - playedMsAtStart,
    );
    const playedMs = Math.max(0, pendingMsAtStart + reservedDuringDrainMs - cutMs);
    this.timing.recordStopped(finishedMs, finishedPositionMs);
    const result: MediaPlayoutDrainStats = {
      pendingMsAtStart,
      requestedMs,
      waitedMs: Math.max(0, finishedMs - startMs),
      playedMs,
      cutMs,
      flushedObjects,
      undecodedFlushedObjects: Math.max(0, remainingFlushedObjects()),
    };
    this.timing.recordDrain(result);
    this.draining = false;
    return result;
  }

  /** 時計の対応と直前の音を消す (AudioContext を作り直した / 閉じたとき) */
  private forgetAudioContext(): void {
    this.stopContinuation();
    this.draining = false;
    this.targetDelayValueMs = this.minDelayMs;
    this.clock.reset();
    this.presentationTimeline?.discardAudioOutputObservations();
    this.presentationTimeline = null;
    this.resetMediaOrder();
    this.clearStretchHistory();
    if (this.renderer !== null)
      this.renderer.dispose(
        Math.max(this.renderer.output.context.currentTime, this.lastRenderEndSeconds),
      );
    this.renderer = null;
    this.lastRenderEndSeconds = 0;
    this.timing.discardUnconfirmedRepairs();
    this.outputSync = null;
  }

  private clearOutputReservations(): void {
    this.timing.clearReservations();
    this.lastRenderEndSeconds = 0;
    this.lastDrainPositionMs = 0;
  }

  private clearStretchHistory(): void {
    this.previousChannels = null;
    this.stretchHistory = [];
    this.previousSampleRate = 0;
    this.previousMediaEndTimestampMicros = null;
  }

  /** 実音だけを予約する。補間と復帰のフェードは出力側が所有する。 */
  private enqueueSamples(
    output: AudioPlayoutOutput,
    channels: readonly AudioSamples[],
    frames: number,
    sampleRate: number,
    whenSeconds: number,
    presentation?: AudioRenderPresentation,
  ): number {
    const renderer = this.getRenderer(output);
    renderer.assertReady();
    const nowSeconds = output.context.currentTime;
    const startAtSeconds = Math.max(
      whenSeconds,
      nowSeconds + AUDIO_PLAYOUT_PUSH_START_LEAD_SECONDS,
    );
    if (startAtSeconds > whenSeconds) {
      this.timing.recordPushStart((startAtSeconds - whenSeconds) * 1000);
      if (nowSeconds > whenSeconds) this.timing.recordLateStart((nowSeconds - whenSeconds) * 1000);
    }
    const endSeconds = startAtSeconds + frames / sampleRate;
    renderer.enqueue(startAtSeconds, channels, sampleRate, this.draining, presentation);
    this.lastRenderEndSeconds = endSeconds;
    return startAtSeconds;
  }
}
