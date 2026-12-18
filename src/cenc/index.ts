/**
 * CENC (cenc scheme) の AES-128-CTR 暗号化と復号
 *
 * ISO/IEC 23001-7 の `cenc` 保護方式だけを扱う。`cbcs` (AES-CBC のパターン暗号と
 * constant IV) は対象外である。
 */

export { type CencSubsample, decryptCencSample, expandCencIv, importCencKey } from "./decrypt";
export { encryptCencSample, importCencEncryptionKey } from "./encrypt";
export {
  clearKeyIdToHex,
  normalizeClearKeyId,
  normalizeClearKeyMap,
  type ClearKeyMap,
} from "./clearKey";
