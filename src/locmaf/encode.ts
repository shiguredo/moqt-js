/**
 * LOCMAF Object の canonical エンコード
 *
 * draft-einarsson-moq-locmaf-02 §7〜§12 / §15.9。field ID は昇順、vi64 は最短形、
 * properties_length は再計算する。LOCMAF は draft であり、将来の改訂で field の
 * 意味や型が変わる可能性がある。
 */

import { encodeVarint, MAX_VARINT } from "../varint";
import { concatUint8Arrays, fourCCToBytes } from "./bytes";
import { LocmafElementType, LocmafFieldId } from "./constants";
import { LocmafCodecError, LocmafError } from "./errors";
import { validateGenBox, validateRawBoxes } from "./box";
import type { LocmafHeader, LocmafHeaderField, LocmafObject } from "./types";

/** 符号付き 64 bit の最小値 */
const INT64_MIN = -0x8000_0000_0000_0000n;
/** 符号付き 64 bit の最大値 */
const INT64_MAX = 0x7fff_ffff_ffff_ffffn;

/**
 * varint をエンコードし、範囲外の値を LocmafError にする
 */
function encodeVarintChecked(value: number | bigint, context: string): Uint8Array {
  try {
    return encodeVarint(value);
  } catch (error) {
    throw new LocmafError(
      `invalid LOCMAF ${context}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * 符号付き 64 bit の値を zigzag 符号化する
 */
function zigzagEncode(value: bigint, context: string): bigint {
  if (value < INT64_MIN || value > INT64_MAX) {
    throw new LocmafError(`invalid LOCMAF ${context}: signed value ${value} does not fit in int64`);
  }
  return value >= 0n ? value * 2n : -value * 2n - 1n;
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
 * full header の偶数 field の絶対値の最大値を返す
 *
 * 未知 field と ID 10 は varint の上限 (u64) を使う。
 */
function fullEvenFieldMaximum(id: bigint): bigint {
  switch (id) {
    case LocmafFieldId.TFHD_SAMPLE_DESCRIPTION_INDEX:
    case LocmafFieldId.TFHD_DEFAULT_SAMPLE_DURATION:
    case LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE:
    case LocmafFieldId.TFHD_DEFAULT_SAMPLE_FLAGS:
    case LocmafFieldId.TRUN_FIRST_SAMPLE_FLAGS:
    case LocmafFieldId.TRUN_SAMPLE_COUNT:
    case LocmafFieldId.MFHD_SEQUENCE_NUMBER:
      return 0xffff_ffffn;
    case LocmafFieldId.SENC_PER_SAMPLE_IV_SIZE:
      return 0xffn;
    case LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME:
      return MAX_VARINT;
    default:
      return MAX_VARINT;
  }
}

/**
 * full header の奇数リスト field の値を検証する
 */
function validateFullOddList(id: bigint, values: readonly bigint[]): void {
  let maximum = MAX_VARINT;
  switch (id) {
    case LocmafFieldId.TRUN_SAMPLE_SIZES:
    case LocmafFieldId.TRUN_SAMPLE_DURATIONS:
    case LocmafFieldId.TRUN_SAMPLE_FLAGS:
    case LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA:
      maximum = 0xffff_ffffn;
      break;
    case LocmafFieldId.SENC_SUBSAMPLE_COUNT:
    case LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA:
      maximum = 0xffffn;
      break;
    default:
      break;
  }
  for (const value of values) {
    if (value < 0n || value > maximum) {
      throw new LocmafError(
        `invalid LOCMAF field ID ${id}: value ${value} does not fit in 0-${maximum}`,
      );
    }
  }
}

/**
 * 符号付きリストの値を int64 として検証する
 */
function validateSignedList(id: bigint, values: readonly bigint[], maximum: bigint): void {
  for (const value of values) {
    if (value < -maximum - 1n || value > maximum) {
      throw new LocmafError(
        `invalid LOCMAF field ID ${id}: signed value ${value} does not fit in int64`,
      );
    }
  }
}

/**
 * 偶数 field の値の型と範囲を検証して varint にする
 */
function encodeEvenField(field: LocmafHeaderField, header: LocmafHeader): Uint8Array {
  if (header.kind === "full") {
    if (field.value.kind !== "scalar") {
      throw new LocmafError(
        `invalid LOCMAF field ID ${field.id}: a full header expects a scalar value, got ${field.value.kind}`,
      );
    }
    const maximum = fullEvenFieldMaximum(field.id);
    if (field.value.value < 0n || field.value.value > maximum) {
      throw new LocmafError(
        `invalid LOCMAF field ID ${field.id}: value ${field.value.value} does not fit in 0-${maximum}`,
      );
    }
    return encodeVarintChecked(field.value.value, `field ID ${field.id}`);
  }
  if (field.value.kind !== "signedScalar") {
    throw new LocmafError(
      `invalid LOCMAF field ID ${field.id}: a delta header expects a signed scalar value, got ${field.value.kind}`,
    );
  }
  return encodeVarintChecked(
    zigzagEncode(field.value.value, `field ID ${field.id}`),
    `field ID ${field.id} signed value`,
  );
}

/**
 * 奇数 field の値の型と範囲を検証して length prefix 付き bytes にする
 */
function encodeOddField(field: LocmafHeaderField, header: LocmafHeader): Uint8Array {
  const id = field.id;

  if (id === LocmafFieldId.SENC_INITIALIZATION_VECTOR) {
    if (field.value.kind !== "bytes") {
      throw new LocmafError(
        `invalid LOCMAF field ID ${id}: expected a bytes value, got ${field.value.kind}`,
      );
    }
    return field.value.value;
  }
  if (id === LocmafFieldId.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS) {
    if (field.value.kind !== "signedList") {
      throw new LocmafError(
        `invalid LOCMAF field ID ${id}: expected a signed list value, got ${field.value.kind}`,
      );
    }
    validateSignedList(id, field.value.values, header.kind === "full" ? 0x7fff_ffffn : INT64_MAX);
    return concatUint8Arrays(
      field.value.values.map((value) =>
        encodeVarintChecked(zigzagEncode(value, `field ID ${id}`), `field ID ${id} signed list`),
      ),
    );
  }
  if (id === LocmafFieldId.DELTA_DELETED_LOCMAF_IDS) {
    if (field.value.kind !== "unsignedList") {
      throw new LocmafError(
        `invalid LOCMAF field ID ${id}: expected an unsigned list value, got ${field.value.kind}`,
      );
    }
    for (const value of field.value.values) {
      if (value < 0n || value > MAX_VARINT) {
        throw new LocmafError(
          `invalid LOCMAF field ID ${id}: field ID ${value} does not fit in uint64`,
        );
      }
    }
    return concatUint8Arrays(
      field.value.values.map((value) => encodeVarintChecked(value, `field ID ${id} list value`)),
    );
  }

  const isKnown = isKnownOddField(id);
  if (!isKnown) {
    // 未知の奇数 ID は bytes / unsignedList / signedList の framing に従う (§7.3)
    if (field.value.kind === "bytes") {
      return field.value.value;
    }
    if (field.value.kind === "unsignedList") {
      for (const value of field.value.values) {
        if (value < 0n || value > MAX_VARINT) {
          throw new LocmafError(
            `invalid LOCMAF field ID ${id}: unsigned value ${value} does not fit in uint64`,
          );
        }
      }
      return concatUint8Arrays(
        field.value.values.map((value) =>
          encodeVarintChecked(value, `field ID ${id} unsigned list`),
        ),
      );
    }
    if (field.value.kind === "signedList") {
      validateSignedList(id, field.value.values, INT64_MAX);
      return concatUint8Arrays(
        field.value.values.map((value) =>
          encodeVarintChecked(zigzagEncode(value, `field ID ${id}`), `field ID ${id} signed list`),
        ),
      );
    }
    throw new LocmafError(
      `invalid LOCMAF field ID ${id}: expected bytes, an unsigned list, or a signed list value, got ${field.value.kind}`,
    );
  }

  if (header.kind === "full") {
    if (field.value.kind !== "unsignedList") {
      throw new LocmafError(
        `invalid LOCMAF field ID ${id}: a full header expects an unsigned list value, got ${field.value.kind}`,
      );
    }
    validateFullOddList(id, field.value.values);
    return concatUint8Arrays(
      field.value.values.map((value) => encodeVarintChecked(value, `field ID ${id} unsigned list`)),
    );
  }
  if (field.value.kind !== "signedList") {
    throw new LocmafError(
      `invalid LOCMAF field ID ${id}: a delta header expects a signed list value, got ${field.value.kind}`,
    );
  }
  validateSignedList(id, field.value.values, INT64_MAX);
  return concatUint8Arrays(
    field.value.values.map((value) =>
      encodeVarintChecked(zigzagEncode(value, `field ID ${id}`), `field ID ${id} signed list`),
    ),
  );
}

/**
 * locmafHeader 要素をエンコードする
 */
function encodeHeader(header: LocmafHeader): Uint8Array {
  const fields = [...header.fields].sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  );
  const seen = new Set<bigint>();
  const blockParts: Uint8Array[] = [];
  let hasSampleCount = false;
  let hasBaseMediaDecodeTime = false;
  for (const field of fields) {
    if (seen.has(field.id)) {
      throw new LocmafError(`invalid LOCMAF header: duplicate field ID ${field.id}`);
    }
    seen.add(field.id);

    // §7.3: full / delta の種別制約
    if (
      header.kind === "full" &&
      (field.id === LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP ||
        field.id === LocmafFieldId.DELTA_DELETED_LOCMAF_IDS)
    ) {
      throw new LocmafError(
        `invalid LOCMAF field ID ${field.id}: field is not allowed in a full header`,
      );
    }
    if (
      header.kind === "delta" &&
      (field.id === LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME ||
        field.id === LocmafFieldId.MFHD_SEQUENCE_NUMBER)
    ) {
      throw new LocmafError(
        `invalid LOCMAF field ID ${field.id}: field is not allowed in a delta header`,
      );
    }

    blockParts.push(encodeVarintChecked(field.id, "header field ID"));
    if (field.id === LocmafFieldId.TRUN_SAMPLE_COUNT) {
      hasSampleCount = true;
    }
    if (field.id === LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME) {
      hasBaseMediaDecodeTime = true;
    }
    if ((field.id & 1n) === 0n) {
      blockParts.push(encodeEvenField(field, header));
      continue;
    }
    const encoded = encodeOddField(field, header);
    blockParts.push(
      encodeVarintChecked(BigInt(encoded.length), `field ID ${field.id} length`),
      encoded,
    );
  }
  const block = concatUint8Arrays(blockParts);
  if (header.kind === "full" && !hasSampleCount) {
    throw new LocmafError(
      `invalid LOCMAF header: a full header requires field ID ${LocmafFieldId.TRUN_SAMPLE_COUNT}`,
    );
  }
  if (header.kind === "full" && !hasBaseMediaDecodeTime) {
    throw new LocmafError(
      `invalid LOCMAF header: a full header requires field ID ${LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME}`,
    );
  }
  return concatUint8Arrays([
    encodeVarintChecked(
      header.kind === "full" ? LocmafElementType.FULL_HEADER : LocmafElementType.DELTA_HEADER,
      "element type",
    ),
    encodeVarintChecked(BigInt(block.length), "locmafHeader properties_length"),
    block,
  ]);
}

/**
 * genBox 要素をエンコードする
 */
function encodeGenBox(genBox: { boxName: string; payload: Uint8Array }): Uint8Array {
  validateGenBox(genBox);
  const boxSize = 4 + genBox.payload.length;
  return concatUint8Arrays([
    encodeVarintChecked(LocmafElementType.GEN_BOX, "element type"),
    encodeVarintChecked(BigInt(boxSize), `genBox '${genBox.boxName}' box_size`),
    fourCCToBytes(genBox.boxName, "genBox"),
    genBox.payload,
  ]);
}

/**
 * LOCMAF Object を canonical payload にエンコードする
 *
 * draft-einarsson-moq-locmaf-02 §7 / §9 / §15.9: rawBoxes は element_type 4 と
 * boxes をそのまま書き出す。moof を持つ Object は genBox 列、locmafHeader、
 * mdat payload の順に書き出す。header の field は ID 昇順、vi64 は最短形、
 * properties_length は再計算する。decode で解釈しなかった未知 field ID は
 * 出力に含まれない。
 *
 * @throws LocmafError rawBoxes / genBox / header が不正な場合
 */
export function encodeObject(object: LocmafObject): Uint8Array {
  try {
    if (object.kind === "rawBoxes") {
      validateRawBoxes(object.rawBoxes);
      return concatUint8Arrays([
        encodeVarintChecked(LocmafElementType.RAW_BOXES, "element type"),
        object.rawBoxes,
      ]);
    }
    const parts: Uint8Array[] = [];
    for (const genBox of object.genBoxes) {
      parts.push(encodeGenBox(genBox));
    }
    parts.push(encodeHeader(object.header), object.mdatPayload);
    return concatUint8Arrays(parts);
  } catch (error) {
    if (error instanceof LocmafCodecError) {
      throw new LocmafError(error.message);
    }
    throw error;
  }
}
