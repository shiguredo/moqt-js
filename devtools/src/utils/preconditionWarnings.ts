/**
 * 実行時に「前提から外れた」状態を検出する
 *
 * A/V 同期と再生の判断 (合わせる量の上限、共有の解除の保持、ドリフトの検出、配信側の
 * 追いつきと TIMESTAMP の補正) は、それぞれ「こういう状態までは起きない」という前提の上に
 * 成り立っている。前提から外れると、閾値を触るべきか実装を直すべきかが分からなくなる。
 *
 * 前提から外れた状態は、既にある計器の値を組み合わせれば分かる (新しい計測は要らない)。
 * 判定は 1 秒ごとの観測で行う純関数にし、判定に時間が要るもの (上限に張り付いたまま、
 * 保持が続いたまま、追いつきが繰り返される、追いつきが解除されないまま) は前回の状態を
 * 引数で受けて数え直す。
 * 判定の根拠と、どうなったら何を見直すかは docs/AV_SYNC_DECISIONS.md が持つ。
 *
 * 出す文言は devtools の UI (英語) と「Copy for LLM」の両方に使うため英語にする。
 */

import type { AvSyncStats } from "moqt-js";
import {
  AUDIO_PUBLISH_CATCH_UP_PENDING_TIMEOUT_MS,
  type AudioPublishCatchUpStats,
} from "../../../src/audioPublishCatchUp.ts";
import type { AudioTimestampOffsetStats } from "../../../src/audioTimestampClock.ts";
import {
  PLAYOUT_BASE_UNSHARED_HOLD_MS,
  syncCompensationLimitMs,
} from "../../../src/playout/timeline.ts";

/** 警告の識別子 (devtools の説明とテストが参照する) */
export type PreconditionWarningId =
  // A/V 同期で合わせる量が上限に張り付いたまま戻らない
  | "syncExtraDelayPinnedAtLimit"
  // 基準の共有の解除を保持したまま長く続いている
  | "unsharedHoldContinues"
  // 配信側の TIMESTAMP の補正が動き続けている
  | "timestampOffsetKeepsMoving"
  // 配信側の追いつきが繰り返し始まっている
  | "catchUpKeepsStarting"
  // 配信側の追いつきが解除されないまま続いている
  | "catchUpDoesNotEnd"
  // 復号フレームと AudioContext のサンプルレートが違う (docs/AUDIO_GLITCH_CAUSES.md の A1)
  | "audioSampleRateMismatch"
  // AudioContext が running 以外のまま戻らない (docs/AUDIO_GLITCH_CAUSES.md の B4)
  | "audioContextNotRunning"
  // AudioContext のレートが狭帯域 (Bluetooth HFP の疑い。docs/AUDIO_GLITCH_CAUSES.md の B1 / A5)
  | "audioContextNarrowband";

/**
 * 前提から外れた状態の警告 1 件
 *
 * 「どの判断の前提が外れたか」と「何が起きているか」を分けて持つ。画面では 1 行にまとめ、
 * 「Copy for LLM」では判断の名前から機械的に辿れるようにする。
 */
export interface PreconditionWarning {
  /** 警告の識別子 (英語の短い語。説明とテストが参照する) */
  readonly id: PreconditionWarningId;
  /** 見直す判断 (実装の定数名。どの値を疑うかを示す) */
  readonly decision: string;
  /** 何が起きているか (英語。画面と「Copy for LLM」に出る) */
  readonly message: string;
  /** 判定に使った値 (計器の名前 = 値。どの計器を見ればよいかを示す) */
  readonly values: readonly string[];
}

/**
 * 補償が上限に張り付いているとみなす幅 (ミリ秒)
 *
 * 上限に達すると、足す量は基準差とバッファ差から求めた補償予算になる。観測と観測の間は毎秒
 * `PLAYOUT_DELAY_DECAY_MS_PER_SECOND` (20 ms) だけ戻るが、観測の間隔は映像でも 33 ms で
 * あるため 1 ms も戻らない。5 ms の幅は、上限に達した状態と、達していない状態 (差が
 * 上限 + 不感帯より小さい) を分けるために十分である
 */
export const SYNC_PINNED_TOLERANCE_MS = 5;

/**
 * 上限に張り付いたまま警告を出すまでの時間 (ミリ秒)
 *
 * 旧来の固定上限 100 ms が毎秒 20 ms で戻る 5 秒の 2 倍から決めた閾値を保つ。
 * 現在はバッファ差も予算に含めるため、あらゆる補償量が 10 秒以内で戻る保証ではない。
 * 可変予算そのものへの張り付きが続く場合に、経路と出力の遅延を確認する目安とする
 */
export const SYNC_PINNED_MIN_MS = 10_000;

/**
 * 共有の解除を保持したまま警告を出すまでの時間 (ミリ秒)
 *
 * 解除のきっかけが去って差が戻れば、保持は `PLAYOUT_BASE_UNSHARED_RELEASE_MS` (2 秒) で
 * 解除される。2 秒で解除されずに保持が続くのは、差が戻っていない (きっかけが去っていない)
 * 場合か、差が同じ水準のままで閾値だけが動いた場合である。保持そのものは
 * `PLAYOUT_BASE_UNSHARED_HOLD_MS` (30 秒) で満了するため、満了の手前 (2/3) で出して
 * 「A/V の基準が 20 秒以上共有されていない」ことを見えるようにする
 */
export const UNSHARED_HOLD_WARN_MS = (PLAYOUT_BASE_UNSHARED_HOLD_MS / 3) * 2;

/**
 * 配信側の補正が動き続けているとみなす傾き (ミリ秒 / 秒)
 *
 * 実リレーの E2E (tests/e2e/relay/audio-timestamp.spec.ts の
 * `TIMESTAMP_SLOPE_MAX_MS_PER_SECOND`) が「一定のずれに収まっている」ことの上限に使って
 * いる値である。実測では定常状態の傾きは 0.0 ms/秒であり、壁時計からずれていく場合は
 * 20 ms/秒 を超える (10 秒で 217 ms ずれた)。読み出しの遅れの段差 (実測で 160 ms) でも
 * この値には届かない。
 *
 * この速さで補正が動くと、受信側の基準の差は 1 秒に 5 ms 動き、ドリフトの判定
 * (`PLAYOUT_BASE_DRIFT_MS` = 50 ms が `PLAYOUT_BASE_DRIFT_CONFIRM_MS` = 6 秒続く) に
 * 10 秒ほどで届く
 */
export const TIMESTAMP_SLOPE_WARN_MS_PER_SECOND = 5;

/**
 * 傾きを判定するのに要る観測の数
 *
 * 短い方の傾きの窓 (`AUDIO_TIMESTAMP_SLOPE_WINDOW_MS` = 10 秒) を埋める数にする。音声は
 * 20 ms ごとに観測するため 10 秒で約 500 個である (src/audioTimestampClock.ts の
 * 「2 秒の窓には約 100 個」と同じ割合)。これより少ないと、傾きがまだ出ていない配信の
 * 直後を判定してしまう
 */
export const TIMESTAMP_SLOPE_MIN_SAMPLES = 500;

/**
 * 追いつきが頻発しているとみなす窓 (ミリ秒)
 *
 * 1 分にする。1 分あれば、上限 (床 + 40 ms) を超えて溜まった遅れが、キューに溜まった分を
 * はき切るまでに何回往復したかを数えられる
 */
export const CATCH_UP_WARN_WINDOW_MS = 60_000;

/**
 * 窓の中で許す追いつきの開始回数
 *
 * 追いつきが 1 回始まると、キューが 1 パケット (20 ms) 以下まで減るまで捨て続ける。
 * 捨てる量は少なくとも上限を超えた分であり、上限の下限 (`AUDIO_PUBLISH_CATCH_UP_MIN_MS`
 * = 60 ms) のときで 3 パケット分にあたる。1 分に 3 回始まるなら、少なくとも 1 分に
 * 9 パケット (180 ms) の音が欠ける。音声は実時間で符号化できるという前提が崩れている。
 *
 * 開始は上限を超えた状態が `AUDIO_PUBLISH_CATCH_UP_CONFIRM_MS` (100 ms) 続いた後か、
 * 符号化のキューが単独で上限を超えた状態が `AUDIO_PUBLISH_CATCH_UP_QUEUE_CONFIRM_FRAMES`
 * (2 フレーム) 続いた後である (audioPublishCatchUp.ts)。一過性の超過 (実測: 最長 18 ms)
 * では始まらないため、これが 1 分に 3 回来るのは、上限を超えた状態が繰り返し続いている
 * ことを意味する
 */
export const CATCH_UP_WARN_STARTS = 3;

/**
 * 追いつきが解除されないまま続いているとみなす時間 (ミリ秒)
 *
 * 追いつきは、符号化のキューに残っている長さが 1 パケット
 * (`AUDIO_PUBLISH_CATCH_UP_RESUME_MS` = 20 ms) 以下になればやめる。出力が返らない記録は
 * `AUDIO_PUBLISH_CATCH_UP_PENDING_TIMEOUT_MS` (5 秒) で捨てられるため、記録も、そこから
 * 求める長さも、遅くとも 5 秒で 0 になる。それだけ続いたうえで捨て続けているのは、解除の
 * 条件が満たせていない (状態が抜けられていない) ということである。捨てた数が増えていない
 * (フレームが届いていない) 場合は、別の失敗であり警告にしない。
 *
 * 実測 (moqt-devtools、2026-10-14) では、追いつきを始めた後 11 秒以上解除されず、1805
 * フレーム (14440 ms) を捨てたまま音声が送られなくなった。開始は 1 回だけであり、
 * `catchUpKeepsStarting` (開始回数を見る) には現れない
 */
export const CATCH_UP_STUCK_WARN_MS = AUDIO_PUBLISH_CATCH_UP_PENDING_TIMEOUT_MS;

/**
 * AudioContext のレートが狭帯域だとみなすサンプルレート (Hz)
 *
 * Bluetooth のヘッドセットは、マイクも使うと HFP (SCO) へ切り替わり、その間の出力は
 * 8 / 16 kHz になる。広帯域の音をこのレートの AudioContext で鳴らすと、折り返しと
 * レート変換の劣化が乗る (docs/AUDIO_GLITCH_CAUSES.md の B3 / A5)
 */
export const AUDIO_CONTEXT_NARROWBAND_SAMPLE_RATES: readonly number[] = [8_000, 16_000];

/**
 * AudioContext が running 以外のまま警告を出すまでの時間 (ミリ秒)
 *
 * `suspend` は Bluetooth の接続 / 切断、出力デバイスの変更、Safari の interrupted で
 * 起きる。短い停止はその後の操作で戻るため、続いているものだけを警告にする。判定は
 * 1 秒ごとの観測であり、1 回の観測の揺らぎで出さない長さにする
 * (docs/AUDIO_GLITCH_CAUSES.md の B4)
 */
export const AUDIO_CONTEXT_NOT_RUNNING_WARN_MS = 2_000;

/**
 * 受信側の音声出力 (AudioContext と出力機器) の診断
 *
 * どれも受信した音声を鳴らす経路が持つ観測値である。この層は playout の計器 (予約・穴・
 * 段差) からは見えないため、計器が 0 のまま音が途切れたときに下流を疑う材料になる
 * (docs/AUDIO_GLITCH_CAUSES.md の B4)
 */
export interface SubscriberAudioOutputInput {
  /** 受信した音声を再生するか。AudioContext の状態の警告は再生中だけ出す */
  readonly playbackEnabled: boolean;
  /** 再生の AudioContext の状態。AudioContext が無ければ null */
  readonly contextState: AudioContextState | null;
  /** 再生に使った AudioContext のサンプルレート (Hz)。無ければ null */
  readonly contextSampleRate: number | null;
  /** 直近に復号したフレーム (AudioData) のサンプルレート (Hz)。まだ復号していなければ null */
  readonly decodedSampleRate: number | null;
  /** AudioContext と復号フレームのサンプルレートが違った回数 (累積) */
  readonly sampleRateMismatchFrames: number;
  /** Context から出力システムへ渡すまでの処理遅延 (ms)。未再生なら null */
  readonly baseLatencyMs: number | null;
  /** 出力デバイスが報告する推定遅延 (ms)。未対応または未再生なら null */
  readonly outputLatencyMs: number | null;
}

/** 受信側の警告の判定の状態 (観測のたびに持ち回る) */
export interface SubscriberWarningState {
  /** 同期の補償が上限に張り付き始めた時刻 (ミリ秒)。張り付いていなければ null */
  readonly syncPinnedSinceMs: number | null;
  /** 共有の解除の保持が始まった時刻 (ミリ秒)。保持していなければ null */
  readonly unsharedHoldSinceMs: number | null;
  /**
   * AudioContext が running 以外になり始めた時刻 (ミリ秒)
   *
   * running に戻るか AudioContext が無くなれば null に戻す。続いた時間で警告を出す
   */
  readonly audioContextNotRunningSinceMs: number | null;
}

/** 受信側の判定の結果 */
export interface SubscriberWarningUpdate {
  /** 次の判定に使う状態 */
  readonly state: SubscriberWarningState;
  /** 前提から外れている状態 (外れていなければ空) */
  readonly warnings: readonly PreconditionWarning[];
}

/** 配信側の追いつきの記録 1 件 */
interface CatchUpSample {
  /** 観測した時刻 (ミリ秒) */
  readonly atMs: number;
  /** そのときの `catchUpStarts` の値 */
  readonly starts: number;
}

/** 配信側の警告の判定の状態 */
export interface PublisherWarningState {
  /**
   * 追いつきの開始回数の記録 (古い順、`CATCH_UP_WARN_WINDOW_MS` の分だけ)
   *
   * 累積の値だけでは「増え続けている」かどうかが分からないため、観測のたびに記録して
   * 窓の中の増加を数える
   */
  readonly catchUpSamples: readonly CatchUpSample[];
  /** 追いつきが続き始めた時刻 (ミリ秒)。続いていなければ null */
  readonly catchUpSinceMs: number | null;
  /**
   * 追いつきが続き始めた時点の `droppedFrames`。続いていなければ null
   *
   * 続いていることだけを見ると、フレームが届かなくなった (追いつきの状態が残ったまま
   * 読み出しが止まった) 場合も警告になる。捨てた数が増えているかどうかで分ける
   */
  readonly catchUpDroppedAtStart: number | null;
}

/** 配信側の判定の入力 */
export interface PublisherWarningInput {
  /** 音声の TIMESTAMP の補正の観測。まだ観測していなければ null */
  readonly timestampOffset: AudioTimestampOffsetStats | null;
  /** 音声の追いつきの観測 */
  readonly catchUp: AudioPublishCatchUpStats;
}

/** 配信側の判定の結果 */
export interface PublisherWarningUpdate {
  /** 次の判定に使う状態 */
  readonly state: PublisherWarningState;
  /** 前提から外れている状態 (外れていなければ空) */
  readonly warnings: readonly PreconditionWarning[];
}

/** 空の状態 (購読や配信を始める前) */
export const EMPTY_SUBSCRIBER_WARNING_STATE: SubscriberWarningState = {
  syncPinnedSinceMs: null,
  unsharedHoldSinceMs: null,
  audioContextNotRunningSinceMs: null,
};

/** 空の状態 (配信を始める前) */
export const EMPTY_PUBLISHER_WARNING_STATE: PublisherWarningState = {
  catchUpSamples: [],
  catchUpSinceMs: null,
  catchUpDroppedAtStart: null,
};

/** 数値を 1 桁のミリ秒で書く (計器の表示と桁を合わせる) */
function formatMs(value: number): string {
  return `${value.toFixed(1)} ms`;
}

/**
 * 受信側 (A/V 同期と音声出力) の前提から外れた状態を検出する
 *
 * 見るのは次のものである。前半の 2 つは「合わせる量の上限」と「共有の解除の保持」という、
 * この 1 週間で入れた判断の前提が崩れたことを示す。後半の 3 つは、音声を鳴らす経路
 * (AudioContext と実出力機器) が playout の想定から外れたことを示す
 * (docs/AUDIO_GLITCH_CAUSES.md の A1 / B4)。
 *
 * - 同期の補償 (`syncExtraDelayMs`) が上限に張り付いたまま戻らない。差が上限より大きい
 *   ため、残りは A/V のずれとして残っている
 * - 基準を共有できていない理由 (`unsharedReason`) が `hold` のまま長く続いている。解除の
 *   きっかけが去っていれば 2 秒で解除されるため、続くのは差が戻っていないか、閾値だけが
 *   動いた解除が繰り返されているかである
 * - 復号フレームと AudioContext のサンプルレートが違う。出力側の AudioWorklet が
 *   連続した PCM としてレート変換する。実出力のクリックの有無は別に検査する
 * - 再生が有効なのに AudioContext が running 以外のまま続いている。予約した音が鳴らない
 * - AudioContext のレートが狭帯域 (8 / 16 kHz) である。Bluetooth HFP の疑いがある
 *
 * @param previous - 前回の状態。まだ無ければ null
 * @param snapshot - 今の同期の推定値
 * @param nowMs - 今の時刻 (ミリ秒)
 * @param audioOutput - 音声出力の診断。省略したとき (null) は音声出力の警告を出さない
 */
export function detectSubscriberWarnings(
  previous: SubscriberWarningState | null,
  snapshot: AvSyncStats,
  nowMs: number,
  audioOutput: SubscriberAudioOutputInput | null = null,
): SubscriberWarningUpdate {
  const state = previous ?? EMPTY_SUBSCRIBER_WARNING_STATE;
  const delays = snapshot.delays;
  const warnings: PreconditionWarning[] = [];

  // 上限に張り付いたままか。基準を共有している間だけ意味を持つ (共有していない間は
  // 足した分を戻すため、上限に留まらない)
  // 同期本体と同じ符号付きの予算を使う。基準の差を相殺するバッファ差は加算しない。
  const capMs = delays.presentationDelayCapMs;
  // 総遅延の目標に含まれる基準の遅れは、再生側の待ちにもう一度足さない。
  const ownDelayMs = (track: typeof delays.audio) => {
    const targetMs = (snapshot.targetLatencyMs ?? 0) - snapshot.targetLatencyLimitedMs;
    const remainingMs = targetMs - Math.max(0, track.baseDelayMs ?? 0);
    return Math.min(capMs, Math.max(track.jitterDelayMs ?? 0, remainingMs));
  };
  const audioOwnMs = ownDelayMs(delays.audio);
  const videoOwnMs = ownDelayMs(delays.video);
  const bufferDifferenceMs = audioOwnMs + delays.audioPlayoutCorrectionMs - videoOwnMs;
  const differenceMs = (delays.baseDifferenceMs ?? 0) + bufferDifferenceMs;
  const leading = differenceMs >= 0 ? "video" : "audio";
  const extraMs = delays[leading].syncExtraDelayMs;
  const limitMs = Math.min(
    Math.max(0, capMs - (leading === "audio" ? audioOwnMs : videoOwnMs)),
    syncCompensationLimitMs(delays.baseDifferenceMs ?? 0, bufferDifferenceMs),
  );
  const pinned =
    delays.sharingBases &&
    delays.baseDifferenceMs !== null &&
    limitMs > 0 &&
    Math.abs(differenceMs) > limitMs + SYNC_PINNED_TOLERANCE_MS &&
    extraMs >= limitMs - SYNC_PINNED_TOLERANCE_MS;
  const syncPinnedSinceMs = pinned ? (state.syncPinnedSinceMs ?? nowMs) : null;
  if (syncPinnedSinceMs !== null && nowMs - syncPinnedSinceMs >= SYNC_PINNED_MIN_MS) {
    warnings.push({
      id: "syncExtraDelayPinnedAtLimit",
      decision: "PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS",
      message:
        `A/V sync compensation stayed within ${SYNC_PINNED_TOLERANCE_MS} ms of the limit for ` +
        `${Math.round((nowMs - syncPinnedSinceMs) / 1000)} s. The difference between the two ` +
        "tracks is larger than the compensable amount, so the rest is left as A/V skew. " +
        "Reconsider the limit, or the TIMESTAMP clock of the track with the larger baseDelayMs.",
      values: [
        `syncExtraDelayMs=${formatMs(extraMs)}`,
        `limitMs=${limitMs}`,
        `heldMs=${Math.round(nowMs - syncPinnedSinceMs)}`,
        `baseDifferenceMs=${delays.baseDifferenceMs === null ? "-" : formatMs(delays.baseDifferenceMs)}`,
        `sharingBases=${delays.sharingBases}`,
      ],
    });
  }

  // 共有の解除を保持したままか
  const holding = delays.unsharedReason === "hold";
  const unsharedHoldSinceMs = holding ? (state.unsharedHoldSinceMs ?? nowMs) : null;
  if (unsharedHoldSinceMs !== null && nowMs - unsharedHoldSinceMs >= UNSHARED_HOLD_WARN_MS) {
    warnings.push({
      id: "unsharedHoldContinues",
      decision: "PLAYOUT_BASE_UNSHARED_HOLD_MS",
      message:
        `The bases have stayed unshared for ${Math.round((nowMs - unsharedHoldSinceMs) / 1000)} s ` +
        "while the reason is hold. The early release (the difference returned for " +
        "PLAYOUT_BASE_UNSHARED_RELEASE_MS after the trigger went away) did not happen, so the " +
        "difference never came back to the compensable range. Reconsider the hold, or why the " +
        "difference keeps moving (baseDriftMsPerSecond) or stays out of range.",
      values: [
        `unsharedReason=${delays.unsharedReason}`,
        `heldMs=${Math.round(nowMs - unsharedHoldSinceMs)}`,
        `baseDifferenceMs=${delays.baseDifferenceMs === null ? "-" : formatMs(delays.baseDifferenceMs)}`,
        `baseDriftMsPerSecond=${delays.baseDriftMsPerSecond === null ? "-" : formatMs(delays.baseDriftMsPerSecond)}`,
        `baseUnsharedReturnMs=${delays.baseUnsharedReturnMs === null ? "-" : formatMs(delays.baseUnsharedReturnMs)}`,
        `presentationDelayCapMs=${formatMs(delays.presentationDelayCapMs)}`,
      ],
    });
  }

  // 音声出力 (AudioContext と実出力機器) の警告は、判定のまとまりを別の関数に置く。
  // この関数は同期の推定と音声出力の 2 種類の入力を受けるため、条件を 1 か所に足すと
  // 複雑度の上限を超える (判定そのものは同じ形で読めるよう、関数を分けている)
  const audioOutputWarnings =
    audioOutput === null
      ? { warnings: [], audioContextNotRunningSinceMs: null }
      : detectAudioOutputWarnings(audioOutput, state, nowMs);

  return {
    state: {
      syncPinnedSinceMs,
      unsharedHoldSinceMs,
      audioContextNotRunningSinceMs: audioOutputWarnings.audioContextNotRunningSinceMs,
    },
    // 同期の警告の後ろに音声出力の警告を並べる (並びは画面の表示順になる)
    warnings: [...warnings, ...audioOutputWarnings.warnings],
  };
}

/** 音声出力の警告の判定結果 */
interface AudioOutputWarningUpdate {
  /** 前提から外れている状態 (外れていなければ空) */
  readonly warnings: readonly PreconditionWarning[];
  /** 次の判定に使う、AudioContext が running 以外になり始めた時刻 (ミリ秒) */
  readonly audioContextNotRunningSinceMs: number | null;
}

/**
 * 音声出力 (AudioContext と実出力機器) の前提から外れた状態を検出する
 *
 * 見るのは次の 3 つであり、どれも playout の計器 (予約・穴・段差) からは見えない層の
 * 出来事である (docs/AUDIO_GLITCH_CAUSES.md の A1 / B4)。
 *
 * - 復号フレームと AudioContext のサンプルレートが違う。出力側の AudioWorklet が
 *   連続した PCM としてレート変換する。実出力のクリックの有無は別に検査する
 * - 再生が有効なのに AudioContext が running 以外のまま続いている。予約した音が鳴らない
 * - AudioContext のレートが狭帯域 (8 / 16 kHz) である。Bluetooth HFP の疑いがある
 *
 * @param audioOutput - 音声出力の診断
 * @param previous - 前回の状態 (AudioContext が running 以外になり始めた時刻を持つ)
 * @param nowMs - 今の時刻 (ミリ秒)
 */
function detectAudioOutputWarnings(
  audioOutput: SubscriberAudioOutputInput,
  previous: SubscriberWarningState,
  nowMs: number,
): AudioOutputWarningUpdate {
  const warnings: PreconditionWarning[] = [];

  // 復号フレームと AudioContext のサンプルレートが違うか。違うと出力側の AudioWorklet が
  // 連続した PCM としてレート変換する条件の警告であり、実出力のクリックの観測とは区別する。
  // 回数は購読の間の累積なので、一度でも食い違えば出す。
  if (audioOutput.sampleRateMismatchFrames > 0) {
    warnings.push({
      id: "audioSampleRateMismatch",
      decision: "AUDIO_GLITCH_CAUSES_A1",
      message:
        "The decoded audio and the AudioContext use different sample rates: " +
        `${audioOutput.sampleRateMismatchFrames} decoded frames did not match. ` +
        "The AudioWorklet resamples the continuous PCM. This counter identifies the resampling " +
        "condition; it does not measure output overlap or audible clicks. " +
        "Reconsider the AudioContext sample rate, or whether the decoder returns the " +
        "configured rate.",
      values: [
        `sampleRateMismatchFrames=${audioOutput.sampleRateMismatchFrames}`,
        `contextSampleRate=${audioOutput.contextSampleRate ?? "-"}`,
        `decodedSampleRate=${audioOutput.decodedSampleRate ?? "-"}`,
      ],
    });
  }

  // AudioContext が running 以外のまま戻らないか。suspend の間は予約した音が鳴らず、
  // 復帰すると予約済みの音が飛ぶ / 段差になる (docs/AUDIO_GLITCH_CAUSES.md の B4)
  const contextState = audioOutput.contextState;
  const contextSampleRate = audioOutput.contextSampleRate;
  const notRunning =
    audioOutput.playbackEnabled && contextState !== null && contextState !== "running";
  const audioContextNotRunningSinceMs = notRunning
    ? (previous.audioContextNotRunningSinceMs ?? nowMs)
    : null;
  if (
    audioContextNotRunningSinceMs !== null &&
    nowMs - audioContextNotRunningSinceMs >= AUDIO_CONTEXT_NOT_RUNNING_WARN_MS
  ) {
    warnings.push({
      id: "audioContextNotRunning",
      decision: "AUDIO_CONTEXT_STATE",
      message:
        `Audio playback is enabled but the AudioContext stayed in state "${contextState ?? "-"}" ` +
        `(not running) for ${Math.round((nowMs - audioContextNotRunningSinceMs) / 1000)} s. ` +
        "Scheduled sounds do not play while the context is suspended. The playback toggle does " +
        "not resume the context automatically, so a suspend caused by a Bluetooth connection " +
        "change, an output device change or an interruption stays until playback is toggled " +
        "again. Reconsider whether to resume the context when it leaves running, or how the " +
        "output device change is handled.",
      values: [
        `contextState=${contextState ?? "-"}`,
        `heldMs=${Math.round(nowMs - audioContextNotRunningSinceMs)}`,
        `contextSampleRate=${contextSampleRate ?? "-"}`,
        `baseLatencyMs=${audioOutput.baseLatencyMs}`,
        `outputLatencyMs=${audioOutput.outputLatencyMs}`,
      ],
    });
  }

  // AudioContext のレートが狭帯域か。Bluetooth のヘッドセットはマイクも使うと HFP へ
  // 切り替わり、出力が 8 / 16 kHz になることがある。広帯域の音をこのレートで鳴らすと
  // 折り返しとレート変換の劣化が乗る (docs/AUDIO_GLITCH_CAUSES.md の B1 / A5)
  if (
    contextState === "running" &&
    contextSampleRate !== null &&
    AUDIO_CONTEXT_NARROWBAND_SAMPLE_RATES.includes(contextSampleRate)
  ) {
    warnings.push({
      id: "audioContextNarrowband",
      decision: "AUDIO_CONTEXT_SAMPLE_RATE",
      message:
        `The AudioContext is running at ${contextSampleRate} Hz, which is a narrowband rate ` +
        `(${AUDIO_CONTEXT_NARROWBAND_SAMPLE_RATES.join(" / ")} Hz). Bluetooth headsets switch to ` +
        "HFP (handsfree) when their microphone is in use, and the default output can become " +
        `narrowband; wideband audio is then played through this rate (decoded at ` +
        `${audioOutput.decodedSampleRate ?? "-"} Hz). Check whether the microphone and the ` +
        "speaker share the same Bluetooth device, or whether the output device is in HFP mode.",
      values: [
        `contextSampleRate=${contextSampleRate}`,
        `decodedSampleRate=${audioOutput.decodedSampleRate ?? "-"}`,
        `contextState=${contextState}`,
      ],
    });
  }

  return { warnings, audioContextNotRunningSinceMs };
}

/**
 * 配信側 (TIMESTAMP の補正と追いつき) の前提から外れた状態を検出する
 *
 * 見るのは次の 2 つである。
 *
 * - 「読み出した壁時計 - `AudioData.timestamp`」の傾きが 0 から離れている。音声の時計と
 *   壁時計が同じ速さでは進まないという前提が崩れており、補正が動き続ける
 * - 追いつきの開始回数が窓の中で増え続けている。音声は実時間で符号化できるという前提が
 *   崩れており、古いフレームを捨て続けている
 *
 * @param previous - 前回の状態。まだ無ければ null
 * @param input - 今の観測
 * @param nowMs - 今の時刻 (ミリ秒)
 */
export function detectPublisherWarnings(
  previous: PublisherWarningState | null,
  input: PublisherWarningInput,
  nowMs: number,
): PublisherWarningUpdate {
  const state = previous ?? EMPTY_PUBLISHER_WARNING_STATE;
  const warnings: PreconditionWarning[] = [];

  // 補正の傾き。観測が窓を埋めるまでは判定しない
  const offset = input.timestampOffset;
  if (offset !== null && offset.samples >= TIMESTAMP_SLOPE_MIN_SAMPLES) {
    const slopeMsPerSecond = offset.slope60sMsPerSecond ?? offset.slope10sMsPerSecond;
    if (
      slopeMsPerSecond !== null &&
      Math.abs(slopeMsPerSecond) >= TIMESTAMP_SLOPE_WARN_MS_PER_SECOND
    ) {
      warnings.push({
        id: "timestampOffsetKeepsMoving",
        decision: "AUDIO_TIMESTAMP_OFFSET_RISE_HOLD_MS",
        message:
          "The audio TIMESTAMP offset keeps moving. The audio clock and the wall clock do not " +
          "tick at the same rate, so the correction has to follow it and the receiver sees the " +
          "base difference moving. Reconsider how much of the movement is treated as a clock " +
          "drift (the rise limit and the rise hold), or the audio clock itself.",
        values: [
          `slope60sMsPerSecond=${offset.slope60sMsPerSecond === null ? "-" : formatMs(offset.slope60sMsPerSecond)}`,
          `slope10sMsPerSecond=${offset.slope10sMsPerSecond === null ? "-" : formatMs(offset.slope10sMsPerSecond)}`,
          `limitMsPerSecond=${TIMESTAMP_SLOPE_WARN_MS_PER_SECOND}`,
          `currentMs=${formatMs(offset.currentMs)}`,
          `minMs=${formatMs(offset.minMs)}`,
          `maxMs=${formatMs(offset.maxMs)}`,
          `appliedMs=${offset.appliedMs === null ? "-" : formatMs(offset.appliedMs)}`,
          `samples=${offset.samples}`,
        ],
      });
    }
  }

  // 追いつきの開始回数。配信をやり直すと 0 に戻るため、減ったら記録を捨てる
  const restarted = state.catchUpSamples.some(
    (sample) => sample.starts > input.catchUp.catchUpStarts,
  );
  const kept = restarted ? [] : state.catchUpSamples;
  // 窓の端の記録も残す。落とすと、1 秒ごとの観測では窓が 59 秒にしかならず、60 秒たつまで
  // 判定が始まらない
  const catchUpSamples = [
    ...kept.filter((sample) => sample.atMs >= nowMs - CATCH_UP_WARN_WINDOW_MS),
    { atMs: nowMs, starts: input.catchUp.catchUpStarts },
  ];
  const oldest = catchUpSamples[0];
  if (
    oldest !== undefined &&
    nowMs - oldest.atMs >= CATCH_UP_WARN_WINDOW_MS &&
    input.catchUp.catchUpStarts - oldest.starts >= CATCH_UP_WARN_STARTS
  ) {
    warnings.push({
      id: "catchUpKeepsStarting",
      decision: "AUDIO_PUBLISH_CATCH_UP_GROWTH_MS",
      message:
        `Audio catch-up started ${input.catchUp.catchUpStarts - oldest.starts} times in the last ` +
        `${Math.round(CATCH_UP_WARN_WINDOW_MS / 1000)} s. Each start drops the queued audio down ` +
        "to one packet, so the encoder is not keeping real time. Reconsider the catch-up " +
        "thresholds, or whether dropping is the right policy for this content (audioCatchUp).",
      values: [
        `catchUpStarts=${input.catchUp.catchUpStarts}`,
        `startsInWindow=${input.catchUp.catchUpStarts - oldest.starts}`,
        `windowMs=${CATCH_UP_WARN_WINDOW_MS}`,
        `policy=${input.catchUp.policy}`,
        `droppedFrames=${input.catchUp.droppedFrames}`,
        `droppedMs=${formatMs(input.catchUp.droppedMs)}`,
        `floorMs=${input.catchUp.floorMs === null ? "-" : formatMs(input.catchUp.floorMs)}`,
        `lagMs=${input.catchUp.lagMs === null ? "-" : formatMs(input.catchUp.lagMs)}`,
      ],
    });
  }

  // 追いつきが解除されないまま続いているか。続いている間は符号化へ投入しないため、
  // キューに残っている長さも記録も減らないことがある (実測: 1805 フレーム・14440 ms を
  // 捨てたまま固定され、音声が一切送られなくなった)
  const catchingUp = input.catchUp.catchingUp;
  // 配信をやり直すと累積の値は 0 に戻る。前の配信の時刻と回数を持ち越すと、始まった直後に
  // 警告が出る (時刻) か、捨てた数が前の配信を超えるまで出ない (回数) ため、減っていたら
  // 数え直す
  const restartedFromDrops =
    state.catchUpDroppedAtStart !== null &&
    input.catchUp.droppedFrames < state.catchUpDroppedAtStart;
  const catchUpSinceMs = catchingUp
    ? ((restartedFromDrops ? null : state.catchUpSinceMs) ?? nowMs)
    : null;
  const catchUpDroppedAtStart = catchingUp
    ? ((restartedFromDrops ? null : state.catchUpDroppedAtStart) ?? input.catchUp.droppedFrames)
    : null;
  const droppedSinceStart =
    catchUpDroppedAtStart === null ? 0 : input.catchUp.droppedFrames - catchUpDroppedAtStart;
  if (
    catchUpSinceMs !== null &&
    nowMs - catchUpSinceMs >= CATCH_UP_STUCK_WARN_MS &&
    droppedSinceStart > 0
  ) {
    warnings.push({
      id: "catchUpDoesNotEnd",
      decision: "AUDIO_PUBLISH_CATCH_UP_PENDING_TIMEOUT_MS",
      message:
        `Audio catch-up has continued for ${Math.round((nowMs - catchUpSinceMs) / 1000)} s without ` +
        `ending and is still dropping frames. Records of frames with no encoder output are dropped ` +
        `after ${AUDIO_PUBLISH_CATCH_UP_PENDING_TIMEOUT_MS / 1000} s, so the queued audio must fall ` +
        "to one packet by then. If it does not, the state cannot clear and no audio is sent. Check " +
        "whether pendingMs agrees with pendingFrames (the queued length must not exceed the " +
        "records) and whether the encoder is producing output.",
      values: [
        `heldMs=${Math.round(nowMs - catchUpSinceMs)}`,
        `catchingUp=${catchingUp}`,
        `catchUpStarts=${input.catchUp.catchUpStarts}`,
        `droppedSinceStart=${droppedSinceStart}`,
        `droppedFrames=${input.catchUp.droppedFrames}`,
        `droppedMs=${formatMs(input.catchUp.droppedMs)}`,
        `lagMs=${input.catchUp.lagMs === null ? "-" : formatMs(input.catchUp.lagMs)}`,
        `readLagMs=${formatMs(input.catchUp.readLagMs)}`,
        `pendingMs=${formatMs(input.catchUp.pendingMs)}`,
        `pendingFrames=${input.catchUp.pendingFrames}`,
      ],
    });
  }

  return { state: { catchUpSamples, catchUpSinceMs, catchUpDroppedAtStart }, warnings };
}

/**
 * 警告 1 件を画面 1 行にする
 *
 * 識別子で始め、判定に使った値を括弧の中に並べる。どの計器を見ればよいかが行だけで分かる
 */
export function formatPreconditionWarning(warning: PreconditionWarning): string {
  const values = warning.values.length === 0 ? "" : ` (${warning.values.join(", ")})`;
  return `${warning.id}: ${warning.message}${values}`;
}
