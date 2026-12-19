/**
 * エンコード済みサンプルから LOCMAF chunk を作るテスト
 *
 * track timescale を 1,000,000 にすると、WebCodecs のマイクロ秒の timestamp と
 * duration をそのまま渡せる。映像ではキーフレームと差分フレームの sample flags を
 * 変え、B-frame の presentation 順と decode 順の差を composition time offset にする。
 */

import { test, assert } from "vite-plus/test";
import {
  GroupState,
  buildLocmafChunkFromSample,
  createLocmafSampleTimingState,
  decodeObject,
  encodeDeltaObject,
  encodeFullObject,
  encodeObject,
  type CmafTrackInfo,
  type LocmafSampleCencInput,
  type LocmafSampleInput,
} from "./index";

/** 映像の CMAF Header から来る想定の track 情報 */
function videoTrackInfo(): CmafTrackInfo {
  return {
    trackId: 1,
    timescale: 1_000_000,
    isVideo: true,
    hasEditList: false,
    trex: {
      defaultSampleDescriptionIndex: 1,
      defaultSampleDuration: 0,
      defaultSampleSize: 0,
      defaultSampleFlags: 0,
    },
  };
}

/** 音声の CMAF Header から来る想定の track 情報 */
function audioTrackInfo(): CmafTrackInfo {
  return {
    trackId: 1,
    timescale: 1_000_000,
    isVideo: false,
    hasEditList: false,
    trex: {
      defaultSampleDescriptionIndex: 1,
      defaultSampleDuration: 0,
      defaultSampleSize: 0,
      defaultSampleFlags: 0,
    },
  };
}

/** 保護された映像の track 情報を返す */
function protectedVideoTrackInfo(defaultPerSampleIvSize: number): CmafTrackInfo {
  return {
    ...videoTrackInfo(),
    tenc: { defaultIsProtected: true, defaultPerSampleIvSize },
  };
}

/** テスト用の 1 sample を作る */
function sample(
  type: "key" | "delta",
  timestamp: number,
  duration: number | null,
): LocmafSampleInput {
  return {
    data: new Uint8Array([0xaa, 0xbb, 0xcc]),
    type,
    timestamp,
    duration,
  };
}

test("buildLocmafChunkFromSample makes the first video sample a sync sample", () => {
  const state = createLocmafSampleTimingState();
  const result = buildLocmafChunkFromSample(sample("key", 1_000, 33_333), state, {
    trackInfo: videoTrackInfo(),
    defaultDuration: 33_333,
  });
  assert.equal(result.chunk.sampleCount, 1);
  assert.equal(result.chunk.baseMediaDecodeTime, 0n);
  assert.equal(result.chunk.sequenceNumber, 0);
  assert.equal(result.chunk.sampleDescriptionIndex, 1);
  assert.deepEqual(result.chunk.sampleDurations, [33_333]);
  assert.deepEqual(result.chunk.sampleSizes, [3]);
  // sample_depends_on=2 (独立), sample_is_non_sync_sample=false
  assert.deepEqual(result.chunk.sampleFlags, [0x0200_0000]);
  assert.deepEqual(result.chunk.compositionTimeOffsets, [0]);
  assert.deepEqual(Array.from(result.chunk.mdatPayload), [0xaa, 0xbb, 0xcc]);

  // 元の状態は変更せず、次の状態を返す
  assert.equal(state.originTimestamp, null);
  assert.equal(state.nextDecodeTime, 0);
  assert.equal(state.sequenceNumber, 0);
  assert.equal(result.nextState.originTimestamp, 1_000);
  assert.equal(result.nextState.nextDecodeTime, 33_333);
  assert.equal(result.nextState.sequenceNumber, 1);
});

test("buildLocmafChunkFromSample derives signed composition offsets for B-frames", () => {
  // 出力順は decode 順。presentation timestamp は 0, 66666, 33333 の順に並ぶ。
  // decode time は 0, 33333, 66666 なので、2 番目は +33333、3 番目は -33333 の CTO になる。
  let state = createLocmafSampleTimingState();
  const first = buildLocmafChunkFromSample(sample("key", 0, 33_333), state, {
    trackInfo: videoTrackInfo(),
    defaultDuration: 33_333,
  });
  state = first.nextState;
  const second = buildLocmafChunkFromSample(sample("delta", 66_666, 33_333), state, {
    trackInfo: videoTrackInfo(),
    defaultDuration: 33_333,
  });
  state = second.nextState;
  const third = buildLocmafChunkFromSample(sample("delta", 33_333, 33_333), state, {
    trackInfo: videoTrackInfo(),
    defaultDuration: 33_333,
  });

  assert.deepEqual(second.chunk.sampleFlags, [0x0101_0000]);
  assert.equal(second.chunk.baseMediaDecodeTime, 33_333n);
  assert.deepEqual(second.chunk.compositionTimeOffsets, [33_333]);
  assert.equal(second.chunk.sequenceNumber, 1);
  assert.deepEqual(third.chunk.sampleFlags, [0x0101_0000]);
  assert.equal(third.chunk.baseMediaDecodeTime, 66_666n);
  assert.deepEqual(third.chunk.compositionTimeOffsets, [-33_333]);
  assert.equal(third.chunk.sequenceNumber, 2);
});

test("buildLocmafChunkFromSample uses the fallback duration for audio", () => {
  const result = buildLocmafChunkFromSample(
    sample("key", 48_000, null),
    createLocmafSampleTimingState(5),
    {
      trackInfo: audioTrackInfo(),
      defaultDuration: 20_000,
    },
  );
  assert.deepEqual(result.chunk.sampleDurations, [20_000]);
  // 音声は sync sample の概念を持たないため sample flags は 0
  assert.deepEqual(result.chunk.sampleFlags, [0]);
  assert.equal(result.chunk.sequenceNumber, 5);
  assert.equal(result.nextState.sequenceNumber, 6);
  assert.equal(result.nextState.nextDecodeTime, 20_000);
});

test("buildLocmafChunkFromSample wraps the sequence number at 32 bits", () => {
  const result = buildLocmafChunkFromSample(
    sample("key", 0, 1_000),
    createLocmafSampleTimingState(0xffff_ffff),
    {
      trackInfo: audioTrackInfo(),
      defaultDuration: 1_000,
    },
  );
  assert.equal(result.chunk.sequenceNumber, 0xffff_ffff);
  assert.equal(result.nextState.sequenceNumber, 0);
});

test("buildLocmafChunkFromSample rejects invalid timing values", () => {
  const validState = createLocmafSampleTimingState();
  const options = {
    trackInfo: videoTrackInfo(),
    defaultDuration: 33_333,
  };
  // duration が負
  assert.throws(
    () => buildLocmafChunkFromSample(sample("delta", 0, -1), validState, options),
    /invalid LOCMAF sample duration: expected an integer in 0-4294967295, got -1/,
  );
  // timestamp が整数でない
  assert.throws(
    () => buildLocmafChunkFromSample(sample("delta", 1.5, 33_333), validState, options),
    /timestamp must be a safe integer/,
  );
  // decode time が負
  assert.throws(
    () =>
      buildLocmafChunkFromSample(
        sample("delta", 0, 1),
        {
          originTimestamp: null,
          nextDecodeTime: -1,
          sequenceNumber: 0,
        },
        options,
      ),
    /nextDecodeTime must be a non-negative safe integer/,
  );
  // sequence number が u32 を超える
  assert.throws(
    () =>
      buildLocmafChunkFromSample(
        sample("delta", 0, 1),
        { originTimestamp: null, nextDecodeTime: 0, sequenceNumber: 0x1_0000_0000 },
        options,
      ),
    /sequenceNumber: expected an integer in 0-4294967295/,
  );
  // CTO が int32 を超える
  assert.throws(
    () =>
      buildLocmafChunkFromSample(
        sample("delta", 3_000_000_000, 1),
        {
          originTimestamp: 0,
          nextDecodeTime: 0,
          sequenceNumber: 0,
        },
        options,
      ),
    /compositionTimeOffset 3000000000 does not fit in int32/,
  );
  // CmafTrackInfo が不正
  assert.throws(
    () =>
      buildLocmafChunkFromSample(sample("delta", 0, 1), validState, {
        trackInfo: { ...videoTrackInfo(), timescale: 0 },
        defaultDuration: 1,
      }),
    /invalid CmafTrackInfo: timescale/,
  );
});

test("buildLocmafChunkFromSample adds the per-sample IV for a protected track", () => {
  const trackInfo = protectedVideoTrackInfo(8);
  const iv = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
  const result = buildLocmafChunkFromSample(
    { ...sample("key", 0, 33_333), cenc: { iv } },
    createLocmafSampleTimingState(),
    { trackInfo, defaultDuration: 33_333 },
  );
  assert.deepEqual(result.chunk.cenc, {
    perSampleIvSize: 8,
    initializationVectors: iv,
  });
  // CENC 情報は full Object を encode / decode しても保たれる
  const encoded = encodeFullObject(result.chunk, new GroupState(), trackInfo);
  const decoded = decodeObject(encodeObject(encoded.object), new GroupState(), trackInfo);
  assert.deepEqual(decoded.chunk?.cenc?.initializationVectors, iv);
});

// 16 バイトの per-sample IV も 8 バイトと同じく受け付け、subsampleMap が
// 指定された場合は 1 sample 分の clear / protected を chunk に載せる。
test("buildLocmafChunkFromSample adds a 16 byte IV and a subsample map", () => {
  const trackInfo = protectedVideoTrackInfo(16);
  const iv = Uint8Array.from({ length: 16 }, (_, index) => index);
  const subsampleMap = {
    counts: [1],
    bytesOfClearData: [1],
    bytesOfProtectedData: [2],
  };
  const result = buildLocmafChunkFromSample(
    {
      ...sample("key", 0, 33_333),
      cenc: { iv, subsampleMap },
    },
    createLocmafSampleTimingState(),
    { trackInfo, defaultDuration: 33_333 },
  );
  assert.deepEqual(result.chunk.cenc?.subsampleMap, subsampleMap);
  // 入力の配列を書き換えても chunk のコピーには影響しない
  iv[0] = 0xff;
  subsampleMap.bytesOfClearData[0] = 0;
  assert.equal(result.chunk.cenc?.initializationVectors[0], 0);
  assert.deepEqual(result.chunk.cenc?.subsampleMap, {
    counts: [1],
    bytesOfClearData: [1],
    bytesOfProtectedData: [2],
  });
  // CENC 情報は full Object を encode / decode しても保たれる
  const encoded = encodeFullObject(result.chunk, new GroupState(), trackInfo);
  const decoded = decodeObject(encodeObject(encoded.object), new GroupState(), trackInfo);
  assert.deepEqual(decoded.chunk?.cenc?.subsampleMap, {
    counts: [1],
    bytesOfClearData: [1],
    bytesOfProtectedData: [2],
  });
});

// 定数 IV を使う保護 track (per-sample IV サイズ 0) では CENC 情報を省略できる。
// これは cbcs 用の経路であり、cenc の per-sample IV を要求する track とは区別する。
test("buildLocmafChunkFromSample allows no CENC information when the IV size is 0", () => {
  const result = buildLocmafChunkFromSample(
    sample("key", 0, 33_333),
    createLocmafSampleTimingState(),
    {
      trackInfo: protectedVideoTrackInfo(0),
      defaultDuration: 33_333,
    },
  );
  assert.isUndefined(result.chunk.cenc);
});

test("buildLocmafChunkFromSample rejects inconsistent CENC information", () => {
  const state = createLocmafSampleTimingState();
  const protectedOptions = {
    trackInfo: protectedVideoTrackInfo(8),
    defaultDuration: 33_333,
  };
  // 保護された track で per-sample IV が必要なのに CENC 情報が無い
  assert.throws(
    () => buildLocmafChunkFromSample(sample("key", 0, 33_333), state, protectedOptions),
    /protected track requires CENC information with per-sample IV size 8/,
  );
  // 保護されていない track に CENC 情報を付けた
  assert.throws(
    () =>
      buildLocmafChunkFromSample(
        { ...sample("key", 0, 33_333), cenc: { iv: new Uint8Array(8) } },
        state,
        { trackInfo: videoTrackInfo(), defaultDuration: 33_333 },
      ),
    /CENC information is not allowed on an unprotected track/,
  );
  // tenc の既定 IV サイズと IV の長さが合わない
  assert.throws(
    () =>
      buildLocmafChunkFromSample(
        { ...sample("key", 0, 33_333), cenc: { iv: new Uint8Array(16) } },
        state,
        protectedOptions,
      ),
    /CENC IV length 16 does not match tenc default_Per_Sample_IV_Size 8/,
  );
  // tenc の per-sample IV サイズが 8 / 16 / 0 以外
  assert.throws(
    () =>
      buildLocmafChunkFromSample(
        { ...sample("key", 0, 33_333), cenc: { iv: new Uint8Array(12) } },
        state,
        { trackInfo: protectedVideoTrackInfo(12), defaultDuration: 33_333 },
      ),
    /CENC per-sample IV size must be 0, 8, or 16, got 12/,
  );
  assert.throws(
    () =>
      buildLocmafChunkFromSample(sample("key", 0, 33_333), state, {
        trackInfo: protectedVideoTrackInfo(12),
        defaultDuration: 33_333,
      }),
    /CENC per-sample IV size must be 0, 8, or 16, got 12/,
  );
});

// subsampleMap は sample 全体を覆い、clear と protected の合計が sample 長と一致し、
// 両方 0 の subsample を含まないことを要求する。CENC §9.5.1 の不変条件を固定する。
test("buildLocmafChunkFromSample rejects inconsistent subsample maps", () => {
  const trackInfo = protectedVideoTrackInfo(8);
  const options = { trackInfo, defaultDuration: 33_333 };
  const iv = new Uint8Array(8);
  const cases: {
    readonly map: NonNullable<LocmafSampleCencInput["subsampleMap"]>;
    readonly expected: RegExp;
  }[] = [
    {
      map: { counts: [1, 1], bytesOfClearData: [1], bytesOfProtectedData: [2] },
      expected: /counts length 2 must be 1/,
    },
    {
      map: { counts: [2], bytesOfClearData: [1, 1], bytesOfProtectedData: [1] },
      expected: /clear and protected lengths must equal count 2/,
    },
    {
      map: { counts: [1], bytesOfClearData: [1], bytesOfProtectedData: [1] },
      expected: /subsample lengths total 2, expected sample length 3/,
    },
    {
      map: { counts: [1], bytesOfClearData: [0], bytesOfProtectedData: [0] },
      expected: /must not have both clear and protected lengths zero/,
    },
    {
      map: { counts: [1], bytesOfClearData: [0x1_0000], bytesOfProtectedData: [0] },
      expected: /bytesOfClearData\[0\] must be an integer in 0-65535/,
    },
  ];
  for (const testCase of cases) {
    assert.throws(
      () =>
        buildLocmafChunkFromSample(
          { ...sample("key", 0, 33_333), cenc: { iv, subsampleMap: testCase.map } },
          createLocmafSampleTimingState(),
          options,
        ),
      testCase.expected,
    );
  }
});

test("sample chunks can be encoded as full and delta LOCMAF objects", () => {
  const trackInfo = videoTrackInfo();
  const options = { trackInfo, defaultDuration: 33_333 };
  let timing = createLocmafSampleTimingState();
  let encoderState = new GroupState();

  const key = buildLocmafChunkFromSample(sample("key", 0, 33_333), timing, options);
  timing = key.nextState;
  const full = encodeFullObject(key.chunk, encoderState, trackInfo);
  encoderState = full.nextState;

  const delta1 = buildLocmafChunkFromSample(sample("delta", 66_666, 33_333), timing, options);
  timing = delta1.nextState;
  const deltaObject1 = encodeDeltaObject(delta1.chunk, encoderState, trackInfo);
  encoderState = deltaObject1.nextState;

  const delta2 = buildLocmafChunkFromSample(sample("delta", 33_333, 33_333), timing, options);
  const deltaObject2 = encodeDeltaObject(delta2.chunk, encoderState, trackInfo);

  // full -> delta -> delta を decode し直し、B-frame の CTO を含む effective 値が戻る。
  const decodedFull = decodeObject(encodeObject(full.object), new GroupState(), trackInfo);
  const decodedDelta1 = decodeObject(
    encodeObject(deltaObject1.object),
    decodedFull.nextState,
    trackInfo,
  );
  const decodedDelta2 = decodeObject(
    encodeObject(deltaObject2.object),
    decodedDelta1.nextState,
    trackInfo,
  );
  assert.deepEqual(decodedDelta1.chunk?.compositionTimeOffsets, [33_333]);
  assert.deepEqual(decodedDelta2.chunk?.compositionTimeOffsets, [-33_333]);
  assert.equal(decodedDelta2.chunk?.baseMediaDecodeTime, 66_666n);
  assert.equal(decodedDelta2.chunk?.sequenceNumber, 2);
});
