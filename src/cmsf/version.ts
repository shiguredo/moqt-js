/**
 * CMSF の定数
 *
 * draft-ietf-moq-cmsf-01 は MSF の catalog 形式を拡張し、packaging 値と
 * 初期化データの扱いを追加する。LOCMAF は CMSF の packaging 値 `locmaf` として
 * 定義される (draft-einarsson-moq-locmaf-02 §5)。
 */

import { MSF_PACKAGING_VALUES } from "../msf/version";
import type { PackagingType } from "../msf/version";

/**
 * CMSF が MSF に追加する packaging 値
 */
export type CmsfExtensionPackagingType = "cmaf" | "locmaf";

/**
 * CMSF catalog で使える packaging 値
 */
export type CmsfPackagingType = PackagingType | CmsfExtensionPackagingType;

/**
 * CMSF catalog が受理する packaging 値
 *
 * MSF の値集合 (`MSF_PACKAGING_VALUES`) は変更せず、CMSF の拡張値だけを加える。
 * draft-ietf-moq-cmsf-01 §3.5.1 が `cmaf` を、draft-einarsson-moq-locmaf-02 §5 が
 * `locmaf` を追加する。
 */
export const CMSF_PACKAGING_VALUES: ReadonlySet<string> = new Set<string>([
  ...MSF_PACKAGING_VALUES,
  "cmaf",
  "locmaf",
]);

/**
 * ClearKey の DRM System ID (draft-ietf-moq-cmsf-01 §4.1.1.4.1 Table 4 / §4.3)
 *
 * W3C EME の Common System ID と同じ値であり、DASH-IF ECCP の Explicit Clear Key
 * Content Protection に対応する。ClearKey の contentProtection では systemID をこの値に
 * 設定する MUST がある (§4.3)。
 */
export const CMSF_CLEARKEY_SYSTEM_ID = "1077efec-c0b2-4d02-ace3-3c1e52e2fb4b";
