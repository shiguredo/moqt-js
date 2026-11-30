/**
 * Parameter Scope 検証の単体テスト
 * draft-ietf-moq-transport-23 §9.19.1 (Parameter Scope) / §9.19.16 (EXPIRES Parameter)
 */

import { test, assert } from "vite-plus/test";
import {
  NAMESPACE_ALLOWED_PARAMS,
  NAMESPACE_OK_ALLOWED_PARAMS,
  PUBLISH_OK_ALLOWED_PARAMS,
  PUBLISH_ALLOWED_PARAMS,
  REQUEST_UPDATE_ALLOWED_PARAMS,
  REQUEST_UPDATE_OK_ALLOWED_PARAMS,
  TRACK_STATUS_ALLOWED_PARAMS,
  TRACK_STATUS_OK_ALLOWED_PARAMS,
  SUBSCRIBE_OK_ALLOWED_PARAMS,
  FETCH_OK_ALLOWED_PARAMS,
  PUBLISH_STATE_NOTIFY_ALLOWED_PARAMS,
  assertParametersAllowedForSend,
  validateParameterScope,
} from "./parameterScope";
import { MessageParameterType } from "./types";
import { SessionError, SessionErrorCode } from "../error";

/**
 * 検証違反の戻り値が INVALID_PARAMETER の SessionError であることを検証する
 *
 * expectedMessage を指定した場合はエラーメッセージも検証する。
 */
function assertProtocolViolation(error: SessionError | null, expectedMessage?: string): void {
  if (error === null) {
    assert.fail("INVALID_PARAMETER の SessionError を期待したが null だった");
  }
  assert.equal(error.code, SessionErrorCode.INVALID_PARAMETER);
  if (expectedMessage !== undefined) {
    assert.equal(error.message, expectedMessage);
  }
}

/**
 * draft-ietf-moq-transport-23 §9.19.1:
 * 許可パラメータ集合に含まれるパラメータは検証を通過する。
 * EXPIRES のみを含むパラメータ配列が NAMESPACE_OK_ALLOWED_PARAMS で通過することを検証する。
 */
test("EXPIRES パラメータは NAMESPACE_OK_ALLOWED_PARAMS で検証を通過する", () => {
  const error = validateParameterScope(
    [{ type: MessageParameterType.EXPIRES }],
    NAMESPACE_OK_ALLOWED_PARAMS,
    "SUBSCRIBE_NAMESPACE_OK",
  );
  assert.isNull(error);
});

/**
 * 空パラメータ配列は常に検証を通過する。
 */
test("空パラメータ配列は NAMESPACE_OK_ALLOWED_PARAMS で検証を通過する", () => {
  const error = validateParameterScope([], NAMESPACE_OK_ALLOWED_PARAMS, "SUBSCRIBE_TRACKS_OK");
  assert.isNull(error);
});

/**
 * draft-ietf-moq-transport-23 §9.15 (NAMESPACE) / §9.19.1 (Parameter Scope):
 * NAMESPACE に出現できるパラメータは §9.19 のどの定義にも列挙が無いため、
 * 空の Parameters だけが通過する。
 */
test("空パラメータ配列は NAMESPACE_ALLOWED_PARAMS で検証を通過する", () => {
  const error = validateParameterScope([], NAMESPACE_ALLOWED_PARAMS, "NAMESPACE");
  assert.isNull(error);
});

/**
 * draft-ietf-moq-transport-23 §9.19.1:
 * NAMESPACE に定義の無い既知の Message Parameter (EXPIRES) は、パラメータ型が
 * 定義されていてもスコープ違反として INVALID_PARAMETER になる。
 * 未知の型を拒否する decodeParameters とは別に、scope でも拒否することを固定する。
 */
test("NAMESPACE に定義の無いパラメータは INVALID_PARAMETER のエラーを返す", () => {
  const error = validateParameterScope(
    [{ type: MessageParameterType.EXPIRES }],
    NAMESPACE_ALLOWED_PARAMS,
    "NAMESPACE",
  );
  assertProtocolViolation(error, "parameter type 0x8 not allowed in NAMESPACE");
});

/**
 * draft-ietf-moq-transport-23 §9.19.1:
 * "Each Message Parameter definition indicates the message types in
 *  which it can appear, and each control message definition lists the
 *  parameters it allows.  If a parameter appears in some other type of
 *  message, the receiving endpoint MUST close the session with
 *  INVALID_PARAMETER."
 * 許可外パラメータが INVALID_PARAMETER の SessionError を返すことを検証する。
 */
test("許可外パラメータは INVALID_PARAMETER のエラーを返す", () => {
  const error = validateParameterScope(
    [{ type: MessageParameterType.LARGEST_OBJECT }],
    NAMESPACE_OK_ALLOWED_PARAMS,
    "PUBLISH_NAMESPACE_OK",
  );
  assertProtocolViolation(error, "parameter type 0x9 not allowed in PUBLISH_NAMESPACE_OK");
});

/**
 * 複数パラメータのうち 1 つでも許可外が含まれれば INVALID_PARAMETER になる。
 */
test("EXPIRES + 許可外パラメータの混合は INVALID_PARAMETER のエラーを返す", () => {
  const error = validateParameterScope(
    [{ type: MessageParameterType.EXPIRES }, { type: MessageParameterType.SUBSCRIBER_PRIORITY }],
    NAMESPACE_OK_ALLOWED_PARAMS,
    "SUBSCRIBE_NAMESPACE_OK",
  );
  assertProtocolViolation(error);
});

// ============================================================================
// PUBLISH_OK_ALLOWED_PARAMS のテスト
// ============================================================================

/**
 * draft-ietf-moq-transport-23 §9.19.16 / §9.19.1:
 * Subscription Parameters は PUBLISH_OK に出現できない。
 * GROUP_ORDER / PAUSED / LOCATION_FILTER 等がスコープ検証で拒否されることを検証する。
 */
test("GROUP_ORDER 付き PUBLISH_OK は INVALID_PARAMETER のエラーを返す", () => {
  const error = validateParameterScope(
    [{ type: MessageParameterType.GROUP_ORDER }],
    PUBLISH_OK_ALLOWED_PARAMS,
    "PUBLISH_OK",
  );
  assertProtocolViolation(error);
});

/**
 * draft-ietf-moq-transport-23 §9.19.16 / §9.19.1:
 * PAUSED / LOCATION_FILTER 等の Subscription Parameters は PUBLISH_OK に
 * 出現できない。代表として PAUSED / LOCATION_FILTER と Range Filter
 * (SUBGROUP_FILTER) がスコープ検証で拒否されることを検証する。
 */
test("Subscription Parameters 付き PUBLISH_OK は INVALID_PARAMETER のエラーを返す", () => {
  for (const type of [
    MessageParameterType.PAUSED,
    MessageParameterType.LOCATION_FILTER,
    MessageParameterType.SUBSCRIBER_PRIORITY,
    MessageParameterType.NEW_GROUP_REQUEST,
    MessageParameterType.OBJECT_DELIVERY_TIMEOUT,
    MessageParameterType.SUBGROUP_DELIVERY_TIMEOUT,
    MessageParameterType.SUBGROUP_FILTER,
  ]) {
    const error = validateParameterScope([{ type }], PUBLISH_OK_ALLOWED_PARAMS, "PUBLISH_OK");
    assertProtocolViolation(error);
  }
});

/**
 * draft-ietf-moq-transport-23 §9.19.16:
 * EXPIRES 付き PUBLISH_OK はスコープ検証を通過する。
 */
test("EXPIRES 付き PUBLISH_OK は検証を通過する", () => {
  const error = validateParameterScope(
    [{ type: MessageParameterType.EXPIRES }],
    PUBLISH_OK_ALLOWED_PARAMS,
    "PUBLISH_OK",
  );
  assert.isNull(error);
});

// ============================================================================
// PUBLISH_ALLOWED_PARAMS のテスト
// ============================================================================

/**
 * draft-ietf-moq-transport-23 §3.6.2:
 * SUBSCRIBE_TRACKS の結果 PUBLISH に GROUP_ORDER が載るため許可する。
 * GROUP_ORDER 付き PUBLISH がスコープ検証で受理されることを検証する。
 */
test("GROUP_ORDER 付き PUBLISH は検証を通過する", () => {
  const error = validateParameterScope(
    [{ type: MessageParameterType.GROUP_ORDER }],
    PUBLISH_ALLOWED_PARAMS,
    "PUBLISH",
  );
  assert.isNull(error);
});

/**
 * draft-ietf-moq-transport-23 §9.8:
 * PUBLISH は初期 Subscription Parameters として PAUSED / GROUP_ORDER /
 * SUBSCRIBER_PRIORITY / SUBGROUP_DELIVERY_TIMEOUT / OBJECT_DELIVERY_TIMEOUT /
 * LOCATION_FILTER を運べる。既存 5 種に加えた 4 種がスコープ検証で受理されることを
 * 検証する。
 */
test("Subscription Parameters 付き PUBLISH は検証を通過する", () => {
  for (const type of [
    MessageParameterType.OBJECT_DELIVERY_TIMEOUT,
    MessageParameterType.SUBGROUP_DELIVERY_TIMEOUT,
    MessageParameterType.SUBSCRIBER_PRIORITY,
    MessageParameterType.LOCATION_FILTER,
    MessageParameterType.PAUSED,
  ]) {
    const error = validateParameterScope([{ type }], PUBLISH_ALLOWED_PARAMS, "PUBLISH");
    assert.isNull(error);
  }
});

/**
 * draft-ietf-moq-transport-23 §9.8:
 * NEW_GROUP_REQUEST / Range Filters / FILL_PARAMETERS は PUBLISH に
 * 出現できない。スコープ検証で拒否されることを検証する。
 */
test("PUBLISH に許可されないパラメータは INVALID_PARAMETER のエラーを返す", () => {
  for (const type of [
    MessageParameterType.NEW_GROUP_REQUEST,
    MessageParameterType.SUBGROUP_FILTER,
    MessageParameterType.OBJECTID_FILTER,
    MessageParameterType.PRIORITY_FILTER,
    MessageParameterType.OBJECT_PROPERTY_FILTER,
    MessageParameterType.TRACK_PROPERTY_FILTER,
  ]) {
    const error = validateParameterScope([{ type }], PUBLISH_ALLOWED_PARAMS, "PUBLISH");
    assertProtocolViolation(error);
  }
});

/**
 * draft-ietf-moq-transport-23 §9.19.21 (SUBSCRIBE_TRACKS_ID):
 * SUBSCRIBE_TRACKS_ID は SUBSCRIBE_TRACKS の結果として届いた PUBLISH にだけ
 * 出現できるため、PUBLISH では許可され、それ以外のメッセージでは §9.19.1 の
 * MUST により INVALID_PARAMETER になる。
 */
test("SUBSCRIBE_TRACKS_ID は PUBLISH でのみ許可される", () => {
  assert.isNull(
    validateParameterScope(
      [{ type: MessageParameterType.SUBSCRIBE_TRACKS_ID }],
      PUBLISH_ALLOWED_PARAMS,
      "PUBLISH",
    ),
  );

  // PUBLISH の FILL_PARAMETERS は §3.4 の初期 fill fetch を要求するため許可される
  assert.isNull(
    validateParameterScope(
      [{ type: MessageParameterType.FILL_PARAMETERS }],
      PUBLISH_ALLOWED_PARAMS,
      "PUBLISH",
    ),
  );

  // PUBLISH 以外 (REQUEST_OK 系・PUBLISH_STATE_NOTIFY) では scope 違反
  for (const [allowed, contextName] of [
    [NAMESPACE_OK_ALLOWED_PARAMS, "SUBSCRIBE_NAMESPACE_OK"],
    [REQUEST_UPDATE_OK_ALLOWED_PARAMS, "REQUEST_UPDATE_OK"],
    [PUBLISH_STATE_NOTIFY_ALLOWED_PARAMS, "PUBLISH_STATE_NOTIFY"],
    [SUBSCRIBE_OK_ALLOWED_PARAMS, "SUBSCRIBE_OK"],
  ] as const) {
    const error = validateParameterScope(
      [{ type: MessageParameterType.SUBSCRIBE_TRACKS_ID }],
      allowed,
      contextName,
    );
    assertProtocolViolation(error, `parameter type 0x36 not allowed in ${contextName}`);
  }
});

/**
 * draft-ietf-moq-transport-23 §9.3 (REQUEST_OK) / §9.19.16 / §9.19.17:
 * FETCH の成功応答 (REQUEST_OK) に出現できるのは EXPIRES と LARGEST_OBJECT
 * のみである。
 */
test("FETCH_OK の許可パラメータは EXPIRES と LARGEST_OBJECT のみ", () => {
  assert.deepEqual(
    [...FETCH_OK_ALLOWED_PARAMS].sort((a, b) => a - b),
    [MessageParameterType.EXPIRES, MessageParameterType.LARGEST_OBJECT].sort((a, b) => a - b),
  );
  for (const type of [MessageParameterType.EXPIRES, MessageParameterType.LARGEST_OBJECT]) {
    assert.isNull(validateParameterScope([{ type }], FETCH_OK_ALLOWED_PARAMS, "FETCH_OK"));
  }
  for (const type of [
    MessageParameterType.PAUSED,
    MessageParameterType.GROUP_ORDER,
    MessageParameterType.SUBSCRIBER_PRIORITY,
  ]) {
    const error = validateParameterScope([{ type }], FETCH_OK_ALLOWED_PARAMS, "FETCH_OK");
    assertProtocolViolation(error);
  }
});

/**
 * draft-ietf-moq-transport-23 §9.19.22 / §9.19.1:
 * INCLUDE_PROPERTIES (0x35) は SUBSCRIBE / TRACK_STATUS / FETCH /
 * SUBSCRIBE_TRACKS にのみ出現でき、応答側の許可集合には含まれない。
 * 応答文脈への混入は INVALID_PARAMETER で拒否されることを検証する。
 */
test("INCLUDE_PROPERTIES の応答への混入は INVALID_PARAMETER のエラーを返す", () => {
  for (const allowed of [
    NAMESPACE_OK_ALLOWED_PARAMS,
    PUBLISH_OK_ALLOWED_PARAMS,
    REQUEST_UPDATE_OK_ALLOWED_PARAMS,
    TRACK_STATUS_OK_ALLOWED_PARAMS,
    SUBSCRIBE_OK_ALLOWED_PARAMS,
    FETCH_OK_ALLOWED_PARAMS,
    PUBLISH_STATE_NOTIFY_ALLOWED_PARAMS,
  ]) {
    const error = validateParameterScope(
      [{ type: MessageParameterType.INCLUDE_PROPERTIES }],
      allowed,
      "RESPONSE",
    );
    assertProtocolViolation(error);
  }
});

/**
 * draft-ietf-moq-transport-23 §9.12 (TRACK_STATUS) / §9.19.1 (Parameter Scope):
 * TRACK_STATUS に載りうるのは AUTHORIZATION_TOKEN と INCLUDE_PROPERTIES だけである。
 * SUBSCRIBER_PRIORITY のような配送条件は SUBSCRIBE には載るが TRACK_STATUS には
 * 載らないため、INVALID_PARAMETER になる。
 */
test("TRACK_STATUS の許可パラメータは AUTHORIZATION_TOKEN と INCLUDE_PROPERTIES のみ", () => {
  assert.deepEqual(
    [...TRACK_STATUS_ALLOWED_PARAMS].sort((a, b) => a - b),
    [MessageParameterType.AUTHORIZATION_TOKEN, MessageParameterType.INCLUDE_PROPERTIES].sort(
      (a, b) => a - b,
    ),
  );
  for (const type of [
    MessageParameterType.AUTHORIZATION_TOKEN,
    MessageParameterType.INCLUDE_PROPERTIES,
  ]) {
    assert.isNull(validateParameterScope([{ type }], TRACK_STATUS_ALLOWED_PARAMS, "TRACK_STATUS"));
  }
  assertProtocolViolation(
    validateParameterScope(
      [{ type: MessageParameterType.SUBSCRIBER_PRIORITY }],
      TRACK_STATUS_ALLOWED_PARAMS,
      "TRACK_STATUS",
    ),
  );
});

/**
 * draft-ietf-moq-transport-23 §9.3 (REQUEST_OK) / §9.19.16:
 * TRACK_STATUS_OK には EXPIRES と LARGEST_OBJECT が出現できる。TRACK_STATUS_OK の
 * EXPIRES は同じ Track の SUBSCRIBE_OK に入れる値であり、TRACK_STATUS 自体の
 * 存続期限ではない (期間の意味は TrackStatusResult の JSDoc を参照)。
 */
test("TRACK_STATUS_OK の許可パラメータは EXPIRES と LARGEST_OBJECT のみ", () => {
  assert.deepEqual(
    [...TRACK_STATUS_OK_ALLOWED_PARAMS].sort((a, b) => a - b),
    [MessageParameterType.EXPIRES, MessageParameterType.LARGEST_OBJECT].sort((a, b) => a - b),
  );
  for (const type of [MessageParameterType.EXPIRES, MessageParameterType.LARGEST_OBJECT]) {
    assert.isNull(
      validateParameterScope([{ type }], TRACK_STATUS_OK_ALLOWED_PARAMS, "TRACK_STATUS_OK"),
    );
  }
  // 購読専用のパラメータは TRACK_STATUS_OK でもスコープ違反
  for (const type of [
    MessageParameterType.PAUSED,
    MessageParameterType.GROUP_ORDER,
    MessageParameterType.SUBSCRIBER_PRIORITY,
  ]) {
    const error = validateParameterScope(
      [{ type }],
      TRACK_STATUS_OK_ALLOWED_PARAMS,
      "TRACK_STATUS_OK",
    );
    assertProtocolViolation(error);
  }
});

/**
 * draft-ietf-moq-transport-23 §9.3 / §9.19.16:
 * EXPIRES は任意の REQUEST_OK で受理される。OK の文脈ごとの許可集合が
 * 一貫していることを固定する (PUBLISH_OK / FETCH_OK / REQUEST_UPDATE_OK /
 * TRACK_STATUS_OK / SUBSCRIBE_NAMESPACE_OK)。
 */
test("EXPIRES はすべての OK 文脈で受理される", () => {
  for (const [allowed, contextName] of [
    [PUBLISH_OK_ALLOWED_PARAMS, "PUBLISH_OK"],
    [FETCH_OK_ALLOWED_PARAMS, "FETCH_OK"],
    [REQUEST_UPDATE_OK_ALLOWED_PARAMS, "REQUEST_UPDATE_OK"],
    [TRACK_STATUS_OK_ALLOWED_PARAMS, "TRACK_STATUS_OK"],
    [NAMESPACE_OK_ALLOWED_PARAMS, "SUBSCRIBE_NAMESPACE_OK"],
  ] as const) {
    assert.isNull(
      validateParameterScope([{ type: MessageParameterType.EXPIRES }], allowed, contextName),
    );
  }
});

// ============================================================================
// REQUEST_UPDATE_ALLOWED_PARAMS のテスト
// ============================================================================

/**
 * draft-ietf-moq-transport-23 §9.19.20 / §9.19.1:
 * TRACK_NAMESPACE_PREFIX を subscription 系 REQUEST_UPDATE のスコープ検証に
 * かけると INVALID_PARAMETER の SessionError が返ることを検証する。
 */
test("TRACK_NAMESPACE_PREFIX 付き subscription 系 REQUEST_UPDATE は INVALID_PARAMETER のエラーを返す", () => {
  const error = validateParameterScope(
    [{ type: MessageParameterType.TRACK_NAMESPACE_PREFIX }],
    REQUEST_UPDATE_ALLOWED_PARAMS,
    "REQUEST_UPDATE",
  );
  assertProtocolViolation(error);
});

/**
 * 送信前検証: 許可集合に無い型は throw し、許可済みの型は通過することを検証する。
 */
test("assertParametersAllowedForSend: 許可外の型は throw し許可済みは通過する", () => {
  assert.doesNotThrow(() =>
    assertParametersAllowedForSend(
      [{ type: MessageParameterType.SUBSCRIBER_PRIORITY }],
      REQUEST_UPDATE_ALLOWED_PARAMS,
      "REQUEST_UPDATE",
    ),
  );
  assert.throws(
    () =>
      assertParametersAllowedForSend(
        [{ type: MessageParameterType.EXPIRES }],
        REQUEST_UPDATE_ALLOWED_PARAMS,
        "REQUEST_UPDATE",
      ),
    /not allowed in REQUEST_UPDATE/,
  );
});
