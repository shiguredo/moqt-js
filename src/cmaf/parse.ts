/**
 * CMAF Header (ftyp + moov) の解析
 *
 * CMAF Header の bytes から LOCMAF の再構成に必要な CmafTrackInfo と、再生に使う
 * codec 設定・CENC 保護情報を取り出す。
 * draft-einarsson-moq-locmaf-02 §6 は、CMAF Header が単一 trak の ftyp + moov で
 * あることと、その解析を呼び出し側が行うことを求める。各 box のレイアウトは
 * ISO/IEC 14496-12 (ISO BMFF)、ISO/IEC 23001-7 (CENC)、ISO/IEC 14496-14 (MP4)、
 * VP Codec ISO Media File Format Binding、Opus in ISOBMFF、ISO/IEC 14496-3 に
 * 基づく。仕様の改訂で box の必須フィールドや制約が変わる可能性がある。
 */

import type { CmafTrackInfo, LocmafTencDefaults, LocmafTrexDefaults } from "../locmaf/types";
import { CmafError } from "./errors";
import type { CmafPlaybackCodec, CmafPlaybackHeader, CmafPlaybackProtection } from "./types";
import { assertIntegerInRange } from "./validation";

/** 32-bit size を持つ ISO BMFF box header の最小長 (size 4 + type 4) */
const BOX_HEADER_SIZE = 8;

/** 64-bit largesize を持つ ISO BMFF box header の長さ (size 4 + type 4 + largesize 8) */
const LARGE_BOX_HEADER_SIZE = 16;

/** 64-bit size を Number へ変換するときの上限。これを超える値は正確に表せない */
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/** VisualSampleEntry の固定部 (box header を含まない) のバイト数 */
const VISUAL_SAMPLE_ENTRY_FIXED_LENGTH = 78;

/** AudioSampleEntry の固定部 (box header を含まない) のバイト数 */
const AUDIO_SAMPLE_ENTRY_FIXED_LENGTH = 28;

/** ISO/IEC 14496-1 の ES_Descriptor の tag */
const DESCRIPTOR_TAG_ES = 0x03;

/** ISO/IEC 14496-1 の DecoderConfigDescriptor の tag */
const DESCRIPTOR_TAG_DECODER_CONFIG = 0x04;

/** ISO/IEC 14496-1 の DecoderSpecificInfo の tag */
const DESCRIPTOR_TAG_DECODER_SPECIFIC_INFO = 0x05;

/** ISO/IEC 14496-1 の descriptor length を表すバイト数の上限 */
const MAX_DESCRIPTOR_LENGTH_BYTES = 4;

/** ES_Descriptor の固定部 (ES_ID 2 バイトと flags 1 バイト) の長さ */
const ES_DESCRIPTOR_FIXED_LENGTH = 3;

/** DecoderConfigDescriptor の固定部 (objectTypeIndication から avgBitrate まで) の長さ */
const DECODER_CONFIG_DESCRIPTOR_FIXED_LENGTH = 13;

/** 保護された映像 sample entry (encv) の frma として受理する sample entry の 4CC */
const PROTECTED_VIDEO_INNER_CODECS: readonly string[] = [
  "avc1",
  "avc3",
  "hvc1",
  "hev1",
  "vp08",
  "vp09",
  "av01",
];

/** 保護された音声 sample entry (enca) の frma として受理する sample entry の 4CC */
const PROTECTED_AUDIO_INNER_CODECS: readonly string[] = ["mp4a", "Opus"];

/**
 * 解析した 1 つの ISO BMFF box
 */
interface ParsedBox {
  /** box type (4 バイトの FourCC) */
  type: string;
  /** box 全体のサイズ (box header を含む) */
  size: number;
  /** box header を除いた payload。入力の subarray で、コピーしない */
  payload: Uint8Array;
  /** 入力全体の先頭から box の先頭までのオフセット */
  offset: number;
  /** box header の長さ (8 または 16) */
  headerSize: number;
}

/**
 * Uint8Array の範囲を DataView にする
 *
 * Uint8Array は subarray の場合があるため、byteOffset と byteLength を指定して
 * この Uint8Array が表す範囲だけを読む。
 */
function makeDataView(data: Uint8Array): DataView {
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

/**
 * DataView の指定位置から 4 文字の FourCC を読む
 *
 * box type は 4 バイトの文字列として扱う。ASCII に限定せず、各バイトを
 * 1 文字へ変換する。
 */
function readFourCC(view: DataView, offset: number): string {
  let text = "";
  for (let index = 0; index < 4; index++) {
    text += String.fromCharCode(view.getUint8(offset + index));
  }
  return text;
}

/**
 * box の payload が指定した長さ以上であることを確認する
 *
 * 必要なフィールドまで読めない box は、暗黙に 0 や短いデータとして扱わず
 * CmafError にする。
 */
function requireBoxPayloadLength(box: ParsedBox, requiredLength: number, fields: string): void {
  if (box.payload.length < requiredLength) {
    throw new CmafError(
      `truncated '${box.type}' box at offset ${box.offset}: expected at least ${requiredLength} payload bytes for ${fields}, got ${box.payload.length}`,
    );
  }
}

/**
 * box の列を先頭から順に解析する
 *
 * ISO/IEC 14496-12 の box は 32 bit の size、4 バイトの type、payload からなる。
 * size==1 のときは size の後に 64 bit の largesize が続き、size==0 のときは
 * 親の末尾までを payload とする。size は box header の長さ以上で、親の範囲を
 * 越えない必要がある。子 box の開始位置は入力全体の先頭からの絶対オフセットで
 * 記録し、エラーメッセージでも使う。
 *
 * containerName はエラーメッセージに出す親の名前、baseOffset は data の先頭が
 * 入力全体の先頭から何バイト目かを表す。
 */
function parseBoxList(data: Uint8Array, containerName: string, baseOffset: number): ParsedBox[] {
  const view = makeDataView(data);
  const boxes: ParsedBox[] = [];
  let offset = 0;
  while (offset < data.length) {
    const remaining = data.length - offset;
    const absoluteOffset = baseOffset + offset;
    // 4 バイトの size と 4 バイトの type を読むだけの長さが無い場合は、壊れた
    // header や末尾のゴミとして扱う
    if (remaining < BOX_HEADER_SIZE) {
      throw new CmafError(
        `truncated box header in ${containerName} at offset ${absoluteOffset}: expected at least ${BOX_HEADER_SIZE} bytes, got ${remaining}`,
      );
    }
    const size32 = view.getUint32(offset, false);
    const type = readFourCC(view, offset + 4);
    let size: number;
    let headerSize: number;
    if (size32 === 1) {
      // size==1 は 64 bit の largesize が続く形式である
      if (remaining < LARGE_BOX_HEADER_SIZE) {
        throw new CmafError(
          `truncated 64-bit box header for '${type}' in ${containerName} at offset ${absoluteOffset}: expected at least ${LARGE_BOX_HEADER_SIZE} bytes, got ${remaining}`,
        );
      }
      const largeSize = view.getBigUint64(offset + 8, false);
      // Number へ変換する前に、正確に表せる範囲と親の範囲に収まることを確認する
      if (largeSize > MAX_SAFE_INTEGER_BIGINT) {
        throw new CmafError(
          `invalid '${type}' box size ${largeSize.toString()} at offset ${absoluteOffset}: exceeds the maximum safe integer ${Number.MAX_SAFE_INTEGER}`,
        );
      }
      if (largeSize < BigInt(LARGE_BOX_HEADER_SIZE)) {
        throw new CmafError(
          `invalid '${type}' box size ${largeSize.toString()} at offset ${absoluteOffset}: expected at least ${LARGE_BOX_HEADER_SIZE} for a 64-bit box header`,
        );
      }
      if (largeSize > BigInt(remaining)) {
        throw new CmafError(
          `invalid '${type}' box size ${largeSize.toString()} at offset ${absoluteOffset}: exceeds remaining ${remaining} bytes in ${containerName}`,
        );
      }
      size = Number(largeSize);
      headerSize = LARGE_BOX_HEADER_SIZE;
    } else if (size32 === 0) {
      // size==0 は親の末尾までを意味する。header の 8 バイトは既に残りに含まれる
      size = remaining;
      headerSize = BOX_HEADER_SIZE;
    } else {
      if (size32 < BOX_HEADER_SIZE) {
        throw new CmafError(
          `invalid '${type}' box size ${size32} at offset ${absoluteOffset}: expected at least ${BOX_HEADER_SIZE}`,
        );
      }
      if (size32 > remaining) {
        throw new CmafError(
          `invalid '${type}' box size ${size32} at offset ${absoluteOffset}: exceeds remaining ${remaining} bytes in ${containerName}`,
        );
      }
      size = size32;
      headerSize = BOX_HEADER_SIZE;
    }
    boxes.push({
      type,
      size,
      payload: data.subarray(offset + headerSize, offset + size),
      offset: absoluteOffset,
      headerSize,
    });
    offset += size;
  }
  return boxes;
}

/**
 * 子 box の列を解析する
 */
function parseChildBoxes(parent: ParsedBox): ParsedBox[] {
  return parseBoxList(parent.payload, `'${parent.type}' box`, parent.offset + parent.headerSize);
}

/**
 * 指定した type の box がちょうど 1 つあることを確認して返す
 */
function requireSingleBox(
  boxes: readonly ParsedBox[],
  type: string,
  containerName: string,
  containerOffset: number,
): ParsedBox {
  const matches = boxes.filter((box) => box.type === type);
  const firstMatch = matches[0];
  if (matches.length === 1 && firstMatch !== undefined) {
    return firstMatch;
  }
  let found = "";
  if (matches.length > 0) {
    found = ` (found at offsets ${matches.map((box) => box.offset).join(", ")})`;
  }
  throw new CmafError(
    `invalid ${containerName} at offset ${containerOffset}: expected exactly 1 '${type}' box, got ${matches.length}${found}`,
  );
}

/**
 * 親 box の中に指定した type の子 box がちょうど 1 つあることを確認して返す
 */
function requireSingleChildBox(
  boxes: readonly ParsedBox[],
  type: string,
  parent: ParsedBox,
): ParsedBox {
  return requireSingleBox(boxes, type, `'${parent.type}' box`, parent.offset);
}

/**
 * FullBox の version を読み、対応する version であることを確認する
 *
 * ISO BMFF の FullBox は box header の直後に version (1 バイト) と flags
 * (3 バイト) を持つ。version を読む前に version/flags の 4 バイトがあることを
 * 確認する。
 */
function readFullBoxVersion(box: ParsedBox, supportedVersions: readonly number[]): number {
  requireBoxPayloadLength(box, 4, "version and flags");
  const version = makeDataView(box.payload).getUint8(0);
  if (!supportedVersions.includes(version)) {
    throw new CmafError(
      `unsupported '${box.type}' version ${version} at offset ${box.offset}: expected ${supportedVersions.join(" or ")}`,
    );
  }
  return version;
}

/**
 * tkhd の track_ID を読む
 *
 * ISO/IEC 14496-12 の TrackHeaderBox は FullBox で、version 0 では
 * creation_time と modification_time が 32 bit、version 1 では 64 bit である。
 * track_ID はその直後の 32 bit フィールドにあるため、version によって
 * payload 先頭からの位置が 12 バイトと 20 バイトに分かれる。
 */
function parseTkhdTrackId(tkhdBox: ParsedBox): number {
  const version = readFullBoxVersion(tkhdBox, [0, 1]);
  const trackIdOffset = 4 + (version === 0 ? 8 : 16);
  requireBoxPayloadLength(tkhdBox, trackIdOffset + 4, "track_ID");
  const trackId = makeDataView(tkhdBox.payload).getUint32(trackIdOffset, false);
  assertIntegerInRange(trackId, 1, 0xffff_ffff, `'tkhd' track_ID at offset ${tkhdBox.offset}`);
  return trackId;
}

/**
 * mdhd の timescale を読む
 *
 * ISO/IEC 14496-12 の MediaHeaderBox は FullBox で、version 0 では
 * creation_time と modification_time が 32 bit、version 1 では 64 bit である。
 * timescale はその直後の 32 bit フィールドにあるため、version によって
 * payload 先頭からの位置が 12 バイトと 20 バイトに分かれる。
 */
function parseMdhdTimescale(mdhdBox: ParsedBox): number {
  const version = readFullBoxVersion(mdhdBox, [0, 1]);
  const timescaleOffset = 4 + (version === 0 ? 8 : 16);
  requireBoxPayloadLength(mdhdBox, timescaleOffset + 4, "timescale");
  const timescale = makeDataView(mdhdBox.payload).getUint32(timescaleOffset, false);
  assertIntegerInRange(timescale, 1, 0xffff_ffff, `'mdhd' timescale at offset ${mdhdBox.offset}`);
  return timescale;
}

/**
 * hdlr の handler_type から映像 track かどうかを決める
 *
 * ISO/IEC 14496-12 の HandlerBox は FullBox で、version/flags (4) と
 * pre_defined (4) の後に handler_type が 4 バイトの ASCII として並ぶ。
 * handler_type が `vide` のときだけ映像 track とする。hdlr の version は
 * 判定に使わない。
 */
function parseHdlrIsVideo(hdlrBox: ParsedBox): boolean {
  requireBoxPayloadLength(hdlrBox, 12, "handler_type");
  const handlerType = readFourCC(makeDataView(hdlrBox.payload), 8);
  return handlerType === "vide";
}

/**
 * trex の track_ID と既定値 4 つを読む
 *
 * ISO/IEC 14496-12 の TrackExtendsBox は version 0 だけが定義されている。
 * trex の track_ID は単一 trak の tkhd.track_ID と一致しなければならない。
 * LOCMAF の再構成で使うのは default_sample_description_index /
 * default_sample_duration / default_sample_size / default_sample_flags の
 * 4 つである (draft-einarsson-moq-locmaf-02 §6)。
 */
function parseTrexDefaults(trexBox: ParsedBox, tkhdTrackId: number): LocmafTrexDefaults {
  readFullBoxVersion(trexBox, [0]);
  // FullBox (4) + track_ID (4) + 既定値 4 つ (4 * 4) = 24 バイト
  requireBoxPayloadLength(trexBox, 24, "track_ID and default sample fields");
  const view = makeDataView(trexBox.payload);
  const trexTrackId = view.getUint32(4, false);
  if (trexTrackId !== tkhdTrackId) {
    throw new CmafError(
      `invalid 'trex' track_ID ${trexTrackId} at offset ${trexBox.offset}: expected ${tkhdTrackId} to match the 'tkhd' track_ID`,
    );
  }
  return {
    defaultSampleDescriptionIndex: view.getUint32(8, false),
    defaultSampleDuration: view.getUint32(12, false),
    defaultSampleSize: view.getUint32(16, false),
    defaultSampleFlags: view.getUint32(20, false),
  };
}

/**
 * trak が edts の中に elst を持つかを調べる
 *
 * ISO/IEC 14496-12 の EditBox (edts) は EditListBox (elst) を子に持つ。
 * LOCMAF の正規形は elst の有無で trun の version を決めるため
 * (draft-einarsson-moq-locmaf-02 §15.6)、ここでは elst の存在だけを見る。
 * edts の子にある未知の box は無視する。
 */
function detectEditList(trakChildren: readonly ParsedBox[]): boolean {
  let hasEditList = false;
  for (const trakChild of trakChildren) {
    if (trakChild.type !== "edts") {
      continue;
    }
    const edtsChildren = parseChildBoxes(trakChild);
    if (edtsChildren.some((edtsChild) => edtsChild.type === "elst")) {
      hasEditList = true;
    }
  }
  return hasEditList;
}

/**
 * sample entry type ごとの固定部の長さを返す
 *
 * `encv` は保護された映像の VisualSampleEntry、`enca` は保護された音声の
 * AudioSampleEntry で、固定部は box header を除いてそれぞれ 78 バイトと
 * 28 バイトである。通常の映像 sample entry (VP Codec ISO Media File Format
 * Binding の vp08 / vp09、ISO/IEC 14496-12 の avc1 / avc3 / hvc1 / hev1、
 * AV1 の av01) も VisualSampleEntry、通常の音声 sample entry (ISO/IEC
 * 14496-14 の mp4a、Opus in ISOBMFF の Opus) も AudioSampleEntry である。
 * 固定部の長さが分からない未知の sample entry は子 box を走査できないため
 * undefined を返す。
 */
function sampleEntryFixedLength(sampleEntryType: string): number | undefined {
  switch (sampleEntryType) {
    case "encv":
    case "vp09":
    case "vp08":
    case "avc1":
    case "avc3":
    case "hvc1":
    case "hev1":
    case "av01":
      return VISUAL_SAMPLE_ENTRY_FIXED_LENGTH;
    case "enca":
    case "mp4a":
    case "Opus":
      return AUDIO_SAMPLE_ENTRY_FIXED_LENGTH;
    default:
      return undefined;
  }
}

/**
 * sample entry の固定部を読み飛ばし、直下の子 box を解析する
 *
 * VisualSampleEntry と AudioSampleEntry の固定部の長さは sampleEntryFixedLength が
 * 返す。固定部の長さが分からない未知の sample entry は子 box を走査できないため
 * undefined を返す。固定部に満たない payload は CmafError にする。
 */
function parseSampleEntryChildren(sampleEntry: ParsedBox): ParsedBox[] | undefined {
  const fixedLength = sampleEntryFixedLength(sampleEntry.type);
  if (fixedLength === undefined) {
    return undefined;
  }
  if (sampleEntry.payload.length < fixedLength) {
    throw new CmafError(
      `truncated '${sampleEntry.type}' sample entry at offset ${sampleEntry.offset}: expected at least ${fixedLength} payload bytes for the fixed sample entry fields, got ${sampleEntry.payload.length}`,
    );
  }
  const childrenOffset = sampleEntry.offset + sampleEntry.headerSize + fixedLength;
  return parseBoxList(
    sampleEntry.payload.subarray(fixedLength),
    `'${sampleEntry.type}' sample entry`,
    childrenOffset,
  );
}

/**
 * 1 つの sample entry から sinf > schi > tenc の tenc box を集める
 *
 * sample entry の固定部を読み飛ばし、その直後からの子 box を走査する。
 * sinf (ProtectionSchemeInfoBox) の中の schi (SchemeInformationBox) の子に
 * ある tenc (TrackEncryptionBox) だけを対象にする。sinf / schi の未知の子と
 * sample entry の未知の子は無視する。固定部の長さが分からない未知の sample
 * entry は走査しない。
 */
function collectTencBoxesFromSampleEntry(sampleEntry: ParsedBox): ParsedBox[] {
  const children = parseSampleEntryChildren(sampleEntry);
  if (children === undefined) {
    return [];
  }
  const tencBoxes: ParsedBox[] = [];
  for (const sampleEntryChild of children) {
    if (sampleEntryChild.type !== "sinf") {
      continue;
    }
    for (const sinfChild of parseChildBoxes(sampleEntryChild)) {
      if (sinfChild.type !== "schi") {
        continue;
      }
      for (const schiChild of parseChildBoxes(sinfChild)) {
        if (schiChild.type === "tenc") {
          tencBoxes.push(schiChild);
        }
      }
    }
  }
  return tencBoxes;
}

/**
 * stsd の sample entry をすべて解析する
 *
 * ISO/IEC 14496-12 の SampleDescriptionBox (stsd) は FullBox で、
 * version/flags (4) の後に entry_count (4) と entry_count 個の sample entry が
 * 続く。entry_count と実際の sample entry 数が一致しない場合は壊れた box と
 * みなす。
 */
function parseStsdSampleEntries(stsdBox: ParsedBox): ParsedBox[] {
  requireBoxPayloadLength(stsdBox, 8, "version, flags, and entry_count");
  const entryCount = makeDataView(stsdBox.payload).getUint32(4, false);
  const sampleEntries = parseBoxList(
    stsdBox.payload.subarray(8),
    "'stsd' box",
    stsdBox.offset + stsdBox.headerSize + 8,
  );
  if (sampleEntries.length !== entryCount) {
    throw new CmafError(
      `invalid 'stsd' box at offset ${stsdBox.offset}: entry_count ${entryCount} does not match ${sampleEntries.length} sample entries`,
    );
  }
  return sampleEntries;
}

/**
 * stsd のすべての sample entry から tenc box を集める
 */
function collectTencBoxesFromStsd(stsdBox: ParsedBox): ParsedBox[] {
  const sampleEntries = parseStsdSampleEntries(stsdBox);
  const tencBoxes: ParsedBox[] = [];
  for (const sampleEntry of sampleEntries) {
    for (const tencBox of collectTencBoxesFromSampleEntry(sampleEntry)) {
      tencBoxes.push(tencBox);
    }
  }
  return tencBoxes;
}

/**
 * mdia の子から trak > mdia > minf > stbl > stsd の tenc box を集める
 *
 * minf / stbl / stsd が無い場合は tenc も無いものとして扱う。これらが存在する
 * 場合は子 box の構造を検証し、複数ある場合もすべて走査する。
 */
function collectTencBoxesFromMdia(mdiaChildren: readonly ParsedBox[]): ParsedBox[] {
  const tencBoxes: ParsedBox[] = [];
  for (const mdiaChild of mdiaChildren) {
    if (mdiaChild.type !== "minf") {
      continue;
    }
    for (const minfChild of parseChildBoxes(mdiaChild)) {
      if (minfChild.type !== "stbl") {
        continue;
      }
      for (const stblChild of parseChildBoxes(minfChild)) {
        if (stblChild.type !== "stsd") {
          continue;
        }
        for (const tencBox of collectTencBoxesFromStsd(stblChild)) {
          tencBoxes.push(tencBox);
        }
      }
    }
  }
  return tencBoxes;
}

/**
 * tenc box から LOCMAF の再構成で使う保護情報を読む
 *
 * ISO/IEC 23001-7 の TrackEncryptionBox (tenc) は version 0 と 1 を受理する。
 * FullBox の version/flags (4) の後に reserved (1) と、version 0 では
 * reserved、version 1 では default_crypt_byte_block / default_skip_byte_block
 * の pattern byte (1) が続く。その後に default_isProtected (1)、
 * default_Per_Sample_IV_Size (1)、default_KID (16) が並ぶ。
 * default_isProtected は 0 か 1 だけを受け付ける。
 *
 * default_isProtected==1 かつ default_Per_Sample_IV_Size==0 のときは、
 * default_KID の後に constant_IV_size (1) と constant_IV が続く。LOCMAF の
 * 再構成ではこの 2 つを使わない (draft-einarsson-moq-locmaf-02 §13) が、
 * box が途中で切れていないことを確認する。
 */
function parseTencBox(tencBox: ParsedBox): LocmafTencDefaults {
  readFullBoxVersion(tencBox, [0, 1]);
  // FullBox (4) + reserved (1) + pattern byte (1) + default_isProtected (1) +
  // default_Per_Sample_IV_Size (1) + default_KID (16) = 24 バイト
  requireBoxPayloadLength(
    tencBox,
    24,
    "default_isProtected, default_Per_Sample_IV_Size, and default_KID",
  );
  const view = makeDataView(tencBox.payload);
  const isProtected = view.getUint8(6);
  if (isProtected !== 0 && isProtected !== 1) {
    throw new CmafError(
      `invalid 'tenc' default_isProtected ${isProtected} at offset ${tencBox.offset}: expected 0 or 1`,
    );
  }
  const defaultPerSampleIvSize = view.getUint8(7);
  if (isProtected === 1 && defaultPerSampleIvSize === 0) {
    requireBoxPayloadLength(tencBox, 25, "constant_IV_size");
    const constantIvSize = view.getUint8(24);
    const requiredLength = 25 + constantIvSize;
    if (tencBox.payload.length < requiredLength) {
      throw new CmafError(
        `truncated 'tenc' box at offset ${tencBox.offset}: constant_IV_size ${constantIvSize} requires ${requiredLength} payload bytes, got ${tencBox.payload.length}`,
      );
    }
  }
  return {
    defaultIsProtected: isProtected === 1,
    defaultPerSampleIvSize,
  };
}

/**
 * sample entry 内の tenc を解決する
 *
 * tenc が 1 つも無い場合は undefined を返し、CmafTrackInfo に tenc プロパティを
 * 付けない。複数の tenc が見つかった場合は、defaultIsProtected と
 * default_Per_Sample_IV_Size がすべて同じなら先頭の値を採用し、異なる値が
 * あればどちらが正しいか決められないため CmafError にする。
 */
function resolveTenc(mdiaChildren: readonly ParsedBox[]): LocmafTencDefaults | undefined {
  const tencBoxes = collectTencBoxesFromMdia(mdiaChildren);
  let firstTenc: { box: ParsedBox; defaults: LocmafTencDefaults } | undefined;
  for (const tencBox of tencBoxes) {
    const defaults = parseTencBox(tencBox);
    if (firstTenc === undefined) {
      firstTenc = { box: tencBox, defaults };
      continue;
    }
    const firstDefaults = firstTenc.defaults;
    if (
      firstDefaults.defaultIsProtected !== defaults.defaultIsProtected ||
      firstDefaults.defaultPerSampleIvSize !== defaults.defaultPerSampleIvSize
    ) {
      throw new CmafError(
        `conflicting 'tenc' boxes at offsets ${firstTenc.box.offset} and ${tencBox.offset}: expected the same defaultIsProtected and default_Per_Sample_IV_Size, got defaultIsProtected ${String(firstDefaults.defaultIsProtected)} with default_Per_Sample_IV_Size ${firstDefaults.defaultPerSampleIvSize} and defaultIsProtected ${String(defaults.defaultIsProtected)} with default_Per_Sample_IV_Size ${defaults.defaultPerSampleIvSize}`,
      );
    }
  }
  return firstTenc?.defaults;
}

/**
 * CMAF Header の必須 box 構造を解析した結果
 *
 * parseCmafHeader と parseCmafPlaybackHeader で共通に使う、trak と mvex の
 * 必須 box の組である。stsd 以降の構造は呼び出し側で必要に応じて解析する。
 */
interface CmafHeaderStructure {
  /** trak の子 box */
  readonly trakChildren: readonly ParsedBox[];
  /** mdia box */
  readonly mdiaBox: ParsedBox;
  /** mdia の子 box */
  readonly mdiaChildren: readonly ParsedBox[];
  /** tkhd box */
  readonly tkhdBox: ParsedBox;
  /** mdhd box */
  readonly mdhdBox: ParsedBox;
  /** hdlr box */
  readonly hdlrBox: ParsedBox;
  /** trex box */
  readonly trexBox: ParsedBox;
}

/**
 * CMAF Header のトップレベルから moov、trak、mvex の必須 box を取り出す
 *
 * トップレベルから単一の moov を見つけ、moov の単一 trak と単一 mvex、trak の
 * 単一 tkhd / mdia、mdia の単一 mdhd / hdlr、mvex の単一 trex を検証して返す。
 * ftyp の有無では失敗せず、未知の box は無視する。box 構造の破損と必須 box の
 * 欠落・重複は CmafError にする。
 */
function parseCmafHeaderStructure(bytes: Uint8Array): CmafHeaderStructure {
  const topLevelBoxes = parseBoxList(bytes, "CMAF Header", 0);
  const moovBox = requireSingleBox(topLevelBoxes, "moov", "CMAF Header", 0);
  const moovChildren = parseChildBoxes(moovBox);
  const trakBox = requireSingleChildBox(moovChildren, "trak", moovBox);
  const mvexBox = requireSingleChildBox(moovChildren, "mvex", moovBox);

  const trakChildren = parseChildBoxes(trakBox);
  const tkhdBox = requireSingleChildBox(trakChildren, "tkhd", trakBox);
  const mdiaBox = requireSingleChildBox(trakChildren, "mdia", trakBox);
  const mdiaChildren = parseChildBoxes(mdiaBox);
  const mdhdBox = requireSingleChildBox(mdiaChildren, "mdhd", mdiaBox);
  const hdlrBox = requireSingleChildBox(mdiaChildren, "hdlr", mdiaBox);
  const mvexChildren = parseChildBoxes(mvexBox);
  const trexBox = requireSingleChildBox(mvexChildren, "trex", mvexBox);
  return { trakChildren, mdiaBox, mdiaChildren, tkhdBox, mdhdBox, hdlrBox, trexBox };
}

/**
 * 構造解析済みの CMAF Header から CmafTrackInfo を組み立てる
 *
 * tkhd / mdhd / hdlr / trex のフィールドと、edts 内の elst の有無、sample entry の
 * sinf > schi > tenc の保護情報を読む。矛盾する tenc は CmafError にする。
 */
function buildCmafTrackInfo(structure: CmafHeaderStructure): CmafTrackInfo {
  // フィールドの解析は構造の検証後に行う
  const trackId = parseTkhdTrackId(structure.tkhdBox);
  const timescale = parseMdhdTimescale(structure.mdhdBox);
  const isVideo = parseHdlrIsVideo(structure.hdlrBox);
  const hasEditList = detectEditList(structure.trakChildren);
  const trex = parseTrexDefaults(structure.trexBox, trackId);
  const tenc = resolveTenc(structure.mdiaChildren);

  const trackInfo: CmafTrackInfo = {
    trackId,
    timescale,
    isVideo,
    hasEditList,
    trex,
  };
  if (tenc !== undefined) {
    // exactOptionalPropertyTypes のため、tenc が無い track ではプロパティ自体を作らない
    trackInfo.tenc = tenc;
  }
  return trackInfo;
}

/**
 * CMAF Header (ftyp + moov) の bytes から再構成に必要な情報を解析する
 *
 * トップレベルから単一の moov を見つけ、trak の tkhd / mdia (mdhd / hdlr /
 * minf / stbl / stsd) と mvex の trex を読む。edts 内の elst の有無と、
 * sample entry の sinf > schi > tenc の保護情報も取り出す。ftyp の有無では
 * 失敗せず、未知の box は無視する。box 構造の破損、必須 box の欠落・重複、
 * 未対応 version、値域外のフィールド、矛盾する tenc は CmafError にする。
 *
 * 入力の Uint8Array は変更せず、payload は subarray で参照する。
 *
 * @throws CmafError ISO BMFF の構造や値が解析に使えない場合
 */
export function parseCmafHeader(bytes: Uint8Array): CmafTrackInfo {
  return buildCmafTrackInfo(parseCmafHeaderStructure(bytes));
}

// ─── 再生用の codec 設定と CENC 保護情報 ────────────────────────────────────

/**
 * 再生用に読み取った tenc の値
 */
interface PlaybackTencFields {
  readonly defaultIsProtected: boolean;
  readonly defaultPerSampleIvSize: number;
  readonly defaultKID: Uint8Array;
  readonly defaultConstantIV?: Uint8Array;
  readonly defaultCryptByteBlock: number;
  readonly defaultSkipByteBlock: number;
}

/**
 * tenc box から再生と復号に使う保護情報を読む
 *
 * ISO/IEC 23001-7 の TrackEncryptionBox (tenc) は version 0 と 1 を受理する。
 * FullBox の version/flags (4) の後に reserved (1)、pattern byte (1; version 0 は
 * reserved、version 1 は default_crypt_byte_block と default_skip_byte_block)、
 * default_isProtected (1)、default_Per_Sample_IV_Size (1)、default_KID (16) が
 * 続く。default_isProtected は 0 か 1 だけを受け付ける。
 *
 * default_isProtected==1 かつ default_Per_Sample_IV_Size==0 のときだけ、
 * default_KID の後に constant_IV_size (1) と constant_IV が続くため、このときに
 * 限り constantIV を読む。tenc version 0 は pattern を持たないため pattern の
 * 2 値を 0 にし、version 1 は pattern byte の上位 4 bit を crypt、下位 4 bit を
 * skip として読む。KID と constant IV は入力からコピーした Uint8Array を返す。
 */
function parsePlaybackTencBox(tencBox: ParsedBox): PlaybackTencFields {
  const version = readFullBoxVersion(tencBox, [0, 1]);
  // FullBox (4) + reserved (1) + pattern byte (1) + default_isProtected (1) +
  // default_Per_Sample_IV_Size (1) + default_KID (16) = 24 バイト
  requireBoxPayloadLength(
    tencBox,
    24,
    "default_isProtected, default_Per_Sample_IV_Size, and default_KID",
  );
  const view = makeDataView(tencBox.payload);
  const isProtected = view.getUint8(6);
  if (isProtected !== 0 && isProtected !== 1) {
    throw new CmafError(
      `invalid 'tenc' default_isProtected ${isProtected} at offset ${tencBox.offset}: expected 0 or 1`,
    );
  }
  const defaultPerSampleIvSize = view.getUint8(7);
  const defaultKID = tencBox.payload.slice(8, 24);
  let defaultCryptByteBlock = 0;
  let defaultSkipByteBlock = 0;
  if (version === 1) {
    // version 1 の pattern byte は上位 4 bit が crypt_byte_block、下位 4 bit が skip_byte_block
    const patternByte = view.getUint8(5);
    defaultCryptByteBlock = (patternByte >> 4) & 0x0f;
    defaultSkipByteBlock = patternByte & 0x0f;
  }
  if (isProtected === 1 && defaultPerSampleIvSize === 0) {
    requireBoxPayloadLength(tencBox, 25, "constant_IV_size");
    const constantIvSize = view.getUint8(24);
    const requiredLength = 25 + constantIvSize;
    if (tencBox.payload.length < requiredLength) {
      throw new CmafError(
        `truncated 'tenc' box at offset ${tencBox.offset}: constant_IV_size ${constantIvSize} requires ${requiredLength} payload bytes, got ${tencBox.payload.length}`,
      );
    }
    return {
      defaultIsProtected: true,
      defaultPerSampleIvSize,
      defaultKID,
      defaultConstantIV: tencBox.payload.slice(25, requiredLength),
      defaultCryptByteBlock,
      defaultSkipByteBlock,
    };
  }
  return {
    defaultIsProtected: isProtected === 1,
    defaultPerSampleIvSize,
    defaultKID,
    defaultCryptByteBlock,
    defaultSkipByteBlock,
  };
}

/**
 * schm box から scheme_type を読む
 *
 * ISO/IEC 23001-7 の ProtectionSchemeInfoBox (sinf) が持つ
 * SchemeTypeBox (schm) は FullBox version 0 で、version/flags (4) の後に
 * scheme_type (4) と scheme_version (4) が続く。LOCMAF が扱う保護スキームは
 * cenc と cbcs だけである (draft-einarsson-moq-locmaf-02 §13.1)。それ以外の
 * scheme_type は CmafError にする。
 * ここでは scheme_type を読むのに必要な version/flags と scheme_type の
 * 8 バイトだけを必須にする。
 */
function parseSchmSchemeType(schmBox: ParsedBox): string {
  readFullBoxVersion(schmBox, [0]);
  requireBoxPayloadLength(schmBox, 8, "scheme_type");
  const schemeType = readFourCC(makeDataView(schmBox.payload), 4);
  if (schemeType !== "cenc" && schemeType !== "cbcs") {
    throw new CmafError(
      `unsupported 'schm' scheme_type "${schemeType}" at offset ${schmBox.offset}: expected "cenc" or "cbcs"`,
    );
  }
  return schemeType;
}

/**
 * 保護スキームと tenc の IV の組み合わせを検証する
 *
 * draft-einarsson-moq-locmaf-02 §13.1: cenc は per-sample IV を毎 chunk 運び、
 * tenc の default_Per_Sample_IV_Size は 8 または 16 である。cbcs は constant IV と
 * パターンを CMAF Header に置き、per-sample IV を持たないため
 * default_Per_Sample_IV_Size は 0 で、空でない constant IV が必要である。
 * この検証は default_isProtected が true のときだけ行う。default_isProtected が
 * 0 の tenc は保護されていない track を表し、IV を持たなくてよい。
 */
function validatePlaybackProtection(tencBox: ParsedBox, protection: CmafPlaybackProtection): void {
  if (!protection.defaultIsProtected) {
    return;
  }
  const ivSize = protection.defaultPerSampleIvSize;
  if (protection.schemeType === "cenc") {
    if (ivSize !== 8 && ivSize !== 16) {
      throw new CmafError(
        `invalid 'tenc' default_Per_Sample_IV_Size ${ivSize} at offset ${tencBox.offset} for scheme "cenc": expected 8 or 16`,
      );
    }
    return;
  }
  if (ivSize !== 0) {
    throw new CmafError(
      `invalid 'tenc' default_Per_Sample_IV_Size ${ivSize} at offset ${tencBox.offset} for scheme "cbcs": expected 0`,
    );
  }
  if (protection.defaultConstantIV === undefined) {
    throw new CmafError(
      `invalid 'tenc' box at offset ${tencBox.offset} for scheme "cbcs": expected a non-empty constant IV, got none`,
    );
  }
  if (protection.defaultConstantIV.length === 0) {
    throw new CmafError(
      `invalid 'tenc' box at offset ${tencBox.offset} for scheme "cbcs": expected a non-empty constant IV, got 0 bytes`,
    );
  }
}

/**
 * 保護された sample entry の解析結果
 */
interface ParsedProtectedSampleEntry {
  /** frma が指す保護前の sample entry の 4CC */
  readonly innerCodec: string;
  /** schm と tenc から組み立てた保護情報 */
  readonly protection: CmafPlaybackProtection;
}

/**
 * 保護された sample entry (encv / enca) から内側の codec と保護情報を読む
 *
 * ISO/IEC 14496-12 の ProtectionSchemeInfoBox (sinf) は frma
 * (OriginalFormatBox)、schm (SchemeTypeBox)、schi (SchemeInformationBox)
 * を持ち、schi の子に tenc (TrackEncryptionBox) がある。frma の data_format が
 * 内側の codec を示す。frma は encv では映像 codec、enca では音声 codec でなければ
 * ならず、対応 codec でなければ CmafError にする。sinf / frma / schm / schi / tenc
 * のいずれかが 1 つでない場合も CmafError にする。
 */
function parseProtectedSampleEntry(
  sampleEntry: ParsedBox,
  children: readonly ParsedBox[],
): ParsedProtectedSampleEntry {
  const sinfBox = requireSingleBox(
    children,
    "sinf",
    `'${sampleEntry.type}' sample entry`,
    sampleEntry.offset,
  );
  const sinfChildren = parseChildBoxes(sinfBox);
  const frmaBox = requireSingleBox(sinfChildren, "frma", "'sinf' box", sinfBox.offset);
  const schmBox = requireSingleBox(sinfChildren, "schm", "'sinf' box", sinfBox.offset);
  const schiBox = requireSingleBox(sinfChildren, "schi", "'sinf' box", sinfBox.offset);
  requireBoxPayloadLength(frmaBox, 4, "data_format");
  const innerCodec = readFourCC(makeDataView(frmaBox.payload), 0);
  const supportedInnerCodecs =
    sampleEntry.type === "encv" ? PROTECTED_VIDEO_INNER_CODECS : PROTECTED_AUDIO_INNER_CODECS;
  if (!supportedInnerCodecs.includes(innerCodec)) {
    throw new CmafError(
      `unsupported 'frma' data_format "${innerCodec}" at offset ${frmaBox.offset} in '${sampleEntry.type}' sample entry: expected one of ${supportedInnerCodecs.map((codec) => `"${codec}"`).join(", ")}`,
    );
  }
  const schemeType = parseSchmSchemeType(schmBox);
  const schiChildren = parseChildBoxes(schiBox);
  const tencBox = requireSingleBox(schiChildren, "tenc", "'schi' box", schiBox.offset);
  const tenc = parsePlaybackTencBox(tencBox);
  let protection: CmafPlaybackProtection;
  if (tenc.defaultConstantIV === undefined) {
    protection = {
      schemeType,
      defaultIsProtected: tenc.defaultIsProtected,
      defaultPerSampleIvSize: tenc.defaultPerSampleIvSize,
      defaultKID: tenc.defaultKID,
      defaultCryptByteBlock: tenc.defaultCryptByteBlock,
      defaultSkipByteBlock: tenc.defaultSkipByteBlock,
    };
  } else {
    protection = {
      schemeType,
      defaultIsProtected: tenc.defaultIsProtected,
      defaultPerSampleIvSize: tenc.defaultPerSampleIvSize,
      defaultKID: tenc.defaultKID,
      defaultConstantIV: tenc.defaultConstantIV,
      defaultCryptByteBlock: tenc.defaultCryptByteBlock,
      defaultSkipByteBlock: tenc.defaultSkipByteBlock,
    };
  }
  validatePlaybackProtection(tencBox, protection);
  return { innerCodec, protection };
}

/**
 * ISO/IEC 14496-1 の descriptor 1 つ
 */
interface ParsedDescriptor {
  /** descriptor tag */
  readonly tag: number;
  /** descriptor body (tag と length を除く)。入力の subarray */
  readonly body: Uint8Array;
  /** descriptor の先頭の入力全体からの絶対オフセット */
  readonly offset: number;
  /** body の先頭の入力全体からの絶対オフセット */
  readonly bodyOffset: number;
  /** descriptor の直後の data 内オフセット */
  readonly nextOffset: number;
}

/**
 * ISO/IEC 14496-1 の descriptor を 1 つ読む
 *
 * descriptor は 1 バイトの tag と 1〜4 バイトの可変長 length、その長さ分の body から
 * なる。length は 1 バイトあたり 7 bit で、最上位ビットが 1 の場合は次のバイトへ
 * 続く。4 バイトを超える length、途中で切れた length、body がデータの終端を越える
 * 場合は CmafError にする。offset は data 内の位置、absoluteBase は data の先頭の
 * 入力全体からの絶対オフセットで、エラーメッセージに使う。
 */
function readDescriptor(
  data: Uint8Array,
  offset: number,
  absoluteBase: number,
  descriptorName: string,
): ParsedDescriptor {
  if (offset >= data.length) {
    throw new CmafError(
      `truncated ${descriptorName} at offset ${absoluteBase + offset}: expected a descriptor tag, got 0 bytes`,
    );
  }
  const tag = data[offset] ?? 0;
  let length = 0;
  let lengthBytes = 0;
  let cursor = offset + 1;
  let lengthFinished = false;
  while (lengthBytes < MAX_DESCRIPTOR_LENGTH_BYTES) {
    if (cursor >= data.length) {
      const available = data.length - (offset + 1);
      throw new CmafError(
        `truncated ${descriptorName} descriptor length at offset ${absoluteBase + offset + 1}: expected a terminating byte within ${MAX_DESCRIPTOR_LENGTH_BYTES} bytes, got ${available} length bytes`,
      );
    }
    const byte = data[cursor] ?? 0;
    cursor += 1;
    lengthBytes += 1;
    length = length * 0x80 + (byte & 0x7f);
    if ((byte & 0x80) === 0) {
      lengthFinished = true;
      break;
    }
  }
  if (!lengthFinished) {
    throw new CmafError(
      `invalid ${descriptorName} at offset ${absoluteBase + offset}: descriptor length uses more than ${MAX_DESCRIPTOR_LENGTH_BYTES} bytes`,
    );
  }
  const bodyEnd = cursor + length;
  if (bodyEnd > data.length) {
    throw new CmafError(
      `truncated ${descriptorName} at offset ${absoluteBase + offset}: expected ${length} payload bytes, got ${data.length - cursor}`,
    );
  }
  return {
    tag,
    body: data.subarray(cursor, bodyEnd),
    offset: absoluteBase + offset,
    bodyOffset: absoluteBase + cursor,
    nextOffset: bodyEnd,
  };
}

/**
 * descriptor の連なりを先頭からすべて解析する
 */
function parseChildDescriptors(
  data: Uint8Array,
  absoluteBase: number,
  descriptorName: string,
): ParsedDescriptor[] {
  const descriptors: ParsedDescriptor[] = [];
  let cursor = 0;
  while (cursor < data.length) {
    const descriptor = readDescriptor(data, cursor, absoluteBase, descriptorName);
    descriptors.push(descriptor);
    cursor = descriptor.nextOffset;
  }
  return descriptors;
}

/**
 * 指定した tag の descriptor がちょうど 1 つあることを確認して返す
 */
function requireSingleDescriptor(
  descriptors: readonly ParsedDescriptor[],
  tag: number,
  descriptorName: string,
  containerName: string,
  containerOffset: number,
): ParsedDescriptor {
  const matches = descriptors.filter((descriptor) => descriptor.tag === tag);
  const firstMatch = matches[0];
  if (matches.length === 1 && firstMatch !== undefined) {
    return firstMatch;
  }
  throw new CmafError(
    `invalid ${containerName} at offset ${containerOffset}: expected exactly 1 ${descriptorName} (tag 0x${tag.toString(16).padStart(2, "0")}), got ${matches.length}`,
  );
}

/**
 * esds box から AudioSpecificConfig (DecoderSpecificInfo の payload) を取り出す
 *
 * ISO/IEC 14496-1 の esds は FullBox version 0 で、payload に ES_Descriptor
 * (tag 0x03) を持つ。ES_Descriptor の固定部 (ES_ID 2 バイトと flags 1 バイト) と
 * flags に応じた省略可能なフィールドの後に、DecoderConfigDescriptor (tag 0x04) が
 * 続く。DecoderConfigDescriptor の固定部 13 バイトの後に DecoderSpecificInfo
 * (tag 0x05) があり、その payload が AudioSpecificConfig である。mp4a sample entry
 * ではこの AudioSpecificConfig を WebCodecs の AudioDecoderConfig.description に
 * 渡す (ISO/IEC 14496-3 §1.6.2.1)。
 *
 * 各 descriptor の length は最大 4 バイトの可変長である。ES_Descriptor /
 * DecoderConfigDescriptor / DecoderSpecificInfo がそれぞれちょうど 1 つ無い場合と、
 * AudioSpecificConfig が空の場合は CmafError にする。
 */
function parseEsdsAudioSpecificConfig(esdsBox: ParsedBox): Uint8Array {
  readFullBoxVersion(esdsBox, [0]);
  const payload = esdsBox.payload;
  const payloadOffset = esdsBox.offset + esdsBox.headerSize;
  const esDescriptor = readDescriptor(payload, 4, payloadOffset, "ES_Descriptor");
  if (esDescriptor.tag !== DESCRIPTOR_TAG_ES) {
    throw new CmafError(
      `invalid 'esds' box at offset ${esdsBox.offset}: expected ES_Descriptor tag 0x03, got tag 0x${esDescriptor.tag.toString(16).padStart(2, "0")} at offset ${esDescriptor.offset}`,
    );
  }
  const esBody = esDescriptor.body;
  if (esBody.length < ES_DESCRIPTOR_FIXED_LENGTH) {
    throw new CmafError(
      `truncated ES_Descriptor in 'esds' box at offset ${esDescriptor.offset}: expected at least ${ES_DESCRIPTOR_FIXED_LENGTH} payload bytes for ES_ID and flags, got ${esBody.length}`,
    );
  }
  const esFlags = esBody[2] ?? 0;
  let cursor = ES_DESCRIPTOR_FIXED_LENGTH;
  if ((esFlags & 0x80) !== 0) {
    // streamDependenceFlag: dependsOn_ES_ID (16 bit)
    cursor += 2;
  }
  if ((esFlags & 0x40) !== 0) {
    // URL_Flag: URLlength (8 bit) と URLstring
    if (cursor >= esBody.length) {
      throw new CmafError(
        `truncated ES_Descriptor in 'esds' box at offset ${esDescriptor.offset}: expected URLlength after ES flags, got ${esBody.length} payload bytes`,
      );
    }
    const urlLength = esBody[cursor] ?? 0;
    cursor += 1 + urlLength;
  }
  if ((esFlags & 0x20) !== 0) {
    // OCRstreamFlag: OCR_ES_Id (16 bit)
    cursor += 2;
  }
  if (cursor > esBody.length) {
    throw new CmafError(
      `truncated ES_Descriptor in 'esds' box at offset ${esDescriptor.offset}: expected at least ${cursor} payload bytes for the fields selected by ES flags 0x${esFlags.toString(16).padStart(2, "0")}, got ${esBody.length}`,
    );
  }
  const esChildren = parseChildDescriptors(
    esBody.subarray(cursor),
    esDescriptor.bodyOffset + cursor,
    "ES_Descriptor child descriptor",
  );
  const decoderConfigDescriptor = requireSingleDescriptor(
    esChildren,
    DESCRIPTOR_TAG_DECODER_CONFIG,
    "DecoderConfigDescriptor",
    "'esds' box",
    esdsBox.offset,
  );
  if (decoderConfigDescriptor.body.length < DECODER_CONFIG_DESCRIPTOR_FIXED_LENGTH) {
    throw new CmafError(
      `truncated DecoderConfigDescriptor in 'esds' box at offset ${decoderConfigDescriptor.offset}: expected at least ${DECODER_CONFIG_DESCRIPTOR_FIXED_LENGTH} payload bytes for the fixed fields, got ${decoderConfigDescriptor.body.length}`,
    );
  }
  const decoderConfigChildren = parseChildDescriptors(
    decoderConfigDescriptor.body.subarray(DECODER_CONFIG_DESCRIPTOR_FIXED_LENGTH),
    decoderConfigDescriptor.bodyOffset + DECODER_CONFIG_DESCRIPTOR_FIXED_LENGTH,
    "DecoderConfigDescriptor child descriptor",
  );
  const decoderSpecificInfo = requireSingleDescriptor(
    decoderConfigChildren,
    DESCRIPTOR_TAG_DECODER_SPECIFIC_INFO,
    "DecoderSpecificInfo",
    "DecoderConfigDescriptor",
    decoderConfigDescriptor.offset,
  );
  const audioSpecificConfig = decoderSpecificInfo.body.slice();
  if (audioSpecificConfig.length === 0) {
    throw new CmafError(
      `invalid 'esds' box at offset ${esdsBox.offset}: DecoderSpecificInfo at offset ${decoderSpecificInfo.offset} has an empty AudioSpecificConfig`,
    );
  }
  return audioSpecificConfig;
}

/**
 * sample entry の直下から codec 設定 box をちょうど 1 つ取り出す
 */
function requireCodecConfigBox(
  sampleEntry: ParsedBox,
  children: readonly ParsedBox[],
  boxType: string,
): ParsedBox {
  return requireSingleBox(
    children,
    boxType,
    `'${sampleEntry.type}' sample entry`,
    sampleEntry.offset,
  );
}

/**
 * sample entry の直下の子 box から再生用の codec 設定を組み立てる
 *
 * avc1 / avc3 は avcC、hvc1 / hev1 は hvcC、mp4a は esds を必須とし、box が無い
 * 場合は CmafError にする。保護された encv / enca でも codec 設定 box は sample
 * entry の直下にあるため、保護の有無にかかわらず同じように読む
 * (ISO/IEC 14496-12 §8.12.1、ISO/IEC 14496-15、ISO/IEC 14496-14)。
 * vp08 / vp09 / av01 / Opus は WebCodecs の decoder config に渡す description を
 * 持たないため、sampleEntryType だけを返す。
 */
function parsePlaybackCodec(
  sampleEntry: ParsedBox,
  children: readonly ParsedBox[],
  innerCodec: string,
): CmafPlaybackCodec {
  switch (innerCodec) {
    case "avc1":
    case "avc3": {
      const avcCBox = requireCodecConfigBox(sampleEntry, children, "avcC");
      return { sampleEntryType: innerCodec, description: avcCBox.payload.slice() };
    }
    case "hvc1":
    case "hev1": {
      const hvcCBox = requireCodecConfigBox(sampleEntry, children, "hvcC");
      return { sampleEntryType: innerCodec, description: hvcCBox.payload.slice() };
    }
    case "mp4a": {
      const esdsBox = requireCodecConfigBox(sampleEntry, children, "esds");
      return {
        sampleEntryType: innerCodec,
        description: parseEsdsAudioSpecificConfig(esdsBox),
      };
    }
    case "vp08":
    case "vp09":
    case "av01":
    case "Opus":
      return { sampleEntryType: innerCodec };
    default:
      throw new CmafError(
        `unsupported sample entry '${innerCodec}' at offset ${sampleEntry.offset}: expected "avc1", "avc3", "hvc1", "hev1", "vp08", "vp09", "av01", "mp4a", or "Opus"`,
      );
  }
}

/**
 * CMAF Header (ftyp + moov) の bytes から再生用の codec 設定と CENC 保護情報を解析する
 *
 * LOCMAF / CMAF の CMAF Header から、WebCodecs の再生に必要な codec 設定
 * (CmafPlaybackCodec) と、CENC 復号に必要な保護情報 (CmafPlaybackProtection) を
 * 取り出す。trackInfo は parseCmafHeader と同じ値を返す。draft-einarsson-moq-locmaf-02
 * §6 は CMAF Header から track-encryption 情報を含む再構成パラメータを取り出すことを
 * 求める。
 *
 * stsd は sample entry をちょうど 1 つ持たなければならない。保護された sample
 * entry (encv / enca) では sinf の frma / schm と schi の tenc を読み、frma が
 * 対応 codec でない場合、sinf / frma / schm / schi / tenc が無い場合、
 * scheme_type が cenc / cbcs 以外の場合、default_isProtected が true で IV の
 * 組み合わせが不正な場合は CmafError にする。保護された sample entry でも codec
 * 設定 box (avcC / hvcC / esds) は sample entry の直下にあるため、保護の有無に
 * かかわらず同じように読む。
 *
 * 保護されていない sample entry では protection を返さない。保護されていない
 * sample entry に sinf / tenc が付いていても trackInfo.tenc にだけ反映し、
 * protection は undefined のままにする。avc1 / avc3 は avcC、hvc1 / hev1 は hvcC、
 * mp4a は esds を必須とする。vp08 / vp09 / av01 / Opus は description を返さない。
 *
 * 入力の Uint8Array は変更しない。返す description / defaultKID / defaultConstantIV
 * は入力とは別に確保したコピーである。
 *
 * @throws CmafError ISO BMFF の構造、codec 設定、保護情報が解析に使えない場合
 */
export function parseCmafPlaybackHeader(bytes: Uint8Array): CmafPlaybackHeader {
  const structure = parseCmafHeaderStructure(bytes);
  const trackInfo = buildCmafTrackInfo(structure);
  const minfBox = requireSingleChildBox(structure.mdiaChildren, "minf", structure.mdiaBox);
  const minfChildren = parseChildBoxes(minfBox);
  const stblBox = requireSingleChildBox(minfChildren, "stbl", minfBox);
  const stblChildren = parseChildBoxes(stblBox);
  const stsdBox = requireSingleChildBox(stblChildren, "stsd", stblBox);
  const sampleEntries = parseStsdSampleEntries(stsdBox);
  const sampleEntry = sampleEntries[0];
  if (sampleEntries.length !== 1 || sampleEntry === undefined) {
    throw new CmafError(
      `invalid 'stsd' box at offset ${stsdBox.offset}: expected exactly 1 sample entry, got ${sampleEntries.length}`,
    );
  }
  const children = parseSampleEntryChildren(sampleEntry);
  if (children === undefined) {
    throw new CmafError(
      `unsupported sample entry '${sampleEntry.type}' at offset ${sampleEntry.offset}: expected "encv", "enca", "avc1", "avc3", "hvc1", "hev1", "vp08", "vp09", "av01", "mp4a", or "Opus"`,
    );
  }
  let innerCodec = sampleEntry.type;
  let protection: CmafPlaybackProtection | undefined;
  if (sampleEntry.type === "encv" || sampleEntry.type === "enca") {
    const parsedProtectedSampleEntry = parseProtectedSampleEntry(sampleEntry, children);
    innerCodec = parsedProtectedSampleEntry.innerCodec;
    protection = parsedProtectedSampleEntry.protection;
  }
  const codec = parsePlaybackCodec(sampleEntry, children, innerCodec);
  if (protection === undefined) {
    return { trackInfo, codec };
  }
  return { trackInfo, codec, protection };
}
