/**
 * CMAF Header から呼び出し側が渡す track 情報の検証
 */

import { LocmafError } from "./errors";
import type { CmafTrackInfo, LocmafTencDefaults } from "./types";

/**
 * 0〜2^32-1 の整数であることを確認する
 */
function assertUint32(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new LocmafError(
      `invalid CmafTrackInfo: ${name} must be an integer in 0-4294967295, got ${value}`,
    );
  }
}

/**
 * `CmafTrackInfo` のローカルな値域を検証する
 *
 * CMAF Header の解析は呼び出し側の責務であるため、この module では
 * 再構成と状態更新で使う値が整数の範囲に収まっていることだけを確認する。
 * 受信した Object の不正と区別するため LocmafError を投げる。
 */
export function validateCmafTrackInfo(trackInfo: CmafTrackInfo): void {
  assertUint32(trackInfo.trackId, "trackId");
  if (
    !Number.isInteger(trackInfo.timescale) ||
    trackInfo.timescale <= 0 ||
    trackInfo.timescale > 0xffff_ffff
  ) {
    throw new LocmafError(
      `invalid CmafTrackInfo: timescale must be an integer in 1-4294967295, got ${trackInfo.timescale}`,
    );
  }
  if (typeof trackInfo.isVideo !== "boolean") {
    throw new LocmafError(
      `invalid CmafTrackInfo: isVideo must be a boolean, got ${String(trackInfo.isVideo)}`,
    );
  }
  if (typeof trackInfo.hasEditList !== "boolean") {
    throw new LocmafError(
      `invalid CmafTrackInfo: hasEditList must be a boolean, got ${String(trackInfo.hasEditList)}`,
    );
  }
  assertUint32(trackInfo.trex.defaultSampleDescriptionIndex, "trex.defaultSampleDescriptionIndex");
  assertUint32(trackInfo.trex.defaultSampleDuration, "trex.defaultSampleDuration");
  assertUint32(trackInfo.trex.defaultSampleSize, "trex.defaultSampleSize");
  assertUint32(trackInfo.trex.defaultSampleFlags, "trex.defaultSampleFlags");
  if (trackInfo.tenc === undefined) {
    return;
  }
  if (typeof trackInfo.tenc.defaultIsProtected !== "boolean") {
    throw new LocmafError(
      `invalid CmafTrackInfo: tenc.defaultIsProtected must be a boolean, got ${String(
        trackInfo.tenc.defaultIsProtected,
      )}`,
    );
  }
  if (
    !Number.isInteger(trackInfo.tenc.defaultPerSampleIvSize) ||
    trackInfo.tenc.defaultPerSampleIvSize < 0 ||
    trackInfo.tenc.defaultPerSampleIvSize > 0xff
  ) {
    throw new LocmafError(
      `invalid CmafTrackInfo: tenc.defaultPerSampleIvSize must be an integer in 0-255, got ${trackInfo.tenc.defaultPerSampleIvSize}`,
    );
  }
}

/**
 * track が CENC で保護されているかを返す
 */
export function isProtectedTrack(trackInfo: CmafTrackInfo): boolean {
  return trackInfo.tenc !== undefined && trackInfo.tenc.defaultIsProtected;
}

/**
 * 保護された track の tenc 既定値を返す
 *
 * 保護されていない track の場合は呼び出し側で先に拒否する。
 */
export function getProtectedTenc(trackInfo: CmafTrackInfo): LocmafTencDefaults | undefined {
  return isProtectedTrack(trackInfo) ? trackInfo.tenc : undefined;
}
