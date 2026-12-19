/**
 * LOCMAF Publisher のサンプル送信ヘルパーのテスト
 *
 * 1 sample を LOCMAF Object にし、full と delta の切り替え、Group をまたぐ
 * decode time と sequence number の引き継ぎ、失敗時に状態を変更しないことを
 * 確認する。
 */

import { test, assert } from "vite-plus/test";
import { LOCMAF } from "moqt-js";
import type { CmafTrackInfo } from "../../../src/locmaf/index.ts";
import {
  decryptCencSample,
  importCencEncryptionKey,
  importCencKey,
} from "../../../src/cenc/index.ts";
import {
  createLocmafMediaEncoderState,
  encodeLocmafMediaSample,
  encryptLocmafSample,
  resolveLocmafAudioDefaultDuration,
  resolveLocmafVideoDefaultDuration,
} from "./locmafPublisher";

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

/** テスト用の 1 sample */
function sample(
  type: "key" | "delta",
  timestamp: number,
  duration: number,
): { data: Uint8Array; type: "key" | "delta"; timestamp: number; duration: number } {
  return { data: new Uint8Array([1, 2, 3, 4]), type, timestamp, duration };
}

test("encodeLocmafMediaSample sends the group head as a full object", () => {
  const trackInfo = videoTrackInfo();
  const state = createLocmafMediaEncoderState();
  const first = encodeLocmafMediaSample(
    state,
    sample("key", 0, 33_333),
    { trackInfo, defaultDuration: 33_333 },
    true,
  );
  const decoded = LOCMAF.decodeObject(first.payload, new LOCMAF.GroupState(), trackInfo);
  assert.equal(decoded.object.kind, "chunk");
  if (decoded.object.kind === "chunk") {
    assert.equal(decoded.object.header.kind, "full");
    assert.deepEqual(Array.from(decoded.object.mdatPayload), [1, 2, 3, 4]);
  }
  assert.equal(decoded.chunk?.sampleFlags[0], 0x0200_0000);
  assert.equal(decoded.chunk?.baseMediaDecodeTime, 0n);
  assert.equal(decoded.chunk?.sequenceNumber, 0);

  // 元の状態は変更せず、次の状態を返す
  assert.equal(state.timing.sequenceNumber, 0);
  assert.equal(first.nextState.timing.sequenceNumber, 1);
  assert.equal(first.nextState.timing.nextDecodeTime, 33_333);
});

test("encodeLocmafMediaSample sends the rest of the group as delta objects", () => {
  const trackInfo = videoTrackInfo();
  let state = createLocmafMediaEncoderState();
  const key = encodeLocmafMediaSample(
    state,
    sample("key", 0, 33_333),
    { trackInfo, defaultDuration: 33_333 },
    true,
  );
  state = key.nextState;
  const delta = encodeLocmafMediaSample(
    state,
    sample("delta", 66_666, 33_333),
    { trackInfo, defaultDuration: 33_333 },
    false,
  );
  const decoded = LOCMAF.decodeObject(delta.payload, state.groupState, trackInfo);
  assert.equal(decoded.object.kind, "chunk");
  if (decoded.object.kind === "chunk") {
    assert.equal(decoded.object.header.kind, "delta");
  }
  assert.deepEqual(decoded.chunk?.compositionTimeOffsets, [33_333]);
  assert.equal(decoded.chunk?.baseMediaDecodeTime, 33_333n);
  assert.equal(decoded.chunk?.sequenceNumber, 1);
});

test("encodeLocmafMediaSample keeps decode time when a new group starts", () => {
  const trackInfo = videoTrackInfo();
  let state = createLocmafMediaEncoderState();
  for (const [index, timestamp] of [0, 33_333].entries()) {
    const encoded = encodeLocmafMediaSample(
      state,
      sample(index === 0 ? "key" : "delta", timestamp, 33_333),
      { trackInfo, defaultDuration: 33_333 },
      index === 0,
    );
    state = encoded.nextState;
  }
  // 3 サンプル目から新しい Group を始める。Group が変わっても BMDT と
  // sequence number は track の時刻を引き継ぐ。
  const nextGroup = encodeLocmafMediaSample(
    state,
    sample("key", 66_666, 33_333),
    { trackInfo, defaultDuration: 33_333 },
    true,
  );
  const decoded = LOCMAF.decodeObject(nextGroup.payload, state.groupState, trackInfo);
  assert.equal(decoded.object.kind, "chunk");
  if (decoded.object.kind === "chunk") {
    assert.equal(decoded.object.header.kind, "full");
  }
  assert.equal(decoded.chunk?.baseMediaDecodeTime, 66_666n);
  assert.equal(decoded.chunk?.sequenceNumber, 2);
});

// Publisher は sample ごとに乱数 IV を生成して AES-128-CTR で暗号化し、その IV を
// LOCMAF chunk の cenc に載せる。暗号文は元の平文と異なり、同じ KID / Key で復号すると
// 平文へ戻ることを固定する。
test("encryptLocmafSample: per-sample IV を付けて暗号化し、復号で平文に戻せる", async () => {
  const keyBytes = Uint8Array.from({ length: 16 }, (_, index) => index + 1);
  const plaintext = Uint8Array.of(0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff);
  const encryptionKey = await importCencEncryptionKey(keyBytes);
  const decryptionKey = await importCencKey(keyBytes);

  for (const ivSize of [8, 16] as const) {
    const encrypted = await encryptLocmafSample(encryptionKey, ivSize, plaintext);
    assert.equal(encrypted.cenc.iv.length, ivSize);
    assert.equal(encrypted.data.length, plaintext.length);
    assert.notDeepEqual(Array.from(encrypted.data), Array.from(plaintext));
    const decrypted = await decryptCencSample(decryptionKey, encrypted.data, encrypted.cenc.iv);
    assert.deepEqual(Array.from(decrypted), Array.from(plaintext));
  }
});

// subsample を渡すと、clear 範囲を平文のまま残し、protected 範囲だけを暗号化し、
// LOCMAF chunk に載せる subsample map を返す。
test("encryptLocmafSample: subsample の clear 範囲を残し、subsample map を返す", async () => {
  const keyBytes = Uint8Array.from({ length: 16 }, (_, index) => index + 1);
  const plaintext = Uint8Array.from({ length: 32 }, (_, index) => index);
  const encryptionKey = await importCencEncryptionKey(keyBytes);
  const decryptionKey = await importCencKey(keyBytes);
  const subsamples = [
    { clearBytes: 4, protectedBytes: 12 },
    { clearBytes: 0, protectedBytes: 16 },
  ];
  const encrypted = await encryptLocmafSample(encryptionKey, 8, plaintext, subsamples);
  assert.deepEqual(Array.from(encrypted.data.subarray(0, 4)), [0, 1, 2, 3]);
  assert.deepEqual(encrypted.cenc.subsampleMap, {
    counts: [2],
    bytesOfClearData: [4, 0],
    bytesOfProtectedData: [12, 16],
  });
  const decrypted = await decryptCencSample(
    decryptionKey,
    encrypted.data,
    encrypted.cenc.iv,
    subsamples,
  );
  assert.deepEqual(Array.from(decrypted), Array.from(plaintext));
});

// 空の subsample 一覧は full-sample 暗号化として扱い、counts: [0] の map を付けない。
test("encryptLocmafSample: 空の subsample 一覧は full-sample として暗号化する", async () => {
  const keyBytes = Uint8Array.from({ length: 16 }, (_, index) => index + 1);
  const plaintext = Uint8Array.from({ length: 32 }, (_, index) => index);
  const encryptionKey = await importCencEncryptionKey(keyBytes);
  const decryptionKey = await importCencKey(keyBytes);
  const encrypted = await encryptLocmafSample(encryptionKey, 16, plaintext, []);
  assert.isUndefined(encrypted.cenc.subsampleMap);
  const decrypted = await decryptCencSample(decryptionKey, encrypted.data, encrypted.cenc.iv);
  assert.deepEqual(Array.from(decrypted), Array.from(plaintext));
});

test("encodeLocmafMediaSample sends audio with zero sample flags", () => {
  const trackInfo = audioTrackInfo();
  const state = createLocmafMediaEncoderState();
  const encoded = encodeLocmafMediaSample(
    state,
    sample("key", 48_000, 20_000),
    { trackInfo, defaultDuration: 20_000 },
    true,
  );
  const decoded = LOCMAF.decodeObject(encoded.payload, new LOCMAF.GroupState(), trackInfo);
  assert.deepEqual(decoded.chunk?.sampleFlags, [0]);
  assert.equal(decoded.chunk?.sequenceNumber, 0);
});

test("encodeLocmafMediaSample leaves the state unchanged when encoding fails", () => {
  const trackInfo = videoTrackInfo();
  const state = createLocmafMediaEncoderState();
  // 参照が無い状態で delta を要求すると、encodeDeltaObject が LocmafError を投げる。
  assert.throws(
    () =>
      encodeLocmafMediaSample(
        state,
        sample("delta", 0, 33_333),
        { trackInfo, defaultDuration: 33_333 },
        false,
      ),
    /requires a preceding full header/,
  );
  // 失敗した呼び出しは状態を進めない
  assert.equal(state.timing.sequenceNumber, 0);
  assert.equal(state.timing.nextDecodeTime, 0);
  assert.isFalse(state.groupState.hasReference());
});

test("resolveLocmafVideoDefaultDuration converts fps to microseconds", () => {
  // 30 fps は 33333.33 マイクロ秒を四捨五入する
  assert.equal(resolveLocmafVideoDefaultDuration(30), 33_333);
  assert.equal(resolveLocmafVideoDefaultDuration(60), 16_667);
  // 極端に遅いフレームレートでも 0 にはしない
  assert.equal(resolveLocmafVideoDefaultDuration(0.5), 2_000_000);
  assert.throws(
    () => resolveLocmafVideoDefaultDuration(0),
    /invalid framerate: expected a finite number > 0, got 0/,
  );
  assert.throws(
    () => resolveLocmafVideoDefaultDuration(Number.NaN),
    /invalid framerate: expected a finite number > 0, got NaN/,
  );
});

test("resolveLocmafAudioDefaultDuration uses Opus and AAC-LC frame durations", () => {
  assert.equal(resolveLocmafAudioDefaultDuration("opus", 48_000), 20_000);
  // AAC-LC は 1024 サンプル / 48000 Hz = 21333.33 マイクロ秒
  assert.equal(resolveLocmafAudioDefaultDuration("aac", 48_000), 21_333);
  assert.equal(resolveLocmafAudioDefaultDuration("aac", 16_000), 64_000);
  assert.throws(
    () => resolveLocmafAudioDefaultDuration("opus", 0),
    /invalid sampleRate: expected a finite number > 0, got 0/,
  );
});
