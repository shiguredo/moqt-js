/**
 * CMAF Header 生成で使うバイト列操作
 */

import { CmafError } from "./errors";
import { assertIntegerInRange } from "./validation";

/**
 * 複数の Uint8Array を連結する
 */
export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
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
 * big-endian の整数と ASCII 文字列を順に書き込む writer
 *
 * ISO BMFF の box はフィールドの並び順に意味があるため、1 フィールドごとに
 * 書き込む関数に分け、書き込み順をコード上で保つ。値が書き込める範囲を
 * 超える場合は黙って切り捨てず CmafError を投げる。
 */
export class ByteWriter {
  private readonly parts: Uint8Array[] = [];
  private totalLength = 0;

  private append(bytes: Uint8Array): void {
    this.parts.push(bytes);
    this.totalLength += bytes.length;
  }

  writeUint8(value: number, field: string): void {
    assertIntegerInRange(value, 0, 0xff, field);
    this.append(Uint8Array.of(value));
  }

  writeUint16(value: number, field: string): void {
    assertIntegerInRange(value, 0, 0xffff, field);
    const bytes = new Uint8Array(2);
    new DataView(bytes.buffer).setUint16(0, value, false);
    this.append(bytes);
  }

  writeInt16(value: number, field: string): void {
    assertIntegerInRange(value, -0x8000, 0x7fff, field);
    const bytes = new Uint8Array(2);
    new DataView(bytes.buffer).setInt16(0, value, false);
    this.append(bytes);
  }

  writeUint32(value: number, field: string): void {
    assertIntegerInRange(value, 0, 0xffff_ffff, field);
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value, false);
    this.append(bytes);
  }

  writeZeros(count: number): void {
    assertIntegerInRange(count, 0, 0xffff_ffff, "zero fill length");
    this.append(new Uint8Array(count));
  }

  writeBytes(bytes: Uint8Array): void {
    this.append(bytes);
  }

  writeFourCC(fourCC: string, field: string): void {
    if (fourCC.length !== 4) {
      throw new CmafError(
        `invalid ${field}: expected a 4-character FourCC, got "${fourCC}" (${fourCC.length} characters)`,
      );
    }
    const bytes = new Uint8Array(4);
    for (let index = 0; index < 4; index++) {
      const code = fourCC.charCodeAt(index);
      if (code > 0x7f) {
        throw new CmafError(`invalid ${field}: expected an ASCII FourCC, got "${fourCC}"`);
      }
      bytes[index] = code;
    }
    this.append(bytes);
  }

  writeAscii(text: string, field: string): void {
    const bytes = new Uint8Array(text.length);
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index);
      if (code > 0x7f) {
        throw new CmafError(`invalid ${field}: expected ASCII text, got "${text}"`);
      }
      bytes[index] = code;
    }
    this.append(bytes);
  }

  toUint8Array(): Uint8Array {
    return concatBytes(this.parts);
  }
}

/**
 * 4 文字の box type と payload から ISO BMFF box を組み立てる
 *
 * 8 バイトの box header (size と type) を先頭に付ける。size は 32 bit に
 * 収まる必要がある。
 */
export function makeBox(type: string, payload: Uint8Array): Uint8Array {
  const size = 8 + payload.length;
  if (size > 0xffff_ffff) {
    throw new CmafError(`invalid ISO BMFF box '${type}': size ${size} exceeds 4294967295`);
  }
  const writer = new ByteWriter();
  writer.writeUint32(size, `ISO BMFF box '${type}' size`);
  writer.writeFourCC(type, `ISO BMFF box '${type}' type`);
  writer.writeBytes(payload);
  return writer.toUint8Array();
}

/**
 * FullBox (version と flags を持つ box) を組み立てる
 *
 * ISO/IEC 14496-12: FullBox は box header の直後に 1 バイトの version と
 * 3 バイトの flags を big-endian で持つ。
 */
export function makeFullBox(
  type: string,
  version: number,
  flags: number,
  payload: Uint8Array,
): Uint8Array {
  assertIntegerInRange(version, 0, 0xff, `ISO BMFF full box '${type}' version`);
  assertIntegerInRange(flags, 0, 0xff_ffff, `ISO BMFF full box '${type}' flags`);
  const header = new ByteWriter();
  header.writeUint8(version, `${type} version`);
  header.writeUint8((flags >>> 16) & 0xff, `${type} flags`);
  header.writeUint8((flags >>> 8) & 0xff, `${type} flags`);
  header.writeUint8(flags & 0xff, `${type} flags`);
  return makeBox(type, concatBytes([header.toUint8Array(), payload]));
}
