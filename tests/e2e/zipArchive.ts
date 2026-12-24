import type { Download } from "@playwright/test";

/** ZIP の中央ディレクトリの終端のシグネチャ */
const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;

/** ZIP の中央ディレクトリのエントリーのシグネチャ */
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;

/** ZIP のローカルファイルヘッダーのシグネチャ */
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;

/** ZIP の EOCD (中央ディレクトリの終端) のうち、コメント以外のバイト数 */
const END_OF_CENTRAL_DIRECTORY_SIZE = 22;

/** ZIP のコメントの最大のバイト数 */
const MAXIMUM_COMMENT_LENGTH = 0xffff;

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

/** ダウンロードしたファイルのバイト列をすべて読む */
export async function readDownloadBytes(download: Download): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const stream = await download.createReadStream();
  for await (const chunk of stream) {
    chunks.push(Uint8Array.from(chunk));
  }
  const length = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * 無圧縮で作られた ZIP を読み、エントリーのパスからバイト列への対応を返す
 *
 * ダウンロードした ZIP の検証に使う。圧縮方式が無圧縮 (stored) でないエントリーが
 * あれば失敗させる。ZIP64 と暗号化には対応していない。
 */
export function readStoredZipEntries(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minimumEndOffset = Math.max(
    0,
    bytes.byteLength - END_OF_CENTRAL_DIRECTORY_SIZE - MAXIMUM_COMMENT_LENGTH,
  );
  let endOffset = -1;
  for (
    let offset = bytes.byteLength - END_OF_CENTRAL_DIRECTORY_SIZE;
    offset >= minimumEndOffset;
    offset -= 1
  ) {
    if (view.getUint32(offset, true) === END_OF_CENTRAL_DIRECTORY_SIGNATURE) {
      endOffset = offset;
      break;
    }
  }
  if (endOffset < 0) {
    throw new Error("ZIP の中央ディレクトリの終端が見つからない");
  }
  const entryCount = view.getUint16(endOffset + 10, true);
  const centralDirectoryOffset = view.getUint32(endOffset + 16, true);
  const decoder = new TextDecoder();
  const entries = new Map<string, Uint8Array>();
  let offset = centralDirectoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (view.getUint32(offset, true) !== CENTRAL_DIRECTORY_SIGNATURE) {
      throw new Error(`ZIP の中央ディレクトリのエントリーが壊れている: offset=${offset}`);
    }
    const compressionMethod = view.getUint16(offset + 10, true);
    if (compressionMethod !== 0) {
      throw new Error(`ZIP のエントリーが無圧縮ではない: compressionMethod=${compressionMethod}`);
    }
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const expectedCrc32 = view.getUint32(offset + 16, true);
    if (compressedSize !== uncompressedSize) {
      throw new Error(
        `無圧縮のエントリーのサイズが一致しない: compressed=${compressedSize}, uncompressed=${uncompressedSize}`,
      );
    }
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    if (view.getUint32(localHeaderOffset, true) !== LOCAL_FILE_HEADER_SIGNATURE) {
      throw new Error(`ZIP のローカルファイルヘッダーが壊れている: path=${name}`);
    }
    const localNameLength = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLength = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + uncompressedSize > bytes.byteLength) {
      throw new Error(`ZIP のエントリーのデータがファイルの外にある: path=${name}`);
    }
    const data = bytes.slice(dataStart, dataStart + uncompressedSize);
    if (crc32(data) !== expectedCrc32) {
      throw new Error(`ZIP のエントリーの CRC-32 が一致しない: path=${name}`);
    }
    entries.set(name, data);
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}
