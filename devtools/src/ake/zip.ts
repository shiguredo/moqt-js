/**
 * 無圧縮 ZIP を組み立てる
 *
 * すべてのエントリーを無圧縮 (stored) で格納し、ローカルファイルヘッダー、中央ディレクトリ、
 * 終端レコードを持つ ZIP を 1 つのバイト列にする。UTF-8 のファイル名を使う。
 *
 * 根拠: PKWARE APPNOTE.TXT の "4.3.7 Local file header"、"4.3.12 Central directory
 * structure"、"4.3.16 End of central directory record"。仕様は改訂される可能性がある。
 */

/** ローカルファイルヘッダーのシグネチャ */
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;

/** 中央ディレクトリのエントリーのシグネチャ */
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;

/** 中央ディレクトリの終端のシグネチャ */
const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;

/** ローカルファイルヘッダーの長さ (可変部分を除く) */
const LOCAL_FILE_HEADER_SIZE = 30;

/** 中央ディレクトリのエントリーの長さ (可変部分を除く) */
const CENTRAL_DIRECTORY_ENTRY_SIZE = 46;

/** 中央ディレクトリの終端の長さ (コメントを除く) */
const END_OF_CENTRAL_DIRECTORY_SIZE = 22;

/** この実装が扱う ZIP のバージョン (2.0) */
const ZIP_VERSION = 20;

/** UTF-8 のファイル名を使うことを示す一般目的ビットフラグ */
const UTF8_FILE_NAME_FLAG = 0x0800;

/** 無圧縮であることを示す圧縮方式 */
const STORED_COMPRESSION_METHOD = 0;

/** DOS の最小の日付 (1980-01-01) */
const DOS_DATE_1980_01_01 = 0x0021;

/** CRC-32 の計算に使う表 */
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < table.length; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

/** CRC-32 を計算する */
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    const tableValue = CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0;
    crc = tableValue ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 書き出すエントリーの準備 */
interface PreparedZipEntry {
  readonly name: Uint8Array;
  readonly bytes: Uint8Array;
  readonly crc: number;
  readonly localHeaderOffset: number;
}

/** 16 ビットをリトルエンディアンで書く */
function writeUint16(view: DataView, offset: number, value: number): void {
  view.setUint16(offset, value, true);
}

/** 32 ビットをリトルエンディアンで書く */
function writeUint32(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value, true);
}

/**
 * エントリーを無圧縮 ZIP にまとめる
 *
 * @param entries - ZIP に入れるファイルのパスと内容。パスの昇順に並べて書き出す
 */
export function createStoredZip(entries: ReadonlyMap<string, Uint8Array>): Uint8Array {
  const encoder = new TextEncoder();
  if (entries.size > 0xffff) {
    throw new Error(`zip has too many entries: count=${entries.size}`);
  }
  const sortedEntries = [...entries.entries()].sort(([left], [right]) => left.localeCompare(right));
  const prepared: PreparedZipEntry[] = [];
  let localOffset = 0;
  let centralDirectorySize = 0;
  for (const [path, bytes] of sortedEntries) {
    if (bytes.byteLength > 0xffffffff) {
      throw new Error(`zip entry is too large: path=${path}, size=${bytes.byteLength}`);
    }
    const name = encoder.encode(path);
    if (name.byteLength > 0xffff) {
      throw new Error(`zip entry path is too long: path=${path}`);
    }
    const localSize = LOCAL_FILE_HEADER_SIZE + name.byteLength + bytes.byteLength;
    if (localOffset + localSize > 0xffffffff) {
      throw new Error(`zip archive is too large: path=${path}`);
    }
    prepared.push({
      name,
      bytes,
      crc: crc32(bytes),
      localHeaderOffset: localOffset,
    });
    localOffset += localSize;
    centralDirectorySize += CENTRAL_DIRECTORY_ENTRY_SIZE + name.byteLength;
  }
  if (localOffset + centralDirectorySize + END_OF_CENTRAL_DIRECTORY_SIZE > 0xffffffff) {
    throw new Error("zip archive is too large");
  }
  const centralDirectoryOffset = localOffset;
  const zipBytes = new Uint8Array(
    centralDirectoryOffset + centralDirectorySize + END_OF_CENTRAL_DIRECTORY_SIZE,
  );
  const view = new DataView(zipBytes.buffer);
  for (const entry of prepared) {
    let offset = entry.localHeaderOffset;
    writeUint32(view, offset, LOCAL_FILE_HEADER_SIGNATURE);
    writeUint16(view, offset + 4, ZIP_VERSION);
    writeUint16(view, offset + 6, UTF8_FILE_NAME_FLAG);
    writeUint16(view, offset + 8, STORED_COMPRESSION_METHOD);
    writeUint16(view, offset + 10, 0);
    writeUint16(view, offset + 12, DOS_DATE_1980_01_01);
    writeUint32(view, offset + 14, entry.crc);
    writeUint32(view, offset + 18, entry.bytes.byteLength);
    writeUint32(view, offset + 22, entry.bytes.byteLength);
    writeUint16(view, offset + 26, entry.name.byteLength);
    writeUint16(view, offset + 28, 0);
    offset += LOCAL_FILE_HEADER_SIZE;
    zipBytes.set(entry.name, offset);
    offset += entry.name.byteLength;
    zipBytes.set(entry.bytes, offset);
  }
  let offset = centralDirectoryOffset;
  for (const entry of prepared) {
    writeUint32(view, offset, CENTRAL_DIRECTORY_SIGNATURE);
    writeUint16(view, offset + 4, ZIP_VERSION);
    writeUint16(view, offset + 6, ZIP_VERSION);
    writeUint16(view, offset + 8, UTF8_FILE_NAME_FLAG);
    writeUint16(view, offset + 10, STORED_COMPRESSION_METHOD);
    writeUint16(view, offset + 12, 0);
    writeUint16(view, offset + 14, DOS_DATE_1980_01_01);
    writeUint32(view, offset + 16, entry.crc);
    writeUint32(view, offset + 20, entry.bytes.byteLength);
    writeUint32(view, offset + 24, entry.bytes.byteLength);
    writeUint16(view, offset + 28, entry.name.byteLength);
    writeUint16(view, offset + 30, 0);
    writeUint16(view, offset + 32, 0);
    writeUint16(view, offset + 34, 0);
    writeUint16(view, offset + 36, 0);
    writeUint32(view, offset + 38, 0);
    writeUint32(view, offset + 42, entry.localHeaderOffset);
    offset += CENTRAL_DIRECTORY_ENTRY_SIZE;
    zipBytes.set(entry.name, offset);
    offset += entry.name.byteLength;
  }
  writeUint32(view, offset, END_OF_CENTRAL_DIRECTORY_SIGNATURE);
  writeUint16(view, offset + 4, 0);
  writeUint16(view, offset + 6, 0);
  writeUint16(view, offset + 8, prepared.length);
  writeUint16(view, offset + 10, prepared.length);
  writeUint32(view, offset + 12, centralDirectorySize);
  writeUint32(view, offset + 16, centralDirectoryOffset);
  writeUint16(view, offset + 20, 0);
  return zipBytes;
}
