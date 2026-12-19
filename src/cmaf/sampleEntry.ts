/**
 * CMAF Header のサンプルエントリー (stsd の中身) の生成
 *
 * 映像は VP8 / VP9 の VisualSampleEntry と vpcC、AV1 の VisualSampleEntry と av1C / colr、
 * H.265 の VisualSampleEntry と hvcC、音声は Opus の OpusSampleEntry と dOps、
 * AAC-LC の MP4AudioSampleEntry と esds を生成する。
 * 参照仕様は VP Codec ISO Media File Format Binding、AV1 Codec ISO Media File Format
 * Binding、ISO/IEC 14496-15 (HEVC)、Opus in ISOBMFF、ISO/IEC 14496-12 (ISO BMFF)、
 * ISO/IEC 14496-14 (MP4)、ISO/IEC 14496-3 (AAC) である。
 * 各仕様の改訂でフィールドの制約が変わる可能性がある。
 */

import { ByteWriter, concatBytes, makeBox, makeFullBox } from "./bytes";
import { CmafError } from "./errors";
import { deriveHevcCodecString, type HevcSampleEntryType } from "./hevc";
import { buildProtectionSchemeInfoBox } from "./protection";
import type {
  CmafAudioConfig,
  CmafColorSpace,
  CmafProtectionOptions,
  CmafTrackConfig,
  CmafVideoConfig,
} from "./types";
import { assertBoolean, assertIntegerInRange, assertString } from "./validation";

/** vpcC の chroma_subsampling。1 は 4:2:0 (VP8 と VP9 profile 0 / 2) */
const VP_CHROMA_SUBSAMPLING_420 = 1;

/** vpcC の既定の色域 (BT.709) の colour_primaries / transfer_characteristics / matrix_coefficients */
const BT709_COLOUR_PRIMARIES = 1;
const BT709_TRANSFER_CHARACTERISTICS = 1;
const BT709_MATRIX_COEFFICIENTS = 1;

/** Opus の既定の pre-skip (48 kHz 基準のサンプル数)。Opus in ISOBMFF の推奨値 */
const DEFAULT_OPUS_PRE_SKIP = 312;

/** Opus のサンプルエントリーに書くサンプリングレート (48 kHz を 16.16 固定小数点にした値) */
const OPUS_SAMPLE_RATE_FIXED = 48000 * 0x10000;

/** AAC-LC の AudioSpecificConfig で使う samplingFrequencyIndex の標準表 (ISO/IEC 14496-3) */
const AAC_SAMPLE_RATES: readonly number[] = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

/** AAC-LC の audioObjectType (ISO/IEC 14496-3 Table 1.15) */
const AAC_LC_AUDIO_OBJECT_TYPE = 2;

/** ES_Descriptor の ES_ID。単一 trak なので固定の 1 を使う (0 は予約) */
const ES_ID = 1;

/** ISO/IEC 14496-1 の descriptor tag */
const DESCRIPTOR_TAG_ES = 0x03;
const DESCRIPTOR_TAG_DECODER_CONFIG = 0x04;
const DESCRIPTOR_TAG_DECODER_SPECIFIC_INFO = 0x05;
const DESCRIPTOR_TAG_SL_CONFIG = 0x06;

/** ISO/IEC 14496-1 の descriptor length の最大値 (4 バイトの 7 bit 表現) */
const MAX_DESCRIPTOR_LENGTH = 0x0fff_ffff;

/**
 * 映像の色情報の解決済みの値
 */
interface ResolvedColorSpace {
  primaries: number;
  transfer: number;
  matrix: number;
  fullRange: boolean;
}

/**
 * VP8 / VP9 の VPCodecConfigurationBox に必要な値
 */
interface VpCodecConfig {
  sampleEntryType: "vp08" | "vp09";
  profile: number;
  level: number;
  bitDepth: number;
}

/**
 * AV1 の AV1CodecConfigurationRecord に必要な値
 *
 * AV1 Codec ISO Media File Format Binding §2.3.3 の AV1CodecConfigurationRecord に
 * 書く値と、AV1 の codec 文字列から読み取った色情報を持つ。profiles は Main (0) だけを
 * 対応し、monochrome は扱わない。
 */
interface Av1CodecConfig {
  sampleEntryType: "av01";
  profile: number;
  level: number;
  tier: number;
  bitDepth: number;
  monochrome: boolean;
  chromaSubsamplingX: boolean;
  chromaSubsamplingY: boolean;
  chromaSamplePosition: number;
  colorSpace: ResolvedColorSpace;
}

/**
 * OpusHead (RFC 7845 §5.1) から読み取った値
 */
interface OpusHeadFields {
  channels: number;
  preSkip: number;
  inputSampleRate: number;
  outputGain: number;
}

/**
 * track に対応するサンプルエントリーを生成する
 *
 * 保護設定がある場合は `encv` / `enca` の sample entry にし、元の codec の設定 box の後に
 * `sinf` (frma / schm / schi > tenc) を置く。保護されていない場合はそのままの
 * sample entry を返す。
 */
export function buildSampleEntry(
  track: CmafTrackConfig,
  protection?: CmafProtectionOptions,
): Uint8Array {
  const inner = buildSampleEntryParts(track);
  if (protection === undefined) {
    return makeBox(inner.type, inner.payload);
  }
  const protectedType = track.kind === "video" ? "encv" : "enca";
  return makeBox(
    protectedType,
    concatBytes([inner.payload, buildProtectionSchemeInfoBox(inner.type, protection)]),
  );
}

/**
 * 保護前の sample entry の 4CC と payload
 */
interface SampleEntryParts {
  /** 保護前の sample entry の 4CC */
  readonly type: string;
  /** sample entry の固定部と codec 設定 box */
  readonly payload: Uint8Array;
}

/**
 * 保護前の sample entry を作る
 */
function buildSampleEntryParts(track: CmafTrackConfig): SampleEntryParts {
  if (track.kind === "video") {
    return buildVisualSampleEntry(track);
  }
  return buildAudioSampleEntry(track);
}

// ─── 映像 (VP8 / VP9 / AV1 / H.265) ─────────────────────────────────────────

/**
 * colorSpace の省略値を補い、各フィールドを検証する
 *
 * vpcC の色域フィールドは 8 bit の整数で、未指定の色域は BT.709、未指定の
 * レンジは limited range とする (VP Codec ISO Media File Format Binding)。
 */
function resolveColorSpace(colorSpace: CmafColorSpace | undefined): ResolvedColorSpace {
  if (colorSpace === undefined) {
    return {
      primaries: BT709_COLOUR_PRIMARIES,
      transfer: BT709_TRANSFER_CHARACTERISTICS,
      matrix: BT709_MATRIX_COEFFICIENTS,
      fullRange: false,
    };
  }
  const rawColorSpace: unknown = colorSpace;
  if (typeof rawColorSpace !== "object" || rawColorSpace === null) {
    throw new CmafError(`invalid colorSpace: expected an object, got ${String(rawColorSpace)}`);
  }
  const primaries = colorSpace.primaries ?? BT709_COLOUR_PRIMARIES;
  const transfer = colorSpace.transfer ?? BT709_TRANSFER_CHARACTERISTICS;
  const matrix = colorSpace.matrix ?? BT709_MATRIX_COEFFICIENTS;
  const fullRange = colorSpace.fullRange ?? false;
  assertIntegerInRange(primaries, 0, 0xff, "colorSpace.primaries");
  assertIntegerInRange(transfer, 0, 0xff, "colorSpace.transfer");
  assertIntegerInRange(matrix, 0, 0xff, "colorSpace.matrix");
  assertBoolean(fullRange, "colorSpace.fullRange");
  return { primaries, transfer, matrix, fullRange };
}

/**
 * 映像 codec 文字列から VP8 / VP9 の設定を読む
 *
 * - `vp8`: profile 0、level 0、bit depth 8 の固定値
 * - `vp09.PP.LL.DD`: profile は 0 か 2、level は 0..255、bit depth は 8 / 10 / 12
 *
 * profile 1 / 3 は 4:4:4 を扱うため、4:2:0 固定の本実装では拒否する。この関数は
 * buildVisualSampleEntry が映像 codec を VP8 / VP9 と判定した後にだけ呼ぶ。
 */
function parseVpCodec(codec: string): VpCodecConfig {
  if (codec === "vp8") {
    return { sampleEntryType: "vp08", profile: 0, level: 0, bitDepth: 8 };
  }
  if (!codec.startsWith("vp09")) {
    throw new CmafError(`invalid VP codec "${codec}": expected "vp09.PP.LL.DD"`);
  }
  const fields = codec.split(".");
  const brand = fields[0];
  const profileText = fields[1];
  const levelText = fields[2];
  const bitDepthText = fields[3];
  if (
    fields.length !== 4 ||
    brand !== "vp09" ||
    profileText === undefined ||
    levelText === undefined ||
    bitDepthText === undefined ||
    !/^[0-9]+$/.test(profileText) ||
    !/^[0-9]+$/.test(levelText) ||
    !/^[0-9]+$/.test(bitDepthText)
  ) {
    throw new CmafError(
      `invalid VP9 codec "${codec}": expected "vp09.PP.LL.DD" with decimal profile, level, and bit depth`,
    );
  }
  const profile = Number.parseInt(profileText, 10);
  const level = Number.parseInt(levelText, 10);
  const bitDepth = Number.parseInt(bitDepthText, 10);
  if (profile !== 0 && profile !== 2) {
    throw new CmafError(`unsupported VP9 profile ${profile}: expected 0 or 2`);
  }
  assertIntegerInRange(level, 0, 0xff, "VP9 level");
  if (bitDepth !== 8 && bitDepth !== 10 && bitDepth !== 12) {
    throw new CmafError(`invalid VP9 bit depth ${bitDepth}: expected 8, 10, or 12`);
  }
  return { sampleEntryType: "vp09", profile, level, bitDepth };
}

/**
 * vpcC (VPCodecConfigurationBox) を生成する
 *
 * FullBox version 1 flags 0。VP8 / VP9 では codec_initialization_data を空にする
 * ため、codec_initialization_data_size は 0 にする。
 */
function buildVpcCBox(config: VpCodecConfig, colorSpace: ResolvedColorSpace): Uint8Array {
  const writer = new ByteWriter();
  writer.writeUint8(config.profile, "vpcC profile");
  writer.writeUint8(config.level, "vpcC level");
  // packed byte: bit_depth (4 bit) | chroma_subsampling (3 bit) | video_full_range_flag (1 bit)
  const packed =
    (config.bitDepth << 4) | (VP_CHROMA_SUBSAMPLING_420 << 1) | (colorSpace.fullRange ? 1 : 0);
  writer.writeUint8(packed, "vpcC packed fields");
  writer.writeUint8(colorSpace.primaries, "vpcC colour_primaries");
  writer.writeUint8(colorSpace.transfer, "vpcC transfer_characteristics");
  writer.writeUint8(colorSpace.matrix, "vpcC matrix_coefficients");
  writer.writeUint16(0, "vpcC codec_initialization_data_size");
  return makeFullBox("vpcC", 1, 0, writer.toUint8Array());
}

/**
 * VisualSampleEntry の固定部 (box header を除いて 78 バイト) を書き込む
 *
 * VisualSampleEntry の固定部は box header 込みで 86 バイトである。width / height は
 * ここに書き、同じ値を tkhd にも書く。codec ごとの設定 box は呼び出し側が後ろに付ける。
 */
function writeVisualSampleEntryHeader(
  writer: ByteWriter,
  sampleEntryType: string,
  width: number,
  height: number,
): void {
  writer.writeZeros(6);
  writer.writeUint16(1, `${sampleEntryType} data_reference_index`);
  writer.writeUint16(0, `${sampleEntryType} pre_defined`);
  writer.writeUint16(0, `${sampleEntryType} reserved`);
  writer.writeZeros(12);
  writer.writeUint16(width, `${sampleEntryType} width`);
  writer.writeUint16(height, `${sampleEntryType} height`);
  writer.writeUint32(0x0048_0000, `${sampleEntryType} horizresolution`);
  writer.writeUint32(0x0048_0000, `${sampleEntryType} vertresolution`);
  writer.writeUint32(0, `${sampleEntryType} reserved`);
  writer.writeUint16(1, `${sampleEntryType} frame_count`);
  writer.writeZeros(32);
  writer.writeUint16(0x0018, `${sampleEntryType} depth`);
  writer.writeUint16(0xffff, `${sampleEntryType} pre_defined`);
}

/**
 * AV1 の codec 文字列の形式
 *
 * `av01.P.LLT.DD` と、任意の `.M.CCC.cp.tc.mc.F` を受け付ける。optional の 6 項目は
 * 全部揃っているか、全部無いかのどちらかでなければならない。
 */
const AV1_CODEC_PATTERN =
  /^av01\.([0-9])\.([0-9]{2})([MH])\.([0-9]{2})(?:\.([01])\.([0-9]{3})\.([0-9]{2})\.([0-9]{2})\.([0-9]{2})\.([01]))?$/;

/**
 * AV1 の codec 文字列の形式エラーを作る
 */
function invalidAv1CodecError(codec: string): CmafError {
  return new CmafError(
    `invalid AV1 codec "${codec}": expected "av01.P.LLT.DD" with optional ".M.CCC.cp.tc.mc.F" (all optional fields must be present together)`,
  );
}

/**
 * AV1 の codec 文字列を AV1CodecConfigurationRecord 用の設定に変換する
 *
 * AV1 Codec ISO Media File Format Binding v1.3.0 §5 (Codecs Parameter String) の
 * フィールドを読み、§2.3.3 の AV1CodecConfigurationRecord に書く値を作る。この実装は
 * Main profile (seq_profile 0)、monochrome なし、4:2:0 の映像だけを扱う。これらは
 * 現在の Publisher の AV1 encoder (av01.0.04M.08) が出力する形式に合わせている。
 * optional の色情報は colr (nclx) に書く。
 */
function parseAv1Codec(codec: string): Av1CodecConfig {
  const match = AV1_CODEC_PATTERN.exec(codec);
  if (match === null) {
    throw invalidAv1CodecError(codec);
  }
  const [
    ,
    profileText,
    levelText,
    tierText,
    bitDepthText,
    monochromeText,
    chromaText,
    primariesText,
    transferText,
    matrixText,
    fullRangeText,
  ] = match;
  if (
    profileText === undefined ||
    levelText === undefined ||
    tierText === undefined ||
    bitDepthText === undefined
  ) {
    throw invalidAv1CodecError(codec);
  }
  const profile = Number.parseInt(profileText, 10);
  if (profile !== 0) {
    throw new CmafError(`unsupported AV1 profile ${profile}: expected 0 (Main)`);
  }
  const level = Number.parseInt(levelText, 10);
  if (level > 31) {
    throw new CmafError(`invalid AV1 level ${level}: expected an integer in 0-31`);
  }
  if (tierText === "H" && level < 4) {
    throw new CmafError(
      `invalid AV1 tier H: high tier requires level 4 or higher, got level ${level}`,
    );
  }
  const bitDepth = Number.parseInt(bitDepthText, 10);
  if (bitDepth !== 8 && bitDepth !== 10) {
    throw new CmafError(`invalid AV1 bit depth ${bitDepth}: expected 8 or 10 for profile 0`);
  }
  let colorSpace: ResolvedColorSpace = {
    primaries: BT709_COLOUR_PRIMARIES,
    transfer: BT709_TRANSFER_CHARACTERISTICS,
    matrix: BT709_MATRIX_COEFFICIENTS,
    fullRange: false,
  };
  let chromaSubsamplingX = true;
  let chromaSubsamplingY = true;
  let chromaSamplePosition = 0;
  if (monochromeText !== undefined) {
    if (
      chromaText === undefined ||
      primariesText === undefined ||
      transferText === undefined ||
      matrixText === undefined ||
      fullRangeText === undefined
    ) {
      throw invalidAv1CodecError(codec);
    }
    if (monochromeText === "1") {
      throw new CmafError("unsupported AV1 monochrome 1: expected mono_chrome 0");
    }
    const chromaSubsamplingXText = chromaText.slice(0, 1);
    const chromaSubsamplingYText = chromaText.slice(1, 2);
    const chromaSamplePositionText = chromaText.slice(2);
    if (
      (chromaSubsamplingXText !== "0" && chromaSubsamplingXText !== "1") ||
      (chromaSubsamplingYText !== "0" && chromaSubsamplingYText !== "1")
    ) {
      throw invalidAv1CodecError(codec);
    }
    chromaSubsamplingX = chromaSubsamplingXText === "1";
    chromaSubsamplingY = chromaSubsamplingYText === "1";
    if (!chromaSubsamplingX || !chromaSubsamplingY) {
      throw new CmafError(
        `unsupported AV1 chroma subsampling ${chromaText}: profile 0 expects 4:2:0 (110, 111, or 112)`,
      );
    }
    chromaSamplePosition = Number.parseInt(chromaSamplePositionText, 10);
    if (chromaSamplePosition > 2) {
      throw new CmafError(
        `invalid AV1 chroma_sample_position ${chromaSamplePosition}: expected an integer in 0-2`,
      );
    }
    const primaries = Number.parseInt(primariesText, 10);
    const transfer = Number.parseInt(transferText, 10);
    const matrix = Number.parseInt(matrixText, 10);
    assertIntegerInRange(primaries, 0, 0xff, "AV1 colour_primaries");
    assertIntegerInRange(transfer, 0, 0xff, "AV1 transfer_characteristics");
    assertIntegerInRange(matrix, 0, 0xff, "AV1 matrix_coefficients");
    colorSpace = {
      primaries,
      transfer,
      matrix,
      fullRange: fullRangeText === "1",
    };
  }
  return {
    sampleEntryType: "av01",
    profile,
    level,
    tier: tierText === "H" ? 1 : 0,
    bitDepth,
    monochrome: false,
    chromaSubsamplingX,
    chromaSubsamplingY,
    chromaSamplePosition,
    colorSpace,
  };
}

/**
 * av1C (AV1CodecConfigurationBox) を生成する
 *
 * AV1 Codec ISO Media File Format Binding v1.3.0 §2.3.3 の
 * AV1CodecConfigurationRecord を 4 バイトで書く。configOBUs は空にする。Sequence Header
 * OBU は各 sync sample に含まれる前提であり、この実装は configOBUs に入れない。
 */
function buildAv1CBox(config: Av1CodecConfig): Uint8Array {
  const writer = new ByteWriter();
  writer.writeUint8(0x81, "av1C marker/version");
  writer.writeUint8((config.profile << 5) | config.level, "av1C seq_profile/seq_level_idx_0");
  const flags =
    (config.tier << 7) |
    (config.bitDepth > 8 ? 0x40 : 0) |
    (config.bitDepth === 12 ? 0x20 : 0) |
    (config.monochrome ? 0x10 : 0) |
    (config.chromaSubsamplingX ? 0x08 : 0) |
    (config.chromaSubsamplingY ? 0x04 : 0) |
    config.chromaSamplePosition;
  writer.writeUint8(flags, "av1C flags");
  // initial_presentation_delay_present は 0、reserved も 0 とする。
  writer.writeUint8(0, "av1C reserved/initial_presentation_delay");
  return makeBox("av1C", writer.toUint8Array());
}

/**
 * colr (nclx) を生成する
 *
 * AV1 Codec ISO Media File Format Binding v1.3.0 §2.3.4 は colr (nclx) を
 * SHOULD としている。色情報を codec 文字列の optional field または colorSpace から
 * 決めて、nclx の値として書く。
 */
function buildColrBox(colorSpace: ResolvedColorSpace): Uint8Array {
  const writer = new ByteWriter();
  writer.writeFourCC("nclx", "colr colour_type");
  writer.writeUint16(colorSpace.primaries, "colr colour_primaries");
  writer.writeUint16(colorSpace.transfer, "colr transfer_characteristics");
  writer.writeUint16(colorSpace.matrix, "colr matrix_coefficients");
  writer.writeUint8(colorSpace.fullRange ? 0x80 : 0, "colr full_range_flag");
  return makeBox("colr", writer.toUint8Array());
}

/**
 * 映像の VisualSampleEntry を生成する
 *
 * VisualSampleEntry の固定部は box header を除いて 78 バイト (box header 込みで
 * 86 バイト) である。width / height はここに書き、同じ値を tkhd にも書く。
 * codec ごとに初期化 box を付ける。
 */
function buildVisualSampleEntry(config: CmafVideoConfig): SampleEntryParts {
  assertString(config.codec, "video codec");
  assertIntegerInRange(config.width, 1, 0xffff, "width");
  assertIntegerInRange(config.height, 1, 0xffff, "height");
  const writer = new ByteWriter();
  if (config.codec === "vp8" || config.codec.startsWith("vp09")) {
    const vpCodec = parseVpCodec(config.codec);
    writeVisualSampleEntryHeader(writer, vpCodec.sampleEntryType, config.width, config.height);
    // vpcC は VisualSampleEntry の固定部の直後に置く。description は使わない
    // (VP8 / VP9 の vpcC は初期化データを持たない)。
    return {
      type: vpCodec.sampleEntryType,
      payload: concatBytes([
        writer.toUint8Array(),
        buildVpcCBox(vpCodec, resolveColorSpace(config.colorSpace)),
      ]),
    };
  }
  if (config.codec.startsWith("av01")) {
    const av1Codec = parseAv1Codec(config.codec);
    writeVisualSampleEntryHeader(writer, av1Codec.sampleEntryType, config.width, config.height);
    const colorSpace =
      config.colorSpace === undefined ? av1Codec.colorSpace : resolveColorSpace(config.colorSpace);
    return {
      type: av1Codec.sampleEntryType,
      payload: concatBytes([
        writer.toUint8Array(),
        buildAv1CBox(av1Codec),
        buildColrBox(colorSpace),
      ]),
    };
  }
  if (config.codec.startsWith("hvc1") || config.codec.startsWith("hev1")) {
    let sampleEntryType: HevcSampleEntryType;
    if (config.codec.startsWith("hvc1.")) {
      sampleEntryType = "hvc1";
    } else if (config.codec.startsWith("hev1.")) {
      sampleEntryType = "hev1";
    } else {
      throw new CmafError(
        `invalid HEVC codec "${config.codec}": expected a codec string with an "hvc1." or "hev1." prefix`,
      );
    }
    if (config.description === undefined) {
      throw new CmafError(
        `HEVC codec "${config.codec}" requires description with HEVCDecoderConfigurationRecord (hvcC)`,
      );
    }
    const derivedCodec = deriveHevcCodecString(config.description, sampleEntryType);
    if (derivedCodec !== config.codec) {
      throw new CmafError(
        `HEVC codec "${config.codec}" does not match hvcC description: hvcC declares "${derivedCodec}"`,
      );
    }
    writeVisualSampleEntryHeader(writer, sampleEntryType, config.width, config.height);
    return {
      type: sampleEntryType,
      payload: concatBytes([writer.toUint8Array(), makeBox("hvcC", config.description)]),
    };
  }
  throw new CmafError(
    `unsupported video codec "${config.codec}": expected "vp8", "vp09.PP.LL.DD", "av01.P.LLT.DD", "hvc1..." or "hev1..."`,
  );
}

// ─── 音声 (Opus / AAC-LC) ──────────────────────────────────────────────────

/**
 * AudioSampleEntry の固定部 (box header を除く 28 バイト) を書き込む
 *
 * ISO/IEC 14496-12 の AudioSampleEntry は 6 バイトの reserved、data_reference_index、
 * 8 バイトの reserved、channelcount、samplesize、pre_defined、reserved、
 * 16.16 固定小数点の samplerate の順に並ぶ。
 */
function writeAudioSampleEntryHeader(
  writer: ByteWriter,
  sampleEntryType: string,
  channelCount: number,
  sampleRateFixed: number,
): void {
  writer.writeZeros(6);
  writer.writeUint16(1, `${sampleEntryType} data_reference_index`);
  writer.writeZeros(8);
  writer.writeUint16(channelCount, `${sampleEntryType} channelcount`);
  writer.writeUint16(16, `${sampleEntryType} samplesize`);
  writer.writeUint16(0, `${sampleEntryType} pre_defined`);
  writer.writeUint16(0, `${sampleEntryType} reserved`);
  writer.writeUint32(sampleRateFixed, `${sampleEntryType} samplerate`);
}

/**
 * 音声 track のサンプルエントリーを生成する
 *
 * sampleRate は codec に関係なく正の整数 (u32) であることを確認する。
 * channelCount の上限は codec ごとに異なるため、codec の判別後に行う。
 */
function buildAudioSampleEntry(config: CmafAudioConfig): SampleEntryParts {
  assertString(config.codec, "audio codec");
  assertIntegerInRange(config.sampleRate, 1, 0xffff_ffff, "sampleRate");
  if (config.codec === "opus") {
    assertIntegerInRange(config.channelCount, 1, 2, "channelCount");
    return buildOpusSampleEntry(config);
  }
  if (config.codec === "mp4a.40.2") {
    validateAacChannelCount(config.channelCount);
    return buildAacLcSampleEntry(config);
  }
  throw new CmafError(`unsupported audio codec "${config.codec}": expected "opus" or "mp4a.40.2"`);
}

/**
 * AAC-LC の channelCount を検証する
 *
 * ISO/IEC 14496-3 の channelConfiguration は 1..6 がそれぞれのチャンネル数、
 * 7 が 7.1 (8 チャンネル) であり、8..15 は reserved である。このため
 * チャンネル数 7 に対応する channelConfiguration は存在せず、8 は
 * channelConfiguration 7 として表す。channelCount は 1..6 または 8 を受理する。
 */
function validateAacChannelCount(channelCount: unknown): asserts channelCount is number {
  if (
    typeof channelCount !== "number" ||
    !Number.isInteger(channelCount) ||
    channelCount < 1 ||
    channelCount > 8 ||
    channelCount === 7
  ) {
    throw new CmafError(
      `invalid channelCount: expected 1-6 or 8 for AAC-LC, got ${String(channelCount)}`,
    );
  }
}

/**
 * AAC-LC のチャンネル数から AudioSpecificConfig の channelConfiguration を求める
 *
 * channelCount は validateAacChannelCount で 1..6 または 8 に検証済みである。
 * 8 チャンネル (7.1) は channelConfiguration 7 で表す (ISO/IEC 14496-3)。
 */
function aacChannelConfiguration(channelCount: number): number {
  return channelCount === 8 ? 7 : channelCount;
}

/**
 * バイト列を ASCII 文字列にする (OpusHead の signature 検証用)
 */
function bytesToAscii(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) {
    text += String.fromCharCode(byte);
  }
  return text;
}

/**
 * OpusHead (RFC 7845 §5.1) を解析する
 *
 * OpusHead は little-endian で、先頭に 8 バイトの "OpusHead"、version (1)、
 * channel count、pre-skip、input sample rate、output gain、channel mapping family が
 * 並ぶ。channel mapping family 0 は 19 バイトで完結し、channels は 1 か 2 である。
 * channelCount と OpusHead の channels が食い違うと sample entry と dOps の
 * チャンネル数が矛盾するため CmafError にする。
 */
function parseOpusHead(description: Uint8Array, channelCount: number): OpusHeadFields {
  if (description.length < 19) {
    throw new CmafError(
      `invalid OpusHead description: expected at least 19 bytes, got ${description.length}`,
    );
  }
  const signature = bytesToAscii(description.subarray(0, 8));
  if (signature !== "OpusHead") {
    throw new CmafError(
      `invalid OpusHead description: expected signature "OpusHead", got "${signature}"`,
    );
  }
  const view = new DataView(description.buffer, description.byteOffset, description.byteLength);
  const version = view.getUint8(8);
  if (version !== 1) {
    throw new CmafError(`invalid OpusHead description: expected version 1, got ${version}`);
  }
  const channelMappingFamily = view.getUint8(18);
  if (channelMappingFamily !== 0) {
    throw new CmafError(
      `invalid OpusHead description: expected channel mapping family 0, got ${channelMappingFamily}`,
    );
  }
  const channels = view.getUint8(9);
  if (channels !== 1 && channels !== 2) {
    throw new CmafError(
      `invalid OpusHead description: expected 1 or 2 channels for channel mapping family 0, got ${channels}`,
    );
  }
  if (channels !== channelCount) {
    throw new CmafError(
      `invalid OpusHead description: channels ${channels} does not match channelCount ${channelCount}`,
    );
  }
  return {
    channels,
    preSkip: view.getUint16(10, true),
    inputSampleRate: view.getUint32(12, true),
    outputGain: view.getInt16(16, true),
  };
}

/**
 * dOps (OpusSpecificBox) を生成する
 *
 * dOps は FullBox ではなく plain box で、先頭の 1 バイトが version 0 である。
 * フィールドは big-endian、OutputGain のみ符号付き 16 bit である。
 */
function buildDopsBox(
  outputChannelCount: number,
  preSkip: number,
  inputSampleRate: number,
  outputGain: number,
): Uint8Array {
  const writer = new ByteWriter();
  writer.writeUint8(0, "dOps version");
  writer.writeUint8(outputChannelCount, "dOps OutputChannelCount");
  writer.writeUint16(preSkip, "dOps PreSkip");
  writer.writeUint32(inputSampleRate, "dOps InputSampleRate");
  writer.writeInt16(outputGain, "dOps OutputGain");
  writer.writeUint8(0, "dOps ChannelMappingFamily");
  return makeBox("dOps", writer.toUint8Array());
}

/**
 * Opus のサンプルエントリー (Opus + dOps) を生成する
 *
 * sample entry の samplerate は 48000 Hz の 16.16 固定小数点固定である。
 * description が無い場合は preSkip 312 / inputSampleRate = sampleRate /
 * outputGain 0 の dOps を生成する。
 */
function buildOpusSampleEntry(config: CmafAudioConfig): SampleEntryParts {
  const opusHead =
    config.description === undefined
      ? undefined
      : parseOpusHead(config.description, config.channelCount);
  const outputChannelCount = opusHead?.channels ?? config.channelCount;
  const preSkip = opusHead?.preSkip ?? DEFAULT_OPUS_PRE_SKIP;
  const inputSampleRate = opusHead?.inputSampleRate ?? config.sampleRate;
  const outputGain = opusHead?.outputGain ?? 0;
  const sampleEntryWriter = new ByteWriter();
  writeAudioSampleEntryHeader(
    sampleEntryWriter,
    "Opus",
    config.channelCount,
    OPUS_SAMPLE_RATE_FIXED,
  );
  const dopsBox = buildDopsBox(outputChannelCount, preSkip, inputSampleRate, outputGain);
  return {
    type: "Opus",
    payload: concatBytes([sampleEntryWriter.toUint8Array(), dopsBox]),
  };
}

/**
 * AAC-LC の AudioSpecificConfig を sampleRate と channelCount から組み立てる
 *
 * 2 バイトの ASC は audioObjectType (5 bit) / samplingFrequencyIndex (4 bit) /
 * channelConfiguration (4 bit) / GASpecificConfig の 3 フラグ (3 bit, すべて 0)
 * を big-endian のビット列に並べたものである。samplingFrequencyIndex は標準表に
 * 無い周波数を扱えないため、表に一致しない sampleRate は CmafError にする。
 */
function buildAacLcAudioSpecificConfig(sampleRate: number, channelCount: number): Uint8Array {
  const samplingFrequencyIndex = AAC_SAMPLE_RATES.indexOf(sampleRate);
  if (samplingFrequencyIndex === -1) {
    throw new CmafError(
      `invalid AAC-LC sampleRate ${sampleRate}: expected one of ${AAC_SAMPLE_RATES.join(", ")}`,
    );
  }
  const channelConfiguration = aacChannelConfiguration(channelCount);
  const firstByte = (AAC_LC_AUDIO_OBJECT_TYPE << 3) | (samplingFrequencyIndex >> 1);
  const secondByte = ((samplingFrequencyIndex & 1) << 7) | (channelConfiguration << 3);
  return Uint8Array.of(firstByte, secondByte);
}

/**
 * 呼び出し側から渡された AAC-LC の description を検証する
 *
 * ASC の中身は解釈せず、そのまま DecoderSpecificInfo に載せる。空の ASC は
 * 復号できないため受け付けない。
 */
function validateAacDescription(description: Uint8Array): Uint8Array {
  if (description.length === 0) {
    throw new CmafError(
      "invalid AAC description: expected a non-empty AudioSpecificConfig, got 0 bytes",
    );
  }
  return description;
}

/**
 * ISO/IEC 14496-1 の descriptor length を可変長のバイト列にする
 *
 * 長さは 7 bit 単位に分割し、最終バイト以外の最上位ビットを 1 にする。
 * 1 バイトで表せる 0..127 はそのまま 1 バイト、128 以上は 2 バイト以上になる。
 * 4 バイトを超える長さは descriptor length で表せないため CmafError にする。
 */
function encodeDescriptorLength(length: number): Uint8Array {
  if (!Number.isInteger(length) || length < 0 || length > MAX_DESCRIPTOR_LENGTH) {
    throw new CmafError(
      `invalid descriptor length: expected an integer in 0-${MAX_DESCRIPTOR_LENGTH}, got ${String(length)}`,
    );
  }
  const groups: number[] = [];
  let remaining = length;
  groups.push(remaining & 0x7f);
  remaining = Math.floor(remaining / 0x80);
  while (remaining > 0) {
    groups.unshift((remaining & 0x7f) | 0x80);
    remaining = Math.floor(remaining / 0x80);
  }
  return Uint8Array.from(groups);
}

/**
 * tag と payload から ISO/IEC 14496-1 の descriptor を組み立てる
 */
function makeDescriptor(tag: number, payload: Uint8Array): Uint8Array {
  const writer = new ByteWriter();
  writer.writeUint8(tag, "descriptor tag");
  writer.writeBytes(encodeDescriptorLength(payload.length));
  writer.writeBytes(payload);
  return writer.toUint8Array();
}

/**
 * DecoderSpecificInfo (AudioSpecificConfig) の descriptor を組み立てる
 */
function buildDecoderSpecificInfoDescriptor(audioSpecificConfig: Uint8Array): Uint8Array {
  return makeDescriptor(DESCRIPTOR_TAG_DECODER_SPECIFIC_INFO, audioSpecificConfig);
}

/**
 * DecoderConfigDescriptor を組み立てる
 *
 * objectTypeIndication は 0x40 (MPEG-4 Audio)、streamType / upStream /
 * reserved の 1 バイトは 0x15 (streamType 5 = audio、upStream 0、reserved 1)、
 * bufferSizeDB / maxBitrate / avgBitrate は 0 である。
 */
function buildDecoderConfigDescriptor(audioSpecificConfig: Uint8Array): Uint8Array {
  const decoderSpecificInfo = buildDecoderSpecificInfoDescriptor(audioSpecificConfig);
  const payloadWriter = new ByteWriter();
  payloadWriter.writeUint8(0x40, "objectTypeIndication");
  payloadWriter.writeUint8(0x15, "streamType");
  payloadWriter.writeZeros(3);
  payloadWriter.writeUint32(0, "maxBitrate");
  payloadWriter.writeUint32(0, "avgBitrate");
  payloadWriter.writeBytes(decoderSpecificInfo);
  return makeDescriptor(DESCRIPTOR_TAG_DECODER_CONFIG, payloadWriter.toUint8Array());
}

/**
 * SLConfigDescriptor を組み立てる
 *
 * predefined は 2 (MP4 用の既定値) を 1 バイトで持つ。
 */
function buildSlConfigDescriptor(): Uint8Array {
  return Uint8Array.of(DESCRIPTOR_TAG_SL_CONFIG, 0x01, 0x02);
}

/**
 * esds (MPEG-4 Audio の ES_Descriptor) を生成する
 *
 * FullBox version 0 flags 0。ES_Descriptor の長さは ASC の長さに応じて変わるため、
 * 各 descriptor の長さは encodeDescriptorLength で計算する。
 */
function buildEsdsBox(audioSpecificConfig: Uint8Array): Uint8Array {
  const decoderConfigDescriptor = buildDecoderConfigDescriptor(audioSpecificConfig);
  const esPayloadWriter = new ByteWriter();
  // ES_ID (16 bit) と streamDependenceFlag / URL_flag / OCR_stream_flag / streamPriority
  esPayloadWriter.writeUint16(ES_ID, "ES_ID");
  esPayloadWriter.writeUint8(0x00, "ES flags");
  esPayloadWriter.writeBytes(decoderConfigDescriptor);
  esPayloadWriter.writeBytes(buildSlConfigDescriptor());
  const esDescriptor = makeDescriptor(DESCRIPTOR_TAG_ES, esPayloadWriter.toUint8Array());
  return makeFullBox("esds", 0, 0, esDescriptor);
}

/**
 * AAC-LC のサンプルエントリー (mp4a + esds) を生成する
 *
 * sample entry の samplerate は 16.16 固定小数点なので、65535 Hz を超える
 * sampleRate は 0 を書き、実際の値は ASC に任せる。
 */
function buildAacLcSampleEntry(config: CmafAudioConfig): SampleEntryParts {
  const audioSpecificConfig =
    config.description === undefined
      ? buildAacLcAudioSpecificConfig(config.sampleRate, config.channelCount)
      : validateAacDescription(config.description);
  const sampleRateFixed = config.sampleRate > 0xffff ? 0 : config.sampleRate * 0x10000;
  const sampleEntryWriter = new ByteWriter();
  writeAudioSampleEntryHeader(sampleEntryWriter, "mp4a", config.channelCount, sampleRateFixed);
  const esdsBox = buildEsdsBox(audioSpecificConfig);
  return {
    type: "mp4a",
    payload: concatBytes([sampleEntryWriter.toUint8Array(), esdsBox]),
  };
}
