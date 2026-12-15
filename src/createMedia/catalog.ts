/**
 * MediaPublisher が送る catalog の判定と encode
 *
 * LOC の配信は MSF catalog、LOCMAF の配信は CMSF catalog を送る。どちらの catalog も
 * `getCatalog()` と `onCatalog` で同じ instance を公開するため、送信・再送の payload は
 * このモジュールで catalog の packaging に合わせて encode する。
 */

import { encodeCmsfCatalog, type CmsfCatalog } from "../cmsf";
import type { MediaPublisherCatalog } from "../codec/types";
import { encodeCatalog } from "../msf";

/**
 * catalog が CMSF catalog か
 *
 * LOCMAF / CMAF の track を含む場合は CMSF として encode する必要がある。LOC の
 * catalog は MSF の encode を使う。
 */
export function isCmsfCatalog(catalog: MediaPublisherCatalog): catalog is CmsfCatalog {
  return catalog.tracks.some((track) => track.packaging === "locmaf" || track.packaging === "cmaf");
}

/**
 * MediaPublisher の catalog を packaging に合わせて encode する
 *
 * LOC の catalog の payload は従来どおり MSF の `encodeCatalog` が作る。LOCMAF の
 * catalog の payload は CMSF の `encodeCmsfCatalog` が作る。
 */
export function encodeMediaPublisherCatalog(catalog: MediaPublisherCatalog): Uint8Array {
  return isCmsfCatalog(catalog) ? encodeCmsfCatalog(catalog) : encodeCatalog(catalog);
}
