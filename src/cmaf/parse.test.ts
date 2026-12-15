/**
 * CMAF Header 解析の単体テスト
 *
 * ISO/IEC 14496-12 (ISO BMFF)、ISO/IEC 23001-7 (CENC)、
 * draft-einarsson-moq-locmaf-02 §6 に従う ftyp + moov の bytes を解析し、
 * CmafTrackInfo を取り出せることを確認する。生成コードで作った Header と、
 * テスト専用の小さな box ビルダーで手で組み立てた最小限の Header の両方を使う。
 * 期待値は各仕様のフィールド配置と値から手で決め、バイト列の意味をコメントで示す。
 * CmafError の検証では例外の型・メッセージ (期待値と実際値を含むこと・末尾に
 * ピリオドがないこと) を確認する。
 */

import { test, assert } from "vite-plus/test";
import type { CmafTrackInfo } from "../locmaf/types";
import { CmafError, buildCmafHeader, parseCmafHeader } from "./index";

// ─── テスト用の box ビルダー ────────────────────────────────────────────────

/**
 * テスト用の big-endian writer
 *
 * テストで組み立てる box のフィールド配置を仕様と 1 対 1 に対応させるため、
 * 生成コードの ByteWriter は使わず、テスト側で最小限の書き込み関数を持つ。
 */
class TestWriter {
  private readonly parts: Uint8Array[] = [];
  private totalLength = 0;

  private append(bytes: Uint8Array): void {
    this.parts.push(bytes);
    this.totalLength += bytes.length;
  }

  writeUint8(value: number): void {
    this.append(Uint8Array.of(value));
  }

  writeUint32(value: number): void {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value, false);
    this.append(bytes);
  }

  writeUint64(value: bigint): void {
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setBigUint64(0, value, false);
    this.append(bytes);
  }

  writeZeros(count: number): void {
    this.append(new Uint8Array(count));
  }

  writeBytes(bytes: Uint8Array): void {
    this.append(bytes);
  }

  writeFourCC(text: string): void {
    this.append(fourCC(text));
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
 * 32 bit の符号なし整数を big-endian の 4 バイトにする
 */
function uint32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}

/**
 * 64 bit の符号なし整数を big-endian の 8 バイトにする
 */
function uint64(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, false);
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
 * 64-bit largesize (size==1) の box を組み立てる
 *
 * size フィールドに 1 を置き、その後に 64 bit の largesize を置く。
 * largesize は 16 バイトの box header と payload の合計である。
 */
function makeLargeBox(type: string, ...payloads: Uint8Array[]): Uint8Array {
  const payload = concatBytes(...payloads);
  return concatBytes(uint32(1), fourCC(type), uint64(BigInt(16 + payload.length)), payload);
}

/**
 * size==0 (親の末尾まで) の box を組み立てる
 */
function makeToEndBox(type: string, ...payloads: Uint8Array[]): Uint8Array {
  return concatBytes(uint32(0), fourCC(type), concatBytes(...payloads));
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
 * size と type だけの壊れた box header を組み立てる
 */
function rawBoxHeader(size: number, type: string): Uint8Array {
  return concatBytes(uint32(size), fourCC(type));
}

/**
 * ftyp (File Type Box) を組み立てる
 *
 * major brand と compatible brands は生成コードと同じ `cmfc` 系にする。
 * 解析は ftyp の有無だけを見て中身を使わない。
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
 * tkhd (Track Header Box) を組み立てる
 *
 * version 0 は creation_time / modification_time が 32 bit、version 1 は
 * 64 bit である。track_ID の読み出し位置が version で変わることを検証するため、
 * creation_time と modification_time には 0 でない値を入れ、version 1 では
 * 上位・下位の両方の 32 bit に値が入るようにする。
 */
function buildTkhdBox(version: number, trackId: number): Uint8Array {
  const writer = new TestWriter();
  if (version === 1) {
    writer.writeUint64(0x0000_0001_0000_0001n);
    writer.writeUint64(0x0000_0002_0000_0002n);
    writer.writeUint32(trackId);
    writer.writeUint32(0);
    writer.writeUint64(0n);
  } else {
    writer.writeUint32(1);
    writer.writeUint32(2);
    writer.writeUint32(trackId);
    writer.writeUint32(0);
    writer.writeUint32(0);
  }
  return makeFullBox("tkhd", version, 0x000007, writer.toUint8Array());
}

/**
 * mdhd (Media Header Box) を組み立てる
 *
 * version 0 は creation_time / modification_time が 32 bit、version 1 は
 * 64 bit である。timescale の読み出し位置が version で変わることを検証するため、
 * creation_time と modification_time には 0 でない値を入れる。
 */
function buildMdhdBox(version: number, timescale: number): Uint8Array {
  const writer = new TestWriter();
  if (version === 1) {
    writer.writeUint64(0x0000_0001_0000_0001n);
    writer.writeUint64(0x0000_0002_0000_0002n);
    writer.writeUint32(timescale);
    writer.writeUint64(0n);
  } else {
    writer.writeUint32(1);
    writer.writeUint32(2);
    writer.writeUint32(timescale);
    writer.writeUint32(0);
  }
  writer.writeUint32(0);
  return makeFullBox("mdhd", version, 0, writer.toUint8Array());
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
function buildTrexBox(trackId: number, defaults: CmafTrackInfo["trex"], version = 0): Uint8Array {
  const writer = new TestWriter();
  writer.writeUint32(trackId);
  writer.writeUint32(defaults.defaultSampleDescriptionIndex);
  writer.writeUint32(defaults.defaultSampleDuration);
  writer.writeUint32(defaults.defaultSampleSize);
  writer.writeUint32(defaults.defaultSampleFlags);
  return makeFullBox("trex", version, 0, writer.toUint8Array());
}

/**
 * 生成 Header の trex の既定値
 */
const DEFAULT_TREX: CmafTrackInfo["trex"] = {
  defaultSampleDescriptionIndex: 1,
  defaultSampleDuration: 0,
  defaultSampleSize: 0,
  defaultSampleFlags: 0,
};

/**
 * 生成 Header の既定値とは異なる trex の値
 *
 * 4 つのフィールドをそれぞれ異なる値にして、読み出し位置と取り違えを検出する。
 */
const CUSTOM_TREX: CmafTrackInfo["trex"] = {
  defaultSampleDescriptionIndex: 3,
  defaultSampleDuration: 3000,
  defaultSampleSize: 12345,
  defaultSampleFlags: 0x0200_0000,
};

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
  /** default_KID。省略時は 16 バイトのゼロ。短い長さを渡して切り詰めを再現できる */
  kid?: Uint8Array;
  /** constant_IV_size。constantIv と別に指定して長さの不一致を再現できる */
  constantIvSize?: number;
  /** constant_IV。指定した場合だけ後ろに置く */
  constantIv?: Uint8Array;
}

/**
 * tenc (Track Encryption Box) を組み立てる
 *
 * ISO/IEC 23001-7 の TrackEncryptionBox は FullBox で、version/flags の後に
 * reserved (1)、pattern byte (version 0 では reserved, 1)、
 * default_isProtected (1)、default_Per_Sample_IV_Size (1)、default_KID (16)
 * が続く。default_isProtected==1 かつ default_Per_Sample_IV_Size==0 のときは
 * constant_IV_size (1) と constant_IV が続く。
 */
function buildTencBox(options: TencBoxOptions): Uint8Array {
  const writer = new TestWriter();
  writer.writeUint8(0);
  writer.writeUint8(0);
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
  return makeFullBox("tenc", options.version ?? 0, 0, writer.toUint8Array());
}

/**
 * elst (Edit List Box) を組み立てる
 *
 * 解析は elst の存在だけを見て payload を解釈しないため、entry_count 0 の
 * 最小の box にする。
 */
function buildElstBox(): Uint8Array {
  return makeFullBox("elst", 0, 0, uint32(0));
}

/**
 * edts (Edit Box) を組み立てる
 */
function buildEdtsBox(...children: Uint8Array[]): Uint8Array {
  return makeBox("edts", ...children);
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
 *
 * 解析は固定部のフィールドを使わず、子 box を探すためだけに長さを使う。
 */
function buildAudioSampleEntry(type: string, ...children: Uint8Array[]): Uint8Array {
  return makeBox(type, new Uint8Array(28), ...children);
}

/**
 * sinf > schi > tenc の入れ子を組み立てる
 *
 * sinf には tenc 探索で無視されるべき frma / schm も一緒に置く。
 */
function buildSinfBox(...tencBoxes: Uint8Array[]): Uint8Array {
  return makeBox(
    "sinf",
    makeBox("frma", fourCC("encv")),
    makeBox("schm", uint32(0), fourCC("cenc")),
    makeBox("schi", ...tencBoxes),
  );
}

/**
 * stsd (Sample Description Box) を組み立てる
 */
function buildStsdBox(...sampleEntries: Uint8Array[]): Uint8Array {
  return makeFullBox("stsd", 0, 0, uint32(sampleEntries.length), ...sampleEntries);
}

/**
 * trak を組み立てるための入力
 */
interface TrakOptions {
  trackId: number;
  timescale: number;
  isVideo?: boolean | undefined;
  handlerType?: string | undefined;
  tkhdVersion?: number | undefined;
  mdhdVersion?: number | undefined;
  edts?: Uint8Array | undefined;
  minf?: Uint8Array | undefined;
  extraChildren?: readonly Uint8Array[] | undefined;
  extraMdiaChildren?: readonly Uint8Array[] | undefined;
}

/**
 * trak (Track Box) を組み立てる
 *
 * 通常は tkhd / mdia を持ち、指定に応じて edts や未知の box を追加する。
 * mdia は mdhd / hdlr を持ち、minf が指定された場合だけ追加する。
 */
function buildTrakBox(options: TrakOptions): Uint8Array {
  const mdiaChildren: Uint8Array[] = [
    buildMdhdBox(options.mdhdVersion ?? 0, options.timescale),
    buildHdlrBox(options.handlerType ?? (options.isVideo === false ? "soun" : "vide")),
  ];
  if (options.minf !== undefined) {
    mdiaChildren.push(options.minf);
  }
  if (options.extraMdiaChildren !== undefined) {
    mdiaChildren.push(...options.extraMdiaChildren);
  }
  const trakChildren: Uint8Array[] = [buildTkhdBox(options.tkhdVersion ?? 0, options.trackId)];
  if (options.edts !== undefined) {
    trakChildren.push(options.edts);
  }
  trakChildren.push(makeBox("mdia", ...mdiaChildren));
  if (options.extraChildren !== undefined) {
    trakChildren.push(...options.extraChildren);
  }
  return makeBox("trak", ...trakChildren);
}

/**
 * mvex (Movie Extends Box) を組み立てる
 */
function buildMvexBox(
  trackId: number,
  trexDefaults: CmafTrackInfo["trex"] = DEFAULT_TREX,
  trexVersion = 0,
): Uint8Array {
  return makeBox("mvex", buildTrexBox(trackId, trexDefaults, trexVersion));
}

/**
 * Header 全体を組み立てるための入力
 */
interface HeaderOptions {
  trackId?: number | undefined;
  timescale?: number | undefined;
  isVideo?: boolean | undefined;
  handlerType?: string | undefined;
  tkhdVersion?: number | undefined;
  mdhdVersion?: number | undefined;
  edts?: Uint8Array | undefined;
  minf?: Uint8Array | undefined;
  trexDefaults?: CmafTrackInfo["trex"] | undefined;
  ftyp?: boolean | undefined;
  extraTopLevelBoxes?: readonly Uint8Array[] | undefined;
  extraMoovBoxes?: readonly Uint8Array[] | undefined;
  extraTrakChildren?: readonly Uint8Array[] | undefined;
  extraMdiaChildren?: readonly Uint8Array[] | undefined;
}

/**
 * moov (Movie Box) を組み立てる
 *
 * 単一 trak と mvex を持ち、extraMoovBoxes で未知の box を追加できる。
 */
function buildMoovBox(options: HeaderOptions): Uint8Array {
  const trackId = options.trackId ?? 1;
  const timescale = options.timescale ?? 90_000;
  const trak = buildTrakBox({
    trackId,
    timescale,
    isVideo: options.isVideo,
    handlerType: options.handlerType,
    tkhdVersion: options.tkhdVersion,
    mdhdVersion: options.mdhdVersion,
    edts: options.edts,
    minf: options.minf,
    extraChildren: options.extraTrakChildren,
    extraMdiaChildren: options.extraMdiaChildren,
  });
  const mvex = buildMvexBox(trackId, options.trexDefaults ?? DEFAULT_TREX);
  const moovChildren: Uint8Array[] = [trak, mvex];
  if (options.extraMoovBoxes !== undefined) {
    moovChildren.push(...options.extraMoovBoxes);
  }
  return makeBox("moov", ...moovChildren);
}

/**
 * ftyp + moov の Header を組み立てる
 */
function buildHeader(options: HeaderOptions): Uint8Array {
  const topLevelParts: Uint8Array[] = [];
  if (options.ftyp !== false) {
    topLevelParts.push(buildFtypBox());
  }
  if (options.extraTopLevelBoxes !== undefined) {
    topLevelParts.push(...options.extraTopLevelBoxes);
  }
  topLevelParts.push(buildMoovBox(options));
  return concatBytes(...topLevelParts);
}

/**
 * 指定した trak を持つ最小の Header を組み立てる
 */
function buildHeaderWithTrak(trak: Uint8Array): Uint8Array {
  return concatBytes(buildFtypBox(), makeBox("moov", trak, buildMvexBox(1)));
}

/**
 * 指定した trex を持つ最小の Header を組み立てる
 */
function buildHeaderWithTrex(trex: Uint8Array): Uint8Array {
  return concatBytes(
    buildFtypBox(),
    makeBox("moov", buildTrakBox({ trackId: 1, timescale: 90_000 }), makeBox("mvex", trex)),
  );
}

/**
 * stsd に sample entry を載せた最小の Header を組み立てる
 */
function buildHeaderWithSampleEntries(...sampleEntries: Uint8Array[]): Uint8Array {
  const stsd = buildStsdBox(...sampleEntries);
  const minf = makeBox("minf", makeBox("stbl", stsd));
  return buildHeader({ minf });
}

/**
 * 妥当な mdia (mdhd と hdlr だけを持つ) を組み立てる
 */
function buildDefaultMdiaBox(): Uint8Array {
  return makeBox("mdia", buildMdhdBox(0, 90_000), buildHdlrBox("vide"));
}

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

// ─── 生成 Header の解析 ────────────────────────────────────────────────────

test("parseCmafHeader: reads track info from generated VP8 and VP9 video headers", () => {
  // buildCmafHeader が生成する VP8 / VP9 Header を解析し、tkhd.track_ID、
  // mdhd.timescale、hdlr (vide)、trex の既定値を読み取れることと、edts と
  // tenc が無いことを確認する
  const vp8 = buildCmafHeader({
    trackId: 7,
    timescale: 90_000,
    track: { kind: "video", codec: "vp8", width: 1280, height: 720 },
  });
  const vp9 = buildCmafHeader({
    trackId: 4,
    timescale: 60_000,
    track: { kind: "video", codec: "vp09.02.10.10", width: 1920, height: 1080 },
  });
  const cases = [
    {
      description: "VP8",
      bytes: vp8.bytes,
      expected: {
        trackId: 7,
        timescale: 90_000,
        isVideo: true,
        hasEditList: false,
        trex: DEFAULT_TREX,
      },
    },
    {
      description: "VP9",
      bytes: vp9.bytes,
      expected: {
        trackId: 4,
        timescale: 60_000,
        isVideo: true,
        hasEditList: false,
        trex: DEFAULT_TREX,
      },
    },
  ];
  for (const testCase of cases) {
    const trackInfo = parseCmafHeader(testCase.bytes);
    assert.deepEqual(
      trackInfo,
      testCase.expected,
      `${testCase.description} Header から期待する trackInfo が得られること`,
    );
    assert.isFalse("tenc" in trackInfo, `${testCase.description} Header に tenc が無いこと`);
  }
});

test("parseCmafHeader: reads track info from generated Opus and AAC-LC audio headers", () => {
  // buildCmafHeader が生成する Opus / AAC-LC Header を解析し、tkhd.track_ID、
  // mdhd.timescale、hdlr (soun)、trex の既定値を読み取れることと、edts と
  // tenc が無いことを確認する
  const opus = buildCmafHeader({
    trackId: 2,
    timescale: 48_000,
    track: { kind: "audio", codec: "opus", sampleRate: 48_000, channelCount: 2 },
  });
  const aac = buildCmafHeader({
    trackId: 3,
    timescale: 44_100,
    track: { kind: "audio", codec: "mp4a.40.2", sampleRate: 44_100, channelCount: 2 },
  });
  const cases = [
    {
      description: "Opus",
      bytes: opus.bytes,
      expected: {
        trackId: 2,
        timescale: 48_000,
        isVideo: false,
        hasEditList: false,
        trex: DEFAULT_TREX,
      },
    },
    {
      description: "AAC-LC",
      bytes: aac.bytes,
      expected: {
        trackId: 3,
        timescale: 44_100,
        isVideo: false,
        hasEditList: false,
        trex: DEFAULT_TREX,
      },
    },
  ];
  for (const testCase of cases) {
    const trackInfo = parseCmafHeader(testCase.bytes);
    assert.deepEqual(
      trackInfo,
      testCase.expected,
      `${testCase.description} Header から期待する trackInfo が得られること`,
    );
    assert.isFalse("tenc" in trackInfo, `${testCase.description} Header に tenc が無いこと`);
  }
});

// ─── 手で組み立てた Header の解析 ──────────────────────────────────────────

test("parseCmafHeader: reads version 1 tkhd and mdhd and custom trex defaults", () => {
  // version 1 の tkhd / mdhd は creation_time と modification_time が 64 bit になり、
  // track_ID と timescale の位置が version 0 から 16 バイト後ろへずれる。
  // 非ゼロの creation_time / modification_time を入れた Header で、位置を誤らない
  // ことを確認する。trex は 4 つの既定値がすべて異なる値で読み取れることを見る。
  const header = buildHeader({
    trackId: 0x0102_0304,
    timescale: 90_000,
    tkhdVersion: 1,
    mdhdVersion: 1,
    trexDefaults: CUSTOM_TREX,
  });
  const trackInfo = parseCmafHeader(header);
  assert.equal(trackInfo.trackId, 0x0102_0304, "version 1 tkhd の track_ID が読めること");
  assert.equal(trackInfo.timescale, 90_000, "version 1 mdhd の timescale が読めること");
  assert.isTrue(trackInfo.isVideo, "handler_type が vide なので isVideo が true であること");
  assert.isFalse(trackInfo.hasEditList, "edts が無いので hasEditList が false であること");
  assert.deepEqual(trackInfo.trex, CUSTOM_TREX, "trex の 4 つの既定値が読み取れること");
  assert.isFalse("tenc" in trackInfo, "tenc が無いのでプロパティが付かないこと");
});

test("parseCmafHeader: detects elst inside edts and ignores unknown edts children", () => {
  // edts が無い場合と edts に未知 box だけがある場合は false、edts の中に
  // elst がある場合は true になることを確認する
  const withoutEdts = parseCmafHeader(buildHeader({}));
  assert.isFalse(withoutEdts.hasEditList, "edts が無い Header の hasEditList が false であること");

  const edtsWithUnknown = buildEdtsBox(makeBox("free", new Uint8Array([0xde, 0xad])));
  const trackInfoWithUnknown = parseCmafHeader(buildHeader({ edts: edtsWithUnknown }));
  assert.isFalse(
    trackInfoWithUnknown.hasEditList,
    "edts に未知 box だけがある Header の hasEditList が false であること",
  );

  const edtsWithElst = buildEdtsBox(
    makeBox("free", new Uint8Array([0xde, 0xad])),
    buildElstBox(),
    makeBox("abcd", new Uint8Array(0)),
  );
  const trackInfoWithElst = parseCmafHeader(buildHeader({ edts: edtsWithElst }));
  assert.isTrue(
    trackInfoWithElst.hasEditList,
    "edts に elst がある Header の hasEditList が true であること",
  );
});

test("parseCmafHeader: treats only the vide handler_type as video", () => {
  // hdlr の handler_type は 4 文字の ASCII。vide のときだけ isVideo が true になり、
  // soun や未知の handler_type は false になることを確認する
  const cases = [
    { handlerType: "vide", expected: true },
    { handlerType: "soun", expected: false },
    { handlerType: "hint", expected: false },
    { handlerType: "meta", expected: false },
  ];
  for (const testCase of cases) {
    const trackInfo = parseCmafHeader(buildHeader({ handlerType: testCase.handlerType }));
    assert.equal(
      trackInfo.isVideo,
      testCase.expected,
      `handler_type が ${testCase.handlerType} のとき isVideo が ${String(testCase.expected)} であること`,
    );
  }
});

test("parseCmafHeader: accepts the maximum uint32 track_ID and timescale", () => {
  // tkhd.track_ID と mdhd.timescale は 1..4294967295 を受け付ける
  const header = buildHeader({
    trackId: 0xffff_ffff,
    timescale: 0xffff_ffff,
    trexDefaults: CUSTOM_TREX,
  });
  const trackInfo = parseCmafHeader(header);
  assert.equal(trackInfo.trackId, 0xffff_ffff, "track_ID の最大値 4294967295 を受理すること");
  assert.equal(trackInfo.timescale, 0xffff_ffff, "timescale の最大値 4294967295 を受理すること");
  assert.deepEqual(trackInfo.trex, CUSTOM_TREX, "trex の既定値が読み取れること");
});

test("parseCmafHeader: ignores unknown boxes and accepts a header without ftyp", () => {
  // ftyp が無くても解析でき、未知 box / free / skip / uuid は無視される。
  // 未知 box の payload が box として解釈できないバイト列でも、中身は走査しない
  const unknownPayload = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00]);
  const free = makeBox("free", new Uint8Array([1, 2, 3]));
  const skip = makeBox("skip", new Uint8Array(0));
  const uuid = makeBox("uuid", new Uint8Array(16), new Uint8Array([4, 5, 6]));
  const unknown = makeBox("abcd", unknownPayload);
  const header = buildHeader({
    ftyp: false,
    extraTopLevelBoxes: [free, skip, uuid],
    extraMoovBoxes: [unknown],
    extraTrakChildren: [unknown],
    extraMdiaChildren: [unknown],
  });
  // moov の後ろにも未知 box を置き、トップレベルの走査が未知 box で止まらないことを見る
  const trackInfo = parseCmafHeader(concatBytes(header, unknown));
  assert.equal(trackInfo.trackId, 1, "未知 box を挟んでも track_ID が読めること");
  assert.equal(trackInfo.timescale, 90_000, "未知 box を挟んでも timescale が読めること");
  assert.isFalse("tenc" in trackInfo, "未知 box の中身を tenc として解釈しないこと");
});

test("parseCmafHeader: accepts 64-bit and to-end sizes for top-level and nested boxes", () => {
  // size==1 の 64-bit largesize と size==0 (親の末尾まで) をトップレベルと入れ子の
  // 両方で受理することを確認する
  const moov = buildMoovBox({});
  // 通常の moov から box header (8 バイト) を除いた payload を 64-bit size で包み直す
  const largeMoov = makeLargeBox("moov", moov.subarray(8));
  const trackInfoFromLargeMoov = parseCmafHeader(concatBytes(buildFtypBox(), largeMoov));
  assert.equal(trackInfoFromLargeMoov.trackId, 1, "64-bit largesize の moov を解析できること");

  // size 0 は親の末尾までを意味する。top-level の末尾に置いた moov を解析できる
  const toEndMoov = makeToEndBox("moov", moov.subarray(8));
  const trackInfoFromToEndMoov = parseCmafHeader(concatBytes(buildFtypBox(), toEndMoov));
  assert.equal(trackInfoFromToEndMoov.timescale, 90_000, "size 0 の moov を解析できること");

  // 入れ子の sinf でも 64-bit size と size 0 を受理し、tenc を見つけられる
  const tenc = buildTencBox({ defaultIsProtected: 1, defaultPerSampleIvSize: 8 });
  const schi = makeBox("schi", tenc);
  const largeSinf = makeLargeBox("sinf", schi);
  const trackInfoFromLargeSinf = parseCmafHeader(
    buildHeaderWithSampleEntries(buildVisualSampleEntry("encv", largeSinf)),
  );
  assert.deepEqual(
    trackInfoFromLargeSinf.tenc,
    { defaultIsProtected: true, defaultPerSampleIvSize: 8 },
    "64-bit largesize の sinf の中の tenc を読めること",
  );

  const toEndSinf = makeToEndBox("sinf", schi);
  const trackInfoFromToEndSinf = parseCmafHeader(
    buildHeaderWithSampleEntries(buildVisualSampleEntry("encv", toEndSinf)),
  );
  assert.deepEqual(
    trackInfoFromToEndSinf.tenc,
    { defaultIsProtected: true, defaultPerSampleIvSize: 8 },
    "size 0 の sinf の中の tenc を読めること",
  );
});

// ─── tenc の解析 ────────────────────────────────────────────────────────────

test("parseCmafHeader: reads tenc from protected and regular video sample entries", () => {
  // VisualSampleEntry は固定部が 78 バイトである。保護された encv と通常の
  // 映像 codec の sample entry の直後にある sinf > schi > tenc を走査できることを
  // すべての対応 type で確認する
  const tenc = buildTencBox({ version: 0, defaultIsProtected: 1, defaultPerSampleIvSize: 8 });
  const sampleEntryTypes = ["encv", "vp09", "vp08", "avc1", "avc3", "hvc1", "hev1", "av01"];
  for (const sampleEntryType of sampleEntryTypes) {
    const sampleEntry = buildVisualSampleEntry(sampleEntryType, buildSinfBox(tenc));
    const trackInfo = parseCmafHeader(buildHeaderWithSampleEntries(sampleEntry));
    assert.deepEqual(
      trackInfo.tenc,
      { defaultIsProtected: true, defaultPerSampleIvSize: 8 },
      `${sampleEntryType} sample entry から version 0 の tenc を読めること`,
    );
  }
});

test("parseCmafHeader: reads tenc version 1 from protected and regular audio sample entries", () => {
  // AudioSampleEntry は固定部が 28 バイトである。保護された enca と通常の音声
  // codec の sample entry から、version 1 の tenc を読めることを確認する
  const tenc = buildTencBox({ version: 1, defaultIsProtected: 1, defaultPerSampleIvSize: 16 });
  const sampleEntryTypes = ["enca", "mp4a", "Opus"];
  for (const sampleEntryType of sampleEntryTypes) {
    const sampleEntry = buildAudioSampleEntry(sampleEntryType, buildSinfBox(tenc));
    const trackInfo = parseCmafHeader(buildHeaderWithSampleEntries(sampleEntry));
    assert.deepEqual(
      trackInfo.tenc,
      { defaultIsProtected: true, defaultPerSampleIvSize: 16 },
      `${sampleEntryType} sample entry から version 1 の tenc を読めること`,
    );
  }
});

test("parseCmafHeader: accepts a protected tenc with zero IV size and a valid constant IV", () => {
  // default_isProtected=1 かつ default_Per_Sample_IV_Size=0 のときは
  // constant_IV_size (1) と constant_IV が続く。長さが足りている場合は
  // defaultPerSampleIvSize 0 だけを返し、constant_IV の値は保持しない
  const tenc = buildTencBox({
    version: 1,
    defaultIsProtected: 1,
    defaultPerSampleIvSize: 0,
    constantIv: Uint8Array.of(0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08),
  });
  const sampleEntry = buildVisualSampleEntry("encv", buildSinfBox(tenc));
  const trackInfo = parseCmafHeader(buildHeaderWithSampleEntries(sampleEntry));
  assert.deepEqual(
    trackInfo.tenc,
    { defaultIsProtected: true, defaultPerSampleIvSize: 0 },
    "constant_IV 付きの tenc から保護情報が読めること",
  );
});

test("parseCmafHeader: accepts an unprotected tenc with zero per-sample IV size", () => {
  // default_isProtected=0 のときは constant_IV_size / constant_IV が無くても
  // defaultIsProtected false / defaultPerSampleIvSize 0 として受理する
  const tenc = buildTencBox({
    version: 0,
    defaultIsProtected: 0,
    defaultPerSampleIvSize: 0,
  });
  const sampleEntry = buildAudioSampleEntry("enca", buildSinfBox(tenc));
  const trackInfo = parseCmafHeader(buildHeaderWithSampleEntries(sampleEntry));
  assert.deepEqual(
    trackInfo.tenc,
    { defaultIsProtected: false, defaultPerSampleIvSize: 0 },
    "保護されていない tenc の値が読めること",
  );
});

test("parseCmafHeader: scans every sample entry in stsd for tenc", () => {
  // tenc を持たない sample entry が先頭にあっても、後続の sample entry の
  // sinf > schi > tenc を走査することを確認する
  const tenc = buildTencBox({ defaultIsProtected: 1, defaultPerSampleIvSize: 8 });
  const entries = [
    buildVisualSampleEntry("encv"),
    buildVisualSampleEntry("avc1", buildSinfBox(tenc)),
  ];
  const trackInfo = parseCmafHeader(buildHeaderWithSampleEntries(...entries));
  assert.deepEqual(
    trackInfo.tenc,
    { defaultIsProtected: true, defaultPerSampleIvSize: 8 },
    "2 番目の sample entry にある tenc が読めること",
  );
});

test("parseCmafHeader: accepts duplicate tenc boxes with identical values", () => {
  // 複数の sample entry に同じ値の tenc があってもエラーにせず、その値を採用する
  const tenc = buildTencBox({ version: 0, defaultIsProtected: 1, defaultPerSampleIvSize: 8 });
  const entries = [
    buildVisualSampleEntry("encv", buildSinfBox(tenc)),
    buildVisualSampleEntry("encv", buildSinfBox(tenc)),
  ];
  const trackInfo = parseCmafHeader(buildHeaderWithSampleEntries(...entries));
  assert.deepEqual(
    trackInfo.tenc,
    { defaultIsProtected: true, defaultPerSampleIvSize: 8 },
    "同じ値の tenc が複数あっても値を採用すること",
  );
});

test("parseCmafHeader: rejects tenc boxes with conflicting protection values", () => {
  // tenc が複数見つかり、defaultIsProtected または defaultPerSampleIvSize が
  // 異なる場合は、どちらを採用すべきか決められないため CmafError にする
  const cases = [
    {
      description: "defaultIsProtected が異なる",
      first: { defaultIsProtected: 1, defaultPerSampleIvSize: 8 },
      second: { defaultIsProtected: 0, defaultPerSampleIvSize: 0 },
    },
    {
      description: "defaultPerSampleIvSize が異なる",
      first: { defaultIsProtected: 1, defaultPerSampleIvSize: 8 },
      second: { defaultIsProtected: 1, defaultPerSampleIvSize: 16 },
    },
  ];
  for (const testCase of cases) {
    const entries = [
      buildVisualSampleEntry(
        "encv",
        buildSinfBox(
          buildTencBox({
            defaultIsProtected: testCase.first.defaultIsProtected,
            defaultPerSampleIvSize: testCase.first.defaultPerSampleIvSize,
          }),
        ),
      ),
      buildVisualSampleEntry(
        "encv",
        buildSinfBox(
          buildTencBox({
            defaultIsProtected: testCase.second.defaultIsProtected,
            defaultPerSampleIvSize: testCase.second.defaultPerSampleIvSize,
          }),
        ),
      ),
    ];
    expectCmafError(
      () => parseCmafHeader(buildHeaderWithSampleEntries(...entries)),
      ["conflicting 'tenc' boxes", "offsets", "defaultIsProtected", "default_Per_Sample_IV_Size"],
      `tenc が複数あり ${testCase.description}`,
    );
  }
});

test("parseCmafHeader: rejects unsupported tenc versions and invalid default_isProtected", () => {
  // tenc は version 0 と 1 だけ、default_isProtected は 0 と 1 だけを受理する
  const invalidVersion = buildTencBox({
    version: 2,
    defaultIsProtected: 1,
    defaultPerSampleIvSize: 8,
  });
  expectCmafError(
    () =>
      parseCmafHeader(
        buildHeaderWithSampleEntries(buildVisualSampleEntry("encv", buildSinfBox(invalidVersion))),
      ),
    ["'tenc'", "version 2", "expected 0 or 1"],
    "tenc の version が 2",
  );
  const invalidIsProtected = buildTencBox({
    defaultIsProtected: 2,
    defaultPerSampleIvSize: 8,
  });
  expectCmafError(
    () =>
      parseCmafHeader(
        buildHeaderWithSampleEntries(
          buildVisualSampleEntry("encv", buildSinfBox(invalidIsProtected)),
        ),
      ),
    ["'tenc'", "default_isProtected 2", "expected 0 or 1"],
    "tenc の default_isProtected が 2",
  );
});

test("parseCmafHeader: rejects truncated tenc boxes and constant IVs", () => {
  // tenc は FullBox (4) + reserved / pattern (2) + default_isProtected (1) +
  // default_Per_Sample_IV_Size (1) + default_KID (16) の 24 バイトが最低必要である
  const shortKid = buildTencBox({
    defaultIsProtected: 1,
    defaultPerSampleIvSize: 8,
    kid: new Uint8Array(8),
  });
  expectCmafError(
    () =>
      parseCmafHeader(
        buildHeaderWithSampleEntries(buildVisualSampleEntry("encv", buildSinfBox(shortKid))),
      ),
    ["truncated 'tenc' box", "expected at least 24 payload bytes", "got 16"],
    "default_KID が途中で切れている tenc",
  );

  // 保護されていて per-sample IV サイズが 0 のときは constant_IV_size が必要になる
  const missingConstantIvSize = buildTencBox({
    defaultIsProtected: 1,
    defaultPerSampleIvSize: 0,
  });
  expectCmafError(
    () =>
      parseCmafHeader(
        buildHeaderWithSampleEntries(
          buildVisualSampleEntry("encv", buildSinfBox(missingConstantIvSize)),
        ),
      ),
    ["truncated 'tenc' box", "expected at least 25 payload bytes", "constant_IV_size", "got 24"],
    "constant_IV_size が無い tenc",
  );

  // constant_IV_size が 8 なのに constant_IV が 7 バイトしかない場合
  const truncatedConstantIv = buildTencBox({
    defaultIsProtected: 1,
    defaultPerSampleIvSize: 0,
    constantIvSize: 8,
    constantIv: new Uint8Array(7),
  });
  expectCmafError(
    () =>
      parseCmafHeader(
        buildHeaderWithSampleEntries(
          buildVisualSampleEntry("encv", buildSinfBox(truncatedConstantIv)),
        ),
      ),
    ["truncated 'tenc' box", "constant_IV_size 8", "requires 33 payload bytes", "got 32"],
    "constant_IV が 1 バイト足りない tenc",
  );
});

test("parseCmafHeader: finds tenc only under sinf > schi", () => {
  // sample entry 直下の tenc や sinf 直下 (schi の外) の tenc は使わない。
  // 固定部の長さが分からない未知の sample entry type も走査しない
  const tenc = buildTencBox({ defaultIsProtected: 1, defaultPerSampleIvSize: 8 });

  const headerWithDirectTenc = buildHeaderWithSampleEntries(buildVisualSampleEntry("encv", tenc));
  const trackInfoFromDirectTenc = parseCmafHeader(headerWithDirectTenc);
  assert.isFalse("tenc" in trackInfoFromDirectTenc, "sample entry 直下の tenc を使わないこと");

  const headerWithSinfDirectTenc = buildHeaderWithSampleEntries(
    buildVisualSampleEntry("encv", makeBox("sinf", tenc)),
  );
  const trackInfoFromSinfDirectTenc = parseCmafHeader(headerWithSinfDirectTenc);
  assert.isFalse("tenc" in trackInfoFromSinfDirectTenc, "schi を通らない tenc を使わないこと");

  const unknownSampleEntry = makeBox("xxxx", new Uint8Array(78), buildSinfBox(tenc));
  const trackInfoFromUnknown = parseCmafHeader(buildHeaderWithSampleEntries(unknownSampleEntry));
  assert.isFalse("tenc" in trackInfoFromUnknown, "未知の sample entry type の tenc を使わないこと");
});

// ─── 不正な構造と値 ────────────────────────────────────────────────────────

test("parseCmafHeader: rejects empty input and a header without moov", () => {
  // 空の入力は moov が 0 個の Header として CmafError になる
  expectCmafError(
    () => parseCmafHeader(new Uint8Array(0)),
    ["CMAF Header", "expected exactly 1 'moov' box", "got 0"],
    "空の入力",
  );
  // ftyp と未知 box しか無い入力も moov が無いため CmafError になる
  expectCmafError(
    () => parseCmafHeader(concatBytes(buildFtypBox(), makeBox("free", new Uint8Array(4)))),
    ["CMAF Header", "moov", "got 0"],
    "moov が無い Header",
  );
});

test("parseCmafHeader: rejects multiple moov boxes", () => {
  // moov が 2 個ある入力は、どちらを使うべきか決められないため CmafError にする
  const moov = buildMoovBox({});
  expectCmafError(
    () => parseCmafHeader(concatBytes(buildFtypBox(), moov, moov)),
    ["CMAF Header", "moov", "expected exactly 1", "got 2", "offsets"],
    "moov が 2 個の Header",
  );
});

test("parseCmafHeader: rejects a moov with zero or two trak boxes", () => {
  // CMAF Header は単一 trak の moov でなければならない
  const trak = buildTrakBox({ trackId: 1, timescale: 90_000 });
  const mvex = buildMvexBox(1);
  expectCmafError(
    () => parseCmafHeader(concatBytes(buildFtypBox(), makeBox("moov", mvex))),
    ["'moov' box", "trak", "expected exactly 1", "got 0"],
    "trak が 0 個の moov",
  );
  expectCmafError(
    () => parseCmafHeader(concatBytes(buildFtypBox(), makeBox("moov", trak, trak, mvex))),
    ["'moov' box", "trak", "expected exactly 1", "got 2"],
    "trak が 2 個の moov",
  );
});

test("parseCmafHeader: rejects missing or duplicate mvex and trex boxes", () => {
  // moov には mvex が 1 つ、mvex には trex が 1 つ必要である
  const trak = buildTrakBox({ trackId: 1, timescale: 90_000 });
  const mvex = buildMvexBox(1);
  expectCmafError(
    () => parseCmafHeader(concatBytes(buildFtypBox(), makeBox("moov", trak))),
    ["'moov' box", "mvex", "expected exactly 1", "got 0"],
    "mvex が無い moov",
  );
  expectCmafError(
    () => parseCmafHeader(concatBytes(buildFtypBox(), makeBox("moov", trak, mvex, mvex))),
    ["'moov' box", "mvex", "expected exactly 1", "got 2"],
    "mvex が 2 個の moov",
  );
  expectCmafError(
    () => parseCmafHeader(concatBytes(buildFtypBox(), makeBox("moov", trak, makeBox("mvex")))),
    ["'mvex' box", "trex", "expected exactly 1", "got 0"],
    "trex が無い mvex",
  );
  const trex = buildTrexBox(1, DEFAULT_TREX);
  expectCmafError(
    () =>
      parseCmafHeader(
        concatBytes(buildFtypBox(), makeBox("moov", trak, makeBox("mvex", trex, trex))),
      ),
    ["'mvex' box", "trex", "expected exactly 1", "got 2"],
    "trex が 2 個の mvex",
  );
});

test("parseCmafHeader: rejects missing or duplicate tkhd, mdia, mdhd, and hdlr boxes", () => {
  // trak には tkhd と mdia が 1 つずつ、mdia には mdhd と hdlr が 1 つずつ必要である
  const tkhd = buildTkhdBox(0, 1);
  const mdia = buildDefaultMdiaBox();
  const mdhd = buildMdhdBox(0, 90_000);
  const hdlr = buildHdlrBox("vide");
  const cases: {
    description: string;
    trak: Uint8Array;
    container: string;
    boxType: string;
    expectedCount: number;
  }[] = [
    {
      description: "trak に tkhd が無い",
      trak: makeBox("trak", mdia),
      container: "trak",
      boxType: "tkhd",
      expectedCount: 0,
    },
    {
      description: "trak に tkhd が 2 個ある",
      trak: makeBox("trak", tkhd, tkhd, mdia),
      container: "trak",
      boxType: "tkhd",
      expectedCount: 2,
    },
    {
      description: "trak に mdia が無い",
      trak: makeBox("trak", tkhd),
      container: "trak",
      boxType: "mdia",
      expectedCount: 0,
    },
    {
      description: "trak に mdia が 2 個ある",
      trak: makeBox("trak", tkhd, mdia, mdia),
      container: "trak",
      boxType: "mdia",
      expectedCount: 2,
    },
    {
      description: "mdia に mdhd が無い",
      trak: makeBox("trak", tkhd, makeBox("mdia", hdlr)),
      container: "mdia",
      boxType: "mdhd",
      expectedCount: 0,
    },
    {
      description: "mdia に mdhd が 2 個ある",
      trak: makeBox("trak", tkhd, makeBox("mdia", mdhd, mdhd, hdlr)),
      container: "mdia",
      boxType: "mdhd",
      expectedCount: 2,
    },
    {
      description: "mdia に hdlr が無い",
      trak: makeBox("trak", tkhd, makeBox("mdia", mdhd)),
      container: "mdia",
      boxType: "hdlr",
      expectedCount: 0,
    },
    {
      description: "mdia に hdlr が 2 個ある",
      trak: makeBox("trak", tkhd, makeBox("mdia", mdhd, hdlr, hdlr)),
      container: "mdia",
      boxType: "hdlr",
      expectedCount: 2,
    },
  ];
  for (const testCase of cases) {
    expectCmafError(
      () => parseCmafHeader(buildHeaderWithTrak(testCase.trak)),
      [
        `'${testCase.container}' box`,
        `'${testCase.boxType}' box`,
        "expected exactly 1",
        `got ${testCase.expectedCount}`,
      ],
      testCase.description,
    );
  }
});

test("parseCmafHeader: rejects a trex track_ID that differs from tkhd", () => {
  // trex.track_ID が tkhd.track_ID と一致しない Header は CmafError にする
  const header = concatBytes(
    buildFtypBox(),
    makeBox("moov", buildTrakBox({ trackId: 7, timescale: 90_000 }), buildMvexBox(8)),
  );
  expectCmafError(
    () => parseCmafHeader(header),
    ["'trex' track_ID 8", "expected 7", "'tkhd' track_ID"],
    "trex の track_ID が tkhd と一致しない Header",
  );
});

test("parseCmafHeader: rejects track_ID 0 and timescale 0", () => {
  // tkhd.track_ID と mdhd.timescale は 1..4294967295 の範囲が必要である
  expectCmafError(
    () => parseCmafHeader(buildHeader({ trackId: 0 })),
    ["'tkhd' track_ID", "1-4294967295", "got 0"],
    "track_ID が 0 の Header",
  );
  expectCmafError(
    () => parseCmafHeader(buildHeader({ timescale: 0 })),
    ["'mdhd' timescale", "1-4294967295", "got 0"],
    "timescale が 0 の Header",
  );
});

test("parseCmafHeader: rejects unsupported tkhd, mdhd, and trex versions", () => {
  // tkhd / mdhd は version 0 と 1、trex は version 0 だけを受理する
  expectCmafError(
    () => parseCmafHeader(buildHeader({ tkhdVersion: 2 })),
    ["'tkhd'", "version 2", "expected 0 or 1"],
    "tkhd の version が 2",
  );
  expectCmafError(
    () => parseCmafHeader(buildHeader({ mdhdVersion: 2 })),
    ["'mdhd'", "version 2", "expected 0 or 1"],
    "mdhd の version が 2",
  );
  expectCmafError(
    () => parseCmafHeader(buildHeaderWithTrex(buildTrexBox(1, DEFAULT_TREX, 1))),
    ["'trex'", "version 1", "expected 0"],
    "trex の version が 1",
  );
});

test("parseCmafHeader: rejects malformed box headers, sizes, and trailing bytes", () => {
  // box の size / header / 境界が壊れている入力をすべて CmafError にする
  const validHeader = buildHeader({});
  const cases: {
    description: string;
    input: Uint8Array;
    expectedParts: readonly string[];
  }[] = [
    {
      description: "8 バイト未満の box header",
      input: Uint8Array.of(0, 0, 0, 8),
      expectedParts: ["truncated box header", "CMAF Header", "offset 0", "got 4"],
    },
    {
      description: "size が 8 未満の box",
      input: rawBoxHeader(4, "free"),
      expectedParts: ["'free'", "size 4", "expected at least 8"],
    },
    {
      description: "64-bit size の header が途中で切れている box",
      input: concatBytes(uint32(1), fourCC("free"), new Uint8Array(4)),
      expectedParts: ["'free'", "64-bit", "expected at least 16 bytes", "got 12"],
    },
    {
      description: "64-bit size が 16 未満の box",
      input: concatBytes(uint32(1), fourCC("free"), uint64(8n)),
      expectedParts: ["'free'", "size 8", "expected at least 16"],
    },
    {
      description: "64-bit size が Number.MAX_SAFE_INTEGER を超える box",
      input: concatBytes(uint32(1), fourCC("free"), uint64(0x8000_0000_0000_0000n)),
      expectedParts: ["'free'", "9223372036854775808", "maximum safe integer", "9007199254740991"],
    },
    {
      description: "64-bit size が入力の残りを超える box",
      input: concatBytes(uint32(1), fourCC("free"), uint64(100n)),
      expectedParts: ["'free'", "size 100", "exceeds remaining 16 bytes"],
    },
    {
      description: "32-bit size が入力の残りを超える box",
      input: rawBoxHeader(100, "free"),
      expectedParts: ["'free'", "size 100", "exceeds remaining 8 bytes", "CMAF Header"],
    },
    {
      description: "子 box の size が親の範囲を超える box",
      input: concatBytes(buildFtypBox(), makeBox("moov", rawBoxHeader(40, "trak"))),
      expectedParts: ["'trak'", "size 40", "exceeds remaining 8 bytes", "'moov' box"],
    },
    {
      description: "末尾に 8 バイト未満のゴミがある入力",
      input: concatBytes(validHeader, Uint8Array.of(1, 2, 3)),
      expectedParts: ["truncated box header", "expected at least 8 bytes", "got 3"],
    },
    {
      description: "末尾の box が途中で切れている入力",
      input: validHeader.subarray(0, -1),
      expectedParts: ["'moov'", "exceeds remaining", "CMAF Header"],
    },
  ];
  for (const testCase of cases) {
    expectCmafError(
      () => parseCmafHeader(testCase.input),
      testCase.expectedParts,
      testCase.description,
    );
  }
});

test("parseCmafHeader: rejects truncated payloads of tkhd, mdhd, hdlr, and trex", () => {
  // 必須 box の payload が必要なフィールドまで届かない場合も CmafError にする
  const tkhdWithoutVersion = makeBox("tkhd", new Uint8Array(3));
  expectCmafError(
    () =>
      parseCmafHeader(
        buildHeaderWithTrak(makeBox("trak", tkhdWithoutVersion, buildDefaultMdiaBox())),
      ),
    ["truncated 'tkhd' box", "version and flags", "got 3"],
    "version/flags が無い tkhd",
  );

  // version 1 の tkhd は creation_time / modification_time が 8 バイトずつなので、
  // track_ID までに 24 バイトの payload が必要になる
  const tkhdV1WithoutTrackId = makeBox(
    "tkhd",
    concatBytes(Uint8Array.of(1, 0, 0, 0), new Uint8Array(16)),
  );
  expectCmafError(
    () =>
      parseCmafHeader(
        buildHeaderWithTrak(makeBox("trak", tkhdV1WithoutTrackId, buildDefaultMdiaBox())),
      ),
    ["truncated 'tkhd' box", "expected at least 24 payload bytes for track_ID", "got 20"],
    "version 1 の tkhd で track_ID が無い",
  );

  const mdhdWithoutTimescale = makeBox("mdhd", new Uint8Array(15));
  expectCmafError(
    () =>
      parseCmafHeader(
        buildHeaderWithTrak(
          makeBox(
            "trak",
            buildTkhdBox(0, 1),
            makeBox("mdia", mdhdWithoutTimescale, buildHdlrBox("vide")),
          ),
        ),
      ),
    ["truncated 'mdhd' box", "expected at least 16 payload bytes for timescale", "got 15"],
    "timescale が無い mdhd",
  );

  const hdlrWithoutHandlerType = makeBox("hdlr", new Uint8Array(11));
  expectCmafError(
    () =>
      parseCmafHeader(
        buildHeaderWithTrak(
          makeBox(
            "trak",
            buildTkhdBox(0, 1),
            makeBox("mdia", buildMdhdBox(0, 90_000), hdlrWithoutHandlerType),
          ),
        ),
      ),
    ["truncated 'hdlr' box", "expected at least 12 payload bytes for handler_type", "got 11"],
    "handler_type が無い hdlr",
  );

  const trexWithoutDefaults = makeBox("trex", new Uint8Array(20));
  expectCmafError(
    () => parseCmafHeader(buildHeaderWithTrex(trexWithoutDefaults)),
    ["truncated 'trex' box", "expected at least 24 payload bytes", "got 20"],
    "既定値が無い trex",
  );
});

// ─── 入力の扱い ────────────────────────────────────────────────────────────

test("parseCmafHeader: does not modify the input and accepts a subarray view", () => {
  // 入力 Uint8Array の subarray (byteOffset が 0 でないビュー) を渡しても正しく
  // 解析でき、入力の元バッファを変更しないことを確認する
  const tenc = buildTencBox({ defaultIsProtected: 1, defaultPerSampleIvSize: 8 });
  const header = buildHeaderWithSampleEntries(buildVisualSampleEntry("encv", buildSinfBox(tenc)));
  const padded = new Uint8Array(header.length + 16);
  padded.fill(0xaa);
  padded.set(header, 8);
  const view = padded.subarray(8, 8 + header.length);
  const before = Uint8Array.from(padded);
  const trackInfo = parseCmafHeader(view);
  assert.deepEqual(
    trackInfo.tenc,
    { defaultIsProtected: true, defaultPerSampleIvSize: 8 },
    "subarray の tenc が読めること",
  );
  assert.deepEqual(Array.from(padded), Array.from(before), "入力の元バッファが変更されないこと");
});
