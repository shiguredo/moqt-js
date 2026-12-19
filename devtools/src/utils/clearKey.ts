/**
 * devtools の ClearKey 設定の解析
 *
 * CMSF の ClearKey は catalog で systemID と defaultKID を通知し、pssh と laURL は
 * 任意である。content key そのものは catalog に載らない。画面では KID と content key の組を入力し、Shaka Player の
 * `drm.clearKeys` と moqt-js の `clearKeys` へ渡す。この module は画面の行入力を
 * その形式へ変換し、形式の誤りを接続の前に見つける。
 * KID と contentProtection の形式は draft-ietf-moq-cmsf-02 §5.2.1 / §5.4 に基づく。
 * 仕様の改訂で変わる可能性がある。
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

/** 動作確認用の ClearKey の KID (UUID 表記) */
export const SAMPLE_CLEAR_KEY_KID = "01234567-89ab-cdef-0123-456789abcdef";

/** 動作確認用の ClearKey の KID を正規化した 32 桁の 16 進数 */
export const SAMPLE_CLEAR_KEY_KID_HEX = "0123456789abcdef0123456789abcdef";

/** 動作確認用の ClearKey の content key (32 桁の 16 進数) */
export const SAMPLE_CLEAR_KEY_KEY = "00112233445566778899aabbccddeeff";

/** 入力欄へ入れる動作確認用の ClearKey の行。本番の鍵には使わない */
export const SAMPLE_CLEAR_KEY_ENTRY: ClearKeyEntry = {
  kid: SAMPLE_CLEAR_KEY_KID,
  key: SAMPLE_CLEAR_KEY_KEY,
};

// 鍵は 16 バイト (32 桁の 16 進数) である。KID の正規化は core の
// normalizeClearKeyId を正本とし、行番号付きのエラーだけをここで付ける。
const SIXTEEN_BYTE_HEX_PATTERN = /^[0-9a-fA-F]{32}$/;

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
  try {
    return normalizeClearKeyId(value);
  } catch {
    throw new Error(
      `invalid ClearKey key ID on row ${rowNumber}: expected 32 hexadecimal digits or a UUID`,
    );
  }
}

/**
 * 画面の入力値から ClearKey の KID を正規化する
 *
 * 空文字列や形式が不正な値は null を返す。入力途中の値をそのまま扱う画面側で、
 * 選択中の KID が現在の行に存在するかを安全に判定するために使う。
 *
 * @param value - 入力された KID (前後の空白を含んでよい)
 * @returns 32 桁の小文字 16 進数、不正なら null
 */
export function normalizeClearKeyKeyId(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "") {
    return null;
  }
  try {
    return normalizeClearKeyId(trimmed);
  } catch {
    return null;
  }
}

/**
 * ClearKey の動作確認用サンプルを入力欄へ入れられるようにする
 *
 * 同じ KID の行が既にあれば、鍵が空のときだけサンプルの鍵を補う。空の行 (KID と鍵の
 * 両方が空) があれば最初の空き行へ入れ、空き行が無ければ末尾へ追加する。サンプル値は
 * 公開されたテスト用の値であり、本番の鍵として使わない。
 */
export function applySampleClearKeyEntry(
  entries: readonly ClearKeyEntry[],
): readonly ClearKeyEntry[] {
  const sampleIndex = entries.findIndex(
    (entry) => normalizeClearKeyKeyId(entry.kid) === SAMPLE_CLEAR_KEY_KID_HEX,
  );
  if (sampleIndex !== -1) {
    const sampleEntry = entries[sampleIndex];
    if (sampleEntry === undefined || sampleEntry.key.trim() !== "") {
      return entries;
    }
    return entries.map((entry, index) =>
      index === sampleIndex ? { ...entry, key: SAMPLE_CLEAR_KEY_KEY } : entry,
    );
  }
  const emptyIndex = entries.findIndex(
    (entry) => entry.kid.trim() === "" && entry.key.trim() === "",
  );
  if (emptyIndex === -1) {
    return [...entries, SAMPLE_CLEAR_KEY_ENTRY];
  }
  return entries.map((entry, index) => (index === emptyIndex ? SAMPLE_CLEAR_KEY_ENTRY : entry));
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
      message: "selected publisher ClearKey KID is not configured",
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
 * 選択中の Publisher KID が ClearKey の残りの行に存在するかを返す
 *
 * 行の削除後に選択を解除してよいか判定する。入力途中の KID や不正な KID は選択と
 * みなさず、正規化した KID が一致する行が残っているときだけ true を返す。
 */
export function isPublisherClearKeyKidPresent(
  selectedKeyId: string,
  entries: readonly ClearKeyEntry[],
): boolean {
  if (selectedKeyId === "") {
    return true;
  }
  const normalizedSelectedKeyId = normalizeClearKeyKeyId(selectedKeyId);
  if (normalizedSelectedKeyId === null) {
    return false;
  }
  return entries.some((entry) => normalizeClearKeyKeyId(entry.kid) === normalizedSelectedKeyId);
}

/** Publisher の暗号化に選べる ClearKey の KID の候補 */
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
