import { assert, test } from "vite-plus/test";
import type { CmafTrackInfo, LocmafChunk, LocmafCenc } from "../locmaf";
import { extractLocmafFrames } from "./locmafFrames";

/**
 * テスト用の track 情報を作る
 *
 * timescale は既定で 1,000,000 にする。WebCodecs のマイクロ秒と一致するため、
 * 時刻の検算をしやすい。
 */
function makeTrackInfo(overrides?: Partial<CmafTrackInfo>): CmafTrackInfo {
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
    ...overrides,
  };
}

/**
 * テスト用の LOCMAF chunk を作る
 *
 * sample の値は各テストで明示する。mdatPayload は sampleSizes の合計と一致させる。
 */
function makeChunk(overrides: Partial<LocmafChunk>): LocmafChunk {
  return {
    sampleCount: 0,
    baseMediaDecodeTime: 0n,
    sequenceNumber: 0,
    sampleDescriptionIndex: 1,
    sampleDurations: [],
    sampleSizes: [],
    sampleFlags: [],
    compositionTimeOffsets: [],
    genBoxes: [],
    mdatPayload: new Uint8Array(0),
    ...overrides,
  };
}

test("extractLocmafFrames: 映像の 2 sample から payload・時刻・duration・key/delta を抽出する", () => {
  const trackInfo = makeTrackInfo();
  const chunk = makeChunk({
    sampleCount: 2,
    baseMediaDecodeTime: 1_000_000n,
    sampleDurations: [33_333, 40_000],
    sampleSizes: [3, 2],
    // 1 sample 目は sample_depends_on=2 / non-sync=0、2 sample 目は non-sync=1
    sampleFlags: [0x0200_0000, 0x0101_0000],
    compositionTimeOffsets: [0, 0],
    mdatPayload: new Uint8Array([1, 2, 3, 4, 5]),
  });

  const frames = extractLocmafFrames(chunk, trackInfo);
  assert.lengthOf(frames, 2);
  assert.deepEqual(frames[0]?.data, new Uint8Array([1, 2, 3]));
  assert.deepEqual(frames[1]?.data, new Uint8Array([4, 5]));
  // decode time は base から前の sample の duration を足して進む
  assert.equal(frames[0]?.timestamp, 1_000_000);
  assert.equal(frames[1]?.timestamp, 1_033_333);
  assert.equal(frames[0]?.duration, 33_333);
  assert.equal(frames[1]?.duration, 40_000);
  assert.isTrue(frames[0]?.isKeyFrame);
  assert.isFalse(frames[1]?.isKeyFrame);
  assert.isUndefined(frames[0]?.cenc);
});

test("extractLocmafFrames: composition time offset を加えた presentation time を返す", () => {
  const trackInfo = makeTrackInfo();
  const chunk = makeChunk({
    sampleCount: 2,
    baseMediaDecodeTime: 1_000n,
    sampleDurations: [500, 500],
    sampleSizes: [1, 1],
    sampleFlags: [0x0200_0000, 0x0101_0000],
    // 2 sample 目の decode time は 1,500 であり、CTO -100 で presentation time は 1,400
    compositionTimeOffsets: [0, -100],
    mdatPayload: new Uint8Array([0xaa, 0xbb]),
  });

  const frames = extractLocmafFrames(chunk, trackInfo);
  assert.equal(frames[0]?.timestamp, 1_000);
  assert.equal(frames[1]?.timestamp, 1_400);
});

test("extractLocmafFrames: 音声 sample は flags が 0 でも key とし、timescale を換算する", () => {
  const trackInfo = makeTrackInfo({ isVideo: false, timescale: 48_000 });
  const chunk = makeChunk({
    sampleCount: 2,
    baseMediaDecodeTime: 0n,
    sampleDurations: [1_024, 1_024],
    sampleSizes: [1, 1],
    sampleFlags: [0, 0],
    compositionTimeOffsets: [0, 0],
    mdatPayload: new Uint8Array([0x11, 0x22]),
  });

  const frames = extractLocmafFrames(chunk, trackInfo);
  assert.equal(frames[0]?.timestamp, 0);
  // 1024 / 48000 秒 = 21333.33... マイクロ秒。整数へ切り捨てる
  assert.equal(frames[1]?.timestamp, 21_333);
  assert.equal(frames[0]?.duration, 21_333);
  assert.isTrue(frames[0]?.isKeyFrame);
  assert.isTrue(frames[1]?.isKeyFrame);
});

test("extractLocmafFrames: CENC の per-sample IV と subsample map を sample ごとに取り出す", () => {
  const trackInfo = makeTrackInfo();
  const cenc: LocmafCenc = {
    perSampleIvSize: 8,
    initializationVectors: new Uint8Array([
      0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17,
      0x18,
    ]),
    subsampleMap: {
      counts: [1, 2],
      bytesOfClearData: [4, 4, 4],
      bytesOfProtectedData: [10, 8, 8],
    },
  };
  const chunk = makeChunk({
    sampleCount: 2,
    baseMediaDecodeTime: 0n,
    sampleDurations: [10, 20],
    sampleSizes: [14, 24],
    sampleFlags: [0x0200_0000, 0x0101_0000],
    compositionTimeOffsets: [0, 0],
    cenc,
    mdatPayload: new Uint8Array(38),
  });

  const frames = extractLocmafFrames(chunk, trackInfo);
  assert.equal(frames[0]?.cenc?.perSampleIvSize, 8);
  assert.deepEqual(
    frames[0]?.cenc?.iv,
    new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]),
  );
  assert.deepEqual(frames[0]?.cenc?.subsamples, [{ clearBytes: 4, protectedBytes: 10 }]);
  assert.deepEqual(
    frames[1]?.cenc?.iv,
    new Uint8Array([0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18]),
  );
  assert.deepEqual(frames[1]?.cenc?.subsamples, [
    { clearBytes: 4, protectedBytes: 8 },
    { clearBytes: 4, protectedBytes: 8 },
  ]);
});

test("extractLocmafFrames: per-sample IV を持たない CENC では iv を省略する", () => {
  const trackInfo = makeTrackInfo();
  const chunk = makeChunk({
    sampleCount: 1,
    sampleDurations: [1],
    sampleSizes: [10],
    sampleFlags: [0x0200_0000],
    compositionTimeOffsets: [0],
    cenc: {
      perSampleIvSize: 0,
      initializationVectors: new Uint8Array(0),
      subsampleMap: {
        counts: [1],
        bytesOfClearData: [2],
        bytesOfProtectedData: [8],
      },
    },
    mdatPayload: new Uint8Array(10),
  });

  const frames = extractLocmafFrames(chunk, trackInfo);
  assert.deepEqual(frames[0]?.cenc, {
    perSampleIvSize: 0,
    subsamples: [{ clearBytes: 2, protectedBytes: 8 }],
  });
  assert.isUndefined(frames[0]?.cenc?.iv);
});

test("extractLocmafFrames: sampleCount が 0 なら空配列を返す", () => {
  const frames = extractLocmafFrames(makeChunk({}), makeTrackInfo());
  assert.deepEqual(frames, []);
});

test("extractLocmafFrames: sampleSizes の合計が mdat payload 長と一致しない場合に拒否する", () => {
  const chunk = makeChunk({
    sampleCount: 1,
    sampleDurations: [1],
    sampleSizes: [3],
    sampleFlags: [0x0200_0000],
    compositionTimeOffsets: [0],
    mdatPayload: new Uint8Array(2),
  });
  assert.throws(
    () => extractLocmafFrames(chunk, makeTrackInfo()),
    /sum of sampleSizes 3 does not match mdat payload length 2/,
  );
});

test("extractLocmafFrames: sample 配列の長さが sampleCount と一致しない場合に拒否する", () => {
  const chunk = makeChunk({
    sampleCount: 2,
    sampleDurations: [1],
    sampleSizes: [1, 1],
    sampleFlags: [0, 0],
    compositionTimeOffsets: [0, 0],
    mdatPayload: new Uint8Array(2),
  });
  assert.throws(
    () => extractLocmafFrames(chunk, makeTrackInfo()),
    /sampleDurations: length 1 does not match sampleCount 2/,
  );
});

test("extractLocmafFrames: 不正な CENC metadata を拒否する", () => {
  const trackInfo = makeTrackInfo();
  const badIvLength = makeChunk({
    sampleCount: 1,
    sampleDurations: [1],
    sampleSizes: [1],
    sampleFlags: [0x0200_0000],
    compositionTimeOffsets: [0],
    cenc: {
      perSampleIvSize: 8,
      initializationVectors: new Uint8Array(7),
    },
    mdatPayload: new Uint8Array(1),
  });
  assert.throws(
    () => extractLocmafFrames(badIvLength, trackInfo),
    /initializationVectors: length 7 does not match sampleCount 1 \* perSampleIvSize 8/,
  );

  const badSubsampleCount = makeChunk({
    sampleCount: 1,
    sampleDurations: [1],
    sampleSizes: [1],
    sampleFlags: [0x0200_0000],
    compositionTimeOffsets: [0],
    cenc: {
      perSampleIvSize: 0,
      initializationVectors: new Uint8Array(0),
      subsampleMap: {
        counts: [1],
        bytesOfClearData: [],
        bytesOfProtectedData: [1],
      },
    },
    mdatPayload: new Uint8Array(1),
  });
  assert.throws(
    () => extractLocmafFrames(badSubsampleCount, trackInfo),
    /subsampleMap: clear\/protected byte arrays must have 1 entries, got 0\/1/,
  );
});

test("extractLocmafFrames: 範囲外の CTO を拒否する", () => {
  const chunk = makeChunk({
    sampleCount: 1,
    sampleDurations: [1],
    sampleSizes: [1],
    sampleFlags: [0x0200_0000],
    compositionTimeOffsets: [0x8000_0000],
    mdatPayload: new Uint8Array(1),
  });
  assert.throws(
    () => extractLocmafFrames(chunk, makeTrackInfo()),
    /compositionTimeOffsets\[0\]: expected a signed 32-bit integer/,
  );
});
