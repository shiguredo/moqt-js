/**
 * Catalog / Catalog Delta の encode / decode (draft-ietf-moq-msf-02 §5.1 / §5.1.6 / §5.3)
 *
 * JSON バイト列と Catalog 型の相互変換を担う。encode / decode の MUST 違反は plain `Error` で
 * throw する (`JSON.stringify` に載せられない値 (template 以外の bigint など) だけは TypeError
 * になる。Catalog の型では表現できない入力である)。
 *
 * 参照: draft-ietf-moq-msf-02
 */

import {
  KNOWN_CATALOG_ROOT_FIELDS,
  validateCatalog,
  validateCatalogTrack,
  validateRemoveTrack,
  validateUpdateCatalogTrack,
} from "./catalogValidation";
import { validateMediaTimelineTemplate } from "./catalogTrackValidation";
import { assertFiniteNumber } from "./json";
import { setOwnField } from "./ownFields";
import { assertVariableReferenceSyntax } from "./variables";
import type {
  Catalog,
  CatalogDelta,
  CatalogDeltaOperation,
  CatalogMessage,
  CatalogTrack,
  RemoveTrack,
  UpdateTrack,
} from "./types";

// =============================================================================
// Catalog encode/decode
// =============================================================================

/**
 * catalog を encode するときの文脈
 *
 * draft-02 §13.2: Publishers MUST NOT include a trackBaseKey in a catalog unless that
 * catalog is encrypted end-to-end such that only authorized subscribers can read it, or is
 * delivered to subscribers over a channel that relays cannot observe.
 *
 * 既定では E2E 暗号化されていないものとして扱い、`trackBaseKey` を持つ track を拒否する。
 * E2E 暗号化された catalog を扱う経路だけ true を渡す。
 */
export interface EncodeCatalogOptions {
  /** catalog が E2E 暗号化されているか (§13.2)。既定 false */
  e2eEncrypted?: boolean;
}

/**
 * フルカタログを JSON バイト列にエンコードする
 *
 * draft-ietf-moq-msf-02 §5.1.7: The Initialization Data List, if present,
 * MUST be located after the tracks array in the root of the JSON catalog.
 *
 * 送る形 (JSON) を `decodeCatalogMessage` に通してから返す。track と root の MUST / 型
 * (§5.1.1 / §5.1.2 / §5.1.3 / §5.1.4 / §5.1.5 / §5.1.7 / §5.2 / §7.2 / §8.3 / §9.4 / §10.4) は
 * decode 側と同じ関数・同じ文言で検証されるため、ライブラリ自身が「自分の
 * `decodeCatalogMessage` で読めない Catalog」を送る経路が残らない (相互接続の相手が拒否する
 * かどうかは、decode が検証する範囲に依存する)。従来 encode できていた違反 Catalog を拒否する
 * 破壊的変更になる。
 *
 * ECMAScript の `JSON.stringify` は object property の挿入順を保持する
 * (V8 / SpiderMonkey / JavaScriptCore の標準動作)。fixed-order object
 * literal で構築することで draft-01 の MUST 順序を守る。
 *
 * draft-ietf-moq-msf-02 §5.4.1: The percent character (%) MUST NOT appear in catalog field
 * values except as part of a variable reference. 送る JSON を parse した値の string について、
 * 変数参照以外の `%` を拒否する。参照は置換せずそのまま送る。object のキーと JSON に出力
 * されない値は検査しない。仕様の節番号と要件は将来の版で変わり得る。
 *
 * フィールド順序: `version → generatedAt → isComplete → tracks → publishTracks → initDataList`
 */
export function encodeCatalog(catalog: Catalog, options?: EncodeCatalogOptions): Uint8Array {
  // 構造の検証を先に通す。壊れた入力に対して trackBaseKey の検査が先に走ると、
  // 本来の型エラーではなく TypeError になってしまう
  const bytes = buildCatalogBytes(catalog);
  if (options?.e2eEncrypted !== true) {
    assertNoTrackBaseKey(catalog.tracks, "catalog");
  }
  return bytes;
}

/**
 * §13.2: E2E 暗号化されていない catalog に trackBaseKey を載せない
 *
 * @param tracks - 検証する track 列
 * @param context - エラーメッセージに出す文脈
 * @throws Error trackBaseKey を持つ track があるとき
 */
function assertNoTrackBaseKey(tracks: readonly CatalogTrack[], context: string): void {
  for (const track of tracks) {
    if (track.trackBaseKey !== undefined) {
      throw new Error(
        `invalid ${context}: track '${track.name}' must not include trackBaseKey unless the catalog is encrypted end-to-end per §13.2`,
      );
    }
  }
}

/**
 * Catalog がそのまま送れるかを検証する
 *
 * `createCatalog` が生成の時点で違反に気づくために使う。検証は `encodeCatalog` と同じ経路
 * (変数参照の構文検査 (§5.4.1) と、作ったバイト列を `decodeCatalogMessage` に通す検証) で
 * 行う。検証だけを行う入口は公開しない (`src/msf.ts` / `src/index.ts` は Catalog / Timeline /
 * fragment の解析 / トラック検索を公開し、内部ヘルパーはモジュール内に留める方針)。
 */
export function assertCatalogEncodable(catalog: Catalog): void {
  buildCatalogBytes(catalog);
}

/**
 * track の数値フィールドが有限数であることを確認する (§5.2)
 *
 * `JSON.stringify` は NaN / ±Infinity を null にするため、wire に載ってからでは
 * 「number でない」としか言えない。非有限数の時点で拒否し、値とフィールド名を示す。
 *
 * @param tracks - 検証する track 列
 * @param context - エラー文言に出す文脈 (`catalog` / `catalog delta`)
 */
function assertFiniteTrackNumbers(tracks: readonly CatalogTrack[], context: string): void {
  // フィールドと根拠の節 (§5.2.x)
  const fields: ReadonlyArray<readonly [string, string]> = [
    ["targetLatency", "§5.2.9"],
    ["renderGroup", "§5.2.12"],
    ["altGroup", "§5.2.13"],
    ["temporalId", "§5.2.17"],
    ["spatialId", "§5.2.18"],
    ["framerate", "§5.2.21"],
    ["timescale", "§5.2.22"],
    ["bitrate", "§5.2.23"],
    ["avgBitrate", "§5.2.24"],
    ["maxGopDuration", "§5.2.25"],
    ["maxGroupDuration", "§5.2.26"],
    ["width", "§5.2.27"],
    ["height", "§5.2.28"],
    ["samplerate", "§5.2.29"],
    ["displayWidth", "§5.2.31"],
    ["displayHeight", "§5.2.32"],
    ["trackDuration", "§5.2.36"],
  ];
  for (const track of tracks) {
    // object でない要素は既存の検証経路 (decode と同じ文言) に任せる
    if (typeof track !== "object" || track === null) continue;
    const record = track as unknown as Record<string, unknown>;
    const trackContext = `track '${track.name}' (${context})`;
    for (const [field, section] of fields) {
      const value = record[field];
      if (typeof value === "number") {
        assertFiniteNumber(value, field, trackContext, section);
      }
    }
    // §5.2.10: buffers の各値も有限数
    const buffers = record["buffers"];
    if (typeof buffers === "object" && buffers !== null) {
      const buffersRecord = buffers as Record<string, unknown>;
      for (const field of ["target", "min", "max"] as const) {
        const value = buffersRecord[field];
        if (typeof value === "number") {
          assertFiniteNumber(value, `buffers.${field}`, trackContext, "§5.2.10");
        }
      }
    }
  }
}

/**
 * Catalog を wire のバイト列にする
 *
 * 検証は内部表現ではなく、実際に送る JSON に対して行う。`JSON.stringify` は toJSON と getter を
 * 呼び、非有限数を null にし、値が undefined のプロパティを落とし、疎配列の穴を null にする。
 * 内部表現をそのまま検証すると、これらの変換の分だけ「検証した値」と「送る値」がずれる。
 * 作ったバイト列をそのまま `decodeCatalogMessage` に通すことで、検証対象と送る対象を一致させる。
 *
 * 変数参照の構文検査 (§5.4.1) も、作った JSON を parse した値の string に対して行う。
 * decode が未知フィールドを正規化するより前に見るため、出力に含まれる未知フィールドや
 * 入れ子の値も検査でき、toJSON で変換された後の実際に送る値と検査対象が一致する。
 *
 * JSON に出せない値 (template 以外の bigint、循環参照) は `JSON.stringify` が TypeError になる
 * (Catalog の型では表現できない入力であり、本関数では塞がない)。
 */
function buildCatalogBytes(catalog: Catalog): Uint8Array {
  // §5.1.2 / §5.2: 非有限数は JSON で null になり、wire では number でなくなる。送る前に拒否する
  if (typeof catalog.generatedAt === "number") {
    assertFiniteNumber(catalog.generatedAt, "generatedAt", "catalog", "§5.1.2");
  }
  // 配列でない tracks / publishTracks は既存の検証経路 (decode と同じ文言) に任せる
  if (Array.isArray(catalog.tracks)) {
    assertFiniteTrackNumbers(catalog.tracks, "catalog");
  }
  if (Array.isArray(catalog.publishTracks)) {
    assertFiniteTrackNumbers(catalog.publishTracks, "catalog");
  }

  // fixed-order object literal で挿入順を保証する。
  // §5.1.7 「MUST be located after the tracks array」を守るため、initDataList を tracks より後に置く。
  // 各 optional フィールドは undefined を保持しない。
  // template の Location は内部 bigint だが JSON.stringify は bigint を扱えないため、
  // serialize 時に number へ変換する (decode 側で bigint に戻す)。
  const catalogRecord = catalog as unknown as Record<string, unknown>;
  const obj: Record<string, unknown> = {};
  obj["version"] = catalog.version;
  if (catalog.generatedAt !== undefined) {
    obj["generatedAt"] = catalog.generatedAt;
  }
  // §5.1.3: isComplete は own で enumerable なプロパティのときだけ wire に載せる (`JSON.stringify`
  // が読む値と同じ基準)。getter を 2 回読まないよう、値は 1 回だけ読む。`JSON.stringify` が
  // 出力しない値 (undefined / 関数 / シンボル / `toJSON` が undefined を返す値) は載らず、
  // 載った値が true 以外 (false / 非 boolean) なら自己 decode が decode と同じ文言で拒否する。
  const isComplete = catalog.isComplete;
  if (Object.keys(catalog).includes("isComplete") && isComplete !== undefined) {
    obj["isComplete"] = isComplete;
  }
  obj["tracks"] = serializeTracksForJson(catalog.tracks);
  if (catalog.publishTracks !== undefined) {
    obj["publishTracks"] = serializeTracksForJson(catalog.publishTracks);
  }
  if (catalog.initDataList !== undefined) {
    obj["initDataList"] = catalog.initDataList;
  }
  // root level の未知フィールドを保持する（§5: parser MUST ignore unknown fields の保持解釈）
  for (const key of Object.keys(catalog)) {
    if (!KNOWN_CATALOG_ROOT_FIELDS.has(key)) {
      setOwnField(obj, key, catalogRecord[key]);
    }
  }

  const json = JSON.stringify(obj);
  const bytes = new TextEncoder().encode(json);
  // §5.4.1: 変数参照以外の `%` をカタログのフィールド値に含めない。送る JSON を parse した
  // 値の、キー以外の全文字列を検査する。decode の正規化より前に見るため、未知フィールドや
  // ネストした値も対象になる。toJSON などで変換された後の、実際に送る値を見る
  assertVariableReferenceSyntax(JSON.parse(json) as unknown, "catalog");
  // 実際に送るバイト列を自分で decode して検証する (検証対象と送る対象を一致させる)
  const decoded = decodeCatalogMessage(bytes);
  // root の未知フィールドが `deltaUpdate` のときは delta update として読まれる。full catalog を
  // 名乗る関数が delta のバイト列を返さないよう、ここで確かめる (§5.1.6)。
  if (!("version" in decoded)) {
    throw new Error(
      "invalid catalog: the encoded JSON is read as a delta update per §5.1.6, got a catalog with a deltaUpdate field",
    );
  }
  return bytes;
}

/**
 * track の配列を JSON に載せる形へ変換する
 *
 * 実行時には配列でない値・object でない要素もあり得る (JavaScript から組み立てた Catalog)。
 * それらは変換せずそのまま載せ、`decodeCatalogMessage` の検証 (`tracks must be an array per
 * §5.1.4` / `invalid track: expected object`) に委ねる。ここで `map` や `template` を無条件に
 * 読むと TypeError になり、ライブラリの「検証違反は plain Error」という契約から外れる。
 */
function serializeTracksForJson(value: unknown): unknown {
  if (!Array.isArray(value)) {
    return value;
  }
  return value.map((track) => {
    if (typeof track !== "object" || track === null) {
      return track;
    }
    return serializeTrackForJson(track as CatalogTrack);
  });
}

/**
 * track を JSON シリアライズ可能な形に変換する (bigint → number)。
 *
 * `template` の Location bigint は number に変換する。それ以外のフィールドは
 * そのまま返す。スプレッドで shallow copy し、template だけ差し替える (`Object.assign`
 * は `[[Set]]` 経由で写すため、own `__proto__` で `[[Prototype]]` を差し替えてしまう)。
 *
 * template は変換の前に decode と同じ関数 (§7.4.1) で検証する。形が壊れた値を読むと TypeError
 * になり、ライブラリの「検証違反は plain Error」という契約から外れるためである。Location の
 * precision loss (負値 / `Number.MAX_SAFE_INTEGER` 超) もこの検証で検出する。
 */
function serializeTrackForJson(track: CatalogTrack): Record<string, unknown> {
  if (track.template === undefined) {
    return track as unknown as Record<string, unknown>;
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
  return { ...(track as unknown as Record<string, unknown>), template: serializedTemplate };
}

/**
 * 差分更新カタログを JSON バイト列にエンコードする
 * (draft-ietf-moq-msf-02 §5.1.6 / §5.3)
 *
 * wire format: `{"deltaUpdate": [{"op": "add", "tracks": [...]}, ...], "generatedAt": ...}`
 *
 * `operations` 配列の宣言順を `deltaUpdate` 配列順として出力する。
 * 同一 `op` 値の複数出現が許可されているため、操作の重複検証は行わない。
 *
 * track 単位の MUST の検証は行わない。`clone` は親から属性を継承するため、delta 単体では
 * 合成後の属性が決まらない (§5.1.6)。`add` / `remove` は delta 単体で属性が決まるが、encode の
 * 時点で何を検証すべきか (delta 単体か合成後か) の判断は `encodeCatalog` とは別になるため、
 * 本関数では対象外とする。decode した delta は `decodeCatalogMessage` が op ごとに検証し、
 * 合成後の packaging / role の MUST と (name, namespace) の uniqueness、initRef の参照切れは
 * `applyCatalogDelta` が検証する。renderGroup / altGroup 内の targetLatency と buffers の
 * 一致も合成後に `applyCatalogDelta` が検証するため、delta 単体の encode では判定しない。
 *
 * root の `generatedAt` は delta update で必須 (§5.3)。型と有限数 (§5.1.2) を検証する。JSON は
 * 非有限数を null にし、送った delta を自分で decode できなくなるためである (encodeCatalog の
 * 自己 decode に相当する検証を delta の範囲では行わないための、最低限の確認)。
 *
 * track の `template` は JSON の形へ変換する前提の検証 (§5.2.16 / §7.4.1) だけを encode 時に行い、
 * 違反は plain `Error` で拒否する。それ以外の track 単位の MUST と、`tracks` が配列でない場合は
 * wire に載せて decode の検証に委ねる。
 *
 * 実行時には JavaScript から組み立てた delta で `operations` や operation の型が崩れ得るため、
 * それらは plain `Error` で拒否する (配列の `length` や operation のフィールドを無条件に読むと
 * TypeError になる)。
 *
 * draft-ietf-moq-msf-02 §5.4.1: 変数参照以外の `%` をカタログのフィールド値に含めない。送る
 * JSON を parse した値の、キー以外の全文字列について参照の構文を検査する。delta も参照を
 * 置換せずそのまま出力する。仕様の節番号と要件は将来の版で変わり得る。
 */
export function encodeCatalogDelta(
  delta: CatalogDelta,
  options?: EncodeCatalogOptions,
): Uint8Array {
  // 構造の検証を先に通す (壊れた入力で trackBaseKey の検査が TypeError にならないようにする)
  const bytes = buildCatalogDeltaBytes(delta);
  // §13.2: delta で追加・複製・更新する track にも trackBaseKey を載せない
  if (options?.e2eEncrypted !== true) {
    for (const operation of delta.operations) {
      if ("tracks" in operation) {
        assertNoTrackBaseKey(operation.tracks as readonly CatalogTrack[], "catalog delta");
      }
    }
  }
  return bytes;
}

/**
 * CatalogDelta を wire のバイト列にする (内部実装。呼び出し側は encodeCatalogDelta を使う)
 *
 * 送る JSON を parse した値の string に、変数参照以外の `%` がないことを検査する (§5.4.1)。
 */
function buildCatalogDeltaBytes(delta: CatalogDelta): Uint8Array {
  // 実行時には配列でない値もあり得る (§5.3: at least one operation の MUST は要素数で判定する)
  const operations: unknown = delta.operations;
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new Error(
      "invalid catalog delta: deltaUpdate must contain at least one operation per §5.3",
    );
  }

  // operation の TS 内部表現 (`type`) を wire format (`op`) に変換する。
  // remove operation の tracks は RemoveTrack[] (template を持たない) でそのまま JSON 化できるが、
  // add / clone は CatalogTrack[] であり template の bigint Location を含み得るため、
  // encodeCatalog と同じ変換を経由して bigint → number 変換する。
  const deltaUpdate = operations.map((operation, index) => {
    if (typeof operation !== "object" || operation === null) {
      throw new Error(
        `invalid catalog delta operation at index ${index}: expected object, got ${
          operation === null ? "null" : typeof operation
        }`,
      );
    }
    // object であることは確認済みのため、内部表現として読む
    const currentOperation = operation as CatalogDeltaOperation;
    if (currentOperation.type === "remove") {
      return { op: currentOperation.type, tracks: currentOperation.tracks };
    }
    // §5.2: 非有限数は wire で null になるため、送る前に拒否する
    assertFiniteTrackNumbers(currentOperation.tracks as readonly CatalogTrack[], "catalog delta");
    return {
      op: currentOperation.type,
      tracks: serializeTracksForJson(currentOperation.tracks),
    };
  });

  // §5.3: generatedAt は delta update で MUST。実行時に欠けていれば reject する
  const generatedAt: unknown = delta.generatedAt;
  if (generatedAt === undefined) {
    throw new Error("invalid catalog delta: generatedAt is required in a delta update per §5.3");
  }
  if (typeof generatedAt !== "number") {
    throw new Error(
      `invalid catalog delta: generatedAt must be a number per §5.1.2, got ${typeof generatedAt}`,
    );
  }
  assertFiniteNumber(generatedAt, "generatedAt", "catalog delta", "§5.1.2");

  // fixed-order object literal: generatedAt を先頭に、deltaUpdate を末尾に置く。
  // §5.3 が delta の他の Root フィールドを MUST NOT とするため、未知フィールドは出力しない。
  const obj: Record<string, unknown> = { generatedAt, deltaUpdate };

  const json = JSON.stringify(obj);
  // §5.4.1: delta の track の値にも、変数参照以外の `%` を含めない。送る JSON を
  // parse した値で検査する (CMSF catalog と違い、delta は発行時に自己 decode しない)
  assertVariableReferenceSyntax(JSON.parse(json) as unknown, "catalog delta");
  return new TextEncoder().encode(json);
}

/**
 * JSON バイト列をカタログメッセージにデコードする
 * (draft-ietf-moq-msf-02 §5.1, §5.1.6, §5.3)
 *
 * - `deltaUpdate` フィールドが Array の場合 → `CatalogDelta` として返す
 * - `deltaUpdate` フィールドが Array 以外で含まれている → reject
 *   (draft-00 boolean 形式 `deltaUpdate: true` を含む)
 * - それ以外 → `Catalog` として `validateCatalog` で検証して返す
 */
export function decodeCatalogMessage(data: Uint8Array): CatalogMessage {
  // §11.2.1: The catalog document itself MUST be encoded in UTF-8 and MUST NOT begin with a
  // byte order mark. 非 fatal な TextDecoder は不正なバイト列を U+FFFD に置換し、BOM を
  // 黙って除去するため、どちらも明示的に拒否する。
  if (data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) {
    throw new Error(
      "invalid catalog message: catalog document must not begin with a byte order mark per §11.2.1",
    );
  }
  let json: string;
  try {
    json = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    throw new Error("invalid catalog message: catalog document must be valid UTF-8 per §11.2.1");
  }
  const parsed = JSON.parse(json) as unknown;

  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("invalid catalog message: expected object at root, got non-object value");
  }

  const obj = parsed as Record<string, unknown>;

  // §5.1.6 deltaUpdate field の有無 / 型で full catalog / delta update を判別する。
  if ("deltaUpdate" in obj) {
    if (!Array.isArray(obj["deltaUpdate"])) {
      throw new Error(
        `invalid catalog message: deltaUpdate must be an array per §5.1.6, got ${
          obj["deltaUpdate"] === null ? "null" : typeof obj["deltaUpdate"]
        }`,
      );
    }
    return decodeCatalogDelta(obj);
  }

  // それ以外は full catalog として検証
  return validateCatalog(obj);
}

/**
 * オブジェクトを `CatalogDelta` にデコードする
 * (draft-ietf-moq-msf-02 §5.1.6 / §5.3)
 *
 * §5.3: A delta update MUST include the Delta Update field with at least one
 * operation and the generatedAt field. It MUST NOT include any other Root
 * Catalog fields.
 */
function decodeCatalogDelta(obj: Record<string, unknown>): CatalogDelta {
  // §5.3 MUST NOT: deltaUpdate と generatedAt 以外の Root フィールドを reject する。
  // version / tracks / publishTracks / isComplete / initDataList はすべて該当する。
  for (const key of Object.keys(obj)) {
    if (key !== "deltaUpdate" && key !== "generatedAt") {
      throw new Error(
        `invalid catalog delta: unexpected root field '${key}' per §5.3, a delta update accepts only deltaUpdate and generatedAt`,
      );
    }
  }

  const deltaUpdateRaw = obj["deltaUpdate"];
  if (!Array.isArray(deltaUpdateRaw)) {
    // decodeCatalogMessage 側で検証済みだが防御的に再チェック
    throw new Error("invalid catalog delta: deltaUpdate must be an array per §5.1.6");
  }
  // §5.3: at least one operation MUST
  if (deltaUpdateRaw.length === 0) {
    throw new Error(
      "invalid catalog delta: deltaUpdate must contain at least one operation per §5.3",
    );
  }

  // §5.3: generatedAt MUST。省略を受理しない
  const generatedAt = obj["generatedAt"];
  if (generatedAt === undefined) {
    throw new Error("invalid catalog delta: generatedAt is required in a delta update per §5.3");
  }
  if (typeof generatedAt !== "number") {
    throw new Error(
      `invalid catalog delta: generatedAt must be a number per §5.1.2, got ${typeof generatedAt}`,
    );
  }
  // 桁あふれした数値リテラル (1e999) は Infinity になる。再 encode で null になり自分で
  // decode できなくなるため受理しない (validateCatalog と同じ扱い)
  assertFiniteNumber(generatedAt, "generatedAt", "catalog delta", "§5.1.2");

  const operations: CatalogDeltaOperation[] = [];
  for (let i = 0; i < deltaUpdateRaw.length; i++) {
    operations.push(decodeCatalogDeltaOperation(deltaUpdateRaw[i], i));
  }

  return { deltaUpdate: true, operations, generatedAt };
}

/**
 * delta update 内の単一 operation を検証して `CatalogDeltaOperation` に変換する
 * (draft-ietf-moq-msf-02 §5.1.6)
 */
function decodeCatalogDeltaOperation(value: unknown, index: number): CatalogDeltaOperation {
  if (typeof value !== "object" || value === null) {
    throw new Error(
      `invalid catalog delta operation at index ${index}: expected object, got ${value === null ? "null" : typeof value}`,
    );
  }
  const op = (value as Record<string, unknown>)["op"];
  const tracksRaw = (value as Record<string, unknown>)["tracks"];

  if (typeof op !== "string") {
    throw new Error(
      `invalid catalog delta operation at index ${index}: op must be a string per §5.1.6, got ${typeof op}`,
    );
  }
  if (!Array.isArray(tracksRaw)) {
    throw new Error(
      `invalid catalog delta operation at index ${index}: tracks must be an array per §5.1.6, got ${
        tracksRaw === undefined ? "undefined" : typeof tracksRaw
      }`,
    );
  }

  if (op === "add") {
    const tracks: CatalogTrack[] = tracksRaw.map((track) =>
      validateCatalogTrack(track, { source: "add" }),
    );
    return { type: "add", tracks };
  }
  if (op === "remove") {
    const tracks: RemoveTrack[] = tracksRaw.map((track, j) => validateRemoveTrack(track, index, j));
    return { type: "remove", tracks };
  }
  if (op === "clone") {
    const tracks: CatalogTrack[] = tracksRaw.map((track) =>
      validateCatalogTrack(track, { source: "clone" }),
    );
    return { type: "clone", tracks };
  }
  if (op === "update") {
    const tracks: UpdateTrack[] = tracksRaw.map((track) => validateUpdateCatalogTrack(track));
    return { type: "update", tracks };
  }

  throw new Error(
    `invalid catalog delta operation at index ${index}: unknown op '${op}', expected one of [add, remove, clone, update]`,
  );
}
