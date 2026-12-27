/**
 * MOQT Object の型と、その値の検証
 * draft-ietf-moq-transport-23 Section 11 (Data Streams and Datagrams)
 *
 * Subgroup (Section 11.3) / Datagram (Section 11.2) / Fetch (Section 11.4) の
 * 各エンコーダ・デコーダが共有する型と検証を置く。特定の転送形態に依存する
 * 実装は置かない (各モジュールが個別に持つ)。
 */

import { ObjectStatus } from "../message/types";
import { ProtocolViolationError, SessionErrorCode } from "../error";
import { PropertyEncodingLimitReader } from "../properties";
import { MAX_VARINT } from "../varint";

// Priority Present の型で Publisher Priority が省略された場合のエラーメッセージ
// (encodeSubgroupHeader と encodeObjectDatagram で共通)
export const ERR_PUBLISHER_PRIORITY_REQUIRED =
  "publisherPriority is required when Priority Present bit is set";

/**
 * Publisher Priority の値域を検証する
 *
 * draft-ietf-moq-transport-23 §11.1 / §11.2 / §11.3.1 / §11.4.1:
 * Publisher Priority は 8 bit (0〜255) である。範囲外・非整数は
 * Uint8Array 化で黙って丸められるため、変換前に throw する。
 * 仕様の将来版で値域が変わる可能性がある。
 *
 * @throws Error 非整数または 0〜255 外の場合 (期待値と実際値を含む)
 */
export function validatePublisherPriority(priority: number): void {
  if (!Number.isInteger(priority) || priority < 0 || priority > 255) {
    throw new Error(`invalid publisher priority: ${priority}, expected integer 0 to 255`);
  }
}

/**
 * Group ID / Object ID の値域を検証して bigint で返す
 *
 * draft-ietf-moq-transport-23 §11.3.1 / §11.2:
 * Group ID / Object ID は 0 以上 2^64-1 以下の整数である
 * (varint 上限と一致し、単一出所化のため MAX_VARINT を使う)。
 * 不正値はローカル API 誤用のため throw で呼び出し元へ返す
 * (セッションは閉じない)。
 *
 * @throws Error 非整数・範囲外の場合 (期待値と実際値を含む)
 */
export function validateGroupAndObjectIdRange(
  kind: "group id" | "object id",
  value: number,
): bigint {
  if (!Number.isInteger(value)) {
    throw new Error(`invalid ${kind}: ${value}, expected integer 0 to ${MAX_VARINT}`);
  }
  const id = BigInt(value);
  if (id < 0n || id > MAX_VARINT) {
    throw new Error(`invalid ${kind}: ${value}, expected 0 to ${MAX_VARINT}`);
  }
  return id;
}

/**
 * Object Status の値を検証する
 *
 * draft-ietf-moq-transport-23 §11.1.1:
 * "If an endpoint receives any other value, it SHOULD close the session
 *  with INVALID_OBJECT_STATUS (Section 12.2)."
 */
export function validateObjectStatus(status: number): void {
  if (
    status !== ObjectStatus.NORMAL &&
    status !== ObjectStatus.END_OF_GROUP &&
    status !== ObjectStatus.END_OF_TRACK
  ) {
    throw new ProtocolViolationError(
      `invalid object status: 0x${status.toString(16)}, expected 0x0, 0x3, or 0x4`,
      SessionErrorCode.INVALID_OBJECT_STATUS,
    );
  }
}

/** §11.1.2: Properties を受信できるのは Status が Normal の Object に限る。 */
export function validateReceivedObjectStatus(status: ObjectStatus, hasProperties: boolean): void {
  validateObjectStatus(status);
  if (status !== ObjectStatus.NORMAL && hasProperties) {
    throw new ProtocolViolationError(
      "properties on non-Normal status object",
      SessionErrorCode.INVALID_OBJECT_STATUS,
    );
  }
}

/** 未完了 Object の先頭を基準に、到着済みの Property 列だけを検査する。 */
export class PendingObjectProperties {
  private readonly limits = new PropertyEncodingLimitReader();

  constructor(
    private readonly start: number,
    readonly minimumBytes: number,
  ) {}

  check(data: Uint8Array, objectOffset = 0): void {
    this.limits.check(data.subarray(objectOffset + this.start, objectOffset + this.minimumBytes));
  }
}

/**
 * 受信した Object
 */
export interface MoqtObject {
  groupId: bigint;
  /** Datagram と、それを FETCH で再取得した Object には Subgroup ID がない (§11.4.1.1)。 */
  subgroupId?: bigint;
  objectId: bigint;
  /**
   * Publisher Priority
   * draft-ietf-moq-transport-23 §10.4 / §11.3.1 / §11.2.1
   *
   * Subgroup Header / Object Datagram で Priority が省略された場合 (DEFAULT_PRIORITY
   * ビットが 1) は、購読を確立した control message の DEFAULT_PUBLISHER_PRIORITY
   * Track Property (省略時 128) を継承する。受信経路 (SubscriberImpl) が配送前に
   * 解決して設定するため、フィルタ評価とアプリのコールバックでは継承値が見える。
   * FETCH オブジェクトは §11.4.1.1 Table 10 の継承規則 (直近オブジェクトの
   * Priority) で解決される。
   */
  publisherPriority?: number;
  status: ObjectStatus;
  properties?: Uint8Array;
  payload: Uint8Array;
  /**
   * Object Delivery Timeout（ミリ秒）
   * draft-ietf-moq-transport-23 Section 10.2 / Section 5.2
   *
   * subgroup 先頭オブジェクトの Object Property から抽出される。
   * 先頭以外・Fetch・Datagram では設定されない。
   */
  objectDeliveryTimeout?: bigint;
  /**
   * Subgroup Delivery Timeout（ミリ秒）
   * draft-ietf-moq-transport-23 Section 10.1 / Section 5.2
   *
   * subgroup 先頭オブジェクトの Object Property から抽出される。
   * 先頭以外・Fetch・Datagram では設定されない。
   */
  subgroupDeliveryTimeout?: bigint;
  /**
   * fill fetch ストリーム経由で届いたかどうか
   * draft-ietf-moq-transport-23 §3.1 (Subscriptions) / §3.4 (Fill Semantics)
   *
   * §3.1 が「An object published or received in a subgroup or datagram is
   * *subscription-delivered*.」、§3.4 が「An object delivered on the fill fetch
   * stream is *fill-delivered*.」と定める。購読の object コールバック文脈では、true は
   * fill-delivered (fill fetch ストリーム経由)、未設定は subscription-delivered (subgroup / datagram
   * 経由) を示す。fill 範囲と subscription の Location Filter が重なると
   * 同一 Location が両経路で届き得るため、アプリはこの値で区別する。
   * FETCH (Session.fetch) 経由では設定されない。
   * 実装が false を設定することはなく、判定は真偽値として行う。
   */
  fillDelivered?: boolean;
}
