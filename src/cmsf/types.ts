/**
 * CMSF catalog の型
 *
 * draft-ietf-moq-cmsf-02 は MSF の catalog 形式を継承し、packaging に `cmaf` と
 * `locmaf` を加える。さらに §5.2 で root の contentProtections と track の
 * contentProtectionRefIDs を定義し、CENC による content protection を通知する。
 */

import type { Catalog, CatalogTrack } from "../msf/types";
import type { CmsfPackagingType } from "./version";

/**
 * DRM System の URL オブジェクト (draft-ietf-moq-cmsf-02 §5.2.1.4.2 - §5.2.1.4.4)
 *
 * laURL / certURL / authzURL が共通で持つ形。url は必須で、type は任意。
 */
export interface CmsfDrmSystemUrl {
  /** URL 文字列 (必須, §5.2.1.4.2 - §5.2.1.4.4) */
  url: string;
  /** プロトコル種別または MIME type (任意, §5.2.1.4.2 - §5.2.1.4.4) */
  type?: string;
}

/**
 * DRM System (draft-ietf-moq-cmsf-02 §5.2.1.4)
 *
 * systemID は UUID 文字列 (Table 12)。laURL / certURL / authzURL / pssh / robustness は
 * 任意。ClearKey の systemID は CMSF_CLEARKEY_SYSTEM_ID (§5.4) を使う。
 */
export interface CmsfDrmSystem {
  /** DRM System ID の UUID 文字列 (§5.2.1.4.1) */
  systemID: string;
  /** License URL (§5.2.1.4.2) */
  laURL?: CmsfDrmSystemUrl;
  /** Certificate URL (§5.2.1.4.3) */
  certURL?: CmsfDrmSystemUrl;
  /** Authorization URL (§5.2.1.4.4) */
  authzURL?: CmsfDrmSystemUrl;
  /** Base64 エンコードした PSSH box (§5.2.1.4.5) */
  pssh?: string;
  /** 最小 robustness level (§5.2.1.4.6) */
  robustness?: string;
}

/**
 * Content Protection の encryption scheme (draft-ietf-moq-cmsf-02 §5.2.1.3 Table 10)
 *
 * `cenc` は AES-CTR full sample / sub-sample、`cbcs` は AES-CBC pattern-based
 * encryption。CMSF の RECOMMENDED scheme は `cbcs`。
 */
export type CmsfContentProtectionScheme = "cenc" | "cbcs";

/**
 * Content Protection entry (draft-ietf-moq-cmsf-02 §5.2.1)
 *
 * root の contentProtections に置き、track の contentProtectionRefIDs から refID で
 * 参照される。defaultKID は 1 件以上の UUID 文字列 (§5.2.1.2)。
 */
export interface CmsfContentProtection {
  /** contentProtections 内で一意な参照 ID (§5.2.1.1) */
  refID: string;
  /** default_KID を表す UUID 文字列の配列 (§5.2.1.2) */
  defaultKID: string[];
  /** Common Encryption protection scheme (§5.2.1.3) */
  scheme: CmsfContentProtectionScheme;
  /** DRM System (§5.2.1.4) */
  drmSystem: CmsfDrmSystem;
}

/**
 * Inband event message の宣言 (draft-ietf-moq-cmsf-02 §3.7.5.1)
 *
 * CMAF の Event Message box のうち、track が運び得る種別を catalog で通知する。
 * `schemeIdUri` は必須、`value` は任意であり、省略時は同じ schemeIdUri の任意の値に
 * 一致する。
 */
export interface CmsfEmsgEntry {
  /** Event Message box の scheme_id_uri と照合する文字列 (§3.7.5.1) */
  schemeIdUri: string;
  /** Event Message box の value と照合する文字列。省略時は任意の値に一致する (§3.7.5.1) */
  value?: string;
}

/**
 * CMSF catalog の track
 */
export type CmsfCatalogTrack = Omit<CatalogTrack, "packaging"> & {
  packaging: CmsfPackagingType;
  /** 参照する root の contentProtections の refID 配列 (§5.2.2) */
  contentProtectionRefIDs?: string[];
  /** MOQT Group が開始する SAP type の最大値 (§3.7.4.1) */
  maxGrpSapStartingType?: number;
  /** MOQT Object が開始する SAP type の最大値 (§3.7.4.2) */
  maxObjSapStartingType?: number;
  /**
   * track が運び得る Event Message box の宣言 (§3.7.5.1)
   *
   * packaging が `cmaf` の track にだけ付与できる。
   */
  emsg?: CmsfEmsgEntry[];
};

/**
 * CMSF のフル catalog
 *
 * 初期化ヘッダ (CMAF Header) は initDataList に `type: "inline"` または
 * `type: "track-property"` で置き、track の `initRef` から参照する
 * (draft-ietf-moq-cmsf-02 §3.1)。content protection は root の contentProtections に
 * 集約し、track から contentProtectionRefIDs で参照する (§5.2)。
 */
export type CmsfCatalog = Omit<Catalog, "tracks" | "publishTracks"> & {
  tracks: CmsfCatalogTrack[];
  publishTracks?: CmsfCatalogTrack[];
  /** root の Content Protection 配列 (§5.2.1) */
  contentProtections?: CmsfContentProtection[];
};
