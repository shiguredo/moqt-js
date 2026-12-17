import { assert, test } from "vite-plus/test";
import { AudioReservationOrder, type OrderedAudioMedia } from "./audioReservationOrder";
import { PlayoutTimeline } from "./timeline";

function media(startMs: number, durationMs = 20, epoch = 1): OrderedAudioMedia {
  return {
    kind: "wallClock",
    timestampMicroseconds: startMs * 1_000,
    durationSeconds: durationMs / 1_000,
    sampleRate: 48_000,
    channelCount: 1,
    epoch,
  };
}

test("復号前の順序回復には直前の音の確定済み終端だけを使う", () => {
  const order = new AudioReservationOrder();
  const location = { group: 10n, object: 0n };
  const successor = media(40);

  // 未観測の開始時刻を推定して、正常な復号を待たせない。
  assert.isNull(order.missingStartSeconds(location, successor));
  order.commitAppend({ ...media(0), location }, 1, 0.018, "timestamp");
  // 媒体長ではなく、時間圧縮が反映された実際の終端へつなぐ。
  assert.closeTo(order.missingStartSeconds(location, successor) ?? 0, 1.018, 1e-12);
  assert.isNull(order.missingStartSeconds({ group: 9n, object: 0n }, successor));
  assert.isNull(order.missingStartSeconds(location, { ...successor, epoch: 2 }));
  assert.isNull(order.missingStartSeconds(location, { ...successor, kind: "mediaTime" }));
  assert.isNull(order.missingStartSeconds(location, media(20)));
  assert.isNull(order.missingStartSeconds(location, media(4_000)));

  // 間に媒体位置不明の音を予約したら、以前の始点を欠落の締切へ流用しない。
  order.commitAppend(null, 1.018, 0.02, "arrival");
  assert.isNull(order.missingStartSeconds(location, successor));
});

test("復号前の順序回復は、欠けた音ではなくその後続を再生できる時刻まで待てる", () => {
  const order = new AudioReservationOrder();
  const location = { group: 10n, object: 0n };
  // Group 10 の音は 0〜20 ms。欠けた Group 11 は 20〜40 ms、後続の Group 12 は 40 ms から。
  const successor = media(40);
  order.commitAppend({ ...media(0), location }, 1, 0.018, "timestamp");
  // 欠けた音の再生位置は 1.018 秒である。
  assert.closeTo(order.missingStartSeconds(location, successor) ?? 0, 1.018, 1e-12);
  // 後続の再生位置は、欠けた 20 ms の分だけ後ろになる。ここまでは復号を待てる。
  assert.closeTo(order.successorStartSeconds(location, successor) ?? 0, 1.038, 1e-12);
  // 位置・世代・形式が合わない入力では、どちらの時刻も推定しない。
  assert.isNull(order.successorStartSeconds({ group: 9n, object: 0n }, successor));
  assert.isNull(order.successorStartSeconds(location, { ...successor, epoch: 2 }));
  assert.isNull(order.successorStartSeconds(location, { ...successor, kind: "mediaTime" }));
  assert.isNull(order.successorStartSeconds(location, media(4_000)));
});

test("末尾へ予約した時点の媒体の欠けは、同じ時間軸上で比較できるときだけ返す", () => {
  const order = new AudioReservationOrder();
  // 最初の音は 2 ms 圧縮されても、媒体上では 20 ms まである。整数 μs への丸めは両向きに許す。
  assert.isNull(order.commitAppend(media(0), 1, 0.018, "timestamp"));
  assert.equal(order.commitAppend(media(20.001), 1.018, 0.02, "timestamp"), 0);
  assert.equal(order.commitAppend(media(40), 1.038, 0.02, "timestamp"), 0);
  // 伸縮で予約の穴が無くても、届いた実音の媒体時刻は 60 ms から 100 ms へ飛んでいる。
  assert.equal(order.commitAppend(media(100), 1.058, 0.02, "timestamp"), 40);
  // 媒体が重なる場合、時刻不明の音をまたぐ場合、時計や形式を取り直した場合は推測しない。
  assert.isNull(order.commitAppend(media(115), 1.078, 0.02, "timestamp"));
  assert.isNull(order.commitAppend(null, 1.098, 0.02, "arrival"));
  assert.isNull(order.commitAppend(media(160), 1.118, 0.02, "timestamp"));
  const next = media(3_180, 20, 2);
  assert.isNull(order.commitAppend(next, 1.138, 0.02, "timestamp"));
  assert.isNull(
    order.commitAppend({ ...media(3_200, 20, 2), kind: "mediaTime" }, 1.158, 0.02, "arrival"),
  );
  assert.isNull(
    order.commitAppend(
      { ...media(3_240, 20, 2), kind: "mediaTime", channelCount: 2 },
      1.178,
      0.02,
      "arrival",
    ),
  );
});

test("後続の予約を待たせず、まだ書き込める隙間へ逆順の音を差し込む", () => {
  const order = new AudioReservationOrder();
  // 0 → 40 ms の実音は、来ていない 20 ms の音のために保留しない。
  assert.deepEqual(order.plan(media(0), 0.003), { kind: "append" });
  order.commitAppend(media(0), 0.05, 0.02, "arrival");
  assert.deepEqual(order.plan(media(40), 0.043), { kind: "append" });
  assert.equal(order.commitAppend(media(40), 0.09, 0.02, "arrival"), 20);

  const repair = order.plan(media(20), 0.048);
  assert.equal(repair.kind, "repair");
  if (repair.kind !== "repair") return;
  assert.closeTo(repair.startAtSeconds, 0.07, 1e-12);
  order.commitRepair(repair);
  assert.deepEqual(order.plan(media(20), 0.05), { kind: "drop" }, "同じ区間は再投入しないこと");
  assert.deepEqual(order.plan(media(60), 0.063), { kind: "append" });
  // 差し込みは末尾を進めない。40 ms の実音の続きに、もう一度欠けを数えない。
  assert.equal(order.commitAppend(media(60), 0.11, 0.02, "arrival"), 0);
});

test("締切を過ぎた入力と、出力上の穴を確保できなかった入力を末尾へ追記しない", () => {
  const order = new AudioReservationOrder();
  order.commitAppend(media(0), 1, 0.02, "timestamp");
  order.commitAppend(media(40), 1.04, 0.02, "timestamp");
  assert.equal(order.plan(media(20), 1.02).kind, "repair", "開始座標と同じ境界は書けること");
  assert.equal(order.plan(media(20), 1.02001).kind, "drop", "開始を後ろへ押し直さないこと");
  // 右の境界で一部が重なる入力も、予約済みの音を置き換えない。
  assert.equal(order.plan(media(30), 1.001).kind, "drop");
  const absorbed = new AudioReservationOrder();
  absorbed.commitAppend(media(0), 1, 0.02, "timestamp");
  absorbed.commitAppend(media(40), 1.02, 0.02, "timestamp");
  assert.equal(absorbed.plan(media(20), 1.001).kind, "drop");
  assert.equal(order.plan({ ...media(20), channelCount: 2 }, 1.001).kind, "drop");
});

test("同期の世代を取り直したら古い差し込み位置を使わず、購読の初期化でだけ順序を忘れる", () => {
  const order = new AudioReservationOrder();
  order.commitAppend(media(0), 1, 0.02, "timestamp");
  order.commitAppend(media(40), 1.04, 0.02, "timestamp");
  assert.equal(order.plan(media(20, 20, 2), 1.001).kind, "drop");
  assert.equal(order.plan(media(60, 20, 2), 1.001).kind, "append");
  order.reset();
  assert.equal(order.plan(media(20, 20, 2), 1.001).kind, "append");
});

test("送信側の時計補正で時刻が少し重なっても、前へ進む新しい音は捨てない", () => {
  const order = new AudioReservationOrder();
  order.commitAppend(media(0), 1, 0.02, "timestamp");
  // 時刻ラベルのわずかな重複は、別の Object の PCM が同じであるという証拠ではない。
  assert.equal(order.plan(media(19.95), 1.001).kind, "append");
  assert.equal(order.plan(media(19, 1), 1.001).kind, "drop", "終端が進まない区間は追記しないこと");
});

test("Object の位置が古い音は時刻だけが進んでも追記せず、本当に次の Object の時計補正は許す", () => {
  const order = new AudioReservationOrder();
  const entry = (startMs: number, object: bigint) => ({
    ...media(startMs),
    location: { group: 10n, object },
  });
  order.commitAppend(entry(0, 0n), 1, 0.02, "timestamp");
  order.commitAppend(entry(40, 2n), 1.04, 0.02, "timestamp");
  assert.equal(order.plan(entry(60, 1n), 1.001).kind, "drop");
  assert.equal(order.plan(entry(60, 2n), 1.001).kind, "drop");
  assert.equal(order.plan(entry(20, 1n), 1.001).kind, "repair");
  const next = entry(-3_000, 3n);
  assert.equal(order.plan(next, 1.001).kind, "append");
  order.commitAppend(next, 1.06, 0.02, "arrival");
  assert.equal(
    order.plan(entry(20, 1n), 1.001).kind,
    "drop",
    "時刻が切り替わる前の隙間は使わないこと",
  );
  order.commitAppend(media(-2_980), 1.08, 0.02, "arrival"); // 復号の対応が引けなかった出力
  assert.equal(
    order.plan(entry(60, 1n), 1.001).kind,
    "drop",
    "位置の不明な出力で既知の位置を忘れないこと",
  );
});

test("時間軸の初期化は古い時刻と隙間を捨てるが、既知の受信位置は戻さない", () => {
  const order = new AudioReservationOrder();
  const located = (startMs: number, object: bigint) => ({
    ...media(startMs),
    location: { group: 4n, object },
  });
  order.commitAppend(located(3000, 1n), 1, 0.02, "timestamp");
  order.commitAppend(located(3040, 3n), 1.04, 0.02, "timestamp");
  order.resetTimestampOrder();
  assert.equal(order.plan(located(3020, 2n), 1.001).kind, "drop", "旧位置を差し込まないこと");
  assert.equal(order.plan(located(3040, 3n), 1.001).kind, "drop", "旧位置の重複も捨てること");
  assert.equal(order.plan(media(20, 20, 2), 1.001).kind, "append", "新しい時刻基準は使えること");
});

test("直前の位置が不明でも、壁時計の段差で進んだ受信位置から再開できる", () => {
  const order = new AudioReservationOrder();
  const located = (startMs: number, object: bigint) => ({
    ...media(startMs),
    location: { group: 4n, object },
  });
  order.commitAppend(located(3000, 2n), 1, 0.02, "timestamp");
  order.commitAppend(media(3020), 1.02, 0.02, "timestamp");
  // 壁時計の段差があっても、既知の位置に対して逆順か不明の音で古い基準を捨てない。
  assert.equal(order.plan(located(20, 1n), 1.001, true).kind, "drop");
  assert.equal(order.plan(media(20), 1.001, true).kind, "drop");
  assert.equal(order.plan(located(20, 4n), 1.001).kind, "drop");
  assert.equal(order.plan(located(20, 4n), 1.001, true).kind, "append");
});

test("時計が 2 秒戻る境界では 1 ブロックの進行を含めて新しい位置を判定する", () => {
  const timeline = new PlayoutTimeline({ timeOriginMs: 0, maxQueuedFrames: 24 });
  const order = new AudioReservationOrder();
  const source = (object: bigint) => ({ group: 4n, object });
  timeline.observe("audio", 3_000, 3_000_000);
  order.commitAppend({ ...media(3_000), location: source(2n) }, 3.05, 0.02, "timestamp");
  // このブロックだけ、復号出力から位置は特定できなかった。
  timeline.observe("audio", 3_020, 3_020_000);
  order.commitAppend(media(3_020), 3.07, 0.02, "timestamp");
  const epoch = timeline.audioPresentationEpoch;
  // 実際の時刻ラベル差は 1,980 ms だが、壁時計からのずれはちょうど 2 秒変わる。
  const next = { ...media(1_040), location: source(4n) };
  const jump = timeline.hasTimestampDiscontinuity("audio", 3_040, next.timestampMicroseconds);
  assert.equal(order.plan(next, 3.043, jump).kind, "append");
  timeline.observe("audio", 3_040, next.timestampMicroseconds);
  assert.equal(timeline.audioPresentationEpoch, epoch + 1);
});
