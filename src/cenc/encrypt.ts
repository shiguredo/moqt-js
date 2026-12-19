/**
 * CENC (cenc scheme) の AES-128-CTR 暗号化
 *
 * ISO/IEC 23001-7:2023 の `cenc` 保護方式だけを扱う。counter block の扱いと subsample の
 * protected 範囲の組み立ては復号と ctr.ts で共有する。`cbcs` は対象外である。
 */

import { importAesCtrKey, transformCencSample, type CencSubsample } from "./ctr";

/**
 * CENC の AES-128-CTR 暗号化用に 16 バイトの鍵を Web Crypto API へ import する
 *
 * `extractable` は false、用途は暗号化 (`encrypt`) だけにする。鍵長が 16 バイトでない場合や
 * Web Crypto API が利用できない場合は Error を投げる。エラーメッセージには鍵の値を
 * 含めない。
 */
export async function importCencEncryptionKey(key: Uint8Array): Promise<CryptoKey> {
  return importAesCtrKey(key, ["encrypt"]);
}

/**
 * CENC (cenc scheme) の 1 サンプルを AES-128-CTR で暗号化する
 *
 * `cenc` 専用の API であり、`cbcs` は扱わない。入力の `data` は変更せず、暗号文を
 * 新しい Uint8Array として返す。
 *
 * @param key - importCencEncryptionKey が返した暗号化用の鍵
 * @param data - 暗号化するサンプル
 * @param iv - per-sample IV (8 バイトまたは 16 バイト)
 * @param subsamples - subsample ごとの clear / protected バイト数。省略時は全サンプルを暗号化する
 * @throws 形式が不正なとき、または Web Crypto API の暗号化に失敗したとき
 */
export async function encryptCencSample(
  key: CryptoKey,
  data: Uint8Array,
  iv: Uint8Array,
  subsamples?: readonly CencSubsample[],
): Promise<Uint8Array> {
  return transformCencSample(key, data, iv, subsamples, "encrypt");
}
