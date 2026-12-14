/**
 * PlayoutTimeline の単体テスト
 *
 * 音声と映像の表示時刻を 1 つの式で決める規則を固定する。
 * 表示時刻 = TIMESTAMP + 基準の遅れ + 表示の遅れ であり、基準の遅れはトラックごとの
 * 「復号の出力の時刻 - TIMESTAMP」の窓の最小値、表示の遅れはトラックごとの jitter buffer の
 * 遅延 (音声は到着の揺らぎ + 出力の先行量、映像は揺らぎの百分位) である。
 *
 * A/V 同期は共通基準が有効な場合、先行側の目標を後行側へ揃える。
 * 過去の補償を次の必要量へ足し戻さず、固定の先行量も残さない。
 *
 * PBT (観測の順序と揺らぎの任意の列に対する不変条件) は src/playout/timeline.prop.ts が固定する。
 */

import { test, assert } from "vite-plus/test";
import {
  AUDIO_PLAYOUT_ARRIVAL_DELAY_MS,
  AUDIO_PLAYOUT_DELAY_FLOOR_MS,
  MAX_PLAYOUT_DELAY_MS,
  PLAYOUT_DISCONTINUITY_MS,
  PLAYOUT_BASE_DRIFT_CONFIRM_MS,
  PLAYOUT_BASE_DRIFT_MS,
  PLAYOUT_BASE_MAX_DIFFERENCE_MIN_MS,
  PLAYOUT_BASE_UNSHARED_HOLD_MS,
  PLAYOUT_BASE_UNSHARED_RELEASE_MS,
  PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS,
  PLAYOUT_QUEUE_HEADROOM_FRAMES,
  PlayoutTimeline,
  SYNC_MIN_DELTA_MS,
} from "./timeline";
import { PlayoutBuffer } from "./buffer";

// 出力観測の揺れを制御へ戻しても、同期の待ちが累積しないことを試す。
const OUTPUT_OBSERVATION_JITTER_MS = 30;

test("音声の最小待ち時間は出力の先行量と分けて設定できる", () => {
  const timeline = new PlayoutTimeline({
    timeOriginMs: 0,
    maxQueuedFrames: 24,
    audioMinDelayMs: 10,
  });
  // 静かな経路では指定した下限を使う。低い設定でも実出力に必要な待ちは削らない。
  timeline.observe("audio", 1000, 1000000);
  assert.equal(timeline.playoutDelayMs, 10);
  assert.equal(timeline.audioArrivalDelayMs, 10);
  timeline.observeAudioOutputLead(35, 1000);
  assert.equal(timeline.playoutDelayMs, 35);
  timeline.reset();
  assert.equal(timeline.audioDelayStats().targetMs, 10, "初期化後も利用者の下限を保つこと");
});

// 音声の再生を有効にした最初の観測で、未観測の固定値を余分に上乗せしない。
// 出力時計の観測が無い開始時は 50 ms の下限を使う。
test("音声の開始時は 50 ms の下限を使う", () => {
  const timeline = new PlayoutTimeline({ timeOriginMs: 0, maxQueuedFrames: 24 });
  timeline.observe("video", 1_000, 1_000_000);
  timeline.observe("audio", 1_000, 1_000_000);
  assert.equal(timeline.playoutDelayMs, 50, "出力時計が未観測でも下限を使うこと");
  assert.closeTo(timeline.videoDelayMs ?? 0, 50, 0.01, "映像は必要な音声の遅れだけ待つこと");
});

// 基準が 130 ms 違う場合でも、既知のバッファ差と区別する。補償しない基準の差は
// 30 ms 残す一方、音声に必要な 50 ms は映像にも反映する。
test("時計に由来しうる基準の差だけを 100 ms で保護する", () => {
  const timeline = new PlayoutTimeline({ timeOriginMs: 0, maxQueuedFrames: 24 });
  timeline.observe("video", 1_000, 1_000_000);
  timeline.observe("audio", 1_130, 1_000_000);
  assert.isTrue(timeline.sharingBases);
  assert.equal(timeline.videoDelayMs, 150, "基準の 100 ms とバッファの 50 ms を補償すること");
  const { audio, video } = timeline.delayBreakdown;
  assert.equal(
    (audio.presentationDelayMs ?? 0) - (video.presentationDelayMs ?? 0),
    30,
    "保護した基準の差を補償しないこと",
  );
});

test("基準の差とバッファの差が逆向きでも実際に先行する映像を待たせる", () => {
  const timeline = new PlayoutTimeline({ timeOriginMs: 0, maxQueuedFrames: 24 });
  timeline.observe("video", 1_000, 1_000_000);
  timeline.observe("audio", 1_200, 1_000_000);
  for (let index = 0; index < 20; index++) {
    const timestampMs = 1_180 + index * 20;
    timeline.observe("video", timestampMs + 160, timestampMs * 1_000);
  }
  const { audio, video } = timeline.delayBreakdown;
  assert.isTrue(timeline.sharingBases);
  assert.equal(video.jitterDelayMs, 160, "映像のバッファが基準の差を部分的に相殺すること");
  assert.equal(audio.syncExtraDelayMs, 0, "実際には遅い音声をさらに遅らせないこと");
  // 200 + 50 - 160 = 90 ms の先行は保護幅内であり、同じ時刻へ揃う。
  assert.closeTo((audio.presentationDelayMs ?? 0) - (video.presentationDelayMs ?? 0), 0, 0.01);
});

test("音声の残差が周期的に上下しても共通の遅延を積み上げない", () => {
  const timeline = new PlayoutTimeline({ timeOriginMs: 0, maxQueuedFrames: 24 });
  for (let index = 0; index < 1_000; index++) {
    const atMs = 1_000 + index * 20;
    const timestamp = atMs * 1_000;
    timeline.observe("audio", atMs, timestamp);
    timeline.observe("video", atMs, timestamp);
    const target = timeline.presentationWallClockMicros("audio", timestamp) ?? 0n;
    const residualMs = Math.floor(index / 50) % 2 === 0 ? 80 : 0;
    timeline.recordPresentation("audio", timestamp, target + BigInt(residualMs * 1_000), target);

    // 初期予算 50 ms と最大残差 80 ms の範囲で保ち、過去の補償を入力へ戻さない。
    assert.isAtMost(timeline.videoDelayMs ?? Infinity, 160.01, "補償した遅延を再び足さないこと");
  }
});

// 音声は出力の都合で予定より遅く鳴ることがある。予定どうしの差だけを揃えると、
// 実際に鳴る音から映像が先行したままになる。予約の結果を合わせ先として使う。
test("映像は音声の実際の出力時刻へ追従し、同じ残差で遅延を積み上げない", () => {
  const timeline = new PlayoutTimeline({ timeOriginMs: 0, maxQueuedFrames: 24 });
  for (let index = 0; index < 100; index++) {
    const atMs = 1_000 + index * 20;
    const timestamp = atMs * 1_000;
    timeline.observe("audio", atMs, timestamp);
    timeline.observe("video", atMs, timestamp);
    const target = timeline.presentationWallClockMicros("audio", timestamp);
    assert.isNotNull(target);
    const actual = (target ?? 0n) + 20_000n;
    timeline.recordPresentation("audio", timestamp, actual, target ?? 0n);

    const video = timeline.presentationWallClockMicros("video", timestamp);
    assert.isAtMost(Math.abs(Number(actual) - Number(video)) / 1_000, 5.01);
    assert.isAtMost(timeline.videoDelayMs ?? Infinity, 100, "残差を繰り返し加算しないこと");
  }
  timeline.resetStream("audio");
  assert.equal(timeline.delayBreakdown.audioPlayoutCorrectionMs, 0, "停止で出力の実績を消すこと");
});

test("出力時計の対応が途切れたら古い残差を失効させる", () => {
  const timeline = new PlayoutTimeline({ timeOriginMs: 0, maxQueuedFrames: 24 });
  timeline.observe("audio", 1_000, 1_000_000);
  timeline.observe("video", 1_000, 1_000_000);
  timeline.recordPresentation("audio", 1_000_000, 1_070_000n, 1_050_000n);
  // 音声の予約は続くが、有効な出力時計で測った残差は更新できない状態を作る。
  // 再生の実績の時刻を失効の基準にすると、古い残差が永久に残ってしまう。
  timeline.recordPresentation("audio", 2_100_000, 2_170_000n);
  timeline.observe("video", 2_200, 2_200_000);
  assert.equal(
    timeline.delayBreakdown.audioPlayoutCorrectionMs,
    0,
    "最後の有効な対応から 1 秒で失効すること",
  );
});

// 送信側の壁時計 (Unix epoch ミリ秒)。メディア時刻 0 の TIMESTAMP にする
const EPOCH_MS = 1_790_263_445_000;
// 30 fps のフレーム間隔 (ミリ秒)
const FRAME_MS = 1_000 / 30;
// 120 fps のフレーム間隔 (ミリ秒)。キューが吸収できる長さが上限 (500 ms) を下回る
const FAST_FRAME_MS = 1_000 / 120;
// 表示待ちのキューの上限 (枚)。createMediaSubscriber と同じ値にする
const MAX_QUEUED_FRAMES = 24;
// TIMESTAMP (約 1.79e15 マイクロ秒) とミリ秒の変換で生じる誤差を許す幅 (ミリ秒)
const TOLERANCE_MS = 0.01;
// 音声の TIMESTAMP が壁時計から遅れる速さ (毎秒ミリ秒)。実測 (336 秒で 16027 ms) に合わせる
const DRIFT_TEST_MS_PER_SECOND = 48;

/** メディア時刻 (ミリ秒) のフレームの TIMESTAMP (Unix epoch マイクロ秒) */
function timestampOf(mediaMs: number): number {
  return Math.round((EPOCH_MS + mediaMs) * 1_000);
}

/** 表示時刻を求める時間軸を作る */
function createTimeline(): PlayoutTimeline {
  return new PlayoutTimeline({ timeOriginMs: EPOCH_MS, maxQueuedFrames: MAX_QUEUED_FRAMES });
}

/** 表示時刻 (Unix epoch マイクロ秒) をミリ秒にする */
function wallClockMsOf(
  timeline: PlayoutTimeline,
  stream: "audio" | "video",
  mediaMs: number,
): number {
  const wallClockMicros = timeline.presentationWallClockMicros(stream, timestampOf(mediaMs));
  assert.isNotNull(wallClockMicros, "表示時刻が決まること");
  return Number(wallClockMicros) / 1_000;
}

/** 表示時刻 (performance.now() のミリ秒) を返す */
function performanceMsOf(
  timeline: PlayoutTimeline,
  stream: "audio" | "video",
  mediaMs: number,
): number {
  const performanceMs = timeline.presentationPerformanceMs(stream, timestampOf(mediaMs));
  assert.isNotNull(performanceMs, "表示時刻が決まること");
  return performanceMs ?? 0;
}

/**
 * 音声と映像の到着列 (どちらも揺らぎ 0) を与え、2 つのトラックの表示時刻を決めさせる
 *
 * 音声は 20 ms ごと (Opus)、映像は 30 fps。`durationMs` の間、実時間どおりに届く
 */
function observeBothStreams(timeline: PlayoutTimeline, durationMs: number): void {
  const arrivals: { stream: "audio" | "video"; atMs: number; mediaMs: number }[] = [];
  for (let index = 0; index * 20 < durationMs; index++) {
    const mediaMs = index * 20;
    // 音声は 5 個に 1 個が 40 ms 遅れて届く。出力の先行量が未観測なら予算は下限の 50 ms
    arrivals.push({
      stream: "audio",
      atMs: EPOCH_MS + mediaMs + (index % 5 === 4 ? 40 : 0),
      mediaMs,
    });
  }
  for (let index = 0; index * FRAME_MS < durationMs; index++) {
    const mediaMs = index * FRAME_MS;
    arrivals.push({ stream: "video", atMs: EPOCH_MS + mediaMs, mediaMs });
  }
  arrivals.sort((left, right) => left.atMs - right.atMs);
  for (const arrival of arrivals) {
    timeline.observe(arrival.stream, arrival.atMs, timestampOf(arrival.mediaMs));
  }
}

// 音声の TIMESTAMP だけが壁時計から遅れる到着列を作るときの長さ (ミリ秒)
const DRIFT_TEST_DURATION_MS = 120_000;

/**
 * 音声の TIMESTAMP だけが壁時計から遅れていく到着列を与える (実測)
 *
 * 音声と映像はどちらも揺らぎ 0 で同じ時刻に届く。音声の TIMESTAMP だけが毎秒
 * `DRIFT_TEST_MS_PER_SECOND` ずつ壁時計から遅れる。
 *
 * @returns 最後に観測したメディア時刻 (ミリ秒)
 */
function observeDriftedStreams(
  timeline: PlayoutTimeline,
  frameRate: number,
  durationMs: number,
): number {
  const frameMs = 1_000 / frameRate;
  const driftPerMs = DRIFT_TEST_MS_PER_SECOND / 1_000;
  let mediaMs = 0;
  for (let index = 0; index * frameMs < durationMs; index++) {
    mediaMs = index * frameMs;
    const observedAtMs = EPOCH_MS + mediaMs;
    timeline.observe("video", observedAtMs, timestampOf(mediaMs));
    timeline.observe("audio", observedAtMs, timestampOf(mediaMs - driftPerMs * mediaMs));
  }
  return mediaMs;
}

// ============================================================================
// 表示時刻の式
// ============================================================================
// 基準が無い間は表示時刻を決めない。呼び出し側は到着基準の再生 (映像は届いた順に 1 枚ずつ)
// へフォールバックする
test("presentationWallClockMicros: まだ観測していなければ表示時刻を決めない", () => {
  const timeline = createTimeline();
  assert.isNull(timeline.presentationWallClockMicros("video", timestampOf(0)));
  assert.isNull(timeline.presentationWallClockMicros("audio", timestampOf(0)));
  assert.isNull(timeline.presentationPerformanceMs("video", timestampOf(0)));
  assert.isNull(timeline.presentationDelayMs);
  assert.isNull(timeline.playoutDelayMs);
  assert.isNull(timeline.videoDelayMs);
});

// 表示時刻 = TIMESTAMP + 基準の遅れ + 表示の遅れ。1 つ目の観測では基準の遅れが
// 「観測の時刻 - TIMESTAMP」になる。音声の予算は開始時に 50 ms の下限を使う。

test("presentationWallClockMicros: 最初の観測で TIMESTAMP + 基準の遅れ + 表示の遅れになる", () => {
  const timeline = createTimeline();
  timeline.observe("audio", EPOCH_MS, timestampOf(0));
  timeline.observe("video", EPOCH_MS, timestampOf(0));

  // 基準の遅れ = 0 ms (受信側と送信側の時計が一致)
  assert.closeTo(timeline.playoutDelayMs ?? 0, AUDIO_PLAYOUT_DELAY_FLOOR_MS, TOLERANCE_MS);
  assert.closeTo(
    timeline.videoDelayMs ?? -1,
    AUDIO_PLAYOUT_DELAY_FLOOR_MS,
    TOLERANCE_MS,
    "映像は音声の同じ表示時刻まで遅れること",
  );
  assert.closeTo(
    wallClockMsOf(timeline, "video", 0),
    EPOCH_MS + AUDIO_PLAYOUT_DELAY_FLOOR_MS,
    TOLERANCE_MS,
    "映像は音声の同じ表示時刻まで遅れること",
  );
  assert.closeTo(
    wallClockMsOf(timeline, "audio", 0),
    EPOCH_MS + AUDIO_PLAYOUT_DELAY_FLOOR_MS,
    TOLERANCE_MS,
  );
  // performance.now() の軸では performance.timeOrigin (EPOCH_MS) を引いた値になる
  assert.closeTo(performanceMsOf(timeline, "audio", 0), AUDIO_PLAYOUT_DELAY_FLOOR_MS, TOLERANCE_MS);
  assert.closeTo(performanceMsOf(timeline, "video", 0), AUDIO_PLAYOUT_DELAY_FLOOR_MS, TOLERANCE_MS);
});

// 映像の遅れは「遅れ - 基準の遅れ」の百分位から求める。窓の p95 が揺らぎより大きくなると
// 映像の表示の遅れになる
test("presentationWallClockMicros: 揺らぎの観測で映像の表示の遅れが決まる", () => {
  // 音声は観測しない (同期の制御を働かせない)
  const timeline = createTimeline();
  // 追いつき中の学習を終えるため、揺らぎ 0 のフレームで CATCH_UP_CHECK_INTERVAL_MS を超える
  for (let index = 0; index < 30; index++) {
    timeline.observe("video", EPOCH_MS + index * FRAME_MS, timestampOf(index * FRAME_MS));
  }
  assert.closeTo(timeline.videoDelayMs ?? -1, 0, TOLERANCE_MS);
  // 100 ms 遅れて届いたフレームが 2 枚あり、窓の p95 が 100 ms になる
  timeline.observe("video", EPOCH_MS + 30 * FRAME_MS + 100, timestampOf(30 * FRAME_MS));
  timeline.observe("video", EPOCH_MS + 31 * FRAME_MS + 100, timestampOf(31 * FRAME_MS));
  assert.closeTo(timeline.videoDelayMs ?? 0, 100, TOLERANCE_MS);
  assert.closeTo(wallClockMsOf(timeline, "video", 0), EPOCH_MS + 100, TOLERANCE_MS);
});

// 揺らぎが 40 ms でも、出力の先行量が未観測なら 50 ms の下限が優先される。
test("observe: 音声は到着の揺らぎと出力の先行量の合計から予算を決める", () => {
  // 20 ms ごとに届き、5 個に 1 個が 40 ms 遅れて届く (経路の最小の遅れを基準にした揺らぎが
  // 40 ms)。到着だけの揺らぎを、予約の出力の先行量と混同しない
  const timeline = createTimeline();
  for (let index = 0; index < 200; index++) {
    const jitterMs = index % 5 === 4 ? 40 : 0;
    timeline.observe("audio", EPOCH_MS + index * 20 + jitterMs, timestampOf(index * 20));
  }
  assert.closeTo(timeline.playoutDelayMs ?? 0, 50, TOLERANCE_MS);
  // 一定の遅れは基準へ入るため、揺らぎの予算は上がらない
  const steady = createTimeline();
  for (let index = 0; index < 200; index++) {
    steady.observe("audio", EPOCH_MS + index * 20 + 40, timestampOf(index * 20));
  }
  assert.closeTo(steady.playoutDelayMs ?? 0, 50, TOLERANCE_MS);
});

// ============================================================================
// A/V 同期 (共通基準の目標表示時刻を揃える)
// ============================================================================

// 共通の下限が既に同じ場合は、同期のための余分な待ちを作らない。
test("同期: 共通の下限が同じなら追加の待ちを作らない", () => {
  // 音声の予算と targetLatency をともに 50 ms にし、同期の補償が不要な条件を作る。
  const timeline = createTimeline();
  for (let index = 0; index < 200; index++) {
    timeline.observe("audio", EPOCH_MS + index * 20, timestampOf(index * 20));
  }
  assert.closeTo(timeline.playoutDelayMs ?? 0, 50, TOLERANCE_MS);
  timeline.setTargetLatencyMs(50);
  timeline.observe("video", EPOCH_MS + 200 * 20, timestampOf(200 * 20));
  assert.closeTo(timeline.videoDelayMs ?? -1, 50, TOLERANCE_MS, "明示した 50 ms のままであること");
});

// 先行する側 (ここでは映像) を、音声と同じ表示時刻へ揃える。
test("同期: 先行する映像を音声と同じ表示時刻へ揃える", () => {
  const timeline = createTimeline();
  observeBothStreams(timeline, 12_000);
  const audioDelayMs = timeline.playoutDelayMs ?? 0;
  const videoDelayMs = timeline.videoDelayMs ?? 0;
  // 音声の予算は 50 ms、映像は 0 ms から始まる。映像だけを 50 ms まで待たせる。
  assert.closeTo(audioDelayMs, 50, TOLERANCE_MS);
  assert.isAbove(videoDelayMs, 0, "映像の遅延が上がること");
  assert.closeTo(videoDelayMs, audioDelayMs, TOLERANCE_MS, "映像の目標を音声へ合わせること");
  // 同じ媒体時刻の目標表示時刻には偏りを残さない。
  const differenceMs = Math.abs(
    wallClockMsOf(timeline, "audio", 11_000) - wallClockMsOf(timeline, "video", 11_000),
  );
  assert.closeTo(differenceMs, 0, TOLERANCE_MS);
});

// 先行する側が音声のときだけ許す幅を広げる案 (音声を遅らせると到着から鳴るまでの時間が
// 増えるため) は実測で却下した。ここでは、その案を採らないことを固定する。音声が先行して
// いても、映像と同じ表示時刻へ揃える。
test("同期: 音声が先行していても同じ表示時刻へ揃える", () => {
  // 音声は揺らぎ 0 (予算は 50 ms)、映像は 5 枚に 1 枚が 100 ms 遅れて届く
  // (映像の表示の遅れは 100 ms)。音声の方が先行する
  const arrivals: { stream: "audio" | "video"; atMs: number; mediaMs: number }[] = [];
  for (let index = 0; index * 20 < 12_000; index++) {
    arrivals.push({ stream: "audio", atMs: EPOCH_MS + index * 20, mediaMs: index * 20 });
  }
  for (let index = 0; index * FRAME_MS < 12_000; index++) {
    const mediaMs = index * FRAME_MS;
    arrivals.push({
      stream: "video",
      atMs: EPOCH_MS + mediaMs + (index % 5 === 4 ? 100 : 0),
      mediaMs,
    });
  }
  const timeline = createTimeline();
  arrivals.sort((left, right) => left.atMs - right.atMs);
  for (const arrival of arrivals) {
    timeline.observe(arrival.stream, arrival.atMs, timestampOf(arrival.mediaMs));
  }

  const audioDelayMs = timeline.playoutDelayMs ?? 0;
  const videoDelayMs = timeline.videoDelayMs ?? 0;
  assert.closeTo(audioDelayMs, 50, TOLERANCE_MS);
  assert.isAbove(videoDelayMs, audioDelayMs, "映像の方が遅いこと");
  // 音声へ足す分は「映像の表示の遅れ - 音声の表示の遅れ」になる
  assert.closeTo(
    timeline.delayBreakdown.audio.syncExtraDelayMs,
    videoDelayMs - audioDelayMs,
    TOLERANCE_MS,
    "音声が先行していても同じ表示時刻へ揃えること",
  );
});

// 共通基準の同じ TIMESTAMP には同じ目標表示時刻を割り当てる。
// 出力先で生じる表示周期の量子化と出力の遅れは別途 E2E で検証する。
test("presentationWallClockMicros: 同じ媒体時刻の目標表示時刻を揃える", () => {
  const timeline = createTimeline();
  observeBothStreams(timeline, 30_000);
  const differenceMs =
    wallClockMsOf(timeline, "audio", 29_000) - wallClockMsOf(timeline, "video", 29_000);
  assert.closeTo(differenceMs, 0, TOLERANCE_MS, "どちらかが恒常的に先行しないこと");
});

// ============================================================================
// targetLatency の適用と上限
// ============================================================================

// targetLatency は「エンコーダーに入った時刻から表示するまでの壁時計の差」である
// (draft-ietf-moq-msf-02 §5.2.9。壁時計は §11.6 の Unix epoch ミリ秒)。したがって表示時刻は
// TIMESTAMP + targetLatency であり、基準の遅れ (TIMESTAMP から復号の出力までの最小の遅れ) は
// targetLatency に含まれる。基準の遅れを足すと、総遅延が「基準の遅れ + targetLatency」になる。
// 総遅延は、目標を満たすために必要な待ちと、揺らぎの吸収に必要な待ちの大きい方であり、
// 表示待ちの上限で切る。送受信の時計が合っておらず基準の遅れが負のときは総遅延として
// 解釈できないため、TIMESTAMP からの相対の下限として扱う。

// targetLatency が無いときは 2 つのトラックそれぞれの再生遅延だけを使う
test("setTargetLatencyMs: targetLatency が無いときはトラックごとの再生遅延を使う", () => {
  const timeline = createTimeline();
  timeline.observe("audio", EPOCH_MS, timestampOf(0));
  for (let index = 0; index < 30; index++) {
    timeline.observe("video", EPOCH_MS + index * FRAME_MS, timestampOf(index * FRAME_MS));
  }
  assert.isNull(timeline.targetLatencyMs);
  assert.closeTo(timeline.playoutDelayMs ?? 0, AUDIO_PLAYOUT_DELAY_FLOOR_MS, TOLERANCE_MS);
  // 映像は音声の遅延に同期を合わせて同じ表示時刻まで遅れる (自分の揺らぎは 0 ms)
  assert.closeTo(timeline.videoDelayMs ?? -1, AUDIO_PLAYOUT_DELAY_FLOOR_MS, TOLERANCE_MS);
  // 再生遅延より小さい targetLatency を渡しても、遅い方 (再生遅延) を使う
  timeline.setTargetLatencyMs(10);
  assert.equal(timeline.targetLatencyMs, 10);
  assert.closeTo(timeline.playoutDelayMs ?? 0, AUDIO_PLAYOUT_DELAY_FLOOR_MS, TOLERANCE_MS);
  // 使わない (isLive が false など) ときは null にする
  timeline.setTargetLatencyMs(null);
  assert.isNull(timeline.targetLatencyMs);
  assert.closeTo(timeline.playoutDelayMs ?? 0, AUDIO_PLAYOUT_DELAY_FLOOR_MS, TOLERANCE_MS);
});

// 送受信の時計が合っている (UTC に同期している) ときの回帰。targetLatency 200 ms、経路と
// 復号の最小の遅れ 80 ms、揺らぎ 0 ms では、表示は TIMESTAMP + 200 ms になる。
// 基準の遅れを足して 280 ms にしない
test("setTargetLatencyMs: 時計が合っているときはエンコーダーからの総遅延として使う", () => {
  const timeline = createTimeline();
  const baseMs = 80;
  // 音声と映像の復号の出力が、どちらも TIMESTAMP の 80 ms 後に出る
  for (let index = 0; index < 200; index++) {
    const mediaMs = index * 20;
    timeline.observe("audio", EPOCH_MS + mediaMs + baseMs, timestampOf(mediaMs));
    timeline.observe("video", EPOCH_MS + mediaMs + baseMs, timestampOf(mediaMs));
  }
  timeline.setTargetLatencyMs(200);

  // 表示の遅れは総遅延の 200 ms であり、基準の遅れを除いた待ちは 120 ms になる
  assert.closeTo(timeline.presentationDelayMs ?? 0, 200, TOLERANCE_MS);
  assert.closeTo(timeline.presentationExtraDelayMs ?? 0, 200 - baseMs, TOLERANCE_MS);
  assert.closeTo(timeline.videoDelayMs ?? 0, 200 - baseMs, TOLERANCE_MS);
  assert.equal(timeline.targetLatencyLimitedMs, 0, "上限に収まるため切り下げないこと");
  // 同じ TIMESTAMP の音声と映像は、同じ壁時計の時刻に表示する
  assert.closeTo(wallClockMsOf(timeline, "video", 3_000), EPOCH_MS + 3_200, TOLERANCE_MS);
  assert.closeTo(wallClockMsOf(timeline, "audio", 3_000), EPOCH_MS + 3_200, TOLERANCE_MS);
});

// 目標が経路と復号の最小の遅れより小さいときは、復号の出力を巻き戻せないため自然な遅れで
// 表示する。負の待ちや、目標のための取りこぼしを作らない
test("setTargetLatencyMs: 経路が目標より遅いときは自然な遅れを短くしない", () => {
  const timeline = createTimeline();
  const baseMs = 300;
  for (let index = 0; index < 30; index++) {
    const mediaMs = index * FRAME_MS;
    timeline.observe("video", EPOCH_MS + mediaMs + baseMs, timestampOf(mediaMs));
  }
  timeline.setTargetLatencyMs(200);

  // 映像の揺らぎは 0 ms であるため、表示の遅れは基準の遅れ 300 ms のままである
  assert.closeTo(timeline.videoDelayMs ?? 0, 0, TOLERANCE_MS);
  assert.closeTo(timeline.presentationDelayMs ?? 0, baseMs, TOLERANCE_MS);
  assert.equal(timeline.targetLatencyLimitedMs, 0, "遅い経路は切り下げではないこと");
});

// 受信側の壁時計が送信側より遅れていると、基準の遅れが負になり、総遅延の定義に使えない。
// そのずれを待ち時間として足さず、TIMESTAMP からの相対の下限として安全にフォールバックする
test("setTargetLatencyMs: 基準の遅れが負のときは総遅延として使わない", () => {
  const timeline = createTimeline();
  const clockAheadMs = 500;
  for (let index = 0; index < 30; index++) {
    const mediaMs = index * FRAME_MS;
    // TIMESTAMP が受信側の壁時計より 500 ms 未来 (送受信で時計が合っていない)
    timeline.observe("video", EPOCH_MS + mediaMs, timestampOf(mediaMs + clockAheadMs));
  }
  timeline.setTargetLatencyMs(200);

  // 相対の下限として扱うため、到着から 200 ms 後に表示する。総遅延として解釈すると、
  // 時計のずれ 500 ms を上乗せして到着から 700 ms になってしまう
  assert.closeTo(timeline.videoDelayMs ?? 0, 200, TOLERANCE_MS);
  assert.closeTo(timeline.presentationDelayMs ?? 0, -clockAheadMs + 200, TOLERANCE_MS);
  assert.closeTo(wallClockMsOf(timeline, "video", clockAheadMs), EPOCH_MS + 200, TOLERANCE_MS);
});

// TIMESTAMP が UNIX epoch でない (0 起点の相対時刻である)、秒とミリ秒を取り違えた、
// 受信側の時計が送信側より秒単位で進んでいる、などで基準の遅れが目標より巨大になるときは、
// 総遅延の目標の時刻を既に過ぎている。目標を上乗せせず、負の待ちも作らず、自然な遅れで
// 表示する (目標の時刻を過ぎた分は待てない)
test("setTargetLatencyMs: 基準の遅れが目標より巨大なときは自然な遅れで表示する", () => {
  for (const mode of ["relative", "seconds", "clock-offset"] as const) {
    const timeline = createTimeline();
    for (let index = 0; index < 30; index++) {
      const mediaMs = index * FRAME_MS;
      if (mode === "relative") {
        // 配信開始からの相対時刻 (ミリ秒) を送る。受信側の壁時計は EPOCH_MS
        timeline.observe("video", EPOCH_MS + mediaMs, Math.round(mediaMs * 1_000));
      } else if (mode === "seconds") {
        // 秒単位の UNIX 時刻をマイクロ秒として解釈した場合 (約 1,790 秒)
        timeline.observe("video", EPOCH_MS + mediaMs, Math.round(EPOCH_MS / 1_000));
      } else {
        // 受信側の時計が送信側より 5 秒進んでいる (基準の遅れが 5,000 ms)
        timeline.observe("video", EPOCH_MS + mediaMs + 5_000, timestampOf(mediaMs));
      }
    }
    timeline.setTargetLatencyMs(200);

    // 目標の時刻は過ぎているため、揺らぎの 0 ms だけを待つ。目標を足して基準の遅れを
    // 総遅延として扱わない
    assert.closeTo(timeline.videoDelayMs ?? 0, 0, TOLERANCE_MS, `${mode}: 目標を足さないこと`);
    assert.equal(timeline.targetLatencyLimitedMs, 0, `${mode}: 切り下げとして数えないこと`);
    // 表示の遅れ (TIMESTAMP から表示時刻までの差) は基準の遅れそのものである
    assert.isAbove(
      timeline.presentationDelayMs ?? -Infinity,
      1_000,
      `${mode}: 基準の遅れを表示の遅れとして返すこと`,
    );
  }
});

// 音声と映像の基準の遅れが違っても、総遅延の目標は同じ壁時計の時刻を指す。2 つのトラックは
// 自分の基準の分だけ待ちを変え、同期の制御は何も足さない
test("setTargetLatencyMs: 基準の遅れが違っても同じ壁時計の時刻に表示する", () => {
  const timeline = createTimeline();
  for (let index = 0; index < 200; index++) {
    const mediaMs = index * 20;
    timeline.observe("audio", EPOCH_MS + mediaMs + 20, timestampOf(mediaMs));
    timeline.observe("video", EPOCH_MS + mediaMs + 80, timestampOf(mediaMs));
  }
  timeline.setTargetLatencyMs(200);

  assert.closeTo(wallClockMsOf(timeline, "audio", 3_000), EPOCH_MS + 3_200, TOLERANCE_MS);
  assert.closeTo(wallClockMsOf(timeline, "video", 3_000), EPOCH_MS + 3_200, TOLERANCE_MS);
  assert.closeTo(timeline.delayBreakdown.audio.syncExtraDelayMs, 0, TOLERANCE_MS);
  assert.closeTo(timeline.delayBreakdown.video.syncExtraDelayMs, 0, TOLERANCE_MS);
});

// 揺らぎの吸収に必要な待ちが目標より大きいときは、目標を守るために待ちを削らない
test("setTargetLatencyMs: 揺らぎの吸収に必要な待ちを目標のために削らない", () => {
  const timeline = createTimeline();
  // 映像は 5 枚に 1 枚 100 ms 遅れて届く。基準の遅れは 0 ms、揺らぎの遅れは 100 ms
  for (let index = 0; index < 120; index++) {
    const mediaMs = index * FRAME_MS;
    timeline.observe(
      "video",
      EPOCH_MS + mediaMs + (index % 5 === 4 ? 100 : 0),
      timestampOf(mediaMs),
    );
  }
  timeline.setTargetLatencyMs(50);

  // 目標 50 ms より、揺らぎの吸収に必要な 100 ms を優先する
  assert.closeTo(timeline.videoDelayMs ?? 0, 100, TOLERANCE_MS);
  assert.closeTo(timeline.presentationDelayMs ?? 0, 100, TOLERANCE_MS);
});

// 基準の遅れが 0 ms のときは総遅延 = targetLatency である。揺らぎの吸収に必要な待ちとの
// 大きい方を使い、小さい方を選ぶと表示時刻が期限より前になってフレームを捨て続ける
test("setTargetLatencyMs: 基準が 0 のときは揺らぎの待ちと targetLatency の大きい方を使う", () => {
  // targetLatency を先に決めてから観測する。両方のトラックが同じ下限になるため、
  // 同期の制御は何も足さない
  const timeline = createTimeline();
  timeline.setTargetLatencyMs(300);
  timeline.observe("audio", EPOCH_MS, timestampOf(0));
  for (let index = 0; index < 30; index++) {
    timeline.observe("video", EPOCH_MS + index * FRAME_MS, timestampOf(index * FRAME_MS));
  }
  // 自動の音声予算 50 ms より targetLatency (300 ms) が大きいため、そちらを使う
  assert.closeTo(timeline.presentationExtraDelayMs ?? 0, 300, TOLERANCE_MS);
  assert.closeTo(timeline.videoDelayMs ?? 0, 300, TOLERANCE_MS);
  assert.closeTo(timeline.presentationDelayMs ?? 0, 300, TOLERANCE_MS);
  assert.closeTo(wallClockMsOf(timeline, "video", 0), EPOCH_MS + 300, TOLERANCE_MS);
  assert.closeTo(wallClockMsOf(timeline, "audio", 0), EPOCH_MS + 300, TOLERANCE_MS);
  assert.equal(timeline.targetLatencyLimitedMs, 0, "上限に収まるため切り下げないこと");
});

// targetLatency を上げると片方だけがその下限に当たることがあり、2 つのトラックの表示の
// 遅れの差が変わる。下限を変えた時点で合わせ直す (次の観測を待つと、その間だけ差が開く)
test("setTargetLatencyMs: 下限が変わったらその場で表示時刻を合わせ直す", () => {
  const timeline = createTimeline();
  // 音声の表示の遅れ (下限の 50 ms) との差で、映像に同じ表示時刻までの 50 ms が
  // 足されている
  timeline.observe("audio", EPOCH_MS, timestampOf(0));
  timeline.observe("video", EPOCH_MS, timestampOf(0));
  const differenceBeforeMs = Math.abs(
    wallClockMsOf(timeline, "audio", 0) - wallClockMsOf(timeline, "video", 0),
  );
  assert.closeTo(differenceBeforeMs, 0, TOLERANCE_MS);

  // 音声の下限より大きい targetLatency を渡すと、両方の下限が 300 ms になる。映像に
  // 足していた分はそのままでは差になるため、その場で音声側へ足して不感帯に収める
  timeline.setTargetLatencyMs(300);
  const differenceAfterMs = Math.abs(
    wallClockMsOf(timeline, "audio", 0) - wallClockMsOf(timeline, "video", 0),
  );
  assert.isAtMost(differenceAfterMs, SYNC_MIN_DELTA_MS + TOLERANCE_MS);
  // 2 つのトラックの表示の遅れは、新しい下限 (300 ms) を下回らない
  assert.isAtLeast(timeline.presentationExtraDelayMs ?? 0, 300);
  assert.isAtLeast(timeline.videoDelayMs ?? 0, 300);
});

// 基準の差の閾値は、キューが吸収できる長さではなく表示の遅れの上限から引く。30 fps では
// キューが吸収できる長さが 666 ms でも上限は 500 ms であり、上限で切られる分は合わせられない
test("sharingBases: 基準の差が表示の遅れの上限を超えたら共有しない", () => {
  const timeline = createTimeline();
  // 30 fps のフレーム間隔を覚えさせる (キューが吸収できる長さが上限の 500 ms を超える)
  for (let index = 0; index < 30; index++) {
    timeline.observe("video", EPOCH_MS + index * FRAME_MS, timestampOf(index * FRAME_MS));
  }
  // 閾値は表示の遅れの上限 (500 ms) から音声の表示の遅れ (下限の 50 ms) を引いた
  // 450 ms である。下限の定数 (50 ms) を使った 451 ms ずらすと、確実に閾値を超える
  timeline.observe(
    "audio",
    EPOCH_MS + (MAX_PLAYOUT_DELAY_MS - AUDIO_PLAYOUT_DELAY_FLOOR_MS + 1),
    timestampOf(0),
  );
  assert.isFalse(timeline.sharingBases);
});

// 表示の遅れの上限は MAX_PLAYOUT_DELAY_MS と、キューが吸収できる長さの小さい方である。
// 上限は基準の遅れではなく表示の遅れの側にだけ掛ける (基準の遅れは送受信の時計のずれであり、
// 切り下げるとすべてのフレームが期限切れになる)
test("setTargetLatencyMs: キュー由来の上限で切り下げ、切り下げた分を統計に出す", () => {
  const timeline = createTimeline();
  // 120 fps のフレーム間隔を覚えさせる。キューが吸収できる長さは
  // (キューの上限 - 余裕) 枚分のフレーム間隔になる
  for (let index = 0; index < 60; index++) {
    timeline.observe("video", EPOCH_MS + index * FAST_FRAME_MS, timestampOf(index * FAST_FRAME_MS));
  }
  const queueCapMs = (MAX_QUEUED_FRAMES - PLAYOUT_QUEUE_HEADROOM_FRAMES) * FAST_FRAME_MS;
  assert.isBelow(queueCapMs, MAX_PLAYOUT_DELAY_MS);
  timeline.setTargetLatencyMs(4_000);
  assert.closeTo(timeline.presentationDelayMs ?? 0, queueCapMs, TOLERANCE_MS);
  assert.closeTo(timeline.targetLatencyLimitedMs, 4_000 - queueCapMs, TOLERANCE_MS);
  // 基準の遅れには上限を掛けない。上限に収まらない targetLatency でも、音声と映像は
  // 同じ値に切り下げられるため同じ表示時刻になる
  timeline.observe("audio", EPOCH_MS, timestampOf(0));
  assert.equal(
    wallClockMsOf(timeline, "audio", 1_000),
    wallClockMsOf(timeline, "video", 1_000),
    "切り下げても同じ表示時刻になること",
  );
});

test("setTargetLatencyMs: 経路差があるときは両方のキューに収まる同じ時刻へ切り下げる", () => {
  // 目標 570 ms は 80 ms の経路だけなら届くが、20 ms の経路のキューは 500 ms まで。
  // 別々に切り下げると、どちらの経路も安定しているのに 50 ms のずれを生む。
  for (const audioFirst of [true, false]) {
    const timeline = createTimeline();
    timeline.setTargetLatencyMs(570);
    for (let index = 0; index < 60; index++) {
      const mediaMs = index * FRAME_MS;
      timeline.observe("audio", EPOCH_MS + mediaMs + (audioFirst ? 20 : 80), timestampOf(mediaMs));
      timeline.observe("video", EPOCH_MS + mediaMs + (audioFirst ? 80 : 20), timestampOf(mediaMs));
    }
    assert.closeTo(wallClockMsOf(timeline, "audio", 0), EPOCH_MS + 520, TOLERANCE_MS);
    assert.closeTo(wallClockMsOf(timeline, "video", 0), EPOCH_MS + 520, TOLERANCE_MS);
    assert.closeTo(timeline.targetLatencyLimitedMs, 50, TOLERANCE_MS);

    // 先に届く側が停止したら、もう片方の再生と統計のどちらにも制約を残さない。
    const remaining = audioFirst ? "video" : "audio";
    for (let index = 60; index < 180; index++) {
      const mediaMs = index * FRAME_MS;
      timeline.observe(remaining, EPOCH_MS + mediaMs + 80, timestampOf(mediaMs));
    }
    assert.closeTo(wallClockMsOf(timeline, remaining, 0), EPOCH_MS + 570, TOLERANCE_MS);
    assert.equal(timeline.targetLatencyLimitedMs, 0);
  }
});

// 上限が MAX_PLAYOUT_DELAY_MS のときはその値で切り下げる (フレーム間隔を覚えていない間は
// キュー由来の上限が MAX_PLAYOUT_DELAY_MS になる)
test("setTargetLatencyMs: 上限が MAX_PLAYOUT_DELAY_MS のときはその値で切り下げる", () => {
  const timeline = createTimeline();
  timeline.observe("video", EPOCH_MS, timestampOf(0));
  timeline.setTargetLatencyMs(5_000);
  assert.closeTo(timeline.presentationDelayMs ?? 0, MAX_PLAYOUT_DELAY_MS, TOLERANCE_MS);
  assert.closeTo(timeline.targetLatencyLimitedMs, 5_000 - MAX_PLAYOUT_DELAY_MS, TOLERANCE_MS);
});

// 上限は基準の遅れを除いた待ちに掛かる。基準の遅れがあるときは、切り下げた分から基準の
// 遅れを差し引く (基準の遅れは表示待ちのキューが保持する時間ではない)
test("setTargetLatencyMs: 上限で切り下げた分から基準の遅れを差し引く", () => {
  const timeline = createTimeline();
  const baseMs = 80;
  for (let index = 0; index < 30; index++) {
    const mediaMs = index * FRAME_MS;
    timeline.observe("video", EPOCH_MS + mediaMs + baseMs, timestampOf(mediaMs));
  }
  timeline.setTargetLatencyMs(5_000);

  // 30 fps のキューは 666 ms を吸収できるが、上限は MAX_PLAYOUT_DELAY_MS の 500 ms である。
  // 表示の遅れは基準の 80 ms と上限の 500 ms の和になり、目標との差は 4,420 ms である
  assert.closeTo(timeline.presentationDelayMs ?? 0, baseMs + MAX_PLAYOUT_DELAY_MS, TOLERANCE_MS);
  assert.closeTo(
    timeline.targetLatencyLimitedMs,
    5_000 - baseMs - MAX_PLAYOUT_DELAY_MS,
    TOLERANCE_MS,
  );
});

// 基準の遅れは受信側と送信側の時計のずれを含むため負にもなる。TIMESTAMP が受信側の壁時計より
// 進んでいると、表示の遅れ (TIMESTAMP から表示時刻までの差) は負になる
test("presentationDelayMs: 時計のずれの分だけ負になりうる", () => {
  // 音声は観測しない (同期の制御を働かせない)
  const timeline = createTimeline();
  // 受信側の壁時計では EPOCH_MS のときに、TIMESTAMP が 5 秒先のフレームが届く
  timeline.observe("video", EPOCH_MS, timestampOf(5_000));
  assert.closeTo(timeline.presentationDelayMs ?? 0, -5_000, TOLERANCE_MS);
  // 表示時刻は TIMESTAMP + 負の遅れ = 受信側の壁時計 + 表示の遅れになる
  assert.closeTo(wallClockMsOf(timeline, "video", 5_000), EPOCH_MS, TOLERANCE_MS);
  assert.closeTo(performanceMsOf(timeline, "video", 5_000), 0, TOLERANCE_MS);
});

// ============================================================================
// 基準を共有しないフォールバック
// ============================================================================

// 2 つのトラックの基準の差が、キューが吸収できる長さから表示の遅れを引いた閾値を超えたら
// 同期しない。大きい方のトラックは TIMESTAMP が壁時計からずれているとみなして表示時刻を
// 返さず (到着基準の再生へ落とす)、もう片方は自分の基準で表示時刻を返す。同期を続けると、
// ずれた側の基準が窓の最小値として単調に増え、もう片方の表示時刻が未来へ伸びて 1 枚も
// 描かれなくなる。
// src/playout/timeline.prop.ts も「2 つのトラックの基準の差が閾値を超えたときのフォールバックは
// 単体テストが固定する」と明記しており、PBT では閾値超えを確実には踏まないためここで固定する
test("sharingBases: 基準の差が閾値を超えたら共有せず、大きい側は表示時刻を返さない", () => {
  const timeline = createTimeline();
  // 映像の基準 0 ms、音声の基準 1 秒 (TIMESTAMP が壁時計から遅れている)。
  // 差 1 秒は閾値 (キューが吸収できる 500 ms - 表示の遅れ) を超える
  timeline.observe("video", EPOCH_MS, timestampOf(0));
  timeline.observe("audio", EPOCH_MS + 1_000, timestampOf(0));
  assert.isFalse(timeline.sharingBases);
  // ずれた側 (大きい方) の音声は表示時刻を返さない
  assert.isNull(timeline.presentationWallClockMicros("audio", timestampOf(0)));
  assert.isNull(timeline.presentationPerformanceMs("audio", timestampOf(0)));
  // もう片方の映像は自分の基準 (0 ms) と自分の表示の遅れで表示時刻を返す。基準が共有できない
  // ときは、映像を音声の到着基準の時刻 (今の予算は 50 ms) へ同じ表示時刻まで
  // 合わせるため、表示の遅れは 45 ms (50 - 5) になる。ずれた側の基準 (1 秒) は使わない
  const expectedVideoDelayMs = AUDIO_PLAYOUT_DELAY_FLOOR_MS - SYNC_MIN_DELTA_MS;
  assert.closeTo(
    wallClockMsOf(timeline, "video", 0),
    EPOCH_MS + expectedVideoDelayMs,
    TOLERANCE_MS,
  );
});

// 閾値は「キューが吸収できる長さ - 表示の遅れ」である。フレーム間隔を覚えていない間は
// キューが吸収できる長さが上限 (500 ms) であり、表示の遅れ (音声の下限 50 ms) を
// 引いた 450 ms が閾値になる。基準の遅れそのものはキューを消費しないため、引かない
test("sharingBases: 閾値の内側なら共有し、表示の遅れが上がると共有しなくなる", () => {
  const timeline = createTimeline();
  timeline.observe("video", EPOCH_MS, timestampOf(0));
  timeline.observe("audio", EPOCH_MS + 400, timestampOf(0));
  const differenceMs = 400;
  const limitMs = MAX_PLAYOUT_DELAY_MS - AUDIO_PLAYOUT_DELAY_FLOOR_MS;
  assert.isAtMost(differenceMs, limitMs, "差が閾値の内側であること");
  assert.isTrue(timeline.sharingBases);
  // targetLatency を上げると映像の表示の遅れが上がり、閾値が下がるため、同じ差でも
  // 共有しなくなる
  timeline.setTargetLatencyMs(400);
  assert.isFalse(timeline.sharingBases);
});

// 閾値は 0 に近いと共有とフォールバックを往復するため、下限
// (PLAYOUT_BASE_MAX_DIFFERENCE_MIN_MS) を置く
test("sharingBases: 閾値の下限を下回る差でも共有しない", () => {
  const timeline = createTimeline();
  timeline.observe("video", EPOCH_MS, timestampOf(0));
  timeline.observe("audio", EPOCH_MS + 150, timestampOf(0));
  // キューが吸収できる 500 ms から targetLatency の 450 ms を引くと 50 ms になり、
  // 下限の 100 ms を使う。差 150 ms は閾値を超える
  timeline.setTargetLatencyMs(MAX_PLAYOUT_DELAY_MS - 50);
  const limitMs = PLAYOUT_BASE_MAX_DIFFERENCE_MIN_MS;
  assert.isAbove(150, limitMs, "差が下限の閾値を超えること");
  assert.isFalse(timeline.sharingBases);
  // 差が下限の内側なら共有する
  const shared = createTimeline();
  shared.observe("video", EPOCH_MS, timestampOf(0));
  shared.observe("audio", EPOCH_MS + limitMs, timestampOf(0));
  shared.setTargetLatencyMs(MAX_PLAYOUT_DELAY_MS - 50);
  assert.isTrue(shared.sharingBases);
});

// ============================================================================
// 観測の窓の学習
// ============================================================================

// 購読の開始では relay の cache から古いフレームがまとまって届く (cache replay)。これは
// 経路の揺らぎではないため、映像の表示の遅れの目標に使わない。使うと表示の遅れが数百
// ミリ秒になり、窓 (10 秒) から抜けた後も毎秒 20 ms でしか下がらない
test("observe: まとまって届いたフレームを表示の遅れの目標に使わない", () => {
  // 30 fps のフレームが 2 ms 間隔で 90 枚 (メディア時刻で 3 秒分) 届く
  // 音声は観測しない (同期の制御を働かせない)
  const timeline = createTimeline();
  for (let index = 0; index < 90; index++) {
    timeline.observe("video", EPOCH_MS + index * 2, timestampOf(index * FRAME_MS));
  }
  assert.closeTo(timeline.videoDelayMs ?? -1, 0, TOLERANCE_MS);
});

// 揺らぎ 0 のフレームが続いても、追いつき中 (CATCH_UP_CHECK_INTERVAL_MS の間) は学習しない。
// 追いついた後の経路の遅れは学習する
test("observe: 追いつき中の揺らぎを表示の遅れの目標に使わない", () => {
  const timeline = createTimeline();
  // 実時間より速く届く (追いつき中)。この間の遅れは経路の揺らぎではない
  timeline.observe("video", EPOCH_MS, timestampOf(0));
  timeline.observe("video", EPOCH_MS + 40, timestampOf(FRAME_MS));
  assert.closeTo(timeline.videoDelayMs ?? -1, 0, TOLERANCE_MS);
  // 追いついた後の 100 ms の遅れは学習する
  for (let index = 2; index < 32; index++) {
    timeline.observe("video", EPOCH_MS + index * FRAME_MS, timestampOf(index * FRAME_MS));
  }
  timeline.observe("video", EPOCH_MS + 32 * FRAME_MS + 100, timestampOf(32 * FRAME_MS));
  timeline.observe("video", EPOCH_MS + 33 * FRAME_MS + 100, timestampOf(33 * FRAME_MS));
  assert.closeTo(timeline.videoDelayMs ?? 0, 100, TOLERANCE_MS);
});

// TIMESTAMP が大きく動くと (publisher の時計の変更や別の publisher への切り替え)、以降の
// フレームがすべて遅れて見え、表示の遅れが上限に張り付く。PLAYOUT_DISCONTINUITY_MS 以上
// 動いたら時間軸ごと基準を取り直す
test("observe: TIMESTAMP が飛んだら基準を取り直す", () => {
  const timeline = createTimeline();
  timeline.observe("audio", EPOCH_MS, timestampOf(0));
  timeline.observe("video", EPOCH_MS, timestampOf(0));
  timeline.observe("video", EPOCH_MS + FRAME_MS, timestampOf(FRAME_MS));
  assert.closeTo(timeline.playoutDelayMs ?? 0, AUDIO_PLAYOUT_DELAY_FLOOR_MS, TOLERANCE_MS);

  // TIMESTAMP が 3 秒進んだフレームが届く (1 時間前の TIMESTAMP が届く場合も同じ扱い)
  const jumpMs = 3_000;
  assert.isAtLeast(jumpMs, PLAYOUT_DISCONTINUITY_MS);
  const atMs = EPOCH_MS + 2 * FRAME_MS;
  timeline.observe("video", atMs, timestampOf(2 * FRAME_MS + jumpMs));
  // 取り直した後は、新しいフレームの基準の遅れで表示時刻を決める。古い基準は残らない
  const jumpedMediaMs = 2 * FRAME_MS + jumpMs;
  assert.closeTo(
    timeline.presentationDelayMs ?? 0,
    atMs - (EPOCH_MS + jumpedMediaMs),
    TOLERANCE_MS,
  );
  assert.closeTo(wallClockMsOf(timeline, "video", jumpedMediaMs), atMs, TOLERANCE_MS);
  // 取り直しの後も音声と映像の遅延はトラックごとに決まるため、ずれは不感帯に収まる
  timeline.observe("audio", atMs, timestampOf(jumpedMediaMs));
  const differenceMs = Math.abs(
    wallClockMsOf(timeline, "audio", jumpedMediaMs + 1_000) -
      wallClockMsOf(timeline, "video", jumpedMediaMs + 1_000),
  );
  assert.isAtMost(differenceMs, MAX_PLAYOUT_DELAY_MS, "取り直した後のずれが上限を超えないこと");
});

// ============================================================================
// 実績と同期ずれ
// ============================================================================

// 実績から求める同期ずれは「映像の表示時刻 - 映像の TIMESTAMP」と
// 「音声の表示時刻 - 音声の TIMESTAMP」の差である。両方に同じ差を与えると 0 になる
test("skewMs: 同じ差の実績を記録すると 0 になる", () => {
  const timeline = createTimeline();
  timeline.observe("audio", EPOCH_MS, timestampOf(0));
  timeline.observe("video", EPOCH_MS, timestampOf(0));
  const timestampMicros = timestampOf(1_000);
  timeline.recordPresentation("audio", timestampMicros, BigInt(timestampMicros + 100_000));
  timeline.recordPresentation("video", timestampMicros, BigInt(timestampMicros + 100_000));
  assert.closeTo(timeline.skewMs(1100) ?? -1, 0, TOLERANCE_MS);
});

test("skewMs: 両方の出力が止まったときも現在時刻から観測を失効させる", () => {
  const timeline = createTimeline();
  timeline.observe("audio", EPOCH_MS, timestampOf(0));
  timeline.observe("video", EPOCH_MS, timestampOf(0));
  const timestamp = timestampOf(1000);
  timeline.recordPresentation("audio", timestamp, BigInt(timestamp + 100_000));
  timeline.recordPresentation("video", timestamp, BigInt(timestamp + 100_000));
  assert.equal(timeline.skewMs(1100), 0);
  assert.equal(timeline.skewMs(2100), 0, "鮮度の境界までは観測を使うこと");
  assert.isNull(timeline.skewMs(2101), "新しい実績が来なくても過去の同期値を返さないこと");
});

// 映像の表示が音声より遅れていれば正の値になる。ずれの定義は
// (映像の表示時刻 - 映像の TIMESTAMP) - (音声の表示時刻 - 音声の TIMESTAMP)
test("skewMs: 映像の表示が遅れていれば正になる", () => {
  const timeline = createTimeline();
  timeline.observe("audio", EPOCH_MS, timestampOf(0));
  timeline.observe("video", EPOCH_MS, timestampOf(0));
  const timestampMicros = timestampOf(1_000);
  const delayMs = timeline.presentationDelayMs ?? 0;
  timeline.recordPresentation(
    "audio",
    timestampMicros,
    BigInt(timestampMicros + Math.round(delayMs * 1_000)),
  );
  timeline.recordPresentation(
    "video",
    timestampMicros,
    BigInt(timestampMicros + Math.round((delayMs + 30) * 1_000)),
  );
  assert.closeTo(timeline.skewMs(1100) ?? 0, 30, TOLERANCE_MS);
});

// 片方だけでは同期ずれを推定できない。捨てた音と write しなかったフレームは実績に
// 含めないため、捨てが 1 秒を超えて続くと実績が古くなり null になる
test("skewMs: 片方だけ、または 1 秒より古い実績では値を返さない", () => {
  const timeline = createTimeline();
  timeline.observe("audio", EPOCH_MS, timestampOf(0));
  timeline.observe("video", EPOCH_MS, timestampOf(0));
  const timestampMicros = timestampOf(1_000);
  const delayMs = timeline.presentationDelayMs ?? 0;
  const presentedWallClockMicros = BigInt(timestampMicros + Math.round(delayMs * 1_000));

  // 片方だけでは推定しない
  timeline.recordPresentation("audio", timestampMicros, presentedWallClockMicros);
  assert.isNull(timeline.skewMs(1100));
  timeline.recordPresentation("video", timestampMicros, presentedWallClockMicros);
  assert.closeTo(timeline.skewMs(1100) ?? -1, 0, TOLERANCE_MS);

  // 映像の実績だけが 2 秒後になると、音声の実績が 1 秒より古くなり推定しない
  const laterTimestampMicros = timestampOf(3_000);
  timeline.recordPresentation("video", laterTimestampMicros, presentedWallClockMicros + 2_000_000n);
  assert.isNull(timeline.skewMs(1100));
});

// reset は基準と学習と実績をすべて消し、次の観測で作り直す (購読のやり直し、
// AudioContext の作り直し)
test("reset: 基準と学習と実績を消す", () => {
  const timeline = createTimeline();
  timeline.observe("audio", EPOCH_MS, timestampOf(0));
  timeline.observe("video", EPOCH_MS, timestampOf(0));
  timeline.setTargetLatencyMs(300);
  const timestampMicros = timestampOf(1_000);
  const presentedWallClockMicros = timeline.presentationWallClockMicros("audio", timestampMicros);
  assert.isNotNull(presentedWallClockMicros);
  timeline.recordPresentation("audio", timestampMicros, presentedWallClockMicros ?? 0n);
  timeline.recordPresentation("video", timestampMicros, presentedWallClockMicros ?? 0n);
  assert.closeTo(timeline.skewMs(1100) ?? -1, 0, TOLERANCE_MS);

  timeline.reset();
  assert.isNull(timeline.presentationDelayMs);
  assert.isNull(timeline.playoutDelayMs);
  assert.isNull(timeline.skewMs(1100));
  assert.isNull(timeline.presentationWallClockMicros("video", timestampOf(0)));
  // targetLatency は呼び出し側が決めた値であり、reset では消さない
  assert.equal(timeline.targetLatencyMs, 300);
  // 次の観測で作り直す
  timeline.observe("video", EPOCH_MS, timestampOf(0));
  assert.closeTo(timeline.presentationDelayMs ?? 0, 300, TOLERANCE_MS);
});

// 音声の再生を止めたときは、音声の基準と学習と実績だけを消す。消さないと音声の jitter
// buffer の遅延が映像との同期に残り、音声を一度も再生していない購読より映像の表示が
// 遅れたまま固定される。消した後は残った映像の値だけで表示時刻を決める
test("resetStream: 音声だけを消すと映像だけの値になる", () => {
  const timeline = createTimeline();
  timeline.observe("audio", EPOCH_MS, timestampOf(0));
  for (let index = 0; index < 30; index++) {
    timeline.observe("video", EPOCH_MS + index * FRAME_MS, timestampOf(index * FRAME_MS));
  }
  assert.closeTo(timeline.playoutDelayMs ?? 0, AUDIO_PLAYOUT_DELAY_FLOOR_MS, TOLERANCE_MS);
  // 音声の実績 (同期ずれの推定に使う) も作っておく
  const timestampMicros = timestampOf(1_000);
  const presentedWallClockMicros = timeline.presentationWallClockMicros("video", timestampMicros);
  assert.isNotNull(presentedWallClockMicros);
  timeline.recordPresentation("audio", timestampMicros, presentedWallClockMicros ?? 0n);
  timeline.recordPresentation("video", timestampMicros, presentedWallClockMicros ?? 0n);
  assert.closeTo(timeline.skewMs(1100) ?? -1, 0, TOLERANCE_MS);

  timeline.resetStream("audio");

  // 音声の値は消える
  assert.isNull(timeline.playoutDelayMs);
  // 映像の表示の遅れは揺らぎ 0 のまま (音声の遅延を含まない)
  assert.closeTo(timeline.videoDelayMs ?? -1, 0, TOLERANCE_MS);
  assert.closeTo(wallClockMsOf(timeline, "video", 0), EPOCH_MS, TOLERANCE_MS);
  assert.closeTo(wallClockMsOf(timeline, "video", 1_000), EPOCH_MS + 1_000, TOLERANCE_MS);
  // 消したトラックの実績は残らない
  assert.isNull(timeline.skewMs(1100), "音声の実績を消すこと");
});

// 世代は「積んでいる映像フレームの表示時刻を決められるか」の目印である (src/playout/buffer.ts)。
// 音声だけを消すときに世代を進めると、積んでいるフレームが到着順に落ち、表示時刻を待たずに
// 描かれる。音声の再生を止めても映像の表示の規則は変えない
test("resetStream: 世代を進めず、映像の積んだフレームの扱いを変えない", () => {
  const timeline = createTimeline();
  timeline.observe("audio", EPOCH_MS, timestampOf(0));
  timeline.observe("video", EPOCH_MS, timestampOf(0));
  const buffer = new PlayoutBuffer<string>(MAX_QUEUED_FRAMES, timeline);
  const timestampMicros = timestampOf(1_000);
  assert.deepEqual(buffer.enqueue("frame", timestampMicros), [], "あふれずに積めること");
  const presentationMs = buffer.presentationTimeMs(timestampMicros);
  assert.isNotNull(presentationMs, "積んだ時点で表示時刻が決まること");
  const generationBefore = timeline.generation;

  timeline.resetStream("audio");

  assert.equal(timeline.generation, generationBefore, "世代を進めないこと");
  // 表示時刻どおりの tick では、表示時刻を決めたフレームが描かれる (到着順に落ちない)。
  // 音声を消すと同期が足していた分も消えるため、表示時刻は映像だけの値
  // (メディア時刻 + 0 ms) になる
  const presentationAfterResetMs = buffer.presentationTimeMs(timestampMicros);
  assert.isNotNull(presentationAfterResetMs, "表示時刻を使い続けること");
  const selection = buffer.selectNearest(presentationAfterResetMs ?? 0, TOLERANCE_MS);
  assert.equal(selection.draw, "frame");
  assert.isNotNull(selection.drawPresentationMs, "表示時刻を使い続けること");
  assert.closeTo(selection.drawPresentationMs ?? -1, 1_000, TOLERANCE_MS);
});

// ============================================================================
// 到着列のシミュレーション
// ============================================================================

/** メディア時刻ごとの揺らぎ (ミリ秒) の列を作る決定論的な擬似乱数 */
function jitterSequence(count: number, seed: number): number[] {
  const values: number[] = [];
  let state = seed;
  for (let index = 0; index < count; index++) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    const roll = state / 2_147_483_648;
    // 2% が 40 ms 遅れ、まれに 200 ms 遅れる。経路の遅延は負にならない
    if (roll < 0.02) {
      values.push(40);
    } else if (roll > 0.999) {
      values.push(200);
    } else {
      values.push(0);
    }
  }
  return values;
}

/**
 * 120 秒の到着列を作る。音声は 20 ms ごと (Opus)、映像は 30 fps で、どちらも自分のメディア
 * 時刻に揺らぎを足した時刻に復号の出力へ出る。返り値は観測の時刻の順に並べた列
 */
function buildArrivals(): { stream: "audio" | "video"; atMs: number; mediaMs: number }[] {
  const durationMs = 120_000;
  const audioFrameMs = 20;
  const audioJitter = jitterSequence(Math.ceil(durationMs / audioFrameMs), 7);
  const videoJitter = jitterSequence(Math.ceil(durationMs / FRAME_MS), 11);
  const arrivals: { stream: "audio" | "video"; atMs: number; mediaMs: number }[] = [];
  for (let index = 0; index * audioFrameMs < durationMs; index++) {
    const mediaMs = index * audioFrameMs;
    arrivals.push({
      stream: "audio",
      atMs: EPOCH_MS + mediaMs + (audioJitter[index] ?? 0),
      mediaMs,
    });
  }
  for (let index = 0; index * FRAME_MS < durationMs; index++) {
    const mediaMs = index * FRAME_MS;
    arrivals.push({
      stream: "video",
      atMs: EPOCH_MS + mediaMs + (videoJitter[index] ?? 0),
      mediaMs,
    });
  }
  arrivals.sort((left, right) => left.atMs - right.atMs);
  return arrivals;
}

// 120 秒の到着列で同時刻の表示時刻の差が「合わせる量の上限まで」に収まることは
// src/playout/timeline.prop.ts の PBT が任意の到着列 (乱数シード) で検証する。

// 完了条件: 音声の TIMESTAMP が壁時計からドリフトする入力 (実測と同じ毎秒 48 ms) で、
// 2 つのトラックの基準の差が閾値を超えたら同期しない。同期を続けると、ずれた側の基準が
// 窓の最小値として単調に増え、映像の表示時刻が未来へ伸びて 1 枚も描かれなくなる
test("observe: 音声の TIMESTAMP がドリフトしたら共有せず、映像の表示時刻が伸びない", () => {
  for (const frameRate of [30, 60]) {
    const timeline = createTimeline();
    const mediaMs = observeDriftedStreams(timeline, frameRate, DRIFT_TEST_DURATION_MS);
    // 差が閾値 (キューが吸収できる長さ - 表示の遅れ) を超えるため、基準を共有しない
    assert.isFalse(timeline.sharingBases, `${frameRate} fps: 基準を共有しないこと`);
    // ずれた側 (音声) は表示時刻を返さず、到着基準の再生へ落ちる
    assert.isNull(
      timeline.presentationPerformanceMs("audio", timestampOf(mediaMs)),
      `${frameRate} fps: ずれた側の表示時刻を返さないこと`,
    );
    // 映像は自分の基準を使い、表示時刻が「観測の時刻 + 表示の遅れ」に収まる (未来へ伸びない)
    const videoPresentationMs = performanceMsOf(timeline, "video", mediaMs);
    assert.isAtMost(
      videoPresentationMs,
      mediaMs + MAX_PLAYOUT_DELAY_MS + TOLERANCE_MS,
      `${frameRate} fps: 映像の表示時刻が上限を超えないこと`,
    );
  }
});

// 完了条件: ドリフトは「差が閾値 (表示の遅れの上限) を超えたとき」ではなく「差が動き続けて
// いるとき」に検出する。閾値だけを見ると、検出するまで相手へ足し続けて上限まで遅らせて
// しまい、その分がそのまま A/V のずれになる (実測では毎秒 48 ms なので、閾値の
// 500 ms に達するのは 10 秒以上先である)
test("observe: ドリフトは差が動き続けた時点で検出する", () => {
  const timeline = createTimeline();
  // 閾値に達する前に検出できていれば、映像へ足した分は動きの幅の中に留まる
  observeDriftedStreams(timeline, 30, 20_000);
  assert.isFalse(timeline.sharingBases, "基準を共有しないこと");
  // 検出した後は、映像へ足す先が音声の到着基準の遅れ (上限 100 ms) に変わる。足した分は
  // 「上限 - 不感帯」の 95 ms までであり、ドリフトで膨らんだ音声の遅延には合わせない
  assert.isAtMost(
    timeline.videoDelayMs ?? 0,
    AUDIO_PLAYOUT_ARRIVAL_DELAY_MS - SYNC_MIN_DELTA_MS + TOLERANCE_MS,
    "映像へ足した分が到着基準の上限の中に収まること",
  );
});

// 完了条件: 基準を共有できないと判定したら、ずれた側 (音声) の膨らんだ遅延ではなく、音声の
// 「到着 + 到着基準の再生の遅れ」(上限 100 ms) へ映像を合わせる。合わせないと相対関係を
// 見る相手がいなくなり、同じ時刻の音声と映像が離れたままになる。合わせる量は上限 (100 ms)
// から不感帯 (5 ms) を引いた分までであり、ドリフトで膨らんだ音声の学習値には合わせない
test("observe: ドリフトで基準を共有しなくなったら映像を音声の到着基準の時刻へ合わせる", () => {
  for (const frameRate of [30, 60]) {
    const timeline = createTimeline();
    const mediaMs = observeDriftedStreams(timeline, frameRate, DRIFT_TEST_DURATION_MS);
    assert.isFalse(timeline.sharingBases, `${frameRate} fps: 基準を共有しないこと`);

    // 映像の表示の遅れは、音声の到着基準の遅れから不感帯を引いた値までになる (この到着列は
    // 揺らぎ 0 であるため、自分の遅延は 0 で、足した分だけが乗る)
    const videoDelayMs = timeline.videoDelayMs;
    assert.isNotNull(videoDelayMs, `${frameRate} fps: 映像の表示の遅れが決まること`);
    const arrivalDelayMs = timeline.audioArrivalDelayMs;
    assert.isNotNull(arrivalDelayMs, `${frameRate} fps: 音声の到着基準の遅れが決まること`);
    assert.closeTo(
      videoDelayMs ?? 0,
      (arrivalDelayMs ?? 0) - SYNC_MIN_DELTA_MS,
      TOLERANCE_MS,
      `${frameRate} fps: 映像を音声の到着基準の時刻へ合わせること`,
    );

    // 音声は到着基準の再生へ落ちるため、実際に鳴るのは「到着 + 到着基準の遅れ」である
    // (src/playout/audioPlayout.ts)。映像の表示時刻と比べて、映像が音声より遅れていないこと
    const playoutDelayMs = timeline.playoutDelayMs ?? AUDIO_PLAYOUT_DELAY_FLOOR_MS;
    assert.isAtLeast(playoutDelayMs, arrivalDelayMs ?? 0, "音声の遅れが上限を超えないこと");
    const audioPlaysAtMs = EPOCH_MS + mediaMs + (arrivalDelayMs ?? 0);
    const videoShowsAtMs = EPOCH_MS + performanceMsOf(timeline, "video", mediaMs);
    assert.isAtMost(
      videoShowsAtMs - audioPlaysAtMs,
      SYNC_MIN_DELTA_MS,
      `${frameRate} fps: 映像が音声より遅れて表示されないこと`,
    );
  }
});

// 音声観測が 30 ms 揺れても、その揺れを超える同期誤差を積み上げない。
// これは観測ノイズの耐性試験であり、時計の不感帯を許す仕様ではない。
test("recordPresentation: 出力観測が揺れても skewMs が予算内に収まる", () => {
  const timeline = createTimeline();
  const arrivals = buildArrivals();
  let maxSkewMs = 0;
  let lastSkewMs: number | null = null;
  for (const [index, arrival] of arrivals.entries()) {
    const wallClockMs = arrival.atMs;
    const timestampMicros = timestampOf(arrival.mediaMs);
    timeline.observe(arrival.stream, wallClockMs, timestampMicros);
    const presentationMs = timeline.presentationPerformanceMs(arrival.stream, timestampMicros);
    assert.isNotNull(presentationMs, "表示時刻が決まること");
    // 音声は出力観測の揺れ (30 ms) だけずらす。映像は推定表示時刻を記録するため
    // ずらさない
    const deviationMs = arrival.stream === "audio" ? OUTPUT_OBSERVATION_JITTER_MS * (index % 2) : 0;
    const presentedMicros = Math.round((EPOCH_MS + (presentationMs ?? 0) + deviationMs) * 1_000);
    timeline.recordPresentation(arrival.stream, timestampMicros, BigInt(presentedMicros));
    const skewMs = timeline.skewMs(wallClockMs - EPOCH_MS);
    if (skewMs !== null) {
      maxSkewMs = Math.max(maxSkewMs, Math.abs(skewMs));
      lastSkewMs = skewMs;
    }
  }
  // 音声の目標遅延が段差で上がった直後は、次の観測で同期の制御が合わせるまで映像が
  // 先行する。定常状態では観測ノイズの予算に収まる
  assert.isNotNull(lastSkewMs, "最後の同期ずれが求められること");
  assert.isAtMost(
    Math.abs(lastSkewMs ?? 0),
    OUTPUT_OBSERVATION_JITTER_MS + SYNC_MIN_DELTA_MS,
    "定常状態のずれの予算 (観測ノイズ)",
  );
  assert.isAtMost(maxSkewMs, MAX_PLAYOUT_DELAY_MS, "推移中のずれも上限を超えないこと");
});

// ============================================================================
// 遅延の内訳 (解析)
// ============================================================================

// 内訳は「表示の遅れがどこで生じているか」を基準の遅れ・jitter buffer の遅延・同期の制御が
// 足した分に分けて出す。音声と映像の遅れを比べて改善するための値であり、合計は表示の遅れと
// 一致する (上限で切られていないとき)
test("delayBreakdown: 表示の遅れを基準と jitter buffer と同期の制御に分けて出す", () => {
  const timeline = createTimeline();
  observeBothStreams(timeline, 20_000);
  const breakdown = timeline.delayBreakdown;
  assert.isTrue(breakdown.sharingBases, "基準を共有していること");
  assert.equal(breakdown.unsharedReason, "none");
  assert.equal(breakdown.baseDriftLimitMs, PLAYOUT_BASE_DRIFT_MS);
  assert.equal(breakdown.presentationDelayCapMs, MAX_PLAYOUT_DELAY_MS);
  for (const [name, track] of [
    ["audio", breakdown.audio],
    ["video", breakdown.video],
  ] as const) {
    const baseDelayMs = track.baseDelayMs;
    const jitterDelayMs = track.jitterDelayMs;
    assert.isNotNull(baseDelayMs, `${name}: 基準の遅れが決まること`);
    assert.isNotNull(jitterDelayMs, `${name}: jitter buffer の遅延が決まること`);
    // このテストは targetLatency を使わないため、表示の遅れ = 基準の遅れ + jitter buffer の
    // 遅延 + 同期の制御が足した分である (targetLatency があるときの総遅延の式は
    // setTargetLatencyMs のテストが固定する)
    assert.closeTo(
      track.presentationDelayMs ?? 0,
      (baseDelayMs ?? 0) + (jitterDelayMs ?? 0) + track.syncExtraDelayMs,
      TOLERANCE_MS,
      `${name}: 表示の遅れが内訳の合計と一致すること`,
    );
  }
  // 2 つのトラックの基準の差は「音声 - 映像」である
  assert.closeTo(
    breakdown.baseDifferenceMs ?? 0,
    (breakdown.audio.baseDelayMs ?? 0) - (breakdown.video.baseDelayMs ?? 0),
    TOLERANCE_MS,
  );
});

// まだ観測していないときは、差や動きの判定は基準がそろってから意味を持つため、
// 理由を unobserved にする (差が 0 であるとも、動きが無いとも言えない)
test("delayBreakdown: 未観測のときは理由を unobserved にする", () => {
  const breakdown = createTimeline().delayBreakdown;
  assert.isFalse(breakdown.sharingBases);
  assert.equal(breakdown.unsharedReason, "unobserved");
  assert.isNull(breakdown.baseDifferenceMs);
  assert.isNull(breakdown.audio.baseDelayMs);
  assert.isNull(breakdown.audio.jitterDelayMs);
  assert.isNull(breakdown.audio.presentationDelayMs);
  assert.isNull(breakdown.baseDriftMsPerSecond);
});

// 音声の TIMESTAMP がドリフトしているときは、理由を drift にして動きの速さを出す。
// 時計のずれであることが分かれば、合わせるのをやめて到着基準へ落とす判断ができる
// (ずれた側の表示時刻は決めないため presentationDelayMs は null になる)
test("delayBreakdown: ドリフトでは理由と動きの速さを出し、ずれた側の表示時刻を決めない", () => {
  const timeline = createTimeline();
  observeDriftedStreams(timeline, 30, 20_000);
  const breakdown = timeline.delayBreakdown;
  assert.isFalse(breakdown.sharingBases);
  assert.equal(breakdown.unsharedReason, "drift");
  // 毎秒 48 ms で遅れる入力であるため、動きの速さもその値になる
  assert.closeTo(
    breakdown.baseDriftMsPerSecond ?? 0,
    DRIFT_TEST_MS_PER_SECOND,
    1,
    "動きの速さが入力と同じであること",
  );
  assert.isNull(breakdown.audio.presentationDelayMs, "ずれた側 (音声) は到着基準へ落ちること");
  assert.isNotNull(breakdown.video.presentationDelayMs, "映像は自分の基準で表示できること");
});

// 完了条件: 基準の差が経路差として説明できる上限 (PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS) を
// 超えたら、超えた分は合わせない。合わせても実際のずれは減らないまま相手側の表示の遅れが
// 伸びるためである (実測では音声の基準 313 ms・映像 13 ms で映像へ 378 ms を足し、
// 表示の遅延が 483 ms になっていた)。上限は時計のずれの証拠を見たかどうかに関わらず掛ける
test("observe: 基準の差が大きくても相手側へ足す分は上限までにする", () => {
  const timeline = createTimeline();
  // 音声だけが TIMESTAMP より 300 ms 遅れて届く (定常)。段差 (150 ms) も入れて、差が
  // 動き続けている場合 (ドリフト) と同じ条件にする
  const offsetMs = 300;
  for (let mediaMs = 0; mediaMs < 20_000; mediaMs += FRAME_MS) {
    const stepMs = mediaMs < 5_000 ? 0 : 150;
    timeline.observe("video", EPOCH_MS + mediaMs, timestampOf(mediaMs));
    timeline.observe("audio", EPOCH_MS + mediaMs + offsetMs, timestampOf(mediaMs - stepMs));
  }
  assert.closeTo(timeline.delayBreakdown.baseDifferenceMs ?? 0, 450, 1, "差が開いていること");
  // 映像へ足すのは上限まで。残りの差は A/V のずれとして残す
  assert.isAtMost(
    timeline.delayBreakdown.video.syncExtraDelayMs,
    PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS,
    "映像へ足す分が上限を超えないこと",
  );
  // 映像の表示の遅れは、上限までの分だけ (相手の 450 ms に引きずられない)
  assert.isAtMost(
    timeline.videoDelayMs ?? Infinity,
    PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS + 1,
    "映像の表示の遅れが上限を超えないこと",
  );
});

// 音声の TIMESTAMP に 600 ms の段差があっても、時計のずれを映像の待ちへ移さない。
// 10 秒の基準窓が段差前の値を持つ間も、音声予算と同期の補償上限を別々に適用する。
test("observe: 音声の TIMESTAMP が段差でずれても、映像へ足す遅延は上限までにする", () => {
  const timeline = createTimeline();
  // 音声は 20 ms ごと (Opus)、映像は 30 fps で、どちらも揺らぎ 0 で届く
  const audioFrameMs = 20;
  const stepAtMs = 5_000;
  const stepMs = 600;
  let nextVideoMs = 0;
  for (let wallMs = 0; wallMs < 10_000; wallMs += audioFrameMs) {
    while (nextVideoMs <= wallMs) {
      timeline.observe("video", EPOCH_MS + nextVideoMs, timestampOf(nextVideoMs));
      nextVideoMs += FRAME_MS;
    }
    // 段差の後は、音声の TIMESTAMP だけが 600 ms 古くなる (到着は変わらない)
    const timestampMs = wallMs < stepAtMs ? wallMs : wallMs - stepMs;
    timeline.observe("audio", EPOCH_MS + wallMs, timestampOf(timestampMs));
  }
  // 未来へ進む時計の段差を、恒常的な待ちへ移さない。
  assert.isAtMost(
    timeline.playoutDelayMs ?? Infinity,
    100,
    "音声の予算が段差で無制限に育たないこと",
  );
  // 映像へ足す分は上限までである (段差の全額ではない)
  assert.isAtMost(
    timeline.delayBreakdown.video.syncExtraDelayMs,
    PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS,
    "映像へ足す分が上限を超えないこと",
  );
  assert.isAtMost(
    timeline.videoDelayMs ?? Infinity,
    PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS + 1,
    "映像の表示待ち (displayWait) が上限に留まること",
  );
});

// 完了条件: 閾値は jitter buffer の目標遅延で動くため、差が変わらなくても共有と解除を
// 往復し得る。往復のたびに、足した分を戻して (フレームを捨てる) すぐ足し直す (表示が
// 止まる) ことになるため、一度やめたら保持の間は戻さない
test("observe: 一度共有をやめたら保持の間は戻さない", () => {
  const timeline = createTimeline();
  // 5 秒目に音声の TIMESTAMP が 150 ms 古くなる (段差)。以後は動かない
  for (let mediaMs = 0; mediaMs < 15_000; mediaMs += FRAME_MS) {
    const offsetMs = mediaMs < 5_000 ? 0 : 150;
    timeline.observe("video", EPOCH_MS + mediaMs, timestampOf(mediaMs));
    timeline.observe("audio", EPOCH_MS + mediaMs, timestampOf(mediaMs - offsetMs));
  }
  // 段差のあとは動きが無くなる (動きだけを見ていると判定が解ける) が、保持の間は戻さない
  assert.isFalse(timeline.sharingBases, "保持の間は基準を共有しないこと");
});

/**
 * 2 つのトラックの到着列を作り、音声の TIMESTAMP だけを任意の区間ずらす
 *
 * 音声は 20 ms ごと (Opus)、映像は 30 fps で、どちらも揺らぎ 0 で届く。音声の TIMESTAMP を
 * 「読み出した壁時計」の側へずらすと、受信側の基準「到着 - TIMESTAMP」がその分だけ小さく
 * なる (配信側の補正が遅れの分だけ動いたのと同じ状態になる)。観測のたびの `unsharedReason`
 * を返す
 *
 * @param timeline - 観測させる時間軸
 * @param durationMs - 観測する長さ (ミリ秒)
 * @param shiftedMs - 音声の TIMESTAMP をずらす量を返す関数 (ミリ秒)
 */
function observeShiftedAudioTimestamp(
  timeline: PlayoutTimeline,
  durationMs: number,
  shiftedMs: (wallMs: number) => number,
): string[] {
  const audioFrameMs = 20;
  const reasons: string[] = [];
  let nextVideoMs = 0;
  for (let wallMs = 0; wallMs < durationMs; wallMs += audioFrameMs) {
    while (nextVideoMs <= wallMs) {
      timeline.observe("video", EPOCH_MS + nextVideoMs, timestampOf(nextVideoMs));
      nextVideoMs += FRAME_MS;
    }
    timeline.observe("audio", EPOCH_MS + wallMs, timestampOf(wallMs + shiftedMs(wallMs)));
    reasons.push(timeline.delayBreakdown.unsharedReason);
  }
  return reasons;
}

/**
 * 音声と映像の到着列を与え続ける (呼び出しをまたいで時計を進める)
 *
 * `observeShiftedAudioTimestamp` は呼ぶたびに時計を 0 から始めるため、1 つの時間軸で
 * 何度も観測を続けるテストには使えない。こちらは最後に観測した時刻の続きから進める
 *
 * @param timeline - 観測させる時間軸
 * @returns 観測する関数 (指定した時刻まで進め、各観測の `unsharedReason` を返す)
 */
function createObserver(
  timeline: PlayoutTimeline,
): (untilMs: number, shiftedMs: (wallMs: number) => number) => string[] {
  let wallMs = 0;
  let nextVideoMs = 0;
  return (untilMs: number, shiftedMs: (wallMs: number) => number): string[] => {
    const reasons: string[] = [];
    for (; wallMs < untilMs; wallMs += 20) {
      while (nextVideoMs <= wallMs) {
        timeline.observe("video", EPOCH_MS + nextVideoMs, timestampOf(nextVideoMs));
        nextVideoMs += FRAME_MS;
      }
      timeline.observe("audio", EPOCH_MS + wallMs, timestampOf(wallMs + shiftedMs(wallMs)));
      reasons.push(timeline.delayBreakdown.unsharedReason);
    }
    return reasons;
  };
}

// 一過性の動き: 音声の TIMESTAMP の原点が 95 ms ずれても、3 秒で元へ戻るなら基準の共有を
// やめない。共有をやめると `PLAYOUT_BASE_UNSHARED_HOLD_MS` (30 秒) の間は戻らず、その間は
// 音声が共有の時間軸で並ばない。CI の実リレーテストでは、配信側の読み出しが一瞬 95 ms
// 遅れただけでこれが起きていた (音声と映像の基準の差は 3〜6 ms で健全だった)
test("observe: 一過性の基準のずれでは共有をやめない", () => {
  const timeline = createTimeline();
  // 5 秒目から 3 秒間、音声の TIMESTAMP だけが 95 ms 新しくなる (到着は変わらない)
  const excursionStartMs = 5_000;
  const excursionEndMs = 8_000;
  const excursionMs = 95;
  const reasons = observeShiftedAudioTimestamp(timeline, 20_000, (wallMs) =>
    wallMs >= excursionStartMs && wallMs < excursionEndMs ? excursionMs : 0,
  );
  assert.equal(reasons.indexOf("drift"), -1, "一過性の動きを時計のずれと判定しないこと");
  assert.isTrue(timeline.sharingBases, "観測の後も音声と映像の基準を共有していること");
});

// cache 由来の音声が古い媒体位置から再開した場合、巻き戻る前の位置を更新するまで鮮度を戻さない。
// CI の relay (run 38023970857) では、購読直後のまとめた復号が済むと音声と映像の基準差は
// 5 ms 前後へ戻った。追いついた後に、古い差を根拠とした保持で共有を妨げない。
test("observe: 古い音声位置からの追いつきは共有を失効させ、再観測から共有を戻す", () => {
  const timeline = createTimeline();
  // 5 秒目に音声の基準が 900 ms 開き (cache から届いた分をまとめて復号している状態)、
  // 3 秒かけて実時間に追いつく。音声の TIMESTAMP を古い側へずらすと、受信側の
  // 「到着 - TIMESTAMP」= 基準の遅れはその分だけ大きくなる
  const excursionStartMs = 5_000;
  const catchUpMs = 3_000;
  const excursionMs = 900;
  const shiftedMs = (wallMs: number): number => {
    if (wallMs < excursionStartMs) {
      return 0;
    }
    const progress = Math.min(1, (wallMs - excursionStartMs) / catchUpMs);
    return -excursionMs * (1 - progress);
  };
  const audioFrameMs = 20;
  const samples: { atMs: number; reason: string }[] = [];
  let nextVideoMs = 0;
  for (let wallMs = 0; wallMs < 25_000; wallMs += audioFrameMs) {
    while (nextVideoMs <= wallMs) {
      timeline.observe("video", EPOCH_MS + nextVideoMs, timestampOf(nextVideoMs));
      nextVideoMs += FRAME_MS;
    }
    timeline.observe("audio", EPOCH_MS + wallMs, timestampOf(wallMs + shiftedMs(wallMs)));
    samples.push({ atMs: wallMs, reason: timeline.delayBreakdown.unsharedReason });
  }

  // 進行が止まった期間は、壁時計のずれによる保持ではなく観測の失効になる。
  assert.isTrue(
    samples.some((sample) => sample.reason === "unobserved"),
    "古い媒体位置を復号し続けても同期が失効すること",
  );
  assert.isFalse(samples.some((sample) => sample.reason === "hold"));
  // 追いついた後は共有を戻す。戻さないと、30 秒の保持が満了するまで音声が共有の時間軸で
  // 並ばない (実リレーの観測は 25 秒であり、すべて解除のままになる)
  assert.isTrue(timeline.sharingBases, "一過性の動きが去った後は共有を戻すこと");
  const expiredIndex = samples.findIndex((sample) => sample.reason === "unobserved");
  const releasedAtMs = samples
    .slice(expiredIndex + 1)
    .find((sample) => sample.reason === "none")?.atMs;
  assert.isNotNull(releasedAtMs, "観測の間に共有が戻ること");
  assert.isAtMost(
    releasedAtMs ?? Number.POSITIVE_INFINITY,
    excursionStartMs + catchUpMs + PLAYOUT_BASE_UNSHARED_RELEASE_MS + audioFrameMs,
    "差が戻ってから解除の条件が続く時間 (`PLAYOUT_BASE_UNSHARED_RELEASE_MS`) のうちに戻すこと",
  );
  assert.isBelow(
    releasedAtMs ?? Number.POSITIVE_INFINITY,
    excursionStartMs + PLAYOUT_BASE_UNSHARED_HOLD_MS,
    "保持の満了 (30 秒) を待たずに戻すこと",
  );
});

/**
 * 2 つのトラックの到着列を作り、映像の復号の出力だけを遅らせる
 *
 * 音声は 20 ms ごと (Opus)、映像は 30 fps で、復号の出力だけが `lagMsOf` の分だけ遅れる。
 * 遅れは映像の基準「復号の出力 - TIMESTAMP」を大きくする。遅延したフレームの追い越しも
 * 含め、両トラックを実際の出力時刻の順に観測する。
 *
 * @param timeline - 観測させる時間軸
 * @param durationMs - 観測する長さ (ミリ秒)
 * @param lagMsOf - 映像の復号の遅れを返す関数 (メディア時刻のミリ秒)
 * @returns 1 秒ごとの `unsharedReason`
 */
function observeVideoDecoderLag(
  timeline: PlayoutTimeline,
  durationMs: number,
  lagMsOf: (mediaMs: number) => number,
): string[] {
  const audioFrameMs = 20;
  const arrivals: { atMs: number; mediaMs: number; stream: "audio" | "video" }[] = [];
  for (let mediaMs = 0; mediaMs < durationMs; mediaMs += audioFrameMs) {
    arrivals.push({ atMs: mediaMs, mediaMs, stream: "audio" });
  }
  for (let mediaMs = 0; mediaMs < durationMs; mediaMs += FRAME_MS) {
    arrivals.push({ atMs: mediaMs + lagMsOf(mediaMs), mediaMs, stream: "video" });
  }
  arrivals.sort((left, right) => left.atMs - right.atMs);

  const reasons: string[] = [];
  let index = 0;
  for (let sampleMs = 0; sampleMs < durationMs; sampleMs += 1000) {
    let arrival = arrivals[index];
    while (arrival !== undefined && arrival.atMs <= sampleMs) {
      timeline.observe(arrival.stream, EPOCH_MS + arrival.atMs, timestampOf(arrival.mediaMs));
      index++;
      arrival = arrivals[index];
    }
    reasons.push(timeline.delayBreakdown.unsharedReason);
  }
  return reasons;
}

// 到着と復号の乱れ: CI の 4 vCPU の runner (run 38035814270) では、映像の復号の出力が
// 毎秒 200 ms 前後の速さで 1000 ms 近くまで遅れ、次の観測で戻ることを繰り返していた。
// このとき基準の差 (10 秒窓の最小値の差) は 1.6〜3.2 ms で安定しており、配信側も健全
// (読み出しの遅れは最大 6.8 ms、送信の遅れは 11〜25 ms) だった。
//
// 動きを見る短い窓の差だけを見て待たずに判定すると、この乱れを時計のずれとみなして共有を
// 解除する。しかも水準を乱れの側から取ると、乱れが去っても離れた幅が戻らず解除が解けなく
// なる。同じ大きさの乱れでも共有をやめないこと
test("observe: 映像の復号がのこぎり波で遅れても共有をやめない", () => {
  const timeline = createTimeline();
  // 5 秒ごとに 1000 ms まで遅れ、次の観測で戻る (のこぎり波)
  const reasons = observeVideoDecoderLag(timeline, 40_000, (mediaMs) => {
    const periodMs = 5_000;
    return ((mediaMs % periodMs) / periodMs) * 1_000;
  });
  const unshared = reasons.filter((reason) => reason !== "none");
  assert.deepEqual(unshared, [], "復号の乱れを時計のずれと判定しないこと");
  assert.isTrue(timeline.sharingBases, "観測の後も音声と映像の基準を共有していること");
});

// 解除が解けなくならない: 乱れが落ち着いた水準より下 (または上) の側で「動きが無い水準」を
// 取ると、乱れが去って元の水準へ戻っても離れた幅が戻らず、解除が解けないままになる。
// CI の runner (run 38035814270) では 25 秒の観測がすべて解除のまま (hold) で、動きの速さは
// 0 に戻っていた。乱れが去った後に解除が残らないこと
test("observe: 復号の遅れが去った後に解除が残らない", () => {
  const timeline = createTimeline();
  // 10 秒目まではのこぎり波で遅れ (判定を始める水準の決定がこの期間に入る)、以後は遅れない
  const reasons = observeVideoDecoderLag(timeline, 60_000, (mediaMs) => {
    if (mediaMs >= 10_000) {
      return 0;
    }
    const periodMs = 5_000;
    return ((mediaMs % periodMs) / periodMs) * 1_000;
  });
  const afterSettled = reasons.slice(10);
  assert.deepEqual(
    afterSettled.filter((reason) => reason !== "none"),
    [],
    "復号の遅れが去った後に解除が残らないこと",
  );
});

// 購読の直後の過渡: 基準の差が動いている間は判定を始めない。購読の直後は、relay の cache
// から届いた分と購読を始めるまでにたまった分をまとめて復号しており、基準の遅れが数百 ms
// から数秒動く。この動きを時計のずれとみなすと、共有を 30 秒解除したままにしてしまい、
// 落ち着いた後の観測がすべて解除されたままになる (実機と 1 vCPU の runner で 5 回中 3 回)
test("observe: 購読の直後の過渡では共有をやめない", () => {
  const timeline = createTimeline();

  // 音声の復号が 150 ms 遅れて始まり、2 秒かけて実時間に追いつく (cache から届いた分を
  // まとめて復号している間)
  const catchUpMs = 150;
  const catchUpDurationMs = 2_000;
  const reasons = observeShiftedAudioTimestamp(timeline, 25_000, (wallMs) =>
    wallMs < catchUpDurationMs ? -catchUpMs * (1 - wallMs / catchUpDurationMs) : 0,
  );

  assert.equal(reasons.indexOf("drift"), -1, "購読の直後の過渡を時計のずれと判定しないこと");
  assert.isTrue(timeline.sharingBases, "追いついた後は音声と映像の基準を共有していること");
});

// 持続するずれ: 同じ 95 ms のずれでも、戻らずに続けば時計のずれと判定する。判定を遅らせる
// だけで、音声の TIMESTAMP のドリフトのように戻らないずれを見つけられなくなってはいけない
// (合わせると相手の表示の遅れが上限まで伸びて戻せなくなる)
test("observe: 戻らない基準のずれは共有をやめる", () => {
  const timeline = createTimeline();
  const excursionStartMs = 5_000;
  const excursionMs = 95;
  const reasons = observeShiftedAudioTimestamp(timeline, 20_000, (wallMs) =>
    wallMs >= excursionStartMs ? excursionMs : 0,
  );
  const driftAtMs = reasons.indexOf("drift");
  assert.isAtLeast(driftAtMs, 0, "戻らないずれを時計のずれと判定すること");
  // 判定は離れた幅が続いた時間 (`PLAYOUT_BASE_DRIFT_CONFIRM_MS`) を待ってからである。
  // 一瞬の動きで解除しないための待ちであり、ずれが始まった直後には判定しない
  assert.isAtLeast(
    driftAtMs * 20,
    excursionStartMs + PLAYOUT_BASE_DRIFT_CONFIRM_MS,
    "離れた幅が続いた時間を待ってから判定すること",
  );
  assert.isFalse(timeline.sharingBases, "ずれた側があるときは基準を共有しないこと");
});

// 差が動き続けている間は解除しない。解除してよいのは「きっかけになった動きが去って差が
// 元の水準へ戻った」ときだけである。戻らないずれ (真のドリフト) は離れた幅が戻らないため、
// 保持の満了 (30 秒) より長く観測しても解除の条件を満たさない
test("observe: 差が動き続けている間は保持を解除しない", () => {
  const timeline = createTimeline();
  // 5 秒目から、音声の TIMESTAMP が毎秒 `DRIFT_TEST_MS_PER_SECOND` ずつ壁時計から遅れる
  // (実測)。ずれは戻らない
  const excursionStartMs = 5_000;
  const reasons = observeShiftedAudioTimestamp(timeline, 60_000, (wallMs) =>
    wallMs < excursionStartMs
      ? 0
      : (-DRIFT_TEST_MS_PER_SECOND * (wallMs - excursionStartMs)) / 1_000,
  );
  assert.isTrue(reasons.includes("drift"), "動き続けるずれを時計のずれと判定すること");
  // 保持の満了 (30 秒) を過ぎても解除しない。解除の条件を数えていないことでも確かめる
  assert.isFalse(timeline.sharingBases, "差が動き続けている間は共有しないこと");
  assert.isNull(
    timeline.delayBreakdown.baseUnsharedReturnMs,
    "動きが去っていないため解除の条件を数えないこと",
  );
});

// 閾値だけが動いた解除でも、閾値が戻って差が水準のままなら解除を早める。差が静かに動く
// 解除 (購読の直後の cache の再生など) は解除のきっかけが動きにならず、以前は 30 秒の
// 保持が満了するまで戻らなかった。実測 (CI の runner、run 38532917082) では、差が 8 ms、
// 水準からの隔たりが 19〜39 ms まで戻っても 25 秒の観測がすべて解除のままになっていた
test("observe: 閾値だけが動いた解除も、閾値が戻れば解除を早める", () => {
  const timeline = createTimeline();
  const observe = createObserver(timeline);
  // 音声の基準だけ 400 ms 遅らせて 10 秒観測する (差 400 ms)。閾値は表示の遅れの上限
  // (500 ms) から音声の表示の遅れ (下限の 50 ms) を引いた 450 ms であり、まだ
  // 超えていない
  observe(10_000, () => -400);
  assert.isTrue(timeline.sharingBases, "差が閾値の内側なら共有すること");
  // targetLatency を上げると閾値が下がり、差が変わらないまま解除される
  timeline.setTargetLatencyMs(MAX_PLAYOUT_DELAY_MS - 50);
  observe(11_000, () => -400);
  assert.isFalse(timeline.sharingBases, "閾値を超えたら共有しないこと");
  assert.equal(timeline.delayBreakdown.unsharedReason, "difference", "閾値を超えていること");
  // 閾値を戻すと差は再び閾値の内側になる。直ちには戻さないが、解除の条件が続けば解除する
  timeline.setTargetLatencyMs(null);
  const reasons = observe(20_000, () => -400);
  const releasedAtMs = reasons.indexOf("none") * 20;
  assert.isAtLeast(releasedAtMs, 0, "閾値が戻った後に解除すること");
  assert.isAtMost(
    releasedAtMs,
    PLAYOUT_BASE_UNSHARED_RELEASE_MS + 1_000,
    "解除の条件が続いた後 (`PLAYOUT_BASE_UNSHARED_RELEASE_MS`) に解除すること",
  );
  assert.isTrue(timeline.sharingBases, "閾値が戻って差が水準のままなら解除すること");
});

// 閾値が行き来する間は解除を早めない。直近に解除していれば (共有と解除を往復していれば)
// 落ち着くまで解かない。往復のたびに、足した分を戻してすぐ足し直すことになるためである
test("observe: 閾値が行き来する間は解除を早めない", () => {
  const timeline = createTimeline();
  const observe = createObserver(timeline);
  observe(10_000, () => -400);
  // 1 回目の解除と、閾値が戻った後の早期解除
  timeline.setTargetLatencyMs(MAX_PLAYOUT_DELAY_MS - 50);
  observe(11_000, () => -400);
  timeline.setTargetLatencyMs(null);
  observe(20_000, () => -400);
  assert.isTrue(timeline.sharingBases, "1 回目は解除すること");
  // 2 回目の解除 (往復)。差は同じ水準のまま閾値だけが動く
  timeline.setTargetLatencyMs(MAX_PLAYOUT_DELAY_MS - 50);
  observe(21_000, () => -400);
  assert.isFalse(timeline.sharingBases, "2 回目も解除されること");
  // 閾値を戻しても、直近に解除しているため解除を早めない
  timeline.setTargetLatencyMs(null);
  observe(30_000, () => -400);
  assert.isFalse(timeline.sharingBases, "往復している間は保持すること");
  assert.isNull(
    timeline.delayBreakdown.baseUnsharedReturnMs,
    "解除の条件を数えないこと (往復している)",
  );
});

test("observe: 片側の停止中に保持が満了しても、両側を再観測してから共有する", () => {
  const timeline = new PlayoutTimeline({
    timeOriginMs: EPOCH_MS,
    maxQueuedFrames: MAX_QUEUED_FRAMES,
    maxPresentationDelayMs: 150,
  });
  // 5 秒: 両方を観測して基準をそろえる
  for (let mediaMs = 0; mediaMs < 5_000; mediaMs += FRAME_MS) {
    timeline.observe("video", EPOCH_MS + mediaMs, timestampOf(mediaMs));
    timeline.observe("audio", EPOCH_MS + mediaMs, timestampOf(mediaMs));
  }
  // 12 秒: 音声の TIMESTAMP だけ 130 ms 古くする。窓 (10 秒) が埋まると差が現れ、持続の
  // 確認 (6 秒) も過ぎるため、共有をやめて保持が始まる
  for (let mediaMs = 5_000; mediaMs < 17_000; mediaMs += FRAME_MS) {
    timeline.observe("video", EPOCH_MS + mediaMs, timestampOf(mediaMs));
    timeline.observe("audio", EPOCH_MS + mediaMs, timestampOf(mediaMs - 130));
  }
  // 2 秒: 戻す。差は閾値の内側へ戻るが、保持はまだ残っている
  for (let mediaMs = 17_000; mediaMs < 19_000; mediaMs += FRAME_MS) {
    timeline.observe("video", EPOCH_MS + mediaMs, timestampOf(mediaMs));
    timeline.observe("audio", EPOCH_MS + mediaMs, timestampOf(mediaMs));
  }
  assert.isFalse(timeline.sharingBases, "保持の間は共有しないこと");
  assert.equal(timeline.delayBreakdown.unsharedReason, "hold", "理由が保持であること");

  // 音声の観測で保持の時計は進むが、同期には両側の新しい観測が必要である。
  const silentUntilMs = 19_000 + PLAYOUT_BASE_UNSHARED_HOLD_MS + 100;
  for (let mediaMs = 19_000; mediaMs < silentUntilMs; mediaMs += FRAME_MS) {
    timeline.observe("audio", EPOCH_MS + mediaMs, timestampOf(mediaMs));
  }
  assert.equal(timeline.delayBreakdown.unsharedReason, "unobserved");
  assert.isFalse(timeline.sharingBases, "保持が満了しても停止した相手とは同期しないこと");
  for (const mediaMs of [silentUntilMs, silentUntilMs + FRAME_MS]) {
    timeline.observe("audio", EPOCH_MS + mediaMs, timestampOf(mediaMs));
    timeline.observe("video", EPOCH_MS + mediaMs, timestampOf(mediaMs));
  }
  assert.isTrue(timeline.sharingBases, "過去の保持を復帰後の同期へ残さないこと");
});

// 経路の基準は保ちつつ、古い揺らぎだけが短い窓から消えることを検証する。
test("映像の学習分布が上限超過だけになっても、空を遅延 0 として適用しない", () => {
  const timeline = new PlayoutTimeline({ timeOriginMs: 0, maxQueuedFrames: 24 });
  for (let index = 0; index < 160; index++) {
    const mediaMs = index * 50;
    // 基準の 0 ms は 10 秒窓へ残すが、2 秒の学習窓は 40 ms だけにしておく。
    const jitterMs = index < 40 ? 0 : index < 100 ? 40 : 600;
    timeline.observe("video", mediaMs + 20 + jitterMs, mediaMs * 1000);
    if (index >= 100)
      assert.equal(timeline.videoDelayMs, 40, "有効な観測が無い間は直前値を保つこと");
  }
});

test("圧縮の不感帯は有効な学習の 1,999 ms まで保ち、2,000 ms で下限へ移る", () => {
  const timeline = new PlayoutTimeline({ timeOriginMs: 0, maxQueuedFrames: 24 });
  assert.equal(timeline.compressionDeadbandSeconds(0.02), 0.02, "未観測なら初期値を保つこと");
  let learnedAt = 0;
  for (let at = 0; at < 1000; at += 20) {
    timeline.observe("audio", at, at * 1000);
    if (timeline.audioDelayStats().jitterMs !== null) {
      learnedAt = at;
      break;
    }
  }
  assert.isAbove(learnedAt, 0, "実際に初期学習を終えてから窓を測ること");
  for (let at = learnedAt + 20; at < learnedAt + 1999; at += 20)
    timeline.observe("audio", at, at * 1000);
  timeline.observe("audio", learnedAt + 1999, (learnedAt + 1999) * 1000);
  assert.equal(timeline.compressionDeadbandSeconds(0.02), 0.02);
  timeline.observe("audio", learnedAt + 2000, (learnedAt + 2000) * 1000);
  assert.equal(timeline.compressionDeadbandSeconds(0.02), 0.005);
});

test("到着基準の同期先は目標値で代用せず、実際の深さとその回復に追従する", () => {
  const timeline = new PlayoutTimeline({ timeOriginMs: 0, maxQueuedFrames: 24 });
  timeline.observe("audio", 1000, 1000000);
  timeline.observe("video", 1000, 1000000);
  assert.equal(timeline.audioArrivalDelayMs, 50);
  timeline.observeAudioArrivalDelay(10, 1000);
  assert.equal(timeline.audioArrivalDelayMs, 10, "再同期直後の浅い実出力を隠さないこと");
  timeline.observeAudioArrivalDelay(50, 1100);
  assert.equal(timeline.audioArrivalDelayMs, 50, "深さが戻った後は実値を使うこと");
  timeline.resetStream("audio");
  assert.equal(timeline.audioArrivalDelayMs, null, "出力を止めた後へ古い実値を持ち越さないこと");
});

test("映像の一時的な遅延が消えたら、同期用の待ちを保持せず通常の予算へ戻す", () => {
  const timeline = createTimeline();
  let available = 0;
  let maximumDelayMs = 0;
  for (let index = 0; index < 400; index++) {
    const mediaMs = index * FRAME_MS;
    const extraMs = index >= 100 && index < 150 ? 120 : 0;
    available = Math.max(available + 0.1, mediaMs + extraMs);
    timeline.observe("video", EPOCH_MS + available, timestampOf(mediaMs));
    maximumDelayMs = Math.max(maximumDelayMs, timeline.videoDelayMs ?? 0);
  }
  assert.isAtLeast(maximumDelayMs, 100, "実際に遅れている間は到着を待つこと");
  assert.isAtMost(timeline.videoDelayMs ?? Infinity, 0.01, "過去の遅れを引きずらないこと");
});

test("基準を共有できる A/V は音声の描画位置へ偏りなく合わせる", () => {
  for (const audioMinDelayMs of [10, 50]) {
    const timeline = new PlayoutTimeline({ timeOriginMs: 0, maxQueuedFrames: 24, audioMinDelayMs });
    timeline.observe("audio", 1000, 1000000);
    timeline.observe("video", 1000, 1000000);
    const audioTarget = 1000 + audioMinDelayMs;
    assert.closeTo(timeline.presentationPerformanceMs("video", 1000000) ?? 0, audioTarget, 0.001);
    // 出力位置が予定より 3 ms 遅れたら、その実績に合わせる。5 ms の意図的な先行を残さない。
    timeline.recordPresentation(
      "audio",
      1000000,
      BigInt((audioTarget + 3) * 1000),
      BigInt(audioTarget * 1000),
    );
    assert.closeTo(
      timeline.presentationPerformanceMs("video", 1000000) ?? 0,
      audioTarget + 3,
      0.001,
    );
    assert.equal(
      timeline.playoutDelayMs,
      audioMinDelayMs,
      "映像を合わせるために音声へ待ちを足さないこと",
    );
  }
});
