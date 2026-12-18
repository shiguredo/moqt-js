/**
 * CENC (cenc scheme) の AES-128-CTR 暗号化の単体テスト
 *
 * NIST SP 800-38A F.5.1 の CTR-AES128 ベクタで full-sample 暗号化と、8 バイト IV の
 * 暗号化・復号の往復、subsample の clear 範囲を残す暗号化を固定する。実装は Web Crypto の
 * 実物 (`globalThis.crypto.subtle`) を使い、モックやスタブは使わない。
 *
 * 仕様根拠: ISO/IEC 23001-7:2023 9.2 (Initialization vectors) / 9.3 (AES-CTR mode
 * counter operation) / 9.4.2 (Full sample encryption using AES-CTR mode) / 9.5.1
 * (Subsample encryption definition)、NIST SP 800-38A F.5.1。
 */

import { test, assert } from "vite-plus/test";
import {
  type CencSubsample,
  decryptCencSample,
  encryptCencSample,
  importCencEncryptionKey,
  importCencKey,
} from "./index";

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

test("cenc の full-sample 平文を NIST SP 800-38A F.5.1 の暗号文へ暗号化する", async () => {
  const key = await importCencEncryptionKey(decodeHex(NIST_F5_1_KEY_HEX));
  const encrypted = await encryptCencSample(
    key,
    decodeHex(NIST_F5_1_PLAINTEXT_HEX),
    decodeHex(NIST_F5_1_IV_HEX),
  );
  assert.equal(encodeHex(encrypted), NIST_F5_1_CIPHERTEXT_HEX);
});

test("cenc の 8 バイト IV で暗号化した full-sample を復号して平文へ戻せる", async () => {
  const encryptionKey = await importCencEncryptionKey(decodeHex(NIST_F5_1_KEY_HEX));
  const decryptionKey = await importCencKey(decodeHex(NIST_F5_1_KEY_HEX));
  const iv = decodeHex("f0f1f2f3f4f5f6f7");
  const plaintext = decodeHex(NIST_F5_1_PLAINTEXT_HEX);
  const encrypted = await encryptCencSample(encryptionKey, plaintext, iv);
  // 8 バイトの IV は counter block の先頭へコピーし、残りを 0 にして暗号化する
  assert.equal(encodeHex(encrypted), EIGHT_BYTE_IV_CIPHERTEXT_HEX);
  const decrypted = await decryptCencSample(decryptionKey, encrypted, iv);
  assert.equal(encodeHex(decrypted), NIST_F5_1_PLAINTEXT_HEX);
});

test("cenc の subsample 暗号化は clear 範囲を変えず protected 範囲だけを暗号化する", async () => {
  const encryptionKey = await importCencEncryptionKey(decodeHex(NIST_F5_1_KEY_HEX));
  const decryptionKey = await importCencKey(decodeHex(NIST_F5_1_KEY_HEX));
  const iv = decodeHex(NIST_F5_1_IV_HEX);
  const plaintext = decodeHex(NIST_F5_1_PLAINTEXT_HEX);
  const subsamples: CencSubsample[] = [
    { clearBytes: 8, protectedBytes: 16 },
    { clearBytes: 4, protectedBytes: 36 },
  ];
  const encrypted = await encryptCencSample(encryptionKey, plaintext, iv, subsamples);
  // 先頭 8 バイトと 2 つ目の clear 4 バイト (24..27) は平文のまま残る
  assert.equal(encodeHex(encrypted.subarray(0, 8)), encodeHex(plaintext.subarray(0, 8)));
  assert.equal(encodeHex(encrypted.subarray(24, 28)), encodeHex(plaintext.subarray(24, 28)));
  // protected 範囲は暗号文へ変わる
  assert.notEqual(encodeHex(encrypted.subarray(8, 24)), encodeHex(plaintext.subarray(8, 24)));
  const decrypted = await decryptCencSample(decryptionKey, encrypted, iv, subsamples);
  assert.equal(encodeHex(decrypted), NIST_F5_1_PLAINTEXT_HEX);
});
