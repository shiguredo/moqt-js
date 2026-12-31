/** 出力経路の遅延計算が、検出フレームと再生開始時刻から正しく求めることを確かめる。 */
import { test, assert } from "vite-plus/test";
import { outputPathDelayMs } from "./playout-output-path.mjs";

test("検出フレームと再生開始時刻から遅延を求める", () => {
  // 48 kHz で開始 0.25 秒、フレーム 14400 は 0.3 秒なので 50 ms 遅れる。
  assert.closeTo(
    outputPathDelayMs({ frame: 14400, sampleRate: 48000, startSeconds: 0.25 }),
    50,
    1e-9,
  );
  // 44.1 kHz でもサンプル数と秒数の関係を保ち、サンプルレートを取り違えない。
  assert.closeTo(outputPathDelayMs({ frame: 4410, sampleRate: 44100, startSeconds: 0.1 }), 0, 1e-9);
  // 予約より前に検出した場合は負の遅延として残す。
  assert.closeTo(
    outputPathDelayMs({ frame: 4800, sampleRate: 48000, startSeconds: 0.25 }),
    -150,
    1e-9,
  );
});
