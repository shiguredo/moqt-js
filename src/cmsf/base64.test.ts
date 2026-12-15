/**
 * CMSF inline 初期化データの Base64 エンコードのテスト
 */

import { test, assert } from "vite-plus/test";
import { decodeInlineInitData, encodeInlineInitData } from "./index";

test("encodeInlineInitData encodes with standard Base64 padding", () => {
  // 3 バイト境界、1 バイト端数、2 バイト端数、空入力を固定する。
  assert.equal(encodeInlineInitData(new Uint8Array([0x66])), "Zg==");
  assert.equal(encodeInlineInitData(new Uint8Array([0x66, 0x6f])), "Zm8=");
  assert.equal(encodeInlineInitData(new Uint8Array([0x66, 0x6f, 0x6f])), "Zm9v");
  assert.equal(encodeInlineInitData(new Uint8Array([0x66, 0x6f, 0x6f, 0x62])), "Zm9vYg==");
  assert.equal(encodeInlineInitData(new Uint8Array([0x66, 0x6f, 0x6f, 0x62, 0x61])), "Zm9vYmE=");
  assert.equal(
    encodeInlineInitData(new Uint8Array([0x66, 0x6f, 0x6f, 0x62, 0x61, 0x72])),
    "Zm9vYmFy",
  );
  assert.equal(encodeInlineInitData(new Uint8Array(0)), "");
});

test("encodeInlineInitData uses the standard alphabet", () => {
  // base64url の '-' / '_' ではなく標準の '+' / '/' を出力する。
  assert.equal(encodeInlineInitData(new Uint8Array([0xfb, 0xff, 0xfe])), "+//+");
  assert.equal(encodeInlineInitData(new Uint8Array([0xff, 0xff])), "//8=");
});

test("decodeInlineInitData round-trips encoded bytes with and without padding", () => {
  const vectors: Uint8Array[] = [
    new Uint8Array(0),
    new Uint8Array([0x66]),
    new Uint8Array([0x66, 0x6f]),
    new Uint8Array([0x66, 0x6f, 0x6f]),
    new Uint8Array([0x66, 0x6f, 0x6f, 0x62]),
    new Uint8Array([0xfb, 0xff, 0xfe]),
    new Uint8Array(256).map((_, index) => index),
  ];
  for (const bytes of vectors) {
    const encoded = encodeInlineInitData(bytes);
    assert.deepEqual(Array.from(decodeInlineInitData(encoded)), Array.from(bytes));
    // パディング省略の Base64 も受理する
    assert.deepEqual(
      Array.from(decodeInlineInitData(encoded.replace(/=+$/u, ""))),
      Array.from(bytes),
    );
  }
});

test("decodeInlineInitData rejects invalid Base64", () => {
  // 6 ビット端数、パディング長、パディング位置、文字種を拒否する。
  assert.throws(() => decodeInlineInitData("A"), /Base64 must not leave a 6-bit remainder/);
  assert.throws(() => decodeInlineInitData("Zg="), /padding must have a length divisible by 4/);
  assert.throws(() => decodeInlineInitData("Zg==="), /padding must be at most two characters/);
  assert.throws(() => decodeInlineInitData("Zg=A"), /padding must be at the end/);
  assert.throws(() => decodeInlineInitData("Z g"), /invalid Base64 character ' '/);
  assert.throws(() => decodeInlineInitData("Zg-_"), /invalid Base64 character '-'/);
});
