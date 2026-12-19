/**
 * CMAF Header の CENC 保護ボックス
 *
 * ISO/IEC 23001-7 の Common Encryption で保護された sample entry に付ける
 * `sinf` (frma / schm / schi > tenc) を生成する。保護された CMAF track の
 * CMAF Header が `sinf` を持つ MUST は draft-ietf-moq-cmsf-02 §5.3 にあり、
 * 保護スキームの識別は draft-einarsson-moq-locmaf-02 §13.1 が `schm.scheme_type` と
 * `tenc.default_isProtected` で示す。ISO/IEC 23001-7 §4.1 / §4.2 も参照する。
 * 生成で対応するのは `cenc` だけであり、`cbcs` は扱わない。仕様の改訂で box の構成や値が
 * 変わる可能性がある。
 */

import { ByteWriter, concatBytes, makeBox, makeFullBox } from "./bytes";
import { CmafError } from "./errors";
import type { CmafProtectionOptions } from "./types";

/** tenc の default_KID のバイト長 */
const DEFAULT_KID_LENGTH = 16;

/** schm の scheme_version。ISO/IEC 23001-7 の cenc の version 1.0 を表す */
const CENC_SCHEME_VERSION = 0x0001_0000;

/**
 * CENC 保護設定を実行時に検証する
 *
 * 型では cenc、16 バイトの default_KID、8 または 16 バイトの per-sample IV に限定されるが、
 * JavaScript からは任意の値が来るため境界で確認する。ヘッダー生成と `sinf` 生成の
 * 両方から呼び、直接呼ばれた場合も不正な box を作らない。
 *
 * @throws CmafError 値が CmafProtectionOptions の制約を満たさないとき
 */
export function validateCmafProtection(
  protection: unknown,
): asserts protection is CmafProtectionOptions {
  if (typeof protection !== "object" || protection === null || Array.isArray(protection)) {
    throw new CmafError(
      `invalid CENC protection options: expected an object, got ${Array.isArray(protection) ? "array" : protection === null ? "null" : typeof protection}`,
    );
  }
  const value = protection as Partial<CmafProtectionOptions> & Record<string, unknown>;
  if (value.scheme !== "cenc") {
    throw new CmafError(
      `unsupported CENC protection scheme: expected "cenc", got ${String(value.scheme)}`,
    );
  }
  if (!(value.defaultKID instanceof Uint8Array) || value.defaultKID.length !== DEFAULT_KID_LENGTH) {
    throw new CmafError(
      `invalid CENC defaultKID: expected ${DEFAULT_KID_LENGTH} bytes, got ${value.defaultKID instanceof Uint8Array ? `${value.defaultKID.length} bytes` : typeof value.defaultKID}`,
    );
  }
  if (value.defaultPerSampleIvSize !== 8 && value.defaultPerSampleIvSize !== 16) {
    throw new CmafError(
      `invalid CENC default_Per_Sample_IV_Size: expected 8 or 16, got ${String(value.defaultPerSampleIvSize)}`,
    );
  }
}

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
  validateCmafProtection(protection);
  return makeBox(
    "sinf",
    concatBytes([
      buildFrmaBox(originalFormat),
      buildSchmBox(protection),
      makeBox("schi", buildTencBox(protection)),
    ]),
  );
}
