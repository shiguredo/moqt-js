/**
 * CMAF Header の CENC 保護ボックス
 *
 * ISO/IEC 23001-7 の Common Encryption で保護された sample entry に付ける
 * `sinf` (frma / schm / schi > tenc) を生成する。draft-einarsson-moq-locmaf-02 §13.1 は、
 * 保護スキームを `schm.scheme_type` と `tenc.default_isProtected` で示し、CMAF Header に
 * `sinf` を置くと定める。生成で対応するのは `cenc` だけであり、`cbcs` は扱わない。
 * 仕様の改訂で box の構成や値が変わる可能性がある。
 */

import { ByteWriter, concatBytes, makeBox, makeFullBox } from "./bytes";
import type { CmafProtectionOptions } from "./types";

/** tenc の default_KID のバイト長 */
const DEFAULT_KID_LENGTH = 16;

/** schm の scheme_version。ClearKey で使う cenc の version 1.0 を表す */
const CENC_SCHEME_VERSION = 0x0001_0000;

/**
 * frma (Original Format Box) を生成する
 *
 * payload に保護前の sample entry の 4CC を置く。
 */
function buildFrmaBox(originalFormat: string): Uint8Array {
  const writer = new ByteWriter();
  writer.writeFourCC(originalFormat, "frma data_format");
  return makeBox("frma", writer.toUint8Array());
}

/**
 * schm (Scheme Type Box) を生成する
 *
 * FullBox version 0 flags 0。scheme_type は cenc、scheme_version は 1.0 である。
 */
function buildSchmBox(protection: CmafProtectionOptions): Uint8Array {
  const writer = new ByteWriter();
  writer.writeFourCC(protection.scheme, "schm scheme_type");
  writer.writeUint32(CENC_SCHEME_VERSION, "schm scheme_version");
  return makeFullBox("schm", 0, 0, writer.toUint8Array());
}

/**
 * tenc (Track Encryption Box) を生成する
 *
 * FullBox version 0 flags 0。ISO/IEC 23001-7 の TrackEncryptionBox は version 0 では
 * reserved (1 バイト)、reserved (1 バイト)、default_isProtected、default_Per_Sample_IV_Size、
 * default_KID (16 バイト) の順に並ぶ。生成する track は常に保護され、per-sample IV を持つ。
 */
function buildTencBox(protection: CmafProtectionOptions): Uint8Array {
  if (protection.defaultKID.length !== DEFAULT_KID_LENGTH) {
    throw new Error(
      `invalid tenc default_KID length: expected ${DEFAULT_KID_LENGTH} bytes, got ${protection.defaultKID.length}`,
    );
  }
  const writer = new ByteWriter();
  writer.writeUint8(0, "tenc reserved");
  writer.writeUint8(0, "tenc reserved");
  writer.writeUint8(1, "tenc default_isProtected");
  writer.writeUint8(protection.defaultPerSampleIvSize, "tenc default_Per_Sample_IV_Size");
  writer.writeBytes(protection.defaultKID);
  return makeFullBox("tenc", 0, 0, writer.toUint8Array());
}

/**
 * sinf (Protection Scheme Information Box) を生成する
 *
 * 子 box は ISO/IEC 14496-12 と ISO/IEC 23001-7 に従い、`frma`、`schm`、
 * `schi` (`tenc` を子に持つ) の順に並べる。
 */
export function buildProtectionSchemeInfoBox(
  originalFormat: string,
  protection: CmafProtectionOptions,
): Uint8Array {
  return makeBox(
    "sinf",
    concatBytes([
      buildFrmaBox(originalFormat),
      buildSchmBox(protection),
      makeBox("schi", buildTencBox(protection)),
    ]),
  );
}
