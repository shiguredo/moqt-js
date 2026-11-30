import { assert, test } from "vite-plus/test";
import { AudioReservationOrder, type OrderedAudioMedia } from "./audioReservationOrder";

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

test("後続の予約を待たせず、まだ書き込める隙間へ逆順の音を差し込む", () => {
  const order = new AudioReservationOrder();
  // 0 → 40 ms の実音は、来ていない 20 ms の音のために保留しない。
  assert.deepEqual(order.plan(media(0), 0.003), { kind: "append" });
  order.commitAppend(media(0), 0.05, 0.02);
  assert.deepEqual(order.plan(media(40), 0.043), { kind: "append" });
  order.commitAppend(media(40), 0.09, 0.02);

  const repair = order.plan(media(20), 0.048);
  assert.equal(repair.kind, "repair");
  if (repair.kind !== "repair") return;
  assert.closeTo(repair.startAtSeconds, 0.07, 1e-12);
  order.commitRepair(repair);
  assert.deepEqual(order.plan(media(20), 0.05), { kind: "drop" }, "同じ区間は再投入しないこと");
  assert.deepEqual(order.plan(media(60), 0.063), { kind: "append" });
});

test("締切を過ぎた入力と、出力上の穴を確保できなかった入力を末尾へ追記しない", () => {
  const order = new AudioReservationOrder();
  order.commitAppend(media(0), 1, 0.02);
  order.commitAppend(media(40), 1.04, 0.02);
  assert.equal(order.plan(media(20), 1.02).kind, "repair", "開始座標と同じ境界は書けること");
  assert.equal(order.plan(media(20), 1.02001).kind, "drop", "開始を後ろへ押し直さないこと");
  // 右の境界で一部が重なる入力も、予約済みの音を置き換えない。
  assert.equal(order.plan(media(30), 1.001).kind, "drop");
  const absorbed = new AudioReservationOrder();
  absorbed.commitAppend(media(0), 1, 0.02);
  absorbed.commitAppend(media(40), 1.02, 0.02);
  assert.equal(absorbed.plan(media(20), 1.001).kind, "drop");
  assert.equal(order.plan({ ...media(20), channelCount: 2 }, 1.001).kind, "drop");
});

test("同期の世代を取り直したら古い差し込み位置を使わず、購読の初期化でだけ順序を忘れる", () => {
  const order = new AudioReservationOrder();
  order.commitAppend(media(0), 1, 0.02);
  order.commitAppend(media(40), 1.04, 0.02);
  assert.equal(order.plan(media(20, 20, 2), 1.001).kind, "drop");
  assert.equal(order.plan(media(60, 20, 2), 1.001).kind, "append");
  order.reset();
  assert.equal(order.plan(media(20, 20, 2), 1.001).kind, "append");
});

test("送信側の時計補正で時刻が少し重なっても、前へ進む新しい音は捨てない", () => {
  const order = new AudioReservationOrder();
  order.commitAppend(media(0), 1, 0.02);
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
  order.commitAppend(entry(0, 0n), 1, 0.02);
  order.commitAppend(entry(40, 2n), 1.04, 0.02);
  assert.equal(order.plan(entry(60, 1n), 1.001).kind, "drop");
  assert.equal(order.plan(entry(60, 2n), 1.001).kind, "drop");
  assert.equal(order.plan(entry(20, 1n), 1.001).kind, "repair");
  const next = entry(-3_000, 3n);
  assert.equal(order.plan(next, 1.001).kind, "append");
  order.commitAppend(next, 1.06, 0.02);
  assert.equal(
    order.plan(entry(20, 1n), 1.001).kind,
    "drop",
    "時刻が切り替わる前の隙間は使わないこと",
  );
  order.commitAppend(media(-2_980), 1.08, 0.02); // 復号の対応が引けなかった出力
  assert.equal(
    order.plan(entry(60, 1n), 1.001).kind,
    "drop",
    "位置の不明な出力で既知の位置を忘れないこと",
  );
});
