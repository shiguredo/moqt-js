/**
 * CMAF Header の ftyp と moov の生成
 *
 * 単一 trak の CMAF Header (draft-einarsson-moq-locmaf-02 §6) を作る。
 * box のレイアウトは ISO/IEC 14496-12 (ISO BMFF) に従い、ftyp の brand は
 * ISO/IEC 23000-19 (CMAF) の CMAF Track File に合わせる。
 * 仕様の改訂で box の必須フィールドが変わる可能性がある。
 */

import { ByteWriter, concatBytes, makeBox, makeFullBox } from "./bytes";
import { buildSampleEntry } from "./sampleEntry";
import type { CmafProtectionOptions, CmafTrackConfig } from "./types";

/**
 * ISO/IEC 14496-12 の unity matrix
 *
 * 16.16 固定小数点の並びで、対角成分が 1 (0x00010000)、最後の要素が 1.0
 * (0x40000000) である。
 */
const UNITY_MATRIX: readonly number[] = [0x0001_0000, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000];

/** mdhd の language `und` (undetermined)。ISO 639-2/T の 3 文字を 5 bit ずつ並べた値 */
const LANGUAGE_UND = 0x55c4;

/**
 * unity matrix を書き込む
 */
function writeUnityMatrix(writer: ByteWriter): void {
  for (const value of UNITY_MATRIX) {
    writer.writeUint32(value, "matrix");
  }
}

/**
 * ftyp (File Type Box) を生成する
 *
 * major brand と compatible brands は CMAF Track File の `cmfc`、互換ブランドに
 * `iso5` / `iso6` / `mp41` を並べる。AV1 のように codec 固有の互換ブランドが
 * 必要な場合は extraCompatibleBrands に渡す。minor_version は 0 である。
 */
export function buildFtypBox(extraCompatibleBrands: readonly string[] = []): Uint8Array {
  const writer = new ByteWriter();
  writer.writeFourCC("cmfc", "ftyp major_brand");
  writer.writeUint32(0, "ftyp minor_version");
  writer.writeFourCC("cmfc", "ftyp compatible_brand");
  writer.writeFourCC("iso5", "ftyp compatible_brand");
  writer.writeFourCC("iso6", "ftyp compatible_brand");
  writer.writeFourCC("mp41", "ftyp compatible_brand");
  for (const brand of extraCompatibleBrands) {
    writer.writeFourCC(brand, "ftyp compatible_brand");
  }
  return makeBox("ftyp", writer.toUint8Array());
}

/**
 * mvhd (Movie Header Box) を生成する
 *
 * version 0 flags 0。timescale は 1000 固定で、duration は 0 (初期化セグメント
 * なので長さを持たない)。next_track_ID は trackId + 1 である。
 */
function buildMvhdBox(trackId: number): Uint8Array {
  const writer = new ByteWriter();
  writer.writeUint32(0, "mvhd creation_time");
  writer.writeUint32(0, "mvhd modification_time");
  writer.writeUint32(1000, "mvhd timescale");
  writer.writeUint32(0, "mvhd duration");
  writer.writeUint32(0x0001_0000, "mvhd rate");
  writer.writeUint16(0x0100, "mvhd volume");
  writer.writeUint16(0, "mvhd reserved");
  writer.writeZeros(8);
  writeUnityMatrix(writer);
  writer.writeZeros(24);
  writer.writeUint32(trackId + 1, "mvhd next_track_ID");
  return makeFullBox("mvhd", 0, 0, writer.toUint8Array());
}

/**
 * tkhd (Track Header Box) を生成する
 *
 * version 0 flags 0x000007 (track_enabled / track_in_movie / track_in_preview)。
 * 映像は width / height を 16.16 固定小数点で書き、音声は volume 0x0100 (1.0)、
 * width / height 0 とする。duration は 0 である。
 */
function buildTkhdBox(track: CmafTrackConfig, trackId: number): Uint8Array {
  let width = 0;
  let height = 0;
  let volume = 0;
  if (track.kind === "video") {
    width = track.width;
    height = track.height;
  } else {
    volume = 0x0100;
  }
  const writer = new ByteWriter();
  writer.writeUint32(0, "tkhd creation_time");
  writer.writeUint32(0, "tkhd modification_time");
  writer.writeUint32(trackId, "tkhd track_ID");
  writer.writeUint32(0, "tkhd reserved");
  writer.writeUint32(0, "tkhd duration");
  writer.writeZeros(8);
  writer.writeInt16(0, "tkhd layer");
  writer.writeInt16(0, "tkhd alternate_group");
  writer.writeUint16(volume, "tkhd volume");
  writer.writeUint16(0, "tkhd reserved");
  writeUnityMatrix(writer);
  writer.writeUint32(width * 0x10000, "tkhd width");
  writer.writeUint32(height * 0x10000, "tkhd height");
  return makeFullBox("tkhd", 0, 0x000007, writer.toUint8Array());
}

/**
 * mdhd (Media Header Box) を生成する
 *
 * version 0 flags 0。timescale は track の timescale、language は `und` である。
 */
function buildMdhdBox(timescale: number): Uint8Array {
  const writer = new ByteWriter();
  writer.writeUint32(0, "mdhd creation_time");
  writer.writeUint32(0, "mdhd modification_time");
  writer.writeUint32(timescale, "mdhd timescale");
  writer.writeUint32(0, "mdhd duration");
  writer.writeUint16(LANGUAGE_UND, "mdhd language");
  writer.writeUint16(0, "mdhd pre_defined");
  return makeFullBox("mdhd", 0, 0, writer.toUint8Array());
}

/**
 * hdlr (Handler Reference Box) を生成する
 *
 * version 0 flags 0。handler_type は映像が `vide`、音声が `soun` で、name は
 * ヌル終端の `VideoHandler` / `SoundHandler` である。
 */
function buildHdlrBox(isVideo: boolean): Uint8Array {
  const writer = new ByteWriter();
  writer.writeUint32(0, "hdlr pre_defined");
  writer.writeFourCC(isVideo ? "vide" : "soun", "hdlr handler_type");
  writer.writeZeros(12);
  writer.writeAscii(isVideo ? "VideoHandler" : "SoundHandler", "hdlr name");
  writer.writeUint8(0, "hdlr name terminator");
  return makeFullBox("hdlr", 0, 0, writer.toUint8Array());
}

/**
 * vmhd (Video Media Header Box) を生成する
 *
 * version 0 flags 1。graphicsmode と opcolor は 0 である。
 */
function buildVmhdBox(): Uint8Array {
  const writer = new ByteWriter();
  writer.writeUint16(0, "vmhd graphicsmode");
  writer.writeUint16(0, "vmhd opcolor");
  writer.writeUint16(0, "vmhd opcolor");
  writer.writeUint16(0, "vmhd opcolor");
  return makeFullBox("vmhd", 0, 1, writer.toUint8Array());
}

/**
 * smhd (Sound Media Header Box) を生成する
 *
 * version 0 flags 0。balance は 0 (center)、reserved は 0 である。
 */
function buildSmhdBox(): Uint8Array {
  const writer = new ByteWriter();
  writer.writeInt16(0, "smhd balance");
  writer.writeUint16(0, "smhd reserved");
  return makeFullBox("smhd", 0, 0, writer.toUint8Array());
}

/**
 * dinf (Data Information Box) を生成する
 *
 * `dref` は version 0 flags 0、entry_count 1 で、self-contained
 * (flags 1、location なし) の `url ` を 1 つ持つ。
 */
function buildDinfBox(): Uint8Array {
  const urlBox = makeFullBox("url ", 0, 1, new Uint8Array(0));
  const drefWriter = new ByteWriter();
  drefWriter.writeUint32(1, "dref entry_count");
  drefWriter.writeBytes(urlBox);
  const drefBox = makeFullBox("dref", 0, 0, drefWriter.toUint8Array());
  return makeBox("dinf", drefBox);
}

/**
 * entry_count だけを持つ空のテーブル box を生成する
 *
 * 初期化セグメントではサンプルテーブルは空で、サンプルは moof 側で記述する。
 */
function buildEmptyEntryCountBox(type: "stts" | "stsc" | "stco"): Uint8Array {
  const writer = new ByteWriter();
  writer.writeUint32(0, `${type} entry_count`);
  return makeFullBox(type, 0, 0, writer.toUint8Array());
}

/**
 * stbl (Sample Table Box) を生成する
 *
 * `stsd` は version 0 flags 0、entry_count 1 で、track に対応するサンプル
 * エントリーを 1 つ持つ。`stts` / `stsc` / `stsz` / `stco` は空 (sample_count 0)
 * である。`edts` は出力しない。保護設定がある場合は sample entry に `sinf`
 * (`tenc` を含む) を付ける。
 */
function buildStblBox(track: CmafTrackConfig, protection?: CmafProtectionOptions): Uint8Array {
  const sampleEntry = buildSampleEntry(track, protection);
  const stsdWriter = new ByteWriter();
  stsdWriter.writeUint32(1, "stsd entry_count");
  stsdWriter.writeBytes(sampleEntry);
  const stsdBox = makeFullBox("stsd", 0, 0, stsdWriter.toUint8Array());
  const sttsBox = buildEmptyEntryCountBox("stts");
  const stscBox = buildEmptyEntryCountBox("stsc");
  const stszWriter = new ByteWriter();
  stszWriter.writeUint32(0, "stsz sample_size");
  stszWriter.writeUint32(0, "stsz sample_count");
  const stszBox = makeFullBox("stsz", 0, 0, stszWriter.toUint8Array());
  const stcoBox = buildEmptyEntryCountBox("stco");
  return makeBox("stbl", concatBytes([stsdBox, sttsBox, stscBox, stszBox, stcoBox]));
}

/**
 * minf (Media Information Box) を生成する
 *
 * 映像は `vmhd`、音声は `smhd` を持ち、続けて `dinf` と `stbl` を置く。
 */
function buildMinfBox(track: CmafTrackConfig, protection?: CmafProtectionOptions): Uint8Array {
  const mediaHeaderBox = track.kind === "video" ? buildVmhdBox() : buildSmhdBox();
  return makeBox(
    "minf",
    concatBytes([mediaHeaderBox, buildDinfBox(), buildStblBox(track, protection)]),
  );
}

/**
 * mdia (Media Box) を生成する
 */
function buildMdiaBox(
  track: CmafTrackConfig,
  timescale: number,
  protection?: CmafProtectionOptions,
): Uint8Array {
  const isVideo = track.kind === "video";
  return makeBox(
    "mdia",
    concatBytes([buildMdhdBox(timescale), buildHdlrBox(isVideo), buildMinfBox(track, protection)]),
  );
}

/**
 * trak (Track Box) を生成する
 *
 * 単一 trak の CMAF Header では `tkhd` と `mdia` だけを持ち、`edts` は置かない。
 */
function buildTrakBox(
  track: CmafTrackConfig,
  trackId: number,
  timescale: number,
  protection?: CmafProtectionOptions,
): Uint8Array {
  return makeBox(
    "trak",
    concatBytes([buildTkhdBox(track, trackId), buildMdiaBox(track, timescale, protection)]),
  );
}

/**
 * trex (Track Extends Box) を生成する
 *
 * version 0 flags 0。default_sample_description_index は 1、duration / size /
 * flags は 0 である。LOCMAF の再構成はこの既定値を `CmafTrackInfo.trex` として使う。
 */
function buildTrexBox(trackId: number): Uint8Array {
  const writer = new ByteWriter();
  writer.writeUint32(trackId, "trex track_ID");
  writer.writeUint32(1, "trex default_sample_description_index");
  writer.writeUint32(0, "trex default_sample_duration");
  writer.writeUint32(0, "trex default_sample_size");
  writer.writeUint32(0, "trex default_sample_flags");
  return makeFullBox("trex", 0, 0, writer.toUint8Array());
}

/**
 * mvex (Movie Extends Box) を生成する
 */
function buildMvexBox(trackId: number): Uint8Array {
  return makeBox("mvex", buildTrexBox(trackId));
}

/**
 * moov (Movie Box) を生成する
 *
 * 子 box は `mvhd`、単一の `trak`、`mvex` の順に並べる。`pssh` は出力しない。
 * 保護設定がある場合は `trak` の sample entry に `sinf` (`tenc` を含む) を付ける。
 */
export function buildMoovBox(
  track: CmafTrackConfig,
  trackId: number,
  timescale: number,
  protection?: CmafProtectionOptions,
): Uint8Array {
  return makeBox(
    "moov",
    concatBytes([
      buildMvhdBox(trackId),
      buildTrakBox(track, trackId, timescale, protection),
      buildMvexBox(trackId),
    ]),
  );
}
