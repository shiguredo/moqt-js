/**
 * CMSF catalog の inline 初期化データ解決
 *
 * draft-einarsson-moq-locmaf-02 §6: LOCMAF の購読側は track の initRef から
 * initDataList のエントリを引き、inline なら Base64 をデコードした CMAF Header を
 * 得る。property 型の初期化データは、その Object の受信経路と組み合わせる必要が
 * あるため、この関数では扱わない。
 */

import type { CmsfCatalog } from "./types";
import { decodeInlineInitData } from "./base64";

/**
 * track の initRef が指す inline 初期化データを返す
 *
 * @param catalog - 解決先の initDataList を持つ CMSF catalog
 * @param initRef - track の initRef
 * @returns Base64 をデコードした初期化データ (CMAF Header)
 * @throws Error initRef が空、参照先が無い、inline 以外、Base64 が不正な場合
 */
export function resolveCmsfInlineInitData(catalog: CmsfCatalog, initRef: string): Uint8Array {
  if (typeof initRef !== "string" || initRef.length === 0) {
    throw new Error("invalid CMSF catalog: initRef must be a non-empty string");
  }
  const entries = catalog.initDataList ?? [];
  const entry = entries.find((candidate) => candidate.id === initRef);
  if (entry === undefined) {
    throw new Error(`invalid CMSF catalog: initRef '${initRef}' not present in initDataList`);
  }
  if (entry.type !== "inline") {
    throw new Error(
      `unsupported init data type '${entry.type}' for initRef '${initRef}': only inline init data is supported`,
    );
  }
  return decodeInlineInitData(entry.data);
}
