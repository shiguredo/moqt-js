/**
 * LOCMAF の effective chunk と canonical CMAF chunk の再構築
 *
 * draft-einarsson-moq-locmaf-02 §15 / §16。再構成した box の構造検証は
 * 呼び出し側の責務であり、この module は LOCMAF の bounds と box の長さだけを検証する。
 */

import { LocmafCodecError, LocmafError } from "./errors";
import {
  MAX_BOX_SIZE,
  MAX_MDAT_PAYLOAD,
  MAX_SAMPLES_PER_CHUNK,
  SAIO_LEN,
  SENC_AUX_OFFSET_FROM_BOX_START,
  SENC_USE_SUBSAMPLES,
  TFHD_DEFAULT_BASE_IS_MOOF,
  TFHD_DEFAULT_SAMPLE_DURATION_PRESENT,
  TFHD_DEFAULT_SAMPLE_FLAGS_PRESENT,
  TFHD_DEFAULT_SAMPLE_SIZE_PRESENT,
  TFHD_SAMPLE_DESCRIPTION_INDEX_PRESENT,
  TRUN_DATA_OFFSET_PRESENT,
  TRUN_FIRST_SAMPLE_FLAGS_PRESENT,
  TRUN_SAMPLE_CTO_PRESENT,
  TRUN_SAMPLE_DURATION_PRESENT,
  TRUN_SAMPLE_FLAGS_PRESENT,
  TRUN_SAMPLE_SIZE_PRESENT,
} from "./constants";
import {
  concatUint8Arrays,
  totalUint8ArrayLength,
  uint16ToBigEndian,
  uint32ToBigEndian,
  uint64ToBigEndian,
  writeUint32BigEndian,
} from "./bytes";
import { makeBox, validateGenBox } from "./box";
import { isProtectedTrack, validateCmafTrackInfo } from "./track";
import type { CmafTrackInfo, LocmafCenc, LocmafChunk, LocmafSubsampleMap } from "./types";

/**
 * 配列の index 番目の値を取り出す
 *
 * validateChunk で長さを確認した後でも TypeScript の noUncheckedIndexedAccess に
 * 従うため、欠けている場合は内部エラーにする。
 */
function numberAt(values: readonly number[], index: number, context: string): number {
  const value = values[index];
  if (value === undefined) {
    throw new LocmafCodecError(
      `invalid LOCMAF chunk: ${context}[${index}] is missing for ${values.length} entries`,
    );
  }
  return value;
}

/**
 * 数値が整数で [min, max] に収まっていることを確認する
 */
function assertIntegerInRange(value: number, min: number, max: number, context: string): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new LocmafCodecError(
      `invalid LOCMAF chunk: ${context} must be an integer in ${min}-${max}, got ${value}`,
    );
  }
}

/**
 * 配列の全要素が同じ値かを返す
 */
function isUniform(values: readonly number[]): boolean {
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
 * 配列の start 番目以降の全要素が同じ値かを返す
 */
function allEqualFrom(values: readonly number[], start: number): boolean {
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
 * tfhd の default_sample_flags で覆える sample flags を返す
 *
 * 全 sample が同じならその値、先頭だけ異なり残りが同じなら残りの値。
 * それ以外は undefined を返す。
 */
function coveredSampleFlags(chunk: LocmafChunk): number | undefined {
  const n = chunk.sampleCount;
  if (n === 0) {
    return undefined;
  }
  const flags = chunk.sampleFlags;
  if (isUniform(flags)) {
    return numberAt(flags, 0, "sampleFlags");
  }
  if (n > 1) {
    const first = numberAt(flags, 0, "sampleFlags");
    const second = numberAt(flags, 1, "sampleFlags");
    if (first !== second && allEqualFrom(flags, 1)) {
      return second;
    }
  }
  return undefined;
}

/**
 * CENC の sub-sample map を検証する
 *
 * draft-einarsson-moq-locmaf-02 §15.8: saiz の aux_size は
 * perSampleIvSize + 2 + 6 × subsample 数で 255 以下でなければならない。
 * 同 draft §18: subsample count が 0 でない sample では、各 sub-sample の
 * clear + protected の合計が sample size と一致しなければならない。BytesOfClearData は
 * 16 bit、BytesOfProtectedData は 32 bit に収まる必要がある。0/0 の sub-sample は
 * ISO/IEC 23001-7:2023 §9.5.1 により許可されない。
 */
function validateSubsampleMap(
  map: LocmafSubsampleMap,
  cenc: LocmafCenc,
  sampleCount: number,
  sampleSizes: readonly number[],
): void {
  if (map.counts.length !== sampleCount) {
    throw new LocmafCodecError(
      `invalid LOCMAF chunk: subsampleMap.counts length ${map.counts.length} does not match sampleCount ${sampleCount}`,
    );
  }
  let totalSubsamples = 0;
  for (let index = 0; index < sampleCount; index++) {
    const count = numberAt(map.counts, index, "subsampleMap.counts");
    assertIntegerInRange(count, 0, 0xffff, `subsampleMap.counts[${index}]`);
    totalSubsamples += count;
  }
  if (
    map.bytesOfClearData.length !== totalSubsamples ||
    map.bytesOfProtectedData.length !== totalSubsamples
  ) {
    throw new LocmafCodecError(
      `invalid LOCMAF chunk: subsample byte arrays have lengths ${map.bytesOfClearData.length} and ${map.bytesOfProtectedData.length}, expected ${totalSubsamples}`,
    );
  }
  for (let index = 0; index < totalSubsamples; index++) {
    const clearBytes = numberAt(map.bytesOfClearData, index, "subsampleMap.bytesOfClearData");
    const protectedBytes = numberAt(
      map.bytesOfProtectedData,
      index,
      "subsampleMap.bytesOfProtectedData",
    );
    assertIntegerInRange(clearBytes, 0, 0xffff, `subsampleMap.bytesOfClearData[${index}]`);
    assertIntegerInRange(
      protectedBytes,
      0,
      0xffff_ffff,
      `subsampleMap.bytesOfProtectedData[${index}]`,
    );
    if (clearBytes === 0 && protectedBytes === 0) {
      throw new LocmafCodecError(
        `invalid LOCMAF chunk: subsample ${index} must not have both clear and protected lengths zero`,
      );
    }
  }
  let flatIndex = 0;
  for (let index = 0; index < sampleCount; index++) {
    const count = numberAt(map.counts, index, "subsampleMap.counts");
    const auxSize = cenc.perSampleIvSize + 2 + 6 * count;
    if (auxSize > 0xff) {
      throw new LocmafCodecError(
        `invalid LOCMAF chunk: saiz aux_size ${auxSize} for sample ${index} exceeds 255`,
      );
    }
    if (count > 0) {
      let sum = 0;
      for (let subIndex = 0; subIndex < count; subIndex++) {
        sum += numberAt(map.bytesOfClearData, flatIndex, "subsampleMap.bytesOfClearData");
        sum += numberAt(map.bytesOfProtectedData, flatIndex, "subsampleMap.bytesOfProtectedData");
        flatIndex++;
      }
      const sampleSize = numberAt(sampleSizes, index, "sampleSizes");
      if (sum !== sampleSize) {
        throw new LocmafCodecError(
          `invalid LOCMAF chunk: subsample sizes for sample ${index} sum to ${sum}, expected sample size ${sampleSize}`,
        );
      }
    }
  }
}

/**
 * chunk の各フィールドの整合性を検証する
 *
 * draft-einarsson-moq-locmaf-02 §18: リスト長、sample size、CENC の幅と合計、
 * mdat 長などの bounds と well-formedness を検証する。この関数は内部エラーを
 * 投げ、公開 API の境界で適切なエラー型へ変換する。
 */
export function validateChunk(chunk: LocmafChunk, trackInfo: CmafTrackInfo): void {
  if (!Number.isInteger(chunk.sampleCount) || chunk.sampleCount < 0) {
    throw new LocmafCodecError(
      `invalid LOCMAF chunk: sampleCount must be a non-negative integer, got ${chunk.sampleCount}`,
    );
  }
  if (chunk.sampleCount > MAX_SAMPLES_PER_CHUNK) {
    throw new LocmafCodecError(
      `invalid LOCMAF chunk: sampleCount ${chunk.sampleCount} exceeds ${MAX_SAMPLES_PER_CHUNK}`,
    );
  }
  const n = chunk.sampleCount;
  const listNames: readonly [string, readonly number[]][] = [
    ["sampleDurations", chunk.sampleDurations],
    ["sampleSizes", chunk.sampleSizes],
    ["sampleFlags", chunk.sampleFlags],
    ["compositionTimeOffsets", chunk.compositionTimeOffsets],
  ];
  for (const [name, values] of listNames) {
    if (values.length !== n) {
      throw new LocmafCodecError(
        `invalid LOCMAF chunk: ${name} length ${values.length} does not match sampleCount ${n}`,
      );
    }
  }
  if (
    typeof chunk.baseMediaDecodeTime !== "bigint" ||
    chunk.baseMediaDecodeTime < 0n ||
    chunk.baseMediaDecodeTime > 0xffff_ffff_ffff_ffffn
  ) {
    throw new LocmafCodecError(
      `invalid LOCMAF chunk: baseMediaDecodeTime must be a uint64, got ${chunk.baseMediaDecodeTime}`,
    );
  }
  assertIntegerInRange(chunk.sequenceNumber, 0, 0xffff_ffff, "sequenceNumber");
  assertIntegerInRange(chunk.sampleDescriptionIndex, 0, 0xffff_ffff, "sampleDescriptionIndex");
  for (let index = 0; index < n; index++) {
    assertIntegerInRange(
      numberAt(chunk.sampleDurations, index, "sampleDurations"),
      0,
      0xffff_ffff,
      `sampleDurations[${index}]`,
    );
    assertIntegerInRange(
      numberAt(chunk.sampleSizes, index, "sampleSizes"),
      0,
      0xffff_ffff,
      `sampleSizes[${index}]`,
    );
    assertIntegerInRange(
      numberAt(chunk.sampleFlags, index, "sampleFlags"),
      0,
      0xffff_ffff,
      `sampleFlags[${index}]`,
    );
    assertIntegerInRange(
      numberAt(chunk.compositionTimeOffsets, index, "compositionTimeOffsets"),
      -0x8000_0000,
      0x7fff_ffff,
      `compositionTimeOffsets[${index}]`,
    );
  }
  if (chunk.mdatPayload.length > MAX_MDAT_PAYLOAD) {
    throw new LocmafCodecError(
      `invalid LOCMAF chunk: mdat payload length ${chunk.mdatPayload.length} exceeds ${MAX_MDAT_PAYLOAD}`,
    );
  }
  for (const genBox of chunk.genBoxes) {
    validateGenBox(genBox);
  }
  if (n === 0) {
    if (chunk.mdatPayload.length > 0) {
      throw new LocmafCodecError(
        `invalid LOCMAF chunk: mdat payload must be empty when sampleCount is 0, got ${chunk.mdatPayload.length} bytes`,
      );
    }
  } else {
    let sum = 0;
    for (const size of chunk.sampleSizes) {
      sum += size;
    }
    if (sum !== chunk.mdatPayload.length) {
      throw new LocmafCodecError(
        `invalid LOCMAF chunk: sum of sampleSizes ${sum} does not match mdat payload length ${chunk.mdatPayload.length}`,
      );
    }
  }

  const protectedTrack = isProtectedTrack(trackInfo);
  const defaultIvSize = protectedTrack ? (trackInfo.tenc?.defaultPerSampleIvSize ?? 0) : 0;
  const cenc = chunk.cenc;
  if (cenc === undefined) {
    // 保護された track で per-sample IV が必要な場合、CENC 情報を持たない chunk は
    // 再構成できない (§13.1, §15.8)。tenc の既定 IV サイズが 0 の track だけが
    // 補助情報なしの chunk を許す。
    if (n > 0 && protectedTrack && defaultIvSize > 0) {
      throw new LocmafCodecError(
        `invalid LOCMAF chunk: protected track requires CENC metadata when defaultPerSampleIvSize is ${defaultIvSize}`,
      );
    }
    return;
  }
  if (!protectedTrack) {
    throw new LocmafCodecError(
      "invalid LOCMAF chunk: CENC metadata is not allowed on an unprotected track",
    );
  }
  if (n === 0) {
    throw new LocmafCodecError(
      "invalid LOCMAF chunk: CENC metadata must not be present when sampleCount is 0",
    );
  }
  if (cenc.perSampleIvSize === 0 && cenc.subsampleMap === undefined && defaultIvSize === 0) {
    throw new LocmafCodecError(
      "invalid LOCMAF chunk: CENC metadata with perSampleIvSize 0 and no subsample map is redundant when the track default per-sample IV size is 0",
    );
  }
  assertIntegerInRange(cenc.perSampleIvSize, 0, 0xff, "cenc.perSampleIvSize");
  const expectedIvLength = n * cenc.perSampleIvSize;
  if (cenc.initializationVectors.length !== expectedIvLength) {
    throw new LocmafCodecError(
      `invalid LOCMAF chunk: initializationVectors length ${cenc.initializationVectors.length} does not match sampleCount ${n} * perSampleIvSize ${cenc.perSampleIvSize}`,
    );
  }
  if (cenc.subsampleMap !== undefined) {
    validateSubsampleMap(cenc.subsampleMap, cenc, n, chunk.sampleSizes);
  }
}

/**
 * tfhd の payload を組み立てる
 *
 * draft-einarsson-moq-locmaf-02 §15.4: default-base-is-moof を立て、base-data-offset は
 * 立てない。各 optional default は effective 値が必要とするときだけ出す。n == 0 の
 * event-only chunk は optional default を出さない (§15.6)。
 */
function buildTfhdPayload(chunk: LocmafChunk, trackInfo: CmafTrackInfo): Uint8Array {
  const n = chunk.sampleCount;
  const trex = trackInfo.trex;
  let flags = TFHD_DEFAULT_BASE_IS_MOOF;
  const optional: Uint8Array[] = [];
  if (n > 0) {
    if (chunk.sampleDescriptionIndex !== trex.defaultSampleDescriptionIndex) {
      flags |= TFHD_SAMPLE_DESCRIPTION_INDEX_PRESENT;
      optional.push(uint32ToBigEndian(chunk.sampleDescriptionIndex));
    }
    if (
      isUniform(chunk.sampleDurations) &&
      numberAt(chunk.sampleDurations, 0, "sampleDurations") !== trex.defaultSampleDuration
    ) {
      flags |= TFHD_DEFAULT_SAMPLE_DURATION_PRESENT;
      optional.push(uint32ToBigEndian(numberAt(chunk.sampleDurations, 0, "sampleDurations")));
    }
    if (
      isUniform(chunk.sampleSizes) &&
      numberAt(chunk.sampleSizes, 0, "sampleSizes") !== trex.defaultSampleSize
    ) {
      flags |= TFHD_DEFAULT_SAMPLE_SIZE_PRESENT;
      optional.push(uint32ToBigEndian(numberAt(chunk.sampleSizes, 0, "sampleSizes")));
    }
    const covered = coveredSampleFlags(chunk);
    if (covered !== undefined && covered !== trex.defaultSampleFlags) {
      flags |= TFHD_DEFAULT_SAMPLE_FLAGS_PRESENT;
      optional.push(uint32ToBigEndian(covered));
    }
  }
  return concatUint8Arrays([
    uint32ToBigEndian(flags),
    uint32ToBigEndian(trackInfo.trackId),
    ...optional,
  ]);
}

/**
 * trun の payload を組み立てる
 *
 * data_offset は呼び出し側が moof のサイズを確定した後に埋めるため 0 で置く。
 * draft-einarsson-moq-locmaf-02 §15.6。
 */
function buildTrunPayload(chunk: LocmafChunk, version: number): Uint8Array {
  const n = chunk.sampleCount;
  let flags = TRUN_DATA_OFFSET_PRESENT;
  const firstSampleFlags =
    n > 1 &&
    numberAt(chunk.sampleFlags, 0, "sampleFlags") !==
      numberAt(chunk.sampleFlags, 1, "sampleFlags") &&
    allEqualFrom(chunk.sampleFlags, 1);
  const sampleDuration = n > 1 && !isUniform(chunk.sampleDurations);
  const sampleSize = n > 1 && !isUniform(chunk.sampleSizes);
  const sampleFlags = !firstSampleFlags && n > 1 && !isUniform(chunk.sampleFlags);
  let compositionTimeOffsets = false;
  if (n > 0) {
    for (const offset of chunk.compositionTimeOffsets) {
      if (offset !== 0) {
        compositionTimeOffsets = true;
        break;
      }
    }
  }
  if (firstSampleFlags) {
    flags |= TRUN_FIRST_SAMPLE_FLAGS_PRESENT;
  }
  if (sampleDuration) {
    flags |= TRUN_SAMPLE_DURATION_PRESENT;
  }
  if (sampleSize) {
    flags |= TRUN_SAMPLE_SIZE_PRESENT;
  }
  if (sampleFlags) {
    flags |= TRUN_SAMPLE_FLAGS_PRESENT;
  }
  if (compositionTimeOffsets) {
    flags |= TRUN_SAMPLE_CTO_PRESENT;
  }

  const parts: Uint8Array[] = [
    uint32ToBigEndian((((version & 0xff) << 24) | flags) >>> 0),
    uint32ToBigEndian(n),
    uint32ToBigEndian(0),
  ];
  if (firstSampleFlags) {
    parts.push(uint32ToBigEndian(numberAt(chunk.sampleFlags, 0, "sampleFlags")));
  }
  for (let index = 0; index < n; index++) {
    if (sampleDuration) {
      parts.push(uint32ToBigEndian(numberAt(chunk.sampleDurations, index, "sampleDurations")));
    }
    if (sampleSize) {
      parts.push(uint32ToBigEndian(numberAt(chunk.sampleSizes, index, "sampleSizes")));
    }
    if (sampleFlags) {
      parts.push(uint32ToBigEndian(numberAt(chunk.sampleFlags, index, "sampleFlags")));
    }
    if (compositionTimeOffsets) {
      // version 0 では unsigned、version 1 では signed の 32 bit として同じ bit 列
      parts.push(
        uint32ToBigEndian(
          numberAt(chunk.compositionTimeOffsets, index, "compositionTimeOffsets") >>> 0,
        ),
      );
    }
  }
  return concatUint8Arrays(parts);
}

/**
 * saiz の aux_size を sample ごとに返す
 *
 * draft-einarsson-moq-locmaf-02 §15.8。
 */
function auxInfoSizes(cenc: LocmafCenc, sampleCount: number): number[] {
  const sizes: number[] = [];
  const map = cenc.subsampleMap;
  if (map !== undefined) {
    for (let index = 0; index < sampleCount; index++) {
      const count = numberAt(map.counts, index, "subsampleMap.counts");
      const auxSize = cenc.perSampleIvSize + 2 + 6 * count;
      if (auxSize > 0xff) {
        throw new LocmafCodecError(
          `invalid LOCMAF chunk: saiz aux_size ${auxSize} for sample ${index} exceeds 255`,
        );
      }
      sizes.push(auxSize);
    }
    return sizes;
  }
  for (let index = 0; index < sampleCount; index++) {
    sizes.push(cenc.perSampleIvSize);
  }
  return sizes;
}

/**
 * saiz の payload を組み立てる
 *
 * 各 sample の aux_size が全て同じなら default_sample_info_size に集約し、
 * 違えば 8 bit の sample_info_size 配列を出す。
 */
function buildSaizPayload(cenc: LocmafCenc, sampleCount: number): Uint8Array {
  const auxSizes = auxInfoSizes(cenc, sampleCount);
  const defaultSize =
    auxSizes.length > 0 && isUniform(auxSizes) ? numberAt(auxSizes, 0, "auxSizes") : undefined;
  const parts: Uint8Array[] = [
    uint32ToBigEndian(0),
    Uint8Array.of(defaultSize ?? 0),
    uint32ToBigEndian(sampleCount),
  ];
  if (defaultSize === undefined) {
    parts.push(Uint8Array.from(auxSizes));
  }
  return concatUint8Arrays(parts);
}

/**
 * senc の payload を組み立てる
 *
 * draft-einarsson-moq-locmaf-02 §15.8: flags は subsample map を持つ場合だけ
 * senc_use_subsamples を立てる。saiz / saio は運ばないため、ここで運び直さない。
 */
function buildSencPayload(cenc: LocmafCenc, sampleCount: number): Uint8Array {
  const map = cenc.subsampleMap;
  const flags = map !== undefined ? SENC_USE_SUBSAMPLES : 0;
  const parts: Uint8Array[] = [uint32ToBigEndian(flags), uint32ToBigEndian(sampleCount)];
  const ivSize = cenc.perSampleIvSize;
  let flatIndex = 0;
  for (let index = 0; index < sampleCount; index++) {
    if (ivSize > 0) {
      const start = index * ivSize;
      const end = start + ivSize;
      if (end > cenc.initializationVectors.length) {
        throw new LocmafCodecError(
          `invalid LOCMAF chunk: initializationVectors has ${cenc.initializationVectors.length} bytes, need ${end} for sample ${index}`,
        );
      }
      parts.push(cenc.initializationVectors.subarray(start, end));
    }
    if (map !== undefined) {
      const count = numberAt(map.counts, index, "subsampleMap.counts");
      parts.push(uint16ToBigEndian(count));
      for (let subIndex = 0; subIndex < count; subIndex++) {
        const clear = numberAt(map.bytesOfClearData, flatIndex, "subsampleMap.bytesOfClearData");
        const protectedBytes = numberAt(
          map.bytesOfProtectedData,
          flatIndex,
          "subsampleMap.bytesOfProtectedData",
        );
        parts.push(uint16ToBigEndian(clear), uint32ToBigEndian(protectedBytes));
        flatIndex++;
      }
    }
  }
  return concatUint8Arrays(parts);
}

/**
 * saio の payload を組み立てる
 *
 * version 0、entry_count 1、32 bit の offset 1 つだけを出力する。
 */
function buildSaioPayload(offset: number): Uint8Array {
  return concatUint8Arrays([uint32ToBigEndian(0), uint32ToBigEndian(1), uint32ToBigEndian(offset)]);
}

/**
 * canonical trun の version を返す
 *
 * draft-einarsson-moq-locmaf-02 §15.6: 負の composition time offset が 1 つでもあれば
 * version 1。そうでなければ `vide` で elst を持たない track だけ version 1 にする。
 */
function canonicalTrunVersion(chunk: LocmafChunk, trackInfo: CmafTrackInfo): number {
  for (const offset of chunk.compositionTimeOffsets) {
    if (offset < 0) {
      return 1;
    }
  }
  if (trackInfo.isVideo && !trackInfo.hasEditList) {
    return 1;
  }
  return 0;
}

/**
 * 検証済みの chunk から canonical CMAF chunk の bytes を組み立てる
 */
function reconstructValidatedChunk(chunk: LocmafChunk, trackInfo: CmafTrackInfo): Uint8Array {
  const n = chunk.sampleCount;
  const output: Uint8Array[] = [];
  for (const genBox of chunk.genBoxes) {
    output.push(makeBox(genBox.boxName, genBox.payload));
  }

  // §15.3 mfhd: version=0, flags=0
  const mfhdBox = makeBox(
    "mfhd",
    concatUint8Arrays([uint32ToBigEndian(0), uint32ToBigEndian(chunk.sequenceNumber)]),
  );

  // §15.4 tfhd: version=0、default-base-is-moof を立てる
  const tfhdBox = makeBox("tfhd", buildTfhdPayload(chunk, trackInfo));

  // §15.5 tfdt: version=1 (64 bit BMDT), flags=0
  const tfdtBox = makeBox(
    "tfdt",
    concatUint8Arrays([
      uint32ToBigEndian(0x0100_0000),
      uint64ToBigEndian(chunk.baseMediaDecodeTime),
    ]),
  );

  // §15.6 trun: version は composition time offset と track の種別から決まる
  const trunVersion = canonicalTrunVersion(chunk, trackInfo);
  const trunBox = makeBox("trun", buildTrunPayload(chunk, trunVersion));

  // traf のペイロード先頭から trun までの位置を控え、data_offset を後で埋める
  const trunStart = tfhdBox.length + tfdtBox.length;
  const trafChildren: Uint8Array[] = [tfhdBox, tfdtBox, trunBox];

  // §15.8 CENC: saiz → saio → senc の順に append する。per-sample の補助情報が
  // 無い (perSampleIvSize == 0 かつ subsample map なし) 場合は 3 box を出さない。
  const cenc = chunk.cenc;
  if (cenc !== undefined && (cenc.perSampleIvSize > 0 || cenc.subsampleMap !== undefined)) {
    const saizBox = makeBox("saiz", buildSaizPayload(cenc, n));
    trafChildren.push(saizBox);
    // senc の位置は moof 全体の先頭から数える。saio の offset は senc box の中の
    // 最初の per-sample 補助情報を指す。
    const sencStart = 8 + mfhdBox.length + 8 + totalUint8ArrayLength(trafChildren) + SAIO_LEN;
    const saioOffset = sencStart + SENC_AUX_OFFSET_FROM_BOX_START;
    trafChildren.push(makeBox("saio", buildSaioPayload(saioOffset)));
    trafChildren.push(makeBox("senc", buildSencPayload(cenc, n)));
  }

  const trafBox = makeBox("traf", concatUint8Arrays(trafChildren));
  const moof = makeBox("moof", concatUint8Arrays([mfhdBox, trafBox]));

  // moof のサイズが確定したので、moof 内の trun.data_offset に
  // (moof 長 + mdat header 8) を書き込む。trun の data_offset は moof 先頭からの相対値。
  const dataOffset = moof.length + 8;
  if (dataOffset > MAX_BOX_SIZE) {
    throw new LocmafCodecError(
      `invalid LOCMAF chunk: moof data_offset ${dataOffset} exceeds ${MAX_BOX_SIZE}`,
    );
  }
  const dataOffsetPosition = 8 + mfhdBox.length + 8 + trunStart + 16;
  writeUint32BigEndian(moof, dataOffsetPosition, dataOffset);

  output.push(moof, makeBox("mdat", chunk.mdatPayload));
  return concatUint8Arrays(output);
}

/**
 * effective 値から正規形の CMAF chunk を組み立てる
 *
 * draft-einarsson-moq-locmaf-02 §15: genBox 列、moof、mdat の順に並べ、moof の中は
 * mfhd → traf、traf の中は tfhd → tfdt → trun → saiz → saio → senc の順にする。
 * 出力は effective 値だけで決まり、同じ値からは常に同じ bytes になる。
 *
 * 生成する bytes は LOCMAF の bounds を満たすが、box_name ごとの ISO BMFF の構造は
 * 検証していない。draft-einarsson-moq-locmaf-02 §18 に従い、media pipeline に渡す前に
 * 呼び出し側が box の構造を検証すること。
 *
 * @throws LocmafError chunk のフィールドが相互に矛盾する場合、または CmafTrackInfo が不正な場合
 */
export function reconstructCanonicalChunk(
  chunk: LocmafChunk,
  trackInfo: CmafTrackInfo,
): Uint8Array {
  validateCmafTrackInfo(trackInfo);
  try {
    validateChunk(chunk, trackInfo);
    return reconstructValidatedChunk(chunk, trackInfo);
  } catch (error) {
    // chunk は decodeObject を経た場合は既に検証済みである。ここで失敗するのは
    // 呼び出し側が組み立てた chunk の値が仕様の bounds を満たさない場合なので、
    // 受信エラーではなくローカル API の誤用として LocmafError を投げる。
    if (error instanceof LocmafCodecError) {
      throw new LocmafError(error.message);
    }
    throw error;
  }
}
