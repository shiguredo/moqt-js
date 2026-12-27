/**
 * CBOR (RFC 8949) のコーデックのテスト
 *
 * テストベクタは draft-ietf-moq-c4m-02 付録 A.2 の CBOR バイト列を使う。
 */

import { test, assert } from "vite-plus/test";
import {
  CBOR_FALSE,
  CBOR_NULL,
  CBOR_TRUE,
  CBOR_UNDEFINED,
  MAX_CBOR_DEPTH,
  type CborValue,
  cborArray,
  cborAsArray,
  cborAsBool,
  cborAsBytes,
  cborAsInteger,
  cborAsMap,
  cborAsNumber,
  cborAsText,
  cborAsUnsigned,
  cborBool,
  cborByteString,
  cborEquals,
  cborFloat,
  cborInteger,
  cborMap,
  cborMapGet,
  cborNegative,
  cborSimple,
  cborTag,
  cborTextString,
  cborUnsigned,
  decodeCbor,
  decodeCborPartial,
  encodeCbor,
} from "./cbor";
import { assertCborError, decodeHex, encodeHex } from "./testSupport";
import { CLAIM_VECTORS } from "./testVectors";

test("付録 A.2 のベクタをデコードして再エンコードすると同じバイト列になる", () => {
  for (const vector of CLAIM_VECTORS) {
    const bytes = decodeHex(vector.payloadHex);
    const value = decodeCbor(bytes);
    const encoded = encodeCbor(value);
    assert.equal(encodeHex(encoded), vector.payloadHex, `ベクタ ${vector.id} の再エンコード`);
  }
});

test("issuer のみのベクタは期待した構造を持つ", () => {
  const value = decodeCbor(decodeHex(CLAIM_VECTORS[0]?.payloadHex ?? ""));
  assert.deepEqual(
    value,
    cborMap([[cborUnsigned(1n), cborTextString("https://auth.example.com")]]),
  );
});

test("decodeCborPartial は消費したバイト数を返す", () => {
  const bytes = decodeHex(CLAIM_VECTORS[0]?.payloadHex ?? "");
  const extended = new Uint8Array([...bytes, 0xff]);
  const { value, consumed } = decodeCborPartial(extended);
  // 余分なバイトがあっても先頭のデータ項目を読める
  assert.equal(value.type, "map");
  assert.equal(consumed, extended.length - 1);
  // 全体をデコードする API は余分なバイトを拒否する
  assertCborError(() => decodeCbor(extended), "trailingBytes");
});

test("符号なし整数は最小の長さでエンコードする", () => {
  assert.deepEqual(encodeCbor(cborUnsigned(0n)), new Uint8Array([0x00]));
  assert.deepEqual(encodeCbor(cborUnsigned(23n)), new Uint8Array([0x17]));
  assert.deepEqual(encodeCbor(cborUnsigned(24n)), new Uint8Array([0x18, 0x18]));
  assert.deepEqual(encodeCbor(cborUnsigned(255n)), new Uint8Array([0x18, 0xff]));
  assert.deepEqual(encodeCbor(cborUnsigned(256n)), new Uint8Array([0x19, 0x01, 0x00]));
  assert.deepEqual(
    encodeCbor(cborUnsigned(65536n)),
    new Uint8Array([0x1a, 0x00, 0x01, 0x00, 0x00]),
  );
  assert.deepEqual(
    encodeCbor(cborUnsigned(18446744073709551615n)),
    new Uint8Array([0x1b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
  );
});

test("負の整数は最小の長さでエンコードする", () => {
  assert.deepEqual(encodeCbor(cborInteger(-1n)), new Uint8Array([0x20]));
  assert.deepEqual(encodeCbor(cborInteger(-24n)), new Uint8Array([0x37]));
  assert.deepEqual(encodeCbor(cborInteger(-25n)), new Uint8Array([0x38, 0x18]));
  assert.deepEqual(
    encodeCbor(cborInteger(-9223372036854775808n)),
    new Uint8Array([0x3b, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
  );
  assert.deepEqual(cborInteger(-1n), cborNegative(0n));
  assert.equal(cborAsInteger(cborInteger(-1n)), -1n);
});

test("4 バイト引数の値は 2^31 以上でも符号なしで読む", () => {
  // JavaScript のビット演算は符号付き 32 ビットのため、2^31 以上が負にならないことを固定する
  assert.deepEqual(decodeCbor(decodeHex("1a80000000")), cborUnsigned(2147483648n));
  assert.deepEqual(decodeCbor(decodeHex("1affffffff")), cborUnsigned(4294967295n));
  assert.deepEqual(decodeCbor(decodeHex("3a80000000")), cborNegative(2147483648n));
  assert.deepEqual(decodeCbor(decodeHex("3affffffff")), cborNegative(4294967295n));
  assert.equal(cborAsInteger(decodeCbor(decodeHex("3a80000000"))), -2147483649n);
  // デコードした値は元のバイト列へ再エンコードできる
  assert.equal(encodeHex(encodeCbor(decodeCbor(decodeHex("1affffffff")))), "1affffffff");
  assert.equal(encodeHex(encodeCbor(decodeCbor(decodeHex("3affffffff")))), "3affffffff");
});

test("4 バイト引数のタグは 2^31 以上でも保持される", () => {
  const value = decodeCbor(decodeHex("daffffffff00"));
  assert.deepEqual(value, cborTag(4294967295n, cborUnsigned(0n)));
  assert.equal(encodeHex(encodeCbor(value)), "daffffffff00");
});

test("4 バイト引数の長さが 2^31 以上のときは unexpectedEof になる", () => {
  // 2^31 は Number.MAX_SAFE_INTEGER 未満のため長さの変換は成功し、本体を読むところで
  // 入力が尽きて unexpectedEof になる
  assertCborError(() => decodeCbor(decodeHex("5a80000000")), "unexpectedEof");
  assertCborError(() => decodeCbor(decodeHex("7a80000000")), "unexpectedEof");
  assertCborError(() => decodeCbor(decodeHex("9a80000000")), "unexpectedEof");
  assertCborError(() => decodeCbor(decodeHex("ba80000000")), "unexpectedEof");
});

test("浮動小数点数は値を保つ最短の幅でエンコードする", () => {
  // 付録 A.2 の地理座標などに出てくる値
  assert.deepEqual(encodeCbor(cborFloat(100)), decodeHex("f95640"));
  assert.deepEqual(encodeCbor(cborFloat(300)), decodeHex("f95cb0"));
  assert.deepEqual(encodeCbor(cborFloat(37.7749)), decodeHex("fb4042e32fec56d5d0"));
  assert.deepEqual(encodeCbor(cborFloat(-122.4194)), decodeHex("fbc05e9ad77318fc50"));
  // 半精度の境界と特殊値
  assert.deepEqual(encodeCbor(cborFloat(65504)), decodeHex("f97bff"));
  assert.deepEqual(encodeCbor(cborFloat(1.5)), decodeHex("f93e00"));
  assert.deepEqual(encodeCbor(cborFloat(-0)), decodeHex("f98000"));
  assert.deepEqual(encodeCbor(cborFloat(Infinity)), decodeHex("f97c00"));
  assert.deepEqual(encodeCbor(cborFloat(-Infinity)), decodeHex("f9fc00"));
  assert.deepEqual(encodeCbor(cborFloat(Number.NaN)), decodeHex("f97e00"));
  // 半精度で表現できない値は単精度 / 倍精度になる
  assert.deepEqual(encodeCbor(cborFloat(100000)), decodeHex("fa47c35000"));
  assert.deepEqual(encodeCbor(cborFloat(0.1)), decodeHex("fb3fb999999999999a"));
});

test("浮動小数点数はすべての幅でデコードできる", () => {
  // 半精度で表せる 100.0 は f9 5640 で書かれる
  assert.deepEqual(decodeCbor(decodeHex("f95640")), cborFloat(100));
  // 半精度の別値 (0x5664 は 102.25) も正しく読める
  assert.deepEqual(decodeCbor(decodeHex("f95664")), cborFloat(102.25));
  assert.deepEqual(decodeCbor(decodeHex("fa47c35000")), cborFloat(100000));
  assert.deepEqual(decodeCbor(decodeHex("fb3fb999999999999a")), cborFloat(0.1));
  assert.deepEqual(decodeCbor(decodeHex("f97c00")), cborFloat(Infinity));
  assert.deepEqual(decodeCbor(decodeHex("f9fc00")), cborFloat(-Infinity));
  const nan = decodeCbor(decodeHex("f97e00"));
  assert.ok(nan.type === "float" && Number.isNaN(nan.value));
  // -0.0 は符号を保つ
  const negativeZero = decodeCbor(decodeHex("f98000"));
  assert.ok(
    negativeZero.type === "float" && Object.is(negativeZero.value, -0),
    "-0.0 の符号が保たれる",
  );
});

test("バイト文字列とテキスト文字列は往復する", () => {
  const value = cborMap([
    [cborUnsigned(1n), cborByteString(new Uint8Array([0x00, 0xff]))],
    [cborUnsigned(2n), cborTextString("こんにちは")],
  ]);
  const encoded = encodeCbor(value);
  assert.deepEqual(decodeCbor(encoded), value);
});

test("indefinite 長のデータ項目をデコードできる", () => {
  // indefinite 長のバイト文字列
  assert.deepEqual(
    decodeCbor(decodeHex("5f42010243030405ff")),
    cborByteString(new Uint8Array([1, 2, 3, 4, 5])),
  );
  // indefinite 長のテキスト文字列
  assert.deepEqual(decodeCbor(decodeHex("7f616161626163ff")), cborTextString("abc"));
  // indefinite 長の配列
  assert.deepEqual(
    decodeCbor(decodeHex("9f0102ff")),
    cborArray([cborUnsigned(1n), cborUnsigned(2n)]),
  );
  // indefinite 長のマップ
  assert.deepEqual(
    decodeCbor(decodeHex("bf01020304ff")),
    cborMap([
      [cborUnsigned(1n), cborUnsigned(2n)],
      [cborUnsigned(3n), cborUnsigned(4n)],
    ]),
  );
});

test("indefinite 長のエラーを拒否する", () => {
  // break が単独で現れる
  assertCborError(() => decodeCbor(new Uint8Array([0xff])), "breakOutsideIndefinite");
  // indefinite チャンクの型が違う
  assertCborError(() => decodeCbor(decodeHex("5f6101ff")), "invalidIndefiniteChunk");
  // indefinite チャンクに indefinite は書けない
  assertCborError(() => decodeCbor(decodeHex("5f5f4101ffff")), "invalidAdditionalInformation", 31);
});

test("重複するマップキーはデコードとエンコードの両方で拒否する", () => {
  assertCborError(() => decodeCbor(decodeHex("a201010102")), "duplicateMapKey");
  const value = cborMap([
    [cborUnsigned(1n), cborUnsigned(1n)],
    [cborUnsigned(1n), cborUnsigned(2n)],
  ]);
  assertCborError(() => encodeCbor(value), "duplicateMapKey");
});

test("不正な入力を拒否する", () => {
  assertCborError(() => decodeCbor(new Uint8Array(0)), "unexpectedEof");
  assertCborError(() => decodeCbor(new Uint8Array([0x18])), "unexpectedEof");
  assertCborError(() => decodeCbor(decodeHex("1a800000")), "unexpectedEof");
  assertCborError(() => decodeCbor(new Uint8Array([0x1c])), "invalidAdditionalInformation", 28);
  assertCborError(() => decodeCbor(new Uint8Array([0xf8, 0x1f])), "invalidSimpleValue", 31);
  assertCborError(() => decodeCbor(decodeHex("61ff")), "invalidUtf8");
});

test("エンコードできない整数と単純値を拒否する", () => {
  // 非整数の number は BigInt への変換で RangeError になっていた
  assertCborError(() => cborInteger(1.5), "invalidInteger");
  assertCborError(() => cborInteger(Number.NaN), "invalidInteger");
  assertCborError(() => cborInteger(2 ** 53), "invalidInteger");
  assertCborError(() => cborTag(1.5, CBOR_NULL), "invalidInteger");
  // 8 バイト引数の範囲外は下位バイトだけが書かれ、別の値になっていた
  assertCborError(() => encodeCbor(cborUnsigned(2n ** 64n)), "invalidInteger");
  assertCborError(() => encodeCbor(cborNegative(2n ** 64n)), "invalidInteger");
  assertCborError(() => encodeCbor(cborTag(2n ** 64n, CBOR_NULL)), "invalidInteger");
  assertCborError(() => encodeCbor({ type: "unsigned", value: -1n }), "invalidInteger");
  // 単純値は 8 ビットに収まる整数だけ
  assertCborError(() => cborSimple(300), "invalidSimpleValue", 300);
  assertCborError(() => cborSimple(-1), "invalidSimpleValue", -1);
  assertCborError(() => cborSimple(1.5), "invalidSimpleValue", 1.5);

  // 境界は通る
  assert.equal(encodeHex(encodeCbor(cborUnsigned(2n ** 64n - 1n))), "1bffffffffffffffff");
  assert.deepEqual(encodeHex(encodeCbor(cborNegative(2n ** 64n - 1n))), "3bffffffffffffffff");
  assert.deepEqual(cborInteger(Number.MAX_SAFE_INTEGER), cborUnsigned(9007199254740991n));
  assert.deepEqual(cborInteger(-1), cborNegative(0n));
});

test("単純値と特殊値を往復できる", () => {
  assert.deepEqual(decodeCbor(new Uint8Array([0xf4])), CBOR_FALSE);
  assert.deepEqual(decodeCbor(new Uint8Array([0xf5])), CBOR_TRUE);
  assert.deepEqual(decodeCbor(new Uint8Array([0xf6])), CBOR_NULL);
  assert.deepEqual(decodeCbor(new Uint8Array([0xf7])), CBOR_UNDEFINED);
  assert.deepEqual(decodeCbor(new Uint8Array([0xf8, 0x20])), cborSimple(32));
  assert.deepEqual(encodeCbor(CBOR_FALSE), new Uint8Array([0xf4]));
  assert.deepEqual(encodeCbor(CBOR_TRUE), new Uint8Array([0xf5]));
  assert.deepEqual(encodeCbor(CBOR_NULL), new Uint8Array([0xf6]));
  assert.deepEqual(encodeCbor(CBOR_UNDEFINED), new Uint8Array([0xf7]));
  assert.deepEqual(encodeCbor(cborSimple(32)), new Uint8Array([0xf8, 0x20]));
  assert.deepEqual(encodeCbor(cborSimple(5)), new Uint8Array([0xe5]));
});

test("単純値の符号化は整数と範囲を検査する", () => {
  // RFC 8949 Section 3.3 の単純値は 0 〜 255 の整数である。cborSimple を通さず
  // CborValue を直接組み立てた場合も、符号化時に同じ invalidSimpleValue で拒否する
  const invalidValues: Array<{ value: number; detail: number | undefined }> = [
    { value: -1, detail: -1 },
    { value: 256, detail: 256 },
    { value: 1.5, detail: 1.5 },
    { value: Number.NaN, detail: undefined },
    { value: Number.POSITIVE_INFINITY, detail: undefined },
    { value: Number.NEGATIVE_INFINITY, detail: undefined },
  ];
  for (const { value, detail } of invalidValues) {
    const simple: CborValue = { type: "simple", value };
    const error = assertCborError(() => encodeCbor(simple), "invalidSimpleValue");
    // assertCborError は detail が undefined のとき比較を省略するため、全行で明示する
    assert.strictEqual(error.detail, detail);
  }

  // 20 〜 23 は専用の型、24 〜 31 は予約値であり、simple としては符号化できない
  for (let value = 20; value <= 31; value += 1) {
    // 構築は成功し、符号化の時点で拒否する契約を固定する
    const simple = cborSimple(value);
    assert.deepEqual(simple, { type: "simple", value });
    assertCborError(() => encodeCbor(simple), "invalidSimpleValue", value);
  }

  // コンテナーの中でも再帰的に同じ検査を行う
  assertCborError(
    () => encodeCbor(cborArray([{ type: "simple", value: 256 }])),
    "invalidSimpleValue",
    256,
  );
  // 正常な値と不正な値が混在するマップでも拒否する
  assertCborError(
    () =>
      encodeCbor(
        cborMap([
          [cborInteger(1), cborInteger(2)],
          [cborInteger(3), { type: "simple", value: -1 }],
        ]),
      ),
    "invalidSimpleValue",
    -1,
  );
  // マップのキーも符号化の対象であり、範囲外の単純値を fail-closed で拒否する
  assertCborError(
    () =>
      encodeCbor(
        cborMap([
          [{ type: "simple", value: 256 }, cborInteger(1)],
          [cborInteger(1), cborInteger(2)],
        ]),
      ),
    "invalidSimpleValue",
    256,
  );
});

test("単純値の境界を符号化して復号できる", () => {
  // 0 と 19 は追加バイトなしの埋め込み、32 と 255 は f8 に続く 1 バイトで表す
  const cases: Array<{ value: number; hex: string }> = [
    { value: 0, hex: "e0" },
    { value: 19, hex: "f3" },
    { value: 32, hex: "f820" },
    { value: 255, hex: "f8ff" },
  ];
  for (const { value, hex } of cases) {
    const encoded = encodeCbor(cborSimple(value));
    assert.equal(encodeHex(encoded), hex);
    assert.deepEqual(decodeCbor(encoded), cborSimple(value));
  }
});

test("タグは保持される", () => {
  const value = decodeCbor(decodeHex("d83dd8184101"));
  assert.deepEqual(value, cborTag(61n, cborTag(24n, cborByteString(new Uint8Array([1])))));
  assert.equal(encodeHex(encodeCbor(value)), "d83dd8184101");
});

test("アクセサーで値を取り出せる", () => {
  const map = cborMap([
    [cborUnsigned(1n), cborTextString("a")],
    [cborInteger(-1n), cborFloat(1.5)],
    [cborUnsigned(2n), cborByteString(new Uint8Array([7]))],
    [cborUnsigned(3n), cborBool(true)],
  ]);
  assert.equal(cborAsText(cborMapGet(map, cborUnsigned(1n)) ?? CBOR_NULL), "a");
  assert.equal(cborAsNumber(cborMapGet(map, cborInteger(-1n)) ?? CBOR_NULL), 1.5);
  assert.deepEqual(
    cborAsBytes(cborMapGet(map, cborUnsigned(2n)) ?? CBOR_NULL),
    new Uint8Array([7]),
  );
  assert.equal(cborAsBool(cborMapGet(map, cborUnsigned(3n)) ?? CBOR_NULL), true);
  assert.equal(cborAsUnsigned(cborUnsigned(1n)), 1n);
  assert.equal(cborAsUnsigned(cborNegative(0n)), undefined);
  assert.deepEqual(cborAsArray(cborArray([])), []);
  assert.equal(cborAsMap(cborUnsigned(1n)), undefined);
});

test("2^53 を超える負の整数も 1 回だけ丸めて number へ変換する", () => {
  assert.equal(cborAsNumber(cborInteger(-9412508413557840n)), -9412508413557840);
  assert.equal(cborAsNumber(cborNegative(9412508413557839n)), -9412508413557840);
  // 64 ビットの最大値も 1 回だけ丸める
  assert.equal(cborAsNumber(cborNegative(18446744073709551615n)), Number(-18446744073709551616n));
});

test("indefinite 長のテキストチャンクはそれぞれ UTF-8 として正しくなければならない", () => {
  // チャンクを連結すると "€" (e2 82 ac) になるが、RFC 8949 Section 3.2.3 は
  // 各チャンクが個別に正しい UTF-8 であることを要求する
  assertCborError(() => decodeCbor(decodeHex("7f62e28261acff")), "invalidUtf8");
  // 1 チャンクに収まっていれば通る
  assert.deepEqual(decodeCbor(decodeHex("7f63e282acff")), cborTextString("€"));
});

test("CBOR のマップでは NaN のキーを符号化と同じ規則で検索できる", () => {
  // ネストしたキーにも NaN を含める。通常の数値比較の NaN の扱いは保つ。
  const value = cborInteger(7);
  const map = cborMap([[cborArray([cborFloat(Number.NaN)]), value]]);
  const decoded = decodeCbor(encodeCbor(map));
  assert.deepEqual(cborMapGet(decoded, cborArray([cborFloat(Number.NaN)])), value);
  assert.isFalse(cborEquals(cborFloat(Number.NaN), cborFloat(Number.NaN)));
});

test("CBOR の文字列を符号化するときに孤立サロゲートを拒否する", () => {
  // RFC 8949 §3.1 と RFC 3629 §3 の有効な Unicode 文字だけを符号化する。
  const invalid = ["\uD800", "\uDC00", "\uD800a"];
  for (const text of invalid) {
    assertCborError(() => encodeCbor(cborTextString(text)), "invalidUtf8");
  }
  // 明示された置換文字と、有効なサロゲートペアはそのまま往復できる。
  const valid = cborTextString("\uFFFD\uD800\uDC00");
  assert.deepEqual(decodeCbor(encodeCbor(valid)), valid);
});

test("NaN の重複キーを拒否する", () => {
  // RFC 8949 Section 5.6.1 は同じ内容の NaN のキーを同一視する
  const value = cborMap([
    [cborFloat(Number.NaN), cborUnsigned(1n)],
    [cborFloat(Number.NaN), cborUnsigned(2n)],
  ]);
  assertCborError(() => encodeCbor(value), "duplicateMapKey");
  assertCborError(() => decodeCbor(decodeHex("a2f97e0001f97e0002")), "duplicateMapKey");
});

test("大きなマップでも重複キーを検出する", () => {
  // 重複検査が二次関数的な時間を使わないことを、大きなマップで確認する
  const entries: Array<[CborValue, CborValue]> = [];
  for (let index = 0n; index < 2000n; index++) {
    entries.push([cborUnsigned(index), cborUnsigned(index)]);
  }
  entries.push([cborUnsigned(1000n), cborUnsigned(1000n)]);
  assertCborError(() => encodeCbor(cborMap(entries)), "duplicateMapKey");
});

test("0.0 と -0.0 のキーは等価として扱う", () => {
  // RFC 8949 Section 5.6.1: -0.0 と 0.0 は数値として等しいため同一のキー
  const value = cborMap([
    [cborFloat(0), cborUnsigned(1n)],
    [cborFloat(-0), cborUnsigned(2n)],
  ]);
  assertCborError(() => encodeCbor(value), "duplicateMapKey");
  assertCborError(() => decodeCbor(decodeHex("a2f9000001f9800002")), "duplicateMapKey");
  // 片方だけなら通る
  assert.doesNotThrow(() => encodeCbor(cborMap([[cborFloat(-0), cborUnsigned(1n)]])));
});

test("負のゼロのキーも実際の決定論的エンコードのバイト順に並ぶ", () => {
  // RFC 8949 Section 4.2.1: 並び順はキーの決定論的エンコードの辞書順である。
  // -0.0 の決定論的エンコードは f9 8000 であり、1.5 (f9 3e00) より後になる。
  // 重複判定だけは -0.0 と 0.0 を同一視する (Section 5.6.1)
  const value = cborMap([
    [cborFloat(-0), cborUnsigned(1n)],
    [cborFloat(1.5), cborUnsigned(2n)],
  ]);
  assert.equal(encodeHex(encodeCbor(value)), "a2f93e0002f9800001");
  // 往復するとキーの符号も出力順も保たれる
  assert.deepEqual(
    decodeCbor(encodeCbor(value)),
    cborMap([
      [cborFloat(1.5), cborUnsigned(2n)],
      [cborFloat(-0), cborUnsigned(1n)],
    ]),
  );
});

test("予約値と長さのオーバーフローを拒否する", () => {
  // additional information 28 / 29 / 30 は予約されている
  assertCborError(() => decodeCbor(new Uint8Array([0x1c])), "invalidAdditionalInformation", 28);
  assertCborError(() => decodeCbor(new Uint8Array([0x1d])), "invalidAdditionalInformation", 29);
  assertCborError(() => decodeCbor(new Uint8Array([0x1e])), "invalidAdditionalInformation", 30);
  // major type 0 / 1 / 6 の additional 31 は indefinite 長を持てない
  assertCborError(() => decodeCbor(new Uint8Array([0x1f])), "invalidAdditionalInformation", 31);
  assertCborError(() => decodeCbor(new Uint8Array([0x3f])), "invalidAdditionalInformation", 31);
  assertCborError(() => decodeCbor(new Uint8Array([0xdf])), "invalidAdditionalInformation", 31);
  // break は indefinite 長の外では使えない
  assertCborError(() => decodeCbor(new Uint8Array([0xff])), "breakOutsideIndefinite");
  // 1 バイトで書ける単純値 (0 〜 19) を 0xf8 で書くことはできない
  assertCborError(() => decodeCbor(new Uint8Array([0xf8, 0x00])), "invalidSimpleValue", 0);
  // 8 バイトの長さは Number.MAX_SAFE_INTEGER を超えると扱えない
  assertCborError(() => decodeCbor(decodeHex("5b0020000000000000")), "lengthOverflow");
});

test("入れ子のキーも正規化してから比較する", () => {
  // 入れ子のキーでも -0.0 と 0.0 は同一視する
  const value = cborMap([
    [cborArray([cborFloat(0)]), cborUnsigned(1n)],
    [cborArray([cborFloat(-0)]), cborUnsigned(2n)],
  ]);
  assertCborError(() => encodeCbor(value), "duplicateMapKey");

  // 深すぎるキーはスタックを壊さず depthLimitExceeded になる
  let key = cborUnsigned(1n);
  for (let depth = 0; depth < MAX_CBOR_DEPTH + 2; depth++) {
    key = cborArray([key]);
  }
  assertCborError(() => encodeCbor(cborMap([[key, cborUnsigned(1n)]])), "depthLimitExceeded");
});

test("CBOR のマップをキーにした検索ではペアの順序を無視する", () => {
  // RFC 8949 §5.6.1: マップの等価性はキーと値の組で決まり、ペアの順番に依存しない。
  const first = cborMap([
    [cborUnsigned(1n), cborUnsigned(10n)],
    [cborUnsigned(2n), cborUnsigned(20n)],
  ]);
  const reordered = cborMap([
    [cborUnsigned(2n), cborUnsigned(20n)],
    [cborUnsigned(1n), cborUnsigned(10n)],
  ]);
  const different = cborMap([
    [cborUnsigned(2n), cborUnsigned(10n)],
    [cborUnsigned(1n), cborUnsigned(20n)],
  ]);
  const value = cborTextString("value");
  const result = decodeCbor(encodeCbor(cborMap([[first, value]])));

  assert.deepEqual(cborMapGet(result, reordered), value);
  assert.isUndefined(cborMapGet(result, different));
});
