/**
 * CMSF catalog の型
 *
 * draft-ietf-moq-cmsf-01 は MSF の catalog 形式を継承し、packaging に `cmaf` と
 * `locmaf` を加える。さらに §4.1 で root の contentProtections と track の
 * contentProtectionRefIDs を定義し、CENC による content protection を通知する。
 */

import type { Catalog, CatalogTrack } from "../msf/types";
import type { CmsfPackagingType } from "./version";

/**
 * DRM System の URL オブジェクト (draft-ietf-moq-cmsf-01 §4.1.1.4.2 - §4.1.1.4.4)
 *
 * laURL / certURL / authURL が共通で持つ形。url は必須で、type は任意。
 */
export interface CmsfDrmSystemUrl {
  /** URL 文字列 (必須, §4.1.1.4.2 - §4.1.1.4.4) */
  url: string;
  /** プロトコル種別または MIME type (任意, §4.1.1.4.2 - §4.1.1.4.4) */
  type?: string;
}

/**
 * DRM System (draft-ietf-moq-cmsf-01 §4.1.1.4)
 *
 * systemID は UUID 文字列 (Table 4)。laURL / certURL / authURL / pssh / robustness は
 * 任意。ClearKey の systemID は CMSF_CLEARKEY_SYSTEM_ID (§4.3) を使う。
 */
export interface CmsfDrmSystem {
  /** DRM System ID の UUID 文字列 (§4.1.1.4.1) */
  systemID: string;
  /** License URL (§4.1.1.4.2) */
  laURL?: CmsfDrmSystemUrl;
  /** Certificate URL (§4.1.1.4.3) */
  certURL?: CmsfDrmSystemUrl;
  /** Authorization URL (§4.1.1.4.4) */
  authURL?: CmsfDrmSystemUrl;
  /** Base64 エンコードした PSSH box (§4.1.1.4.5) */
  pssh?: string;
  /** 最小 robustness level (§4.1.1.4.6) */
  robustness?: string;
}

/**
 * Content Protection の encryption scheme (draft-ietf-moq-cmsf-01 §4.1.1.3 Table 3)
 *
 * `cenc` は AES-CTR full sample / sub-sample、`cbcs` は AES-CBC pattern-based
 * encryption。CMSF の RECOMMENDED scheme は `cbcs`。
 */
export type CmsfContentProtectionScheme = "cenc" | "cbcs";

/**
 * Content Protection entry (draft-ietf-moq-cmsf-01 §4.1.1)
 *
 * root の contentProtections に置き、track の contentProtectionRefIDs から refID で
 * 参照される。defaultKID は 1 件以上の UUID 文字列 (§4.1.1.2)。
 */
export interface CmsfContentProtection {
  /** contentProtections 内で一意な参照 ID (§4.1.1.1) */
  refID: string;
  /** default_KID を表す UUID 文字列の配列 (§4.1.1.2) */
  defaultKID: string[];
  /** Common Encryption protection scheme (§4.1.1.3) */
  scheme: CmsfContentProtectionScheme;
  /** DRM System (§4.1.1.4) */
  drmSystem: CmsfDrmSystem;
}

/**
 * CMSF catalog の track
 */
export type CmsfCatalogTrack = Omit<CatalogTrack, "packaging"> & {
  packaging: CmsfPackagingType;
  /** 参照する root の contentProtections の refID 配列 (§4.1.2) */
  contentProtectionRefIDs?: string[];
};

/**
 * CMSF のフル catalog
 *
 * 初期化ヘッダ (CMAF Header) は initDataList に `type: "inline"` で置き、
 * track の `initRef` から参照する (draft-ietf-moq-cmsf-01 §3.1)。content protection は
 * root の contentProtections に集約し、track から contentProtectionRefIDs で参照する (§4.1)。
 */
export type CmsfCatalog = Omit<Catalog, "tracks" | "publishTracks"> & {
  tracks: CmsfCatalogTrack[];
  publishTracks?: CmsfCatalogTrack[];
  /** root の Content Protection 配列 (§4.1.1) */
  contentProtections?: CmsfContentProtection[];
};
