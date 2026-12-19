/**
 * CMAF Header 生成の単体テスト
 *
 * ISO/IEC 14496-12 (ISO BMFF)、ISO/IEC 23000-19 (CMAF)、ISO/IEC 14496-15 (AVC /
 * HEVC file format)、VP Codec ISO Media File Format Binding、AV1 Codec ISO Media
 * File Format Binding、Opus in ISOBMFF、ISO/IEC 14496-3 (AAC) に従う
 * ftyp + moov を、テスト専用の小さな box パーサーで走査して検証する。
 * 期待値は各仕様のフィールド配置と値から手で計算し、バイト列の意味をコメントで示す。
 * CmafError の検証では例外の型・メッセージ (期待値と実際値を含むこと・末尾に
 * ピリオドがないこと) を確認する。
 */

import { test, assert } from "vite-plus/test";
import {
  CmafError,
  buildCmafHeader,
  deriveHevcCodecString,
  parseCmafHeader,
  parseCmafPlaybackHeader,
  type CmafAudioConfig,
  type CmafColorSpace,
  type CmafTrackConfig,
  type CmafVideoConfig,
} from "./index";

// ─── box パーサー (テスト専用) ─────────────────────────────────────────────

/**
 * 解析した 1 つの ISO BMFF box
 */
interface ParsedBox {
  type: string;
  size: number;
  payload: Uint8Array;
}

/**
 * FullBox の version / flags と、その後の payload
 */
interface FullBox {
  version: number;
  flags: number;
  body: Uint8Array;
}

/**
 * 読み出し範囲がデータ内に収まっていることを確認する
 */
function requireRange(data: Uint8Array, offset: number, length: number, context: string): void {
  assert.isAtLeast(offset, 0, `${context}: offset ${offset} が負でないこと`);
  assert.isAtMost(
    offset + length,
    data.length,
    `${context}: offset ${offset} から ${length} バイトを ${data.length} バイトのデータから読めること`,
  );
}

function readUint8(data: Uint8Array, offset: number, context: string): number {
  requireRange(data, offset, 1, context);
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint8(offset);
}

function readUint16(data: Uint8Array, offset: number, context: string): number {
  requireRange(data, offset, 2, context);
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint16(offset, false);
}

function readInt16(data: Uint8Array, offset: number, context: string): number {
  requireRange(data, offset, 2, context);
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getInt16(offset, false);
}

function readUint32(data: Uint8Array, offset: number, context: string): number {
  requireRange(data, offset, 4, context);
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(offset, false);
}

function readAscii(data: Uint8Array, offset: number, length: number, context: string): string {
  requireRange(data, offset, length, context);
  let text = "";
  for (let index = 0; index < length; index++) {
    text += String.fromCharCode(readUint8(data, offset + index, context));
  }
  return text;
}

/**
 * すべてのバイトが 0 であることを確認する
 */
function assertAllZero(data: Uint8Array, context: string): void {
  for (let index = 0; index < data.length; index++) {
    assert.equal(readUint8(data, index, context), 0, `${context}: byte ${index} が 0 であること`);
  }
}

/**
 * box 列を先頭から順に解析する
 */
function parseBoxes(data: Uint8Array, context: string): ParsedBox[] {
  const boxes: ParsedBox[] = [];
  let offset = 0;
  while (offset < data.length) {
    requireRange(data, offset, 8, context);
    const size = readUint32(data, offset, context);
    const type = readAscii(data, offset + 4, 4, context);
    assert.isAtLeast(size, 8, `${context}: box "${type}" の size ${size} が 8 以上であること`);
    assert.isAtMost(
      offset + size,
      data.length,
      `${context}: box "${type}" の size ${size} が残り ${data.length - offset} バイトに収まること`,
    );
    boxes.push({ type, size, payload: data.subarray(offset + 8, offset + size) });
    offset += size;
  }
  return boxes;
}

/**
 * 指定した type の box が 1 つだけあることを確認して返す
 */
function expectBox(boxes: readonly ParsedBox[], type: string, context: string): ParsedBox {
  const matches = boxes.filter((box) => box.type === type);
  assert.equal(matches.length, 1, `${context}: box "${type}" が 1 つだけ存在すること`);
  const box = matches[0];
  if (box === undefined) {
    throw new Error(`${context}: box "${type}" が見つからない`);
  }
  return box;
}

/**
 * box の payload から FullBox の version / flags を読む
 */
function parseFullBox(box: ParsedBox, context: string): FullBox {
  const payload = box.payload;
  requireRange(payload, 0, 4, `${context} (${box.type})`);
  const version = readUint8(payload, 0, context);
  const flags =
    (readUint8(payload, 1, context) << 16) |
    (readUint8(payload, 2, context) << 8) |
    readUint8(payload, 3, context);
  return { version, flags, body: payload.subarray(4) };
}

/**
 * CMAF Header 全体から、テストで参照する box の階層をたどる
 *
 * 単一 trak の CMAF Header が ftyp + moov、moov が mvhd / trak / mvex、
 * trak が tkhd / mdia だけ、mdia が mdhd / hdlr / minf、minf が media header /
 * dinf / stbl、stbl が stsd / stts / stsc / stsz / stco の順であることを
 * あわせて検証する。edts と tenc が現れないこともここで確認する。
 */
interface ParsedHeader {
  ftyp: ParsedBox;
  moov: ParsedBox;
  moovChildren: ParsedBox[];
  mvhd: ParsedBox;
  trak: ParsedBox;
  trakChildren: ParsedBox[];
  tkhd: ParsedBox;
  mdia: ParsedBox;
  mdiaChildren: ParsedBox[];
  mdhd: ParsedBox;
  hdlr: ParsedBox;
  minf: ParsedBox;
  minfChildren: ParsedBox[];
  mediaHeader: ParsedBox;
  dinf: ParsedBox;
  stbl: ParsedBox;
  stblChildren: ParsedBox[];
  stsd: ParsedBox;
  stts: ParsedBox;
  stsc: ParsedBox;
  stsz: ParsedBox;
  stco: ParsedBox;
  mvex: ParsedBox;
  trex: ParsedBox;
  sampleEntry: ParsedBox;
}

function parseHeader(bytes: Uint8Array): ParsedHeader {
  const topLevel = parseBoxes(bytes, "CMAF Header");
  assert.deepEqual(
    topLevel.map((box) => box.type),
    ["ftyp", "moov"],
    "CMAF Header のトップレベル box が ftyp と moov であること",
  );
  const ftyp = expectBox(topLevel, "ftyp", "CMAF Header");
  const moov = expectBox(topLevel, "moov", "CMAF Header");
  const moovChildren = parseBoxes(moov.payload, "moov");
  assert.deepEqual(
    moovChildren.map((box) => box.type),
    ["mvhd", "trak", "mvex"],
    "moov の子 box が mvhd / trak / mvex の順で、trak が 1 つだけであること",
  );
  const mvhd = expectBox(moovChildren, "mvhd", "moov");
  const trak = expectBox(moovChildren, "trak", "moov");
  const mvex = expectBox(moovChildren, "mvex", "moov");
  const trakChildren = parseBoxes(trak.payload, "trak");
  assert.deepEqual(
    trakChildren.map((box) => box.type),
    ["tkhd", "mdia"],
    "trak の子 box が tkhd と mdia だけで、edts を持たないこと",
  );
  const tkhd = expectBox(trakChildren, "tkhd", "trak");
  const mdia = expectBox(trakChildren, "mdia", "trak");
  const mdiaChildren = parseBoxes(mdia.payload, "mdia");
  assert.deepEqual(
    mdiaChildren.map((box) => box.type),
    ["mdhd", "hdlr", "minf"],
    "mdia の子 box が mdhd / hdlr / minf の順であること",
  );
  const mdhd = expectBox(mdiaChildren, "mdhd", "mdia");
  const hdlr = expectBox(mdiaChildren, "hdlr", "mdia");
  const minf = expectBox(mdiaChildren, "minf", "mdia");
  const minfChildren = parseBoxes(minf.payload, "minf");
  assert.equal(minfChildren.length, 3, "minf の子 box が 3 つであること");
  const mediaHeader = minfChildren[0];
  const dinf = minfChildren[1];
  const stbl = minfChildren[2];
  if (mediaHeader === undefined || dinf === undefined || stbl === undefined) {
    throw new Error("minf の子 box が足りない");
  }
  assert.isTrue(
    mediaHeader.type === "vmhd" || mediaHeader.type === "smhd",
    `minf の先頭 box が vmhd か smhd であること (実際: ${mediaHeader.type})`,
  );
  assert.equal(dinf.type, "dinf", "minf の 2 番目の box が dinf であること");
  assert.equal(stbl.type, "stbl", "minf の 3 番目の box が stbl であること");
  const stblChildren = parseBoxes(stbl.payload, "stbl");
  assert.deepEqual(
    stblChildren.map((box) => box.type),
    ["stsd", "stts", "stsc", "stsz", "stco"],
    "stbl の子 box が stsd / stts / stsc / stsz / stco の順で、tenc を持たないこと",
  );
  const stsd = expectBox(stblChildren, "stsd", "stbl");
  const stts = expectBox(stblChildren, "stts", "stbl");
  const stsc = expectBox(stblChildren, "stsc", "stbl");
  const stsz = expectBox(stblChildren, "stsz", "stbl");
  const stco = expectBox(stblChildren, "stco", "stbl");
  const stsdFullBox = parseFullBox(stsd, "stsd");
  assert.equal(stsdFullBox.version, 0, "stsd の version が 0 であること");
  assert.equal(stsdFullBox.flags, 0, "stsd の flags が 0 であること");
  assert.equal(readUint32(stsdFullBox.body, 0, "stsd"), 1, "stsd の entry_count が 1 であること");
  const sampleEntries = parseBoxes(stsdFullBox.body.subarray(4), "stsd");
  assert.equal(sampleEntries.length, 1, "stsd の sample entry が 1 つであること");
  const sampleEntry = sampleEntries[0];
  if (sampleEntry === undefined) {
    throw new Error("stsd に sample entry がない");
  }
  const mvexChildren = parseBoxes(mvex.payload, "mvex");
  assert.deepEqual(
    mvexChildren.map((box) => box.type),
    ["trex"],
    "mvex の子 box が trex だけであること",
  );
  const trex = expectBox(mvexChildren, "trex", "mvex");
  return {
    ftyp,
    moov,
    moovChildren,
    mvhd,
    trak,
    trakChildren,
    tkhd,
    mdia,
    mdiaChildren,
    mdhd,
    hdlr,
    minf,
    minfChildren,
    mediaHeader,
    dinf,
    stbl,
    stblChildren,
    stsd,
    stts,
    stsc,
    stsz,
    stco,
    mvex,
    trex,
    sampleEntry,
  };
}

/**
 * VisualSampleEntry の固定部 (78 バイト) を検証し、幅・高さと子 box を返す
 *
 * ISO/IEC 14496-12: reserved 6 バイト、data_reference_index、pre_defined、
 * reserved、pre_defined[3]、width、height、horizresolution、vertresolution、
 * reserved、frame_count、compressorname、depth、pre_defined (-1) の順である。
 */
interface VisualSampleEntryFields {
  width: number;
  height: number;
  children: ParsedBox[];
}

function parseVisualSampleEntry(sampleEntry: ParsedBox): VisualSampleEntryFields {
  const payload = sampleEntry.payload;
  const context = `VisualSampleEntry ${sampleEntry.type}`;
  requireRange(payload, 0, 78, context);
  assertAllZero(payload.subarray(0, 6), `${context} の reserved`);
  assert.equal(
    readUint16(payload, 6, context),
    1,
    `${context} の data_reference_index が 1 であること`,
  );
  assert.equal(readUint16(payload, 8, context), 0, `${context} の pre_defined が 0 であること`);
  assert.equal(readUint16(payload, 10, context), 0, `${context} の reserved が 0 であること`);
  assertAllZero(payload.subarray(12, 24), `${context} の pre_defined[3]`);
  assert.equal(
    readUint32(payload, 28, context),
    0x0048_0000,
    `${context} の horizresolution が 72 dpi であること`,
  );
  assert.equal(
    readUint32(payload, 32, context),
    0x0048_0000,
    `${context} の vertresolution が 72 dpi であること`,
  );
  assert.equal(readUint32(payload, 36, context), 0, `${context} の reserved が 0 であること`);
  assert.equal(readUint16(payload, 40, context), 1, `${context} の frame_count が 1 であること`);
  assertAllZero(payload.subarray(42, 74), `${context} の compressorname`);
  assert.equal(readUint16(payload, 74, context), 0x0018, `${context} の depth が 24 であること`);
  assert.equal(
    readUint16(payload, 76, context),
    0xffff,
    `${context} の pre_defined が -1 (0xffff) であること`,
  );
  return {
    width: readUint16(payload, 24, context),
    height: readUint16(payload, 26, context),
    children: parseBoxes(payload.subarray(78), context),
  };
}

/**
 * AudioSampleEntry の固定部 (28 バイト) を検証し、各フィールドと子 box を返す
 *
 * ISO/IEC 14496-12: reserved 6 バイト、data_reference_index、reserved 8 バイト、
 * channelcount、samplesize、pre_defined、reserved、16.16 固定小数点の samplerate
 * の順である。
 */
interface AudioSampleEntryFields {
  channelCount: number;
  sampleSize: number;
  preDefined: number;
  reserved: number;
  sampleRate: number;
  children: ParsedBox[];
}

function parseAudioSampleEntry(sampleEntry: ParsedBox): AudioSampleEntryFields {
  const payload = sampleEntry.payload;
  const context = `AudioSampleEntry ${sampleEntry.type}`;
  requireRange(payload, 0, 28, context);
  assertAllZero(payload.subarray(0, 6), `${context} の reserved`);
  assert.equal(
    readUint16(payload, 6, context),
    1,
    `${context} の data_reference_index が 1 であること`,
  );
  assertAllZero(payload.subarray(8, 16), `${context} の reserved[2]`);
  const channelCount = readUint16(payload, 16, context);
  const sampleSize = readUint16(payload, 18, context);
  const preDefined = readUint16(payload, 20, context);
  const reserved = readUint16(payload, 22, context);
  const sampleRate = readUint32(payload, 24, context);
  assert.equal(sampleSize, 16, `${context} の samplesize が 16 であること`);
  assert.equal(preDefined, 0, `${context} の pre_defined が 0 であること`);
  assert.equal(reserved, 0, `${context} の reserved が 0 であること`);
  return {
    channelCount,
    sampleSize,
    preDefined,
    reserved,
    sampleRate,
    children: parseBoxes(payload.subarray(28), context),
  };
}

/**
 * vpcC の各フィールド
 */
interface VpccFields {
  version: number;
  flags: number;
  profile: number;
  level: number;
  bitDepth: number;
  chromaSubsampling: number;
  fullRange: boolean;
  primaries: number;
  transfer: number;
  matrix: number;
  codecInitializationData: Uint8Array;
}

/**
 * vpcC (FullBox version 1) を解析する
 */
function parseVpcc(box: ParsedBox): VpccFields {
  assert.equal(box.type, "vpcC", "box type が vpcC であること");
  const full = parseFullBox(box, "vpcC");
  const body = full.body;
  requireRange(body, 0, 8, "vpcC");
  const packed = readUint8(body, 2, "vpcC");
  const initializationDataSize = readUint16(body, 6, "vpcC");
  assert.equal(
    body.length,
    8 + initializationDataSize,
    "vpcC の payload 長が codec_initialization_data_size と一致すること",
  );
  return {
    version: full.version,
    flags: full.flags,
    profile: readUint8(body, 0, "vpcC"),
    level: readUint8(body, 1, "vpcC"),
    bitDepth: (packed >> 4) & 0x0f,
    chromaSubsampling: (packed >> 1) & 0x07,
    fullRange: (packed & 0x01) === 1,
    primaries: readUint8(body, 3, "vpcC"),
    transfer: readUint8(body, 4, "vpcC"),
    matrix: readUint8(body, 5, "vpcC"),
    codecInitializationData: body.subarray(8, 8 + initializationDataSize),
  };
}

/**
 * av1C (AV1CodecConfigurationRecord) の各フィールド
 *
 * AV1 Codec ISO Media File Format Binding §2.3.3 のビット配置に従う。marker と
 * version は 1 バイト、seq_profile と seq_level_idx_0 は 1 バイト、それ以外の
 * フラグは 1 バイトに詰められる。
 */
interface Av1CFields {
  marker: number;
  version: number;
  profile: number;
  level: number;
  tier: number;
  highBitDepth: number;
  twelveBit: number;
  monochrome: number;
  chromaSubsamplingX: number;
  chromaSubsamplingY: number;
  chromaSamplePosition: number;
  initialPresentationDelayPresent: number;
  configOBUs: Uint8Array;
}

/**
 * av1C を解析する
 */
function parseAv1C(box: ParsedBox): Av1CFields {
  assert.equal(box.type, "av1C", "box type が av1C であること");
  const payload = box.payload;
  requireRange(payload, 0, 4, "av1C");
  const firstByte = readUint8(payload, 0, "av1C");
  const secondByte = readUint8(payload, 1, "av1C");
  const thirdByte = readUint8(payload, 2, "av1C");
  const fourthByte = readUint8(payload, 3, "av1C");
  return {
    marker: firstByte >> 7,
    version: firstByte & 0x7f,
    profile: secondByte >> 5,
    level: secondByte & 0x1f,
    tier: thirdByte >> 7,
    highBitDepth: (thirdByte >> 6) & 0x01,
    twelveBit: (thirdByte >> 5) & 0x01,
    monochrome: (thirdByte >> 4) & 0x01,
    chromaSubsamplingX: (thirdByte >> 3) & 0x01,
    chromaSubsamplingY: (thirdByte >> 2) & 0x01,
    chromaSamplePosition: thirdByte & 0x03,
    initialPresentationDelayPresent: (fourthByte >> 4) & 0x01,
    configOBUs: payload.subarray(4),
  };
}

/**
 * colr (nclx) の各フィールド
 */
interface ColrFields {
  colourType: string;
  primaries: number;
  transfer: number;
  matrix: number;
  fullRange: boolean;
}

/**
 * colr (nclx) を解析する
 *
 * ISO/IEC 14496-12 の ColourInformationBox は FullBox ではなく、colour_type の
 * 4 バイトに続いて nclx の場合は colour_primaries / transfer_characteristics /
 * matrix_coefficients (各 16 bit) と full_range_flag (1 bit) + reserved (7 bit) が並ぶ。
 */
function parseColr(box: ParsedBox): ColrFields {
  assert.equal(box.type, "colr", "box type が colr であること");
  // 8 バイトの box header + 4 (colour_type) + 7 (nclx の値)
  assert.equal(box.size, 19, "colr (nclx) のサイズが 19 であること");
  const payload = box.payload;
  requireRange(payload, 0, 11, "colr");
  const colourType = readAscii(payload, 0, 4, "colr");
  assert.equal(colourType, "nclx", "colr の colour_type が nclx であること");
  return {
    colourType,
    primaries: readUint16(payload, 4, "colr"),
    transfer: readUint16(payload, 6, "colr"),
    matrix: readUint16(payload, 8, "colr"),
    fullRange: (readUint8(payload, 10, "colr") & 0x80) !== 0,
  };
}

/**
 * テスト用の hvcC の NAL unit array
 *
 * 実際の SPS / VPS / PPS をデコードするテストではないため、NAL header と短い payload を
 * 持つ構造だけを用意する。NAL_unit_type は VPS=32 / SPS=33 / PPS=34 にする。
 */
interface TestHevcNalUnitArray {
  completeness: number;
  nalUnitType: number;
  nalUnits: readonly (readonly number[])[];
}

/**
 * テスト用 hvcC の生成オプション
 *
 * 既定値は codec 文字列 `hvc1.1.6.L93.B0` に対応する。profile / tier / level /
 * constraint / NAL array を変えて、codec 文字列の導出と検証を確かめる。
 */
interface TestHvcCOptions {
  configurationVersion?: number;
  profileSpace?: number;
  tierFlag?: number;
  profileIdc?: number;
  profileCompatibilityFlags?: number;
  constraints?: readonly number[];
  levelIdc?: number;
  lengthSizeMinusOne?: number;
  arrays?: readonly TestHevcNalUnitArray[];
}

/**
 * テスト用の VPS / SPS / PPS の NAL unit array を作る
 */
function defaultHevcArrays(): TestHevcNalUnitArray[] {
  return [
    {
      completeness: 1,
      nalUnitType: 32,
      nalUnits: [[0x40, 0x01, 0x0c, 0x01]],
    },
    {
      completeness: 1,
      nalUnitType: 33,
      nalUnits: [[0x42, 0x01, 0x01, 0x01]],
    },
    {
      completeness: 1,
      nalUnitType: 34,
      nalUnits: [[0x44, 0x01, 0xc1, 0x72]],
    },
  ];
}

/**
 * テスト用の HEVCDecoderConfigurationRecord (hvcC) を作る
 *
 * ISO/IEC 14496-15 §8.3.3.1 のレイアウトに従い、固定部 23 バイトと NAL unit array を
 * 組み立てる。既定値は `hvc1.1.6.L93.B0` を導出する。
 */
function makeHvcC(options: TestHvcCOptions = {}): Uint8Array {
  const profileSpace = options.profileSpace ?? 0;
  const tierFlag = options.tierFlag ?? 0;
  const profileIdc = options.profileIdc ?? 1;
  const profileCompatibilityFlags = options.profileCompatibilityFlags ?? 0x6000_0000;
  const constraints = options.constraints ?? [0xb0, 0x00, 0x00, 0x00, 0x00, 0x00];
  const levelIdc = options.levelIdc ?? 93;
  const lengthSizeMinusOne = options.lengthSizeMinusOne ?? 3;
  const arrays = options.arrays ?? defaultHevcArrays();
  const record: number[] = [
    options.configurationVersion ?? 1,
    (profileSpace << 6) | (tierFlag << 5) | profileIdc,
  ];
  record.push(
    (profileCompatibilityFlags >>> 24) & 0xff,
    (profileCompatibilityFlags >>> 16) & 0xff,
    (profileCompatibilityFlags >>> 8) & 0xff,
    profileCompatibilityFlags & 0xff,
  );
  record.push(...constraints);
  record.push(
    levelIdc,
    // reserved (4 bit) = 1111、min_spatial_segmentation_idc (12 bit) = 0
    0xf0,
    0x00,
    // reserved (6 bit) = 111111、parallelismType (2 bit) = 0
    0xfc,
    // reserved (6 bit) = 111111、chromaFormat (2 bit) = 1 (4:2:0)
    0xfd,
    // reserved (5 bit) = 11111、bitDepthLumaMinus8 (3 bit) = 0
    0xf8,
    // reserved (5 bit) = 11111、bitDepthChromaMinus8 (3 bit) = 0
    0xf8,
    // avgFrameRate = 0
    0x00,
    0x00,
    // constantFrameRate = 0、numTemporalLayers = 0、temporalIdNested = 0
    lengthSizeMinusOne,
    arrays.length,
  );
  for (const array of arrays) {
    record.push((array.completeness << 7) | array.nalUnitType);
    record.push((array.nalUnits.length >>> 8) & 0xff, array.nalUnits.length & 0xff);
    for (const nalUnit of array.nalUnits) {
      record.push((nalUnit.length >>> 8) & 0xff, nalUnit.length & 0xff, ...nalUnit);
    }
  }
  return Uint8Array.from(record);
}

/**
 * dOps の各フィールド
 */
interface DopsFields {
  version: number;
  outputChannelCount: number;
  preSkip: number;
  inputSampleRate: number;
  outputGain: number;
  channelMappingFamily: number;
}

/**
 * dOps (plain box。FullBox ではない) を解析する
 */
function parseDops(box: ParsedBox): DopsFields {
  assert.equal(box.type, "dOps", "box type が dOps であること");
  assert.equal(box.size, 19, "dOps の box size が 19 であること");
  const payload = box.payload;
  assert.equal(payload.length, 11, "dOps の payload 長が 11 であること");
  return {
    version: readUint8(payload, 0, "dOps"),
    outputChannelCount: readUint8(payload, 1, "dOps"),
    preSkip: readUint16(payload, 2, "dOps"),
    inputSampleRate: readUint32(payload, 4, "dOps"),
    outputGain: readInt16(payload, 8, "dOps"),
    channelMappingFamily: readUint8(payload, 10, "dOps"),
  };
}

/**
 * ISO/IEC 14496-1 の descriptor
 */
interface ParsedDescriptor {
  tag: number;
  lengthFieldLength: number;
  lengthFieldBytes: Uint8Array;
  declaredLength: number;
  payload: Uint8Array;
}

/**
 * tag と可変長 length を持つ descriptor を解析する
 */
function parseDescriptor(
  data: Uint8Array,
  offset: number,
  context: string,
): { descriptor: ParsedDescriptor; nextOffset: number } {
  requireRange(data, offset, 2, context);
  const tag = readUint8(data, offset, context);
  let cursor = offset + 1;
  let declaredLength = 0;
  let lengthFieldLength = 0;
  let currentByte = 0;
  do {
    currentByte = readUint8(data, cursor, context);
    cursor += 1;
    lengthFieldLength += 1;
    assert.isAtMost(
      lengthFieldLength,
      4,
      `${context}: descriptor length が 4 バイト以下であること`,
    );
    declaredLength = declaredLength * 0x80 + (currentByte & 0x7f);
  } while ((currentByte & 0x80) !== 0);
  const lengthFieldBytes = data.subarray(offset + 1, cursor);
  requireRange(data, cursor, declaredLength, context);
  return {
    descriptor: {
      tag,
      lengthFieldLength,
      lengthFieldBytes,
      declaredLength,
      payload: data.subarray(cursor, cursor + declaredLength),
    },
    nextOffset: cursor + declaredLength,
  };
}

/**
 * esds の中の ES_Descriptor ツリーと各フィールド
 */
interface EsdsFields {
  version: number;
  flags: number;
  esDescriptor: ParsedDescriptor;
  decoderConfigDescriptor: ParsedDescriptor;
  decoderSpecificInfo: ParsedDescriptor;
  slConfigDescriptor: ParsedDescriptor;
  esId: number;
  esFlags: number;
  objectTypeIndication: number;
  streamTypeByte: number;
  bufferSizeDb: number;
  maxBitrate: number;
  avgBitrate: number;
  audioSpecificConfig: Uint8Array;
}

/**
 * esds を ES_Descriptor / DecoderConfigDescriptor / DecoderSpecificInfo /
 * SLConfigDescriptor まで解析する
 */
function parseEsds(box: ParsedBox): EsdsFields {
  assert.equal(box.type, "esds", "box type が esds であること");
  const full = parseFullBox(box, "esds");
  const esResult = parseDescriptor(full.body, 0, "esds");
  assert.equal(
    esResult.nextOffset,
    full.body.length,
    "ES_Descriptor が esds の payload の末尾までを占めること",
  );
  const esDescriptor = esResult.descriptor;
  const esBody = esDescriptor.payload;
  requireRange(esBody, 0, 3, "ES_Descriptor");
  const esId = readUint16(esBody, 0, "ES_Descriptor");
  const esFlags = readUint8(esBody, 2, "ES_Descriptor");
  const decoderConfigResult = parseDescriptor(esBody, 3, "ES_Descriptor");
  const decoderConfigDescriptor = decoderConfigResult.descriptor;
  const decoderConfigBody = decoderConfigDescriptor.payload;
  requireRange(decoderConfigBody, 0, 13, "DecoderConfigDescriptor");
  const objectTypeIndication = readUint8(decoderConfigBody, 0, "DecoderConfigDescriptor");
  const streamTypeByte = readUint8(decoderConfigBody, 1, "DecoderConfigDescriptor");
  const bufferSizeDb =
    (readUint8(decoderConfigBody, 2, "DecoderConfigDescriptor") << 16) |
    (readUint8(decoderConfigBody, 3, "DecoderConfigDescriptor") << 8) |
    readUint8(decoderConfigBody, 4, "DecoderConfigDescriptor");
  const maxBitrate = readUint32(decoderConfigBody, 5, "DecoderConfigDescriptor");
  const avgBitrate = readUint32(decoderConfigBody, 9, "DecoderConfigDescriptor");
  const decoderSpecificResult = parseDescriptor(decoderConfigBody, 13, "DecoderConfigDescriptor");
  assert.equal(
    decoderSpecificResult.nextOffset,
    decoderConfigBody.length,
    "DecoderSpecificInfo が DecoderConfigDescriptor の末尾までを占めること",
  );
  const decoderSpecificInfo = decoderSpecificResult.descriptor;
  const slConfigResult = parseDescriptor(esBody, decoderConfigResult.nextOffset, "ES_Descriptor");
  assert.equal(
    slConfigResult.nextOffset,
    esBody.length,
    "SLConfigDescriptor が ES_Descriptor の末尾までを占めること",
  );
  return {
    version: full.version,
    flags: full.flags,
    esDescriptor,
    decoderConfigDescriptor,
    decoderSpecificInfo,
    slConfigDescriptor: slConfigResult.descriptor,
    esId,
    esFlags,
    objectTypeIndication,
    streamTypeByte,
    bufferSizeDb,
    maxBitrate,
    avgBitrate,
    audioSpecificConfig: decoderSpecificInfo.payload,
  };
}

// ─── 共通 box の assertion ─────────────────────────────────────────────────

/**
 * matrix が ISO/IEC 14496-12 の unity matrix であることを確認する
 */
function assertUnityMatrix(data: Uint8Array, offset: number, context: string): void {
  assert.deepEqual(
    Array.from({ length: 9 }, (_, index) => readUint32(data, offset + index * 4, context)),
    [0x0001_0000, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000],
    `${context} の matrix が unity matrix であること`,
  );
}

/**
 * ftyp の brand を検証する
 *
 * compatibleBrands を省略したときは、codec 固有の追加 brand を持たない Header の
 * cmfc / iso5 / iso6 / mp41 を期待する。AV1 のように codec 固有の brand を追加する
 * 場合は呼び出し側で期待する brand の列を渡す。
 */
function assertFtyp(
  box: ParsedBox,
  compatibleBrands: readonly string[] = ["cmfc", "iso5", "iso6", "mp41"],
): void {
  // size = 8 (header) + 4 (major) + 4 (minor) + 4 * compatible brands
  assert.equal(
    box.size,
    16 + 4 * compatibleBrands.length,
    `ftyp のサイズが ${16 + 4 * compatibleBrands.length} であること`,
  );
  assert.equal(readAscii(box.payload, 0, 4, "ftyp"), "cmfc", "major_brand が cmfc であること");
  assert.equal(readUint32(box.payload, 4, "ftyp"), 0, "minor_version が 0 であること");
  assert.deepEqual(
    compatibleBrands.map((_, index) => readAscii(box.payload, 8 + index * 4, 4, "ftyp")),
    compatibleBrands,
    `compatible_brands が ${compatibleBrands.join(" / ")} であること`,
  );
}

/**
 * mvhd の固定フィールドを検証する
 */
function assertMvhd(box: ParsedBox, trackId: number): void {
  const mvhd = parseFullBox(box, "mvhd");
  assert.equal(box.size, 108, "mvhd のサイズが 108 であること");
  assert.equal(mvhd.version, 0, "mvhd の version が 0 であること");
  assert.equal(mvhd.flags, 0, "mvhd の flags が 0 であること");
  assert.equal(readUint32(mvhd.body, 0, "mvhd"), 0, "creation_time が 0 であること");
  assert.equal(readUint32(mvhd.body, 4, "mvhd"), 0, "modification_time が 0 であること");
  assert.equal(readUint32(mvhd.body, 8, "mvhd"), 1000, "timescale が 1000 であること");
  assert.equal(readUint32(mvhd.body, 12, "mvhd"), 0, "duration が 0 であること");
  assert.equal(readUint32(mvhd.body, 16, "mvhd"), 0x0001_0000, "rate が 1.0 であること");
  assert.equal(readUint16(mvhd.body, 20, "mvhd"), 0x0100, "volume が 1.0 であること");
  assertAllZero(mvhd.body.subarray(22, 24), "mvhd の reserved");
  assertAllZero(mvhd.body.subarray(24, 32), "mvhd の reserved[2]");
  assertUnityMatrix(mvhd.body, 32, "mvhd");
  assertAllZero(mvhd.body.subarray(68, 92), "mvhd の pre_defined 24 バイト");
  assert.equal(
    readUint32(mvhd.body, 92, "mvhd"),
    trackId + 1,
    "next_track_ID が trackId + 1 であること",
  );
}

/**
 * tkhd の固定フィールドを検証する
 *
 * 映像は volume 0 で width / height を 16.16 固定小数点にし、音声は volume
 * 0x0100 (1.0) で width / height 0 とする。
 */
function assertTkhd(
  box: ParsedBox,
  trackId: number,
  isVideo: boolean,
  width: number,
  height: number,
): void {
  const tkhd = parseFullBox(box, "tkhd");
  assert.equal(box.size, 92, "tkhd のサイズが 92 であること");
  assert.equal(tkhd.version, 0, "tkhd の version が 0 であること");
  assert.equal(tkhd.flags, 0x000007, "tkhd の flags が 0x000007 であること");
  assert.equal(readUint32(tkhd.body, 0, "tkhd"), 0, "creation_time が 0 であること");
  assert.equal(readUint32(tkhd.body, 4, "tkhd"), 0, "modification_time が 0 であること");
  assert.equal(readUint32(tkhd.body, 8, "tkhd"), trackId, "track_ID が trackId であること");
  assert.equal(readUint32(tkhd.body, 12, "tkhd"), 0, "reserved が 0 であること");
  assert.equal(readUint32(tkhd.body, 16, "tkhd"), 0, "duration が 0 であること");
  assertAllZero(tkhd.body.subarray(20, 28), "tkhd の reserved[2]");
  assert.equal(readInt16(tkhd.body, 28, "tkhd"), 0, "layer が 0 であること");
  assert.equal(readInt16(tkhd.body, 30, "tkhd"), 0, "alternate_group が 0 であること");
  assert.equal(
    readUint16(tkhd.body, 32, "tkhd"),
    isVideo ? 0 : 0x0100,
    isVideo ? "映像の volume が 0 であること" : "音声の volume が 1.0 (0x0100) であること",
  );
  assert.equal(readUint16(tkhd.body, 34, "tkhd"), 0, "reserved が 0 であること");
  assertUnityMatrix(tkhd.body, 36, "tkhd");
  assert.equal(
    readUint32(tkhd.body, 72, "tkhd"),
    width * 0x10000,
    "tkhd の width が 16.16 固定小数点であること",
  );
  assert.equal(
    readUint32(tkhd.body, 76, "tkhd"),
    height * 0x10000,
    "tkhd の height が 16.16 固定小数点であること",
  );
}

/**
 * mdhd の固定フィールドを検証する
 */
function assertMdhd(box: ParsedBox, timescale: number): void {
  const mdhd = parseFullBox(box, "mdhd");
  assert.equal(box.size, 32, "mdhd のサイズが 32 であること");
  assert.equal(mdhd.version, 0, "mdhd の version が 0 であること");
  assert.equal(mdhd.flags, 0, "mdhd の flags が 0 であること");
  assert.equal(readUint32(mdhd.body, 0, "mdhd"), 0, "creation_time が 0 であること");
  assert.equal(readUint32(mdhd.body, 4, "mdhd"), 0, "modification_time が 0 であること");
  assert.equal(readUint32(mdhd.body, 8, "mdhd"), timescale, "timescale が timescale であること");
  assert.equal(readUint32(mdhd.body, 12, "mdhd"), 0, "duration が 0 であること");
  assert.equal(readUint16(mdhd.body, 16, "mdhd"), 0x55c4, "language が und (0x55c4) であること");
  assert.equal(readUint16(mdhd.body, 18, "mdhd"), 0, "pre_defined が 0 であること");
}

/**
 * hdlr の固定フィールドを検証する
 */
function assertHdlr(box: ParsedBox, isVideo: boolean): void {
  const hdlr = parseFullBox(box, "hdlr");
  assert.equal(box.size, 45, "hdlr のサイズが 45 であること");
  assert.equal(hdlr.version, 0, "hdlr の version が 0 であること");
  assert.equal(hdlr.flags, 0, "hdlr の flags が 0 であること");
  assert.equal(readUint32(hdlr.body, 0, "hdlr"), 0, "pre_defined が 0 であること");
  assert.equal(
    readAscii(hdlr.body, 4, 4, "hdlr"),
    isVideo ? "vide" : "soun",
    "handler_type が vide / soun であること",
  );
  assertAllZero(hdlr.body.subarray(8, 20), "hdlr の reserved 12 バイト");
  assert.equal(
    readAscii(hdlr.body, 20, 13, "hdlr"),
    isVideo ? "VideoHandler\0" : "SoundHandler\0",
    "name がヌル終端の VideoHandler / SoundHandler であること",
  );
}

/**
 * vmhd / smhd の固定フィールドを検証する
 */
function assertMediaHeader(box: ParsedBox, isVideo: boolean): void {
  assert.equal(
    box.type,
    isVideo ? "vmhd" : "smhd",
    "media header が映像は vmhd、音声は smhd であること",
  );
  const full = parseFullBox(box, box.type);
  if (isVideo) {
    assert.equal(box.size, 20, "vmhd のサイズが 20 であること");
    assert.equal(full.version, 0, "vmhd の version が 0 であること");
    assert.equal(full.flags, 1, "vmhd の flags が 1 であること");
    assertAllZero(full.body, "vmhd の graphicsmode と opcolor");
  } else {
    assert.equal(box.size, 16, "smhd のサイズが 16 であること");
    assert.equal(full.version, 0, "smhd の version が 0 であること");
    assert.equal(full.flags, 0, "smhd の flags が 0 であること");
    assert.equal(readInt16(full.body, 0, "smhd"), 0, "smhd の balance が 0 であること");
    assert.equal(readUint16(full.body, 2, "smhd"), 0, "smhd の reserved が 0 であること");
  }
}

/**
 * dinf > dref > url  の固定フィールドを検証する
 */
function assertDinf(box: ParsedBox): void {
  const dinfChildren = parseBoxes(box.payload, "dinf");
  const dref = expectBox(dinfChildren, "dref", "dinf");
  const drefFull = parseFullBox(dref, "dref");
  assert.equal(drefFull.version, 0, "dref の version が 0 であること");
  assert.equal(drefFull.flags, 0, "dref の flags が 0 であること");
  assert.equal(readUint32(drefFull.body, 0, "dref"), 1, "dref の entry_count が 1 であること");
  const urlBoxes = parseBoxes(drefFull.body.subarray(4), "dref");
  assert.equal(urlBoxes.length, 1, "dref の entry が 1 つであること");
  const urlBox = urlBoxes[0];
  if (urlBox === undefined) {
    throw new Error("dref に url box がない");
  }
  assert.equal(urlBox.type, "url ", "dref の entry が url  box であること");
  assert.equal(urlBox.size, 12, "url  box のサイズが 12 であること");
  const urlFull = parseFullBox(urlBox, "url");
  assert.equal(urlFull.version, 0, "url の version が 0 であること");
  assert.equal(urlFull.flags, 1, "url の flags が self-contained の 1 であること");
  assert.equal(urlFull.body.length, 0, "url が location を持たないこと");
}

/**
 * 空の stts / stsc / stsz / stco を検証する
 */
function assertEmptySampleTables(header: ParsedHeader): void {
  for (const [name, box] of [
    ["stts", header.stts],
    ["stsc", header.stsc],
    ["stco", header.stco],
  ] as const) {
    const full = parseFullBox(box, name);
    assert.equal(full.version, 0, `${name} の version が 0 であること`);
    assert.equal(full.flags, 0, `${name} の flags が 0 であること`);
    assert.equal(readUint32(full.body, 0, name), 0, `${name} の entry_count が 0 であること`);
    assert.equal(full.body.length, 4, `${name} の body が entry_count の 4 バイトだけであること`);
  }
  const stsz = parseFullBox(header.stsz, "stsz");
  assert.equal(stsz.version, 0, "stsz の version が 0 であること");
  assert.equal(stsz.flags, 0, "stsz の flags が 0 であること");
  assert.equal(readUint32(stsz.body, 0, "stsz"), 0, "stsz の sample_size が 0 であること");
  assert.equal(readUint32(stsz.body, 4, "stsz"), 0, "stsz の sample_count が 0 であること");
}

/**
 * trex の固定フィールドを検証する
 */
function assertTrex(box: ParsedBox, trackId: number): void {
  const trex = parseFullBox(box, "trex");
  assert.equal(box.size, 32, "trex のサイズが 32 であること");
  assert.equal(trex.version, 0, "trex の version が 0 であること");
  assert.equal(trex.flags, 0, "trex の flags が 0 であること");
  assert.equal(readUint32(trex.body, 0, "trex"), trackId, "trex の track_ID が trackId であること");
  assert.equal(
    readUint32(trex.body, 4, "trex"),
    1,
    "default_sample_description_index が 1 であること",
  );
  assert.equal(readUint32(trex.body, 8, "trex"), 0, "default_sample_duration が 0 であること");
  assert.equal(readUint32(trex.body, 12, "trex"), 0, "default_sample_size が 0 であること");
  assert.equal(readUint32(trex.body, 16, "trex"), 0, "default_sample_flags が 0 であること");
}

// ─── テスト用の入力と assertion の補助 ─────────────────────────────────────

/**
 * テスト用の VP8 映像設定を返す
 */
function baseVideoTrack(): CmafVideoConfig {
  return { kind: "video", codec: "vp8", width: 640, height: 480 };
}

/**
 * テスト用の Opus 音声設定を返す
 */
function baseAudioTrack(): CmafAudioConfig {
  return { kind: "audio", codec: "opus", sampleRate: 48_000, channelCount: 2 };
}

/**
 * OpusHead を組み立てる
 *
 * OpusHead は little-endian である (RFC 7845 §5.1)。不正な signature / version /
 * channel mapping family を渡せるように値を指定できる。
 */
interface OpusHeadInput {
  channels: number;
  preSkip: number;
  inputSampleRate: number;
  outputGain: number;
  version?: number;
  channelMappingFamily?: number;
  signature?: string;
}

function buildOpusHead(input: OpusHeadInput): Uint8Array {
  const bytes = new Uint8Array(19);
  const view = new DataView(bytes.buffer);
  const signature = input.signature ?? "OpusHead";
  for (let index = 0; index < signature.length && index < 8; index++) {
    bytes[index] = signature.charCodeAt(index);
  }
  view.setUint8(8, input.version ?? 1);
  view.setUint8(9, input.channels);
  view.setUint16(10, input.preSkip, true);
  view.setUint32(12, input.inputSampleRate, true);
  view.setInt16(16, input.outputGain, true);
  view.setUint8(18, input.channelMappingFamily ?? 0);
  return bytes;
}

/**
 * run が CmafError を投げ、メッセージが期待する要素を含むことを確認する
 *
 * 英語メッセージであること、期待値と実際値を含むこと、末尾にピリオドがないことを
 * あわせて確認する。
 */
function expectCmafError(
  run: () => unknown,
  expectedParts: readonly string[],
  message: string,
): CmafError {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  assert.instanceOf(thrown, CmafError, `${message}: CmafError が送出されること`);
  const error = thrown as CmafError;
  assert.equal(error.name, "CmafError", `${message}: name が CmafError であること`);
  for (const part of expectedParts) {
    assert.isTrue(
      error.message.includes(part),
      `${message}: メッセージ "${error.message}" に "${part}" が含まれること`,
    );
  }
  assert.isFalse(error.message.endsWith("."), `${message}: メッセージがピリオドで終わらないこと`);
  return error;
}

// ─── 映像 Header の構造 ────────────────────────────────────────────────────

test("buildCmafHeader: builds the single-trak CMAF video structure for VP8", () => {
  const result = buildCmafHeader({
    trackId: 7,
    timescale: 90_000,
    track: { kind: "video", codec: "vp8", width: 1280, height: 720 },
  });

  // trackInfo は生成した trak の track_ID / mdhd.timescale / hdlr / trex を表し、
  // 保護しない track なので tenc を持たないこと
  assert.deepEqual(
    result.trackInfo,
    {
      trackId: 7,
      timescale: 90_000,
      isVideo: true,
      hasEditList: false,
      trex: {
        defaultSampleDescriptionIndex: 1,
        defaultSampleDuration: 0,
        defaultSampleSize: 0,
        defaultSampleFlags: 0,
      },
    },
    "trackInfo が生成した Header の値を表すこと",
  );
  assert.isFalse("tenc" in result.trackInfo, "trackInfo が tenc を持たないこと");

  const header = parseHeader(result.bytes);
  assertFtyp(header.ftyp);
  assertMvhd(header.mvhd, 7);
  assertTkhd(header.tkhd, 7, true, 1280, 720);
  assertMdhd(header.mdhd, 90_000);
  assertHdlr(header.hdlr, true);
  assertMediaHeader(header.mediaHeader, true);
  assertDinf(header.dinf);
  assertEmptySampleTables(header);
  assertTrex(header.trex, 7);

  // VP8 の VisualSampleEntry: box header 込みの固定部 86 バイト + vpcC 20 バイト
  assert.equal(header.sampleEntry.type, "vp08", "VP8 の sample entry type が vp08 であること");
  assert.equal(
    header.sampleEntry.size,
    106,
    "VisualSampleEntry (86 バイト) と vpcC (20 バイト) の合計が 106 バイトであること",
  );
  const visual = parseVisualSampleEntry(header.sampleEntry);
  assert.equal(visual.width, 1280, "VisualSampleEntry の width が 1280 であること");
  assert.equal(visual.height, 720, "VisualSampleEntry の height が 720 であること");
  const vpcCBox = expectBox(visual.children, "vpcC", "VP8 sample entry");
  assert.equal(vpcCBox.size, 20, "vpcC のサイズが 20 であること");
  const vpcc = parseVpcc(vpcCBox);
  assert.equal(vpcc.version, 1, "vpcC の version が 1 であること");
  assert.equal(vpcc.flags, 0, "vpcC の flags が 0 であること");
  assert.equal(vpcc.profile, 0, "VP8 の profile が 0 であること");
  assert.equal(vpcc.level, 0, "VP8 の level が 0 であること");
  assert.equal(vpcc.bitDepth, 8, "VP8 の bit depth が 8 であること");
  assert.equal(vpcc.chromaSubsampling, 1, "VP8 の chroma_subsampling が 1 (4:2:0) であること");
  assert.isFalse(vpcc.fullRange, "VP8 の video_full_range_flag が 0 であること");
  assert.equal(vpcc.primaries, 1, "VP8 の colour_primaries の既定値が 1 であること");
  assert.equal(vpcc.transfer, 1, "VP8 の transfer_characteristics の既定値が 1 であること");
  assert.equal(vpcc.matrix, 1, "VP8 の matrix_coefficients の既定値が 1 であること");
  assert.equal(vpcc.codecInitializationData.length, 0, "vpcC の初期化データが空であること");
});

test("buildCmafHeader: writes a VP9 sample entry with vpcC parsed from the codec string", () => {
  const result = buildCmafHeader({
    trackId: 4,
    timescale: 90_000,
    track: {
      kind: "video",
      codec: "vp09.02.10.10",
      width: 1920,
      height: 1080,
      // matrix だけを指定し、primaries / transfer / fullRange は既定値になることを見る
      colorSpace: { matrix: 6 },
    },
  });
  const header = parseHeader(result.bytes);
  assert.equal(header.sampleEntry.type, "vp09", "VP9 の sample entry type が vp09 であること");
  const visual = parseVisualSampleEntry(header.sampleEntry);
  assert.equal(visual.width, 1920, "VisualSampleEntry の width が 1920 であること");
  assert.equal(visual.height, 1080, "VisualSampleEntry の height が 1080 であること");
  const vpcc = parseVpcc(expectBox(visual.children, "vpcC", "VP9 sample entry"));
  assert.equal(vpcc.profile, 2, "vp09.02.10.10 の profile が 2 であること");
  assert.equal(vpcc.level, 10, "vp09.02.10.10 の level が 10 であること");
  assert.equal(vpcc.bitDepth, 10, "vp09.02.10.10 の bit depth が 10 であること");
  assert.equal(vpcc.chromaSubsampling, 1, "VP9 の chroma_subsampling が 1 であること");
  assert.isFalse(vpcc.fullRange, "色指定の無い fullRange が false であること");
  assert.equal(vpcc.primaries, 1, "primaries 未指定の既定値が 1 であること");
  assert.equal(vpcc.transfer, 1, "transfer 未指定の既定値が 1 であること");
  assert.equal(vpcc.matrix, 6, "指定した matrix_coefficients が 6 であること");
  assertTkhd(header.tkhd, 4, true, 1920, 1080);
});

test("buildCmafHeader: applies colorSpace values to vpcC", () => {
  const result = buildCmafHeader({
    trackId: 1,
    timescale: 90_000,
    track: {
      ...baseVideoTrack(),
      colorSpace: { primaries: 9, transfer: 16, matrix: 9, fullRange: true },
    },
  });
  const header = parseHeader(result.bytes);
  const visual = parseVisualSampleEntry(header.sampleEntry);
  const vpcc = parseVpcc(expectBox(visual.children, "vpcC", "VP8 sample entry"));
  assert.isTrue(vpcc.fullRange, "video_full_range_flag が 1 であること");
  assert.equal(vpcc.primaries, 9, "colour_primaries が 9 であること");
  assert.equal(vpcc.transfer, 16, "transfer_characteristics が 16 であること");
  assert.equal(vpcc.matrix, 9, "matrix_coefficients が 9 であること");
  assert.equal(vpcc.bitDepth, 8, "bit depth が 8 のままであること");
  assert.equal(vpcc.chromaSubsampling, 1, "chroma_subsampling が 1 のままであること");
});

test("buildCmafHeader: writes an AV1 sample entry with av1C and colr", () => {
  const result = buildCmafHeader({
    trackId: 5,
    timescale: 1_000_000,
    track: {
      kind: "video",
      codec: "av01.0.04M.08",
      width: 1280,
      height: 720,
    },
  });
  const header = parseHeader(result.bytes);
  // AV1 Codec ISO Media File Format Binding §2.1 は av01 brand を compatible_brands に
  // 含めることを MUST としている。
  assertFtyp(header.ftyp, ["cmfc", "iso5", "iso6", "mp41", "av01"]);
  assert.equal(header.sampleEntry.type, "av01", "AV1 の sample entry type が av01 であること");
  // VisualSampleEntry の固定部 86 バイト + av1C 12 バイト + colr 19 バイト
  assert.equal(
    header.sampleEntry.size,
    117,
    "VisualSampleEntry (86 バイト) と av1C (12 バイト) と colr (19 バイト) の合計が 117 バイトであること",
  );
  const visual = parseVisualSampleEntry(header.sampleEntry);
  assert.equal(visual.width, 1280, "VisualSampleEntry の width が 1280 であること");
  assert.equal(visual.height, 720, "VisualSampleEntry の height が 720 であること");
  assert.deepEqual(
    visual.children.map((box) => box.type),
    ["av1C", "colr"],
    "AV1 sample entry の子 box が av1C / colr の順であること",
  );

  const av1cBox = expectBox(visual.children, "av1C", "AV1 sample entry");
  assert.equal(av1cBox.size, 12, "av1C のサイズが 12 であること");
  const av1c = parseAv1C(av1cBox);
  assert.equal(av1c.marker, 1, "av1C の marker が 1 であること");
  assert.equal(av1c.version, 1, "av1C の version が 1 であること");
  assert.equal(av1c.profile, 0, "av01.0.04M.08 の seq_profile が 0 であること");
  assert.equal(av1c.level, 4, "av01.0.04M.08 の seq_level_idx_0 が 4 であること");
  assert.equal(av1c.tier, 0, "M tier の seq_tier_0 が 0 であること");
  assert.equal(av1c.highBitDepth, 0, "8 bit の high_bitdepth が 0 であること");
  assert.equal(av1c.twelveBit, 0, "8 bit の twelve_bit が 0 であること");
  assert.equal(av1c.monochrome, 0, "既定の monochrome が 0 であること");
  assert.equal(av1c.chromaSubsamplingX, 1, "既定の chroma_subsampling_x が 1 であること");
  assert.equal(av1c.chromaSubsamplingY, 1, "既定の chroma_subsampling_y が 1 であること");
  assert.equal(av1c.chromaSamplePosition, 0, "既定の chroma_sample_position が 0 であること");
  assert.equal(
    av1c.initialPresentationDelayPresent,
    0,
    "initial_presentation_delay_present が 0 であること",
  );
  assert.equal(av1c.configOBUs.length, 0, "configOBUs が空であること");

  const colr = parseColr(expectBox(visual.children, "colr", "AV1 sample entry"));
  assert.equal(colr.primaries, 1, "AV1 の既定の colour_primaries が 1 であること");
  assert.equal(colr.transfer, 1, "AV1 の既定の transfer_characteristics が 1 であること");
  assert.equal(colr.matrix, 1, "AV1 の既定の matrix_coefficients が 1 であること");
  assert.isFalse(colr.fullRange, "AV1 の既定の full_range_flag が 0 であること");
  assertTkhd(header.tkhd, 5, true, 1280, 720);
});

test("buildCmafHeader: reads AV1 optional parameters and color fields", () => {
  const result = buildCmafHeader({
    trackId: 1,
    timescale: 90_000,
    track: {
      kind: "video",
      codec: "av01.0.04M.10.0.111.09.16.09.0",
      width: 1920,
      height: 1080,
    },
  });
  const header = parseHeader(result.bytes);
  const visual = parseVisualSampleEntry(header.sampleEntry);
  const av1c = parseAv1C(expectBox(visual.children, "av1C", "AV1 sample entry"));
  // av01.0.04M.10.0.111.09.16.09.0 は 10 bit、4:2:0、chroma_sample_position=1 を表す。
  assert.equal(av1c.tier, 0, "M tier の seq_tier_0 が 0 であること");
  assert.equal(av1c.highBitDepth, 1, "10 bit の high_bitdepth が 1 であること");
  assert.equal(av1c.twelveBit, 0, "10 bit の twelve_bit が 0 であること");
  assert.equal(av1c.monochrome, 0, "monochrome が 0 であること");
  assert.equal(av1c.chromaSubsamplingX, 1, "chroma_subsampling_x が 1 であること");
  assert.equal(av1c.chromaSubsamplingY, 1, "chroma_subsampling_y が 1 であること");
  assert.equal(av1c.chromaSamplePosition, 1, "chroma_sample_position が 1 であること");
  const colr = parseColr(expectBox(visual.children, "colr", "AV1 sample entry"));
  assert.equal(colr.primaries, 9, "colour_primaries が 9 であること");
  assert.equal(colr.transfer, 16, "transfer_characteristics が 16 であること");
  assert.equal(colr.matrix, 9, "matrix_coefficients が 9 であること");
  assert.isFalse(colr.fullRange, "full_range_flag が 0 であること");
});

test("buildCmafHeader: uses colorSpace option for AV1 colr", () => {
  const result = buildCmafHeader({
    trackId: 1,
    timescale: 90_000,
    track: {
      kind: "video",
      codec: "av01.0.04M.08",
      width: 640,
      height: 480,
      colorSpace: { primaries: 9, transfer: 16, matrix: 9, fullRange: true },
    },
  });
  const header = parseHeader(result.bytes);
  const visual = parseVisualSampleEntry(header.sampleEntry);
  const colr = parseColr(expectBox(visual.children, "colr", "AV1 sample entry"));
  assert.equal(colr.primaries, 9, "colorSpace の colour_primaries が colr に載ること");
  assert.equal(colr.transfer, 16, "colorSpace の transfer_characteristics が colr に載ること");
  assert.equal(colr.matrix, 9, "colorSpace の matrix_coefficients が colr に載ること");
  assert.isTrue(colr.fullRange, "colorSpace の fullRange が colr に載ること");
});

test("buildCmafHeader: writes an hvc1 sample entry with hvcC", () => {
  const description = makeHvcC();
  assert.equal(
    deriveHevcCodecString(description, "hvc1"),
    "hvc1.1.6.L93.B0",
    "既定の hvcC から hvc1.1.6.L93.B0 が導出されること",
  );
  const result = buildCmafHeader({
    trackId: 6,
    timescale: 1_000_000,
    track: {
      kind: "video",
      codec: "hvc1.1.6.L93.B0",
      width: 1280,
      height: 720,
      description,
    },
  });
  const header = parseHeader(result.bytes);
  assertFtyp(header.ftyp);
  assert.equal(header.sampleEntry.type, "hvc1", "H.265 の sample entry type が hvc1 であること");
  // VisualSampleEntry の固定部 86 バイト + hvcC box (8 バイト + HEVC record)
  assert.equal(
    header.sampleEntry.size,
    86 + 8 + description.length,
    "VisualSampleEntry と hvcC の合計サイズが一致すること",
  );
  const visual = parseVisualSampleEntry(header.sampleEntry);
  assert.equal(visual.width, 1280, "VisualSampleEntry の width が 1280 であること");
  assert.equal(visual.height, 720, "VisualSampleEntry の height が 720 であること");
  assert.deepEqual(
    visual.children.map((box) => box.type),
    ["hvcC"],
    "H.265 sample entry の子 box が hvcC であること",
  );
  const hvcC = expectBox(visual.children, "hvcC", "HEVC sample entry");
  assert.equal(hvcC.size, 8 + description.length, "hvcC のサイズが record + header であること");
  assert.deepEqual(
    Array.from(hvcC.payload),
    Array.from(description),
    "hvcC の payload が HEVCDecoderConfigurationRecord と一致すること",
  );
  assertTkhd(header.tkhd, 6, true, 1280, 720);
});

test("buildCmafHeader: writes an hev1 sample entry with hvcC without parameter sets", () => {
  // hev1 は parameter set をサンプル内に置けるため、hvcC の NAL unit array が空でもよい
  const description = makeHvcC({ arrays: [] });
  assert.equal(
    deriveHevcCodecString(description, "hev1"),
    "hev1.1.6.L93.B0",
    "空の NAL unit array を持つ hvcC から hev1.1.6.L93.B0 が導出されること",
  );
  const result = buildCmafHeader({
    trackId: 1,
    timescale: 90_000,
    track: {
      kind: "video",
      codec: "hev1.1.6.L93.B0",
      width: 640,
      height: 480,
      description,
    },
  });
  const header = parseHeader(result.bytes);
  assert.equal(header.sampleEntry.type, "hev1", "H.265 の sample entry type が hev1 であること");
  const visual = parseVisualSampleEntry(header.sampleEntry);
  const hvcC = expectBox(visual.children, "hvcC", "HEVC sample entry");
  assert.deepEqual(
    Array.from(hvcC.payload),
    Array.from(description),
    "空の NAL unit array を持つ hvcC がそのまま書かれること",
  );
});

test("deriveHevcCodecString: derives profile space, tier, compatibility flags, and level", () => {
  const description = makeHvcC({
    profileSpace: 1,
    tierFlag: 1,
    profileIdc: 5,
    profileCompatibilityFlags: 0x0000_0001,
    constraints: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
    levelIdc: 150,
  });
  // profileSpace A、profile 5、compatibility flags のビット反転 (1 -> 80000000)、
  // tier H、level 150。constraint はすべて 0 なので末尾に付かない。
  assert.equal(
    deriveHevcCodecString(description, "hvc1"),
    "hvc1.A5.80000000.H150",
    "profile space / tier / compatibility flags / level が codec 文字列に反映されること",
  );
});

test("buildCmafHeader: ignores the video description because vpcC has no initialization data", () => {
  // VP8 / VP9 の vpcC は codec_initialization_data を空にするため、description を
  // 渡しても生成 bytes が変わらないことを確認する
  const withoutDescription = buildCmafHeader({
    trackId: 1,
    timescale: 90_000,
    track: baseVideoTrack(),
  });
  const withDescription = buildCmafHeader({
    trackId: 1,
    timescale: 90_000,
    track: { ...baseVideoTrack(), description: Uint8Array.of(0xde, 0xad, 0xbe, 0xef) },
  });
  assert.deepEqual(
    Array.from(withDescription.bytes),
    Array.from(withoutDescription.bytes),
    "description の有無で生成 bytes が変わらないこと",
  );
  const header = parseHeader(withDescription.bytes);
  const visual = parseVisualSampleEntry(header.sampleEntry);
  const vpcc = parseVpcc(expectBox(visual.children, "vpcC", "VP8 sample entry"));
  assert.equal(vpcc.codecInitializationData.length, 0, "vpcC の初期化データが空であること");
});

test("buildCmafHeader: accepts maximum uint32 trackId and timescale", () => {
  // trackId + 1 が u32 に収まる最大値と、width / height / timescale の最大値を受け付ける
  const result = buildCmafHeader({
    trackId: 0xffff_fffe,
    timescale: 0xffff_ffff,
    track: { kind: "video", codec: "vp8", width: 0xffff, height: 0xffff },
  });
  const header = parseHeader(result.bytes);
  const mvhd = parseFullBox(header.mvhd, "mvhd");
  assert.equal(
    readUint32(mvhd.body, 92, "mvhd"),
    0xffff_ffff,
    "next_track_ID が u32 の最大値 4294967295 であること",
  );
  const tkhd = parseFullBox(header.tkhd, "tkhd");
  assert.equal(
    readUint32(tkhd.body, 8, "tkhd"),
    0xffff_fffe,
    "track_ID が最大の 4294967294 であること",
  );
  assert.equal(
    readUint32(tkhd.body, 72, "tkhd"),
    0xffff * 0x10000,
    "width 65535 の 16.16 が u32 に収まること",
  );
  assert.equal(
    readUint32(tkhd.body, 76, "tkhd"),
    0xffff * 0x10000,
    "height 65535 の 16.16 が u32 に収まること",
  );
  const mdhd = parseFullBox(header.mdhd, "mdhd");
  assert.equal(
    readUint32(mdhd.body, 8, "mdhd"),
    0xffff_ffff,
    "mdhd の timescale が最大の 4294967295 であること",
  );
  const visual = parseVisualSampleEntry(header.sampleEntry);
  assert.equal(visual.width, 0xffff, "VisualSampleEntry の width が 65535 であること");
  assert.equal(visual.height, 0xffff, "VisualSampleEntry の height が 65535 であること");
  assert.equal(result.trackInfo.trackId, 0xffff_fffe, "trackInfo.trackId が入力どおりであること");
  assert.equal(
    result.trackInfo.timescale,
    0xffff_ffff,
    "trackInfo.timescale が入力どおりであること",
  );
});

// ─── 音声 Header の構造 ────────────────────────────────────────────────────

test("buildCmafHeader: writes an Opus audio structure with default dOps", () => {
  const result = buildCmafHeader({
    trackId: 2,
    timescale: 48_000,
    track: { kind: "audio", codec: "opus", sampleRate: 48_000, channelCount: 2 },
  });
  assert.deepEqual(
    result.trackInfo,
    {
      trackId: 2,
      timescale: 48_000,
      isVideo: false,
      hasEditList: false,
      trex: {
        defaultSampleDescriptionIndex: 1,
        defaultSampleDuration: 0,
        defaultSampleSize: 0,
        defaultSampleFlags: 0,
      },
    },
    "音声 track の trackInfo が isVideo false と trex の既定値を持つこと",
  );

  const header = parseHeader(result.bytes);
  assertTkhd(header.tkhd, 2, false, 0, 0);
  assertMdhd(header.mdhd, 48_000);
  assertHdlr(header.hdlr, false);
  assertMediaHeader(header.mediaHeader, false);

  // Opus の AudioSampleEntry: box header 込み 36 バイト + dOps 19 バイト
  assert.equal(header.sampleEntry.type, "Opus", "Opus の sample entry type が Opus であること");
  assert.equal(
    header.sampleEntry.size,
    55,
    "AudioSampleEntry (36 バイト) と dOps (19 バイト) の合計が 55 バイトであること",
  );
  const audio = parseAudioSampleEntry(header.sampleEntry);
  assert.equal(audio.channelCount, 2, "channelcount が channelCount の 2 であること");
  assert.equal(
    audio.sampleRate,
    48_000 * 0x10000,
    "Opus の samplerate が 48000 Hz の 16.16 固定小数点であること",
  );
  const dops = parseDops(expectBox(audio.children, "dOps", "Opus sample entry"));
  assert.equal(dops.version, 0, "dOps の version が 0 であること");
  assert.equal(dops.outputChannelCount, 2, "dOps の OutputChannelCount が 2 であること");
  assert.equal(dops.preSkip, 312, "description 無しの PreSkip が既定値の 312 であること");
  assert.equal(
    dops.inputSampleRate,
    48_000,
    "description 無しの InputSampleRate が sampleRate の 48000 であること",
  );
  assert.equal(dops.outputGain, 0, "description 無しの OutputGain が 0 であること");
  assert.equal(dops.channelMappingFamily, 0, "dOps の ChannelMappingFamily が 0 であること");
});

test("buildCmafHeader: reads OpusHead fields from the Opus description", () => {
  // OpusHead の channels / preSkip / inputSampleRate / outputGain が dOps に写り、
  // sample entry の channelcount と samplerate は設定値のままであることを確認する
  const opusHead = buildOpusHead({
    channels: 1,
    preSkip: 960,
    inputSampleRate: 44_100,
    outputGain: -256,
  });
  const result = buildCmafHeader({
    trackId: 1,
    timescale: 48_000,
    track: {
      kind: "audio",
      codec: "opus",
      sampleRate: 48_000,
      channelCount: 1,
      description: opusHead,
    },
  });
  const header = parseHeader(result.bytes);
  const audio = parseAudioSampleEntry(header.sampleEntry);
  assert.equal(
    audio.channelCount,
    1,
    "sample entry の channelcount が channelCount の 1 であること",
  );
  assert.equal(
    audio.sampleRate,
    48_000 * 0x10000,
    "Opus の sample entry の samplerate は 48000 Hz 固定であること",
  );
  const dops = parseDops(expectBox(audio.children, "dOps", "Opus sample entry"));
  assert.equal(
    dops.outputChannelCount,
    1,
    "dOps の OutputChannelCount が OpusHead の channels であること",
  );
  assert.equal(dops.preSkip, 960, "dOps の PreSkip が OpusHead の preSkip であること");
  assert.equal(
    dops.inputSampleRate,
    44_100,
    "dOps の InputSampleRate が OpusHead の inputSampleRate であること",
  );
  assert.equal(dops.outputGain, -256, "dOps の OutputGain が符号付き 16 bit の -256 であること");
  assert.equal(dops.channelMappingFamily, 0, "dOps の ChannelMappingFamily が 0 であること");
});

test("buildCmafHeader: writes an AAC-LC sample entry with a generated ASC", () => {
  const result = buildCmafHeader({
    trackId: 3,
    timescale: 44_100,
    track: { kind: "audio", codec: "mp4a.40.2", sampleRate: 44_100, channelCount: 2 },
  });
  const header = parseHeader(result.bytes);
  assert.equal(header.sampleEntry.type, "mp4a", "AAC-LC の sample entry type が mp4a であること");
  assert.equal(
    header.sampleEntry.size,
    75,
    "AudioSampleEntry (36 バイト) と esds (39 バイト) の合計が 75 バイトであること",
  );
  const audio = parseAudioSampleEntry(header.sampleEntry);
  assert.equal(audio.channelCount, 2, "channelcount が channelCount の 2 であること");
  assert.equal(
    audio.sampleRate,
    44_100 * 0x10000,
    "samplerate が 44100 Hz の 16.16 固定小数点であること",
  );

  const esds = parseEsds(expectBox(audio.children, "esds", "mp4a sample entry"));
  assert.equal(esds.version, 0, "esds の version が 0 であること");
  assert.equal(esds.flags, 0, "esds の flags が 0 であること");
  assert.equal(esds.esDescriptor.tag, 0x03, "ES_Descriptor の tag が 0x03 であること");
  assert.equal(esds.esDescriptor.declaredLength, 25, "ES_Descriptor の長さが 25 であること");
  assert.equal(
    esds.esDescriptor.lengthFieldLength,
    1,
    "ES_Descriptor の length が 1 バイトであること",
  );
  assert.equal(esds.esId, 1, "ES_ID が 1 であること");
  assert.equal(esds.esFlags, 0, "ES flags が 0 であること");
  assert.equal(
    esds.decoderConfigDescriptor.tag,
    0x04,
    "DecoderConfigDescriptor の tag が 0x04 であること",
  );
  assert.equal(
    esds.decoderConfigDescriptor.declaredLength,
    17,
    "DecoderConfigDescriptor の長さが 17 であること",
  );
  assert.equal(esds.objectTypeIndication, 0x40, "objectTypeIndication が 0x40 であること");
  assert.equal(esds.streamTypeByte, 0x15, "streamType のバイトが 0x15 であること");
  assert.equal(esds.bufferSizeDb, 0, "bufferSizeDB が 0 であること");
  assert.equal(esds.maxBitrate, 0, "maxBitrate が 0 であること");
  assert.equal(esds.avgBitrate, 0, "avgBitrate が 0 であること");
  assert.equal(esds.decoderSpecificInfo.tag, 0x05, "DecoderSpecificInfo の tag が 0x05 であること");
  assert.equal(
    esds.decoderSpecificInfo.declaredLength,
    2,
    "DecoderSpecificInfo の長さが ASC の 2 であること",
  );
  // 44.1 kHz (samplingFrequencyIndex 4) ステレオ (channelConfiguration 2) の
  // AAC-LC ASC: 00010 0100 0010 000 を 2 バイトに並べると 0x12 0x10 になる
  assert.deepEqual(
    Array.from(esds.audioSpecificConfig),
    [0x12, 0x10],
    "生成された ASC が 44.1 kHz ステレオの AAC-LC であること",
  );
  assert.equal(esds.slConfigDescriptor.tag, 0x06, "SLConfigDescriptor の tag が 0x06 であること");
  assert.equal(
    esds.slConfigDescriptor.declaredLength,
    1,
    "SLConfigDescriptor の長さが 1 であること",
  );
  assert.deepEqual(
    Array.from(esds.slConfigDescriptor.payload),
    [0x02],
    "SLConfigDescriptor の predefined が 0x02 であること",
  );
});

test("buildCmafHeader: zeroes the mp4a samplerate field above 65535 Hz", () => {
  // 96000 Hz は 16.16 固定小数点の整数部 (16 bit) に収まらないため、sample entry の
  // samplerate は 0 とし、実際の周波数は ASC の samplingFrequencyIndex 0 に任せる
  const result = buildCmafHeader({
    trackId: 1,
    timescale: 96_000,
    track: { kind: "audio", codec: "mp4a.40.2", sampleRate: 96_000, channelCount: 2 },
  });
  const header = parseHeader(result.bytes);
  const audio = parseAudioSampleEntry(header.sampleEntry);
  assert.equal(audio.channelCount, 2, "channelcount が 2 であること");
  assert.equal(audio.sampleRate, 0, "65535 Hz を超える sampleRate の samplerate が 0 であること");
  const esds = parseEsds(expectBox(audio.children, "esds", "mp4a sample entry"));
  // 96 kHz (samplingFrequencyIndex 0) ステレオの ASC
  assert.deepEqual(
    Array.from(esds.audioSpecificConfig),
    [0x10, 0x10],
    "ASC が 96 kHz ステレオの AAC-LC であること",
  );
});

test("buildCmafHeader: uses the AAC description as the AudioSpecificConfig", () => {
  // FFmpeg が AAC-LC に付ける 5 バイトの ASC (48 kHz モノラルの 2 バイト + SBR 無効の
  // syncExtension)。生成した 2 バイトの ASC ではなく、description をそのまま運ぶことを確認する
  const description = Uint8Array.of(0x11, 0x88, 0x56, 0xe5, 0x00);
  const result = buildCmafHeader({
    trackId: 1,
    timescale: 48_000,
    track: {
      kind: "audio",
      codec: "mp4a.40.2",
      sampleRate: 48_000,
      channelCount: 1,
      description,
    },
  });
  const header = parseHeader(result.bytes);
  assert.equal(
    header.sampleEntry.size,
    78,
    "AudioSampleEntry (36) と esds (42) の合計が 78 バイトであること",
  );
  const audio = parseAudioSampleEntry(header.sampleEntry);
  assert.equal(audio.channelCount, 1, "channelcount が 1 であること");
  assert.equal(audio.sampleRate, 48_000 * 0x10000, "samplerate が 48000 Hz の 16.16 であること");
  const esds = parseEsds(expectBox(audio.children, "esds", "mp4a sample entry"));
  assert.equal(
    esds.decoderSpecificInfo.declaredLength,
    5,
    "DecoderSpecificInfo の長さが description の 5 であること",
  );
  assert.deepEqual(
    Array.from(esds.audioSpecificConfig),
    [0x11, 0x88, 0x56, 0xe5, 0x00],
    "description がそのまま ASC として運ばれること",
  );
  // 5 バイトの ASC に伴う descriptor 長: DSI 7 + 固定部 13 = DCD 20、DCD 22 + 3 + 3 = ES 28
  assert.equal(esds.decoderSpecificInfo.declaredLength, 5, "DSI の長さが 5 であること");
  assert.equal(
    esds.decoderConfigDescriptor.declaredLength,
    20,
    "DecoderConfigDescriptor の長さが 20 であること",
  );
  assert.equal(esds.esDescriptor.declaredLength, 28, "ES_Descriptor の長さが 28 であること");
  assert.equal(
    esds.esDescriptor.lengthFieldLength,
    1,
    "ES_Descriptor の length が 1 バイトであること",
  );
});

test("buildCmafHeader: maps AAC-LC 8 channels to channelConfiguration 7", () => {
  // ISO/IEC 14496-3 の channelConfiguration 7 は 7.1 (8 チャンネル) を表す。
  // 8..15 は reserved なので channelCount 8 は ASC にそのまま 8 を書かず 7 にする。
  // sample entry の channelcount は実際のチャンネル数 8 のままである。
  const result = buildCmafHeader({
    trackId: 1,
    timescale: 48_000,
    track: { kind: "audio", codec: "mp4a.40.2", sampleRate: 48_000, channelCount: 8 },
  });
  const header = parseHeader(result.bytes);
  const audio = parseAudioSampleEntry(header.sampleEntry);
  assert.equal(
    audio.channelCount,
    8,
    "sample entry の channelcount が実際の 8 チャンネルであること",
  );
  assert.equal(audio.sampleRate, 48_000 * 0x10000, "samplerate が 48000 Hz の 16.16 であること");
  const esds = parseEsds(expectBox(audio.children, "esds", "mp4a sample entry"));
  // 48 kHz (samplingFrequencyIndex 3) / channelConfiguration 7 の ASC:
  // 00010 0011 0111 000 を 2 バイトに並べると 0x11 0xB8 になる
  assert.deepEqual(
    Array.from(esds.audioSpecificConfig),
    [0x11, 0xb8],
    "8 チャンネルの ASC が channelConfiguration 7 (7.1) であること",
  );
});

test("buildCmafHeader: encodes multi-byte esds descriptor lengths", () => {
  // 200 バイトの ASC は descriptor length が 1 バイトに収まらず、2 バイトの
  // 可変長形式 (0x81 0x48 など) になる。ES / DCD / DSI の各長さが正しく計算され、
  // 各 descriptor が宣言した長さで次の descriptor に続くことを確認する
  const description = new Uint8Array(200).fill(0xab);
  const result = buildCmafHeader({
    trackId: 1,
    timescale: 48_000,
    track: {
      kind: "audio",
      codec: "mp4a.40.2",
      sampleRate: 48_000,
      channelCount: 2,
      description,
    },
  });
  const header = parseHeader(result.bytes);
  // AudioSampleEntry 36 + esds box 240 = 276
  // esds box = 8 + 4 (FullBox) + ES_Descriptor 228 = 240
  assert.equal(
    header.sampleEntry.size,
    276,
    "200 バイトの ASC を持つ sample entry のサイズが 276 であること",
  );
  const audio = parseAudioSampleEntry(header.sampleEntry);
  const esds = parseEsds(expectBox(audio.children, "esds", "mp4a sample entry"));

  // DSI: tag 5、length 2 バイト (0x81 0x48 = 200)、payload 200
  assert.equal(esds.decoderSpecificInfo.declaredLength, 200, "DSI の宣言長が 200 であること");
  assert.equal(
    esds.decoderSpecificInfo.lengthFieldLength,
    2,
    "DSI の length が 2 バイトであること",
  );
  assert.deepEqual(
    Array.from(esds.decoderSpecificInfo.lengthFieldBytes),
    [0x81, 0x48],
    "DSI の length が 0x81 0x48 (200) であること",
  );
  assert.deepEqual(
    Array.from(esds.audioSpecificConfig),
    Array.from(description),
    "200 バイトの description がそのまま ASC として運ばれること",
  );

  // DCD: 固定部 13 + DSI (1 + 2 + 200 = 203) = 216、length は 0x81 0x58
  assert.equal(
    esds.decoderConfigDescriptor.declaredLength,
    216,
    "DecoderConfigDescriptor の宣言長が 216 であること",
  );
  assert.equal(
    esds.decoderConfigDescriptor.lengthFieldLength,
    2,
    "DecoderConfigDescriptor の length が 2 バイトであること",
  );
  assert.deepEqual(
    Array.from(esds.decoderConfigDescriptor.lengthFieldBytes),
    [0x81, 0x58],
    "DecoderConfigDescriptor の length が 0x81 0x58 (216) であること",
  );

  // ES: ES_ID 2 + flags 1 + DCD (1 + 2 + 216 = 219) + SLConfig 3 = 225、
  // length は 0x81 0x61
  assert.equal(esds.esDescriptor.declaredLength, 225, "ES_Descriptor の宣言長が 225 であること");
  assert.equal(
    esds.esDescriptor.lengthFieldLength,
    2,
    "ES_Descriptor の length が 2 バイトであること",
  );
  assert.deepEqual(
    Array.from(esds.esDescriptor.lengthFieldBytes),
    [0x81, 0x61],
    "ES_Descriptor の length が 0x81 0x61 (225) であること",
  );
  assert.equal(esds.slConfigDescriptor.tag, 0x06, "SLConfigDescriptor の tag が 0x06 であること");
  assert.deepEqual(
    Array.from(esds.slConfigDescriptor.payload),
    [0x02],
    "SLConfigDescriptor の predefined が 0x02 であること",
  );
});

// ─── 未対応 codec と不正入力 ───────────────────────────────────────────────

test("buildCmafHeader: rejects unsupported video codecs with CmafError", () => {
  // H.264 は未対応であり、VP8 / VP9 / AV1 / H.265 以外の映像 codec は受け付けない
  const codecs = ["avc1.42E01E", "vp9"];
  for (const codec of codecs) {
    expectCmafError(
      () =>
        buildCmafHeader({
          trackId: 1,
          timescale: 90_000,
          track: { kind: "video", codec, width: 640, height: 480 },
        }),
      [
        "unsupported video codec",
        `"${codec}"`,
        `"vp8"`,
        `"vp09.PP.LL.DD"`,
        `"av01.P.LLT.DD"`,
        `"hvc1..."`,
        `"hev1..."`,
      ],
      `未対応の映像 codec ${codec}`,
    );
  }
});

test("buildCmafHeader: rejects invalid VP9 codec strings with CmafError", () => {
  const cases: { codec: string; expectedParts: readonly string[]; description: string }[] = [
    {
      codec: "vp09.01.10.08",
      expectedParts: ["unsupported VP9 profile", "1", "0 or 2"],
      description: "profile 1",
    },
    {
      codec: "vp09.03.10.08",
      expectedParts: ["unsupported VP9 profile", "3", "0 or 2"],
      description: "profile 3",
    },
    {
      codec: "vp09.00.10.09",
      expectedParts: ["invalid VP9 bit depth", "9", "8, 10, or 12"],
      description: "bit depth 9",
    },
    {
      codec: "vp09.00.256.08",
      expectedParts: ["invalid VP9 level", "0-255", "256"],
      description: "level 256",
    },
    {
      codec: "vp09.00.10",
      expectedParts: ["invalid VP9 codec", "vp09.PP.LL.DD"],
      description: "フィールド不足",
    },
    {
      codec: "vp09.00.10.08.1",
      expectedParts: ["invalid VP9 codec", "vp09.PP.LL.DD"],
      description: "フィールド過多",
    },
    {
      codec: "vp09.aa.10.08",
      expectedParts: ["invalid VP9 codec", "vp09.PP.LL.DD"],
      description: "非数値の profile",
    },
  ];
  for (const testCase of cases) {
    expectCmafError(
      () =>
        buildCmafHeader({
          trackId: 1,
          timescale: 90_000,
          track: { kind: "video", codec: testCase.codec, width: 640, height: 480 },
        }),
      testCase.expectedParts,
      `不正な VP9 codec (${testCase.description})`,
    );
  }
});

test("buildCmafHeader: rejects invalid AV1 codec strings with CmafError", () => {
  const cases: { codec: string; expectedParts: readonly string[]; description: string }[] = [
    {
      codec: "av01.1.04M.08",
      expectedParts: ["unsupported AV1 profile", "1", "expected 0"],
      description: "Main profile 以外",
    },
    {
      codec: "av01.0.04M.12",
      expectedParts: ["invalid AV1 bit depth", "12", "expected 8 or 10"],
      description: "bit depth 12",
    },
    {
      codec: "av01.0.32M.08",
      expectedParts: ["invalid AV1 level", "32", "0-31"],
      description: "level 32",
    },
    {
      codec: "av01.0.00H.08",
      expectedParts: ["invalid AV1 tier", "H", "level 4"],
      description: "level 4 未満の high tier",
    },
    {
      codec: "av01.0.04M.08.0",
      expectedParts: ["invalid AV1 codec", "av01.P.LLT.DD", "optional"],
      description: "optional field が一部だけ",
    },
    {
      codec: "av01.0.04M.08.1.110.01.01.01.0",
      expectedParts: ["unsupported AV1 monochrome", "1", "mono_chrome 0"],
      description: "monochrome",
    },
    {
      codec: "av01.0.04M.08.0.000.01.01.01.0",
      expectedParts: ["unsupported AV1 chroma subsampling", "000", "4:2:0"],
      description: "4:2:0 以外の chroma subsampling",
    },
    {
      codec: "av01.0.04M.08.0.113.01.01.01.0",
      expectedParts: ["invalid AV1 chroma_sample_position", "3", "0-2"],
      description: "chroma_sample_position 3",
    },
  ];
  for (const testCase of cases) {
    expectCmafError(
      () =>
        buildCmafHeader({
          trackId: 1,
          timescale: 90_000,
          track: { kind: "video", codec: testCase.codec, width: 640, height: 480 },
        }),
      testCase.expectedParts,
      `不正な AV1 codec (${testCase.description})`,
    );
  }
});

test("buildCmafHeader: rejects invalid HEVC codec and hvcC inputs with CmafError", () => {
  const incompleteArrays = defaultHevcArrays();
  const vpsArray = incompleteArrays[0];
  if (vpsArray === undefined) {
    throw new Error("テスト用の VPS array が無い");
  }
  incompleteArrays[0] = { ...vpsArray, completeness: 0 };
  const cases: {
    track: CmafVideoConfig;
    expectedParts: readonly string[];
    description: string;
  }[] = [
    {
      track: { kind: "video", codec: "hvc1.1.6.L93.B0", width: 640, height: 480 },
      expectedParts: ["requires description", "HEVCDecoderConfigurationRecord", "hvcC"],
      description: "hvcC が無い",
    },
    {
      track: {
        kind: "video",
        codec: "hvc1.1.6.L93.B0",
        width: 640,
        height: 480,
        description: makeHvcC({ configurationVersion: 2 }),
      },
      expectedParts: ["invalid HEVC decoder configuration", "configurationVersion", "2"],
      description: "configurationVersion 2",
    },
    {
      track: {
        kind: "video",
        codec: "hvc1.1.6.L93.B0",
        width: 640,
        height: 480,
        description: makeHvcC({ lengthSizeMinusOne: 2 }),
      },
      expectedParts: ["lengthSizeMinusOne", "2", "expected 3"],
      description: "lengthSizeMinusOne 2",
    },
    {
      track: {
        kind: "video",
        codec: "hvc1.1.6.L93.B0",
        width: 640,
        height: 480,
        description: makeHvcC({ arrays: defaultHevcArrays().slice(0, 2) }),
      },
      expectedParts: ["hvc1", "missing PPS"],
      description: "PPS が無い",
    },
    {
      track: {
        kind: "video",
        codec: "hvc1.1.6.L93.B0",
        width: 640,
        height: 480,
        description: makeHvcC({ arrays: incompleteArrays }),
      },
      expectedParts: ["hvc1", "VPS", "not complete"],
      description: "array_completeness が 0",
    },
    {
      track: {
        kind: "video",
        codec: "hvc1.1.6.L120.B0",
        width: 640,
        height: 480,
        description: makeHvcC(),
      },
      expectedParts: ["does not match hvcC description", "hvc1.1.6.L120.B0", "hvc1.1.6.L93.B0"],
      description: "codec 文字列と hvcC の不一致",
    },
    {
      track: {
        kind: "video",
        codec: "hvc1",
        width: 640,
        height: 480,
        description: makeHvcC(),
      },
      expectedParts: ["invalid HEVC codec", "hvc1", "hvc1.", "hev1."],
      description: "hvc1 の接頭辞だけ",
    },
    {
      track: {
        kind: "video",
        codec: "hvc1.1.6.L93.B0",
        width: 640,
        height: 480,
        description: makeHvcC().slice(0, 10),
      },
      expectedParts: ["expected at least 23 bytes", "10"],
      description: "切り詰めた hvcC",
    },
    {
      track: {
        kind: "video",
        codec: "hvc1.1.6.L93.B0",
        width: 640,
        height: 480,
        description: Uint8Array.from([...makeHvcC(), 0x00]),
      },
      expectedParts: ["trailing bytes"],
      description: "hvcC の後ろの余分なバイト",
    },
  ];
  for (const testCase of cases) {
    expectCmafError(
      () => buildCmafHeader({ trackId: 1, timescale: 90_000, track: testCase.track }),
      testCase.expectedParts,
      `不正な HEVC 入力 (${testCase.description})`,
    );
  }
});

test("buildCmafHeader: rejects unsupported audio codecs with CmafError", () => {
  // HE-AAC (mp4a.40.5)、MP3、AC-3 などは対象外であり、opus と mp4a.40.2 以外は拒否する
  const codecs = ["mp4a.40.5", "mp4a.67", "mp3", "ac-3"];
  for (const codec of codecs) {
    expectCmafError(
      () =>
        buildCmafHeader({
          trackId: 1,
          timescale: 48_000,
          track: { kind: "audio", codec, sampleRate: 48_000, channelCount: 2 },
        }),
      ["unsupported audio codec", `"${codec}"`, `"opus"`, `"mp4a.40.2"`],
      `未対応の音声 codec ${codec}`,
    );
  }
});

test("buildCmafHeader: rejects invalid trackId and timescale with CmafError", () => {
  const track = baseVideoTrack();
  const trackIdCases: { trackId: number; expectedParts: readonly string[] }[] = [
    { trackId: 0, expectedParts: ["invalid trackId", "1-4294967295", "0"] },
    { trackId: 1.5, expectedParts: ["invalid trackId", "1-4294967295", "1.5"] },
    {
      trackId: 0x1_0000_0000,
      expectedParts: ["invalid trackId", "1-4294967295", "4294967296"],
    },
    // trackId = 0xffffffff は単体では u32 に収まるが、next_track_ID が u32 を超える
    {
      trackId: 0xffff_ffff,
      expectedParts: ["invalid trackId", "4294967295", "1-4294967294"],
    },
  ];
  for (const testCase of trackIdCases) {
    expectCmafError(
      () => buildCmafHeader({ trackId: testCase.trackId, timescale: 90_000, track }),
      testCase.expectedParts,
      `不正な trackId ${testCase.trackId}`,
    );
  }
  const timescaleCases: { timescale: number; expectedParts: readonly string[] }[] = [
    { timescale: 0, expectedParts: ["invalid timescale", "1-4294967295", "0"] },
    { timescale: 1.5, expectedParts: ["invalid timescale", "1-4294967295", "1.5"] },
    {
      timescale: 0x1_0000_0000,
      expectedParts: ["invalid timescale", "1-4294967295", "4294967296"],
    },
  ];
  for (const testCase of timescaleCases) {
    expectCmafError(
      () => buildCmafHeader({ trackId: 1, timescale: testCase.timescale, track }),
      testCase.expectedParts,
      `不正な timescale ${testCase.timescale}`,
    );
  }
});

test("buildCmafHeader: rejects an invalid track kind at runtime", () => {
  // 型では video / audio に限定されるが、JavaScript から不正な kind が来ても
  // 音声として扱わず CmafError にする
  const invalidTrack = {
    kind: "data",
    codec: "vp8",
    width: 640,
    height: 480,
  } as unknown as CmafTrackConfig;
  expectCmafError(
    () => buildCmafHeader({ trackId: 1, timescale: 90_000, track: invalidTrack }),
    ["invalid track kind", `"video"`, `"audio"`, "data"],
    "kind が video / audio 以外",
  );
});

test("buildCmafHeader: rejects invalid video fields and colorSpace with CmafError", () => {
  const cases: { track: CmafVideoConfig; expectedParts: readonly string[]; description: string }[] =
    [
      {
        track: { ...baseVideoTrack(), width: 0 },
        expectedParts: ["invalid width", "1-65535", "0"],
        description: "width 0",
      },
      {
        track: { ...baseVideoTrack(), width: 0x1_0000 },
        expectedParts: ["invalid width", "1-65535", "65536"],
        description: "width 65536",
      },
      {
        track: { ...baseVideoTrack(), width: 1.5 },
        expectedParts: ["invalid width", "1-65535", "1.5"],
        description: "width が整数でない",
      },
      {
        track: { ...baseVideoTrack(), height: 0 },
        expectedParts: ["invalid height", "1-65535", "0"],
        description: "height 0",
      },
      {
        track: { ...baseVideoTrack(), height: 0x1_0000 },
        expectedParts: ["invalid height", "1-65535", "65536"],
        description: "height 65536",
      },
      {
        track: { ...baseVideoTrack(), colorSpace: { primaries: 256 } },
        expectedParts: ["invalid colorSpace.primaries", "0-255", "256"],
        description: "primaries が u8 を超える",
      },
      {
        track: { ...baseVideoTrack(), colorSpace: { transfer: -1 } },
        expectedParts: ["invalid colorSpace.transfer", "0-255", "-1"],
        description: "transfer が負",
      },
      {
        track: { ...baseVideoTrack(), colorSpace: { matrix: 1.5 } },
        expectedParts: ["invalid colorSpace.matrix", "0-255", "1.5"],
        description: "matrix が整数でない",
      },
      {
        track: {
          ...baseVideoTrack(),
          colorSpace: { fullRange: "yes" as unknown as boolean },
        },
        expectedParts: ["invalid colorSpace.fullRange", "boolean", "yes"],
        description: "fullRange が boolean でない",
      },
    ];
  for (const testCase of cases) {
    expectCmafError(
      () => buildCmafHeader({ trackId: 1, timescale: 90_000, track: testCase.track }),
      testCase.expectedParts,
      `不正な映像設定 (${testCase.description})`,
    );
  }
  // colorSpace 自体が object でない実行時入力も拒否する
  const nonObjectColorSpace = {
    ...baseVideoTrack(),
    colorSpace: null as unknown as CmafColorSpace,
  };
  expectCmafError(
    () => buildCmafHeader({ trackId: 1, timescale: 90_000, track: nonObjectColorSpace }),
    ["invalid colorSpace", "object", "null"],
    "colorSpace が null",
  );
});

test("buildCmafHeader: rejects invalid audio fields with CmafError", () => {
  const cases: { track: CmafAudioConfig; expectedParts: readonly string[]; description: string }[] =
    [
      {
        track: { ...baseAudioTrack(), sampleRate: 0 },
        expectedParts: ["invalid sampleRate", "1-4294967295", "0"],
        description: "sampleRate 0",
      },
      {
        track: { ...baseAudioTrack(), sampleRate: 48_000.5 },
        expectedParts: ["invalid sampleRate", "1-4294967295", "48000.5"],
        description: "sampleRate が整数でない",
      },
      {
        track: { ...baseAudioTrack(), sampleRate: 0x1_0000_0000 },
        expectedParts: ["invalid sampleRate", "1-4294967295", "4294967296"],
        description: "sampleRate が u32 を超える",
      },
      {
        track: { ...baseAudioTrack(), channelCount: 0 },
        expectedParts: ["invalid channelCount", "1-2", "0"],
        description: "Opus の channelCount 0",
      },
      {
        track: { ...baseAudioTrack(), channelCount: 3 },
        expectedParts: ["invalid channelCount", "1-2", "3"],
        description: "Opus の channelCount 3",
      },
      {
        track: {
          kind: "audio",
          codec: "mp4a.40.2",
          sampleRate: 48_000,
          channelCount: 0,
        },
        expectedParts: ["invalid channelCount", "1-6 or 8", "0"],
        description: "AAC の channelCount 0",
      },
      {
        track: {
          kind: "audio",
          codec: "mp4a.40.2",
          sampleRate: 48_000,
          channelCount: 7,
        },
        expectedParts: ["invalid channelCount", "1-6 or 8", "7"],
        description: "AAC の channelCount 7 (channelConfiguration が存在しない)",
      },
      {
        track: {
          kind: "audio",
          codec: "mp4a.40.2",
          sampleRate: 48_000,
          channelCount: 9,
        },
        expectedParts: ["invalid channelCount", "1-6 or 8", "9"],
        description: "AAC の channelCount 9",
      },
    ];
  for (const testCase of cases) {
    expectCmafError(
      () => buildCmafHeader({ trackId: 1, timescale: 48_000, track: testCase.track }),
      testCase.expectedParts,
      `不正な音声設定 (${testCase.description})`,
    );
  }
});

test("buildCmafHeader: rejects invalid OpusHead descriptions with CmafError", () => {
  const cases: {
    description: Uint8Array;
    channelCount: number;
    expectedParts: readonly string[];
    message: string;
  }[] = [
    {
      description: new Uint8Array(18),
      channelCount: 1,
      expectedParts: ["invalid OpusHead description", "at least 19 bytes", "18"],
      message: "18 バイトの OpusHead",
    },
    {
      description: buildOpusHead({
        channels: 1,
        preSkip: 312,
        inputSampleRate: 48_000,
        outputGain: 0,
        signature: "NotOpus!",
      }),
      channelCount: 1,
      expectedParts: ["invalid OpusHead description", `"OpusHead"`, `"NotOpus!"`],
      message: "signature が OpusHead でない",
    },
    {
      description: buildOpusHead({
        channels: 1,
        preSkip: 312,
        inputSampleRate: 48_000,
        outputGain: 0,
        version: 2,
      }),
      channelCount: 1,
      expectedParts: ["invalid OpusHead description", "version 1", "2"],
      message: "version が 1 でない",
    },
    {
      description: buildOpusHead({
        channels: 1,
        preSkip: 312,
        inputSampleRate: 48_000,
        outputGain: 0,
        channelMappingFamily: 1,
      }),
      channelCount: 1,
      expectedParts: ["invalid OpusHead description", "channel mapping family 0", "1"],
      message: "channel mapping family が 0 でない",
    },
    {
      description: buildOpusHead({
        channels: 0,
        preSkip: 312,
        inputSampleRate: 48_000,
        outputGain: 0,
      }),
      channelCount: 1,
      expectedParts: ["invalid OpusHead description", "1 or 2 channels", "0"],
      message: "channels が 0",
    },
    {
      description: buildOpusHead({
        channels: 3,
        preSkip: 312,
        inputSampleRate: 48_000,
        outputGain: 0,
      }),
      channelCount: 2,
      expectedParts: ["invalid OpusHead description", "1 or 2 channels", "3"],
      message: "channels が 3",
    },
    {
      description: buildOpusHead({
        channels: 1,
        preSkip: 312,
        inputSampleRate: 48_000,
        outputGain: 0,
      }),
      channelCount: 2,
      expectedParts: ["invalid OpusHead description", "channels 1", "channelCount 2"],
      message: "channels が channelCount と一致しない",
    },
  ];
  for (const testCase of cases) {
    expectCmafError(
      () =>
        buildCmafHeader({
          trackId: 1,
          timescale: 48_000,
          track: {
            kind: "audio",
            codec: "opus",
            sampleRate: 48_000,
            channelCount: testCase.channelCount,
            description: testCase.description,
          },
        }),
      testCase.expectedParts,
      testCase.message,
    );
  }
});

test("buildCmafHeader: rejects invalid AAC-LC inputs with CmafError", () => {
  // 空の ASC は復号できないため受け付けない
  expectCmafError(
    () =>
      buildCmafHeader({
        trackId: 1,
        timescale: 48_000,
        track: {
          kind: "audio",
          codec: "mp4a.40.2",
          sampleRate: 48_000,
          channelCount: 2,
          description: new Uint8Array(0),
        },
      }),
    ["invalid AAC description", "non-empty", "0 bytes"],
    "空の AAC description",
  );
  // samplingFrequencyIndex の標準表に無い周波数は generated ASC を作れない
  expectCmafError(
    () =>
      buildCmafHeader({
        trackId: 1,
        timescale: 48_000,
        track: { kind: "audio", codec: "mp4a.40.2", sampleRate: 44_101, channelCount: 2 },
      }),
    ["invalid AAC-LC sampleRate", "44101", "96000", "7350"],
    "標準表にない sampleRate",
  );
});

test("buildCmafHeader: writes CENC protection boxes for video and audio", () => {
  const defaultKID = Uint8Array.from({ length: 16 }, (_, index) => index + 1);
  const cases: {
    readonly track: CmafTrackConfig;
    readonly protectedType: string;
    readonly innerCodec: string;
    readonly codecBoxes: readonly string[];
    readonly isVideo: boolean;
  }[] = [
    {
      track: { kind: "video", codec: "vp09.00.10.08", width: 640, height: 480 },
      protectedType: "encv",
      innerCodec: "vp09",
      codecBoxes: ["vpcC"],
      isVideo: true,
    },
    {
      track: { kind: "audio", codec: "opus", sampleRate: 48_000, channelCount: 2 },
      protectedType: "enca",
      innerCodec: "Opus",
      codecBoxes: ["dOps"],
      isVideo: false,
    },
  ];

  for (const testCase of cases) {
    const result = buildCmafHeader({
      trackId: 3,
      timescale: 1_000_000,
      track: testCase.track,
      protection: { scheme: "cenc", defaultKID, defaultPerSampleIvSize: 8 },
    });
    // trackInfo には parseCmafHeader と同じ tenc の既定値が入る
    assert.deepEqual(result.trackInfo.tenc, {
      defaultIsProtected: true,
      defaultPerSampleIvSize: 8,
    });

    const header = parseHeader(result.bytes);
    const expectedLabel = testCase.isVideo ? "映像" : "音声";
    assert.equal(
      header.sampleEntry.type,
      testCase.protectedType,
      `${expectedLabel}の sample entry type が ${testCase.protectedType} であること`,
    );
    const sampleEntry = testCase.isVideo
      ? parseVisualSampleEntry(header.sampleEntry)
      : parseAudioSampleEntry(header.sampleEntry);
    assert.deepEqual(
      sampleEntry.children.map((box) => box.type),
      [...testCase.codecBoxes, "sinf"],
      `${expectedLabel}の sample entry の子 box が codec 設定と sinf であること`,
    );

    // sinf は frma / schm / schi を持ち、frma に保護前の codec、schi > tenc に
    // cenc の保護情報と default_KID が入る
    const sinf = expectBox(sampleEntry.children, "sinf", `${expectedLabel} sample entry`);
    const sinfChildren = parseBoxes(sinf.payload, "sinf");
    assert.deepEqual(
      sinfChildren.map((box) => box.type),
      ["frma", "schm", "schi"],
      "sinf の子 box が frma / schm / schi の順であること",
    );
    const frma = expectBox(sinfChildren, "frma", "sinf");
    assert.equal(
      readAscii(frma.payload, 0, 4, "frma"),
      testCase.innerCodec,
      "frma が保護前の sample entry の 4CC を示すこと",
    );
    const schm = parseFullBox(expectBox(sinfChildren, "schm", "sinf"), "schm");
    assert.equal(schm.version, 0, "schm の version が 0 であること");
    assert.equal(schm.flags, 0, "schm の flags が 0 であること");
    assert.equal(readAscii(schm.body, 0, 4, "schm"), "cenc", "scheme_type が cenc であること");
    assert.equal(readUint32(schm.body, 4, "schm"), 0x0001_0000, "scheme_version が 1.0 であること");
    const schi = expectBox(sinfChildren, "schi", "sinf");
    const schiChildren = parseBoxes(schi.payload, "schi");
    assert.deepEqual(
      schiChildren.map((box) => box.type),
      ["tenc"],
      "schi の子 box が tenc であること",
    );
    const tenc = parseFullBox(expectBox(schiChildren, "tenc", "schi"), "tenc");
    assert.equal(tenc.version, 0, "tenc の version が 0 であること");
    assert.equal(tenc.flags, 0, "tenc の flags が 0 であること");
    assert.equal(
      tenc.body.length,
      20,
      "tenc の payload が reserved 2 + isProtected 1 + IV サイズ 1 + KID 16 であること",
    );
    assert.deepEqual(
      Array.from(tenc.body.subarray(0, 4)),
      [0, 0, 1, 8],
      "tenc の reserved 2 バイト / default_isProtected / default_Per_Sample_IV_Size が 0 / 0 / 1 / 8 であること",
    );
    assert.deepEqual(
      Array.from(tenc.body.subarray(4)),
      Array.from(defaultKID),
      "tenc の default_KID が指定した KID であること",
    );
  }
});

test("buildCmafHeader: parseCmafPlaybackHeader reads the generated ClearKey protection", () => {
  const defaultKID = Uint8Array.from({ length: 16 }, (_, index) => 0xf0 - index);
  const result = buildCmafHeader({
    trackId: 1,
    timescale: 1_000_000,
    track: { kind: "video", codec: "vp09.00.10.08", width: 640, height: 480 },
    protection: { scheme: "cenc", defaultKID, defaultPerSampleIvSize: 8 },
  });
  const playback = parseCmafPlaybackHeader(result.bytes);
  assert.equal(playback.codec.sampleEntryType, "vp09", "内側の codec が vp09 であること");
  assert.equal(playback.protection?.schemeType, "cenc", "scheme_type が cenc であること");
  assert.isTrue(playback.protection?.defaultIsProtected, "default_isProtected が true であること");
  assert.equal(
    playback.protection?.defaultPerSampleIvSize,
    8,
    "default_Per_Sample_IV_Size が 8 であること",
  );
  assert.deepEqual(playback.protection?.defaultKID, defaultKID, "default_KID が一致すること");
  assert.deepEqual(parseCmafHeader(result.bytes).tenc, result.trackInfo.tenc);
});

// 16 バイトの per-sample IV を指定した保護音声の Header も生成し、読み戻したときに
// tenc の既定値と default_KID が一致することを固定する。
test("buildCmafHeader: writes and parses a 16 byte per-sample IV for protected audio", () => {
  const defaultKID = Uint8Array.from({ length: 16 }, (_, index) => index + 0x80);
  const result = buildCmafHeader({
    trackId: 2,
    timescale: 48_000,
    track: { kind: "audio", codec: "opus", sampleRate: 48_000, channelCount: 2 },
    protection: { scheme: "cenc", defaultKID, defaultPerSampleIvSize: 16 },
  });
  const playback = parseCmafPlaybackHeader(result.bytes);
  assert.equal(playback.codec.sampleEntryType, "Opus");
  assert.equal(playback.protection?.schemeType, "cenc");
  assert.equal(playback.protection?.defaultPerSampleIvSize, 16);
  assert.deepEqual(playback.protection?.defaultKID, defaultKID);
  assert.deepEqual(result.trackInfo.tenc, {
    defaultIsProtected: true,
    defaultPerSampleIvSize: 16,
  });
});

test("buildCmafHeader: rejects invalid CENC protection options with CmafError", () => {
  const defaultKID = new Uint8Array(16);
  const cases: {
    readonly protection: unknown;
    readonly expectedParts: readonly string[];
    readonly message: string;
  }[] = [
    {
      protection: { scheme: "cbcs", defaultKID, defaultPerSampleIvSize: 8 },
      expectedParts: ["unsupported CENC protection scheme", "cenc", "cbcs"],
      message: "cenc 以外の scheme",
    },
    {
      protection: { scheme: "cenc", defaultKID: new Uint8Array(15), defaultPerSampleIvSize: 8 },
      expectedParts: ["invalid CENC defaultKID", "16 bytes", "15 bytes"],
      message: "default_KID の長さが 16 バイトでない",
    },
    {
      protection: { scheme: "cenc", defaultKID, defaultPerSampleIvSize: 0 },
      expectedParts: ["invalid CENC default_Per_Sample_IV_Size", "8 or 16", "0"],
      message: "per-sample IV の長さが 8 でも 16 でもない",
    },
    {
      protection: { scheme: "cenc", defaultKID: "not-a-kid", defaultPerSampleIvSize: 16 },
      expectedParts: ["invalid CENC defaultKID", "expected 16 bytes", "got string"],
      message: "default_KID が Uint8Array でない",
    },
    {
      protection: null,
      expectedParts: ["invalid CENC protection options", "expected an object", "null"],
      message: "CENC 保護設定が null",
    },
    {
      protection: [defaultKID],
      expectedParts: ["invalid CENC protection options", "expected an object", "array"],
      message: "CENC 保護設定が配列",
    },
  ];
  for (const testCase of cases) {
    expectCmafError(
      () =>
        buildCmafHeader({
          trackId: 1,
          timescale: 1_000_000,
          track: { kind: "video", codec: "vp09.00.10.08", width: 640, height: 480 },
          protection: testCase.protection as never,
        }),
      testCase.expectedParts,
      testCase.message,
    );
  }
});
