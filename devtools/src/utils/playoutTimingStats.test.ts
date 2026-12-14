import { test, assert } from "vite-plus/test";
import {
  DISPLAY_STALL_FACTOR,
  EMPTY_PLAYOUT_TIMING,
  MAX_RECENT_LOSS_EVENTS,
  MAX_RECENT_STALLS,
  PLAYOUT_TIMING_WINDOW_MS,
  PlayoutTimingStats,
  formatLossEvent,
  formatStallEvent,
  formatStreamResetCode,
  formatPublishDoneStatusCode,
  type LossEvent,
  type StallEvent,
} from "./playoutTimingStats";

// 30 fps のフレーム間隔 (マイクロ秒)
const FRAME_MICROS = 33_333;

// ============================================================================
// 購読開始から音声と映像の基準共有まで
// ============================================================================

// 音声だけ先に鳴ったとき、映像が未着なのか、復号後にまだ描けないのかを区別する。
// 出力の時刻は復号開始の記録が無くても取れ、最初の値は統計の窓を過ぎても変わらない。
test("映像の初回受信、復号出力、追いつき、描画を別々に保持し、再購読で消す", () => {
  const stats = new PlayoutTimingStats(100);
  stats.recordObjectReceived({ groupId: 1n, objectId: 0n, priorObjectIdGap: 0n }, 0n, null, 0, 5);
  stats.recordDecodeOutput(20, 0);
  const early = stats.snapshot(25).startup;
  assert.equal(early.firstObjectAtMs, 0);
  assert.equal(early.firstOutputAtMs, 20);
  assert.isNull(early.caughtUpAtMs);
  assert.isNull(early.firstDisplayAtMs);
  stats.recordVideoCaughtUp(30);
  stats.recordDisplay(50, 0);
  stats.recordObjectReceived(
    { groupId: 1n, objectId: 1n, priorObjectIdGap: 0n },
    0n,
    FRAME_MICROS,
    60,
  );
  stats.recordDecodeOutput(70, FRAME_MICROS);
  stats.recordVideoCaughtUp(75);
  stats.recordDisplay(85, FRAME_MICROS);
  assert.deepEqual(stats.snapshot(500).startup, {
    ...EMPTY_PLAYOUT_TIMING.startup,
    firstObjectAtMs: 0,
    firstOutputAtMs: 20,
    caughtUpAtMs: 30,
    firstDisplayAtMs: 50,
  });
  assert.isNull(early.firstDisplayAtMs);
  stats.reset();
  assert.isTrue(Object.values(stats.snapshot(501).startup).every((value) => value === null));
});

// 再配信の引き継ぎでは、先に届いた差分がキーの後ろに解放される。
test("初回受信は引き継ぎの順序でなく最も早く届いた Object の時刻にする", () => {
  const stats = new PlayoutTimingStats();
  stats.recordObjectReceived({ groupId: 1n, objectId: 0n, priorObjectIdGap: 0n }, 0n, null, 30, 40);
  stats.recordObjectReceived({ groupId: 1n, objectId: 1n, priorObjectIdGap: 0n }, 0n, null, 10, 41);
  assert.equal(stats.snapshot(50).startup.firstObjectAtMs, 10);
});

// 最初の共有が一瞬で失われた場合、その時刻を現在の継続時間の起点にしてはいけない。
test("共有の初回と直近の継続を分け、統計を読み直すだけでは継続時間を増やさない", () => {
  const stats = new PlayoutTimingStats();
  stats.recordBaseSharing(500, true);
  stats.recordBaseSharing(1_000, false);
  const lost = stats.snapshot(1_000).startup;
  assert.equal(lost.firstSharedAtMs, 500);
  assert.equal(lost.sampledAtMs, 1_000);
  assert.isNull(lost.sharingSinceMs);
  stats.recordBaseSharing(1_500, true);
  stats.recordBaseSharing(2_000, true);
  const restored = stats.snapshot(9_000).startup;
  assert.equal(restored.firstSharedAtMs, 500);
  assert.equal(restored.sharingSinceMs, 1_500);
  assert.equal(restored.sampledAtMs, 2_000);
  stats.reset();
  assert.deepEqual(stats.snapshot(9_001).startup, EMPTY_PLAYOUT_TIMING.startup);
});

// ============================================================================
// 音声の切り替えをまたいだ映像の連続性
// ============================================================================

test("直前の観測をまたぐ到着間隔と、まだ終わっていない描画停止を区別する", () => {
  const stats = new PlayoutTimingStats();
  const receive = (id: bigint, atMs: number, recordedMs = atMs) =>
    stats.recordObjectReceived(
      { groupId: 1n, objectId: id, priorObjectIdGap: 0n },
      0n,
      null,
      atMs,
      recordedMs,
    );
  receive(0n, 0);
  stats.recordDisplay(10, 0);
  stats.snapshot(100);
  // 先着分を後から引き継いでも、0 → 400 でなく、0 → 150 → 400 として測る。
  receive(1n, 400);
  receive(2n, 150, 410);
  receive(3n, 420);
  const progress = stats.videoContinuity(100, 550);
  assert.deepEqual(progress.arrival, { count: 3, maxGapMs: 250, maxGapEndMs: 400, pendingMs: 130 });
  assert.deepEqual(progress.display, {
    count: 0,
    maxGapMs: null,
    maxGapEndMs: null,
    pendingMs: 540,
  });
  stats.recordDisplay(600, FRAME_MICROS);
  const resumed = stats.videoContinuity(550, 620);
  assert.equal(resumed.display.maxGapMs, 590);
  assert.equal(resumed.display.pendingMs, 20);
  assert.isNull(resumed.arrival.maxGapMs);
  assert.equal(resumed.arrival.pendingMs, 200);
});

test("保持窓を超えた読み出しでは開始を切り詰め、同時刻の到着と描画も 1 件ずつ数える", () => {
  const stats = new PlayoutTimingStats(100);
  for (const [index, atMs] of [0, 50, 150, 150].entries()) {
    stats.recordObjectReceived(
      { groupId: 1n, objectId: BigInt(index), priorObjectIdGap: 0n },
      0n,
      null,
      atMs,
    );
    stats.recordDisplay(atMs, index * FRAME_MICROS);
  }
  // 到着の窓から 0 と 50 が外れても、150 までの間隔は直前の 50 から測る。
  // 表示 fps は分布の窓が短くても 1 秒分を数える。
  assert.equal(stats.snapshot(200).displayFps, 4);
  const progress = stats.videoContinuity(10, 200);
  assert.equal(progress.fromMs, 100);
  const expected = { count: 2, maxGapMs: 100, maxGapEndMs: 150, pendingMs: 50 };
  assert.deepEqual(progress.arrival, expected);
  assert.deepEqual(progress.display, expected);
  // 境界と同時刻の 2 件は前の観測に含み、次の観測で重複して数えない。
  const next = stats.snapshot(250).continuity;
  assert.equal(next.arrival.count, 0);
  assert.equal(next.display.count, 0);
  assert.equal(next.display.pendingMs, 100);
  assert.equal(stats.snapshot(1_150).displayFps, 0);
});

test("窓の外で始まった停止の長さを保持し、終端が窓の外へ出たら最大間隔から除く", () => {
  const stats = new PlayoutTimingStats(100);
  stats.recordDisplay(0, 0);
  assert.equal(stats.snapshot(500).continuity.display.pendingMs, 500);
  stats.recordDisplay(510, FRAME_MICROS);
  assert.equal(stats.snapshot(600).continuity.display.maxGapMs, 510);
  const expired = stats.snapshot(610).continuity;
  assert.isNull(expired.display.maxGapMs);
  assert.equal(expired.display.pendingMs, 100);
  assert.isNull(expired.arrival.pendingMs);
  stats.reset();
  assert.isNull(stats.snapshot(700).continuity.display.pendingMs);
});

// 止まりは UTC の時刻、原因、長さ、位置、TIMESTAMP の差を 1 行に並べる。位置の記録が
// 無ければ position=- にする
test("formatStallEvent: 止まりを時刻、原因、長さ、位置、TIMESTAMP の差の 1 行にする", () => {
  const stall = {
    wallClockMs: Date.UTC(2026, 8, 25, 7, 12, 34, 567),
    durationMs: 183.4,
    cause: "arrival" as const,
    groupId: "45",
    objectId: "12",
    mediaStepMs: 33.3,
  };
  assert.equal(
    formatStallEvent(stall),
    "2026-09-25T07:12:34.567Z arrival 183 ms group=45 object=12 step=33 ms",
  );
  assert.equal(
    formatStallEvent({ ...stall, cause: "unknown", groupId: null, objectId: null }),
    "2026-09-25T07:12:34.567Z unknown 183 ms position=- step=33 ms",
  );
});

// ============================================================================
// 到着の揺らぎと遅延
// ============================================================================

// 遅延は壁時計 - 送信側の壁時計の TIMESTAMP で求める。TIMESTAMP が壁時計でない
// (Timescale がある) Object では求めない
test("recordArrival: 壁時計の TIMESTAMP のときだけ遅延を求める", () => {
  const stats = new PlayoutTimingStats();
  // 送信側の壁時計 1,790,000,000,000 ms のフレームが 45 ms 後に届く
  stats.recordArrival(500, 1_790_000_000_000_000, 1_790_000_000_045);
  assert.deepEqual(stats.snapshot(600).latencyMs, { p50: 45, p95: 45, max: 45 });

  const mediaTimeOnly = new PlayoutTimingStats();
  mediaTimeOnly.recordArrival(500, 90_000, null);
  assert.isNull(mediaTimeOnly.snapshot(600).latencyMs);
});

test("再配信の逆着は受信時刻で遅延を測り、引き継ぎの記録時刻で窓から消す", () => {
  const timeOriginMs = 1_790_000_000_000;
  const stats = new PlayoutTimingStats(20, timeOriginMs);
  const timestamp = (offsetMs: number) => (timeOriginMs + offsetMs) * 1000;
  stats.recordArrival(1010, timestamp(1000), timeOriginMs + 1010, 1010);
  // キーより先着した差分がその後ろに解放される。受信から計器登録までの待ちを到着の遅延にしない。
  stats.recordArrival(1000, timestamp(980), timeOriginMs + 1000, 1020);
  assert.equal(stats.snapshot(1035).latencyMs?.p50, 20);
  assert.isNull(stats.snapshot(1041).latencyMs);
});

// ============================================================================
// 復号時間
// ============================================================================

// decoder に渡した時刻と出力された時刻を timestamp で対応づける
test("recordDecodeOutput: 同じ timestamp の開始からの経過を復号時間にする", () => {
  const stats = new PlayoutTimingStats();
  stats.recordDecodeStart(100, 0);
  stats.recordDecodeStart(110, FRAME_MICROS);
  // 出力の順は decode の順と異なってよい
  stats.recordDecodeOutput(125, FRAME_MICROS);
  stats.recordDecodeOutput(130, 0);
  assert.deepEqual(stats.snapshot(200).decodeTimeMs, { p50: 15, p95: 30, max: 30 });
});

// 対応する開始が無い出力 (リセット前に渡したフレームなど) は数えない
test("recordDecodeOutput: 開始の記録が無い出力は数えない", () => {
  const stats = new PlayoutTimingStats();
  stats.recordDecodeOutput(130, 0);
  assert.isNull(stats.snapshot(200).decodeTimeMs);
});

// 出力されなかったフレーム (decoder のエラーで捨てられたなど) の開始は窓を過ぎたら
// 捨てる。同じ timestamp の後の出力と誤って対応づけない
test("recordDecodeStart: 窓を過ぎた開始の記録は後の出力と対応づけない", () => {
  const stats = new PlayoutTimingStats();
  stats.recordDecodeStart(0, 0);
  stats.recordDecodeStart(PLAYOUT_TIMING_WINDOW_MS + 1, FRAME_MICROS);
  stats.recordDecodeOutput(PLAYOUT_TIMING_WINDOW_MS + 2, 0);
  assert.isNull(stats.snapshot(PLAYOUT_TIMING_WINDOW_MS + 3).decodeTimeMs);
});

// ============================================================================
// 表示
// ============================================================================

// フレーム間隔 (描いたフレームのメディア時刻の差の中央値) の 1.5 倍を超える表示間隔を
// 止まりとして数え、その表示間隔を合計する
test("recordDisplay: フレーム間隔の 1.5 倍を超えた表示間隔を止まりとして数える", () => {
  const stats = new PlayoutTimingStats();
  const displays = [0, 33.3, 66.7, 100, 200, 233.3];
  displays.forEach((nowMs, index) => {
    stats.recordDisplay(nowMs, index * FRAME_MICROS);
  });
  const snapshot = stats.snapshot(240);
  assert.equal(snapshot.displayStalls, 1);
  assert.closeTo(snapshot.displayStallMs, 100, 0.01);
  assert.equal(DISPLAY_STALL_FACTOR, 1.5);
  assert.closeTo(snapshot.displayIntervalMs?.max ?? Number.NaN, 100, 0.01);
});

// 止まりを数えるとき原因を 1 つ決め、原因ごとの回数と時間に加え、直近の止まりとして残す。
// 25 fps (40 ms 間隔) で Object 0 から 2 を間隔どおりに表示し、Object 3 は表示の時刻
// (1,120 ms) を過ぎた 1,190 ms に届いて 1,200 ms に表示した。経路の遅れである
test("recordDisplay: 止まりの原因を数え、直近の止まりとして残す", () => {
  const timeOriginMs = 1_790_263_445_000;
  const stats = new PlayoutTimingStats(PLAYOUT_TIMING_WINDOW_MS, timeOriginMs);
  const frameMicros = 40_000;
  const receivedAt = [995, 1_035, 1_075, 1_190];
  const displayedAt = [1_000, 1_040, 1_080, 1_200];
  let stall: StallEvent | null = null;
  for (let index = 0; index < 4; index++) {
    const timestampMicros = index * frameMicros;
    const receivedAtMs = receivedAt[index] ?? 0;
    stats.recordObjectReceived(
      { groupId: 7n, objectId: BigInt(index), priorObjectIdGap: 0n },
      0n,
      timestampMicros,
      receivedAtMs,
    );
    stats.recordObjectReleased(timestampMicros, receivedAtMs);
    stats.recordDecodeStart(receivedAtMs, timestampMicros);
    stats.recordDecodeOutput(receivedAtMs + 2, timestampMicros);
    stall = stats.recordDisplay(displayedAt[index] ?? 0, timestampMicros);
    if (index < 3) {
      assert.isNull(stall, `Object ${index} の表示は止まりではないこと`);
    }
  }

  const expected: StallEvent = {
    wallClockMs: timeOriginMs + 1_200,
    durationMs: 120,
    cause: "arrival",
    groupId: "7",
    objectId: "3",
    mediaStepMs: 40,
  };
  assert.deepEqual(stall, expected, "止まりを返すこと");
  const snapshot = stats.snapshot(1_200);
  assert.deepEqual(snapshot.stallCauses.arrival, { count: 1, ms: 120 }, "原因ごとに数えること");
  assert.deepEqual(snapshot.recentStalls, [expected], "直近の止まりに残すこと");
});

// 直近の止まりは MAX_RECENT_STALLS 回だけ古い順に残す (原因ごとの累積は全て数える)
test("recordDisplay: 直近の止まりは上限の回数だけ残す", () => {
  const stats = new PlayoutTimingStats();
  let nowMs = 0;
  let timestampMicros = 0;
  // 間隔どおりの表示 2 回でフレーム間隔を覚え、以降は表示ごとに 100 ms 止まる
  for (let index = 0; index < MAX_RECENT_STALLS + 5 + 3; index++) {
    stats.recordDisplay(nowMs, timestampMicros);
    nowMs += index < 2 ? 33.3 : 100;
    timestampMicros += FRAME_MICROS;
  }
  const snapshot = stats.snapshot(nowMs);
  assert.equal(snapshot.displayStalls, MAX_RECENT_STALLS + 5);
  assert.equal(snapshot.recentStalls.length, MAX_RECENT_STALLS);
  // 記録の無いフレームの止まりは原因を決められない
  assert.equal(snapshot.stallCauses.unknown.count, MAX_RECENT_STALLS + 5);
});

// 受信の欠けと、Group の切り替えの保留が上限で解けた回数を出す
test("snapshot: 受信の欠けと保留の期限切れを出す", () => {
  const stats = new PlayoutTimingStats();
  stats.recordObjectReceived({ groupId: 0n, objectId: 0n, priorObjectIdGap: 0n }, 0n, null, 0);
  stats.recordObjectReceived({ groupId: 0n, objectId: 2n, priorObjectIdGap: 0n }, 0n, null, 0);
  stats.recordObjectReceived({ groupId: 2n, objectId: 0n, priorObjectIdGap: 0n }, 0n, null, 0);
  stats.recordSubgroupEnd(0n, 0n, "reset", 0x0, 0);
  stats.recordGroupSwitchHoldExpired();

  const snapshot = stats.snapshot(0);
  assert.equal(snapshot.missingObjects, 1);
  assert.equal(snapshot.missingGroups, 1);
  assert.equal(snapshot.subgroupStreamResets, 1);
  assert.equal(snapshot.groupSwitchHoldExpirations, 1);
});

// RESET_STREAM を error code ごとに数える。code は reset の理由を表す
// (draft-ietf-moq-transport-23 Section 12.5)。WebTransport が code を渡さなかった reset は
// code 無しとして数え、FIN は数えない
test("recordSubgroupEnd: reset を error code ごとに数え、FIN は数えない", () => {
  const stats = new PlayoutTimingStats();
  stats.recordSubgroupEnd(0n, 0n, "reset", 0x0, 0);
  stats.recordSubgroupEnd(1n, 0n, "reset", 0x0, 0);
  stats.recordSubgroupEnd(2n, 0n, "reset", 0x2, 0);
  stats.recordSubgroupEnd(3n, 0n, "reset", null, 0);
  stats.recordSubgroupEnd(4n, 0n, "fin", null, 0);

  const snapshot = stats.snapshot(0);
  assert.equal(snapshot.subgroupStreamResets, 4);
  assert.deepEqual(snapshot.subgroupStreamResetsByCode, {
    "INTERNAL_ERROR (0x0)": 2,
    "DELIVERY_TIMEOUT (0x2)": 1,
    "no code": 1,
  });
});

// error code の表示は名前と 16 進の値にする。未知の値は名前を付けない
test("formatStreamResetCode: 名前と 16 進の値にし、code が無ければ no code にする", () => {
  assert.equal(formatStreamResetCode(0x0), "INTERNAL_ERROR (0x0)");
  assert.equal(formatStreamResetCode(0x5), "TOO_FAR_BEHIND (0x5)");
  assert.equal(formatStreamResetCode(0x12), "MALFORMED_TRACK (0x12)");
  assert.equal(formatStreamResetCode(0x99), "0x99");
  assert.equal(formatStreamResetCode(null), "no code");
});

// PUBLISH_DONE の status code も error code と同じ形 (名前と 16 進の値) にする。
// 未知の値は名前を付けず、購読の正常な終わりも名前が付く
test("formatPublishDoneStatusCode: 名前と 16 進の値にし、未知の値は名前を付けない", () => {
  assert.equal(formatPublishDoneStatusCode(0x2), "TRACK_ENDED (0x2)");
  assert.equal(formatPublishDoneStatusCode(0x12), "MALFORMED_TRACK (0x12)");
  assert.equal(formatPublishDoneStatusCode(0x99), "0x99");
});

// 欠落 (loss) の止まりと reset は、止まりの一覧とは別に時刻順で残す。到着の遅れの
// 止まりが多くても押し出されない
test("recentLossEvents: reset と欠落の止まりを残し、到着の遅れの止まりには押し出されない", () => {
  const timeOriginMs = 1_790_263_445_000;
  const stats = new PlayoutTimingStats(PLAYOUT_TIMING_WINDOW_MS, timeOriginMs);
  const frameMicros = 40_000;
  // Group 7 の Object 0 から 2 を間隔どおりに受け取って表示する
  for (let index = 0; index < 3; index++) {
    const timestampMicros = index * frameMicros;
    const atMs = 1_000 + index * 40;
    stats.recordObjectReceived(
      { groupId: 7n, objectId: BigInt(index), priorObjectIdGap: 0n },
      0n,
      timestampMicros,
      atMs - 5,
    );
    stats.recordObjectReleased(timestampMicros, atMs - 5);
    stats.recordDecodeStart(atMs - 5, timestampMicros);
    stats.recordDecodeOutput(atMs - 3, timestampMicros);
    stats.recordDisplay(atMs, timestampMicros);
  }
  // Group 7 の stream が reset され、残りは届かない。次の Group 8 の先頭を 1,000 ms 後に表示する
  stats.recordSubgroupEnd(7n, 0n, "reset", 0x0, 1_100);
  const nextMicros = 1_080_000;
  stats.recordObjectReceived(
    { groupId: 8n, objectId: 0n, priorObjectIdGap: 0n },
    0n,
    nextMicros,
    2_070,
  );
  stats.recordObjectReleased(nextMicros, 2_070);
  stats.recordDecodeStart(2_070, nextMicros);
  stats.recordDecodeOutput(2_072, nextMicros);
  const lossStall = stats.recordDisplay(2_080, nextMicros);
  if (lossStall === null) {
    assert.fail("Group 8 の先頭の表示は止まりであること");
  }
  assert.equal(lossStall.cause, "loss", "届かなかった Object による止まりであること");

  // 以降、記録の無いフレームで止まりを上限より多く起こし、止まりの一覧から押し出す
  let nowMs = 2_080;
  let timestampMicros = nextMicros;
  for (let index = 0; index < MAX_RECENT_STALLS + 5; index++) {
    nowMs += 200;
    timestampMicros += frameMicros;
    stats.recordDisplay(nowMs, timestampMicros);
  }

  const snapshot = stats.snapshot(nowMs);
  assert.isFalse(
    snapshot.recentStalls.some((stall) => stall.cause === "loss"),
    "止まりの一覧からは押し出されていること",
  );
  const expected: LossEvent[] = [
    {
      kind: "streamReset",
      event: {
        wallClockMs: timeOriginMs + 1_100,
        groupId: "7",
        subgroupId: "0",
        errorCode: 0x0,
      },
    },
    { kind: "lossStall", event: lossStall },
  ];
  assert.deepEqual(snapshot.recentLossEvents, expected, "reset と欠落の止まりが残ること");
});

// reset と欠落の止まりの一覧は MAX_RECENT_LOSS_EVENTS 件だけ古い順に残す
test("recentLossEvents: 上限の件数だけ残す", () => {
  const stats = new PlayoutTimingStats();
  for (let index = 0; index < MAX_RECENT_LOSS_EVENTS + 3; index++) {
    stats.recordSubgroupEnd(BigInt(index), 0n, "reset", 0x0, index);
  }
  const events = stats.snapshot(0).recentLossEvents;
  assert.equal(events.length, MAX_RECENT_LOSS_EVENTS);
  assert.deepEqual(events[0]?.kind === "streamReset" ? events[0].event.groupId : null, "3");
});

// 1 件を 1 行の文字列にする。時刻は UTC の ISO 8601 にする (relay のログと突き合わせる)
test("formatLossEvent: reset は位置と error code、欠落の止まりは止まりの 1 行にする", () => {
  const wallClockMs = Date.UTC(2026, 8, 25, 0, 6, 4, 987);
  assert.equal(
    formatLossEvent({
      kind: "streamReset",
      event: { wallClockMs, groupId: "12", subgroupId: "0", errorCode: 0x2 },
    }),
    "2026-09-25T00:06:04.987Z stream reset group=12 subgroup=0 code=DELIVERY_TIMEOUT (0x2)",
  );
  assert.equal(
    formatLossEvent({
      kind: "streamReset",
      event: { wallClockMs, groupId: "12", subgroupId: null, errorCode: null },
    }),
    "2026-09-25T00:06:04.987Z stream reset group=12 subgroup=- code=no code",
  );
  const stall: StallEvent = {
    wallClockMs,
    durationMs: 1_368,
    cause: "loss",
    groupId: "13",
    objectId: "0",
    mediaStepMs: 1_365,
  };
  assert.equal(formatLossEvent({ kind: "lossStall", event: stall }), formatStallEvent(stall));
});

// フレーム間隔がまだ分からない (表示が 2 枚目まで) うちは止まりを判定しない
test("recordDisplay: フレーム間隔が分かる前の表示間隔は止まりにしない", () => {
  const stats = new PlayoutTimingStats();
  stats.recordDisplay(0, 0);
  stats.recordDisplay(500, FRAME_MICROS);
  assert.equal(stats.snapshot(600).displayStalls, 0);
});

// 表示 fps は直近 1 秒に描いたフレーム数である
test("snapshot: 表示 fps は直近 1 秒に描いたフレーム数になる", () => {
  const stats = new PlayoutTimingStats();
  for (let index = 0; index < 90; index++) {
    stats.recordDisplay(index * (1_000 / 30), index * FRAME_MICROS);
  }
  // 最後の表示は 2966.7 ms。直近 1 秒 (1966.7 ms より後) には 30 枚ある
  assert.equal(stats.snapshot(89 * (1_000 / 30)).displayFps, 30);
});

// jitter buffer が表示時刻を過ぎたフレームのうち、同じ表示周期に重なったものを捨てた数
// (間に合わなかった数)
test("recordLateDrop: 間に合わずに捨てたフレームを数える", () => {
  const stats = new PlayoutTimingStats();
  stats.recordLateDrop(0, 0);
  stats.recordLateDrop(FRAME_MICROS, 33.3);
  stats.recordLateDrop(FRAME_MICROS * 2, 66.7);
  assert.equal(stats.snapshot(0).lateFramesDropped, 3);
});

// 現在の再生遅延は jitter buffer が決め、統計はその最後の値を出す。
// jitter buffer が働いていない (無効 / 壁時計の TIMESTAMP が無い) ときは null
test("recordPlayoutDelay: 最後に記録した再生遅延を出す", () => {
  const stats = new PlayoutTimingStats();
  assert.isNull(stats.snapshot(0).playoutDelayMs);
  stats.recordPlayoutDelay(40);
  stats.recordPlayoutDelay(55);
  assert.equal(stats.snapshot(0).playoutDelayMs, 55);
  stats.recordPlayoutDelay(null);
  assert.isNull(stats.snapshot(0).playoutDelayMs);
});

test("recordQueueDrop: 表示キューがあふれて捨てたフレームを数える", () => {
  const stats = new PlayoutTimingStats();
  stats.recordQueueDrop(0);
  stats.recordQueueDrop(FRAME_MICROS);
  assert.equal(stats.snapshot(0).displayQueueDrops, 2);
});

// ============================================================================
// リセット
// ============================================================================

// 購読を始め直したときは、前の購読の値を持ち越さない
test("reset: 分布と累積の値を初期状態に戻す", () => {
  const stats = new PlayoutTimingStats();
  stats.recordArrival(0, 0, 10);
  stats.recordDecodeStart(0, 0);
  stats.recordDecodeOutput(5, 0);
  stats.recordDisplay(0, 0);
  stats.recordDisplay(33.3, FRAME_MICROS);
  stats.recordDisplay(66.7, FRAME_MICROS * 2);
  stats.recordDisplay(300, FRAME_MICROS * 3);
  stats.recordQueueDrop(FRAME_MICROS * 4);
  stats.recordLateDrop(FRAME_MICROS * 5, 330);
  stats.recordPlayoutDelay(40);
  stats.recordObjectReceived({ groupId: 0n, objectId: 0n, priorObjectIdGap: 0n }, 0n, 0, 0);
  stats.recordObjectReceived({ groupId: 0n, objectId: 3n, priorObjectIdGap: 0n }, 0n, null, 10);
  stats.recordSubgroupEnd(0n, 0n, "reset", 0x0, 10);
  stats.recordGroupSwitchHoldExpired();
  stats.reset();
  assert.deepEqual(stats.snapshot(400), EMPTY_PLAYOUT_TIMING);

  // リセットの前に渡したフレームの出力は、リセット後の復号時間に含めない
  stats.recordDecodeOutput(410, FRAME_MICROS);
  assert.isNull(stats.snapshot(420).decodeTimeMs);
});
