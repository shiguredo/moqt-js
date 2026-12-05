export interface RawAacLcFrameFormat {
  readonly numberOfFrames: number;
  readonly sampleRate: number;
  readonly numberOfChannels: number;
}

/** W3C AAC WebCodecs Registration (Group Draft Note 2025-05-14) §1 の MPEG-4 AAC-LC。 */
export function isMpeg4AacLcCodec(codec: string): boolean {
  return codec === "mp4a.40.2" || codec === "mp4a.40.02";
}

const AAC_SAMPLE_RATES: readonly number[] = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

/**
 * 検証対象の raw AAC-LC の AudioSpecificConfig からフレーム形式を読む。
 *
 * W3C AAC WebCodecs Registration (Group Draft Note 2025-05-14) §2 / §3 では、description が
 * ある場合に 1 raw_data_block、無い場合に ADTS を渡す。ISO/IEC 14496-3:2009 §1.6.2.1 と
 * §4.4.1.1 のうち、通常の 1024 サンプル、モノラルまたはステレオだけを対象とする。登録と
 * 規格の記述は将来変わり得る。1 入力と 1 出力の対応は対象形式でのブラウザー実測に基づく。
 */
export function rawAacLcFrameFormat(
  description: AudioDecoderConfig["description"],
): RawAacLcFrameFormat | null {
  if (description === undefined) return null;
  const view = ArrayBuffer.isView(description)
    ? new DataView(description.buffer, description.byteOffset, description.byteLength)
    : new DataView(description);
  const length = view.byteLength;
  if (length !== 2 && length !== 5 && length !== 6) return null;

  // audioObjectType (5 ビット) / samplingFrequencyIndex (4 ビット) /
  // channelConfiguration (4 ビット) / GASpecificConfig の先頭 (3 ビット)。
  const header = view.getUint16(0);
  if (header >>> 11 !== 2 || (header & 7) !== 0) return null;
  const sampleRate = AAC_SAMPLE_RATES[(header >>> 7) & 15];
  const numberOfChannels = (header >>> 3) & 15;
  if (sampleRate === undefined || (numberOfChannels !== 1 && numberOfChannels !== 2)) return null;

  // 通常は追加ビットが無い。FFmpeg 等が付ける syncExtension (0x2b7:11, AOT 5:5) は
  // SBR が無効な場合だけ許す。PS の syncExtension (0x548:11) も無効なものだけを許す。
  if (length > 2 && view.getUint16(2) !== ((0x2b7 << 5) | 5)) return null;
  if (length === 5 && view.getUint8(4) !== 0) return null;
  if (length === 6 && view.getUint16(4) !== 0x548 << 4) return null;
  return { numberOfFrames: 1024, sampleRate, numberOfChannels };
}
