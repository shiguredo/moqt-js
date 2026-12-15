/**
 * CMAF Header 生成の型
 *
 * ISO/IEC 14496-12 (ISO BMFF)、ISO/IEC 23000-19 (CMAF)、VP Codec ISO Media
 * File Format Binding、Opus in ISOBMFF に基づく。draft-einarsson-moq-locmaf-02 §6
 * が求める単一 trak の ftyp + moov を生成するために使う。
 * 各仕様の改訂で field の意味や制約が変わる可能性がある。
 */

import type { CmafTrackInfo } from "../locmaf/types";

/**
 * 映像の色情報 (vpcC の色域フィールド)
 *
 * VP Codec ISO Media File Format Binding の vpcC にそのまま入れる値である。
 * 各フィールドを省略した場合は BT.709 (primaries / transfer / matrix は 1) と
 * limited range (fullRange は false) を使う。
 */
export interface CmafColorSpace {
  /** colour_primaries (ITU-T H.273)。省略時は 1 (BT.709) */
  primaries?: number;
  /** transfer_characteristics (ITU-T H.273)。省略時は 1 (BT.709) */
  transfer?: number;
  /** matrix_coefficients (ITU-T H.273)。省略時は 1 (BT.709) */
  matrix?: number;
  /** video_full_range_flag。省略時は false (limited range) */
  fullRange?: boolean;
}

/**
 * 映像 track の設定
 */
export interface CmafVideoConfig {
  /** track 種別 */
  kind: "video";
  /**
   * `vp8`、`vp09.PP.LL.DD`、`av01.P.LLT.DD`、または `hvc1...` / `hev1...`
   *
   * VP9 は profile 0 / 2、bit depth 8 / 10 / 12 に対応する。AV1 は Main profile
   * (seq_profile 0)、monochrome なし、4:2:0、bit depth 8 / 10 に対応する。AV1 は
   * `.M.CCC.cp.tc.mc.F` の optional field を全部付けた codec 文字列も受け付ける。
   * H.265 は hvc1 / hev1 の codec 文字列に対応する。hvcC から導出した codec 文字列と
   * 一致する必要があり、hvcC は description で渡す。
   */
  codec: string;
  /** 映像の幅 (1..65535) */
  width: number;
  /** 映像の高さ (1..65535) */
  height: number;
  /**
   * VP8 / VP9 / AV1 では使わない。H.265 では必須
   *
   * vpcC の codec_initialization_data は VP8 / VP9 では空であり、AV1 の av1C は
   * codec 文字列から作るため、この値は CMAF Header に含めない。H.265 では WebCodecs の
   * `EncodedVideoChunkMetadata.decoderConfig.description` として得られる
   * HEVCDecoderConfigurationRecord (hvcC) の payload (box header を含まない) を渡す。
   * hvcC の検証と codec 文字列の導出は src/cmaf/hevc.ts が行う。
   */
  description?: Uint8Array;
  /**
   * 映像の色情報。省略時は BT.709 / limited range
   *
   * VP8 / VP9 では vpcC に書く。AV1 では colr (nclx) に書く。AV1 の codec 文字列が
   * optional field の色情報を持っている場合はそちらを使い、この値を指定した場合は
   * この値を優先する。
   */
  colorSpace?: CmafColorSpace;
}

/**
 * 音声 track の設定
 */
export interface CmafAudioConfig {
  /** track 種別 */
  kind: "audio";
  /** `opus` または `mp4a.40.2` */
  codec: string;
  /** サンプリングレート (Hz) */
  sampleRate: number;
  /** チャンネル数。Opus は 1..2、AAC-LC は 1..6 または 8 (7 は非対応) */
  channelCount: number;
  /**
   * codec の設定
   *
   * Opus では OpusHead、AAC-LC では AudioSpecificConfig として読む。
   * Opus の description が無い場合は preSkip 312 / inputSampleRate =
   * sampleRate / outputGain 0 の dOps を生成する。AAC-LC の description が
   * 無い場合は sampleRate と channelCount から AAC-LC の ASC を組み立てる。
   */
  description?: Uint8Array;
}

/**
 * track の設定
 */
export type CmafTrackConfig = CmafVideoConfig | CmafAudioConfig;

/**
 * CMAF Header の生成オプション
 */
export interface CmafHeaderOptions {
  /** trak の track_ID。1..4294967294 (next_track_ID が u32 に収まる範囲) */
  trackId: number;
  /** mdhd の timescale。1..4294967295 */
  timescale: number;
  /** 単一 trak の設定 */
  track: CmafTrackConfig;
}

/**
 * CMAF Header の生成結果
 */
export interface CmafHeaderResult {
  /** 生成した ftyp + moov のバイト列 */
  bytes: Uint8Array;
  /** 生成した CMAF Header から読み取れる track 情報 */
  trackInfo: CmafTrackInfo;
}
