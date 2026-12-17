/**
 * CMSF の定数
 *
 * draft-ietf-moq-cmsf-02 は MSF の catalog 形式を拡張し、packaging 値と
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
 * draft-ietf-moq-cmsf-02 §3.7.1 が `cmaf` を、draft-einarsson-moq-locmaf-02 §5 が
 * `locmaf` を追加する。
 */
export const CMSF_PACKAGING_VALUES: ReadonlySet<string> = new Set<string>([
  ...MSF_PACKAGING_VALUES,
  "cmaf",
  "locmaf",
]);

/**
 * ClearKey の DRM System ID (draft-ietf-moq-cmsf-02 §5.2.1.4.1 Table 12 / §5.4)
 *
 * DASH-IF ECCP が W3C Clear Key に割り当てた値であり、W3C EME の Common System ID
 * (`1077efec-c0b2-4d02-ace3-3c1e52e2fb4b`) とは異なる。Common System ID は PSSH box の
 * 形式を示すもので DRM system を示さない (§5.2.1.4.1)。ClearKey の contentProtection では
 * systemID をこの値に設定する MUST がある (§5.4)。
 */
export const CMSF_CLEARKEY_SYSTEM_ID = "e2719d58-a985-b3c9-781a-b030af78d30e";

/**
 * SAP Type timeline の eventType (draft-ietf-moq-cmsf-02 §3.8.2)
 *
 * CMSF が定義する Event Timeline の eventType である。このイベントタイプの track は
 * packaging が `eventtimeline` で、`depends` にメディア track 名をちょうど 1 つ持つ。
 */
export const CMSF_SAP_EVENT_TYPE = "org.ietf.moq.cmsf.sap";
