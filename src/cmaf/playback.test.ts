/**
 * CMAF Header の再生用解析の単体テスト
 *
 * ISO/IEC 14496-12 (ISO BMFF)、ISO/IEC 23001-7 (CENC)、ISO/IEC 14496-14 (MP4)、
 * ISO/IEC 14496-15 (AVC / HEVC)、ISO/IEC 14496-1 (esds)、ISO/IEC 14496-3 (AAC)、
 * draft-einarsson-moq-locmaf-02 §6 / §13 に従う CMAF Header を解析し、
 * parseCmafPlaybackHeader が WebCodecs の再生設定と CENC 保護情報を取り出すことを
 * 確認する。buildCmafHeader が生成した Header と、テスト専用の box ビルダーで
 * 手で組み立てた固定バイト列の両方を使う。期待値は各仕様のフィールド配置と値から
 * 手で決め、バイト列の意味をコメントで示す。CmafError の検証では例外の型・
 * メッセージ (期待値と実際値を含むこと・末尾にピリオドがないこと) を確認する。
 */

import { test, assert } from "vite-plus/test";
import { CmafError, buildCmafHeader, parseCmafHeader, parseCmafPlaybackHeader } from "./index";

// ─── テスト用の box ビルダー ────────────────────────────────────────────────

/**
 * テスト用の big-endian writer
 *
 * テストで組み立てる box のフィールド配置を仕様と 1 対 1 に対応させるため、
 * 生成コードの ByteWriter は使わず、テスト側で最小限の書き込み関数を持つ。
 */
class TestWriter {
  private readonly parts: Uint8Array[] = [];

  writeUint8(value: number): void {
    this.parts.push(Uint8Array.of(value));
  }

  writeUint16(value: number): void {
    const bytes = new Uint8Array(2);
    new DataView(bytes.buffer).setUint16(0, value, false);
    this.parts.push(bytes);
  }

  writeUint32(value: number): void {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value, false);
    this.parts.push(bytes);
  }

  writeZeros(count: number): void {
    this.parts.push(new Uint8Array(count));
  }

  writeBytes(bytes: Uint8Array): void {
    this.parts.push(bytes);
  }

  writeFourCC(text: string): void {
    this.parts.push(fourCC(text));
  }

  toUint8Array(): Uint8Array {
    return concatBytes(...this.parts);
  }
}

/**
 * 複数の Uint8Array を連結する
 */
function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let totalLength = 0;
  for (const part of parts) {
    totalLength += part.length;
  }
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

/**
 * 4 文字の text を big-endian の ASCII 4 バイトにする
 */
function fourCC(text: string): Uint8Array {
  const bytes = new Uint8Array(4);
  for (let index = 0; index < 4; index++) {
    bytes[index] = text.charCodeAt(index);
  }
  return bytes;
}

/**
 * 16 bit の符号なし整数を big-endian の 2 バイトにする
 */
function uint16(value: number): Uint8Array {
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, value, false);
  return bytes;
}

/**
 * 32 bit の符号なし整数を big-endian の 4 バイトにする
 */
function uint32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}

/**
 * 32-bit size の box を組み立てる
 */
function makeBox(type: string, ...payloads: Uint8Array[]): Uint8Array {
  const payload = concatBytes(...payloads);
  return concatBytes(uint32(8 + payload.length), fourCC(type), payload);
}

/**
 * FullBox (version と flags を持つ box) を組み立てる
 */
function makeFullBox(
  type: string,
  version: number,
  flags: number,
  ...payloads: Uint8Array[]
): Uint8Array {
  const header = concatBytes(
    Uint8Array.of(version),
    Uint8Array.of((flags >>> 16) & 0xff),
    Uint8Array.of((flags >>> 8) & 0xff),
    Uint8Array.of(flags & 0xff),
  );
  return makeBox(type, header, ...payloads);
}

/**
 * ftyp (File Type Box) を組み立てる
 */
function buildFtypBox(): Uint8Array {
  return makeBox(
    "ftyp",
    fourCC("cmfc"),
    uint32(0),
    fourCC("cmfc"),
    fourCC("iso5"),
    fourCC("iso6"),
    fourCC("mp41"),
  );
}

/**
 * tkhd (Track Header Box) を version 0 で組み立てる
 */
function buildTkhdBox(trackId: number): Uint8Array {
  const writer = new TestWriter();
  writer.writeUint32(0);
  writer.writeUint32(0);
  writer.writeUint32(trackId);
  writer.writeUint32(0);
  writer.writeUint32(0);
  return makeFullBox("tkhd", 0, 0x000007, writer.toUint8Array());
}

/**
 * mdhd (Media Header Box) を version 0 で組み立てる
 */
function buildMdhdBox(timescale: number): Uint8Array {
  const writer = new TestWriter();
  writer.writeUint32(0);
  writer.writeUint32(0);
  writer.writeUint32(timescale);
  writer.writeUint32(0);
  writer.writeZeros(4);
  return makeFullBox("mdhd", 0, 0, writer.toUint8Array());
}

/**
 * hdlr (Handler Reference Box) を組み立てる
 */
function buildHdlrBox(handlerType: string): Uint8Array {
  const writer = new TestWriter();
  writer.writeUint32(0);
  writer.writeFourCC(handlerType);
  writer.writeZeros(12);
  writer.writeFourCC("test");
  return makeFullBox("hdlr", 0, 0, writer.toUint8Array());
}

/**
 * trex (Track Extends Box) を組み立てる
 */
function buildTrexBox(trackId: number): Uint8Array {
  const writer = new TestWriter();
  writer.writeUint32(trackId);
  writer.writeUint32(1);
  writer.writeUint32(0);
  writer.writeUint32(0);
  writer.writeUint32(0);
  return makeFullBox("trex", 0, 0, writer.toUint8Array());
}

/**
 * stsd (Sample Description Box) を組み立てる
 */
function buildStsdBox(...sampleEntries: Uint8Array[]): Uint8Array {
  return makeFullBox("stsd", 0, 0, uint32(sampleEntries.length), ...sampleEntries);
}

/**
 * stsd に sample entry を載せた最小の Header を組み立てる
 *
 * 単一 trak の moov と mvex > trex を持ち、handler_type は isVideo に応じて
 * vide または soun にする。mdhd.timescale は映像 90000、音声 48000 にする。
 */
function buildHeaderWithSampleEntries(
  isVideo: boolean,
  ...sampleEntries: Uint8Array[]
): Uint8Array {
  const trackId = 1;
  const timescale = isVideo ? 90_000 : 48_000;
  const stsd = buildStsdBox(...sampleEntries);
  const minf = makeBox("minf", makeBox("stbl", stsd));
  const mdia = makeBox(
    "mdia",
    buildMdhdBox(timescale),
    buildHdlrBox(isVideo ? "vide" : "soun"),
    minf,
  );
  const trak = makeBox("trak", buildTkhdBox(trackId), mdia);
  const mvex = makeBox("mvex", buildTrexBox(trackId));
  return concatBytes(buildFtypBox(), makeBox("moov", trak, mvex));
}

/**
 * VisualSampleEntry の固定部 (box header を除く 78 バイト) をゼロで埋める
 *
 * 解析は固定部のフィールドを使わず、子 box を探すためだけに長さを使う。
 */
function buildVisualSampleEntry(type: string, ...children: Uint8Array[]): Uint8Array {
  return makeBox(type, new Uint8Array(78), ...children);
}

/**
 * AudioSampleEntry の固定部 (box header を除く 28 バイト) をゼロで埋める
 */
function buildAudioSampleEntry(type: string, ...children: Uint8Array[]): Uint8Array {
  return makeBox(type, new Uint8Array(28), ...children);
}

/**
 * frma (Original Format Box) を組み立てる
 *
 * data_format に保護前の sample entry の 4CC を置く。
 */
function buildFrmaBox(originalFormat: string): Uint8Array {
  return makeBox("frma", fourCC(originalFormat));
}

/**
 * schm (Scheme Information Box) を FullBox version 0 で組み立てる
 *
 * version/flags の後に scheme_type (4) と scheme_version (4) を置く。
 */
function buildSchmBox(schemeType: string): Uint8Array {
  return makeFullBox("schm", 0, 0, fourCC(schemeType), uint32(0x0001_0000));
}

/**
 * sinf > frma / schm / schi > tenc の入れ子を組み立てる
 */
function buildSinfBox(frmaType: string, schemeType: string, tencBox: Uint8Array): Uint8Array {
  return makeBox(
    "sinf",
    buildFrmaBox(frmaType),
    buildSchmBox(schemeType),
    makeBox("schi", tencBox),
  );
}

/**
 * tenc box を組み立てるための入力
 */
interface TencBoxOptions {
  /** FullBox の version。既定は 0 */
  version?: number;
  /** default_isProtected */
  defaultIsProtected: number;
  /** default_Per_Sample_IV_Size */
  defaultPerSampleIvSize: number;
  /** default_KID。省略時は 16 バイトのゼロ */
  kid?: Uint8Array;
  /** constant_IV_size。constantIv と別に指定して長さの不一致を再現できる */
  constantIvSize?: number;
  /** constant_IV。指定した場合だけ後ろに置く */
  constantIv?: Uint8Array;
  /** version 1 の default_crypt_byte_block */
  cryptByteBlock?: number;
  /** version 1 の default_skip_byte_block */
  skipByteBlock?: number;
}

/**
 * tenc (Track Encryption Box) を組み立てる
 *
 * ISO/IEC 23001-7 の TrackEncryptionBox は FullBox で、version/flags の後に
 * reserved (1)、pattern byte (version 0 では reserved、version 1 では
 * default_crypt_byte_block と default_skip_byte_block)、default_isProtected (1)、
 * default_Per_Sample_IV_Size (1)、default_KID (16) が続く。
 * default_isProtected==1 かつ default_Per_Sample_IV_Size==0 のときは
 * constant_IV_size (1) と constant_IV が続く。
 */
function buildTencBox(options: TencBoxOptions): Uint8Array {
  const version = options.version ?? 0;
  const writer = new TestWriter();
  writer.writeUint8(0);
  if (version === 1) {
    const cryptByteBlock = options.cryptByteBlock ?? 0;
    const skipByteBlock = options.skipByteBlock ?? 0;
    writer.writeUint8(((cryptByteBlock & 0x0f) << 4) | (skipByteBlock & 0x0f));
  } else {
    writer.writeUint8(0);
  }
  writer.writeUint8(options.defaultIsProtected);
  writer.writeUint8(options.defaultPerSampleIvSize);
  writer.writeBytes(options.kid ?? new Uint8Array(16));
  if (options.constantIvSize !== undefined) {
    writer.writeUint8(options.constantIvSize);
  } else if (options.constantIv !== undefined) {
    writer.writeUint8(options.constantIv.length);
  }
  if (options.constantIv !== undefined) {
    writer.writeBytes(options.constantIv);
  }
  return makeFullBox("tenc", version, 0, writer.toUint8Array());
}

/**
 * ISO/IEC 14496-1 の descriptor length を可変長で符号化する
 *
 * 長さを 7 bit ずつに分割し、最終バイト以外の最上位ビットを 1 にする。
 * minimumBytes を指定すると、先頭に 0 の 7 bit 群を加えて符号化後のバイト数を
 * 増やせる。これは最大 4 バイトの length 境界を小さなデータで検証するために使う。
 */
function encodeDescriptorLength(length: number, minimumBytes: number): Uint8Array {
  const groups: number[] = [];
  let remaining = length;
  do {
    groups.unshift(remaining & 0x7f);
    remaining = Math.floor(remaining / 0x80);
  } while (remaining > 0);
  while (groups.length < minimumBytes) {
    groups.unshift(0);
  }
  return Uint8Array.from(
    groups.map((group, index) => (index === groups.length - 1 ? group : group | 0x80)),
  );
}

/**
 * ISO/IEC 14496-1 の descriptor を組み立てる
 *
 * tag (1) と可変長 length、body を連結する。minimumLengthBytes は length の
 * 最小バイト数である。
 */
function makeDescriptor(tag: number, body: Uint8Array, minimumLengthBytes = 1): Uint8Array {
  return concatBytes(
    Uint8Array.of(tag),
    encodeDescriptorLength(body.length, minimumLengthBytes),
    body,
  );
}

/**
 * esds box を組み立てるための入力
 */
interface EsdsBoxOptions {
  /** DecoderSpecificInfo の payload (AudioSpecificConfig)。既定は AAC-LC 44100 Hz 2ch */
  audioSpecificConfig?: Uint8Array;
  /** ES_Descriptor の flags */
  esFlags?: number;
  /** ES_Descriptor の flags に応じた省略可能なフィールド */
  optionalEsFields?: Uint8Array;
  /** ES_Descriptor の length を符号化するバイト数の下限 */
  esLengthBytes?: number;
  /** DecoderConfigDescriptor の length を符号化するバイト数の下限 */
  decoderConfigLengthBytes?: number;
  /** DecoderSpecificInfo の length を符号化するバイト数の下限 */
  decoderSpecificInfoLengthBytes?: number;
}

/**
 * esds (MPEG-4 Audio の ES_Descriptor) を組み立てる
 *
 * FullBox version 0 flags 0 の後に、ES_Descriptor (tag 0x03)、
 * DecoderConfigDescriptor (tag 0x04)、DecoderSpecificInfo (tag 0x05) の順に
 * 入れ子を作る。固定部の値は生成コードと同じ objectTypeIndication 0x40、
 * streamType 0x15、bitrate 0 を使う。
 */
function buildEsdsBox(options: EsdsBoxOptions = {}): Uint8Array {
  const audioSpecificConfig = options.audioSpecificConfig ?? AAC_LC_ASC;
  const decoderSpecificInfo = makeDescriptor(
    0x05,
    audioSpecificConfig,
    options.decoderSpecificInfoLengthBytes ?? 1,
  );
  const decoderConfigFixed = concatBytes(
    Uint8Array.of(0x40, 0x15),
    new Uint8Array(3),
    uint32(0),
    uint32(0),
  );
  const decoderConfig = makeDescriptor(
    0x04,
    concatBytes(decoderConfigFixed, decoderSpecificInfo),
    options.decoderConfigLengthBytes ?? 1,
  );
  const esBody = concatBytes(
    uint16(1),
    Uint8Array.of(options.esFlags ?? 0),
    options.optionalEsFields ?? new Uint8Array(0),
    decoderConfig,
  );
  const esDescriptor = makeDescriptor(0x03, esBody, options.esLengthBytes ?? 1);
  return makeFullBox("esds", 0, 0, esDescriptor);
}

/**
 * テスト用の 16 バイトの default_KID
 */
const TEST_KID = Uint8Array.of(
  0x10,
  0x11,
  0x12,
  0x13,
  0x14,
  0x15,
  0x16,
  0x17,
  0x18,
  0x19,
  0x1a,
  0x1b,
  0x1c,
  0x1d,
  0x1e,
  0x1f,
);

/**
 * テスト用の 16 バイトの constant IV
 */
const TEST_CONSTANT_IV = Uint8Array.of(
  0x20,
  0x21,
  0x22,
  0x23,
  0x24,
  0x25,
  0x26,
  0x27,
  0x28,
  0x29,
  0x2a,
  0x2b,
  0x2c,
  0x2d,
  0x2e,
  0x2f,
);

/**
 * テスト用の avcC payload (box header を含まない)
 */
const AVC_C_PAYLOAD = Uint8Array.of(
  0x01,
  0x42,
  0x00,
  0x1e,
  0xff,
  0xe1,
  0x00,
  0x04,
  0x67,
  0x42,
  0x00,
  0x1e,
  0x01,
  0x00,
  0x04,
  0x68,
  0xce,
  0x3c,
  0x80,
);

/**
 * テスト用の hvcC payload (box header を含まない)
 */
const HVCC_PAYLOAD = Uint8Array.of(
  0x01,
  0x01,
  0x60,
  0x00,
  0x00,
  0x00,
  0x90,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0x5a,
  0xf0,
  0x00,
  0xfc,
  0xfd,
  0xf8,
  0xf8,
  0x00,
  0x00,
  0x0f,
  0x00,
);

/**
 * テスト用の AAC-LC の AudioSpecificConfig (AAC-LC、44100 Hz、2 チャンネル)
 *
 * audioObjectType 2 (5 bit) / samplingFrequencyIndex 4 (4 bit) /
 * channelConfiguration 2 (4 bit) / GASpecificConfig 0 (3 bit) を big-endian の
 * ビット列に並べると 0x12 0x10 になる。
 */
const AAC_LC_ASC = Uint8Array.of(0x12, 0x10);

/**
 * run が CmafError を投げ、メッセージが期待する要素を含むことを確認する
 *
 * 英語メッセージであること、期待値と実際値を含むこと、末尾にピリオドがないことを
 * あわせて確認する。
 */
function expectCmafError(
  run: () => unknown,
  expectedParts: readonly string[],
  message: string,
): CmafError {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  assert.instanceOf(thrown, CmafError, `${message}: CmafError が送出されること`);
  const error = thrown as CmafError;
  assert.equal(error.name, "CmafError", `${message}: name が CmafError であること`);
  for (const part of expectedParts) {
    assert.isTrue(
      error.message.includes(part),
      `${message}: メッセージ "${error.message}" に "${part}" が含まれること`,
    );
  }
  assert.isFalse(error.message.endsWith("."), `${message}: メッセージがピリオドで終わらないこと`);
  return error;
}

// ─── 生成 Header からの再生用情報 ──────────────────────────────────────────

test("parseCmafPlaybackHeader: reads codec settings from generated video and audio headers", () => {
  // buildCmafHeader が生成する VP8 / VP9 / AV1 / Opus / AAC-LC の Header を解析し、
  // sample entry の 4CC と description が codec ごとの契約どおりになることを確認する。
  // VP8 / VP9 / AV1 / Opus は WebCodecs の decoder config に渡す description を
  // 持たない。AAC-LC は sampleRate 44100 / channelCount 2 から組み立てた 2 バイトの
  // ASC を esds から取り出して description にする。明示した ASC もそのまま返す。
  const cases: {
    description: string;
    bytes: Uint8Array;
    expectedType: string;
    expectedDescription: Uint8Array | undefined;
  }[] = [
    {
      description: "VP8",
      bytes: buildCmafHeader({
        trackId: 7,
        timescale: 90_000,
        track: { kind: "video", codec: "vp8", width: 1280, height: 720 },
      }).bytes,
      expectedType: "vp08",
      expectedDescription: undefined,
    },
    {
      description: "VP9",
      bytes: buildCmafHeader({
        trackId: 7,
        timescale: 90_000,
        track: { kind: "video", codec: "vp09.02.10.10", width: 1920, height: 1080 },
      }).bytes,
      expectedType: "vp09",
      expectedDescription: undefined,
    },
    {
      description: "AV1",
      bytes: buildCmafHeader({
        trackId: 7,
        timescale: 90_000,
        track: { kind: "video", codec: "av01.0.04M.08", width: 1280, height: 720 },
      }).bytes,
      expectedType: "av01",
      expectedDescription: undefined,
    },
    {
      description: "Opus",
      bytes: buildCmafHeader({
        trackId: 8,
        timescale: 48_000,
        track: { kind: "audio", codec: "opus", sampleRate: 48_000, channelCount: 2 },
      }).bytes,
      expectedType: "Opus",
      expectedDescription: undefined,
    },
    {
      description: "AAC-LC",
      bytes: buildCmafHeader({
        trackId: 8,
        timescale: 44_100,
        track: { kind: "audio", codec: "mp4a.40.2", sampleRate: 44_100, channelCount: 2 },
      }).bytes,
      expectedType: "mp4a",
      expectedDescription: AAC_LC_ASC,
    },
    {
      description: "AAC-LC (explicit ASC)",
      bytes: buildCmafHeader({
        trackId: 9,
        timescale: 48_000,
        track: {
          kind: "audio",
          codec: "mp4a.40.2",
          sampleRate: 48_000,
          channelCount: 1,
          description: Uint8Array.of(0x11, 0x88),
        },
      }).bytes,
      expectedType: "mp4a",
      expectedDescription: Uint8Array.of(0x11, 0x88),
    },
  ];
  for (const testCase of cases) {
    const header = parseCmafPlaybackHeader(testCase.bytes);
    assert.equal(
      header.codec.sampleEntryType,
      testCase.expectedType,
      `${testCase.description} Header の sampleEntryType が ${testCase.expectedType} であること`,
    );
    if (testCase.expectedDescription === undefined) {
      assert.isFalse(
        "description" in header.codec,
        `${testCase.description} Header の codec に description プロパティが無いこと`,
      );
    } else {
      assert.deepEqual(
        header.codec.description,
        testCase.expectedDescription,
        `${testCase.description} Header の description が期待するバイト列と等しいこと`,
      );
    }
    assert.isFalse(
      "protection" in header,
      `${testCase.description} Header に protection プロパティが無いこと`,
    );
    assert.deepEqual(
      header.trackInfo,
      parseCmafHeader(testCase.bytes),
      `${testCase.description} Header の trackInfo が parseCmafHeader と同じであること`,
    );
  }
});

// ─── codec 設定 box ────────────────────────────────────────────────────────

test("parseCmafPlaybackHeader: extracts avcC and hvcC payloads for H.264 and H.265", () => {
  // ISO/IEC 14496-15 の avcC / hvcC は sample entry の直下の子 box にある。
  // avc1 / avc3 は avcC、hvc1 / hev1 は hvcC の payload を box header なしで
  // description にし、sampleEntryType はそれぞれの sample entry の 4CC になる。
  const cases: {
    sampleEntryType: string;
    configBoxType: string;
    payload: Uint8Array;
  }[] = [
    { sampleEntryType: "avc1", configBoxType: "avcC", payload: AVC_C_PAYLOAD },
    { sampleEntryType: "avc3", configBoxType: "avcC", payload: AVC_C_PAYLOAD },
    { sampleEntryType: "hvc1", configBoxType: "hvcC", payload: HVCC_PAYLOAD },
    { sampleEntryType: "hev1", configBoxType: "hvcC", payload: HVCC_PAYLOAD },
  ];
  for (const testCase of cases) {
    const sampleEntry = buildVisualSampleEntry(
      testCase.sampleEntryType,
      makeBox(testCase.configBoxType, testCase.payload),
    );
    const header = parseCmafPlaybackHeader(buildHeaderWithSampleEntries(true, sampleEntry));
    assert.deepEqual(
      header.codec,
      { sampleEntryType: testCase.sampleEntryType, description: testCase.payload },
      `${testCase.sampleEntryType} sample entry の ${testCase.configBoxType} payload が description になること`,
    );
    assert.isFalse("protection" in header, `${testCase.sampleEntryType} に protection が無いこと`);
  }
});

test("parseCmafPlaybackHeader: extracts AudioSpecificConfig from esds with 1-4 byte descriptor lengths", () => {
  // ISO/IEC 14496-1 の descriptor length は 1〜4 バイトの可変長である。ES_Descriptor /
  // DecoderConfigDescriptor / DecoderSpecificInfo の length を 1〜4 バイトで
  // 符号化した esds を解析し、どの長さでも AudioSpecificConfig を取り出せることを
  // 確認する。4 バイトは length の最大バイト数なので、先頭に 0 の 7 bit 群を置いた
  // 符号化で上限の境界を検証する。
  const audioSpecificConfig = Uint8Array.of(0x11, 0x88);
  for (const lengthBytes of [1, 2, 3, 4]) {
    const esds = buildEsdsBox({
      audioSpecificConfig,
      esLengthBytes: lengthBytes,
      decoderConfigLengthBytes: lengthBytes,
      decoderSpecificInfoLengthBytes: lengthBytes,
    });
    const header = parseCmafPlaybackHeader(
      buildHeaderWithSampleEntries(false, buildAudioSampleEntry("mp4a", esds)),
    );
    assert.deepEqual(
      header.codec,
      { sampleEntryType: "mp4a", description: audioSpecificConfig },
      `descriptor length が ${lengthBytes} バイト符号化のとき AudioSpecificConfig を取り出せること`,
    );
  }

  // 130 バイトの ASC では DecoderSpecificInfo の length が 2 バイト以上になり、
  // 7 bit の連結として長さを計算できることを確認する。
  const longAsc = Uint8Array.from({ length: 130 }, (_, index) => index & 0xff);
  const longEsds = buildEsdsBox({ audioSpecificConfig: longAsc });
  const longHeader = parseCmafPlaybackHeader(
    buildHeaderWithSampleEntries(false, buildAudioSampleEntry("mp4a", longEsds)),
  );
  assert.deepEqual(
    longHeader.codec,
    { sampleEntryType: "mp4a", description: longAsc },
    "130 バイトの AudioSpecificConfig を length の計算を誤らずに取り出せること",
  );
});

test("parseCmafPlaybackHeader: skips optional ES_Descriptor fields and unknown descriptors", () => {
  // ES_Descriptor の flags 0xE0 は dependsOn_ES_ID (2 バイト)、URLlength (1 バイト) と
  // URLstring、OCR_ES_Id (2 バイト) が続くことを示す。これらを読み飛ばし、
  // DecoderConfigDescriptor の前に未知の descriptor (tag 0x06 の SLConfigDescriptor)、
  // DecoderSpecificInfo の前に未知の descriptor (tag 0x07) があっても、
  // AudioSpecificConfig を取り出せることを確認する。
  const audioSpecificConfig = Uint8Array.of(0x11, 0x88);
  const optionalEsFields = concatBytes(
    uint16(9),
    Uint8Array.of(3),
    Uint8Array.of(0x61, 0x62, 0x63),
    uint16(7),
  );
  const decoderConfigFixed = concatBytes(
    Uint8Array.of(0x40, 0x15),
    new Uint8Array(3),
    uint32(0),
    uint32(0),
  );
  const decoderConfigBody = concatBytes(
    decoderConfigFixed,
    makeDescriptor(0x07, Uint8Array.of(0xde, 0xad)),
    makeDescriptor(0x05, audioSpecificConfig),
  );
  const esBody = concatBytes(
    uint16(1),
    Uint8Array.of(0xe0),
    optionalEsFields,
    makeDescriptor(0x06, Uint8Array.of(0x02)),
    makeDescriptor(0x04, decoderConfigBody),
  );
  const esds = makeFullBox("esds", 0, 0, makeDescriptor(0x03, esBody));
  const header = parseCmafPlaybackHeader(
    buildHeaderWithSampleEntries(false, buildAudioSampleEntry("mp4a", esds)),
  );
  assert.deepEqual(
    header.codec,
    { sampleEntryType: "mp4a", description: audioSpecificConfig },
    "flags と未知 descriptor を読み飛ばして AudioSpecificConfig を取り出せること",
  );
});

test("parseCmafPlaybackHeader: rejects mp4a without esds and malformed esds descriptors", () => {
  // mp4a は esds を必須とし、esds の中の ES_Descriptor /
  // DecoderConfigDescriptor / DecoderSpecificInfo の構造が壊れている場合は
  // CmafError にする。
  const decoderConfigFixed = concatBytes(
    Uint8Array.of(0x40, 0x15),
    new Uint8Array(3),
    uint32(0),
    uint32(0),
  );
  const cases: {
    description: string;
    sampleEntry: Uint8Array;
    expectedParts: readonly string[];
  }[] = [
    {
      description: "mp4a に esds が無い",
      sampleEntry: buildAudioSampleEntry("mp4a"),
      expectedParts: ["'mp4a' sample entry", "'esds' box", "expected exactly 1", "got 0"],
    },
    {
      description: "esds の先頭が ES_Descriptor でない",
      sampleEntry: buildAudioSampleEntry(
        "mp4a",
        makeFullBox("esds", 0, 0, makeDescriptor(0x04, decoderConfigFixed)),
      ),
      expectedParts: ["'esds' box", "expected ES_Descriptor tag 0x03", "got tag 0x04"],
    },
    {
      description: "ES_Descriptor に DecoderConfigDescriptor が無い",
      sampleEntry: buildAudioSampleEntry(
        "mp4a",
        makeFullBox(
          "esds",
          0,
          0,
          makeDescriptor(
            0x03,
            concatBytes(uint16(1), Uint8Array.of(0), makeDescriptor(0x06, Uint8Array.of(2))),
          ),
        ),
      ),
      expectedParts: ["'esds' box", "expected exactly 1 DecoderConfigDescriptor", "got 0"],
    },
    {
      description: "DecoderConfigDescriptor に DecoderSpecificInfo が無い",
      sampleEntry: buildAudioSampleEntry(
        "mp4a",
        makeFullBox(
          "esds",
          0,
          0,
          makeDescriptor(
            0x03,
            concatBytes(uint16(1), Uint8Array.of(0), makeDescriptor(0x04, decoderConfigFixed)),
          ),
        ),
      ),
      expectedParts: ["DecoderConfigDescriptor", "expected exactly 1 DecoderSpecificInfo", "got 0"],
    },
    {
      description: "AudioSpecificConfig が空",
      sampleEntry: buildAudioSampleEntry(
        "mp4a",
        buildEsdsBox({ audioSpecificConfig: new Uint8Array(0) }),
      ),
      expectedParts: ["'esds' box", "empty AudioSpecificConfig"],
    },
    {
      description: "descriptor length が 5 バイト以上",
      sampleEntry: buildAudioSampleEntry(
        "mp4a",
        makeFullBox("esds", 0, 0, concatBytes(Uint8Array.of(0x03, 0x80, 0x80, 0x80, 0x80, 0x00))),
      ),
      expectedParts: ["ES_Descriptor", "descriptor length uses more than 4 bytes"],
    },
    {
      description: "descriptor length の途中で切れている",
      sampleEntry: buildAudioSampleEntry(
        "mp4a",
        makeFullBox("esds", 0, 0, Uint8Array.of(0x03, 0x81)),
      ),
      expectedParts: [
        "truncated ES_Descriptor descriptor length",
        "expected a terminating byte within 4 bytes",
        "got 1 length bytes",
      ],
    },
    {
      description: "descriptor body が途中で切れている",
      sampleEntry: buildAudioSampleEntry(
        "mp4a",
        makeFullBox("esds", 0, 0, Uint8Array.of(0x03, 0x05, 0x00)),
      ),
      expectedParts: ["truncated ES_Descriptor", "expected 5 payload bytes", "got 1"],
    },
    {
      description: "ES_Descriptor の固定部が途中で切れている",
      sampleEntry: buildAudioSampleEntry(
        "mp4a",
        makeFullBox("esds", 0, 0, makeDescriptor(0x03, new Uint8Array(2))),
      ),
      expectedParts: ["truncated ES_Descriptor", "expected at least 3 payload bytes", "got 2"],
    },
    {
      description: "ES_Descriptor の省略可能フィールドが途中で切れている",
      sampleEntry: buildAudioSampleEntry(
        "mp4a",
        makeFullBox(
          "esds",
          0,
          0,
          makeDescriptor(0x03, concatBytes(uint16(1), Uint8Array.of(0x80))),
        ),
      ),
      expectedParts: [
        "truncated ES_Descriptor",
        "expected at least 5 payload bytes",
        "ES flags 0x80",
        "got 3",
      ],
    },
    {
      description: "DecoderConfigDescriptor の固定部が途中で切れている",
      sampleEntry: buildAudioSampleEntry(
        "mp4a",
        makeFullBox(
          "esds",
          0,
          0,
          makeDescriptor(
            0x03,
            concatBytes(uint16(1), Uint8Array.of(0), makeDescriptor(0x04, new Uint8Array(12))),
          ),
        ),
      ),
      expectedParts: [
        "truncated DecoderConfigDescriptor",
        "expected at least 13 payload bytes",
        "got 12",
      ],
    },
    {
      description: "DecoderSpecificInfo が 2 個ある",
      sampleEntry: buildAudioSampleEntry(
        "mp4a",
        makeFullBox(
          "esds",
          0,
          0,
          makeDescriptor(
            0x03,
            concatBytes(
              uint16(1),
              Uint8Array.of(0),
              makeDescriptor(
                0x04,
                concatBytes(
                  decoderConfigFixed,
                  makeDescriptor(0x05, AAC_LC_ASC),
                  makeDescriptor(0x05, AAC_LC_ASC),
                ),
              ),
            ),
          ),
        ),
      ),
      expectedParts: ["DecoderConfigDescriptor", "expected exactly 1 DecoderSpecificInfo", "got 2"],
    },
  ];
  for (const testCase of cases) {
    expectCmafError(
      () => parseCmafPlaybackHeader(buildHeaderWithSampleEntries(false, testCase.sampleEntry)),
      testCase.expectedParts,
      testCase.description,
    );
  }
});

// ─── 保護された sample entry ───────────────────────────────────────────────

test("parseCmafPlaybackHeader: reads cenc protection and inner codec from protected sample entries", () => {
  // draft-einarsson-moq-locmaf-02 §13.1: 保護スキームは tenc.default_isProtected=1 と
  // schm.scheme_type で示し、CMAF Header に置く。encv の frma が avc1、schm が cenc、
  // tenc version 0 が default_isProtected=1 / default_Per_Sample_IV_Size=8 /
  // default_KID を持つ Header では、sampleEntryType が frma の avc1 になり、
  // description は sample entry 直下の avcC payload になる。cenc は constant IV を
  // 持たないため defaultConstantIV プロパティは付かない。
  const tenc = buildTencBox({
    version: 0,
    defaultIsProtected: 1,
    defaultPerSampleIvSize: 8,
    kid: TEST_KID,
  });
  const sampleEntry = buildVisualSampleEntry(
    "encv",
    makeBox("avcC", AVC_C_PAYLOAD),
    buildSinfBox("avc1", "cenc", tenc),
  );
  const bytes = buildHeaderWithSampleEntries(true, sampleEntry);
  const header = parseCmafPlaybackHeader(bytes);
  assert.deepEqual(
    header.codec,
    { sampleEntryType: "avc1", description: AVC_C_PAYLOAD },
    "保護された avc1 の codec 設定が encv 直下の avcC から得られること",
  );
  assert.deepEqual(
    header.protection,
    {
      schemeType: "cenc",
      defaultIsProtected: true,
      defaultPerSampleIvSize: 8,
      defaultKID: TEST_KID,
      defaultCryptByteBlock: 0,
      defaultSkipByteBlock: 0,
    },
    "cenc の保護情報が schm と tenc の値から得られること",
  );
  assert.isFalse(
    header.protection !== undefined && Object.hasOwn(header.protection, "defaultConstantIV"),
    "cenc では defaultConstantIV プロパティが付かないこと",
  );
  assert.deepEqual(
    header.trackInfo,
    parseCmafHeader(bytes),
    "保護された Header の trackInfo が parseCmafHeader と同じであること",
  );
});

test("parseCmafPlaybackHeader: reads codec config for every protected inner codec", () => {
  // 保護された encv / enca でも codec 設定 box は sample entry の直下にある
  // (ISO/IEC 14496-12 §8.12.1)。frma が指す内側の codec ごとに、avcC / hvcC /
  // esds を読むものと description を持たないものが正しく分かれることを確認する。
  const tenc = buildTencBox({
    version: 0,
    defaultIsProtected: 1,
    defaultPerSampleIvSize: 8,
    kid: TEST_KID,
  });
  const cases: {
    description: string;
    isVideo: boolean;
    sampleEntry: Uint8Array;
    expectedCodec: { sampleEntryType: string; description?: Uint8Array };
  }[] = [
    {
      description: "encv avc1",
      isVideo: true,
      sampleEntry: buildVisualSampleEntry(
        "encv",
        makeBox("avcC", AVC_C_PAYLOAD),
        buildSinfBox("avc1", "cenc", tenc),
      ),
      expectedCodec: { sampleEntryType: "avc1", description: AVC_C_PAYLOAD },
    },
    {
      description: "encv avc3",
      isVideo: true,
      sampleEntry: buildVisualSampleEntry(
        "encv",
        makeBox("avcC", AVC_C_PAYLOAD),
        buildSinfBox("avc3", "cenc", tenc),
      ),
      expectedCodec: { sampleEntryType: "avc3", description: AVC_C_PAYLOAD },
    },
    {
      description: "encv hvc1",
      isVideo: true,
      sampleEntry: buildVisualSampleEntry(
        "encv",
        makeBox("hvcC", HVCC_PAYLOAD),
        buildSinfBox("hvc1", "cenc", tenc),
      ),
      expectedCodec: { sampleEntryType: "hvc1", description: HVCC_PAYLOAD },
    },
    {
      description: "encv hev1",
      isVideo: true,
      sampleEntry: buildVisualSampleEntry(
        "encv",
        makeBox("hvcC", HVCC_PAYLOAD),
        buildSinfBox("hev1", "cenc", tenc),
      ),
      expectedCodec: { sampleEntryType: "hev1", description: HVCC_PAYLOAD },
    },
    {
      description: "encv vp08",
      isVideo: true,
      sampleEntry: buildVisualSampleEntry("encv", buildSinfBox("vp08", "cenc", tenc)),
      expectedCodec: { sampleEntryType: "vp08" },
    },
    {
      description: "encv vp09",
      isVideo: true,
      sampleEntry: buildVisualSampleEntry("encv", buildSinfBox("vp09", "cenc", tenc)),
      expectedCodec: { sampleEntryType: "vp09" },
    },
    {
      description: "encv av01",
      isVideo: true,
      sampleEntry: buildVisualSampleEntry("encv", buildSinfBox("av01", "cenc", tenc)),
      expectedCodec: { sampleEntryType: "av01" },
    },
    {
      description: "enca mp4a",
      isVideo: false,
      sampleEntry: buildAudioSampleEntry(
        "enca",
        buildEsdsBox(),
        buildSinfBox("mp4a", "cenc", tenc),
      ),
      expectedCodec: { sampleEntryType: "mp4a", description: AAC_LC_ASC },
    },
    {
      description: "enca Opus",
      isVideo: false,
      sampleEntry: buildAudioSampleEntry("enca", buildSinfBox("Opus", "cenc", tenc)),
      expectedCodec: { sampleEntryType: "Opus" },
    },
  ];
  for (const testCase of cases) {
    const header = parseCmafPlaybackHeader(
      buildHeaderWithSampleEntries(testCase.isVideo, testCase.sampleEntry),
    );
    assert.deepEqual(
      header.codec,
      testCase.expectedCodec,
      `${testCase.description} の codec 設定が内側の codec に一致すること`,
    );
    assert.equal(
      header.protection?.schemeType,
      "cenc",
      `${testCase.description} の protection.schemeType が cenc であること`,
    );
  }
});

test("parseCmafPlaybackHeader: reads cbcs constant IV and pattern from tenc version 1", () => {
  // phase 固有の挙動: cbcs は per-sample IV を持たず (default_Per_Sample_IV_Size=0)、
  // constant IV とパターンを CMAF Header に置く。tenc version 1 の pattern byte 0x19 は
  // 上位 4 bit が default_crypt_byte_block 1、下位 4 bit が default_skip_byte_block 9
  // を表す (ISO/IEC 23001-7、draft-einarsson-moq-locmaf-02 §13.1)。
  const tenc = buildTencBox({
    version: 1,
    defaultIsProtected: 1,
    defaultPerSampleIvSize: 0,
    kid: TEST_KID,
    constantIv: TEST_CONSTANT_IV,
    cryptByteBlock: 1,
    skipByteBlock: 9,
  });
  const sampleEntry = buildVisualSampleEntry("encv", buildSinfBox("vp08", "cbcs", tenc));
  const header = parseCmafPlaybackHeader(buildHeaderWithSampleEntries(true, sampleEntry));
  assert.deepEqual(
    header.codec,
    { sampleEntryType: "vp08" },
    "cbcs の VP8 が description を持たないこと",
  );
  assert.deepEqual(
    header.protection,
    {
      schemeType: "cbcs",
      defaultIsProtected: true,
      defaultPerSampleIvSize: 0,
      defaultKID: TEST_KID,
      defaultConstantIV: TEST_CONSTANT_IV,
      defaultCryptByteBlock: 1,
      defaultSkipByteBlock: 9,
    },
    "cbcs の constant IV とパターンが protection に入ること",
  );
});

test("parseCmafPlaybackHeader: returns protection with defaultIsProtected false and skips IV checks", () => {
  // tenc の default_isProtected が 0 のときは保護されていない track を表す。
  // このときも protection を defaultIsProtected: false で返し、呼び出し側が
  // 「保護コンテナだが tenc 上は未保護」を検出できるようにする。cenc / cbcs の
  // どちらでも per-sample IV や constant IV は不要であり、IV の組み合わせは検証しない。
  // ただし schm / tenc の構造、scheme_type、default_KID の 16 バイトは検証する。
  const cases = [
    { schemeType: "cenc", defaultPerSampleIvSize: 0 },
    { schemeType: "cbcs", defaultPerSampleIvSize: 0 },
  ];
  for (const testCase of cases) {
    const tenc = buildTencBox({
      version: 1,
      defaultIsProtected: 0,
      defaultPerSampleIvSize: testCase.defaultPerSampleIvSize,
      kid: TEST_KID,
    });
    const sampleEntry = buildVisualSampleEntry(
      "encv",
      buildSinfBox("vp08", testCase.schemeType, tenc),
    );
    const header = parseCmafPlaybackHeader(buildHeaderWithSampleEntries(true, sampleEntry));
    assert.deepEqual(
      header.protection,
      {
        schemeType: testCase.schemeType,
        defaultIsProtected: false,
        defaultPerSampleIvSize: testCase.defaultPerSampleIvSize,
        defaultKID: TEST_KID,
        defaultCryptByteBlock: 0,
        defaultSkipByteBlock: 0,
      },
      `${testCase.schemeType} で default_isProtected=0 のとき protection を false で返すこと`,
    );
    assert.isFalse(
      header.protection !== undefined && Object.hasOwn(header.protection, "defaultConstantIV"),
      `${testCase.schemeType} で default_isProtected=0 のとき defaultConstantIV が付かないこと`,
    );
  }
});

test("parseCmafPlaybackHeader: ignores sinf and tenc on an unprotected sample entry", () => {
  // 保護されていない avc1 sample entry に sinf > schi > tenc が付いている場合、
  // parseCmafHeader は trackInfo.tenc にその値を入れる。parseCmafPlaybackHeader は
  // protection を undefined のままにし、再生側が protection の有無で復号の要否を
  // 判断できる契約を固定する。trackInfo.tenc は parseCmafHeader と同じ値になる。
  const tenc = buildTencBox({
    version: 1,
    defaultIsProtected: 1,
    defaultPerSampleIvSize: 8,
    kid: TEST_KID,
  });
  const sampleEntry = buildVisualSampleEntry(
    "avc1",
    makeBox("avcC", AVC_C_PAYLOAD),
    buildSinfBox("avc1", "cenc", tenc),
  );
  const bytes = buildHeaderWithSampleEntries(true, sampleEntry);
  const expectedTrackInfo = parseCmafHeader(bytes);
  assert.deepEqual(
    expectedTrackInfo.tenc,
    { defaultIsProtected: true, defaultPerSampleIvSize: 8 },
    "平文 avc1 に付いた tenc が parseCmafHeader の trackInfo.tenc に入ること",
  );
  const header = parseCmafPlaybackHeader(bytes);
  assert.isFalse(
    "protection" in header,
    "平文 sample entry に sinf / tenc があっても protection を省略すること",
  );
  assert.deepEqual(
    header.trackInfo,
    expectedTrackInfo,
    "trackInfo.tenc が parseCmafHeader と同じ値であること",
  );
  assert.deepEqual(
    header.codec,
    { sampleEntryType: "avc1", description: AVC_C_PAYLOAD },
    "平文 avc1 の codec 設定が avcC から得られること",
  );
});

test("parseCmafPlaybackHeader: rejects invalid protected sample entries", () => {
  // 保護された sample entry の sinf / frma / schm / schi / tenc の欠落、frma の
  // 未対応 codec、cenc / cbcs 以外の scheme_type、IV の組み合わせの不正をすべて
  // CmafError にする。tenc が default_isProtected=1 のときだけ IV の組み合わせを
  // 検証し、cenc は 8 / 16 バイトの per-sample IV、cbcs は 0 バイトの per-sample IV と
  // 空でない constant IV を要求する。
  const validTenc = buildTencBox({
    version: 0,
    defaultIsProtected: 1,
    defaultPerSampleIvSize: 8,
    kid: TEST_KID,
  });
  const avcCBox = makeBox("avcC", AVC_C_PAYLOAD);
  const cases: {
    description: string;
    sampleEntry: Uint8Array;
    expectedParts: readonly string[];
  }[] = [
    {
      description: "encv に sinf が無い",
      sampleEntry: buildVisualSampleEntry("encv", avcCBox),
      expectedParts: ["'encv' sample entry", "'sinf' box", "expected exactly 1", "got 0"],
    },
    {
      description: "sinf に frma が無い",
      sampleEntry: buildVisualSampleEntry(
        "encv",
        avcCBox,
        makeBox("sinf", buildSchmBox("cenc"), makeBox("schi", validTenc)),
      ),
      expectedParts: ["'sinf' box", "'frma' box", "expected exactly 1", "got 0"],
    },
    {
      description: "sinf に schm が無い",
      sampleEntry: buildVisualSampleEntry(
        "encv",
        avcCBox,
        makeBox("sinf", buildFrmaBox("avc1"), makeBox("schi", validTenc)),
      ),
      expectedParts: ["'sinf' box", "'schm' box", "expected exactly 1", "got 0"],
    },
    {
      description: "sinf に schi が無い",
      sampleEntry: buildVisualSampleEntry(
        "encv",
        avcCBox,
        makeBox("sinf", buildFrmaBox("avc1"), buildSchmBox("cenc")),
      ),
      expectedParts: ["'sinf' box", "'schi' box", "expected exactly 1", "got 0"],
    },
    {
      description: "schi に tenc が無い",
      sampleEntry: buildVisualSampleEntry(
        "encv",
        avcCBox,
        makeBox("sinf", buildFrmaBox("avc1"), buildSchmBox("cenc"), makeBox("schi")),
      ),
      expectedParts: ["'schi' box", "'tenc' box", "expected exactly 1", "got 0"],
    },
    {
      description: "frma が未知の codec",
      sampleEntry: buildVisualSampleEntry("encv", avcCBox, buildSinfBox("xxxx", "cenc", validTenc)),
      expectedParts: [
        "unsupported 'frma' data_format \"xxxx\"",
        "'encv' sample entry",
        "expected one of",
      ],
    },
    {
      description: "encv の frma が音声 codec",
      sampleEntry: buildVisualSampleEntry("encv", avcCBox, buildSinfBox("mp4a", "cenc", validTenc)),
      expectedParts: [
        "unsupported 'frma' data_format \"mp4a\"",
        "'encv' sample entry",
        "expected one of",
      ],
    },
    {
      description: "schm の scheme_type が cenc / cbcs 以外",
      sampleEntry: buildVisualSampleEntry("encv", avcCBox, buildSinfBox("avc1", "cbc1", validTenc)),
      expectedParts: ["unsupported 'schm' scheme_type \"cbc1\"", 'expected "cenc" or "cbcs"'],
    },
    {
      description: "default_isProtected=0 でも scheme_type が cenc / cbcs 以外",
      sampleEntry: buildVisualSampleEntry(
        "encv",
        avcCBox,
        buildSinfBox(
          "avc1",
          "cbc1",
          buildTencBox({
            version: 1,
            defaultIsProtected: 0,
            defaultPerSampleIvSize: 0,
            kid: TEST_KID,
          }),
        ),
      ),
      expectedParts: ["unsupported 'schm' scheme_type \"cbc1\"", 'expected "cenc" or "cbcs"'],
    },
    {
      description: "default_isProtected=0 でも default_KID が 16 バイト未満",
      sampleEntry: buildVisualSampleEntry(
        "encv",
        avcCBox,
        buildSinfBox(
          "avc1",
          "cenc",
          buildTencBox({
            version: 1,
            defaultIsProtected: 0,
            defaultPerSampleIvSize: 0,
            kid: new Uint8Array(8),
          }),
        ),
      ),
      expectedParts: ["truncated 'tenc' box", "expected at least 24 payload bytes", "got 16"],
    },
    {
      description: "cenc の per-sample IV が 4 バイト",
      sampleEntry: buildVisualSampleEntry(
        "encv",
        avcCBox,
        buildSinfBox(
          "avc1",
          "cenc",
          buildTencBox({
            defaultIsProtected: 1,
            defaultPerSampleIvSize: 4,
            kid: TEST_KID,
          }),
        ),
      ),
      expectedParts: [
        "invalid 'tenc' default_Per_Sample_IV_Size 4",
        'scheme "cenc"',
        "expected 8 or 16",
      ],
    },
    {
      description: "cenc の per-sample IV が 0 バイト",
      sampleEntry: buildVisualSampleEntry(
        "encv",
        avcCBox,
        buildSinfBox(
          "avc1",
          "cenc",
          buildTencBox({
            version: 1,
            defaultIsProtected: 1,
            defaultPerSampleIvSize: 0,
            kid: TEST_KID,
            constantIv: TEST_CONSTANT_IV,
          }),
        ),
      ),
      expectedParts: [
        "invalid 'tenc' default_Per_Sample_IV_Size 0",
        'scheme "cenc"',
        "expected 8 or 16",
      ],
    },
    {
      description: "cbcs の per-sample IV が 8 バイト",
      sampleEntry: buildVisualSampleEntry(
        "encv",
        avcCBox,
        buildSinfBox(
          "avc1",
          "cbcs",
          buildTencBox({
            version: 1,
            defaultIsProtected: 1,
            defaultPerSampleIvSize: 8,
            kid: TEST_KID,
            cryptByteBlock: 1,
            skipByteBlock: 9,
          }),
        ),
      ),
      expectedParts: ["invalid 'tenc' default_Per_Sample_IV_Size 8", 'scheme "cbcs"', "expected 0"],
    },
    {
      description: "cbcs の constant IV が無い",
      sampleEntry: buildVisualSampleEntry(
        "encv",
        avcCBox,
        buildSinfBox(
          "avc1",
          "cbcs",
          buildTencBox({
            version: 1,
            defaultIsProtected: 1,
            defaultPerSampleIvSize: 0,
            kid: TEST_KID,
            cryptByteBlock: 1,
            skipByteBlock: 9,
          }),
        ),
      ),
      expectedParts: [
        "truncated 'tenc' box",
        "expected at least 25 payload bytes",
        "constant_IV_size",
        "got 24",
      ],
    },
    {
      description: "cbcs の constant IV が 0 バイト",
      sampleEntry: buildVisualSampleEntry(
        "encv",
        avcCBox,
        buildSinfBox(
          "avc1",
          "cbcs",
          buildTencBox({
            version: 1,
            defaultIsProtected: 1,
            defaultPerSampleIvSize: 0,
            kid: TEST_KID,
            constantIvSize: 0,
            cryptByteBlock: 1,
            skipByteBlock: 9,
          }),
        ),
      ),
      expectedParts: [
        "invalid 'tenc' box",
        'scheme "cbcs"',
        "expected a non-empty constant IV",
        "got 0 bytes",
      ],
    },
    {
      description: "保護された avc1 に avcC が無い",
      sampleEntry: buildVisualSampleEntry("encv", buildSinfBox("avc1", "cenc", validTenc)),
      expectedParts: ["'encv' sample entry", "'avcC' box", "expected exactly 1", "got 0"],
    },
  ];
  for (const testCase of cases) {
    expectCmafError(
      () => parseCmafPlaybackHeader(buildHeaderWithSampleEntries(true, testCase.sampleEntry)),
      testCase.expectedParts,
      testCase.description,
    );
  }
});

// ─── stsd と sample entry の構造 ───────────────────────────────────────────

test("parseCmafPlaybackHeader: requires exactly one sample entry in stsd", () => {
  // stsd の sample entry が 0 個または 2 個以上の場合は、再生に使う codec 設定を
  // 一意に決められないため CmafError にする。
  expectCmafError(
    () => parseCmafPlaybackHeader(buildHeaderWithSampleEntries(true)),
    ["invalid 'stsd' box", "expected exactly 1 sample entry", "got 0"],
    "sample entry が 0 個の stsd",
  );
  const sampleEntry = buildVisualSampleEntry("vp08");
  expectCmafError(
    () => parseCmafPlaybackHeader(buildHeaderWithSampleEntries(true, sampleEntry, sampleEntry)),
    ["invalid 'stsd' box", "expected exactly 1 sample entry", "got 2"],
    "sample entry が 2 個の stsd",
  );
});

test("parseCmafPlaybackHeader: requires codec configuration boxes and rejects unsupported sample entries", () => {
  // avc1 / avc3 は avcC、hvc1 / hev1 は hvcC が無ければ CmafError にする。
  // 対応していない sample entry type も CmafError にする。
  const cases: {
    description: string;
    sampleEntry: Uint8Array;
    expectedParts: readonly string[];
  }[] = [
    {
      description: "avc1 に avcC が無い",
      sampleEntry: buildVisualSampleEntry("avc1"),
      expectedParts: ["'avc1' sample entry", "'avcC' box", "expected exactly 1", "got 0"],
    },
    {
      description: "avc3 に avcC が無い",
      sampleEntry: buildVisualSampleEntry("avc3"),
      expectedParts: ["'avc3' sample entry", "'avcC' box", "expected exactly 1", "got 0"],
    },
    {
      description: "hvc1 に hvcC が無い",
      sampleEntry: buildVisualSampleEntry("hvc1"),
      expectedParts: ["'hvc1' sample entry", "'hvcC' box", "expected exactly 1", "got 0"],
    },
    {
      description: "hev1 に hvcC が無い",
      sampleEntry: buildVisualSampleEntry("hev1"),
      expectedParts: ["'hev1' sample entry", "'hvcC' box", "expected exactly 1", "got 0"],
    },
    {
      description: "未知の sample entry type",
      sampleEntry: buildVisualSampleEntry("xxxx"),
      expectedParts: ["unsupported sample entry 'xxxx'", 'expected "encv"', '"Opus"'],
    },
  ];
  for (const testCase of cases) {
    expectCmafError(
      () => parseCmafPlaybackHeader(buildHeaderWithSampleEntries(true, testCase.sampleEntry)),
      testCase.expectedParts,
      testCase.description,
    );
  }
});

test("parseCmafPlaybackHeader: does not modify input and returns copied codec and protection bytes", () => {
  // 入力の Uint8Array を変更せず、返す description / defaultKID / defaultConstantIV が
  // 入力のバッファと独立していることを確認する。解析後に入力をゼロで埋めても
  // 返却値が変わらなければ、それぞれのバイト列がコピーされている。
  const tenc = buildTencBox({
    version: 1,
    defaultIsProtected: 1,
    defaultPerSampleIvSize: 0,
    kid: TEST_KID,
    constantIv: TEST_CONSTANT_IV,
    cryptByteBlock: 1,
    skipByteBlock: 9,
  });
  const bytes = buildHeaderWithSampleEntries(
    true,
    buildVisualSampleEntry(
      "encv",
      makeBox("avcC", AVC_C_PAYLOAD),
      buildSinfBox("avc1", "cbcs", tenc),
    ),
  );
  const original = bytes.slice();
  const header = parseCmafPlaybackHeader(bytes);
  assert.deepEqual(bytes, original, "解析が入力 Header のバイト列を変更しないこと");
  bytes.fill(0);
  assert.deepEqual(
    header.codec,
    { sampleEntryType: "avc1", description: AVC_C_PAYLOAD },
    "description が入力の変更の影響を受けないこと",
  );
  assert.deepEqual(
    header.protection,
    {
      schemeType: "cbcs",
      defaultIsProtected: true,
      defaultPerSampleIvSize: 0,
      defaultKID: TEST_KID,
      defaultConstantIV: TEST_CONSTANT_IV,
      defaultCryptByteBlock: 1,
      defaultSkipByteBlock: 9,
    },
    "defaultKID と defaultConstantIV が入力の変更の影響を受けないこと",
  );
});
