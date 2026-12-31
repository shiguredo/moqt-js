/** 合成音源のフレーム長と値が、サンプルレートに追従することを確かめる。 */
import { test, assert } from "vite-plus/test";
import { frameAt } from "./playout-audio-input.mjs";

test("合成音源のフレームはサンプルレートに応じた長さを持つ", () => {
  for (const rate of [44100, 48000]) {
    // 50 fps の 1 フレーム分を、サンプルレートから丸めて作る。
    const frame = frameAt(0, rate, 170, "sine");
    assert.equal(frame.length, Math.round(rate / 50));
    assert.ok(
      frame.every((sample) => Number.isFinite(sample)),
      "有限のサンプルだけを返すこと",
    );
    assert.ok(Math.max(...frame) > 0.2, "無音ではなく実信号を返すこと");
  }
});
