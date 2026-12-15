/**
 * CMAF Header の生成と解析のエラー型
 */

/**
 * CMAF Header の生成と解析のローカル API が不正な入力を受け取ったときに投げるエラー
 *
 * 生成では未対応 codec、入力値の範囲外、OpusHead / AudioSpecificConfig の不正に
 * 使う。解析では ISO BMFF の box 構造の破損、必須 box の欠落・重複、
 * 未対応 version、保護情報の矛盾に使う。
 * 受信した Object payload の不正を表す `ProtocolViolationError` とは区別する。
 * メッセージは英語で、末尾にピリオドを付けず、期待値と実際値を含める。
 */
export class CmafError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CmafError";
  }
}
