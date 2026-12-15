/**
 * LOCMAF の型
 *
 * draft-einarsson-moq-locmaf-02 (LOCMAF version 0.4) の §6〜§16 に基づく。
 * draft の改訂で field の意味や型が変わる可能性がある。
 */

/**
 * CMAF Header の trex から取り出す既定値
 *
 * draft-einarsson-moq-locmaf-02 §6: CMAF Header の解析は呼び出し側が行い、
 * ここでは再構成に必要な 4 つの既定値だけを受け取る。
 */
export interface LocmafTrexDefaults {
  /** trex.default_sample_description_index */
  defaultSampleDescriptionIndex: number;
  /** trex.default_sample_duration */
  defaultSampleDuration: number;
  /** trex.default_sample_size */
  defaultSampleSize: number;
  /** trex.default_sample_flags */
  defaultSampleFlags: number;
}

/**
 * CMAF Header の tenc から取り出す保護情報
 *
 * draft-einarsson-moq-locmaf-02 §6 / §13: 本モジュールの再構成で使うのは
 * `default_isProtected` と `default_Per_Sample_IV_Size` だけである。
 * その他の tenc のフィールドは CMAF Header を解析する側が保持する。
 */
export interface LocmafTencDefaults {
  /** tenc.default_isProtected */
  defaultIsProtected: boolean;
  /** tenc.default_Per_Sample_IV_Size */
  defaultPerSampleIvSize: number;
}

/**
 * CMAF Header から呼び出し側が構築する再構成の既定値
 *
 * draft-einarsson-moq-locmaf-02 §6: 単一 trak の track_ID、mdhd.timescale、
 * trex の既定値、tenc の保護情報、hdlr の handler type が映像か、elst の有無を
 * 保持する。映像かどうかと elst の有無は canonical trun の version を決める (§15.6)。
 */
export interface CmafTrackInfo {
  /** 単一 trak の track_ID */
  trackId: number;
  /** mdhd.timescale */
  timescale: number;
  /** hdlr の handler type が `vide` か */
  isVideo: boolean;
  /** CMAF Header の trak が EditListBox (elst) を持つか */
  hasEditList: boolean;
  /** trex の既定値 */
  trex: LocmafTrexDefaults;
  /** tenc の既定値。保護されていない track では省略する */
  tenc?: LocmafTencDefaults;
}

/**
 * LOCMAF で運ぶ moof 以外の ISO BMFF box (genBox)
 *
 * draft-einarsson-moq-locmaf-02 §8: `boxName` は ISO の FourCC (4 バイト)、
 * `payload` は 8 バイトの ISO box header を除いた box の内容である。
 * uuid box の 16 バイト usertype は payload の先頭に置く (§8.1)。
 */
export interface LocmafGenBox {
  /** ISO BMFF の box type (4 文字の FourCC) */
  boxName: string;
  /** box header を除いた box の内容 */
  payload: Uint8Array;
}

/**
 * chunk 内の 1 sample の sub-sample 情報
 *
 * draft-einarsson-moq-locmaf-02 §13.2 / §15.8: `senc` の subsample map を
 * chunk 順に flatten したものである。`counts[i]` が sample i の sub-sample 数、
 * clear / protected の各リストは全 sample 分を連結したもので、長さは `counts` の
 * 合計に等しい。
 */
export interface LocmafSubsampleMap {
  /** 各 sample の sub-sample 数 */
  counts: number[];
  /** 各 sub-sample の BytesOfClearData (chunk 順) */
  bytesOfClearData: number[];
  /** 各 sub-sample の BytesOfProtectedData (chunk 順) */
  bytesOfProtectedData: number[];
}

/**
 * chunk の CENC per-sample 情報
 *
 * draft-einarsson-moq-locmaf-02 §15.1 / §15.8: 保護された track の effective な
 * CENC 情報を表す。`perSampleIvSize === 0` かつ `subsampleMap` が無い場合は、
 * per-sample 補助情報なしを表し、再構成時に senc / saiz / saio を出力しない。
 */
export interface LocmafCenc {
  /** per-sample IV のサイズ (0 なら per-sample IV 無し) */
  perSampleIvSize: number;
  /** 各 sample の IV を連結したもの (長さは sampleCount × perSampleIvSize) */
  initializationVectors: Uint8Array;
  /** sub-sample map。無ければ省略する */
  subsampleMap?: LocmafSubsampleMap;
}

/**
 * 1 つの CMAF chunk の effective 値
 *
 * draft-einarsson-moq-locmaf-02 §15.1: delta の適用と派生を終えた後の値。
 * この値と `CmafTrackInfo` から `reconstructCanonicalChunk` が正規形の
 * CMAF chunk を組み立てる。frame interface (§16) でもこの値をそのまま使える。
 */
export interface LocmafChunk {
  /** trunSampleCount */
  sampleCount: number;
  /** tfdt の baseMediaDecodeTime */
  baseMediaDecodeTime: bigint;
  /** mfhd の sequence_number */
  sequenceNumber: number;
  /** effective な sample_description_index */
  sampleDescriptionIndex: number;
  /** sample ごとの duration */
  sampleDurations: number[];
  /** sample ごとの size */
  sampleSizes: number[];
  /** sample ごとの sample_flags (32 bit 全体) */
  sampleFlags: number[];
  /** sample ごとの composition time offset */
  compositionTimeOffsets: number[];
  /** CENC の per-sample 情報。保護されていない track では省略する */
  cenc?: LocmafCenc;
  /** moof より前に置く genBox 列 */
  genBoxes: LocmafGenBox[];
  /** mdat の生 payload */
  mdatPayload: Uint8Array;
}

/**
 * locmafHeader の種別
 *
 * draft-einarsson-moq-locmaf-02 §7.1: full と delta の区別は element_type だけで行う。
 */
export type LocmafHeaderKind = "full" | "delta";

/**
 * property block の field の wire 上の値
 *
 * full header では絶対値、delta header では差分を保持する。ID 5 は full / delta の
 * どちらでも符号付き値であり、ID 9 は生バイト列、ID 27 は符号なしの field ID 列である
 * (draft-einarsson-moq-locmaf-02 §7.3 / §10.5)。
 */
export type LocmafHeaderFieldValue =
  | { kind: "scalar"; value: bigint }
  | { kind: "signedScalar"; value: bigint }
  | { kind: "unsignedList"; values: bigint[] }
  | { kind: "signedList"; values: bigint[] }
  | { kind: "bytes"; value: Uint8Array };

/**
 * property block の 1 つの field
 */
export interface LocmafHeaderField {
  /** field ID (vi64) */
  id: bigint;
  /** wire 上の値 */
  value: LocmafHeaderFieldValue;
}

/**
 * 解析済みの locmafHeader
 */
export interface LocmafHeader {
  /** full / delta の種別 */
  kind: LocmafHeaderKind;
  /** 解析した field (ID 昇順、未知 ID は含まない) */
  fields: LocmafHeaderField[];
}

/**
 * Object 全体が rawBoxes になる LOCMAF Object
 *
 * draft-einarsson-moq-locmaf-02 §9: 運ばれた box 列がそのまま正規形になる。
 */
export interface LocmafRawBoxesObject {
  kind: "rawBoxes";
  /** rawBoxes の box 列全体 */
  rawBoxes: Uint8Array;
}

/**
 * moof を持つ LOCMAF Object
 *
 * draft-einarsson-moq-locmaf-02 §7: genBox 列、1 つの locmafHeader、mdat payload からなる。
 */
export interface LocmafChunkObject {
  kind: "chunk";
  /** moof より前の genBox 列 */
  genBoxes: LocmafGenBox[];
  /** locmafHeader */
  header: LocmafHeader;
  /** mdat の生 payload */
  mdatPayload: Uint8Array;
}

/**
 * LOCMAF Object payload を解析した結果
 */
export type LocmafObject = LocmafRawBoxesObject | LocmafChunkObject;
