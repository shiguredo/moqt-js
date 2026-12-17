/**
 * CMSF catalog の判定と、full CMSF catalog だけを取り出す入口
 *
 * CMSF は MSF の catalog JSON に `cmaf` / `locmaf` packaging と content protection を
 * 加える。購読側は、MSF として読める full catalog と CMSF として読むべき full catalog を
 * 受け取った payload から判別する必要がある。ここでは JSON の root を見て CMSF の目印が
 * ある場合だけ decodeCmsfCatalog を呼ぶ。目印がない MSF catalog や不正な JSON は
 * undefined を返し、既存の MSF decoder にエラー判定を任せる。
 */

import type { Catalog, CatalogTrack } from "../msf";
import { decodeCmsfCatalog } from "./catalog";
import type { CmsfCatalog, CmsfCatalogTrack } from "./types";
import { CMSF_SAP_EVENT_TYPE } from "./version";

/**
 * JSON の object か判定する
 */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * packaging が CMSF 拡張値かを判定する
 */
function isCmsfPackaging(value: unknown): boolean {
  return value === "locmaf" || value === "cmaf";
}

/**
 * track の object が CMSF の拡張を持つか判定する
 *
 * packaging の `cmaf` / `locmaf` に加え、CMSF だけが定義する track フィールド
 * (`contentProtectionRefIDs` / `emsg` / `maxGrpSapStartingType` /
 * `maxObjSapStartingType`) と SAP Type timeline の eventType を目印にする。
 */
function isCmsfTrackObject(value: unknown): boolean {
  if (!isJsonObject(value)) {
    return false;
  }
  if (isCmsfPackaging(value["packaging"])) {
    return true;
  }
  if (
    "contentProtectionRefIDs" in value ||
    "emsg" in value ||
    "maxGrpSapStartingType" in value ||
    "maxObjSapStartingType" in value
  ) {
    return true;
  }
  return value["packaging"] === "eventtimeline" && value["eventType"] === CMSF_SAP_EVENT_TYPE;
}

/**
 * 配列の要素に CMSF の拡張を持つ track が含まれるか判定する
 */
function containsCmsfTrack(value: unknown): boolean {
  if (!Array.isArray(value)) {
    return false;
  }
  const entries: readonly unknown[] = value;
  for (const entry of entries) {
    if (isCmsfTrackObject(entry)) {
      return true;
    }
  }
  return false;
}

/**
 * JSON の object として読める payload を取り出す
 *
 * BOM 付きや UTF-8 / JSON として不正な payload は undefined を返す。呼び出し側は
 * 既存の MSF decoder のエラー報告に任せる。
 */
function parseCmsfJsonObject(data: Uint8Array): Record<string, unknown> | undefined {
  // §11.2.1: BOM 付きの catalog を CMSF として扱わない
  if (data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) {
    return undefined;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  return isJsonObject(parsed) ? parsed : undefined;
}

/**
 * payload が CMSF の full catalog として読むべきものか判定する
 *
 * JSON として読めない場合や delta update は false を返す。MSF decoder がそれぞれの
 * エラーを報告する。CMSF の目印 (contentProtections、locmaf/cmaf packaging、CMSF の
 * track フィールド) がある full catalog だけを true にする。
 */
function looksLikeCmsfFullCatalog(data: Uint8Array): boolean {
  const parsed = parseCmsfJsonObject(data);
  if (parsed === undefined) {
    return false;
  }
  // delta update は MSF の delta 経路へ任せる (CMSF delta は未対応)
  if ("deltaUpdate" in parsed) {
    return false;
  }
  if ("contentProtections" in parsed) {
    return true;
  }
  return containsCmsfTrack(parsed["tracks"]) || containsCmsfTrack(parsed["publishTracks"]);
}

/**
 * payload が CMSF の delta update として読むべきものか判定する
 *
 * `decodeCmsfCatalogIfPresent` は delta update に undefined を返す。CMSF の delta を
 * MSF の delta decoder へ渡すと packaging などの検証で失敗し得るため、購読側が未対応の
 * delta として扱えるよう CMSF の目印を先に判定する。MSF の delta update は false を返す。
 */
export function isCmsfCatalogDeltaPayload(data: Uint8Array): boolean {
  const parsed = parseCmsfJsonObject(data);
  if (parsed === undefined) {
    return false;
  }
  const deltaUpdate = parsed["deltaUpdate"];
  if (!Array.isArray(deltaUpdate)) {
    return false;
  }
  if ("contentProtections" in parsed) {
    return true;
  }
  const operations: readonly unknown[] = deltaUpdate;
  for (const operation of operations) {
    if (!isJsonObject(operation)) {
      continue;
    }
    if ("contentProtections" in operation) {
      return true;
    }
    const tracks = operation["tracks"];
    if (!Array.isArray(tracks)) {
      continue;
    }
    const entries: readonly unknown[] = tracks;
    for (const track of entries) {
      if (isCmsfTrackObject(track)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * CMSF の full catalog ならデコードし、そうでなければ undefined を返す
 *
 * CMSF の目印がある payload は decodeCmsfCatalog の検証をすべて通す。目印がない payload
 * (通常の MSF catalog) は undefined を返す。目印があるのに不正な CMSF catalog の場合は
 * decodeCmsfCatalog が投げる Error をそのまま呼び出し側へ渡す。
 *
 * @param data - catalog Object の展開済み payload
 * @returns CMSF の full catalog。MSF catalog または delta update なら undefined
 */
export function decodeCmsfCatalogIfPresent(data: Uint8Array): CmsfCatalog | undefined {
  if (!looksLikeCmsfFullCatalog(data)) {
    return undefined;
  }
  return decodeCmsfCatalog(data);
}

/**
 * track が CMSF 拡張の packaging (`locmaf` / `cmaf`) を持つか判定する
 *
 * MSF の CatalogTrack と CMSF の CmsfCatalogTrack のどちらも受け取れる。購読側が
 * 実行時に CMSF の track を扱うための型の絞り込みに使う。
 */
export function isCmsfCatalogTrack(
  track: CatalogTrack | CmsfCatalogTrack,
): track is CmsfCatalogTrack {
  return isCmsfPackaging(track.packaging);
}

/**
 * catalog が CMSF の拡張を含むか判定する
 *
 * contentProtections、または CMSF が定義する拡張 (cmaf / locmaf packaging と CMSF の
 * track フィールド) を持つ場合に true を返す。CMSF の型で読めるが拡張機能を持たない
 * catalog は MSF として扱っても同じ情報を持つため、あえて CMSF と判定しない。
 */
export function isCmsfCatalog(catalog: Catalog | CmsfCatalog): catalog is CmsfCatalog {
  if ("contentProtections" in catalog) {
    return true;
  }
  for (const track of catalog.tracks) {
    if (isCmsfTrackObject(track)) {
      return true;
    }
  }
  if (catalog.publishTracks !== undefined) {
    for (const track of catalog.publishTracks) {
      if (isCmsfTrackObject(track)) {
        return true;
      }
    }
  }
  return false;
}
