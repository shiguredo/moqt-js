/**
 * CMAF Header (ftyp + moov) の生成
 *
 * 単一 trak の CMAF Track File の初期化セグメントを組み立てる。LOCMAF の
 * draft-einarsson-moq-locmaf-02 §6 は、CMAF Header が ftyp と単一 trak の moov
 * (mvex / trex を含む) からなることを求める。
 * 各 box のレイアウトは ISO/IEC 14496-12、VP Codec ISO Media File Format Binding、
 * AV1 Codec ISO Media File Format Binding、Opus in ISOBMFF、ISO/IEC 14496-3 に
 * 加え、H.265 は ISO/IEC 14496-15 (HEVC) に基づき、将来の改訂で変わる可能性がある。
 */

import type { CmafTrackInfo } from "../locmaf/types";
import { concatBytes } from "./bytes";
import { CmafError } from "./errors";
import { buildFtypBox, buildMoovBox } from "./movie";
import type {
  CmafHeaderOptions,
  CmafHeaderResult,
  CmafProtectionOptions,
  CmafTrackConfig,
} from "./types";
import { assertIntegerInRange } from "./validation";

/**
 * track.kind を実行時に検証する
 *
 * 型では `"video" | "audio"` に限定されるが、JavaScript からは任意の値が来る。
 * 不正な kind を音声として扱ってしまわないよう、ここで拒否する。
 */
function validateTrackKind(track: CmafTrackConfig): void {
  const kind: unknown = track.kind;
  if (kind !== "video" && kind !== "audio") {
    throw new CmafError(`invalid track kind: expected "video" or "audio", got ${String(kind)}`);
  }
}

/**
 * CENC 保護設定を実行時に検証する
 *
 * 型では cenc、16 バイトの default_KID、8 または 16 バイトの per-sample IV に限定されるが、
 * JavaScript からは任意の値が来るため境界で確認する。
 */
function validateProtection(protection: CmafProtectionOptions): void {
  const scheme: unknown = protection.scheme;
  if (scheme !== "cenc") {
    throw new CmafError(
      `unsupported CENC protection scheme: expected "cenc", got ${String(scheme)}`,
    );
  }
  const defaultKID: unknown = protection.defaultKID;
  if (!(defaultKID instanceof Uint8Array) || defaultKID.length !== 16) {
    throw new CmafError(
      `invalid CENC defaultKID: expected 16 bytes, got ${defaultKID instanceof Uint8Array ? `${defaultKID.length} bytes` : typeof defaultKID}`,
    );
  }
  if (protection.defaultPerSampleIvSize !== 8 && protection.defaultPerSampleIvSize !== 16) {
    throw new CmafError(
      `invalid CENC default_Per_Sample_IV_Size: expected 8 or 16, got ${String(protection.defaultPerSampleIvSize)}`,
    );
  }
}

/**
 * 単一 trak の CMAF Header (ftyp + moov) を生成する
 *
 * - ftyp: major brand `cmfc`、compatible brands `cmfc` / `iso5` / `iso6` / `mp41`
 * - moov: `mvhd`、単一の `trak` (`tkhd` と `mdia`)、`mvex` (`trex`)
 * - 映像は VP8 (`vp08`) と VP9 (`vp09`) の VisualSampleEntry + `vpcC`、AV1 (`av01`) の
 *   VisualSampleEntry + `av1C` + `colr`、H.265 の VisualSampleEntry + `hvcC`
 * - 音声は Opus (`Opus`) + `dOps` と AAC-LC (`mp4a`) + `esds`
 *
 * `edts` は出力しない。`protection` を指定した場合は sample entry を `encv` / `enca` に
 * して `sinf` (`frma` / `schm` / `schi` > `tenc`) を付け、`trackInfo.tenc` に保護の既定値を
 * 入れる。返す `trackInfo` は生成した Header の `track_ID`、`mdhd.timescale`、`hdlr` の
 * 映像判定、`trex` の既定値を表す。
 */
export function buildCmafHeader(options: CmafHeaderOptions): CmafHeaderResult {
  validateTrackKind(options.track);
  if (options.protection !== undefined) {
    validateProtection(options.protection);
  }
  assertIntegerInRange(options.trackId, 1, 0xffff_ffff, "trackId");
  if (options.trackId === 0xffff_ffff) {
    throw new CmafError(
      `invalid trackId: ${options.trackId} makes trackId + 1 exceed 4294967295; expected an integer in 1-4294967294`,
    );
  }
  assertIntegerInRange(options.timescale, 1, 0xffff_ffff, "timescale");
  // width / height は tkhd の 16.16 固定小数点と VisualSampleEntry の両方に書く。
  // tkhd の書き込みで先に範囲外エラーにならないよう、box を組み立てる前に検証する。
  if (options.track.kind === "video") {
    assertIntegerInRange(options.track.width, 1, 0xffff, "width");
    assertIntegerInRange(options.track.height, 1, 0xffff, "height");
  }
  // AV1 Codec ISO Media File Format Binding v1.3.0 §2.1 は、AV1 のファイルに av01 brand を
  // compatible brands へ含めることを MUST としている。
  const extraCompatibleBrands =
    options.track.kind === "video" && options.track.codec.startsWith("av01") ? ["av01"] : [];
  const bytes = concatBytes([
    buildFtypBox(extraCompatibleBrands),
    buildMoovBox(options.track, options.trackId, options.timescale, options.protection),
  ]);
  const trackInfo: CmafTrackInfo = {
    trackId: options.trackId,
    timescale: options.timescale,
    isVideo: options.track.kind === "video",
    hasEditList: false,
    trex: {
      defaultSampleDescriptionIndex: 1,
      defaultSampleDuration: 0,
      defaultSampleSize: 0,
      defaultSampleFlags: 0,
    },
  };
  if (options.protection !== undefined) {
    trackInfo.tenc = {
      defaultIsProtected: true,
      defaultPerSampleIvSize: options.protection.defaultPerSampleIvSize,
    };
  }
  return { bytes, trackInfo };
}
