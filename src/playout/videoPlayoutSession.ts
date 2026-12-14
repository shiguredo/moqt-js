/**
 * 復号した映像フレームの表示の組み立て (時間軸への記録・表示の選択・計器への記録)
 *
 * 復号へ渡した Object の情報 (TIMESTAMP の種類・位置・キーフレーム・受信時刻) の対応表は
 * `VideoDecodeInputs` として提供し、入口 (`MediaPlayout`) が保持する。復号の出力を受け取ると、共有の時間軸
 * (`src/playout/timeline.ts`) への記録から `PlayoutBuffer` への積み込み、表示周期ごとの
 * 選択、表示の実績の記録、捨てたフレームの計器への記録までを行う。表示時刻は時間軸が
 * 決める (音声と同じ式。`src/playout/buffer.ts`)。
 *
 * 同じ組み立てを `src/createMediaSubscriber.ts` (ライブラリ) と
 * `devtools/src/hooks/useSubscriber.ts` (devtools) が別々に持つと、表示の遅れ・
 * あふれの扱い・計器の修正を 2 か所へ入れる必要があり、片方だけを直すと挙動がずれる。
 * 組み立てはここ 1 か所に置き、両方がこれを使う。
 *
 * ブラウザ依存は注入する。表示すると決めたフレームの出し先は `VideoPlayoutOutput`
 * (高レベル API は映像トラック (Generator または Canvas capture)、devtools は canvas)、表示周期の予約は
 * `requestAnimationFrame` とする。ブラウザ API の無い環境では記録用の最小オブジェクトを
 * 注入すれば検証できる。呼び出し側が devtools 固有の判断 (relay の cache から追いつく
 * 途中のフレームを表示しない、購読ごとの統計と画面への反映) を持つ。
 *
 * 内部実装である (src/index.ts からは公開していない)。公開 API は再生の入口
 * (`MediaPlayout`) である。docs/ARCHITECTURE.md の「映像の表示の組み立て」を
 * 参照。
 */

import type { CatchUpDecision } from "../catchUpGate";
import type { Location } from "../message";
import { compareLocations } from "../session/params";
import type { PlayoutTimestampKind } from "./decodeInputTimestamps";
import { MAX_PLAYOUT_DELAY_MS, type PlayoutTimeline } from "./timeline";
import { videoSelectionTargetMs, type AudioOutputMediaPosition } from "./audioOutputSync";
import { JITTER_BUFFER_MAX_QUEUED_FRAMES, MAX_PRESENTATION_LAG_MS, PlayoutBuffer } from "./buffer";

/**
 * 復号へ渡した映像 Object の情報
 *
 * 復号の出力 (`VideoFrame`) では Object の位置、キーフレームか、受信した時刻が分からないため、
 * decoder へ渡すときの TIMESTAMP で引けるように覚える。TIMESTAMP の種類は表示時刻を
 * 決められるかの判定に、位置は relay の cache から追いつく途中かどうか (devtools の
 * `CatchUpGate`) の判定に使う。位置・キーフレーム・受信時刻は、表示するときに
 * `VideoPlayoutOutput.present` の per-Object メタデータとしても渡す。
 */
export interface VideoDecodeInput {
  /** TIMESTAMP の種類 */
  readonly timestampKind: PlayoutTimestampKind;
  /** Object の位置 (Group ID と Object ID) */
  readonly location: Location;
  /**
   * キーフレームか
   *
   * 分からないときは省略する。高レベル購読は `isVideoKeyFrameObject` の判定結果を渡す。
   * Frame Marking (draft-ietf-moq-loc-05 §2.3.2.2) が無い場合は Group の先頭を
   * キーフレームとして扱う (Object ID 0 の定義は draft-ietf-moq-msf-02 §6.2、GOP を同じ
   * Group に置く MUST は同 §4.1、Group ID を IDR 境界で進める例は
   * draft-ietf-moq-loc-05 §4.2)。仕様はドラフトであり将来変更され得る。
   */
  readonly keyframe?: boolean;
  /**
   * Object を受信した時刻 (`performance.now()` のミリ秒)
   *
   * 分からないときは省略する。高レベル購読は受信のコールバックで記録した値を渡す。
   */
  readonly arrivalMs?: number;
}

/** LOC の時刻が無い映像では undefined を渡し、復号器との照合用の値を割り当てる。 */
export type VideoDecodeInputArgs =
  | [
      timestampMicros: number,
      input: VideoDecodeInput & { readonly timestampKind: Exclude<PlayoutTimestampKind, "none"> },
    ]
  | [timestampMicros: undefined, input: VideoDecodeInput & { readonly timestampKind: "none" }];

/** 位置を確認できなかった復号出力では入力を null として選別する。 */
export type VideoPlayoutAdmission = (input: VideoDecodeInput | null) => boolean | CatchUpDecision;

/** 履歴を表示しなかった枚数に、復号中に古くなったライブ映像を混ぜない。 */
export type VideoPlayoutSelection =
  | { status: "admitted"; input: VideoDecodeInput | undefined }
  | { status: "notAdmitted" }
  | { status: "late" };

interface TrackedVideoDecodeInput {
  readonly timestamp: number;
  readonly input: VideoDecodeInput;
  late: boolean;
}

/**
 * 復号へ渡した Object の情報を、復号の出力で引けるように覚えておく対応表
 *
 * TIMESTAMP を省略した入力には、LOC の非負の時刻と区別できる負の復号用 timestamp を割り当てる。
 * 時刻を再生の時計には使わず、復号出力から Object の位置を引くためだけに使う。
 * 同じ TIMESTAMP が指定された入力は FIFO で保持する。
 *
 * 1 つの再生のまとまりに対して 1 つ作る。購読を始めるとき (`MediaPlayout.resetPlayout`) と
 * 停止するとき (`MediaPlayout.clearAll`) に `clear()` して再利用する。
 */
export class VideoDecodeInputs {
  private inputs: TrackedVideoDecodeInput[] = [];
  private nextSyntheticTimestamp = Number.MIN_SAFE_INTEGER;
  private readonly maxTracked: number;

  constructor(maxTracked: number) {
    this.maxTracked = maxTracked;
  }

  /** 保持している入力の件数。同じ timestamp の入力も別々に数える。 */
  get size(): number {
    return this.inputs.length;
  }

  /** 入力の情報を覚え、WebCodecs に渡す timestamp を返す。 */
  remember(...[timestamp, input]: VideoDecodeInputArgs): number {
    // JavaScript からも、時刻と種類が矛盾する入力は対応表を変更する前に拒否する。
    const { timestampKind } = input;
    const valid =
      timestampKind === "none"
        ? timestamp === undefined
        : (timestampKind === "wallClock" || timestampKind === "mediaTime") &&
          Number.isFinite(timestamp);
    if (!valid) {
      throw new Error(
        `video decode timestamp must be undefined for none and finite for wallClock or mediaTime, got ${String(timestamp)} for ${timestampKind}`,
      );
    }
    const decodeTimestamp = timestamp ?? this.nextSyntheticTimestamp++;
    this.inputs.push({ timestamp: decodeTimestamp, input, late: false });
    while (this.inputs.length > this.maxTracked) this.inputs.shift();
    return decodeTimestamp;
  }

  /** 復号用の timestamp は、対応表から位置が消えた後も見分けられる。 */
  isSyntheticTimestamp(timestamp: number): boolean {
    return timestamp >= Number.MIN_SAFE_INTEGER && timestamp < this.nextSyntheticTimestamp;
  }

  /** 同じ timestamp の先頭の入力だけを取り出す。 */
  take(timestamp: number): VideoDecodeInput | undefined {
    return this.takeEntry(timestamp)?.input;
  }

  /** 復号出力に対応する入力を取り出し、表示待ちへ渡すかを決める。 */
  takeForPlayout(timestamp: number, admit: VideoPlayoutAdmission | null): VideoPlayoutSelection {
    const entry = this.takeEntry(timestamp);
    const input = entry?.input;
    const decision = admit === null ? true : admit(input ?? null);
    // 境界以前の出力が後から来ても、遅着ではなく必ず履歴に数える。
    if (typeof decision === "boolean" ? !decision : !decision.live) {
      return { status: "notAdmitted" };
    }
    if (typeof decision !== "boolean" && entry !== undefined) {
      if (decision.boundaryReached && entry.input.timestampKind === "wallClock") {
        this.markInitialBacklog(entry);
      }
      if (entry.late) return { status: "late" };
    }
    return { status: "admitted", input };
  }

  private takeEntry(timestamp: number): TrackedVideoDecodeInput | undefined {
    const index = this.inputs.findIndex((entry) => entry.timestamp === timestamp);
    return index === -1 ? undefined : this.inputs.splice(index, 1)[0];
  }

  /**
   * 長い履歴を復号する間にライブ映像も復号器にたまる。最初に境界を越えた出力をそのまま
   * 表示の基準にすると、復号待ちの分だけ遅れた映像から再生が始まる。
   *
   * 送受の時計のずれや意図した復号前の待ちを遅れに数えないよう、同じ Track の壁時計の
   * TIMESTAMP 同士を比べる。履歴の時刻を目標にしないため、位置が最も先の入力を使う。
   * この時点で復号器に渡してある入力だけに印を付ける。後から来た入力で目標が動かず、
   * 低 fps や配信終了で次の入力が無くても末尾は必ず残る。
   */
  private markInitialBacklog(first: TrackedVideoDecodeInput): void {
    let latest = first;
    for (const entry of this.inputs) {
      if (
        entry.input.timestampKind === "wallClock" &&
        compareLocations(entry.input.location, latest.input.location) > 0
      ) {
        latest = entry;
      }
    }
    const earliestMicros = latest.timestamp - MAX_PLAYOUT_DELAY_MS * 1_000;
    first.late = first.timestamp < earliestMicros;
    for (const entry of this.inputs) {
      entry.late = entry.input.timestampKind === "wallClock" && entry.timestamp < earliestMicros;
    }
  }

  /** 購読を終えるときは全件を解放する。 */
  clear(): void {
    this.inputs = [];
  }
}

/**
 * 捨てたフレームの記録先 (計器)
 *
 * 低レベルの入口は映像の計器を持たないため、計器が要る呼び出し側が注入する。高レベル購読は
 * 自分の累積値を数える計器を渡し、devtools は「受信から表示までの時間」の統計
 * (`devtools/src/utils/playoutTimingStats.ts`) へ記録する。
 *
 * `recordQueueDrop` / `recordLateDrop` の `timestamp` は、復号の出力の
 * `VideoFrame.timestamp` である。TIMESTAMP を持たないフレームは `MediaPlayout.pushVideo` が
 * `0` に戻すため 0 になり、受信時刻や表示時刻ではない。この `timestamp` からは TIMESTAMP を
 * 持たないフレームの Object の位置を特定できない。
 */
export interface VideoPlayoutTiming {
  /**
   * 表示待ちの上限を超えて捨てたフレーム
   *
   * この関数は throw しないこと。throw してもフレームは閉じ、表示周期は続ける
   * (計器の失敗で表示が止まらないようにする)。
   *
   * @param timestamp - 復号の出力の `VideoFrame.timestamp`。TIMESTAMP を持たないフレームは 0
   */
  recordQueueDrop(timestamp: number): void;
  /**
   * 提示しなかったフレーム
   *
   * 履歴の復号中に古くなったライブ映像、表示時刻を過ぎたフレーム、同じ表示周期に
   * 重なって提示できなかったフレームを含む。
   *
   * この関数は throw しないこと。throw してもフレームは閉じ、表示周期は続ける。
   *
   * @param presentationMs - このフレームの表示時刻。決められないときは同期補正前の
   *   選択の目標時刻。表示待ちに入れる前の遅着は復号出力を受け取った時刻
   */
  recordLateDrop(timestamp: number, presentationMs: number): void;
}

/**
 * 表示するフレームの per-Object メタデータ
 *
 * `VideoDecodeInput` の表示用の値である。再生の入口が復号へ渡した入力を `VideoFrame` と
 * 対応づけ、`present` へ渡す。`keyframe` と `arrivalMs` は記録から引けなかったとき null である。
 */
export interface VideoPlayoutPresentation {
  /** Object の位置 (Group ID と Object ID) */
  readonly location: Location;
  /** キーフレームか。分からないときは null */
  readonly keyframe: boolean | null;
  /** Object を受信した時刻 (`performance.now()` のミリ秒)。分からないときは null */
  readonly arrivalMs: number | null;
}

/**
 * 表示すると決めたフレームの出し先
 *
 * SDK は映像トラック (Generator または Canvas capture) へ、devtools は canvas へ出す。フレームの
 * 所有権は出し先へ移る (この中では閉じない)。
 */
export interface VideoPlayoutOutput {
  /**
   * 表示先の提示遅延 (表示周期の tick 数、0〜4 の整数)
   *
   * `present()` を呼んでからフレームが実際に表示されるまでの遅延を、表示周期の tick 数で
   * 表す。canvas への描画は rAF のコールバック内で行われ、その vsync のフレームに含まれる
   * ため 0 とする。`MediaStreamTrackGenerator` は書き込みの次の vsync で表示されるため 1 と
   * する (Chromium 156 の実測。ブラウザの仕様として保証された値ではない)。実用値は 0〜2。
   * 範囲外の値は生成時に `RangeError` になる。
   */
  readonly presentationLatencyTicks: number;
  /**
   * フレームを表示する
   *
   * 所有権は true / false にかかわらず出し先へ移る。閉じる責任も出し先が負う
   * (false を返して閉じない実装はフレームを漏らす)。false は「表示できなかった」という
   * 意味を持ち、同期の実績にも記録しない。
   *
   * この関数は throw しないこと。throw した場合はフレームを閉じ、表示の実績に記録しない
   * (表示周期の中で呼ばれるため、呼び出し側へ status を返す経路は無い)。
   *
   * @param presentationMs - 時間軸が決めた表示時刻 (`performance.now()` のミリ秒)。表示時刻を
   *   決めずに届いた順に表示するフレームは null
   * @param presentation - 復号へ渡した入力のメタデータ。入力の記録自体が引けないときは
   *   省略し、記録の項目が欠けたときはその項目が null になる
   * @returns 実際に表示したか。false のときは表示できなかったものとして扱い、
   *   同期の実績に記録しない
   */
  present(
    frame: VideoFrame,
    presentationMs: number | null,
    presentation?: VideoPlayoutPresentation,
  ): boolean;
  /**
   * 今フレームを出せるか
   *
   * 購読が終わった、書く先が無いときは false。false のときのフレームは表示せずに閉じ、
   * 表示待ちのフレームも捨てる (出せないままメモリを占め続けないため)。
   *
   * この関数は throw しないこと。throw した場合はフレームを閉じて `status: "skipped"`
   * として扱う。
   */
  isAvailable(): boolean;
}

/** 復号したフレーム 1 枚の表示の依頼 */
export interface VideoPlayoutRequest {
  /**
   * 復号したフレーム
   *
   * 所有権は呼び出し側に残る (この中では閉じない)。実際に表示するときは出し先へ移る
   */
  readonly frame: VideoFrame;
  /**
   * フレームの TIMESTAMP の種類
   *
   * `wallClock` かつ時間軸を使うときだけ、共有の時間軸へ記録して表示時刻を決める
   */
  readonly timestampKind: PlayoutTimestampKind;
  /**
   * 時間軸を使って表示時刻を決めるか (jitter buffer が有効なとき)
   *
   * false のときは共有の時間軸へ記録せず、届いた順に表示する
   */
  readonly useTimeline: boolean;
  /**
   * 復号へ渡した入力の情報
   *
   * 表示するときに `VideoPlayoutOutput.present` の 3 番目の引数として渡す。記録から
   * 引けなかったとき、または呼び出し側が記録していないときは省略する。
   */
  readonly input?: VideoDecodeInput;
}

/**
 * 復号したフレーム 1 枚の表示の結果
 *
 * 表示時刻を決めたフレームは、呼び出し側が同期の推定 (`AvSyncStats`) を出せるかの判定に
 * 使えるよう、使った壁時計の TIMESTAMP を返す。
 */
export type VideoPlayoutResult =
  | {
      /** 表示待ちのキューへ積んだ */
      readonly status: "queued";
      /** 表示時刻に使った壁時計の TIMESTAMP。使わなかった (種類が違う、時間軸を使わない) ときは null */
      readonly wallClockTimestamp: number | null;
    }
  | {
      /** 出し先が無いため、表示せずに閉じた */
      readonly status: "skipped";
    };

/** `VideoPlayoutSession` の設定 */
export interface VideoPlayoutSessionOptions {
  /** 音声と映像で共有する表示時刻の時間軸 */
  readonly timeline: PlayoutTimeline;
  /** 表示すると決めたフレームの出し先 */
  readonly output: VideoPlayoutOutput;
  /** 捨てたフレームの記録先 (計器)。映像の計器を持たないときは省略する */
  readonly timing?: VideoPlayoutTiming;
  /** 表示待ちのキューの上限 (枚)。既定は `JITTER_BUFFER_MAX_QUEUED_FRAMES` */
  readonly maxQueuedFrames?: number;
  /** 直接出力で、提示時刻に対応する音声の媒体位置が得られる場合だけ渡す。 */
  readonly audioOutputPositionAt?: (
    targetMs: number,
    nowMs: number,
  ) => AudioOutputMediaPosition | null;
  /**
   * 表示の周期の予約。既定は `requestAnimationFrame`
   *
   * コールバックは rAF のタイムスタンプ (vsync の時刻、`performance.now()` の軸) を受け取る。
   */
  readonly requestFrame?: (callback: (timestampMs: number) => void) => number;
  /**
   * 現在時刻 (`performance.now()` の軸)。アイドル判定にだけ使う。テストで時計を注入する
   * ときに使う
   */
  readonly now?: () => number;
  /** 表示の周期の予約の取り消し。既定は `cancelAnimationFrame` */
  readonly cancelFrame?: (handle: number) => void;
}

/**
 * rAF の間隔から表示周期 R を推定する
 *
 * 中央値ではなく下位 25% を使う。メインスレッドが間に合わずコールバックが 1 フレーム
 * 飛ぶと、その間隔は 2 倍になる。中央値だと飛んだ間隔に引っ張られて R が 2 倍になり、
 * 提示遅延の補償 (1 tick) と表示実績が 1 表示周期ずれる。下位 25% なら、飛んだ回が
 * 混ざっても通常の間隔を拾える。
 *
 * @param intervalsMs - rAF の間隔 (ミリ秒)。空なら 60 Hz を返す
 * @returns 表示周期 (ミリ秒)
 */
export function estimateRefreshMs(intervalsMs: readonly number[]): number {
  if (intervalsMs.length === 0) {
    return DEFAULT_REFRESH_MS;
  }
  const sorted = [...intervalsMs].sort((left, right) => left - right);
  const index = Math.floor((sorted.length - 1) * 0.25);
  return sorted[index] ?? DEFAULT_REFRESH_MS;
}

/**
 * 表示周期 R の初期値と、rAF の間隔を測り直す条件
 *
 * rAF の間隔のサンプルが 2 つ未満の間は 60 Hz を仮定する。4 tick 分 (約 66.7 ms) を
 * 超える間隔は、非表示タブの復帰やメインスレッドの停止で表示周期が乱れた可能性があるため、
 * サンプルを捨てて取り直す。
 */
const DEFAULT_REFRESH_MS = 1_000 / 60;
// 表示先の提示遅延として受け付ける tick 数の上限。実用値は 0 (canvas) と 1 (generator)
const MAX_PRESENTATION_LATENCY_TICKS = 4;
const REFRESH_SAMPLE_COUNT = 16;
// 表示待ちが空でも、最後の表示からこの時間までは表示周期の予約を続ける。30 fps のように
// 表示周期より長い間隔でフレームが届くとき、予約を毎回止めると rAF の間隔が届いた間隔に
// 引き伸ばされ、表示周期の推定が壊れるためである
const IDLE_STOP_MS = 250;

/**
 * 復号した映像フレームの表示
 *
 * 1 つの表示のまとまりに対して 1 つ作る。時間軸とキューを作り直すときは、新しい
 * インスタンスを作る (古いインスタンスは `clear()` してから捨てる)。
 */
export class VideoPlayoutSession {
  /** 表示待ちのフレーム (検証と統計が読む) */
  readonly playout: PlayoutBuffer<VideoFrame>;
  private readonly timeline: PlayoutTimeline;
  private readonly output: VideoPlayoutOutput;
  private readonly timing: VideoPlayoutTiming | null;
  // 表示待ちのフレームと、復号へ渡した入力の対応。表示・破棄のときに消す
  private readonly inputsByFrame = new Map<VideoFrame, VideoDecodeInput>();
  private readonly audioOutputPositionAt: VideoPlayoutSessionOptions["audioOutputPositionAt"];
  // 表示の周期の予約 (ブラウザ依存は注入する)
  private readonly requestFrame: (callback: (timestampMs: number) => void) => number;
  private readonly cancelFrame: (handle: number) => void;
  private readonly now: () => number;
  // 予約済みの表示周期。予約済みの間は積み増さない
  private frameRequest: number | null = null;
  // 表示周期の実測値と、rAF の間隔の窓
  private refreshMs = DEFAULT_REFRESH_MS;
  private readonly tickIntervalsMs: number[] = [];
  private lastTickMs: number | null = null;
  // 最後にフレームを積んだ、または表示した時刻 (`performance.now()` の軸)
  private lastActivityMs: number | null = null;

  constructor(options: VideoPlayoutSessionOptions) {
    const presentationLatencyTicks = options.output.presentationLatencyTicks;
    if (
      !Number.isInteger(presentationLatencyTicks) ||
      presentationLatencyTicks < 0 ||
      presentationLatencyTicks > MAX_PRESENTATION_LATENCY_TICKS
    ) {
      throw new RangeError(
        `presentationLatencyTicks must be an integer between 0 and ${MAX_PRESENTATION_LATENCY_TICKS}, got ${presentationLatencyTicks}`,
      );
    }
    this.timeline = options.timeline;
    this.output = options.output;
    this.timing = options.timing ?? null;
    this.audioOutputPositionAt = options.audioOutputPositionAt;
    this.playout = new PlayoutBuffer<VideoFrame>(
      options.maxQueuedFrames ?? JITTER_BUFFER_MAX_QUEUED_FRAMES,
      options.timeline,
    );
    // 表示周期の予約はブラウザ依存である。テストは記録用の関数を注入する
    this.requestFrame = options.requestFrame ?? ((callback) => requestAnimationFrame(callback));
    this.cancelFrame = options.cancelFrame ?? ((handle) => cancelAnimationFrame(handle));
    this.now = options.now ?? (() => performance.now());
  }

  /**
   * 復号したフレームを表示待ちへ積み、表示周期へ予約する
   *
   * 壁時計の TIMESTAMP を持ち、時間軸を使っているときだけ、共有の時間軸へ記録して表示時刻を
   * 決められるようにする。出し先が無い (購読が終わった、映像を表示しない) ときは表示せずに
   * 閉じる。
   *
   * @param request - 復号したフレームと、そのフレームの TIMESTAMP の種類
   * @returns 積んだか、表示せずに閉じたか
   */
  handleDecodedFrame(request: VideoPlayoutRequest): VideoPlayoutResult {
    const frame = request.frame;
    if (!this.isOutputAvailable()) {
      // 出し先が無い。表示待ちに積まずに閉じる (キューに入れても誰も出さない)
      frame.close();
      return { status: "skipped" };
    }

    // 表示時刻に使うのは、壁時計の TIMESTAMP を持ち、時間軸を使っているときだけである。
    // メディア時刻 (TIMESCALE あり) と TIMESTAMP 無しのフレームは映像の表示時刻と対応しない
    const wallClockTimestamp =
      request.useTimeline && request.timestampKind === "wallClock" ? frame.timestamp : null;
    if (wallClockTimestamp !== null) {
      // 復号の出力を共有の時間軸へ記録し、音声と同じ式で表示時刻を求める
      // (src/playout/timeline.ts)
      this.timeline.observe(
        "video",
        performance.timeOrigin + performance.now(),
        wallClockTimestamp,
      );
    }

    // 復号の出力は Object の情報を持たない。表示するときに present へ渡せるよう、
    // フレームの実体と入力の情報を対応づけておく
    const input = request.input;
    if (input !== undefined) {
      this.inputsByFrame.set(frame, input);
    }

    const overflow = this.playout.enqueue(frame, wallClockTimestamp);
    for (const dropped of overflow) {
      // あふれて捨てたフレームは表示されないため計器へ残す (timestamp は閉じる前に読む)。
      // 計器は throw しない契約である。それでも表示が止まらないよう、失敗しても閉じる
      try {
        this.timing?.recordQueueDrop(dropped.timestamp);
      } catch {
        // 記録の失敗でフレームを閉じ損ねない
      }
      this.inputsByFrame.delete(dropped);
      dropped.close();
    }

    this.lastActivityMs = this.now();
    this.scheduleTick();
    return { status: "queued", wallClockTimestamp };
  }

  /** 時間軸に載せる前に古くなったフレームも、表示待ちの遅着と同じ計器に記録する。 */
  dropLate(frame: VideoFrame, targetMs?: number): void {
    try {
      this.timing?.recordLateDrop(
        frame.timestamp,
        targetMs === undefined
          ? this.now()
          : (this.playout.presentationTimeMs(frame.timestamp) ?? targetMs),
      );
    } catch {
      // 記録の失敗でフレームを閉じ損ねない。
    }
    this.inputsByFrame.delete(frame);
    frame.close();
  }

  /**
   * 予約を取り消し、表示待ちのフレームを捨てる
   *
   * 購読の停止と、時間軸・キューを作り直す直前に呼ぶ。捨てたフレームは計器へ記録しない
   * (購読の停止で表示されなかった分は、停止の統計が別に数える)。ここが持つ、表示待ちの
   * フレームと入力の対応も消す。復号へ渡した入力の対応表そのものは呼び出し側
   * (`MediaPlayout`) が持つ。
   */
  clear(): void {
    if (this.frameRequest !== null) {
      this.cancelFrame(this.frameRequest);
      this.frameRequest = null;
    }
    for (const frame of this.playout.clear()) {
      frame.close();
    }
    this.inputsByFrame.clear();
    this.lastTickMs = null;
    this.lastActivityMs = null;
    this.tickIntervalsMs.length = 0;
    this.refreshMs = DEFAULT_REFRESH_MS;
  }

  /**
   * 表示周期ごとに、目標表示時刻に最も近いフレームを 1 枚提示する
   *
   * 目標表示時刻は、書き込み tick の時刻に表示先の提示遅延を足した時刻である。generator は
   * 書き込みの次の vsync で表示されるため、この時刻を目標にすると表示時刻に最も近い vsync
   * で提示できる。
   */
  private onTick(timestampMs: number): void {
    this.observeTick(timestampMs);
    const targetMs = timestampMs + this.output.presentationLatencyTicks * this.refreshMs;
    // generator は書き込みの次の vsync で表示されるため、遅れて提示してよい上限を
    // 提示遅延の分だけ広げる。これが無いと、時間軸の表示の遅れが小さいときに、到着の
    // 位相によっては書き込みの tick に間に合わずフレームを捨ててしまう
    // 表示周期が 20 ms より長い (30 Hz 以下) ときは、到着位相によっては 1 tick 遅れが
    // 20 ms を超えるため、R も下限にする
    const maxLateMs =
      Math.max(MAX_PRESENTATION_LAG_MS, this.refreshMs) +
      this.output.presentationLatencyTicks * this.refreshMs;
    const toleranceMs = this.refreshMs / 2;
    // 明示された総遅延の目標がある場合は、直接出力でも共有の目標から選ぶ。
    const audioPosition =
      this.timeline.targetLatencyMs === null
        ? this.audioOutputPositionAt?.(targetMs, this.now())
        : null;
    const audioPresentationMs =
      audioPosition === null || audioPosition === undefined
        ? null
        : this.timeline.presentationPerformanceMs("video", audioPosition.timestampMicroseconds);
    const selectionTargetMs = videoSelectionTargetMs(targetMs, audioPresentationMs, this.refreshMs);
    const selection = this.playout.selectNearest(
      targetMs,
      toleranceMs,
      maxLateMs,
      selectionTargetMs,
    );
    for (const dropped of selection.dropped) {
      // 提示しなかったフレームの表示時刻は、止まりの原因 (間に合わなかった段) を決めるのに
      // 使う。表示時刻は選択と同じ基準で求まる
      this.dropLate(dropped, targetMs);
    }
    const draw = selection.draw;
    if (draw === null) {
      return;
    }
    this.lastActivityMs = timestampMs;
    // 表示すると出し先へ所有権が移る (devtools は閉じる) ため、記録に使う値は先に読む
    const timestamp = draw.timestamp;
    // 復号の出力に対応づけた入力の情報も、表示へ渡す前に取り出す
    const input = this.inputsByFrame.get(draw) ?? null;
    this.inputsByFrame.delete(draw);
    const presentation: VideoPlayoutPresentation | undefined =
      input === null
        ? undefined
        : {
            location: input.location,
            keyframe: input.keyframe ?? null,
            arrivalMs: input.arrivalMs ?? null,
          };
    // 出し先は throw しない契約である。それでも表示が止まらないよう、throw したときは
    // フレームを閉じて表示の実績に記録せずに次のフレームへ進む
    let presented: boolean;
    try {
      presented = this.output.present(draw, selection.drawPresentationMs, presentation);
    } catch {
      draw.close();
      presented = false;
    }
    if (!presented) return;
    if (selection.drawPresentationMs === null) {
      this.timeline.recordUntimedVideoPresentation();
    } else {
      // 提示した vsync の推定時刻を記録する。選択目標だけを補正し、実績の時刻は書き換えない。
      // 第 3 引数は Unix epoch マイクロ秒
      this.timeline.recordPresentation(
        "video",
        timestamp,
        BigInt(Math.round((performance.timeOrigin + targetMs) * 1_000)),
      );
    }
  }

  /**
   * rAF のタイムスタンプから表示周期 R を実測する
   *
   * 直近 `REFRESH_SAMPLE_COUNT` 個の間隔の下位 25% を使う。サンプルが 2 つ未満の間は
   * 60 Hz を仮定する。4 tick 分 (約 66.7 ms) を超える間隔は、非表示タブの復帰やメイン
   * スレッドの停止で表示周期が乱れた可能性があるため、サンプルを捨てて取り直す。
   */
  private observeTick(timestampMs: number): void {
    const previousMs = this.lastTickMs;
    this.lastTickMs = timestampMs;
    if (previousMs === null) {
      return;
    }
    const intervalMs = timestampMs - previousMs;
    if (!(intervalMs > 0)) {
      return;
    }
    if (intervalMs > 4 * DEFAULT_REFRESH_MS) {
      // メインスレッドの停止や非表示タブの復帰で 1 tick 分より大きく外れた間隔は、
      // 表示周期が変わった可能性があるため、サンプルを捨てて取り直す
      this.tickIntervalsMs.length = 0;
      this.refreshMs = DEFAULT_REFRESH_MS;
      return;
    }
    this.tickIntervalsMs.push(intervalMs);
    if (this.tickIntervalsMs.length > REFRESH_SAMPLE_COUNT) {
      this.tickIntervalsMs.shift();
    }
    if (this.tickIntervalsMs.length < 2) {
      return;
    }
    this.refreshMs = estimateRefreshMs(this.tickIntervalsMs);
  }

  /**
   * 表示周期の予約を続ける
   *
   * 表示待ちがある間は毎周期続ける。表示待ちが空でも、最後の表示から `IDLE_STOP_MS` までは
   * 続ける (30 fps のようにフレームの到着が表示周期より遅いとき、予約を止めると rAF の
   * 間隔が到着の間隔に引き伸ばされ、表示周期の推定が壊れるため)。予約は 1 つだけ持ち、
   * 予約済みの間は積み増さない。出し先が無くなったときは表示待ちを捨てる。
   */
  private scheduleTick(): void {
    if (this.frameRequest !== null) {
      return;
    }
    if (this.playout.size === 0) {
      // 表示待ちが無くても、最後の表示からしばらくは予約を続ける。止めると、届いた
      // フレームの間隔が rAF の間隔として観測され、表示周期の推定が壊れる
      const lastActivityMs = this.lastActivityMs;
      if (lastActivityMs === null || this.now() - lastActivityMs >= IDLE_STOP_MS) {
        // 次にフレームが届いた最初の tick を外れ値にしない
        this.lastTickMs = null;
        return;
      }
    }
    this.frameRequest = this.requestFrame((timestampMs) => {
      this.frameRequest = null;
      if (!this.isOutputAvailable()) {
        this.clear();
        return;
      }
      this.onTick(timestampMs);
      this.scheduleTick();
    });
  }

  /**
   * 今フレームを出せるかを返す
   *
   * 出し先は throw しない契約である。それでも表示が止まらないよう、throw したときは
   * 出せない (false) として扱う (フレームを閉じ、表示待ちを捨てる側へ倒す)。
   */
  private isOutputAvailable(): boolean {
    try {
      return this.output.isAvailable();
    } catch {
      return false;
    }
  }
}
