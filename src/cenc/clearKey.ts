/**
 * ClearKey の鍵 ID と鍵の正規化
 *
 * ClearKey は KID (16 バイト) と content key (AES-128 の 16 バイト) の組で鍵を
 * 指定する。devtools と高レベル API のどちらから渡された値も、ここで 32 桁の
 * 小文字 16 進数の KID と 16 バイトの鍵へ揃える。
 *
 * content key の値はエラーメッセージやログに含めない。KID は catalog と CMAF Header に
 * 載る公開情報だが、この module の正規化エラーでは入力値の露出を避けるため値を含めない。
 */

/** 32 桁の 16 進数で表した 16 バイトの値 */
const SIXTEEN_BYTE_HEX_PATTERN = /^[0-9a-fA-F]{32}$/;

/** 8-4-4-4-12 区切りの UUID 表記 */
const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** KID のバイト長 (AES-128 のブロック長) */
const KEY_ID_LENGTH = 16;

/** 鍵のバイト長 (AES-128) */
const CLEAR_KEY_LENGTH = 16;

/**
 * ClearKey の生鍵マップ
 *
 * キーは KID (32 桁の 16 進数または UUID 表記)、値は content key (32 桁の 16 進数)
 * を表す。大文字小文字は問わない。
 */
export type ClearKeyMap = Readonly<Record<string, string>>;

/**
 * ClearKey の KID を 32 桁の小文字 16 進数へ正規化する
 *
 * @throws Error 32 桁の 16 進数でも UUID 表記でもないとき
 */
export function normalizeClearKeyId(value: string): string {
  if (UUID_PATTERN.test(value)) {
    return value.replaceAll("-", "").toLowerCase();
  }
  if (SIXTEEN_BYTE_HEX_PATTERN.test(value)) {
    return value.toLowerCase();
  }
  throw new Error("invalid ClearKey key ID: expected 32 hexadecimal digits or a UUID");
}

/**
 * ClearKey の KID のバイト列を 32 桁の小文字 16 進数へ変換する
 *
 * @throws Error KID が 16 バイトでないとき
 */
export function clearKeyIdToHex(kid: Uint8Array): string {
  if (kid.length !== KEY_ID_LENGTH) {
    throw new Error(
      `invalid ClearKey key ID length: expected ${KEY_ID_LENGTH} bytes, got ${kid.length}`,
    );
  }
  let hex = "";
  for (const byte of kid) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * 32 桁の 16 進数で表した鍵を 16 バイトへ変換する
 *
 * @throws Error 32 桁の 16 進数でないとき
 */
function parseClearKeyHex(value: string): Uint8Array {
  if (!SIXTEEN_BYTE_HEX_PATTERN.test(value)) {
    throw new Error("invalid ClearKey key: expected 32 hexadecimal digits");
  }
  const key = new Uint8Array(CLEAR_KEY_LENGTH);
  for (let index = 0; index < CLEAR_KEY_LENGTH; index++) {
    key[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return key;
}

/**
 * 入力された ClearKey のマップを正規化する
 *
 * KID は小文字 32 桁の 16 進数、鍵は 16 バイトへ変換する。正規化後の KID が重複する
 * 入力 (大文字小文字や UUID 表記の違いだけの KID を含む) はエラーにする。
 *
 * @param map - KID から content key へのマップ。undefined なら空の Map を返す
 * @returns 正規化した KID から 16 バイトの鍵への Map
 * @throws Error KID または鍵の形式が不正、または正規化後の KID が重複するとき
 */
export function normalizeClearKeyMap(map: ClearKeyMap | undefined): Map<string, Uint8Array> {
  const result = new Map<string, Uint8Array>();
  if (map === undefined) {
    return result;
  }
  for (const [rawKeyId, rawKey] of Object.entries(map)) {
    const keyId = normalizeClearKeyId(rawKeyId);
    if (result.has(keyId)) {
      throw new Error("duplicate ClearKey key ID");
    }
    result.set(keyId, parseClearKeyHex(rawKey));
  }
  return result;
}
