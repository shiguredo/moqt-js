/**
 * Variable Substitution と置換後の参照検証
 * (draft-ietf-moq-msf-02 §5.4 / §5.2.14 / §5.1.7)
 *
 * 置換を行う `resolveCatalogVariables` が、置換後の Catalog の initRef が initDataList の
 * エントリを指していることも確かめる (置換前は `validateCatalog` が `%` を含む値を対象外に
 * しているため、参照切れの最後の砦になる)。
 * 置換時の literal `%` の検出と、発行時に送る JSON の構文検査は、同じ参照パターンと
 * 除去処理を共有する (§5.4.1)。
 *
 * 参照: draft-ietf-moq-msf-02
 */

import { KNOWN_CATALOG_ROOT_FIELDS, validateCatalog } from "./catalogValidation";
import { KNOWN_TRACK_FIELDS } from "./catalogTrackValidation";
import { setOwnField } from "./ownFields";
import type {
  AuthInfo,
  Catalog,
  CatalogDelta,
  CatalogTrack,
  InitDataEntry,
  RemoveTrack,
  UpdateTrack,
} from "./types";

// =============================================================================
// Variable Substitution と置換後の参照検証
// =============================================================================

/**
 * 変数値の文字集合 (draft-02 §5.4.1)
 *
 * §5.4.1: Variable values MUST consist only of alphanumeric characters, hyphens, underscores,
 * plus sign, forward slash, equals, period and the at sign (@). Special characters including
 * commas, semicolons, quotes, ampersands, and other punctuation MUST NOT appear.
 *
 * draft-01 は `+` `/` `=` `.` を許可していなかった。draft-02 で追加されたため、base64url 以外の
 * 値や URL の断片も変数として配れる。
 */
const VARIABLE_VALUE_PATTERN = /^[A-Za-z0-9_@+/.=-]*$/;

/**
 * 変数参照のパターン (draft-02 §5.4.1)
 *
 * draft-02 は変数名の文字集合を定めていないため、`%` に挟まれた非空の文字列を変数名として
 * 扱う。空の参照 (`%%`) は変数参照として解釈せず、literal の `%` として拒否する。
 */
const VARIABLE_REFERENCE_PATTERN = /%([^%]+)%/g;

/**
 * 変数参照の部分を取り除く
 *
 * 空の参照 (`%%`) と閉じていない `%` は参照として扱わない。取り除いた後に `%` が残るかで
 * 変数参照以外の `%` の有無を判定する。置換時の literal `%` 検出と、発行時の JSON の
 * 構文検査で、この関数による同じ解釈を共有する。
 *
 * @param value - 変数参照の除去対象の文字列
 * @returns 変数参照を取り除いた文字列
 */
function stripVariableReferences(value: string): string {
  return value.replaceAll(VARIABLE_REFERENCE_PATTERN, "");
}

/**
 * 変数参照以外の `%` を示すエラーを作る (draft-ietf-moq-msf-02 §5.4.1)
 *
 * @param fieldPath - エラーに表示するフィールドの位置
 * @param value - エラーに表示する値
 * @param context - エラーに表示する文脈 (`catalog` / `catalog delta` / `CMSF catalog`)
 * @returns literal `%` のエラー
 */
function literalPercentError(fieldPath: string, value: string, context: string): Error {
  return new Error(
    `invalid ${context}: literal % at ${fieldPath}='${value}' is not allowed per §5.4.1`,
  );
}

/**
 * 文字列の `%` が変数参照の一部としてのみ現れることを検証する (draft-ietf-moq-msf-02 §5.4.1)
 *
 * §5.4.1: The percent character (%) MUST NOT appear in catalog field values except as
 * part of a variable reference. Literal percent characters are not permitted.
 * 変数名の文字集合は仕様で定められていないため、`%` に挟まれた非空の文字列を参照として扱う。
 * 空の参照 (`%%`) や閉じていない参照に含まれる `%` は、参照の一部ではない literal の `%`
 * として拒否する。仕様の節番号と要件は将来の版で変わり得る。
 *
 * @param value - 検査する文字列
 * @param fieldPath - エラーに表示するフィールドの位置
 * @param context - エラーに表示する文脈 (`catalog` / `catalog delta` / `CMSF catalog`)
 * @throws Error 変数参照以外の `%` を含むとき
 */
function assertOnlyVariableReferences(value: string, fieldPath: string, context: string): void {
  if (stripVariableReferences(value).includes("%")) {
    throw literalPercentError(fieldPath, value, context);
  }
}

/**
 * JSON に出力する値のすべての string に、変数参照以外の `%` がないことを検証する
 *
 * draft-ietf-moq-msf-02 §5.4.1: The percent character (%) MUST NOT appear in catalog field
 * values except as part of a variable reference. draft-ietf-moq-cmsf-02 §2 により、この制約は
 * CMSF のカタログにも適用される。
 *
 * 出力する JSON を parse した値に対して呼ぶ。object のキーと、JSON に出力されない値は
 * 対象外とし、既知のフィールドに限らず未知フィールドやネストした object / array 内の
 * 文字列も検査する。encode は発行する値を変数置換せず、正しい参照をそのまま保持する。
 * 受信側の decode からは呼ばず、受信の受理条件を増やさない。仕様の節番号と要件は将来の
 * 版で変わり得る。
 *
 * @param value - JSON に出力する値を parse したもの
 * @param context - エラーに表示する文脈 (`catalog` / `catalog delta` / `CMSF catalog`)
 * @throws Error 変数参照以外の `%` を含む文字列があるとき
 */
export function assertVariableReferenceSyntax(value: unknown, context: string): void {
  const visit = (current: unknown, path: string): void => {
    if (typeof current === "string") {
      assertOnlyVariableReferences(current, path, context);
      return;
    }
    if (Array.isArray(current)) {
      for (const [index, item] of current.entries()) {
        visit(item, `${path}[${index}]`);
      }
      return;
    }
    if (typeof current === "object" && current !== null) {
      for (const [key, child] of Object.entries(current)) {
        visit(child, path.length === 0 ? key : `${path}.${key}`);
      }
    }
  };
  visit(value, "");
}

/**
 * Catalog 内の string 値に対して `%name%` を置換した新しい Catalog を返す。
 * (draft-ietf-moq-msf-02 §5.4)
 *
 * §5.4.1:
 * - 変数名の文字集合は定められていない (draft-01 の制限は撤廃された)。case-sensitive。
 * - 値は英数字 / ハイフン / アンダースコア / `+` / `/` / `=` / `.` / `@` のみ。
 * - `%` リテラルは変数参照の一部としてのみ許容される。
 *
 * §5.4.2: 変数は URL fragment 由来のみで解決する。query parameter MUST NOT。
 * 入力 `variables` の出所制御は呼び出し側の責務。
 * 仕様の節番号と要件は将来の版で変わり得る。
 *
 * 走査対象は `Catalog` の既知 named field 内 string 値に加え、root / track の未知フィールド
 * （`validateCatalog` が保持する未知フィールド等）の string 値も含む。未知フィールドは
 * ネストした object / array 内の string も再帰的に走査する（§5.4 に再帰規則は無いが本実装の方針）。
 *
 * §13.5: 置換を行った catalog は、置換後の値で検証しなければならない (MUST)。本関数は
 * 置換の前後で `validateCatalog` を通す。
 *
 * - 置換前: 型を迂回した入力 (JavaScript から組み立てた値) に対して `TypeError` ではなく
 *   plain `Error` を返す (§5.1.1〜§5.2 の型検証を先に行う)
 * - 置換後: role / codec / mimeType を条件にする §5.2.19 / §5.2.23 / §5.2.29 / §5.2.30、
 *   packaging と role の組み合わせを条件にする §5.2.4.1、置換で初めて生じる §5.2.3 の
 *   Full Track Name 重複と §5.1.7 の `initDataList` の id 重複、§5.2.14 の initRef 参照切れを
 *   すべて再検証する
 * - 変数値の制約 (§5.4.1): 許可されない文字を含む値は拒否し、値そのものはエラーに載せない
 *
 * 未定義変数は空文字になる (§5.4 は未定義変数の扱いを定めていない) ため、`initRef: "%missing%"`
 * は id が空文字のエントリが無ければ参照切れとして throw する。
 *
 * なお本関数を呼ばない経路 (購読側の `resolveInitData` の直呼びなど) は、wire 上の `%name%` を
 * 解決しないため保護されない。
 */
export function resolveCatalogVariables(
  catalog: Catalog,
  variables: Readonly<Record<string, string>>,
): Catalog {
  validateVariableValues(variables);

  // §13.5: 置換前に入力を検証する。型を迂回した値で TypeError にせず、plain Error を返す
  const input = validateCatalog(catalog);
  const result: Catalog = { ...input };
  // root level の未知フィールドにも %var% 置換を適用する（§5.4）。
  // result は spread 済みのため setOwnField に揃えても挙動は変わらない
  const catalogRecord = input as unknown as Record<string, unknown>;
  const resultRecord = result as unknown as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!KNOWN_CATALOG_ROOT_FIELDS.has(key)) {
      setOwnField(resultRecord, key, substituteUnknownValue(catalogRecord[key], variables, key));
    }
  }
  result.tracks = input.tracks.map((track) => substituteTrack(track, variables));
  if (input.publishTracks !== undefined) {
    result.publishTracks = input.publishTracks.map((track) => substituteTrack(track, variables));
  }
  if (input.initDataList !== undefined) {
    result.initDataList = input.initDataList.map((entry) =>
      substituteInitDataEntry(entry, variables),
    );
  }
  // §13.5: 置換後の値で catalog 全体を再検証する。条件付き MUST の条件 (role / codec /
  // mimeType) が変わり得るため、参照切れだけでなく全体を通す
  return validateCatalog(result);
}

/**
 * 変数値の制約を検証する (draft-ietf-moq-msf-02 §5.4.1)
 *
 * 変数名の文字集合は draft-02 で撤廃されたため検証しない。値の制約は注入対策として
 * §5.4.1 が定めているため残す。許可されない文字を含む値は、機密になり得る値そのものを
 * エラーに含めず、変数名だけを示して拒否する。仕様の節番号と要件は将来の版で変わり得る。
 */
function validateVariableValues(variables: Readonly<Record<string, string>>): void {
  for (const [name, value] of Object.entries(variables)) {
    if (!VARIABLE_VALUE_PATTERN.test(value)) {
      throw new Error(
        `invalid variable value for '${name}': contains disallowed characters per §5.4.1`,
      );
    }
  }
}

/**
 * CatalogDelta の操作に現れる変数参照を置換する (draft-ietf-moq-msf-02 §5.4 / §5.3)
 *
 * 購読側で変数が指定された場合に、remove の照合キーと update / clone の親、追加・変更する
 * 値を `applyCatalogDelta` へ渡す前に置換する。各操作の部分フィールドには full catalog の
 * 必須条件を課さず、置換後のカタログ全体の検証は `resolveCatalogVariables` が行う。
 *
 * `applyCatalogDelta` 自体は変数置換を行わないため、この関数を呼ぶのは購読側の経路に
 * 限る。入力を変更せず、新しい delta を返す。
 */
export function resolveCatalogDeltaVariables(
  delta: CatalogDelta,
  variables: Readonly<Record<string, string>>,
): CatalogDelta {
  validateVariableValues(variables);
  const operations = delta.operations.map((operation) => {
    if (operation.type === "remove") {
      return {
        ...operation,
        tracks: operation.tracks.map((track) => substituteRemoveTrack(track, variables)),
      };
    }
    if (operation.type === "update") {
      return {
        ...operation,
        tracks: operation.tracks.map((track) => substituteTrack(track, variables)),
      };
    }
    if (operation.type === "add" || operation.type === "clone") {
      return {
        ...operation,
        tracks: operation.tracks.map((track) => substituteTrack(track, variables)),
      };
    }
    // 型上は到達しない。手組みの delta を直接渡す経路でも黙って通さない
    const opType = (operation as { type?: unknown }).type;
    throw new Error(`invalid catalog delta: unknown operation type '${String(opType)}' per §5.1.6`);
  });
  return { ...delta, operations };
}

function substituteString(
  value: string,
  variables: Readonly<Record<string, string>>,
  fieldPath: string,
): string {
  // §5.4.1: 置換前の値で変数参照の構文を検査する。置換後の値で参照の除去をやり直すと、
  // 元の literal `%` が変数値と結合して新しい参照の形になったものを誤って受理する
  assertOnlyVariableReferences(value, fieldPath, "catalog");
  const replaced = value.replaceAll(VARIABLE_REFERENCE_PATTERN, (_match, name: string) => {
    if (!Object.hasOwn(variables, name)) {
      return "";
    }
    const replacement = variables[name];
    if (replacement === undefined) {
      // Object.hasOwn の真偽と index signature の型が一致しないため undefined を含むが、
      // OwnProperty がある場合は必ず string が入る。到達しない防御として空文字にする
      return "";
    }
    return replacement;
  });
  // 変数値は validateVariableValues が `%` を含まないよう検証するため通常は到達しない。
  // 置換後に `%` が残る経路を防御し、エラーには置換前の値を表示して変数値を含めない
  if (replaced.includes("%")) {
    throw literalPercentError(fieldPath, value, "catalog");
  }
  return replaced;
}

function substituteTrack(
  track: CatalogTrack,
  variables: Readonly<Record<string, string>>,
): CatalogTrack;
function substituteTrack(
  track: UpdateTrack,
  variables: Readonly<Record<string, string>>,
): UpdateTrack;
function substituteTrack(
  track: CatalogTrack | UpdateTrack,
  variables: Readonly<Record<string, string>>,
): CatalogTrack | UpdateTrack {
  const result: CatalogTrack | UpdateTrack = { ...track };
  // 動的キーで書き戻すため、既知 / 未知フィールドで共用する Record ビューを用意する
  const trackRecord = track as unknown as Record<string, unknown>;
  const resultRecord = result as unknown as Record<string, unknown>;
  // 単純な string field
  const stringFields: (keyof CatalogTrack)[] = [
    "name",
    "namespace",
    "eventType",
    "role",
    "label",
    "initRef",
    "codec",
    "mimeType",
    "channelConfig",
    "lang",
    "parentName",
    "parentNamespace",
    "encryptionScheme",
    "cipherSuite",
    "keyId",
    "trackBaseKey",
  ];
  for (const key of stringFields) {
    const value = trackRecord[key];
    if (typeof value === "string") {
      setOwnField(resultRecord, key, substituteString(value, variables, `tracks[].${key}`));
    }
  }
  // depends は (string | number)[]。Number は renderGroup 参照であり置換の対象外
  const depends = trackRecord["depends"];
  if (depends !== undefined) {
    setOwnField(
      resultRecord,
      "depends",
      (depends as (string | number)[]).map((d, i) =>
        typeof d === "string" ? substituteString(d, variables, `tracks[].depends[${i}]`) : d,
      ),
    );
  }
  // accessibility は { scheme, value }[]
  const accessibility = trackRecord["accessibility"];
  if (accessibility !== undefined) {
    setOwnField(
      resultRecord,
      "accessibility",
      (accessibility as { scheme: string; value: string }[]).map((entry, i) => ({
        scheme: substituteString(entry.scheme, variables, `tracks[].accessibility[${i}].scheme`),
        value: substituteString(entry.value, variables, `tracks[].accessibility[${i}].value`),
      })),
    );
  }
  // authInfo はキーと値が string のとき置換 (キーは scheme 識別子のため、ここでは値のみ走査)
  const authInfo = trackRecord["authInfo"];
  if (authInfo !== undefined) {
    const replaced: AuthInfo = {};
    for (const [k, v] of Object.entries(authInfo as AuthInfo)) {
      if (typeof v === "string") {
        setOwnField(replaced, k, substituteString(v, variables, `tracks[].authInfo.${k}`));
      } else {
        setOwnField(replaced, k, v);
      }
    }
    setOwnField(resultRecord, "authInfo", replaced);
  }
  // connectionURI は publish track の接続先 URI。変数置換の対象に含める
  const connectionURI = trackRecord["connectionURI"];
  if (typeof connectionURI === "string") {
    setOwnField(
      resultRecord,
      "connectionURI",
      substituteString(connectionURI, variables, "tracks[].connectionURI"),
    );
  }
  // 未知フィールド（KNOWN_TRACK_FIELDS 以外）にも %var% 置換を適用する（§5.4、§5.6.14）。
  // §5.4 にネスト再帰規則は無いが、本実装ではネスト object / array 内の string も走査する
  // （再帰方針は本実装で定義しテストで固定する）。
  // result は spread 済みのため setOwnField に揃えても挙動は変わらない
  for (const key of Object.keys(trackRecord)) {
    if (!KNOWN_TRACK_FIELDS.has(key)) {
      setOwnField(
        resultRecord,
        key,
        substituteUnknownValue(trackRecord[key], variables, `tracks[].${key}`),
      );
    }
  }
  return result;
}

/**
 * remove operation の照合キーに変数置換を適用する
 *
 * remove は name が必須で namespace が任意である。置換で空文字になった name は
 * `applyCatalogDelta` の検証で拒否される。
 */
function substituteRemoveTrack(
  track: RemoveTrack,
  variables: Readonly<Record<string, string>>,
): RemoveTrack {
  return {
    ...track,
    name: substituteString(track.name, variables, "remove[].name"),
    ...(track.namespace === undefined
      ? {}
      : {
          namespace: substituteString(track.namespace, variables, "remove[].namespace"),
        }),
  };
}

/**
 * 未知フィールドの値に対して再帰的に %var% 置換を適用する。
 *
 * string は substituteString で置換、array / object は要素・値を再帰走査、
 * それ以外（number / boolean / null）はそのまま返す。
 */
function substituteUnknownValue(
  value: unknown,
  variables: Readonly<Record<string, string>>,
  fieldPath: string,
): unknown {
  if (typeof value === "string") {
    return substituteString(value, variables, fieldPath);
  }
  if (Array.isArray(value)) {
    return value.map((item, i) => substituteUnknownValue(item, variables, `${fieldPath}[${i}]`));
  }
  if (typeof value === "object" && value !== null) {
    const replaced: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      setOwnField(replaced, k, substituteUnknownValue(v, variables, `${fieldPath}.${k}`));
    }
    return replaced;
  }
  return value;
}

function substituteInitDataEntry(
  entry: InitDataEntry,
  variables: Readonly<Record<string, string>>,
): InitDataEntry {
  // type は Table 3 の列挙値であり変数参照を許さない (置換すると列挙外の値になり得る)
  return {
    id: substituteString(entry.id, variables, "initDataList[].id"),
    type: entry.type,
    data: substituteString(entry.data, variables, "initDataList[].data"),
  };
}
