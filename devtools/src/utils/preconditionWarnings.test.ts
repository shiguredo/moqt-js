/**
 * 前提から外れた状態の検出の単体テスト
 *
 * 判定の境目 (閾値ちょうど、続いた時間、窓の長さ) を固定する。閾値を動かすときは、この
 * テストが「何が変わったか」を示す。閾値そのものは実装の定数を import して使う
 * (数値を書き写すと、実装を変えたときにテストだけが古い値を守り続ける)。
 */

import { test, assert } from "vite-plus/test";
import type { AvSyncStats } from "moqt-js";
import type { AudioPublishCatchUpStats } from "../../../src/audioPublishCatchUp.ts";
import type { AudioTimestampOffsetStats } from "../../../src/audioTimestampClock.ts";
import {
  PLAYOUT_BASE_UNSHARED_HOLD_MS,
  PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS,
} from "../../../src/playout/timeline.ts";
import { EMPTY_AV_SYNC } from "../signals/subscriber.ts";
import {
  AUDIO_CONTEXT_NARROWBAND_SAMPLE_RATES,
  AUDIO_CONTEXT_NOT_RUNNING_WARN_MS,
  CATCH_UP_STUCK_WARN_MS,
  CATCH_UP_WARN_STARTS,
  CATCH_UP_WARN_WINDOW_MS,
  EMPTY_PUBLISHER_WARNING_STATE,
  SYNC_PINNED_MIN_MS,
  SYNC_PINNED_TOLERANCE_MS,
  TIMESTAMP_SLOPE_MIN_SAMPLES,
  TIMESTAMP_SLOPE_WARN_MS_PER_SECOND,
  UNSHARED_HOLD_WARN_MS,
  detectPublisherWarnings,
  detectSubscriberWarnings,
  formatPreconditionWarning,
  type PublisherWarningState,
  type SubscriberAudioOutputInput,
} from "./preconditionWarnings";

/** 上限に張り付いている状態の最小の補償量 (ミリ秒) */
const PINNED_EXTRA_MS = PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS - SYNC_PINNED_TOLERANCE_MS;

/** 制御中の同期の推定値を作り、対象の内訳だけを上書きする */
function avSyncWith(options: {
  sharingBases?: boolean;
  unsharedReason?: AvSyncStats["delays"]["unsharedReason"];
  audioExtraMs?: number;
  videoExtraMs?: number;
  baseDifferenceMs?: number | null;
  baseDriftMsPerSecond?: number | null;
  baseUnsharedReturnMs?: number | null;
  presentationDelayCapMs?: number;
  audioJitterMs?: number;
  videoJitterMs?: number;
  audioBaseMs?: number;
  videoBaseMs?: number;
  targetLatencyMs?: number;
}): AvSyncStats {
  return {
    ...EMPTY_AV_SYNC,
    targetLatencyMs: options.targetLatencyMs ?? null,
    delays: {
      ...EMPTY_AV_SYNC.delays,
      audio: {
        ...EMPTY_AV_SYNC.delays.audio,
        baseDelayMs: options.audioBaseMs ?? null,
        syncExtraDelayMs: options.audioExtraMs ?? 0,
        jitterDelayMs: options.audioJitterMs ?? null,
      },
      video: {
        ...EMPTY_AV_SYNC.delays.video,
        baseDelayMs: options.videoBaseMs ?? null,
        syncExtraDelayMs: options.videoExtraMs ?? 0,
        jitterDelayMs: options.videoJitterMs ?? null,
      },
      sharingBases: options.sharingBases ?? true,
      unsharedReason: options.unsharedReason ?? "none",
      baseDifferenceMs: options.baseDifferenceMs === undefined ? 250 : options.baseDifferenceMs,
      baseDriftMsPerSecond: options.baseDriftMsPerSecond ?? null,
      baseUnsharedReturnMs: options.baseUnsharedReturnMs ?? null,
      presentationDelayCapMs: options.presentationDelayCapMs ?? 400,
    },
  };
}

/** 配信側の TIMESTAMP の補正の観測を作る */
function offsetWith(options: {
  samples?: number;
  slope60sMsPerSecond?: number | null;
  slope10sMsPerSecond?: number | null;
}): AudioTimestampOffsetStats {
  return {
    currentMs: 100,
    minMs: 90,
    maxMs: 110,
    // null (傾きを出せるだけの観測が無い) と 0 (動いていない) を区別する
    slope10sMsPerSecond:
      options.slope10sMsPerSecond === undefined ? 0 : options.slope10sMsPerSecond,
    slope60sMsPerSecond:
      options.slope60sMsPerSecond === undefined ? 0 : options.slope60sMsPerSecond,
    appliedMs: 95,
    samples: options.samples ?? TIMESTAMP_SLOPE_MIN_SAMPLES,
  };
}

/** 配信側の追いつきの観測を作る */
function catchUpWith(options: {
  catchUpStarts: number;
  policy?: AudioPublishCatchUpStats["policy"];
  droppedFrames?: number;
  droppedMs?: number;
  catchingUp?: boolean;
  pendingMs?: number;
  pendingFrames?: number;
}): AudioPublishCatchUpStats {
  return {
    policy: options.policy ?? "drop",
    droppedFrames: options.droppedFrames ?? options.catchUpStarts * 3,
    droppedMs: options.droppedMs ?? options.catchUpStarts * 60,
    lagMs: 120,
    floorMs: 30,
    maxLagMs: 130,
    pendingMs: options.pendingMs ?? 0,
    readLagMs: 0,
    pendingFrames: options.pendingFrames ?? 0,
    sendQueueMs: 0,
    sendQueueFrames: 0,
    sendLagMs: null,
    maxSendLagMs: null,
    catchingUp: options.catchingUp ?? false,
    catchUpStarts: options.catchUpStarts,
  };
}

// 補償が上限に達していない (差が上限 + 不感帯より小さい) 間は、残るずれが上限の分では
// ないため警告を出さない。張り付きとみなす幅の境目を固定する
test("detectSubscriberWarnings: 補償が上限の手前のうちは警告を出さない", () => {
  const update = detectSubscriberWarnings(
    null,
    avSyncWith({ videoExtraMs: PINNED_EXTRA_MS - 0.1 }),
    0,
  );
  assert.deepEqual(update.warnings, []);
  // 一度も張り付いていないため、状態も数えていない
  assert.isNull(update.state.syncPinnedSinceMs);
});

// 上限の手前まで達したら数え始める。閾値そのものは実装の値を使う
test("detectSubscriberWarnings: 補償が上限に達したら数え始める", () => {
  const update = detectSubscriberWarnings(
    null,
    avSyncWith({ videoExtraMs: PINNED_EXTRA_MS }),
    1_000,
  );
  assert.deepEqual(update.warnings, []);
  assert.equal(update.state.syncPinnedSinceMs, 1_000);
});

// 張り付いたまま `SYNC_PINNED_MIN_MS` 続いたときだけ警告を出す。境目の前後で分ける
test("detectSubscriberWarnings: 既知のバッファ差を補償した分を上限への張り付きと取り違えない", () => {
  const snapshot = avSyncWith({
    baseDifferenceMs: 0,
    audioJitterMs: 160,
    videoJitterMs: 0,
    videoExtraMs: 155,
  });
  const start = detectSubscriberWarnings(null, snapshot, 0);
  const after = detectSubscriberWarnings(start.state, snapshot, SYNC_PINNED_MIN_MS);
  assert.deepEqual(after.warnings, [], "音切れを防ぐ待ち時間だけで時計の警告を出さないこと");
  assert.isNull(after.state.syncPinnedSinceMs);
});

test("detectSubscriberWarnings: 逆向きのバッファ差を補償予算へ足さない", () => {
  const snapshot = avSyncWith({
    baseDifferenceMs: 250,
    audioJitterMs: 50,
    videoJitterMs: 130,
    videoExtraMs: 100,
  });
  const start = detectSubscriberWarnings(null, snapshot, 0);
  const after = detectSubscriberWarnings(start.state, snapshot, SYNC_PINNED_MIN_MS);
  assert.equal(
    after.warnings[0]?.id,
    "syncExtraDelayPinnedAtLimit",
    "相殺した後も残る上限への張り付きを検出すること",
  );
});

test("detectSubscriberWarnings: 表示の上限が未観測なら張り付きと判定しない", () => {
  const snapshot = avSyncWith({ presentationDelayCapMs: 0, videoExtraMs: 30 });
  const start = detectSubscriberWarnings(null, snapshot, 0);
  const after = detectSubscriberWarnings(start.state, snapshot, SYNC_PINNED_MIN_MS);
  assert.deepEqual(after.warnings, []);
});

test("detectSubscriberWarnings: 総遅延の目標で吸収した経路差を補償不足と誤認しない", () => {
  // 目標が 260 ms なら音声の自然な提示は 300 ms、映像は 260 ms。経路差 230 ms の
  // うち残るのは 40 ms だけなので、以前の補償量が残っていても上限不足ではない。
  const snapshot = avSyncWith({
    audioBaseMs: 250,
    videoBaseMs: 20,
    baseDifferenceMs: 230,
    audioJitterMs: 50,
    videoJitterMs: 0,
    targetLatencyMs: 260,
    videoExtraMs: PINNED_EXTRA_MS,
  });
  const first = detectSubscriberWarnings(null, snapshot, 0);
  assert.isEmpty(detectSubscriberWarnings(first.state, snapshot, SYNC_PINNED_MIN_MS).warnings);
});

test("detectSubscriberWarnings: 上限に張り付いたままの時間が境目を超えたら警告を出す", () => {
  const pinned = avSyncWith({ videoExtraMs: PINNED_EXTRA_MS, baseDifferenceMs: 250 });
  const before = detectSubscriberWarnings(null, pinned, 1_000);
  const almost = detectSubscriberWarnings(before.state, pinned, 1_000 + SYNC_PINNED_MIN_MS - 1);
  assert.deepEqual(almost.warnings, []);

  const over = detectSubscriberWarnings(almost.state, pinned, 1_000 + SYNC_PINNED_MIN_MS);
  assert.lengthOf(over.warnings, 1);
  const [warning] = over.warnings;
  assert.equal(warning?.id, "syncExtraDelayPinnedAtLimit");
  // 見直す判断 (定数名) と、判定に使った計器の値が入っていること
  assert.equal(warning?.decision, "PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS");
  assert.include(warning?.values.join(", "), `limitMs=${PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS}`);
  assert.include(warning?.values.join(", "), "baseDifferenceMs=250.0 ms");
  assert.include(warning?.message, "A/V skew");
});

// 一過性 (上限に達してすぐ戻った) では警告を出さない。状態も消して次に数え直す
test("detectSubscriberWarnings: 上限から戻ったら数え直す", () => {
  const pinned = detectSubscriberWarnings(
    null,
    avSyncWith({ videoExtraMs: PINNED_EXTRA_MS }),
    1_000,
  );
  const released = detectSubscriberWarnings(pinned.state, avSyncWith({ videoExtraMs: 10 }), 3_000);
  assert.isNull(released.state.syncPinnedSinceMs);

  const again = detectSubscriberWarnings(
    released.state,
    avSyncWith({ videoExtraMs: PINNED_EXTRA_MS }),
    5_000,
  );
  assert.isNull(again.warnings[0] ?? null);
  assert.equal(again.state.syncPinnedSinceMs, 5_000);
});

// 基準を共有していない間は、足した分を戻すため上限に留まらない。上限に達していても
// 「上限のため A/V のずれが残る」状態ではないため警告を出さない
test("detectSubscriberWarnings: 基準を共有していない間は上限の張り付きとみなさない", () => {
  const update = detectSubscriberWarnings(
    null,
    avSyncWith({
      sharingBases: false,
      unsharedReason: "drift",
      videoExtraMs: PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS,
    }),
    0,
  );
  assert.deepEqual(update.warnings, []);
  assert.isNull(update.state.syncPinnedSinceMs);
});

// 保持 (hold) が `UNSHARED_HOLD_WARN_MS` 続いたときだけ警告を出す
test("detectSubscriberWarnings: 共有の解除の保持が長く続いたら警告を出す", () => {
  const holding = avSyncWith({
    sharingBases: false,
    unsharedReason: "hold",
    baseDifferenceMs: 180,
    presentationDelayCapMs: 400,
  });
  const start = detectSubscriberWarnings(null, holding, 10_000);
  const before = detectSubscriberWarnings(start.state, holding, 10_000 + UNSHARED_HOLD_WARN_MS - 1);
  assert.deepEqual(before.warnings, []);

  const over = detectSubscriberWarnings(before.state, holding, 10_000 + UNSHARED_HOLD_WARN_MS);
  assert.lengthOf(over.warnings, 1);
  const [warning] = over.warnings;
  assert.equal(warning?.id, "unsharedHoldContinues");
  assert.equal(warning?.decision, "PLAYOUT_BASE_UNSHARED_HOLD_MS");
  assert.include(warning?.values.join(", "), `heldMs=${UNSHARED_HOLD_WARN_MS}`);
  // 警告を出す時間は保持そのもの (30 秒) より短い。満了を待つと、見直す前に戻ってしまう
  assert.isBelow(UNSHARED_HOLD_WARN_MS, PLAYOUT_BASE_UNSHARED_HOLD_MS);
});

// 理由が hold から変わったら数え直す。ドリフトの判定が出ている間は、保持ではなく
// 「差が動き続けている」ことが原因であり、見直す判断が変わる
test("detectSubscriberWarnings: 共有できない理由が変わったら数え直す", () => {
  const holding = detectSubscriberWarnings(
    null,
    avSyncWith({ sharingBases: false, unsharedReason: "hold" }),
    0,
  );
  const drifted = detectSubscriberWarnings(
    holding.state,
    avSyncWith({ sharingBases: false, unsharedReason: "drift", baseDriftMsPerSecond: 40 }),
    UNSHARED_HOLD_WARN_MS,
  );
  assert.deepEqual(drifted.warnings, []);
  assert.isNull(drifted.state.unsharedHoldSinceMs);
});

// ============================================================================
// 音声出力 (AudioContext と <audio> 要素) の警告
// ============================================================================

/** 音声出力の診断を作り、対象の値だけを上書きする */
function audioOutputWith(
  options: Partial<SubscriberAudioOutputInput> = {},
): SubscriberAudioOutputInput {
  return {
    // 再生中で 48 kHz の AudioContext が動いている、健全な状態を既定にする
    playbackEnabled: true,
    contextState: "running",
    contextSampleRate: 48_000,
    decodedSampleRate: 48_000,
    sampleRateMismatchFrames: 0,
    baseLatencyMs: null,
    outputLatencyMs: null,
    ...options,
  };
}

// 音声出力の診断を渡さない呼び出し (既存の呼び出し) では、音声出力の警告を出さない。
// 呼び出し側を直し忘れても、警告が出ないだけで同期の警告は今までどおり動く
test("detectSubscriberWarnings: 音声出力の診断を渡さなければ音声出力の警告を出さない", () => {
  const update = detectSubscriberWarnings(null, avSyncWith({}), 5_000);
  assert.deepEqual(update.warnings, []);
  assert.isNull(update.state.audioContextNotRunningSinceMs);
});

// 復号フレームと AudioContext のレートが違えば、不要なリサンプルが入る条件として警告する。
// クリックの観測とは区別し、件数と両方のレートを値に出す。
test("detectSubscriberWarnings: 復号フレームと AudioContext のレートが違えば警告を出す", () => {
  const update = detectSubscriberWarnings(
    null,
    avSyncWith({}),
    0,
    audioOutputWith({
      sampleRateMismatchFrames: 3,
      contextSampleRate: 44_100,
      decodedSampleRate: 48_000,
    }),
  );
  assert.lengthOf(update.warnings, 1);
  const [warning] = update.warnings;
  assert.equal(warning?.id, "audioSampleRateMismatch");
  assert.equal(warning?.decision, "AUDIO_GLITCH_CAUSES_A1");
  const values = warning?.values.join(", ") ?? "";
  assert.include(values, "sampleRateMismatchFrames=3");
  assert.include(values, "contextSampleRate=44100");
  assert.include(values, "decodedSampleRate=48000");
});

// レートが揃っていれば警告を出さない。復号のレートがまだ分からない (null) だけでも
// 一致の回数が 0 なら出さない
test("detectSubscriberWarnings: レートの不一致が 0 の間は警告を出さない", () => {
  const update = detectSubscriberWarnings(null, avSyncWith({}), 0, audioOutputWith({}));
  assert.deepEqual(update.warnings, []);

  const unobserved = detectSubscriberWarnings(
    null,
    avSyncWith({}),
    0,
    audioOutputWith({ contextSampleRate: null, decodedSampleRate: null }),
  );
  assert.deepEqual(unobserved.warnings, []);
});

// AudioContext が running 以外のまま警告の時間続いたら出す。境目の前後で分ける
test("detectSubscriberWarnings: AudioContext が running 以外のまま続いたら警告を出す", () => {
  const suspended = audioOutputWith({ contextState: "suspended" });
  const start = detectSubscriberWarnings(null, avSyncWith({}), 10_000, suspended);
  assert.deepEqual(start.warnings, []);
  assert.equal(start.state.audioContextNotRunningSinceMs, 10_000);

  const before = detectSubscriberWarnings(
    start.state,
    avSyncWith({}),
    10_000 + AUDIO_CONTEXT_NOT_RUNNING_WARN_MS - 1,
    suspended,
  );
  assert.deepEqual(before.warnings, []);

  const over = detectSubscriberWarnings(
    before.state,
    avSyncWith({}),
    10_000 + AUDIO_CONTEXT_NOT_RUNNING_WARN_MS,
    suspended,
  );
  assert.lengthOf(over.warnings, 1);
  const [warning] = over.warnings;
  assert.equal(warning?.id, "audioContextNotRunning");
  assert.equal(warning?.decision, "AUDIO_CONTEXT_STATE");
  const values = warning?.values.join(", ") ?? "";
  assert.include(values, "contextState=suspended");
  assert.include(values, `heldMs=${AUDIO_CONTEXT_NOT_RUNNING_WARN_MS}`);
  assert.include(values, "contextSampleRate=48000");
  // 自動で resume しないこと (音を鳴らす経路の挙動を変えていないこと) を本文に含める
  assert.include(warning?.message, "does not resume");
});

// running に戻ったら数え直す。戻った後にまた suspended になったら、そこから数える
test("detectSubscriberWarnings: AudioContext が running に戻ったら数え直す", () => {
  const suspended = audioOutputWith({ contextState: "suspended" });
  const start = detectSubscriberWarnings(null, avSyncWith({}), 0, suspended);
  const running = detectSubscriberWarnings(
    start.state,
    avSyncWith({}),
    AUDIO_CONTEXT_NOT_RUNNING_WARN_MS,
    audioOutputWith({}),
  );
  assert.deepEqual(running.warnings, []);
  assert.isNull(running.state.audioContextNotRunningSinceMs);

  const again = detectSubscriberWarnings(running.state, avSyncWith({}), 20_000, suspended);
  assert.equal(again.state.audioContextNotRunningSinceMs, 20_000);
});

// AudioContext が無い (null) 間と、再生が無効な間は、running 以外でも警告にしない。
// 再生していない Context の状態を、鳴らない音の原因として出さない
test("detectSubscriberWarnings: AudioContext が無い / 再生が無効な間は状態を警告にしない", () => {
  const noContext = audioOutputWith({ contextState: null, contextSampleRate: null });
  const started = detectSubscriberWarnings(null, avSyncWith({}), 0, noContext);
  const kept = detectSubscriberWarnings(
    started.state,
    avSyncWith({}),
    AUDIO_CONTEXT_NOT_RUNNING_WARN_MS * 2,
    noContext,
  );
  assert.deepEqual(kept.warnings, []);
  assert.isNull(kept.state.audioContextNotRunningSinceMs);

  const disabled = audioOutputWith({ playbackEnabled: false, contextState: "suspended" });
  const off = detectSubscriberWarnings(null, avSyncWith({}), 0, disabled);
  const offKept = detectSubscriberWarnings(
    off.state,
    avSyncWith({}),
    AUDIO_CONTEXT_NOT_RUNNING_WARN_MS * 2,
    disabled,
  );
  assert.deepEqual(offKept.warnings, []);
  assert.isNull(offKept.state.audioContextNotRunningSinceMs);
});

// AudioContext のレートが 8 / 16 kHz なら、Bluetooth HFP の可能性を警告に出す。
// どちらのレートも同じ判定で拾う
test("detectSubscriberWarnings: AudioContext のレートが狭帯域なら警告を出す", () => {
  for (const sampleRate of AUDIO_CONTEXT_NARROWBAND_SAMPLE_RATES) {
    const update = detectSubscriberWarnings(
      null,
      avSyncWith({}),
      0,
      audioOutputWith({ contextSampleRate: sampleRate, decodedSampleRate: 48_000 }),
    );
    assert.lengthOf(update.warnings, 1);
    const [warning] = update.warnings;
    assert.equal(warning?.id, "audioContextNarrowband");
    assert.equal(warning?.decision, "AUDIO_CONTEXT_SAMPLE_RATE");
    const values = warning?.values.join(", ") ?? "";
    assert.include(values, `contextSampleRate=${sampleRate}`);
    assert.include(values, "decodedSampleRate=48000");
    // 何を疑うか (Bluetooth HFP) を本文に含める
    assert.include(warning?.message, "Bluetooth");
  }
});

// 狭帯域でも running でなければ (止まっている間は) 警告にしない。48 kHz は狭帯域ではない
test("detectSubscriberWarnings: running でない、または狭帯域でないレートでは警告にしない", () => {
  const suspended = detectSubscriberWarnings(
    null,
    avSyncWith({}),
    0,
    audioOutputWith({ contextState: "suspended", contextSampleRate: 16_000 }),
  );
  assert.isFalse(suspended.warnings.some((warning) => warning.id === "audioContextNarrowband"));

  const wideband = detectSubscriberWarnings(null, avSyncWith({}), 0, audioOutputWith({}));
  assert.isFalse(wideband.warnings.some((warning) => warning.id === "audioContextNarrowband"));
});

// 傾きが閾値の手前のうちは警告を出さない。負の向き (音声の時計が遅れる) も同じ大きさで見る
test("detectPublisherWarnings: 補正の傾きが閾値の手前のうちは警告を出さない", () => {
  const under = detectPublisherWarnings(
    null,
    {
      timestampOffset: offsetWith({
        slope60sMsPerSecond: TIMESTAMP_SLOPE_WARN_MS_PER_SECOND - 0.1,
      }),
      catchUp: catchUpWith({ catchUpStarts: 0 }),
    },
    0,
  );
  assert.deepEqual(under.warnings, []);

  const exactly = detectPublisherWarnings(
    under.state,
    {
      timestampOffset: offsetWith({ slope60sMsPerSecond: TIMESTAMP_SLOPE_WARN_MS_PER_SECOND }),
      catchUp: catchUpWith({ catchUpStarts: 0 }),
    },
    1_000,
  );
  assert.lengthOf(exactly.warnings, 1);
  assert.equal(exactly.warnings[0]?.id, "timestampOffsetKeepsMoving");

  const negative = detectPublisherWarnings(
    null,
    {
      timestampOffset: offsetWith({ slope60sMsPerSecond: -TIMESTAMP_SLOPE_WARN_MS_PER_SECOND }),
      catchUp: catchUpWith({ catchUpStarts: 0 }),
    },
    2_000,
  );
  assert.lengthOf(negative.warnings, 1);
  assert.include(negative.warnings[0]?.values.join(", "), "slope60sMsPerSecond=-5.0 ms");
});

// 観測が窓を埋めるまで (10 秒分) は判定しない。配信を始めた直後の傾きは安定していない
test("detectPublisherWarnings: 観測が窓を埋めるまでは傾きを判定しない", () => {
  const update = detectPublisherWarnings(
    null,
    {
      timestampOffset: offsetWith({
        slope60sMsPerSecond: TIMESTAMP_SLOPE_WARN_MS_PER_SECOND * 4,
        samples: TIMESTAMP_SLOPE_MIN_SAMPLES - 1,
      }),
      catchUp: catchUpWith({ catchUpStarts: 0 }),
    },
    0,
  );
  assert.deepEqual(update.warnings, []);
});

// 60 秒の傾きが無いときは 10 秒の傾きで見る (60 秒の窓を埋める前でも、動き続けていれば
// 早く気づける)。どちらも無ければ判定しない
test("detectPublisherWarnings: 60 秒の傾きが無いときは 10 秒の傾きで判定する", () => {
  const update = detectPublisherWarnings(
    null,
    {
      timestampOffset: offsetWith({
        slope60sMsPerSecond: null,
        slope10sMsPerSecond: TIMESTAMP_SLOPE_WARN_MS_PER_SECOND + 1,
      }),
      catchUp: catchUpWith({ catchUpStarts: 0 }),
    },
    0,
  );
  assert.lengthOf(update.warnings, 1);
  assert.equal(update.warnings[0]?.id, "timestampOffsetKeepsMoving");

  const none = detectPublisherWarnings(
    null,
    {
      timestampOffset: offsetWith({ slope60sMsPerSecond: null, slope10sMsPerSecond: null }),
      catchUp: catchUpWith({ catchUpStarts: 0 }),
    },
    0,
  );
  assert.deepEqual(none.warnings, []);
});

// 追いつきの開始回数は、窓 (60 秒) の中で増えた分で見る。観測は 1 秒ごと
// (signals/preconditionWatch.ts と同じ間隔) に行い、窓が埋まる前と、増加が閾値の手前の
// うちは警告を出さない
test("detectPublisherWarnings: 追いつきの回数が窓の中で閾値に達したら警告を出す", () => {
  const input = (catchUpStarts: number) => ({
    timestampOffset: offsetWith({}),
    catchUp: catchUpWith({ catchUpStarts }),
  });
  // 1 秒ごとに観測した結果を次へ渡す
  let state: PublisherWarningState | null = null;
  const observe = (nowMs: number, catchUpStarts: number) => {
    const update = detectPublisherWarnings(state, input(catchUpStarts), nowMs);
    state = update.state;
    return update.warnings;
  };

  observe(0, 0);
  for (let nowMs = 1_000; nowMs < CATCH_UP_WARN_WINDOW_MS; nowMs += 1_000) {
    assert.deepEqual(observe(nowMs, 0), []);
  }
  // 窓 (60 秒) がちょうど埋まった時点でも、増加が閾値の手前なら出さない
  assert.deepEqual(observe(CATCH_UP_WARN_WINDOW_MS, CATCH_UP_WARN_STARTS - 1), []);

  const over = observe(CATCH_UP_WARN_WINDOW_MS + 1_000, CATCH_UP_WARN_STARTS);
  assert.lengthOf(over, 1);
  const [warning] = over;
  assert.equal(warning?.id, "catchUpKeepsStarting");
  assert.equal(warning?.decision, "AUDIO_PUBLISH_CATCH_UP_GROWTH_MS");
  assert.include(warning?.values.join(", "), `startsInWindow=${CATCH_UP_WARN_STARTS}`);
  assert.include(warning?.values.join(", "), "policy=drop");
  // 窓の中だけを持ち、観測のたびに古い記録を捨てる
  assert.equal(
    (state as PublisherWarningState | null)?.catchUpSamples.length,
    CATCH_UP_WARN_WINDOW_MS / 1_000 + 1,
  );
});

// 配信をやり直すと累積の回数は 0 に戻る。減ったら記録を捨て、やり直した後の分だけで数える。
// 捨てないと、前の配信の回数と比べて増加が負になり、やり直しが警告として現れない
test("detectPublisherWarnings: 配信をやり直したら追いつきの記録を捨てる", () => {
  const input = (catchUpStarts: number) => ({
    timestampOffset: null,
    catchUp: catchUpWith({ catchUpStarts }),
  });
  const before = detectPublisherWarnings(null, input(10), 0);
  const restarted = detectPublisherWarnings(before.state, input(0), 30_000);
  assert.deepEqual(restarted.warnings, []);
  assert.deepEqual(restarted.state.catchUpSamples, [{ atMs: 30_000, starts: 0 }]);
});

// 窓の外の記録は捨てる。捨てないと、窓の中で増えていないのに前の増加が残り続ける
test("detectPublisherWarnings: 窓の外の記録は捨てる", () => {
  const input = {
    timestampOffset: null,
    catchUp: catchUpWith({ catchUpStarts: 0 }),
  };
  let state: PublisherWarningState | null = EMPTY_PUBLISHER_WARNING_STATE;
  for (let nowMs = 0; nowMs <= CATCH_UP_WARN_WINDOW_MS; nowMs += 1_000) {
    state = detectPublisherWarnings(state, input, nowMs).state;
  }
  // 60 秒 + 1 回分だけ残る (1 秒ごとに観測するため)
  assert.equal(state?.catchUpSamples.length, CATCH_UP_WARN_WINDOW_MS / 1_000 + 1);
});

// 追いつきが解除されないまま続く状態は、開始の回数を見る警告 (catchUpKeepsStarting) には
// 現れない (開始が 1 回だけのため)。続いた時間と、その間に捨てた数が増えているかで見る。
// 追いつきは、キューが 1 パケット以下になればやめ、記録は
// AUDIO_PUBLISH_CATCH_UP_PENDING_TIMEOUT_MS (5 秒) で捨てられるため、それだけ続くのは
// 状態が抜けられていないということである
test("detectPublisherWarnings: 追いつきが解除されないまま続いたら警告を出す", () => {
  const input = (droppedFrames: number) => ({
    timestampOffset: null,
    catchUp: catchUpWith({ catchUpStarts: 1, catchingUp: true, droppedFrames }),
  });
  const started = detectPublisherWarnings(null, input(1_500), 0);
  assert.deepEqual(started.warnings, []);
  assert.equal(started.state.catchUpSinceMs, 0);
  assert.equal(started.state.catchUpDroppedAtStart, 1_500);

  // 閾値の手前では出さない
  const before = detectPublisherWarnings(started.state, input(1_700), CATCH_UP_STUCK_WARN_MS - 1);
  assert.deepEqual(before.warnings, []);

  // 閾値に達したら、その間に捨てた数と一緒に出す
  const at = detectPublisherWarnings(before.state, input(1_805), CATCH_UP_STUCK_WARN_MS);
  assert.lengthOf(at.warnings, 1);
  const [warning] = at.warnings;
  assert.equal(warning?.id, "catchUpDoesNotEnd");
  assert.equal(warning?.decision, "AUDIO_PUBLISH_CATCH_UP_PENDING_TIMEOUT_MS");
  const values = warning?.values.join(", ") ?? "";
  assert.include(values, `heldMs=${CATCH_UP_STUCK_WARN_MS}`);
  assert.include(values, "catchingUp=true");
  assert.include(values, "catchUpStarts=1");
  assert.include(values, "droppedSinceStart=305");
  assert.include(values, "droppedFrames=1805");
});

// 実測 (moqt-devtools、2026-10-14) の値で警告が出ることを確かめる。16 秒の配信で
// 1805 フレーム (14440 ms) を捨て、catchingUp は true、catchUpStarts は 1、
// pendingMs は 32 ms に対して pendingFrames は 0 だった
test("detectPublisherWarnings: 実測した、追いつきが解除されない状態で警告を出す", () => {
  const input = {
    timestampOffset: null,
    catchUp: catchUpWith({
      catchUpStarts: 1,
      catchingUp: true,
      droppedFrames: 1_805,
      droppedMs: 14_440,
      pendingMs: 32,
      pendingFrames: 0,
    }),
  };
  const started = detectPublisherWarnings(null, input, 0).state;
  const update = detectPublisherWarnings(
    started,
    { ...input, catchUp: { ...input.catchUp, droppedFrames: 1_850 } },
    CATCH_UP_STUCK_WARN_MS,
  );
  const [warning] = update.warnings;
  assert.equal(warning?.id, "catchUpDoesNotEnd");
  const values = warning?.values.join(", ") ?? "";
  assert.include(values, "droppedMs=14440.0 ms");
  assert.include(values, "pendingMs=32.0 ms");
  assert.include(values, "pendingFrames=0");
});

// フレームが届かなくなると読み出しが止まり、追いつきの状態だけが残る。捨てた数が増えて
// いないため、追いつきの解除ができない状態 (この警告の対象) ではない
test("detectPublisherWarnings: 追いつきが続いても、捨てた数が増えていなければ警告にしない", () => {
  const input = {
    timestampOffset: null,
    catchUp: catchUpWith({ catchUpStarts: 1, catchingUp: true, droppedFrames: 100 }),
  };
  let state = detectPublisherWarnings(null, input, 0).state;
  state = detectPublisherWarnings(state, input, CATCH_UP_STUCK_WARN_MS * 2).state;
  const update = detectPublisherWarnings(state, input, CATCH_UP_STUCK_WARN_MS * 3);
  assert.deepEqual(update.warnings, []);
});

// 追いつきが終わったら数えるのをやめる。次に始まったら、そこから数え直す (前の追いつきの
// 時間を持ち越すと、始まった直後に警告が出る)
test("detectPublisherWarnings: 追いつきが終わったら、続いた時間を数え直す", () => {
  const input = (catchingUp: boolean, droppedFrames: number) => ({
    timestampOffset: null,
    catchUp: catchUpWith({ catchUpStarts: 1, catchingUp, droppedFrames }),
  });
  const started = detectPublisherWarnings(null, input(true, 100), 0);
  assert.equal(started.state.catchUpSinceMs, 0);

  const ended = detectPublisherWarnings(started.state, input(false, 200), 1_000);
  assert.deepEqual(ended.warnings, []);
  assert.isNull(ended.state.catchUpSinceMs);
  assert.isNull(ended.state.catchUpDroppedAtStart);

  const again = detectPublisherWarnings(ended.state, input(true, 300), 2_000);
  assert.deepEqual(again.warnings, []);
  assert.equal(again.state.catchUpSinceMs, 2_000);
  assert.equal(again.state.catchUpDroppedAtStart, 300);
});

// 配信をやり直すと累積の値は 0 に戻る。前の配信の時刻と回数を持ち越すと、始まった直後に
// 警告が出てしまうため、減っていたら数え直す
test("detectPublisherWarnings: 配信をやり直したら、追いつきの続いた時間を数え直す", () => {
  const input = (droppedFrames: number) => ({
    timestampOffset: null,
    catchUp: catchUpWith({ catchUpStarts: 1, catchingUp: true, droppedFrames }),
  });
  // 前の配信で追いつきが固定されたまま終わる
  const previous = detectPublisherWarnings(null, input(1_805), 0).state;
  const stopped = detectPublisherWarnings(previous, input(1_805), 10_000).state;
  assert.equal(stopped.catchUpSinceMs, 0);

  // やり直した配信で追いつきが始まる (累積は 0 から)
  const restarted = detectPublisherWarnings(stopped, input(120), 30_000);
  assert.deepEqual(restarted.warnings, []);
  assert.equal(restarted.state.catchUpSinceMs, 30_000);
  assert.equal(restarted.state.catchUpDroppedAtStart, 120);
});

// 画面 1 行は識別子で始まり、判定に使った値を括弧の中に並べる。どの計器を見ればよいかを
// 行だけで分かるようにする
test("formatPreconditionWarning: 識別子と本文と値を 1 行にする", () => {
  const line = formatPreconditionWarning({
    id: "catchUpKeepsStarting",
    decision: "AUDIO_PUBLISH_CATCH_UP_GROWTH_MS",
    message: "Audio catch-up started 3 times.",
    values: ["catchUpStarts=7", "startsInWindow=3"],
  });
  assert.equal(
    line,
    "catchUpKeepsStarting: Audio catch-up started 3 times. (catchUpStarts=7, startsInWindow=3)",
  );
});
