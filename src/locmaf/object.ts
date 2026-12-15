/**
 * LOCMAF Object payload の要素列と locmafHeader の解析
 *
 * draft-einarsson-moq-locmaf-02 §7〜§10。parse は副作用を持たず、
 * 入力の payload は変更しない。
 */

import { decodeVarint } from "../varint";
import { fourCCToString } from "./bytes";
import { LocmafElementType, LocmafFieldId, MAX_GEN_BOX_SIZE } from "./constants";
import { LocmafCodecError } from "./errors";
import { validateGenBox, validateRawBoxes } from "./box";
import type {
  LocmafGenBox,
  LocmafHeader,
  LocmafHeaderField,
  LocmafHeaderFieldValue,
  LocmafHeaderKind,
  LocmafObject,
} from "./types";

/** 入力バイト列を読む位置 */
interface Cursor {
  offset: number;
}

/**
 * 可変長整数を 1 つ読み、カーソルを進める
 *
 * 入力が途中で終わっている場合は `decodeVarint` の IncompleteDataError を
 * そのまま伝播させる。公開 API の decodeObject が ProtocolViolationError に変換する。
 */
function readVarint(data: Uint8Array, cursor: Cursor): bigint {
  const [value, consumed] = decodeVarint(data, cursor.offset);
  cursor.offset += consumed;
  return value;
}

/**
 * vi64 の長さを、残りのバイト数に収まる JavaScript の数値へ変換する
 *
 * 長さのフィールドは符号なし 64 bit だが、実際に参照する配列の長さは
 * Number.MAX_SAFE_INTEGER と残りバイト数の両方に収まらなければならない。
 */
function checkedLength(value: bigint, remaining: number, context: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new LocmafCodecError(`invalid ${context}: length ${value} exceeds the supported range`);
  }
  if (value > BigInt(remaining)) {
    throw new LocmafCodecError(
      `invalid ${context}: length ${value} exceeds remaining ${remaining} bytes`,
    );
  }
  return Number(value);
}

/**
 * zigzag 符号化された vi64 を符号付き 64 bit の値へ戻す
 *
 * LOCMAF の署名付き field は draft-einarsson-moq-locmaf-02 §7.3 の
 * zigzag 符号化を使う。
 */
function zigzagDecode(value: bigint): bigint {
  return (value >> 1n) ^ -(value & 1n);
}

/**
 * 符号なし vi64 の列を読む
 */
function decodeUnsignedList(bytes: Uint8Array): bigint[] {
  const values: bigint[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const [value, consumed] = decodeVarint(bytes, offset);
    offset += consumed;
    values.push(value);
  }
  return values;
}

/**
 * zigzag 符号化された vi64 の列を読む
 */
function decodeSignedList(bytes: Uint8Array): bigint[] {
  const values: bigint[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const [value, consumed] = decodeVarint(bytes, offset);
    offset += consumed;
    values.push(zigzagDecode(value));
  }
  return values;
}

/**
 * genBox 要素を 1 つ読み、カーソルを進める
 *
 * draft-einarsson-moq-locmaf-02 §8: `box_size` は box_name 4 バイトと payload の
 * 合計。`box_size < 4` と、再構成後の ISO box が 32 bit に収まらない場合は拒否する。
 */
function parseGenBox(payload: Uint8Array, cursor: Cursor): LocmafGenBox {
  const boxSizeValue = readVarint(payload, cursor);
  if (boxSizeValue < 4n) {
    throw new LocmafCodecError(`invalid genBox box_size: ${boxSizeValue} must be at least 4`);
  }
  if (boxSizeValue > BigInt(MAX_GEN_BOX_SIZE)) {
    throw new LocmafCodecError(
      `invalid genBox box_size: ${boxSizeValue} exceeds ${MAX_GEN_BOX_SIZE}`,
    );
  }
  const boxSize = checkedLength(boxSizeValue, payload.length - cursor.offset, "genBox box_size");
  const boxName = fourCCToString(payload.subarray(cursor.offset, cursor.offset + 4));
  cursor.offset += 4;
  const payloadLength = boxSize - 4;
  const boxPayload = payload.slice(cursor.offset, cursor.offset + payloadLength);
  cursor.offset += payloadLength;
  const genBox: LocmafGenBox = { boxName, payload: boxPayload };
  validateGenBox(genBox);
  return genBox;
}

/**
 * 既知の偶数 field ID か
 */
function isKnownEvenField(id: bigint): boolean {
  return (
    id === LocmafFieldId.TFHD_SAMPLE_DESCRIPTION_INDEX ||
    id === LocmafFieldId.TFHD_DEFAULT_SAMPLE_DURATION ||
    id === LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE ||
    id === LocmafFieldId.TFHD_DEFAULT_SAMPLE_FLAGS ||
    id === LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME ||
    id === LocmafFieldId.TRUN_FIRST_SAMPLE_FLAGS ||
    id === LocmafFieldId.TRUN_SAMPLE_COUNT ||
    id === LocmafFieldId.SENC_PER_SAMPLE_IV_SIZE ||
    id === LocmafFieldId.MFHD_SEQUENCE_NUMBER ||
    id === LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP
  );
}

/**
 * 既知の奇数 field ID か
 */
function isKnownOddField(id: bigint): boolean {
  return (
    id === LocmafFieldId.TRUN_SAMPLE_SIZES ||
    id === LocmafFieldId.TRUN_SAMPLE_DURATIONS ||
    id === LocmafFieldId.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS ||
    id === LocmafFieldId.TRUN_SAMPLE_FLAGS ||
    id === LocmafFieldId.SENC_INITIALIZATION_VECTOR ||
    id === LocmafFieldId.SENC_SUBSAMPLE_COUNT ||
    id === LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA ||
    id === LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA ||
    id === LocmafFieldId.DELTA_DELETED_LOCMAF_IDS
  );
}

/**
 * property block を解析する
 *
 * draft-einarsson-moq-locmaf-02 §7.3: field ID の偶奇で値の framing が決まる。
 * 未知の field ID は framing に従って読み飛ばし、保持しない。同じ field ID の
 * 重複は拒否する。full / delta の種別に対して現れてはならない field ID も拒否する。
 * 入力順は任意で、出力は ID 昇順に整える (§15.9)。
 */
function parseHeaderFields(block: Uint8Array, kind: LocmafHeaderKind): LocmafHeaderField[] {
  const fields: LocmafHeaderField[] = [];
  const seen = new Set<bigint>();
  const cursor: Cursor = { offset: 0 };
  while (cursor.offset < block.length) {
    const id = readVarint(block, cursor);
    if (seen.has(id)) {
      throw new LocmafCodecError(`duplicate LOCMAF field ID: ${id}`);
    }
    seen.add(id);

    // draft-einarsson-moq-locmaf-02 §7.3 / §10.1: full と delta で
    // 現れてはならない field ID がある。
    if (
      kind === "full" &&
      (id === LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP ||
        id === LocmafFieldId.DELTA_DELETED_LOCMAF_IDS)
    ) {
      throw new LocmafCodecError(`LOCMAF field ID ${id} is not allowed in a full header`);
    }
    if (
      kind === "delta" &&
      (id === LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME ||
        id === LocmafFieldId.MFHD_SEQUENCE_NUMBER)
    ) {
      throw new LocmafCodecError(`LOCMAF field ID ${id} is not allowed in a delta header`);
    }

    if ((id & 1n) === 0n) {
      const raw = readVarint(block, cursor);
      if (!isKnownEvenField(id)) {
        // 未知の偶数 ID はスカラー 1 個として読み飛ばす (§7.3)
        continue;
      }
      const value: LocmafHeaderFieldValue =
        kind === "full"
          ? { kind: "scalar", value: raw }
          : { kind: "signedScalar", value: zigzagDecode(raw) };
      fields.push({ id, value });
      continue;
    }

    const byteLengthValue = readVarint(block, cursor);
    const byteLength = checkedLength(
      byteLengthValue,
      block.length - cursor.offset,
      `LOCMAF field ID ${id} length`,
    );
    const bytes = block.slice(cursor.offset, cursor.offset + byteLength);
    cursor.offset += byteLength;
    if (!isKnownOddField(id)) {
      // 未知の奇数 ID は長さ付きバイト列として読み飛ばす (§7.3)
      continue;
    }
    let value: LocmafHeaderFieldValue;
    if (id === LocmafFieldId.SENC_INITIALIZATION_VECTOR) {
      value = { kind: "bytes", value: bytes };
    } else if (id === LocmafFieldId.DELTA_DELETED_LOCMAF_IDS) {
      // ID 27 の要素は zigzag ではない符号なし vi64 (§10.5)
      value = { kind: "unsignedList", values: decodeUnsignedList(bytes) };
    } else if (id === LocmafFieldId.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS) {
      // ID 5 は full / delta のどちらでも zigzag vi64 (§7.3)
      value = { kind: "signedList", values: decodeSignedList(bytes) };
    } else if (kind === "full") {
      value = { kind: "unsignedList", values: decodeUnsignedList(bytes) };
    } else {
      value = { kind: "signedList", values: decodeSignedList(bytes) };
    }
    fields.push({ id, value });
  }
  fields.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return fields;
}

/**
 * LOCMAF Object payload を解析する
 *
 * draft-einarsson-moq-locmaf-02 §7 / §9: rawBoxes は Object の先頭に単独で現れ、
 * それ以外は genBox 列、1 つの locmafHeader、mdat payload の順に並ぶ。
 * 入力が途中で終わっている場合は `decodeVarint` の IncompleteDataError を
 * そのまま伝播させる。公開 API の decodeObject が ProtocolViolationError に変換する。
 */
export function parseLocmafObject(payload: Uint8Array): LocmafObject {
  const cursor: Cursor = { offset: 0 };
  let elementType = readVarint(payload, cursor);
  if (elementType === LocmafElementType.RAW_BOXES) {
    // rawBoxes は Object の先頭にだけ現れ、残り全部が boxes である (§9.2)
    const boxes = payload.slice(cursor.offset);
    validateRawBoxes(boxes);
    return { kind: "rawBoxes", rawBoxes: boxes };
  }

  const genBoxes: LocmafGenBox[] = [];
  for (;;) {
    if (elementType === LocmafElementType.GEN_BOX) {
      genBoxes.push(parseGenBox(payload, cursor));
    } else if (
      elementType === LocmafElementType.FULL_HEADER ||
      elementType === LocmafElementType.DELTA_HEADER
    ) {
      const headerKind: LocmafHeaderKind =
        elementType === LocmafElementType.FULL_HEADER ? "full" : "delta";
      const propertiesLengthValue = readVarint(payload, cursor);
      const propertiesLength = checkedLength(
        propertiesLengthValue,
        payload.length - cursor.offset,
        "locmafHeader properties_length",
      );
      const block = payload.subarray(cursor.offset, cursor.offset + propertiesLength);
      cursor.offset += propertiesLength;
      const fields = parseHeaderFields(block, headerKind);
      const header: LocmafHeader = { kind: headerKind, fields };
      const mdatPayload = payload.slice(cursor.offset);
      return { kind: "chunk", genBoxes, header, mdatPayload };
    } else if (elementType === LocmafElementType.RAW_BOXES) {
      // rawBoxes は単独の要素であり、先頭以外には現れない (§9.2)
      throw new LocmafCodecError(
        "rawBoxes is only allowed as the first element of a LOCMAF object",
      );
    } else {
      throw new LocmafCodecError(`unknown LOCMAF element type: ${elementType}`);
    }
    elementType = readVarint(payload, cursor);
  }
}
