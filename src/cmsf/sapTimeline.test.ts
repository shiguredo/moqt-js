/**
 * SAP Type timeline のデコードのテスト
 *
 * draft-ietf-moq-cmsf-02 §3.8.1: index reference は L、data は [SAP type, timeMs] の
 * 2 整数で、Group の先頭 Object (objectId 0) の SAP type は 1 か 2 である。
 */

import { test, assert } from "vite-plus/test";
import { decodeCmsfSapTimeline } from "./index";

/**
 * 任意の JSON 値を UTF-8 バイト列にする
 */
function rawJsonBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

test("decodeCmsfSapTimeline decodes verified Location and data records", () => {
  const entries = decodeCmsfSapTimeline(
    rawJsonBytes([
      { L: [0, 0], data: [2, 0] },
      { L: [0, 60], data: [2, 2000] },
      { L: [1, 0], data: [1, 4000] },
      { L: [1, 60], data: [3, 6000] },
      { L: [2, 30], data: [0, 8000] },
    ]),
  );
  assert.deepStrictEqual(entries, [
    { location: [0n, 0n], sapType: 2, timeMs: 0 },
    { location: [0n, 60n], sapType: 2, timeMs: 2000 },
    { location: [1n, 0n], sapType: 1, timeMs: 4000 },
    { location: [1n, 60n], sapType: 3, timeMs: 6000 },
    { location: [2n, 30n], sapType: 0, timeMs: 8000 },
  ]);
});

test("decodeCmsfSapTimeline rejects records whose index reference is not L", () => {
  // §3.8.1: index reference は L でなければならない
  assert.throws(
    () => decodeCmsfSapTimeline(rawJsonBytes([{ T: 1000, data: [2, 0] }])),
    /invalid CMSF SAP timeline entry at index 0: index reference must be 'L' per §3\.8\.1/,
  );
  assert.throws(
    () => decodeCmsfSapTimeline(rawJsonBytes([{ M: 0, data: [2, 0] }])),
    /invalid CMSF SAP timeline entry at index 0: index reference must be 'L' per §3\.8\.1/,
  );
});

test("decodeCmsfSapTimeline rejects a malformed data array", () => {
  // §3.8.1: data は 2 整数の配列でなければならない
  assert.throws(
    () => decodeCmsfSapTimeline(rawJsonBytes([{ L: [0, 0], data: [2] }])),
    /data must be an array of two integers per §3\.8\.1/,
  );
  assert.throws(
    () => decodeCmsfSapTimeline(rawJsonBytes([{ L: [0, 0], data: "2,0" }])),
    /data must be an array of two integers per §3\.8\.1/,
  );
});

test("decodeCmsfSapTimeline rejects an invalid SAP type or time", () => {
  // §3.8.1: SAP type は 0〜3 の整数
  assert.throws(
    () => decodeCmsfSapTimeline(rawJsonBytes([{ L: [0, 0], data: [4, 0] }])),
    /SAP type must be an integer from 0 to 3 per §3\.8\.1, got 4/,
  );
  assert.throws(
    () => decodeCmsfSapTimeline(rawJsonBytes([{ L: [0, 0], data: [1.5, 0] }])),
    /SAP type must be an integer from 0 to 3 per §3\.8\.1, got 1.5/,
  );
  assert.throws(
    () => decodeCmsfSapTimeline(rawJsonBytes([{ L: [0, 0], data: ["2", 0] }])),
    /SAP type must be an integer from 0 to 3 per §3\.8\.1, got string/,
  );
  // §3.8.1: time はミリ秒の整数
  assert.throws(
    () => decodeCmsfSapTimeline(rawJsonBytes([{ L: [0, 0], data: [2, 1.5] }])),
    /time must be an integer number of milliseconds per §3\.8\.1, got 1\.5/,
  );
  assert.throws(
    () => decodeCmsfSapTimeline(rawJsonBytes([{ L: [0, 0], data: [2, "0"] }])),
    /time must be an integer number of milliseconds per §3\.8\.1, got string/,
  );
});

test("decodeCmsfSapTimeline requires SAP type 1 or 2 at the first Object of a Group", () => {
  // §3.8.1: Group の先頭 Object (objectId 0) は SAP type 1 か 2
  assert.throws(
    () => decodeCmsfSapTimeline(rawJsonBytes([{ L: [0, 0], data: [0, 0] }])),
    /the first Object in a Group must have SAP type 1 or 2 per §3\.8\.1, got 0/,
  );
  assert.throws(
    () => decodeCmsfSapTimeline(rawJsonBytes([{ L: [0, 0], data: [3, 0] }])),
    /the first Object in a Group must have SAP type 1 or 2 per §3\.8\.1, got 3/,
  );
  // objectId が 0 でなければ type 0 / 3 も受理する
  assert.deepStrictEqual(decodeCmsfSapTimeline(rawJsonBytes([{ L: [0, 1], data: [0, 0] }])), [
    { location: [0n, 1n], sapType: 0, timeMs: 0 },
  ]);
});
