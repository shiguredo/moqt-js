/**
 * コーデック設定生成関数のテスト
 *
 * WebCodecs に渡す codec 文字列は 1 文字でも誤ると初期化が失敗するため、
 * 各コーデックのマッピングと引数の透過・デフォルト値・フォールバックを pin する。
 */

import { test, assert } from "vite-plus/test";
import {
  getVideoEncoderConfig,
  getVideoDecoderConfig,
  getAudioEncoderConfig,
  getAudioDecoderConfig,
  isSameCodecDescription,
  parseAudioCodec,
  resolveAudioContextSampleRate,
  resolveAudioChannelCount,
  requiresAudioSpecificConfig,
  DEFAULT_AUDIO_SAMPLE_RATE,
  DEFAULT_AUDIO_CHANNELS,
} from "./config";
import type { AudioCodecType, VideoCodecType } from "./types";

test("parseAudioCodec: Catalog から復号器の種類を一箇所で解決する", () => {
  assert.equal(parseAudioCodec(getAudioEncoderConfig("opus", 64_000).codec), "opus");
  assert.equal(parseAudioCodec(getAudioEncoderConfig("aac", 64_000).codec), "aac");
  // family の判定であり、この結果だけでプロファイルの互換性は保証しない。
  assert.equal(parseAudioCodec("mp4a.40.5"), "aac");
  assert.throws(() => parseAudioCodec("vp8"), /unsupported audio codec/);
  assert.throws(() => parseAudioCodec(""), /unsupported audio codec/);
});

test("isSameCodecDescription: 未設定と同じバイト列をそれぞれ同じ設定として扱う", () => {
  assert.isTrue(isSameCodecDescription(undefined, null));
  assert.isFalse(isSameCodecDescription(undefined, Uint8Array.of()));
  assert.isFalse(isSameCodecDescription(Uint8Array.of(1), undefined));
  assert.isTrue(isSameCodecDescription(Uint8Array.of(1, 2), Uint8Array.of(1, 2)));
  assert.isFalse(isSameCodecDescription(Uint8Array.of(1, 2), Uint8Array.of(1, 3)));
  assert.isFalse(isSameCodecDescription(Uint8Array.of(1, 2), Uint8Array.of(1, 2, 3)));
});

// ============================================================================
// getVideoEncoderConfig
// ============================================================================

test("getVideoEncoderConfig: vp8 / vp9 / av1 / h264 / h265 の codec 文字列を返す", () => {
  assert.equal(getVideoEncoderConfig("vp8", 640, 480, 1_000_000, 30).codec, "vp8");
  assert.equal(getVideoEncoderConfig("vp9", 640, 480, 1_000_000, 30).codec, "vp09.00.10.08");
  assert.equal(getVideoEncoderConfig("av1", 640, 480, 1_000_000, 30).codec, "av01.0.04M.08");

  // H.264 は Annex B 形式を明示する必要がある
  const h264 = getVideoEncoderConfig("h264", 640, 480, 1_000_000, 30);
  assert.equal(h264.codec, "avc1.42001f");
  assert.deepEqual(h264.avc, { format: "annexb" });

  // H.265 も Annex B 形式を明示する必要がある。
  // lib.dom.d.ts の VideoEncoderConfig 型は WebCodecs の hevc フィールドを
  // まだ定義していないため、実行時の値を型キャストで検証する。
  const h265 = getVideoEncoderConfig("h265", 640, 480, 1_000_000, 30);
  assert.equal(h265.codec, "hvc1.1.6.L93.B0");
  assert.deepEqual((h265 as { hevc?: unknown }).hevc, { format: "annexb" });

  // LOCMAF の H.265 は parameter set を hvcC として最初の出力で受け取るため、
  // 長さ前置の hevc format を指定できる。LOC の H.265 は既定の annexb のままである。
  const h265Hevc = getVideoEncoderConfig("h265", 640, 480, 1_000_000, 30, "hevc");
  assert.deepEqual((h265Hevc as { hevc?: unknown }).hevc, { format: "hevc" });
});

test("getVideoEncoderConfig: width / height / bitrate / framerate が引数どおりに反映される", () => {
  // 数値フィールドが透過されることを検証する
  const config = getVideoEncoderConfig("vp8", 1920, 1080, 5_000_000, 60);
  assert.equal(config.width, 1920);
  assert.equal(config.height, 1080);
  assert.equal(config.bitrate, 5_000_000);
  assert.equal(config.framerate, 60);
});

// ============================================================================
// getVideoDecoderConfig
// ============================================================================

test("getVideoDecoderConfig: 各コーデックの codec 文字列を返す", () => {
  // Decoder も Encoder と同じ codec 文字列マッピングを使う
  assert.equal(getVideoDecoderConfig("vp8", 640, 480).codec, "vp8");
  assert.equal(getVideoDecoderConfig("vp9", 640, 480).codec, "vp09.00.10.08");
  assert.equal(getVideoDecoderConfig("av1", 640, 480).codec, "av01.0.04M.08");
  assert.equal(getVideoDecoderConfig("h264", 640, 480).codec, "avc1.42001f");
  assert.equal(getVideoDecoderConfig("h265", 640, 480).codec, "hvc1.1.6.L93.B0");
});

test("getVideoDecoderConfig: codedWidth / codedHeight に width / height を設定する", () => {
  const config = getVideoDecoderConfig("vp9", 1280, 720);
  assert.equal(config.codedWidth, 1280);
  assert.equal(config.codedHeight, 720);
});

test("getVideoDecoderConfig: description を透過する", () => {
  // avcC / hvcC 等の extradata がそのまま description に渡ることを検証する
  const description = new Uint8Array([0x01, 0x02, 0x03]);
  const config = getVideoDecoderConfig("h264", 640, 480, description);
  assert.deepEqual(config.description, description);
});

test("getVideoDecoderConfig: description 省略時は undefined になる", () => {
  const config = getVideoDecoderConfig("vp8", 640, 480);
  assert.isUndefined(config.description);
});

// ============================================================================
// 未知の codec のフォールバック
// ============================================================================

test("未知の codec は安全側の既定 (vp8 / opus) にフォールバックする", () => {
  // default 分岐の検証。union 外の値を渡すため型アサーションを使う
  const videoEncoder = getVideoEncoderConfig("unknown" as VideoCodecType, 640, 480, 1_000_000, 30);
  assert.equal(videoEncoder.codec, "vp8");
  assert.equal(videoEncoder.width, 640);
  assert.equal(videoEncoder.height, 480);
  assert.equal(getVideoDecoderConfig("unknown" as VideoCodecType, 640, 480).codec, "vp8");
  assert.equal(getAudioEncoderConfig("unknown" as AudioCodecType, 128_000).codec, "opus");
  assert.equal(getAudioDecoderConfig("unknown" as AudioCodecType).codec, "opus");
});

// ============================================================================
// getAudioEncoderConfig
// ============================================================================

test("getAudioEncoderConfig: opus は codec 文字列 opus を返す", () => {
  const config = getAudioEncoderConfig("opus", 128_000);
  assert.equal(config.codec, "opus");
});

test("getAudioEncoderConfig: aac は codec 文字列 mp4a.40.2 を返す", () => {
  const config = getAudioEncoderConfig("aac", 128_000);
  assert.equal(config.codec, "mp4a.40.2");
});

test("getAudioEncoderConfig: bitrate が引数どおりに反映される", () => {
  const config = getAudioEncoderConfig("opus", 96_000);
  assert.equal(config.bitrate, 96_000);
});

test("getAudioEncoderConfig: sampleRate / channels 省略時はデフォルト値を使う", () => {
  // sampleRate=48000, channels=2 のデフォルトが適用されることを検証する
  const config = getAudioEncoderConfig("opus", 128_000);
  assert.equal(config.sampleRate, DEFAULT_AUDIO_SAMPLE_RATE);
  assert.equal(config.numberOfChannels, DEFAULT_AUDIO_CHANNELS);
  assert.equal(config.sampleRate, 48_000);
  assert.equal(config.numberOfChannels, 2);
});

test("getAudioEncoderConfig: sampleRate / channels を指定すると引数どおりに反映される", () => {
  const config = getAudioEncoderConfig("aac", 128_000, 44_100, 1);
  assert.equal(config.sampleRate, 44_100);
  assert.equal(config.numberOfChannels, 1);
});

// ============================================================================
// getAudioDecoderConfig
// ============================================================================

test("getAudioDecoderConfig: 各コーデックの codec 文字列を返す", () => {
  assert.equal(getAudioDecoderConfig("opus").codec, "opus");
  assert.equal(getAudioDecoderConfig("aac").codec, "mp4a.40.2");
});

test("getAudioDecoderConfig: sampleRate / channels 省略時はデフォルト値を使う", () => {
  // Encoder と同じく sampleRate=48000, channels=2 のデフォルトが適用されることを検証する
  const config = getAudioDecoderConfig("opus");
  assert.equal(config.sampleRate, DEFAULT_AUDIO_SAMPLE_RATE);
  assert.equal(config.numberOfChannels, DEFAULT_AUDIO_CHANNELS);
  assert.equal(config.sampleRate, 48_000);
  assert.equal(config.numberOfChannels, 2);
});

test("getAudioDecoderConfig: sampleRate / channels を指定すると引数どおりに反映される", () => {
  const config = getAudioDecoderConfig("aac", 16_000, 1);
  assert.equal(config.sampleRate, 16_000);
  assert.equal(config.numberOfChannels, 1);
});

test("getAudioDecoderConfig: aac は description を AudioDecoderConfig へ渡す", () => {
  // draft-ietf-moq-loc-05 §2.3.3.1 (Audio Config):
  // AAC の AudioSpecificConfig はデコードに必須のため、そのまま渡す
  const description = new Uint8Array([0x11, 0x90]);
  const config = getAudioDecoderConfig("aac", 48_000, 2, description);
  assert.deepEqual(config.description, description);
});

test("getAudioDecoderConfig: opus は description を渡さない", () => {
  // opus に description を渡すと codec delay の適用で復号 timestamp が変わるため無視する
  const config = getAudioDecoderConfig("opus", 48_000, 2, new Uint8Array([0x4f, 0x70, 0x75, 0x73]));
  assert.isUndefined(config.description);
});

test("getAudioDecoderConfig: description 省略時は config に載せない", () => {
  assert.isUndefined(getAudioDecoderConfig("opus", 48_000, 2).description);
  assert.isUndefined(getAudioDecoderConfig("aac", 48_000, 2).description);
});

// draft-ietf-moq-loc-05 §2.3.3.1 (Audio Config):
// AAC は AudioSpecificConfig を運ぶ必要があり、opus は運ぶと codec delay の適用で
// 復号 timestamp が変わるため運ばない。この述語は AudioEncoder と devtools の
// 購読側が共用するため、既定の分岐を固定する。
test("requiresAudioSpecificConfig: aac のみ true", () => {
  assert.isTrue(requiresAudioSpecificConfig("aac"));
  assert.isFalse(requiresAudioSpecificConfig("opus"));
});

// ============================================================================
// resolveAudioContextSampleRate
// AudioContext と復号フレームのレートを揃える (docs/AUDIO_GLITCH_CAUSES.md の A1)
// ============================================================================

/**
 * 完了条件: opus は Catalog の samplerate に関係なく 48 kHz になる。Chromium の Opus 復号は
 * configure の sampleRate に従わず常に 48 kHz の AudioData を返すため、Catalog が 44100 の
 * ときも AudioContext を 48 kHz で作り、不要なリサンプルを避ける。
 */
test("resolveAudioContextSampleRate: opus は Catalog の値に関係なく 48 kHz になる", () => {
  assert.equal(resolveAudioContextSampleRate("opus", 44_100), DEFAULT_AUDIO_SAMPLE_RATE);
  assert.equal(resolveAudioContextSampleRate("opus", 48_000), DEFAULT_AUDIO_SAMPLE_RATE);
  // Catalog の samplerate が壊れていても 48 kHz へ落とし、NaN を AudioContext へ渡さない
  assert.equal(resolveAudioContextSampleRate("opus", Number.NaN), DEFAULT_AUDIO_SAMPLE_RATE);
  assert.equal(resolveAudioContextSampleRate("opus", 0), DEFAULT_AUDIO_SAMPLE_RATE);
  assert.equal(resolveAudioContextSampleRate("opus", -1), DEFAULT_AUDIO_SAMPLE_RATE);
  assert.equal(
    resolveAudioContextSampleRate("opus", Number.POSITIVE_INFINITY),
    DEFAULT_AUDIO_SAMPLE_RATE,
  );
});

/**
 * 完了条件: aac は Catalog の samplerate をそのまま使う。aac の復号は configure の
 * sampleRate に従うため、AudioContext のレートを configure と同じにすればバッファの
 * レートと一致する
 */
test("resolveAudioContextSampleRate: aac は Catalog の samplerate を使う", () => {
  assert.equal(resolveAudioContextSampleRate("aac", 44_100), 44_100);
  assert.equal(resolveAudioContextSampleRate("aac", 48_000), 48_000);
  assert.equal(resolveAudioContextSampleRate("aac", 16_000), 16_000);
});

/**
 * 完了条件: aac で Catalog の samplerate が無い (NaN / 0 以下 / 無限大) ときは既定値になる。
 * 不正な値を AudioContext と decoder の configure へ渡さない
 */
test("resolveAudioContextSampleRate: aac の不正な samplerate は既定値になる", () => {
  assert.equal(resolveAudioContextSampleRate("aac", Number.NaN), DEFAULT_AUDIO_SAMPLE_RATE);
  assert.equal(resolveAudioContextSampleRate("aac", 0), DEFAULT_AUDIO_SAMPLE_RATE);
  assert.equal(resolveAudioContextSampleRate("aac", -48_000), DEFAULT_AUDIO_SAMPLE_RATE);
  assert.equal(
    resolveAudioContextSampleRate("aac", Number.POSITIVE_INFINITY),
    DEFAULT_AUDIO_SAMPLE_RATE,
  );
  assert.equal(
    resolveAudioContextSampleRate("aac", Number.NEGATIVE_INFINITY),
    DEFAULT_AUDIO_SAMPLE_RATE,
  );
});

// ============================================================================
// resolveAudioChannelCount
// カタログ channelConfig (名前付き値・整数文字列) をチャンネル数に解決する
// ============================================================================

test("resolveAudioChannelCount: mono は 1 になる", () => {
  // draft-ietf-moq-loc-05 §4.1 の名前付き例である
  assert.equal(resolveAudioChannelCount("mono"), 1);
});

test("resolveAudioChannelCount: stereo は 2 になる", () => {
  // 慣用値として定める
  assert.equal(resolveAudioChannelCount("stereo"), 2);
});

test("resolveAudioChannelCount: 前後空白・大文字小文字を問わない", () => {
  // 照合は前後空白除去・小文字化して行う (名前付き値もサラウンド表記も同じ)
  assert.equal(resolveAudioChannelCount("  Mono  "), 1);
  assert.equal(resolveAudioChannelCount("STEREO"), 2);
  assert.equal(resolveAudioChannelCount("  5.1  "), 6);
});

/**
 * draft-ietf-moq-msf-02 §5.2.30 は channelConfig の値語彙を定義せず、
 * 「複雑なチャンネル構成を記述する柔軟性のために文字列を使う」とのみ定める。
 * 業界慣用のサラウンド表記を対応表で解決できることを検証する。
 */
test("resolveAudioChannelCount: サラウンド表記 (5.1 / 7.1) を解決する", () => {
  // 5.1 = 前方 3 + 後方 2 + LFE 1
  assert.equal(resolveAudioChannelCount("5.1"), 6);
  // 7.1 = 前方 3 + 側方 2 + 後方 2 + LFE 1
  assert.equal(resolveAudioChannelCount("7.1"), 8);
});

test("resolveAudioChannelCount: 解決できない明示値は throw する", () => {
  // 対応表に無い複合表記は非標準表記を暗黙に数値化しない (例: "1.5" を 6 と解釈しない)
  assert.throws(() => resolveAudioChannelCount("1.5"), /unsupported audio channelConfig/);
  assert.throws(() => resolveAudioChannelCount("5.1.2"), /unsupported audio channelConfig/);
  // 整数文字列としても解決できない値 (1 以上の整数のみ受理する)
  assert.throws(() => resolveAudioChannelCount("0"), /unsupported audio channelConfig/);
  assert.throws(() => resolveAudioChannelCount("-1"), /unsupported audio channelConfig/);
  assert.throws(() => resolveAudioChannelCount(""), /unsupported audio channelConfig/);
  assert.throws(() => resolveAudioChannelCount("   "), /unsupported audio channelConfig/);
  assert.throws(() => resolveAudioChannelCount("2ch"), /unsupported audio channelConfig/);
});

test("resolveAudioChannelCount: 整数文字列はその値になる", () => {
  // 自 Publisher が書く数値文字列との互換である
  assert.equal(resolveAudioChannelCount("1"), 1);
  assert.equal(resolveAudioChannelCount("2"), 2);
  assert.equal(resolveAudioChannelCount("6"), 6);
});

test("resolveAudioChannelCount: 未指定時は既定値になる", () => {
  // channelConfig 欠落時は NaN ではなく既定チャンネル数である
  assert.equal(resolveAudioChannelCount(undefined), DEFAULT_AUDIO_CHANNELS);
});

test("resolveAudioChannelCount: 未知の名前は throw する", () => {
  // 解決不能な明示値は NaN をデコーダに渡さず throw する
  assert.throws(() => resolveAudioChannelCount("quad"), /unsupported audio channelConfig/);
});

test("resolveAudioChannelCount: safe integer 外は throw する", () => {
  // 巨大桁はデコーダ側の不明瞭な拒否に委ねず解決層で throw する
  assert.equal(resolveAudioChannelCount("9007199254740991"), 9007199254740991);
  assert.throws(
    () => resolveAudioChannelCount("9007199254740993"),
    /unsupported audio channelConfig/,
  );
  assert.throws(
    () => resolveAudioChannelCount("9999999999999999999999"),
    /unsupported audio channelConfig/,
  );
});
