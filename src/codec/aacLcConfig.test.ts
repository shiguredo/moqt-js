/**
 * AudioSpecificConfig から raw AAC-LC のフレーム形式を求める検証
 *
 * 対象は W3C AAC WebCodecs Registration (Group Draft Note 2025-05-14) §2 と §3 が
 * 定める「description ありの raw AAC (raw_data_block)」のうち、AAC-LC の 1024 サンプル
 * 1 フレームにつき 1 つの AudioData が出力される範囲である。ASC のビット配置は
 * ISO/IEC 14496-3:2009 §1.6.2.1 Table 1.15 と、同 §4.4.1.1 の GASpecificConfig に従う。
 * 実エンコーダーが生成したバイト列と、境界のビット列を直接組み立てた入力の双方を固定する。
 */

import { test, assert } from "vite-plus/test";
import { rawAacLcFrameFormat } from "./aacLcConfig";

/**
 * 48 kHz モノラルの AAC-LC の AudioSpecificConfig
 *
 * 00010 (AOT 2) 0011 (48000 Hz) 0001 (mono) 000 (frameLengthFlag=0,
 * dependsOnCoreCoder=0, extensionFlag=0) の 2 バイト。
 */
const AAC_LC_48K_MONO = Uint8Array.from([0x11, 0x88]);

/** 44.1 kHz ステレオの AAC-LC の AudioSpecificConfig (2 バイト) */
const AAC_LC_44K_STEREO = Uint8Array.from([0x12, 0x10]);

/**
 * FFmpeg が AAC-LC に対して出力する 5 バイトの AudioSpecificConfig
 *
 * 先頭 2 バイトは 48 kHz モノラルの AAC-LC で、残りは syncExtensionType 0x2b7、
 * extensionAudioObjectType 5 (SBR)、sbrPresentFlag 0、7 ビットの 0 詰めである。
 */
const AAC_LC_48K_MONO_FFMPEG = Uint8Array.from([0x11, 0x88, 0x56, 0xe5, 0x00]);

/** 48 kHz モノラルの AAC-LC で期待する復号出力形式 */
const AAC_LC_48K_MONO_FORMAT = {
  numberOfFrames: 1024,
  sampleRate: 48_000,
  numberOfChannels: 1,
} as const;

/**
 * AudioSpecificConfig のビット列を組み立てる
 *
 * 各フィールドを big-endian で並べ、最後にバイト境界までの 0 詰めを加える。
 * 実在しない組み合わせや、規格上あり得るが対象外の組み合わせを直接与えるために使う。
 */
function buildAsc(write: (push: (value: number, bits: number) => void) => void): Uint8Array {
  const bits: number[] = [];
  const push = (value: number, bitCount: number): void => {
    for (let bit = bitCount - 1; bit >= 0; bit--) bits.push((value >> bit) & 1);
  };
  write(push);
  while (bits.length % 8 !== 0) bits.push(0);
  const bytes = new Uint8Array(bits.length / 8);
  for (const [index, bit] of bits.entries()) bytes[index >> 3] |= bit << (7 - (index & 7));
  return bytes;
}

/** AOT 2 の GASpecificConfig の 3 ビット (frameLengthFlag, dependsOnCoreCoder, extensionFlag) */
function pushAacLcSpecificConfig(
  push: (value: number, bits: number) => void,
  frameLengthFlag = 0,
  dependsOnCoreCoder = 0,
  extensionFlag = 0,
): void {
  push(frameLengthFlag, 1);
  push(dependsOnCoreCoder, 1);
  push(extensionFlag, 1);
}

test("rawAacLcFrameFormat: 48 kHz モノラルの 2 バイト ASC から 1024 フレームを求める", () => {
  const format = rawAacLcFrameFormat(AAC_LC_48K_MONO);
  assert.deepEqual(format, AAC_LC_48K_MONO_FORMAT);
});

test("rawAacLcFrameFormat: 44.1 kHz ステレオの 2 バイト ASC から 1024 フレームを求める", () => {
  const format = rawAacLcFrameFormat(AAC_LC_44K_STEREO);
  assert.deepEqual(format, {
    numberOfFrames: 1024,
    sampleRate: 44_100,
    numberOfChannels: 2,
  });
});

test("rawAacLcFrameFormat: FFmpeg の 5 バイト ASC は syncExtension の SBR=0 を受け入れる", () => {
  // sbrPresentFlag が 0 なら core は AAC-LC のままなので、2 バイト ASC と同じ形式になる
  const format = rawAacLcFrameFormat(AAC_LC_48K_MONO_FFMPEG);
  assert.deepEqual(format, AAC_LC_48K_MONO_FORMAT);
});

test("rawAacLcFrameFormat: ArrayBuffer と ArrayBufferView の両方を受け入れる", () => {
  // W3C WebCodecs の AudioDecoderConfig.description は AllowSharedBufferSource であり、
  // Uint8Array 以外のビューでもバイト列が同じなら同じ判断をする
  const bytes = new Uint8Array(AAC_LC_48K_MONO.length + 2);
  bytes.set(AAC_LC_48K_MONO, 1);
  const view = new Uint8Array(bytes.buffer, 1, AAC_LC_48K_MONO.length);
  assert.deepEqual(rawAacLcFrameFormat(AAC_LC_48K_MONO.buffer), AAC_LC_48K_MONO_FORMAT);
  assert.deepEqual(rawAacLcFrameFormat(view), AAC_LC_48K_MONO_FORMAT);
});

test("rawAacLcFrameFormat: description が無い場合は ADTS であり対象外とする", () => {
  // W3C AAC WebCodecs Registration §3 は description が無い場合を adts 形式と定める
  assert.isNull(rawAacLcFrameFormat(undefined));
});

test("rawAacLcFrameFormat: 空・途中で切れた ASC は対象外とする", () => {
  assert.isNull(rawAacLcFrameFormat(new Uint8Array()));
  // 1 バイトでは AOT (5 ビット) の後に周波数 index (4 ビット) を読めない
  assert.isNull(rawAacLcFrameFormat(AAC_LC_48K_MONO.subarray(0, 1)));
});

test("rawAacLcFrameFormat: AAC-LC 以外の AOT は対象外とする", () => {
  // AOT 5 (HE-AAC v1) と AOT 29 (HE-AAC v2) は SBR / PS を含み、1 AU と出力の対応が異なる
  for (const audioObjectType of [5, 29]) {
    const asc = buildAsc((push) => {
      push(audioObjectType, 5);
      push(3, 4);
      push(2, 4);
      push(6, 4);
      push(2, 5);
      pushAacLcSpecificConfig(push);
    });
    assert.isNull(rawAacLcFrameFormat(asc), `AOT ${String(audioObjectType)} は対象外`);
  }
  // AOT 31 は 6 ビットの拡張で表され、32 以上になるため対象外
  const extended = buildAsc((push) => {
    push(31, 5);
    push(0, 6);
  });
  assert.isNull(rawAacLcFrameFormat(extended));
});

test("rawAacLcFrameFormat: 明示サンプルレート (index 15) は未検証の分岐として対象外とする", () => {
  const asc = buildAsc((push) => {
    push(2, 5);
    push(15, 4);
    push(48_000, 24);
    push(1, 4);
    pushAacLcSpecificConfig(push);
  });
  assert.isNull(rawAacLcFrameFormat(asc));
});

test("rawAacLcFrameFormat: PCE (channelConfiguration 0) と未検証のチャンネル構成は対象外とする", () => {
  // 0 は program_config_element が続くため、ASC だけでは出力チャンネル数を確定できない
  for (const channelConfiguration of [0, 3, 7]) {
    const asc = buildAsc((push) => {
      push(2, 5);
      push(3, 4);
      push(channelConfiguration, 4);
      pushAacLcSpecificConfig(push);
    });
    assert.isNull(
      rawAacLcFrameFormat(asc),
      `channelConfiguration ${String(channelConfiguration)} は対象外`,
    );
  }
});

test("rawAacLcFrameFormat: 960 サンプル (frameLengthFlag=1) は対象外とする", () => {
  // frameLengthFlag が 1 の AAC-LC は 1 AU あたり 960 サンプルであり、実測対象の 1024 と異なる
  const asc = buildAsc((push) => {
    push(2, 5);
    push(3, 4);
    push(1, 4);
    pushAacLcSpecificConfig(push, 1);
  });
  assert.isNull(rawAacLcFrameFormat(asc));
});

test("rawAacLcFrameFormat: dependsOnCoreCoder と extensionFlag の立った ASC は対象外とする", () => {
  // coreCoderDelay 付き (dependsOnCoreCoder=1) はフレーム長の解釈が変わるため対象外
  const withCoreCoder = buildAsc((push) => {
    push(2, 5);
    push(3, 4);
    push(1, 4);
    pushAacLcSpecificConfig(push, 0, 1, 0);
    push(0, 14);
    push(0, 1);
  });
  assert.isNull(rawAacLcFrameFormat(withCoreCoder));

  // extensionFlag=1 は ER 系の拡張ビットが続き、AAC-LC の通常の GASpecificConfig ではない
  const withExtension = buildAsc((push) => {
    push(2, 5);
    push(3, 4);
    push(1, 4);
    pushAacLcSpecificConfig(push, 0, 0, 1);
    push(0, 1);
  });
  assert.isNull(rawAacLcFrameFormat(withExtension));
});

test("rawAacLcFrameFormat: syncExtension で SBR が立つ ASC は HE-AAC として対象外とする", () => {
  const asc = buildAsc((push) => {
    push(2, 5);
    push(3, 4);
    push(1, 4);
    pushAacLcSpecificConfig(push);
    push(0x2b7, 11);
    push(5, 5);
    push(1, 1);
    push(6, 4);
  });
  assert.isNull(rawAacLcFrameFormat(asc));
});

test("rawAacLcFrameFormat: PS の syncExtension は psPresentFlag=0 だけを受け入れる", () => {
  // 0x2b7 の後に 0x548 が続く形式。PS が立つと HE-AAC v2 であり対象外
  const asc = (psPresentFlag: number): Uint8Array =>
    buildAsc((push) => {
      push(2, 5);
      push(3, 4);
      push(1, 4);
      pushAacLcSpecificConfig(push);
      push(0x2b7, 11);
      push(5, 5);
      push(0, 1);
      push(0x548, 11);
      push(psPresentFlag, 1);
    });
  assert.deepEqual(rawAacLcFrameFormat(asc(0)), AAC_LC_48K_MONO_FORMAT);
  assert.isNull(rawAacLcFrameFormat(asc(1)));
});

test("rawAacLcFrameFormat: 解釈できない後続ビットは対象外とする", () => {
  // 16 ビット以上残っているのに syncExtensionType が 0x2b7 でない場合は対象外
  const unknownSyncExtension = buildAsc((push) => {
    push(2, 5);
    push(3, 4);
    push(1, 4);
    pushAacLcSpecificConfig(push);
    push(0x2b6, 11);
    push(0, 5);
  });
  assert.isNull(rawAacLcFrameFormat(unknownSyncExtension));

  // 0 詰めではない後続ビットも、意味を確定できないため対象外
  const nonZeroPadding = buildAsc((push) => {
    push(2, 5);
    push(3, 4);
    push(1, 4);
    pushAacLcSpecificConfig(push);
    push(0, 8);
    push(1, 1);
  });
  assert.isNull(rawAacLcFrameFormat(nonZeroPadding));
});
