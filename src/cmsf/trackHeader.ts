/**
 * CMSF track の CMAF Header 解決
 *
 * draft-einarsson-moq-locmaf-02 §6 と draft-ietf-moq-cmsf-02 §3.1 に従い、track の
 * initRef が指す inline 初期化データから CMAF Header を取り出し、LOCMAF の
 * 購読側が使う CmafTrackInfo を解析する。cmaf は track-property 型の初期化データも
 * 使えるため、呼び出し側が Track Properties を渡した場合はその値も解決する。
 */

import { parseCmafHeader } from "../cmaf";
import type { CmafTrackInfo } from "../locmaf/types";
import { resolveTrackPropertyData } from "../properties";
import type { Property } from "../properties";
import { decodeInlineInitData } from "./base64";
import type { CmsfCatalog, CmsfCatalogTrack } from "./types";

/**
 * CMSF track から解決した CMAF Header と track 情報
 */
export interface CmsfTrackHeader {
  /** CMAF Header のバイト列 (CMAF track の初期化セグメント) */
  readonly header: Uint8Array;
  /** CMAF Header から読み取った再構成用の track 情報 */
  readonly trackInfo: CmafTrackInfo;
}

/**
 * CMSF track の CMAF Header を initDataList から解決して解析する
 *
 * @param catalog - track を含む CMSF catalog
 * @param track - CMAF Header を解決する cmaf / locmaf track
 * @param trackProperties - track-property 型の初期化データを解決する Track Properties
 * @returns initDataList の初期化データと、その解析結果
 * @throws Error track が cmaf / locmaf でない、initRef が無い、object-property を参照する、
 *   Track Properties に初期化データが無い、CMAF Header が不正な場合
 */
export function resolveCmsfTrackHeader(
  catalog: CmsfCatalog,
  track: CmsfCatalogTrack,
  trackProperties: ReadonlyArray<Property> = [],
): CmsfTrackHeader {
  if (track.packaging !== "cmaf" && track.packaging !== "locmaf") {
    throw new Error(
      `invalid CMSF track '${track.name}': expected packaging cmaf or locmaf, got '${track.packaging}'`,
    );
  }
  if (track.initRef === undefined) {
    throw new Error(
      `invalid CMSF track '${track.name}': a ${track.packaging} track requires initRef`,
    );
  }
  if (track.initRef.length === 0) {
    throw new Error("invalid CMSF catalog: initRef must be a non-empty string");
  }
  const entry = (catalog.initDataList ?? []).find((candidate) => candidate.id === track.initRef);
  if (entry === undefined) {
    throw new Error(`invalid CMSF catalog: initRef '${track.initRef}' not present in initDataList`);
  }
  let header: Uint8Array;
  if (entry.type === "inline") {
    header = decodeInlineInitData(entry.data);
  } else if (entry.type === "track-property") {
    const digits = entry.data.startsWith("0x") ? entry.data.slice(2) : entry.data;
    if (!/^[0-9a-fA-F]{1,8}$/.test(digits)) {
      throw new Error(
        `invalid CMSF track '${track.name}': initRef '${track.initRef}' has invalid track property type '${entry.data}'`,
      );
    }
    const propertyType = BigInt(`0x${digits}`);
    const resolvedHeader = resolveTrackPropertyData(trackProperties, propertyType);
    if (resolvedHeader === undefined) {
      throw new Error(
        `invalid CMSF track '${track.name}': initRef '${track.initRef}' refers to track property 0x${digits.toUpperCase()}, but the track properties do not contain it`,
      );
    }
    header = resolvedHeader;
  } else {
    throw new Error(
      `unsupported init data type '${entry.type}' for initRef '${track.initRef}': only inline and track-property init data are supported`,
    );
  }
  return { header, trackInfo: parseCmafHeader(header) };
}
