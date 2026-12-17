/**
 * CMSF catalog の canonical エンコードとフル catalog のデコード
 *
 * draft-ietf-moq-cmsf-01 / draft-ietf-moq-msf-02 §5。MSF の catalog JSON に
 * CMSF の packaging 値 (`cmaf` / `locmaf`) と content protection (§4.1) を加える。
 * MSF の packaging 値集合は変更せず、CMSF 側で別の集合を使う。encode / decode は同じ
 * 検証関数を共有し、CMSF の MUST を二重管理しない。
 */

import { LOCMAF_VERSION } from "../locmaf/constants";
import { KNOWN_CATALOG_ROOT_FIELDS, validateCatalog } from "../msf/catalogValidation";
import { validateMediaTimelineTemplate } from "../msf/catalogTrackValidation";
import { parsePackagingMetadata } from "../msf/version";
import { CMSF_PACKAGING_VALUES } from "./version";
import {
  validateCmsfContentProtections,
  validateCmsfTrackContentProtectionRefIDs,
} from "./contentProtection";
import type { CmsfCatalog, CmsfCatalogTrack } from "./types";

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
 * (draft-ietf-moq-cmsf-01 §5.2 / §5.3) に合わせて tracks より前に置き、initDataList は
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
function assertInitRef(track: Record<string, unknown>, context: string): void {
  if (typeof track["initRef"] !== "string" || track["initRef"].length === 0) {
    throw new Error(
      `invalid CMSF ${context}: a ${String(track["packaging"])} track requires initRef`,
    );
  }
}

/**
 * CMSF の packaging 値ごとの MUST を検証し、MSF 検証用の track を作る
 *
 * `locmaf` は packagingMetadata の version が 0.4 であること、`cmaf` と `locmaf` は
 * initRef を持つことを要求する (draft-einarsson-moq-locmaf-02 §5、
 * draft-ietf-moq-cmsf-01 §3.1)。MSF の track 検証を再利用するため、CMSF の track は
 * packaging を `loc` に置き換えた複製を検証へ渡す。role に依存する MSF の MUST
 * (codec / bitrate / framerate / samplerate / channelConfig) もこの複製で検証される。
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
    assertInitRef(track, context);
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
  } else if (packaging === "cmaf") {
    assertInitRef(track, context);
  }
  if (!CMSF_PACKAGING_VALUES.has(packaging)) {
    // MSF 検証に未知の packaging を渡しても良いが、CMSF 側で明確に拒否する。
    throw new Error(
      `invalid CMSF ${context}: packaging '${packaging}' is not defined in MSF or CMSF`,
    );
  }
  if (packaging === "locmaf" || packaging === "cmaf") {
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
 * CMSF catalog の wire オブジェクトを検証し、CMSF の packaging を保った catalog を返す
 *
 * 検証は MSF の root / track / initDataList の共通検証に委譲する。MSF の検証へは
 * `cmaf` / `locmaf` を `loc` に置き換えた複製を渡すが、返すのは検証前の元の object である。
 * これにより decode の結果は CMSF の packaging と未知の root field を保持し、
 * 入力 object を変更しない。MSF の検証に加えて、root の contentProtections と track の
 * contentProtectionRefIDs を draft-ietf-moq-cmsf-01 §4.1.1 / §4.1.2 で検証する。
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
  // draft-ietf-moq-cmsf-01 §4.1.1: root の contentProtections を検証し、track の
  // contentProtectionRefIDs から参照できる refID の集合を得る。
  const contentProtections = validateCmsfContentProtections(obj);
  const sanitizedTracks: unknown[] = [];
  for (let index = 0; index < tracks.length; index++) {
    const track = tracks[index];
    const name =
      typeof track === "object" &&
      track !== null &&
      typeof (track as Record<string, unknown>)["name"] === "string"
        ? String((track as Record<string, unknown>)["name"])
        : `tracks[${index}]`;
    const trackContext = `track '${name}'`;
    const { sanitized } = sanitizeCmsfTrack(track, trackContext);
    // draft-ietf-moq-cmsf-01 §4.1.2: track の contentProtectionRefIDs を root の
    // contentProtections と照合する。track が object でない場合は MSF の検証が拒否する。
    if (typeof track === "object" && track !== null && !Array.isArray(track)) {
      validateCmsfTrackContentProtectionRefIDs(
        track as Record<string, unknown>,
        trackContext,
        contentProtections,
      );
    }
    sanitizedTracks.push(sanitized);
  }

  const publishTracks = obj["publishTracks"];
  let sanitizedPublishTracks: unknown[] | undefined;
  if (Array.isArray(publishTracks)) {
    sanitizedPublishTracks = [];
    for (let index = 0; index < publishTracks.length; index++) {
      const track = publishTracks[index];
      const name =
        typeof track === "object" &&
        track !== null &&
        typeof (track as Record<string, unknown>)["name"] === "string"
          ? String((track as Record<string, unknown>)["name"])
          : `publishTracks[${index}]`;
      const trackContext = `publish track '${name}'`;
      const { sanitized } = sanitizeCmsfTrack(track, trackContext);
      // draft-ietf-moq-cmsf-01 §4.1.2: publishTracks の track も root の
      // contentProtections を参照する。
      if (typeof track === "object" && track !== null && !Array.isArray(track)) {
        validateCmsfTrackContentProtectionRefIDs(
          track as Record<string, unknown>,
          trackContext,
          contentProtections,
        );
      }
      sanitizedPublishTracks.push(sanitized);
    }
  }

  const sanitized: Record<string, unknown> = { ...obj, tracks: sanitizedTracks };
  if (sanitizedPublishTracks !== undefined) {
    sanitized["publishTracks"] = sanitizedPublishTracks;
  }
  // MSF の root / track / initDataList 検証を再利用する。CMSF の track は packaging を
  // loc に置き換えて渡しているため、ここで initRef の解決や name の一意性も検証される。
  validateCatalog(sanitized);
  return parsed as CmsfCatalog;
}

/**
 * CMSF catalog を JSON バイト列にエンコードする
 *
 * draft-ietf-moq-cmsf-01 §3.5.1 と draft-einarsson-moq-locmaf-02 §5 に従い、
 * MSF catalog の JSON 形式で `packaging: "locmaf"` / `"cmaf"` を運ぶ。locmaf track は
 * `packagingMetadata` に `version=0.4` を持ち、`initRef` で initDataList の
 * CMAF Header を参照しなければならない。入力の catalog は変更しない。
 * contentProtections と track の contentProtectionRefIDs は §4.1.1 / §4.1.2 に従って
 * 検証し、同じ JSON に含める。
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
  validateCmsfCatalogObject(parsed);
  return bytes;
}

/**
 * CMSF のフル catalog を JSON バイト列からデコードする
 *
 * draft-ietf-moq-cmsf-01 §3.5.1 と draft-einarsson-moq-locmaf-02 §5 に従い、MSF catalog の
 * JSON 形式で `packaging: "locmaf"` / `"cmaf"` を運ぶフル catalog を読み取る。検証は
 * encode と同じ `validateCmsfCatalogObject` を通すため、共通フィールド・initRef の解決・
 * name の一意性・depends の解決は MSF と同じ境界で拒否される。contentProtections と track の
 * contentProtectionRefIDs も §4.1.1 / §4.1.2 により検証する。返り値は CMSF の packaging・
 * contentProtections・contentProtectionRefIDs と未知の root field を保持し、入力の JSON から
 * 組み立てた object をそのまま返す。
 *
 * `deltaUpdate` は full catalog と判別するための field であり (§5.1.6)、この関数は full
 * catalog だけを扱うため値の型にかかわらず拒否する。将来 delta update を扱うときは、この
 * field 名と値の型で処理を分岐する。
 *
 * @throws Error 入力が BOM 付き / 不正な UTF-8 / JSON でない、root が object でない、
 *   `deltaUpdate` を持つ、または CMSF catalog の MUST (§4.1 を含む) を満たさない場合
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
