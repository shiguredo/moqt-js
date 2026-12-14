/** 初回の表示判定を、復号順序、Group 境界、送受の時計のずれに依存させない。 */
import { test, fc } from "@fast-check/vitest";
import { assert } from "vite-plus/test";
import { CatchUpGate } from "../catchUpGate";
import { MAX_PLAYOUT_DELAY_MS } from "./timeline";
import { VideoDecodeInputs, type VideoDecodeInput } from "./videoPlayoutSession";

test.prop([
  fc.integer({ min: 1, max: 100 }),
  fc.integer({ min: 1, max: 30 }),
  fc.integer({ min: 0, max: 1_900_000_000_000_000 }),
  fc.integer({ min: 1, max: 250_000 }),
  fc.shuffledSubarray(
    Array.from({ length: 101 }, (_, index) => index),
    { minLength: 101 },
  ),
])(
  "復号がどの順で終わっても履歴の全数を除き、ライブ映像の末尾から表示可能な範囲を残す",
  (historyLength, groupLength, originMicros, stepMicros, outputOrder) => {
    const gate = new CatchUpGate();
    const inputs = new VideoDecodeInputs(outputOrder.length);
    const admit = (input: VideoDecodeInput | null) => gate.evaluate(input?.location ?? null);
    const location = (index: number) => ({
      group: BigInt(Math.floor(index / groupLength)),
      object: BigInt(index % groupLength),
    });
    const timestamp = (index: number) => originMicros + index * stepMicros;
    gate.setBoundary(location(historyLength - 1));
    for (let index = 0; index < outputOrder.length; index++) {
      inputs.remember(timestamp(index), { timestampKind: "wallClock", location: location(index) });
    }

    // 出力順を入れ替えても、境界直後の古いフレームが後から表示されてはならない。
    // 温存する枚数は、末尾を含めて表示の遅れの上限に収まる枚数とライブ映像の枚数の小さい方。
    const windowLength = 1 + Math.floor((MAX_PLAYOUT_DELAY_MS * 1_000) / stepMicros);
    const firstVisible = Math.max(historyLength, outputOrder.length - windowLength);
    for (const index of outputOrder) {
      const result = inputs.takeForPlayout(timestamp(index), admit);
      if (index < historyLength) assert.equal(result.status, "notAdmitted");
      else if (index < firstVisible) assert.equal(result.status, "late");
      else assert.equal(result.status, "admitted");
    }
    assert.equal(inputs.size, 0);
    assert.isTrue(gate.catchUpCompleted);
  },
);
