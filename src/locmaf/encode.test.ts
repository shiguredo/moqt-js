/**
 * LOCMAF Object encoder の単体テスト
 *
 * draft-einarsson-moq-locmaf-02 §7〜§12 / §15.9 の canonical encoding を、
 * moqt-rs の tests/test_locmaf/encode.rs の固定ベクタと、仕様から手で組み立てた
 * wire bytes、decodeObject / reconstructCanonicalChunk との roundtrip で検証する。
 *
 * 対象は encodeObject / encodeFullObject / encodeDeltaObject。GroupState は不変で
 * あり、encode は入力 state を変更せず成功時の nextState を返す。nextState の
 * sequenceNumber / step / BMDT / previous durations は公開 getter を持たないため、
 * 後続の encodeDeltaObject が生成する ID 20 や BMDT の導出結果、および decode 結果から
 * 間接的に検証する。
 *
 * 固定ベクタの期待バイト列は仕様の §7.3 / §11.1 / §12 / §15.9 から手で組み立て、
 * 各バイト列の意味をコメントで示す。
 */

import { test, assert } from "vite-plus/test";
import { ProtocolViolationError } from "../error";
import { encodeVarint } from "../varint";
import {
  GroupState,
  LocmafElementType,
  LocmafError,
  LocmafFieldId,
  decodeObject,
  encodeDeltaObject,
  encodeFullObject,
  encodeObject,
  reconstructCanonicalChunk,
  type CmafTrackInfo,
  type DecodeObjectResult,
  type EncodeObjectResult,
  type LocmafChunk,
  type LocmafChunkObject,
  type LocmafGenBox,
  type LocmafHeader,
  type LocmafHeaderField,
  type LocmafObject,
  type LocmafRawBoxesObject,
} from "./index";

// ─── トラック情報 ──────────────────────────────────────────────────────────

/**
 * テスト用の音声トラック情報を返す
 *
 * trex は固定長 audio を想定し、duration を 1024、size と flags を 0 にする。
 * tenc を持たないため保護されていない track である。
 */
function audioTrackInfo(): CmafTrackInfo {
  return {
    trackId: 1,
    timescale: 48_000,
    isVideo: false,
    hasEditList: false,
    trex: {
      defaultSampleDescriptionIndex: 1,
      defaultSampleDuration: 1024,
      defaultSampleSize: 0,
      defaultSampleFlags: 0,
    },
  };
}

/**
 * trex.defaultSampleSize だけを差し替えた音声トラック情報を返す
 *
 * §11.1 の「一様な size が trex の既定値と等しいときは field を出さない」分岐と、
 * 既定値から size を導出する分岐を検証するために使う。
 */
function audioTrackInfoWithTrexSampleSize(defaultSampleSize: number): CmafTrackInfo {
  const trackInfo = audioTrackInfo();
  return { ...trackInfo, trex: { ...trackInfo.trex, defaultSampleSize } };
}

/**
 * 保護された音声トラック情報を返す
 *
 * tenc.default_isProtected を true にし、per-sample IV のサイズだけを指定する (§13.2)。
 */
function protectedAudioTrackInfo(defaultPerSampleIvSize: number): CmafTrackInfo {
  const trackInfo = audioTrackInfo();
  return {
    ...trackInfo,
    tenc: { defaultIsProtected: true, defaultPerSampleIvSize },
  };
}

// ─── effective chunk の組み立て ────────────────────────────────────────────

/**
 * mdat payload の長さを明示して chunk を組み立てる
 *
 * sample size の合計と payload 長を食い違わせた不正な chunk を作れるようにする。
 * mdat payload は 0xAB で埋める。
 */
function chunkWithPayload(
  sampleSizes: readonly number[],
  sampleDurations: readonly number[],
  mdatPayloadLength: number,
): LocmafChunk {
  const sampleCount = sampleSizes.length;
  return {
    sampleCount,
    baseMediaDecodeTime: 0n,
    sequenceNumber: 0,
    sampleDescriptionIndex: 1,
    sampleDurations: [...sampleDurations],
    sampleSizes: [...sampleSizes],
    sampleFlags: Array.from({ length: sampleCount }, () => 0),
    compositionTimeOffsets: Array.from({ length: sampleCount }, () => 0),
    genBoxes: [],
    mdatPayload: new Uint8Array(mdatPayloadLength).fill(0xab),
  };
}

/**
 * sample size と duration を指定して chunk を組み立てる
 *
 * mdat payload は sample size の合計と同じ長さの 0xAB で埋める。
 */
function audioChunk(
  sampleSizes: readonly number[],
  sampleDurations: readonly number[],
): LocmafChunk {
  let payloadLength = 0;
  for (const size of sampleSizes) {
    payloadLength += size;
  }
  return chunkWithPayload(sampleSizes, sampleDurations, payloadLength);
}

/**
 * genBox を組み立てる
 */
function genBox(boxName: string, payload: readonly number[]): LocmafGenBox {
  return { boxName, payload: new Uint8Array(payload) };
}

// ─── wire 要素と header field の組み立て ──────────────────────────────────

/**
 * vi64 の最短形を返す (draft-ietf-moq-transport-23 §8.1)
 */
function vi64(value: number | bigint): number[] {
  return Array.from(encodeVarint(value));
}

/**
 * 4 文字の FourCC を 4 バイトの配列にする
 */
function fourCc(name: string): number[] {
  return Array.from(name, (character) => character.charCodeAt(0));
}

/**
 * 32 bit の符号なし整数を big-endian の 4 バイトにする
 */
function u32be(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

/**
 * genBox 要素 (element_type = 1) を組み立てる (§8.1)
 *
 * box_size は box_name 4 バイトと payload の合計である。
 */
function genBoxElement(boxName: string, payload: readonly number[]): number[] {
  return [
    ...vi64(LocmafElementType.GEN_BOX),
    ...vi64(4 + payload.length),
    ...fourCc(boxName),
    ...payload,
  ];
}

/**
 * full header 要素 (element_type = 2) を組み立てる (§7.2)
 */
function fullHeaderElement(block: readonly number[]): number[] {
  return [...vi64(LocmafElementType.FULL_HEADER), ...vi64(block.length), ...block];
}

/**
 * rawBoxes 要素 (element_type = 4) を組み立てる (§9.1)
 */
function rawBoxesElement(boxes: readonly number[]): number[] {
  return [...vi64(LocmafElementType.RAW_BOXES), ...boxes];
}

/**
 * ISO BMFF の box (size | type | payload) を組み立てる
 */
function isoBox(boxName: string, payload: readonly number[]): number[] {
  return [...u32be(8 + payload.length), ...fourCc(boxName), ...payload];
}

/**
 * 同じバイトを指定した個数だけ並べた配列を返す
 */
function repeatedByte(byte: number, count: number): number[] {
  return Array.from({ length: count }, () => byte);
}

/**
 * full header の scalar field を組み立てる
 */
function scalarField(id: bigint, value: bigint): LocmafHeaderField {
  return { id, value: { kind: "scalar", value } };
}

/**
 * delta header の符号付き scalar field を組み立てる
 */
function signedScalarField(id: bigint, value: bigint): LocmafHeaderField {
  return { id, value: { kind: "signedScalar", value } };
}

/**
 * 符号なし vi64 リスト field を組み立てる
 */
function unsignedListField(id: bigint, values: readonly bigint[]): LocmafHeaderField {
  return { id, value: { kind: "unsignedList", values: [...values] } };
}

/**
 * 符号付き vi64 リスト field を組み立てる
 */
function signedListField(id: bigint, values: readonly bigint[]): LocmafHeaderField {
  return { id, value: { kind: "signedList", values: [...values] } };
}

/**
 * 生バイト列 field を組み立てる
 */
function bytesField(id: bigint, bytes: readonly number[]): LocmafHeaderField {
  return { id, value: { kind: "bytes", value: new Uint8Array(bytes) } };
}

/**
 * moof を持つ LOCMAF Object を組み立てる
 */
function chunkObject(
  header: LocmafHeader,
  genBoxes: readonly LocmafGenBox[] = [],
  mdatPayload: Uint8Array = new Uint8Array(),
): LocmafChunkObject {
  return { kind: "chunk", genBoxes: [...genBoxes], header, mdatPayload };
}

/**
 * rawBoxes の LOCMAF Object を組み立てる
 */
function rawBoxesObject(boxes: readonly number[]): LocmafRawBoxesObject {
  return { kind: "rawBoxes", rawBoxes: new Uint8Array(boxes) };
}

// ─── デコードと assertion の補助 ───────────────────────────────────────────

/**
 * encoder のローカル API 誤用が LocmafError になることを確認する
 *
 * 受信した Object の違反を表す ProtocolViolationError と区別されることも併せて固定する。
 */
function expectLocmafError(
  run: () => unknown,
  message = "LocmafError が送出されること",
): LocmafError {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  assert.instanceOf(thrown, LocmafError, message);
  assert.notInstanceOf(thrown, ProtocolViolationError, "受信エラーと区別されること");
  return thrown as LocmafError;
}

/**
 * decode 結果が chunk を持つことを確認して chunk を返す
 */
function expectChunk(result: DecodeObjectResult): LocmafChunk {
  assert.isNotNull(result.chunk, "moof を持つ Object は chunk を返すこと");
  if (result.chunk === null) {
    throw new Error("decode 結果の chunk が null である");
  }
  return result.chunk;
}

/**
 * Object が chunk であることを確認して chunk Object を返す
 */
function expectChunkObject(object: LocmafObject): LocmafChunkObject {
  assert.equal(object.kind, "chunk", "Object が chunk であること");
  if (object.kind !== "chunk") {
    throw new Error("decode 結果の Object が chunk でない");
  }
  return object;
}

/**
 * Object が rawBoxes であることを確認して rawBoxes Object を返す
 */
function expectRawBoxesObject(object: LocmafObject): LocmafRawBoxesObject {
  assert.equal(object.kind, "rawBoxes", "Object が rawBoxes であること");
  if (object.kind !== "rawBoxes") {
    throw new Error("decode 結果の Object が rawBoxes でない");
  }
  return object;
}

/**
 * Object payload を decode し、chunk を返す
 */
function decodeChunk(
  payload: Uint8Array,
  state: GroupState,
  trackInfo: CmafTrackInfo,
): LocmafChunk {
  return expectChunk(decodeObject(payload, state, trackInfo));
}

/**
 * Uint8Array と期待バイト列を比較する
 */
function assertBytesEqual(actual: Uint8Array, expected: readonly number[], message?: string): void {
  assert.deepEqual(Array.from(actual), [...expected], message);
}

// ─── full header の emission rules (§11.1) ─────────────────────────────────

// §11.1 / §15.9: sizes が揃っていない chunk は ID 1 (trunSampleSizes) に先頭 n-1 個を
// 運ぶ。duration は trex の既定値と同じ、flags と composition time offset は全て 0、
// sequence number も 0 なので、field は ID 1、ID 10、ID 14 だけになる。
test("encodeFullObject emits canonical full bytes when sample sizes vary", () => {
  const trackInfo = audioTrackInfo();
  const chunk = audioChunk([100, 120], [1024, 1024]);
  const fullResult: EncodeObjectResult = encodeFullObject(chunk, new GroupState(), trackInfo);
  const object = expectChunkObject(fullResult.object);

  assert.equal(object.header.kind, "full", "full header の element_type は 2 であること");
  assert.deepEqual(
    object.header.fields,
    [
      unsignedListField(LocmafFieldId.TRUN_SAMPLE_SIZES, [100n]),
      scalarField(LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 0n),
      scalarField(LocmafFieldId.TRUN_SAMPLE_COUNT, 2n),
    ],
    "ID 1 / ID 10 / ID 14 だけを ID 昇順で持つこと",
  );

  const expected = [
    0x02,
    0x07,
    0x01,
    0x01,
    0x64,
    0x0a,
    0x00,
    0x0e,
    0x02,
    ...repeatedByte(0xab, 220),
  ];
  const bytes = encodeObject(fullResult.object);
  assertBytesEqual(bytes, expected, "canonical full header の bytes が §11.1 と一致すること");

  const decodedChunk = decodeChunk(bytes, new GroupState(), trackInfo);
  assert.deepEqual(
    decodedChunk,
    chunk,
    "encode した full Object を decode すると元の effective chunk になること",
  );
});

// §11.1 / §15.9: duration は trex と同じ 1024、size は全 sample 同じで trex と同じ 50、
// flags も trex と同じ 0 なので、追加の field を出さず ID 10 と ID 14 だけになる。
test("encodeFullObject omits full fields that match trex defaults", () => {
  const trackInfo = audioTrackInfoWithTrexSampleSize(50);
  const chunk = audioChunk([50, 50], [1024, 1024]);
  const bytes = encodeObject(encodeFullObject(chunk, new GroupState(), trackInfo).object);
  const expected = [0x02, 0x04, 0x0a, 0x00, 0x0e, 0x02, ...repeatedByte(0xab, 100)];
  assertBytesEqual(bytes, expected, "trex の既定値と同じ値の field を出さないこと");
  assert.deepEqual(
    decodeChunk(bytes, new GroupState(), trackInfo),
    chunk,
    "trex の既定値から effective 値を復元できること",
  );
});

// §11.1: sequence number が 0 でなければ ID 18、sample description index が trex の
// 既定値と違えば ID 2 を出す。ID 順は 2、10、14、18 になる。
test("encodeFullObject emits sequence number and sample description index", () => {
  const trackInfo = audioTrackInfoWithTrexSampleSize(50);
  const chunk = audioChunk([50, 50], [1024, 1024]);
  chunk.sequenceNumber = 7;
  chunk.sampleDescriptionIndex = 2;
  const bytes = encodeObject(encodeFullObject(chunk, new GroupState(), trackInfo).object);
  const expected = [
    0x02,
    0x08,
    0x02,
    0x02,
    0x0a,
    0x00,
    0x0e,
    0x02,
    0x12,
    0x07,
    ...repeatedByte(0xab, 100),
  ];
  assertBytesEqual(
    bytes,
    expected,
    "sequence number と sample description index を絶対値で運ぶこと",
  );
  assert.deepEqual(
    decodeChunk(bytes, new GroupState(), trackInfo),
    chunk,
    "sequence number と sample description index が往復すること",
  );
});

// §11.1: duration が全 sample 同じで trex の既定値と違う場合は ID 4 に集約する。
test("encodeFullObject emits default duration when it differs from trex", () => {
  const trackInfo = audioTrackInfoWithTrexSampleSize(50);
  const chunk = audioChunk([50, 50], [512, 512]);
  const bytes = encodeObject(encodeFullObject(chunk, new GroupState(), trackInfo).object);
  const expected = [
    0x02,
    0x07,
    0x04,
    0x82,
    0x00,
    0x0a,
    0x00,
    0x0e,
    0x02,
    ...repeatedByte(0xab, 100),
  ];
  assertBytesEqual(bytes, expected, "uniform duration を tfhd の既定値に集約すること");
  assert.deepEqual(
    decodeChunk(bytes, new GroupState(), trackInfo),
    chunk,
    "tfhd の既定 duration から sample ごとの duration を復元できること",
  );
});

// §11.1: flags が全 sample 同じではなく、先頭だけ異なり残りが同じなら ID 12 に先頭の
// flags を出す。残りの flags は trex と同じ 0 なので ID 8 は出ない。
test("encodeFullObject emits first sample flags when only the first differs", () => {
  const trackInfo = audioTrackInfoWithTrexSampleSize(50);
  const chunk = audioChunk([50, 50], [1024, 1024]);
  chunk.sampleFlags = [0x0200_0000, 0];
  const bytes = encodeObject(encodeFullObject(chunk, new GroupState(), trackInfo).object);
  const expected = [
    0x02,
    0x09,
    0x0a,
    0x00,
    0x0c,
    0xe2,
    0x00,
    0x00,
    0x00,
    0x0e,
    0x02,
    ...repeatedByte(0xab, 100),
  ];
  assertBytesEqual(bytes, expected, "先頭だけ異なる flags を ID 12 に集約すること");
  assert.deepEqual(
    decodeChunk(bytes, new GroupState(), trackInfo),
    chunk,
    "ID 12 と trex の既定 flags から effective flags を復元できること",
  );
});

// §11.1: 全 sample 同じにも先頭だけ異なる形にも集約できない flags は ID 7 に
// 全 sample 分を運ぶ。sizes は全 sample 同じ 10 で trex の既定値 0 と違うので ID 6 も出る。
test("encodeFullObject emits per-sample flags when they differ across samples", () => {
  const trackInfo = audioTrackInfo();
  const chunk = audioChunk([10, 10, 10], [1024, 1024, 1024]);
  chunk.sampleFlags = [1, 2, 3];
  const bytes = encodeObject(encodeFullObject(chunk, new GroupState(), trackInfo).object);
  const expected = [
    0x02,
    0x0b,
    0x06,
    0x0a,
    0x07,
    0x03,
    0x01,
    0x02,
    0x03,
    0x0a,
    0x00,
    0x0e,
    0x03,
    ...repeatedByte(0xab, 30),
  ];
  assertBytesEqual(bytes, expected, "per-sample flags を ID 7 に全 sample 分運ぶこと");
  assert.deepEqual(
    decodeChunk(bytes, new GroupState(), trackInfo),
    chunk,
    "ID 7 の flags と ID 6 の size が往復すること",
  );
});

// §11.1 / §15.9: durations が非一様なら ID 3、flags が全 sample 同一で trex と異なれば
// ID 8、composition time offset が 0 でなければ ID 5 を、field ID 昇順・最小 vi64 で出す。
test("encodeFullObject encodes durations, flags, and composition time offsets", () => {
  const trackInfo = audioTrackInfo();
  const chunk = audioChunk([10, 10], [100, 200]);
  chunk.sampleFlags = [0x0200_0000, 0x0200_0000];
  chunk.compositionTimeOffsets = [-1, 0];
  const bytes = encodeObject(encodeFullObject(chunk, new GroupState(), trackInfo).object);

  // ID 3 = [100, 200] (200 は 2 バイト vi64)、ID 5 = zigzag [-1, 0] = [1, 0]、
  // ID 6 = 10、ID 8 = 0x02000000、ID 10 = 0、ID 14 = 2 の順に並ぶ。
  const expected = [
    0x02,
    0x14,
    0x03,
    0x03,
    0x64,
    0x80,
    0xc8,
    0x05,
    0x02,
    0x01,
    0x00,
    0x06,
    0x0a,
    0x08,
    0xe2,
    0x00,
    0x00,
    0x00,
    0x0a,
    0x00,
    0x0e,
    0x02,
    ...repeatedByte(0xab, 20),
  ];
  assertBytesEqual(bytes, expected, "durations / flags / offsets の full header の bytes");
  assert.deepEqual(
    decodeChunk(bytes, new GroupState(), trackInfo),
    chunk,
    "durations / flags / offsets が往復すること",
  );
});

// §11.2: n == 1 では trunSampleSizes (ID 1) と tfhdDefaultSampleSize (ID 6) を
// 出してはならない。size は mdat payload 長から決まる。
test("encodeFullObject omits size fields for a single sample", () => {
  const trackInfo = audioTrackInfo();
  const chunk = audioChunk([10], [1024]);
  const bytes = encodeObject(encodeFullObject(chunk, new GroupState(), trackInfo).object);
  const expected = [0x02, 0x04, 0x0a, 0x00, 0x0e, 0x01, ...repeatedByte(0xab, 10)];
  assertBytesEqual(bytes, expected, "n == 1 では ID 1 と ID 6 を出さないこと");
  assert.deepEqual(
    decodeChunk(bytes, new GroupState(), trackInfo),
    chunk,
    "n == 1 の size を mdat payload 長から復元できること",
  );
});

// §11.1 / §14 / §15: n == 0 の event-only chunk でも full header は必須の ID 10 と
// ID 14 を出し、非既定の sample description index (ID 2) と sequence number (ID 18) も
// 絶対値で運ぶ。CENC field は出さない。
test("encodeFullObject encodes event-only chunks with absolute header fields", () => {
  const trackInfo = audioTrackInfo();
  const chunk = chunkWithPayload([], [], 0);
  chunk.baseMediaDecodeTime = 5000n;
  chunk.sequenceNumber = 3;
  chunk.sampleDescriptionIndex = 2;
  const fullResult = encodeFullObject(chunk, new GroupState(), trackInfo);
  const object = expectChunkObject(fullResult.object);
  assert.deepEqual(
    object.header.fields,
    [
      scalarField(LocmafFieldId.TFHD_SAMPLE_DESCRIPTION_INDEX, 2n),
      scalarField(LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 5000n),
      scalarField(LocmafFieldId.TRUN_SAMPLE_COUNT, 0n),
      scalarField(LocmafFieldId.MFHD_SEQUENCE_NUMBER, 3n),
    ],
    "n == 0 でも ID 2 / ID 10 / ID 14 / ID 18 を ID 昇順で持つこと",
  );
  const expected = [0x02, 0x09, 0x02, 0x02, 0x0a, 0x93, 0x88, 0x0e, 0x00, 0x12, 0x03];
  const bytes = encodeObject(fullResult.object);
  assertBytesEqual(bytes, expected, "event-only chunk の full header の bytes");
  assert.deepEqual(
    decodeChunk(bytes, new GroupState(), trackInfo),
    chunk,
    "event-only chunk を往復できること",
  );
});

// §15.1: すべての effective 値を変えた chunk を full header で往復し、genBox の順序と
// mdat payload がそのまま運ばれることを確認する。再構成した canonical chunk も元の
// chunk からの再構成結果と等しい。
test("encodeFullObject roundtrips all effective values and genBoxes", () => {
  const trackInfo = audioTrackInfo();
  const chunk = audioChunk([10, 20, 30], [100, 200, 300]);
  chunk.baseMediaDecodeTime = 123_456_789_012n;
  chunk.sequenceNumber = 42;
  chunk.sampleDescriptionIndex = 3;
  chunk.sampleFlags = [0x0200_0000, 0x0001_0001, 0x0001_0001];
  chunk.compositionTimeOffsets = [-1, 0, 2];
  chunk.genBoxes = [genBox("styp", [0x01, 0x02]), genBox("emsg", [0x03])];

  const fullResult = encodeFullObject(chunk, new GroupState(), trackInfo);
  const object = expectChunkObject(fullResult.object);
  assert.deepEqual(object.genBoxes, chunk.genBoxes, "genBox を chunk の順序のまま運ぶこと");
  assert.deepEqual(object.mdatPayload, chunk.mdatPayload, "mdat payload をそのまま運ぶこと");

  const bytes = encodeObject(fullResult.object);
  const decodedChunk = decodeChunk(bytes, new GroupState(), trackInfo);
  assert.deepEqual(decodedChunk, chunk, "§15.1 の effective 値をすべて往復できること");
  assertBytesEqual(
    reconstructCanonicalChunk(decodedChunk, trackInfo),
    Array.from(reconstructCanonicalChunk(chunk, trackInfo)),
    "decode 後の chunk から再構成した canonical chunk が元の chunk と等価であること",
  );
});

// §11.1 / §13.2 / §15.8: 保護された track では per_sample_IV_size が tenc の既定値と
// 違うときだけ ID 16 を出し、ID 9 の IV、ID 11 / 13 / 15 の subsample map を出す。
// delta では変わった IV を上書きし、消えた subsample map の field を ID 27 で削除する。
test("encodeFullObject and encodeDeltaObject roundtrip CENC fields for a protected track", () => {
  const trackInfo = protectedAudioTrackInfo(8);
  const first = audioChunk([10, 20], [1024, 1024]);
  first.cenc = {
    perSampleIvSize: 8,
    initializationVectors: new Uint8Array(Array.from({ length: 16 }, (_, index) => index)),
    subsampleMap: {
      counts: [1, 1],
      bytesOfClearData: [2, 3],
      bytesOfProtectedData: [8, 17],
    },
  };

  const fullResult = encodeFullObject(first, new GroupState(), trackInfo);
  const fullObject = expectChunkObject(fullResult.object);
  assert.equal(fullObject.header.kind, "full", "CENC 付き chunk の full header であること");

  // ID 1 = [10]、ID 9 = 16 バイトの IV、ID 10 = 0、ID 11 = [1, 1]、
  // ID 13 = [2, 3]、ID 14 = 2、ID 15 = [8, 17]。ID 16 は tenc の既定値 8 と同じなので出ない。
  const fullExpected = [
    0x02,
    0x25,
    0x01,
    0x01,
    0x0a,
    0x09,
    0x10,
    ...Array.from({ length: 16 }, (_, index) => index),
    0x0a,
    0x00,
    0x0b,
    0x02,
    0x01,
    0x01,
    0x0d,
    0x02,
    0x02,
    0x03,
    0x0e,
    0x02,
    0x0f,
    0x02,
    0x08,
    0x11,
    ...repeatedByte(0xab, 30),
  ];
  const fullBytes = encodeObject(fullResult.object);
  assertBytesEqual(fullBytes, fullExpected, "CENC field を含む full header の bytes");
  const decodedFirst = decodeChunk(fullBytes, new GroupState(), trackInfo);
  assert.deepEqual(decodedFirst, first, "CENC 情報を含む full chunk を往復できること");
  assertBytesEqual(
    reconstructCanonicalChunk(decodedFirst, trackInfo),
    Array.from(reconstructCanonicalChunk(first, trackInfo)),
    "CENC 付き full chunk の canonical 再構成が元の chunk と等価であること",
  );

  const second = audioChunk([10, 20], [1024, 1024]);
  second.baseMediaDecodeTime = 2048n;
  second.cenc = {
    perSampleIvSize: 16,
    initializationVectors: new Uint8Array(32).fill(0xcd),
  };
  const deltaResult = encodeDeltaObject(second, fullResult.nextState, trackInfo);
  const deltaObject = expectChunkObject(deltaResult.object);
  assert.equal(deltaObject.header.kind, "delta", "CENC 付き chunk の delta header であること");

  // ID 9 = 32 バイトの IV、ID 16 = zigzag(16) = 0x20 (旧値 0 からの差分)、
  // ID 27 = [11, 13, 15] (新しい chunk では subsample map を持たない)。
  const deltaExpected = [
    0x03,
    0x29,
    0x09,
    0x20,
    ...repeatedByte(0xcd, 32),
    0x10,
    0x20,
    0x1b,
    0x03,
    0x0b,
    0x0d,
    0x0f,
    ...repeatedByte(0xab, 30),
  ];
  const deltaBytes = encodeObject(deltaResult.object);
  assertBytesEqual(deltaBytes, deltaExpected, "CENC field の差分と削除 marker の bytes");

  const decodedFull = decodeObject(fullBytes, new GroupState(), trackInfo);
  const decodedSecond = decodeChunk(deltaBytes, decodedFull.nextState, trackInfo);
  assert.deepEqual(decodedSecond, second, "CENC 情報の差分を適用した delta chunk を往復できること");
  assertBytesEqual(
    reconstructCanonicalChunk(decodedSecond, trackInfo),
    Array.from(reconstructCanonicalChunk(second, trackInfo)),
    "CENC 付き delta chunk の canonical 再構成が元の chunk と等価であること",
  );
});

// ─── delta header の emission rules (§12 / §15.9) ──────────────────────────

// §12.1 / §15.9: delta header は参照状態から変わった field だけを運ぶ。
// size のリストは前の [100] に対する差分 100 を zigzag(100) = 200 として運ぶ。
// sequence number は 0 → 1 なので step が 1 になり、ID 20 に zigzag(1) = 2 を出す。
test("encodeDeltaObject encodes changed sample sizes and the sequence number step", () => {
  const trackInfo = audioTrackInfo();
  const first = audioChunk([100, 120], [1024, 1024]);
  const fullResult = encodeFullObject(first, new GroupState(), trackInfo);

  const second = audioChunk([200, 100], [1024, 1024]);
  second.baseMediaDecodeTime = 2048n;
  second.sequenceNumber = 1;
  const deltaResult = encodeDeltaObject(second, fullResult.nextState, trackInfo);
  const deltaObject = expectChunkObject(deltaResult.object);
  assert.equal(deltaObject.header.kind, "delta", "delta header の element_type は 3 であること");
  assert.deepEqual(
    deltaObject.header.fields,
    [
      signedListField(LocmafFieldId.TRUN_SAMPLE_SIZES, [100n]),
      signedScalarField(LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, 1n),
    ],
    "変化した ID 1 と step の ID 20 だけを ID 昇順で持つこと",
  );

  const expected = [0x03, 0x06, 0x01, 0x02, 0x80, 0xc8, 0x14, 0x02, ...repeatedByte(0xab, 300)];
  const deltaBytes = encodeObject(deltaResult.object);
  assertBytesEqual(deltaBytes, expected, "delta header の bytes が §12.1 と一致すること");

  const decodedFull = decodeObject(encodeObject(fullResult.object), new GroupState(), trackInfo);
  const decodedSecond = decodeChunk(deltaBytes, decodedFull.nextState, trackInfo);
  assert.deepEqual(
    decodedSecond,
    second,
    "full の後に delta を decode すると元の chunk になること",
  );
  assertBytesEqual(
    reconstructCanonicalChunk(decodedSecond, trackInfo),
    Array.from(reconstructCanonicalChunk(second, trackInfo)),
    "delta から decode した chunk の canonical 再構成が元の chunk と等価であること",
  );
});

// §12.4 / §15.9: 前の chunk が ID 12 (trunFirstSampleFlags) を持ち、現在の chunk が
// trex と同じ uniform な flags になると、ID 27 で ID 12 を削除する。
test("encodeDeltaObject deletes trunFirstSampleFlags with deltaDeletedLocmafIDs", () => {
  const trackInfo = audioTrackInfo();
  const first = audioChunk([10, 20], [1024, 1024]);
  first.sampleFlags = [0x0200_0000, 0];
  const fullResult = encodeFullObject(first, new GroupState(), trackInfo);

  const second = audioChunk([10, 20], [1024, 1024]);
  second.baseMediaDecodeTime = 2048n;
  const deltaResult = encodeDeltaObject(second, fullResult.nextState, trackInfo);
  const deltaObject = expectChunkObject(deltaResult.object);
  assert.deepEqual(
    deltaObject.header.fields,
    [unsignedListField(LocmafFieldId.DELTA_DELETED_LOCMAF_IDS, [12n])],
    "削除 marker だけを持ち、削除する field ID は zigzag しない符号なしであること",
  );

  // ID 27 の要素は plain unsigned の field ID 12 = 0x0C
  const expected = [0x03, 0x03, 0x1b, 0x01, 0x0c, ...repeatedByte(0xab, 30)];
  const deltaBytes = encodeObject(deltaResult.object);
  assertBytesEqual(deltaBytes, expected, "削除 marker の bytes が §12.4 と一致すること");

  const decodedFull = decodeObject(encodeObject(fullResult.object), new GroupState(), trackInfo);
  const decodedSecond = decodeChunk(deltaBytes, decodedFull.nextState, trackInfo);
  assert.deepEqual(decodedSecond, second, "削除後の flags が trex の既定値に戻ること");
});

// §12.4 / §15.9: 消えた scalar field (ID 12) と list field (ID 1) を同じ delta で削除し、
// 追加する scalar field (ID 6) と共に ID 昇順で運ぶ。ID 27 の要素も ID 昇順にする。
test("encodeDeltaObject deletes removed fields and sorts deletion IDs", () => {
  const trackInfo = audioTrackInfo();
  const first = audioChunk([10, 20, 30], [1024, 1024, 1024]);
  first.sampleFlags = [1, 0, 0];
  const fullResult = encodeFullObject(first, new GroupState(), trackInfo);

  const second = audioChunk([10, 10, 10], [1024, 1024, 1024]);
  second.baseMediaDecodeTime = 3072n;
  const deltaResult = encodeDeltaObject(second, fullResult.nextState, trackInfo);
  const deltaObject = expectChunkObject(deltaResult.object);
  assert.deepEqual(
    deltaObject.header.fields,
    [
      signedScalarField(LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 10n),
      unsignedListField(LocmafFieldId.DELTA_DELETED_LOCMAF_IDS, [1n, 12n]),
    ],
    "ID 6 の追加と、ID 1 / ID 12 の削除を ID 昇順で持つこと",
  );

  const expected = [0x03, 0x06, 0x06, 0x14, 0x1b, 0x02, 0x01, 0x0c, ...repeatedByte(0xab, 30)];
  const deltaBytes = encodeObject(deltaResult.object);
  assertBytesEqual(deltaBytes, expected, "削除と追加が混在する delta header の bytes");

  const decodedFull = decodeObject(encodeObject(fullResult.object), new GroupState(), trackInfo);
  const decodedSecond = decodeChunk(deltaBytes, decodedFull.nextState, trackInfo);
  assert.deepEqual(
    decodedSecond,
    second,
    "削除と追加を適用した delta chunk が元の chunk になること",
  );
});

// §12 / §15.9: full chunk の後に、多くの field が変わる delta chunk を往復する。
test("encodeDeltaObject roundtrips many changed effective values", () => {
  const trackInfo = audioTrackInfo();
  const first = audioChunk([10, 20, 30], [100, 200, 300]);
  first.baseMediaDecodeTime = 123_456_789_012n;
  first.sequenceNumber = 42;
  first.sampleDescriptionIndex = 3;
  first.sampleFlags = [0x0200_0000, 0x0001_0001, 0x0001_0001];
  first.compositionTimeOffsets = [-1, 0, 2];

  const second = audioChunk([11, 21], [120, 120]);
  second.baseMediaDecodeTime = 123_456_789_012n + 600n;
  second.sequenceNumber = 43;
  second.sampleDescriptionIndex = 1;
  second.sampleFlags = [0, 0];
  second.compositionTimeOffsets = [0, 0];
  second.genBoxes = [genBox("prft", [0x09])];

  const fullResult = encodeFullObject(first, new GroupState(), trackInfo);
  const deltaResult = encodeDeltaObject(second, fullResult.nextState, trackInfo);
  const deltaObject = expectChunkObject(deltaResult.object);
  assert.deepEqual(
    deltaObject.header.fields,
    [
      signedListField(LocmafFieldId.TRUN_SAMPLE_SIZES, [1n]),
      signedScalarField(LocmafFieldId.TFHD_DEFAULT_SAMPLE_DURATION, 120n),
      signedScalarField(LocmafFieldId.TRUN_SAMPLE_COUNT, -1n),
      signedScalarField(LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, 1n),
      unsignedListField(LocmafFieldId.DELTA_DELETED_LOCMAF_IDS, [2n, 3n, 5n, 8n, 12n]),
    ],
    "変わった field の差分と、消えた ID 2 / 3 / 5 / 8 / 12 の削除を ID 昇順で持つこと",
  );

  // 2 個目の chunk は prft genBox を持つので、その genBox 要素が delta header の前に付く。
  const expected = [
    ...genBoxElement("prft", [0x09]),
    0x03,
    0x11,
    0x01,
    0x01,
    0x02,
    0x04,
    0x80,
    0xf0,
    0x0e,
    0x01,
    0x14,
    0x02,
    0x1b,
    0x05,
    0x02,
    0x03,
    0x05,
    0x08,
    0x0c,
    ...repeatedByte(0xab, 32),
  ];
  const deltaBytes = encodeObject(deltaResult.object);
  assertBytesEqual(deltaBytes, expected, "多数の field が変わる delta header の bytes");

  const decodedFull = decodeObject(encodeObject(fullResult.object), new GroupState(), trackInfo);
  const decodedSecond = decodeChunk(deltaBytes, decodedFull.nextState, trackInfo);
  assert.deepEqual(decodedSecond, second, "多くの field が変わる delta chunk を往復できること");
  assertBytesEqual(
    reconstructCanonicalChunk(decodedSecond, trackInfo),
    Array.from(reconstructCanonicalChunk(second, trackInfo)),
    "多数の field が変わる delta chunk の canonical 再構成が元の chunk と等価であること",
  );
});

// §12.3: step は ID 20 の差分だけで変える。step が変わらない delta は ID 20 を出さず、
// sequence number が減るときは符号付きの step 差分になる。
test("encodeDeltaObject changes the sequence step only through ID 20 deltas", () => {
  const trackInfo = audioTrackInfo();
  const makeChunk = (sequenceNumber: number, baseMediaDecodeTime: bigint): LocmafChunk => {
    const chunk = audioChunk([10], [1000]);
    chunk.sequenceNumber = sequenceNumber;
    chunk.baseMediaDecodeTime = baseMediaDecodeTime;
    return chunk;
  };

  const fullResult = encodeFullObject(makeChunk(10, 5000n), new GroupState(), trackInfo);
  const delta1 = encodeDeltaObject(makeChunk(11, 6000n), fullResult.nextState, trackInfo);
  assert.deepEqual(
    expectChunkObject(delta1.object).header.fields,
    [signedScalarField(LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, 1n)],
    "seq 10 → 11 の step 1 が ID 20 の差分 +1 になること",
  );
  assertBytesEqual(
    encodeObject(delta1.object),
    [0x03, 0x02, 0x14, 0x02, ...repeatedByte(0xab, 10)],
    "step の差分が zigzag で運ばれること",
  );

  const delta2 = encodeDeltaObject(makeChunk(12, 7000n), delta1.nextState, trackInfo);
  assert.deepEqual(
    expectChunkObject(delta2.object).header.fields,
    [],
    "step が変わらないので ID 20 を出さないこと",
  );
  assertBytesEqual(
    encodeObject(delta2.object),
    [0x03, 0x00, ...repeatedByte(0xab, 10)],
    "step も他 field も変わらない delta は properties_length 0 になること",
  );

  const delta3 = encodeDeltaObject(makeChunk(10, 8000n), delta2.nextState, trackInfo);
  assert.deepEqual(
    expectChunkObject(delta3.object).header.fields,
    [signedScalarField(LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, -3n)],
    "seq 12 → 10 の step -2 は前の step 1 からの差分 -3 になること",
  );
  assertBytesEqual(
    encodeObject(delta3.object),
    [0x03, 0x02, 0x14, 0x05, ...repeatedByte(0xab, 10)],
    "負の step 差分が zigzag(-3) = 5 で運ばれること",
  );

  const delta4 = encodeDeltaObject(makeChunk(11, 9000n), delta3.nextState, trackInfo);
  assert.deepEqual(
    expectChunkObject(delta4.object).header.fields,
    [signedScalarField(LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, 3n)],
    "step -2 → 1 の差分 +3 になること",
  );
  assertBytesEqual(
    encodeObject(delta4.object),
    [0x03, 0x02, 0x14, 0x06, ...repeatedByte(0xab, 10)],
    "正の step 差分が zigzag(3) = 6 で運ばれること",
  );

  const expectedChunks = [
    makeChunk(10, 5000n),
    makeChunk(11, 6000n),
    makeChunk(12, 7000n),
    makeChunk(10, 8000n),
    makeChunk(11, 9000n),
  ];
  const fullBytes = encodeObject(fullResult.object);
  const decodedFull = decodeObject(fullBytes, new GroupState(), trackInfo);
  assert.deepEqual(
    expectChunk(decodedFull),
    expectedChunks[0],
    "full chunk の sequence number と BMDT",
  );
  let decodeState = decodedFull.nextState;
  const deltaResults = [delta1, delta2, delta3, delta4];
  for (const [index, deltaResult] of deltaResults.entries()) {
    const decoded = decodeObject(encodeObject(deltaResult.object), decodeState, trackInfo);
    assert.deepEqual(
      expectChunk(decoded),
      expectedChunks[index + 1],
      `step の変化 ${index + 1} を適用した delta chunk を往復できること`,
    );
    decodeState = decoded.nextState;
  }
});

// §12.3 / §18: sequence_number = (previous + step) mod 2^32 なので、0xFFFFFFFF から
// 0 へ wrap する delta の step は +1 になる。
test("encodeDeltaObject represents a sequence number wrap as a signed step of +1", () => {
  const trackInfo = audioTrackInfo();
  const beforeWrap = audioChunk([10], [1024]);
  beforeWrap.sequenceNumber = 0xffff_ffff;
  beforeWrap.baseMediaDecodeTime = 0n;
  const fullResult = encodeFullObject(beforeWrap, new GroupState(), trackInfo);

  const afterWrap = audioChunk([10], [1024]);
  afterWrap.sequenceNumber = 0;
  afterWrap.baseMediaDecodeTime = 1024n;
  const deltaResult = encodeDeltaObject(afterWrap, fullResult.nextState, trackInfo);
  assert.deepEqual(
    expectChunkObject(deltaResult.object).header.fields,
    [signedScalarField(LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, 1n)],
    "0xFFFFFFFF → 0 の step が +1 になること",
  );
  const deltaBytes = encodeObject(deltaResult.object);
  assertBytesEqual(
    deltaBytes,
    [0x03, 0x02, 0x14, 0x02, ...repeatedByte(0xab, 10)],
    "wrap 時の step 差分の bytes",
  );

  const decodedFull = decodeObject(encodeObject(fullResult.object), new GroupState(), trackInfo);
  assert.equal(
    expectChunk(decodedFull).sequenceNumber,
    0xffff_ffff,
    "full の sequence number が最大値であること",
  );
  const decodedAfterWrap = decodeChunk(deltaBytes, decodedFull.nextState, trackInfo);
  assert.deepEqual(decodedAfterWrap, afterWrap, "wrap した sequence number を往復できること");
});

// ─── encoder の state 更新と不変性 ─────────────────────────────────────────

// 設計方針: encodeFullObject / encodeDeltaObject は入力 state を変更せず、成功時の
// 次の状態を nextState で返す。nextState の sequenceNumber / step / BMDT /
// previous durations は、それを次の encodeDeltaObject に渡したときの ID 20 と
// BMDT の導出、および decode 結果から間接的に確認する。
test("encodeFullObject and encodeDeltaObject advance nextState without mutating the input", () => {
  const trackInfo = audioTrackInfo();
  const initialState = new GroupState();
  assert.isFalse(initialState.hasReference(), "新しい GroupState は参照を持たないこと");

  const chunk0 = audioChunk([10, 20], [1024, 1024]);
  const fullResult = encodeFullObject(chunk0, initialState, trackInfo);
  assert.isFalse(initialState.hasReference(), "full の encode は入力 state を変更しないこと");
  assert.isTrue(fullResult.nextState.hasReference(), "full の nextState は参照を確立すること");
  assert.equal(
    expectChunkObject(fullResult.object).header.kind,
    "full",
    "full の結果は full header の Object であること",
  );
  const fullBytes = encodeObject(fullResult.object);
  const repeatedFull = encodeFullObject(chunk0, initialState, trackInfo);
  assertBytesEqual(
    encodeObject(repeatedFull.object),
    Array.from(fullBytes),
    "同じ入力 state からは同じ full bytes が得られること",
  );
  assert.isFalse(initialState.hasReference(), "full を繰り返しても入力 state は変更されないこと");

  const stateAfterFull = fullResult.nextState;
  const chunk1 = audioChunk([20, 10], [1024, 1024]);
  chunk1.baseMediaDecodeTime = 2048n;
  chunk1.sequenceNumber = 1;
  const delta1 = encodeDeltaObject(chunk1, stateAfterFull, trackInfo);
  const delta1Bytes = encodeObject(delta1.object);
  assert.deepEqual(
    expectChunkObject(delta1.object).header.fields,
    [
      signedListField(LocmafFieldId.TRUN_SAMPLE_SIZES, [10n]),
      signedScalarField(LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, 1n),
    ],
    "full の次の delta は size の差分と sequence step だけを持つこと",
  );
  // ID 1 = signedList [10] (zigzag(10) = 0x14)、ID 20 = signedScalar 1 (zigzag(1) = 0x02)
  assertBytesEqual(
    delta1Bytes,
    [0x03, 0x05, 0x01, 0x01, 0x14, 0x14, 0x02, ...repeatedByte(0xab, 30)],
    "delta1 の bytes",
  );
  const repeatedDelta = encodeDeltaObject(chunk1, stateAfterFull, trackInfo);
  assertBytesEqual(
    encodeObject(repeatedDelta.object),
    Array.from(delta1Bytes),
    "同じ state からは同じ delta bytes が得られること",
  );

  // stateAfterFull は delta1 で進んでいないため、delta1 の次の BMDT 4096 は
  // 導出値 0 + 1024 + 1024 = 2048 と一致せず拒否される。
  const chunk2 = audioChunk([20, 10], [1024, 1024]);
  chunk2.baseMediaDecodeTime = 4096n;
  chunk2.sequenceNumber = 2;
  expectLocmafError(
    () => encodeDeltaObject(chunk2, stateAfterFull, trackInfo),
    "進んでいない state では次の BMDT を符号化できないこと",
  );

  // delta1.nextState なら BMDT 2048 + 2048 = 4096 で符号化でき、step も 1 のままなので
  // field の変化が無い空の delta になる。
  const delta2 = encodeDeltaObject(chunk2, delta1.nextState, trackInfo);
  assert.deepEqual(
    expectChunkObject(delta2.object).header.fields,
    [],
    "step も sizes も変わらないので delta は空であること",
  );
  const delta2Bytes = encodeObject(delta2.object);
  assertBytesEqual(
    delta2Bytes,
    [0x03, 0x00, ...repeatedByte(0xab, 30)],
    "nextState から導出した BMDT と step で空の delta になること",
  );

  const decodedFull = decodeObject(fullBytes, new GroupState(), trackInfo);
  assert.deepEqual(expectChunk(decodedFull), chunk0, "full を decode すると元の chunk になること");
  const decoded1 = decodeObject(delta1Bytes, decodedFull.nextState, trackInfo);
  assert.deepEqual(expectChunk(decoded1), chunk1, "delta1 を decode すると元の chunk になること");
  const decoded2 = decodeObject(delta2Bytes, decoded1.nextState, trackInfo);
  assert.deepEqual(expectChunk(decoded2), chunk2, "delta2 を decode すると元の chunk になること");
});

// §12.2: delta の BMDT は直前の chunk の effective な duration の合計から導出する。
// duration が変わった delta の nextState は、その新しい duration を次の BMDT 導出に使う。
test("encodeDeltaObject derives the next BMDT from the durations of the just-encoded chunk", () => {
  const trackInfo = audioTrackInfo();
  const first = audioChunk([10, 20], [100, 200]);
  const fullResult = encodeFullObject(first, new GroupState(), trackInfo);

  const unchanged = audioChunk([10, 20], [100, 200]);
  unchanged.baseMediaDecodeTime = 300n;
  const unchangedDelta = encodeDeltaObject(unchanged, fullResult.nextState, trackInfo);
  assertBytesEqual(
    encodeObject(unchangedDelta.object),
    [0x03, 0x00, ...repeatedByte(0xab, 30)],
    "full と effective 値が同じ delta は properties_length 0 になること",
  );

  const shorterDurations = audioChunk([10, 20], [50, 50]);
  shorterDurations.baseMediaDecodeTime = 600n;
  const durationDelta = encodeDeltaObject(shorterDurations, unchangedDelta.nextState, trackInfo);
  assert.deepEqual(
    expectChunkObject(durationDelta.object).header.fields,
    [
      signedScalarField(LocmafFieldId.TFHD_DEFAULT_SAMPLE_DURATION, 50n),
      unsignedListField(LocmafFieldId.DELTA_DELETED_LOCMAF_IDS, [3n]),
    ],
    "uniform になった duration の ID 4 追加と、ID 3 の削除を持つこと",
  );
  const durationDeltaBytes = encodeObject(durationDelta.object);
  assertBytesEqual(
    durationDeltaBytes,
    [0x03, 0x05, 0x04, 0x64, 0x1b, 0x01, 0x03, ...repeatedByte(0xab, 30)],
    "duration の差分と削除 marker の bytes",
  );

  // BMDT 700 は直前の delta の BMDT 600 と、その chunk の duration 50 + 50 から導出される。
  const next = audioChunk([10, 20], [50, 50]);
  next.baseMediaDecodeTime = 700n;
  const nextDelta = encodeDeltaObject(next, durationDelta.nextState, trackInfo);
  assert.deepEqual(
    expectChunkObject(nextDelta.object).header.fields,
    [],
    "BMDT 700 は 600 + 50 + 50 から導出され、field の変化は無いこと",
  );
  const nextDeltaBytes = encodeObject(nextDelta.object);
  assertBytesEqual(
    nextDeltaBytes,
    [0x03, 0x00, ...repeatedByte(0xab, 30)],
    "更新された previous durations から次の BMDT を導出できること",
  );

  const decodedFull = decodeObject(encodeObject(fullResult.object), new GroupState(), trackInfo);
  assert.deepEqual(expectChunk(decodedFull), first, "full chunk を往復できること");
  const decodedUnchanged = decodeObject(
    encodeObject(unchangedDelta.object),
    decodedFull.nextState,
    trackInfo,
  );
  assert.deepEqual(expectChunk(decodedUnchanged), unchanged, "空の delta を往復できること");
  const decodedShorter = decodeObject(durationDeltaBytes, decodedUnchanged.nextState, trackInfo);
  assert.deepEqual(
    expectChunk(decodedShorter),
    shorterDurations,
    "duration 変更の delta を往復できること",
  );
  const decodedNext = decodeObject(nextDeltaBytes, decodedShorter.nextState, trackInfo);
  assert.deepEqual(
    expectChunk(decodedNext),
    next,
    "更新後の duration を使う delta を往復できること",
  );
});

// §7.1 / §12.2 / §15.9: delta は参照状態が無ければ拒否し、BMDT が導出値と一致しない
// タイムラインの不連続では full header で再アンカーする。full は step を 0 に戻す。
test("encodeDeltaObject requires a reference and encodeFullObject re-anchors the group", () => {
  const trackInfo = audioTrackInfo();
  const chunk0 = audioChunk([10, 20], [1024, 1024]);
  const emptyState = new GroupState();
  expectLocmafError(
    () => encodeDeltaObject(chunk0, emptyState, trackInfo),
    "参照の無い GroupState で delta を符号化すると拒否されること",
  );
  assert.isFalse(emptyState.hasReference(), "参照なしの delta 失敗後も state は空のままであること");

  const fullResult = encodeFullObject(chunk0, emptyState, trackInfo);
  assert.isFalse(emptyState.hasReference(), "full の encode は入力 state を変更しないこと");
  const stateAfterFull = fullResult.nextState;
  const chunk1 = audioChunk([10, 20], [1024, 1024]);
  chunk1.baseMediaDecodeTime = 2048n;
  chunk1.sequenceNumber = 1;
  const delta1 = encodeDeltaObject(chunk1, stateAfterFull, trackInfo);
  assertBytesEqual(
    encodeObject(delta1.object),
    [0x03, 0x02, 0x14, 0x02, ...repeatedByte(0xab, 30)],
    "full の直後の delta は step +1 だけを運ぶこと",
  );
  const stateAfterDelta = delta1.nextState;

  // 導出値は 2048 + 1024 + 1024 = 4096 なので、4097 の delta は受け付けない。
  const discontinuousChunk = audioChunk([10, 20], [1024, 1024]);
  discontinuousChunk.baseMediaDecodeTime = 4097n;
  discontinuousChunk.sequenceNumber = 2;
  expectLocmafError(
    () => encodeDeltaObject(discontinuousChunk, stateAfterDelta, trackInfo),
    "BMDT が前の chunk から導出した値と一致しない delta を拒否すること",
  );
  assert.isTrue(stateAfterDelta.hasReference(), "失敗しても state は参照を保持すること");

  // stateAfterDelta は step 1 を持つが、full で再アンカーすると step は 0 に戻る。
  const reanchorChunk = audioChunk([100], [500]);
  reanchorChunk.baseMediaDecodeTime = 5000n;
  reanchorChunk.sequenceNumber = 7;
  reanchorChunk.sampleDescriptionIndex = 2;
  const reanchorResult = encodeFullObject(reanchorChunk, stateAfterDelta, trackInfo);
  const reanchorObject = expectChunkObject(reanchorResult.object);
  assert.equal(reanchorObject.header.kind, "full", "再アンカーは full header であること");
  assert.deepEqual(
    reanchorObject.header.fields,
    [
      scalarField(LocmafFieldId.TFHD_SAMPLE_DESCRIPTION_INDEX, 2n),
      scalarField(LocmafFieldId.TFHD_DEFAULT_SAMPLE_DURATION, 500n),
      scalarField(LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 5000n),
      scalarField(LocmafFieldId.TRUN_SAMPLE_COUNT, 1n),
      scalarField(LocmafFieldId.MFHD_SEQUENCE_NUMBER, 7n),
    ],
    "再アンカーの full は ID 2 / ID 4 / ID 10 / ID 14 / ID 18 を絶対値で持つこと",
  );
  const reanchorBytes = encodeObject(reanchorResult.object);
  const reanchorExpected = [
    0x02,
    0x0c,
    0x02,
    0x02,
    0x04,
    0x81,
    0xf4,
    0x0a,
    0x93,
    0x88,
    0x0e,
    0x01,
    0x12,
    0x07,
    ...repeatedByte(0xab, 100),
  ];
  assertBytesEqual(reanchorBytes, reanchorExpected, "再アンカーの full header の bytes");
  const decodedReanchor = decodeObject(reanchorBytes, new GroupState(), trackInfo);
  assert.deepEqual(
    expectChunk(decodedReanchor),
    reanchorChunk,
    "再アンカーの full を往復できること",
  );

  const chunkAfterReanchor = audioChunk([100], [500]);
  chunkAfterReanchor.baseMediaDecodeTime = 5500n;
  chunkAfterReanchor.sequenceNumber = 8;
  chunkAfterReanchor.sampleDescriptionIndex = 2;
  const deltaAfterReanchor = encodeDeltaObject(
    chunkAfterReanchor,
    reanchorResult.nextState,
    trackInfo,
  );
  assert.deepEqual(
    expectChunkObject(deltaAfterReanchor.object).header.fields,
    [signedScalarField(LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, 1n)],
    "full 後の step は 0 に戻り、seq 7 → 8 の step 1 が ID 20 の差分 +1 になること",
  );
  const deltaAfterBytes = encodeObject(deltaAfterReanchor.object);
  assertBytesEqual(
    deltaAfterBytes,
    [0x03, 0x02, 0x14, 0x02, ...repeatedByte(0xab, 100)],
    "再アンカー後の delta の bytes",
  );
  const decodedAfter = decodeChunk(deltaAfterBytes, decodedReanchor.nextState, trackInfo);
  assert.deepEqual(decodedAfter, chunkAfterReanchor, "再アンカー後の delta を往復できること");
});

// §18: 不正な chunk と BMDT 不一致の delta は LocmafError になり、失敗した encode は
// 入力 state を部分的にも更新しない。失敗後に同じ state で有効な delta を符号化できる。
test("encodeFullObject and encodeDeltaObject reject invalid chunks without mutating state", () => {
  const trackInfo = audioTrackInfo();
  const initialChunk = audioChunk([10, 20], [1024, 1024]);
  const fullResult = encodeFullObject(initialChunk, new GroupState(), trackInfo);
  const stateAfterFull = fullResult.nextState;

  // durations の長さが sample_count と違う chunk
  const mismatchedDurations = audioChunk([10, 20], [1024, 1024]);
  mismatchedDurations.sampleDurations = [1024];
  // sample size の合計が mdat payload 長と違う chunk
  const mismatchedPayload = audioChunk([10, 20], [1024, 1024]);
  mismatchedPayload.mdatPayload = new Uint8Array(20);
  // n == 0 なのに mdat payload が空でない chunk
  const eventOnlyWithPayload = chunkWithPayload([], [], 0);
  eventOnlyWithPayload.mdatPayload = new Uint8Array([0xab]);
  // 防御的上限 65,536 を超える sample_count
  const excessiveSamples = audioChunk([], []);
  excessiveSamples.sampleCount = 65_537;

  const invalidChunks = [
    mismatchedDurations,
    mismatchedPayload,
    eventOnlyWithPayload,
    excessiveSamples,
  ];
  for (const invalidChunk of invalidChunks) {
    expectLocmafError(
      () => encodeFullObject(invalidChunk, stateAfterFull, trackInfo),
      "不正な chunk の full encode を拒否すること",
    );
    expectLocmafError(
      () => encodeDeltaObject(invalidChunk, stateAfterFull, trackInfo),
      "不正な chunk の delta encode を拒否すること",
    );
  }

  // BMDT が導出値 0 + 1024 + 1024 = 2048 と一致しない chunk
  const discontinuousChunk = audioChunk([10, 20], [1024, 1024]);
  discontinuousChunk.baseMediaDecodeTime = 2049n;
  discontinuousChunk.sequenceNumber = 1;
  expectLocmafError(
    () => encodeDeltaObject(discontinuousChunk, stateAfterFull, trackInfo),
    "BMDT が導出値と一致しない delta を拒否すること",
  );

  // 失敗後も stateAfterFull は元の状態のまま使える。
  const validNext = audioChunk([10, 20], [1024, 1024]);
  validNext.baseMediaDecodeTime = 2048n;
  validNext.sequenceNumber = 1;
  const deltaResult = encodeDeltaObject(validNext, stateAfterFull, trackInfo);
  const deltaBytes = encodeObject(deltaResult.object);
  assertBytesEqual(
    deltaBytes,
    [0x03, 0x02, 0x14, 0x02, ...repeatedByte(0xab, 30)],
    "失敗後に同じ state から符号化した delta の bytes",
  );
  const decodedFull = decodeObject(encodeObject(fullResult.object), new GroupState(), trackInfo);
  const decodedNext = decodeObject(deltaBytes, decodedFull.nextState, trackInfo);
  assert.deepEqual(
    expectChunk(decodedNext),
    validNext,
    "失敗後に符号化した delta が正しく decode できること",
  );
});

// 設計方針: CmafTrackInfo や GroupState のローカルな誤用は LocmafError であり、
// 受信した Object の不正 (ProtocolViolationError) と区別する。
test("encodeFullObject and encodeDeltaObject reject invalid GroupState and CmafTrackInfo", () => {
  const trackInfo = audioTrackInfo();
  const validChunk = audioChunk([1], [1024]);
  const validState = encodeFullObject(validChunk, new GroupState(), trackInfo).nextState;
  const invalidState = {} as unknown as GroupState;
  expectLocmafError(
    () => encodeFullObject(validChunk, invalidState, trackInfo),
    "GroupState でない state を full encode に渡すと拒否されること",
  );
  expectLocmafError(
    () => encodeDeltaObject(validChunk, invalidState, trackInfo),
    "GroupState でない state を delta encode に渡すと拒否されること",
  );

  const invalidTrackInfos: CmafTrackInfo[] = [
    { ...trackInfo, trackId: -1 },
    { ...trackInfo, trackId: 0x1_0000_0000 },
    { ...trackInfo, timescale: 0 },
    {
      ...trackInfo,
      trex: { ...trackInfo.trex, defaultSampleDuration: 1.5 },
    },
    {
      ...protectedAudioTrackInfo(8),
      tenc: { defaultIsProtected: true, defaultPerSampleIvSize: 256 },
    },
  ];
  for (const invalidTrackInfo of invalidTrackInfos) {
    expectLocmafError(
      () => encodeFullObject(validChunk, new GroupState(), invalidTrackInfo),
      "不正な CmafTrackInfo の full encode を拒否すること",
    );
    expectLocmafError(
      () => encodeDeltaObject(validChunk, validState, invalidTrackInfo),
      "不正な CmafTrackInfo の delta encode を拒否すること",
    );
  }

  // 誤用の失敗後も有効な state と trackInfo では符号化できる。
  const nextChunk = audioChunk([1], [1024]);
  nextChunk.baseMediaDecodeTime = 1024n;
  const deltaResult = encodeDeltaObject(nextChunk, validState, trackInfo);
  assert.equal(
    expectChunkObject(deltaResult.object).header.kind,
    "delta",
    "有効な入力では delta を符号化できること",
  );
  assertBytesEqual(
    encodeObject(deltaResult.object),
    [0x03, 0x00, ...repeatedByte(0xab, 1)],
    "同じ effective 値の delta は properties_length 0 になること",
  );
});

// ─── encodeObject (§7 / §8 / §9 / §15.9) ───────────────────────────────────

// §9.1 / §9.4: rawBoxes は element_type 4 と boxes そのもののバイト列になり、
// decode すると boxes が verbatim に戻り、chunk と参照状態を持たない。
test("encodeObject encodes rawBoxes with element_type 4 and verbatim boxes", () => {
  const trackInfo = audioTrackInfo();
  const boxes = [...isoBox("ftyp", [0x01, 0x02, 0x03, 0x04]), ...isoBox("emsg", [])];
  const object = rawBoxesObject(boxes);
  const payload = encodeObject(object);
  assertBytesEqual(
    payload,
    rawBoxesElement(boxes),
    "rawBoxes は element_type 4 と boxes そのものであること",
  );

  const decoded = decodeObject(payload, new GroupState(), trackInfo);
  const decodedObject = expectRawBoxesObject(decoded.object);
  assert.deepEqual(decodedObject.rawBoxes, object.rawBoxes, "boxes が verbatim に往復すること");
  assert.isNull(decoded.chunk, "rawBoxes は chunk を返さないこと");
  assert.isFalse(decoded.nextState.hasReference(), "rawBoxes は参照状態を破棄すること");
});

// §9.1 / §9.4 / §18: rawBoxes は 1 つ以上の完全な ISO BMFF box であり、各 box の size は
// 8 以上、size escape (0 / 1) を使わず、合計が boxes の長さと一致する。uuid box は
// 16 バイトの usertype を payload の先頭に持つ。
test("encodeObject rejects invalid rawBoxes with LocmafError", () => {
  const invalidRawBoxesCases: Array<{ description: string; rawBoxes: Uint8Array }> = [
    {
      description: "空の rawBoxes",
      rawBoxes: new Uint8Array([]),
    },
    {
      description: "size が 8 未満の box",
      rawBoxes: new Uint8Array([0x00, 0x00, 0x00, 0x04, ...fourCc("ftyp")]),
    },
    {
      description: "size 0 の size escape",
      rawBoxes: new Uint8Array([0x00, 0x00, 0x00, 0x00, ...fourCc("ftyp")]),
    },
    {
      description: "size 1 の size escape",
      rawBoxes: new Uint8Array([0x00, 0x00, 0x00, 0x01, ...fourCc("ftyp")]),
    },
    {
      description: "宣言長が実データを超える box",
      rawBoxes: new Uint8Array([0x00, 0x00, 0x00, 0x10, ...fourCc("ftyp")]),
    },
    {
      description: "usertype が 15 バイトの uuid box",
      rawBoxes: new Uint8Array(
        isoBox(
          "uuid",
          Array.from({ length: 15 }, () => 0),
        ),
      ),
    },
  ];
  for (const invalid of invalidRawBoxesCases) {
    expectLocmafError(
      () => encodeObject({ kind: "rawBoxes", rawBoxes: invalid.rawBoxes }),
      `${invalid.description} を拒否すること`,
    );
  }

  const validUuid = new Uint8Array(
    isoBox(
      "uuid",
      Array.from({ length: 16 }, () => 0),
    ),
  );
  assert.doesNotThrow(
    () => encodeObject({ kind: "rawBoxes", rawBoxes: validUuid }),
    "16 バイトの usertype を持つ uuid box は受理すること",
  );
});

// §7.1 / §7.2 / §15.9: moof を持つ Object は genBox 列、locmafHeader、mdat の順に書く。
// header の field は入力順に関係なく ID 昇順に並べ、properties_length と vi64 を
// 最短形に再計算する。delta header でも同じ規則を適用する。
test("encodeObject writes genBoxes, canonical headers, and mdat in that order", () => {
  const trackInfo = audioTrackInfo();
  const genBoxes = [genBox("styp", [0x00, 0x00, 0x00, 0x00]), genBox("emsg", [0x01, 0x02, 0x03])];
  const header: LocmafHeader = {
    kind: "full",
    fields: [
      scalarField(LocmafFieldId.TRUN_SAMPLE_COUNT, 2n),
      scalarField(LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 0n),
      unsignedListField(LocmafFieldId.TRUN_SAMPLE_SIZES, [100n]),
    ],
  };
  const object = chunkObject(header, genBoxes, new Uint8Array(repeatedByte(0xab, 220)));
  const expected = [
    ...genBoxElement("styp", [0x00, 0x00, 0x00, 0x00]),
    ...genBoxElement("emsg", [0x01, 0x02, 0x03]),
    ...fullHeaderElement([0x01, 0x01, 0x64, 0x0a, 0x00, 0x0e, 0x02]),
    ...repeatedByte(0xab, 220),
  ];
  const bytes = encodeObject(object);
  assertBytesEqual(
    bytes,
    expected,
    "genBox 列 → locmafHeader → mdat の順に並び、field は ID 昇順に再計算されること",
  );

  const decodedChunk = decodeChunk(bytes, new GroupState(), trackInfo);
  const expectedChunk = audioChunk([100, 120], [1024, 1024]);
  expectedChunk.genBoxes = genBoxes;
  assert.deepEqual(decodedChunk, expectedChunk, "genBox の順序を保って decode できること");

  const deltaHeader: LocmafHeader = {
    kind: "delta",
    fields: [
      signedScalarField(LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, 1n),
      signedListField(LocmafFieldId.TRUN_SAMPLE_SIZES, [100n]),
    ],
  };
  const deltaObject = chunkObject(deltaHeader, [], new Uint8Array(repeatedByte(0xab, 10)));
  assertBytesEqual(
    encodeObject(deltaObject),
    [0x03, 0x06, 0x01, 0x02, 0x80, 0xc8, 0x14, 0x02, ...repeatedByte(0xab, 10)],
    "delta header でも field ID 昇順と zigzag が適用されること",
  );
});

// §8.1 / §8.3 / §18: genBox の box_name は 4 バイトの FourCC で、uuid box は payload の
// 先頭に 16 バイトの usertype を持つ。空 payload の box (box_size = 4) は有効。
test("encodeObject rejects invalid genBoxes with LocmafError", () => {
  const validHeader: LocmafHeader = {
    kind: "full",
    fields: [
      scalarField(LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 0n),
      scalarField(LocmafFieldId.TRUN_SAMPLE_COUNT, 0n),
    ],
  };
  const invalidGenBoxes: LocmafGenBox[] = [
    genBox("st", []),
    genBox("stypx", []),
    genBox("a\u0100bc", []),
    genBox(
      "uuid",
      Array.from({ length: 15 }, () => 0),
    ),
  ];
  for (const invalidGenBox of invalidGenBoxes) {
    expectLocmafError(
      () => encodeObject(chunkObject(validHeader, [invalidGenBox], new Uint8Array())),
      `不正な genBox '${invalidGenBox.boxName}' を拒否すること`,
    );
  }

  const validGenBoxes = [
    genBox("emsg", []),
    genBox(
      "uuid",
      Array.from({ length: 16 }, () => 0),
    ),
  ];
  assert.doesNotThrow(
    () => encodeObject(chunkObject(validHeader, validGenBoxes, new Uint8Array())),
    "box_size 4 の genBox と 16 バイト usertype の uuid genBox は受理すること",
  );
});

// §7.3: ID 10 / ID 18 は full header だけに、ID 20 / ID 27 は delta header だけに
// 現れる。違反はエンコーダの誤用として LocmafError にする。
test("encodeObject rejects fields that are not allowed in the header kind", () => {
  const fullBase = [
    scalarField(LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 0n),
    scalarField(LocmafFieldId.TRUN_SAMPLE_COUNT, 1n),
  ];
  const cases: Array<{ description: string; header: LocmafHeader; fieldId: string }> = [
    {
      description: "full header の ID 20",
      header: {
        kind: "full",
        fields: [...fullBase, scalarField(LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, 2n)],
      },
      fieldId: "20",
    },
    {
      description: "full header の ID 27",
      header: {
        kind: "full",
        fields: [...fullBase, unsignedListField(LocmafFieldId.DELTA_DELETED_LOCMAF_IDS, [12n])],
      },
      fieldId: "27",
    },
    {
      description: "delta header の ID 10",
      header: {
        kind: "delta",
        fields: [signedScalarField(LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 0n)],
      },
      fieldId: "10",
    },
    {
      description: "delta header の ID 18",
      header: {
        kind: "delta",
        fields: [signedScalarField(LocmafFieldId.MFHD_SEQUENCE_NUMBER, 1n)],
      },
      fieldId: "18",
    },
  ];
  for (const { description, header, fieldId } of cases) {
    const error = expectLocmafError(
      () => encodeObject(chunkObject(header, [], new Uint8Array())),
      `${description} を拒否すること`,
    );
    assert.include(error.message, fieldId, `エラーメッセージに field ID ${fieldId} を含めること`);
  }
});

// §7.3: 偶数 ID は scalar (full) / signedScalar (delta)、奇数 ID は長さ付き bytes か
// vi64 リストであり、ID 5 は signedList、ID 9 は bytes、ID 27 は unsignedList に限る。
test("encodeObject rejects field values whose kind does not match the field ID", () => {
  const fullBase = [
    scalarField(LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 0n),
    scalarField(LocmafFieldId.TRUN_SAMPLE_COUNT, 1n),
  ];
  const invalidHeaders: Array<{ description: string; header: LocmafHeader }> = [
    {
      description: "full header の偶数 ID 2 に signedScalar",
      header: {
        kind: "full",
        fields: [...fullBase, signedScalarField(LocmafFieldId.TFHD_SAMPLE_DESCRIPTION_INDEX, 1n)],
      },
    },
    {
      description: "full header の奇数 ID 1 に scalar",
      header: {
        kind: "full",
        fields: [...fullBase, scalarField(LocmafFieldId.TRUN_SAMPLE_SIZES, 100n)],
      },
    },
    {
      description: "full header の ID 5 に unsignedList",
      header: {
        kind: "full",
        fields: [
          ...fullBase,
          unsignedListField(LocmafFieldId.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS, [1n, 0n]),
        ],
      },
    },
    {
      description: "full header の ID 9 に signedList",
      header: {
        kind: "full",
        fields: [...fullBase, signedListField(LocmafFieldId.SENC_INITIALIZATION_VECTOR, [1n])],
      },
    },
    {
      description: "full header の ID 9 に unsignedList",
      header: {
        kind: "full",
        fields: [...fullBase, unsignedListField(LocmafFieldId.SENC_INITIALIZATION_VECTOR, [1n])],
      },
    },
    {
      description: "full header の奇数 ID 1 に bytes",
      header: {
        kind: "full",
        fields: [...fullBase, bytesField(LocmafFieldId.TRUN_SAMPLE_SIZES, [0xaa])],
      },
    },
    {
      description: "delta header の偶数 ID 4 に scalar",
      header: {
        kind: "delta",
        fields: [scalarField(LocmafFieldId.TFHD_DEFAULT_SAMPLE_DURATION, 1n)],
      },
    },
    {
      description: "delta header の偶数 ID 4 に unsignedList",
      header: {
        kind: "delta",
        fields: [unsignedListField(LocmafFieldId.TFHD_DEFAULT_SAMPLE_DURATION, [1n])],
      },
    },
    {
      description: "delta header の ID 27 に signedList",
      header: {
        kind: "delta",
        fields: [signedListField(LocmafFieldId.DELTA_DELETED_LOCMAF_IDS, [12n])],
      },
    },
    {
      description: "delta header の ID 20 に scalar",
      header: {
        kind: "delta",
        fields: [scalarField(LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, 1n)],
      },
    },
    {
      description: "delta header の ID 9 に signedScalar",
      header: {
        kind: "delta",
        fields: [signedScalarField(LocmafFieldId.SENC_INITIALIZATION_VECTOR, 1n)],
      },
    },
  ];
  for (const { description, header } of invalidHeaders) {
    expectLocmafError(
      () => encodeObject(chunkObject(header, [], new Uint8Array())),
      `${description} を拒否すること`,
    );
  }
});

// §10.1 / §10.2 / §10.3 / §7.3: field の値域は wire の型で決まる。full header の
// 絶対値は u32 / u64 / u8 / i32 / u16、delta header の差分は int64 である。
test("encodeObject rejects field values outside the range of their wire type", () => {
  const fullBase = [
    scalarField(LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 0n),
    scalarField(LocmafFieldId.TRUN_SAMPLE_COUNT, 1n),
  ];
  const invalidHeaders: Array<{ description: string; header: LocmafHeader }> = [
    {
      description: "full header の ID 18 が u32 を超える",
      header: {
        kind: "full",
        fields: [...fullBase, scalarField(LocmafFieldId.MFHD_SEQUENCE_NUMBER, 0x1_0000_0000n)],
      },
    },
    {
      description: "full header の ID 2 が負",
      header: {
        kind: "full",
        fields: [...fullBase, scalarField(LocmafFieldId.TFHD_SAMPLE_DESCRIPTION_INDEX, -1n)],
      },
    },
    {
      description: "full header の ID 16 が u8 を超える",
      header: {
        kind: "full",
        fields: [...fullBase, scalarField(LocmafFieldId.SENC_PER_SAMPLE_IV_SIZE, 256n)],
      },
    },
    {
      description: "full header の ID 10 が u64 を超える",
      header: {
        kind: "full",
        fields: [
          scalarField(LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 0x1_0000_0000_0000_0000n),
          scalarField(LocmafFieldId.TRUN_SAMPLE_COUNT, 1n),
        ],
      },
    },
    {
      description: "full header の ID 1 の要素が u32 を超える",
      header: {
        kind: "full",
        fields: [...fullBase, unsignedListField(LocmafFieldId.TRUN_SAMPLE_SIZES, [0x1_0000_0000n])],
      },
    },
    {
      description: "full header の ID 1 の要素が負",
      header: {
        kind: "full",
        fields: [...fullBase, unsignedListField(LocmafFieldId.TRUN_SAMPLE_SIZES, [-1n])],
      },
    },
    {
      description: "full header の ID 11 の要素が u16 を超える",
      header: {
        kind: "full",
        fields: [...fullBase, unsignedListField(LocmafFieldId.SENC_SUBSAMPLE_COUNT, [0x1_0000n])],
      },
    },
    {
      description: "full header の ID 5 の要素が i32 を超える",
      header: {
        kind: "full",
        fields: [
          ...fullBase,
          signedListField(LocmafFieldId.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS, [0x8000_0000n]),
        ],
      },
    },
    {
      description: "full header の ID 5 の要素が i32 未満",
      header: {
        kind: "full",
        fields: [
          ...fullBase,
          signedListField(LocmafFieldId.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS, [-0x8000_0001n]),
        ],
      },
    },
    {
      description: "delta header の ID 4 の差分が int64 を超える",
      header: {
        kind: "delta",
        fields: [
          signedScalarField(LocmafFieldId.TFHD_DEFAULT_SAMPLE_DURATION, 0x8000_0000_0000_0000n),
        ],
      },
    },
    {
      description: "delta header の ID 4 の差分が int64 未満",
      header: {
        kind: "delta",
        fields: [
          signedScalarField(LocmafFieldId.TFHD_DEFAULT_SAMPLE_DURATION, -0x8000_0000_0000_0001n),
        ],
      },
    },
    {
      description: "delta header の ID 1 の差分が int64 を超える",
      header: {
        kind: "delta",
        fields: [signedListField(LocmafFieldId.TRUN_SAMPLE_SIZES, [0x8000_0000_0000_0000n])],
      },
    },
    {
      description: "delta header の ID 27 の要素が負",
      header: {
        kind: "delta",
        fields: [unsignedListField(LocmafFieldId.DELTA_DELETED_LOCMAF_IDS, [-1n])],
      },
    },
    {
      description: "full header の未知の偶数 ID 30 が負",
      header: {
        kind: "full",
        fields: [...fullBase, scalarField(30n, -1n)],
      },
    },
    {
      description: "full header の未知の奇数 ID 31 の unsignedList が負",
      header: {
        kind: "full",
        fields: [...fullBase, unsignedListField(31n, [-1n])],
      },
    },
  ];
  for (const { description, header } of invalidHeaders) {
    expectLocmafError(
      () => encodeObject(chunkObject(header, [], new Uint8Array())),
      `${description} を拒否すること`,
    );
  }
});

// §7.3: 同じ field ID が 1 つの property block に 2 回現れてはならない。未知の
// field ID の重複も同じ規則で拒否する。
test("encodeObject rejects duplicate field IDs in full and delta headers", () => {
  const duplicateFull: LocmafHeader = {
    kind: "full",
    fields: [
      scalarField(LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 0n),
      scalarField(LocmafFieldId.TRUN_SAMPLE_COUNT, 1n),
      scalarField(LocmafFieldId.TRUN_SAMPLE_COUNT, 2n),
    ],
  };
  const fullError = expectLocmafError(
    () => encodeObject(chunkObject(duplicateFull, [], new Uint8Array())),
    "full header の ID 14 の重複を拒否すること",
  );
  assert.include(fullError.message, "14", "重複した field ID をメッセージに含めること");

  const duplicateUnknown: LocmafHeader = {
    kind: "full",
    fields: [
      scalarField(LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 0n),
      scalarField(LocmafFieldId.TRUN_SAMPLE_COUNT, 0n),
      scalarField(30n, 1n),
      scalarField(30n, 2n),
    ],
  };
  expectLocmafError(
    () => encodeObject(chunkObject(duplicateUnknown, [], new Uint8Array())),
    "未知 ID の重複も拒否すること",
  );

  const duplicateDelta: LocmafHeader = {
    kind: "delta",
    fields: [
      signedScalarField(LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, 1n),
      signedScalarField(LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, 2n),
    ],
  };
  const deltaError = expectLocmafError(
    () => encodeObject(chunkObject(duplicateDelta, [], new Uint8Array())),
    "delta header の ID 20 の重複を拒否すること",
  );
  assert.include(deltaError.message, "20", "重複した field ID をメッセージに含めること");
});

// §11.1 / §12.5: full header は ID 10 (tfdtBaseMediaDecodeTime) と ID 14
// (trunSampleCount) を必ず持つ。delta header は空の property block を許す。
test("encodeObject requires ID 10 and ID 14 in a full header and allows an empty delta", () => {
  const missingSampleCount: LocmafHeader = {
    kind: "full",
    fields: [scalarField(LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 0n)],
  };
  const missingSampleCountError = expectLocmafError(
    () => encodeObject(chunkObject(missingSampleCount, [], new Uint8Array())),
    "ID 14 の無い full header を拒否すること",
  );
  assert.include(
    missingSampleCountError.message,
    "14",
    "欠落した field ID 14 をメッセージに含めること",
  );

  const missingBaseMediaDecodeTime: LocmafHeader = {
    kind: "full",
    fields: [scalarField(LocmafFieldId.TRUN_SAMPLE_COUNT, 1n)],
  };
  const missingBaseMediaDecodeTimeError = expectLocmafError(
    () => encodeObject(chunkObject(missingBaseMediaDecodeTime, [], new Uint8Array())),
    "ID 10 の無い full header を拒否すること",
  );
  assert.include(
    missingBaseMediaDecodeTimeError.message,
    "10",
    "欠落した field ID 10 をメッセージに含めること",
  );

  const emptyDelta: LocmafHeader = { kind: "delta", fields: [] };
  assertBytesEqual(
    encodeObject(chunkObject(emptyDelta, [], new Uint8Array())),
    [0x03, 0x00],
    "空の delta header は properties_length 0 で符号化できること",
  );
});

// §7.3 / §15.9: 未知の field ID は parity rule に従って符号化し、ID 昇順に並べる。
// ただし受信側は未知 field ID を解釈せず保持しないため、decode 後の再 encode では
// 未知 field が消える。正規形の安定性は既知 field ID だけで成り立つ。
test("encodeObject encodes unknown field IDs by parity and decode drops them", () => {
  const trackInfo = audioTrackInfo();
  const header: LocmafHeader = {
    kind: "full",
    fields: [
      scalarField(LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 0n),
      scalarField(LocmafFieldId.TRUN_SAMPLE_COUNT, 1n),
      scalarField(30n, 200n),
      bytesField(31n, [0xaa, 0xbb]),
      unsignedListField(33n, [1n, 2n]),
    ],
  };
  const bytes = encodeObject(chunkObject(header, [], new Uint8Array([0xab])));
  const expected = [
    0x02, 0x0f, 0x0a, 0x00, 0x0e, 0x01, 0x1e, 0x80, 0xc8, 0x1f, 0x02, 0xaa, 0xbb, 0x21, 0x02, 0x01,
    0x02, 0xab,
  ];
  assertBytesEqual(
    bytes,
    expected,
    "未知の偶数 ID は scalar、未知の奇数 ID は長さ付き bytes / vi64 リストとして ID 昇順に運ぶこと",
  );

  const decoded = decodeObject(bytes, new GroupState(), trackInfo);
  const decodedChunk = expectChunk(decoded);
  assert.equal(decodedChunk.sampleCount, 1, "未知 field をスキップして既知 field を解釈すること");
  const decodedObject = expectChunkObject(decoded.object);
  assert.deepEqual(
    decodedObject.header.fields,
    [
      scalarField(LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 0n),
      scalarField(LocmafFieldId.TRUN_SAMPLE_COUNT, 1n),
    ],
    "decode は未知 field ID を保持しないこと",
  );
  assertBytesEqual(
    encodeObject(decoded.object),
    [0x02, 0x04, 0x0a, 0x00, 0x0e, 0x01, 0xab],
    "未知 field ID を含む Object は decode 後の再 encode で未知 field が消えること",
  );

  // delta header でも未知 ID を parity に従い符号化する。偶数 ID は signedScalar、
  // 奇数 ID は signedList の zigzag として運ぶ。
  const deltaHeader: LocmafHeader = {
    kind: "delta",
    fields: [signedScalarField(30n, 1n), signedListField(31n, [-1n, 2n])],
  };
  assertBytesEqual(
    encodeObject(chunkObject(deltaHeader, [], new Uint8Array())),
    [0x03, 0x06, 0x1e, 0x02, 0x1f, 0x02, 0x01, 0x04],
    "未知の偶数 ID の差分と未知の奇数 ID の signedList を delta でも運ぶこと",
  );
});

// §15.9: encodeObject の出力は decode 可能で、decode した Object を再度 encode すると
// 同じ bytes になる。非昇順 field と非最小 vi64 を decode した場合は、canonical な
// 昇順・最短形に再計算される。
test("encodeObject output is decodable and re-encoding decoded objects is stable", () => {
  const trackInfo = audioTrackInfo();

  const rawObject: LocmafRawBoxesObject = {
    kind: "rawBoxes",
    rawBoxes: new Uint8Array([...isoBox("ftyp", [0x01, 0x02, 0x03, 0x04]), ...isoBox("emsg", [])]),
  };
  const rawPayload = encodeObject(rawObject);
  const decodedRaw = decodeObject(rawPayload, new GroupState(), trackInfo);
  assertBytesEqual(
    encodeObject(decodedRaw.object),
    Array.from(rawPayload),
    "rawBoxes は decode して再 encode しても同じ bytes になること",
  );

  const chunk = audioChunk([100, 120], [1024, 1024]);
  const fullResult = encodeFullObject(chunk, new GroupState(), trackInfo);
  const fullBytes = encodeObject(fullResult.object);
  const decodedFull = decodeObject(fullBytes, new GroupState(), trackInfo);
  assert.deepEqual(expectChunk(decodedFull), chunk, "full Object を decode できること");
  assertBytesEqual(
    encodeObject(decodedFull.object),
    Array.from(fullBytes),
    "full Object は decode して再 encode しても同じ bytes になること",
  );

  const second = audioChunk([200, 100], [1024, 1024]);
  second.baseMediaDecodeTime = 2048n;
  second.sequenceNumber = 1;
  const deltaResult = encodeDeltaObject(second, fullResult.nextState, trackInfo);
  const deltaBytes = encodeObject(deltaResult.object);
  const decodedDelta = decodeObject(deltaBytes, decodedFull.nextState, trackInfo);
  assert.deepEqual(expectChunk(decodedDelta), second, "delta Object を decode できること");
  assertBytesEqual(
    encodeObject(decodedDelta.object),
    Array.from(deltaBytes),
    "delta Object は decode して再 encode しても同じ bytes になること",
  );

  // field の順序が非昇順で、BMDT の 0 が 2 バイトの非最小 vi64 (0x80 0x00) で運ばれた
  // full Object。decode すると ID 昇順の field と最短形の 0 に正規化される。
  const nonCanonicalInput = new Uint8Array([0x02, 0x05, 0x0e, 0x01, 0x0a, 0x80, 0x00, 0xab]);
  const decodedNonCanonical = decodeObject(nonCanonicalInput, new GroupState(), trackInfo);
  assert.equal(
    expectChunk(decodedNonCanonical).sampleCount,
    1,
    "非最小 vi64 の 0 を BMDT として decode できること",
  );
  assertBytesEqual(
    encodeObject(decodedNonCanonical.object),
    [0x02, 0x04, 0x0a, 0x00, 0x0e, 0x01, 0xab],
    "非昇順 field と非最小 vi64 は canonical な昇順・最短形に再計算されること",
  );
});
