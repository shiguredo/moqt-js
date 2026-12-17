import { test, assert } from "vite-plus/test";
import {
  AUDIO_PLAYOUT_TIMING_WINDOW_MS,
  AudioPlayoutTimingStats,
  EMPTY_AUDIO_PLAYOUT_TIMING,
  MAX_RECENT_AUDIO_MISSES,
  formatAudioMissEvent,
} from "./audioPlayoutTimingStats";

// 完了条件: 鳴らすと決めた音の、再生予定時刻・到着時刻・鳴り始める時刻と、予定に対する
// 余裕・鳴るまでの時間・予定からの遅れを、直近の値と分布 (p50 / p95 / max) の両方で返す。
// 音声が聞こえないとき、間に合わなかったのかどうかを数値で読むための値である
test("recordPlay: 直近の値と、余裕・鳴るまでの時間・遅れの分布を返す", () => {
  const stats = new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, 1_000);
  // 余裕 80 ms (予定 180 - 到着 100)、鳴るまで 90 ms、予定から 10 ms 遅れ
  stats.recordPlay(100, 180, 190, 20, "timestamp", { startMs: 90, outputPositionMs: 0 });
  // 余裕 20 ms、鳴るまで 30 ms、予定から 10 ms 遅れ
  stats.recordPlay(200, 220, 230, 20, "timestamp", { startMs: 130, outputPositionMs: 100 });
  // 予定を過ぎて届いた音 (余裕 -20 ms)。鳴るまで 10 ms、予定から 30 ms 遅れ
  stats.recordPlay(300, 280, 310, 20, "timestamp", { startMs: 210, outputPositionMs: 200 });

  const snapshot = stats.snapshot(400);
  assert.equal(snapshot.lastTargetMs, 280, "直近の再生予定時刻を返すこと");
  assert.equal(snapshot.lastArrivalMs, 300, "直近の到着時刻を返すこと");
  assert.equal(snapshot.lastStartMs, 310, "直近に鳴り始める時刻を返すこと");
  assert.equal(snapshot.lastSlackMs, -20, "直近の余裕 (負は間に合っていない) を返すこと");
  assert.equal(snapshot.lastStartDelayMs, 10, "直近の鳴るまでの時間を返すこと");
  assert.equal(snapshot.lastLatenessMs, 30, "直近の予定からの遅れを返すこと");
  // 昇順に並べて nearest-rank 法で求める (3 件なら p50 は 2 番目、p95 と max は 3 番目)
  assert.deepEqual(snapshot.slackMs, { p50: 20, p95: 80, max: 80 });
  assert.deepEqual(snapshot.startDelayMs, { p50: 30, p95: 90, max: 90 });
  assert.deepEqual(snapshot.latenessMs, { p50: 10, p95: 30, max: 30 });
  assert.equal(snapshot.playedFrames, 3, "鳴らすと決めた音の数を数えること");
  assert.equal(snapshot.playedMs, 60, "鳴らすと決めた音の長さを足すこと");
  assert.equal(snapshot.arrivalPlannedFrames, 0, "時間軸の予定で鳴らした音を数えないこと");
  assert.equal(snapshot.missedFrames, 0);
  assert.equal(snapshot.missedMs, 0);
});

// 完了条件: 到着基準の計画で鳴らした音 (壁時計の TIMESTAMP を持たない、jitter buffer が
// 無効、トラックの基準が共有されていない) は、余裕と遅れを持たないため分布へ入れず、
// arrivalPlannedFrames に数える。
test("recordPlay: 到着基準で鳴らした音は arrivalPlannedFrames に数える", () => {
  const stats = new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, 0);
  stats.recordPlay(100, null, 110, 20, "arrival", { startMs: 10, outputPositionMs: 0 });

  const snapshot = stats.snapshot(200);
  assert.isNull(snapshot.lastTargetMs);
  assert.isNull(snapshot.lastSlackMs, "予定が無ければ余裕は null であること");
  assert.isNull(snapshot.lastLatenessMs, "予定が無ければ遅れは null であること");
  assert.deepEqual(snapshot.startDelayMs, { p50: 10, p95: 10, max: 10 });
  assert.isNull(snapshot.slackMs, "到着基準の計画の音を分布へ入れないこと");
  assert.isNull(snapshot.latenessMs);
  assert.equal(snapshot.arrivalPlannedFrames, 1);
  assert.equal(snapshot.playedFrames, 1);
  assert.equal(snapshot.playedMs, 20);
});

// 完了条件: 鳴らさなかった音を理由ごとに数え、長さも足す。理由ごとの和は合計に一致し、
// 直近の一覧には新しい順ではなく古い順 (追加順) で残る
test("recordMiss: 理由ごとの件数と長さを数え、直近の一覧に残す", () => {
  const stats = new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, 1_000);
  stats.recordMiss({
    atMs: 100,
    reason: "backlog",
    durationMs: 20,
    targetMs: 500,
    arrivalMs: 100,
  });
  // 予定も到着も分からない (追いつきの途中の音)
  stats.recordMiss({
    atMs: 200,
    reason: "catchUp",
    durationMs: 20,
    targetMs: null,
    arrivalMs: null,
  });

  const snapshot = stats.snapshot(300);
  assert.equal(snapshot.missedFrames, 2, "鳴らさなかった音の数を数えること");
  assert.equal(snapshot.missedMs, 40, "鳴らさなかった音の長さを足すこと");
  assert.deepEqual(snapshot.missedByReason.backlog, { count: 1, ms: 20 });
  assert.deepEqual(snapshot.missedByReason.catchUp, { count: 1, ms: 20 });
  assert.deepEqual(snapshot.missedByReason.error, { count: 0, ms: 0 });
  assert.deepEqual(snapshot.missedByReason.stopped, { count: 0, ms: 0 });
  assert.equal(snapshot.recentMisses.length, 2);
  assert.equal(snapshot.recentMisses[0]?.wallClockMs, 1_100, "記録の時刻を壁時計へ換算すること");
  assert.equal(snapshot.recentMisses[0]?.reason, "backlog");
  assert.equal(snapshot.recentMisses[0]?.durationMs, 20);
  assert.equal(snapshot.recentMisses[0]?.slackMs, 400, "捨てた時点の余裕を残すこと");
  assert.isNull(snapshot.recentMisses[1]?.slackMs, "予定が無ければ余裕は null であること");
});

test("同じ長さの差し込みを予約 ID で区別し、受理した区間だけを停止時に数える", () => {
  const stats = new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, 0);
  // 比較用の時刻目標を持つ場合でも、到着基準で作った空きに入れた音は到着基準で数える。
  // 同じ長さの通常音と差し込み 2 件を送る。差し込みの結果が不明な間は停止台帳に入れない。
  stats.recordPlay(0, null, 100, 20, "arrival", { startMs: 100, outputPositionMs: 0 });
  stats.recordRepairScheduled(1, 10, 135, 140, 20, "arrival", {
    startMs: 140,
    outputPositionMs: 10,
  });
  stats.recordRepairScheduled(2, 20, 175, 180, 20, "timestamp", {
    startMs: 180,
    outputPositionMs: 20,
  });
  assert.equal(stats.pendingMs(50), 20);

  // 受理された 2 件目だけが通常音に加わる。1 件目と長さが同じでも取り違えない。
  stats.recordRepairResult(1, false);
  stats.recordRepairResult(2, true);
  assert.equal(stats.pendingEndMs(50), 200);
  assert.equal(stats.pendingMs(50), 40);
  stats.recordStopped(190, 190);

  const result = stats.snapshot(190);
  // played は送信時点の判断を記録し、Worklet の拒否は未予約や停止による切り捨てと分ける。
  assert.equal(result.playedFrames, 3);
  assert.equal(result.playedMs, 60);
  assert.equal(result.arrivalPlannedFrames, 2);
  assert.equal(result.repairScheduledFrames, 2);
  assert.equal(result.repairRejectedFrames, 1);
  assert.equal(result.repairRejectedMs, 20);
  assert.equal(result.missedFrames, 1);
  assert.deepEqual(result.missedByReason.stopped, { count: 1, ms: 10 });

  // 購読の初期化後に旧出力の結果が届いても、初期化前の予約を持ち越さない。
  stats.recordRepairScheduled(3, 190, null, 210, 20, "arrival", {
    startMs: 210,
    outputPositionMs: 190,
  });
  stats.reset();
  stats.recordRepairResult(3, false);
  assert.deepEqual(stats.snapshot(250), EMPTY_AUDIO_PLAYOUT_TIMING);
});

// 完了条件: 直近の一覧は上限 (30 件) を超えたら古い方から捨てる。累積の数は捨てない
test("recordMiss: 直近の一覧は上限を超えたら古い方から捨てる", () => {
  const stats = new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, 0);
  for (let index = 0; index < MAX_RECENT_AUDIO_MISSES + 5; index++) {
    stats.recordMiss({
      atMs: index,
      reason: "backlog",
      durationMs: 20,
      targetMs: null,
      arrivalMs: null,
    });
  }
  const snapshot = stats.snapshot(100);
  assert.equal(snapshot.recentMisses.length, MAX_RECENT_AUDIO_MISSES);
  // 最初の 5 件は捨てられ、6 件目の時刻から残る
  assert.equal(snapshot.recentMisses[0]?.wallClockMs, 5);
  assert.equal(snapshot.missedFrames, MAX_RECENT_AUDIO_MISSES + 5, "累積の数は捨てないこと");
  assert.equal(snapshot.missedMs, (MAX_RECENT_AUDIO_MISSES + 5) * 20);
});

// 完了条件: 鳴り終わった音は数えず、まだ鳴り始めていない音だけを「鳴らさずに止めた」として
// 長さ付きで数える。AudioContext を閉じたときに切り捨てられる分である
test("recordStopped: 鳴り終わった音は数えず、まだ鳴っていない音を長さ付きで数える", () => {
  const stats = new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, 0);
  // 100 から 120 まで鳴る音 (止めたときには鳴り終わっている) と、200 から 220 まで鳴る音
  stats.recordPlay(0, null, 100, 20, "arrival", { startMs: 100, outputPositionMs: 0 });
  stats.recordPlay(0, null, 200, 20, "arrival", { startMs: 200, outputPositionMs: 0 });
  // 130 で止める。既に鳴り終わった 1 つ目は数えず、2 つ目は 20 ms すべてが鳴らなかった
  stats.recordStopped(130, 130);

  const snapshot = stats.snapshot(200);
  assert.equal(snapshot.missedFrames, 1, "鳴り終わった音を数えないこと");
  assert.equal(snapshot.missedMs, 20);
  assert.deepEqual(snapshot.missedByReason.stopped, { count: 1, ms: 20 });
  // 一覧を消した後の停止では数えない (二重に数えないこと)
  stats.recordStopped(300, 300);
  assert.equal(stats.snapshot(300).missedFrames, 1);
});

// 完了条件: 鳴り始めている音は、止めた時点からの残りだけを数える。既に聞こえた分は
// 鳴らなかったとはみなさない
test("recordStopped: 鳴り始めている音は残りの長さだけを数える", () => {
  const stats = new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, 0);
  stats.recordPlay(0, null, 250, 20, "arrival", { startMs: 250, outputPositionMs: 0 });
  stats.recordStopped(260, 260);
  assert.equal(stats.snapshot(300).missedMs, 10, "残りの 10 ms だけを数えること");
});

test("停止台帳: 出力が止まっていれば、新しい到着や失敗で予約を鳴らしたことにしない", () => {
  const stats = new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, 10_000);
  stats.recordPlay(1_000, null, 1_100, 20, "arrival", { startMs: 1_100, outputPositionMs: 1_020 });
  const pendingAtStart = stats.capturePendingMs(1_050);

  // drain 中に壁時計は古い予約の終端を過ぎ、flush の復号出力が追加される。
  // 時計の取り直し後も AudioContext は 1050 ms で止まったままなので、両方を切る。
  stats.recordPlay(1_150, null, 1_190, 20, "arrival", { startMs: 1_130, outputPositionMs: 1_050 });
  stats.recordMiss({
    atMs: 1_151,
    reason: "error",
    durationMs: 0,
    targetMs: null,
    arrivalMs: null,
  });
  assert.equal(pendingAtStart(), 20);
  assert.equal(stats.pendingEndMs(1_050), 1_150);
  assert.equal(stats.pendingMs(1_050), 40);
  stats.recordStopped(1_180, 1_050);

  const snapshot = stats.snapshot(1_180);
  assert.equal(snapshot.lastStartMs, 1_190, "予定時刻の計器は performance 軸に残すこと");
  assert.deepEqual(snapshot.missedByReason.stopped, { count: 2, ms: 40 });
  assert.equal(
    snapshot.recentMisses.at(-1)?.wallClockMs,
    11_180,
    "停止の記録時刻は壁時計に戻すこと",
  );
});

// 完了条件: 分布は直近の窓 (既定 10 秒) の値から求める。窓より古い記録は分布から落ちるが、
// 累積の数と直近の値は残る
test("snapshot: 窓より古い記録は分布から落ち、累積は残る", () => {
  const stats = new AudioPlayoutTimingStats(1_000, 0);
  stats.recordPlay(0, 10, 20, 20, "timestamp", { startMs: 20, outputPositionMs: 0 });
  stats.recordPlay(500, 510, 520, 20, "timestamp", { startMs: 520, outputPositionMs: 500 });
  const snapshot = stats.snapshot(2_000);
  assert.isNull(snapshot.slackMs, "窓の外の値だけになれば null になること");
  assert.isNull(snapshot.startDelayMs);
  assert.equal(snapshot.playedFrames, 2);
  assert.equal(snapshot.lastTargetMs, 510, "直近の値は窓に関係なく残ること");
});

test("出力位置を観測できない長時間の再生でも停止台帳と未応答を有限に保つ", () => {
  const stats = new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, 0);
  for (let index = 1; index <= 4_096; index++) {
    const startMs = index * 40;
    stats.recordPlay(startMs, null, startMs, 20, "arrival", { startMs, outputPositionMs: 0 });
    stats.recordRepairScheduled(index, startMs, null, startMs + 20, 20, "arrival", {
      startMs: startMs + 20,
      outputPositionMs: 0,
    });
  }
  // 観測の無い長い区間を無制限に未再生として残さない。直近の確定・未応答は維持する。
  assert.isAtMost(stats.pendingMs(0), 2_048 * 20);
  stats.recordRepairResult(1, false);
  stats.recordRepairResult(4096, true);
  const lastEndMs = 4_096 * 40 + 40;
  assert.equal(stats.pendingEndMs(0), lastEndMs);
  assert.equal(stats.pendingMs(lastEndMs - 40), 40);
  assert.equal(stats.snapshot(lastEndMs).repairRejectedFrames, 0);
  assert.equal(stats.snapshot(lastEndMs).repairScheduledFrames, 4096);
});

// 完了条件: reset で、すべての記録を捨てて初期状態へ戻す。購読をやり直すときに使う
test("reset: すべての記録を捨てて初期状態へ戻す", () => {
  const stats = new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, 0);
  stats.recordPlay(0, 10, 20, 20, "timestamp", { startMs: 20, outputPositionMs: 0 });
  stats.recordMiss({
    atMs: 30,
    reason: "error",
    durationMs: 20,
    targetMs: 10,
    arrivalMs: 0,
  });
  stats.recordStopped(40, 40);
  // 穴・予約の追い越し・境界の段差も reset で消えること (記録していないと、
  // 消し忘れても 0 のままで通ってしまう)
  stats.recordRenderedGap(5, 1, 5);
  stats.recordLateStart(3);
  stats.recordRenderedBoundary(0.2, 1);
  stats.recordSampleRate(44_100, 48_000);
  stats.reset();
  assert.deepEqual(stats.snapshot(100), EMPTY_AUDIO_PLAYOUT_TIMING);
});

// 完了条件: 前の音の終わりへ揃えるスナップで予定より最大 0.5 ms 早く鳴っても、
// 遅れは負にしない (playout 側の遅れと同じ丸めにする)
test("recordPlay: 予定より早く鳴った音の遅れを 0 にする", () => {
  const stats = new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, 0);
  stats.recordPlay(0, 100, 99.6, 20, "timestamp", { startMs: 99.6, outputPositionMs: 0 });
  const snapshot = stats.snapshot(0);
  assert.equal(snapshot.lastLatenessMs, 0, "遅れを負にしないこと");
  assert.equal(snapshot.latenessMs?.max, 0, "分布にも負の値を入れないこと");
});

// 完了条件: 鳴らさなかった 1 件を、UTC の ISO 8601 (ミリ秒まで)・理由・長さ・余裕の
// 1 行にする。映像の止まりの一覧と同じ形にして、relay のログと突き合わせられるようにする
test("formatAudioMissEvent: UTC の時刻と理由と長さを 1 行にする", () => {
  assert.equal(
    formatAudioMissEvent({
      wallClockMs: 0,
      reason: "backlog",
      durationMs: 20.4,
      slackMs: -12.6,
    }),
    "1970-01-01T00:00:00.000Z backlog 20 ms slack=-13 ms",
  );
  // 予定が無いときは余裕を "-" にする
  assert.equal(
    formatAudioMissEvent({
      wallClockMs: 1_000,
      reason: "catchUp",
      durationMs: 20,
      slackMs: null,
    }),
    "1970-01-01T00:00:01.000Z catchUp 20 ms slack=-",
  );
});

// 実出力から届く未補間区間と段差の通知を集計する。予約時刻の追い越しは別に数える。
test("出力の通知から未補間区間と段差を集計する", () => {
  const stats = new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, 0);
  stats.recordRenderedGap(20, 1, 20);
  // 同じ未補間区間が続いた通知では、長さと最大だけを更新する。
  stats.recordRenderedGap(4, 0, 24);
  stats.recordRenderedGap(8, 1, 8);
  stats.recordRenderedGap(Number.NaN, 1, 0);
  stats.recordRenderedGap(-1, 1, 0);
  stats.recordLateStart(2);
  stats.recordLateStart(0.5);
  stats.recordLateStart(0);
  stats.recordLateStart(Number.NaN);
  // しきい値を超えた回数は Worklet で決まり、通知の最大値とは独立に集計する。
  stats.recordRenderedBoundary(0.04, 0);
  stats.recordRenderedBoundary(0.3, 2);
  stats.recordRenderedBoundary(0.2, 1);
  stats.recordRenderedBoundary(Number.NaN, 1);
  const snapshot = stats.snapshot(0);
  assert.equal(snapshot.gapCount, 2, "新たな穴だけ数えること");
  assert.equal(snapshot.gapMs, 32, "穴の合計を数えること");
  assert.equal(snapshot.gapMaxMs, 24, "継続した穴の最大を数えること");
  assert.equal(snapshot.lateStartCount, 2, "追い越した回数を数えること");
  assert.equal(snapshot.lateStartMaxMs, 2, "追い越した最大を残すこと");
  assert.equal(snapshot.boundaryStepCount, 3, "段差の通知の回数を合計すること");
  assert.equal(snapshot.boundaryStepMax, 0.3, "段差の最大は残すこと");
});

test("媒体時刻の欠けと、連続した音の予約切れと、出力の未補間を分ける", () => {
  const stats = new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, 0);
  // 媒体の欠けは出力に穴を作らないこともある。両方が空いても遅着と重ねて数えない。
  stats.recordReservationGap(20, 0);
  stats.recordReservationGap(40, 35);
  // 連続した音でも、先行量が足りなくなれば予約が切れる。まだ補間の成否は分からない。
  stats.recordReservationGap(0, 0);
  stats.recordReservationGap(0, 164);
  stats.recordReservationGap(0, 162);
  // 初回や時刻が曖昧な場合は、予約の穴だけから欠けと遅着を推定しない。
  stats.recordReservationGap(null, 200);
  stats.recordReservationGap(Number.NaN, 20);
  stats.recordReservationGap(-5, 20);
  // 予約の秒単位の加減算で生じる 1 ns 以下の誤差は穴にしない。
  stats.recordReservationGap(0, 1e-6);
  const planned = stats.snapshot(0);
  assert.equal(planned.mediaIntervalCount, 6);
  assert.equal(planned.mediaGapCount, 2);
  assert.equal(planned.mediaGapMs, 60);
  assert.equal(planned.lateReservationGapCount, 2);
  assert.equal(planned.lateReservationGapMs, 326);
  assert.equal(planned.gapCount, 0);
  assert.equal(planned.gapMs, 0);
  assert.equal(planned.missedFrames, 0);
  // 描画報告や、投入時に開始を押し直した分は予約時の集計に混ぜない。
  stats.recordRenderedGap(126, 2, 64);
  stats.recordLateStart(3);
  const rendered = stats.snapshot(0);
  assert.equal(rendered.gapMs, 126);
  assert.equal(rendered.mediaGapMs, 60);
  assert.equal(rendered.lateReservationGapMs, 326);
  stats.reset();
  assert.deepEqual(stats.snapshot(0), EMPTY_AUDIO_PLAYOUT_TIMING);
});

/**
 * 完了条件: AudioContext と復号フレームのサンプルレートの食い違いを数え、直近の値を残す。
 * レートの不一致はブラウザのリサンプルが入る条件であり、この計器はその条件を数える。
 * OfflineAudioContext で再現した境界の重なりや、実出力のクリックの有無は別に検証する。
 */
test("recordSampleRate: AudioContext と復号フレームのレート不一致を数える", () => {
  const stats = new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, 0);
  // 一致していれば数えない (直近の値だけ更新する)
  stats.recordSampleRate(48_000, 48_000);
  let snapshot = stats.snapshot(0);
  assert.equal(snapshot.sampleRateMismatchFrames, 0, "一致しているフレームを数えないこと");
  assert.equal(snapshot.contextSampleRate, 48_000, "直近の AudioContext のレートを返すこと");
  assert.equal(snapshot.decodedSampleRate, 48_000, "直近の復号フレームのレートを返すこと");

  // 食い違ったフレームを数える (44.1 kHz の AudioContext に 48 kHz のバッファ)
  stats.recordSampleRate(44_100, 48_000);
  stats.recordSampleRate(44_100, 48_000);
  snapshot = stats.snapshot(0);
  assert.equal(snapshot.sampleRateMismatchFrames, 2, "食い違ったフレームを数えること");
  assert.equal(snapshot.contextSampleRate, 44_100);
  assert.equal(snapshot.decodedSampleRate, 48_000);

  // 計器の値として意味を持たない値は記録しない (直近の値を壊さない)
  stats.recordSampleRate(Number.NaN, 48_000);
  stats.recordSampleRate(44_100, 0);
  stats.recordSampleRate(Number.POSITIVE_INFINITY, 48_000);
  stats.recordSampleRate(-1, 48_000);
  snapshot = stats.snapshot(0);
  assert.equal(snapshot.sampleRateMismatchFrames, 2, "不正な値で数えないこと");
  assert.equal(snapshot.contextSampleRate, 44_100, "不正な値で直近の値を壊さないこと");
  assert.equal(snapshot.decodedSampleRate, 48_000);

  // まだ 1 つも記録していなければ null
  const empty = new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, 0);
  assert.deepEqual(empty.snapshot(0), EMPTY_AUDIO_PLAYOUT_TIMING);
});

test("pendingEndMs / pendingMs: 鳴り終わっていない予約の最後と残りを返す", (): void => {
  const stats = new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, 0);
  assert.isNull(stats.pendingEndMs(0), "予約が無ければ null");
  assert.equal(stats.pendingMs(0), 0);

  // AudioContext の座標で [100, 120] と [140, 160] の 2 つを予約する。
  stats.recordPlay(0, 100, 100, 20, "timestamp", { startMs: 100, outputPositionMs: 0 });
  stats.recordPlay(0, 140, 140, 20, "timestamp", { startMs: 140, outputPositionMs: 0 });

  assert.equal(stats.pendingEndMs(0), 160, "最後に鳴り終わる時刻を返すこと");
  assert.equal(stats.pendingMs(0), 40, "残りの合計を返すこと");
  // 1 つ目の途中では、1 つ目の残りと 2 つ目を含める
  assert.equal(stats.pendingEndMs(110), 160);
  assert.equal(stats.pendingMs(110), 30);
  // すべて鳴り終わった後は何も残らない
  assert.isNull(stats.pendingEndMs(200));
  assert.equal(stats.pendingMs(200), 0);
});

/**
 * 完了条件: drain の結果 (鳴らせた量・切った量・待ち時間・flush 件数) を計器に残す。
 * `missedByReason.stopped` の意味 (切った量) は変えない。
 */
test("recordDrain: drain の結果を lastDrain に残す", (): void => {
  const stats = new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, 0);
  stats.recordPlay(0, 100, 100, 20, "timestamp", { startMs: 100, outputPositionMs: 0 });
  // drain の間に 1 つ鳴らせた (予約を追加した) ことにする
  stats.recordPlay(10, 120, 120, 20, "timestamp", { startMs: 120, outputPositionMs: 10 });
  const cutMs = stats.pendingMs(150);
  stats.recordStopped(150, 150);
  stats.recordDrain({
    pendingMsAtStart: 40,
    requestedMs: 100,
    waitedMs: 100,
    playedMs: 20,
    cutMs,
    flushedObjects: 2,
    undecodedFlushedObjects: 0,
  });

  const snapshot = stats.snapshot(150);
  assert.deepEqual(snapshot.lastDrain, {
    pendingMsAtStart: 40,
    requestedMs: 100,
    waitedMs: 100,
    playedMs: 20,
    cutMs: 0,
    flushedObjects: 2,
    undecodedFlushedObjects: 0,
  });
  // 予約は [100, 120] と [120, 140] であり、150 では両方鳴り終わっているため
  // stopped (切った量) は 0 のまま
  assert.equal(snapshot.missedByReason.stopped.ms, cutMs);
  // reset で前の購読の drain を残さない
  stats.reset();
  assert.isNull(stats.snapshot(150).lastDrain);
});
