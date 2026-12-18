/**
 * CENC (cenc scheme) の AES-128-CTR 復号
 *
 * ISO/IEC 23001-7:2023 の `cenc` 保護方式だけを扱う。`cenc` は full-sample または
 * subsample の protected 範囲を AES-128-CTR で暗号化する。`cbcs` (AES-CBC のパターン暗号と
 * constant IV) はこのモジュールの対象外である。counter block の扱いと subsample の
 * protected 範囲の組み立ては ctr.ts と共有する。
 */

import { importAesCtrKey, transformCencSample, type CencSubsample } from "./ctr";

export { type CencSubsample, expandCencIv } from "./ctr";

/**
 * CENC の AES-128-CTR 復号用に 16 バイトの鍵を Web Crypto API へ import する
 *
 * `extractable` は false、用途は復号 (`decrypt`) だけにする。鍵長が 16 バイトでない場合や
 * Web Crypto API が利用できない場合は Error を投げる。エラーメッセージには鍵の値を
 * 含めない。
 */
export async function importCencKey(key: Uint8Array): Promise<CryptoKey> {
  return importAesCtrKey(key, ["decrypt"]);
}

/**
 * CENC (cenc scheme) の 1 サンプルを AES-128-CTR で復号する
 *
 * `cenc` 専用の API であり、`cbcs` は扱わない。入力の `data` は変更せず、復号結果を
 * 新しい Uint8Array として返す。
 *
 * @param key - importCencKey が返した復号用の鍵
 * @param data - 復号するサンプル
 * @param iv - per-sample IV (8 バイトまたは 16 バイト)
 * @param subsamples - subsample ごとの clear / protected バイト数。省略時は全サンプルを復号する
 * @throws 形式が不正なとき、または Web Crypto API の復号に失敗したとき
 */
export async function decryptCencSample(
  key: CryptoKey,
  data: Uint8Array,
  iv: Uint8Array,
  subsamples?: readonly CencSubsample[],
): Promise<Uint8Array> {
  return transformCencSample(key, data, iv, subsamples, "decrypt");
}
