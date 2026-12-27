/**
 * LOCMAF 購読側の track 状態のテスト
 *
 * 受信した Object payload を順に処理し、full / delta の参照状態を保持したまま
 * canonical CMAF chunk を返すことを確認する。
 */

import { test, assert } from "vite-plus/test";
import {
  GroupState,
  LocmafTrackReceiver,
  buildLocmafChunkFromSample,
  createLocmafSampleTimingState,
  encodeDeltaObject,
  encodeFullObject,
  encodeObject,
  type CmafTrackInfo,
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

/** テスト用の 1 sample を作る */
function sample(type: "key" | "delta", timestamp: number): LocmafSampleInput {
  return {
    data: new Uint8Array([0xaa, 0xbb, 0xcc]),
    type,
    timestamp,
    duration: 33_333,
  };
}

/**
 * full header とそれに続く delta header の Object payload を作る
 */
function makeFullAndDelta(trackInfo: CmafTrackInfo): {
  fullPayload: Uint8Array;
  deltaPayload: Uint8Array;
  fullChunk: ReturnType<typeof buildLocmafChunkFromSample>["chunk"];
  deltaChunk: ReturnType<typeof buildLocmafChunkFromSample>["chunk"];
} {
  const first = buildLocmafChunkFromSample(sample("key", 0), createLocmafSampleTimingState(), {
    trackInfo,
    defaultDuration: 33_333,
  });
  const full = encodeFullObject(first.chunk, new GroupState(), trackInfo);
  const second = buildLocmafChunkFromSample(sample("delta", 33_333), first.nextState, {
    trackInfo,
    defaultDuration: 33_333,
  });
  const delta = encodeDeltaObject(second.chunk, full.nextState, trackInfo);
  return {
    fullPayload: encodeObject(full.object),
    deltaPayload: encodeObject(delta.object),
    fullChunk: first.chunk,
    deltaChunk: second.chunk,
  };
}

test("LocmafTrackReceiver returns canonical CMAF chunks for full and delta Objects", () => {
  const trackInfo = videoTrackInfo();
  const { fullPayload, deltaPayload, fullChunk, deltaChunk } = makeFullAndDelta(trackInfo);
  const receiver = new LocmafTrackReceiver(trackInfo);

  const first = receiver.receive(fullPayload);
  assert.equal(first.object.kind, "chunk");
  if (first.object.kind !== "chunk") return;
  assert.equal(first.object.header.kind, "full");
  assert.deepEqual(first.chunk, fullChunk);
  assert.isNotNull(first.canonicalChunk);
  if (first.canonicalChunk === null) return;
  // canonical CMAF chunk は moof box から始まる
  assert.equal(new TextDecoder().decode(first.canonicalChunk.subarray(4, 8)), "moof");

  const second = receiver.receive(deltaPayload);
  assert.equal(second.object.kind, "chunk");
  if (second.object.kind !== "chunk") return;
  assert.equal(second.object.header.kind, "delta");
  assert.deepEqual(second.chunk, deltaChunk);
  assert.isNotNull(second.canonicalChunk);
});

test("LocmafTrackReceiver keeps its reference state after a failed object", () => {
  const trackInfo = videoTrackInfo();
  const { fullPayload, deltaPayload } = makeFullAndDelta(trackInfo);
  const receiver = new LocmafTrackReceiver(trackInfo);
  receiver.receive(fullPayload);

  // 壊れた Object は ProtocolViolationError になり、直前の full header の参照を残す
  assert.throws(() => receiver.receive(new Uint8Array([0xff])));
  const second = receiver.receive(deltaPayload);
  assert.equal(second.object.kind, "chunk");
  if (second.object.kind !== "chunk") return;
  assert.equal(second.object.header.kind, "delta");
});

test("LocmafTrackReceiver keeps rawBoxes bytes, clears its reference state, and recovers on a full header", () => {
  const trackInfo = videoTrackInfo();
  const { fullPayload, deltaPayload } = makeFullAndDelta(trackInfo);
  const receiver = new LocmafTrackReceiver(trackInfo);
  receiver.receive(fullPayload);

  // reset の後に delta header を渡すと、参照が無いため失敗する
  receiver.reset();
  assert.throws(() => receiver.receive(deltaPayload));
  // 同じ full header からやり直せる
  receiver.receive(fullPayload);

  // rawBoxes は chunk を返さず、参照状態を破棄する
  const rawBoxesBytes = new Uint8Array([0x00, 0x00, 0x00, 0x08, 0x66, 0x72, 0x65, 0x65]);
  const rawBoxesPayload = encodeObject({
    kind: "rawBoxes",
    rawBoxes: rawBoxesBytes,
  });
  const raw = receiver.receive(rawBoxesPayload);
  assert.equal(raw.object.kind, "rawBoxes");
  assert.isNull(raw.chunk);
  assert.isNull(raw.canonicalChunk);
  // rawBoxes は chunk に変換せず、受け取った box 列の bytes そのものを保持する (§9.4)
  if (raw.object.kind === "rawBoxes") {
    assert.deepEqual(raw.object.rawBoxes, rawBoxesBytes);
  }
  // rawBoxes の直後の delta header は参照状態が無いため適用されない
  assert.throws(() => receiver.receive(deltaPayload));
  // 次の full header から復帰できる
  const recovered = receiver.receive(fullPayload);
  assert.equal(recovered.object.kind, "chunk");
  if (recovered.object.kind === "chunk") {
    assert.equal(recovered.object.header.kind, "full");
  }
  assert.isNotNull(recovered.chunk);
});

test("LocmafTrackReceiver rejects invalid track information at construction", () => {
  // timescale 0 は再構成に使えないため、購読を始める前に拒否する
  const invalidTrackInfo: CmafTrackInfo = { ...videoTrackInfo(), timescale: 0 };
  assert.throws(() => new LocmafTrackReceiver(invalidTrackInfo), /timescale/);
});
