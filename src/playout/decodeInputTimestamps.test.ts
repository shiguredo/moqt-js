/**
 * 復号へ渡した timestamp から復号の出力を引く処理の単体テスト
 *
 * WebCodecs の `AudioDecoder` は出力の `AudioData.timestamp` を入力と完全には一致させない。
 * 実測 (実リレー、Opus、48 kHz) では 100 マイクロ秒だけ大きかった。完全一致だけで引くと、
 * 一致しない出力が続いた後は最も古い記録が永久に一致しなくなり、以降の対応がすべて引けなく
 * なる (実測: 記憶が 1 秒に 50 件増え続け、音声の TIMESTAMP の種類を失って、共有の時間軸へ
 * 音声の基準が記録されなくなった)。実測した形の入力列で、引けることと回復することを固定する
 *
 * 実測 (実リレー、CPU を 6 倍に遅くした再現) では、これとは別の形で引けなくなった。復号へ
 * 渡した記録と復号の出力の timestamp の格子が 9.7 ms ずれたまま残り (双方が 20 ms ごとに
 * 進むため差が縮まらない)、許容の中でも引けない状態が出力ごとに繰り返された (対応が引けた
 * 635 回の後、831 回続けて引けなくなった)。このとき音声の基準の遅れは最後に記録した値の
 * まま固定される。ずれるきっかけは配信側の TIMESTAMP の補正の段差と relay の cache の再送で
 * あり (実測: 入力の timestamp の間隔に -120 ms から +190 ms の跳びが 20 秒間に 30 回)、
 * 実装で防げない。そのため、引けないときは直前に分かっている種類を使う (`LastTimestampKind`)
 */

import { test, assert } from "vite-plus/test";
import {
  AudioDecodeInputs,
  DECODER_OUTPUT_TIMESTAMP_TOLERANCE_MICROS,
  DECODE_INPUT_KIND_FALLBACK_MAX_DISTANCE_MICROS,
  LastTimestampKind,
  takeDecodeInputEntry,
} from "./decodeInputTimestamps";

/** 復号へ渡す timestamp の例 (マイクロ秒)。実測と同じ桁 (Unix epoch) にする */
const FIRST_INPUT_MICROS = 1_791_611_153_656_600;

/** Opus の 20 ms フレームの間隔 (マイクロ秒) */
const FRAME_MICROS = 20_000;

/** 実測した、入力と出力の timestamp の差 (マイクロ秒) */
const MEASURED_OUTPUT_SHIFT_MICROS = 100;

/**
 * 実測した、記録と復号の出力の timestamp の格子のずれ (マイクロ秒)
 *
 * 復号の出力が記録より古い側にずれる。実測では 9.7 ms と 19.8 ms (1 フレーム) があった
 */
const MEASURED_GRID_OFFSET_MICROS = 9_700;

test("takeDecodeInputEntry: 完全一致する記録を取り出す", () => {
  const entries = new Map<number, string>();
  entries.set(FIRST_INPUT_MICROS, "1 つ目");
  entries.set(FIRST_INPUT_MICROS + FRAME_MICROS, "2 つ目");

  assert.strictEqual(takeDecodeInputEntry(entries, FIRST_INPUT_MICROS), "1 つ目");
  // 引いた記録は忘れる
  assert.strictEqual(entries.size, 1);
  assert.strictEqual(takeDecodeInputEntry(entries, FIRST_INPUT_MICROS + FRAME_MICROS), "2 つ目");
  assert.strictEqual(entries.size, 0);
});

test("takeDecodeInputEntry: 復号の出力が入力より 100 マイクロ秒大きくても取り出す", () => {
  // 実測した形そのもの。完全一致しないため、最も近い記録を許容の中で引く
  const entries = new Map<number, string>();
  entries.set(FIRST_INPUT_MICROS, "1 つ目");

  assert.strictEqual(
    takeDecodeInputEntry(entries, FIRST_INPUT_MICROS + MEASURED_OUTPUT_SHIFT_MICROS),
    "1 つ目",
  );
  assert.strictEqual(entries.size, 0);
});

test("takeDecodeInputEntry: 許容を超えて離れた記録は取り出さない", () => {
  // 隣のフレームと取り違えない (出力が 20 ms 先へ進んだとき、古い記録を引かない)
  const entries = new Map<number, string>();
  entries.set(FIRST_INPUT_MICROS, "1 つ目");

  assert.isUndefined(
    takeDecodeInputEntry(entries, FIRST_INPUT_MICROS + FRAME_MICROS + MEASURED_OUTPUT_SHIFT_MICROS),
  );
  // 引けなかった記録は残す (次の出力で引ける可能性がある)。ただし許容より古くなった分は
  // 対応しないため捨てる
  assert.strictEqual(entries.size, 0);
});

test("takeDecodeInputEntry: 許容の境界は取り出す", () => {
  const entries = new Map<number, string>();
  entries.set(FIRST_INPUT_MICROS, "1 つ目");
  assert.strictEqual(
    takeDecodeInputEntry(entries, FIRST_INPUT_MICROS + DECODER_OUTPUT_TIMESTAMP_TOLERANCE_MICROS),
    "1 つ目",
  );

  const over = new Map<number, string>();
  over.set(FIRST_INPUT_MICROS, "1 つ目");
  assert.isUndefined(
    takeDecodeInputEntry(over, FIRST_INPUT_MICROS + DECODER_OUTPUT_TIMESTAMP_TOLERANCE_MICROS + 1),
  );
});

test("takeDecodeInputEntry: 記録が無ければ undefined", () => {
  assert.isUndefined(takeDecodeInputEntry(new Map<number, string>(), FIRST_INPUT_MICROS));
});

test("takeDecodeInputEntry: 出力が返らなかった記録があっても、次の出力の対応を引ける", () => {
  // 復号器がエラーで出力を返さなかった記録は残り続ける。最も古い記録だけを候補にすると、
  // その 1 件が永久に一致せず、以降の対応がすべて引けなくなる (この関数の docstring に
  // 書かれていた失敗)。許容の中では最も近い記録を対応させるため、古い 1 件は無視される
  const entries = new Map<number, string>();
  entries.set(FIRST_INPUT_MICROS, "返らなかった記録");
  for (let index = 1; index <= 5; index++) {
    entries.set(FIRST_INPUT_MICROS + index * FRAME_MICROS, `${index} つ目`);
  }
  for (let index = 1; index <= 5; index++) {
    const outputTimestamp =
      FIRST_INPUT_MICROS + index * FRAME_MICROS - MEASURED_OUTPUT_SHIFT_MICROS;
    assert.equal(
      takeDecodeInputEntry(entries, outputTimestamp),
      `${index} つ目`,
      `${index} 回目の対応`,
    );
  }
  // 返らなかった記録は、許容より古くなった時点で捨てられる (古い方から捨てる規則)
  assert.isFalse(entries.has(FIRST_INPUT_MICROS));
});

test("takeDecodeInputEntry: 音 1 つの長さの半分までなら、ずれていても引ける", () => {
  // 実測 (2026-10-15、CPU を 8 倍に絞った実リレー): 1 ms の枠では 1013 件の出力のうち 5 件が
  // 引けなかった。音 1 つの長さ (20 ms) の半分を枠にすると 0 件になった。Opus の最短フレーム
  // は 2.5 ms であり、その半分 (1.25 ms) なら隣のフレームと取り違えない
  const entries = new Map<number, string>();
  entries.set(FIRST_INPUT_MICROS, "1 つ目");
  entries.set(FIRST_INPUT_MICROS + 20_000, "2 つ目");
  const shifted = FIRST_INPUT_MICROS - 9_700;

  // 枠が 1 ms では引けない
  assert.isUndefined(takeDecodeInputEntry(entries, shifted, 1_000));
  // 音 1 つ (20 ms) の半分の枠なら引ける
  assert.equal(takeDecodeInputEntry(entries, shifted, 10_000), "1 つ目");
  // 2.5 ms のフレームでは枠は 1.25 ms であり、9.7 ms のずれは引けない
  assert.isUndefined(takeDecodeInputEntry(entries, shifted, 1_250));
});

test("LastTimestampKind: 種類が変わったら新しい種類を使う", () => {
  // 種類は TIMESTAMP の Timescale の有無で決まる。ストリームの途中で変わったときに
  // 古い種類を使い続けると、誤った時間軸の値として共有の時間軸へ記録してしまう
  const lastKind = new LastTimestampKind<"wallClock" | "mediaTime">();
  const entries = new Map<number, "wallClock" | "mediaTime">();
  entries.set(FIRST_INPUT_MICROS, "wallClock");
  const outputTimestamp = FIRST_INPUT_MICROS - MEASURED_GRID_OFFSET_MICROS;

  lastKind.update("wallClock");
  assert.strictEqual(lastKind.fallbackFor(entries, outputTimestamp), "wallClock");

  lastKind.update("mediaTime");
  assert.strictEqual(lastKind.fallbackFor(entries, outputTimestamp), "mediaTime");

  // 種類が分からない (TIMESTAMP が無い) 音では上書きしない。decoder へは 0 を渡すため、
  // その出力に古い種類を当てると 1970 年からの時刻として記録してしまう
  lastKind.update(null);
  assert.strictEqual(lastKind.fallbackFor(entries, outputTimestamp), "mediaTime");

  // 購読を始めるときなどに捨てたら、何も分かっていない状態へ戻る
  lastKind.reset();
  assert.isNull(lastKind.fallbackFor(entries, outputTimestamp));
});

test("LastTimestampKind: 別の時間軸の値には使わない", () => {
  const lastKind = new LastTimestampKind<"wallClock" | "mediaTime">();
  lastKind.update("wallClock");
  const entries = new Map<number, string>();
  entries.set(FIRST_INPUT_MICROS, "1 つ目");

  // 記録から離れた値 (TIMESTAMP が無い音の 0、メディア時刻、ミリ秒との取り違え) は
  // 別の時間軸の値であり、直前の種類を当てにしない
  assert.isNull(lastKind.fallbackFor(entries, 0));
  assert.isNull(
    lastKind.fallbackFor(
      entries,
      FIRST_INPUT_MICROS - DECODE_INPUT_KIND_FALLBACK_MAX_DISTANCE_MICROS - 1,
    ),
  );

  // 実測した格子のずれは当てにする
  assert.strictEqual(
    lastKind.fallbackFor(entries, FIRST_INPUT_MICROS - MEASURED_GRID_OFFSET_MICROS),
    "wallClock",
  );

  // 記録が無ければ、その出力が同じ時間軸のものかを言えない
  assert.isNull(lastKind.fallbackFor(new Map<number, string>(), FIRST_INPUT_MICROS));
});

/**
 * 復号へ渡した音声 Object の情報を覚える対応表の単体テスト
 *
 * 音声の再生の入口 (src/playout/mediaPlayout.ts) は、復号の出力の timestamp でこの表を引き、
 * TIMESTAMP の種類・Object の位置・入力の遅れ・実際に保持した時間を得る。位置は relay の
 * cache から追いつく途中の音を鳴らさないための選別に、入力の遅れと保持時間は受信側の
 * 追いつきの判定に使う。種類を失うと共有の時間軸へ音声の基準が記録されなくなるため、
 * ずれても種類を失わないことを固定する
 */

/** 追跡の上限を小さくした表を作る (上限の追い出しを短い手順で確かめる) */
function createInputs(maxTracked = 256): AudioDecodeInputs {
  return new AudioDecodeInputs(maxTracked);
}

test("AudioDecodeInputs: 復号の出力の timestamp で記録と付加情報を引く", () => {
  const inputs = createInputs();
  const location = { group: 3n, object: 7n };
  inputs.remember(FIRST_INPUT_MICROS, {
    timestampKind: "wallClock",
    location,
    inputLagMs: 12.5,
    intentionalDelayMs: 200,
  });

  // 完全一致する記録は、種類・位置・入力の遅れ・実際の保持時間をすべて返す
  const resolved = inputs.resolve(FIRST_INPUT_MICROS, 1_000);
  assert.strictEqual(resolved.timestampKind, "wallClock");
  assert.isFalse(resolved.ambiguousTimestamp);
  assert.isNotNull(resolved.input);
  assert.deepEqual(resolved.input?.location, location);
  assert.strictEqual(resolved.input?.inputLagMs, 12.5);
  assert.strictEqual(resolved.input?.intentionalDelayMs, 200);

  // 引いた記録は忘れる。同じ出力が 2 度来ても同じ音の遅れを 2 度使わない
  assert.strictEqual(inputs.size, 0);
  const again = inputs.resolve(FIRST_INPUT_MICROS, 1_000);
  // 記録が残っていないため、直前に分かっている種類を当てにできるかも判断できない
  // (`LastTimestampKind.fallbackFor` は残っている記録との距離で判断する)
  assert.isNull(again.timestampKind);
  assert.isNull(again.input);
});

test("AudioDecodeInputs: 実測した timestamp のずれは許容の中で引く", () => {
  const inputs = createInputs();
  inputs.remember(FIRST_INPUT_MICROS, { timestampKind: "wallClock" });

  // 実測 (実リレー、Opus、48 kHz) では復号の出力が入力より 100 マイクロ秒だけ大きかった。
  // 完全一致で引くと種類を失うため、許容の中で最も近い記録を引く
  const resolved = inputs.resolve(FIRST_INPUT_MICROS + 100, 1_000);
  assert.isNotNull(resolved.input);
  assert.strictEqual(resolved.timestampKind, "wallClock");
  assert.isFalse(resolved.ambiguousTimestamp);

  // 許容より離れた出力は引かない。古い記録は捨て、種類も当てにできない (記録が残らない)
  inputs.remember(FIRST_INPUT_MICROS, { timestampKind: "wallClock" });
  const far = inputs.resolve(FIRST_INPUT_MICROS + 2_000, 1_000);
  assert.isNull(far.input);
  assert.isNull(far.timestampKind);
  // 許容より古い記録は、この出力にも後続の出力にも対応しないため捨てる
  assert.strictEqual(inputs.size, 0);
});

test("AudioDecodeInputs: 別の時間軸の値には種類を当てにしない", () => {
  const inputs = createInputs();
  inputs.remember(FIRST_INPUT_MICROS, { timestampKind: "wallClock" });

  // TIMESTAMP が無い音の 0 や、ミリ秒とマイクロ秒の取り違えは、記録から離れすぎている。
  // 直前の種類を当てると誤った時刻として共有の時間軸へ記録してしまう
  assert.isNull(inputs.resolve(0, 1_000).timestampKind);
  assert.isNull(
    inputs.resolve(FIRST_INPUT_MICROS - DECODE_INPUT_KIND_FALLBACK_MAX_DISTANCE_MICROS - 1, 1_000)
      .timestampKind,
  );
});

test("LastTimestampKind: 距離が上限ちょうどなら種類を返し、超えると返さない", () => {
  // 境界の比較 (<=) が < になると、上限ちょうどの音で種類を失う
  const last = new LastTimestampKind<"wallClock" | "mediaTime">();
  last.update("wallClock");
  const entries = new Map<number, "wallClock" | "mediaTime">([[FIRST_INPUT_MICROS, "wallClock"]]);
  assert.strictEqual(
    last.fallbackFor(entries, FIRST_INPUT_MICROS + DECODE_INPUT_KIND_FALLBACK_MAX_DISTANCE_MICROS),
    "wallClock",
  );
  assert.isNull(
    last.fallbackFor(
      entries,
      FIRST_INPUT_MICROS + DECODE_INPUT_KIND_FALLBACK_MAX_DISTANCE_MICROS + 1,
    ),
  );
});

test("AudioDecodeInputs: TIMESTAMP が無い音は覚えず、直前の種類も変えない", () => {
  const inputs = createInputs();
  inputs.remember(FIRST_INPUT_MICROS, { timestampKind: "mediaTime" });
  // decoder へ 0 を渡す音 (種類 none) は、種類も位置も一意に引けない。覚えず、直前の種類も
  // 上書きしない (0 の出力に古い種類を当てないため)
  inputs.remember(0, { timestampKind: "none" });
  assert.strictEqual(inputs.size, 1);
  assert.strictEqual(inputs.resolve(0, 1_000).timestampKind, null);

  // 既に同じ TIMESTAMP を覚えていても、none の記録でその分を忘れる
  inputs.remember(FIRST_INPUT_MICROS, { timestampKind: "none" });
  assert.strictEqual(inputs.size, 0);
});

test("AudioDecodeInputs: 同じ時刻の記録は後から来た種類や付加情報で上書きしない", () => {
  const inputs = createInputs();
  inputs.remember(FIRST_INPUT_MICROS, {
    timestampKind: "wallClock",
    location: { group: 1n, object: 2n },
    inputLagMs: 40,
  });
  inputs.remember(FIRST_INPUT_MICROS, {
    timestampKind: "mediaTime",
    location: { group: 1n, object: 3n },
    intentionalDelayMs: 20,
  });

  // どちらの Object の出力か分からないため、種類も付加情報も返さない。
  // 近くに種類を補うための別の記録も残っていない。
  const resolved = inputs.resolve(FIRST_INPUT_MICROS, 1_000);
  assert.isNull(resolved.input);
  assert.isNull(resolved.timestampKind);
  assert.isTrue(resolved.ambiguousTimestamp);
});

test("AudioDecodeInputs: 同じ時刻の 3 件目を新しい位置として登録し直さない", () => {
  const inputs = createInputs();
  for (const object of [1n, 2n, 3n]) {
    inputs.remember(FIRST_INPUT_MICROS, {
      timestampKind: "wallClock",
      location: { group: 1n, object },
    });
  }
  const nextTimestamp = FIRST_INPUT_MICROS + FRAME_MICROS;
  const nextLocation = { group: 1n, object: 4n };
  inputs.remember(nextTimestamp, { timestampKind: "wallClock", location: nextLocation });

  // 後続フレームが保留中でも、同じ時刻の 3 件はどの位置の出力か区別できない。
  // 先の 2 件を削除して 3 件目だけ登録すると、古い出力を誤って位置 3 に結び付けてしまう。
  for (let output = 0; output < 3; output++) {
    const resolved = inputs.resolve(FIRST_INPUT_MICROS, 1_000);
    assert.isNull(resolved.input);
    assert.isTrue(resolved.ambiguousTimestamp);
    assert.strictEqual(resolved.timestampKind, "wallClock");
  }
  const next = inputs.resolve(nextTimestamp, 1_000);
  assert.isFalse(next.ambiguousTimestamp);
  assert.deepEqual(next.input?.location, nextLocation);
});

test("AudioDecodeInputs: 完全一致があっても許容内に別候補があれば位置を決めない", () => {
  const inputs = createInputs();
  const newerTimestamp = FIRST_INPUT_MICROS;
  const olderTimestamp = newerTimestamp + 400;
  const laterTimestamp = newerTimestamp + FRAME_MICROS;
  const laterLocation = { group: 1n, object: 4n };
  // 先に保留した時刻が許容より新しくても、記録順が逆転しているのでここで探索を終えない。
  inputs.remember(laterTimestamp, { timestampKind: "wallClock", location: laterLocation });
  inputs.remember(olderTimestamp, {
    timestampKind: "wallClock",
    location: { group: 1n, object: 1n },
    inputLagMs: 40,
    intentionalDelayMs: 20,
  });
  inputs.remember(newerTimestamp, {
    timestampKind: "wallClock",
    location: { group: 1n, object: 3n },
  });

  // 位置 3 の出力が +400 マイクロ秒ずれれば、位置 1 と完全一致する。
  // 完全一致を種類と遅れの推定に使っても、予約順に位置 1 を使ってはいけない。
  const exact = inputs.resolve(olderTimestamp, 1_000);
  assert.isNull(exact.input?.location);
  assert.isTrue(exact.ambiguousTimestamp);
  assert.strictEqual(exact.timestampKind, "wallClock");
  assert.strictEqual(exact.input?.inputLagMs, 40);
  assert.strictEqual(exact.input?.intentionalDelayMs, 20);

  // 別の入力が来ても、消費したはずの位置 1 の出力が来る可能性は残る。
  // この出力は位置 1 と位置 2 の範囲に入り、保留に残った位置 3 の範囲には入らない。
  inputs.remember(olderTimestamp + 1_600, {
    timestampKind: "wallClock",
    location: { group: 1n, object: 2n },
  });
  const delayed = inputs.resolve(olderTimestamp + 800, 1_000);
  assert.isTrue(delayed.ambiguousTimestamp);
  assert.isNull(delayed.input?.location);

  // さらに位置 3 の時刻で引いても、それまでの出力を位置 3 と区別できていない。
  const remaining = inputs.resolve(newerTimestamp, 1_000);
  assert.isTrue(remaining.ambiguousTimestamp);
  assert.isNull(remaining.input?.location ?? null);

  // 競合しなかった記録は、記録順が逆転していても引ける。
  const later = inputs.resolve(laterTimestamp, 1_000);
  assert.isFalse(later.ambiguousTimestamp);
  assert.deepEqual(later.input?.location, laterLocation);
});

test("AudioDecodeInputs: 上限を超えたら古い方から忘れる", () => {
  const inputs = createInputs(2);
  for (let index = 0; index < 3; index++) {
    inputs.remember(FIRST_INPUT_MICROS + index * 20_000, { timestampKind: "wallClock" });
    if (index === 0) {
      // 位置や種類に使う記録を削除した後も残る、予約順の候補自体にも上限を適用する。
      inputs.remember(FIRST_INPUT_MICROS, { timestampKind: "wallClock" });
    }
  }
  // 最も古い競合の候補は追い出され、後ろ 2 件は引ける
  assert.strictEqual(inputs.size, 2);
  const oldest = inputs.resolve(FIRST_INPUT_MICROS, 1_000);
  assert.isNull(oldest.input);
  assert.isFalse(oldest.ambiguousTimestamp);
  assert.isNotNull(inputs.resolve(FIRST_INPUT_MICROS + 20_000, 1_000).input);
  assert.isNotNull(inputs.resolve(FIRST_INPUT_MICROS + 40_000, 1_000).input);
});

test("AudioDecodeInputs: clear ですべて忘れる", () => {
  const inputs = createInputs();
  inputs.remember(FIRST_INPUT_MICROS, { timestampKind: "wallClock" });
  inputs.remember(FIRST_INPUT_MICROS, { timestampKind: "wallClock" });
  inputs.clear();
  assert.strictEqual(inputs.size, 0);
  // 直前に分かっている種類も忘れる。購読をやり直した後に前の種類を当てない
  assert.isNull(inputs.resolve(FIRST_INPUT_MICROS, 1_000).timestampKind);
  // 切り替え後は、同じ時刻を持つ音でも前の競合に巻き込まれない
  const location = { group: 1n, object: 1n };
  inputs.remember(FIRST_INPUT_MICROS, { timestampKind: "mediaTime", location });
  const resolved = inputs.resolve(FIRST_INPUT_MICROS, 1_000);
  assert.isFalse(resolved.ambiguousTimestamp);
  assert.deepEqual(resolved.input?.location, location);
});

test("AudioDecodeInputs: 測れない付加情報は null として覚える", () => {
  const inputs = createInputs();
  // メディア時刻 (TIMESCALE あり) の音は壁時計と対応しないため、入力の遅れを測れない。
  // 位置も使わない呼び出し側は渡さない。省略した値は null で覚え、引いたときに null を返す
  inputs.remember(FIRST_INPUT_MICROS, { timestampKind: "mediaTime" });
  const resolved = inputs.resolve(FIRST_INPUT_MICROS, 1_000);
  assert.isNotNull(resolved.input);
  assert.isNull(resolved.input?.location);
  assert.isNull(resolved.input?.inputLagMs);
  assert.isNull(resolved.input?.intentionalDelayMs);
  assert.strictEqual(resolved.timestampKind, "mediaTime");
});
