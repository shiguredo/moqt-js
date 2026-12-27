/**
 * CMSF catalog の canonical エンコードとフル catalog のデコード
 *
 * draft-ietf-moq-cmsf-02 / draft-ietf-moq-msf-02 §5。MSF の catalog JSON に
 * CMSF の packaging 値 (`cmaf` / `locmaf`) と content protection (§5.2) を加える。
 * MSF の packaging 値集合は変更せず、CMSF 側で別の集合を使う。encode / decode は同じ
 * 検証関数を共有し、CMSF の MUST を二重管理しない。
 */

import { LOCMAF_VERSION } from "../locmaf/constants";
import { KNOWN_CATALOG_ROOT_FIELDS, validateCatalog } from "../msf/catalogValidation";
import { validateMediaTimelineTemplate } from "../msf/catalogTrackValidation";
import { assertFiniteNumber } from "../msf/json";
import { parsePackagingMetadata, resolveLocStreamMapping } from "../msf/version";
import { assertVariableReferenceSyntax } from "../msf/variables";
import type { InitDataEntry } from "../msf/types";
import { CMSF_PACKAGING_VALUES, CMSF_SAP_EVENT_TYPE } from "./version";
import {
  validateCmsfContentProtections,
  validateCmsfTrackContentProtectionRefIDs,
} from "./contentProtection";
import type { CmsfCatalog, CmsfCatalogTrack, CmsfContentProtection } from "./types";

/**
 * オブジェクトに own property を設定する
 *
 * `obj[key] = value` は `key` が `__proto__` のときにプロトタイプを差し替えるため、
 * catalog の未知フィールドを保持するときは defineProperty を使う。
 */
function setOwnField(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/**
 * track の template を JSON に載せる形にする
 *
 * MSF の encodeCatalog と同じく、Location の bigint を number に変換する。
 * template を持たない track は shallow copy だけを行う。
 */
function serializeTrackForJson(track: CmsfCatalogTrack): Record<string, unknown> {
  if (track.template === undefined) {
    return track;
  }
  const [startMt, deltaMt, startLoc, deltaLoc, startWc, deltaWc] = validateMediaTimelineTemplate(
    track.template,
    track.name,
  );
  const serializedTemplate = [
    startMt,
    deltaMt,
    [Number(startLoc[0]), Number(startLoc[1])],
    [Number(deltaLoc[0]), Number(deltaLoc[1])],
    startWc,
    deltaWc,
  ];
  return {
    ...(track as unknown as Record<string, unknown>),
    template: serializedTemplate,
  };
}

/**
 * track 配列を JSON に載せる形にする
 */
function serializeTracksForJson(value: unknown): unknown {
  if (!Array.isArray(value)) {
    return value;
  }
  return value.map((track) => {
    if (typeof track !== "object" || track === null) {
      return track;
    }
    return serializeTrackForJson(track as CmsfCatalogTrack);
  });
}

/**
 * CMSF catalog の wire オブジェクトを組み立てる
 *
 * MSF の encodeCatalog と同じフィールド順 (`version → generatedAt → isComplete →
 * tracks → publishTracks → initDataList`) にする。contentProtections は仕様の例
 * (draft-ietf-moq-cmsf-02 §6.4 / §6.5) に合わせて tracks より前に置き、initDataList は
 * tracks より後に置く (draft-ietf-moq-msf-02 §5.1.7)。
 */
function buildCmsfCatalogObject(catalog: CmsfCatalog): Record<string, unknown> {
  const catalogRecord = catalog as unknown as Record<string, unknown>;
  const obj: Record<string, unknown> = {};
  obj["version"] = catalog.version;
  if (catalog.generatedAt !== undefined) {
    obj["generatedAt"] = catalog.generatedAt;
  }
  const isComplete = catalog.isComplete;
  if (Object.keys(catalog).includes("isComplete") && isComplete !== undefined) {
    obj["isComplete"] = isComplete;
  }
  if (catalog.contentProtections !== undefined) {
    obj["contentProtections"] = catalog.contentProtections;
  }
  obj["tracks"] = serializeTracksForJson(catalog.tracks);
  if (catalog.publishTracks !== undefined) {
    obj["publishTracks"] = serializeTracksForJson(catalog.publishTracks);
  }
  if (catalog.initDataList !== undefined) {
    obj["initDataList"] = catalog.initDataList;
  }
  for (const key of Object.keys(catalog)) {
    if (key !== "contentProtections" && !KNOWN_CATALOG_ROOT_FIELDS.has(key)) {
      setOwnField(obj, key, catalogRecord[key]);
    }
  }
  return obj;
}

/**
 * track の `initRef` が文字列であることを確認する
 */
function assertInitRef(track: Record<string, unknown>, context: string, section: string): void {
  if (typeof track["initRef"] !== "string" || track["initRef"].length === 0) {
    throw new Error(
      `invalid CMSF ${context}: a ${String(track["packaging"])} track requires initRef per ${section}`,
    );
  }
}

/**
 * cmaf の (packaging, role) ごとに必須のフィールド (draft-ietf-moq-cmsf-02 §3.7.2 Table 3)
 *
 * `initRef` は全 role で必須のため assertInitRef が確認し、この表では role ごとに追加される
 * フィールドだけを持つ。
 */
const CMAF_REQUIRED_FIELDS_PER_ROLE: ReadonlyMap<string, readonly string[]> = new Map([
  ["audio", ["codec", "bitrate", "samplerate", "channelConfig"]],
  ["video", ["codec", "bitrate", "framerate"]],
  ["audiodescription", ["codec", "samplerate", "channelConfig", "lang"]],
  ["signlanguage", ["codec", "framerate"]],
]);

/**
 * cmaf track の role 別必須フィールドを検証する (draft-ietf-moq-cmsf-02 §3.7.2)
 *
 * MSF 検証へは packaging を loc に置き換えて渡すため、cmaf 固有の必須フィールドは
 * CMSF の節番号で先に検証する。role は custom も許されるため、表に無い role は
 * initRef 以外の追加必須フィールドを持たない。
 */
function validateCmafRequiredFields(track: Record<string, unknown>, context: string): void {
  const role = track["role"];
  if (typeof role !== "string") {
    return;
  }
  const required = CMAF_REQUIRED_FIELDS_PER_ROLE.get(role);
  if (required === undefined) {
    return;
  }
  for (const field of required) {
    if (!(field in track) || track[field] === undefined) {
      throw new Error(
        `invalid CMSF ${context}: cmaf + role '${role}' track must include ${field} per §3.7.2`,
      );
    }
  }
}

/**
 * CMSF の packaging 値ごとの MUST を検証し、MSF 検証用の track を作る
 *
 * `locmaf` は packagingMetadata の version が 0.4 であること、`cmaf` と `locmaf` は
 * initRef を持つことを要求する (draft-einarsson-moq-locmaf-02 §5、
 * draft-ietf-moq-cmsf-02 §3.1)。`cmaf` の packagingMetadata にある streamMapping の値は
 * `group` か `object` でなければならない (§3.5 / §3.7.3)。`cmaf` の role 別必須フィールドは
 * validateCmafRequiredFields が §3.7.2 に従って検証する。
 *
 * MSF の track 検証を再利用するため、CMSF の track は packaging を `loc` に置き換えた複製を
 * 検証へ渡す。検証した track の元の packaging も返し、呼び出し側が `locmaf` の role 条件を
 * MSF 検証へ伝えられるようにする。`locmaf` は `loc` 専用の (packaging, role) 必須表を
 * 適用しない (draft-ietf-moq-msf-02 §5.2.4.1)。代わりに MSF §5.2.19 の codec 要求を
 * video / audio / audiodescription / signlanguage の 4 種で確認し、video / audio の bitrate
 * (§5.2.23) と audio codec の samplerate / channelConfig (§5.2.29 / §5.2.30) は共通検証で
 * 確認する。仕様の節番号と要件は将来の版で変わり得る。
 *
 * @param value - CMSF track の値
 * @param context - エラーに表示する track の文脈
 * @returns MSF 検証へ渡す track と元の packaging
 */
function sanitizeCmsfTrack(
  value: unknown,
  context: string,
): { sanitized: unknown; packaging: string | undefined } {
  if (typeof value !== "object" || value === null) {
    return { sanitized: value, packaging: undefined };
  }
  const track = value as Record<string, unknown>;
  const packaging = track["packaging"];
  if (typeof packaging !== "string") {
    return { sanitized: value, packaging: undefined };
  }
  if (packaging === "locmaf") {
    assertInitRef(track, context, "draft-einarsson-moq-locmaf-02 §5");
    const metadata = track["packagingMetadata"];
    if (typeof metadata !== "string") {
      throw new Error(
        `invalid CMSF ${context}: a locmaf track requires packagingMetadata with a version key`,
      );
    }
    const version = parsePackagingMetadata(metadata).get("version");
    if (version !== LOCMAF_VERSION) {
      throw new Error(
        `invalid CMSF ${context}: unsupported locmaf packaging version '${String(
          version,
        )}', expected '${LOCMAF_VERSION}'`,
      );
    }
    // LOCMAF は streamMapping キーを定義しないため、MSF の loc 検証へ渡す複製から
    // packagingMetadata を取り除き、未知キーとして無視させる (draft-einarsson-moq-locmaf-02 §5)。
    // 形式の検証は上の parsePackagingMetadata で済んでいる
    const sanitizedLocmaf: Record<string, unknown> = { ...track, packaging: "loc" };
    delete sanitizedLocmaf["packagingMetadata"];
    return { sanitized: sanitizedLocmaf, packaging };
  } else if (packaging === "cmaf") {
    assertInitRef(track, context, "§3.1");
    validateCmafRequiredFields(track, context);
    if (typeof track["packagingMetadata"] === "string") {
      // §3.5 / §3.7.3: cmaf の streamMapping は group か object だけを受理する。
      // MSF 検証へは packaging を loc に置き換えて渡すため、CMSF の節番号で先に検証する
      resolveLocStreamMapping({
        packaging,
        packagingMetadata: track["packagingMetadata"],
      });
    }
  }
  if (!CMSF_PACKAGING_VALUES.has(packaging)) {
    // MSF 検証に未知の packaging を渡しても良いが、CMSF 側で明確に拒否する。
    throw new Error(
      `invalid CMSF ${context}: packaging '${packaging}' is not defined in MSF or CMSF`,
    );
  }
  if (packaging === "cmaf") {
    return { sanitized: { ...track, packaging: "loc" }, packaging };
  }
  return { sanitized: value, packaging };
}

/**
 * CMSF catalog の root が JSON object であることを確認する
 *
 * JSON の配列は `typeof` が "object" になるが、catalog の root にはならないため
 * 明示的に拒否する。MSF の `decodeCatalogMessage` は `typeof` だけで判定するが、
 * 配列は後続の version 検証で必ず拒否されるため、受理される入力の境界は変わらない。
 */
function assertCmsfCatalogRoot(parsed: unknown): Record<string, unknown> {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `invalid CMSF catalog: expected object at root, got ${
        parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed
      }`,
    );
  }
  return parsed as Record<string, unknown>;
}

/**
 * JSON object として扱える値か判定する
 */
function isCmsfObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * エラーメッセージ用に unknown 値の種類を短く表現する
 */
function describeCmsfValue(value: unknown): string {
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
 * エラーメッセージに含める track の説明を作る
 */
function describeCmsfTrack(value: unknown, index: number, publish: boolean): string {
  const name = isCmsfObject(value) ? value["name"] : undefined;
  if (typeof name === "string") {
    return `${publish ? "publish track" : "track"} '${name}'`;
  }
  return `${publish ? "publishTracks" : "tracks"}[${index}]`;
}

/**
 * CMSF の数値フィールドを検証する
 *
 * JSON Type が Number のフィールドは型と有限数であることを確認する。非有限数は
 * JSON 化すると null になり、自分の出力を自分で decode できないため受理しない。
 */
function validateOptionalCmsfNumberField(
  track: Record<string, unknown>,
  field: string,
  context: string,
  section: string,
): void {
  if (!(field in track)) {
    return;
  }
  const value = track[field];
  if (typeof value !== "number") {
    throw new Error(
      `invalid CMSF ${context}: ${field} must be a number per ${section}, got ${describeCmsfValue(value)}`,
    );
  }
  assertFiniteNumber(value, field, `CMSF ${context}`, section);
}

/**
 * emsg フィールドを検証する (draft-ietf-moq-cmsf-02 §3.7.5.1)
 *
 * packaging が `cmaf` の track にだけ付与できる。値があるときは空でない配列で、
 * 各要素は schemeIdUri を必須、value を任意に持つ。schemeIdUri と value の組は
 * 重複してはならず、value の無い要素は同じ schemeIdUri の任意の値に一致するため
 * 同じ schemeIdUri の他の要素と組み合わせられない。
 */
function validateCmsfEmsg(track: Record<string, unknown>, context: string): void {
  if (!("emsg" in track)) {
    return;
  }
  if (track["packaging"] !== "cmaf") {
    throw new Error(
      `invalid CMSF ${context}: emsg must not be present unless packaging is 'cmaf' per §3.7.5.1, got packaging ${describeCmsfValue(track["packaging"])}`,
    );
  }
  const value = track["emsg"];
  if (!Array.isArray(value)) {
    throw new Error(
      `invalid CMSF ${context}: emsg must be an array per §3.7.5.1, got ${describeCmsfValue(value)}`,
    );
  }
  if (value.length === 0) {
    throw new Error(`invalid CMSF ${context}: emsg must contain at least one entry per §3.7.5.1`);
  }
  const wildcardSchemes = new Set<string>();
  const valuedSchemes = new Map<string, Set<string>>();
  for (let index = 0; index < value.length; index++) {
    const entry: unknown = value[index];
    if (!isCmsfObject(entry)) {
      throw new Error(
        `invalid CMSF ${context}: emsg[${index}] must be an object per §3.7.5.1, got ${describeCmsfValue(entry)}`,
      );
    }
    const schemeIdUri = entry["schemeIdUri"];
    if (typeof schemeIdUri !== "string") {
      throw new Error(
        `invalid CMSF ${context}: emsg[${index}].schemeIdUri must be a string per §3.7.5.1, got ${describeCmsfValue(schemeIdUri)}`,
      );
    }
    const hasValue = "value" in entry;
    let entryValue = "";
    if (hasValue) {
      const rawValue = entry["value"];
      if (typeof rawValue !== "string") {
        throw new Error(
          `invalid CMSF ${context}: emsg[${index}].value must be a string per §3.7.5.1, got ${describeCmsfValue(rawValue)}`,
        );
      }
      entryValue = rawValue;
    }
    if (!hasValue) {
      if (wildcardSchemes.has(schemeIdUri) || valuedSchemes.has(schemeIdUri)) {
        throw new Error(
          `invalid CMSF ${context}: emsg must not combine an entry without value with another entry for schemeIdUri '${schemeIdUri}' per §3.7.5.1`,
        );
      }
      wildcardSchemes.add(schemeIdUri);
      continue;
    }
    if (wildcardSchemes.has(schemeIdUri)) {
      throw new Error(
        `invalid CMSF ${context}: emsg must not combine an entry without value with another entry for schemeIdUri '${schemeIdUri}' per §3.7.5.1`,
      );
    }
    let values = valuedSchemes.get(schemeIdUri);
    if (values === undefined) {
      values = new Set<string>();
      valuedSchemes.set(schemeIdUri, values);
    }
    if (values.has(entryValue)) {
      throw new Error(
        `invalid CMSF ${context}: emsg entries must not duplicate schemeIdUri '${schemeIdUri}' and value '${entryValue}' per §3.7.5.1`,
      );
    }
    values.add(entryValue);
  }
}

/**
 * SAP Type timeline の catalog 要件を検証する (draft-ietf-moq-cmsf-02 §3.8.2)
 *
 * eventType が `org.ietf.moq.cmsf.sap` の track は eventtimeline として宣言し、
 * depends にメディア track 名をちょうど 1 つ持つ。depends の参照先が存在するかは
 * MSF の共通検証が確認する。
 */
function validateCmsfSapTimelineTrack(track: Record<string, unknown>, context: string): void {
  if (track["eventType"] !== CMSF_SAP_EVENT_TYPE || track["packaging"] !== "eventtimeline") {
    return;
  }
  const depends = track["depends"];
  if (!Array.isArray(depends) || depends.length !== 1 || typeof depends[0] !== "string") {
    const got = Array.isArray(depends)
      ? `array of length ${depends.length}`
      : describeCmsfValue(depends);
    throw new Error(
      `invalid CMSF ${context}: a SAP Type timeline track must have depends with exactly one track name per §3.8.2, got ${got}`,
    );
  }
}

/**
 * CMSF が追加する track フィールドを検証する
 *
 * maxGrpSapStartingType / maxObjSapStartingType (§3.7.4.1 / §3.7.4.2)、emsg (§3.7.5.1)、
 * SAP Type timeline の catalog 要件 (§3.8.2) を確認する。packaging ごとの規則は
 * sanitizeCmsfTrack と MSF 検証が担う。
 */
function validateCmsfTrackFields(value: unknown, context: string): void {
  if (!isCmsfObject(value)) {
    return;
  }
  // §5.1: cmaf track の Common Encryption は contentProtectionRefIDs だけで通知する。
  // encryptionScheme は object-level の暗号化だけを表し、CENC の scheme 名を載せない
  if (value["packaging"] === "cmaf") {
    const encryptionScheme = value["encryptionScheme"];
    if (encryptionScheme === "cenc" || encryptionScheme === "cbcs") {
      throw new Error(
        `invalid CMSF ${context}: a cmaf track must not use encryptionScheme to signal Common Encryption per §5.1, got '${encryptionScheme}'`,
      );
    }
  }
  validateOptionalCmsfNumberField(value, "maxGrpSapStartingType", context, "§3.7.4.1");
  validateOptionalCmsfNumberField(value, "maxObjSapStartingType", context, "§3.7.4.2");
  validateCmsfEmsg(value, context);
  validateCmsfSapTimelineTrack(value, context);
}

/**
 * 16 進表記の property type を数値にする
 *
 * MSF の initDataList 検証が `0x` 接頭辞付きまたは無しの 16 進表記であることを
 * 確認済みである。
 */
function parseCmsfPropertyType(data: string): number {
  const digits = data.startsWith("0x") ? data.slice(2) : data;
  return Number.parseInt(digits, 16);
}

/**
 * cmaf track が参照する initDataList の型を検証する (draft-ietf-moq-cmsf-02 §3.1)
 *
 * cmaf track は inline または track-property だけを使え、object-property は MUST NOT である。
 * track-property で運べるのは video の VIDEO_CONFIG (0x0D) と audio の AUDIO_CONFIG (0x0F)
 * だけで、それ以外の role は inline を使う。
 */
function validateCmafInitDataTypes(
  tracks: readonly unknown[],
  publishTracks: readonly unknown[] | undefined,
  initDataList: readonly InitDataEntry[] | undefined,
): void {
  const entries = initDataList ?? [];
  const entriesById = new Map<string, InitDataEntry>();
  for (const entry of entries) {
    entriesById.set(entry.id, entry);
  }
  const check = (value: unknown, index: number, publish: boolean): void => {
    if (!isCmsfObject(value) || value["packaging"] !== "cmaf") {
      return;
    }
    const initRef = value["initRef"];
    if (typeof initRef !== "string" || initRef.includes("%")) {
      return;
    }
    const entry = entriesById.get(initRef);
    if (entry === undefined || entry.type === "inline") {
      return;
    }
    const context = describeCmsfTrack(value, index, publish);
    if (entry.type === "object-property") {
      throw new Error(
        `invalid CMSF ${context}: a cmaf track must not use object-property init data per §3.1, got initRef '${initRef}'`,
      );
    }
    // MSF 検証が Table 3 の 3 値以外を拒否済みのため、残る track-property だけを扱う
    const propertyType = parseCmsfPropertyType(entry.data);
    const role = value["role"];
    if (role === "video") {
      if (propertyType !== 0x0d) {
        throw new Error(
          `invalid CMSF ${context}: a cmaf video track must reference VIDEO_CONFIG (0x0D) in track-property init data per §3.1, got '${entry.data}'`,
        );
      }
      return;
    }
    if (role === "audio") {
      if (propertyType !== 0x0f) {
        throw new Error(
          `invalid CMSF ${context}: a cmaf audio track must reference AUDIO_CONFIG (0x0F) in track-property init data per §3.1, got '${entry.data}'`,
        );
      }
      return;
    }
    const roleLabel = role === undefined ? "(absent)" : describeCmsfValue(role);
    throw new Error(
      `invalid CMSF ${context}: a cmaf track with role ${roleLabel} must use inline init data per §3.1, got track-property`,
    );
  };
  for (let index = 0; index < tracks.length; index++) {
    check(tracks[index], index, false);
  }
  if (publishTracks !== undefined) {
    for (let index = 0; index < publishTracks.length; index++) {
      check(publishTracks[index], index, true);
    }
  }
}

/**
 * 同じ altGroup の track が同じ streamMapping を使うことを検証する
 * (draft-ietf-moq-cmsf-02 §3.5)
 *
 * LOCMAF は streamMapping キーを定義しないため、元の packaging 値を使って解決する
 * (MSF 検証へ渡す複製では locmaf を loc に置き換えているため使えない)。
 */
function validateCmsfStreamMappingConsistency(
  tracks: readonly unknown[],
  publishTracks: readonly unknown[] | undefined,
): void {
  const seen = new Map<number, { readonly mapping: string; readonly context: string }>();
  const check = (value: unknown, index: number, publish: boolean): void => {
    if (!isCmsfObject(value)) {
      return;
    }
    const altGroup = value["altGroup"];
    if (typeof altGroup !== "number") {
      return;
    }
    const packaging = value["packaging"];
    if (typeof packaging !== "string") {
      return;
    }
    const packagingMetadata = value["packagingMetadata"];
    if (packagingMetadata !== undefined && typeof packagingMetadata !== "string") {
      return;
    }
    const mapping = resolveLocStreamMapping({
      packaging,
      ...(packagingMetadata === undefined ? {} : { packagingMetadata }),
    });
    const context = describeCmsfTrack(value, index, publish);
    const previous = seen.get(altGroup);
    if (previous === undefined) {
      seen.set(altGroup, { mapping, context });
      return;
    }
    if (previous.mapping !== mapping) {
      throw new Error(
        `invalid CMSF catalog: tracks in altGroup ${altGroup} must use the same streamMapping per §3.5, got '${previous.mapping}' for ${previous.context} and '${mapping}' for ${context}`,
      );
    }
  };
  for (let index = 0; index < tracks.length; index++) {
    check(tracks[index], index, false);
  }
  if (publishTracks !== undefined) {
    for (let index = 0; index < publishTracks.length; index++) {
      check(publishTracks[index], index, true);
    }
  }
}

/**
 * SAP Type timeline track の depends 参照先がメディア track であることを検証する
 * (draft-ietf-moq-cmsf-02 §3.8.2)
 *
 * depends の文字列が 1 つのメディア track の名前であることを MUST とする。参照先の存在と
 * 一意性は MSF の depends 検証と同じく MSF の共通検証が確認済みである。
 */
function validateCmsfSapTimelineTargets(
  tracks: readonly unknown[],
  publishTracks: readonly unknown[] | undefined,
): void {
  const all = [...tracks, ...(publishTracks ?? [])].filter((track) => isCmsfObject(track));
  const check = (value: unknown, index: number, publish: boolean): void => {
    if (!isCmsfObject(value)) {
      return;
    }
    if (value["eventType"] !== CMSF_SAP_EVENT_TYPE || value["packaging"] !== "eventtimeline") {
      return;
    }
    const depends = value["depends"];
    if (!Array.isArray(depends) || depends.length !== 1 || typeof depends[0] !== "string") {
      return;
    }
    const name = depends[0];
    if (name.includes("%")) {
      return;
    }
    const matches = all.filter((track) => track !== value && track["name"] === name);
    if (matches.length !== 1) {
      return;
    }
    const packaging = matches[0]?.["packaging"];
    if (packaging === "cmaf" || packaging === "loc" || packaging === "locmaf") {
      return;
    }
    throw new Error(
      `invalid CMSF ${describeCmsfTrack(value, index, publish)}: a SAP Type timeline track must depend on a media track per §3.8.2, got '${name}' with packaging ${describeCmsfValue(packaging)}`,
    );
  };
  for (let index = 0; index < tracks.length; index++) {
    check(tracks[index], index, false);
  }
  if (publishTracks !== undefined) {
    for (let index = 0; index < publishTracks.length; index++) {
      check(publishTracks[index], index, true);
    }
  }
}

/**
 * 切り替えセット内の track が同じ content protection scheme を使うことを検証する
 * (draft-ietf-moq-cmsf-02 §5.2.1.3)
 *
 * 1 つの track が参照する contentProtection は同じ scheme でなければならず、
 * altGroup を共有する保護された track どうしも同じ scheme でなければならない。
 * 保護情報を参照しない track は比較しない。
 */
function validateCmsfProtectionSchemes(
  tracks: readonly unknown[],
  publishTracks: readonly unknown[] | undefined,
  contentProtections: ReadonlyMap<string, CmsfContentProtection> | undefined,
): void {
  const altGroupSchemes = new Map<number, { readonly scheme: string; readonly context: string }>();
  const check = (value: unknown, index: number, publish: boolean): void => {
    if (!isCmsfObject(value)) {
      return;
    }
    const refIDs = value["contentProtectionRefIDs"];
    if (!Array.isArray(refIDs) || refIDs.length === 0) {
      return;
    }
    const context = describeCmsfTrack(value, index, publish);
    let trackScheme: string | undefined;
    for (const refID of refIDs) {
      if (typeof refID !== "string") {
        continue;
      }
      const entry = contentProtections?.get(refID);
      if (entry === undefined) {
        continue;
      }
      if (trackScheme === undefined) {
        trackScheme = entry.scheme;
      } else if (trackScheme !== entry.scheme) {
        throw new Error(
          `invalid CMSF ${context}: contentProtectionRefIDs must reference entries with the same scheme per §5.2.1.3, got '${trackScheme}' and '${entry.scheme}'`,
        );
      }
    }
    if (trackScheme === undefined) {
      return;
    }
    const altGroup = value["altGroup"];
    if (typeof altGroup !== "number") {
      return;
    }
    const previous = altGroupSchemes.get(altGroup);
    if (previous === undefined) {
      altGroupSchemes.set(altGroup, { scheme: trackScheme, context });
      return;
    }
    if (previous.scheme !== trackScheme) {
      throw new Error(
        `invalid CMSF catalog: tracks in altGroup ${altGroup} must use the same content protection scheme per §5.2.1.3, got '${previous.scheme}' for ${previous.context} and '${trackScheme}' for ${context}`,
      );
    }
  };
  for (let index = 0; index < tracks.length; index++) {
    check(tracks[index], index, false);
  }
  if (publishTracks !== undefined) {
    for (let index = 0; index < publishTracks.length; index++) {
      check(publishTracks[index], index, true);
    }
  }
}

/**
 * CMSF catalog の wire オブジェクトを検証し、CMSF の packaging を保った catalog を返す
 *
 * 検証は MSF の root / track / initDataList の共通検証に委譲する。MSF の検証へは
 * `cmaf` / `locmaf` を `loc` に置き換えた複製を渡すが、返すのは検証前の元の object である。
 * `locmaf` に `loc` 専用の (packaging, role) 必須表を適用しないため、tracks / publishTracks
 * の各 index の元の packaging も MSF 検証へ渡す (draft-einarsson-moq-locmaf-02 §5 /
 * draft-ietf-moq-msf-02 §5.2.4.1)。仕様の節番号と要件は将来の版で変わり得る。
 * これにより decode の結果は CMSF の packaging と未知の root field を保持し、
 * 入力 object を変更しない。MSF の検証に加えて、root の contentProtections と track の
 * contentProtectionRefIDs を draft-ietf-moq-cmsf-02 §5.2.1 / §5.2.2 で検証する。
 */
function validateCmsfCatalogObject(parsed: unknown): CmsfCatalog {
  const obj = assertCmsfCatalogRoot(parsed);
  const tracks = obj["tracks"];
  if (!Array.isArray(tracks)) {
    // ルートの型エラーは MSF の検証に同じ文言で任せる。validateCatalog は tracks が
    // 配列でない入力を必ず拒否するため到達しないが、検証を通っていない入力を
    // 返さないよう明示的に拒否する。
    validateCatalog(parsed);
    throw new Error("invalid CMSF catalog: tracks must be an array per §5.1.4");
  }
  // draft-ietf-moq-cmsf-02 §5.2.1: root の contentProtections を検証し、track の
  // contentProtectionRefIDs から参照できる refID の集合を得る。
  const contentProtections = validateCmsfContentProtections(obj);
  const sanitizedTracks: unknown[] = [];
  const originalTrackPackaging: Array<string | undefined> = [];
  for (let index = 0; index < tracks.length; index++) {
    const track = tracks[index];
    const name =
      typeof track === "object" &&
      track !== null &&
      typeof (track as Record<string, unknown>)["name"] === "string"
        ? String((track as Record<string, unknown>)["name"])
        : `tracks[${index}]`;
    const trackContext = `track '${name}'`;
    const { sanitized, packaging } = sanitizeCmsfTrack(track, trackContext);
    validateCmsfTrackFields(track, trackContext);
    // draft-ietf-moq-cmsf-02 §5.2.2: track の contentProtectionRefIDs を root の
    // contentProtections と照合する。track が object でない場合は MSF の検証が拒否する。
    if (typeof track === "object" && track !== null && !Array.isArray(track)) {
      validateCmsfTrackContentProtectionRefIDs(
        track as Record<string, unknown>,
        trackContext,
        contentProtections,
      );
    }
    sanitizedTracks.push(sanitized);
    originalTrackPackaging.push(packaging);
  }

  const publishTracks = obj["publishTracks"];
  let sanitizedPublishTracks: unknown[] | undefined;
  let originalPublishTrackPackaging: Array<string | undefined> | undefined;
  if (Array.isArray(publishTracks)) {
    sanitizedPublishTracks = [];
    originalPublishTrackPackaging = [];
    for (let index = 0; index < publishTracks.length; index++) {
      const track = publishTracks[index];
      const name =
        typeof track === "object" &&
        track !== null &&
        typeof (track as Record<string, unknown>)["name"] === "string"
          ? String((track as Record<string, unknown>)["name"])
          : `publishTracks[${index}]`;
      const trackContext = `publish track '${name}'`;
      const { sanitized, packaging } = sanitizeCmsfTrack(track, trackContext);
      validateCmsfTrackFields(track, trackContext);
      // draft-ietf-moq-cmsf-02 §5.2.2: publishTracks の track も root の
      // contentProtections を参照する。
      if (typeof track === "object" && track !== null && !Array.isArray(track)) {
        validateCmsfTrackContentProtectionRefIDs(
          track as Record<string, unknown>,
          trackContext,
          contentProtections,
        );
      }
      sanitizedPublishTracks.push(sanitized);
      originalPublishTrackPackaging.push(packaging);
    }
  }

  const sanitized: Record<string, unknown> = { ...obj, tracks: sanitizedTracks };
  if (sanitizedPublishTracks !== undefined) {
    sanitized["publishTracks"] = sanitizedPublishTracks;
  }
  // MSF の root / track / initDataList 検証を再利用する。CMSF の track は packaging を
  // loc に置き換えて渡しているため、ここで initRef の解決や name の一意性も検証される。
  // 元の packaging も渡し、locmaf に loc 専用の必須項目表を適用しない
  const msfCatalog = validateCatalog(sanitized, {
    originalPackaging: {
      tracks: originalTrackPackaging,
      ...(originalPublishTrackPackaging === undefined
        ? {}
        : { publishTracks: originalPublishTrackPackaging }),
    },
  });
  // §3.1: cmaf track の initRef が指す initDataList の型と role の組み合わせを検証する
  validateCmafInitDataTypes(
    tracks,
    Array.isArray(publishTracks) ? publishTracks : undefined,
    msfCatalog.initDataList,
  );
  // §3.5: altGroup を共有する track の streamMapping の一致を検証する
  validateCmsfStreamMappingConsistency(
    tracks,
    Array.isArray(publishTracks) ? publishTracks : undefined,
  );
  // §3.8.2: SAP Type timeline の depends がメディア track を指すことを検証する
  validateCmsfSapTimelineTargets(tracks, Array.isArray(publishTracks) ? publishTracks : undefined);
  // §5.2.1.3: 切り替えセット内の content protection scheme の一致を検証する
  validateCmsfProtectionSchemes(
    tracks,
    Array.isArray(publishTracks) ? publishTracks : undefined,
    contentProtections,
  );
  return parsed as CmsfCatalog;
}

/**
 * CMSF catalog を JSON バイト列にエンコードする
 *
 * draft-ietf-moq-cmsf-02 §3.7.1 と draft-einarsson-moq-locmaf-02 §5 に従い、
 * MSF catalog の JSON 形式で `packaging: "locmaf"` / `"cmaf"` を運ぶ。locmaf track は
 * `packagingMetadata` に `version=0.4` を持ち、`initRef` で initDataList の
 * CMAF Header を参照しなければならない。入力の catalog は変更しない。
 * contentProtections と track の contentProtectionRefIDs は §5.2.1 / §5.2.2 に従って
 * 検証し、同じ JSON に含める。
 *
 * draft-ietf-moq-cmsf-02 §2 により、MSF §5.4.1 の変数参照以外の `%` を禁止する制約も
 * 適用される。送る JSON を parse した値の string を、object のキーを除いて検査し、変数参照は
 * 置換せず保持する。仕様の節番号と要件は将来の版で変わり得る。
 *
 * @throws Error 入力が CMSF catalog の MUST を満たさない場合
 */
export function encodeCmsfCatalog(catalog: CmsfCatalog): Uint8Array {
  let json: string;
  try {
    json = JSON.stringify(buildCmsfCatalogObject(catalog));
  } catch (error) {
    if (error instanceof TypeError) {
      throw new Error(`invalid CMSF catalog: JSON serialization failed: ${error.message}`, {
        cause: error,
      });
    }
    throw error;
  }
  const bytes = new TextEncoder().encode(json);
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new Error(
      `invalid CMSF catalog: encoded JSON could not be parsed: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  // draft-ietf-moq-cmsf-02 §2 により、MSF §5.4.1 の変数参照以外の `%` を禁止する制約が
  // CMSF にも適用される。送る JSON を parse した値の、キー以外の全文字列を検査する
  assertVariableReferenceSyntax(parsed, "CMSF catalog");
  validateCmsfCatalogObject(parsed);
  return bytes;
}

/**
 * CMSF のフル catalog を JSON バイト列からデコードする
 *
 * draft-ietf-moq-cmsf-02 §3.7.1 と draft-einarsson-moq-locmaf-02 §5 に従い、MSF catalog の
 * JSON 形式で `packaging: "locmaf"` / `"cmaf"` を運ぶフル catalog を読み取る。検証は
 * encode と同じ `validateCmsfCatalogObject` を通すため、共通フィールド・initRef の解決・
 * name の一意性・depends の解決は MSF と同じ境界で拒否される。contentProtections と track の
 * contentProtectionRefIDs も §5.2.1 / §5.2.2 により検証する。返り値は CMSF の packaging・
 * contentProtections・contentProtectionRefIDs と未知の root field を保持し、入力の JSON から
 * 組み立てた object をそのまま返す。
 *
 * `deltaUpdate` は full catalog と判別するための field であり (§5.1.6)、この関数は full
 * catalog だけを扱うため値の型にかかわらず拒否する。将来 delta update を扱うときは、この
 * field 名と値の型で処理を分岐する。
 *
 * @throws Error 入力が BOM 付き / 不正な UTF-8 / JSON でない、root が object でない、
 *   `deltaUpdate` を持つ、または CMSF catalog の MUST (§5.2 を含む) を満たさない場合
 */
export function decodeCmsfCatalog(data: Uint8Array): CmsfCatalog {
  // §11.2.1: The catalog document itself MUST be encoded in UTF-8 and MUST NOT begin with a
  // byte order mark. 非 fatal な TextDecoder は不正なバイト列を U+FFFD に置換し、BOM を
  // 黙って除去するため、どちらも明示的に拒否する。
  if (data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) {
    throw new Error(
      "invalid CMSF catalog: catalog document must not begin with a byte order mark per §11.2.1",
    );
  }
  let json: string;
  try {
    json = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    throw new Error("invalid CMSF catalog: catalog document must be valid UTF-8 per §11.2.1");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json) as unknown;
  } catch (error) {
    throw new Error(
      `invalid CMSF catalog: invalid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  const obj = assertCmsfCatalogRoot(parsed);

  // §5.1.6: deltaUpdate field の有無で full catalog / delta update を判別する。この関数は
  // full catalog 専用のため、deltaUpdate があれば値の型にかかわらず拒否する。
  if ("deltaUpdate" in obj) {
    const deltaUpdate = obj["deltaUpdate"];
    if (!Array.isArray(deltaUpdate)) {
      throw new Error(
        `invalid CMSF catalog: deltaUpdate must be an array per §5.1.6, got ${
          deltaUpdate === null ? "null" : typeof deltaUpdate
        }; CMSF delta updates are not supported`,
      );
    }
    throw new Error(
      "invalid CMSF catalog: deltaUpdate is present, but CMSF delta updates are not supported; only full catalogs can be decoded",
    );
  }

  // full catalog として root / track / initDataList の共通検証を通し、CMSF の packaging を
  // 保った catalog を返す
  return validateCmsfCatalogObject(parsed);
}
