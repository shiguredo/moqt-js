/** 合成した到着列の A/V 計測が、実音の区間の中だけで同期を照合することを確かめる。 */
import { test, assert } from "vite-plus/test";
import { pairAvLatencyPresentations } from "./playout-av-latency.mjs";

const RATE = 48000;
const FRAME = 960;
const FRAME_MS = (FRAME / RATE) * 1000;
const EPOCH_MICROS = 1_797_174_880_780_000;
const ORIGIN_MS = 75_116.6;

/**
 * 到着列の測定と同じ形の実音の記録を作る補助。
 * `startMs` は `performance.now()` の軸で、実音は `mediaMs` の 50 ms 後に鳴り始める。
 */
function playedAudio(mediaMsList, { playLeadMs = 50, receiveLeadMs = 20 } = {}) {
  return mediaMsList.map((mediaMs) => ({
    // 到着列の測定と同じく、媒体時刻はマイクロ秒へ丸めて渡す。
    timestamp: EPOCH_MICROS + Math.round(mediaMs * 1000),
    mediaMs,
    receivedMs: ORIGIN_MS + mediaMs + receiveLeadMs,
    status: "played",
    startMs: ORIGIN_MS + mediaMs + playLeadMs,
  }));
}

/** 表示した映像の記録を作る補助。表示は実音の開始より `presentLeadMs` だけ遅い。 */
function presentedVideo(mediaMsList, { presentLeadMs = 55 } = {}) {
  return mediaMsList.map((mediaMs) => ({
    timestamp: EPOCH_MICROS + Math.round(mediaMs * 1000),
    presentedMs: ORIGIN_MS + mediaMs + presentLeadMs,
  }));
}

test("実音が連続する測定では、すべての映像を実音の区間で照合する", () => {
  const audio = playedAudio(Array.from({ length: 50 }, (_, index) => index * FRAME_MS));
  // 30 fps の映像の時刻は、すべて連続した実音のどこかの区間に入る。
  const video = presentedVideo(Array.from({ length: 30 }, (_, index) => (index * 1000) / 30));
  const { pairs, uncoveredVideoCount } = pairAvLatencyPresentations(
    audio,
    video,
    ORIGIN_MS,
    EPOCH_MICROS,
  );
  assert.equal(uncoveredVideoCount, 0, "実音が連続する間は欠測を作らないこと");
  assert.equal(pairs.length, video.length);
  // 映像は自分の時刻の 55 ms 後に表示し、実音はその時刻の 50 ms 後に鳴る。差は 5 ms である。
  // 映像の時刻はマイクロ秒へ丸めるため、1 μs 未満の差だけを許す。
  for (const pair of pairs) assert.closeTo(pair.skewMs, 5, 1e-3);
  assert.equal(pairs[0].mediaMs, 0);
  assert.closeTo(pairs.at(-1).mediaMs, 29_000 / 30, 1e-3);
});

test("音声を欠落させた区間の映像を、実音の区間外で照合しない", () => {
  // 40 ms の音を欠落させている。実音は 20 ms と 60 ms からだけ鳴っている。
  const audio = playedAudio([0, 20, 60, 80]);
  // 10 ms と 70 ms の映像は実音の区間に入り、50 ms の映像は欠落した区間にある。
  const video = presentedVideo([10, 50, 70]);
  const { pairs, uncoveredVideoCount } = pairAvLatencyPresentations(
    audio,
    video,
    ORIGIN_MS,
    EPOCH_MICROS,
  );
  assert.equal(uncoveredVideoCount, 1, "欠落した音の区間の映像を組にしないこと");
  assert.equal(pairs.length, 2);
  assert.closeTo(pairs[0].mediaMs, 10, 1e-9);
  assert.closeTo(pairs[1].mediaMs, 70, 1e-9);
  for (const pair of pairs) assert.closeTo(pair.skewMs, 5, 1e-9);
});
