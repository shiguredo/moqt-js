/** 到着の分布と実出力の先行量から、余分な待ちを保持せずに A/V の予算を決める。 */
import { assert, test } from "vite-plus/test";
import { PlayoutTimeline, type PlayoutStream } from "./timeline";

const TIME_ORIGIN_MS = 1_790_000_000_000;

function timelineOf(): PlayoutTimeline {
  return new PlayoutTimeline({ timeOriginMs: TIME_ORIGIN_MS, maxQueuedFrames: 24 });
}

/**
 * 実クラスへ時刻を渡す。復号済みの入力はトラック内の媒体順を守り、
 * 停滞からの復帰だけは複数のフレームがまとめて届く条件を作る。
 */
function drive(
  timeline: PlayoutTimeline,
  extraDelay: (stream: PlayoutStream, mediaMs: number, index: number) => number,
): void {
  const events: { stream: PlayoutStream; mediaMs: number; arrivalMs: number }[] = [];
  for (const stream of ["audio", "video"] as const) {
    const frequency = stream === "audio" ? 50 : 30;
    let previousArrivalMs = -Infinity;
    for (let index = 0; index < frequency * 10; index++) {
      const mediaMs = 1000 + (index * 1000) / frequency;
      const arrivalMs = Math.max(
        previousArrivalMs + 0.1,
        mediaMs + 20 + extraDelay(stream, mediaMs, index),
      );
      previousArrivalMs = arrivalMs;
      events.push({ stream, mediaMs, arrivalMs });
    }
  }
  events.sort((left, right) => left.arrivalMs - right.arrivalMs);
  for (const event of events) {
    const wallClockMs = TIME_ORIGIN_MS + event.arrivalMs;
    timeline.observe(
      event.stream,
      wallClockMs,
      Math.round((TIME_ORIGIN_MS + event.mediaMs) * 1000),
    );
    if (event.stream === "audio") timeline.observeAudioOutputLead(43, wallClockMs);
  }
}

test("正常到着では音声 50 ms と映像の同期だけを確保する", () => {
  const timeline = timelineOf();
  drive(timeline, () => 0);
  assert.closeTo(timeline.playoutDelayMs ?? 0, 50, 0.01);
  assert.closeTo(timeline.videoDelayMs ?? 0, 50, 0.01);
  assert.closeTo(timeline.audioDelayStats().outputLeadMs ?? -1, 43, 0.01);
});

test("出力の先行量と到着の揺らぎを足し、出力の都合で予約できない位置を目標にしない", () => {
  const timeline = timelineOf();
  drive(timeline, (stream, _mediaMs, index) => (stream === "audio" && index % 5 === 1 ? 30 : 0));
  const delay = timeline.audioDelayStats();
  assert.closeTo(delay.jitterMs ?? -1, 30, 0.01, "媒体時刻からの到着の幅を測ること");
  assert.closeTo(delay.targetMs, 73, 0.01, "出力 43 ms と揺らぎ 30 ms の両方を予約に確保すること");
  const { audio, video } = timeline.delayBreakdown;
  assert.isAtMost(
    Math.abs((audio.presentationDelayMs ?? 0) - (video.presentationDelayMs ?? 0)),
    5.01,
    "音声の予算を映像にも反映すること",
  );
});

test("揺らぎがほぼ無い経路では、出力の先行量が下限を超えていても刻み 1 つ分の待ちを足さない", () => {
  // 低遅延の設定 (下限 10 ms) では、出力の先行量 43 ms がそのまま予算の土台になる
  const timeline = new PlayoutTimeline({
    timeOriginMs: TIME_ORIGIN_MS,
    maxQueuedFrames: 24,
    audioMinDelayMs: 10,
  });
  // 到着のタイマーの揺れに相当する、幅 1.2 ms の小さな揺らぎだけを与える
  drive(timeline, (stream, _mediaMs, index) => (stream === "audio" ? (index % 7) * 0.2 : 0));
  const delay = timeline.audioDelayStats();
  assert.isAtLeast(delay.targetMs, 43, "出力の先行量より手前を目標にしないこと");
  // 揺らぎの推定を 10 ms 刻みへ切り上げると 53 ms になり、静かな経路の待ちが約 9 ms 増える。
  // 実ブラウザの直接出力では、到着から可聴までの p95 が 45.5 ms から 54.2 ms へ増えた
  assert.isAtMost(delay.targetMs, 45.01, "測った揺らぎの幅 (1 ms 単位) までしか足さないこと");
});

test("毎秒 1 回の遅着が続く経路では、遅着と出力の先行量の和を 100 ms で切らない", () => {
  const timeline = timelineOf();
  // 音声の 50 フレームに 1 つ (2 %) が 65 ms 遅れ、後続はその直後にまとめて届く。実会議で
  // 補間と時間圧縮を繰り返していた到着の形である
  drive(timeline, (stream, _mediaMs, index) => (stream === "audio" && index % 50 === 25 ? 65 : 0));
  const delay = timeline.audioDelayStats();
  assert.equal(delay.peakJitterMs, 70, "繰り返す遅着を 10 ms 刻みで覆うこと");
  // 予約の締切は可聴時刻より出力の先行量 (43 ms) だけ手前にある。合計を 100 ms で切ると
  // 遅着を吸収できる深さは 57 ms しか残らず、65 ms の遅着は毎回締切を過ぎて補間になる
  assert.closeTo(delay.targetMs, 113, 0.01, "出力 43 ms を足し、100 ms を超えても確保すること");
});

test("一度の 180 ms の到着停滞を、回復後の恒常的な待ちへ移さない", () => {
  const timeline = timelineOf();
  drive(timeline, (_stream, mediaMs) => (mediaMs >= 3000 && mediaMs < 3180 ? 3180 - mediaMs : 0));
  assert.isAtMost(timeline.audioDelayStats().targetMs, 50.01, "停滞前後の正常な到着へ戻ること");
  assert.isAtMost(
    timeline.videoDelayMs ?? Infinity,
    50.01,
    "解消済みの停滞を同期の待ちへ残さないこと",
  );
});

test("映像が 3 秒間遅れた後も、10 秒の基準窓や同期の保持で音声を遅らせ続けない", () => {
  const timeline = timelineOf();
  drive(timeline, (stream, mediaMs) =>
    stream === "video" && mediaMs >= 3000 && mediaMs < 6000 ? 120 : 0,
  );
  const { audio, video } = timeline.delayBreakdown;
  assert.isAtMost(audio.syncExtraDelayMs, 0.01, "元に戻った映像のために音声を待たせないこと");
  assert.isAtMost(
    video.presentationDelayMs ?? Infinity,
    70.01,
    "最小経路 20 ms と通常の予算へ戻ること",
  );
});

test("映像が止まったら音声の補償だけを期限から戻す", () => {
  const timeline = timelineOf();
  const observeAudio = (atMs: number): void => {
    timeline.observe("audio", TIME_ORIGIN_MS + atMs, (TIME_ORIGIN_MS + atMs) * 1000);
  };
  // 基準が音声 0 ms、映像 130 ms の定常状態を作り、5 秒を最後に映像を止める。
  for (let atMs = 0; atMs <= 5000; atMs += 20) {
    observeAudio(atMs);
    timeline.observe("video", TIME_ORIGIN_MS + atMs, (TIME_ORIGIN_MS + atMs - 130) * 1000);
  }
  assert.equal(timeline.delayBreakdown.audio.syncExtraDelayMs, 80);

  observeAudio(5499);
  // 次の tick に提示する映像の実績は、復号の観測時計を未来へ進めたり期限を延ばしたりしない。
  timeline.recordPresentation(
    "video",
    (TIME_ORIGIN_MS + 4870) * 1000,
    BigInt(TIME_ORIGIN_MS + 5515) * 1000n,
  );
  assert.isTrue(timeline.sharingBases, "500 ms に達する前は同期を保つこと");
  observeAudio(5500);
  assert.isFalse(timeline.sharingBases, "500 ms に達したら新たな同期補償を止めること");
  assert.equal(timeline.delayBreakdown.audio.syncExtraDelayMs, 80, "急に予約を詰めないこと");

  // 次の制御までの 500 ms だけ、毎秒 20 ms の減衰予算を使う。
  observeAudio(6000);
  assert.equal(timeline.delayBreakdown.audio.syncExtraDelayMs, 70);
  for (let atMs = 6020; atMs <= 60_000; atMs += 20) observeAudio(atMs);
  assert.isFalse(timeline.sharingBases);
  assert.equal(timeline.delayBreakdown.audio.syncExtraDelayMs, 0);
  assert.equal(timeline.delayBreakdown.audio.presentationDelayMs, 50);
});

test("音声が止まっても映像に明示した待ちは保持し、復帰したばかりの音声では増やさない", () => {
  const timeline = timelineOf();
  timeline.setTargetLatencyMs(90);
  const observeVideo = (atMs: number): void => {
    timeline.observe("video", TIME_ORIGIN_MS + atMs, (TIME_ORIGIN_MS + atMs) * 1000);
  };
  const observeAudio = (atMs: number, mediaMs: number): void => {
    timeline.observe("audio", TIME_ORIGIN_MS + atMs, (TIME_ORIGIN_MS + mediaMs) * 1000);
  };
  for (let atMs = 0; atMs <= 1000; atMs += 20) {
    observeAudio(atMs, atMs - 80);
    observeVideo(atMs);
  }
  // 音声の基準は 80 ms であるため、総遅延 90 ms を満たす待ちは 10 ms であり、揺らぎの
  // 下限 50 ms が勝って音声の総遅延は 130 ms になる。映像の総遅延 90 ms を音声へ揃える
  // ため、映像へ 40 ms を足している
  assert.equal(timeline.delayBreakdown.video.syncExtraDelayMs, 40);
  // 期限後の 1 秒分だけ減らす。利用者が指定した総遅延 90 ms は同期用の余分な待ちではない。
  for (let atMs = 1020; atMs <= 2500; atMs += 20) observeVideo(atMs);
  assert.closeTo(timeline.delayBreakdown.video.syncExtraDelayMs, 20, 1e-9);
  assert.isFalse(timeline.sharingBases);
  for (let atMs = 2520; atMs <= 5500; atMs += 20) observeVideo(atMs);
  observeVideo(5510);
  assert.equal(timeline.videoDelayMs, 90);
  assert.equal(timeline.targetLatencyMs, 90);
  assert.equal(timeline.targetLatencyLimitedMs, 0);

  // 古い描画実績が届いても、音声トラックが継続して復号されている証拠にはならない。
  timeline.recordPresentation(
    "audio",
    (TIME_ORIGIN_MS + 920) * 1000,
    BigInt(TIME_ORIGIN_MS + 1200) * 1000n,
  );
  assert.isFalse(timeline.sharingBases);
  // まとまった復号出力の到着だけでは共有を再開せず、通常の周期を再観測する。
  observeAudio(5520, 5420);
  observeAudio(5520, 5440);
  assert.isFalse(timeline.sharingBases);
  assert.equal(timeline.videoDelayMs, 90);
  observeAudio(5540, 5460);
  assert.isTrue(timeline.sharingBases, "復帰後の通常の到着で基準を共有すること");
  // 復帰した音声の基準は 80 ms であり、総遅延 90 ms を満たす待ちは 10 ms になる。揺らぎの
  // 下限 50 ms が勝って音声の総遅延は 130 ms になり、映像をそれへ揃えるため 40 ms を足す
  assert.equal(timeline.delayBreakdown.video.syncExtraDelayMs, 40);
});

test("映像の周期が長い場合は数周期を許し、長い無着の許容には上限を置く", () => {
  for (const { periodMs, lifetimeMs } of [
    { periodMs: 1000, lifetimeMs: 3000 },
    { periodMs: 2000, lifetimeMs: 5000 },
  ]) {
    const timeline = timelineOf();
    const lastVideoMs = periodMs * 4;
    const observeAudio = (atMs: number): void => {
      timeline.observe("audio", TIME_ORIGIN_MS + atMs, (TIME_ORIGIN_MS + atMs) * 1000);
    };
    for (let atMs = 0; atMs <= lastVideoMs; atMs += 20) {
      observeAudio(atMs);
      // 低 fps の定常状態で映像を 1 枚だけ欠落させても共有を切らない。
      if (atMs % periodMs === 0 && atMs !== periodMs * 3)
        timeline.observe("video", TIME_ORIGIN_MS + atMs, (TIME_ORIGIN_MS + atMs) * 1000);
      if (atMs >= periodMs) assert.isTrue(timeline.sharingBases);
    }
    for (let atMs = lastVideoMs + 20; atMs < lastVideoMs + lifetimeMs; atMs += 20) {
      observeAudio(atMs);
    }
    observeAudio(lastVideoMs + lifetimeMs - 1);
    assert.isTrue(timeline.sharingBases);
    observeAudio(lastVideoMs + lifetimeMs);
    assert.isFalse(timeline.sharingBases);
  }
});

test("音声の到着基準へ合わせていた映像も、音声の鮮度が切れたら待ちを増やさない", () => {
  const timeline = new PlayoutTimeline({
    timeOriginMs: 0,
    maxQueuedFrames: 24,
    maxPresentationDelayMs: 150,
  });
  // 大きい基準差で音声を到着基準にし、映像には初期の到着予算 50 ms から許容幅を引いた待ちが入る。
  for (let atMs = 0; atMs <= 1000; atMs += 20) {
    timeline.observe("audio", atMs, (atMs - 200) * 1000);
    timeline.observe("video", atMs, atMs * 1000);
  }
  assert.equal(timeline.delayBreakdown.unsharedReason, "difference");
  assert.equal(timeline.delayBreakdown.video.syncExtraDelayMs, 45);
  timeline.observe("video", 1500, 1_500_000);
  assert.equal(timeline.delayBreakdown.unsharedReason, "unobserved");

  // 古い予約の観測と現在の時計を混ぜても、停止した音声を同期相手として復活させない。
  timeline.observeAudioArrivalDelay(130, 1800);
  assert.equal(timeline.delayBreakdown.video.syncExtraDelayMs, 39);
  timeline.observeAudioArrivalDelay(130, 1600);
  assert.equal(timeline.delayBreakdown.video.syncExtraDelayMs, 39, "制御時計を戻さないこと");
  timeline.observe("video", 1900, 1_900_000);
  assert.equal(timeline.delayBreakdown.video.syncExtraDelayMs, 37);
});

test("失効済みの映像を古い観測や描画通知で同期に戻さない", () => {
  const timeline = timelineOf();
  for (let atMs = 0; atMs <= 1000; atMs += 20) {
    timeline.observe("audio", TIME_ORIGIN_MS + atMs, (TIME_ORIGIN_MS + atMs) * 1000);
    timeline.observe("video", TIME_ORIGIN_MS + atMs, (TIME_ORIGIN_MS + atMs) * 1000);
  }
  for (let atMs = 1020; atMs <= 1600; atMs += 20) {
    timeline.observe("audio", TIME_ORIGIN_MS + atMs, (TIME_ORIGIN_MS + atMs) * 1000);
  }
  const observeVideo = (atMs: number, mediaMs: number): void => {
    timeline.observe("video", TIME_ORIGIN_MS + atMs, (TIME_ORIGIN_MS + mediaMs) * 1000);
  };
  // 失効済みのトラックに古い壁時計で未観測の時刻を渡しても、戻ってきたとは扱わない。
  observeVideo(1499, 1499);
  assert.isFalse(timeline.sharingBases);
  observeVideo(1600, 1600);
  timeline.recordPresentation(
    "video",
    (TIME_ORIGIN_MS + 1600) * 1000,
    BigInt(TIME_ORIGIN_MS + 1630) * 1000n,
  );
  assert.isFalse(timeline.sharingBases);
  observeVideo(1620, 1620);
  assert.isTrue(timeline.sharingBases);
});

test("媒体時刻が同じか戻った出力では、同期相手の期限を延長しない", () => {
  const timeline = timelineOf();
  const observe = (stream: PlayoutStream, atMs: number, mediaMs: number): void => {
    timeline.observe(stream, TIME_ORIGIN_MS + atMs, (TIME_ORIGIN_MS + mediaMs) * 1000);
  };
  for (let atMs = 0; atMs <= 1000; atMs += 20) {
    observe("audio", atMs, atMs);
    observe("video", atMs, atMs);
  }

  // 音声の Object が届いても、媒体時刻が進まなければ共有の根拠は最後の 1000 ms の観測である。
  for (let atMs = 1020; atMs < 1500; atMs += 20) {
    observe("audio", atMs, atMs % 40 === 0 ? 1000 : 999);
    observe("video", atMs, atMs);
  }
  assert.isTrue(timeline.sharingBases);
  observe("audio", 1500, 1000);
  observe("video", 1500, 1500);
  assert.isFalse(timeline.sharingBases);
  assert.equal(timeline.delayBreakdown.unsharedReason, "unobserved");
  const epoch = timeline.audioPresentationEpoch;
  // 時刻の推定窓 (10 秒) を超えても、進行しないデータで正常な基準を置き換えない。
  for (let atMs = 1520; atMs <= 14_000; atMs += 20) {
    observe("audio", atMs, atMs % 40 === 0 ? 1000 : 999);
    observe("video", atMs, atMs);
  }
  assert.equal(
    timeline.audioPresentationEpoch,
    epoch,
    "同じ位置に留まっても時計の段差としないこと",
  );
  assert.equal(timeline.delayBreakdown.unsharedReason, "unobserved");
  observe("audio", 14_020, 14_020);
  observe("video", 14_020, 14_020);
  assert.equal(timeline.audioPresentationEpoch, epoch, "復帰を時計補正と取り違えないこと");
  assert.isFalse(timeline.sharingBases, "1 回の進行で復帰を確定しないこと");
  observe("audio", 14_040, 14_040);
  assert.isTrue(timeline.sharingBases);
});

for (const stream of ["audio", "video", "arrival"] as const) {
  test(`出力時計の観測が止まっても ${stream} の到着で先行量の 1 秒窓を更新する`, () => {
    const timeline = timelineOf();
    timeline.observe("audio", TIME_ORIGIN_MS, TIME_ORIGIN_MS * 1000);
    timeline.observeAudioOutputLead(80, TIME_ORIGIN_MS);
    const advance = (elapsedMs: number): void => {
      if (stream === "arrival") {
        timeline.observeAudioArrivalDelay(null, TIME_ORIGIN_MS + elapsedMs);
      } else {
        timeline.observe(stream, TIME_ORIGIN_MS + elapsedMs, (TIME_ORIGIN_MS + elapsedMs) * 1000);
      }
    };
    // 出力時計を代用して新しい先行量が得られない間も、フレームは通常の周期で届く。
    for (let elapsedMs = 40; elapsedMs <= 1000; elapsedMs += 40) {
      advance(elapsedMs);
    }
    assert.equal(timeline.audioDelayStats().outputLeadMs, 80, "窓の端の観測は保持すること");
    advance(1040);
    assert.isNull(
      timeline.audioDelayStats().outputLeadMs,
      "新しい観測が無くても古い値を失効させること",
    );
    assert.equal(
      timeline.audioDelayStats().targetMs,
      50,
      "古い出力先行量のための待ちを残さないこと",
    );
    timeline.observeAudioOutputLead(30, TIME_ORIGIN_MS + 1040);
    assert.equal(timeline.audioDelayStats().outputLeadMs, 30, "復帰後の窓へ古い値を混ぜないこと");
  });
}

test("音声の再開では旧 Context の出力先行量を捨てる", () => {
  const timeline = timelineOf();
  drive(timeline, () => 0);
  timeline.resetStream("audio");
  assert.isNull(
    timeline.audioDelayStats().outputLeadMs,
    "新しい出力時計が来るまでは未観測であること",
  );
  assert.equal(timeline.audioDelayStats().targetMs, 50);
});

test("起動直後の不規則な遅着の最中に追いつきを完了して待ちを学習しない", () => {
  const timeline = timelineOf();
  // Chrome の起動時に観測した、短い正常到着、停止、古い出力、まとめた復帰を相対化する。
  // 最小経路は 20 ms のままなので、最小値だけを比較すると停止の最中に完了してしまう。
  const arrivals: [mediaMs: number, arrivalMs: number][] = [
    [0, 20],
    [20, 40],
    [40, 60],
    [60, 80],
    [80, 100],
    [100, 340],
    [120, 342],
    [140, 390],
    [300, 392],
    [320, 394],
    [340, 396],
    [360, 398],
    [380, 400],
  ];
  for (let mediaMs = 400; mediaMs <= 700; mediaMs += 20) arrivals.push([mediaMs, mediaMs + 20]);
  for (const [mediaMs, arrivalMs] of arrivals) {
    const wallClockMs = TIME_ORIGIN_MS + arrivalMs;
    timeline.observe("audio", wallClockMs, (TIME_ORIGIN_MS + mediaMs) * 1000);
    timeline.observeAudioOutputLead(43, wallClockMs);
  }
  assert.closeTo(
    timeline.audioDelayStats().targetMs,
    50,
    0.01,
    "解消した起動時の停滞を予算に残さないこと",
  );
});

test("起動中に経路が遅くなっても、媒体の周期で届く状態は通常の揺らぎとして学習する", () => {
  const timeline = timelineOf();
  // 大きな遅れだけを見て初期学習を止め続けると、定常化した新しい経路も学べなくなる。
  for (let mediaMs = 0; mediaMs <= 1000; mediaMs += 20) {
    const arrivalMs = mediaMs + (mediaMs < 100 ? 20 : 240);
    timeline.observe("audio", TIME_ORIGIN_MS + arrivalMs, (TIME_ORIGIN_MS + mediaMs) * 1000);
    timeline.observeAudioOutputLead(43, TIME_ORIGIN_MS + arrivalMs);
  }
  assert.closeTo(timeline.audioDelayStats().jitterMs ?? 0, 220, 0.01, "持続する遅れを学習すること");
  assert.equal(timeline.audioDelayStats().targetMs, 100);
});
