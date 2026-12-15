/**
 * CMSF track の CMAF Header 解決
 *
 * draft-einarsson-moq-locmaf-02 §6 と draft-ietf-moq-cmsf-01 に従い、track の
 * initRef が指す inline 初期化データから CMAF Header を取り出し、LOCMAF の
 * 購読側が使う CmafTrackInfo を解析する。property 型の初期化データは受信経路と
 * 組み合わせる必要があるため、この関数では扱わない。
 */

import { parseCmafHeader } from "../cmaf";
import type { CmafTrackInfo } from "../locmaf/types";
import { resolveCmsfInlineInitData } from "./initData";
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
 * @returns initDataList の inline 初期化データと、その解析結果
 * @throws Error track が cmaf / locmaf でない、initRef が無い、inline 以外、
 *   CMAF Header が不正な場合
 */
export function resolveCmsfTrackHeader(
  catalog: CmsfCatalog,
  track: CmsfCatalogTrack,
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
  const header = resolveCmsfInlineInitData(catalog, track.initRef);
  return { header, trackInfo: parseCmafHeader(header) };
}
