/**
 * LOCMAF の定数
 *
 * draft-einarsson-moq-locmaf-02 (LOCMAF version 0.4) の §7〜§15 に基づく。
 * LOCMAF は draft であり、将来の改訂で element_type / field ID / 制限値が
 * 変更される可能性がある。
 */

/**
 * 本実装が対応する LOCMAF packaging version
 *
 * draft-einarsson-moq-locmaf-02 §5: catalog の `packagingMetadata` の
 * `version` キーに載せる値は 0.4 である。
 */
export const LOCMAF_VERSION = "0.4";

/**
 * LOCMAF Object payload の先頭に現れる要素の種別
 *
 * draft-einarsson-moq-locmaf-02 §7.1 Table 2。
 */
export const LocmafElementType = {
  /** moof より前の ISO BMFF box */
  GEN_BOX: 1n,
  /** 絶対値を運ぶ locmafHeader */
  FULL_HEADER: 2n,
  /** 直前の chunk との差分を運ぶ locmafHeader */
  DELTA_HEADER: 3n,
  /** Object 全体が 1 つの rawBoxes 要素になる形 */
  RAW_BOXES: 4n,
} as const;

/**
 * locmafHeader の property block に現れる field ID
 *
 * draft-einarsson-moq-locmaf-02 §10 Table 3。値は vi64 で表す。
 */
export const LocmafFieldId = {
  TRUN_SAMPLE_SIZES: 1n,
  TFHD_SAMPLE_DESCRIPTION_INDEX: 2n,
  TRUN_SAMPLE_DURATIONS: 3n,
  TFHD_DEFAULT_SAMPLE_DURATION: 4n,
  TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS: 5n,
  TFHD_DEFAULT_SAMPLE_SIZE: 6n,
  TRUN_SAMPLE_FLAGS: 7n,
  TFHD_DEFAULT_SAMPLE_FLAGS: 8n,
  SENC_INITIALIZATION_VECTOR: 9n,
  TFDT_BASE_MEDIA_DECODE_TIME: 10n,
  SENC_SUBSAMPLE_COUNT: 11n,
  TRUN_FIRST_SAMPLE_FLAGS: 12n,
  SENC_BYTES_OF_CLEAR_DATA: 13n,
  TRUN_SAMPLE_COUNT: 14n,
  SENC_BYTES_OF_PROTECTED_DATA: 15n,
  SENC_PER_SAMPLE_IV_SIZE: 16n,
  MFHD_SEQUENCE_NUMBER: 18n,
  MFHD_SEQUENCE_NUMBER_STEP: 20n,
  DELTA_DELETED_LOCMAF_IDS: 27n,
} as const;

/**
 * 1 chunk に含められる sample 数の防御的上限
 *
 * LOCMAF-02 は trunSampleCount に上限を定めていないが、sample 数に比例した
 * 配列を確保するため、悪意ある入力で巨大なメモリを確保しないように上限を置く。
 * 低遅延 CMAF の chunk は通常 1〜数 sample であり、48 kHz 音声でも 1 秒あたり
 * 48,000 sample であるため、65,536 は 1 秒強の音声 chunk を許す実用的な上限である。
 */
export const MAX_SAMPLES_PER_CHUNK = 65_536;

/** ISO BMFF の 32 bit box size で表現できる最大値 */
export const MAX_BOX_SIZE = 0xffff_ffff;

/** genBox の box_size (box_name と payload の合計) の上限 */
export const MAX_GEN_BOX_SIZE = 0xffff_fffb;

/** mdat payload の上限 (8 + payload 長が 32 bit に収まること) */
export const MAX_MDAT_PAYLOAD = 0xffff_fff7;

/** tfhd の default-base-is-moof (ISO/IEC 14496-12 §8.8.7.1) */
export const TFHD_DEFAULT_BASE_IS_MOOF = 0x0002_0000;

/** tfhd の sample-description-index-present */
export const TFHD_SAMPLE_DESCRIPTION_INDEX_PRESENT = 0x0000_0002;

/** tfhd の default-sample-duration-present */
export const TFHD_DEFAULT_SAMPLE_DURATION_PRESENT = 0x0000_0008;

/** tfhd の default-sample-size-present */
export const TFHD_DEFAULT_SAMPLE_SIZE_PRESENT = 0x0000_0010;

/** tfhd の default-sample-flags-present */
export const TFHD_DEFAULT_SAMPLE_FLAGS_PRESENT = 0x0000_0020;

/** trun の data-offset-present */
export const TRUN_DATA_OFFSET_PRESENT = 0x0000_0001;

/** trun の first-sample-flags-present */
export const TRUN_FIRST_SAMPLE_FLAGS_PRESENT = 0x0000_0004;

/** trun の sample-duration-present */
export const TRUN_SAMPLE_DURATION_PRESENT = 0x0000_0100;

/** trun の sample-size-present */
export const TRUN_SAMPLE_SIZE_PRESENT = 0x0000_0200;

/** trun の sample-flags-present */
export const TRUN_SAMPLE_FLAGS_PRESENT = 0x0000_0400;

/** trun の sample-composition-time-offsets-present */
export const TRUN_SAMPLE_CTO_PRESENT = 0x0000_0800;

/** senc の senc_use_subsamples */
export const SENC_USE_SUBSAMPLES = 0x0000_0002;

/**
 * senc box の先頭から最初の per-sample 補助情報までの固定長
 *
 * box header 8 + version/flags 4 + sample_count 4。
 */
export const SENC_AUX_OFFSET_FROM_BOX_START = 16;

/**
 * 本実装が出力する version 0 の saio box の長さ
 *
 * box header 8 + version/flags 4 + entry_count 4 + 32 bit offset 4。
 */
export const SAIO_LEN = 20;
