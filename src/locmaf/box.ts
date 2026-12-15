/**
 * LOCMAF で扱う ISO BMFF box の検証と組み立て
 */

import { MAX_BOX_SIZE, MAX_GEN_BOX_SIZE } from "./constants";
import {
  concatUint8Arrays,
  fourCCToBytes,
  fourCCToString,
  readUint32BigEndian,
  uint32ToBigEndian,
} from "./bytes";
import { LocmafCodecError } from "./errors";
import type { LocmafGenBox } from "./types";

/** uuid box の usertype の長さ */
const UUID_USERTYPE_LENGTH = 16;

/**
 * genBox の構造とサイズを検証する
 *
 * draft-einarsson-moq-locmaf-02 §8: box_name は 4 バイト、box_size は box_name と
 * payload の合計で 4 + payload 長。uuid box は payload の先頭に 16 バイトの
 * usertype を持つ (§8.1)。box_size は 32 bit の ISO BMFF box に収まる必要がある。
 */
export function validateGenBox(genBox: LocmafGenBox): void {
  fourCCToBytes(genBox.boxName, "genBox");
  const boxSize = 4 + genBox.payload.length;
  if (boxSize > MAX_GEN_BOX_SIZE) {
    throw new LocmafCodecError(
      `invalid genBox '${genBox.boxName}': box_size ${boxSize} exceeds ${MAX_GEN_BOX_SIZE}`,
    );
  }
  if (genBox.boxName === "uuid" && genBox.payload.length < UUID_USERTYPE_LENGTH) {
    throw new LocmafCodecError(
      `invalid genBox 'uuid': payload must contain a ${UUID_USERTYPE_LENGTH}-byte usertype, got ${genBox.payload.length} bytes`,
    );
  }
}

/**
 * rawBoxes の箱列を検証する
 *
 * draft-einarsson-moq-locmaf-02 §9: 1 つ以上の完全な ISO BMFF box が連結され、
 * 各 box の size が 8 以上で、box 列の合計が渡されたバイト列と一致しなければ
 * ならない。ISO の size escape (0 / 1) は受け付けない。uuid box は
 * 16 バイトの usertype を含む必要がある (§9.1)。
 */
export function validateRawBoxes(boxes: Uint8Array): void {
  if (boxes.length === 0) {
    throw new LocmafCodecError("rawBoxes carries no boxes");
  }
  let offset = 0;
  while (offset < boxes.length) {
    const remaining = boxes.length - offset;
    if (remaining < 8) {
      throw new LocmafCodecError(
        `invalid rawBoxes: remaining ${remaining} bytes at offset ${offset} cannot contain an ISO BMFF box header`,
      );
    }
    const boxSize = readUint32BigEndian(boxes, offset);
    if (boxSize === 0 || boxSize === 1) {
      throw new LocmafCodecError(
        `invalid rawBoxes: ISO BMFF box size ${boxSize} at offset ${offset} is a size escape and is not allowed`,
      );
    }
    if (boxSize < 8) {
      throw new LocmafCodecError(
        `invalid rawBoxes: ISO BMFF box size ${boxSize} at offset ${offset} must be at least 8`,
      );
    }
    if (boxSize > remaining) {
      throw new LocmafCodecError(
        `invalid rawBoxes: ISO BMFF box size ${boxSize} at offset ${offset} exceeds remaining ${remaining} bytes`,
      );
    }
    const boxName = fourCCToString(boxes.subarray(offset + 4, offset + 8));
    if (boxName === "uuid" && boxSize < 8 + UUID_USERTYPE_LENGTH) {
      throw new LocmafCodecError(
        `invalid rawBoxes: uuid box at offset ${offset} has size ${boxSize}, which is shorter than the ${8 + UUID_USERTYPE_LENGTH}-byte header`,
      );
    }
    offset += boxSize;
  }
}

/**
 * 4 文字の box_name と payload から ISO BMFF box を組み立てる
 *
 * 8 バイトの box header (size と type) を先頭に付ける。size は 32 bit に
 * 収まることを確認する。
 */
export function makeBox(boxName: string, payload: Uint8Array): Uint8Array {
  const boxSize = 8 + payload.length;
  if (boxSize > MAX_BOX_SIZE) {
    throw new LocmafCodecError(`ISO BMFF box '${boxName}' size ${boxSize} exceeds ${MAX_BOX_SIZE}`);
  }
  return concatUint8Arrays([
    uint32ToBigEndian(boxSize),
    fourCCToBytes(boxName, "ISO BMFF box"),
    payload,
  ]);
}
