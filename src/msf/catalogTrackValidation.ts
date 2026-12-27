/**
 * Catalog track の検証 (draft-ietf-moq-msf-02 §5.2 / §7.2 / §8.3 / §9.4 / §10.4)
 *
 * 既知フィールドを pick しつつ §5.2 の MUST / MUST NOT を検証する。packaging 別の MUST は
 * validatePackagingSpecificRules、role が video / audio (locmaf では audiodescription /
 * signlanguage も) のときの Conditional MUST は validateRoleSpecificRules、audio codec を
 * 持つ track の Conditional MUST (§5.2.29 / §5.2.30) は validateAudioCodecRules が担う。
 *
 * 参照: draft-ietf-moq-msf-02 / draft-einarsson-moq-locmaf-02
 */

import { normalizeMoqtUri } from "../moqtUri";
import { parsePackagingMetadata } from "./version";
import { assertFiniteNumber, assertJsonSafeBigInt, toMsfLocationBigInt } from "./json";
import { setOwnField } from "./ownFields";
import type { PackagingType } from "./version";
import type {
  AccessibilityDescriptor,
  AuthInfo,
  Buffers,
  CatalogTrack,
  MediaTimelineTemplate,
} from "./types";

/**
 * CatalogTrack の既知フィールド名（§5.2）。未知フィールド保持時に除外するために使う。
 * name / packaging / isLive は呼び出し側で検証済み、parentName / parentNamespace は clone 経路。
 */
export const KNOWN_TRACK_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "packaging",
  "isLive",
  "namespace",
  "role",
  "label",
  "eventType",
  "targetLatency",
  "buffers",
  "renderGroup",
  "altGroup",
  "initRef",
  "depends",
  "template",
  "temporalId",
  "spatialId",
  "codec",
  "mimeType",
  "framerate",
  "timescale",
  "bitrate",
  "avgBitrate",
  "maxGopDuration",
  "maxGroupDuration",
  "width",
  "height",
  "samplerate",
  "channelConfig",
  "displayWidth",
  "displayHeight",
  "lang",
  "parentName",
  "parentNamespace",
  "trackDuration",
  "encryptionScheme",
  "cipherSuite",
  "keyId",
  "trackBaseKey",
  "authInfo",
  "accessibility",
  "connectionURI",
  "packagingMetadata",
  "accessibleWindowTime",
  "keyframeSpacing",
]);

/**
 * catalog の名前フィールドに現れてはならないコードポイントを含むか判定する
 *
 * draft-02 §11.2.1:
 * - 孤立サロゲート (U+D800〜U+DFFF の対にならないコードポイント) は UTF-8 に変換できないため、
 *   含む catalog は invalid である
 * - U+0000 (NUL) を含む名前は相互運用性のため禁止する
 */
function hasForbiddenNameCodePoint(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === 0x0000) {
      return true;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return true;
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * catalog の Track Name / Track Namespace Field として妥当な文字列か検証する
 * (draft-02 §11.2.1)
 *
 * 正規化も大小文字変換もしない。サロゲートの対と NUL の禁止だけをここで確かめ、
 * 空文字列の禁止と長さの制約は呼び出し側が field ごとに定める。
 *
 * @throws Error 孤立サロゲートまたは NUL を含むとき
 */
export function assertNameCodePoints(value: string, label: string, context: string): void {
  if (hasForbiddenNameCodePoint(value)) {
    throw new Error(
      `invalid ${context}: ${label} must not contain an unpaired surrogate or NUL per §11.2.1`,
    );
  }
}

/**
 * catalog の Track Namespace 文字列を検証する (draft-02 §5.2.2)
 *
 * §5.2.2: The string MUST yield between 1 and 32 fields, and every field MUST be non-empty.
 * Consequently the string MUST NOT be empty, MUST NOT begin or end with '/', and MUST NOT
 * contain two consecutive '/' characters.
 *
 * @throws Error 形式が不正なとき
 */
export function assertCatalogTrackName(value: string, context: string): void {
  if (value.length === 0) {
    throw new Error(`invalid ${context}: name must not be empty per §5.2.3`);
  }
  assertNameCodePoints(value, "name", context);
}

export function assertCatalogNamespace(value: string, context: string): void {
  if (value.length === 0) {
    throw new Error(`invalid ${context}: namespace must not be empty per §5.2.2`);
  }
  const fields = value.split("/");
  if (fields.length > 32) {
    throw new Error(
      `invalid ${context}: namespace must yield at most 32 fields per §5.2.2, got ${fields.length}`,
    );
  }
  for (const [index, field] of fields.entries()) {
    if (field.length === 0) {
      throw new Error(
        `invalid ${context}: namespace field at index ${index} must not be empty per §5.2.2`,
      );
    }
    assertNameCodePoints(field, `namespace field at index ${index}`, context);
  }
}

/**
 * 既知フィールドを pick して `CatalogTrack` を組み立てる共通ロジック。
 *
 * `name`, `packaging`, `isLive` は呼び出し側で検証済み。残りの optional
 * フィールドの型・MUST/MUST NOT 制約をここで検証する。
 *
 * `options.skipPackagingRequiredFields` は clone operation 用。clone では
 * packaging が継承される (= undefined のことがある) ため、packaging に応じた
 * MUST 検証 (depends / eventType / mimeType="application/json") と Conditional MUST
 * (role が video / audio のときの §5.2.19 / §5.2.23、audio codec を持つときの
 * §5.2.29 / §5.2.30) をまとめて skip する (applyCatalogDelta が clone 合成後に再検証する)。
 *
 * `options.originalPackaging` は CMSF の `locmaf` を MSF の `loc` として検証するときに
 * 元の packaging を伝える。`locmaf` では `loc` 専用の (packaging, role) 必須表を適用せず、
 * role 条件の codec を video / audio / audiodescription / signlanguage に広げる
 * (draft-einarsson-moq-locmaf-02 §5 / draft-ietf-moq-msf-02 §5.2.4.1 / §5.2.19)。
 * 仕様の節番号と要件は将来の版で変わり得る。
 */
export function buildValidatedCatalogTrack(
  obj: Record<string, unknown>,
  name: string,
  packaging: PackagingType | undefined,
  isLive: boolean | undefined,
  options?: {
    skipPackagingRequiredFields?: boolean;
    source?: "root" | "publishTracks" | "add" | "clone";
    /**
     * 検証のために packaging を別の値に置き換えた場合の元の packaging
     *
     * `locmaf` を `loc` として渡す CMSF の検証で、`loc` 専用の (packaging, role)
     * 必須表を適用しないことと、codec の role 条件を広げることに使う
     * (draft-einarsson-moq-locmaf-02 §5 / draft-ietf-moq-msf-02 §5.2.4.1 / §5.2.19)。
     * 仕様の節番号と要件は将来の版で変わり得る。
     */
    originalPackaging?: string;
  },
): CatalogTrack {
  const track: CatalogTrack = { name } as CatalogTrack;
  if (packaging !== undefined) track.packaging = packaging;
  if (isLive !== undefined) track.isLive = isLive;

  pickIdentityFields(obj, name, track);
  pickEventType(obj, name, packaging, track);
  pickLatencyAndBuffers(obj, name, track);
  pickGroupAndInitRef(obj, name, track);
  pickDependsAndTemplate(obj, name, track);
  pickNumericAndStringFields(obj, name, track);
  pickTrackDuration(obj, name, isLive, track);
  pickEncryptionFields(obj, name, track);
  pickAuthAndAccessibility(obj, name, track);
  pickWindowAndSpacing(obj, name, track);
  pickConnectionUri(obj, name, track);

  if (!options?.skipPackagingRequiredFields) {
    if (packaging !== undefined) {
      validatePackagingSpecificRules(track, packaging, name, options?.source);
    }
    // §5.2.19 / §5.2.23: role 条件付き MUST (packaging 別 MUST の後)
    validateRoleSpecificRules(track, name, options?.originalPackaging);
    // §5.2.29 / §5.2.30: audio codec を持つ track の MUST (role に依存しない)
    validateAudioCodecRules(track, name);
    // §5.2.4.1: (packaging, role) ごとの必須フィールド (個別フィールドの条件付き MUST の後)
    // locmaf は loc 専用の表を適用しない。locmaf の codec 条件は
    // validateRoleSpecificRules が元の packaging を見て確認する
    if (
      packaging !== undefined &&
      !(packaging === "loc" && options?.originalPackaging === "locmaf")
    ) {
      validateRequiredFieldsPerPackagingAndRole(track, packaging, name);
    }
  }

  // §5 parser MUST ignore unknown fields → 検証はしないが保持する（§5.4 Variable Substitution 対象）
  const trackRecord = track as unknown as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!KNOWN_TRACK_FIELDS.has(key)) {
      setOwnField(trackRecord, key, obj[key]);
    }
  }

  return track;
}

/** namespace / role / label (§5.2.2 / §5.2.7 / §5.2.11) を pick する */
function pickIdentityFields(obj: Record<string, unknown>, name: string, track: CatalogTrack): void {
  if ("namespace" in obj) {
    const value = obj["namespace"];
    if (typeof value !== "string") {
      throw new Error(
        `invalid track '${name}': namespace must be a string per §5.2.2, got ${typeof value}`,
      );
    }
    assertCatalogNamespace(value, `track '${name}'`);
    track.namespace = value;
  }
  if ("role" in obj) {
    const value = obj["role"];
    if (typeof value !== "string") {
      throw new Error(
        `invalid track '${name}': role must be a string per §5.2.7, got ${typeof value}`,
      );
    }
    track.role = value;
  }
  if ("label" in obj) {
    const value = obj["label"];
    if (typeof value !== "string") {
      throw new Error(
        `invalid track '${name}': label must be a string per §5.2.11, got ${typeof value}`,
      );
    }
    track.label = value;
  }
}

/** eventType を pick する (§5.2.6) */
function pickEventType(
  obj: Record<string, unknown>,
  name: string,
  packaging: PackagingType | undefined,
  track: CatalogTrack,
): void {
  if (!("eventType" in obj)) return;
  const value = obj["eventType"];
  if (typeof value !== "string") {
    throw new Error(
      `invalid track '${name}': eventType must be a string per §5.2.6, got ${typeof value}`,
    );
  }
  if (packaging !== undefined && packaging !== "eventtimeline") {
    throw new Error(
      `invalid track '${name}': eventType must not be used unless packaging is 'eventtimeline' per §5.2.6, got packaging='${packaging}'`,
    );
  }
  track.eventType = value;
}

/** targetLatency / buffers の相互排他検証と pick (§5.2.9 / §5.2.10) */
function pickLatencyAndBuffers(
  obj: Record<string, unknown>,
  name: string,
  track: CatalogTrack,
): void {
  const hasTargetLatency = "targetLatency" in obj;
  const hasBuffers = "buffers" in obj;
  if (hasTargetLatency && hasBuffers) {
    throw new Error(
      `invalid track '${name}': targetLatency and buffers must not coexist per §5.2.9 / §5.2.10`,
    );
  }
  if (hasTargetLatency) {
    const value = obj["targetLatency"];
    if (typeof value !== "number") {
      throw new Error(
        `invalid track '${name}': targetLatency must be a number per §5.2.9, got ${typeof value}`,
      );
    }
    assertFiniteNumber(value, "targetLatency", `track '${name}'`, "§5.2.9");
    track.targetLatency = value;
  }
  if (hasBuffers) {
    track.buffers = validateBuffers(obj["buffers"], name);
  }
}

/** renderGroup / altGroup / initRef を pick する (§5.2.12 / §5.2.13 / §5.2.14) */
function pickGroupAndInitRef(
  obj: Record<string, unknown>,
  name: string,
  track: CatalogTrack,
): void {
  // §5.2.12 / §5.2.13: renderGroup / altGroup は integer。小数を載せた Catalog は
  // 相互接続の相手に拒否され得るため、decode / encode / createCatalog の入口で拒否する
  pickOptionalInteger(obj, "renderGroup", "§5.2.12", track, name);
  pickOptionalInteger(obj, "altGroup", "§5.2.13", track, name);
  pickOptionalString(obj, "initRef", "§5.2.14", track, name);
}

/**
 * depends / template を pick する (§5.2.15 / §5.2.16)
 *
 * §5.2.15: Each element can be either a track name or renderGroup. Any entry with a JSON
 * type of String MUST reference a track name and any entry with a JSON type of Number MUST
 * reference a renderGroup.
 */
function pickDependsAndTemplate(
  obj: Record<string, unknown>,
  name: string,
  track: CatalogTrack,
): void {
  if ("depends" in obj) {
    const value = obj["depends"];
    if (
      !Array.isArray(value) ||
      !value.every((v) => typeof v === "string" || typeof v === "number")
    ) {
      throw new Error(
        `invalid track '${name}': depends must be an array of strings and numbers per §5.2.15`,
      );
    }
    // §11.2.1: Track Name を運ぶ String 要素にも符号化の禁止事項を適用する
    for (const [index, element] of value.entries()) {
      if (typeof element === "string") {
        assertNameCodePoints(element, `depends[${index}]`, `track '${name}'`);
      }
    }
    track.depends = value;
  }
  if ("template" in obj) {
    track.template = validateMediaTimelineTemplate(obj["template"], name);
  }
}

/** temporalId/spatialId/codec/mimeType/dimension 系の単純な pick (§5.2.17〜§5.2.33) */
function pickNumericAndStringFields(
  obj: Record<string, unknown>,
  name: string,
  track: CatalogTrack,
): void {
  pickOptionalNumber(obj, "temporalId", "§5.2.17", track, name);
  pickOptionalNumber(obj, "spatialId", "§5.2.18", track, name);
  pickOptionalString(obj, "codec", "§5.2.19", track, name);
  pickOptionalString(obj, "mimeType", "§5.2.20", track, name);
  pickOptionalNumber(obj, "framerate", "§5.2.21", track, name);
  pickOptionalNumber(obj, "timescale", "§5.2.22", track, name);
  pickOptionalNumber(obj, "bitrate", "§5.2.23", track, name);
  pickOptionalNumber(obj, "avgBitrate", "§5.2.24", track, name);
  pickOptionalNumber(obj, "maxGopDuration", "§5.2.25", track, name);
  pickOptionalNumber(obj, "maxGroupDuration", "§5.2.26", track, name);
  pickOptionalNumber(obj, "width", "§5.2.27", track, name);
  pickOptionalNumber(obj, "height", "§5.2.28", track, name);
  pickOptionalNumber(obj, "samplerate", "§5.2.29", track, name);
  pickOptionalString(obj, "channelConfig", "§5.2.30", track, name);
  pickOptionalNumber(obj, "displayWidth", "§5.2.31", track, name);
  pickOptionalNumber(obj, "displayHeight", "§5.2.32", track, name);
  pickOptionalString(obj, "lang", "§5.2.33", track, name);
}

/** trackDuration を pick する (§5.2.36、isLive=true 時 MUST NOT) */
function pickTrackDuration(
  obj: Record<string, unknown>,
  name: string,
  isLive: boolean | undefined,
  track: CatalogTrack,
): void {
  if (!("trackDuration" in obj)) return;
  const value = obj["trackDuration"];
  if (typeof value !== "number") {
    throw new Error(
      `invalid track '${name}': trackDuration must be a number per §5.2.36, got ${typeof value}`,
    );
  }
  if (isLive === true) {
    throw new Error(
      `invalid track '${name}': trackDuration must not be included when isLive is true per §5.2.36`,
    );
  }
  assertFiniteNumber(value, "trackDuration", `track '${name}'`, "§5.2.36");
  track.trackDuration = value;
}

/** 暗号化系フィールドを pick する (§5.2.38〜§5.2.41) */
function pickEncryptionFields(
  obj: Record<string, unknown>,
  name: string,
  track: CatalogTrack,
): void {
  pickOptionalString(obj, "encryptionScheme", "§5.2.38", track, name);
  pickOptionalString(obj, "cipherSuite", "§5.2.39", track, name);
  pickOptionalString(obj, "keyId", "§5.2.40", track, name);
  pickOptionalString(obj, "trackBaseKey", "§5.2.41", track, name);
  // §5.2.39: cipherSuite MUST be present when the encryptionScheme is "moq-secure-objects".
  // draft-01 は任意の scheme で必須だったが、draft-02 で条件が限定された。custom scheme は
  // scheme 側の仕様が cipherSuite を定義するかどうかを決める
  if (track.encryptionScheme === "moq-secure-objects") {
    if (track.cipherSuite === undefined) {
      throw new Error(
        `invalid track '${name}': cipherSuite must be present when encryptionScheme is 'moq-secure-objects' per §5.2.39`,
      );
    }
    // §4.4.3: moq-secure-objects を使うとき keyId と trackBaseKey も MUST
    if (track.keyId === undefined) {
      throw new Error(
        `invalid track '${name}': keyId must be present when encryptionScheme is 'moq-secure-objects' per §4.4.3`,
      );
    }
    if (track.trackBaseKey === undefined) {
      throw new Error(
        `invalid track '${name}': trackBaseKey must be present when encryptionScheme is 'moq-secure-objects' per §4.4.3`,
      );
    }
  }
}

/** authInfo / accessibility を pick する (§5.2.42 / §5.2.44) */
function pickAuthAndAccessibility(
  obj: Record<string, unknown>,
  name: string,
  track: CatalogTrack,
): void {
  if ("authInfo" in obj) {
    const value = obj["authInfo"];
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(
        `invalid track '${name}': authInfo must be an object per §5.2.42, got ${
          value === null ? "null" : Array.isArray(value) ? "array" : typeof value
        }`,
      );
    }
    track.authInfo = value as AuthInfo;
  }
  if ("accessibility" in obj) {
    track.accessibility = validateAccessibility(obj["accessibility"], name);
  }
}

/**
 * connectionURI を pick する (draft-02 §5.2.37)
 *
 * JSON 名は `connectionURI` である。draft-01 の `connectionUri` と、認可を表す
 * track-level の `token` は draft-02 で廃止された (publish の認可は `authInfo`)。
 *
 * §5.2.37: The URI MUST be a valid MOQT endpoint URI as defined by [MOQT], Section 6.1.
 * `normalizeMoqtUri` で scheme と authority を検証する。
 */
/**
 * accessibleWindowTime / keyframeSpacing を pick する (draft-02 §5.2.45 / §5.2.46)
 *
 * §5.2.45: wallclock ミリ秒の遡り幅。非負の有限数。
 * §5.2.46: 1 キーフレーム間隔あたりの Object 数。正の整数。
 */
function pickWindowAndSpacing(
  obj: Record<string, unknown>,
  name: string,
  track: CatalogTrack,
): void {
  // packagingMetadata (§5.2.5): key=value の ; 区切り。形式だけをここで検証する
  if ("packagingMetadata" in obj) {
    const value = obj["packagingMetadata"];
    if (typeof value !== "string") {
      throw new Error(
        `invalid track '${name}': packagingMetadata must be a string per §5.2.5, got ${typeof value}`,
      );
    }
    parsePackagingMetadata(value);
    track.packagingMetadata = value;
  }

  if ("accessibleWindowTime" in obj) {
    const value = obj["accessibleWindowTime"];
    if (typeof value !== "number") {
      throw new Error(
        `invalid track '${name}': accessibleWindowTime must be a number per §5.2.45, got ${typeof value}`,
      );
    }
    assertFiniteNumber(value, "accessibleWindowTime", `track '${name}'`, "§5.2.45");
    if (value < 0) {
      throw new Error(
        `invalid track '${name}': accessibleWindowTime must be non-negative per §5.2.45, got ${value}`,
      );
    }
    track.accessibleWindowTime = value;
  }
  if ("keyframeSpacing" in obj) {
    const value = obj["keyframeSpacing"];
    if (typeof value !== "number") {
      throw new Error(
        `invalid track '${name}': keyframeSpacing must be a number per §5.2.46, got ${typeof value}`,
      );
    }
    assertFiniteNumber(value, "keyframeSpacing", `track '${name}'`, "§5.2.46");
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(
        `invalid track '${name}': keyframeSpacing must be a positive integer per §5.2.46, got ${value}`,
      );
    }
    track.keyframeSpacing = value;
  }
}

function pickConnectionUri(obj: Record<string, unknown>, name: string, track: CatalogTrack): void {
  if (!("connectionURI" in obj)) {
    return;
  }
  const value = obj["connectionURI"];
  if (typeof value !== "string") {
    throw new Error(
      `invalid track '${name}': connectionURI must be a string per §5.2.37, got ${typeof value}`,
    );
  }
  try {
    normalizeMoqtUri(value);
  } catch (error) {
    throw new Error(
      `invalid track '${name}': connectionURI must be a valid MOQT endpoint URI per §5.2.37: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  track.connectionURI = value;
}

/**
 * draft-02 §5.2.4.1 Table 6: (packaging, role) の組ごとに MUST で追加するフィールド
 *
 * `trackName`、`packaging`、`isLive` は全 track で必須であり、この表は「それ以外に
 * 必須となるフィールド」だけを持つ。表に無い組は追加の必須フィールドを持たない。
 * 個々のフィールド定義がより厳しい条件を定める場合はそちらが優先する (§5.2.4.1)。
 */
const REQUIRED_FIELDS_PER_PACKAGING_AND_ROLE: ReadonlyMap<string, readonly (keyof CatalogTrack)[]> =
  new Map([
    ["loc/audio", ["codec", "bitrate", "samplerate", "channelConfig"]],
    ["loc/video", ["codec", "bitrate", "framerate"]],
    ["loc/audiodescription", ["codec", "samplerate", "channelConfig", "lang"]],
    ["loc/signlanguage", ["codec", "framerate"]],
    ["eventtimeline/eventtimeline", ["eventType"]],
  ]);

/**
 * §5.2.4.1 Table 6 の (packaging, role) 必須フィールドを検証する
 *
 * role が未指定の track には適用しない (表は role ごとに定義されている)。
 * 個別フィールドの条件付き MUST (§5.2.19 / §5.2.23 / §5.2.29 / §5.2.30) より後で呼び、
 * 既存のエラー文言の順序を保つ。
 */
export function validateRequiredFieldsPerPackagingAndRole(
  track: CatalogTrack,
  packaging: PackagingType,
  name: string,
): void {
  if (track.role === undefined) {
    return;
  }
  const required = REQUIRED_FIELDS_PER_PACKAGING_AND_ROLE.get(`${packaging}/${track.role}`);
  if (required === undefined) {
    return;
  }
  for (const field of required) {
    if (track[field] === undefined) {
      throw new Error(
        `invalid track '${name}': ${packaging} + role '${track.role}' track must include ${field} per §5.2.4.1`,
      );
    }
  }
}

/**
 * WebCodecs Codec Registry の audio codec string の接頭辞 (§3 Audio Codec Registry)
 *
 * `mp4a` は `mp4a.40.2` などの family を表すため接頭辞で判定する (moqt-js の
 * `parseAudioCodec` も `mp4a` の接頭辞で AAC として扱う)。`pcm-` は `pcm-s16` などの
 * family である。
 */
const AUDIO_CODEC_PREFIXES = [
  "alaw",
  "flac",
  "mp3",
  "mp4a",
  "opus",
  "pcm-",
  "ulaw",
  "vorbis",
] as const;

/**
 * codec 文字列が audio codec かどうかを判定する
 *
 * WebCodecs Codec Registry §3 Audio Codec Registry の codec string (`alaw` / `flac` / `mp3` /
 * `mp4a.*` / `opus` / `pcm-*` / `ulaw` / `vorbis`) の接頭辞で判定する。MSF §5.2.29 /
 * §5.2.30 の条件が「audio codecs are specified」であるため、role ではなく codec を手掛かりに
 * する。video codec (`av01.*` / `avc1.*` / `hvc1.*` / `vp8` / `vp09.*` など) とは接頭辞が
 * 重ならない。
 *
 * `src/msf.ts` からは再輸出するが、パッケージの公開面 (`src/index.ts`) には含めない
 * (`src/index.ts` は Catalog / Timeline / fragment の解析 / トラック検索を公開し、検証ヘルパーは
 * モジュール内に留める方針)。高レベル API の `parseAudioCodec` (`src/createMediaSubscriber.ts`)
 * とは対象が違うため共有しない (あちらは Catalog の検証ではなく復号器の構成のため)。
 */
export function isAudioCodec(codec: string): boolean {
  return AUDIO_CODEC_PREFIXES.some((prefix) => codec.startsWith(prefix));
}

/**
 * role に応じた Conditional MUST を検証する (draft-ietf-moq-msf-02 §5.2.19 / §5.2.23)
 *
 * - role='video': codec (§5.2.19) と bitrate (§5.2.23) が MUST
 * - role='audio': 同じく codec と bitrate が MUST
 * - originalPackaging='locmaf' の audiodescription / signlanguage: codec (§5.2.19) が MUST
 *
 * role は optional であり custom role も許されるため、video / audio (および locmaf の
 * audiodescription / signlanguage) 以外には課さない。
 * §5.2.19 の仕様上の条件は「tracks which have an inherent codec associated with them」で
 * role ではないが、codec を持つ raw data track や event stream まで必須にしないため、本実装は
 * role を手掛かりにする (audio codec を持つ track への §5.2.29 / §5.2.30 は
 * `validateAudioCodecRules` が扱う)。locmaf は loc 専用の (packaging, role) 必須表を
 * 適用しないため、audiodescription / signlanguage の codec 条件をここで確認する。
 *
 * packaging 別 MUST の検証を先に行い、本関数はその後に呼ぶ (エラー文言の順序を保つ)。
 * clone では packaging と同様に条件付き MUST を skip し、applyCatalogDelta が合成後に呼ぶ。
 * locmaf の 4 種の role での codec 条件は draft-einarsson-moq-locmaf-02 §5 と
 * draft-ietf-moq-msf-02 §5.2.4.1 / §5.2.19 に基づく。仕様の節番号と要件は将来の版で
 * 変わり得る。
 *
 * @param track - 検証する track
 * @param name - エラーに表示する track 名
 * @param originalPackaging - packaging を検証用に置き換えた場合の元の packaging
 */
export function validateRoleSpecificRules(
  track: CatalogTrack,
  name: string,
  originalPackaging?: string,
): void {
  const role = track.role;
  const locmaf = track.packaging === "loc" && originalPackaging === "locmaf";
  if (
    role !== "video" &&
    role !== "audio" &&
    !(locmaf && (role === "audiodescription" || role === "signlanguage"))
  ) {
    return;
  }
  if (track.codec === undefined) {
    throw new Error(`invalid track '${name}': ${role} track must include codec per §5.2.19`);
  }
  if ((role === "video" || role === "audio") && track.bitrate === undefined) {
    throw new Error(`invalid track '${name}': ${role} track must include bitrate per §5.2.23`);
  }
}

/**
 * audio codec を持つ track に samplerate / channelConfig を必須にする
 * (draft-ietf-moq-msf-02 §5.2.29 / §5.2.30)
 *
 * 仕様の条件はどちらも「This property MUST accompany tracks for which audio codecs are
 * specified.」であり、role ではない。そのため `role: "audiodescription"` や custom role、
 * role 未指定の track でも、audio codec を持つなら必須にする (§5.2.7 Table 7 の audio 系は
 * `audio` と `audiodescription` であり、custom role も許される)。
 *
 * role が video / audio のときの codec / bitrate は `validateRoleSpecificRules` が扱う。
 * 本関数はその後に呼ぶ (decode 経路では codec → bitrate → samplerate → channelConfig の順で
 * エラーになる。clone 経路も同じ順で呼び、合成後の track を検証する)。
 */
export function validateAudioCodecRules(track: CatalogTrack, name: string): void {
  // 実行時には JavaScript から組み立てた track で codec が文字列でないこともある。decode 経路は
  // §5.2.19 で型を検証済みであり、clone 合成後の検証 (applyCatalogDelta) では型が崩れた値を
  // 素通りさせる (型の検証は decode 側の責務。ここで TypeError を出すと「検証違反は plain
  // Error」という契約から外れる)。
  if (typeof track.codec !== "string" || !isAudioCodec(track.codec)) {
    return;
  }
  if (track.samplerate === undefined) {
    throw new Error(`invalid track '${name}': audio track must include samplerate per §5.2.29`);
  }
  if (track.channelConfig === undefined) {
    throw new Error(`invalid track '${name}': audio track must include channelConfig per §5.2.30`);
  }
}

/**
 * packaging に応じた MUST 検証
 * (§5.2.4.1 / §5.2.6 / §7.2 / §8.3)
 *
 * draft-02 は `mediatimeline` と `eventtimeline` から `mimeType="application/json"` の
 * 必須を撤廃した (`mimeType` 自体は任意フィールドとして残る)。`eventtimeline` の
 * `depends` も、index が media timeline track を参照する場合だけ MUST になった。
 */
export function validatePackagingSpecificRules(
  track: CatalogTrack,
  packaging: PackagingType,
  name: string,
  source?: "root" | "publishTracks" | "add" | "clone",
): void {
  if (packaging === "loc" && track.packagingMetadata !== undefined) {
    // §4.1.1 / §5.2.5: streamMapping の値は group か object
    const mapping = parsePackagingMetadata(track.packagingMetadata).get("streamMapping");
    if (mapping !== undefined && mapping !== "group" && mapping !== "object") {
      throw new Error(
        `invalid track '${name}': streamMapping '${mapping}' must be 'group' or 'object' per §4.1.1`,
      );
    }
  }
  if (packaging === "mediatimeline") {
    // §7.2: depends MUST present。参照先の解決は catalog 全体を見る検証層が行う
    if (track.depends === undefined) {
      throw new Error(`invalid track '${name}': mediatimeline track must include depends per §7.2`);
    }
  } else if (packaging === "eventtimeline") {
    // §5.2.6 / §8.3: eventType MUST。depends は index が media timeline track を参照する
    // 場合だけ MUST だが、index は payload を見ないと分からないため track 定義では要求しない
    if (track.eventType === undefined) {
      throw new Error(
        `invalid track '${name}': eventtimeline track must include eventType per §5.2.6 / §8.3`,
      );
    }
  } else if (packaging === "moqlog") {
    // §9.4: packaging="moqlog" の Log track は role="log" が MUST
    if (track.role !== "log") {
      throw new Error(
        `invalid track '${name}': moqlog track must have role='log' per §9.4, got '${
          track.role ?? "(absent)"
        }'`,
      );
    }
    // §9.4: Log track は catalog の publishTracks 配列に宣言する MUST
    if (source !== undefined && source !== "publishTracks") {
      throw new Error(
        `invalid track '${name}': moqlog track must be declared in the publishTracks array per §9.4`,
      );
    }
  } else if (packaging === "moqmetrics") {
    // §10.4: packaging="moqmetrics" の Metrics track は role="metrics" が MUST
    if (track.role !== "metrics") {
      throw new Error(
        `invalid track '${name}': moqmetrics track must have role='metrics' per §10.4, got '${
          track.role ?? "(absent)"
        }'`,
      );
    }
    // §10.4: Metrics track は catalog の publishTracks 配列に宣言する MUST
    if (source !== undefined && source !== "publishTracks") {
      throw new Error(
        `invalid track '${name}': moqmetrics track must be declared in the publishTracks array per §10.4`,
      );
    }
  }

  // packaging に対する MUST NOT 検証。
  // §5.2.6: eventType MUST NOT be used unless packaging is 'eventtimeline'.
  // validateCatalogTrack 側でも検証しているが、clone 後の合成 track (base から eventType を継承し
  // packaging のみ override したケース) は validateCloneCatalogTrack で MUST 系をすべて skip して
  // いるため、applyCatalogDelta 後段からも本関数が呼ばれる経路で検出する必要がある。
  if (packaging !== "eventtimeline" && track.eventType !== undefined) {
    throw new Error(
      `invalid track '${name}': eventType must not be used unless packaging is 'eventtimeline' per §5.2.6, got packaging='${packaging}'`,
    );
  }
}

function pickOptionalNumber(
  obj: Record<string, unknown>,
  key: string,
  section: string,
  track: CatalogTrack,
  trackName: string,
): void {
  if (!(key in obj)) return;
  const value = obj[key];
  if (typeof value !== "number") {
    throw new Error(
      `invalid track '${trackName}': ${key} must be a number per ${section}, got ${typeof value}`,
    );
  }
  assertFiniteNumber(value, key, `track '${trackName}'`, section);
  (track as unknown as Record<string, unknown>)[key] = value;
}

/**
 * integer の optional フィールドを pick する (§5.2.12 renderGroup / §5.2.13 altGroup)
 *
 * 負数と 0 は仕様が禁じていないため受理し、整数性だけを検証する。
 */
function pickOptionalInteger(
  obj: Record<string, unknown>,
  key: string,
  section: string,
  track: CatalogTrack,
  trackName: string,
): void {
  pickOptionalNumber(obj, key, section, track, trackName);
  const value = (track as unknown as Record<string, unknown>)[key];
  if (typeof value === "number" && !Number.isInteger(value)) {
    throw new Error(
      `invalid track '${trackName}': ${key} must be an integer per ${section}, got ${String(value)}`,
    );
  }
}

function pickOptionalString(
  obj: Record<string, unknown>,
  key: string,
  section: string,
  track: CatalogTrack,
  trackName: string,
): void {
  if (!(key in obj)) return;
  const value = obj[key];
  if (typeof value !== "string") {
    throw new Error(
      `invalid track '${trackName}': ${key} must be a string per ${section}, got ${typeof value}`,
    );
  }
  (track as unknown as Record<string, unknown>)[key] = value;
}

function validateBuffers(value: unknown, trackName: string): Buffers {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(
      `invalid track '${trackName}': buffers must be an object per §5.2.10, got ${
        value === null ? "null" : Array.isArray(value) ? "array" : typeof value
      }`,
    );
  }
  const obj = value as Record<string, unknown>;
  const buffers: Buffers = {};
  for (const key of ["target", "min", "max"] as const) {
    if (key in obj) {
      const v = obj[key];
      if (typeof v !== "number") {
        throw new Error(
          `invalid track '${trackName}': buffers.${key} must be a number per §5.2.10, got ${typeof v}`,
        );
      }
      assertFiniteNumber(v, `buffers.${key}`, `track '${trackName}'`, "§5.2.10");
      buffers[key] = v;
    }
  }
  // §5.2.10: Unknown keys in the target buffer object MUST be ignored → 未知キーは無視
  return buffers;
}

function validateAccessibility(value: unknown, trackName: string): AccessibilityDescriptor[] {
  if (!Array.isArray(value)) {
    throw new Error(
      `invalid track '${trackName}': accessibility must be an array per §5.2.44, got ${typeof value}`,
    );
  }
  return value.map((entry, i) => {
    if (typeof entry !== "object" || entry === null) {
      throw new Error(
        `invalid track '${trackName}': accessibility[${i}] must be an object per §5.2.44, got ${
          entry === null ? "null" : typeof entry
        }`,
      );
    }
    const obj = entry as Record<string, unknown>;
    const scheme = obj["scheme"];
    const v = obj["value"];
    if (typeof scheme !== "string") {
      throw new Error(
        `invalid track '${trackName}': accessibility[${i}].scheme must be a string per §5.2.44, got ${typeof scheme}`,
      );
    }
    if (typeof v !== "string") {
      throw new Error(
        `invalid track '${trackName}': accessibility[${i}].value must be a string per §5.2.44, got ${typeof v}`,
      );
    }
    return { scheme, value: v };
  });
}

/**
 * MediaTimelineTemplate を検証する (draft-ietf-moq-msf-02 §5.2.16 / §7.4.1)
 *
 * §7.4.1: 6 要素 JSON Array、各要素の型と順序は固定。
 * Location 要素は 2 要素配列で、JSON wire では number、`CatalogTrack.template` の内部表現では
 * bigint である。どちらも precision loss を検出する。decode だけでなく、encode が template を
 * JSON の形へ変換する前の確認からも呼ばれる (壊れた形を読んで TypeError にしないため)。
 */
export function validateMediaTimelineTemplate(
  value: unknown,
  trackName: string,
): MediaTimelineTemplate {
  if (!Array.isArray(value) || value.length !== 6) {
    throw new Error(
      `invalid track '${trackName}': template must be a 6-element array per §7.4.1, got ${
        Array.isArray(value) ? `array of length ${value.length}` : typeof value
      }`,
    );
  }

  const startMediaTime = assertTemplateNumber(value[0], trackName, "startMediaTime");
  const deltaMediaTime = assertTemplateNumber(value[1], trackName, "deltaMediaTime");
  const startLocation = assertTemplateLocation(value[2], trackName, "startLocation");
  const deltaLocation = assertTemplateLocation(value[3], trackName, "deltaLocation");
  const startWallclock = assertTemplateNumber(value[4], trackName, "startWallclock");
  const deltaWallclock = assertTemplateNumber(value[5], trackName, "deltaWallclock");

  return [
    startMediaTime,
    deltaMediaTime,
    startLocation,
    deltaLocation,
    startWallclock,
    deltaWallclock,
  ] as const;
}

function assertTemplateNumber(value: unknown, trackName: string, field: string): number {
  if (typeof value !== "number") {
    throw new Error(
      `invalid track '${trackName}': template ${field} must be a number per §7.4.1, got ${typeof value}`,
    );
  }
  assertFiniteNumber(value, `template ${field}`, `track '${trackName}'`, "§7.4.1");
  return value;
}

function assertTemplateLocation(
  value: unknown,
  trackName: string,
  field: string,
): readonly [bigint, bigint] {
  if (!Array.isArray(value) || value.length !== 2) {
    throw new Error(
      `invalid track '${trackName}': template ${field} must be a 2-element array per §7.4.1, got ${
        Array.isArray(value) ? `array of length ${value.length}` : typeof value
      }`,
    );
  }
  const groupId = toTemplateLocationBigInt(value[0], trackName, `${field}[0]`);
  const objectId = toTemplateLocationBigInt(value[1], trackName, `${field}[1]`);
  return [groupId, objectId] as const;
}

/**
 * template の Location 要素を bigint にする
 *
 * `CatalogTrack.template` は内部表現で bigint を、JSON wire では number を持つ (§7.4.1)。
 * decode は JSON しか渡さないが、encode は内部表現を `validateMediaTimelineTemplate` に渡して
 * から number へ変換するため、bigint は JSON 安全範囲 (負値でない / `Number.MAX_SAFE_INTEGER`
 * 以下) だけを確認してそのまま通す。範囲外は変換すると自分の decode が拒否する値になる。
 */
function toTemplateLocationBigInt(value: unknown, trackName: string, field: string): bigint {
  const context = `track '${trackName}'`;
  if (typeof value === "bigint") {
    assertJsonSafeBigInt(value, `template ${field}`, context);
    return value;
  }
  return toMsfLocationBigInt(value, `template ${field}`, context);
}
