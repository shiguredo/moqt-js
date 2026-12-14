/** 実 QUIC の計測が、復号層の復元時刻と実音の区間で A/V を照合することを確かめる。 */
import { test, assert } from "vite-plus/test";
import { pairRelayPresentations, playedAudioTimestampMicros } from "./playout-av-relay.mjs";

/**
 * 実音の記録を作る補助。`startMs` は `performance.now()` の軸であり、
 * 媒体時刻 (マイクロ秒) とは別の値である。
 */
function audioRecords(
  mediaMsList,
  { durationMs = 20, startLeadMs = 60, receivedLeadMs = 40 } = {},
) {
  return mediaMsList.map((mediaMs) => ({
    timestamp: mediaMs * 1000,
    durationMs,
    receivedMs: mediaMs + receivedLeadMs,
    startMs: mediaMs + startLeadMs,
  }));
}

/** 実表示の記録を作る補助。表示は自分の媒体時刻の `presentLeadMs` 後に起こる。 */
function videoRecords(mediaMsList, { presentLeadMs = 65 } = {}) {
  return mediaMsList.map((mediaMs) => ({
    timestamp: mediaMs * 1000,
    presentedMs: mediaMs + presentLeadMs,
  }));
}

test("復元した媒体時刻を優先し、無いときだけ復号器の時刻を使う", () => {
  // 復号層が元の媒体時刻を返したときは、復号器が付けた時刻 (40 ms 進んでいる) を使わない。
  assert.equal(playedAudioTimestampMicros(40_000, 20_000), 20_000);
  // 媒体時刻 0 は有効な値であり、省略と区別する。
  assert.equal(playedAudioTimestampMicros(40_000, 0), 0);
  // 復号層が元の媒体時刻を返していないときだけ、復号器の時刻を使う。
  assert.equal(playedAudioTimestampMicros(40_000, undefined), 40_000);
});

test("復号器の時刻ではなく復元した媒体時刻で同期を照合する", () => {
  const timeOriginMs = 1_000_000;
  // 欠落した音のあと、復号器は 40 ms 進んだ時刻を付け、復号層は元の媒体時刻を戻す。
  const audio = [5000, 5020, 5040, 5060].map((mediaMs) => ({
    timestamp: playedAudioTimestampMicros((mediaMs + 40) * 1000, mediaMs * 1000),
    durationMs: 20,
    receivedMs: mediaMs + 40,
    startMs: mediaMs + 60,
  }));
  // 実音は 5040 ms の音を 60 ms 後に鳴らし始め、映像は 5050 ms の位置を 65 ms 後に表示する。
  const video = videoRecords([5050]);
  const { pairs, uncoveredVideoCount } = pairRelayPresentations(audio, video, timeOriginMs);
  assert.equal(uncoveredVideoCount, 0, "実音の区間の中の映像を組にすること");
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].distanceMicros, 10_000, "映像の時刻と実音の時刻の差を残すこと");
  // 復号器の時刻のまま照合すると、40 ms ずれた音と組になり、遅延の差が 45 ms になる。
  const decoderOnly = pairRelayPresentations(
    audio.map((row) => ({ ...row, timestamp: row.timestamp + 40_000 })),
    video,
    timeOriginMs,
  );
  assert.closeTo(decoderOnly.pairs[0].skewMs, 45, 1e-9);
  assert.closeTo(pairs[0].skewMs, 5, 1e-9);
});

test("集計開始前に受け取った実音も、集計開始後の表示と組にする", () => {
  // 映像の集計開始は表示時刻 1,000 ms。実音はそれより前の 980 ms に受け取っている。
  const audio = audioRecords([940]);
  const video = videoRecords([950]);
  const { pairs, uncoveredVideoCount } = pairRelayPresentations(audio, video, 0);
  assert.equal(uncoveredVideoCount, 0);
  assert.equal(pairs[0].skewMs, 5);
});

test("実音が欠落した区間の映像は同期の組にしない", () => {
  const timeOriginMs = 1_000_000;
  // 5040 ms の音を欠落させている。実音は 5000 ms と 5060 ms からだけ鳴っている。
  const audio = audioRecords([5000, 5060]);
  const video = [...videoRecords([5050, 5020]), ...videoRecords([5065], { presentLeadMs: 70 })];
  const { pairs, uncoveredVideoCount } = pairRelayPresentations(audio, video, timeOriginMs);
  assert.equal(uncoveredVideoCount, 2, "欠落した音の区間の映像を組にしないこと");
  assert.equal(pairs.length, 1);
  // 実音の区間の中にある映像だけが、その音との遅延の差を持つ。
  assert.equal(pairs[0].timestamp, 5_065_000);
  assert.equal(pairs[0].distanceMicros, 5000);
  assert.closeTo(pairs[0].skewMs, 10, 1e-9);
});

test("実音より前の映像も、実音の無い映像として数える", () => {
  const timeOriginMs = 1_000_000;
  const audio = audioRecords([5000]);
  const video = videoRecords([4990]);
  const { pairs, uncoveredVideoCount } = pairRelayPresentations(audio, video, timeOriginMs);
  assert.equal(pairs.length, 0);
  assert.equal(uncoveredVideoCount, 1);
});
