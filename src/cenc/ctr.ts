/**
 * CENC (cenc scheme) の AES-128-CTR 変換
 *
 * 暗号化と復号で、counter block の展開・subsample の protected 範囲の組み立て・
 * Web Crypto API の呼び出しを共有する。
 *
 * 仕様根拠:
 * - ISO/IEC 23001-7:2023 4.2 (Common encryption scheme types): `cenc` は AES-CTR の
 *   full-sample / subsample 暗号化である
 * - ISO/IEC 23001-7:2023 9.2 (Initialization vectors): 8 バイトの IV は counter block の
 *   bytes 0..7 にコピーし、bytes 8..15 を 0 にする。16 バイトの IV はそのまま使う
 * - ISO/IEC 23001-7:2023 9.3 (AES-CTR mode counter operation): counter block の下位
 *   8 バイト (bytes 8..15) を 64 bit big-endian のブロックカウンタとして使う
 * - ISO/IEC 23001-7:2023 9.4.2 (Full sample encryption using AES-CTR mode) /
 *   9.5.1 (Definition): full-sample と subsample の暗号化
 *
 * 仕様の節番号や counter の扱いは改訂で変わる可能性がある。subsample の protected 範囲は
 * 論理的に連続した 1 本の CTR ストリームとして処理する (ISO/IEC 23001-7:2023 §9.3 /
 * §9.5.1)。
 */

/** CENC の per-sample IV 長として受け付ける短い方のバイト数 (ISO/IEC 23001-7:2023 9.2) */
const SHORT_IV_LENGTH = 8;

/** AES-128 の鍵長 (バイト) */
const AES_128_KEY_LENGTH = 16;

/** CENC の 16 バイト IV と counter block の長さ (バイト) */
const COUNTER_BLOCK_LENGTH = 16;

/**
 * Web Crypto の AES-CTR でカウンタとして使う下位ビット数
 *
 * 64 にすると counter block の下位 8 バイトだけがブロックカウンタとしてインクリメントされ、
 * 上位 8 バイトは固定された nonce になる (ISO/IEC 23001-7:2023 9.3)。
 */
const CTR_COUNTER_LENGTH_BITS = 64;

/**
 * CENC の 1 subsample 分の clear / protected バイト数
 *
 * ISO/IEC 23001-7:2023 9.5.1 の subsample エントリ (BytesOfClearData /
 * BytesOfProtectedData) に対応する。
 */
export interface CencSubsample {
  /** この subsample の先頭にある clear データのバイト数 */
  readonly clearBytes: number;
  /** clear データに続く protected データのバイト数 */
  readonly protectedBytes: number;
}

/** data 内の protected 範囲 (0 始まりのバイト位置) */
interface ProtectedRange {
  readonly start: number;
  readonly end: number;
}

/** CENC の変換種別 */
export type CencOperation = "encrypt" | "decrypt";

/**
 * CENC の AES-128-CTR 用に 16 バイトの鍵を Web Crypto API へ import する
 *
 * `extractable` は false にする。用途は呼び出し側が決める。鍵長が 16 バイトでない場合や
 * Web Crypto API が利用できない場合は Error を投げる。エラーメッセージには鍵の値を
 * 含めない。
 */
export async function importAesCtrKey(
  key: Uint8Array,
  usages: readonly KeyUsage[],
): Promise<CryptoKey> {
  if (key.length !== AES_128_KEY_LENGTH) {
    throw new Error(
      `invalid CENC key length: expected ${AES_128_KEY_LENGTH} bytes, got ${key.length}`,
    );
  }
  const subtle = getSubtle();
  try {
    // raw の 16 バイト鍵を AES-CTR として import すると、Web Crypto API は
    // 鍵長から AES-128-CTR を選ぶ
    return await subtle.importKey("raw", toWebCryptoBytes(key), { name: "AES-CTR" }, false, [
      ...usages,
    ]);
  } catch (error) {
    throw new Error("failed to import CENC key for AES-128-CTR", { cause: error });
  }
}

/**
 * CENC の per-sample IV を 16 バイトの counter block へ展開する
 *
 * 8 バイトの IV は先頭 8 バイトへコピーし、残りの 8 バイトを 0 にする
 * (ISO/IEC 23001-7:2023 9.2)。16 バイトの IV はそのままコピーする。
 * 入力の IV は変更せず、8 バイトまたは 16 バイト以外は Error を投げる。
 */
export function expandCencIv(iv: Uint8Array): Uint8Array {
  if (iv.length === SHORT_IV_LENGTH) {
    const counter = new Uint8Array(COUNTER_BLOCK_LENGTH);
    counter.set(iv, 0);
    return counter;
  }
  if (iv.length === COUNTER_BLOCK_LENGTH) {
    return iv.slice();
  }
  throw new Error(
    `invalid CENC IV length: expected ${SHORT_IV_LENGTH} or ${COUNTER_BLOCK_LENGTH} bytes, got ${iv.length}`,
  );
}

/**
 * CENC (cenc scheme) の 1 サンプルを AES-128-CTR で暗号化または復号する
 *
 * `cenc` 専用の API であり、`cbcs` は扱わない。入力の `data` は変更せず、変換結果を
 * 新しい Uint8Array として返す。
 *
 * - `subsamples` が無い、または空なら `data` 全体を protected 範囲として変換する
 * - `subsamples` がある場合は clear 範囲をそのままコピーし、protected 範囲を連結して
 *   1 本の CTR ストリームで変換してから元の位置へ戻す。clear 範囲を挟んでも counter は
 *   戻さず、subsample をまたいで継続する (ISO/IEC 23001-7:2023 §9.3 / §9.5.1)
 * - `subsamples` の合計が `data.length` と一致しない場合、負数・安全でない整数・
 *   加算のオーバーフローがある場合は Error を投げる
 * - エラーメッセージに鍵の値を含めない
 */
export async function transformCencSample(
  key: CryptoKey,
  data: Uint8Array,
  iv: Uint8Array,
  subsamples: readonly CencSubsample[] | undefined,
  operation: CencOperation,
): Promise<Uint8Array> {
  // 変換するバイトが無くても IV の長さは検証する
  const counter = expandCencIv(iv);
  const ranges =
    subsamples === undefined || subsamples.length === 0
      ? fullSampleRanges(data.length)
      : subsampleProtectedRanges(data.length, subsamples);

  // clear 範囲をそのまま残すため、まず全データをコピーする。入力の data は変更しない。
  const output = new Uint8Array(data.length);
  output.set(data);
  if (ranges.length === 0) {
    // 空のデータや protected が 0 の subsample だけの場合は変換するバイトが無い
    return output;
  }

  // protected 範囲を連結し、1 本の CTR ストリームとして変換する。clear 範囲を
  // 挟んでも counter を戻さないため、subsample ごとに分けずに連結する。
  let protectedLength = 0;
  for (const range of ranges) {
    protectedLength += range.end - range.start;
  }
  const protectedBytes = new Uint8Array(protectedLength);
  let writeOffset = 0;
  for (const range of ranges) {
    const length = range.end - range.start;
    protectedBytes.set(data.subarray(range.start, range.end), writeOffset);
    writeOffset += length;
  }

  const subtle = getSubtle();
  const algorithm: AesCtrParams = {
    name: "AES-CTR",
    counter: toWebCryptoBytes(counter),
    length: CTR_COUNTER_LENGTH_BITS,
  };
  const input = toWebCryptoBytes(protectedBytes);
  let transformedBuffer: ArrayBuffer;
  try {
    transformedBuffer =
      operation === "encrypt"
        ? await subtle.encrypt(algorithm, key, input)
        : await subtle.decrypt(algorithm, key, input);
  } catch (error) {
    throw new Error(`failed to ${operation} CENC sample with AES-128-CTR`, { cause: error });
  }

  // 変換した protected 範囲を元の位置へ書き戻す。clear 範囲は output にコピー済みである。
  const transformed = new Uint8Array(transformedBuffer);
  let readOffset = 0;
  for (const range of ranges) {
    const length = range.end - range.start;
    output.set(transformed.subarray(readOffset, readOffset + length), range.start);
    readOffset += length;
  }
  return output;
}

/**
 * Web Crypto API の SubtleCrypto を取り出す
 *
 * モジュール読み込み時ではなく呼び出し時に参照する (SSR など `crypto` が
 * 無い環境でもこのモジュールを読み込めるようにするため)。
 */
function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined) {
    throw new Error("Web Crypto API is unavailable: globalThis.crypto.subtle is not defined");
  }
  return subtle;
}

/**
 * Web Crypto API へ渡すバイト列を作る
 *
 * Web Crypto API の型は ArrayBuffer 裏付けのビューを要求する。Uint8Array は
 * SharedArrayBuffer を裏付けに持つこともあるため、内容をコピーして
 * ArrayBuffer 裏付けのビューにする。
 */
function toWebCryptoBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy;
}

/**
 * subsample が無い場合の protected 範囲を返す
 *
 * 空のデータには protected 範囲が無いので空配列を返す。
 */
function fullSampleRanges(dataLength: number): ProtectedRange[] {
  if (dataLength === 0) {
    return [];
  }
  return [{ start: 0, end: dataLength }];
}

/**
 * subsample の並びを検証し、protected 範囲の一覧を返す
 *
 * 各 subsample の clear / protected の値は非負の安全な整数でなければならず、合計は
 * データ長と一致しなければならない。加算が安全な整数の範囲を超える場合も Error にする。
 * protected が 0 の subsample は範囲を作らず clear として残す。
 */
function subsampleProtectedRanges(
  dataLength: number,
  subsamples: readonly CencSubsample[],
): ProtectedRange[] {
  const ranges: ProtectedRange[] = [];
  let offset = 0;
  for (const [index, subsample] of subsamples.entries()) {
    const clearBytes = requireSubsampleBytes(subsample.clearBytes, index, "clearBytes");
    const protectedBytes = requireSubsampleBytes(subsample.protectedBytes, index, "protectedBytes");
    // ISO/IEC 23001-7 §9.5.1: 各 Subsample は clear と protected の片方だけが 0 バイトで
    // あってよく、両方が 0 バイトのエントリは許されない。
    if (clearBytes === 0 && protectedBytes === 0) {
      throw new Error(
        `invalid CENC subsample at index ${index}: clearBytes and protectedBytes must not both be zero`,
      );
    }
    const clearEnd = addSubsampleBytes(offset, clearBytes, index);
    const protectedEnd = addSubsampleBytes(clearEnd, protectedBytes, index);
    if (protectedBytes > 0) {
      ranges.push({ start: clearEnd, end: protectedEnd });
    }
    offset = protectedEnd;
  }
  if (offset !== dataLength) {
    throw new Error(
      `invalid CENC subsamples: total bytes ${offset} does not match data length ${dataLength}`,
    );
  }
  return ranges;
}

/**
 * subsample のバイト数が非負の安全な整数であることを検証する
 */
function requireSubsampleBytes(value: number, index: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `invalid CENC subsample at index ${index}: ${field} must be a non-negative safe integer, got ${value}`,
    );
  }
  return value;
}

/**
 * subsample のバイト数の合計をオーバーフローを検出しながら加算する
 */
function addSubsampleBytes(offset: number, value: number, index: number): number {
  if (offset > Number.MAX_SAFE_INTEGER - value) {
    throw new Error(
      `invalid CENC subsample at index ${index}: byte total ${offset} + ${value} exceeds the safe integer limit ${Number.MAX_SAFE_INTEGER}`,
    );
  }
  return offset + value;
}
