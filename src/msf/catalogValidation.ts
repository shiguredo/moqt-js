/**
 * Catalog メッセージの検証 (draft-ietf-moq-msf-02 §5.1 / §5.2)
 *
 * root level (version / tracks / isComplete / generatedAt / publishTracks /
 * initDataList) と track 単体の MUST / MUST NOT を検証する。track の各フィールド
 * 検証は catalogTrackValidation に委譲する。検証違反は plain `Error` で throw する。
 *
 * 参照: draft-ietf-moq-msf-02
 */

import {
  assertCatalogNamespace,
  assertCatalogTrackName,
  buildValidatedCatalogTrack,
} from "./catalogTrackValidation";
import { assertFiniteNumber } from "./json";
import { setOwnField } from "./ownFields";
import { MSF_KNOWN_VERSIONS, MSF_PACKAGING_VALUES } from "./version";
import type { MsfVersion, PackagingType } from "./version";
import type { Buffers } from "./types";
import type {
  Catalog,
  CatalogTrack,
  InitDataEntry,
  PublishTrack,
  RemoveTrack,
  UpdateTrack,
  ValidationContext,
} from "./types";

// =============================================================================
// Catalog 検証
// =============================================================================

/**
 * catalog 検証の呼び出し側が指定する追加の文脈
 */
export interface ValidateCatalogOptions {
  /**
   * 検証へ渡す track の packaging と、呼び出し側が保持している元の packaging の対応
   *
   * 呼び出し側が packaging を別の値に置き換えて共通検証へ渡す場合に、配列の同じ index に
   * 元の packaging を渡す。置き換えない track では同じ値または undefined を渡してよい。
   * 例えば CMSF の locmaf を MSF の loc として検証するとき、locmaf の track の index に
   * "locmaf" を渡す (draft-einarsson-moq-locmaf-02 §5 / draft-ietf-moq-msf-02 §5.2.4.1)。
   * 省略した index は置き換え後の packaging をそのまま使う。仕様の節番号と要件は将来の版で
   * 変わり得る。
   */
  originalPackaging?: {
    tracks?: ReadonlyArray<string | undefined>;
    publishTracks?: ReadonlyArray<string | undefined>;
  };
}

/**
 * unknown 値を `Catalog` として検証して返す (draft-ietf-moq-msf-02 §5.1)
 *
 * §5: A parser MUST ignore fields it does not understand.
 * 未知フィールド (root level) は検証しないが §5.4 の変数置換と再 encode のために保持する。
 *
 * MUST 違反、および initRef の参照切れ (§5.2.14 の厳格化) で throw する。
 * `Error` メッセージは「先頭小文字、末尾ピリオドなし、期待値と実際値を含む」方針に従う。
 *
 * @param value - 検証する JSON 値
 * @param options - 検証のために packaging を置き換えたときの元の packaging
 */
export function validateCatalog(value: unknown, options?: ValidateCatalogOptions): Catalog {
  if (typeof value !== "object" || value === null) {
    throw new Error(
      `invalid catalog: expected object at root, got ${value === null ? "null" : typeof value}`,
    );
  }
  const obj = value as Record<string, unknown>;

  // §5.1.1 version: MSF_KNOWN_VERSIONS に含まれること
  const version = obj["version"];
  if (typeof version !== "string") {
    throw new Error(
      `invalid catalog: version must be a string per §5.1.1, got ${
        version === undefined ? "undefined" : typeof version
      }`,
    );
  }
  if (!MSF_KNOWN_VERSIONS.has(version as MsfVersion)) {
    const expected = Array.from(MSF_KNOWN_VERSIONS).join(", ");
    throw new Error(
      `invalid catalog: unsupported MSF version '${version}', expected one of [${expected}]`,
    );
  }

  // §5.1.4 tracks: Array MUST
  const tracksRaw = obj["tracks"];
  if (!Array.isArray(tracksRaw)) {
    throw new Error(
      `invalid catalog: tracks must be an array per §5.1.4, got ${
        tracksRaw === undefined ? "undefined" : typeof tracksRaw
      }`,
    );
  }

  // §5.1.3 isComplete: false 値は MUST NOT include 違反
  let isComplete: true | undefined;
  if ("isComplete" in obj) {
    if (obj["isComplete"] === true) {
      isComplete = true;
    } else {
      throw new Error(
        `invalid catalog: isComplete must not be included if false per §5.1.3, got ${String(
          obj["isComplete"],
        )}`,
      );
    }
  }

  // §5.1.2 generatedAt: optional number
  let generatedAt: number | undefined;
  if ("generatedAt" in obj) {
    const value = obj["generatedAt"];
    if (typeof value !== "number") {
      throw new Error(
        `invalid catalog: generatedAt must be a number per §5.1.2, got ${typeof value}`,
      );
    }
    // JSON.parse は桁あふれした数値リテラル (1e999) を Infinity にする。有限でない値は
    // 再 encode で null になり自分で decode できなくなるため、受理しない
    assertFiniteNumber(value, "generatedAt", "catalog", "§5.1.2");
    generatedAt = value;
  }

  // tracks 配列内の各エントリを検証
  const originalTrackPackaging = options?.originalPackaging?.tracks;
  const tracks: CatalogTrack[] = tracksRaw.map((track, index) => {
    const originalPackaging = originalTrackPackaging?.[index];
    return validateCatalogTrack(track, {
      source: "root",
      ...(originalPackaging === undefined ? {} : { originalPackaging }),
    });
  });

  // §5.1.5 publishTracks: optional Array
  let publishTracks: PublishTrack[] | undefined;
  if ("publishTracks" in obj) {
    const value = obj["publishTracks"];
    if (!Array.isArray(value)) {
      throw new Error(
        `invalid catalog: publishTracks must be an array per §5.1.5, got ${typeof value}`,
      );
    }
    const originalPublishTrackPackaging = options?.originalPackaging?.publishTracks;
    publishTracks = value.map((track, index) => {
      const originalPackaging = originalPublishTrackPackaging?.[index];
      return validateCatalogTrack(track, {
        source: "publishTracks",
        ...(originalPackaging === undefined ? {} : { originalPackaging }),
      });
    });
  }

  // 2 配列を揃えてから §5.2.3 の uniqueness を 1 回だけ検証する。
  // 配列を揃える都合上、tracks 内の重複より publishTracks の型違反が先に
  // 報告される入力がある (検証順の意図的な変更)。
  assertTrackNameUnique(tracks, publishTracks);

  // §5.1.7 initDataList: optional Array、id は配列内 unique
  let initDataList: InitDataEntry[] | undefined;
  if ("initDataList" in obj) {
    const value = obj["initDataList"];
    if (!Array.isArray(value)) {
      throw new Error(
        `invalid catalog: initDataList must be an array per §5.1.7, got ${typeof value}`,
      );
    }
    initDataList = value.map((entry, i) => validateInitDataEntry(entry, i));
    const ids = new Set<string>();
    for (const entry of initDataList) {
      if (ids.has(entry.id)) {
        throw new Error(
          `invalid catalog: duplicate initDataList id '${entry.id}', ids must be unique within the catalog per §5.1.7`,
        );
      }
      ids.add(entry.id);
    }
  }

  // §5.2.15: depends の参照先の解決を検証する
  assertDependsResolvable(tracks, publishTracks);

  // §5.2.45: altGroup 内の accessibleWindowTime の一致を検証する
  assertAccessibleWindowConsistent(tracks, publishTracks);

  // §5.2.9 / §5.2.10: render group / alternate group 内の targetLatency と buffers の一致
  assertGroupFieldsConsistent(tracks, publishTracks);

  // §5.2.14 / §5.1.7: initRef の参照先の存在を検証する (詳細は関数 JSDoc)
  assertInitRefResolvable(tracks, publishTracks, initDataList);

  // §5 parser MUST ignore unknown fields → 検証はしないが保持する（§5.4 Variable Substitution 対象）
  const catalog: Catalog = { version: version as MsfVersion, tracks };
  if (generatedAt !== undefined) catalog.generatedAt = generatedAt;
  if (isComplete !== undefined) catalog.isComplete = isComplete;
  if (publishTracks !== undefined) catalog.publishTracks = publishTracks;
  if (initDataList !== undefined) catalog.initDataList = initDataList;
  // root level の未知フィールドを保持する（既知 6 key 以外）
  const catalogRecord = catalog as unknown as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!KNOWN_CATALOG_ROOT_FIELDS.has(key)) {
      setOwnField(catalogRecord, key, obj[key]);
    }
  }
  return catalog;
}

/**
 * tracks と publishTracks をまとめて `(name, namespace)` タプル uniqueness を検証する。
 * (draft-ietf-moq-msf-02 §5.2.3)
 *
 * §5.2.3: "Within the catalog, track names MUST be unique per namespace."
 * 「Within the catalog」は両配列を含むため、配列をまたぐ重複も拒否する
 * (従来の「subscribe 用 track と publish 用 track の同名共存」は受理されなくなる)。
 *
 * catalogNamespace を渡さない文脈 (parse 時) では、namespace 未指定 (undefined) の
 * エントリは「同じく namespace 未指定の他エントリ」とのみ衝突判定する
 * (両方未指定なら catalog-level namespace inherit で同一とみなされる)。
 * catalog namespace が既知の文脈 (catalog delta の適用) では catalogNamespace を渡し、
 * §5.2.2 の継承を解決した値で比較する。
 * 違反した track がどちらの配列に由来するかをエラー文言に含める。
 */
export function assertTrackNameUnique<T extends Pick<CatalogTrack, "name" | "namespace">>(
  tracks: readonly T[],
  publishTracks: readonly T[] | undefined,
  catalogNamespace?: string,
): void {
  // namespace を持つ track と持たない track を別容器で管理することで、
  // 文字列連結による衝突 (例: namespace="a b" name="c" と namespace="a" name="b c") を防ぐ。
  const seenWithNs = new Map<string, Set<string>>();
  const seenWithoutNs = new Set<string>();
  const check = (track: T, arrayName: "tracks" | "publishTracks"): void => {
    // §5.2.2: namespace 未指定は catalog namespace を継承する。delta のように
    // catalog namespace が既知の文脈では解決後の値で比較する
    const namespace = track.namespace ?? catalogNamespace;
    if (namespace === undefined) {
      if (seenWithoutNs.has(track.name)) {
        throw new Error(
          `invalid catalog: duplicate track name '${track.name}' under namespace (no namespace) in ${arrayName} per §5.2.3`,
        );
      }
      seenWithoutNs.add(track.name);
    } else {
      let names = seenWithNs.get(namespace);
      if (names === undefined) {
        names = new Set<string>();
        seenWithNs.set(namespace, names);
      }
      if (names.has(track.name)) {
        throw new Error(
          `invalid catalog: duplicate track name '${track.name}' under namespace '${namespace}' in ${arrayName} per §5.2.3`,
        );
      }
      names.add(track.name);
    }
  };
  for (const track of tracks) {
    check(track, "tracks");
  }
  for (const track of publishTracks ?? []) {
    check(track, "publishTracks");
  }
}

/**
 * 同じ render group / alternate group の track が同じ targetLatency と buffers を持つことを
 * 検証する (draft-02 §5.2.9 / §5.2.10)
 *
 * §5.2.9: All tracks belonging to the same render group MUST have identical target latencies.
 * All tracks belonging to the same alternate group MUST have identical target latencies.
 * §5.2.10: 同じ文面が target buffers にも適用される。
 *
 * 両節とも "If isLive is false, this field MUST be ignored" と定めるため、isLive が true の
 * track だけを比較する。フィールドを持たない track は「プレイヤーが値を選んでよい」ため、
 * 定義済みの値どうしだけを比較する (未定義と値ありの併存は拒否しない)。
 *
 * @throws Error 同じ group で定義済みの値が異なるとき
 */
export function assertGroupFieldsConsistent(
  tracks: readonly CatalogTrack[],
  publishTracks: readonly CatalogTrack[] | undefined,
): void {
  for (const field of ["renderGroup", "altGroup"] as const) {
    const seen = new Map<
      number,
      { targetLatency: number | undefined; buffers: Buffers | undefined }
    >();
    for (const track of [...tracks, ...(publishTracks ?? [])]) {
      if (!track.isLive) {
        continue;
      }
      const group = track[field];
      if (group === undefined) {
        continue;
      }
      const previous = seen.get(group);
      if (previous === undefined) {
        seen.set(group, { targetLatency: track.targetLatency, buffers: track.buffers });
        continue;
      }
      if (
        track.targetLatency !== undefined &&
        previous.targetLatency !== undefined &&
        track.targetLatency !== previous.targetLatency
      ) {
        throw new Error(
          `invalid catalog: tracks in ${field} ${group} must have identical targetLatency per §5.2.9`,
        );
      }
      if (
        track.buffers !== undefined &&
        previous.buffers !== undefined &&
        !sameBuffers(track.buffers, previous.buffers)
      ) {
        throw new Error(
          `invalid catalog: tracks in ${field} ${group} must have identical buffers per §5.2.10`,
        );
      }
      if (track.targetLatency !== undefined) {
        previous.targetLatency = track.targetLatency;
      }
      if (track.buffers !== undefined) {
        previous.buffers = track.buffers;
      }
    }
  }
}

/**
 * 2 つの buffers が同じ値かを判定する
 *
 * Keys are optional のため、未定義のキーどうしを等しいものとして比較する。
 */
function sameBuffers(left: Buffers, right: Buffers): boolean {
  return left.target === right.target && left.min === right.min && left.max === right.max;
}

/**
 * alternate group 内の accessibleWindowTime が一致することを検証する (draft-02 §5.2.45)
 *
 * §5.2.45: Tracks assigned to the same alternate group MUST carry the same
 * accessibleWindowTime value.
 *
 * @throws Error 同じ altGroup で値が異なるとき
 */
export function assertAccessibleWindowConsistent(
  tracks: readonly CatalogTrack[],
  publishTracks: readonly CatalogTrack[] | undefined,
): void {
  const seen = new Map<number, number | undefined>();
  for (const track of [...tracks, ...(publishTracks ?? [])]) {
    if (track.altGroup === undefined) {
      continue;
    }
    if (seen.has(track.altGroup)) {
      if (seen.get(track.altGroup) !== track.accessibleWindowTime) {
        throw new Error(
          `invalid catalog: tracks in altGroup ${track.altGroup} must carry the same accessibleWindowTime per §5.2.45`,
        );
      }
      continue;
    }
    seen.set(track.altGroup, track.accessibleWindowTime);
  }
}

/**
 * depends の参照先が catalog 内で解決することを検証する (draft-02 §5.2.15)
 *
 * §5.2.15: Each String element MUST match the Track Name of exactly one other track object
 * in the catalog. Each Number element MUST match the renderGroup identifier of exactly one
 * renderGroup in the catalog. A catalog in which a dependency does not resolve is invalid.
 *
 * 自 track への依存は「other track object」ではないため解決とみなさない。同じ Track Name を
 * 持つ track が複数ある場合は、どれを指すか一意に決まらないため catalog を invalid にする。
 * §5.4 の変数 (`%name%`) を含む要素は置換前で参照先を判定できないため対象外にする。
 *
 * @throws Error 解決しない depends を持つ track があるとき
 */
export function assertDependsResolvable(
  tracks: readonly CatalogTrack[],
  publishTracks: readonly CatalogTrack[] | undefined,
): void {
  const all: readonly CatalogTrack[] = [...tracks, ...(publishTracks ?? [])];
  const renderGroups = new Set<number>();
  for (const track of all) {
    if (track.renderGroup !== undefined) {
      renderGroups.add(track.renderGroup);
    }
  }
  for (const track of all) {
    if (track.depends === undefined) {
      continue;
    }
    for (const dependency of track.depends) {
      if (typeof dependency === "number") {
        if (!renderGroups.has(dependency)) {
          throw new Error(
            `invalid catalog: track '${track.name}' depends on renderGroup ${dependency}, which no track declares per §5.2.15`,
          );
        }
        continue;
      }
      if (dependency.includes("%")) {
        // 変数置換前で参照先を判定できない
        continue;
      }
      const matches = all.filter((other) => other !== track && other.name === dependency).length;
      if (matches !== 1) {
        throw new Error(
          `invalid catalog: track '${track.name}' depends on track name '${dependency}', which matches ${matches} other tracks per §5.2.15`,
        );
      }
    }
  }

  // §7.2: renderGroup の全 track が media timeline にあるなら renderGroup を MUST 参照し、
  // 個別 Track Name を MUST NOT 参照する。全体一致 / 部分一致の判定は catalog だけでは
  // 決まらないため、同じ renderGroup を group 参照と個別参照の両方で指す組み合わせだけを拒否する
  for (const track of all) {
    if (track.depends === undefined) {
      continue;
    }
    for (const dependency of track.depends) {
      if (typeof dependency !== "number") {
        continue;
      }
      const members = new Set(
        all.filter((other) => other.renderGroup === dependency).map((other) => other.name),
      );
      for (const name of track.depends) {
        if (typeof name === "string" && members.has(name)) {
          throw new Error(
            `invalid catalog: track '${track.name}' must not depend on both renderGroup ${dependency} and its member track '${name}' per §7.2`,
          );
        }
      }
    }
  }
}

/**
 * Event Timeline の index が media timeline track を参照する場合の depends を検証する
 * (draft-02 §8.3)
 *
 * §8.3: イベントの index が media timeline track を参照する場合、その event timeline track は
 * 参照先の media timeline track を `depends` に列挙する MUST。
 *
 * catalog 単体では payload の index を見られないため、payload を解釈した後でこの関数を呼ぶ。
 *
 * @param track - event timeline の track
 * @param entries - decode した Event Timeline のエントリ
 * @throws Error depends を持たない track に media timeline 参照の index があるとき
 */
export function assertEventTimelineDepends(
  track: CatalogTrack,
  entries: readonly {
    readonly T?: number;
    readonly L?: readonly [bigint, bigint];
    readonly M?: number;
  }[],
): void {
  if (track.packaging !== "eventtimeline") {
    return;
  }
  // index が Location を参照するエントリが無ければ depends は不要
  if (!entries.some((entry) => entry.L !== undefined)) {
    return;
  }
  if (track.depends === undefined || track.depends.length === 0) {
    throw new Error(
      `invalid track '${track.name}': eventtimeline with location index must include depends per §8.3`,
    );
  }
}

/**
 * initRef の参照先が initDataList に存在することを検証する。
 *
 * draft-ietf-moq-msf-02 §5.2.14 (initRef) は initDataList (§5.1.7) のエントリを
 * 参照する。参照先の存在は MUST とは定められていないが、参照切れの Catalog は
 * 復号器の初期化に失敗するため、早期に拒否する (本ライブラリの厳格化)。
 * 参照先の有無だけを見て type は問わない。
 *
 * §5.4 の変数 (%name%) を含む値は置換前であり参照先を判定できないため対象外とする。
 * initDataList の id 自体が変数を含む場合も同様に判定できないため、検証しない。この対象外条件は
 * 置換前の呼び出し (validateCatalog / applyCatalogDelta) のためのものであり、置換後の呼び出し
 * (resolveCatalogVariables) では置換が literal な `%` を reject するため `%` は残り得ず、
 * 条件は働かない。
 */
export function assertInitRefResolvable(
  tracks: readonly CatalogTrack[],
  publishTracks: readonly CatalogTrack[] | undefined,
  initDataList: readonly InitDataEntry[] | undefined,
): void {
  const entries = initDataList ?? [];
  if (entries.some((entry) => entry.id.includes("%"))) {
    return;
  }
  const ids = new Set(entries.map((entry) => entry.id));
  for (const track of [...tracks, ...(publishTracks ?? [])]) {
    const initRef: unknown = track.initRef;
    // 型 (§5.2.14 の string) の検証は decode 側の責務。置換後の呼び出しでは JavaScript から
    // 組み立てた Catalog も渡り得るため、initRef の型が崩れていても TypeError を出さずに
    // 無視する (initDataList の id は文字列前提のままで、崩れていれば TypeError になる)
    if (typeof initRef !== "string") continue;
    if (initRef.includes("%")) {
      continue;
    }
    if (!ids.has(initRef)) {
      throw new Error(
        `invalid catalog: track '${track.name}' has initRef '${initRef}' not present in initDataList per §5.2.14`,
      );
    }
  }
}

/**
 * `RemoveTrack` を検証する (draft-ietf-moq-msf-02 §5.1.6 "remove")
 *
 * §5.1.6: MUST include a Track Name, MAY include a Track Namespace,
 * MUST NOT hold any other fields.
 */
export function validateRemoveTrack(
  value: unknown,
  opIndex: number,
  trackIndex: number,
): RemoveTrack {
  if (typeof value !== "object" || value === null) {
    throw new Error(
      `invalid remove track at op[${opIndex}].tracks[${trackIndex}]: expected object, got ${
        value === null ? "null" : typeof value
      }`,
    );
  }
  const obj = value as Record<string, unknown>;

  const name = obj["name"];
  if (typeof name !== "string") {
    throw new Error(
      `invalid remove track at op[${opIndex}].tracks[${trackIndex}]: name must be a string per §5.1.6, got ${typeof name}`,
    );
  }

  // §5.2.3 / §5.2.2: name と namespace は catalog の他の経路と同じ規則で検証する
  assertCatalogTrackName(name, "remove track");
  const result: RemoveTrack = { name };

  if ("namespace" in obj) {
    const namespace = obj["namespace"];
    if (typeof namespace !== "string") {
      throw new Error(
        `invalid remove track at op[${opIndex}].tracks[${trackIndex}]: namespace must be a string per §5.1.6, got ${typeof namespace}`,
      );
    }
    assertCatalogNamespace(namespace, "remove track");
    result.namespace = namespace;
  }

  // §5.1.6: MUST NOT hold any other fields
  for (const key of Object.keys(obj)) {
    if (key !== "name" && key !== "namespace") {
      throw new Error(
        `invalid remove track at op[${opIndex}].tracks[${trackIndex}]: unexpected field '${key}', remove tracks accept only name and namespace per §5.1.6`,
      );
    }
  }

  return result;
}

/**
 * `InitDataEntry` を検証する (draft-ietf-moq-msf-02 §5.1.7)
 */
function validateInitDataEntry(value: unknown, index: number): InitDataEntry {
  if (typeof value !== "object" || value === null) {
    throw new Error(
      `invalid initDataList entry at index ${index}: expected object, got ${
        value === null ? "null" : typeof value
      }`,
    );
  }
  const obj = value as Record<string, unknown>;
  const id = obj["id"];
  const type = obj["type"];
  const data = obj["data"];
  if (typeof id !== "string") {
    throw new Error(
      `invalid initDataList entry at index ${index}: id must be a string per §5.1.7, got ${typeof id}`,
    );
  }
  if (typeof type !== "string") {
    throw new Error(
      `invalid initDataList entry at index ${index}: type must be a string per §5.1.7, got ${typeof type}`,
    );
  }
  // §5.1.7 Table 3: this version defines inline / track-property / object-property only
  if (type !== "inline" && type !== "track-property" && type !== "object-property") {
    throw new Error(
      `invalid initDataList entry at index ${index}: type '${type}' is not defined in Table 3 per §5.1.7`,
    );
  }
  if (id.length === 0) {
    throw new Error(
      `invalid initDataList entry at index ${index}: id must not be empty per §5.1.7`,
    );
  }
  if (typeof data !== "string") {
    throw new Error(
      `invalid initDataList entry at index ${index}: data must be a string per §5.1.7, got ${typeof data}`,
    );
  }
  // §5.1.7 Table 3: property 型の data は property type の hex 表記 (0x 接頭辞は任意)
  if (type !== "inline" && !/^(0x)?[0-9a-fA-F]{1,8}$/.test(data)) {
    throw new Error(
      `invalid initDataList entry at index ${index}: data '${data}' must be a property type in hex notation per §5.1.7`,
    );
  }
  return { id, type, data };
}

/**
 * unknown 値を `CatalogTrack` として検証して返す (draft-ietf-moq-msf-02 §5.2)
 *
 * `ctx.source` により validation rule を切り替える:
 * - `clone`: parentName MUST、parentNamespace MAY、それ以外の通常 track 必須 (name) を維持
 * - `add`: 通常の必須 (name, packaging, isLive) を検証、parentName / parentNamespace は禁止
 * - `root` / `publishTracks`: 通常の必須を検証、parentName / parentNamespace は禁止
 * - `publishTracks`: 通常の必須を検証する (connectionURI は Track Object のフィールドであり、
 *   どの source でも受理する)
 *
 * その他の MUST / MUST NOT (eventType / template / buffers / encryption / mimeType 等)
 * は ctx 共通で検証する。
 *
 * §5: A parser MUST ignore fields it does not understand. → 本実装は「ignore」を
 * 「検証はしないが保持する」と解釈し、track 直下の未知フィールドを §5.4 の変数置換と
 * 再 encode のために保持する (buffers 内の未知キーは §5.2.10 の MUST により無視するため保持しない)。
 */
export function validateCatalogTrack(value: unknown, ctx: ValidationContext): CatalogTrack {
  if (typeof value !== "object" || value === null) {
    throw new Error(
      `invalid track: expected object, got ${value === null ? "null" : typeof value}`,
    );
  }
  const obj = value as Record<string, unknown>;

  // clone operation は parent 由来の属性継承を前提にしているため、name 以外の必須を緩める。
  if (ctx.source === "clone") {
    return validateCloneCatalogTrack(obj);
  }

  // 通常 track の必須フィールド
  const nameRaw = obj["name"];
  if (typeof nameRaw !== "string") {
    throw new Error(`invalid track: name must be a string per §5.2.3, got ${typeof nameRaw}`);
  }
  const name: string = nameRaw;
  assertCatalogTrackName(name, "track");

  const packagingRaw = obj["packaging"];
  if (typeof packagingRaw !== "string") {
    throw new Error(
      `invalid track '${name}': packaging must be a string per §5.2.4, got ${typeof packagingRaw}`,
    );
  }
  // §5.2.4 Table 5: 表に無い packaging 値は受理しない
  if (!MSF_PACKAGING_VALUES.has(packagingRaw)) {
    throw new Error(
      `invalid track '${name}': packaging '${packagingRaw}' is not defined in Table 5 per §5.2.4`,
    );
  }
  const packaging = packagingRaw as PackagingType;

  const isLiveRaw = obj["isLive"];
  if (typeof isLiveRaw !== "boolean") {
    throw new Error(
      `invalid track '${name}': isLive must be a boolean per §5.2.8, got ${typeof isLiveRaw}`,
    );
  }
  const isLive: boolean = isLiveRaw;

  // parentName / parentNamespace は clone operation 専用 (§5.2.34 / §5.2.35)
  if ("parentName" in obj) {
    throw new Error(
      `invalid track '${name}': parentName must only be included inside a clone operation per §5.2.34`,
    );
  }
  if ("parentNamespace" in obj) {
    throw new Error(
      `invalid track '${name}': parentNamespace must only be included inside a clone operation per §5.2.35`,
    );
  }

  // 共通 MUST / MUST NOT 検証
  return buildValidatedCatalogTrack(obj, name, packaging, isLive, {
    source: ctx.source,
    ...(ctx.originalPackaging === undefined ? {} : { originalPackaging: ctx.originalPackaging }),
  });
}

/**
 * clone operation 内の track を検証する
 * (draft-ietf-moq-msf-02 §5.1.6 "clone" + §5.2.34 / §5.2.35)
 *
 * §5.1.6 "clone": Each track object MUST include a Parent Name field and
 * MAY include a Parent namespace field. The cloned track inherits all
 * attributes from the parent except the Track Name which MUST be new.
 *
 * clone は parent 由来属性を継承するため、packaging / isLive は MUST 解除する
 * (継承される)。name と parentName のみ MUST。
 */
function validateCloneCatalogTrack(obj: Record<string, unknown>): CatalogTrack {
  const name = obj["name"];
  if (typeof name !== "string") {
    throw new Error(`invalid clone track: name must be a string per §5.1.6, got ${typeof name}`);
  }
  assertCatalogTrackName(name, `clone track '${name}'`);
  const parentName = obj["parentName"];
  if (typeof parentName !== "string") {
    throw new Error(
      `invalid clone track '${name}': parentName must be a string per §5.1.6 / §5.2.34, got ${typeof parentName}`,
    );
  }
  assertCatalogTrackName(parentName, `clone track '${name}' parentName`);

  // parentNamespace は MAY (optional)
  let parentNamespace: string | undefined;
  if ("parentNamespace" in obj) {
    const value = obj["parentNamespace"];
    if (typeof value !== "string") {
      throw new Error(
        `invalid clone track '${name}': parentNamespace must be a string per §5.2.35, got ${typeof value}`,
      );
    }
    assertCatalogNamespace(value, `clone track '${name}' parentNamespace`);
    parentNamespace = value;
  }

  // clone では packaging / isLive は不要だが、与えられた場合は型を検証する。
  const packagingRaw = obj["packaging"];
  if (packagingRaw !== undefined && typeof packagingRaw !== "string") {
    throw new Error(
      `invalid clone track '${name}': packaging must be a string when present per §5.2.4, got ${typeof packagingRaw}`,
    );
  }
  const isLiveRaw = obj["isLive"];
  if (isLiveRaw !== undefined && typeof isLiveRaw !== "boolean") {
    throw new Error(
      `invalid clone track '${name}': isLive must be a boolean when present per §5.2.8, got ${typeof isLiveRaw}`,
    );
  }
  const packaging: PackagingType | undefined = packagingRaw as PackagingType | undefined;
  const isLive = isLiveRaw;

  const track = buildValidatedCatalogTrack(obj, name, packaging, isLive, {
    skipPackagingRequiredFields: true,
  });
  track.parentName = parentName;
  if (parentNamespace !== undefined) {
    track.parentNamespace = parentNamespace;
  }
  return track;
}

/**
 * update operation 内の track を検証する
 * (draft-ietf-moq-msf-02 §5.1.6 "update" + §5.2.34 / §5.2.35)
 *
 * §5.1.6 "update": Each track object MUST include a Parent Name field and MAY
 * include a Parent namespace field. Attributes declared in the track object
 * override existing values.
 *
 * `parentName` で対象を特定するため `name` と `packaging` は省略できる
 * (省略した属性は親から継承する)。省略を許す代わりに、合成後の MUST は
 * `applyCatalogDelta` が再検証する。
 */
export function validateUpdateCatalogTrack(value: unknown): UpdateTrack {
  if (typeof value !== "object" || value === null) {
    throw new Error(
      `invalid update track: expected object, got ${value === null ? "null" : typeof value}`,
    );
  }
  const obj = value as Record<string, unknown>;

  const parentName = obj["parentName"];
  if (typeof parentName !== "string") {
    throw new Error(
      `invalid update track: parentName must be a string per §5.1.6 / §5.2.34, got ${typeof parentName}`,
    );
  }
  // §5.2.3: Track Name は空文字列を MUST NOT とする。parentName も Track Name である
  assertCatalogTrackName(parentName, "update track");

  let parentNamespace: string | undefined;
  if ("parentNamespace" in obj) {
    const value = obj["parentNamespace"];
    if (typeof value !== "string") {
      throw new Error(
        `invalid update track '${parentName}': parentNamespace must be a string per §5.2.35, got ${typeof value}`,
      );
    }
    assertCatalogNamespace(value, `update track '${parentName}' parentNamespace`);
    parentNamespace = value;
  }

  // name を宣言した場合だけ Track Name の変更になる。宣言しなければ親の名前を引き継ぐ
  const renames = "name" in obj;
  let newName: string | undefined;
  if (renames) {
    const name = obj["name"];
    if (typeof name !== "string") {
      throw new Error(
        `invalid update track '${parentName}': name must be a string per §5.2.3, got ${typeof name}`,
      );
    }
    assertCatalogTrackName(name, `update track '${parentName}'`);
    newName = name;
  }

  // packaging / isLive は省略できる。宣言された場合だけ型を検証する
  const packagingRaw = obj["packaging"];
  if (packagingRaw !== undefined && typeof packagingRaw !== "string") {
    throw new Error(
      `invalid update track '${parentName}': packaging must be a string when present per §5.2.4, got ${typeof packagingRaw}`,
    );
  }
  const isLiveRaw = obj["isLive"];
  if (isLiveRaw !== undefined && typeof isLiveRaw !== "boolean") {
    throw new Error(
      `invalid update track '${parentName}': isLive must be a boolean when present per §5.2.8, got ${typeof isLiveRaw}`,
    );
  }

  // フィールド単位の検証は clone と同じく共通処理に委ねる。packaging / role / audio codec の
  // 条件付き MUST は親から継承する値で決まるため skip し、applyCatalogDelta が合成後に再検証する。
  // 明示した name は変数参照も含めてそのまま保持する。宣言が無ければ合成時に親の名前を
  // 引き継ぐため、検証用の表示名だけを渡して name は後で取り除く。
  const track = buildValidatedCatalogTrack(
    obj,
    newName ?? parentName,
    packagingRaw as PackagingType | undefined,
    isLiveRaw,
    { skipPackagingRequiredFields: true },
  );
  const update: UpdateTrack = { ...track, parentName };
  if (!renames) {
    // name は親から継承する。仮に詰めた parentName を取り除く
    delete update.name;
  }
  if (parentNamespace !== undefined) {
    update.parentNamespace = parentNamespace;
  }
  return update;
}

/**
 * Catalog root の既知フィールド名（§5.1）。未知フィールド保持・置換時に除外するために使う。
 */
export const KNOWN_CATALOG_ROOT_FIELDS: ReadonlySet<string> = new Set([
  "version",
  "tracks",
  "generatedAt",
  "isComplete",
  "publishTracks",
  "initDataList",
]);

/**
 * CatalogDelta の既知ルートフィールド名（wire 名と内部表現の和集合）。
 *
 * wire 名の `deltaUpdate` 配列は内部で `operations` に読み替えるため、
 * 両方を既知として扱う。`generatedAt` は delta update で必須である (§5.3)。
 *
 * §5.3 はこれ以外の Root Catalog fields を MUST NOT とするため、保持対象の
 * 未知フィールドは無い。集合は「内部表現を wire に漏らさない」用途でだけ使う。
 */
export const KNOWN_CATALOG_DELTA_ROOT_FIELDS: ReadonlySet<string> = new Set([
  "deltaUpdate",
  "operations",
  "generatedAt",
]);
