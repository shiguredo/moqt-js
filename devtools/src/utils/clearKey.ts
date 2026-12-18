/**
 * devtools の ClearKey 設定の解析
 *
 * CMSF の ClearKey は catalog で system ID と PSSH を通知するが、content key そのものは
 * catalog に載らない。画面では KID と content key の組を入力し、Shaka Player の
 * `drm.clearKeys` と moqt-js の `clearKeys` へ渡す。この module は画面の行入力を
 * その形式へ変換し、形式の誤りを接続の前に見つける。
 */

import { normalizeClearKeyId } from "../../../src/cenc/clearKey.ts";

/** Shaka Player の `drm.clearKeys` と moqt-js の `clearKeys` に渡す KID から鍵へのマップ */
export type ClearKeyMap = Record<string, string>;

/** 画面で入力する ClearKey の 1 組 (KID と content key) */
export interface ClearKeyEntry {
  /** 鍵を識別する KID。32 桁の 16 進数または UUID 表記 */
  readonly kid: string;
  /** AES-128 の content key。32 桁の 16 進数 */
  readonly key: string;
}

/** 空の ClearKey の行。画面の初期行と追加行に使う */
export const EMPTY_CLEAR_KEY_ENTRY: ClearKeyEntry = { kid: "", key: "" };

// KID と鍵はともに 16 バイト (32 桁の 16 進数) である。UUID は CMSF の defaultKID と
// 同じ 8-4-4-4-12 区切りの表記で、入力の利便性のために受け付ける。
const SIXTEEN_BYTE_HEX_PATTERN = /^[0-9a-fA-F]{32}$/;
const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * 画面の行入力 (KID と content key の組) を ClearKeyMap へ変換する
 *
 * KID と鍵の両方が空の行は無視する。片方だけが入力された行は誤りとして拒否する。
 * KID は 32 桁の 16 進数または UUID、鍵は 32 桁の 16 進数を受け付ける。大文字と小文字は
 * 区別せず、返す値は小文字の 16 進数に揃える。同じ KID が複数あれば拒否する。
 * エラーには画面の行と対応する行番号を付けるが、鍵の値は含めない。
 *
 * @param entries - 画面の行 (KID と鍵の組)
 * @returns KID (小文字 32 桁の 16 進数) から鍵 (小文字 32 桁の 16 進数) へのマップ
 * @throws 形式が不正、または同じ KID が複数ある場合
 */
export function parseClearKeyEntries(entries: readonly ClearKeyEntry[]): ClearKeyMap {
  const result: ClearKeyMap = {};
  const seenKeyIds = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    const rowNumber = index + 1;
    const kid = entry.kid.trim();
    const key = entry.key.trim();
    if (kid === "" && key === "") {
      continue;
    }
    const normalizedKeyId = normalizeKeyId(kid, rowNumber);
    const normalizedKey = normalizeKey(key, rowNumber);
    if (seenKeyIds.has(normalizedKeyId)) {
      throw new Error(`duplicate ClearKey key ID on row ${rowNumber}`);
    }
    seenKeyIds.add(normalizedKeyId);
    result[normalizedKeyId] = normalizedKey;
  }
  return result;
}

/**
 * ClearKey の KID を 32 桁の小文字 16 進数へ正規化する
 */
function normalizeKeyId(value: string, rowNumber: number): string {
  if (UUID_PATTERN.test(value)) {
    return value.replaceAll("-", "").toLowerCase();
  }
  if (SIXTEEN_BYTE_HEX_PATTERN.test(value)) {
    return value.toLowerCase();
  }
  throw new Error(
    `invalid ClearKey key ID on row ${rowNumber}: expected 32 hexadecimal digits or a UUID`,
  );
}

/**
 * ClearKey の content key を 32 桁の小文字 16 進数へ正規化する
 */
function normalizeKey(value: string, rowNumber: number): string {
  if (!SIXTEEN_BYTE_HEX_PATTERN.test(value)) {
    throw new Error(`invalid ClearKey key on row ${rowNumber}: expected 32 hexadecimal digits`);
  }
  return value.toLowerCase();
}

/**
 * Publisher が LOCMAF の暗号化に使う ClearKey の組
 */
export interface PublisherClearKey {
  /** tenc.default_KID (16 バイト) */
  readonly defaultKID: Uint8Array;
  /** catalog の contentProtections に載せる defaultKID の UUID 表記 */
  readonly defaultKIDUuid: string;
  /** AES-128 の content key (16 バイト) */
  readonly contentKey: Uint8Array;
}

/**
 * Publisher の ClearKey 選択の結果
 */
export type PublisherClearKeyResult =
  | { readonly ok: true; readonly clearKey: PublisherClearKey | null }
  | { readonly ok: false; readonly message: string };

/**
 * 画面の行と Publisher 用に選んだ KID から、暗号化に使う KID と鍵を解決する
 *
 * 選んだ KID が空なら暗号化しない (`clearKey` は null)。空でない場合は画面の行全体を
 * 検証し、選んだ KID の鍵が登録されていることを確認する。行の形式が不正なら行番号付きの
 * メッセージを返し、鍵の値はメッセージに含めない。
 */
export function resolvePublisherClearKey(
  entries: readonly ClearKeyEntry[],
  selectedKeyId: string,
): PublisherClearKeyResult {
  const trimmed = selectedKeyId.trim();
  if (trimmed === "") {
    return { ok: true, clearKey: null };
  }
  let normalizedKeyId: string;
  try {
    normalizedKeyId = normalizeClearKeyId(trimmed);
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  let parsed: ClearKeyMap;
  try {
    parsed = parseClearKeyEntries(entries);
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  const contentKeyHex = parsed[normalizedKeyId];
  if (contentKeyHex === undefined) {
    return {
      ok: false,
      message: `selected publisher ClearKey KID is not configured: ${trimmed}`,
    };
  }
  return {
    ok: true,
    clearKey: {
      defaultKID: hexToBytes(normalizedKeyId),
      defaultKIDUuid: clearKeyIdToUuid(normalizedKeyId),
      contentKey: hexToBytes(contentKeyHex),
    },
  };
}

/**
 * Publisher の暗号化に選べる ClearKey の KID の候補
 */
export interface PublisherClearKeyKeyIdOption {
  /** 正規化した KID (小文字 32 桁の 16 進数) */
  readonly keyId: string;
  /** 画面に出す KID (入力された表記) */
  readonly label: string;
}

/**
 * 画面の行から Publisher の暗号化に選べる KID の候補を返す
 *
 * KID と鍵の両方が入力され、形式が正しい行だけを候補にする。形式が不正な行は候補に
 * 出さず、配信開始時の `resolvePublisherClearKey` がエラーにする。同じ KID は 1 つに
 * まとめる。
 */
export function listPublisherClearKeyKeyIdOptions(
  entries: readonly ClearKeyEntry[],
): PublisherClearKeyKeyIdOption[] {
  const options: PublisherClearKeyKeyIdOption[] = [];
  const seenKeyIds = new Set<string>();
  for (const entry of entries) {
    const kid = entry.kid.trim();
    const key = entry.key.trim();
    if (kid === "" || key === "") {
      continue;
    }
    try {
      const parsed = parseClearKeyEntries([{ kid, key }]);
      for (const keyId of Object.keys(parsed)) {
        if (seenKeyIds.has(keyId)) {
          continue;
        }
        seenKeyIds.add(keyId);
        options.push({ keyId, label: kid });
      }
    } catch {
      // 形式が不正な行は候補にしない。配信開始時の検証でエラーにする
    }
  }
  return options;
}

/**
 * 32 桁の 16 進数を 16 バイトへ変換する
 */
function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) {
    throw new Error(`invalid hexadecimal string length: ${hex.length}`);
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/**
 * KID (32 桁の小文字 16 進数) を UUID 表記 (8-4-4-4-12) にする
 */
function clearKeyIdToUuid(keyId: string): string {
  return [
    keyId.slice(0, 8),
    keyId.slice(8, 12),
    keyId.slice(12, 16),
    keyId.slice(16, 20),
    keyId.slice(20, 32),
  ].join("-");
}
