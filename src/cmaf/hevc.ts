/**
 * HEVC (H.265) の HEVCDecoderConfigurationRecord (hvcC) の検証と codec 文字列の導出
 *
 * LOCMAF の H.265 配信では、WebCodecs の `EncodedVideoChunkMetadata.decoderConfig.description`
 * として得られる hvcC をそのまま CMAF Header の hvcC box に格納する。このモジュールは
 * hvcC の構造を検証し、Shaka Player の Mp4BoxParsers.parseHVCC と同じ規則でカタログ用の
 * codec 文字列を導出する。
 *
 * 根拠は ISO/IEC 14496-15 §8.3.3.1 (HEVCDecoderConfigurationRecord)、ISO/IEC
 * 14496-15 §E.3 (HEVC codec 文字列)、および Shaka Player 4.x の
 * lib/util/mp4_box_parsers.js (parseHVCC) である。仕様は改訂される可能性がある。
 */

import { CmafError } from "./errors";

/** HEVC のサンプルエントリー種別 */
export type HevcSampleEntryType = "hvc1" | "hev1";

/**
 * hvcC の NAL unit array
 */
interface HevcNalUnitArray {
  /** array_completeness (1 bit) */
  arrayCompleteness: number;
  /** NAL_unit_type (6 bit)。VPS=32 / SPS=33 / PPS=34 */
  nalUnitType: number;
  /** NAL unit のバイト列 (2 バイトの NAL header を含む) */
  nalUnits: readonly Uint8Array[];
}

/**
 * 検証済みの HEVCDecoderConfigurationRecord
 */
interface HevcDecoderConfigurationRecord {
  /** configurationVersion */
  configurationVersion: number;
  /** general_profile_space (2 bit) */
  generalProfileSpace: number;
  /** general_tier_flag (1 bit) */
  generalTierFlag: number;
  /** general_profile_idc (5 bit) */
  generalProfileIdc: number;
  /** general_profile_compatibility_flags (32 bit) */
  generalProfileCompatibilityFlags: number;
  /** general_constraint_indicator_flags (48 bit) の 6 バイト */
  generalConstraintIndicatorFlags: Uint8Array;
  /** general_level_idc (8 bit) */
  generalLevelIdc: number;
  /** lengthSizeMinusOne (2 bit)。4 バイト長前置を表す 3 を要求する */
  lengthSizeMinusOne: number;
  /** NAL unit array。hvc1 では VPS / SPS / PPS を必須とする */
  nalUnitArrays: readonly HevcNalUnitArray[];
}

/** HEVC の VPS の NAL_unit_type */
const HEVC_NAL_UNIT_TYPE_VPS = 32;
/** HEVC の SPS の NAL_unit_type */
const HEVC_NAL_UNIT_TYPE_SPS = 33;
/** HEVC の PPS の NAL_unit_type */
const HEVC_NAL_UNIT_TYPE_PPS = 34;

/** hvcC の固定部の最小長 (configurationVersion から numOfArrays まで) */
const HEVC_DECODER_CONFIGURATION_HEADER_LENGTH = 23;

/**
 * バイト列から 16 bit の big-endian 整数を読む
 */
function readUint16(description: Uint8Array, offset: number): number {
  return new DataView(description.buffer, description.byteOffset, description.byteLength).getUint16(
    offset,
    false,
  );
}

/**
 * バイト列から 32 bit の big-endian 整数を読む
 */
function readUint32(description: Uint8Array, offset: number): number {
  return new DataView(description.buffer, description.byteOffset, description.byteLength).getUint32(
    offset,
    false,
  );
}

/**
 * 32 bit のビット列を反転する
 *
 * Shaka Player の `reverseBits_` と同じ処理を、符号付き 32 bit 演算に依存しない形で
 * 実装する。HEVC の general_profile_compatibility_flags は hvcC ではビット列の順序が
 * codec 文字列と逆になる。
 */
function reverseBits32(value: number): number {
  let remaining = value >>> 0;
  let reversed = 0;
  for (let index = 0; index < 32; index++) {
    reversed = ((reversed << 1) | (remaining & 1)) >>> 0;
    remaining >>>= 1;
  }
  return reversed;
}

/**
 * hvcC の NAL unit array を検証して読む
 */
function parseNalUnitArrays(
  description: Uint8Array,
  numOfArrays: number,
): readonly HevcNalUnitArray[] {
  const arrays: HevcNalUnitArray[] = [];
  let offset = HEVC_DECODER_CONFIGURATION_HEADER_LENGTH;
  for (let arrayIndex = 0; arrayIndex < numOfArrays; arrayIndex++) {
    if (offset + 3 > description.length) {
      throw new CmafError(
        `invalid HEVC decoder configuration: truncated NAL unit array header at offset ${offset}`,
      );
    }
    const arrayHeader = description[offset] ?? 0;
    const arrayCompleteness = (arrayHeader >> 7) & 0x01;
    const nalUnitType = arrayHeader & 0x3f;
    const numNalus = readUint16(description, offset + 1);
    offset += 3;
    const nalUnits: Uint8Array[] = [];
    for (let nalIndex = 0; nalIndex < numNalus; nalIndex++) {
      if (offset + 2 > description.length) {
        throw new CmafError(
          `invalid HEVC decoder configuration: truncated NAL unit length at offset ${offset}`,
        );
      }
      const nalUnitLength = readUint16(description, offset);
      offset += 2;
      if (nalUnitLength === 0) {
        throw new CmafError(
          `invalid HEVC decoder configuration: NAL unit length is 0 in array ${arrayIndex}`,
        );
      }
      if (offset + nalUnitLength > description.length) {
        throw new CmafError(
          `invalid HEVC decoder configuration: NAL unit length ${nalUnitLength} exceeds the remaining ${description.length - offset} bytes`,
        );
      }
      nalUnits.push(description.subarray(offset, offset + nalUnitLength));
      offset += nalUnitLength;
    }
    arrays.push({ arrayCompleteness, nalUnitType, nalUnits });
  }
  if (offset !== description.length) {
    throw new CmafError(
      `invalid HEVC decoder configuration: ${description.length - offset} trailing bytes after ${numOfArrays} NAL unit arrays`,
    );
  }
  return arrays;
}

/**
 * HEVCDecoderConfigurationRecord (hvcC) を解析して検証する
 *
 * configurationVersion 1、4 バイト長前置 (lengthSizeMinusOne = 3)、array の境界を
 * 検証する。hvc1 では parameter set を hvcC に置く必要があるため、VPS / SPS / PPS の
 * array がそれぞれ存在し、array_completeness が 1 であることを要求する。
 */
function parseHevcDecoderConfigurationRecord(
  description: Uint8Array,
  sampleEntryType: HevcSampleEntryType,
): HevcDecoderConfigurationRecord {
  if (description.length < HEVC_DECODER_CONFIGURATION_HEADER_LENGTH) {
    throw new CmafError(
      `invalid HEVC decoder configuration: expected at least ${HEVC_DECODER_CONFIGURATION_HEADER_LENGTH} bytes, got ${description.length}`,
    );
  }
  const configurationVersion = description[0] ?? 0;
  if (configurationVersion !== 1) {
    throw new CmafError(
      `invalid HEVC decoder configuration: expected configurationVersion 1, got ${configurationVersion}`,
    );
  }
  const profileByte = description[1] ?? 0;
  const generalProfileSpace = (profileByte >> 6) & 0x03;
  const generalTierFlag = (profileByte >> 5) & 0x01;
  const generalProfileIdc = profileByte & 0x1f;
  const generalProfileCompatibilityFlags = readUint32(description, 2);
  const generalConstraintIndicatorFlags = description.slice(6, 12);
  const generalLevelIdc = description[12] ?? 0;
  const lengthSizeMinusOne = (description[21] ?? 0) & 0x03;
  if (lengthSizeMinusOne !== 3) {
    throw new CmafError(
      `invalid HEVC decoder configuration: lengthSizeMinusOne ${lengthSizeMinusOne} is not supported; expected 3 (4-byte NAL unit lengths)`,
    );
  }
  const numOfArrays = description[22] ?? 0;
  const nalUnitArrays = parseNalUnitArrays(description, numOfArrays);
  if (sampleEntryType === "hvc1") {
    for (const [nalUnitType, name] of [
      [HEVC_NAL_UNIT_TYPE_VPS, "VPS"],
      [HEVC_NAL_UNIT_TYPE_SPS, "SPS"],
      [HEVC_NAL_UNIT_TYPE_PPS, "PPS"],
    ] as const) {
      const array = nalUnitArrays.find((candidate) => candidate.nalUnitType === nalUnitType);
      if (array === undefined || array.nalUnits.length === 0) {
        throw new CmafError(
          `invalid HEVC decoder configuration for hvc1: missing ${name} NAL unit array`,
        );
      }
      if (array.arrayCompleteness === 0) {
        throw new CmafError(
          `invalid HEVC decoder configuration for hvc1: ${name} NAL unit array is not complete`,
        );
      }
    }
  }
  return {
    configurationVersion,
    generalProfileSpace,
    generalTierFlag,
    generalProfileIdc,
    generalProfileCompatibilityFlags,
    generalConstraintIndicatorFlags,
    generalLevelIdc,
    lengthSizeMinusOne,
    nalUnitArrays,
  };
}

/**
 * hvcC から HEVC の codec 文字列を導出する
 *
 * ISO/IEC 14496-15 §E.3 の codec 文字列を、Shaka Player の `parseHVCC` と同じ規則で
 * 組み立てる。general_profile_compatibility_flags はビット反転し、constraint indicator の
 * 末尾 (least significant 側) の 0 バイトは省略する。hvcC の NAL unit array は検証するが、
 * codec 文字列には含めない。
 *
 * @param description - hvcC box の payload (box header を含まない)
 * @param sampleEntryType - hvc1 または hev1
 */
export function deriveHevcCodecString(
  description: Uint8Array,
  sampleEntryType: HevcSampleEntryType,
): string {
  const record = parseHevcDecoderConfigurationRecord(description, sampleEntryType);
  const profileSpace = ["", "A", "B", "C"][record.generalProfileSpace] ?? "";
  const compatibilityFlags = reverseBits32(record.generalProfileCompatibilityFlags)
    .toString(16)
    .toUpperCase();
  const tier = record.generalTierFlag === 1 ? "H" : "L";
  let constraintString = "";
  for (let index = record.generalConstraintIndicatorFlags.length - 1; index >= 0; index--) {
    const byte = record.generalConstraintIndicatorFlags[index] ?? 0;
    if (byte !== 0 || constraintString !== "") {
      constraintString = `.${byte.toString(16).toUpperCase()}${constraintString}`;
    }
  }
  return `${sampleEntryType}.${profileSpace}${record.generalProfileIdc}.${compatibilityFlags}.${tier}${record.generalLevelIdc}${constraintString}`;
}
