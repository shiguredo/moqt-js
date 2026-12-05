/**
 * 音声復号の入力時刻を出力の付加値へ対応付ける
 *
 * raw Opus は Chromium 156 の実測で、欠落後も復号出力の時計だけが連続し、20 ms の
 * 欠落が消えた。raw AAC-LC も Chromium 159 の実測で同じく欠落後の出力時刻が詰まる
 * (docs/investigations/playout-aac-onset-2026-12-05.md)。どちらも 1 アクセスユニットに
 * つき 1 つの AudioData が出力される範囲で、投入した媒体時刻を出力の付加値として返す。
 *
 * 復号した波形 (AudioData) は複製せず、復号器が付けた timestamp も書き換えない。
 * 呼び出し側は戻り値の媒体時刻を、再生・同期・統計の入力として使う。
 *
 * raw Opus は 1 パケット 1 出力の対応が確認できているため、投入順の時刻をそのまま使う。
 * raw AAC-LC は W3C AAC WebCodecs Registration (Group Draft Note 2025-05-14) §2 と §3 が
 * 定める description ありの形式だけを対象とし、AudioSpecificConfig から求めた出力形式を
 * 検証する。想定外の出力を見た世代では、以降の対応付けを無効化して誤った対応を続けない。
 * 同登録は Group Draft Note であり、将来記述が変わる可能性がある。
 */

import { isMpeg4AacLcCodec, rawAacLcFrameFormat, type RawAacLcFrameFormat } from "./aacLcConfig";
import { getAudioDecoderConfig } from "./config";
import type { AudioCodecType } from "./types";

/**
 * 1 アクセスユニットと 1 出力の対応を検証できる形式
 *
 * "variable" は raw Opus のように、出力のフレーム長が入力ごとに変わり得る形式を表す。
 * それ以外は raw AAC-LC の ASC から求めた固定の出力形式である。
 */
export type AudioPacketOutputFormat = "variable" | RawAacLcFrameFormat;

/** Catalog と復号器の指定から、対応付けを検証したパケット形式の codec 文字列を得る。 */
export function audioPacketCodec(
  codec: AudioCodecType,
  catalogCodec: string | undefined,
): string | null {
  const decoderCodec = getAudioDecoderConfig(codec).codec;
  if (decoderCodec === "opus") return decoderCodec;
  // AAC 系の Catalog を既定の LC へ正規化しただけでは、元のパケットが LC とは限らない。
  const declaredCodec = catalogCodec ?? decoderCodec;
  return isMpeg4AacLcCodec(decoderCodec) && isMpeg4AacLcCodec(declaredCodec) ? declaredCodec : null;
}

/** 対応付けの判断に使う AudioData の属性 */
export interface AudioDecoderFrameShape {
  /** 復号器が付けた出力時刻 (µs) */
  readonly timestamp: number;
  /** 出力のフレーム数 */
  readonly numberOfFrames: number;
  /** 出力のサンプルレート (Hz) */
  readonly sampleRate: number;
  /** 出力のチャンネル数 */
  readonly numberOfChannels: number;
}

/**
 * 音声復号の入力時刻を出力の付加値へ対応付ける表
 *
 * 1 つの復号器の世代につき 1 インスタンスを作る。configure() や追いつきの作り直しで
 * 復号器を差し替えるたびに新しいインスタンスへ置き換え、旧世代の出力が新世代の
 * 入力記録を消費しないようにする。
 */
export class AudioDecoderTimestamps {
  private readonly pending: (number | null)[] = [];
  /** 想定外の出力を見た後は、同じ復号器世代で対応付けを続けない */
  private restoring = true;

  /**
   * @param enabled - 1 アクセスユニットと 1 出力の対応が確認できた形式なら true
   * @param expectedFrameFormat - raw AAC-LC のときだけ渡す、ASC から求めた出力形式。
   *   渡された場合は出力のフレーム長・サンプルレート・チャンネル数を検証し、
   *   一致しなければこの世代の対応付けを無効化する。
   */
  constructor(
    private readonly enabled: boolean,
    private readonly expectedFrameFormat: RawAacLcFrameFormat | null = null,
  ) {}

  /** 復号へ渡す入力の時刻を記録する。時刻なしは null で記録する。 */
  submit(timestamp: number | null): void {
    if (this.canRestore) this.pending.push(timestamp);
  }

  /** 復号へ渡せなかった直近の入力を記録から除く。 */
  rejectLast(): void {
    if (this.canRestore) this.pending.pop();
  }

  /**
   * 復号出力に対応する媒体時刻を決める
   *
   * 投入順の timestamp を 1 つ消費し、対応する媒体時刻を返す。AudioData は触らない。
   * 対象外の形式、対応する投入が無い出力、時刻なし (null) の入力では、復号器が付けた
   * `frame.timestamp` をそのまま返す。
   */
  resolveTimestamp(frame: AudioDecoderFrameShape): number {
    if (!this.canRestore) return frame.timestamp;
    const timestamp = this.pending.shift();
    if (
      this.expectedFrameFormat !== null &&
      (timestamp === undefined || !this.matchesExpectedFrameFormat(frame))
    ) {
      this.disableRestore();
      return frame.timestamp;
    }
    // 時刻なしは null とし、媒体時刻 0 と区別して復号器の連続時計を保つ。
    if (timestamp === undefined || timestamp === null) return frame.timestamp;
    return timestamp;
  }

  private get canRestore(): boolean {
    return this.enabled && this.restoring;
  }

  private matchesExpectedFrameFormat(data: AudioDecoderFrameShape): boolean {
    const expected = this.expectedFrameFormat;
    return (
      expected !== null &&
      data.numberOfFrames === expected.numberOfFrames &&
      data.sampleRate === expected.sampleRate &&
      data.numberOfChannels === expected.numberOfChannels
    );
  }

  private disableRestore(): void {
    this.restoring = false;
    this.pending.length = 0;
  }
}

/**
 * 構成から、1 アクセスユニット 1 出力の対応を検証できる形式を求める
 *
 * 直接復号と Worker の対応付け、および順序回復の待ちを始めてよいかの判定で共有する。
 * raw Opus は description を持たない構成だけを "variable" とし、description
 * (OpusHead) を持つ構成は raw の 1 パケット 1 出力とは扱わない。raw AAC-LC は
 * description の AudioSpecificConfig から求めた出力形式を返す。それ以外は null。
 */
export function audioPacketOutputFormat(
  config: Pick<AudioDecoderConfig, "codec" | "description">,
): AudioPacketOutputFormat | null {
  if (config.codec === "opus") {
    return config.description === undefined ? "variable" : null;
  }
  if (!isMpeg4AacLcCodec(config.codec)) {
    return null;
  }
  return rawAacLcFrameFormat(config.description);
}

/**
 * AudioDecoderConfig から対応付けを作る
 *
 * 直接復号と Worker で同じ判断を使うため、構成から対象形式と期待する出力形式を決める。
 * raw Opus は 1 パケット 1 出力として対応付ける。AAC は W3C AAC WebCodecs Registration §1 の
 * AAC-LC の codec 文字列で、description が AAC-LC の AudioSpecificConfig として
 * 解釈できた場合だけ対応付ける (同 §2、§3)。それ以外は従来どおり対応付けない。
 */
export function audioDecoderTimestampsForConfig(
  config: AudioDecoderConfig,
): AudioDecoderTimestamps {
  const format = audioPacketOutputFormat(config);
  if (format === null) {
    return new AudioDecoderTimestamps(false);
  }
  if (format === "variable") {
    return new AudioDecoderTimestamps(true);
  }
  return new AudioDecoderTimestamps(true, format);
}
