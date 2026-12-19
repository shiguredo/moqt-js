/**
 * LOCMAF (Low Overhead CMAF for Media over QUIC)
 *
 * draft-einarsson-moq-locmaf-02 (LOCMAF version 0.4) の Object codec と
 * canonical CMAF chunk の再構築を提供する。
 *
 * この module は LOCMAF の Object payload と、呼び出し側が CMAF Header から
 * 取り出した CmafTrackInfo だけを扱う。CMAF Header の解析、MOQT の購読と
 * 再生パイプラインへの接続は呼び出し側の責務である。
 * LocmafTrackReceiver は track ごとの GroupState を保持し、受信した Object
 * payload を canonical CMAF chunk まで復元する。
 *
 * LOCMAF は draft であり、将来の改訂で field の意味や型が変わる可能性がある。
 */

export { LOCMAF_VERSION, LocmafElementType, LocmafFieldId } from "./constants";
export type {
  CmafTrackInfo,
  LocmafCenc,
  LocmafChunk,
  LocmafChunkObject,
  LocmafGenBox,
  LocmafHeader,
  LocmafHeaderField,
  LocmafHeaderFieldValue,
  LocmafHeaderKind,
  LocmafObject,
  LocmafRawBoxesObject,
  LocmafSubsampleMap,
  LocmafTencDefaults,
  LocmafTrexDefaults,
} from "./types";
export { LocmafError, LocmafMissingReferenceError } from "./errors";
export {
  GroupState,
  decodeObject,
  encodeDeltaObject,
  encodeFullObject,
  type DecodeObjectResult,
  type EncodeObjectResult,
} from "./state";
export { encodeObject } from "./encode";
export { reconstructCanonicalChunk } from "./chunk";
export { LocmafTrackReceiver, type LocmafReceiveResult } from "./receiver";
export {
  buildLocmafChunkFromSample,
  createLocmafSampleTimingState,
  type LocmafSampleBuildOptions,
  type LocmafSampleBuildResult,
  type LocmafSampleCencInput,
  type LocmafSampleInput,
  type LocmafSampleTimingState,
} from "./samples";
