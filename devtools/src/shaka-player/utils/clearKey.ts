/**
 * Shaka Player の ClearKey 設定の解析
 *
 * CMSF の ClearKey は catalog で system ID と PSSH を通知するが、content key そのものは
 * catalog に載らない。Shaka Player の ClearKey は鍵の取得先が catalog に無い場合、
 * アプリ側で `drm.clearKeys` に KID と鍵の組を渡す。この module は画面で入力した
 * KID:KEY の組をその形式へ変換し、形式の誤りを接続の前に見つける。
 */

/** Shaka Player の `drm.clearKeys` に渡す KID から鍵へのマップ */
export type ClearKeyMap = Record<string, string>;

// KID と鍵はともに 16 バイト (32 桁の 16 進数) である。UUID は CMSF の defaultKID と
// 同じ 8-4-4-4-12 区切りの表記で、入力の利便性のために受け付ける。
const SIXTEEN_BYTE_HEX_PATTERN = /^[0-9a-fA-F]{32}$/;
const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * ClearKey の KID:KEY 入力 (1 行に 1 組) を `drm.clearKeys` 用のマップへ変換する
 *
 * 空行は無視する。KID と鍵は 32 桁の 16 進数で、KID は UUID 表記も受け付ける。
 * 大文字と小文字は区別せず、Shaka Player へ渡す値は小文字の 16 進数に揃える。
 * 同じ KID が複数回出てきた場合は拒否する。Shaka Player の `drm.clearKeys` は
 * 同じ KID を後から上書きするため、入力の取り違えに気づけるようにするためである。
 *
 * 鍵は画面の入力欄にだけ持ち、ログやエラーメッセージには含めない。
 *
 * @param input - "KID:KEY" を 1 行に 1 組並べた文字列
 * @returns KID (小文字 32 桁の 16 進数) から鍵 (小文字 32 桁の 16 進数) へのマップ
 * @throws 形式が不正、または同じ KID が複数ある場合
 */
export function parseClearKeys(input: string): ClearKeyMap {
  const result: ClearKeyMap = {};
  const seenKeyIds = new Set<string>();
  const lines = input.split(/\r?\n/);
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (line === "") {
      continue;
    }
    const lineNumber = index + 1;
    const separator = line.indexOf(":");
    if (separator === -1 || line.includes(":", separator + 1)) {
      throw new Error(`invalid ClearKey entry on line ${lineNumber}: expected KID:KEY`);
    }
    const keyId = normalizeKeyId(line.slice(0, separator).trim(), lineNumber);
    const key = normalizeKey(line.slice(separator + 1).trim(), lineNumber);
    if (seenKeyIds.has(keyId)) {
      throw new Error(`duplicate ClearKey key ID on line ${lineNumber}`);
    }
    seenKeyIds.add(keyId);
    result[keyId] = key;
  }
  return result;
}

/**
 * ClearKey の KID を 32 桁の小文字 16 進数へ正規化する
 */
function normalizeKeyId(value: string, lineNumber: number): string {
  if (UUID_PATTERN.test(value)) {
    return value.replaceAll("-", "").toLowerCase();
  }
  if (SIXTEEN_BYTE_HEX_PATTERN.test(value)) {
    return value.toLowerCase();
  }
  throw new Error(
    `invalid ClearKey key ID on line ${lineNumber}: expected 32 hexadecimal digits or a UUID`,
  );
}

/**
 * ClearKey の鍵を 32 桁の小文字 16 進数へ正規化する
 */
function normalizeKey(value: string, lineNumber: number): string {
  if (!SIXTEEN_BYTE_HEX_PATTERN.test(value)) {
    throw new Error(`invalid ClearKey key on line ${lineNumber}: expected 32 hexadecimal digits`);
  }
  return value.toLowerCase();
}
