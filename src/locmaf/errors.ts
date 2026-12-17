/**
 * LOCMAF のエラー型
 */

import { ProtocolViolationError, SessionErrorCode } from "../error";

/**
 * LOCMAF のローカル API を誤用したときに投げるエラー
 *
 * `CmafTrackInfo` や `LocmafChunk` の値が範囲外・相互矛盾する場合に使う。
 * 受信した Object payload の不正は `ProtocolViolationError`
 * (`SessionErrorCode.MALFORMED_OBJECT`) で通知するため、この型とは区別する。
 */
export class LocmafError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocmafError";
  }
}

/**
 * LOCMAF Object の解析・状態更新で見つかった不正を表す内部エラー
 *
 * 公開 API の境界 (`decodeObject` / `reconstructCanonicalChunk`) で
 * `ProtocolViolationError` または `LocmafError` に変換する。
 * メッセージには失敗した element type や field ID を含める。
 */
export class LocmafCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocmafCodecError";
  }
}

/**
 * 参照状態のない Group で delta header を受けたことを表すエラー
 *
 * 購読を Group の途中から始めた場合や、解析に失敗した Object の後に delta header が
 * 届いた場合に発生する。受信側は次の full header または rawBoxes まで待てばよい。
 * 通常の不正 payload と区別できるよう、ProtocolViolationError を継承して呼び出し側が
 * instanceof で判定できるようにする。
 */
export class LocmafMissingReferenceError extends ProtocolViolationError {
  constructor(message: string) {
    super(message, SessionErrorCode.MALFORMED_OBJECT);
    this.name = "LocmafMissingReferenceError";
  }
}
