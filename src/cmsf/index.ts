/**
 * CMSF (CMAF compliant MOQT Streaming Format) の catalog 拡張
 *
 * draft-ietf-moq-cmsf-01 と draft-einarsson-moq-locmaf-02 §5。MSF の catalog 形式に
 * `cmaf` / `locmaf` packaging と content protection (§4.1) を追加する。CMSF は draft であり、
 * 将来の改訂で packaging 値や MUST が変わる可能性がある。
 */

export {
  CMSF_CLEARKEY_SYSTEM_ID,
  CMSF_PACKAGING_VALUES,
  type CmsfExtensionPackagingType,
  type CmsfPackagingType,
} from "./version";
export type {
  CmsfCatalog,
  CmsfCatalogTrack,
  CmsfContentProtection,
  CmsfContentProtectionScheme,
  CmsfDrmSystem,
  CmsfDrmSystemUrl,
} from "./types";
export { decodeCmsfCatalog, encodeCmsfCatalog } from "./catalog";
export {
  decodeCmsfCatalogIfPresent,
  isCmsfCatalog,
  isCmsfCatalogDeltaPayload,
  isCmsfCatalogTrack,
} from "./detect";
export { resolveCmsfTrackContentProtections } from "./contentProtection";
export { decodeInlineInitData, encodeInlineInitData } from "./base64";
export { resolveCmsfInlineInitData } from "./initData";
export { resolveCmsfTrackHeader, type CmsfTrackHeader } from "./trackHeader";
