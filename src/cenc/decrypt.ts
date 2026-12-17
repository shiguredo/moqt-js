/**
 * CENC (cenc scheme) の AES-128-CTR 復号
 *
 * ISO/IEC 23001-7:2023 の `cenc` 保護方式だけを扱う。`cenc` は full-sample または
 * subsample の protected 範囲を AES-128-CTR で暗号化し、per-sample IV (8 バイトまたは
 * 16 バイト) を使う。`cbcs` (AES-CBC のパターン暗号と constant IV) はこのモジュールの
 * 対象外である。
 *
 * 仕様根拠:
 * - ISO/IEC 23001-7:2023 4.2 (Common encryption scheme types): `cenc` は AES-CTR の
 *   full-sample / subsample 暗号化である
 * - ISO/IEC 23001-7:2023 9.2 (Initialization vectors): 8 バイトの IV は counter block の
 *   bytes 0..7 にコピーし、bytes 8..15 を 0 にする。16 バイトの IV はそのまま使う
 * - ISO/IEC 23001-7:2023 9.3 (AES-CTR mode counter operation): counter block の下位
 *   8 バイト (bytes 8..15) を 64 bit big-endian のブロックカウンタとして使う
 * - ISO/IEC 23001-7:2023 9.4.2 (Full sample encryption using AES-CTR mode) /
 *   9.5.1 (Subsample encryption definition): full-sample と subsample の暗号化
 * - NIST SP 800-38A F.5.1: CTR-AES128 の既知ベクタ
 *
 * 仕様の節番号や counter の扱いは改訂で変わる可能性がある。subsample の protected 範囲は
 * 連結して 1 本の CTR ストリームとして処理する (moqt-rs の CENC 実装と同じ規則)。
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

/**
 * data 内の protected 範囲 (0 始まりのバイト位置)
 */
interface ProtectedRange {
  readonly start: number;
  readonly end: number;
}

/**
 * CENC の AES-128-CTR 復号用に 16 バイトの鍵を Web Crypto API へ import する
 *
 * `extractable` は false、用途は復号 (`decrypt`) だけにする。鍵長が 16 バイトでない場合や
 * Web Crypto API が利用できない場合は Error を投げる。エラーメッセージには鍵の値を
 * 含めない。
 */
export async function importCencKey(key: Uint8Array): Promise<CryptoKey> {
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
      "decrypt",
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
 * CENC (cenc scheme) の 1 サンプルを AES-128-CTR で復号する
 *
 * `cenc` 専用の API であり、`cbcs` は扱わない。入力の `data` は変更せず、復号結果を
 * 新しい Uint8Array として返す。
 *
 * - `subsamples` が無い、または空なら `data` 全体を protected 範囲として復号する
 * - `subsamples` がある場合は clear 範囲をそのままコピーし、protected 範囲を連結して
 *   1 本の CTR ストリームで復号してから元の位置へ戻す。clear 範囲を挟んでも counter は
 *   戻さず、subsample をまたいで継続する (moqt-rs の CENC 実装と同じ規則)
 * - `subsamples` の合計が `data.length` と一致しない場合、負数・安全でない整数・
 *   加算のオーバーフローがある場合は Error を投げる
 * - エラーメッセージに鍵の値を含めない
 */
export async function decryptCencSample(
  key: CryptoKey,
  data: Uint8Array,
  iv: Uint8Array,
  subsamples?: readonly CencSubsample[],
): Promise<Uint8Array> {
  // 復号するバイトが無くても IV の長さは検証する
  const counter = expandCencIv(iv);
  const ranges =
    subsamples === undefined || subsamples.length === 0
      ? fullSampleRanges(data.length)
      : subsampleProtectedRanges(data.length, subsamples);

  // clear 範囲をそのまま残すため、まず全データをコピーする。入力の data は変更しない。
  const output = new Uint8Array(data.length);
  output.set(data);
  if (ranges.length === 0) {
    // 空のデータや protected が 0 の subsample だけの場合は復号するバイトが無い
    return output;
  }

  // protected 範囲を連結し、1 本の CTR ストリームとして復号する。clear 範囲を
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
  let decryptedBuffer: ArrayBuffer;
  try {
    decryptedBuffer = await subtle.decrypt(
      {
        name: "AES-CTR",
        counter: toWebCryptoBytes(counter),
        length: CTR_COUNTER_LENGTH_BITS,
      },
      key,
      toWebCryptoBytes(protectedBytes),
    );
  } catch (error) {
    throw new Error("failed to decrypt CENC sample with AES-128-CTR", { cause: error });
  }

  // 復号した protected 範囲を元の位置へ書き戻す。clear 範囲は output にコピー済みである。
  const decrypted = new Uint8Array(decryptedBuffer);
  let readOffset = 0;
  for (const range of ranges) {
    const length = range.end - range.start;
    output.set(decrypted.subarray(readOffset, readOffset + length), range.start);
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
