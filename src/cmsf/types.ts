/**
 * CMSF catalog の型
 *
 * draft-ietf-moq-cmsf-01 は MSF の catalog 形式を継承する。packaging に `cmaf` と
 * `locmaf` が加わる点だけを型に反映する。
 */

import type { Catalog, CatalogTrack } from "../msf/types";
import type { CmsfPackagingType } from "./version";

/**
 * CMSF catalog の track
 */
export type CmsfCatalogTrack = Omit<CatalogTrack, "packaging"> & {
  packaging: CmsfPackagingType;
};

/**
 * CMSF のフル catalog
 *
 * 初期化ヘッダ (CMAF Header) は initDataList に `type: "inline"` で置き、
 * track の `initRef` から参照する (draft-ietf-moq-cmsf-01 §3.1)。
 */
export type CmsfCatalog = Omit<Catalog, "tracks" | "publishTracks"> & {
  tracks: CmsfCatalogTrack[];
  publishTracks?: CmsfCatalogTrack[];
};
