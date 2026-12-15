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
