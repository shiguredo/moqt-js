/**
 * 受信 TRACK_STATUS の処理 (publisher ロール)
 *
 * draft-ietf-moq-transport-23 §9.12 (TRACK_STATUS):
 * "If successful, the publisher responds with a TRACK_STATUS_OK with the same
 *  parameters and Track Properties it would have set in a SUBSCRIBE_OK."
 *
 * moqt-js はクライアント専用だが、relay から publisher として PUBLISH の購読を
 * 確立した後、その Track の状態を TRACK_STATUS で問い合わされることがある。
 * これまでは未対応リクエストとして NOT_SUPPORTED を返していた。ここでは公開済み
 * Track registry から LARGEST_OBJECT / EXPIRES / Track Properties を取り出し、
 * TRACK_STATUS_OK を組み立てる。
 *
 * 応答の送信とストリームの終端は incoming.ts が行う。このモジュールは応答内容の
 * 決定だけを担当する (ストリームを持たないため単体で検証できる)。
 */

import { RequestErrorCode, SessionError, SessionErrorCode } from "../error";
import {
  decodeTrackStatusPayload,
  encodeLocation,
  isRejectedReceiveNamespace,
  MessageParameterType,
  type Parameter,
} from "../message";
import { TRACK_STATUS_ALLOWED_PARAMS, validateParameterScope } from "../message/parameterScope";
import type { Property } from "../properties";
import { encodeVarint } from "../varint";
import { fullTrackNameKeyFromBytes } from "../fullTrackName";
import { DUPLICATE_AUTH_TOKEN_REASON, processIncomingAuthorizationTokens } from "./authTokenCache";
import { toSessionCloseError } from "./errors";
import type { SessionInternal } from "./types";

/** TRACK_STATUS_OK を返す決定 */
export interface IncomingTrackStatusOkDecision {
  kind: "ok";
  /** TRACK_STATUS_OK の Message Parameters */
  parameters: Parameter[];
  /** TRACK_STATUS_OK の Track Properties */
  trackProperties: Property[];
}

/** REQUEST_ERROR を返す決定 */
export interface IncomingTrackStatusErrorDecision {
  kind: "error";
  code: RequestErrorCode;
  reasonPhrase: string;
}

/**
 * 受信 TRACK_STATUS への応答内容
 *
 * null はセッションを閉じたことを表す。呼び出し側はそれ以上応答を書かない。
 */
export type IncomingTrackStatusDecision =
  | IncomingTrackStatusOkDecision
  | IncomingTrackStatusErrorDecision;

/**
 * 受信 TRACK_STATUS を検証し、応答内容を決める
 *
 * @param session - 公開済み Track registry を持つセッション
 * @param payload - TRACK_STATUS のメッセージ本文 (Request ID を含む)
 * @returns TRACK_STATUS_OK / REQUEST_ERROR の内容。セッションを閉じた場合は null
 */
export function incomingTrackStatusDecide(
  session: SessionInternal,
  payload: Uint8Array,
): IncomingTrackStatusDecision | null {
  let decoded: ReturnType<typeof decodeTrackStatusPayload>;
  try {
    decoded = decodeTrackStatusPayload(payload);
  } catch (error) {
    // draft-ietf-moq-transport-23 §9:
    // Message Body 長とデコード消費バイト数の不一致は MALFORMED_MESSAGE である。
    session.closeWithError(
      toSessionCloseError(error) ??
        new SessionError(
          `invalid TRACK_STATUS payload: ${error instanceof Error ? error.message : String(error)}`,
          SessionErrorCode.MALFORMED_MESSAGE,
        ),
    );
    return null;
  }

  // draft-ietf-moq-transport-23 §6.4.2.1 (Request ID):
  // サーバーが生成した Request ID は奇数であり、セッション内で再利用できない。
  const requestIdError = session.validateIncomingRequestId(decoded.requestId);
  if (requestIdError !== null) {
    session.closeWithError(requestIdError);
    return null;
  }

  // draft-ietf-moq-transport-23 §9.19.1 (Parameter Scope):
  // TRACK_STATUS に載らない配送条件の parameter は INVALID_PARAMETER でセッションを
  // 閉じる (MUST)。REQUEST_ERROR では返さない。
  const scopeError = validateParameterScope(
    decoded.parameters,
    TRACK_STATUS_ALLOWED_PARAMS,
    "TRACK_STATUS",
  );
  if (scopeError !== null) {
    session.closeWithError(scopeError);
    return null;
  }

  // draft-ietf-moq-transport-23 §8.9 / §9.19.2:
  // セッションエラーにならない拒否でも REGISTER は有効にする。認可トークンの処理は
  // 応答の受理判定より前に行う (受信 SUBSCRIBE_TRACKS / PUBLISH と同じ順序)。
  const authResult = processIncomingAuthorizationTokens(
    session,
    decoded.requestId,
    decoded.parameters,
  );
  if (authResult === "closed") {
    return null;
  }
  if (authResult === "duplicate-token") {
    return {
      kind: "error",
      code: RequestErrorCode.MALFORMED_AUTH_TOKEN,
      reasonPhrase: DUPLICATE_AUTH_TOKEN_REASON,
    };
  }

  // draft-ietf-moq-transport-23 §2.4.3 / §6.5:
  // 予約 namespace は DOES_NOT_EXIST で拒否する。
  if (isRejectedReceiveNamespace(decoded.trackNamespace.tuple)) {
    return {
      kind: "error",
      code: RequestErrorCode.DOES_NOT_EXIST,
      reasonPhrase: "request references reserved namespace",
    };
  }

  const trackKey = fullTrackNameKeyFromBytes(decoded.trackNamespace.tuple, decoded.trackName);
  const track = session.publishedTracks.get(trackKey);
  if (track === undefined || track.publishers.size === 0) {
    return {
      kind: "error",
      code: RequestErrorCode.DOES_NOT_EXIST,
      reasonPhrase: "track not found",
    };
  }

  // draft-ietf-moq-transport-23 §9.19.22 (INCLUDE_PROPERTIES Parameter):
  // 0 のときは Track Properties を空にする。省略時と 1 のときは PUBLISH で
  // 公開した Track Properties を返す。
  const includePropertiesParameter = decoded.parameters.find(
    (parameter) => parameter.type === MessageParameterType.INCLUDE_PROPERTIES,
  );
  const includeProperties = includePropertiesParameter?.value[0] !== 0;
  const trackProperties = includeProperties ? [...track.trackProperties] : [];

  // draft-ietf-moq-transport-23 §9.3 (REQUEST_OK):
  // TRACK_STATUS_OK の許可パラメータは EXPIRES と LARGEST_OBJECT のみである。
  const parameters: Parameter[] = [];
  if (track.expires !== undefined) {
    parameters.push({
      type: MessageParameterType.EXPIRES,
      value: encodeVarint(track.expires),
    });
  }
  const largest = track.sharedLargestLocation.largest;
  if (largest !== null) {
    parameters.push({
      type: MessageParameterType.LARGEST_OBJECT,
      value: encodeLocation(largest),
    });
  }

  return { kind: "ok", parameters, trackProperties };
}
