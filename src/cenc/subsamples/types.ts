/**
 * 映像 codec ごとに CENC の subsample 範囲を生成するための共通型
 *
 * CENC の `cenc` は sample を clear と protected の組に分けて暗号化する。映像
 * codec の binding は、デコーダーが復号前に読むヘッダーや NAL / OBU の構造を
 * clear に保つことを求める。このモジュールは、その範囲を sample ごとに返す
 * mapper の境界を定める。
 */

import type { CencSubsample } from "../ctr";

/**
 * codec ごとの subsample 範囲を返す mapper
 *
 * `subsamples` は sample 全体を隙間なく覆う必要がある。呼び出し側は返された
 * 範囲の clear / protected の合計が `sample.length` と一致することを確認する。
 * 解析できない bitstream では、不正な CENC metadata を作らず Error を投げる。
 */
export interface CencSubsampleMapper {
  /**
   * 1 sample の subsample 範囲を返す
   *
   * @param sample - 符号化された 1 sample のバイト列。空の sample は不正
   * @returns sample 全体を覆う clear / protected の組
   * @throws bitstream が想定外の形式、または sample が空の場合
   */
  subsamples(sample: Uint8Array): readonly CencSubsample[];
}

/**
 * H.265 など、codec 設定を必要とする mapper に渡す設定
 */
export interface CencSubsampleMapperConfig {
  /**
   * WebCodecs の decoder config から得た codec 設定
   *
   * H.265 では hvcC (HEVCDecoderConfigurationRecord)、AV1 では av1C を渡す。
   * codec 設定を使わない mapper では省略できる。
   */
  readonly description?: Uint8Array;
}
