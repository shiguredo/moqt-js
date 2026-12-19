/**
 * CMAF Header の生成と解析
 *
 * 単一 trak の CMAF Header (ftyp + moov) を TypeScript のみで生成し、LOCMAF の
 * 再構成に必要な情報と、WebCodecs での再生・CENC 復号に使う codec 設定と保護情報を
 * bytes から解析する。LOCMAF Publisher は生成した Header を初期化セグメントとして使う。
 * 各 box のレイアウトは ISO/IEC 14496-12、ISO/IEC 23000-19、ISO/IEC 23001-7、
 * VP Codec ISO Media File Format Binding、AV1 Codec ISO Media File Format
 * Binding、ISO/IEC 14496-15 (HEVC)、Opus in ISOBMFF、ISO/IEC 14496-3 に基づく。
 * draft-einarsson-moq-locmaf-02 §6 は CMAF Header が単一 trak の ftyp + moov であることを
 * 求め、その解析を呼び出し側が行う。仕様の改訂で field の意味や制約が変わる可能性がある。
 */

export { CmafError } from "./errors";
export { buildCmafHeader } from "./header";
export { deriveHevcCodecString } from "./hevc";
export { parseCmafHeader, parseCmafPlaybackHeader } from "./parse";
export type {
  CmafAudioConfig,
  CmafColorSpace,
  CmafHeaderOptions,
  CmafHeaderResult,
  CmafPlaybackCodec,
  CmafPlaybackHeader,
  CmafPlaybackProtection,
  CmafProtectionOptions,
  CmafTrackConfig,
  CmafVideoConfig,
} from "./types";
