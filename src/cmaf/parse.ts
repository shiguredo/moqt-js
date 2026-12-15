/**
 * CMAF Header (ftyp + moov) の解析
 *
 * CMAF Header の bytes から LOCMAF の再構成に必要な CmafTrackInfo を取り出す。
 * draft-einarsson-moq-locmaf-02 §6 は、CMAF Header が単一 trak の ftyp + moov で
 * あることと、その解析を呼び出し側が行うことを求める。各 box のレイアウトは
 * ISO/IEC 14496-12 (ISO BMFF)、ISO/IEC 23001-7 (CENC)、ISO/IEC 14496-14 (MP4)、
 * VP Codec ISO Media File Format Binding、Opus in ISOBMFF、ISO/IEC 14496-3 に
 * 基づく。仕様の改訂で box の必須フィールドや制約が変わる可能性がある。
 */

import type { CmafTrackInfo, LocmafTencDefaults, LocmafTrexDefaults } from "../locmaf/types";
import { CmafError } from "./errors";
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
 * 1 つの sample entry から sinf > schi > tenc の tenc box を集める
 *
 * sample entry の固定部を読み飛ばし、その直後からの子 box を走査する。
 * sinf (ProtectionSchemeInfoBox) の中の schi (SchemeInformationBox) の子に
 * ある tenc (TrackEncryptionBox) だけを対象にする。sinf / schi の未知の子と
 * sample entry の未知の子は無視する。
 */
function collectTencBoxesFromSampleEntry(sampleEntry: ParsedBox): ParsedBox[] {
  const fixedLength = sampleEntryFixedLength(sampleEntry.type);
  if (fixedLength === undefined) {
    return [];
  }
  if (sampleEntry.payload.length < fixedLength) {
    throw new CmafError(
      `truncated '${sampleEntry.type}' sample entry at offset ${sampleEntry.offset}: expected at least ${fixedLength} payload bytes for the fixed sample entry fields, got ${sampleEntry.payload.length}`,
    );
  }
  const childrenOffset = sampleEntry.offset + sampleEntry.headerSize + fixedLength;
  const children = parseBoxList(
    sampleEntry.payload.subarray(fixedLength),
    `'${sampleEntry.type}' sample entry`,
    childrenOffset,
  );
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
 * stsd のすべての sample entry から tenc box を集める
 *
 * ISO/IEC 14496-12 の SampleDescriptionBox (stsd) は FullBox で、
 * version/flags (4) の後に entry_count (4) と entry_count 個の sample entry が
 * 続く。entry_count と実際の sample entry 数が一致しない場合は壊れた box と
 * みなす。
 */
function collectTencBoxesFromStsd(stsdBox: ParsedBox): ParsedBox[] {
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

  // フィールドの解析は構造の検証後に行う
  const trackId = parseTkhdTrackId(tkhdBox);
  const timescale = parseMdhdTimescale(mdhdBox);
  const isVideo = parseHdlrIsVideo(hdlrBox);
  const hasEditList = detectEditList(trakChildren);
  const trex = parseTrexDefaults(trexBox, trackId);
  const tenc = resolveTenc(mdiaChildren);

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
