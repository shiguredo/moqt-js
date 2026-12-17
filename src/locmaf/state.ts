/**
 * LOCMAF の in-group 状態と effective 値の導出
 *
 * draft-einarsson-moq-locmaf-02 §3 / §7.1 / §11 / §12 / §15。1 つの MOQT group の中で、
 * full header が参照を確立し、delta header が直前の chunk との差分を運ぶ。
 * `decodeObject` は状態を変更せず、成功時の次の状態を返す。
 */

import { IncompleteDataError, ProtocolViolationError, SessionErrorCode } from "../error";
import { LocmafFieldId, MAX_MDAT_PAYLOAD, MAX_SAMPLES_PER_CHUNK } from "./constants";
import { LocmafCodecError, LocmafError, LocmafMissingReferenceError } from "./errors";
import { validateChunk } from "./chunk";
import { parseLocmafObject } from "./object";
import { isProtectedTrack, validateCmafTrackInfo } from "./track";
import type {
  CmafTrackInfo,
  LocmafCenc,
  LocmafChunk,
  LocmafGenBox,
  LocmafHeader,
  LocmafHeaderField,
  LocmafObject,
  LocmafSubsampleMap,
} from "./types";

/**
 * full header と delta header から作る参照状態
 *
 * draft-einarsson-moq-locmaf-02 §10 / §12。undefined は「その field を明示的に
 * 運んでいない」ことを表し、effective 値を求めるときは trex の既定値へフォールバックする。
 */
interface StateFields {
  sampleSizes: number[] | undefined;
  sampleDescriptionIndex: number | undefined;
  sampleDurations: number[] | undefined;
  defaultSampleDuration: number | undefined;
  compositionTimeOffsets: number[] | undefined;
  defaultSampleSize: number | undefined;
  sampleFlags: number[] | undefined;
  defaultSampleFlags: number | undefined;
  initializationVectors: Uint8Array | undefined;
  subsampleCount: number[] | undefined;
  firstSampleFlags: number | undefined;
  bytesOfClearData: number[] | undefined;
  sampleCount: number | undefined;
  bytesOfProtectedData: number[] | undefined;
  perSampleIvSize: number | undefined;
}

/** full header から作った絶対値の状態 */
interface FullState {
  fields: StateFields;
  baseMediaDecodeTime: bigint;
  sequenceNumber: number;
}

/** GroupState が保持する in-group の状態 */
interface GroupStateData {
  reference: StateFields | null;
  sequenceNumber: number;
  step: number;
  baseMediaDecodeTime: bigint;
  previousDurations: number[];
}

/** GroupState の中身。クラスのインスタンスをキーにして外部から変更できないようにする。 */
const groupStateData = new WeakMap<GroupState, GroupStateData>();

/**
 * 1 つの MOQT group の LOCMAF 参照状態
 *
 * draft-einarsson-moq-locmaf-02 §3 / §7.1 / §12: full header が参照を確立し、
 * delta header が直前の chunk との差分を運ぶ。rawBoxes Object と full header は
 * 参照を reset する。呼び出し側は group ごとに 1 つの GroupState を持ち、
 * `decodeObject` が返した `nextState` を次の Object へ渡す。
 *
 * このクラスは不変である。解析に失敗した場合は返り値がないため、呼び出し側が
 * `reset()` で新しい空の状態に切り替える。
 */
export class GroupState {
  constructor() {
    groupStateData.set(this, {
      reference: null,
      sequenceNumber: 0,
      step: 0,
      baseMediaDecodeTime: 0n,
      previousDurations: [],
    });
  }

  /**
   * 参照状態を捨てた新しい GroupState を返す
   */
  reset(): GroupState {
    return new GroupState();
  }

  /**
   * delta header を適用できる参照状態があるかを返す
   */
  hasReference(): boolean {
    return getGroupStateData(this).reference !== null;
  }
}

/**
 * GroupState の内部状態を取得する
 */
function getGroupStateData(state: GroupState): GroupStateData {
  const data = groupStateData.get(state);
  if (data === undefined) {
    throw new LocmafError("invalid GroupState: expected a GroupState created by the LOCMAF module");
  }
  return data;
}

/**
 * 内部状態から新しい GroupState を作る
 */
function createGroupState(data: GroupStateData): GroupState {
  const state = new GroupState();
  groupStateData.set(state, data);
  return state;
}

/**
 * 空の参照状態を作る
 */
function emptyStateFields(): StateFields {
  return {
    sampleSizes: undefined,
    sampleDescriptionIndex: undefined,
    sampleDurations: undefined,
    defaultSampleDuration: undefined,
    compositionTimeOffsets: undefined,
    defaultSampleSize: undefined,
    sampleFlags: undefined,
    defaultSampleFlags: undefined,
    initializationVectors: undefined,
    subsampleCount: undefined,
    firstSampleFlags: undefined,
    bytesOfClearData: undefined,
    sampleCount: undefined,
    bytesOfProtectedData: undefined,
    perSampleIvSize: undefined,
  };
}

/**
 * 参照状態を深く複製する
 *
 * `decodeObject` は現在の状態を変更しないため、delta を適用する前に配列とバイト列を
 * 複製する。配列を共有すると、delta の切り詰めが過去の状態へ漏れる。
 */
function cloneStateFields(fields: StateFields): StateFields {
  return {
    sampleSizes: fields.sampleSizes?.slice(),
    sampleDescriptionIndex: fields.sampleDescriptionIndex,
    sampleDurations: fields.sampleDurations?.slice(),
    defaultSampleDuration: fields.defaultSampleDuration,
    compositionTimeOffsets: fields.compositionTimeOffsets?.slice(),
    defaultSampleSize: fields.defaultSampleSize,
    sampleFlags: fields.sampleFlags?.slice(),
    defaultSampleFlags: fields.defaultSampleFlags,
    initializationVectors: fields.initializationVectors?.slice(),
    subsampleCount: fields.subsampleCount?.slice(),
    firstSampleFlags: fields.firstSampleFlags,
    bytesOfClearData: fields.bytesOfClearData?.slice(),
    sampleCount: fields.sampleCount,
    bytesOfProtectedData: fields.bytesOfProtectedData?.slice(),
    perSampleIvSize: fields.perSampleIvSize,
  };
}

/**
 * CENC の field を 1 つでも表現しているかを返す
 */
function hasCencFields(fields: StateFields): boolean {
  return (
    fields.initializationVectors !== undefined ||
    fields.subsampleCount !== undefined ||
    fields.bytesOfClearData !== undefined ||
    fields.bytesOfProtectedData !== undefined ||
    fields.perSampleIvSize !== undefined
  );
}

/**
 * LOCMAF の field の値を期待する kind として取り出す
 */
function expectScalar(field: LocmafHeaderField): bigint {
  if (field.value.kind !== "scalar") {
    throw new LocmafCodecError(
      `invalid LOCMAF field ID ${field.id}: expected a scalar value, got ${field.value.kind}`,
    );
  }
  return field.value.value;
}

function expectSignedScalar(field: LocmafHeaderField): bigint {
  if (field.value.kind !== "signedScalar") {
    throw new LocmafCodecError(
      `invalid LOCMAF field ID ${field.id}: expected a signed scalar value, got ${field.value.kind}`,
    );
  }
  return field.value.value;
}

function expectUnsignedList(field: LocmafHeaderField): bigint[] {
  if (field.value.kind !== "unsignedList") {
    throw new LocmafCodecError(
      `invalid LOCMAF field ID ${field.id}: expected an unsigned list value, got ${field.value.kind}`,
    );
  }
  return field.value.values;
}

function expectSignedList(field: LocmafHeaderField): bigint[] {
  if (field.value.kind !== "signedList") {
    throw new LocmafCodecError(
      `invalid LOCMAF field ID ${field.id}: expected a signed list value, got ${field.value.kind}`,
    );
  }
  return field.value.values;
}

function expectBytes(field: LocmafHeaderField): Uint8Array {
  if (field.value.kind !== "bytes") {
    throw new LocmafCodecError(
      `invalid LOCMAF field ID ${field.id}: expected a bytes value, got ${field.value.kind}`,
    );
  }
  return field.value.value;
}

/**
 * bigint を uint32 に収まる数値へ変換する
 */
function toUint32(value: bigint, id: bigint): number {
  if (value < 0n || value > 0xffff_ffffn) {
    throw new LocmafCodecError(
      `invalid LOCMAF field ID ${id}: value ${value} does not fit in uint32`,
    );
  }
  return Number(value);
}

/**
 * bigint を uint16 に収まる数値へ変換する
 */
function toUint16(value: bigint, id: bigint): number {
  if (value < 0n || value > 0xffffn) {
    throw new LocmafCodecError(
      `invalid LOCMAF field ID ${id}: value ${value} does not fit in uint16`,
    );
  }
  return Number(value);
}

/**
 * bigint を uint8 に収まる数値へ変換する
 */
function toUint8(value: bigint, id: bigint): number {
  if (value < 0n || value > 0xffn) {
    throw new LocmafCodecError(
      `invalid LOCMAF field ID ${id}: value ${value} does not fit in uint8`,
    );
  }
  return Number(value);
}

/**
 * bigint を int32 に収まる数値へ変換する
 */
function toInt32(value: bigint, id: bigint): number {
  if (value < -0x8000_0000n || value > 0x7fff_ffffn) {
    throw new LocmafCodecError(
      `invalid LOCMAF field ID ${id}: value ${value} does not fit in int32`,
    );
  }
  return Number(value);
}

/**
 * bigint を uint64 に収まる値として確認する
 */
function toUint64(value: bigint, id: bigint): bigint {
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) {
    throw new LocmafCodecError(
      `invalid LOCMAF field ID ${id}: value ${value} does not fit in uint64`,
    );
  }
  return value;
}

/**
 * 配列の index 番目の bigint を取り出す
 */
function bigintAt(values: readonly bigint[], index: number, id: bigint): bigint {
  const value = values[index];
  if (value === undefined) {
    throw new LocmafCodecError(
      `invalid LOCMAF field ID ${id}: list index ${index} is missing for ${values.length} entries`,
    );
  }
  return value;
}

/**
 * sub-sample 数の合計を返す
 */
function subsampleTotal(fields: StateFields): number {
  let total = 0;
  if (fields.subsampleCount !== undefined) {
    for (const count of fields.subsampleCount) {
      total += count;
      if (!Number.isSafeInteger(total)) {
        throw new LocmafCodecError(
          "invalid LOCMAF field ID 11: total sub-sample count exceeds the supported range",
        );
      }
    }
  }
  return total;
}

/**
 * sample_count と各リストの長さが整合するか検証する
 */
function validateListLengths(fields: StateFields, sampleCount: number): void {
  const n = sampleCount;
  const checkLength = (
    values: number[] | undefined,
    id: bigint,
    expected: number,
    fieldName: string,
  ): void => {
    if (values !== undefined && values.length !== expected) {
      throw new LocmafCodecError(
        `invalid LOCMAF field ID ${id}: ${fieldName} length ${values.length} does not match trunSampleCount ${n}`,
      );
    }
  };
  checkLength(
    fields.sampleDurations,
    LocmafFieldId.TRUN_SAMPLE_DURATIONS,
    n,
    "trunSampleDurations",
  );
  checkLength(
    fields.compositionTimeOffsets,
    LocmafFieldId.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS,
    n,
    "trunSampleCompositionTimeOffsets",
  );
  checkLength(fields.sampleFlags, LocmafFieldId.TRUN_SAMPLE_FLAGS, n, "trunSampleFlags");
  checkLength(fields.subsampleCount, LocmafFieldId.SENC_SUBSAMPLE_COUNT, n, "sencSubsampleCount");
  if (fields.sampleSizes !== undefined) {
    if (n === 0) {
      throw new LocmafCodecError(
        "invalid LOCMAF field ID 1: trunSampleSizes must not be present when trunSampleCount is 0",
      );
    }
    if (fields.sampleSizes.length !== n - 1) {
      throw new LocmafCodecError(
        `invalid LOCMAF field ID 1: trunSampleSizes length ${fields.sampleSizes.length} does not match trunSampleCount ${n} minus 1`,
      );
    }
  }
  const total = subsampleTotal(fields);
  for (const [id, values, name] of [
    [LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA, fields.bytesOfClearData, "sencBytesOfClearData"],
    [
      LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA,
      fields.bytesOfProtectedData,
      "sencBytesOfProtectedData",
    ],
  ] as const) {
    if (values === undefined) {
      if (total !== 0) {
        throw new LocmafCodecError(
          `invalid LOCMAF field ID ${id}: ${name} is missing for ${total} sub-samples`,
        );
      }
    } else if (values.length !== total) {
      throw new LocmafCodecError(
        `invalid LOCMAF field ID ${id}: ${name} length ${values.length} does not match total sub-sample count ${total}`,
      );
    }
  }
}

/**
 * full header の field を絶対値の参照状態に変換する
 *
 * draft-einarsson-moq-locmaf-02 §11: full header は絶対値を運び、ID 14
 * (trunSampleCount) と ID 10 (tfdtBaseMediaDecodeTime) を必ず持つ。
 * リスト長は ID 14 から決まる。
 */
function fullStateFromFields(fields: readonly LocmafHeaderField[]): FullState {
  const state = emptyStateFields();
  let baseMediaDecodeTime: bigint | undefined;
  let sequenceNumber = 0;
  for (const field of fields) {
    switch (field.id) {
      case LocmafFieldId.TRUN_SAMPLE_SIZES:
        state.sampleSizes = expectUnsignedList(field).map((value) => toUint32(value, field.id));
        break;
      case LocmafFieldId.TFHD_SAMPLE_DESCRIPTION_INDEX:
        state.sampleDescriptionIndex = toUint32(expectScalar(field), field.id);
        break;
      case LocmafFieldId.TRUN_SAMPLE_DURATIONS:
        state.sampleDurations = expectUnsignedList(field).map((value) => toUint32(value, field.id));
        break;
      case LocmafFieldId.TFHD_DEFAULT_SAMPLE_DURATION:
        state.defaultSampleDuration = toUint32(expectScalar(field), field.id);
        break;
      case LocmafFieldId.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS:
        state.compositionTimeOffsets = expectSignedList(field).map((value) =>
          toInt32(value, field.id),
        );
        break;
      case LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE:
        state.defaultSampleSize = toUint32(expectScalar(field), field.id);
        break;
      case LocmafFieldId.TRUN_SAMPLE_FLAGS:
        state.sampleFlags = expectUnsignedList(field).map((value) => toUint32(value, field.id));
        break;
      case LocmafFieldId.TFHD_DEFAULT_SAMPLE_FLAGS:
        state.defaultSampleFlags = toUint32(expectScalar(field), field.id);
        break;
      case LocmafFieldId.SENC_INITIALIZATION_VECTOR:
        state.initializationVectors = expectBytes(field).slice();
        break;
      case LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME:
        baseMediaDecodeTime = toUint64(expectScalar(field), field.id);
        break;
      case LocmafFieldId.SENC_SUBSAMPLE_COUNT:
        state.subsampleCount = expectUnsignedList(field).map((value) => toUint16(value, field.id));
        break;
      case LocmafFieldId.TRUN_FIRST_SAMPLE_FLAGS:
        state.firstSampleFlags = toUint32(expectScalar(field), field.id);
        break;
      case LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA:
        state.bytesOfClearData = expectUnsignedList(field).map((value) =>
          toUint16(value, field.id),
        );
        break;
      case LocmafFieldId.TRUN_SAMPLE_COUNT:
        state.sampleCount = toUint32(expectScalar(field), field.id);
        break;
      case LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA:
        state.bytesOfProtectedData = expectUnsignedList(field).map((value) =>
          toUint32(value, field.id),
        );
        break;
      case LocmafFieldId.SENC_PER_SAMPLE_IV_SIZE:
        state.perSampleIvSize = toUint8(expectScalar(field), field.id);
        break;
      case LocmafFieldId.MFHD_SEQUENCE_NUMBER:
        sequenceNumber = toUint32(expectScalar(field), field.id);
        break;
      case LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP:
      case LocmafFieldId.DELTA_DELETED_LOCMAF_IDS:
        throw new LocmafCodecError(
          `invalid LOCMAF field ID ${field.id}: field is not allowed in a full header`,
        );
      default:
        throw new LocmafCodecError(
          `invalid LOCMAF field ID ${field.id}: unknown field in a full header`,
        );
    }
  }
  const sampleCount = state.sampleCount;
  if (sampleCount === undefined) {
    throw new LocmafCodecError(
      `missing required LOCMAF field ID ${LocmafFieldId.TRUN_SAMPLE_COUNT}: trunSampleCount`,
    );
  }
  if (sampleCount > MAX_SAMPLES_PER_CHUNK) {
    throw new LocmafCodecError(
      `invalid LOCMAF field ID ${LocmafFieldId.TRUN_SAMPLE_COUNT}: trunSampleCount ${sampleCount} exceeds ${MAX_SAMPLES_PER_CHUNK}`,
    );
  }
  if (baseMediaDecodeTime === undefined) {
    throw new LocmafCodecError(
      `missing required LOCMAF field ID ${LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME}: tfdtBaseMediaDecodeTime`,
    );
  }
  validateListLengths(state, sampleCount);
  return { fields: state, baseMediaDecodeTime, sequenceNumber };
}

/**
 * 参照状態のリストを取り出す
 */
function getStateList(state: StateFields, id: bigint): number[] | undefined {
  switch (id) {
    case LocmafFieldId.TRUN_SAMPLE_SIZES:
      return state.sampleSizes;
    case LocmafFieldId.TRUN_SAMPLE_DURATIONS:
      return state.sampleDurations;
    case LocmafFieldId.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS:
      return state.compositionTimeOffsets;
    case LocmafFieldId.TRUN_SAMPLE_FLAGS:
      return state.sampleFlags;
    case LocmafFieldId.SENC_SUBSAMPLE_COUNT:
      return state.subsampleCount;
    case LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA:
      return state.bytesOfClearData;
    case LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA:
      return state.bytesOfProtectedData;
    default:
      throw new LocmafCodecError(`invalid LOCMAF field ID ${id}: expected a list field`);
  }
}

/**
 * 参照状態のリストを書き換える
 */
function setStateList(state: StateFields, id: bigint, values: number[]): void {
  switch (id) {
    case LocmafFieldId.TRUN_SAMPLE_SIZES:
      state.sampleSizes = values;
      return;
    case LocmafFieldId.TRUN_SAMPLE_DURATIONS:
      state.sampleDurations = values;
      return;
    case LocmafFieldId.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS:
      state.compositionTimeOffsets = values;
      return;
    case LocmafFieldId.TRUN_SAMPLE_FLAGS:
      state.sampleFlags = values;
      return;
    case LocmafFieldId.SENC_SUBSAMPLE_COUNT:
      state.subsampleCount = values;
      return;
    case LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA:
      state.bytesOfClearData = values;
      return;
    case LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA:
      state.bytesOfProtectedData = values;
      return;
    default:
      throw new LocmafCodecError(`invalid LOCMAF field ID ${id}: expected a list field`);
  }
}

/**
 * 参照状態のリストを新しい長さへ切り詰める
 *
 * draft-einarsson-moq-locmaf-02 §12.1.1: current shorter の位置には bytes が運ばれない
 * ため、delta にそのリストが無くても継承したリストを len(current) に切り詰める。
 * ID 1 は n <= 1 で表現しないため、期待長 0 のときは field 自体を落とす (§10.3, §11.2)。
 */
function truncateStateList(state: StateFields, id: bigint, expectedLength: number): void {
  if (id === LocmafFieldId.TRUN_SAMPLE_SIZES && expectedLength === 0) {
    state.sampleSizes = undefined;
    return;
  }
  const values = getStateList(state, id);
  if (values === undefined) {
    return;
  }
  if (values.length > expectedLength) {
    values.length = expectedLength;
  }
}

/**
 * 奇数 ID のリスト差分を適用する
 *
 * 新しいリスト長は expectedLength で決まる。wire の要素数が expectedLength と
 * 一致しない場合は malformed である。差分は前回値との和で、前回値が無い要素は
 * 絶対値として扱う。
 */
function applyListDelta(
  state: StateFields,
  field: LocmafHeaderField | undefined,
  id: bigint,
  expectedLength: number,
): void {
  if (field === undefined) {
    truncateStateList(state, id, expectedLength);
    return;
  }
  const values = expectSignedList(field);
  if (values.length !== expectedLength) {
    throw new LocmafCodecError(
      `invalid LOCMAF field ID ${id}: list length ${values.length} does not match expected ${expectedLength}`,
    );
  }
  const previous = getStateList(state, id);
  const next: number[] = [];
  for (let index = 0; index < values.length; index++) {
    const delta = bigintAt(values, index, id);
    const base = BigInt(previous?.[index] ?? 0);
    const value = base + delta;
    if (id === LocmafFieldId.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS) {
      next.push(toInt32(value, id));
    } else if (
      id === LocmafFieldId.SENC_SUBSAMPLE_COUNT ||
      id === LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA
    ) {
      next.push(toUint16(value, id));
    } else {
      next.push(toUint32(value, id));
    }
  }
  setStateList(state, id, next);
}

/**
 * 偶数 ID のスカラー差分を適用する
 */
function applyScalarDelta(state: StateFields, id: bigint, delta: bigint, step: number): number {
  switch (id) {
    case LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP: {
      const value = BigInt(step) + delta;
      return toInt32(value, id);
    }
    case LocmafFieldId.TFHD_SAMPLE_DESCRIPTION_INDEX:
      state.sampleDescriptionIndex = toUint32(
        BigInt(state.sampleDescriptionIndex ?? 0) + delta,
        id,
      );
      return step;
    case LocmafFieldId.TFHD_DEFAULT_SAMPLE_DURATION:
      state.defaultSampleDuration = toUint32(BigInt(state.defaultSampleDuration ?? 0) + delta, id);
      return step;
    case LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE:
      state.defaultSampleSize = toUint32(BigInt(state.defaultSampleSize ?? 0) + delta, id);
      return step;
    case LocmafFieldId.TFHD_DEFAULT_SAMPLE_FLAGS:
      state.defaultSampleFlags = toUint32(BigInt(state.defaultSampleFlags ?? 0) + delta, id);
      return step;
    case LocmafFieldId.TRUN_FIRST_SAMPLE_FLAGS:
      state.firstSampleFlags = toUint32(BigInt(state.firstSampleFlags ?? 0) + delta, id);
      return step;
    case LocmafFieldId.TRUN_SAMPLE_COUNT:
      state.sampleCount = toUint32(BigInt(state.sampleCount ?? 0) + delta, id);
      return step;
    case LocmafFieldId.SENC_PER_SAMPLE_IV_SIZE: {
      const value = BigInt(state.perSampleIvSize ?? 0) + delta;
      state.perSampleIvSize = toUint8(value, id);
      return step;
    }
    default:
      return step;
  }
}

/**
 * 参照状態の field を既定値へ戻す
 */
function clearStateField(state: StateFields, id: bigint): void {
  switch (id) {
    case LocmafFieldId.TRUN_SAMPLE_SIZES:
      state.sampleSizes = undefined;
      return;
    case LocmafFieldId.TFHD_SAMPLE_DESCRIPTION_INDEX:
      state.sampleDescriptionIndex = undefined;
      return;
    case LocmafFieldId.TRUN_SAMPLE_DURATIONS:
      state.sampleDurations = undefined;
      return;
    case LocmafFieldId.TFHD_DEFAULT_SAMPLE_DURATION:
      state.defaultSampleDuration = undefined;
      return;
    case LocmafFieldId.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS:
      state.compositionTimeOffsets = undefined;
      return;
    case LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE:
      state.defaultSampleSize = undefined;
      return;
    case LocmafFieldId.TRUN_SAMPLE_FLAGS:
      state.sampleFlags = undefined;
      return;
    case LocmafFieldId.TFHD_DEFAULT_SAMPLE_FLAGS:
      state.defaultSampleFlags = undefined;
      return;
    case LocmafFieldId.SENC_INITIALIZATION_VECTOR:
      state.initializationVectors = undefined;
      return;
    case LocmafFieldId.SENC_SUBSAMPLE_COUNT:
      state.subsampleCount = undefined;
      return;
    case LocmafFieldId.TRUN_FIRST_SAMPLE_FLAGS:
      state.firstSampleFlags = undefined;
      return;
    case LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA:
      state.bytesOfClearData = undefined;
      return;
    case LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA:
      state.bytesOfProtectedData = undefined;
      return;
    case LocmafFieldId.SENC_PER_SAMPLE_IV_SIZE:
      state.perSampleIvSize = undefined;
      break;
    default:
    // ID 14 は削除できない。ID 10 / 18 / 27 は delta の状態に存在しない。
  }
}

/**
 * delta header の削除と差分を参照状態に適用する
 *
 * draft-einarsson-moq-locmaf-02 §12.4: 削除を差分より先に適用する。リストの長さは
 * 新しい trunSampleCount から決まり、長くなった部分は絶対値、短くなった部分は
 * 切り捨てる (§12.1.1)。
 */
function applyDeltaFields(
  state: StateFields,
  fields: readonly LocmafHeaderField[],
  initialStep: number,
): number {
  const fieldMap = new Map<bigint, LocmafHeaderField>();
  for (const field of fields) {
    fieldMap.set(field.id, field);
  }
  let step = initialStep;

  // 1. 削除 marker を差分より先に適用する (§12.4)
  const deletedField = fieldMap.get(LocmafFieldId.DELTA_DELETED_LOCMAF_IDS);
  if (deletedField !== undefined) {
    const ids = expectUnsignedList(deletedField);
    for (const id of ids) {
      if (id === LocmafFieldId.TRUN_SAMPLE_COUNT) {
        throw new LocmafCodecError(
          `invalid LOCMAF field ID ${LocmafFieldId.TRUN_SAMPLE_COUNT}: trunSampleCount cannot be deleted`,
        );
      }
      if (id === LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP) {
        step = 0;
        continue;
      }
      if (
        id === LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME ||
        id === LocmafFieldId.MFHD_SEQUENCE_NUMBER ||
        id === LocmafFieldId.DELTA_DELETED_LOCMAF_IDS
      ) {
        continue;
      }
      clearStateField(state, id);
    }
  }

  // 2. スカラーの差分を適用する
  for (const field of fields) {
    if ((field.id & 1n) !== 0n) {
      continue;
    }
    const delta = expectSignedScalar(field);
    step = applyScalarDelta(state, field.id, delta, step);
  }

  const sampleCount = state.sampleCount;
  if (sampleCount === undefined) {
    throw new LocmafCodecError(
      `missing required LOCMAF field ID ${LocmafFieldId.TRUN_SAMPLE_COUNT}: trunSampleCount`,
    );
  }
  if (sampleCount > MAX_SAMPLES_PER_CHUNK) {
    throw new LocmafCodecError(
      `invalid LOCMAF field ID ${LocmafFieldId.TRUN_SAMPLE_COUNT}: trunSampleCount ${sampleCount} exceeds ${MAX_SAMPLES_PER_CHUNK}`,
    );
  }

  // 3. per-sample リストを依存順に適用する。ID 11 が ID 13 / 15 の長さを決める。
  const sampleSizesField = fieldMap.get(LocmafFieldId.TRUN_SAMPLE_SIZES);
  if (sampleCount === 0) {
    if (sampleSizesField !== undefined) {
      throw new LocmafCodecError(
        `invalid LOCMAF field ID ${LocmafFieldId.TRUN_SAMPLE_SIZES}: trunSampleSizes must not be present when trunSampleCount is 0`,
      );
    }
    truncateStateList(state, LocmafFieldId.TRUN_SAMPLE_SIZES, 0);
  } else {
    applyListDelta(state, sampleSizesField, LocmafFieldId.TRUN_SAMPLE_SIZES, sampleCount - 1);
  }
  applyListDelta(
    state,
    fieldMap.get(LocmafFieldId.TRUN_SAMPLE_DURATIONS),
    LocmafFieldId.TRUN_SAMPLE_DURATIONS,
    sampleCount,
  );
  applyListDelta(
    state,
    fieldMap.get(LocmafFieldId.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS),
    LocmafFieldId.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS,
    sampleCount,
  );
  applyListDelta(
    state,
    fieldMap.get(LocmafFieldId.TRUN_SAMPLE_FLAGS),
    LocmafFieldId.TRUN_SAMPLE_FLAGS,
    sampleCount,
  );
  applyListDelta(
    state,
    fieldMap.get(LocmafFieldId.SENC_SUBSAMPLE_COUNT),
    LocmafFieldId.SENC_SUBSAMPLE_COUNT,
    sampleCount,
  );
  const totalSubsamples = subsampleTotal(state);
  applyListDelta(
    state,
    fieldMap.get(LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA),
    LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA,
    totalSubsamples,
  );
  applyListDelta(
    state,
    fieldMap.get(LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA),
    LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA,
    totalSubsamples,
  );

  // 4. 生バイト列は上書きする (§12.1)
  const ivField = fieldMap.get(LocmafFieldId.SENC_INITIALIZATION_VECTOR);
  if (ivField !== undefined) {
    state.initializationVectors = expectBytes(ivField).slice();
  }

  // 5. 適用後のリスト長を検証する
  validateListLengths(state, sampleCount);
  return step;
}

/**
 * effective な sample duration 列を返す
 *
 * draft-einarsson-moq-locmaf-02 §15.1: field 3、field 4、trex の順にフォールバックする。
 */
function effectiveDurations(
  fields: StateFields,
  sampleCount: number,
  trex: CmafTrackInfo["trex"],
): number[] {
  if (fields.sampleDurations !== undefined) {
    if (fields.sampleDurations.length !== sampleCount) {
      throw new LocmafCodecError(
        `invalid LOCMAF field ID ${LocmafFieldId.TRUN_SAMPLE_DURATIONS}: length ${fields.sampleDurations.length} does not match trunSampleCount ${sampleCount}`,
      );
    }
    return fields.sampleDurations.slice();
  }
  const duration = fields.defaultSampleDuration ?? trex.defaultSampleDuration;
  return Array.from({ length: sampleCount }, () => duration);
}

/**
 * effective な sample flags 列を返す
 *
 * draft-einarsson-moq-locmaf-02 §15.1: field 7、field 12 (i == 0)、field 8、trex の
 * 順にフォールバックする。
 */
function effectiveFlags(
  fields: StateFields,
  sampleCount: number,
  trex: CmafTrackInfo["trex"],
): number[] {
  if (fields.sampleFlags !== undefined) {
    if (fields.sampleFlags.length !== sampleCount) {
      throw new LocmafCodecError(
        `invalid LOCMAF field ID ${LocmafFieldId.TRUN_SAMPLE_FLAGS}: length ${fields.sampleFlags.length} does not match trunSampleCount ${sampleCount}`,
      );
    }
    return fields.sampleFlags.slice();
  }
  const defaultFlags = fields.defaultSampleFlags ?? trex.defaultSampleFlags;
  const flags = Array.from({ length: sampleCount }, () => defaultFlags);
  if (fields.firstSampleFlags !== undefined && sampleCount > 0) {
    flags[0] = fields.firstSampleFlags;
  }
  return flags;
}

/**
 * effective な composition time offset 列を返す
 */
function effectiveCompositionTimeOffsets(fields: StateFields, sampleCount: number): number[] {
  if (fields.compositionTimeOffsets !== undefined) {
    if (fields.compositionTimeOffsets.length !== sampleCount) {
      throw new LocmafCodecError(
        `invalid LOCMAF field ID ${LocmafFieldId.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS}: length ${fields.compositionTimeOffsets.length} does not match trunSampleCount ${sampleCount}`,
      );
    }
    return fields.compositionTimeOffsets.slice();
  }
  return Array.from({ length: sampleCount }, () => 0);
}

/**
 * sample size を mdat payload の長さから導出する
 *
 * draft-einarsson-moq-locmaf-02 §11.2 の分岐をそのまま実装する。ID 1 が無い場合の
 * 最終 sample size は mdat payload の長さから決まり、n == 1 では trex の既定値を
 * 参照しない。
 */
function deriveSampleSizes(
  fields: StateFields,
  sampleCount: number,
  mdatPayloadLength: number,
  trex: CmafTrackInfo["trex"],
): number[] {
  const n = sampleCount;
  const payloadLength = BigInt(mdatPayloadLength);
  if (payloadLength > BigInt(MAX_MDAT_PAYLOAD)) {
    throw new LocmafCodecError(
      `invalid LOCMAF chunk: mdat payload length ${mdatPayloadLength} exceeds ${MAX_MDAT_PAYLOAD}`,
    );
  }
  if (n === 0) {
    if (fields.sampleSizes !== undefined) {
      throw new LocmafCodecError(
        `invalid LOCMAF field ID ${LocmafFieldId.TRUN_SAMPLE_SIZES}: trunSampleSizes must not be present when trunSampleCount is 0`,
      );
    }
    if (payloadLength !== 0n) {
      throw new LocmafCodecError(
        "invalid LOCMAF chunk: mdat payload must be empty when trunSampleCount is 0",
      );
    }
    return [];
  }
  if (n === 1) {
    if (fields.sampleSizes !== undefined) {
      if (fields.sampleSizes.length > 0) {
        throw new LocmafCodecError(
          `invalid LOCMAF field ID ${LocmafFieldId.TRUN_SAMPLE_SIZES}: list length ${fields.sampleSizes.length} must be 0 when trunSampleCount is 1`,
        );
      }
      // §11.2: ID 1 が present なら、その chunk では ID 6 などの他の size 源を
      // 参照してはならない (MUST NOT)。n == 1 の ID 1 は空リストなので size は P。
    } else if (
      fields.defaultSampleSize !== undefined &&
      BigInt(fields.defaultSampleSize) !== payloadLength
    ) {
      throw new LocmafCodecError(
        `invalid LOCMAF field ID ${LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE}: default_sample_size ${fields.defaultSampleSize} does not match mdat payload length ${payloadLength}`,
      );
    }
    return [toUint32(payloadLength, LocmafFieldId.TRUN_SAMPLE_SIZES)];
  }
  if (fields.sampleSizes !== undefined) {
    if (fields.sampleSizes.length !== n - 1) {
      throw new LocmafCodecError(
        `invalid LOCMAF field ID ${LocmafFieldId.TRUN_SAMPLE_SIZES}: list length ${fields.sampleSizes.length} does not match trunSampleCount ${n} minus 1`,
      );
    }
    let sum = 0n;
    for (const size of fields.sampleSizes) {
      sum += BigInt(size);
    }
    if (sum > payloadLength) {
      throw new LocmafCodecError(
        `invalid LOCMAF field ID ${LocmafFieldId.TRUN_SAMPLE_SIZES}: sample size sum ${sum} exceeds mdat payload length ${payloadLength}`,
      );
    }
    const last = toUint32(payloadLength - sum, LocmafFieldId.TRUN_SAMPLE_SIZES);
    return [...fields.sampleSizes, last];
  }
  if (fields.defaultSampleSize !== undefined) {
    const expected = BigInt(n) * BigInt(fields.defaultSampleSize);
    if (expected !== payloadLength) {
      throw new LocmafCodecError(
        `invalid LOCMAF field ID ${LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE}: default_sample_size ${fields.defaultSampleSize} yields ${expected} bytes for ${n} samples, expected ${payloadLength}`,
      );
    }
    return Array.from({ length: n }, () => fields.defaultSampleSize ?? 0);
  }
  if (trex.defaultSampleSize !== 0) {
    const expected = BigInt(n) * BigInt(trex.defaultSampleSize);
    if (expected !== payloadLength) {
      throw new LocmafCodecError(
        `invalid CmafTrackInfo: trex.defaultSampleSize ${trex.defaultSampleSize} yields ${expected} bytes for ${n} samples, expected ${payloadLength}`,
      );
    }
    return Array.from({ length: n }, () => trex.defaultSampleSize);
  }
  if (payloadLength === 0n) {
    // 0 サイズの sample を n 個運ぶ event track など (§11.2)
    return Array.from({ length: n }, () => 0);
  }
  throw new LocmafCodecError(
    `invalid LOCMAF object: sample sizes for ${n} samples cannot be derived from mdat payload length ${payloadLength} without field ID 1 or 6 or a non-zero trex.defaultSampleSize`,
  );
}

/**
 * 参照状態から effective な CENC 情報を解決する
 *
 * draft-einarsson-moq-locmaf-02 §15.8: per-sample IV サイズは ID 16、無ければ tenc の
 * 既定値を使う。保護されていない track に CENC の field が現れた場合は拒否する (§10.4)。
 * n == 0 の chunk は per-sample の補助情報を持たない。
 */
function resolveCenc(
  fields: StateFields,
  sampleCount: number,
  trackInfo: CmafTrackInfo,
): LocmafCenc | undefined {
  const protectedTrack = isProtectedTrack(trackInfo);
  const tenc = trackInfo.tenc;
  if (!hasCencFields(fields)) {
    // CENC field を持たない chunk は、保護されていない track と、per-sample IV を
    // 必要としない protected track (cbcs の constant IV) では正当である。
    if (protectedTrack && sampleCount > 0 && (tenc?.defaultPerSampleIvSize ?? 0) > 0) {
      throw new LocmafCodecError(
        `invalid LOCMAF chunk: protected track requires CENC fields when defaultPerSampleIvSize is ${tenc?.defaultPerSampleIvSize ?? 0}`,
      );
    }
    return undefined;
  }
  if (!protectedTrack || tenc === undefined) {
    throw new LocmafCodecError(
      "invalid LOCMAF fields 9, 11, 13, 15, and 16: CENC fields are not allowed on an unprotected track",
    );
  }
  const perSampleIvSize = fields.perSampleIvSize ?? tenc.defaultPerSampleIvSize;
  const initializationVectors =
    fields.initializationVectors === undefined
      ? new Uint8Array(0)
      : fields.initializationVectors.slice();
  const expectedIvLength = sampleCount * perSampleIvSize;
  if (initializationVectors.length !== expectedIvLength) {
    throw new LocmafCodecError(
      `invalid LOCMAF field ID ${LocmafFieldId.SENC_INITIALIZATION_VECTOR}: length ${initializationVectors.length} does not match sampleCount ${sampleCount} * perSampleIvSize ${perSampleIvSize}`,
    );
  }
  // sampleCount が 0 の chunk は per-sample の補助情報を持たない。CENC field が
  // あっても cenc を返さない (§14 / §15.8)。受信側はここで正規化し、手組みの
  // chunk に対する validateChunk は sampleCount 0 の cenc を拒否する。
  if (sampleCount === 0) {
    return undefined;
  }
  const mapPresent =
    fields.subsampleCount !== undefined ||
    fields.bytesOfClearData !== undefined ||
    fields.bytesOfProtectedData !== undefined;
  let subsampleMap: LocmafSubsampleMap | undefined;
  if (mapPresent) {
    const counts = fields.subsampleCount?.slice() ?? [];
    if (counts.length !== sampleCount) {
      throw new LocmafCodecError(
        `invalid LOCMAF field ID ${LocmafFieldId.SENC_SUBSAMPLE_COUNT}: length ${counts.length} does not match trunSampleCount ${sampleCount}`,
      );
    }
    const total = subsampleTotal(fields);
    const bytesOfClearData = fields.bytesOfClearData?.slice() ?? [];
    const bytesOfProtectedData = fields.bytesOfProtectedData?.slice() ?? [];
    if (bytesOfClearData.length !== total || bytesOfProtectedData.length !== total) {
      throw new LocmafCodecError(
        `invalid LOCMAF fields 13 and 15: subsample byte arrays have lengths ${bytesOfClearData.length} and ${bytesOfProtectedData.length}, expected ${total}`,
      );
    }
    subsampleMap = { counts, bytesOfClearData, bytesOfProtectedData };
  }
  // tenc の既定値と同じ 0 で subsample map も無い場合は、CENC field だけが
  // 並んでいて補助情報を持たない。一方、既定 IV サイズが 0 より大きい track で
  // ID 16 に 0 を明示した場合は「per-sample 補助情報なし」を表すため cenc として
  // 保持し、再構成では CENC box を出力しない (§13.1 / §15.8)。
  if (perSampleIvSize === 0 && subsampleMap === undefined && tenc.defaultPerSampleIvSize === 0) {
    return undefined;
  }
  return {
    perSampleIvSize,
    initializationVectors,
    ...(subsampleMap === undefined ? {} : { subsampleMap }),
  };
}

/**
 * effective 値から LocmafChunk を組み立てる
 *
 * draft-einarsson-moq-locmaf-02 §11.2 / §12.2 / §12.3 / §15.1 の派生をまとめて行い、
 * 最後に LocmafChunk の相互整合を検証する。
 */
function buildChunk(
  fields: StateFields,
  sampleCount: number,
  baseMediaDecodeTime: bigint,
  sequenceNumber: number,
  genBoxes: LocmafGenBox[],
  mdatPayload: Uint8Array,
  trackInfo: CmafTrackInfo,
): LocmafChunk {
  const sampleDurations = effectiveDurations(fields, sampleCount, trackInfo.trex);
  const sampleFlags = effectiveFlags(fields, sampleCount, trackInfo.trex);
  const compositionTimeOffsets = effectiveCompositionTimeOffsets(fields, sampleCount);
  const sampleSizes = deriveSampleSizes(fields, sampleCount, mdatPayload.length, trackInfo.trex);
  const sampleDescriptionIndex =
    fields.sampleDescriptionIndex ?? trackInfo.trex.defaultSampleDescriptionIndex;
  const cenc = resolveCenc(fields, sampleCount, trackInfo);
  const chunk: LocmafChunk = {
    sampleCount,
    baseMediaDecodeTime,
    sequenceNumber,
    sampleDescriptionIndex,
    sampleDurations,
    sampleSizes,
    sampleFlags,
    compositionTimeOffsets,
    ...(cenc === undefined ? {} : { cenc }),
    genBoxes,
    mdatPayload,
  };
  validateChunk(chunk, trackInfo);
  return chunk;
}

/**
 * GroupState のデコード結果
 */
export interface DecodeObjectResult {
  /** 解析した LOCMAF Object */
  object: LocmafObject;
  /** effective 値。rawBoxes Object のときは null */
  chunk: LocmafChunk | null;
  /** 次の Object へ渡す GroupState */
  nextState: GroupState;
}

/**
 * LOCMAF Object payload を解析し、in-group 状態から effective 値を導出する
 *
 * draft-einarsson-moq-locmaf-02 §7〜§15: rawBoxes Object は in-group の参照状態を
 * reset し、chunk を返さない。full header は参照を置き換え、delta header は参照との
 * 差分を適用する。この関数は state を変更せず、成功時の次の状態を nextState で返す。
 *
 * 受信した payload と状態の不正は ProtocolViolationError
 * (`SessionErrorCode.MALFORMED_OBJECT`) を投げる。解析に失敗した場合、呼び出し側は
 * その GroupState を破棄し、次の full header または rawBoxes まで delta header を
 * 拒否する必要がある。
 *
 * @throws ProtocolViolationError 受信した LOCMAF Object payload または状態の適用結果が違反している場合
 * @throws LocmafError CmafTrackInfo または GroupState がローカルな誤用の場合
 */
export function decodeObject(
  payload: Uint8Array,
  state: GroupState,
  trackInfo: CmafTrackInfo,
): DecodeObjectResult {
  validateCmafTrackInfo(trackInfo);
  if (!(state instanceof GroupState)) {
    throw new LocmafError("invalid GroupState: expected a GroupState instance");
  }
  const current = getGroupStateData(state);
  try {
    const object = parseLocmafObject(payload);
    if (object.kind === "rawBoxes") {
      // rawBoxes Object は in-group の delta state を reset する (§9.3)
      return { object, chunk: null, nextState: new GroupState() };
    }
    const header = object.header;
    if (header.kind === "full") {
      const full = fullStateFromFields(header.fields);
      const sampleCount = full.fields.sampleCount;
      if (sampleCount === undefined) {
        throw new LocmafCodecError(
          `missing required LOCMAF field ID ${LocmafFieldId.TRUN_SAMPLE_COUNT}: trunSampleCount`,
        );
      }
      const chunk = buildChunk(
        full.fields,
        sampleCount,
        full.baseMediaDecodeTime,
        full.sequenceNumber,
        object.genBoxes,
        object.mdatPayload,
        trackInfo,
      );
      const nextState = createGroupState({
        reference: full.fields,
        sequenceNumber: full.sequenceNumber,
        step: 0,
        baseMediaDecodeTime: full.baseMediaDecodeTime,
        previousDurations: chunk.sampleDurations.slice(),
      });
      return { object, chunk, nextState };
    }

    if (current.reference === null) {
      throw new LocmafMissingReferenceError(
        "invalid LOCMAF element type 3 (locmafDeltaHeader): delta header has no in-group reference",
      );
    }
    const fields = cloneStateFields(current.reference);
    const step = applyDeltaFields(fields, header.fields, current.step);
    const sampleCount = fields.sampleCount;
    if (sampleCount === undefined) {
      throw new LocmafCodecError(
        `missing required LOCMAF field ID ${LocmafFieldId.TRUN_SAMPLE_COUNT}: trunSampleCount`,
      );
    }
    let durationSum = 0n;
    for (const duration of current.previousDurations) {
      durationSum += BigInt(duration);
    }
    const baseMediaDecodeTime = current.baseMediaDecodeTime + durationSum;
    if (baseMediaDecodeTime > 0xffff_ffff_ffff_ffffn) {
      throw new LocmafCodecError(
        "invalid LOCMAF chunk: derived baseMediaDecodeTime exceeds uint64",
      );
    }
    const sequenceNumber = Number(
      BigInt.asUintN(32, BigInt(current.sequenceNumber) + BigInt(step)),
    );
    const chunk = buildChunk(
      fields,
      sampleCount,
      baseMediaDecodeTime,
      sequenceNumber,
      object.genBoxes,
      object.mdatPayload,
      trackInfo,
    );
    const nextState = createGroupState({
      reference: fields,
      sequenceNumber,
      step,
      baseMediaDecodeTime,
      previousDurations: chunk.sampleDurations.slice(),
    });
    return { object, chunk, nextState };
  } catch (error) {
    if (error instanceof IncompleteDataError) {
      throw new ProtocolViolationError(
        `incomplete LOCMAF object: ${error.message}`,
        SessionErrorCode.MALFORMED_OBJECT,
      );
    }
    if (error instanceof LocmafCodecError) {
      throw new ProtocolViolationError(error.message, SessionErrorCode.MALFORMED_OBJECT);
    }
    throw error;
  }
}

/**
 * encoder の 1 回の適用結果
 */
export interface EncodeObjectResult {
  /** 生成した full / delta header の LOCMAF Object */
  object: LocmafObject;
  /** 次の chunk を delta として符号化するための GroupState */
  nextState: GroupState;
}

/**
 * 配列の index 番目の数を取り出す
 */
function requiredNumberAt(values: readonly number[], index: number, context: string): number {
  const value = values[index];
  if (value === undefined) {
    throw new LocmafCodecError(
      `invalid LOCMAF chunk: ${context}[${index}] is missing for ${values.length} entries`,
    );
  }
  return value;
}

/**
 * 数の配列の全要素が同じ値かを返す
 */
function isUniformNumbers(values: readonly number[]): boolean {
  if (values.length <= 1) {
    return true;
  }
  const first = values[0];
  if (first === undefined) {
    return true;
  }
  for (let index = 1; index < values.length; index++) {
    if (values[index] !== first) {
      return false;
    }
  }
  return true;
}

/**
 * 数の配列の start 番目以降の全要素が同じ値かを返す
 */
function allEqualNumbersFrom(values: readonly number[], start: number): boolean {
  const first = values[start];
  if (first === undefined) {
    return true;
  }
  for (let index = start + 1; index < values.length; index++) {
    if (values[index] !== first) {
      return false;
    }
  }
  return true;
}

/**
 * 2 つの数値リストが同じ内容かを返す
 */
function sameNumberList(
  left: readonly number[] | undefined,
  right: readonly number[] | undefined,
): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

/**
 * 2 つのバイト列が同じ内容かを返す
 */
function sameBytes(left: Uint8Array | undefined, right: Uint8Array | undefined): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

/**
 * full header の scalar field を作る
 */
function scalarField(id: bigint, value: bigint): LocmafHeaderField {
  return { id, value: { kind: "scalar", value } };
}

/**
 * full header の符号なしリスト field を作る
 */
function unsignedListField(id: bigint, values: bigint[]): LocmafHeaderField {
  return { id, value: { kind: "unsignedList", values } };
}

/**
 * 符号付きリスト field を作る
 */
function signedListField(id: bigint, values: bigint[]): LocmafHeaderField {
  return { id, value: { kind: "signedList", values } };
}

/**
 * header field を ID 昇順に並べる (§15.9)
 */
function sortHeaderFields(fields: LocmafHeaderField[]): void {
  fields.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

/**
 * effective 値から full header の field 列を組み立てる
 *
 * draft-einarsson-moq-locmaf-02 §11.1 / §15.9: trex の既定値と同じ値は省略し、
 * duration と sample flags は uniform / first-different の形に集約する。
 * 呼び出し側は validateChunk を通した chunk を渡す前提である。
 */
function canonicalFullFields(chunk: LocmafChunk, trackInfo: CmafTrackInfo): LocmafHeaderField[] {
  const fields: LocmafHeaderField[] = [];
  const n = chunk.sampleCount;
  const trex = trackInfo.trex;

  // §11.1: trunSampleCount と tfdtBaseMediaDecodeTime は必ず出す
  fields.push(scalarField(LocmafFieldId.TRUN_SAMPLE_COUNT, BigInt(n)));
  fields.push(scalarField(LocmafFieldId.TFDT_BASE_MEDIA_DECODE_TIME, chunk.baseMediaDecodeTime));
  // §11.1: sequence number は 0 でなければ出す
  if (chunk.sequenceNumber !== 0) {
    fields.push(scalarField(LocmafFieldId.MFHD_SEQUENCE_NUMBER, BigInt(chunk.sequenceNumber)));
  }
  // §11.1: sample description index は trex の既定値と異なるときだけ出す
  if (chunk.sampleDescriptionIndex !== trex.defaultSampleDescriptionIndex) {
    fields.push(
      scalarField(
        LocmafFieldId.TFHD_SAMPLE_DESCRIPTION_INDEX,
        BigInt(chunk.sampleDescriptionIndex),
      ),
    );
  }

  if (n > 0) {
    // §11.1: duration は全て同じなら tfhd の既定値、違えば per-sample リスト
    if (isUniformNumbers(chunk.sampleDurations)) {
      const duration = requiredNumberAt(chunk.sampleDurations, 0, "sampleDurations");
      if (duration !== trex.defaultSampleDuration) {
        fields.push(scalarField(LocmafFieldId.TFHD_DEFAULT_SAMPLE_DURATION, BigInt(duration)));
      }
    } else {
      fields.push(
        unsignedListField(LocmafFieldId.TRUN_SAMPLE_DURATIONS, chunk.sampleDurations.map(BigInt)),
      );
    }

    // §11.1 / §11.2: size は n > 1 のときだけ field を持つ
    if (n > 1) {
      if (isUniformNumbers(chunk.sampleSizes)) {
        const size = requiredNumberAt(chunk.sampleSizes, 0, "sampleSizes");
        if (size !== trex.defaultSampleSize) {
          fields.push(scalarField(LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE, BigInt(size)));
        }
      } else {
        // 最後の sample size は mdat payload 長から導出するため n-1 個を運ぶ
        fields.push(
          unsignedListField(
            LocmafFieldId.TRUN_SAMPLE_SIZES,
            chunk.sampleSizes.slice(0, n - 1).map(BigInt),
          ),
        );
      }
    }

    // §11.1: flags は全 sample 同一、または先頭だけ異なる形に集約する
    if (isUniformNumbers(chunk.sampleFlags)) {
      const flags = requiredNumberAt(chunk.sampleFlags, 0, "sampleFlags");
      if (flags !== trex.defaultSampleFlags) {
        fields.push(scalarField(LocmafFieldId.TFHD_DEFAULT_SAMPLE_FLAGS, BigInt(flags)));
      }
    } else if (
      n > 1 &&
      requiredNumberAt(chunk.sampleFlags, 0, "sampleFlags") !==
        requiredNumberAt(chunk.sampleFlags, 1, "sampleFlags") &&
      allEqualNumbersFrom(chunk.sampleFlags, 1)
    ) {
      fields.push(
        scalarField(
          LocmafFieldId.TRUN_FIRST_SAMPLE_FLAGS,
          BigInt(requiredNumberAt(chunk.sampleFlags, 0, "sampleFlags")),
        ),
      );
      const rest = requiredNumberAt(chunk.sampleFlags, 1, "sampleFlags");
      if (rest !== trex.defaultSampleFlags) {
        fields.push(scalarField(LocmafFieldId.TFHD_DEFAULT_SAMPLE_FLAGS, BigInt(rest)));
      }
    } else {
      fields.push(
        unsignedListField(LocmafFieldId.TRUN_SAMPLE_FLAGS, chunk.sampleFlags.map(BigInt)),
      );
    }

    // §11.1: composition time offset は 0 でないものがあるときだけ出す
    if (chunk.compositionTimeOffsets.some((offset) => offset !== 0)) {
      fields.push(
        signedListField(
          LocmafFieldId.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS,
          chunk.compositionTimeOffsets.map(BigInt),
        ),
      );
    }

    // §11.1: CENC は senc が存在するときだけ field を出す
    const cenc = chunk.cenc;
    if (cenc !== undefined) {
      const tenc = trackInfo.tenc;
      if (!isProtectedTrack(trackInfo) || tenc === undefined) {
        throw new LocmafCodecError(
          "invalid LOCMAF chunk: CENC metadata is not allowed on an unprotected track",
        );
      }
      if (cenc.perSampleIvSize !== tenc.defaultPerSampleIvSize) {
        fields.push(
          scalarField(LocmafFieldId.SENC_PER_SAMPLE_IV_SIZE, BigInt(cenc.perSampleIvSize)),
        );
      }
      if (cenc.perSampleIvSize > 0) {
        fields.push({
          id: LocmafFieldId.SENC_INITIALIZATION_VECTOR,
          value: { kind: "bytes", value: cenc.initializationVectors.slice() },
        });
      }
      if (cenc.subsampleMap !== undefined) {
        fields.push(
          unsignedListField(
            LocmafFieldId.SENC_SUBSAMPLE_COUNT,
            cenc.subsampleMap.counts.map(BigInt),
          ),
        );
        fields.push(
          unsignedListField(
            LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA,
            cenc.subsampleMap.bytesOfClearData.map(BigInt),
          ),
        );
        fields.push(
          unsignedListField(
            LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA,
            cenc.subsampleMap.bytesOfProtectedData.map(BigInt),
          ),
        );
      }
    }
  }

  sortHeaderFields(fields);
  return fields;
}

/**
 * 参照状態から変化した field だけを delta header 用に組み立てる
 *
 * draft-einarsson-moq-locmaf-02 §12 / §15.9: 消えた field は ID 27 に集約し、
 * sequence number の step は ID 20 の符号付き差分だけで変える。
 */
function deltaFieldsFromStates(
  oldFields: StateFields,
  newFields: StateFields,
  newStep: number,
  oldStep: number,
): LocmafHeaderField[] {
  const fields: LocmafHeaderField[] = [];
  const deleted: bigint[] = [];

  const pushScalarDelta = (
    id: bigint,
    newValue: number | undefined,
    oldValue: number | undefined,
  ): void => {
    if (newValue === undefined) {
      if (oldValue !== undefined) {
        deleted.push(id);
      }
      return;
    }
    if (oldValue === newValue) {
      return;
    }
    fields.push({
      id,
      value: {
        kind: "signedScalar",
        value: BigInt(newValue) - BigInt(oldValue ?? 0),
      },
    });
  };

  const pushNumberListDelta = (
    id: bigint,
    newValues: number[] | undefined,
    oldValues: number[] | undefined,
  ): void => {
    if (newValues === undefined) {
      if (oldValues !== undefined) {
        deleted.push(id);
      }
      return;
    }
    if (sameNumberList(newValues, oldValues)) {
      return;
    }
    fields.push({
      id,
      value: {
        kind: "signedList",
        values: newValues.map((value, index) => BigInt(value) - BigInt(oldValues?.[index] ?? 0)),
      },
    });
  };

  const pushBytesDelta = (
    id: bigint,
    newValues: Uint8Array | undefined,
    oldValues: Uint8Array | undefined,
  ): void => {
    if (newValues === undefined) {
      if (oldValues !== undefined) {
        deleted.push(id);
      }
      return;
    }
    if (sameBytes(newValues, oldValues)) {
      return;
    }
    fields.push({ id, value: { kind: "bytes", value: newValues.slice() } });
  };

  pushScalarDelta(
    LocmafFieldId.TFHD_SAMPLE_DESCRIPTION_INDEX,
    newFields.sampleDescriptionIndex,
    oldFields.sampleDescriptionIndex,
  );
  pushScalarDelta(
    LocmafFieldId.TFHD_DEFAULT_SAMPLE_DURATION,
    newFields.defaultSampleDuration,
    oldFields.defaultSampleDuration,
  );
  pushScalarDelta(
    LocmafFieldId.TFHD_DEFAULT_SAMPLE_SIZE,
    newFields.defaultSampleSize,
    oldFields.defaultSampleSize,
  );
  pushScalarDelta(
    LocmafFieldId.TFHD_DEFAULT_SAMPLE_FLAGS,
    newFields.defaultSampleFlags,
    oldFields.defaultSampleFlags,
  );
  pushScalarDelta(
    LocmafFieldId.TRUN_FIRST_SAMPLE_FLAGS,
    newFields.firstSampleFlags,
    oldFields.firstSampleFlags,
  );
  pushScalarDelta(LocmafFieldId.TRUN_SAMPLE_COUNT, newFields.sampleCount, oldFields.sampleCount);
  pushScalarDelta(
    LocmafFieldId.SENC_PER_SAMPLE_IV_SIZE,
    newFields.perSampleIvSize,
    oldFields.perSampleIvSize,
  );
  pushNumberListDelta(
    LocmafFieldId.TRUN_SAMPLE_SIZES,
    newFields.sampleSizes,
    oldFields.sampleSizes,
  );
  pushNumberListDelta(
    LocmafFieldId.TRUN_SAMPLE_DURATIONS,
    newFields.sampleDurations,
    oldFields.sampleDurations,
  );
  pushNumberListDelta(
    LocmafFieldId.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS,
    newFields.compositionTimeOffsets,
    oldFields.compositionTimeOffsets,
  );
  pushNumberListDelta(
    LocmafFieldId.TRUN_SAMPLE_FLAGS,
    newFields.sampleFlags,
    oldFields.sampleFlags,
  );
  pushBytesDelta(
    LocmafFieldId.SENC_INITIALIZATION_VECTOR,
    newFields.initializationVectors,
    oldFields.initializationVectors,
  );
  pushNumberListDelta(
    LocmafFieldId.SENC_SUBSAMPLE_COUNT,
    newFields.subsampleCount,
    oldFields.subsampleCount,
  );
  pushNumberListDelta(
    LocmafFieldId.SENC_BYTES_OF_CLEAR_DATA,
    newFields.bytesOfClearData,
    oldFields.bytesOfClearData,
  );
  pushNumberListDelta(
    LocmafFieldId.SENC_BYTES_OF_PROTECTED_DATA,
    newFields.bytesOfProtectedData,
    oldFields.bytesOfProtectedData,
  );

  if (newStep !== oldStep) {
    fields.push({
      id: LocmafFieldId.MFHD_SEQUENCE_NUMBER_STEP,
      value: { kind: "signedScalar", value: BigInt(newStep) - BigInt(oldStep) },
    });
  }
  if (deleted.length > 0) {
    deleted.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    fields.push(unsignedListField(LocmafFieldId.DELTA_DELETED_LOCMAF_IDS, deleted));
  }
  sortHeaderFields(fields);
  return fields;
}

/**
 * effective 値から full header の Object を組み立てる
 *
 * draft-einarsson-moq-locmaf-02 §11.1: group の先頭、rawBoxes の直後、
 * timeline の不連続で full header を出し、in-group の参照状態をこの chunk で置き換える。
 * この関数は state を変更せず、成功時の次の状態を nextState で返す。
 *
 * @throws LocmafError chunk または CmafTrackInfo が不正な場合
 */
export function encodeFullObject(
  chunk: LocmafChunk,
  state: GroupState,
  trackInfo: CmafTrackInfo,
): EncodeObjectResult {
  validateCmafTrackInfo(trackInfo);
  if (!(state instanceof GroupState)) {
    throw new LocmafError("invalid GroupState: expected a GroupState instance");
  }
  getGroupStateData(state);
  try {
    validateChunk(chunk, trackInfo);
    const fields = canonicalFullFields(chunk, trackInfo);
    const full = fullStateFromFields(fields);
    const header: LocmafHeader = { kind: "full", fields };
    const object: LocmafObject = {
      kind: "chunk",
      genBoxes: chunk.genBoxes,
      header,
      mdatPayload: chunk.mdatPayload,
    };
    const nextState = createGroupState({
      reference: full.fields,
      sequenceNumber: chunk.sequenceNumber,
      step: 0,
      baseMediaDecodeTime: chunk.baseMediaDecodeTime,
      previousDurations: chunk.sampleDurations.slice(),
    });
    return { object, nextState };
  } catch (error) {
    if (error instanceof LocmafCodecError) {
      throw new LocmafError(error.message);
    }
    throw error;
  }
}

/**
 * effective 値から delta header の Object を組み立てる
 *
 * draft-einarsson-moq-locmaf-02 §12 / §15.9: 参照状態から変化した field だけを出し、
 * 消えた field は deltaDeletedLocmafIDs で削除する。BMDT は前の chunk の effective な
 * duration の合計から導出した値と一致しなければならない。この関数は state を変更せず、
 * 成功時の次の状態を nextState で返す。
 *
 * @throws LocmafError 参照状態が無い、chunk が不正、または BMDT が導出値と一致しない場合
 */
export function encodeDeltaObject(
  chunk: LocmafChunk,
  state: GroupState,
  trackInfo: CmafTrackInfo,
): EncodeObjectResult {
  validateCmafTrackInfo(trackInfo);
  if (!(state instanceof GroupState)) {
    throw new LocmafError("invalid GroupState: expected a GroupState instance");
  }
  const current = getGroupStateData(state);
  try {
    validateChunk(chunk, trackInfo);
    if (current.reference === null) {
      throw new LocmafError(
        "invalid LOCMAF encoder state: a delta header requires a preceding full header",
      );
    }
    const fields = canonicalFullFields(chunk, trackInfo);
    const full = fullStateFromFields(fields);
    let durationSum = 0n;
    for (const duration of current.previousDurations) {
      durationSum += BigInt(duration);
    }
    const derivedBaseMediaDecodeTime = current.baseMediaDecodeTime + durationSum;
    if (derivedBaseMediaDecodeTime > 0xffff_ffff_ffff_ffffn) {
      throw new LocmafCodecError(
        "invalid LOCMAF chunk: derived baseMediaDecodeTime exceeds uint64",
      );
    }
    if (derivedBaseMediaDecodeTime !== chunk.baseMediaDecodeTime) {
      throw new LocmafCodecError(
        `invalid LOCMAF chunk: baseMediaDecodeTime ${chunk.baseMediaDecodeTime} does not match ${derivedBaseMediaDecodeTime} derived from the previous chunk; emit a full header at this discontinuity`,
      );
    }
    // §12.3: step は直前の sequence number との差分を符号付き 32 bit で表す。
    const step = Number(
      BigInt.asIntN(32, BigInt(chunk.sequenceNumber) - BigInt(current.sequenceNumber)),
    );
    const deltaFields = deltaFieldsFromStates(current.reference, full.fields, step, current.step);
    const header: LocmafHeader = { kind: "delta", fields: deltaFields };
    const object: LocmafObject = {
      kind: "chunk",
      genBoxes: chunk.genBoxes,
      header,
      mdatPayload: chunk.mdatPayload,
    };
    const nextState = createGroupState({
      reference: full.fields,
      sequenceNumber: chunk.sequenceNumber,
      step,
      baseMediaDecodeTime: chunk.baseMediaDecodeTime,
      previousDurations: chunk.sampleDurations.slice(),
    });
    return { object, nextState };
  } catch (error) {
    if (error instanceof LocmafCodecError) {
      throw new LocmafError(error.message);
    }
    throw error;
  }
}
