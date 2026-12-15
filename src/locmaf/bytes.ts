/**
 * LOCMAF の解析と再構成で使うバイト列操作
 */

import { LocmafCodecError } from "./errors";

/**
 * 複数の Uint8Array を連結する
 *
 * 連結後の長さは呼び出し側が保証する。呼び出し側は事前に LOCMAF の上限を
 * 検証している。
 */
export function concatUint8Arrays(parts: readonly Uint8Array[]): Uint8Array {
  let totalLength = 0;
  for (const part of parts) {
    totalLength += part.length;
  }
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

/**
 * Uint8Array 群の合計長を返す
 */
export function totalUint8ArrayLength(parts: readonly Uint8Array[]): number {
  let totalLength = 0;
  for (const part of parts) {
    totalLength += part.length;
  }
  return totalLength;
}

/**
 * 16 bit の符号なし整数を big-endian の 2 バイトにする
 */
export function uint16ToBigEndian(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new LocmafCodecError(`value does not fit in uint16: ${value}`);
  }
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, value, false);
  return bytes;
}

/**
 * 32 bit の符号なし整数を big-endian の 4 バイトにする
 */
export function uint32ToBigEndian(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new LocmafCodecError(`value does not fit in uint32: ${value}`);
  }
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}

/**
 * 64 bit の符号なし整数を big-endian の 8 バイトにする
 */
export function uint64ToBigEndian(value: bigint): Uint8Array {
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) {
    throw new LocmafCodecError(`value does not fit in uint64: ${value}`);
  }
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, false);
  return bytes;
}

/**
 * big-endian の 4 バイトを 32 bit の符号なし整数として読む
 *
 * 範囲外を読む場合は LocmafCodecError を投げる。
 */
export function readUint32BigEndian(data: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 4 > data.length) {
    throw new LocmafCodecError(
      `cannot read uint32 at offset ${offset}: only ${data.length} bytes are available`,
    );
  }
  return new DataView(data.buffer, data.byteOffset + offset, 4).getUint32(0, false);
}

/**
 * Uint8Array の指定位置に 32 bit の符号なし整数を big-endian で書く
 */
export function writeUint32BigEndian(data: Uint8Array, offset: number, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new LocmafCodecError(`value does not fit in uint32: ${value}`);
  }
  if (offset < 0 || offset + 4 > data.length) {
    throw new LocmafCodecError(
      `cannot write uint32 at offset ${offset}: only ${data.length} bytes are available`,
    );
  }
  new DataView(data.buffer, data.byteOffset + offset, 4).setUint32(0, value, false);
}

/**
 * 4 バイトの FourCC を文字列にする
 */
export function fourCCToString(bytes: Uint8Array): string {
  if (bytes.length !== 4) {
    throw new LocmafCodecError(`invalid FourCC length: ${bytes.length}, expected 4`);
  }
  return String.fromCharCode(...bytes);
}

/**
 * 4 文字の FourCC を 4 バイトにする
 *
 * LOCMAF の box_name は ISO BMFF の 4 バイトである。JavaScript の文字列では
 * 1 文字が 1 バイトを超える場合があるため、各文字が 0x00〜0xFF であることを
 * 確認する。
 */
export function fourCCToBytes(name: string, context: string): Uint8Array {
  if (name.length !== 4) {
    throw new LocmafCodecError(
      `invalid ${context}: box name '${name}' must be 4 characters, got ${name.length}`,
    );
  }
  const bytes = new Uint8Array(4);
  for (let index = 0; index < 4; index++) {
    const code = name.charCodeAt(index);
    if (!Number.isInteger(code) || code > 0xff) {
      throw new LocmafCodecError(
        `invalid ${context}: box name '${name}' contains a non-byte character at index ${index}`,
      );
    }
    bytes[index] = code;
  }
  return bytes;
}
