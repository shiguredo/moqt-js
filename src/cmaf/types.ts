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
 * CMAF Header に書き込む CENC 保護設定
 *
 * ISO/IEC 23001-7 の `sinf` > `frma` / `schm` / `schi` > `tenc` を生成する。
 * 保護された CMAF track の Header に `sinf` を置く MUST は
 * draft-ietf-moq-cmsf-02 §5.3 にあり、LOCMAF の scheme 識別は
 * draft-einarsson-moq-locmaf-02 §13.1 による。生成で対応するのは `cenc` のみであり、
 * `default_isProtected` は 1 固定である。仕様の改訂で scheme_type や tenc のフィールドが
 * 変わる可能性がある。
 */
export interface CmafProtectionOptions {
  /** schm.scheme_type。生成で対応するのは cenc のみ */
  readonly scheme: "cenc";
  /** tenc.default_KID (16 バイト) */
  readonly defaultKID: Uint8Array;
  /** tenc.default_Per_Sample_IV_Size。8 または 16 */
  readonly defaultPerSampleIvSize: 8 | 16;
}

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
  /** CENC で保護する場合の設定。省略時は保護しない track を作る */
  protection?: CmafProtectionOptions;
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

/**
 * CMAF Header から取り出す再生用の codec 設定
 *
 * WebCodecs の decoder config に渡す sample entry の 4CC と description を表す。
 * 保護された sample entry (encv / enca) では、内側の codec を `sinf` の `frma` から
 * 取り出す (ISO/IEC 14496-12 §8.12.3、ISO/IEC 23001-7)。`description` は WebCodecs の
 * `VideoDecoderConfig.description` / `AudioDecoderConfig.description` にそのまま
 * 渡せる形式である。仕様の改訂で sample entry や設定 box のレイアウトが変わる可能性がある。
 */
export interface CmafPlaybackCodec {
  /**
   * sample entry の 4CC
   *
   * 保護された encv / enca では、`sinf` の `frma` が指す保護前の sample entry の 4CC に
   * なる。例: `avc1`、`hvc1`、`mp4a`、`vp08`、`Opus`。
   */
  readonly sampleEntryType: string;
  /**
   * codec 設定 box の payload
   *
   * - avc1 / avc3: avcC の payload (box header を含まない)
   * - hvc1 / hev1: hvcC の payload (box header を含まない)
   * - mp4a: esds の DecoderSpecificInfo の payload (AudioSpecificConfig)
   *
   * vp08 / vp09 / av01 / Opus は codec 設定を持たないため省略する。値は入力の
   * Uint8Array とは別に確保したコピーであり、呼び出し側が保持・変更できる。
   */
  readonly description?: Uint8Array;
}

/**
 * CMAF Header から取り出す CENC 保護情報
 *
 * ISO/IEC 23001-7 の `schm` (Scheme Type Box) の `scheme_type` と、
 * `sinf` > `schi` > `tenc` (Track Encryption Box) の既定値である。
 * draft-einarsson-moq-locmaf-02 §13.1 は、保護スキームを `tenc.default_isProtected` と
 * `schm.scheme_type` で示し、cbcs の constant IV とパターンを CMAF Header に置くと定める。
 * 仕様の改訂で tenc のフィールドや制約が変わる可能性がある。
 */
export interface CmafPlaybackProtection {
  /** schm.scheme_type。`cenc` または `cbcs` */
  readonly schemeType: string;
  /** tenc.default_isProtected。false のときは IV の組み合わせを検証しない */
  readonly defaultIsProtected: boolean;
  /** tenc.default_Per_Sample_IV_Size。cenc では 8 または 16、cbcs では 0 */
  readonly defaultPerSampleIvSize: number;
  /** tenc.default_KID (16 バイト)。入力とは別に確保したコピー */
  readonly defaultKID: Uint8Array;
  /**
   * tenc.default_constant_IV
   *
   * tenc が constant IV を持つときだけ存在する。`default_isProtected` が true かつ
   * `default_Per_Sample_IV_Size` が 0 のときだけ `constant_IV_size` とともに現れる
   * (ISO/IEC 23001-7)。入力とは別に確保したコピーである。
   */
  readonly defaultConstantIV?: Uint8Array;
  /**
   * tenc.default_crypt_byte_block
   *
   * tenc version 1 の pattern byte の上位 4 bit。tenc version 0 は pattern を持たない
   * ため 0 になる。cbcs は pattern を必須とするが、値の検証は呼び出し側が行う。
   */
  readonly defaultCryptByteBlock: number;
  /** tenc.default_skip_byte_block。tenc version 1 の pattern byte の下位 4 bit */
  readonly defaultSkipByteBlock: number;
}

/**
 * CMAF Header から取り出した再生用の情報
 *
 * LOCMAF / CMAF の CMAF Header (ftyp + moov) を、WebCodecs での再生と CENC 復号に
 * 必要な形にまとめたものである。draft-einarsson-moq-locmaf-02 §6 は receiver が
 * CMAF Header から track-encryption 情報を含む再構成パラメータを取り出すことを求める。
 * 仕様の改訂で構成要素が変わる可能性がある。
 */
export interface CmafPlaybackHeader {
  /** LOCMAF の再構成に使う track 情報 (parseCmafHeader と同じ値) */
  readonly trackInfo: CmafTrackInfo;
  /** 再生に使う codec 設定 */
  readonly codec: CmafPlaybackCodec;
  /**
   * 保護された sample entry (encv / enca) の CENC 保護情報
   *
   * 保護されていない sample entry では省略する。保護されていない sample entry に
   * sinf / tenc が付いていても、ここでは保護情報として扱わない。
   */
  readonly protection?: CmafPlaybackProtection;
}
