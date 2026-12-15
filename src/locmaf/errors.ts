/**
 * LOCMAF のエラー型
 */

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
