/**
 * LOCMAF Object codec と canonical CMAF chunk 再構築の単体テスト
 *
 * draft-einarsson-moq-locmaf-02 の §7 (Object Encoding) から §15 (Canonical
 * Reconstruction) までの規則を、固定の CmafTrackInfo と仕様の wire 形式から手で
 * 組み立てた固定バイト列で検証する。対象は moqt-js の公開 API である decodeObject /
 * GroupState / reconstructCanonicalChunk の 3 つで、状態は decodeObject が返す
 * nextState を呼び出し側が明示的に進める。
 *
 * encode は公開しないため、decode の入力はすべて (element_type, length, field_id,
 * value) の wire 形式をテスト内で組み立てる。canonical CMAF chunk の golden bytes は
 * 仕様の §15.2 以降の規則から手で組み立て、各バイト列の意味をコメントで示す。
 */

import { test, assert } from "vite-plus/test";
import { encodeVarint } from "../varint";
import { IncompleteDataError, ProtocolViolationError, SessionErrorCode } from "../error";
import {
  GroupState,
  LOCMAF_VERSION,
  LocmafElementType,
  LocmafError,
  LocmafFieldId,
  decodeObject,
  reconstructCanonicalChunk,
  type CmafTrackInfo,
  type DecodeObjectResult,
  type LocmafCenc,
  type LocmafChunk,
  type LocmafGenBox,
  type LocmafSubsampleMap,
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
 * §15.6.1 の「一様な size が trex の既定値と等しいときは tfhd に size を出さない」
 * 分岐や、size を trex から導出する分岐を検証するために使う。
 */
function audioTrackInfoWithTrexSampleSize(defaultSampleSize: number): CmafTrackInfo {
  const trackInfo = audioTrackInfo();
  return { ...trackInfo, trex: { ...trackInfo.trex, defaultSampleSize } };
}

/**
 * テスト用の映像トラック情報を返す
 *
 * §15.6 の trun version は hdlr が vide かどうかと elst の有無で決まるため、
 * hasEditList を指定できるようにする。
 */
function videoTrackInfo(hasEditList: boolean): CmafTrackInfo {
  return {
    trackId: 1,
    timescale: 90_000,
    isVideo: true,
    hasEditList,
    trex: {
      defaultSampleDescriptionIndex: 1,
      defaultSampleDuration: 1024,
      defaultSampleSize: 0,
      defaultSampleFlags: 0,
    },
  };
}

/**
 * 保護された音声トラック情報を返す
 *
 * tenc.default_isProtected = 1 とし、per-sample IV のサイズだけを指定する (§13.2)。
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
 * from 以上 to 以下の整数配列を返す
 */
function range(from: number, to: number): number[] {
  const values: number[] = [];
  for (let value = from; value <= to; value++) {
    values.push(value);
  }
  return values;
}

/**
 * sub-sample map を組み立てる
 */
function makeSubsampleMap(
  counts: readonly number[],
  bytesOfClearData: readonly number[],
  bytesOfProtectedData: readonly number[],
): LocmafSubsampleMap {
  return {
    counts: [...counts],
    bytesOfClearData: [...bytesOfClearData],
    bytesOfProtectedData: [...bytesOfProtectedData],
  };
}

/**
 * CENC 情報を組み立てる
 *
 * subsampleMap が undefined のときはプロパティ自体を持たせない。exactOptionalPropertyTypes
 * の下でも、decode 結果と同じ形のオブジェクトになるようにするためである。
 */
function makeCenc(
  perSampleIvSize: number,
  initializationVectors: readonly number[],
  subsampleMap?: LocmafSubsampleMap,
): LocmafCenc {
  const cenc: LocmafCenc = {
    perSampleIvSize,
    initializationVectors: new Uint8Array(initializationVectors),
  };
  if (subsampleMap !== undefined) {
    cenc.subsampleMap = subsampleMap;
  }
  return cenc;
}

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

// ─── vi64 と wire 要素の組み立て ───────────────────────────────────────────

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
 * §7.4 の zigzag 写像 z = (n << 1) ^ (n >> 63)
 *
 * JavaScript の bigint では算術右シフトの代わりに符号で分岐して同じ値を得る。
 * n >= 0 は 2n、n < 0 は -2n - 1 である。
 */
function zigzag(value: bigint): bigint {
  return value >= 0n ? value * 2n : -value * 2n - 1n;
}

/**
 * 偶数 field ID のスカラー field を property block に追記する (§7.3)
 *
 * value は full header では絶対値、delta header では zigzag 済みの差分を渡す。
 */
function pushScalarField(block: number[], fieldId: number | bigint, value: number | bigint): void {
  block.push(...vi64(fieldId), ...vi64(value));
}

/**
 * delta header の偶数 field ID に符号付き差分を追記する (§7.3 / §12.1)
 */
function pushDeltaScalarField(block: number[], fieldId: number | bigint, delta: bigint): void {
  pushScalarField(block, fieldId, zigzag(delta));
}

/**
 * 奇数 field ID の length prefix 付きバイト列 field を property block に追記する (§7.3)
 */
function pushBytesField(block: number[], fieldId: number | bigint, data: readonly number[]): void {
  block.push(...vi64(fieldId), ...vi64(data.length), ...data);
}

/**
 * 奇数 field ID の符号なし vi64 リスト field を property block に追記する (§7.3)
 */
function pushListField(
  block: number[],
  fieldId: number | bigint,
  values: readonly (number | bigint)[],
): void {
  const payload: number[] = [];
  for (const value of values) {
    payload.push(...vi64(value));
  }
  pushBytesField(block, fieldId, payload);
}

/**
 * 奇数 field ID の zigzag vi64 リスト field を property block に追記する (§7.3 / §7.4)
 *
 * 各要素を符号付き差分として受け取り、zigzag してからリストに載せる。
 */
function pushSignedListField(
  block: number[],
  fieldId: number | bigint,
  values: readonly bigint[],
): void {
  pushListField(
    block,
    fieldId,
    values.map((value) => zigzag(value)),
  );
}

/**
 * full header の必須 field (ID 10 = tfdtBaseMediaDecodeTime、ID 14 = trunSampleCount)
 * だけを持つ property block を組み立てる (§10.3 / §11.1)
 */
function minimalFullBlock(
  sampleCount: number | bigint,
  baseMediaDecodeTime: number | bigint,
): number[] {
  const block: number[] = [];
  pushScalarField(block, LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, baseMediaDecodeTime);
  pushScalarField(block, LocmafFieldId.TRUN_SAMPLE_COUNT, sampleCount);
  return block;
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
 * delta header 要素 (element_type = 3) を組み立てる (§7.2)
 */
function deltaHeaderElement(block: readonly number[]): number[] {
  return [...vi64(LocmafElementType.DELTA_HEADER), ...vi64(block.length), ...block];
}

/**
 * rawBoxes 要素 (element_type = 4) を組み立てる (§9.1)
 */
function rawBoxesElement(boxes: readonly number[]): number[] {
  return [...vi64(LocmafElementType.RAW_BOXES), ...boxes];
}

/**
 * full header の Object payload を組み立てる
 */
function fullObject(block: readonly number[], mdatPayload: readonly number[]): Uint8Array {
  return new Uint8Array([...fullHeaderElement(block), ...mdatPayload]);
}

/**
 * delta header の Object payload を組み立てる
 */
function deltaObject(block: readonly number[], mdatPayload: readonly number[]): Uint8Array {
  return new Uint8Array([...deltaHeaderElement(block), ...mdatPayload]);
}

/**
 * rawBoxes の Object payload を組み立てる
 */
function rawBoxesObject(boxes: readonly number[]): Uint8Array {
  return new Uint8Array(rawBoxesElement(boxes));
}

/**
 * ISO BMFF の box (size | type | payload) を組み立てる
 */
function isoBox(boxName: string, payload: readonly number[]): number[] {
  return [...u32be(8 + payload.length), ...fourCc(boxName), ...payload];
}

// ─── デコードと assertion の補助 ───────────────────────────────────────────

/**
 * malformed な decode 入力が ProtocolViolationError (MALFORMED_OBJECT) になることを確認する
 *
 * §7.1 / §18 の受信データ違反はすべて MALFORMED_OBJECT であり、内部の
 * IncompleteDataError が外向けに漏れないこともこの helper で固定する。
 */
function expectMalformed(run: () => unknown): ProtocolViolationError {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  assert.instanceOf(thrown, ProtocolViolationError, "ProtocolViolationError が送出されること");
  assert.notInstanceOf(thrown, IncompleteDataError, "IncompleteDataError が漏れないこと");
  const error = thrown as ProtocolViolationError;
  assert.equal(
    error.code,
    SessionErrorCode.MALFORMED_OBJECT,
    "エラーコードが MALFORMED_OBJECT であること",
  );
  return error;
}

/**
 * reconstructCanonicalChunk のローカル API 誤用が LocmafError になることを確認する
 */
function expectLocmafError(run: () => unknown): LocmafError {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  assert.instanceOf(thrown, LocmafError, "LocmafError が送出されること");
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
 * chunk が CENC 情報を持つことを確認して CENC 情報を返す
 */
function expectCenc(chunk: LocmafChunk): LocmafCenc {
  assert.isDefined(chunk.cenc, "chunk が CENC 情報を持つこと");
  if (chunk.cenc === undefined) {
    throw new Error("chunk.cenc が undefined である");
  }
  return chunk.cenc;
}

/**
 * 空の GroupState で Object を decode する
 */
function decodeFresh(
  payload: Uint8Array,
  trackInfo: CmafTrackInfo = audioTrackInfo(),
): DecodeObjectResult {
  return decodeObject(payload, new GroupState(), trackInfo);
}

/**
 * 空の GroupState から full header の Object を decode し、chunk を返す
 */
function decodeFullChunk(
  payload: Uint8Array,
  trackInfo: CmafTrackInfo = audioTrackInfo(),
): LocmafChunk {
  return expectChunk(decodeFresh(payload, trackInfo));
}

/**
 * Uint8Array と期待バイト列を比較する
 */
function assertBytesEqual(actual: Uint8Array, expected: readonly number[], message?: string): void {
  assert.deepEqual(Array.from(actual), [...expected], message);
}

/**
 * 再構成した bytes の中から box の先頭 (size field) の位置を返す
 *
 * テストで使う bytes の payload は box 名と衝突しない値だけにする。box 名の 4 バイトを
 * 探し、その 4 バイト前を box の先頭とする。
 */
function findBox(bytes: Uint8Array, boxName: string): number {
  const boxType = fourCc(boxName);
  for (let typeOffset = 4; typeOffset + 4 <= bytes.length; typeOffset++) {
    let matched = true;
    for (let index = 0; index < 4; index++) {
      const byte = bytes[typeOffset + index];
      if (byte !== boxType[index]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return typeOffset - 4;
    }
  }
  throw new Error(`再構成した bytes に box '${boxName}' が見つからない`);
}

/**
 * 再構成した bytes に指定した box が含まれるかを返す
 */
function containsBox(bytes: Uint8Array, boxName: string): boolean {
  const boxType = fourCc(boxName);
  for (let offset = 0; offset + 4 <= bytes.length; offset++) {
    let matched = true;
    for (let index = 0; index < 4; index++) {
      if (bytes[offset + index] !== boxType[index]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return true;
    }
  }
  return false;
}

/**
 * big-endian の 32 bit 整数を読む
 */
function readU32be(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, false);
}

// ─── 公開定数 ──────────────────────────────────────────────────────────────

// draft-einarsson-moq-locmaf-02 §5: catalog の packagingMetadata で通知する
// LOCMAF packaging version は 0.4 である。
test("LOCMAF_VERSION is 0.4", () => {
  assert.equal(LOCMAF_VERSION, "0.4");
});

// draft-einarsson-moq-locmaf-02 §7.1 Table 2: element_type は 1 = genBox、
// 2 = locmafFullHeader、3 = locmafDeltaHeader、4 = rawBoxes で、vi64 の bigint として扱う。
test("LocmafElementType matches Table 2", () => {
  assert.equal(LocmafElementType.GEN_BOX, 1n);
  assert.equal(LocmafElementType.FULL_HEADER, 2n);
  assert.equal(LocmafElementType.DELTA_HEADER, 3n);
  assert.equal(LocmafElementType.RAW_BOXES, 4n);
});

// draft-einarsson-moq-locmaf-02 §10 Table 3 の field ID を公開定数として固定する。
// 値の欠落や取り違えは wire の解釈を変えるため、すべての既知 field のキーと値を確認する。
test("LocmafFieldId matches Table 3", () => {
  assert.equal(LocmafFieldId.TRUN_SAMPLE_SIZES, 1n);
  assert.equal(LocmafFieldId.TFHD_SAMPLE_DESCRIPTION_INDEX, 2n);
  assert.equal(LocmafFieldId.TRUN_SAMPLE_DURATIONS, 3n);
  assert.equal(LocmafFieldId.TFHD_DEFAULT_SAMPLE_DURATION, 4n);
  assert.equal(LocmafFieldId.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS, 5n);
  assert.equal(LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 6n);
  assert.equal(LocmafFieldId.TRUN_SAMPLE_FLAGS, 7n);
  assert.equal(LocmafFieldId.TFHD_DEFAULT_SAMPLE_FLAGS, 8n);
  assert.equal(LocmafFieldId.SENC_INITIALIZATION_VECTOR, 9n);
  assert.equal(LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 10n);
  assert.equal(LocmafFieldId.SENC_SUBSAMPLE_COUNT, 11n);
  assert.equal(LocmafFieldId.TRUN_FIRST_SAMPLE_FLAGS, 12n);
  assert.equal(LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA, 13n);
  assert.equal(LocmafFieldId.TRUN_SAMPLE_COUNT, 14n);
  assert.equal(LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA, 15n);
  assert.equal(LocmafFieldId.SENC_PER_SAMPLE_IV_SIZE, 16n);
  assert.equal(LocmafFieldId.MFHD_SEQUENCE_NUMBER, 18n);
  assert.equal(LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, 20n);
  assert.equal(LocmafFieldId.DELTA_DELETED_LOCMAF_IDS, 27n);
});

// ─── 要素列・genBox・rawBoxes ──────────────────────────────────────────────

// §7.1 / §8.4: genBox は moof より前の box を再構成順に運び、header は mdat の直前の
// 最後の要素でなければならない。genBox 2 個 + full header + mdat を並べて、
// 要素順と chunk への引き継ぎを確認する。
test("genBox elements preserve reconstruction order and carry mdat payload", () => {
  // genBox 1: styp (box_size = 4 + payload 4 = 8、再構成すると 12 バイトの ISO box)
  // genBox 2: emsg (box_size = 4 + payload 3 = 7、再構成すると 11 バイトの ISO box)
  // full header: properties_length 4、ID 10 = 0、ID 14 = 1
  // mdat payload: 1 バイト (n = 1 なので sample size は payload 長そのもの)
  const object = new Uint8Array([
    ...genBoxElement("styp", [0x00, 0x00, 0x00, 0x00]),
    ...genBoxElement("emsg", [0x01, 0x02, 0x03]),
    ...fullHeaderElement([0x0a, 0x00, 0x0e, 0x01]),
    0xaa,
  ]);

  const result = decodeObject(object, new GroupState(), audioTrackInfo());
  assert.equal(result.object.kind, "chunk");
  const chunk = expectChunk(result);
  assert.isTrue(result.nextState.hasReference(), "full header は参照状態を確立すること");

  // 解析結果の Object が genBox を順序どおり保持し、header が full であること
  if (result.object.kind === "chunk") {
    assert.equal(result.object.header.kind, "full");
    assert.deepEqual(
      result.object.genBoxes.map((box) => box.boxName),
      ["styp", "emsg"],
    );
    assert.deepEqual(
      result.object.genBoxes.map((box) => Array.from(box.payload)),
      [
        [0x00, 0x00, 0x00, 0x00],
        [0x01, 0x02, 0x03],
      ],
    );
    assertBytesEqual(result.object.mdatPayload, [0xaa]);
  }

  // effective chunk にも genBox と mdat がそのまま引き継がれる
  assert.deepEqual(
    chunk.genBoxes.map((box) => box.boxName),
    ["styp", "emsg"],
  );
  assert.deepEqual(
    chunk.genBoxes.map((box) => Array.from(box.payload)),
    [
      [0x00, 0x00, 0x00, 0x00],
      [0x01, 0x02, 0x03],
    ],
  );
  assert.equal(chunk.sampleCount, 1);
  assert.deepEqual(chunk.sampleSizes, [1]);
  assertBytesEqual(chunk.mdatPayload, [0xaa]);
});

// §7.1: header の property block の後ろから Object の末尾までが mdat payload であり、
// 受信側はそこを要素として解析しない。genBox や rawBoxes の element_type に似た
// バイト列、full header に似たバイト列が続いても mdat の一部として透過する。
test("bytes after the header are mdat payload and are never parsed as elements", () => {
  // full header: ID 10 = 0、ID 14 = 1
  const header = fullHeaderElement([0x0a, 0x00, 0x0e, 0x01]);
  // mdat payload の先頭に genBox (element_type 1, box_size 4) を模した 6 バイト、
  // その後に full header を模した 4 バイト、末尾に rawBoxes (element_type 4) を
  // 模した 10 バイトを置く。要素として解釈されると genBox や 2 個目の header、
  // 先頭以外の rawBoxes として扱われてしまう並びである。
  const mdatPayload = [
    0x01, 0x04, 0x61, 0x62, 0x63, 0x64, 0x02, 0x02, 0x0a, 0x00, 0x04, 0x00, 0x00, 0x00, 0x08, 0x65,
    0x6d, 0x73, 0x67,
  ];
  const object = new Uint8Array([...header, ...mdatPayload]);

  const result = decodeObject(object, new GroupState(), audioTrackInfo());
  const chunk = expectChunk(result);
  assert.equal(chunk.genBoxes.length, 0, "header 以降は genBox として解析しないこと");
  assert.equal(chunk.sampleCount, 1);
  assert.deepEqual(chunk.sampleSizes, [mdatPayload.length]);
  assertBytesEqual(
    chunk.mdatPayload,
    mdatPayload,
    "header 以降の全バイトが mdat payload になること",
  );
  if (result.object.kind === "chunk") {
    assert.equal(result.object.header.kind, "full");
    assertBytesEqual(result.object.mdatPayload, mdatPayload);
  }
});

// §7.1 / §18: header の欠如、未知の element_type、先頭以外の rawBoxes は自己区切りでは
// ないため、読み飛ばさず Object 全体を malformed として拒否する。
test("missing header, unknown element types, and non-leading rawBoxes are rejected", () => {
  // 空の Object は element_type すら読めない
  expectMalformed(() => decodeFresh(new Uint8Array([])));
  // genBox だけで Object が終わると header が無い
  expectMalformed(() => decodeFresh(new Uint8Array(genBoxElement("styp", []))));
  // header の element_type だけで properties_length が無い
  expectMalformed(() => decodeFresh(new Uint8Array([0x02])));
  // 未知の先頭 element_type 0 と 5
  expectMalformed(() => decodeFresh(new Uint8Array([0x00, 0xaa])));
  expectMalformed(() => decodeFresh(new Uint8Array([0x05, 0xaa])));
  // 2 バイト vi64 の未知 element_type 300
  const unknownLarge = expectMalformed(() => decodeFresh(new Uint8Array([0x81, 0x2c])));
  assert.include(unknownLarge.message, "300", "未知の element_type の値をメッセージに含めること");
  // genBox の後ろに現れた未知の element_type 7
  const unknownAfterBox = expectMalformed(() =>
    decodeFresh(new Uint8Array([...genBoxElement("styp", []), 0x07])),
  );
  assert.include(unknownAfterBox.message, "7", "失敗した element_type をメッセージに含めること");
  // genBox の後ろに現れた rawBoxes は先頭以外なので拒否する (§9.2)
  expectMalformed(() =>
    decodeFresh(
      new Uint8Array([...genBoxElement("styp", []), ...rawBoxesElement(isoBox("emsg", []))]),
    ),
  );
});

// §8.1 / §8.3 / §18: genBox の box_size は 4 未満が malformed で、再構成後の ISO box が
// 32 bit に収まらなければならず (box_size <= 0xFFFFFFFB)、declared 長は実データに収まる必要がある。
test("genBox box_size bounds and payload length are validated", () => {
  // box_size = 3 (< 4 なので box_name すら収まらない)
  expectMalformed(() => decodeFresh(new Uint8Array([0x01, 0x03, 0x61, 0x62, 0x63])));
  // box_size = 4 は payload 0 の box として有効
  const valid = new Uint8Array([
    ...genBoxElement("emsg", []),
    ...fullHeaderElement(minimalFullBlock(0, 0)),
  ]);
  const validChunk = expectChunk(decodeFresh(valid));
  assert.equal(validChunk.genBoxes.length, 1);
  assert.equal(validChunk.genBoxes[0]?.boxName, "emsg");
  assertBytesEqual(validChunk.genBoxes[0]?.payload ?? new Uint8Array(), []);
  // box_size = 0xFFFFFFFC (box_size + 4 = 0x100000000 で 32 bit を超える)
  // この値は vi64 で 5 バイト (0xF0 0xFF 0xFF 0xFF 0xFC) になる
  expectMalformed(() => decodeFresh(new Uint8Array([0x01, 0xf0, 0xff, 0xff, 0xff, 0xfc])));
  // box_size = 64 だが続きが 2 バイトしかない
  expectMalformed(() => decodeFresh(new Uint8Array([0x01, 0x40, 0x61, 0x62])));
  // box_size = 4 だが box_name が 3 バイトしかない
  expectMalformed(() => decodeFresh(new Uint8Array([0x01, 0x04, 0x61, 0x62, 0x63])));
});

// §8.1 / §9.1: uuid box の 16 バイト usertype は payload の先頭 16 バイトである。
// genBox も rawBoxes も、usertype を 16 バイト持たない uuid box は malformed とする。
test("uuid boxes require a 16-byte usertype in genBox and rawBoxes", () => {
  // genBox の payload が 15 バイトしかない場合は拒否する
  expectMalformed(() =>
    decodeFresh(
      new Uint8Array([
        ...genBoxElement(
          "uuid",
          Array.from({ length: 15 }, () => 0),
        ),
        ...fullHeaderElement(minimalFullBlock(0, 0)),
      ]),
    ),
  );
  // genBox の payload がちょうど 16 バイトなら usertype として受理する
  const validGenBox = new Uint8Array([
    ...genBoxElement(
      "uuid",
      Array.from({ length: 16 }, () => 0),
    ),
    ...fullHeaderElement(minimalFullBlock(0, 0)),
  ]);
  const chunk = expectChunk(decodeFresh(validGenBox));
  assert.equal(chunk.genBoxes[0]?.boxName, "uuid");
  assert.equal(chunk.genBoxes[0]?.payload.length, 16);

  // rawBoxes の uuid box も box header 8 バイト + usertype 16 バイトを最低限持つ
  expectMalformed(() =>
    decodeFresh(
      rawBoxesObject(
        isoBox(
          "uuid",
          Array.from({ length: 15 }, () => 0),
        ),
      ),
    ),
  );
  const validRawBoxes = rawBoxesObject(
    isoBox(
      "uuid",
      Array.from({ length: 16 }, () => 0),
    ),
  );
  const rawResult = decodeFresh(validRawBoxes);
  assert.equal(rawResult.object.kind, "rawBoxes");
  assert.isNull(rawResult.chunk);
  assert.isFalse(rawResult.nextState.hasReference());
});

// §9.1 / §9.4: rawBoxes の boxes は完全な ISO BMFF box を連結したバイト列そのもので、
// 正規形も運ばれた bytes そのものである。decode 結果は chunk を返さず、参照状態を破棄する。
test("rawBoxes returns verbatim boxes and resets the in-group reference state", () => {
  const boxes = [...isoBox("ftyp", [0x01, 0x02, 0x03, 0x04]), ...isoBox("emsg", [])];
  const rawObject = rawBoxesObject(boxes);

  // 先に full chunk を decode して in-group の参照を確立する
  const fullResult = decodeObject(
    fullObject(minimalFullBlock(1, 0), [0xaa]),
    new GroupState(),
    audioTrackInfo(),
  );
  expectChunk(fullResult);
  assert.isTrue(fullResult.nextState.hasReference(), "full chunk 適用後は参照があること");

  // rawBoxes を適用すると boxes がそのまま返り、chunk は null、参照は破棄される
  const rawResult = decodeObject(rawObject, fullResult.nextState, audioTrackInfo());
  assert.equal(rawResult.object.kind, "rawBoxes");
  if (rawResult.object.kind === "rawBoxes") {
    assertBytesEqual(
      rawResult.object.rawBoxes,
      boxes,
      "rawBoxes は受信した box 列そのものであること",
    );
  }
  assert.isNull(rawResult.chunk, "rawBoxes Object は chunk を返さないこと");
  assert.isFalse(rawResult.nextState.hasReference(), "rawBoxes は参照状態を捨てること");

  // §9.3: rawBoxes 直後の delta header は full header を挟まずに拒否する
  expectMalformed(() => decodeObject(deltaObject([], []), rawResult.nextState, audioTrackInfo()));

  // 次の full header から再開できる
  const resumeBlock: number[] = [];
  pushScalarField(resumeBlock, LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 9000);
  pushScalarField(resumeBlock, LocmafFieldId.TRUN_SAMPLE_COUNT, 1);
  pushScalarField(resumeBlock, LocmafFieldId.MFHD_SEQUENCE_NUMBER, 3);
  const resumed = decodeObject(
    fullObject(resumeBlock, [0xab]),
    rawResult.nextState,
    audioTrackInfo(),
  );
  const resumedChunk = expectChunk(resumed);
  assert.equal(resumedChunk.baseMediaDecodeTime, 9000n);
  assert.equal(resumedChunk.sequenceNumber, 3);
  assert.isTrue(resumed.nextState.hasReference());
});

// §9.1 / §18: rawBoxes の boxes は 1 つ以上の完全な ISO BMFF box であり、各 box の size は
// 8 以上、ISO の size escape (0 と 1) を使わず、size の合計が boxes の長さと一致する。
test("rawBoxes rejects empty boxes and invalid ISO BMFF framing", () => {
  // boxes が空
  expectMalformed(() => decodeFresh(new Uint8Array([0x04])));
  // size = 0 (ファイル末尾まで) は ISO の size escape なので使わない
  expectMalformed(() => decodeFresh(rawBoxesObject([0x00, 0x00, 0x00, 0x00, ...fourCc("ftyp")])));
  // size = 1 (64 bit largesize) も size escape なので使わない
  expectMalformed(() => decodeFresh(rawBoxesObject([0x00, 0x00, 0x00, 0x01, ...fourCc("ftyp")])));
  // size = 4 は box header 8 バイト未満
  expectMalformed(() => decodeFresh(rawBoxesObject([0x00, 0x00, 0x00, 0x04, ...fourCc("ftyp")])));
  // 宣言サイズ 16 だが 8 バイトしか存在しない
  expectMalformed(() => decodeFresh(rawBoxesObject([0x00, 0x00, 0x00, 0x10, ...fourCc("ftyp")])));
  // 1 個目は正しい box だが、2 個目が 8 バイトを宣言するのに 4 バイトしか残っていない
  expectMalformed(() =>
    decodeFresh(rawBoxesObject([...isoBox("ftyp", [0, 0, 0, 0]), 0x00, 0x00, 0x00, 0x08])),
  );
});

// ─── header の解析 ─────────────────────────────────────────────────────────

// §7.2 / §10 / §11.1 / §15.1: full header の必須 field だけを持つ最小の Object から、
// trex の既定値を使って effective chunk を組み立てられること。
test("full header decodes minimal fields and derives defaults from trex", () => {
  const result = decodeFresh(fullObject(minimalFullBlock(1, 0), [0xaa]));
  const chunk = expectChunk(result);
  assert.equal(result.object.kind, "chunk");
  if (result.object.kind === "chunk") {
    assert.equal(result.object.header.kind, "full");
  }
  assert.isTrue(result.nextState.hasReference());
  assert.equal(chunk.sampleCount, 1);
  assert.equal(chunk.baseMediaDecodeTime, 0n);
  assert.equal(chunk.sequenceNumber, 0);
  assert.equal(chunk.sampleDescriptionIndex, 1);
  assert.deepEqual(chunk.sampleDurations, [1024]);
  assert.deepEqual(chunk.sampleSizes, [1]);
  assert.deepEqual(chunk.sampleFlags, [0]);
  assert.deepEqual(chunk.compositionTimeOffsets, [0]);
  assert.isUndefined(chunk.cenc);
  assert.deepEqual(chunk.genBoxes, []);
  assertBytesEqual(chunk.mdatPayload, [0xaa]);
});

// §7.3: field ID は任意の順序で現れてよい (受信側 MUST)。§15: canonical 再構築は
// wire 上の field 順に依存せず、同じ effective 値から同じ bytes を返す。
test("full header accepts arbitrary field order and reconstructs identically", () => {
  // 非昇順の full header: ID 14 = 2、ID 10 = 0、ID 1 = [100]
  const unorderedBlock: number[] = [];
  pushScalarField(unorderedBlock, LocmafFieldId.TRUN_SAMPLE_COUNT, 2);
  pushScalarField(unorderedBlock, LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 0);
  pushListField(unorderedBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [100]);
  const unorderedChunk = decodeFullChunk(
    fullObject(
      unorderedBlock,
      Array.from({ length: 220 }, () => 0xab),
    ),
  );
  assert.deepEqual(unorderedChunk.sampleSizes, [100, 120]);

  // 昇順の full header: ID 1 = [100]、ID 10 = 0、ID 14 = 2
  const orderedBlock: number[] = [];
  pushListField(orderedBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [100]);
  pushScalarField(orderedBlock, LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 0);
  pushScalarField(orderedBlock, LocmafFieldId.TRUN_SAMPLE_COUNT, 2);
  const orderedChunk = decodeFullChunk(
    fullObject(
      orderedBlock,
      Array.from({ length: 220 }, () => 0xab),
    ),
  );

  assert.deepEqual(orderedChunk.sampleSizes, unorderedChunk.sampleSizes);
  assert.deepEqual(orderedChunk.sampleDurations, unorderedChunk.sampleDurations);
  assertBytesEqual(
    reconstructCanonicalChunk(unorderedChunk, audioTrackInfo()),
    Array.from(reconstructCanonicalChunk(orderedChunk, audioTrackInfo())),
    "field の順序が違っても canonical 再構築は同じ bytes になること",
  );
});

// §7.3: 未知の field ID は偶奇の framing で読み飛ばす。未知の偶数 ID は scalar 1 個、
// 未知の奇数 ID は byte_length + bytes として読み、それ以外の解釈はしない。
// full header でも delta header でも、後続の既知 field の解釈を壊さないことを確認する。
test("unknown field IDs are skipped by parity in full and delta headers", () => {
  // ID 10 = 0、ID 14 = 2、ID 6 = 10 (size 10 x 2、mdat 20 バイト)
  // 間に未知の偶数 ID 30 (2 バイト vi64 の scalar 200) と
  // 未知の奇数 ID 31 (byte_length 3 の生バイト列) を挟む。
  const fullBlock = [
    0x0a, 0x00, 0x1e, 0x80, 0xc8, 0x1f, 0x03, 0xff, 0xff, 0xff, 0x0e, 0x02, 0x06, 0x0a,
  ];
  const fullResult = decodeObject(
    fullObject(
      fullBlock,
      Array.from({ length: 20 }, () => 0xab),
    ),
    new GroupState(),
    audioTrackInfo(),
  );
  const fullChunk = expectChunk(fullResult);
  assert.equal(fullChunk.sampleCount, 2);
  assert.deepEqual(fullChunk.sampleSizes, [10, 10]);

  // 未知 field を無視した結果は、同じ既知 field だけの full header と同じ canonical bytes になる
  const plainBlock = minimalFullBlock(2, 0);
  pushScalarField(plainBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 10);
  const plainChunk = decodeFullChunk(
    fullObject(
      plainBlock,
      Array.from({ length: 20 }, () => 0xab),
    ),
  );
  assertBytesEqual(
    reconstructCanonicalChunk(fullChunk, audioTrackInfo()),
    Array.from(reconstructCanonicalChunk(plainChunk, audioTrackInfo())),
  );

  // delta header でも未知の偶数 ID 30 と未知の奇数 ID 31 を読み飛ばし、
  // 後続の ID 20 (sequence step +1) を正しく読めること
  const deltaBlock = [0x1e, 0x63, 0x1f, 0x03, 0xaa, 0xbb, 0xcc, 0x14, 0x02];
  const deltaResult = decodeObject(
    deltaObject(
      deltaBlock,
      Array.from({ length: 20 }, () => 0xab),
    ),
    fullResult.nextState,
    audioTrackInfo(),
  );
  const deltaChunk = expectChunk(deltaResult);
  assert.equal(deltaChunk.sequenceNumber, 1);
  assert.equal(deltaChunk.baseMediaDecodeTime, 2048n);
  assert.deepEqual(deltaChunk.sampleSizes, [10, 10]);
});

// §7.3: 同じ field ID が 1 つの property block に 2 回現れてはならず、受信側は拒否する。
// 未知の field ID の重複も同じ規則で拒否する。
test("duplicate field IDs are rejected in full and delta headers", () => {
  // ID 14 (trunSampleCount) の重複
  const duplicateEven = fullObject([0x0a, 0x00, 0x0e, 0x02, 0x0e, 0x02], [0xab, 0xab]);
  const evenError = expectMalformed(() => decodeFresh(duplicateEven));
  assert.include(evenError.message, "14", "重複した field ID をメッセージに含めること");

  // ID 1 (trunSampleSizes) の重複
  const duplicateOdd = fullObject(
    [0x0a, 0x00, 0x0e, 0x02, 0x01, 0x01, 0x64, 0x01, 0x01, 0x64],
    Array.from({ length: 220 }, () => 0xab),
  );
  expectMalformed(() => decodeFresh(duplicateOdd));

  // 未知の偶数 ID 30 の重複も拒否する
  const duplicateUnknown = fullObject(minimalFullBlock(0, 0).concat([0x1e, 0x01, 0x1e, 0x02]), []);
  expectMalformed(() => decodeFresh(duplicateUnknown));

  // delta header の ID 20 の重複
  const fullResult = decodeObject(
    fullObject(
      minimalFullBlock(2, 0).concat([0x06, 0x0a]),
      Array.from({ length: 20 }, () => 0xab),
    ),
    new GroupState(),
    audioTrackInfo(),
  );
  expectMalformed(() =>
    decodeObject(
      deltaObject(
        [0x14, 0x02, 0x14, 0x02],
        Array.from({ length: 20 }, () => 0xab),
      ),
      fullResult.nextState,
      audioTrackInfo(),
    ),
  );
});

// §7.3 / §10.1: ID 10 (tfdtBaseMediaDecodeTime) と ID 18 (mfhdSequenceNumber) は
// full header だけに、ID 20 (mfhdSequenceNumberStep) と ID 27 (deltaDeletedLocmafIDs) は
// delta header だけに現れる。違反は malformed とする。
test("header kind restrictions are enforced for full-only and delta-only fields", () => {
  // full header に ID 20 (step) は現れない
  const fullStepBlock = minimalFullBlock(0, 0);
  pushScalarField(fullStepBlock, LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, 2);
  const fullStepError = expectMalformed(() => decodeFresh(fullObject(fullStepBlock, [])));
  assert.include(fullStepError.message, "20");

  // full header に ID 27 (deletion marker) は現れない
  const fullDeletedBlock = minimalFullBlock(0, 0);
  pushListField(fullDeletedBlock, LocmafFieldId.DELTA_DELETED_LOCMAF_IDS, [12]);
  const fullDeletedError = expectMalformed(() => decodeFresh(fullObject(fullDeletedBlock, [])));
  assert.include(fullDeletedError.message, "27");

  // delta header に ID 10 (BMDT) は現れない
  const fullResult = decodeObject(
    fullObject(minimalFullBlock(1, 0), [0xaa]),
    new GroupState(),
    audioTrackInfo(),
  );
  const deltaBmdtBlock: number[] = [];
  pushScalarField(deltaBmdtBlock, LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 0);
  const deltaBmdtError = expectMalformed(() =>
    decodeObject(deltaObject(deltaBmdtBlock, [0xaa]), fullResult.nextState, audioTrackInfo()),
  );
  assert.include(deltaBmdtError.message, "10");

  // delta header に ID 18 (sequence number) は現れない
  const deltaSequenceBlock: number[] = [];
  pushScalarField(deltaSequenceBlock, LocmafFieldId.MFHD_SEQUENCE_NUMBER, 1);
  const deltaSequenceError = expectMalformed(() =>
    decodeObject(deltaObject(deltaSequenceBlock, [0xaa]), fullResult.nextState, audioTrackInfo()),
  );
  assert.include(deltaSequenceError.message, "18");
});

// §10.3 / §11.1: full header は trunSampleCount (ID 14) と tfdtBaseMediaDecodeTime (ID 10)
// を必ず持つ。片方だけ、または両方無い full header は malformed とする。
test("full header requires trunSampleCount and tfdtBaseMediaDecodeTime", () => {
  // ID 14 が無い full header
  const missingCount = expectMalformed(() => decodeFresh(fullObject([0x0a, 0x00], [0xab])));
  assert.include(missingCount.message, "14");
  // ID 10 が無い full header
  const missingBmdt = expectMalformed(() => decodeFresh(fullObject([0x0e, 0x01], [0xab])));
  assert.include(missingBmdt.message, "10");
  // 必須 field が両方無い full header
  expectMalformed(() => decodeFresh(fullObject([], [])));
  // properties_length = 0 の full header も両方無いので malformed
  expectMalformed(() => decodeFresh(new Uint8Array([...fullHeaderElement([]), 0xab])));
});

// §10.1 / §18: wire は vi64 なので u32 を超える値も表現できるが、各 field の値域は
// wire の型で制限される。ID 18 は 0xFFFFFFFF 以下、tfhd の u32 field、CENC の
// u16 / u32 / u8 field はそれぞれの上限を超えたら拒否する。
test("scalar and list field widths are bounded by their wire types", () => {
  // ID 18 (mfhdSequenceNumber) = 2^32 は u32 に収まらない
  const sequenceBlock = minimalFullBlock(1, 0);
  pushScalarField(sequenceBlock, LocmafFieldId.MFHD_SEQUENCE_NUMBER, 0x1_0000_0000n);
  expectMalformed(() => decodeFresh(fullObject(sequenceBlock, [0xab])));

  // ID 2 (tfhdSampleDescriptionIndex) = 2^32 は u32 に収まらない
  const indexBlock = minimalFullBlock(1, 0);
  pushScalarField(indexBlock, LocmafFieldId.TFHD_SAMPLE_DESCRIPTION_INDEX, 0x1_0000_0000n);
  expectMalformed(() => decodeFresh(fullObject(indexBlock, [0xab])));

  // ID 14 (trunSampleCount) = 2^32 も u32 に収まらない
  expectMalformed(() => decodeFresh(fullObject(minimalFullBlock(0x1_0000_0000n, 0), [])));

  // 保護 track 上の CENC field の幅。ID 11 / 13 は u16、ID 15 は u32、ID 16 は u8。
  const protectedTrack = protectedAudioTrackInfo(8);
  const subsampleCountBlock = minimalFullBlock(1, 0);
  pushListField(subsampleCountBlock, LocmafFieldId.SENC_SUBSAMPLE_COUNT, [65_536]);
  expectMalformed(() => decodeFresh(fullObject(subsampleCountBlock, []), protectedTrack));

  const clearDataBlock = minimalFullBlock(1, 0);
  pushListField(clearDataBlock, LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA, [65_536]);
  expectMalformed(() => decodeFresh(fullObject(clearDataBlock, []), protectedTrack));

  const protectedDataBlock = minimalFullBlock(1, 0);
  pushListField(protectedDataBlock, LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA, [0x1_0000_0000n]);
  expectMalformed(() => decodeFresh(fullObject(protectedDataBlock, []), protectedTrack));

  const ivSizeBlock = minimalFullBlock(1, 0);
  pushScalarField(ivSizeBlock, LocmafFieldId.SENC_PER_SAMPLE_IV_SIZE, 256);
  expectMalformed(() => decodeFresh(fullObject(ivSizeBlock, []), protectedTrack));
});

// 実装は sample 数に比例する配列を確保するため 65,536 の防御的上限を持つ。
// 65,536 ちょうどは受理し、65,537 以上は malformed として拒否する。
test("trunSampleCount accepts 65536 and rejects larger values", () => {
  const chunk = decodeFullChunk(fullObject(minimalFullBlock(65_536, 0), []));
  assert.equal(chunk.sampleCount, 65_536);
  assert.equal(chunk.sampleSizes.length, 65_536);
  assert.isTrue(chunk.sampleSizes.every((size) => size === 0));
  assert.equal(chunk.sampleDurations.length, 65_536);
  assert.isTrue(chunk.sampleDurations.every((duration) => duration === 1024));

  expectMalformed(() => decodeFresh(fullObject(minimalFullBlock(65_537, 0), [])));
});

// §7.3 / §7.4: trunSampleCompositionTimeOffsets (ID 5) の要素は full / delta の
// どちらでも zigzag vi64 である。負の offset は trun version 1 でしか運べない。
test("composition time offsets are zigzag in both header kinds", () => {
  // full header: ID 10 = 0、ID 14 = 2、ID 5 = zigzag([-1, 2]) = [1, 4]
  const fullBlock = [0x0a, 0x00, 0x0e, 0x02, 0x05, 0x02, 0x01, 0x04];
  const fullResult = decodeObject(fullObject(fullBlock, []), new GroupState(), audioTrackInfo());
  const first = expectChunk(fullResult);
  assert.deepEqual(first.compositionTimeOffsets, [-1, 2]);

  // delta header: 前の chunk との差分 [1, -5] を zigzag で [2, 9] として運ぶ
  const deltaBlock = [0x05, 0x02, 0x02, 0x09];
  const next = expectChunk(
    decodeObject(deltaObject(deltaBlock, []), fullResult.nextState, audioTrackInfo()),
  );
  assert.deepEqual(next.compositionTimeOffsets, [0, -3]);
  assert.equal(next.baseMediaDecodeTime, 2048n);
});

// §7.3: ID 9 (sencInitializationVector) は full / delta のどちらでも生バイト列を
// そのまま運び、delta では上書きする。0xFF は vi64 の先頭バイトとしては 9 バイト形を
// 要求する値だが、生バイト列なので framing の影響を受けない。
test("initialization vectors are raw bytes and delta overwrites them", () => {
  const trackInfo = protectedAudioTrackInfo(2);
  // full header: ID 10 = 0、ID 14 = 2、ID 9 = 4 バイト (2 sample x IV size 2)
  const fullBlock = [0x0a, 0x00, 0x0e, 0x02, 0x09, 0x04, 0xff, 0x00, 0x80, 0x01];
  const fullResult = decodeObject(fullObject(fullBlock, []), new GroupState(), trackInfo);
  const firstCenc = expectCenc(expectChunk(fullResult));
  assert.equal(firstCenc.perSampleIvSize, 2);
  assertBytesEqual(firstCenc.initializationVectors, [0xff, 0x00, 0x80, 0x01]);
  assert.isUndefined(firstCenc.subsampleMap);

  // delta header: ID 9 を新しい生バイト列で上書きする (差分ではない)
  const deltaBlock = [0x09, 0x04, 0xfe, 0xed, 0xbe, 0xef];
  const next = expectChunk(
    decodeObject(deltaObject(deltaBlock, []), fullResult.nextState, trackInfo),
  );
  const nextCenc = expectCenc(next);
  assert.equal(nextCenc.perSampleIvSize, 2);
  assertBytesEqual(nextCenc.initializationVectors, [0xfe, 0xed, 0xbe, 0xef]);
});

// §10.5 / §12.4: ID 27 (deltaDeletedLocmafIDs) の要素は zigzag ではない符号なし
// vi64 の field ID である。ID 12 (trunFirstSampleFlags) を削除して flags を既定値に戻す。
test("deltaDeletedLocmafIDs uses plain unsigned field IDs", () => {
  // full header: ID 10 = 0、ID 14 = 2、ID 12 = 1
  // 先頭 sample の flags だけ 1 になり、残りは trex の既定値 0 になる。
  const fullBlock = [0x0a, 0x00, 0x0e, 0x02, 0x0c, 0x01];
  const fullResult = decodeObject(fullObject(fullBlock, []), new GroupState(), audioTrackInfo());
  const first = expectChunk(fullResult);
  assert.deepEqual(first.sampleFlags, [1, 0]);

  // delta header: ID 27 のリスト [12]。12 は zigzag せず 0x0C をそのまま置く。
  // zigzag で符号化すると 24 (0x18) になり、ID 12 を削除できない。
  const deltaBlock = [0x1b, 0x01, 0x0c];
  const next = expectChunk(
    decodeObject(deltaObject(deltaBlock, []), fullResult.nextState, audioTrackInfo()),
  );
  assert.deepEqual(next.sampleFlags, [0, 0]);
});

// §12.4: 削除は差分より先に適用する。ID 12 を削除し、同じ delta で ID 12 の差分を
// 運ぶと、前回値 0 からの差分として扱われる。
test("deletions are applied before deltas for the same field", () => {
  const fullBlock = minimalFullBlock(2, 0);
  pushScalarField(fullBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 10);
  pushScalarField(fullBlock, LocmafFieldId.TRUN_FIRST_SAMPLE_FLAGS, 1);
  const fullResult = decodeObject(
    fullObject(
      fullBlock,
      Array.from({ length: 20 }, () => 0xab),
    ),
    new GroupState(),
    audioTrackInfo(),
  );
  const first = expectChunk(fullResult);
  assert.deepEqual(first.sampleFlags, [1, 0]);

  const deltaBlock: number[] = [];
  pushListField(deltaBlock, LocmafFieldId.DELTA_DELETED_LOCMAF_IDS, [12]);
  pushDeltaScalarField(deltaBlock, LocmafFieldId.TRUN_FIRST_SAMPLE_FLAGS, 5n);
  const next = expectChunk(
    decodeObject(
      deltaObject(
        deltaBlock,
        Array.from({ length: 20 }, () => 0xab),
      ),
      fullResult.nextState,
      audioTrackInfo(),
    ),
  );
  assert.deepEqual(next.sampleFlags, [5, 0], "削除後の前回値 0 に差分 5 を足した flags になること");
});

// §12.5: properties_length == 0 の delta header は「前の chunk から何も変わっていない」を
// 意味し、有効である。wire 上は delta header 要素と mdat payload だけになる。
test("empty delta is valid and keeps the previous chunk state", () => {
  // full header: BMDT 1000、n = 2、durations [100, 200]、sizes [10, 20] (ID 1 = [10])
  const fullBlock = minimalFullBlock(2, 1000);
  pushListField(fullBlock, LocmafFieldId.TRUN_SAMPLE_DURATIONS, [100, 200]);
  pushListField(fullBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [10]);
  const fullResult = decodeObject(
    fullObject(
      fullBlock,
      Array.from({ length: 30 }, () => 0xab),
    ),
    new GroupState(),
    audioTrackInfo(),
  );
  const first = expectChunk(fullResult);
  assert.equal(first.baseMediaDecodeTime, 1000n);
  assert.deepEqual(first.sampleDurations, [100, 200]);
  assert.deepEqual(first.sampleSizes, [10, 20]);

  // properties_length = 0 の delta Object。先頭 2 バイトが element_type 3 と length 0。
  const delta = new Uint8Array([0x03, 0x00, ...Array.from({ length: 30 }, () => 0xab)]);
  const deltaResult = decodeObject(delta, fullResult.nextState, audioTrackInfo());
  const next = expectChunk(deltaResult);
  assert.equal(deltaResult.object.kind, "chunk");
  if (deltaResult.object.kind === "chunk") {
    assert.equal(deltaResult.object.header.kind, "delta");
  }
  assert.equal(next.sampleCount, 2);
  assert.equal(next.baseMediaDecodeTime, 1300n, "1000 + (100 + 200)");
  assert.equal(next.sequenceNumber, 0, "step 0 なので変わらない");
  assert.deepEqual(next.sampleDurations, [100, 200]);
  assert.deepEqual(next.sampleSizes, [10, 20]);
  assertBytesEqual(
    next.mdatPayload,
    Array.from({ length: 30 }, () => 0xab),
  );
});

// §12.2: delta の BMDT は、前の chunk の effective な sample duration の合計を
// 前の BMDT に足して導出する。per-sample field が無い場合は trex の既定値を使い、
// n == 0 の event-only chunk では合計が 0 になる。
test("delta derives baseMediaDecodeTime from trex default durations and event-only chunks", () => {
  // trex の既定 duration 1024 x 2 sample = 2048
  const fullBlock = minimalFullBlock(2, 0);
  pushScalarField(fullBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 10);
  const fullResult = decodeObject(
    fullObject(
      fullBlock,
      Array.from({ length: 20 }, () => 0xab),
    ),
    new GroupState(),
    audioTrackInfo(),
  );
  const first = expectChunk(fullResult);
  assert.deepEqual(first.sampleDurations, [1024, 1024]);
  const next = expectChunk(
    decodeObject(
      deltaObject(
        [],
        Array.from({ length: 20 }, () => 0xab),
      ),
      fullResult.nextState,
      audioTrackInfo(),
    ),
  );
  assert.equal(next.baseMediaDecodeTime, 2048n);
  assert.deepEqual(next.sampleDurations, [1024, 1024]);

  // event-only chunk (n == 0) は duration 合計が 0 なので BMDT が変わらない
  const eventResult = decodeObject(
    fullObject(minimalFullBlock(0, 5000), []),
    new GroupState(),
    audioTrackInfo(),
  );
  const eventChunk = expectChunk(eventResult);
  assert.equal(eventChunk.baseMediaDecodeTime, 5000n);
  assert.equal(eventChunk.sampleCount, 0);
  const eventNext = expectChunk(
    decodeObject(deltaObject([], []), eventResult.nextState, audioTrackInfo()),
  );
  assert.equal(eventNext.baseMediaDecodeTime, 5000n);
  assert.equal(eventNext.sampleCount, 0);
  assert.deepEqual(eventNext.sampleDurations, []);
  assert.deepEqual(eventNext.sampleSizes, []);
  assertBytesEqual(eventNext.mdatPayload, []);
});

// §12.3: delta の sequence number は前の値と step から導出する。
// ID 20 (mfhdSequenceNumberStep) は zigzag の差分であり、省略時は step を維持する。
test("delta sequence number steps, persists, and resets", () => {
  // full header: ID 10 = 0、ID 14 = 2、ID 18 = 10、ID 6 = 10
  const fullBlock = minimalFullBlock(2, 0);
  pushScalarField(fullBlock, LocmafFieldId.MFHD_SEQUENCE_NUMBER, 10);
  pushScalarField(fullBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 10);
  const fullResult = decodeObject(
    fullObject(
      fullBlock,
      Array.from({ length: 20 }, () => 0xab),
    ),
    new GroupState(),
    audioTrackInfo(),
  );
  assert.equal(expectChunk(fullResult).sequenceNumber, 10);

  // ID 20 に zigzag(1) = 2 を置くと step が +1 になる
  const stepBlock: number[] = [];
  pushDeltaScalarField(stepBlock, LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, 1n);
  const steppedResult = decodeObject(
    deltaObject(
      stepBlock,
      Array.from({ length: 20 }, () => 0xab),
    ),
    fullResult.nextState,
    audioTrackInfo(),
  );
  assert.equal(expectChunk(steppedResult).sequenceNumber, 11);

  // ID 20 を省略すると step を維持するので、次の空 delta でも +1 される
  const keptResult = decodeObject(
    deltaObject(
      [],
      Array.from({ length: 20 }, () => 0xab),
    ),
    steppedResult.nextState,
    audioTrackInfo(),
  );
  assert.equal(expectChunk(keptResult).sequenceNumber, 12);

  // ID 20 に zigzag(-1) = 1 を置くと step が 0 に戻る
  const resetBlock: number[] = [];
  pushDeltaScalarField(resetBlock, LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, -1n);
  const resetResult = decodeObject(
    deltaObject(
      resetBlock,
      Array.from({ length: 20 }, () => 0xab),
    ),
    keptResult.nextState,
    audioTrackInfo(),
  );
  assert.equal(expectChunk(resetResult).sequenceNumber, 12);
});

// §12.3 / §18: sequence_number = (previous + step) mod 2^32 で、0xFFFFFFFF から
// step +1 で 0 に wrap する。step は -2^31〜2^31-1 の範囲でなければならず、
// 外れた場合は malformed として拒否する。
test("delta sequence number wraps modulo 32 bits and enforces the step range", () => {
  const mdatPayload = Array.from({ length: 20 }, () => 0xab);
  const reference = (sequenceNumber?: number): DecodeObjectResult => {
    const block = minimalFullBlock(2, 0);
    pushScalarField(block, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 10);
    if (sequenceNumber !== undefined) {
      pushScalarField(block, LocmafFieldId.MFHD_SEQUENCE_NUMBER, sequenceNumber);
    }
    return decodeObject(fullObject(block, mdatPayload), new GroupState(), audioTrackInfo());
  };
  const deltaWithStep = (step: bigint): Uint8Array => {
    const block: number[] = [];
    pushDeltaScalarField(block, LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, step);
    return deltaObject(block, mdatPayload);
  };

  // 0xFFFFFFFF から step +1 で 0 に wrap する
  const wrapState = reference(0xffff_ffff);
  assert.equal(expectChunk(wrapState).sequenceNumber, 0xffff_ffff);
  const wrapped = decodeObject(deltaWithStep(1n), wrapState.nextState, audioTrackInfo());
  assert.equal(expectChunk(wrapped).sequenceNumber, 0);

  // step の上限 2^31-1 は受理し、次の +1 で 2^31 になって範囲外になるため拒否する
  const maxStepState = reference();
  const maxStepResult = decodeObject(
    deltaWithStep(2_147_483_647n),
    maxStepState.nextState,
    audioTrackInfo(),
  );
  assert.equal(expectChunk(maxStepResult).sequenceNumber, 2_147_483_647);
  expectMalformed(() => decodeObject(deltaWithStep(1n), maxStepResult.nextState, audioTrackInfo()));

  // step の下限 -2^31 は受理し、次の -1 で -2^31-1 になって範囲外になるため拒否する
  const minStepState = reference();
  const minStepResult = decodeObject(
    deltaWithStep(-2_147_483_648n),
    minStepState.nextState,
    audioTrackInfo(),
  );
  // (0 + (-2^31)) mod 2^32 = 2^31
  assert.equal(expectChunk(minStepResult).sequenceNumber, 2_147_483_648);
  expectMalformed(() =>
    decodeObject(deltaWithStep(-1n), minStepResult.nextState, audioTrackInfo()),
  );

  // 1 回の差分で範囲を超える値 (2^31 と -2^31-1) は直接拒否する
  const directOver = reference();
  expectMalformed(() =>
    decodeObject(deltaWithStep(2_147_483_648n), directOver.nextState, audioTrackInfo()),
  );
  const directUnder = reference();
  expectMalformed(() =>
    decodeObject(deltaWithStep(-2_147_483_649n), directUnder.nextState, audioTrackInfo()),
  );
});

// §7.1: full header は受信側の in-group delta state を捨て、新しい参照にする。
// mid-group の full header で参照が re-anchor されることを、後続の delta の
// BMDT と effective 値で確認する。
test("a mid-group full header re-anchors the reference state", () => {
  // 1 個目の full chunk: BMDT 0、durations [100, 200]、sizes [10, 20]
  const firstBlock = minimalFullBlock(2, 0);
  pushListField(firstBlock, LocmafFieldId.TRUN_SAMPLE_DURATIONS, [100, 200]);
  pushListField(firstBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [10]);
  const firstResult = decodeObject(
    fullObject(
      firstBlock,
      Array.from({ length: 30 }, () => 0xab),
    ),
    new GroupState(),
    audioTrackInfo(),
  );
  assert.equal(expectChunk(firstResult).baseMediaDecodeTime, 0n);

  // 2 個目の full chunk: BMDT 5000、sequence 7、durations [300, 400]、sizes [30, 40]
  const secondBlock = minimalFullBlock(2, 5000);
  pushListField(secondBlock, LocmafFieldId.TRUN_SAMPLE_DURATIONS, [300, 400]);
  pushListField(secondBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [30]);
  pushScalarField(secondBlock, LocmafFieldId.MFHD_SEQUENCE_NUMBER, 7);
  const secondResult = decodeObject(
    fullObject(
      secondBlock,
      Array.from({ length: 70 }, () => 0xab),
    ),
    firstResult.nextState,
    audioTrackInfo(),
  );
  const secondChunk = expectChunk(secondResult);
  assert.equal(secondChunk.baseMediaDecodeTime, 5000n);
  assert.equal(secondChunk.sequenceNumber, 7);

  // 2 個目の full chunk を参照する空 delta。BMDT は 5000 + (300 + 400)。
  const third = expectChunk(
    decodeObject(
      deltaObject(
        [],
        Array.from({ length: 70 }, () => 0xab),
      ),
      secondResult.nextState,
      audioTrackInfo(),
    ),
  );
  assert.equal(third.baseMediaDecodeTime, 5700n);
  assert.equal(third.sequenceNumber, 7);
  assert.deepEqual(third.sampleDurations, [300, 400]);
  assert.deepEqual(third.sampleSizes, [30, 40]);
});

// §12.1.1: list の長さは effective な trunSampleCount で決まる。長くなった要素は
// 絶対値、短くなった要素は切り捨てになる。n = 2 -> 3 -> 2 の往復で確認する。
test("delta handles list length growth and shrinkage", () => {
  // full header: BMDT 0、n = 2、durations [100, 200]、sizes [10, 20] (ID 1 = [10])
  const fullBlock = minimalFullBlock(2, 0);
  pushListField(fullBlock, LocmafFieldId.TRUN_SAMPLE_DURATIONS, [100, 200]);
  pushListField(fullBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [10]);
  const fullResult = decodeObject(
    fullObject(
      fullBlock,
      Array.from({ length: 30 }, () => 0xab),
    ),
    new GroupState(),
    audioTrackInfo(),
  );
  assert.equal(expectChunk(fullResult).sampleCount, 2);

  // n = 3 に増やす。durations は [0, 0, 300]、sizes は [0, 20] の差分を運ぶ。
  // 前回のリストより長くなった末尾は絶対値として扱われる。
  const growBlock: number[] = [];
  pushDeltaScalarField(growBlock, LocmafFieldId.TRUN_SAMPLE_COUNT, 1n);
  pushSignedListField(growBlock, LocmafFieldId.TRUN_SAMPLE_DURATIONS, [0n, 0n, 300n]);
  pushSignedListField(growBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [0n, 20n]);
  const grownResult = decodeObject(
    deltaObject(
      growBlock,
      Array.from({ length: 60 }, () => 0xab),
    ),
    fullResult.nextState,
    audioTrackInfo(),
  );
  const grown = expectChunk(grownResult);
  assert.equal(grown.sampleCount, 3);
  assert.deepEqual(grown.sampleDurations, [100, 200, 300]);
  assert.deepEqual(grown.sampleSizes, [10, 20, 30]);
  // BMDT は前の chunk の duration 合計 100 + 200 を足した 300
  assert.equal(grown.baseMediaDecodeTime, 300n);

  // n = 2 に減らす。durations は [0, 0]、sizes は [0] の差分だけを運び、残りは切り捨てる。
  const shrinkBlock: number[] = [];
  pushDeltaScalarField(shrinkBlock, LocmafFieldId.TRUN_SAMPLE_COUNT, -1n);
  pushSignedListField(shrinkBlock, LocmafFieldId.TRUN_SAMPLE_DURATIONS, [0n, 0n]);
  pushSignedListField(shrinkBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [0n]);
  const shrunk = expectChunk(
    decodeObject(
      deltaObject(
        shrinkBlock,
        Array.from({ length: 30 }, () => 0xab),
      ),
      grownResult.nextState,
      audioTrackInfo(),
    ),
  );
  assert.equal(shrunk.sampleCount, 2);
  assert.deepEqual(shrunk.sampleDurations, [100, 200]);
  assert.deepEqual(shrunk.sampleSizes, [10, 20]);
  // BMDT は 300 + (100 + 200 + 300)
  assert.equal(shrunk.baseMediaDecodeTime, 900n);
});

// §12.1.1: current shorter の位置には bytes が運ばれず、受信側は継承したリストを
// len(current) へ切り詰める。ID 1 (trunSampleSizes) は n - 1 個、n == 0 では
// 表現されないことも合わせて確認する。
test("delta truncates inherited lists when the sample count shrinks", () => {
  // durations と ID 6 の default size を継承して n = 3 -> 2 に減らす
  const fullBlock = minimalFullBlock(3, 0);
  pushListField(fullBlock, LocmafFieldId.TRUN_SAMPLE_DURATIONS, [100, 200, 300]);
  pushScalarField(fullBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 10);
  const fullResult = decodeObject(
    fullObject(
      fullBlock,
      Array.from({ length: 30 }, () => 0xab),
    ),
    new GroupState(),
    audioTrackInfo(),
  );
  const shrinkBlock: number[] = [];
  pushDeltaScalarField(shrinkBlock, LocmafFieldId.TRUN_SAMPLE_COUNT, -1n);
  const shrunk = expectChunk(
    decodeObject(
      deltaObject(
        shrinkBlock,
        Array.from({ length: 20 }, () => 0xab),
      ),
      fullResult.nextState,
      audioTrackInfo(),
    ),
  );
  assert.equal(shrunk.sampleCount, 2);
  assert.deepEqual(shrunk.sampleDurations, [100, 200]);
  assert.deepEqual(shrunk.sampleSizes, [10, 10]);
  // 前の chunk の duration 合計 100 + 200 + 300
  assert.equal(shrunk.baseMediaDecodeTime, 600n);

  // ID 1 (trunSampleSizes) も n - 1 へ切り詰める。n = 3 -> 2 で ID 1 は [10, 20] -> [10]。
  const sizedFullBlock = minimalFullBlock(3, 0);
  pushListField(sizedFullBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [10, 20]);
  const sizedFullResult = decodeObject(
    fullObject(
      sizedFullBlock,
      Array.from({ length: 60 }, () => 0xab),
    ),
    new GroupState(),
    audioTrackInfo(),
  );
  assert.deepEqual(expectChunk(sizedFullResult).sampleSizes, [10, 20, 30]);
  const sizedShrinkBlock: number[] = [];
  pushDeltaScalarField(sizedShrinkBlock, LocmafFieldId.TRUN_SAMPLE_COUNT, -1n);
  const sizedShrunk = expectChunk(
    decodeObject(
      deltaObject(
        sizedShrinkBlock,
        Array.from({ length: 20 }, () => 0xab),
      ),
      sizedFullResult.nextState,
      audioTrackInfo(),
    ),
  );
  assert.equal(sizedShrunk.sampleCount, 2);
  assert.deepEqual(sizedShrunk.sampleSizes, [10, 10]);

  // n = 0 に落とす delta では、継承した per-sample リストが空になり ID 1 も消える
  const zeroBlock: number[] = [];
  pushDeltaScalarField(zeroBlock, LocmafFieldId.TRUN_SAMPLE_COUNT, -3n);
  const zeroed = expectChunk(
    decodeObject(deltaObject(zeroBlock, []), sizedFullResult.nextState, audioTrackInfo()),
  );
  assert.equal(zeroed.sampleCount, 0);
  assert.deepEqual(zeroed.sampleDurations, []);
  assert.deepEqual(zeroed.sampleSizes, []);
  assertBytesEqual(zeroed.mdatPayload, []);
  // 前の chunk の duration 合計 1024 x 3
  assert.equal(zeroed.baseMediaDecodeTime, 3072n);
});

// §12.4: 前の chunk が表現していた field が現在の chunk に無い場合、ID 27
// (deltaDeletedLocmafIDs) で削除する。§12.1.1 / §11.2: 全 sample が同じ size に
// なると ID 1 (trunSampleSizes) は消え、ID 6 (tfhdDefaultSampleSize) が現れる。
test("delta deletes trunSampleSizes when sizes become uniform", () => {
  // full header: BMDT 0、n = 2、ID 1 = [10] なので sizes = [10, 20]、mdat 30
  const fullBlock = minimalFullBlock(2, 0);
  pushListField(fullBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [10]);
  const fullResult = decodeObject(
    fullObject(
      fullBlock,
      Array.from({ length: 30 }, () => 0xab),
    ),
    new GroupState(),
    audioTrackInfo(),
  );
  assert.deepEqual(expectChunk(fullResult).sampleSizes, [10, 20]);

  // delta header: ID 6 に zigzag(15) = 30 (0x1E)、ID 27 に削除対象 ID 1 を
  // plain unsigned の 0x01 で置く。properties_length は 5。
  const deltaBytes = new Uint8Array([
    0x03,
    0x05,
    0x06,
    0x1e,
    0x1b,
    0x01,
    0x01,
    ...Array.from({ length: 30 }, () => 0xab),
  ]);
  const next = expectChunk(decodeObject(deltaBytes, fullResult.nextState, audioTrackInfo()));
  assert.deepEqual(next.sampleSizes, [15, 15]);
  assert.equal(next.baseMediaDecodeTime, 2048n);
});

// §12.4: sample count には既定値が無いため削除できない。ID 27 に ID 14 を
// 列挙した delta は malformed として拒否する。
test("delta rejects deletion of trunSampleCount", () => {
  const fullResult = decodeObject(
    fullObject(
      minimalFullBlock(2, 0).concat([0x06, 0x0a]),
      Array.from({ length: 20 }, () => 0xab),
    ),
    new GroupState(),
    audioTrackInfo(),
  );
  const deltaBlock: number[] = [];
  pushListField(deltaBlock, LocmafFieldId.DELTA_DELETED_LOCMAF_IDS, [14]);
  expectMalformed(() =>
    decodeObject(
      deltaObject(
        deltaBlock,
        Array.from({ length: 20 }, () => 0xab),
      ),
      fullResult.nextState,
      audioTrackInfo(),
    ),
  );
});

// §12.3: ID 27 に ID 20 (mfhdSequenceNumberStep) を列挙すると step が 0 に戻る。
// その後の delta は step 0 を維持する。
test("delta deletion resets the sequence number step", () => {
  const fullResult = decodeObject(
    fullObject(
      minimalFullBlock(2, 0).concat([0x06, 0x0a]),
      Array.from({ length: 20 }, () => 0xab),
    ),
    new GroupState(),
    audioTrackInfo(),
  );
  // step +1 で sequence number を 1 にする
  const stepBlock: number[] = [];
  pushDeltaScalarField(stepBlock, LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, 1n);
  const steppedResult = decodeObject(
    deltaObject(
      stepBlock,
      Array.from({ length: 20 }, () => 0xab),
    ),
    fullResult.nextState,
    audioTrackInfo(),
  );
  assert.equal(expectChunk(steppedResult).sequenceNumber, 1);

  // ID 27 = [20] で step を 0 に戻す。sequence number は前の 1 のまま。
  const deleteStepBlock: number[] = [];
  pushListField(deleteStepBlock, LocmafFieldId.DELTA_DELETED_LOCMAF_IDS, [20]);
  const resetResult = decodeObject(
    deltaObject(
      deleteStepBlock,
      Array.from({ length: 20 }, () => 0xab),
    ),
    steppedResult.nextState,
    audioTrackInfo(),
  );
  assert.equal(expectChunk(resetResult).sequenceNumber, 1);

  // 空 delta でも step 0 が維持される
  const kept = expectChunk(
    decodeObject(
      deltaObject(
        [],
        Array.from({ length: 20 }, () => 0xab),
      ),
      resetResult.nextState,
      audioTrackInfo(),
    ),
  );
  assert.equal(kept.sequenceNumber, 1);
});

// §12.1.1 / §18: delta の per-sample リストの要素数は effective な trunSampleCount から
// 決まる。要素数が一致しない delta は拒否する。
test("delta rejects lists whose length does not match the effective sample count", () => {
  // ベース: n = 3、durations [100, 200, 300]、ID 6 = 10
  const fullBlock = minimalFullBlock(3, 0);
  pushListField(fullBlock, LocmafFieldId.TRUN_SAMPLE_DURATIONS, [100, 200, 300]);
  pushScalarField(fullBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 10);
  const fullResult = decodeObject(
    fullObject(
      fullBlock,
      Array.from({ length: 30 }, () => 0xab),
    ),
    new GroupState(),
    audioTrackInfo(),
  );

  // n を 2 に減らしつつ、ID 3 に 3 要素 (期待は 2) を運ぶ
  const wrongDurationBlock: number[] = [];
  pushDeltaScalarField(wrongDurationBlock, LocmafFieldId.TRUN_SAMPLE_COUNT, -1n);
  pushSignedListField(wrongDurationBlock, LocmafFieldId.TRUN_SAMPLE_DURATIONS, [0n, 0n, 0n]);
  expectMalformed(() =>
    decodeObject(
      deltaObject(
        wrongDurationBlock,
        Array.from({ length: 20 }, () => 0xab),
      ),
      fullResult.nextState,
      audioTrackInfo(),
    ),
  );

  // n を 2 に増やしたのに ID 1 (n - 1 = 2 個が必要) が前回の 1 個のまま残る場合は拒否する
  const sizedFullBlock = minimalFullBlock(2, 0);
  pushListField(sizedFullBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [10]);
  const sizedFullResult = decodeObject(
    fullObject(
      sizedFullBlock,
      Array.from({ length: 30 }, () => 0xab),
    ),
    new GroupState(),
    audioTrackInfo(),
  );
  const tooShortSizeBlock: number[] = [];
  pushDeltaScalarField(tooShortSizeBlock, LocmafFieldId.TRUN_SAMPLE_COUNT, 1n);
  expectMalformed(() =>
    decodeObject(
      deltaObject(
        tooShortSizeBlock,
        Array.from({ length: 30 }, () => 0xab),
      ),
      sizedFullResult.nextState,
      audioTrackInfo(),
    ),
  );

  // n == 0 に落とす delta で ID 1 を明示的に運ぶと拒否する
  const oneFullResult = decodeObject(
    fullObject(minimalFullBlock(1, 0), [0xaa]),
    new GroupState(),
    audioTrackInfo(),
  );
  const zeroWithSizesBlock: number[] = [];
  pushDeltaScalarField(zeroWithSizesBlock, LocmafFieldId.TRUN_SAMPLE_COUNT, -1n);
  pushSignedListField(zeroWithSizesBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, []);
  expectMalformed(() =>
    decodeObject(deltaObject(zeroWithSizesBlock, []), oneFullResult.nextState, audioTrackInfo()),
  );

  // 保護 track の sencSubsampleCount も n と一致しなければ拒否する
  const protectedTrack = protectedAudioTrackInfo(0);
  const protectedFullBlock = minimalFullBlock(2, 0);
  pushScalarField(protectedFullBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 100);
  pushListField(protectedFullBlock, LocmafFieldId.SENC_SUBSAMPLE_COUNT, [1, 1]);
  pushListField(protectedFullBlock, LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA, [4, 6]);
  pushListField(protectedFullBlock, LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA, [96, 94]);
  const protectedFullResult = decodeObject(
    fullObject(
      protectedFullBlock,
      Array.from({ length: 200 }, () => 0xab),
    ),
    new GroupState(),
    protectedTrack,
  );
  const wrongSubsampleBlock: number[] = [];
  pushDeltaScalarField(wrongSubsampleBlock, LocmafFieldId.TRUN_SAMPLE_COUNT, -1n);
  pushSignedListField(wrongSubsampleBlock, LocmafFieldId.SENC_SUBSAMPLE_COUNT, [0n, 0n]);
  expectMalformed(() =>
    decodeObject(
      deltaObject(
        wrongSubsampleBlock,
        Array.from({ length: 100 }, () => 0xab),
      ),
      protectedFullResult.nextState,
      protectedTrack,
    ),
  );
});

// ─── CENC ──────────────────────────────────────────────────────────────────

// §15.2 / §15.8: traf の中は tfhd -> tfdt -> trun -> saiz -> saio -> senc の順で、
// 保護された chunk の per-sample IV と subsample map から 3 つの box を再構成する。
// CENC の box を足しても trun.data_offset は moof サイズ + 8 のままで、saio.offset は
// moof 内の senc の先頭 + 16 を指す。
test("CENC reconstructs saiz, saio, and senc in order with golden bytes", () => {
  const trackInfo = protectedAudioTrackInfo(8);
  const chunk = audioChunk([100, 120], [1024, 1024]);
  chunk.cenc = makeCenc(8, range(1, 16), makeSubsampleMap([1, 1], [10, 20], [90, 100]));
  const bytes = reconstructCanonicalChunk(chunk, trackInfo);

  // moof は 181 バイト。内訳は mfhd 16 + traf (8 + tfhd 16 + tfdt 20 + trun 28 +
  // saiz 17 + saio 20 + senc 48)。
  assert.equal(readU32be(bytes, 0), 181);
  const trunStart = findBox(bytes, "trun");
  assert.equal(readU32be(bytes, trunStart + 16), 181 + 8, "data_offset は moof サイズ + 8");
  const saizStart = findBox(bytes, "saiz");
  const saioStart = findBox(bytes, "saio");
  const sencStart = findBox(bytes, "senc");
  assert.equal(saizStart, 96);
  assert.equal(saioStart, 113);
  assert.equal(sencStart, 133);

  // saiz: size = 17 (0x11)、version/flags = 0、default_sample_info_size = 16、
  // sample_count = 2。aux = IV 8 + subsample_count 2 + 6 x 1 = 16 で全 sample 同じ。
  const expectedSaiz = [
    0x00,
    0x00,
    0x00,
    0x11,
    ...fourCc("saiz"),
    0x00,
    0x00,
    0x00,
    0x00,
    0x10,
    0x00,
    0x00,
    0x00,
    0x02,
  ];
  assertBytesEqual(bytes.subarray(saizStart, saizStart + expectedSaiz.length), expectedSaiz);

  // saio: size = 20 (0x14)、version/flags = 0、entry_count = 1、
  // offset = moof 内の senc の位置 133 + 16 = 149 (0x95)
  const expectedSaio = [
    0x00,
    0x00,
    0x00,
    0x14,
    ...fourCc("saio"),
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0x95,
  ];
  assertBytesEqual(bytes.subarray(saioStart, saioStart + expectedSaio.length), expectedSaio);

  // senc: size = 48 (0x30)、version = 0、flags = senc_use_subsamples (0x000002)、
  // sample_count = 2。各 sample は IV 8 バイト + subsample_count (uint16) +
  // (BytesOfClearData uint16, BytesOfProtectedData uint32) の組。
  const expectedSenc = [
    0x00,
    0x00,
    0x00,
    0x30,
    ...fourCc("senc"),
    0x00,
    0x00,
    0x00,
    0x02,
    0x00,
    0x00,
    0x00,
    0x02,
    0x01,
    0x02,
    0x03,
    0x04,
    0x05,
    0x06,
    0x07,
    0x08,
    0x00,
    0x01,
    0x00,
    0x0a,
    0x00,
    0x00,
    0x00,
    0x5a,
    0x09,
    0x0a,
    0x0b,
    0x0c,
    0x0d,
    0x0e,
    0x0f,
    0x10,
    0x00,
    0x01,
    0x00,
    0x14,
    0x00,
    0x00,
    0x00,
    0x64,
  ];
  assertBytesEqual(bytes.subarray(sencStart, sencStart + expectedSenc.length), expectedSenc);

  // mdat は moof (181 バイト) の直後。size = 8 + 220 = 228 (0xE4)
  const expectedMdatHeader = [0x00, 0x00, 0x00, 0xe4, ...fourCc("mdat")];
  assertBytesEqual(bytes.subarray(181, 189), expectedMdatHeader);
  assert.equal(bytes.length, 181 + 8 + 220);
});

// §15.8: aux_size が sample ごとに違う場合、default_sample_info_size = 0 として
// n 個の sample_info_size 配列を出す。subsample_count = 0 の sample でも
// 2 バイトの subsample_count が senc に載り、aux_size に +2 が入る。
test("CENC saiz uses a per-sample array when aux sizes differ", () => {
  const trackInfo = protectedAudioTrackInfo(8);
  const chunk = audioChunk([220, 0], [1024, 1024]);
  chunk.cenc = makeCenc(8, range(1, 16), makeSubsampleMap([2, 0], [10, 20], [90, 100]));
  const bytes = reconstructCanonicalChunk(chunk, trackInfo);

  // moof は 183 バイト (saiz が 2 バイト増え、saio の位置が後ろにずれる)
  assert.equal(readU32be(bytes, 0), 183);
  const saizStart = findBox(bytes, "saiz");
  const saioStart = findBox(bytes, "saio");
  const sencStart = findBox(bytes, "senc");
  assert.equal(saizStart, 96);
  assert.equal(saioStart, 115);
  assert.equal(sencStart, 135);

  // sample[0] は subsample 2 個で aux = 8 + 2 + 6 x 2 = 22 (0x16)、
  // sample[1] は subsample 0 個で aux = 8 + 2 + 0 = 10 (0x0A)
  const expectedSaiz = [
    0x00,
    0x00,
    0x00,
    0x13,
    ...fourCc("saiz"),
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x02,
    0x16,
    0x0a,
  ];
  assertBytesEqual(bytes.subarray(saizStart, saizStart + expectedSaiz.length), expectedSaiz);

  const expectedSenc = [
    0x00,
    0x00,
    0x00,
    0x30,
    ...fourCc("senc"),
    0x00,
    0x00,
    0x00,
    0x02,
    0x00,
    0x00,
    0x00,
    0x02,
    0x01,
    0x02,
    0x03,
    0x04,
    0x05,
    0x06,
    0x07,
    0x08,
    0x00,
    0x02,
    0x00,
    0x0a,
    0x00,
    0x00,
    0x00,
    0x5a,
    0x00,
    0x14,
    0x00,
    0x00,
    0x00,
    0x64,
    0x09,
    0x0a,
    0x0b,
    0x0c,
    0x0d,
    0x0e,
    0x0f,
    0x10,
    0x00,
    0x00,
  ];
  assertBytesEqual(bytes.subarray(sencStart, sencStart + expectedSenc.length), expectedSenc);

  // saio の offset は moof 内の senc の位置 + 16
  assert.equal(readU32be(bytes, saioStart + 16), sencStart + 16);
});

// §13.1 / §15.8: cbcs のような per_sample_IV_size = 0 の track では senc は IV を
// 運ばず、flags = senc_use_subsamples と subsample map だけを運ぶ。decode 経路でも
// 同じ effective 値になり、同じ canonical bytes を再構成する。
test("CENC constant IV track reconstructs a subsample map without per-sample IVs", () => {
  const trackInfo = protectedAudioTrackInfo(0);
  const chunk = audioChunk([100, 120], [1024, 1024]);
  chunk.cenc = makeCenc(0, [], makeSubsampleMap([1, 1], [10, 20], [90, 100]));
  const bytes = reconstructCanonicalChunk(chunk, trackInfo);

  // saiz: aux = 0 + 2 + 6 x 1 = 8 で全 sample 同じ
  const saizStart = findBox(bytes, "saiz");
  const expectedSaiz = [
    0x00,
    0x00,
    0x00,
    0x11,
    ...fourCc("saiz"),
    0x00,
    0x00,
    0x00,
    0x00,
    0x08,
    0x00,
    0x00,
    0x00,
    0x02,
  ];
  assertBytesEqual(bytes.subarray(saizStart, saizStart + expectedSaiz.length), expectedSaiz);

  // senc: size = 32 (0x20)、flags = senc_use_subsamples、sample_count = 2。
  // per-sample IV は無く、各 sample は subsample_count 2 バイトと 1 組が続く。
  const sencStart = findBox(bytes, "senc");
  const expectedSenc = [
    0x00,
    0x00,
    0x00,
    0x20,
    ...fourCc("senc"),
    0x00,
    0x00,
    0x00,
    0x02,
    0x00,
    0x00,
    0x00,
    0x02,
    0x00,
    0x01,
    0x00,
    0x0a,
    0x00,
    0x00,
    0x00,
    0x5a,
    0x00,
    0x01,
    0x00,
    0x14,
    0x00,
    0x00,
    0x00,
    0x64,
  ];
  assertBytesEqual(bytes.subarray(sencStart, sencStart + expectedSenc.length), expectedSenc);

  // decode 経路: ID 11 / 13 / 15 だけを持つ full header (tenc の既定 IV サイズは 0)
  const fullBlock = minimalFullBlock(2, 0);
  pushListField(fullBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [100]);
  pushListField(fullBlock, LocmafFieldId.SENC_SUBSAMPLE_COUNT, [1, 1]);
  pushListField(fullBlock, LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA, [10, 20]);
  pushListField(fullBlock, LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA, [90, 100]);
  const decoded = expectChunk(
    decodeObject(
      fullObject(
        fullBlock,
        Array.from({ length: 220 }, () => 0xab),
      ),
      new GroupState(),
      trackInfo,
    ),
  );
  const decodedCenc = expectCenc(decoded);
  assert.equal(decodedCenc.perSampleIvSize, 0);
  assertBytesEqual(decodedCenc.initializationVectors, []);
  assert.deepEqual(decodedCenc.subsampleMap?.counts, [1, 1]);
  assert.deepEqual(decodedCenc.subsampleMap?.bytesOfClearData, [10, 20]);
  assert.deepEqual(decodedCenc.subsampleMap?.bytesOfProtectedData, [90, 100]);
  assertBytesEqual(
    reconstructCanonicalChunk(decoded, trackInfo),
    Array.from(bytes),
    "decode 経路でも同じ canonical bytes になること",
  );
});

// §15.8: per-sample IV サイズは ID 16、無ければ tenc の既定値を使う。ID 16 が
// tenc の既定値と異なる場合はその値が effective になる。ID 16 を省略した場合と
// 明示的に上書きした場合の両方で、decode 経路と手組み chunk の再構成が一致する。
test("CENC per-sample IV size defaults from tenc and can be overridden by ID 16", () => {
  const trackInfo = protectedAudioTrackInfo(8);
  const mdatPayload = Array.from({ length: 220 }, () => 0xab);

  // ID 16 を省略すると tenc の既定値 8 が使われる
  const defaultBlock = minimalFullBlock(2, 0);
  pushListField(defaultBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [100]);
  pushBytesField(defaultBlock, LocmafFieldId.SENC_INITIALIZATION_VECTOR, range(1, 16));
  const defaultChunk = expectChunk(
    decodeObject(fullObject(defaultBlock, mdatPayload), new GroupState(), trackInfo),
  );
  const defaultCenc = expectCenc(defaultChunk);
  assert.equal(defaultCenc.perSampleIvSize, 8);
  assertBytesEqual(defaultCenc.initializationVectors, range(1, 16));
  assert.isUndefined(defaultCenc.subsampleMap);
  const defaultManual = audioChunk([100, 120], [1024, 1024]);
  defaultManual.cenc = makeCenc(8, range(1, 16));
  assertBytesEqual(
    reconstructCanonicalChunk(defaultChunk, trackInfo),
    Array.from(reconstructCanonicalChunk(defaultManual, trackInfo)),
  );

  // ID 16 = 16 は tenc の既定値 8 を上書きする
  const overrideBlock = minimalFullBlock(2, 0);
  pushListField(overrideBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [100]);
  pushBytesField(overrideBlock, LocmafFieldId.SENC_INITIALIZATION_VECTOR, range(1, 32));
  pushScalarField(overrideBlock, LocmafFieldId.SENC_PER_SAMPLE_IV_SIZE, 16);
  const overrideChunk = expectChunk(
    decodeObject(fullObject(overrideBlock, mdatPayload), new GroupState(), trackInfo),
  );
  const overrideCenc = expectCenc(overrideChunk);
  assert.equal(overrideCenc.perSampleIvSize, 16);
  assertBytesEqual(overrideCenc.initializationVectors, range(1, 32));
  const overrideManual = audioChunk([100, 120], [1024, 1024]);
  overrideManual.cenc = makeCenc(16, range(1, 32));
  assertBytesEqual(
    reconstructCanonicalChunk(overrideChunk, trackInfo),
    Array.from(reconstructCanonicalChunk(overrideManual, trackInfo)),
  );
});

// §15.8: subsample map を持たない protected chunk は senc.flags = 0、senc は
// per-sample IV だけ、saiz は default_sample_info_size = per_sample_IV_size になる。
test("CENC without a subsample map reconstructs senc flags 0 and saiz IV size", () => {
  const trackInfo = protectedAudioTrackInfo(8);
  const chunk = audioChunk([10, 10], [1024, 1024]);
  chunk.cenc = makeCenc(8, range(1, 16));
  const bytes = reconstructCanonicalChunk(chunk, trackInfo);

  // moof は 161 バイト (mfhd 16 + traf 8 + tfhd 20 + tfdt 20 + trun 20 +
  // saiz 17 + saio 20 + senc 32)
  assert.equal(readU32be(bytes, 0), 161);
  const saizStart = findBox(bytes, "saiz");
  const saioStart = findBox(bytes, "saio");
  const sencStart = findBox(bytes, "senc");
  assert.equal(saizStart, 92);
  assert.equal(saioStart, 109);
  assert.equal(sencStart, 129);

  const expectedSaiz = [
    0x00,
    0x00,
    0x00,
    0x11,
    ...fourCc("saiz"),
    0x00,
    0x00,
    0x00,
    0x00,
    0x08,
    0x00,
    0x00,
    0x00,
    0x02,
  ];
  assertBytesEqual(bytes.subarray(saizStart, saizStart + expectedSaiz.length), expectedSaiz);

  const expectedSenc = [
    0x00,
    0x00,
    0x00,
    0x20,
    ...fourCc("senc"),
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x02,
    0x01,
    0x02,
    0x03,
    0x04,
    0x05,
    0x06,
    0x07,
    0x08,
    0x09,
    0x0a,
    0x0b,
    0x0c,
    0x0d,
    0x0e,
    0x0f,
    0x10,
  ];
  assertBytesEqual(bytes.subarray(sencStart, sencStart + expectedSenc.length), expectedSenc);
  assert.equal(readU32be(bytes, saioStart + 16), sencStart + 16);
});

// §15.8: saio.offset は moof 内の senc の先頭 + 16 であり、moof より前の genBox の
// 長さは入らない。
test("CENC saio offset is relative to the moof even when genBoxes precede it", () => {
  const trackInfo = protectedAudioTrackInfo(8);
  const chunk = audioChunk([10], [1024]);
  chunk.cenc = makeCenc(8, range(1, 8));
  chunk.genBoxes = [genBox("styp", [0x00, 0x00, 0x00, 0x00])];
  const bytes = reconstructCanonicalChunk(chunk, trackInfo);

  // 先頭の genBox は ISO box の size 12 (0x0C) | 'styp' | payload
  const expectedGenBox = [0x00, 0x00, 0x00, 0x0c, ...fourCc("styp"), 0x00, 0x00, 0x00, 0x00];
  assertBytesEqual(bytes.subarray(0, expectedGenBox.length), expectedGenBox);
  const moofStart = findBox(bytes, "moof");
  const sencStart = findBox(bytes, "senc");
  const saioStart = findBox(bytes, "saio");
  assert.equal(moofStart, expectedGenBox.length);
  assert.equal(
    readU32be(bytes, saioStart + 16),
    sencStart - moofStart + 16,
    "saio の offset は genBox を含めない moof 内の相対位置であること",
  );
});

// §7.3 / §12.1: ID 9 は生バイト列の上書き、ID 13 / 15 は要素ごとの差分である。
// delta を適用した effective 値から、手組み chunk と同じ CENC 付き canonical を再構成する。
test("CENC delta overwrites per-sample IVs and adds deltas to subsample lists", () => {
  const trackInfo = protectedAudioTrackInfo(8);
  const mdatPayload = Array.from({ length: 220 }, () => 0xab);

  // full header: sizes [100, 120]、IV 1..16、subsample map counts [1, 1]
  const fullBlock = minimalFullBlock(2, 0);
  pushListField(fullBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [100]);
  pushBytesField(fullBlock, LocmafFieldId.SENC_INITIALIZATION_VECTOR, range(1, 16));
  pushListField(fullBlock, LocmafFieldId.SENC_SUBSAMPLE_COUNT, [1, 1]);
  pushListField(fullBlock, LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA, [10, 20]);
  pushListField(fullBlock, LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA, [90, 100]);
  const fullResult = decodeObject(fullObject(fullBlock, mdatPayload), new GroupState(), trackInfo);
  const firstCenc = expectCenc(expectChunk(fullResult));
  assert.equal(firstCenc.perSampleIvSize, 8);
  assert.deepEqual(firstCenc.subsampleMap?.counts, [1, 1]);

  // delta header: ID 9 で IV 17..32 に上書き、ID 13 は [1, 1]、ID 15 は [-1, -1] の差分
  const deltaBlock: number[] = [];
  pushBytesField(deltaBlock, LocmafFieldId.SENC_INITIALIZATION_VECTOR, range(17, 32));
  pushSignedListField(deltaBlock, LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA, [1n, 1n]);
  pushSignedListField(deltaBlock, LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA, [-1n, -1n]);
  const nextResult = decodeObject(
    deltaObject(deltaBlock, mdatPayload),
    fullResult.nextState,
    trackInfo,
  );
  const next = expectChunk(nextResult);
  assert.equal(next.baseMediaDecodeTime, 2048n);
  const nextCenc = expectCenc(next);
  assert.equal(nextCenc.perSampleIvSize, 8);
  assertBytesEqual(nextCenc.initializationVectors, range(17, 32));
  assert.deepEqual(nextCenc.subsampleMap?.counts, [1, 1]);
  assert.deepEqual(nextCenc.subsampleMap?.bytesOfClearData, [11, 21]);
  assert.deepEqual(nextCenc.subsampleMap?.bytesOfProtectedData, [89, 99]);

  // 手組みの effective chunk と同じ canonical bytes になること
  const manual = audioChunk([100, 120], [1024, 1024]);
  manual.baseMediaDecodeTime = 2048n;
  manual.cenc = makeCenc(8, range(17, 32), makeSubsampleMap([1, 1], [11, 21], [89, 99]));
  assertBytesEqual(
    reconstructCanonicalChunk(next, trackInfo),
    Array.from(reconstructCanonicalChunk(manual, trackInfo)),
  );
});

// §12.1.1 / §15.8: sencSubsampleCount の合計が新しい長さを決めるため、n が減った
// delta では per-subsample リストも新しい合計へ切り詰める。
test("CENC truncates inherited subsample lists when the sample count shrinks", () => {
  const trackInfo = protectedAudioTrackInfo(0);
  // full header: n = 2、ID 6 = 100、subsample map [1, 1] (clear 4/6, protected 96/94)
  const fullBlock = minimalFullBlock(2, 0);
  pushScalarField(fullBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 100);
  pushListField(fullBlock, LocmafFieldId.SENC_SUBSAMPLE_COUNT, [1, 1]);
  pushListField(fullBlock, LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA, [4, 6]);
  pushListField(fullBlock, LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA, [96, 94]);
  const fullResult = decodeObject(
    fullObject(
      fullBlock,
      Array.from({ length: 200 }, () => 0xab),
    ),
    new GroupState(),
    trackInfo,
  );
  assert.deepEqual(expectChunk(fullResult).sampleSizes, [100, 100]);

  // ID 14 の差分 -1 だけを運び、per-subsample リストは継承して切り詰める
  const deltaBlock: number[] = [];
  pushDeltaScalarField(deltaBlock, LocmafFieldId.TRUN_SAMPLE_COUNT, -1n);
  const next = expectChunk(
    decodeObject(
      deltaObject(
        deltaBlock,
        Array.from({ length: 100 }, () => 0xab),
      ),
      fullResult.nextState,
      trackInfo,
    ),
  );
  assert.equal(next.sampleCount, 1);
  assert.deepEqual(next.sampleSizes, [100]);
  const nextCenc = expectCenc(next);
  assert.equal(nextCenc.perSampleIvSize, 0);
  assert.deepEqual(nextCenc.subsampleMap?.counts, [1]);
  assert.deepEqual(nextCenc.subsampleMap?.bytesOfClearData, [4]);
  assert.deepEqual(nextCenc.subsampleMap?.bytesOfProtectedData, [96]);
});

// §13.1 / §15.8: tenc の既定 per-sample IV サイズが 8 の track では、CENC field を
// 1 つも持たない chunk は per-sample IV を復元できないため malformed とする。
// 既定 IV サイズが 0 の cbcs constant IV track では CENC 補助情報なしが有効で、
// saiz / saio / senc を出力しない。
test("CENC requires metadata on tracks with per-sample IVs and omits boxes without aux info", () => {
  const perSampleIvTrack = protectedAudioTrackInfo(8);
  // full header (CENC field なし) は per-sample IV が必要な protected track で拒否する
  expectMalformed(() => decodeFresh(fullObject(minimalFullBlock(1, 0), [0xab]), perSampleIvTrack));
  // 手組み chunk の再構成でも同じ規則で拒否する
  expectLocmafError(() => reconstructCanonicalChunk(audioChunk([1], [1024]), perSampleIvTrack));

  // constant IV track は CENC field なしの chunk を受理し、CENC box を出さない
  const constantIvTrack = protectedAudioTrackInfo(0);
  const decoded = decodeFullChunk(fullObject(minimalFullBlock(1, 0), [0xab]), constantIvTrack);
  assert.isUndefined(decoded.cenc);
  const constantBytes = reconstructCanonicalChunk(decoded, constantIvTrack);
  for (const boxName of ["saiz", "saio", "senc"]) {
    assert.isFalse(
      containsBox(constantBytes, boxName),
      `per-sample 補助情報が無い chunk に ${boxName} を出さないこと`,
    );
  }
  const manualBytes = reconstructCanonicalChunk(audioChunk([1], [1024]), constantIvTrack);
  for (const boxName of ["saiz", "saio", "senc"]) {
    assert.isFalse(containsBox(manualBytes, boxName));
  }
});

// §10.4: CENC の field (ID 9 / 11 / 13 / 15 / 16) は、tenc.default_isProtected = 1 の
// track にだけ現れる。保護されていない track が CENC field を持つ chunk は malformed であり、
// 再構成の入口でも LocmafError として拒否する。
test("CENC fields on an unprotected track are rejected", () => {
  const unprotectedWithTenc: CmafTrackInfo = {
    ...audioTrackInfo(),
    tenc: { defaultIsProtected: false, defaultPerSampleIvSize: 8 },
  };
  const cases: { name: string; append: (block: number[]) => void }[] = [
    {
      name: "sencInitializationVector",
      append: (block) => {
        pushBytesField(block, LocmafFieldId.SENC_INITIALIZATION_VECTOR, [0, 0, 0, 0, 0, 0, 0, 0]);
      },
    },
    {
      name: "sencSubsampleCount",
      append: (block) => {
        pushListField(block, LocmafFieldId.SENC_SUBSAMPLE_COUNT, [0]);
      },
    },
    {
      name: "sencBytesOfClearData",
      append: (block) => {
        pushListField(block, LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA, []);
      },
    },
    {
      name: "sencBytesOfProtectedData",
      append: (block) => {
        pushListField(block, LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA, []);
      },
    },
    {
      name: "sencPerSampleIVSize",
      append: (block) => {
        pushScalarField(block, LocmafFieldId.SENC_PER_SAMPLE_IV_SIZE, 8);
      },
    },
  ];
  for (const cencCase of cases) {
    const block = minimalFullBlock(1, 0);
    cencCase.append(block);
    const payload = fullObject(block, [0xab]);
    expectMalformed(() => decodeFresh(payload, audioTrackInfo()));
    expectMalformed(() => decodeFresh(payload, unprotectedWithTenc));
  }

  // 再構成では、保護されていない track に CENC 情報を持つ chunk を LocmafError で拒否する
  const chunk = audioChunk([1], [1024]);
  chunk.cenc = makeCenc(8, range(1, 8));
  expectLocmafError(() => reconstructCanonicalChunk(chunk, audioTrackInfo()));
});

// §10.3 / §15.8: ID 9 の長さは sampleCount x per_sample_IV_size でなければならない。
test("CENC rejects an initialization vector length mismatch", () => {
  // n = 2、ID 16 = 4 なら 8 バイト必要だが 4 バイトしかない
  const block = minimalFullBlock(2, 0);
  pushScalarField(block, LocmafFieldId.SENC_PER_SAMPLE_IV_SIZE, 4);
  pushBytesField(block, LocmafFieldId.SENC_INITIALIZATION_VECTOR, [0, 0, 0, 0]);
  expectMalformed(() => decodeFresh(fullObject(block, []), protectedAudioTrackInfo(8)));

  // 再構成の入口でも同じ長さの検査を行う
  const chunk = audioChunk([1], [1024]);
  chunk.cenc = makeCenc(8, [1, 2, 3, 4]);
  expectLocmafError(() => reconstructCanonicalChunk(chunk, protectedAudioTrackInfo(8)));
});

// §18: subsample_count が 0 でない sample では、BytesOfClearData と
// BytesOfProtectedData の合計がその sample の size と一致しなければならない。
test("CENC rejects subsample sums that do not match sample sizes", () => {
  // sample[0] = 10 + 90 = 100 (size 100)、sample[1] = 20 + 101 = 121 (size 120)
  const block = minimalFullBlock(2, 0);
  pushListField(block, LocmafFieldId.TRUN_SAMPLE_SIZES, [100]);
  pushBytesField(block, LocmafFieldId.SENC_INITIALIZATION_VECTOR, range(1, 16));
  pushListField(block, LocmafFieldId.SENC_SUBSAMPLE_COUNT, [1, 1]);
  pushListField(block, LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA, [10, 20]);
  pushListField(block, LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA, [90, 101]);
  expectMalformed(() =>
    decodeFresh(
      fullObject(
        block,
        Array.from({ length: 220 }, () => 0xab),
      ),
      protectedAudioTrackInfo(8),
    ),
  );

  // 再構成でも合計の一致を検証する
  const chunk = audioChunk([100, 100], [1024, 1024]);
  chunk.cenc = makeCenc(8, range(1, 16), makeSubsampleMap([1, 1], [4, 6], [96, 93]));
  expectLocmafError(() => reconstructCanonicalChunk(chunk, protectedAudioTrackInfo(8)));
});

// §9.5.1: BytesOfClearData と BytesOfProtectedData が同時に 0 の subsample は
// 許可されない。decoder と再構成の両方の入口で拒否する。
test("CENC rejects a subsample with zero clear and protected bytes", () => {
  const block = minimalFullBlock(1, 0);
  pushListField(block, LocmafFieldId.TRUN_SAMPLE_SIZES, [1]);
  pushBytesField(block, LocmafFieldId.SENC_INITIALIZATION_VECTOR, range(1, 16));
  pushListField(block, LocmafFieldId.SENC_SUBSAMPLE_COUNT, [1]);
  pushListField(block, LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA, [0]);
  pushListField(block, LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA, [0]);
  expectMalformed(() => decodeFresh(fullObject(block, [0xab]), protectedAudioTrackInfo(8)));

  const chunk = audioChunk([1], [1024]);
  chunk.cenc = makeCenc(8, range(1, 16), makeSubsampleMap([1], [0], [0]));
  expectLocmafError(() => reconstructCanonicalChunk(chunk, protectedAudioTrackInfo(8)));
});

// §15.8 / §18: saiz の sample_info_size は 8 bit なので、aux_size が 255 を超える
// chunk は拒否する。n = 1、IV size = 8、subsample_count = 43 のとき
// aux = 8 + 2 + 6 x 43 = 268 > 255。
test("CENC rejects an aux size above 255", () => {
  const block = minimalFullBlock(1, 0);
  pushListField(block, LocmafFieldId.TRUN_SAMPLE_SIZES, [43]);
  pushScalarField(block, LocmafFieldId.SENC_PER_SAMPLE_IV_SIZE, 8);
  pushBytesField(
    block,
    LocmafFieldId.SENC_INITIALIZATION_VECTOR,
    Array.from({ length: 8 }, () => 0),
  );
  pushListField(block, LocmafFieldId.SENC_SUBSAMPLE_COUNT, [43]);
  // clear と protected の両方が 0 の subsample は CENC 違反なので、clear 1 バイトの
  // 43 個で sample size 43 を覆う。aux_size は 8 + 2 + 6 x 43 = 268 で 255 を超える
  pushListField(
    block,
    LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA,
    Array.from({ length: 43 }, () => 1),
  );
  pushListField(
    block,
    LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA,
    Array.from({ length: 43 }, () => 0),
  );
  expectMalformed(() =>
    decodeFresh(
      fullObject(
        block,
        Array.from({ length: 43 }, () => 0xab),
      ),
      protectedAudioTrackInfo(8),
    ),
  );

  const chunk = audioChunk([43], [1024]);
  chunk.cenc = makeCenc(
    8,
    range(1, 9),
    makeSubsampleMap(
      [43],
      Array.from({ length: 43 }, () => 1),
      Array.from({ length: 43 }, () => 0),
    ),
  );
  expectLocmafError(() => reconstructCanonicalChunk(chunk, protectedAudioTrackInfo(8)));
});

// §15.8 / §18: 再構成の入口でも sub-sample map の形を検証する。counts の長さが
// sampleCount と一致しない場合、clear / protected の長さが counts の合計と一致しない場合、
// n == 0 なのに CENC 情報を持つ場合は LocmafError として拒否する。
test("CENC reconstruct rejects malformed subsample maps and CENC on an event-only chunk", () => {
  const trackInfo = protectedAudioTrackInfo(8);

  // counts の要素数が sampleCount 2 に対して 1 個しかない
  const countsMismatch = audioChunk([10, 10], [1024, 1024]);
  countsMismatch.cenc = makeCenc(8, range(1, 16), makeSubsampleMap([1], [4], [6]));
  expectLocmafError(() => reconstructCanonicalChunk(countsMismatch, trackInfo));

  // counts の合計は 2 だが clear の要素数が 1 個しかない
  const bytesMismatch = audioChunk([10, 10], [1024, 1024]);
  bytesMismatch.cenc = makeCenc(8, range(1, 16), makeSubsampleMap([1, 1], [4], [6, 4]));
  expectLocmafError(() => reconstructCanonicalChunk(bytesMismatch, trackInfo));

  // n == 0 の event-only chunk は per-sample の補助情報を持てない
  const eventOnlyWithCenc = chunkWithPayload([], [], 0);
  eventOnlyWithCenc.cenc = makeCenc(8, []);
  expectLocmafError(() => reconstructCanonicalChunk(eventOnlyWithCenc, trackInfo));
});

// §12.4: 前の chunk が表現していた CENC field を削除する。tenc の既定 IV サイズが 0 の
// track では、ID 11 / 13 / 15 を消すと per-sample 補助情報なしの chunk になる。
test("CENC delta deletion removes all per-sample auxiliary info", () => {
  const trackInfo = protectedAudioTrackInfo(0);
  // full header: n = 2、ID 6 = 100、subsample map [1, 1]
  const fullBlock = minimalFullBlock(2, 0);
  pushScalarField(fullBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 100);
  pushListField(fullBlock, LocmafFieldId.SENC_SUBSAMPLE_COUNT, [1, 1]);
  pushListField(fullBlock, LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA, [4, 6]);
  pushListField(fullBlock, LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA, [96, 94]);
  const fullResult = decodeObject(
    fullObject(
      fullBlock,
      Array.from({ length: 200 }, () => 0xab),
    ),
    new GroupState(),
    trackInfo,
  );
  assert.isDefined(expectChunk(fullResult).cenc);

  // ID 27 に削除対象の field ID を plain unsigned で並べる
  const deltaBlock: number[] = [];
  pushListField(deltaBlock, LocmafFieldId.DELTA_DELETED_LOCMAF_IDS, [11, 13, 15]);
  const next = expectChunk(
    decodeObject(
      deltaObject(
        deltaBlock,
        Array.from({ length: 200 }, () => 0xab),
      ),
      fullResult.nextState,
      trackInfo,
    ),
  );
  assert.isUndefined(next.cenc, "CENC field を全て削除した chunk は補助情報を持たないこと");
  assert.deepEqual(next.sampleSizes, [100, 100]);
  assert.equal(next.baseMediaDecodeTime, 2048n);
  const bytes = reconstructCanonicalChunk(next, trackInfo);
  for (const boxName of ["saiz", "saio", "senc"]) {
    assert.isFalse(containsBox(bytes, boxName));
  }
});

// §11.1 / §15.8: ID 16 = 0 の明示的な上書きは tenc の既定 IV サイズ 8 を打ち消し、
// per-sample 補助情報なしとして senc / saiz / saio を出力しない。tenc の既定値が
// もともと 0 の track では、ID 16 = 0 は冗長なので CENC 情報なしに正規化される。
test("CENC explicit zero per-sample IV size disables per-sample auxiliary info", () => {
  // tenc の既定 IV サイズ 8 の track に ID 16 = 0 を明示する
  const block = minimalFullBlock(1, 0);
  pushScalarField(block, LocmafFieldId.SENC_PER_SAMPLE_IV_SIZE, 0);
  const decoded = decodeFullChunk(fullObject(block, [0xab]), protectedAudioTrackInfo(8));
  const cenc = expectCenc(decoded);
  assert.equal(cenc.perSampleIvSize, 0);
  assertBytesEqual(cenc.initializationVectors, []);
  assert.isUndefined(cenc.subsampleMap);
  const bytes = reconstructCanonicalChunk(decoded, protectedAudioTrackInfo(8));
  for (const boxName of ["saiz", "saio", "senc"]) {
    assert.isFalse(containsBox(bytes, boxName));
  }

  // tenc の既定 IV サイズが 0 の track では、ID 16 = 0 は情報を持たないため
  // CENC 情報なしになり、再構成でも CENC box を出さない
  const constantBlock = minimalFullBlock(1, 0);
  pushScalarField(constantBlock, LocmafFieldId.SENC_PER_SAMPLE_IV_SIZE, 0);
  const normalized = decodeFullChunk(fullObject(constantBlock, [0xab]), protectedAudioTrackInfo(0));
  assert.isUndefined(normalized.cenc);
  const normalizedBytes = reconstructCanonicalChunk(normalized, protectedAudioTrackInfo(0));
  for (const boxName of ["saiz", "saio", "senc"]) {
    assert.isFalse(containsBox(normalizedBytes, boxName));
  }
});

// ─── canonical CMAF chunk の再構築 ─────────────────────────────────────────

// §15.2〜§15.7 の正規形を手で組み立てた bytes と比較する。
// chunk は 2 sample、sizes = [100, 120]、duration は trex の既定値 1024、
// flags と composition time offset は 0、BMDT と sequence number は 0。
// decode 経由で得た chunk も同じ canonical bytes になること。
test("reconstructCanonicalChunk produces golden bytes for a two-sample audio chunk", () => {
  const trackInfo = audioTrackInfo();
  const chunk = audioChunk([100, 120], [1024, 1024]);

  // full header: n = 2、BMDT = 0、ID 1 = [100]。mdat は 220 バイト。
  const fullBlock = minimalFullBlock(2, 0);
  pushListField(fullBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [100]);
  const decoded = decodeFullChunk(
    fullObject(
      fullBlock,
      Array.from({ length: 220 }, () => 0xab),
    ),
  );

  const expected = new Uint8Array([
    // moof: size = 96 (0x60)
    0x00,
    0x00,
    0x00,
    0x60,
    ...fourCc("moof"),
    // mfhd: size = 16、version/flags = 0、sequence_number = 0 (§15.3)
    0x00,
    0x00,
    0x00,
    0x10,
    ...fourCc("mfhd"),
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    // traf: size = 72 (0x48)
    0x00,
    0x00,
    0x00,
    0x48,
    ...fourCc("traf"),
    // tfhd: size = 16、flags = default-base-is-moof (0x020000)、track_ID = 1 (§15.4)
    0x00,
    0x00,
    0x00,
    0x10,
    ...fourCc("tfhd"),
    0x00,
    0x02,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x01,
    // tfdt: size = 20、version = 1、flags = 0、BMDT = 0 (§15.5)
    0x00,
    0x00,
    0x00,
    0x14,
    ...fourCc("tfdt"),
    0x01,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    // trun: size = 28、version = 0、flags = 0x000201 (data-offset | sample-size)、
    // sample_count = 2、data_offset = moof サイズ 96 + 8 = 104 (0x68)、
    // sample_size = 100 (0x64), 120 (0x78)
    0x00,
    0x00,
    0x00,
    0x1c,
    ...fourCc("trun"),
    0x00,
    0x00,
    0x02,
    0x01,
    0x00,
    0x00,
    0x00,
    0x02,
    0x00,
    0x00,
    0x00,
    0x68,
    0x00,
    0x00,
    0x00,
    0x64,
    0x00,
    0x00,
    0x00,
    0x78,
    // mdat: size = 8 + 220 = 228 (0xE4)、payload はそのまま透過する (§15.7)
    0x00,
    0x00,
    0x00,
    0xe4,
    ...fourCc("mdat"),
    ...Array.from({ length: 220 }, () => 0xab),
  ]);

  assertBytesEqual(
    reconstructCanonicalChunk(chunk, trackInfo),
    Array.from(expected),
    "直接組み立てた chunk の canonical bytes",
  );
  assertBytesEqual(
    reconstructCanonicalChunk(decoded, trackInfo),
    Array.from(expected),
    "decode 経由の chunk も同じ canonical bytes になること",
  );
});

// §15.6: hdlr が vide で elst を持たない track は、composition time offset が全て 0 でも
// trun version 1 になる。elst を持つ track は version 0 になる。
test("reconstructCanonicalChunk uses trun version 1 for video without an edit list", () => {
  const chunk = audioChunk([10], [1024]);

  // video + elst なし: n = 1、size = 10 (trex default 0 と異なるので tfhd に default size)、
  // trun version 1、flags = data-offset (0x000001)、data_offset = moof 92 + 8 = 100
  const expectedNoEditList = new Uint8Array([
    0x00,
    0x00,
    0x00,
    0x5c,
    ...fourCc("moof"),
    0x00,
    0x00,
    0x00,
    0x10,
    ...fourCc("mfhd"),
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x44,
    ...fourCc("traf"),
    0x00,
    0x00,
    0x00,
    0x14,
    ...fourCc("tfhd"),
    0x00,
    0x02,
    0x00,
    0x10,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0x0a,
    0x00,
    0x00,
    0x00,
    0x14,
    ...fourCc("tfdt"),
    0x01,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x14,
    ...fourCc("trun"),
    0x01,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0x64,
    0x00,
    0x00,
    0x00,
    0x12,
    ...fourCc("mdat"),
    ...Array.from({ length: 10 }, () => 0xab),
  ]);
  const withoutEditList = reconstructCanonicalChunk(chunk, videoTrackInfo(false));
  assertBytesEqual(withoutEditList, Array.from(expectedNoEditList));

  // video + elst ありは trun version 0。他の bytes は全て同じになる。
  const expectedWithEditList = new Uint8Array(expectedNoEditList);
  expectedWithEditList[findBox(expectedNoEditList, "trun") + 8] = 0x00;
  assertBytesEqual(
    reconstructCanonicalChunk(chunk, videoTrackInfo(true)),
    Array.from(expectedWithEditList),
    "elst を持つ映像 track の trun は version 0 になること",
  );
});

// §15.6: 負の composition time offset を 1 つでも持つ chunk は、audio track でも
// trun version 1 になる。version 1 では composition time offset が signed 32 bit で運ばれる。
test("reconstructCanonicalChunk uses trun version 1 for negative composition time offsets", () => {
  const chunk = audioChunk([10], [1024]);
  chunk.compositionTimeOffsets = [-5];
  const expected = new Uint8Array([
    0x00,
    0x00,
    0x00,
    0x60,
    ...fourCc("moof"),
    0x00,
    0x00,
    0x00,
    0x10,
    ...fourCc("mfhd"),
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x48,
    ...fourCc("traf"),
    0x00,
    0x00,
    0x00,
    0x14,
    ...fourCc("tfhd"),
    0x00,
    0x02,
    0x00,
    0x10,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0x0a,
    0x00,
    0x00,
    0x00,
    0x14,
    ...fourCc("tfdt"),
    0x01,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    // trun: size = 24、version = 1、flags = data-offset | cto (0x000801)、
    // sample_count = 1、data_offset = 96 + 8 = 104 (0x68)、cto = -5 (0xFFFFFFFB)
    0x00,
    0x00,
    0x00,
    0x18,
    ...fourCc("trun"),
    0x01,
    0x00,
    0x08,
    0x01,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0x68,
    0xff,
    0xff,
    0xff,
    0xfb,
    0x00,
    0x00,
    0x00,
    0x12,
    ...fourCc("mdat"),
    ...Array.from({ length: 10 }, () => 0xab),
  ]);
  assertBytesEqual(reconstructCanonicalChunk(chunk, audioTrackInfo()), Array.from(expected));

  // elst を持つ映像 track でも、負の offset を持つ場合は version 1 になる
  const videoChunk = audioChunk([10], [1024]);
  videoChunk.compositionTimeOffsets = [-1];
  const videoBytes = reconstructCanonicalChunk(videoChunk, videoTrackInfo(true));
  assert.equal(videoBytes[findBox(videoBytes, "trun") + 8], 1);
});

// §14: event-only track は trunSampleCount = 0 と空の mdat payload で表現する。
// emsg は genBox として header の前に運び、再構成した mdat は 8 バイトのヘッダだけになる。
// decode 経由の chunk でも同じ golden bytes になること。
test("reconstructCanonicalChunk produces golden bytes for an event-only chunk", () => {
  const trackInfo = audioTrackInfo();
  const chunk = chunkWithPayload([], [], 0);
  chunk.baseMediaDecodeTime = 5000n;
  chunk.sequenceNumber = 3;
  chunk.genBoxes = [genBox("emsg", [0xaa])];

  // full header: n = 0、BMDT = 5000、sequence number = 3。mdat は空。
  // emsg の genBox (element_type 1) が header の前にある。
  const fullBlock: number[] = [];
  pushScalarField(fullBlock, LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 5000);
  pushScalarField(fullBlock, LocmafFieldId.MFHD_SEQUENCE_NUMBER, 3);
  pushScalarField(fullBlock, LocmafFieldId.TRUN_SAMPLE_COUNT, 0);
  const object = new Uint8Array([
    ...genBoxElement("emsg", [0xaa]),
    ...fullHeaderElement(fullBlock),
  ]);
  const decoded = expectChunk(decodeFresh(object));

  const expected = new Uint8Array([
    // genBox emsg: size = 8 + 1 = 9 (0x09)
    0x00,
    0x00,
    0x00,
    0x09,
    ...fourCc("emsg"),
    0xaa,
    // moof: size = 88 (0x58)
    0x00,
    0x00,
    0x00,
    0x58,
    ...fourCc("moof"),
    // mfhd: size = 16、sequence_number = 3
    0x00,
    0x00,
    0x00,
    0x10,
    ...fourCc("mfhd"),
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x03,
    // traf: size = 64 (0x40)。n == 0 なので optional な tfhd default は出さない (§15.4)
    0x00,
    0x00,
    0x00,
    0x40,
    ...fourCc("traf"),
    // tfhd: size = 16、flags = default-base-is-moof、track_ID = 1
    0x00,
    0x00,
    0x00,
    0x10,
    ...fourCc("tfhd"),
    0x00,
    0x02,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x01,
    // tfdt: size = 20、version = 1、BMDT = 5000 (0x1388)
    0x00,
    0x00,
    0x00,
    0x14,
    ...fourCc("tfdt"),
    0x01,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x13,
    0x88,
    // trun: size = 20、version = 0、flags = data-offset、sample_count = 0、
    // data_offset = moof 88 + 8 = 96 (0x60)
    0x00,
    0x00,
    0x00,
    0x14,
    ...fourCc("trun"),
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x60,
    // mdat: 空なので 8 バイトのヘッダだけ
    0x00,
    0x00,
    0x00,
    0x08,
    ...fourCc("mdat"),
  ]);

  assertBytesEqual(reconstructCanonicalChunk(chunk, trackInfo), Array.from(expected));
  assertBytesEqual(reconstructCanonicalChunk(decoded, trackInfo), Array.from(expected));
});

// §15.2 / §8.4: genBox は payload 順に moof の前に再構成する。mdat は moof の直後。
test("reconstructCanonicalChunk places genBoxes before the moof in payload order", () => {
  const chunk = audioChunk([10], [1024]);
  chunk.genBoxes = [genBox("styp", [0x01, 0x02]), genBox("emsg", [0x03])];
  const bytes = reconstructCanonicalChunk(chunk, audioTrackInfo());

  const expectedPrefix = new Uint8Array([
    ...isoBox("styp", [0x01, 0x02]),
    ...isoBox("emsg", [0x03]),
  ]);
  assertBytesEqual(bytes.subarray(0, expectedPrefix.length), Array.from(expectedPrefix));
  assertBytesEqual(
    bytes.subarray(expectedPrefix.length + 4, expectedPrefix.length + 8),
    fourCc("moof"),
    "genBox の直後は moof であること",
  );
});

// §15.7: trun.data_offset は moof のサイズ + 8、mdat のヘッダは
// uint32be(8 + len(P)) | 'mdat' である。genBox は offset に影響しない。
test("reconstructCanonicalChunk sets data_offset and the mdat header after genBoxes", () => {
  const chunk = audioChunk([100, 120], [1024, 1024]);
  chunk.genBoxes = [genBox("prft", [0x01, 0x02, 0x03])];
  const bytes = reconstructCanonicalChunk(chunk, audioTrackInfo());

  const genBoxBytes = isoBox("prft", [0x01, 0x02, 0x03]);
  assert.equal(genBoxBytes.length, 11);
  const moofStart = genBoxBytes.length;
  const moofSize = readU32be(bytes, moofStart);
  const trunStart = findBox(bytes, "trun");
  const dataOffset = readU32be(bytes, trunStart + 16);
  assert.equal(dataOffset, moofSize + 8, "data_offset は moof サイズ + 8 であること");

  const mdatStart = moofStart + moofSize;
  assertBytesEqual(bytes.subarray(mdatStart + 4, mdatStart + 8), fourCc("mdat"));
  assert.equal(readU32be(bytes, mdatStart), chunk.mdatPayload.length + 8);
  assertBytesEqual(
    bytes.subarray(mdatStart + 8),
    Array.from({ length: 220 }, () => 0xab),
    "mdat payload はそのまま透過すること",
  );
});

// §15.4: tfhd.track_ID は CMAF Header の単一 trak の track_ID であり、
// sample_description_index は effective 値が trex の既定値と異なるときに出す。
// n == 0 の event-only chunk では、ID 2 が trex と異なっても tfhd に出さない (§15.6)。
test("reconstructCanonicalChunk writes tfhd track_ID and sample_description_index", () => {
  const trackInfo = audioTrackInfo();
  trackInfo.trackId = 42;
  const chunk = chunkWithPayload([0], [1024], 0);
  chunk.sampleDescriptionIndex = 2;
  const bytes = reconstructCanonicalChunk(chunk, trackInfo);
  const tfhdStart = findBox(bytes, "tfhd");
  // size 20 = header 8 + version/flags 4 + track_ID 4 + sample_description_index 4
  const expected = [
    0x00,
    0x00,
    0x00,
    0x14,
    ...fourCc("tfhd"),
    0x00,
    0x02,
    0x00,
    0x02,
    0x00,
    0x00,
    0x00,
    0x2a,
    0x00,
    0x00,
    0x00,
    0x02,
  ];
  assertBytesEqual(bytes.subarray(tfhdStart, tfhdStart + expected.length), expected);

  // event-only chunk は ID 2 を表現しても tfhd には出さない
  const eventBlock = minimalFullBlock(0, 0);
  pushScalarField(eventBlock, LocmafFieldId.TFHD_SAMPLE_DESCRIPTION_INDEX, 2);
  const eventChunk = decodeFullChunk(fullObject(eventBlock, []));
  assert.equal(eventChunk.sampleDescriptionIndex, 2);
  const eventBytes = reconstructCanonicalChunk(eventChunk, audioTrackInfo());
  const eventTfhdStart = findBox(eventBytes, "tfhd");
  const expectedEventTfhd = [
    0x00,
    0x00,
    0x00,
    0x10,
    ...fourCc("tfhd"),
    0x00,
    0x02,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x01,
  ];
  assertBytesEqual(
    eventBytes.subarray(eventTfhdStart, eventTfhdStart + expectedEventTfhd.length),
    expectedEventTfhd,
  );
});

// §15.4 / §15.6 / §15.6.1: 先頭 sample だけ flags が異なり、durations が非一様で、
// 負の composition time offset を持つ chunk の tfhd と trun を固定する。
// sizes は一様なので tfhd.default_sample_size、flags は先頭以外が一様なので
// tfhd.default_sample_flags + trun.first_sample_flags になる。
test("reconstructCanonicalChunk writes first flags, durations, and offsets in golden order", () => {
  const chunk = audioChunk([10, 10, 10], [100, 200, 200]);
  chunk.sampleFlags = [1, 2, 2];
  chunk.compositionTimeOffsets = [-1, 0, 2];
  const bytes = reconstructCanonicalChunk(chunk, audioTrackInfo());

  const tfhdStart = findBox(bytes, "tfhd");
  // size 24 = header 8 + version/flags 4 + track_ID 4 + default_sample_size 4 +
  // default_sample_flags 4
  const expectedTfhd = [
    0x00,
    0x00,
    0x00,
    0x18,
    ...fourCc("tfhd"),
    0x00,
    0x02,
    0x00,
    0x30,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0x0a,
    0x00,
    0x00,
    0x00,
    0x02,
  ];
  assertBytesEqual(bytes.subarray(tfhdStart, tfhdStart + expectedTfhd.length), expectedTfhd);

  const trunStart = findBox(bytes, "trun");
  // size 48 = header 8 + version/flags 4 + sample_count 4 + data_offset 4 +
  // first_sample_flags 4 + 3 sample x (duration 4 + composition offset 4)
  const expectedTrunHeader = [
    0x00,
    0x00,
    0x00,
    0x30,
    ...fourCc("trun"),
    0x01,
    0x00,
    0x09,
    0x05,
    0x00,
    0x00,
    0x00,
    0x03,
  ];
  assertBytesEqual(
    bytes.subarray(trunStart, trunStart + expectedTrunHeader.length),
    expectedTrunHeader,
  );

  // data_offset は moof のサイズ + 8 である (§15.7)
  const moofStart = findBox(bytes, "moof");
  const moofSize = readU32be(bytes, moofStart);
  const dataOffset = readU32be(bytes, trunStart + 16);
  assert.equal(dataOffset, moofSize + 8);

  // first_sample_flags と per-sample record の並び (duration, composition offset)
  const expectedRecords = [
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x64, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0xc8,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xc8, 0x00, 0x00, 0x00, 0x02,
  ];
  assertBytesEqual(
    bytes.subarray(trunStart + 20, trunStart + 20 + expectedRecords.length),
    expectedRecords,
  );
});

// §15.4: effective な durations が全て同じで trex の既定値と異なるとき、tfhd は
// default-sample-duration-present (0x8) を立てて値を運ぶ。
test("reconstructCanonicalChunk writes a uniform duration to tfhd default_sample_duration", () => {
  const chunk = audioChunk([10, 10, 10], [100, 100, 100]);
  const bytes = reconstructCanonicalChunk(chunk, audioTrackInfo());
  const tfhdStart = findBox(bytes, "tfhd");
  // size 24 = header 8 + version/flags 4 + track_ID 4 + duration 4 + size 4
  const expected = [
    0x00,
    0x00,
    0x00,
    0x18,
    ...fourCc("tfhd"),
    0x00,
    0x02,
    0x00,
    0x18,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0x64,
    0x00,
    0x00,
    0x00,
    0x0a,
  ];
  assertBytesEqual(bytes.subarray(tfhdStart, tfhdStart + expected.length), expected);
});

// §15.6: effective な flags が「全 sample 同一」でも「先頭だけ異なる」でもないとき、
// trun は sample-flags-present (0x400) を立てて per-sample の flags を運ぶ。
test("reconstructCanonicalChunk writes per-sample flags to trun", () => {
  const chunk = audioChunk([10, 10, 10], [1024, 1024, 1024]);
  chunk.sampleFlags = [1, 2, 3];
  const bytes = reconstructCanonicalChunk(chunk, audioTrackInfo());
  const trunStart = findBox(bytes, "trun");
  // size 32 = header 8 + version/flags 4 + sample_count 4 + data_offset 4 +
  // sample_flags 3 x 4
  const expectedHeader = [
    0x00,
    0x00,
    0x00,
    0x20,
    ...fourCc("trun"),
    0x00,
    0x00,
    0x04,
    0x01,
    0x00,
    0x00,
    0x00,
    0x03,
  ];
  assertBytesEqual(bytes.subarray(trunStart, trunStart + expectedHeader.length), expectedHeader);
  const expectedFlags = [0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x03];
  assertBytesEqual(
    bytes.subarray(trunStart + 20, trunStart + 20 + expectedFlags.length),
    expectedFlags,
  );
});

// §15.6.1: n == 1 の sample も、sizes が trex の既定値と異なれば canonical CMAF の
// tfhd.default_sample_size に書かなければならない。wire の LOCMAF は n == 1 で
// ID 1 / ID 6 を省略するが、再構成後の ISO BMFF には size が必要である。
test("reconstructCanonicalChunk writes a single sample size into tfhd", () => {
  const chunk = audioChunk([10], [1024]);
  const bytes = reconstructCanonicalChunk(chunk, audioTrackInfo());
  const tfhdStart = findBox(bytes, "tfhd");
  const expectedTfhd = [
    0x00,
    0x00,
    0x00,
    0x14,
    ...fourCc("tfhd"),
    0x00,
    0x02,
    0x00,
    0x10,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0x0a,
  ];
  assertBytesEqual(bytes.subarray(tfhdStart, tfhdStart + expectedTfhd.length), expectedTfhd);
  const trunStart = findBox(bytes, "trun");
  // flags は data-offset のみ。sample-size-present は立たない。
  const expectedTrun = [
    0x00,
    0x00,
    0x00,
    0x14,
    ...fourCc("trun"),
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0x64,
  ];
  assertBytesEqual(bytes.subarray(trunStart, trunStart + expectedTrun.length), expectedTrun);

  // decode 経由でも同じ canonical bytes になる
  const decoded = decodeFullChunk(
    fullObject(
      minimalFullBlock(1, 0),
      Array.from({ length: 10 }, () => 0xab),
    ),
  );
  assert.deepEqual(decoded.sampleSizes, [10]);
  assertBytesEqual(reconstructCanonicalChunk(decoded, audioTrackInfo()), Array.from(bytes));
});

// §12.2 / §15: delta から導出した effective 値と、同じ effective 値を持つ full header の
// chunk は、同じ canonical bytes を再構成する。同じ入力からは常に同じ bytes を返す。
test("full and delta representations of the same effective chunk reconstruct identically", () => {
  const trackInfo = audioTrackInfo();
  const mdatPayload = Array.from({ length: 220 }, () => 0xab);
  // full header: BMDT 0、n = 2、sizes [100, 120]
  const fullBlock = minimalFullBlock(2, 0);
  pushListField(fullBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [100]);
  const fullResult = decodeObject(fullObject(fullBlock, mdatPayload), new GroupState(), trackInfo);
  // 空 delta で BMDT 2048 の chunk を得る
  const deltaChunk = expectChunk(
    decodeObject(deltaObject([], mdatPayload), fullResult.nextState, trackInfo),
  );
  assert.equal(deltaChunk.baseMediaDecodeTime, 2048n);

  // 同じ effective 値 (BMDT 2048) を full header で表した chunk
  const full2Block = minimalFullBlock(2, 2048);
  pushListField(full2Block, LocmafFieldId.TRUN_SAMPLE_SIZES, [100]);
  const full2Chunk = decodeFullChunk(fullObject(full2Block, mdatPayload));

  const first = reconstructCanonicalChunk(deltaChunk, trackInfo);
  const second = reconstructCanonicalChunk(full2Chunk, trackInfo);
  assertBytesEqual(first, Array.from(second));
  assertBytesEqual(
    first,
    Array.from(reconstructCanonicalChunk(deltaChunk, trackInfo)),
    "同じ chunk からは常に同じ bytes になること",
  );
});

// §18: reconstructCanonicalChunk は chunk の相互整合を検証し、ローカル API の誤用は
// ProtocolViolationError ではなく LocmafError として拒否する。
test("reconstructCanonicalChunk rejects inconsistent chunks with LocmafError", () => {
  const trackInfo = audioTrackInfo();
  // すべてのケースは decodeObject を経由した有効な chunk ではないため LocmafError になる
  const makeBaseChunk = (): LocmafChunk => audioChunk([10, 20], [100, 200]);
  const mutations: { name: string; mutate: (chunk: LocmafChunk) => void }[] = [
    {
      name: "sampleDurations の長さ不一致",
      mutate: (chunk) => {
        chunk.sampleDurations = [100];
      },
    },
    {
      name: "sampleSizes の長さ不一致",
      mutate: (chunk) => {
        chunk.sampleSizes = [10];
      },
    },
    {
      name: "sampleFlags の長さ不一致",
      mutate: (chunk) => {
        chunk.sampleFlags = [0];
      },
    },
    {
      name: "compositionTimeOffsets の長さ不一致",
      mutate: (chunk) => {
        chunk.compositionTimeOffsets = [0];
      },
    },
    {
      name: "mdat payload 長と sample size 合計の不一致",
      mutate: (chunk) => {
        chunk.mdatPayload = new Uint8Array(10);
      },
    },
    {
      name: "n == 0 なのに mdat payload が空でない",
      mutate: (chunk) => {
        chunk.sampleCount = 0;
        chunk.sampleDurations = [];
        chunk.sampleSizes = [];
        chunk.sampleFlags = [];
        chunk.compositionTimeOffsets = [];
        chunk.mdatPayload = new Uint8Array(1);
      },
    },
    {
      name: "uuid genBox の usertype 不足",
      mutate: (chunk) => {
        chunk.genBoxes = [
          genBox(
            "uuid",
            Array.from({ length: 15 }, () => 0),
          ),
        ];
      },
    },
  ];
  for (const mutation of mutations) {
    const chunk = makeBaseChunk();
    mutation.mutate(chunk);
    expectLocmafError(() => reconstructCanonicalChunk(chunk, trackInfo));
  }
});

// ─── sample size の導出 ────────────────────────────────────────────────────

// §11.2: ID 1 (trunSampleSizes) がある場合、先頭 n - 1 個はその値で、最後の
// sample_size[n - 1] = P - sum(listed) である。
test("sample sizes come from the ID 1 list with the last derived from the mdat length", () => {
  const decodeWithList = (
    sampleCount: number,
    listedSizes: number[],
    mdatLength: number,
  ): LocmafChunk => {
    const block = minimalFullBlock(sampleCount, 0);
    pushListField(block, LocmafFieldId.TRUN_SAMPLE_SIZES, listedSizes);
    return decodeFullChunk(
      fullObject(
        block,
        Array.from({ length: mdatLength }, () => 0xab),
      ),
    );
  };

  // n = 2、ID 1 = [100]、P = 220 バイト -> [100, 120]
  assert.deepEqual(decodeWithList(2, [100], 220).sampleSizes, [100, 120]);
  // sum(listed) が P と等しい場合は最後の sample size が 0 になる
  assert.deepEqual(decodeWithList(2, [200], 200).sampleSizes, [200, 0]);
  // n = 3、ID 1 = [10, 20]、P = 60 -> [10, 20, 30]
  assert.deepEqual(decodeWithList(3, [10, 20], 60).sampleSizes, [10, 20, 30]);
});

// §11.2: ID 1 が無い場合、ID 6 (tfhdDefaultSampleSize)、trex.default_sample_size、
// P == 0 の順に size を導出する。
test("sample sizes come from tfhdDefaultSampleSize, trex default, or a zero payload", () => {
  // ID 6 = 50、n = 2、P = 100 -> [50, 50]
  const defaultSizeBlock = minimalFullBlock(2, 0);
  pushScalarField(defaultSizeBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 50);
  const defaultSizeChunk = decodeFullChunk(
    fullObject(
      defaultSizeBlock,
      Array.from({ length: 100 }, () => 0xab),
    ),
  );
  assert.deepEqual(defaultSizeChunk.sampleSizes, [50, 50]);

  // ID 1 / ID 6 が無く、trex.default_sample_size が 50、n = 2、P = 100 -> [50, 50]
  const trexChunk = decodeFullChunk(
    fullObject(
      minimalFullBlock(2, 0),
      Array.from({ length: 100 }, () => 0xab),
    ),
    audioTrackInfoWithTrexSampleSize(50),
  );
  assert.deepEqual(trexChunk.sampleSizes, [50, 50]);

  // trex.default_sample_size が 0 で P == 0 -> 全 sample の size が 0
  const zeroChunk = decodeFullChunk(fullObject(minimalFullBlock(2, 0), []));
  assert.deepEqual(zeroChunk.sampleSizes, [0, 0]);

  // ID 6 = 0 で P == 0 も全 sample の size が 0
  const explicitZeroBlock = minimalFullBlock(2, 0);
  pushScalarField(explicitZeroBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 0);
  const explicitZeroChunk = decodeFullChunk(fullObject(explicitZeroBlock, []));
  assert.deepEqual(explicitZeroChunk.sampleSizes, [0, 0]);
});

// §11.2: n == 1 の唯一の sample size は P そのものであり、trex.default_sample_size は
// 参照しない。ID 1 が present なら ID 6 を参照しない (MUST NOT consult)。
test("single sample size comes from the mdat payload and ignores defaults", () => {
  // trex.default_sample_size が 50 でも、n == 1 では P = 7 が size になる
  const trexChunk = decodeFullChunk(
    fullObject(
      minimalFullBlock(1, 0),
      Array.from({ length: 7 }, () => 0xab),
    ),
    audioTrackInfoWithTrexSampleSize(50),
  );
  assert.deepEqual(trexChunk.sampleSizes, [7]);

  // n == 1 で ID 6 が P と一致する場合は受理する
  const matchingBlock = minimalFullBlock(1, 0);
  pushScalarField(matchingBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 10);
  const matchingChunk = decodeFullChunk(
    fullObject(
      matchingBlock,
      Array.from({ length: 10 }, () => 0xab),
    ),
  );
  assert.deepEqual(matchingChunk.sampleSizes, [10]);

  // n == 1 で ID 6 が P と一致しない場合は拒否する
  const mismatchedBlock = minimalFullBlock(1, 0);
  pushScalarField(mismatchedBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 9);
  expectMalformed(() =>
    decodeFresh(
      fullObject(
        mismatchedBlock,
        Array.from({ length: 10 }, () => 0xab),
      ),
    ),
  );

  // ID 1 が空リストで present なら、ID 6 = 9 を参照せず P = 10 を採用する
  const bothBlock = minimalFullBlock(1, 0);
  pushListField(bothBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, []);
  pushScalarField(bothBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 9);
  const bothChunk = decodeFullChunk(
    fullObject(
      bothBlock,
      Array.from({ length: 10 }, () => 0xab),
    ),
  );
  assert.deepEqual(bothChunk.sampleSizes, [10]);

  // n == 1 で ID 1 が空でない場合は n - 1 = 0 個と一致しないため拒否する
  const nonEmptyListBlock = minimalFullBlock(1, 0);
  pushListField(nonEmptyListBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [10]);
  expectMalformed(() =>
    decodeFresh(
      fullObject(
        nonEmptyListBlock,
        Array.from({ length: 10 }, () => 0xab),
      ),
    ),
  );
});

// §11.2 / §15.6.1: sample size を導出できる条件が全て成り立たない chunk、
// sum(listed) > P、n x size != P、n == 0 で P != 0、リスト長の不一致はすべて拒否する。
test("sample size derivation rejects chunks without a consistent size source", () => {
  // n = 2、trex.default_sample_size = 0、P = 10、ID 1 / ID 6 なし
  expectMalformed(() =>
    decodeFresh(
      fullObject(
        minimalFullBlock(2, 0),
        Array.from({ length: 10 }, () => 0xab),
      ),
    ),
  );

  // sum(listed) > P: ID 1 = [230]、P = 220
  const overBlock = minimalFullBlock(2, 0);
  pushListField(overBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [230]);
  expectMalformed(() =>
    decodeFresh(
      fullObject(
        overBlock,
        Array.from({ length: 220 }, () => 0xab),
      ),
    ),
  );

  // ID 6 = 50、n = 2、P = 90 -> 100 != 90
  const defaultBlock = minimalFullBlock(2, 0);
  pushScalarField(defaultBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 50);
  expectMalformed(() =>
    decodeFresh(
      fullObject(
        defaultBlock,
        Array.from({ length: 90 }, () => 0xab),
      ),
    ),
  );

  // trex.default_sample_size = 50、n = 2、P = 90 -> 100 != 90
  expectMalformed(() =>
    decodeFresh(
      fullObject(
        minimalFullBlock(2, 0),
        Array.from({ length: 90 }, () => 0xab),
      ),
      audioTrackInfoWithTrexSampleSize(50),
    ),
  );

  // ID 6 = 0 で P != 0
  const zeroDefaultBlock = minimalFullBlock(2, 0);
  pushScalarField(zeroDefaultBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 0);
  expectMalformed(() =>
    decodeFresh(
      fullObject(
        zeroDefaultBlock,
        Array.from({ length: 10 }, () => 0xab),
      ),
    ),
  );

  // n == 0 で mdat payload が空でない
  expectMalformed(() => decodeFresh(fullObject(minimalFullBlock(0, 0), [0xab])));

  // n == 0 で ID 1 を持つ
  const zeroWithListBlock = minimalFullBlock(0, 0);
  pushListField(zeroWithListBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [1]);
  expectMalformed(() => decodeFresh(fullObject(zeroWithListBlock, [])));

  // n = 3 で ID 1 の要素数が 1 個しかない (期待は 2 個)
  const shortListBlock = minimalFullBlock(3, 0);
  pushListField(shortListBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [10]);
  expectMalformed(() =>
    decodeFresh(
      fullObject(
        shortListBlock,
        Array.from({ length: 60 }, () => 0xab),
      ),
    ),
  );

  // n = 2 で ID 1 の要素数が 2 個ある (期待は 1 個)
  const longListBlock = minimalFullBlock(2, 0);
  pushListField(longListBlock, LocmafFieldId.TRUN_SAMPLE_SIZES, [10, 20]);
  expectMalformed(() =>
    decodeFresh(
      fullObject(
        longListBlock,
        Array.from({ length: 30 }, () => 0xab),
      ),
    ),
  );
});

// §4.3 / §11.1 / §15: trex の既定値と同値の冗長な tfhd default を出しても effective 値は
// 変わらず、canonical 再構築は冗長 field の表現選択に依存しない。
test("redundant tfhd defaults are accepted and reconstruct to the same canonical bytes", () => {
  // ID 2 = 1、ID 4 = 1024、ID 6 = 50、ID 8 = 0 をすべて明示する strict-cmf2 風の full header
  const strictBlock = minimalFullBlock(2, 0);
  pushScalarField(strictBlock, LocmafFieldId.TFHD_SAMPLE_DESCRIPTION_INDEX, 1);
  pushScalarField(strictBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_DURATION, 1024);
  pushScalarField(strictBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 50);
  pushScalarField(strictBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_FLAGS, 0);
  const strictChunk = decodeFullChunk(
    fullObject(
      strictBlock,
      Array.from({ length: 100 }, () => 0xab),
    ),
  );
  assert.equal(strictChunk.sampleDescriptionIndex, 1);
  assert.deepEqual(strictChunk.sampleDurations, [1024, 1024]);
  assert.deepEqual(strictChunk.sampleFlags, [0, 0]);
  assert.deepEqual(strictChunk.sampleSizes, [50, 50]);

  // ID 6 = 50 だけを持つ最小形の full header
  const minimalBlock = minimalFullBlock(2, 0);
  pushScalarField(minimalBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 50);
  const minimalChunk = decodeFullChunk(
    fullObject(
      minimalBlock,
      Array.from({ length: 100 }, () => 0xab),
    ),
  );
  assert.deepEqual(minimalChunk.sampleDurations, [1024, 1024]);
  assert.deepEqual(minimalChunk.sampleFlags, [0, 0]);
  assert.deepEqual(minimalChunk.sampleSizes, [50, 50]);

  const strictBytes = reconstructCanonicalChunk(strictChunk, audioTrackInfo());
  const minimalBytes = reconstructCanonicalChunk(minimalChunk, audioTrackInfo());
  assertBytesEqual(
    strictBytes,
    Array.from(minimalBytes),
    "冗長な tfhd default は canonical 再構築に影響しないこと",
  );

  // 手組みの effective chunk とも一致する
  const manual = audioChunk([50, 50], [1024, 1024]);
  assertBytesEqual(strictBytes, Array.from(reconstructCanonicalChunk(manual, audioTrackInfo())));
});

// ─── GroupState の不変性と状態遷移 ─────────────────────────────────────────

// 設計方針: decodeObject は state を変更せず、成功時の次の状態を nextState で返す。
// 入力 state のまま後続の delta を decode すると参照が無いため拒否され、
// 返された nextState を使うと delta を適用できる。
test("decodeObject does not mutate the input GroupState on success and returns nextState", () => {
  const initialState = new GroupState();
  assert.isFalse(initialState.hasReference());

  const fullResult = decodeObject(
    fullObject(minimalFullBlock(1, 0), [0xaa]),
    initialState,
    audioTrackInfo(),
  );
  assert.equal(expectChunk(fullResult).sampleCount, 1);
  assert.isFalse(initialState.hasReference(), "成功しても入力 state は変更しないこと");
  assert.isTrue(fullResult.nextState.hasReference(), "返された nextState が参照を持つこと");

  // 入力 state のまま delta を decode すると参照が無いので拒否する
  expectMalformed(() => decodeObject(deltaObject([], [0xaa]), initialState, audioTrackInfo()));

  // nextState を使うと delta を適用できる
  const deltaResult = decodeObject(deltaObject([], [0xaa]), fullResult.nextState, audioTrackInfo());
  assert.equal(expectChunk(deltaResult).baseMediaDecodeTime, 1024n);

  // 同じ fullResult.nextState を再度使っても前回の delta の影響を受けずに 1024 になる
  const fromSameState = expectChunk(
    decodeObject(deltaObject([], [0xaa]), fullResult.nextState, audioTrackInfo()),
  );
  assert.equal(
    fromSameState.baseMediaDecodeTime,
    1024n,
    "入力 state は delta 適用で変化しないこと",
  );

  // 呼び出し側が nextState を次へ進めると 2 回目の delta は 2048 になる
  const chained = expectChunk(
    decodeObject(deltaObject([], [0xaa]), deltaResult.nextState, audioTrackInfo()),
  );
  assert.equal(chained.baseMediaDecodeTime, 2048n);
});

// 失敗した decode は入力 state を部分的にも更新しない。失敗後に同じ state で
// 有効な delta を適用すると、失敗前の参照状態から BMDT / sequence number / sample count を
// 導出する。
test("decodeObject does not mutate the GroupState when decoding fails", () => {
  // full chunk: n = 2、durations [100, 200]、ID 6 = 10、mdat 20
  const fullBlock = minimalFullBlock(2, 0);
  pushListField(fullBlock, LocmafFieldId.TRUN_SAMPLE_DURATIONS, [100, 200]);
  pushScalarField(fullBlock, LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, 10);
  const fullResult = decodeObject(
    fullObject(
      fullBlock,
      Array.from({ length: 20 }, () => 0xab),
    ),
    new GroupState(),
    audioTrackInfo(),
  );
  const stateAfterFull = fullResult.nextState;
  assert.equal(expectChunk(fullResult).baseMediaDecodeTime, 0n);

  // n を 1 に減らしつつ ID 20 の step +1 と、長さの合わない ID 3 (期待は 1 要素だが 2 要素) を
  // 運ぶ不正な delta。step や sample count が部分適用されないことを確認する。
  const badBlock: number[] = [];
  pushDeltaScalarField(badBlock, LocmafFieldId.TRUN_SAMPLE_COUNT, -1n);
  pushDeltaScalarField(badBlock, LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP, 1n);
  pushSignedListField(badBlock, LocmafFieldId.TRUN_SAMPLE_DURATIONS, [0n, 0n]);
  expectMalformed(() =>
    decodeObject(
      deltaObject(
        badBlock,
        Array.from({ length: 10 }, () => 0xab),
      ),
      stateAfterFull,
      audioTrackInfo(),
    ),
  );
  assert.isTrue(stateAfterFull.hasReference(), "失敗しても入力 state は参照を保持すること");

  // 失敗後に同じ state で有効な delta (n = 1、ID 20 なし) を適用する。
  // sampleCount 1、durations [100]、sizes [10]、BMDT 300、sequence number 0 になる。
  const goodBlock: number[] = [];
  pushDeltaScalarField(goodBlock, LocmafFieldId.TRUN_SAMPLE_COUNT, -1n);
  const next = expectChunk(
    decodeObject(
      deltaObject(
        goodBlock,
        Array.from({ length: 10 }, () => 0xab),
      ),
      stateAfterFull,
      audioTrackInfo(),
    ),
  );
  assert.equal(next.sampleCount, 1);
  assert.deepEqual(next.sampleDurations, [100]);
  assert.deepEqual(next.sampleSizes, [10]);
  assert.equal(next.baseMediaDecodeTime, 300n, "失敗した delta の部分適用が漏れないこと");
  assert.equal(next.sequenceNumber, 0, "失敗した delta の step が漏れないこと");

  // 空の state に対する不正な full header は参照を確立しない
  const emptyState = new GroupState();
  expectMalformed(() =>
    decodeObject(fullObject([0x0a, 0x00], [0xab]), emptyState, audioTrackInfo()),
  );
  assert.isFalse(emptyState.hasReference());
  expectMalformed(() => decodeObject(deltaObject([], [0xaa]), emptyState, audioTrackInfo()));
});

// 設計方針: GroupState は Group ごとに 1 つ保持し、Group が変わったら新しい状態を使う。
// reset() は参照を捨てた新しい空の状態を返し、元の状態は変更しない。
test("reset returns a new empty state and state is not carried across groups", () => {
  const fullResult = decodeObject(
    fullObject(minimalFullBlock(1, 0), [0xaa]),
    new GroupState(),
    audioTrackInfo(),
  );
  expectChunk(fullResult);
  const stateInGroup = fullResult.nextState;
  assert.isTrue(stateInGroup.hasReference());

  const resetState = stateInGroup.reset();
  assert.isFalse(resetState.hasReference(), "reset は参照を持たない新しい状態を返すこと");
  assert.isTrue(stateInGroup.hasReference(), "reset は元の状態を変更しないこと");

  // reset 後の状態では delta を拒否し、次の full header から再開できる
  expectMalformed(() => decodeObject(deltaObject([], [0xaa]), resetState, audioTrackInfo()));
  const resumeBlock: number[] = [];
  pushScalarField(resumeBlock, LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, 9000);
  pushScalarField(resumeBlock, LocmafFieldId.TRUN_SAMPLE_COUNT, 1);
  const resumed = decodeObject(fullObject(resumeBlock, [0xab]), resetState, audioTrackInfo());
  assert.equal(expectChunk(resumed).baseMediaDecodeTime, 9000n);
  const next = expectChunk(
    decodeObject(deltaObject([], [0xab]), resumed.nextState, audioTrackInfo()),
  );
  assert.equal(next.baseMediaDecodeTime, 10024n);

  // Group をまたぐときは前の Group の状態を使わず、新しい GroupState を渡す
  const nextGroupState = new GroupState();
  assert.isFalse(nextGroupState.hasReference());
  expectMalformed(() => decodeObject(deltaObject([], [0xab]), nextGroupState, audioTrackInfo()));
});

// ─── エラー種別 ────────────────────────────────────────────────────────────

// §18 / エラーとテスト: decodeObject の境界で decodeVarint の IncompleteDataError を
// ProtocolViolationError (MALFORMED_OBJECT) に変換し、外向けに漏らさない。
// 宣言長が実際の残りバイト数を超える場合も同じエラー種別にする。
test("decodeObject converts incomplete varints and truncated fields to MALFORMED_OBJECT", () => {
  // element_type の vi64 が途中で終わる
  expectMalformed(() => decodeFresh(new Uint8Array([0x80])));
  // header の properties_length の vi64 が途中で終わる
  expectMalformed(() => decodeFresh(new Uint8Array([0x02, 0x80])));
  // property block の field ID の vi64 が途中で終わる (properties_length = 1)
  expectMalformed(() => decodeFresh(new Uint8Array([0x02, 0x01, 0x80])));
  // properties_length が実際の残りバイト数を超える
  expectMalformed(() => decodeFresh(new Uint8Array([0x02, 0x40, 0x00])));
  // 奇数 field の byte_length が残りを超える
  expectMalformed(() => decodeFresh(fullObject([0x0a, 0x00, 0x0e, 0x00, 0x01, 0x40], [])));
});

// 設計方針: CmafTrackInfo や GroupState のローカルな誤用は LocmafError であり、
// 受信した Object の不正 (ProtocolViolationError) と区別する。
test("invalid CmafTrackInfo and GroupState usage throws LocmafError", () => {
  const validPayload = fullObject(minimalFullBlock(0, 0), []);
  // GroupState でないオブジェクトを state として渡す
  const invalidState = {} as unknown as GroupState;
  expectLocmafError(() => decodeObject(validPayload, invalidState, audioTrackInfo()));

  const validChunk = audioChunk([1], [1024]);
  const invalidTrackInfos: CmafTrackInfo[] = [
    { ...audioTrackInfo(), trackId: -1 },
    { ...audioTrackInfo(), trackId: 0x1_0000_0000 },
    { ...audioTrackInfo(), timescale: 0 },
    {
      ...audioTrackInfo(),
      trex: { ...audioTrackInfo().trex, defaultSampleDuration: 1.5 },
    },
    {
      ...protectedAudioTrackInfo(8),
      tenc: { defaultIsProtected: true, defaultPerSampleIvSize: 256 },
    },
  ];
  for (const invalidTrackInfo of invalidTrackInfos) {
    expectLocmafError(() => decodeObject(validPayload, new GroupState(), invalidTrackInfo));
    expectLocmafError(() => reconstructCanonicalChunk(validChunk, invalidTrackInfo));
  }
});
