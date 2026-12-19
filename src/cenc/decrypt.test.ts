/**
 * CENC (cenc scheme) の AES-128-CTR 復号の単体テスト
 *
 * NIST SP 800-38A F.5.1 の CTR-AES128 ベクタで full-sample 復号と、protected 範囲を
 * 1 本の CTR ストリームとして連結する subsample 復号を固定する。実装は Web Crypto の
 * 実物 (`globalThis.crypto.subtle`) を使い、モックやスタブは使わない。
 *
 * 仕様根拠: ISO/IEC 23001-7:2023 9.2 (Initialization vectors) / 9.3 (AES-CTR mode
 * counter operation) / 9.4.2 (Full sample encryption using AES-CTR mode) / 9.5.1
 * (Subsample encryption definition)、NIST SP 800-38A F.5.1。
 */

import { test, assert } from "vite-plus/test";
import { type CencSubsample, decryptCencSample, expandCencIv, importCencKey } from "./index";

/** NIST SP 800-38A F.5.1 (CTR-AES128.Encrypt) の鍵 */
const NIST_F5_1_KEY_HEX = "2b7e151628aed2a6abf7158809cf4f3c";

/** NIST SP 800-38A F.5.1 の初期カウンタブロック (16 バイト IV) */
const NIST_F5_1_IV_HEX = "f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff";

/** NIST SP 800-38A F.5.1 の平文 (64 バイト) */
const NIST_F5_1_PLAINTEXT_HEX =
  "6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e5130c81c46a35ce411e5fbc1191a0a52eff69f2445df4f9b17ad2b417be66c3710";

/** NIST SP 800-38A F.5.1 の暗号文 (64 バイト) */
const NIST_F5_1_CIPHERTEXT_HEX =
  "874d6191b620e3261bef6864990db6ce9806f66b7970fdff8617187bb9fffdff5ae4df3edbd5d35e5b4f09020db03eab1e031dda2fbe03d1792170a0f3009cee";

/**
 * 8 バイトの IV を展開した counter block で暗号化した既知の暗号文
 *
 * NIST F.5.1 の鍵と平文を、先頭 8 バイトが `f0f1f2f3f4f5f6f7` で残り 8 バイトが 0 の
 * counter block (`f0f1f2f3f4f5f6f70000000000000000`) を持つ AES-128-CTR で暗号化した値である。
 */
const EIGHT_BYTE_IV_CIPHERTEXT_HEX =
  "67ee05547499f8bcf0c38324e8605c28018216a5f4dac1af7e12ae7a0c2e3e9f13e8bc4a3757a548139805cf9563140d2f888d314b552b839678e5f12d56a948";

/** 16 進文字列をバイト列へ変換する (テストベクタの固定用) */
function decodeHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) {
    throw new Error(`hex string must have an even length: ${hex.length}`);
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) {
    const byte = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
    if (Number.isNaN(byte)) {
      throw new Error(`invalid hex string: ${hex}`);
    }
    bytes[index] = byte;
  }
  return bytes;
}

/** バイト列を 16 進文字列へ変換する (テストベクタとの比較用) */
function encodeHex(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) {
    text += byte.toString(16).padStart(2, "0");
  }
  return text;
}

/** 2 つのバイト列が完全に一致することを検証する */
function assertBytesEqual(actual: Uint8Array, expected: Uint8Array, message: string): void {
  assert.equal(encodeHex(actual), encodeHex(expected), message);
}

/** 非同期処理の例外を捕捉して返す */
async function captureRejectedError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
}

test("cenc の full-sample 暗号文を NIST SP 800-38A F.5.1 の平文へ復号する", async () => {
  const key = await importCencKey(decodeHex(NIST_F5_1_KEY_HEX));
  const iv = decodeHex(NIST_F5_1_IV_HEX);
  const ciphertext = decodeHex(NIST_F5_1_CIPHERTEXT_HEX);
  const ciphertextBefore = ciphertext.slice();

  const decrypted = await decryptCencSample(key, ciphertext, iv);

  assertBytesEqual(
    decrypted,
    decodeHex(NIST_F5_1_PLAINTEXT_HEX),
    "full-sample の復号結果が NIST F.5.1 の平文と一致すること",
  );
  assertBytesEqual(ciphertext, ciphertextBefore, "入力の暗号文を変更しないこと");
  assert.notStrictEqual(decrypted, ciphertext, "入力とは別の配列を返すこと");
});

test("subsample の protected 範囲を連結して 1 本の CTR ストリームとして復号する", async () => {
  const key = await importCencKey(decodeHex(NIST_F5_1_KEY_HEX));
  const iv = decodeHex(NIST_F5_1_IV_HEX);
  const ciphertext = decodeHex(NIST_F5_1_CIPHERTEXT_HEX);
  const plaintext = decodeHex(NIST_F5_1_PLAINTEXT_HEX);
  const blockSize = 16;
  const blockCount = 4;
  const clearByte = 0xa5;

  // 16 バイトの protected ブロックの手前に 1 バイトの clear を置き、4 つの subsample
  // に分割する。protected の連結が NIST F.5.1 の 64 バイトの暗号文と一致する。
  const sample = new Uint8Array((blockSize + 1) * blockCount);
  const expectedPlaintext = new Uint8Array(sample.length);
  const subsamples: CencSubsample[] = [];
  for (let blockIndex = 0; blockIndex < blockCount; blockIndex++) {
    const clearOffset = blockIndex * (blockSize + 1);
    const protectedOffset = clearOffset + 1;
    sample[clearOffset] = clearByte;
    expectedPlaintext[clearOffset] = clearByte;
    sample.set(
      ciphertext.subarray(blockIndex * blockSize, (blockIndex + 1) * blockSize),
      protectedOffset,
    );
    expectedPlaintext.set(
      plaintext.subarray(blockIndex * blockSize, (blockIndex + 1) * blockSize),
      protectedOffset,
    );
    subsamples.push({ clearBytes: 1, protectedBytes: blockSize });
  }

  // 入力から protected 範囲だけを抜き出して連結する
  const concatenatedProtected = new Uint8Array(blockSize * blockCount);
  let readOffset = 0;
  let inputOffset = 0;
  for (const subsample of subsamples) {
    inputOffset += subsample.clearBytes;
    concatenatedProtected.set(
      sample.subarray(inputOffset, inputOffset + subsample.protectedBytes),
      readOffset,
    );
    readOffset += subsample.protectedBytes;
    inputOffset += subsample.protectedBytes;
  }
  assertBytesEqual(
    concatenatedProtected,
    ciphertext,
    "subsample の protected を連結した暗号文が full-sample の NIST 暗号文と一致すること",
  );

  const sampleBefore = sample.slice();
  const decrypted = await decryptCencSample(key, sample, iv, subsamples);

  assertBytesEqual(
    decrypted,
    expectedPlaintext,
    "protected を 1 本の CTR ストリームとして復号すると clear を保って NIST の平文に戻ること",
  );
  assert.equal(decrypted[0], clearByte, "先頭の clear バイトが変更されないこと");
  assert.equal(decrypted[17], clearByte, "2 つ目の clear バイトが変更されないこと");
  assertBytesEqual(sample, sampleBefore, "入力のサンプルを変更しないこと");
  assert.notStrictEqual(decrypted, sample, "入力とは別の配列を返すこと");
});

test("protected 長が 16 バイト境界でなくても subsample をまたいで CTR ストリームを継続する", async () => {
  const key = await importCencKey(decodeHex(NIST_F5_1_KEY_HEX));
  const iv = decodeHex(NIST_F5_1_IV_HEX);
  const ciphertext = decodeHex(NIST_F5_1_CIPHERTEXT_HEX);
  const plaintext = decodeHex(NIST_F5_1_PLAINTEXT_HEX);

  // protected の長さを 5 / 7 / 52 バイトにして 16 バイトのブロック境界をまたがせる。
  // protected を連結した 64 バイトが NIST F.5.1 の暗号文と一致する。
  const subsamples: CencSubsample[] = [
    { clearBytes: 2, protectedBytes: 5 },
    { clearBytes: 3, protectedBytes: 7 },
    { clearBytes: 1, protectedBytes: 52 },
  ];
  const sampleLength = subsamples.reduce(
    (total, subsample) => total + subsample.clearBytes + subsample.protectedBytes,
    0,
  );
  const sample = new Uint8Array(sampleLength);
  const expectedPlaintext = new Uint8Array(sampleLength);
  let sampleOffset = 0;
  let ciphertextOffset = 0;
  for (const [index, subsample] of subsamples.entries()) {
    // 各 subsample の clear バイトは subsample ごとに異なる値にして、clear が
    // protected の復号結果で上書きされないことを確認できるようにする
    const clearValue = 0xa0 + index;
    for (let clearOffset = 0; clearOffset < subsample.clearBytes; clearOffset++) {
      sample[sampleOffset] = clearValue;
      expectedPlaintext[sampleOffset] = clearValue;
      sampleOffset++;
    }
    sample.set(
      ciphertext.subarray(ciphertextOffset, ciphertextOffset + subsample.protectedBytes),
      sampleOffset,
    );
    expectedPlaintext.set(
      plaintext.subarray(ciphertextOffset, ciphertextOffset + subsample.protectedBytes),
      sampleOffset,
    );
    sampleOffset += subsample.protectedBytes;
    ciphertextOffset += subsample.protectedBytes;
  }
  assert.equal(ciphertextOffset, ciphertext.length, "保護対象の暗号文をすべて配置したこと");

  const decrypted = await decryptCencSample(key, sample, iv, subsamples);

  assertBytesEqual(
    decrypted,
    expectedPlaintext,
    "16 バイト境界をまたぐ protected 範囲も 1 本の CTR ストリームとして復号されること",
  );
});

test("8 バイトの CENC IV を先頭 8 バイトにコピーし残りを 0 にした counter block へ展開する", () => {
  const iv = decodeHex("0102030405060708");
  const expanded = expandCencIv(iv);

  assert.equal(expanded.length, 16, "展開結果が 16 バイトであること");
  assertBytesEqual(
    expanded,
    decodeHex("01020304050607080000000000000000"),
    "8 バイトの IV が先頭 8 バイトにコピーされ残りが 0 であること",
  );
  // 返り値が入力の IV と配列を共有しないことを、入力を書き換えて確認する
  iv[0] = 0xff;
  assert.equal(expanded[0], 0x01, "返り値が入力の IV のコピーであること");
});

test("16 バイトの CENC IV をそのままコピーして返す", () => {
  const iv = decodeHex(NIST_F5_1_IV_HEX);
  const expanded = expandCencIv(iv);

  assertBytesEqual(expanded, iv, "16 バイトの IV がそのまま counter block になること");
  assert.notStrictEqual(expanded, iv, "入力の IV を共有せずコピーを返すこと");
});

test("8 バイト IV を指定した復号も展開した counter block で NIST の平文に戻る", async () => {
  const key = await importCencKey(decodeHex(NIST_F5_1_KEY_HEX));
  const iv = decodeHex("f0f1f2f3f4f5f6f7");
  const ciphertext = decodeHex(EIGHT_BYTE_IV_CIPHERTEXT_HEX);

  const decrypted = await decryptCencSample(key, ciphertext, iv);

  assertBytesEqual(
    decrypted,
    decodeHex(NIST_F5_1_PLAINTEXT_HEX),
    "8 バイト IV の復号結果が NIST F.5.1 の平文と一致すること",
  );
});

test("protected が 0 の subsample は clear 範囲をそのまま返す", async () => {
  const key = await importCencKey(decodeHex(NIST_F5_1_KEY_HEX));
  const iv = decodeHex(NIST_F5_1_IV_HEX);
  const data = decodeHex("00112233445566778899aabbccddeeff");
  const subsamples: CencSubsample[] = [
    { clearBytes: 4, protectedBytes: 0 },
    { clearBytes: 12, protectedBytes: 0 },
  ];

  const decrypted = await decryptCencSample(key, data, iv, subsamples);

  assertBytesEqual(
    decrypted,
    data,
    "protected が 0 の subsample だけなら全バイトが clear のまま残ること",
  );
  assert.notStrictEqual(decrypted, data, "入力とは別の配列を返すこと");
});

test("data が空の場合は空の新しい配列を返す", async () => {
  const key = await importCencKey(decodeHex(NIST_F5_1_KEY_HEX));
  const iv = decodeHex(NIST_F5_1_IV_HEX);
  const empty = new Uint8Array(0);

  const decrypted = await decryptCencSample(key, empty, iv);
  assert.equal(decrypted.length, 0, "subsamples を省略した復号結果が空であること");
  assert.notStrictEqual(decrypted, empty, "入力とは別の配列を返すこと");

  const decryptedWithEmptySubsamples = await decryptCencSample(key, empty, iv, []);
  assert.equal(decryptedWithEmptySubsamples.length, 0, "空の subsamples の復号結果が空であること");
  assert.notStrictEqual(decryptedWithEmptySubsamples, empty, "入力とは別の配列を返すこと");
});

test("8 バイトでも 16 バイトでもない IV を Error で拒否する", () => {
  for (const length of [0, 7, 9, 15, 17, 32]) {
    assert.throws(
      () => expandCencIv(new Uint8Array(length)),
      Error,
      `invalid CENC IV length: expected 8 or 16 bytes, got ${length}`,
    );
  }
});

test("16 バイトでない CENC 鍵を Error で拒否する", async () => {
  for (const length of [0, 8, 15, 17, 32]) {
    const error = await captureRejectedError(() => importCencKey(new Uint8Array(length)));
    assert.ok(error instanceof Error, `鍵長 ${length} は Error で拒否されること`);
    assert.include(
      error.message,
      `invalid CENC key length: expected 16 bytes, got ${length}`,
      `鍵長 ${length} のエラーメッセージが期待値と実際の長さを含むこと`,
    );
  }
});

test("鍵長エラーのメッセージに鍵の値を含めない", async () => {
  const key = decodeHex("00112233445566778899aabbccddee");
  const error = await captureRejectedError(() => importCencKey(key));

  assert.ok(error instanceof Error, "16 バイトでない鍵は Error で拒否されること");
  assert.notInclude(
    error.message,
    encodeHex(key),
    "エラーメッセージに鍵の 16 進表記を含めないこと",
  );
});

test("subsample の合計が data 長と一致しない場合に Error で拒否する", async () => {
  const key = await importCencKey(decodeHex(NIST_F5_1_KEY_HEX));
  const iv = decodeHex(NIST_F5_1_IV_HEX);
  const data = new Uint8Array(10);

  // 合計 8 バイトでデータは 10 バイト
  const shortError = await captureRejectedError(() =>
    decryptCencSample(key, data, iv, [{ clearBytes: 4, protectedBytes: 4 }]),
  );
  assert.ok(shortError instanceof Error, "合計が不足する subsample は Error で拒否されること");
  assert.include(
    shortError.message,
    "invalid CENC subsamples: total bytes 8 does not match data length 10",
    "エラーメッセージが合計とデータ長を示すこと",
  );

  // 合計 12 バイトでデータは 10 バイト
  const longError = await captureRejectedError(() =>
    decryptCencSample(key, data, iv, [
      { clearBytes: 2, protectedBytes: 4 },
      { clearBytes: 2, protectedBytes: 4 },
    ]),
  );
  assert.ok(longError instanceof Error, "合計が超過する subsample は Error で拒否されること");
  assert.include(
    longError.message,
    "invalid CENC subsamples: total bytes 12 does not match data length 10",
    "エラーメッセージが合計とデータ長を示すこと",
  );
});

test("負数・非整数・オーバーフローする subsample を Error で拒否する", async () => {
  const key = await importCencKey(decodeHex(NIST_F5_1_KEY_HEX));
  const iv = decodeHex(NIST_F5_1_IV_HEX);
  const data = new Uint8Array(4);
  const invalidSubsamples: readonly (readonly CencSubsample[])[] = [
    [{ clearBytes: -1, protectedBytes: 5 }],
    [{ clearBytes: 1.5, protectedBytes: 2.5 }],
    [{ clearBytes: 1, protectedBytes: Number.NaN }],
    [{ clearBytes: 1, protectedBytes: Number.POSITIVE_INFINITY }],
    [{ clearBytes: Number.MAX_SAFE_INTEGER, protectedBytes: 1 }],
    // ISO/IEC 23001-7 §9.5.1: clear と protected の両方が 0 バイトの subsample は不可
    [
      { clearBytes: 0, protectedBytes: 0 },
      { clearBytes: 1, protectedBytes: 3 },
    ],
  ];

  for (const subsamples of invalidSubsamples) {
    const error = await captureRejectedError(() => decryptCencSample(key, data, iv, subsamples));
    assert.ok(error instanceof Error, "不正な subsample は Error で拒否されること");
    assert.include(
      error.message,
      "invalid CENC subsample",
      "エラーメッセージが不正な subsample による失敗であることを示すこと",
    );
  }
});
