/**
 * 映像 codec ごとの CENC subsample mapper を選ぶ入口
 *
 * LOCMAF Publisher は WebCodecs の映像 encoder が出力した sample を、codec ごとの
 * mapper で clear / protected の範囲に分けてから CENC で暗号化する。mapper は
 * sequence header や参照フレームの状態を sample 間で保持するため、track ごとに
 * 1 個を作り、sample をデコード順に渡すこと。
 */

import { Av1SubsampleMapper } from "./av1";
import { HevcSubsampleMapper } from "./hevc";
import type { CencSubsampleMapper, CencSubsampleMapperConfig } from "./types";
import { Vp9SubsampleMapper } from "./vp9";

/** 映像 codec のうち CENC subsample 範囲を生成できるもの */
export type VideoCencSubsampleCodec = "vp9" | "av1" | "h265";

/**
 * 映像 codec に対応する mapper を作る
 *
 * @param codec - 映像 codec
 * @param config - H.265 では hvcC、AV1 では av1C を含む設定
 * @throws 未対応の codec、または H.265 で hvcC が無いとき
 */
export function createVideoCencSubsampleMapper(
  codec: VideoCencSubsampleCodec,
  config: CencSubsampleMapperConfig = {},
): CencSubsampleMapper {
  switch (codec) {
    case "vp9":
      return new Vp9SubsampleMapper();
    case "av1":
      return new Av1SubsampleMapper(config);
    case "h265":
      return new HevcSubsampleMapper(config);
    default: {
      const unsupported: never = codec;
      throw new Error(`unsupported video codec for CENC subsampling: ${String(unsupported)}`);
    }
  }
}

export type { CencSubsampleMapper, CencSubsampleMapperConfig } from "./types";
