import { expect, test, type Page } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatTrackNamespace } from "../../../src/fullTrackName";
import type { SubscriberStats } from "../../../devtools/src/testApi";
import {
  formatDelayStallSampleLine,
  readDelayStallSample,
  summarizeDelayStall,
  type DelayStallSample,
} from "../../../devtools/src/utils/delayStallReport";
import {
  describeLiveAudio,
  judgeLiveAudio,
  type LiveAudioSample,
} from "../../../devtools/src/utils/liveAudio";
import {
  expectPublisherObjectsStarted,
  RELAY_TEST_TIMEOUT_MS,
  createTestNamespace,
  requireRelayUri,
} from "./support";
import { DEVTOOLS_URL } from "../urls";

// moqt-devtools の publisher と subscriber を実リレーへつなぎ、配信した音声が購読側で
// 「崩れずに鳴る」ことを値で確かめる。
//
// きっかけは手元のマイクでの実測 (2026-10-14) である。音声は届いて再生されていたが、
// 受信した音声がほぼ無音 (peak -85 dBFS / rms -97 dBFS) であり、聴感ではノイズと
// 途切れが出ていた。マイクのレベルに依存せずに判定するため、Chromium の偽マイク
// (--use-file-for-fake-audio-capture) に 16 kHz モノラルのサイン波を読ませる。手元の
// マイクの形式 (16 kHz モノラル) と、そこへ 48 kHz ステレオを要求する設定の組み合わせを
// 再現したうえで、届いた音の「レベル」と「波形の尖り具合 (peak - rms)」を見る。
//
// サイン波の peak - rms は 3.0 dB である (peak = 振幅、rms = 振幅 / √2)。ノイズが乗る、
// サンプルレートを取り違える、補間 (concealment) が入る、間引いて詰める (time-stretch) と、
// この差は広がるか、レベルが落ちる。聴感の「ノイズ」を値で捕まえるための判定である。
//
// もう 1 つ、配信の途中から購読する (relay の cache から配られる) 場合の復旧を確かめる。
// 手元の実測では、購読のやり直しの後に A/V の基準が共有されないまま残り (unsharedReason:
// hold)、受信側の追いつきが 3.2 秒を飛ばしていた。

/** 偽マイクに読ませる WAV (16 kHz モノラル)。手元のマイクと同じ形式にする */
const FAKE_MIC_WAV = join(tmpdir(), `moqt-js-fake-mic-16k-mono-${process.pid.toString()}.wav`);

/** 偽マイクのサイン波の振幅 (0..1)。-6 dBFS になる */
const TONE_AMPLITUDE = 0.5;

/** 偽マイクのサイン波の周波数 (Hz) */
const TONE_FREQUENCY_HZ = 440;

/** サイン波の peak - rms (dB) */
const TONE_CREST_DB = 20 * Math.log10(Math.SQRT2);

/** 16 bit PCM のモノラル WAV を組み立てる (ヘッダーとサンプル) */
function buildToneWav(options: {
  sampleRate: number;
  seconds: number;
  frequencyHz: number;
  amplitude: number;
}): Buffer {
  const frames = Math.floor(options.sampleRate * options.seconds);
  const dataBytes = frames * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // モノラル
  buffer.writeUInt32LE(options.sampleRate, 24);
  buffer.writeUInt32LE(options.sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataBytes, 40);
  for (let index = 0; index < frames; index++) {
    const value =
      options.amplitude *
      Math.sin((2 * Math.PI * options.frequencyHz * index) / options.sampleRate);
    buffer.writeInt16LE(Math.round(Math.max(-1, Math.min(1, value)) * 32767), 44 + index * 2);
  }
  return buffer;
}

writeFileSync(
  FAKE_MIC_WAV,
  buildToneWav({
    sampleRate: 16_000,
    seconds: 4,
    frequencyHz: TONE_FREQUENCY_HZ,
    amplitude: TONE_AMPLITUDE,
  }),
);

test.use({
  launchOptions: {
    channel: "chromium",
    args: [
      "--use-fake-device-for-media-stream",
      `--use-file-for-fake-audio-capture=${FAKE_MIC_WAV}`,
    ],
  },
  permissions: ["microphone", "camera"],
});

/**
 * 配信する音声のサンプルレート (Hz)
 *
 * 手元のマイクは 16 kHz モノラルで取れる (要求は 48 kHz ステレオ)。その形式でも回せるように
 * 環境変数で切り替える。既定は要求と同じ 48 kHz
 */
const AUDIO_SAMPLE_RATE = process.env.MOQT_TEST_AUDIO_SAMPLE_RATE ?? "48000";

/** 配信する音声のチャンネル数。手元のマイクの形式 (1) でも回せるように環境変数で切り替える */
const AUDIO_CHANNELS = process.env.MOQT_TEST_AUDIO_CHANNELS ?? "2";

/** テスト全体の上限 */
const TEST_TIMEOUT_MS = RELAY_TEST_TIMEOUT_MS * 3;

/** 音声の Object が届いて鳴り始めるまでに待つ上限 (ミリ秒) */
const AUDIO_ARRIVAL_TIMEOUT_MS = 30_000;

/** 音が鳴ってから判定するまでの待ち (ミリ秒)。メーターの窓が埋まるのを待つ */
const MEASURE_MS = 3_000;

/** 推移を観測する間隔 (ミリ秒) */
const SAMPLE_INTERVAL_MS = 1_000;

/**
 * 購読のやり直しの後、A/V の基準の共有が戻るのを待つサンプル数 (1 秒間隔)
 *
 * `PLAYOUT_BASE_UNSHARED_HOLD_MS` (30 秒) より短くする。保持が解除されないままなら、
 * この待ちで分かる
 */
const SHARE_RECOVERY_SAMPLES = 25;

/** 長時間の配信を観測する長さ (ミリ秒) */
/** メインスレッドの停止を「環境によるもの」とみなす長さ (ミリ秒)。音を鳴らす予約は
 * メインスレッドで行うため、これ以上止まると予約が遅れ、基準の取り直しが起き得る */
const MAIN_THREAD_STALL_TOLERANCE_MS = 100;

/** 受信の遅れの最大がこれ以上なら、経路が跳ねた回とみなす (ミリ秒)。音声の目標遅延の上限は
 * 100 ms であり、それを超えて跳ねた回は追いつきが音を飛ばして戻す (決定 10) */
const RECEIVE_DELAY_DISTURBED_MS = 200;

const SOAK_MS = 60_000;

/** 購読をやめてやり直す回数 */
const RESTART_CYCLES = 6;

/** やり直した後、live の音声へ戻るのを待つ上限 (ミリ秒) */
const RESTART_RECOVERY_TIMEOUT_MS = 20_000;

/**
 * live 判定の窓
 *
 * 1 個の遅着 Object で判定が変わらないよう、複数のサンプルの中央値を使う。
 * 5 点を 100 ms 間隔で取ると、cache の再生が続く場合は窓が埋まる。
 */
const LIVE_AUDIO_SAMPLE_COUNT = 5;
const LIVE_AUDIO_SAMPLE_INTERVAL_MS = 100;

/** 受け取った音が「鳴っている」とみなす下限 (dBFS)。無音 (実測 -85 dBFS) と分ける */
const AUDIBLE_PEAK_DBFS = -30;

/**
 * 受け取った音がサイン波のままと言える peak - rms の範囲 (dB)
 *
 * サイン波は 3.0 dB である。窓 (50 ms) と経路の揺らぎを見込んで ±2 dB を許す。ノイズが
 * 乗ったり補間が入ると 8 dB 以上へ広がる
 */
const TONE_CREST_TOLERANCE_DB = 2;

/** devtools の publisher の統計 (必要な部分) */
interface DevtoolsPublisherStats {
  status: string;
  statusMessage: string;
  objectsSent: number;
  framesEncoded: number;
  warnings: readonly unknown[];
  audio: {
    objectsSent: number;
    chunksEncoded: number;
    lastSentLevel: number | null;
    meterPeakDbfs: number | null;
    meterRmsDbfs: number | null;
    catchUp: {
      catchingUp: boolean;
      catchUpStarts: number;
      droppedMs: number;
      sendLagMs: number | null;
      maxSendLagMs: number | null;
      sendQueueMs: number;
      sendQueueFrames: number;
      pendingMs: number;
    };
  };
  catalog: {
    tracks: { name: string; codec?: string; samplerate?: number; channelConfig?: string }[];
  } | null;
}

/**
 * devtools の subscriber の統計
 *
 * 遅延と停止のレポート (devtools/src/utils/delayStallReport.ts) が読む値を含むため、
 * devtools が公開している型をそのまま使う (ページからは同じ形が返る)。
 */
type DevtoolsSubscriberStats = SubscriberStats;

/** 音声の再生で鳴らさなかった 1 件の記録 */
type RecentAudioMiss = DevtoolsSubscriberStats["audio"]["playoutTiming"]["recentMisses"][number];

/** 負荷中の受信遅れと欠落の観測 1 点 */
interface LoadObservation {
  readonly atMs: number;
  readonly receiveDelayMs: number | null;
  readonly maxReceiveDelayMs: number | null;
  readonly recentMisses: readonly RecentAudioMiss[];
}

/** 統計を読む */
async function readPublisher(page: Page): Promise<DevtoolsPublisherStats> {
  return page.evaluate(() => {
    const api = (window as unknown as { moqtDevTools: { getPublisher(): DevtoolsPublisherStats } })
      .moqtDevTools;
    return api.getPublisher();
  });
}

/** 統計を読む */
async function readSubscriber(page: Page): Promise<DevtoolsSubscriberStats> {
  return page.evaluate(() => {
    const api = (
      window as unknown as { moqtDevTools: { getSubscribers(): DevtoolsSubscriberStats[] } }
    ).moqtDevTools;
    const subscriber = api.getSubscribers()[0];
    if (subscriber === undefined) {
      throw new Error("購読者がまだ作られていない");
    }
    return subscriber;
  });
}

/** 受け取った音の peak - rms (dB)。値が無ければ null */
function crestDb(peakDbfs: number | null, rmsDbfs: number | null): number | null {
  if (peakDbfs === null || rmsDbfs === null) {
    return null;
  }
  return peakDbfs - rmsDbfs;
}

/** null を "-"、数値を整数のミリ秒表記にする (失敗メッセージとログ用) */
function formatNullableMs(value: number | null): string {
  return value === null ? "-" : value.toFixed(0);
}

/** 映像の表示の計器を 1 行にする (記録用。判定には使わない) */
function summarizeVideoPlayout(stats: DevtoolsSubscriberStats): string {
  const timing = stats.playoutTiming;
  const display = timing.displayIntervalMs;
  const causes = Object.entries(timing.stallCauses)
    .filter(([, value]) => value.count > 0)
    .map(([cause, value]) => `${cause}=${value.count}(${value.ms.toFixed(0)}ms)`)
    .join("/");
  return [
    `displayIntervalMs=${display === null ? "-" : `${display.p50?.toFixed(1)}/${display.p95?.toFixed(1)}/${display.max?.toFixed(1)}`}`,
    `displayStalls=${timing.displayStalls}`,
    `displayStallMs=${timing.displayStallMs.toFixed(0)}`,
    `stallCauses=${causes === "" ? "-" : causes}`,
    `recentStalls=${timing.recentStalls.length}`,
  ].join(", ");
}

/** 判定に使う値の 1 行 (失敗メッセージとログに残す) */
function summarizeSubscriber(stats: DevtoolsSubscriberStats): string {
  const { audio, avSync } = stats;
  const missed = Object.entries(audio.playoutTiming.missedByReason)
    .filter(([, value]) => value.count > 0)
    .map(([reason, value]) => `${reason}=${value.count}`)
    .join("/");
  const crest = crestDb(audio.peakDbfs, audio.rmsDbfs);
  return [
    `status=${stats.status}`,
    `objects=${audio.objectsReceived}`,
    `datagramObjects=${audio.datagramObjectsReceived}`,
    `decoded=${audio.chunksDecoded}`,
    `peakDbfs=${audio.peakDbfs === null ? "-" : audio.peakDbfs.toFixed(1)}`,
    `rmsDbfs=${audio.rmsDbfs === null ? "-" : audio.rmsDbfs.toFixed(1)}`,
    `crestDb=${crest === null ? "-" : crest.toFixed(1)}`,
    `playedMs=${audio.playoutTiming.playedMs.toFixed(0)}`,
    `missedFrames=${audio.playoutTiming.missedFrames}${missed === "" ? "" : `(${missed})`}`,
    `rebases=${audio.playoutRebases}`,
    `compressedMs=${audio.playoutCompressedMs}`,
    `concealedMs=${audio.playoutConcealedMs}`,
    `concealments=${audio.playoutConcealments}`,
    `gapCount=${audio.playoutTiming.gapCount}`,
    `gapMs=${audio.playoutTiming.gapMs.toFixed(0)}`,
    `boundaryStepCount=${audio.playoutTiming.boundaryStepCount}`,
    `lateStartCount=${audio.playoutTiming.lateStartCount}`,
    `catchUpStarts=${audio.playoutCatchUp.catchUpStarts}`,
    `catchUpPending=${audio.playoutCatchUp.catchingUp}`,
    `skippedMs=${audio.playoutCatchUp.skippedMs.toFixed(0)}`,
    `catchUpLagMs=${formatNullableMs(audio.playoutCatchUp.lagMs)}`,
    `receiveDelayMs=${formatNullableMs(audio.receiveDelayMs)}`,
    `maxReceiveDelayMs=${formatNullableMs(audio.maxReceiveDelayMs)}`,
    `startDelayMs=${audio.playoutTiming.startDelayMs?.p50 === null ? "-" : (audio.playoutTiming.startDelayMs?.p50 ?? "-")}`,
    `videoFrames=${stats.framesDecoded}`,
    `trackCatchUpPending=${stats.catchUpPending}`,
    `sharingBases=${avSync.delays.sharingBases}`,
    `unsharedReason=${avSync.delays.unsharedReason}`,
    `warnings=${stats.warnings.length}`,
  ].join(", ");
}

/**
 * 基準の共有の判定に使う値を 1 行にする (失敗メッセージとログに残す)
 *
 * 解除されて戻らないとき、差そのものが閾値を超えているのか (環境)、解除の判断が
 * 進んでいないのか (実装) を切り分けるために出す。差は音声 - 映像である
 */
function summarizeBaseSharing(stats: DevtoolsSubscriberStats): string {
  const { delays } = stats.avSync;
  const ms = (value: number | null): string => (value === null ? "-" : value.toFixed(0));
  return [
    `sharingBases=${delays.sharingBases}`,
    `unsharedReason=${delays.unsharedReason}`,
    `baseDifferenceMs=${ms(delays.baseDifferenceMs)}`,
    `baseDifferenceRecentMs=${ms(delays.baseDifferenceRecentMs)}`,
    `baseDifferenceSettledMs=${ms(delays.baseDifferenceSettledMs)}`,
    `baseDifferenceDeviationMs=${ms(delays.baseDifferenceDeviationMs)}`,
    `baseDriftMsPerSecond=${delays.baseDriftMsPerSecond === null ? "-" : delays.baseDriftMsPerSecond.toFixed(1)}`,
    `baseDriftLimitMs=${delays.baseDriftLimitMs.toFixed(0)}`,
    `baseUnsharedReturnMs=${ms(delays.baseUnsharedReturnMs)}`,
    `presentationDelayCapMs=${delays.presentationDelayCapMs.toFixed(0)}`,
  ].join(", ");
}

/**
 * 鳴っている音が live かどうか (キャッシュや復号の溜まりを鳴らしていないか) を判定する
 *
 * 音を一定のトーンにすると、遅れて鳴っていても値だけでは分からない。復号済み音声の
 * 古さ (`lagMs`) と鳴り始めの遅れを窓内の中央値で見る。受信の遅れは 1 個の遅着
 * Object で跳ねるため判定に使わず、失敗メッセージの診断値として残す。
 */
function liveSampleOf(stats: DevtoolsSubscriberStats): LiveAudioSample {
  return {
    playbackEnabled: stats.audio.playbackEnabled,
    lagMs: stats.audio.playoutCatchUp.lagMs,
    startDelayMs: stats.audio.playoutTiming.startDelayMs?.p50 ?? null,
    receiveDelayMs: stats.audio.receiveDelayMs,
  };
}

/** 窓を取って live と判定できることを確かめる */
async function expectLive(page: Page, label: string): Promise<void> {
  const samples: LiveAudioSample[] = [];
  let latest = await readSubscriber(page);
  for (let index = 0; index < LIVE_AUDIO_SAMPLE_COUNT; index++) {
    if (index > 0) {
      await page.waitForTimeout(LIVE_AUDIO_SAMPLE_INTERVAL_MS);
      latest = await readSubscriber(page);
    }
    samples.push(liveSampleOf(latest));
  }
  const judgement = judgeLiveAudio(samples);
  expect(
    judgement.live,
    `${label}: live と判定できない (${describeLiveAudio(judgement)}) (${summarizeSubscriber(latest)})`,
  ).toBe(true);
}

/** 鳴っている音の質のサンプル 1 点 */
interface AudioQualitySample {
  /** サンプルの時刻 (ミリ秒、テストの時計) */
  readonly atMs: number;
  /** peak (dBFS) */
  readonly peakDbfs: number | null;
  /** peak - rms (dB) */
  readonly crestDb: number | null;
  readonly skippedMs: number;
  readonly rebases: number;
  readonly missedFrames: number;
  readonly catchUpStarts: number;
  readonly receiveDelayMs: number | null;
  readonly playedMs: number;
  readonly warnings: DevtoolsSubscriberStats["warnings"];
  readonly startup: DevtoolsSubscriberStats["playoutTiming"]["startup"];
}

/**
 * 鳴っている音を一定時間サンプリングする
 *
 * 音が途切れる (フレームが抜ける) と、50 ms のメーターの窓に無音が入り、peak - rms が
 * 広がる。サイン波なら 3 dB のままである。窓ごとの値を並べて、途切れが一過性か続くのかを
 * 見分ける
 */
async function monitorAudio(
  page: Page,
  durationMs: number,
  intervalMs = 200,
): Promise<AudioQualitySample[]> {
  const samples: AudioQualitySample[] = [];
  const endMs = Date.now() + durationMs;
  while (Date.now() < endMs) {
    const stats = await readSubscriber(page);
    samples.push({
      atMs: Date.now(),
      peakDbfs: stats.audio.peakDbfs,
      crestDb: crestDb(stats.audio.peakDbfs, stats.audio.rmsDbfs),
      skippedMs: stats.audio.playoutCatchUp.skippedMs,
      rebases: stats.audio.playoutRebases,
      missedFrames: stats.audio.playoutTiming.missedFrames,
      catchUpStarts: stats.audio.playoutCatchUp.catchUpStarts,
      receiveDelayMs: stats.audio.receiveDelayMs,
      playedMs: stats.audio.playoutTiming.playedMs,
      warnings: stats.warnings,
      startup: stats.playoutTiming.startup,
    });
    await page.waitForTimeout(intervalMs);
  }
  return samples;
}

/** サンプルの要約 (失敗メッセージとログに残す) */
function summarizeQuality(samples: readonly AudioQualitySample[], label: string): string {
  const peaks = samples.map((sample) => sample.peakDbfs ?? -100);
  const crests = samples.map((sample) => sample.crestDb ?? 0).sort((a, b) => a - b);
  const silent = peaks.filter((peak) => peak < AUDIBLE_PEAK_DBFS).length;
  const distorted = crests.filter(
    (crest) => Math.abs(crest - TONE_CREST_DB) > TONE_CREST_TOLERANCE_DB,
  ).length;
  const last = samples[samples.length - 1];
  const first = samples[0];
  const median = crests.length === 0 ? null : (crests[Math.floor(crests.length / 2)] ?? null);
  return [
    `${label}: サンプル数=${samples.length}`,
    `無音のサンプル=${silent}`,
    `波形が崩れたサンプル=${distorted}`,
    `crest の中央値=${median === null ? "-" : median.toFixed(1)} dB`,
    `peak の最小=${Math.min(...peaks).toFixed(1)} dBFS`,
    `receiveDelayMs=${formatNullableMs(last?.receiveDelayMs ?? null)}`,
    `skippedMs の増加=${first === undefined || last === undefined ? "-" : (last.skippedMs - first.skippedMs).toFixed(0)}`,
    `rebases の増加=${first === undefined || last === undefined ? "-" : String(last.rebases - first.rebases)}`,
    `missedFrames の増加=${first === undefined || last === undefined ? "-" : String(last.missedFrames - first.missedFrames)}`,
    `catchUpStarts の増加=${first === undefined || last === undefined ? "-" : String(last.catchUpStarts - first.catchUpStarts)}`,
    `playedMs=${first === undefined || last === undefined ? "-" : (last.playedMs - first.playedMs).toFixed(0)}`,
  ].join(", ");
}

/** 配信と購読を始める (both モードのページ) */

async function startBoth(page: Page, moqtUri: string, namespace: string): Promise<void> {
  const params = new URLSearchParams({
    url: moqtUri,
    // devtools の namespace 欄は draft-ietf-moq-transport-23 §8.8 の表現 (フィールドを "-" で
    // 並べる) を読む。配列をそのまま渡すと "," が混ざって弾かれる
    namespace,
    mode: "both",
    // headless Chromium で符号化できるコーデックにする (既定は vp9)
    codec: "vp8",
    resolution: "640x360",
    bitrate: "1000000",
    // 偽マイクをマイク経路で取る (devtools の既定と同じ経路)。手元の設定と同じく、
    // 16 kHz モノラルの入力へ 48 kHz ステレオを要求する
    audioSource: "microphone",
    audioSampleRate: AUDIO_SAMPLE_RATE,
    audioChannels: AUDIO_CHANNELS,
  });
  // 目標遅延 (ms)。指定すると再生の遅れの上限として使われる (遅延の比較に使う)
  const targetLatencyMs = process.env.MOQT_TEST_TARGET_LATENCY;
  if (targetLatencyMs !== undefined) {
    params.set("targetLatency", targetLatencyMs);
  }
  // 音声の配送 (subgroup / datagram)。揺らぎと遅延の比較に使う
  const audioDelivery = process.env.MOQT_TEST_AUDIO_DELIVERY;
  if (audioDelivery !== undefined) {
    params.set("audioDelivery", audioDelivery);
  }
  await page.goto(`${DEVTOOLS_URL}?${params.toString()}`);
  await expect(page.getByTestId("moqt-uri")).toHaveValue(moqtUri);

  await page.getByTestId("publisher-publish-button").click();
  await expectPublisherObjectsStarted(
    async () => readPublisher(page),
    "配信側が Object を送り始めるのを待つ",
    30_000,
  );

  await page.getByTestId("subscriber-subscribe-button").click();
  await ensureAudioPlaybackEnabled(page);
}

/** A/V の基準の共有が戻るのを待つ上限 (ミリ秒)。解除の条件が続けば 2 秒で解除される */
const BASE_SHARING_TIMEOUT_MS = 15_000;

// 音声の観測開始後、定期キーフレーム (既定 10 秒) を丸ごと待つ退行を許さない。
// FILL の実装の期限を延ばしても、低遅延起動の要求は変えない。
const VIDEO_START_TIMEOUT_MS = 6_000;
const SHARING_POLL_MS = 500;
const SHARING_STABLE_MS = 1_000;

/**
 * 音声の観測開始から初回表示に許す時間を、基準の共有を待つ時間と分ける。
 * 波形の観測中に期限を過ぎてから描けても、実際に描いた時刻で判定するので成功にしない。
 */
async function expectVideoAndSharing(
  page: Page,
  audioAtMs: number,
  baseline: DevtoolsSubscriberStats,
  samples: readonly AudioQualitySample[],
): Promise<void> {
  const initial = await readSubscriber(page);
  const { startup } = initial.playoutTiming;
  const videoDeadlineMs = audioAtMs + VIDEO_START_TIMEOUT_MS;
  const progress =
    `音声の観測開始=${audioAtMs}, 映像の開始期限=${videoDeadlineMs}, ` +
    `映像の各段階=${JSON.stringify(startup)}, ${summarizeSubscriber(initial)}`;
  console.log(`映像の開始: ${progress}`);
  expect(startup.firstObjectAtMs, `映像が未着 (${progress})`).not.toBeNull();
  expect(startup.firstOutputAtMs, `映像の復号出力が無い (${progress})`).not.toBeNull();
  expect(startup.caughtUpAtMs, `映像がライブに追いつかない (${progress})`).not.toBeNull();
  const displayedAtMs = startup.firstDisplayAtMs;
  if (displayedAtMs === null) throw new Error(`映像が描画されない (${progress})`);
  expect(displayedAtMs, `映像の開始が遅い (${progress})`).toBeLessThanOrEqual(videoDeadlineMs);

  // 音声と映像が揃ってからの期限に、波形を調べていた時間も含める。過去の一瞬の共有や、
  // 停止後に残った統計を読んだだけではなく、共有中に音声と映像の両方が進むことを確かめる。
  const bothAtMs = Math.max(audioAtMs, displayedAtMs);
  const deadlineMs = bothAtMs + BASE_SHARING_TIMEOUT_MS;
  // 一度共有した後に解除された場合、波形を測り終えるまでに復帰しても見逃さない。
  const observed = [
    baseline.playoutTiming.startup,
    ...samples.map((sample) => sample.startup),
    startup,
  ];
  const firstShared = observed.find(
    (sample) => sample.firstDisplayAtMs !== null && sample.sharingSinceMs !== null,
  );
  expect(
    samples.flatMap((sample) => sample.warnings),
    "波形の観測中に警告が出ている",
  ).toEqual([]);
  let sharedSince = firstShared?.sharingSinceMs ?? null;
  let latest = initial;
  expect(initial.warnings, "波形の観測後に警告が出ている").toEqual([]);
  while ((await page.evaluate(() => performance.now())) < deadlineMs) {
    const previous = latest;
    await page.waitForTimeout(SHARING_POLL_MS);
    latest = await readSubscriber(page);
    expect(latest.warnings, "共有の観測中に警告が出ている").toEqual([]);
    const { sharingSinceMs, sampledAtMs } = latest.playoutTiming.startup;
    sharedSince ??= sharingSinceMs;
    expect(sharingSinceMs, `初回表示後に共有が途切れた (${summarizeBaseSharing(latest)})`).toBe(
      sharedSince,
    );

    // 古い統計の再読を数えない。期限をまたぐ最後の観測では期限までの共有時間だけを数える。
    const previousAtMs = previous.playoutTiming.startup.sampledAtMs;
    const stable =
      sampledAtMs !== null &&
      previousAtMs !== null &&
      sampledAtMs > previousAtMs &&
      sharingSinceMs !== null &&
      sharingSinceMs <= previousAtMs &&
      Math.min(sampledAtMs, deadlineMs) - Math.max(bothAtMs, sharingSinceMs) >= SHARING_STABLE_MS;
    const playing =
      latest.framesDecoded > previous.framesDecoded &&
      latest.audio.playoutTiming.playedMs > previous.audio.playoutTiming.playedMs;
    if (
      stable &&
      playing &&
      latest.status === "connected" &&
      !latest.catchUpPending &&
      latest.avSync.delays.sharingBases
    ) {
      console.log(
        `映像開始後の共有を確認: ${JSON.stringify(latest.playoutTiming.startup)}, ${summarizeBaseSharing(latest)}`,
      );
      return;
    }
  }
  throw new Error(
    `映像開始後に A/V の基準の継続した共有と再生を確認できない (期限=${deadlineMs}, ` +
      `${JSON.stringify(latest.playoutTiming.startup)}, ${summarizeSubscriber(latest)}, ${summarizeBaseSharing(latest)})`,
  );
}

/**
 * A/V の基準の共有が戻るのを待つ
 *
 * 実装は、いったん共有をやめると `PLAYOUT_BASE_UNSHARED_HOLD_MS` (30 秒) は戻さないが、
 * 解除の原因が去って差が水準へ戻れば `PLAYOUT_BASE_UNSHARED_RELEASE_MS` で解除する。
 * 遅い経路では購読の直後の cache の再生で解除されるため、3 秒の観測では戻っていない。
 * 解除が済むまで待ってから確かめる
 */
async function waitForBaseSharing(page: Page, label: string): Promise<DevtoolsSubscriberStats> {
  const startedAtMs = Date.now();
  let latest = await readSubscriber(page);
  while (!latest.avSync.delays.sharingBases && Date.now() - startedAtMs < BASE_SHARING_TIMEOUT_MS) {
    await page.waitForTimeout(SAMPLE_INTERVAL_MS);
    latest = await readSubscriber(page);
  }
  console.log(`${label}の共有を待った結果: ${summarizeBaseSharing(latest)}`);
  return latest;
}

// 停止しても前の統計は残り、次の購読の確立時に 0 に戻る。停止直前に届いた Object を
// 再購読後の受信と取り違えないよう、接続済みの購読の中だけで判定する。
function hasDecodedAudio(stats: DevtoolsSubscriberStats): boolean {
  return (
    stats.status === "connected" &&
    stats.audio.playbackEnabled &&
    stats.audio.objectsReceived > 0 &&
    stats.audio.chunksDecoded > 10
  );
}

/** 音声が届いて鳴るまで待つ */
async function waitForAudio(page: Page): Promise<void> {
  await expect
    .poll(async () => hasDecodedAudio(await readSubscriber(page)), {
      message: "購読側が音声を復号して鳴らし始めるのを待つ",
      timeout: AUDIO_ARRIVAL_TIMEOUT_MS,
    })
    .toBe(true);
}

/**
 * 受信した音声の再生を有効にする
 *
 * 再生のボタンは押されているかどうかを `aria-pressed` で表す。既に有効なら押さない
 * (押すと停止になる)
 */
async function ensureAudioPlaybackEnabled(page: Page): Promise<void> {
  const toggle = page.getByTestId("subscriber-audio-playback-toggle");
  if ((await toggle.getAttribute("aria-pressed")) !== "true") {
    await toggle.click();
  }
}

test("配信した音声が、レベルと波形を保ったまま購読側で鳴る", async ({ page }) => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const moqtUri = requireRelayUri();
  if (moqtUri === null) {
    return;
  }

  const namespace = formatTrackNamespace(createTestNamespace());
  await startBoth(page, moqtUri, namespace);
  await waitForAudio(page);
  const audioAtMs = await page.evaluate(() => performance.now());
  await page.waitForTimeout(MEASURE_MS);

  const publisher = await readPublisher(page);
  const subscriber = await readSubscriber(page);
  console.log(`配信側の観測: ${JSON.stringify(publisher.catalog?.tracks ?? null)}`);
  console.log(
    `配信側の音声: peakDbfs=${publisher.audio.meterPeakDbfs}, rmsDbfs=${publisher.audio.meterRmsDbfs}, ` +
      `lastSentLevel=${publisher.audio.lastSentLevel}`,
  );
  console.log(`購読側の観測: ${summarizeSubscriber(subscriber)}`);

  // 送る側の入力は 16 kHz モノラルで取れている (要求は 48 kHz ステレオ)。実際の形式は
  // catalog に出る
  const audioTrack = publisher.catalog?.tracks.find((track) => track.name === "audio");
  expect(audioTrack, "catalog に音声トラックが無い").toBeDefined();
  const publisherCrest = crestDb(publisher.audio.meterPeakDbfs, publisher.audio.meterRmsDbfs);
  console.log(`配信側の波形の尖り (peak - rms): ${publisherCrest?.toFixed(1) ?? "-"} dB`);

  // 届いた音が鳴っている (無音ではない)
  expect(
    subscriber.audio.peakDbfs ?? -100,
    `受信した音声が無音に近い (${summarizeSubscriber(subscriber)})`,
  ).toBeGreaterThan(AUDIBLE_PEAK_DBFS);

  // 届いた音がサイン波のまま (ノイズや補間で崩れていない)。レベルと波形の尖りは「直近に
  // 復号した 1 フレーム (20 ms)」の値であり、1 回読むだけでは跳ねや復号器の作り直しの直後の
  // フレームを引いて崩れて見える (実測: 受信の遅れが 115 ms まで跳ね、受信側の追いつきが
  // 1 回働いた回で peak −25.0 / rms −30.6 のフレームを引いた)。6 秒の観測の分布で見る
  const baselineQuality = await monitorAudio(page, 6_000);
  console.log(`定常の音の質: ${summarizeQuality(baselineQuality, "定常")}`);
  const crests = baselineQuality
    .map((sample) => sample.crestDb)
    .filter((crest): crest is number => crest !== null)
    .sort((left, right) => left - right);
  const medianCrestDb =
    crests.length === 0 ? null : (crests[Math.floor(crests.length / 2)] ?? null);
  expect(
    medianCrestDb,
    `受信した音声の peak - rms が読めない (${summarizeQuality(baselineQuality, "定常")})`,
  ).not.toBeNull();
  expect(
    Math.abs((medianCrestDb ?? 0) - TONE_CREST_DB),
    `受信した音声の波形が崩れている (peak - rms の中央値が ${medianCrestDb?.toFixed(1)} dB。` +
      `サイン波は ${TONE_CREST_DB.toFixed(1)} dB。${summarizeQuality(baselineQuality, "定常")})`,
  ).toBeLessThan(TONE_CREST_TOLERANCE_DB);
  // 崩れたフレームが混ざることはある (経路の跳ねと復号器の作り直し)。実装の不具合なら
  // 定常的に崩れるため、8 割は許容の内側にあることを要求する
  const withinTolerance = crests.filter(
    (crest) => Math.abs(crest - TONE_CREST_DB) <= TONE_CREST_TOLERANCE_DB,
  ).length;
  expect(
    withinTolerance / crests.length,
    `崩れたフレームが多い (許容の内側が ${withinTolerance} / ${crests.length}。` +
      `${summarizeQuality(baselineQuality, "定常")})`,
  ).toBeGreaterThanOrEqual(0.8);

  // レベルの目安: 入力 (-6 dBFS) と受信の peak が大きく離れていない
  expect(
    (subscriber.audio.peakDbfs ?? -100) - (publisher.audio.meterPeakDbfs ?? 0),
    `入力と受信のレベルが離れている (${summarizeSubscriber(subscriber)})`,
  ).toBeGreaterThan(-12);

  // 鳴っている (playedMs が観測の時間に近い)
  expect(
    subscriber.audio.playoutTiming.playedMs,
    `鳴った長さが足りない (${summarizeSubscriber(subscriber)})`,
  ).toBeGreaterThan(1_000);
  // 鳴らなかった音が無い (購読直後の 1 フレームは復号の出力が目標より前に来ることがある)
  expect(
    subscriber.audio.playoutTiming.missedFrames,
    `鳴らなかった音が多い (${summarizeSubscriber(subscriber)})`,
  ).toBeLessThanOrEqual(2);
  expect(
    subscriber.audio.playoutTiming.missedByReason.backlog?.count ?? 0,
    `並べすぎで鳴らなかった音がある (${summarizeSubscriber(subscriber)})`,
  ).toBe(0);
  // 音を飛ばしていない
  expect(
    subscriber.audio.playoutCatchUp.skippedMs,
    `受信側の追いつきが音を飛ばしている (${summarizeSubscriber(subscriber)})`,
  ).toBeLessThan(500);
  // 前提から外れた状態が無い
  expect(subscriber.warnings.length, `警告が出ている (${summarizeSubscriber(subscriber)})`).toBe(0);
  await expectVideoAndSharing(page, audioAtMs, subscriber, baselineQuality);
  // 鳴っているのは live の音 (キャッシュや溜まった分ではない)
  await expectLive(page, "定常");

  // 時間方向に見る。途切れ (フレームが抜けて窓に無音が入る) が続かないこと
  expect(
    baselineQuality.filter((sample) => (sample.peakDbfs ?? -100) < AUDIBLE_PEAK_DBFS).length,
    `定常で音が途切れている: ${summarizeQuality(baselineQuality, "定常")}`,
  ).toBe(0);
});

test("配信の途中から購読しても、cache から配られた分を飛ばして live へ復帰する", async ({
  browser,
}) => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const moqtUri = requireRelayUri();
  if (moqtUri === null) {
    return;
  }
  const namespace = formatTrackNamespace(createTestNamespace());

  // 先に配信だけを始め、cache に音声と映像が溜まった状態を作る
  const publisherPage = await browser.newPage();
  try {
    const params = new URLSearchParams({
      url: moqtUri,
      namespace,
      mode: "publisher",
      codec: "vp8",
      resolution: "640x360",
      bitrate: "1000000",
      audioSource: "microphone",
      audioSampleRate: AUDIO_SAMPLE_RATE,
      audioChannels: AUDIO_CHANNELS,
    });
    await publisherPage.goto(`${DEVTOOLS_URL}?${params.toString()}`);
    await publisherPage.getByTestId("publisher-publish-button").click();
    await expect
      .poll(
        async () => {
          const stats = await readPublisher(publisherPage);
          return stats.objectsSent;
        },
        {
          message: "配信側が Object を送り始めるのを待つ",
          timeout: 30_000,
        },
      )
      .toBeGreaterThan(0);
    // cache に溜まる分だけ待つ (cache から配られた音を飛ばして live へ戻ることを見る)
    await publisherPage.waitForTimeout(6_000);

    // 後から購読だけを始める。relay は SUBSCRIBE の応答に latest の位置を返し、それ以降と
    // cache の分が届く
    const subscriberPage = await browser.newPage();
    try {
      const subscriberParams = new URLSearchParams({
        url: moqtUri,
        namespace,
        mode: "subscriber",
        codec: "vp8",
        audioSampleRate: AUDIO_SAMPLE_RATE,
        audioChannels: AUDIO_CHANNELS,
      });
      await subscriberPage.goto(`${DEVTOOLS_URL}?${subscriberParams.toString()}`);
      // 途中参加では publisher に新しい Group を要求する (NEW_GROUP_REQUEST=0)。
      // relay は cache の Object を OBJECT_DELIVERY_TIMEOUT (既定 5 秒) で打ち切るため、
      // 6 秒待ってから購読すると映像の Subgroup は replay されない。音声は datagram で
      // 届き続けるため、この指定が無いと映像だけが 0 フレームのままになる
      // (draft-ietf-moq-transport-23 §3.6 の DYNAMIC_GROUPS の節も、途中参加では
      // Next Group と NEW_GROUP_REQUEST=0 を組み合わせる購読を挙げている)
      await subscriberPage.getByTestId("subscriber-new-group-request").check();
      await subscriberPage.getByTestId("subscriber-subscribe-button").click();
      await ensureAudioPlaybackEnabled(subscriberPage);

      // 後から購読しても音声が届いて鳴る
      await expect
        .poll(
          async () => {
            const stats = await readSubscriber(subscriberPage);
            return stats.audio.objectsReceived > 0 && stats.audio.chunksDecoded > 0;
          },
          {
            message: "後から購読した側へ音声の Object が届くのを待つ",
            timeout: AUDIO_ARRIVAL_TIMEOUT_MS,
          },
        )
        .toBe(true);
      await subscriberPage.waitForTimeout(MEASURE_MS);

      const subscriber = await readSubscriber(subscriberPage);
      console.log(`後から購読した側の観測: ${summarizeSubscriber(subscriber)}`);

      // 映像も届いて、追いつきが終わっている (cache から配られた分を飛ばして live へ)
      expect(subscriber.framesDecoded, "後から購読した側へ映像が届いていない").toBeGreaterThan(0);
      expect(
        subscriber.catchUpPending,
        `後から購読した側の追いつきが終わっていない (${summarizeSubscriber(subscriber)})`,
      ).toBe(false);

      // 音声が鳴っている (無音ではない)
      expect(
        subscriber.audio.peakDbfs ?? -100,
        `後から購読した側の音声が無音に近い (${summarizeSubscriber(subscriber)})`,
      ).toBeGreaterThan(AUDIBLE_PEAK_DBFS);
      // 波形が崩れていない
      const subscriberCrest = crestDb(subscriber.audio.peakDbfs, subscriber.audio.rmsDbfs);
      expect(
        Math.abs((subscriberCrest ?? 0) - TONE_CREST_DB),
        `後から購読した側の音声の波形が崩れている (peak - rms が ${subscriberCrest?.toFixed(1)} dB。` +
          `${summarizeSubscriber(subscriber)})`,
      ).toBeLessThan(TONE_CREST_TOLERANCE_DB);
      // cache から配られた分を飛ばした後、追いつきが終わっている
      expect(
        subscriber.audio.playoutCatchUp.catchingUp,
        `後から購読した側の追いつきが続いている (${summarizeSubscriber(subscriber)})`,
      ).toBe(false);
      // A/V の基準が共有されている。解除の原因が去れば解除されるため、待ってから確かめる
      const shared = await waitForBaseSharing(subscriberPage, "後から購読した側");
      expect(
        shared.avSync.delays.sharingBases,
        `後から購読した側で A/V の基準が共有されていない (${summarizeSubscriber(shared)} / ${summarizeBaseSharing(shared)})`,
      ).toBe(true);
      // 前提から外れた状態が無い
      expect(
        shared.warnings.length,
        `後から購読した側で警告が出ている (${summarizeSubscriber(shared)})`,
      ).toBe(0);
      // 後から購読しても、cache から配られた分は鳴らさず live へ戻っている
      await expectLive(subscriberPage, "後から購読");
    } finally {
      await subscriberPage.context().close();
    }
  } finally {
    await publisherPage.context().close();
  }
});

test("購読をやり直しても、cache から配られた分を飛ばして live へ復帰する", async ({ page }) => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const moqtUri = requireRelayUri();
  if (moqtUri === null) {
    return;
  }

  const namespace = formatTrackNamespace(createTestNamespace());
  await startBoth(page, moqtUri, namespace);
  await waitForAudio(page);
  // 映像の Group が伸びるまで待つ。sora-moq の cache は「最新 Group の先頭」から replay
  // する (sora_moq_relay.erl の replay_start_position/3) ため、購読をやり直すと映像は
  // キーフレーム (既定のキーフレーム間隔 10 秒) まで戻って配り直される。音声は 1 Object =
  // 1 Group なので 1 個だけである
  await page.waitForTimeout(10_000);
  const before = await readSubscriber(page);
  console.log(`購読のやり直しの前: ${summarizeSubscriber(before)}`);

  // 購読をやめてやり直す
  await page.getByTestId("subscriber-stop-button").click();
  await page.waitForTimeout(3_000);
  await page.getByTestId("subscriber-subscribe-button").click();
  await ensureAudioPlaybackEnabled(page);

  await waitForAudio(page);
  await page.waitForTimeout(MEASURE_MS);

  const after = await readSubscriber(page);
  console.log(`購読のやり直しの後: ${summarizeSubscriber(after)}`);

  // やり直した後も音が鳴っている
  expect(
    after.audio.peakDbfs ?? -100,
    `やり直しの後の音声が無音に近い (${summarizeSubscriber(after)})`,
  ).toBeGreaterThan(AUDIBLE_PEAK_DBFS);
  const afterCrest = crestDb(after.audio.peakDbfs, after.audio.rmsDbfs);
  expect(
    Math.abs((afterCrest ?? 0) - TONE_CREST_DB),
    `やり直しの後の波形が崩れている (peak - rms が ${afterCrest?.toFixed(1)} dB。` +
      `${summarizeSubscriber(after)})`,
  ).toBeLessThan(TONE_CREST_TOLERANCE_DB);
  // 追いつきが終わっている
  expect(
    after.audio.playoutCatchUp.catchingUp,
    `やり直しの後に追いつきが続いている (${summarizeSubscriber(after)})`,
  ).toBe(false);
  // 飛ばす量は cache の分まで
  expect(
    after.audio.playoutCatchUp.skippedMs,
    `やり直しの後の追いつきが飛ばした音が多すぎる (${summarizeSubscriber(after)})`,
  ).toBeLessThan(10_000);
  // A/V の基準が共有されている。解除の原因が去れば解除されるため、待ってから確かめる
  const restored = await waitForBaseSharing(page, "購読のやり直し後");
  expect(
    restored.avSync.delays.sharingBases,
    `やり直しの後に A/V の基準が共有されないまま (${summarizeSubscriber(restored)} / ${summarizeBaseSharing(restored)})`,
  ).toBe(true);
  // 前提から外れた状態が無い
  expect(
    restored.warnings.length,
    `やり直しの後に警告が出ている (${summarizeSubscriber(restored)})`,
  ).toBe(0);
  // やり直した後も live の音を鳴らしている
  await expectLive(page, "購読のやり直し後");

  // やり直しの後、映像の追いつき (cache から配られた分を飛ばす) と A/V の基準の共有が
  // 戻るかを時間方向に見る。手元の実測 (2026-10-14) では、ここで基準が共有されないまま
  // (unsharedReason: hold) 16 秒以上残った
  const shareSeries: string[] = [];
  let shared: DevtoolsSubscriberStats | null = null;
  while (shareSeries.length < SHARE_RECOVERY_SAMPLES) {
    const stats = await readSubscriber(page);
    shareSeries.push(
      (stats.avSync.delays.sharingBases ? "shared" : stats.avSync.delays.unsharedReason) +
        `/diff=${stats.avSync.delays.baseDifferenceMs === null ? "-" : stats.avSync.delays.baseDifferenceMs.toFixed(0)}` +
        `/trackCatchUp=${stats.catchUpPending ? "yes" : "no"}` +
        `/videoSkipped=${stats.catchUpFramesSkipped}` +
        `/rebases=${stats.audio.playoutRebases}` +
        `/receiveDelay=${formatNullableMs(stats.audio.receiveDelayMs)}`,
    );
    if (stats.avSync.delays.sharingBases && !stats.catchUpPending) {
      shared = stats;
      break;
    }
    await page.waitForTimeout(SAMPLE_INTERVAL_MS);
  }
  console.log(`  やり直し後の推移: ${shareSeries.join(", ")}`);
  expect(
    shared,
    `購読のやり直しの後に A/V の基準の共有と映像の追いつきが戻らない ` +
      `(推移: ${shareSeries.join(", ")} / ${summarizeSubscriber(await readSubscriber(page))})`,
  ).not.toBeNull();

  // 時間方向に見る。やり直した後に途切れが続かないこと (cache から配られた分を飛ばした
  // 直後の窓は崩れてよいが、その後はサイン波のまま鳴り続ける)
  const restartQuality = await monitorAudio(page, 8_000);
  const samples = restartQuality.map(
    (sample) => `${(sample.crestDb ?? 0).toFixed(1)}/${(sample.peakDbfs ?? -100).toFixed(0)}`,
  );
  console.log(`購読のやり直し後の音の質: ${summarizeQuality(restartQuality, "やり直し後")}`);
  console.log(`  窓ごとの crest/peak: ${samples.join(", ")}`);
  expect(
    restartQuality.filter((sample) => (sample.peakDbfs ?? -100) < AUDIBLE_PEAK_DBFS).length,
    `やり直しの後に音が途切れている: ${summarizeQuality(restartQuality, "やり直し後")}`,
  ).toBe(0);
});

test("購読のやり直しを繰り返しても、毎回 live の音声へ戻る", async ({ page }) => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const moqtUri = requireRelayUri();
  if (moqtUri === null) {
    return;
  }

  const namespace = formatTrackNamespace(createTestNamespace());
  await startBoth(page, moqtUri, namespace);
  await waitForAudio(page);
  await page.waitForTimeout(2_000);

  // 購読をやめてやり直すのを繰り返す。やり直すたびに sora-moq は SUBSCRIBE_OK の
  // LARGEST_OBJECT まで cache から配り直し、購読側はそれを飛ばして live へ戻る。
  // 途中で replay が止まる、音が戻らない、live へ戻らない状態が出ないかを見る
  const report: string[] = [];
  for (let cycle = 1; cycle <= RESTART_CYCLES; cycle++) {
    await page.getByTestId("subscriber-stop-button").click();
    // 切っている長さを回ごとに変える (1 秒 / 3 秒)。cache に溜まる量を変える
    await page.waitForTimeout(cycle % 2 === 1 ? 1_000 : 3_000);
    const resumeStartedMs = Date.now();
    await page.getByTestId("subscriber-subscribe-button").click();
    await ensureAudioPlaybackEnabled(page);

    // 音声が届いて鳴り、live に戻るまで待つ
    let recovered: DevtoolsSubscriberStats | null = null;
    while (Date.now() - resumeStartedMs < RESTART_RECOVERY_TIMEOUT_MS) {
      const stats = await readSubscriber(page);
      if (
        hasDecodedAudio(stats) &&
        (stats.audio.peakDbfs ?? -100) > AUDIBLE_PEAK_DBFS &&
        judgeLiveAudio([liveSampleOf(stats)]).live
      ) {
        recovered = stats;
        break;
      }
      await page.waitForTimeout(250);
    }
    const after = recovered ?? (await readSubscriber(page));
    report.push(
      `回${cycle} (${Date.now() - resumeStartedMs} ms で復帰): ` +
        `objects=${after.audio.objectsReceived}, ` +
        `peakDbfs=${after.audio.peakDbfs === null ? "-" : after.audio.peakDbfs.toFixed(1)}, ` +
        `receiveDelayMs=${formatNullableMs(after.audio.receiveDelayMs)}, ` +
        `maxReceiveDelayMs=${formatNullableMs(after.audio.maxReceiveDelayMs)}, ` +
        `rebases=${after.audio.playoutRebases}, ` +
        `catchUpStarts=${after.audio.playoutCatchUp.catchUpStarts}, ` +
        `skippedMs=${after.audio.playoutCatchUp.skippedMs.toFixed(0)}, ` +
        `videoSkipped=${after.catchUpFramesSkipped}, ` +
        `sharingBases=${after.avSync.delays.sharingBases}/${after.avSync.delays.unsharedReason}, ` +
        `warnings=${after.warnings.length}`,
    );
    expect(
      recovered,
      `回${cycle} で live の音声へ戻らない (${RESTART_RECOVERY_TIMEOUT_MS} ms 待った): ` +
        summarizeSubscriber(after),
    ).not.toBeNull();
    // やり直しの後もサイン波のまま鳴っている (cache から配られた分を飛ばした境目だけ崩れてよい)
    expect(
      after.audio.playoutCatchUp.catchingUp,
      `回${cycle} で追いつきが続いている: ${summarizeSubscriber(after)}`,
    ).toBe(false);
    expect(
      after.warnings.length,
      `回${cycle} で警告が出ている: ${summarizeSubscriber(after)}`,
    ).toBe(0);
  }
  console.log(`購読のやり直しの繰り返し:\n  ${report.join("\n  ")}`);
});

test("長時間の配信で、送信の遅れと受信の遅れが悪化しない", async ({ page }, testInfo) => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const moqtUri = requireRelayUri();
  if (moqtUri === null) {
    return;
  }

  const namespace = formatTrackNamespace(createTestNamespace());
  await startBoth(page, moqtUri, namespace);
  await waitForAudio(page);

  // 手元の実測 (2026-10-14) では、配信側の送信が 2.1 秒詰まり (maxSendLagMs)、受信側の
  // 追いつきが 3.2 秒を飛ばし、A/V の基準が共有されないまま残った。時間とともに遅れが
  // 育つのか、途中で詰まるのかを、1 秒ごとに観測して見る
  //
  // 音声だけでなく映像の遅延と停止も同じ点で採り、経路 (publisher・sora-moq・経路) と
  // 受信側 (復号・playout) のどちらで起きたかを後から切り分けられるようにする
  const series: string[] = [];
  const delayStallSamples: DelayStallSample[] = [];
  const startedAtMs = Date.now();
  // メインスレッドが止まった長さを測る。音を鳴らす予約はメインスレッドで行うため、ここが
  // 止まると予約が遅れ、基準の取り直し (playoutRebases) が起きる。環境の停止と実装の
  // 不具合を切り分けるために測る (詳細は下の判定)
  await page.evaluate(() => {
    const holder = window as unknown as { __stallProbe?: { maxGapMs: number; lastMs: number } };
    const probe = { lastMs: performance.now(), maxGapMs: 0 };
    holder.__stallProbe = probe;
    const tick = (): void => {
      const now = performance.now();
      probe.maxGapMs = Math.max(probe.maxGapMs, now - probe.lastMs);
      probe.lastMs = now;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  let worstSendLagMs = 0;
  let worstReceiveDelayMs = 0;
  const endMs = Date.now() + SOAK_MS;
  while (Date.now() < endMs) {
    const publisher = await readPublisher(page);
    const subscriber = await readSubscriber(page);
    worstSendLagMs = Math.max(worstSendLagMs, publisher.audio.catchUp.maxSendLagMs ?? 0);
    worstReceiveDelayMs = Math.max(worstReceiveDelayMs, subscriber.audio.maxReceiveDelayMs ?? 0);
    // 映像の遅延 (到着・表示待ち・表示遅延) と停止、音声の遅延と欠落を 1 点にまとめる
    const delayStallSample = readDelayStallSample(subscriber, Date.now() - startedAtMs);
    delayStallSamples.push(delayStallSample);
    series.push(
      `t=${((Date.now() - (endMs - SOAK_MS)) / 1000).toFixed(0)}s` +
        ` sendLag=${publisher.audio.catchUp.sendLagMs === null ? "-" : publisher.audio.catchUp.sendLagMs.toFixed(0)}` +
        `/max=${publisher.audio.catchUp.maxSendLagMs === null ? "-" : publisher.audio.catchUp.maxSendLagMs.toFixed(0)}` +
        `/queue=${publisher.audio.catchUp.sendQueueMs.toFixed(0)}` +
        `/obj=${publisher.audio.objectsSent}` +
        ` | ${formatDelayStallSampleLine(delayStallSample)}` +
        `/rebases=${subscriber.audio.playoutRebases}` +
        `/skip=${subscriber.audio.playoutCatchUp.skippedMs.toFixed(0)}` +
        `/peak=${subscriber.audio.peakDbfs === null ? "-" : subscriber.audio.peakDbfs.toFixed(1)}`,
    );
    await page.waitForTimeout(SAMPLE_INTERVAL_MS);
  }
  const finalPublisher = await readPublisher(page);
  const finalSubscriber = await readSubscriber(page);
  const mainThreadStallMs = await page.evaluate(
    () =>
      (window as unknown as { __stallProbe?: { maxGapMs: number } }).__stallProbe?.maxGapMs ?? 0,
  );
  // 遅延と停止の内訳を、経路と受信側に分けた形でログへ出し、1 秒ごとの値は添付ファイルに
  // 残す。失敗したときに、遅かったのか止まったのか、どちらの層かがログだけで分かる
  const delayStallReport = summarizeDelayStall(delayStallSamples);
  console.log(delayStallReport.lines.join("\n"));
  await testInfo.attach("av-delay-stall-samples.jsonl", {
    body: delayStallSamples.map((sample) => JSON.stringify(sample)).join("\n"),
    contentType: "application/x-ndjson",
  });
  console.log(`メインスレッドが止まった最大の長さ: ${mainThreadStallMs.toFixed(0)} ms`);
  // 基準の取り直しと、追いつきが飛ばす音は、経路の跳ねとメインスレッドの停止で決まる。
  // 環境が乱れた回は「設計どおりに戻ったか」だけを見て、静かな回だけ厳しく見る。
  //
  // 実測 (2026-10-15): スイート 15 回に 1 回、受信の遅れが 50 ms のまま鳴らせなかった音も
  // 0 件で、基準の取り直しが 2 回と時間圧縮 1526 ms だけが外れていた (同じ 60 秒の観測を
  // 単独で 8 回繰り返すと 8 回とも 0 回)。逆に経路が跳ねた回 (受信の遅れの最大 432 ms) は、
  // 追いつきが 9 回働いて 980 ms を飛ばし、判定を外れた。どちらも環境に対する設計どおりの
  // 動作である (決定 10 の実測を参照)
  const disturbed =
    mainThreadStallMs >= MAIN_THREAD_STALL_TOLERANCE_MS ||
    worstReceiveDelayMs >= RECEIVE_DELAY_DISTURBED_MS;
  console.log(`環境の乱れ: ${disturbed ? "あり" : "なし"}`);
  const rebaseLimit = disturbed ? 2 : 0;
  const skipLimitMs = disturbed ? 2_000 : 500;

  console.log(
    `長時間の観測 (5 秒ごと):\n  ${series.filter((_, index) => index % 5 === 0).join("\n  ")}`,
  );
  const audioDelay = finalSubscriber.avSync.delays.audioDelay;
  console.log(
    `目標遅延の内訳: target=${audioDelay.targetMs}, jitter=${audioDelay.jitterMs}, ` +
      `outputLead=${audioDelay.outputLeadMs}`,
  );
  console.log(
    `警告: ${finalSubscriber.warnings.map((warning) => JSON.stringify(warning)).join(", ")}`,
  );
  console.log(`配信側の棄却: droppedMs=${finalPublisher.audio.catchUp.droppedMs}`);
  console.log(
    `長時間の結果: 送った Object=${finalPublisher.audio.objectsSent}, ` +
      `送信の遅れの最大=${worstSendLagMs.toFixed(0)} ms, ` +
      `受信の遅れの最大=${worstReceiveDelayMs.toFixed(0)} ms, ` +
      `購読=${summarizeSubscriber(finalSubscriber)}`,
  );
  // 映像は判定に使わず、表示間隔と止まりの原因を記録だけする (不可避な vsync 量子化の
  // 3 tick 間隔と、位相ずれによる余分な待ちを後から区別するため)
  console.log(`映像の表示の計器: ${summarizeVideoPlayout(finalSubscriber)}`);

  // 映像が復号され続けている (この試験は音声と映像の両方を配信・購読している)
  expect(
    delayStallReport.video.framesDecodedGrowth,
    `映像の復号が進んでいない (${delayStallReport.lines.join(" / ")})`,
  ).toBeGreaterThan(0);
  // 映像が長時間止まっていない。止まった場合は原因 (到着・復号・描画など) を内訳に残す
  expect(
    delayStallReport.video.maxSingleStallMs ?? 0,
    `映像が長時間止まった (${delayStallReport.lines.join(" / ")})`,
  ).toBeLessThan(5_000);
  // 送信の遅れが育っていない (手元の実測は 2146 ms だった)
  expect(
    worstSendLagMs,
    `配信側の送信の遅れが大きい (最大 ${worstSendLagMs.toFixed(0)} ms)`,
  ).toBeLessThan(1_000);
  // 受信の遅れが育っていない (手元の実測は 2157 ms だった)
  expect(
    worstReceiveDelayMs,
    `受信の遅れが大きい (最大 ${worstReceiveDelayMs.toFixed(0)} ms)`,
  ).toBeLessThan(1_000);
  // 劣化操作 (時間圧縮と補間) が小さいこと。実測 (2026-10-14、60 秒) は、不感帯 20 ms で
  // 圧縮 796〜818 ms (60 秒の 1.4%。修正前は 2727 ms)、不感帯 10 ms で 1691〜1911 ms である。
  // ここは退行を止めるための上限であり、目標は 0 に近づけることである
  expect(
    finalSubscriber.audio.playoutCompressedMs,
    `受信側の時間圧縮が多い (60 秒で ${finalSubscriber.audio.playoutCompressedMs} ms。` +
      `声では粗さとして聞こえる)`,
  ).toBeLessThan(2_500);
  // 補間の量の上限。以前は 5 ms 以下の穴を補間せず無音にしていたため、この値は
  // 小さかった (実測 60 秒で 60〜70 ms)。いまは無音の穴を補間へ変えたため増える
  // (実測: 負荷時に 60 秒で 217〜270 ms)。補間は無音のクリックより聴感上よいため、
  // 退行の主判定は後述の境界の段差 (boundaryStepCount) と gapMs で行い、補間そのものの
  // 上限は 600 ms とする
  expect(
    finalSubscriber.audio.playoutConcealedMs,
    `受信側の補間が多い (${summarizeSubscriber(finalSubscriber)})`,
  ).toBeLessThan(600);
  // 実際に段差が残ったバッファ境界の回数 (補間で埋めた穴は 2 ms フェードで消えるため
  // 数えない)。実測は負荷時に 60 秒で 10 回、正常時は 0 に近い。60 秒で 30 回を上限にする
  expect(
    finalSubscriber.audio.playoutTiming.boundaryStepCount,
    `受信側にフェードされていない段差が残っている (${summarizeSubscriber(finalSubscriber)})`,
  ).toBeLessThan(30);
  // 補間で埋まらなかった無音の穴の合計。実測は負荷時に 60 秒で 73 ms、正常時は 0 に近い
  // (73 ms は補間の生成長の丸めを穴として数えていた修正前の実装による値。修正後は減る)。
  // 60 秒で 300 ms を上限にする (補間の失敗や予約の余裕不足が続く退行を止める)
  expect(
    finalSubscriber.audio.playoutTiming.gapMs,
    `受信側に補間で埋まらない無音の穴が残っている (${summarizeSubscriber(finalSubscriber)})`,
  ).toBeLessThan(300);
  // 鳴り始めの遅れが低いこと (実測 114 ms。目標遅延 100 ms に揃っている)
  expect(
    finalSubscriber.audio.playoutTiming.startDelayMs?.p50 ?? Number.POSITIVE_INFINITY,
    `鳴り始めの遅れが大きい (${summarizeSubscriber(finalSubscriber)})`,
  ).toBeLessThan(200);
  // 音を飛ばしていない (経路が跳ねた回は、追いつきが戻すために飛ばす。決定 10)
  expect(
    finalSubscriber.audio.playoutCatchUp.skippedMs,
    `受信側の追いつきが音を飛ばしている (受信の遅れの最大 ${worstReceiveDelayMs.toFixed(0)} ms。` +
      `${summarizeSubscriber(finalSubscriber)})`,
  ).toBeLessThan(skipLimitMs);
  expect(
    finalSubscriber.audio.playoutRebases,
    `受信側が基準を取り直している (メインスレッドの停止 ${mainThreadStallMs.toFixed(0)} ms、` +
      `受信の遅れの最大 ${worstReceiveDelayMs.toFixed(0)} ms。${summarizeSubscriber(finalSubscriber)})`,
  ).toBeLessThanOrEqual(rebaseLimit);
  // 前提から外れた状態が無い
  expect(
    finalSubscriber.warnings.length,
    `購読側に警告が出ている (${summarizeSubscriber(finalSubscriber)})`,
  ).toBe(0);
  expect(finalPublisher.warnings.length, "配信側に警告が出ている").toBe(0);
  // 配信側が劣化させた量。棄却は符号化の手前で音を飛ばすため、1 回ごとにクリックとして
  // 聞こえる (1 フレーム 8 ms を 20 ms のパケットの途中で捨てている)。60 秒で 1000 ms 未満を
  // 上限に置き、目標は 0 に近づけることである
  console.log(
    `配信側の劣化: droppedMs=${finalPublisher.audio.catchUp.droppedMs}, ` +
      `catchUpStarts=${finalPublisher.audio.catchUp.catchUpStarts}, ` +
      `catchingUp=${finalPublisher.audio.catchUp.catchingUp}`,
  );
  expect(
    finalPublisher.audio.catchUp.droppedMs,
    `配信側が捨てた音が多い (60 秒で ${finalPublisher.audio.catchUp.droppedMs} ms。` +
      `1 回ごとにクリックとして聞こえる)`,
  ).toBeLessThan(1_000);
  // 鳴り続けている
  expect(
    finalSubscriber.audio.peakDbfs ?? -100,
    `観測の最後で音が鳴っていない (${summarizeSubscriber(finalSubscriber)})`,
  ).toBeGreaterThan(AUDIBLE_PEAK_DBFS);
});

/** 負荷の間にメインスレッドを 1 回で占有する長さ (ミリ秒) */
const LOAD_SPIN_MS = 60;

/** 負荷の間に明け渡す長さ (ミリ秒) */
const LOAD_YIELD_MS = 40;

/** 負荷をかける長さ (ミリ秒) */
const LOAD_MS = 10_000;

/**
 * ページのメインスレッドを指定時間だけ占有する
 *
 * 読み出しと符号化を詰まらせ、配信側の追いつきの棄却を起こす。
 */
async function applyMainThreadLoad(page: Page, loadMs: number): Promise<void> {
  await page.evaluate(
    async (options: { loadMs: number; spinMs: number; yieldMs: number }) => {
      const end = performance.now() + options.loadMs;
      while (performance.now() < end) {
        const spinEnd = performance.now() + options.spinMs;
        while (performance.now() < spinEnd) {
          // 実時間を消費する
        }
        await new Promise<void>((resolve) => {
          setTimeout(() => {
            resolve();
          }, options.yieldMs);
        });
      }
    },
    { loadMs, spinMs: LOAD_SPIN_MS, yieldMs: LOAD_YIELD_MS },
  );
}

/** 直近の欠落イベントを 1 行にする */
function formatRecentMisses(misses: readonly RecentAudioMiss[]): string {
  if (misses.length === 0) return "-";
  return misses
    .slice(-10)
    .map(
      (miss) =>
        `${miss.reason}:${miss.durationMs.toFixed(0)}ms@${miss.wallClockMs}` +
        `(slack=${miss.slackMs === null ? "-" : miss.slackMs.toFixed(0)})`,
    )
    .join(", ");
}

/** 観測した recentMisses を重複なく集める */
function collectRecentMisses(observations: readonly LoadObservation[]): RecentAudioMiss[] {
  const unique = new Map<string, RecentAudioMiss>();
  for (const observation of observations) {
    for (const miss of observation.recentMisses) {
      const key = `${miss.wallClockMs}:${miss.reason}:${miss.durationMs}:${miss.slackMs ?? "null"}`;
      unique.set(key, miss);
    }
  }
  return [...unique.values()].sort((a, b) => a.wallClockMs - b.wallClockMs);
}

/**
 * メインスレッド負荷の間、受信の遅れと直近の欠落を採る
 *
 * 負荷そのものが購読側の到着を遅らせたのか、実装が音を落としたのかを後から
 * 突き合わせられるようにする。ページの状態を読むだけで、再生経路には触らない。
 */
async function applyMainThreadLoadWithObservation(
  page: Page,
  loadMs: number,
): Promise<LoadObservation[]> {
  const observations: LoadObservation[] = [];
  const endMs = Date.now() + loadMs + 2_000;
  const sampler = (async () => {
    while (Date.now() < endMs) {
      const stats = await readSubscriber(page);
      observations.push({
        atMs: Date.now(),
        receiveDelayMs: stats.audio.receiveDelayMs,
        maxReceiveDelayMs: stats.audio.maxReceiveDelayMs,
        recentMisses: stats.audio.playoutTiming.recentMisses,
      });
      await page.waitForTimeout(250);
    }
  })();
  try {
    await applyMainThreadLoad(page, loadMs);
  } finally {
    await sampler;
  }
  return observations;
}

test("負荷で配信側の棄却が起きても、音声が壊れない (境目のフェード)", async ({ page }) => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const moqtUri = requireRelayUri();
  if (moqtUri === null) {
    return;
  }

  const namespace = formatTrackNamespace(createTestNamespace());
  await startBoth(page, moqtUri, namespace);
  await waitForAudio(page);
  await page.waitForTimeout(2_000);

  // メインスレッドを占有して読み出しと符号化を詰まらせ、配信側の追いつきの棄却を起こす
  // (実測では 18.5 秒で 218 フレーム = 1744 ms を捨てた)。捨てる境目は 1 フレーム先読みして
  // 2 ms でフェードする (src/audioSpliceFade.ts)。ここでは棄却が起きたうえで音声が
  // 壊れないこと (鳴っている・警告が無い) を確かめる
  const loadObservations: LoadObservation[] = [];
  loadObservations.push(...(await applyMainThreadLoadWithObservation(page, LOAD_MS)));
  await page.waitForTimeout(2_000);

  let publisher = await readPublisher(page);
  if (publisher.audio.catchUp.droppedMs === 0) {
    // runner が速いと前提 (棄却) が作れないことがある。負荷を 2 倍にして 1 回だけ
    // やり直し、それでも起きなければ前提を作れないテストとして skip する
    loadObservations.push(...(await applyMainThreadLoadWithObservation(page, LOAD_MS * 2)));
    await page.waitForTimeout(2_000);
    publisher = await readPublisher(page);
  }
  const subscriber = await readSubscriber(page);
  const recentMisses = collectRecentMisses(loadObservations);
  const backlogMisses = recentMisses.filter((miss) => miss.reason === "backlog");
  const highDelaySamples = loadObservations.filter(
    (observation) => (observation.receiveDelayMs ?? 0) >= 200,
  );
  const maxObservedReceiveDelayMs = Math.max(
    0,
    ...loadObservations.map((observation) => observation.receiveDelayMs ?? 0),
  );
  const maxObservedMaxReceiveDelayMs = Math.max(
    0,
    ...loadObservations.map((observation) => observation.maxReceiveDelayMs ?? 0),
  );
  const formatRange = (values: readonly number[]): string =>
    values.length === 0 ? "-" : `${values[0]}..${values[values.length - 1]}`;
  const loadObservationSummary =
    `負荷中の maxReceiveDelayMs(サンプル)=${maxObservedReceiveDelayMs.toFixed(0)}, ` +
    `maxReceiveDelayMs(累積最大)=${maxObservedMaxReceiveDelayMs.toFixed(0)}, ` +
    `backlogMisses=${backlogMisses.length} (${formatRange(backlogMisses.map((miss) => miss.wallClockMs))}), ` +
    `高遅延サンプル=${highDelaySamples.length} (${formatRange(highDelaySamples.map((sample) => sample.atMs))})`;
  console.log(
    `負荷の後の配信側: droppedMs=${publisher.audio.catchUp.droppedMs}, ` +
      `catchUpStarts=${publisher.audio.catchUp.catchUpStarts}, ` +
      `maxSendLagMs=${publisher.audio.catchUp.maxSendLagMs}`,
  );
  console.log(`負荷の後の購読側: ${summarizeSubscriber(subscriber)}`);
  console.log(loadObservationSummary);
  console.log(`負荷中の recentMisses: ${formatRecentMisses(recentMisses)}`);

  if (publisher.audio.catchUp.droppedMs === 0) {
    test.skip(true, "この runner では負荷で棄却が起きない (前提を作れない)");
  }
  // 棄却が起きたこと (フェードの経路が動く前提が作れていること)
  expect(
    publisher.audio.catchUp.droppedMs,
    `負荷で棄却が起きていない (${publisher.audio.catchUp.droppedMs} ms)。前提が作れていない`,
  ).toBeGreaterThan(0);
  // 棄却があっても鳴り続けている
  expect(
    subscriber.audio.peakDbfs ?? -100,
    `負荷の後に音が鳴っていない (${summarizeSubscriber(subscriber)})`,
  ).toBeGreaterThan(AUDIBLE_PEAK_DBFS);
  expect(
    Math.abs((crestDb(subscriber.audio.peakDbfs, subscriber.audio.rmsDbfs) ?? 0) - TONE_CREST_DB),
    `負荷の後に波形が崩れている (${summarizeSubscriber(subscriber)})`,
  ).toBeLessThan(TONE_CREST_TOLERANCE_DB + 3);
  expect(
    subscriber.audio.playoutTiming.missedFrames,
    `鳴らなかった音が多い (${summarizeSubscriber(subscriber)} / ${loadObservationSummary} / ` +
      `recentMisses=${formatRecentMisses(recentMisses)})`,
  ).toBeLessThanOrEqual(5);
  expect(
    subscriber.audio.playoutCatchUp.skippedMs,
    `飛んだ音が多すぎる (${summarizeSubscriber(subscriber)} / ${loadObservationSummary})`,
  ).toBeLessThan(2_000);
  // ここは人為的な負荷で棄却を起こすテストであり、負荷そのものが前提の警告
  // (追いつきの継続など) を出し得る。音声が壊れていないことを見るため、警告の
  // 有無は判定しない (通常負荷の警告は他のテストで確認する)
});

// NEW_GROUP_REQUEST は REQUEST_UPDATE に載せて送る。送っても画面に何も変わらないと、
// 押せたのか、publisher が要求を無視したのかを切り分けられない。押した直後に送ったことを
// ボタンに出し、少し経つと元の表示に戻ることを見る
test("NEW_GROUP_REQUEST は押すと送ったことをボタンに出し、少し経つと元に戻る", async ({ page }) => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const moqtUri = requireRelayUri();
  if (moqtUri === null) {
    return;
  }

  const namespace = formatTrackNamespace(createTestNamespace());
  await startBoth(page, moqtUri, namespace);

  // 購読が確立するまで待つ (ボタンは購読中だけ押せる)
  const requestNewGroup = page.getByTestId("subscriber-request-new-group");
  await expect(requestNewGroup).toBeEnabled();
  await expect(requestNewGroup).toHaveText("NEW_GROUP_REQUEST");

  await requestNewGroup.click();
  // 押した直後は、送ったことをボタンで知らせる
  await expect(requestNewGroup).toHaveText("Sent");
  // 一定時間で元の表示に戻る (連打しても押せたことが分かる)
  await expect(requestNewGroup).toHaveText("NEW_GROUP_REQUEST");
});
