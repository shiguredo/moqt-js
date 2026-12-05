/**
 * 音声復号の入力時刻を出力の付加値へ対応付ける判断の検証
 *
 * AudioData の生成は実ブラウザの WebCodecs でしか実行できないため、ここでは判断部分
 * (`resolveTimestamp`) を固定する。波形を複製しないことと所有権は
 * tests/e2e/codec-audio-datagram.spec.ts が実ブラウザで確認する。
 */

import { test, assert } from "vite-plus/test";
import {
  AudioDecoderTimestamps,
  audioPacketOutputFormat,
  audioDecoderTimestampsForConfig,
  type AudioDecoderFrameShape,
} from "./audioDecoderTimestamps";

/** 48 kHz モノラルの AAC-LC の AudioSpecificConfig (2 バイト) */
const AAC_LC_48K_MONO = Uint8Array.from([0x11, 0x88]);

/**
 * AOT 5 (HE-AAC v1) の AudioSpecificConfig
 *
 * AOT 5, 48 kHz, mono, extensionSamplingFrequencyIndex 6 (24 kHz), core AOT 2,
 * GASpecificConfig 000 の 25 ビットに 7 ビットの 0 詰めを加えた 4 バイト。
 */
const HE_AAC_ASC = Uint8Array.from([0x29, 0x8b, 0x08, 0x00]);

/** Opus の 20 ms フレームで期待する出力形式 (時刻は別に与える) */
const OPUS_FRAME_FORMAT = {
  numberOfFrames: 960,
  sampleRate: 48_000,
  numberOfChannels: 2,
} as const;

/** raw AAC-LC の 1 AU で期待する出力形式 */
const AAC_LC_48K_MONO_FRAME_FORMAT = {
  numberOfFrames: 1024,
  sampleRate: 48_000,
  numberOfChannels: 1,
} as const;

/** 時刻を除いた出力形式 */
type FrameFormat = Omit<AudioDecoderFrameShape, "timestamp">;

/** 出力形式と復号器が付けた出力時刻から判断用の入力を組み立てる */
function frame(timestamp: number, format: FrameFormat): AudioDecoderFrameShape {
  return { timestamp, ...format };
}

test("有効な対応付けは投入した媒体時刻を返す", () => {
  const timestamps = new AudioDecoderTimestamps(true);
  timestamps.submit(20_000);
  // 復号器の連続時計 (0) ではなく、投入した媒体時刻を付加値として返す
  assert.equal(timestamps.resolveTimestamp(frame(0, OPUS_FRAME_FORMAT)), 20_000);
});

test("投入が無い出力は復号器の時刻を返す", () => {
  const timestamps = new AudioDecoderTimestamps(true);
  // 対応する投入が残っていない出力は、復号器の連続時計のまま通す
  assert.equal(timestamps.resolveTimestamp(frame(12_345, OPUS_FRAME_FORMAT)), 12_345);
});

test("対応付けが無効な形式では復号器の時刻を返す", () => {
  const timestamps = new AudioDecoderTimestamps(false);
  timestamps.submit(20_000);
  assert.equal(timestamps.resolveTimestamp(frame(0, OPUS_FRAME_FORMAT)), 0);
});

test("Opus は 1 µs の差でも投入時刻を返す", () => {
  // raw Opus は 1 パケット 1 出力の対応が実測で確認できており、丸めの許容を設けない
  const timestamps = new AudioDecoderTimestamps(true);
  timestamps.submit(20_001);
  assert.equal(timestamps.resolveTimestamp(frame(20_000, OPUS_FRAME_FORMAT)), 20_001);
});

test("raw AAC-LC も差の大きさに関係なく投入時刻を返す", () => {
  // 波形を複製しないため、従来の ±1 µs の丸め回避は不要である。復号器の時刻が
  // 投入時刻と一致していても、付加値は投入順の媒体時刻を返す
  for (const [inputTimestamp, outputTimestamp] of [
    [20_000, 20_000],
    [20_001, 20_000],
    [20_000, 20_001],
    [19_999, 20_000],
    [20_002, 20_000],
    [41_333, 20_000],
  ] as const) {
    const timestamps = new AudioDecoderTimestamps(true, AAC_LC_48K_MONO_FRAME_FORMAT);
    timestamps.submit(inputTimestamp);
    assert.equal(
      timestamps.resolveTimestamp(frame(outputTimestamp, AAC_LC_48K_MONO_FRAME_FORMAT)),
      inputTimestamp,
      `${String(inputTimestamp)} µs の投入は ${String(outputTimestamp)} µs の出力でもそのまま返す`,
    );
  }
});

test("raw AAC-LC の想定外のフレーム長・レート・チャンネル数は対応付けを無効化する", () => {
  // 1 AU 1 出力の前提が崩れたら、以降の AU を誤って対応付けず、その世代の対応付けを止める
  const mismatches: FrameFormat[] = [
    { numberOfFrames: 2048, sampleRate: 48_000, numberOfChannels: 1 },
    { numberOfFrames: 1024, sampleRate: 44_100, numberOfChannels: 1 },
    { numberOfFrames: 1024, sampleRate: 48_000, numberOfChannels: 2 },
  ];
  for (const mismatch of mismatches) {
    const timestamps = new AudioDecoderTimestamps(true, AAC_LC_48K_MONO_FRAME_FORMAT);
    timestamps.submit(20_000);
    assert.equal(timestamps.resolveTimestamp(frame(0, mismatch)), 0);
    // 無効化後は時刻が大きく食い違っても媒体時刻に置き換えない
    timestamps.submit(40_000);
    assert.equal(
      timestamps.resolveTimestamp(frame(1_024, AAC_LC_48K_MONO_FRAME_FORMAT)),
      1_024,
      "無効化した世代は復号器の時刻を使い続ける",
    );
  }
});

test("時刻なし (null) は復号器の時刻を返し、次の出力との対応をずらさない", () => {
  const timestamps = new AudioDecoderTimestamps(true);
  timestamps.submit(null);
  timestamps.submit(20_000);
  assert.equal(timestamps.resolveTimestamp(frame(0, OPUS_FRAME_FORMAT)), 0);
  assert.equal(timestamps.resolveTimestamp(frame(0, OPUS_FRAME_FORMAT)), 20_000);
});

test("復号へ渡せなかった投入は rejectLast で対応から除く", () => {
  const timestamps = new AudioDecoderTimestamps(true);
  timestamps.submit(20_000);
  timestamps.submit(40_000);
  timestamps.rejectLast();
  assert.equal(timestamps.resolveTimestamp(frame(0, OPUS_FRAME_FORMAT)), 20_000);
  assert.equal(timestamps.resolveTimestamp(frame(0, OPUS_FRAME_FORMAT)), 0);
});

test("audioDecoderTimestampsForConfig: description なしの raw Opus は構成から対応付ける", () => {
  const timestamps = audioDecoderTimestampsForConfig({
    codec: "opus",
    sampleRate: 48_000,
    numberOfChannels: 2,
  });
  timestamps.submit(20_000);
  assert.equal(timestamps.resolveTimestamp(frame(0, OPUS_FRAME_FORMAT)), 20_000);
});

test("audioDecoderTimestampsForConfig: description ありの AAC-LC は ASC の形式を検証して対応付ける", () => {
  const config: AudioDecoderConfig = {
    codec: "mp4a.40.2",
    sampleRate: 48_000,
    numberOfChannels: 1,
    description: AAC_LC_48K_MONO,
  };
  const timestamps = audioDecoderTimestampsForConfig(config);
  timestamps.submit(21_333);
  assert.equal(timestamps.resolveTimestamp(frame(0, AAC_LC_48K_MONO_FRAME_FORMAT)), 21_333);

  // ASC が示す 1024 フレーム以外は想定外であり、世代の対応付けを止める
  const other = audioDecoderTimestampsForConfig(config);
  other.submit(21_333);
  assert.equal(
    other.resolveTimestamp(
      frame(0, { numberOfFrames: 2048, sampleRate: 48_000, numberOfChannels: 1 }),
    ),
    0,
  );
  other.submit(42_666);
  assert.equal(other.resolveTimestamp(frame(0, AAC_LC_48K_MONO_FRAME_FORMAT)), 0);
});

test("audioDecoderTimestampsForConfig: ADTS・HE-AAC・AAC-LC 以外は対応付けない", () => {
  const configs: AudioDecoderConfig[] = [
    // description なしは ADTS 形式であり、raw AAC-LC の 1 AU 1 出力とは扱わない
    { codec: "mp4a.40.2", sampleRate: 48_000, numberOfChannels: 1 },
    // codec 文字列が HE-AAC v1 であり、AAC-LC の通常の 1024 フレームではない
    { codec: "mp4a.40.5", sampleRate: 48_000, numberOfChannels: 1, description: HE_AAC_ASC },
    // codec 文字列は AAC-LC でも ASC が AOT 5 を示すため、同じく対象外
    { codec: "mp4a.40.2", sampleRate: 48_000, numberOfChannels: 1, description: HE_AAC_ASC },
    // MPEG-2 AAC LC は W3C AAC WebCodecs Registration §1 の別の codec 文字列であり、
    // この実装が構成に使わないため従来どおり対象外
    { codec: "mp4a.67", sampleRate: 48_000, numberOfChannels: 1, description: AAC_LC_48K_MONO },
  ];
  for (const config of configs) {
    const timestamps = audioDecoderTimestampsForConfig(config);
    timestamps.submit(20_000);
    assert.equal(
      timestamps.resolveTimestamp(frame(0, AAC_LC_48K_MONO_FRAME_FORMAT)),
      0,
      `${config.codec} は対象外`,
    );
  }
});

test("audioPacketOutputFormat: description なしの raw Opus だけを可変長の出力として扱う", () => {
  // raw Opus は 1 パケット 1 出力だが、出力のフレーム長はパケットごとに変わる。
  // description (OpusHead) を持つ構成は raw の 1 パケット 1 出力とは扱わない
  assert.equal(audioPacketOutputFormat({ codec: "opus" }), "variable");
  assert.equal(
    audioPacketOutputFormat({
      codec: "opus",
      description: Uint8Array.from([0x4f, 0x70, 0x75, 0x73]),
    }),
    null,
  );
});

test("audioPacketOutputFormat: raw AAC-LC は ASC から求めた出力形式を返す", () => {
  assert.deepEqual(
    audioPacketOutputFormat({ codec: "mp4a.40.2", description: AAC_LC_48K_MONO }),
    AAC_LC_48K_MONO_FRAME_FORMAT,
  );
});

test("audioPacketOutputFormat: ADTS・HE-AAC・AAC-LC 以外は null", () => {
  const configs: Array<Pick<AudioDecoderConfig, "codec" | "description">> = [
    // description なしは ADTS 形式であり、raw AAC-LC の 1 AU 1 出力とは扱わない
    { codec: "mp4a.40.2" },
    // codec 文字列が HE-AAC v1 であり、AAC-LC の通常の 1024 フレームではない
    { codec: "mp4a.40.5", description: HE_AAC_ASC },
    // codec 文字列は AAC-LC でも ASC が AOT 5 を示すため、同じく対象外
    { codec: "mp4a.40.2", description: HE_AAC_ASC },
    // MPEG-2 AAC LC は W3C AAC WebCodecs Registration §1 の別の codec 文字列
    { codec: "mp4a.67", description: AAC_LC_48K_MONO },
  ];
  for (const config of configs) {
    assert.equal(audioPacketOutputFormat(config), null, `${config.codec} は対象外`);
  }
});

test("audioDecoderTimestampsForConfig: 形式の判定を audioPacketOutputFormat と共有する", () => {
  // Opus に description が付いた場合は対象外であり、factory も同じ判定を使う
  const timestamps = audioDecoderTimestampsForConfig({
    codec: "opus",
    sampleRate: 48_000,
    numberOfChannels: 2,
    description: Uint8Array.from([0x4f, 0x70, 0x75, 0x73]),
  });
  timestamps.submit(20_000);
  assert.equal(timestamps.resolveTimestamp(frame(0, OPUS_FRAME_FORMAT)), 0);
});
