/**
 * Parameter Scope 検証
 *
 * draft-ietf-moq-transport-23 §9.19.1 (Parameter Scope) に基づき、
 * 各メッセージ種別ごとに許可パラメータ集合を定義し、
 * 受信時にパラメータ型をチェックする。
 */

import { MessageParameterType } from "./types";
import { SessionError, SessionErrorCode } from "../error";

// ============================================================================
// 許可パラメータ集合
// ============================================================================

/**
 * SUBSCRIBE_OK メッセージの許可パラメータ
 *
 * draft-ietf-moq-transport-23 §9.7: EXPIRES / LARGEST_OBJECT のみ。
 */
export const SUBSCRIBE_OK_ALLOWED_PARAMS = new Set<number>([
  MessageParameterType.EXPIRES,
  MessageParameterType.LARGEST_OBJECT,
]);

/**
 * REQUEST_OK (PUBLISH_OK) の許可パラメータ
 *
 * draft-ietf-moq-transport-23 §9.3 (REQUEST_OK) / §9.19.16 (EXPIRES Parameter):
 * EXPIRES のみが PUBLISH_OK に出現できる。Subscription Parameters
 * (LOCATION_FILTER / PAUSED / timeouts / SUBSCRIBER_PRIORITY /
 * NEW_GROUP_REQUEST / Range Filters 等) は REQUEST_UPDATE 側で扱い、
 * PUBLISH_OK では §9.19.1 に従いセッションを閉じる。
 */
export const PUBLISH_OK_ALLOWED_PARAMS = new Set<number>([MessageParameterType.EXPIRES]);

/** REQUEST_OK (REQUEST_UPDATE_OK) の許可パラメータ */
export const REQUEST_UPDATE_OK_ALLOWED_PARAMS = new Set<number>([
  MessageParameterType.LARGEST_OBJECT,
  MessageParameterType.EXPIRES,
]);

/**
 * PUBLISH_STATE_NOTIFY の許可パラメータ
 *
 * draft-ietf-moq-transport-23 §9.10 / §9.19.18:
 * LARGEST_OBJECT (0x09) / PAUSED (0x11) / LOCATION_FILTER (0x21) のみ。
 * 上記以外を受信した場合は §9.19.1 の MUST に従い INVALID_PARAMETER で
 * セッションを閉じる。
 */
export const PUBLISH_STATE_NOTIFY_ALLOWED_PARAMS = new Set<number>([
  MessageParameterType.LARGEST_OBJECT,
  MessageParameterType.PAUSED,
  MessageParameterType.LOCATION_FILTER,
]);

/**
 * TRACK_STATUS メッセージの許可パラメータ (受信側)
 *
 * draft-ietf-moq-transport-23 §9.12 (TRACK_STATUS):
 * "The TRACK_STATUS message format is identical to the SUBSCRIBE message
 *  (Section 9.6), but subscriber parameters related to Track delivery
 *  (e.g. SUBSCRIBER_PRIORITY) are not included."
 * そのため、SUBSCRIBE の許可パラメータのうち配送条件を指定するもの
 * (SUBSCRIBER_PRIORITY / timeouts / LOCATION_FILTER / Range Filters など) は
 * TRACK_STATUS には載らない。載っているものは §9.19.1 (Parameter Scope) の MUST に
 * 従い INVALID_PARAMETER でセッションを閉じる。
 *
 * 載りうるのは次の 2 つである。
 * - AUTHORIZATION TOKEN (§9.19.2): TRACK_STATUS にも出現できる
 * - INCLUDE_PROPERTIES (§9.19.22): 応答の Track Properties を空にするかどうか
 */
export const TRACK_STATUS_ALLOWED_PARAMS = new Set<number>([
  MessageParameterType.AUTHORIZATION_TOKEN,
  MessageParameterType.INCLUDE_PROPERTIES,
]);

/**
 * REQUEST_OK (TRACK_STATUS_OK) の許可パラメータ
 *
 * draft-ietf-moq-transport-23 §9.3 (REQUEST_OK):
 * "TRACK_STATUS_OK: EXPIRES, LARGEST_OBJECT"
 * 成功応答に出現できるのはこの 2 つだけであり、それ以外は §9.19.1 の MUST により
 * INVALID_PARAMETER でセッションを閉じる。
 *
 * draft-ietf-moq-transport-23 §9.19.16 (EXPIRES Parameter):
 * "EXPIRES in TRACK_STATUS_OK indicates the value the sender would have
 *  included in a SUBSCRIBE_OK for the same Track."
 * EXPIRES は同じ Track の購読を確立した場合に送る値であり、TRACK_STATUS という
 * 1 回限りの問い合わせ自体の存続期限ではない。値はミリ秒単位で、送信者が request
 * を終了する時期の通知である。0 または省略は「期限無し / 期限不明」を表し、
 * advisory な値であるため、受信側の自動取消しや自動再認証の必須機構として扱わない。
 */
export const TRACK_STATUS_OK_ALLOWED_PARAMS = new Set<number>([
  MessageParameterType.EXPIRES,
  MessageParameterType.LARGEST_OBJECT,
]);

/**
 * REQUEST_OK (SUBSCRIBE_NAMESPACE_OK / SUBSCRIBE_TRACKS_OK / PUBLISH_NAMESPACE_OK) の許可パラメータ
 *
 * draft-ietf-moq-transport-23 §9.19.16 (EXPIRES Parameter):
 * "It MAY appear in PUBLISH, SUBSCRIBE_OK, FETCH_OK, or any REQUEST_OK."
 */
export const NAMESPACE_OK_ALLOWED_PARAMS = new Set<number>([MessageParameterType.EXPIRES]);

/**
 * NAMESPACE メッセージの許可パラメータ
 *
 * draft-ietf-moq-transport-23 §9.15 (NAMESPACE):
 * "Parameters: The parameters are defined in Section 9.19."
 * §9.15 は PUBLISH_NAMESPACE (§9.13) / SUBSCRIBE_NAMESPACE (§9.14) のように
 * 「出現できるパラメータ」を列挙していないが、§9.19 の各パラメータ定義の
 * "It MAY appear in ..." のいずれにも NAMESPACE は含まれていない。つまり現在の
 * draft が NAMESPACE に定義するパラメータは存在せず、Parameters フィールドは
 * 拡張が NAMESPACE 用のパラメータを定義するための枠である。
 *
 * draft-ietf-moq-transport-23 §9.19.1 (Parameter Scope):
 * "Each Message Parameter definition indicates the message types in which it can
 *  appear, and each control message definition lists the parameters it allows.
 *  If a parameter appears in some other type of message, the receiving endpoint
 *  MUST close the session with INVALID_PARAMETER."
 * したがって現在は空集合であり、NAMESPACE で既知の Message Parameter を受信した
 * 場合はスコープ違反として INVALID_PARAMETER でセッションを閉じる (未知の型は
 * decodeParameters が同じ INVALID_PARAMETER で拒否する)。拡張が NAMESPACE 用の
 * パラメータを定義し、本実装がその拡張を交渉できるようになった場合は、この集合へ
 * 追加する。
 */
export const NAMESPACE_ALLOWED_PARAMS = new Set<number>();

/**
 * subscription 系 REQUEST_UPDATE の許可パラメータ
 *
 * draft-ietf-moq-transport-23 §9.19 の各パラメータ定義が、通常の
 * subscription (SUBSCRIBE / PUBLISH / FETCH) を対象とする REQUEST_UPDATE で
 * 出現を許可する型の集合である。
 *
 * - AUTHORIZATION_TOKEN (§9.19.2): REQUEST_UPDATE に出現可能。
 * - OBJECT_DELIVERY_TIMEOUT (§9.19.4) / SUBGROUP_DELIVERY_TIMEOUT (§9.19.3):
 *   REQUEST_UPDATE に出現可能。
 * - SUBSCRIBER_PRIORITY (§9.19.7): REQUEST_UPDATE (for a subscription or FETCH)。
 * - PAUSED (§9.19.18): REQUEST_UPDATE (for a subscription or a
 *   SUBSCRIBE_TRACKS request)。
 * - LOCATION_FILTER (§9.19.9): REQUEST_UPDATE (for a subscription)。
 * - NEW_GROUP_REQUEST (§9.19.19): REQUEST_UPDATE for a subscription。
 * - FILL_PARAMETERS (§9.19.15): REQUEST_UPDATE (for a subscription)。
 * - Range Filters (§3.3.2): SUBGROUP_FILTER / OBJECTID_FILTER /
 *   PRIORITY_FILTER / OBJECT_PROPERTY_FILTER は REQUEST_UPDATE (on a
 *   subscription, from the subscriber only)。
 *
 * TRACK_NAMESPACE_PREFIX (§9.19.20) は namespace 系
 * (SUBSCRIBE_NAMESPACE / SUBSCRIBE_TRACKS) の REQUEST_UPDATE にのみ出現可能な
 * ため、本集合には含めない。通常の PUBLISH / SUBSCRIBE 系 REQUEST_UPDATE で
 * 受信した場合は §9.19.1 の MUST により INVALID_PARAMETER でセッションを
 * 閉じる (NAMESPACE_REQUEST_UPDATE_ALLOWED_PARAMS を参照)。
 *
 * TRACK_PROPERTY_FILTER (0x29) も SUBSCRIBE_TRACKS とその REQUEST_UPDATE に
 * のみ出現可能なため、本集合には含めない。
 */
export const REQUEST_UPDATE_ALLOWED_PARAMS = new Set<number>([
  MessageParameterType.AUTHORIZATION_TOKEN,
  MessageParameterType.OBJECT_DELIVERY_TIMEOUT,
  MessageParameterType.SUBGROUP_DELIVERY_TIMEOUT,
  MessageParameterType.SUBSCRIBER_PRIORITY,
  MessageParameterType.PAUSED,
  MessageParameterType.LOCATION_FILTER,
  MessageParameterType.NEW_GROUP_REQUEST,
  // draft-ietf-moq-transport-23 §9.19.15: FILL_PARAMETERS (subscription の REQUEST_UPDATE)
  MessageParameterType.FILL_PARAMETERS,
  // draft-ietf-moq-transport-23 §3.3.2: Range Filters (subscription の REQUEST_UPDATE)
  MessageParameterType.SUBGROUP_FILTER,
  MessageParameterType.OBJECTID_FILTER,
  MessageParameterType.PRIORITY_FILTER,
  MessageParameterType.OBJECT_PROPERTY_FILTER,
]);

/** §3.3.2 / §9.5: publisher が送る更新では外側の Range Filter を許可しない。 */
export const PUBLISHER_REQUEST_UPDATE_ALLOWED_PARAMS = new Set<number>(
  [...REQUEST_UPDATE_ALLOWED_PARAMS].filter(
    (type) =>
      type < MessageParameterType.SUBGROUP_FILTER ||
      type > MessageParameterType.OBJECT_PROPERTY_FILTER,
  ),
);

/**
 * namespace 系 REQUEST_UPDATE の許可パラメータ
 *
 * draft-ietf-moq-transport-23 §9.5 (REQUEST_UPDATE) の SUBSCRIBE_NAMESPACE /
 * SUBSCRIBE_TRACKS 向け一覧に対応する。
 * - SUBSCRIBE_NAMESPACE: AUTHORIZATION_TOKEN (§9.19.2) / TRACK_NAMESPACE_PREFIX (§9.19.20)
 * - SUBSCRIBE_TRACKS: AUTHORIZATION_TOKEN / PAUSED (§9.19.18) /
 *   TRACK_PROPERTY_FILTER (§9.19.14) / TRACK_NAMESPACE_PREFIX
 *
 * moqt-js は SUBSCRIBE_NAMESPACE / SUBSCRIBE_TRACKS を送信するため、送信経路
 * (bidiSendNamespaceRequestUpdate) の防御的検証に使う。TRACK_PROPERTY_FILTER は
 * 現時点で送信 API を持たないが、§9.5 の一覧に合わせておき、将来 API を足した
 * ときに検証が漏れないようにする。
 */
export const NAMESPACE_REQUEST_UPDATE_ALLOWED_PARAMS = new Set<number>([
  MessageParameterType.TRACK_NAMESPACE_PREFIX,
  MessageParameterType.AUTHORIZATION_TOKEN,
  MessageParameterType.PAUSED,
  MessageParameterType.TRACK_PROPERTY_FILTER,
]);

/**
 * PUBLISH メッセージの許可パラメータ
 *
 * draft-ietf-moq-transport-23 §9.8 (PUBLISH):
 * PAUSED / GROUP_ORDER / SUBSCRIBER_PRIORITY / SUBGROUP_DELIVERY_TIMEOUT /
 * OBJECT_DELIVERY_TIMEOUT / LOCATION_FILTER を初期 Subscription Parameters
 * として運べる。§3.6.2 により SUBSCRIBE_TRACKS 由来の PUBLISH でも明示される。
 * NEW_GROUP_REQUEST / Range Filters は PUBLISH に出現できない。
 *
 * draft-ietf-moq-transport-23 §3.4 / §9.8:
 * PUBLISH の FILL_PARAMETERS は PUBLISH による初期 fill fetch を要求する。
 * 内側の Parameter は §9.19.15 Table 7 の許可型と decodeParameters が検証する。
 *
 * draft-ietf-moq-transport-23 §9.19.21 (SUBSCRIBE_TRACKS_ID):
 * SUBSCRIBE_TRACKS の結果として送信された PUBLISH にだけ出現する。受信側は
 * この値で PUBLISH を元の SUBSCRIBE_TRACKS の要求へ結び付ける (§3.6)。
 * PUBLISH 以外のメッセージで受信した場合は §9.19.1 の MUST により
 * INVALID_PARAMETER でセッションを閉じる (本集合に含めない)。
 *
 * draft-ietf-moq-transport-23 §3.6.2 (Parameters on SUBSCRIBE_TRACKS):
 * 「結果 PUBLISH に含める」と一般に述べるが、§9.8 の明示一覧には Range Filters /
 * INCLUDE_PROPERTIES が無い。本文間の不整合のため、本集合は §9.8 の明示一覧を
 * 優先し、一般文だけを根拠に許可型を広げない (SUBSCRIBE_TRACKS で送った
 * Range Filters / INCLUDE_PROPERTIES が PUBLISH に載っても受理しない)。
 */
export const PUBLISH_ALLOWED_PARAMS = new Set<number>([
  MessageParameterType.AUTHORIZATION_TOKEN,
  MessageParameterType.EXPIRES,
  MessageParameterType.LARGEST_OBJECT,
  MessageParameterType.PAUSED,
  MessageParameterType.GROUP_ORDER,
  MessageParameterType.OBJECT_DELIVERY_TIMEOUT,
  MessageParameterType.SUBGROUP_DELIVERY_TIMEOUT,
  MessageParameterType.SUBSCRIBER_PRIORITY,
  MessageParameterType.LOCATION_FILTER,
  MessageParameterType.SUBSCRIBE_TRACKS_ID,
  MessageParameterType.FILL_PARAMETERS,
]);

/**
 * SUBSCRIBE_TRACKS メッセージの許可パラメータ (受信側)
 *
 * draft-ietf-moq-transport-23 §9.17 (SUBSCRIBE_TRACKS):
 * "The parameters that can appear in a SUBSCRIBE_TRACKS are
 *  OBJECT_DELIVERY_TIMEOUT, AUTHORIZATION_TOKEN, SUBGROUP_DELIVERY_TIMEOUT,
 *  PAUSED, SUBSCRIBER_PRIORITY, LOCATION_FILTER, GROUP_ORDER,
 *  FILL_PARAMETERS, SUBGROUP_FILTER, OBJECTID_FILTER, PRIORITY_FILTER,
 *  OBJECT_PROPERTY_FILTER, TRACK_PROPERTY_FILTER and INCLUDE_PROPERTIES."
 *
 * draft-ietf-moq-transport-23 §9.19.1 (Parameter Scope):
 * この一覧に無い parameter を受信したら、セッションを INVALID_PARAMETER で
 * 閉じる (MUST)。REQUEST_UPDATE の許可集合は
 * NAMESPACE_REQUEST_UPDATE_ALLOWED_PARAMS を使う。
 */
export const SUBSCRIBE_TRACKS_ALLOWED_PARAMS = new Set<number>([
  MessageParameterType.OBJECT_DELIVERY_TIMEOUT,
  MessageParameterType.AUTHORIZATION_TOKEN,
  MessageParameterType.SUBGROUP_DELIVERY_TIMEOUT,
  MessageParameterType.PAUSED,
  MessageParameterType.SUBSCRIBER_PRIORITY,
  MessageParameterType.LOCATION_FILTER,
  MessageParameterType.GROUP_ORDER,
  MessageParameterType.FILL_PARAMETERS,
  MessageParameterType.SUBGROUP_FILTER,
  MessageParameterType.OBJECTID_FILTER,
  MessageParameterType.PRIORITY_FILTER,
  MessageParameterType.OBJECT_PROPERTY_FILTER,
  MessageParameterType.TRACK_PROPERTY_FILTER,
  MessageParameterType.INCLUDE_PROPERTIES,
]);

/**
 * FETCH_OK メッセージの許可パラメータ
 *
 * draft-ietf-moq-transport-23 §9.3 (REQUEST_OK):
 * FETCH_OK は REQUEST_OK の別名 (§1.5) であり、FETCH への成功応答として
 * EXPIRES と LARGEST_OBJECT を運べる。LARGEST_OBJECT は §3.2 / §9.19.17 により
 * Largest Object が要求範囲内のときだけ必須で、応答の終端確定に使う。
 * Track Properties は FETCH_OK でも populate される (§9.3)。
 */
export const FETCH_OK_ALLOWED_PARAMS = new Set<number>([
  MessageParameterType.EXPIRES,
  MessageParameterType.LARGEST_OBJECT,
]);

// ============================================================================
// 検証関数
// ============================================================================

/**
 * パラメータスコープを検証する
 *
 * draft-ietf-moq-transport-23 §9.19.1:
 * "Each Message Parameter definition indicates the message types in
 *  which it can appear, and each control message definition lists the
 *  parameters it allows.  If a parameter appears in some other type of
 *  message, the receiving endpoint MUST close the session with
 *  INVALID_PARAMETER."
 *
 * @param params - 検証するパラメータ配列
 * @param allowed - 許可パラメータ集合
 * @param contextName - コンテキスト名（エラーメッセージ用）
 * @returns バリデーション通過時は null、違反時は INVALID_PARAMETER の SessionError。
 *   呼び出し元は null でない場合、その文脈の保留中リクエストを reject したうえで
 *   closeWithError すること (保留が無い経路は closeWithError のみ)
 */
export function validateParameterScope(
  params: Array<{ type: number }>,
  allowed: Set<number>,
  contextName: string,
): SessionError | null {
  for (const param of params) {
    if (!allowed.has(param.type)) {
      return new SessionError(
        `parameter type 0x${param.type.toString(16)} not allowed in ${contextName}`,
        SessionErrorCode.INVALID_PARAMETER,
      );
    }
  }
  return null;
}

/**
 * 送信パラメータがメッセージ種別で許可されていることを検証する
 *
 * draft-ietf-moq-transport-23 §9.19 の各パラメータ定義が示す出現可能
 * メッセージに反する型を送信前に拒否する。受信側では §9.19.1 の MUST により
 * INVALID_PARAMETER でセッションが閉じられるため、送信側のローカル API 誤用
 * としてセッションを閉じず throw で呼び出し元へ返す。
 *
 * @param params - 検証するパラメータ配列
 * @param allowed - 許可パラメータ集合
 * @param contextName - コンテキスト名（エラーメッセージ用）
 * @throws Error 許可されない型が含まれる場合
 */
export function assertParametersAllowedForSend(
  params: Array<{ type: number }>,
  allowed: Set<number>,
  contextName: string,
): void {
  for (const param of params) {
    if (!allowed.has(param.type)) {
      throw new Error(`parameter type 0x${param.type.toString(16)} not allowed in ${contextName}`);
    }
  }
}
