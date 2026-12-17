/**
 * CMSF catalog の Content Protection の検証と track 参照の解決
 *
 * draft-ietf-moq-cmsf-02 §5.2 は root の contentProtections に DRM system ごとの entry を
 * 置き、track の contentProtectionRefIDs から参照する。§5.2.1 は各 entry の必須フィールドと
 * 型を、§5.2.2 は track からの参照規則を、§5.4 は ClearKey の systemID を定める。未知
 * フィールドは MSF (§5) と同じく拒否せず保持する。
 */

import type { CmsfCatalog, CmsfCatalogTrack, CmsfContentProtection } from "./types";

/**
 * UUID 文字列の形式 (8-4-4-4-12、大文字小文字を問わない)
 *
 * §5.2.1.2 の defaultKID と §5.2.1.4.1 の systemID に適用する。UUID のバージョンや
 * variant ビットまでは要求しない。
 */
const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * §5.2.1.3 Table 10 が定義する scheme 値
 */
const CONTENT_PROTECTION_SCHEMES: ReadonlySet<string> = new Set<string>(["cenc", "cbcs"]);

/**
 * DRM System が持つ任意の URL フィールドと、それぞれの節番号
 *
 * §5.2.1.4.2 laURL / §5.2.1.4.3 certURL / §5.2.1.4.4 authzURL は同じ url / type の
 * オブジェクト形を持つ。
 */
const DRM_SYSTEM_URL_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ["laURL", "§5.2.1.4.2"],
  ["certURL", "§5.2.1.4.3"],
  ["authzURL", "§5.2.1.4.4"],
];

/**
 * DRM System が持つ任意の文字列フィールドと、それぞれの節番号
 *
 * §5.2.1.4.5 pssh / §5.2.1.4.6 robustness。
 */
const DRM_SYSTEM_STRING_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ["pssh", "§5.2.1.4.5"],
  ["robustness", "§5.2.1.4.6"],
];

/**
 * エラーメッセージ用に unknown 値の種類を短く表現する
 */
function describeValue(value: unknown): string {
  if (typeof value === "string") {
    return `'${value}'`;
  }
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

/**
 * JSON object として扱える値か判定する
 *
 * JSON の配列は `typeof` が "object" になるが、フィールドのオブジェクト値にはならないため
 * 明示的に除外する。
 */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * UUID 文字列 (8-4-4-4-12) であることを検証し、文字列として返す
 *
 * §5.2.1.2 の defaultKID と §5.2.1.4.1 の systemID は UUID 文字列でなければならない。
 * 大文字小文字は受理し、入力の表記は変更しない。
 *
 * @throws Error UUID 文字列でないとき
 */
function assertUuidString(value: unknown, prefix: string, field: string, section: string): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new Error(
      `invalid CMSF ${prefix}: ${field} must be a UUID string (8-4-4-4-12) per ${section}, got ${describeValue(value)}`,
    );
  }
  return value;
}

/**
 * DRM System の URL オブジェクトを検証する (§5.2.1.4.2 - §5.2.1.4.4)
 *
 * url は必須の文字列で、type は任意の文字列である。未知フィールドは拒否せず保持する。
 *
 * @throws Error URL オブジェクトが object でない、url が文字列でない、type が存在して
 *   文字列でないとき
 */
function validateDrmSystemUrl(
  drmSystem: Record<string, unknown>,
  prefix: string,
  field: string,
  section: string,
): void {
  if (!(field in drmSystem)) {
    return;
  }
  const urlObject = drmSystem[field];
  if (!isJsonObject(urlObject)) {
    throw new Error(
      `invalid CMSF ${prefix}: drmSystem.${field} must be an object per ${section}, got ${describeValue(urlObject)}`,
    );
  }
  const url = urlObject["url"];
  if (typeof url !== "string") {
    throw new Error(
      `invalid CMSF ${prefix}: drmSystem.${field}.url must be a string per ${section}, got ${describeValue(url)}`,
    );
  }
  if ("type" in urlObject) {
    const type = urlObject["type"];
    if (typeof type !== "string") {
      throw new Error(
        `invalid CMSF ${prefix}: drmSystem.${field}.type must be a string per ${section}, got ${describeValue(type)}`,
      );
    }
  }
}

/**
 * Content Protection entry を検証する (draft-ietf-moq-cmsf-02 §5.2.1)
 *
 * refID / defaultKID / scheme / drmSystem の必須フィールドと型を検証する。検証後は入力の
 * object をそのまま返すため、未知フィールドも保持される。
 *
 * @throws Error §5.2.1 の必須フィールドまたは型を満たさないとき
 */
function validateContentProtectionEntry(value: unknown, index: number): CmsfContentProtection {
  const prefix = `contentProtection at index ${index}`;
  if (!isJsonObject(value)) {
    throw new Error(
      `invalid CMSF ${prefix}: expected object per §5.2.1, got ${describeValue(value)}`,
    );
  }

  // §5.2.1.1 refID: 空でない文字列で、contentProtections 内で一意
  const refID = value["refID"];
  if (typeof refID !== "string") {
    throw new Error(
      `invalid CMSF ${prefix}: refID must be a non-empty string per §5.2.1.1, got ${describeValue(refID)}`,
    );
  }
  if (refID.length === 0) {
    throw new Error(`invalid CMSF ${prefix}: refID must not be empty per §5.2.1.1`);
  }

  // §5.2.1.2 defaultKID: 1 件以上の UUID 文字列で、重複しない
  const defaultKID = value["defaultKID"];
  if (!Array.isArray(defaultKID)) {
    throw new Error(
      `invalid CMSF ${prefix}: defaultKID must be an array of UUID strings per §5.2.1.2, got ${describeValue(defaultKID)}`,
    );
  }
  if (defaultKID.length === 0) {
    throw new Error(
      `invalid CMSF ${prefix}: defaultKID must contain at least one UUID per §5.2.1.2`,
    );
  }
  const seenDefaultKIDs = new Set<string>();
  for (let kidIndex = 0; kidIndex < defaultKID.length; kidIndex++) {
    const kid = assertUuidString(
      defaultKID[kidIndex],
      prefix,
      `defaultKID[${kidIndex}]`,
      "§5.2.1.2",
    );
    // UUID は大文字小文字を区別しないため、小文字に正規化して重複を判定する
    const normalizedKid = kid.toLowerCase();
    if (seenDefaultKIDs.has(normalizedKid)) {
      throw new Error(`invalid CMSF ${prefix}: duplicate defaultKID '${kid}' per §5.2.1.2`);
    }
    seenDefaultKIDs.add(normalizedKid);
  }

  // §5.2.1.3 scheme: cenc / cbcs のみ
  const scheme = value["scheme"];
  if (typeof scheme !== "string" || !CONTENT_PROTECTION_SCHEMES.has(scheme)) {
    throw new Error(
      `invalid CMSF ${prefix}: scheme must be 'cenc' or 'cbcs' per §5.2.1.3, got ${describeValue(scheme)}`,
    );
  }

  // §5.2.1.4 drmSystem: systemID が必須で、URL オブジェクトと文字列フィールドは任意
  const drmSystem = value["drmSystem"];
  if (!isJsonObject(drmSystem)) {
    throw new Error(
      `invalid CMSF ${prefix}: drmSystem must be an object per §5.2.1.4, got ${describeValue(drmSystem)}`,
    );
  }
  assertUuidString(drmSystem["systemID"], prefix, "drmSystem.systemID", "§5.2.1.4.1");
  for (const [field, section] of DRM_SYSTEM_URL_FIELDS) {
    validateDrmSystemUrl(drmSystem, prefix, field, section);
  }
  for (const [field, section] of DRM_SYSTEM_STRING_FIELDS) {
    if (!(field in drmSystem)) {
      continue;
    }
    const fieldValue = drmSystem[field];
    if (typeof fieldValue !== "string") {
      throw new Error(
        `invalid CMSF ${prefix}: drmSystem.${field} must be a string per ${section}, got ${describeValue(fieldValue)}`,
      );
    }
  }

  return value as unknown as CmsfContentProtection;
}

/**
 * root の contentProtections を検証し、refID から entry を引く Map を返す
 *
 * draft-ietf-moq-cmsf-02 §5.2.1。contentProtections が無い catalog では undefined を
 * 返し、track に contentProtectionRefIDs がある場合の拒否は
 * validateCmsfTrackContentProtectionRefIDs に委ねる。
 *
 * @param root - catalog の root object
 * @returns refID ごとの Content Protection entry。contentProtections が無い場合は undefined
 * @throws Error contentProtections が配列でない、entry が §5.2.1 を満たさない、refID が
 *   配列内で重複するとき
 */
export function validateCmsfContentProtections(
  root: Record<string, unknown>,
): ReadonlyMap<string, CmsfContentProtection> | undefined {
  if (!("contentProtections" in root)) {
    return undefined;
  }
  const raw = root["contentProtections"];
  if (!Array.isArray(raw)) {
    throw new Error(
      `invalid CMSF catalog: contentProtections must be an array per §5.2.1, got ${describeValue(raw)}`,
    );
  }
  const entries = new Map<string, CmsfContentProtection>();
  for (let index = 0; index < raw.length; index++) {
    const entry = validateContentProtectionEntry(raw[index], index);
    // §5.2.1.1: refID は contentProtections 内で一意でなければならない
    if (entries.has(entry.refID)) {
      throw new Error(
        `invalid CMSF catalog: duplicate contentProtection refID '${entry.refID}' per §5.2.1.1`,
      );
    }
    entries.set(entry.refID, entry);
  }
  return entries;
}

/**
 * track の contentProtectionRefIDs を検証し、参照する refID を宣言順で返す
 *
 * draft-ietf-moq-cmsf-02 §5.2.2。contentProtectionRefIDs は文字列配列で、各要素は root の
 * contentProtections が持つ refID を指し、同じ refID を重複して含んではならない。
 * contentProtections が無い catalog でこのフィールドを持つ track は、参照先を解決できない
 * ため拒否する。
 *
 * @param track - track の object
 * @param context - エラーメッセージに含める track の説明 (例: `track 'video'`)
 * @param contentProtections - validateCmsfContentProtections が返した entry の Map
 * @returns contentProtectionRefIDs の配列。フィールドが無い場合は空配列
 * @throws Error contentProtectionRefIDs が文字列配列でない、root の contentProtections が
 *   無い、存在しない refID を指す、重複した refID を含むとき
 */
export function validateCmsfTrackContentProtectionRefIDs(
  track: Record<string, unknown>,
  context: string,
  contentProtections: ReadonlyMap<string, CmsfContentProtection> | undefined,
): readonly string[] {
  if (!("contentProtectionRefIDs" in track)) {
    return [];
  }
  const raw = track["contentProtectionRefIDs"];
  if (!Array.isArray(raw)) {
    throw new Error(
      `invalid CMSF ${context}: contentProtectionRefIDs must be an array of strings per §5.2.2, got ${describeValue(raw)}`,
    );
  }
  if (contentProtections === undefined) {
    throw new Error(
      `invalid CMSF ${context}: contentProtectionRefIDs requires root contentProtections per §5.2.2`,
    );
  }
  const seenRefIDs = new Set<string>();
  const refIDs: string[] = [];
  for (let index = 0; index < raw.length; index++) {
    const refID = raw[index];
    if (typeof refID !== "string") {
      throw new Error(
        `invalid CMSF ${context}: contentProtectionRefIDs[${index}] must be a string per §5.2.2, got ${describeValue(refID)}`,
      );
    }
    if (seenRefIDs.has(refID)) {
      throw new Error(
        `invalid CMSF ${context}: contentProtectionRefIDs must not contain duplicate refID '${refID}' per §5.2.2`,
      );
    }
    if (!contentProtections.has(refID)) {
      throw new Error(
        `invalid CMSF ${context}: contentProtectionRefIDs[${index}] '${refID}' not present in contentProtections per §5.2.2`,
      );
    }
    seenRefIDs.add(refID);
    refIDs.push(refID);
  }
  return refIDs;
}

/**
 * track が参照する Content Protection entry を参照順に解決する
 *
 * draft-ietf-moq-cmsf-02 §5.2.1 / §5.2.2。track の contentProtectionRefIDs の並び順で
 * root の contentProtections から entry を返す。contentProtectionRefIDs が無い track は
 * 空配列を返す。decode を経ていない catalog でも検証してから解決するため、参照切れなどの
 * 不正な catalog は Error になる。
 *
 * @param catalog - contentProtections を持つ CMSF catalog
 * @param track - contentProtectionRefIDs を持つ track
 * @returns 参照順の Content Protection entry。保護されていない track では空配列
 * @throws Error contentProtections または track の contentProtectionRefIDs が
 *   §5.2.1 / §5.2.2 を満たさないとき
 */
export function resolveCmsfTrackContentProtections(
  catalog: CmsfCatalog,
  track: CmsfCatalogTrack,
): CmsfContentProtection[] {
  const contentProtections = validateCmsfContentProtections(catalog);
  const trackRecord: unknown = track;
  if (!isJsonObject(trackRecord)) {
    throw new Error(`invalid CMSF track: expected object, got ${describeValue(trackRecord)}`);
  }
  const name = trackRecord["name"];
  const context = typeof name === "string" ? `track '${name}'` : "track";
  const refIDs = validateCmsfTrackContentProtectionRefIDs(trackRecord, context, contentProtections);
  const resolved: CmsfContentProtection[] = [];
  for (const refID of refIDs) {
    const entry = contentProtections?.get(refID);
    if (entry === undefined) {
      throw new Error(
        `invalid CMSF ${context}: contentProtectionRefIDs '${refID}' not present in contentProtections per §5.2.2`,
      );
    }
    resolved.push(entry);
  }
  return resolved;
}
