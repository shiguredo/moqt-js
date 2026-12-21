import { assert, test } from "vite-plus/test";
import {
  classifySoakDisturbance,
  SOAK_MAIN_THREAD_STALL_MS,
  SOAK_SEND_LAG_MS,
  SOAK_VIDEO_ARRIVAL_MS,
  type SoakDisturbanceInput,
} from "./soakDisturbance";

/** 静かな回の実測に近い観測値 (2026-12-21 の成功 run より) */
const QUIET: SoakDisturbanceInput = {
  mainThreadStallMs: 22,
  worstSendLagMs: 72,
  videoArrivalP95MaxMs: 234,
};

/** 観測値を作る (指定した値だけを上書きする) */
function observation(overrides: Partial<SoakDisturbanceInput>): SoakDisturbanceInput {
  return { ...QUIET, ...overrides };
}

test("静かな回は乱れと判定しない", () => {
  const result = classifySoakDisturbance(QUIET);
  assert.isFalse(result.hostDisturbed);
  assert.isFalse(result.senderDisturbed);
  assert.isFalse(result.pathDisturbed);
  assert.isFalse(result.disturbed);
});

test("メインスレッドの停止が大きい回はホストの乱れとし、経路の乱れとはしない", () => {
  const result = classifySoakDisturbance(
    observation({ mainThreadStallMs: SOAK_MAIN_THREAD_STALL_MS, videoArrivalP95MaxMs: 1_485 }),
  );
  // ホストの停止で映像の到着も遅れるため、経路の乱れとしては扱わない
  assert.isTrue(result.hostDisturbed);
  assert.isFalse(result.pathDisturbed);
  assert.isTrue(result.disturbed);
});

test("配信側の送信の遅れが大きい回は送信側の乱れとし、経路の乱れとはしない", () => {
  const result = classifySoakDisturbance(
    observation({ worstSendLagMs: SOAK_SEND_LAG_MS, videoArrivalP95MaxMs: 1_485 }),
  );
  assert.isTrue(result.senderDisturbed);
  assert.isFalse(result.pathDisturbed);
  assert.isTrue(result.disturbed);
});

test("音声と別の Track の映像の到着も跳ねた回は経路の乱れと判定する", () => {
  // 2026-12-21 の失敗 run の実測 (音声の受信の遅れ 1271 ms、映像の到着 447 ms、
  // 送信の遅れ 72 ms、メインスレッドの停止 21 ms) と同じ値
  const result = classifySoakDisturbance(
    observation({ videoArrivalP95MaxMs: 447, worstSendLagMs: 72, mainThreadStallMs: 21 }),
  );
  assert.isTrue(result.pathDisturbed);
  assert.isTrue(result.disturbed);
});

test("映像の到着の遅れが観測できない回は経路の乱れと判定しない", () => {
  const result = classifySoakDisturbance(observation({ videoArrivalP95MaxMs: null }));
  assert.isFalse(result.pathDisturbed);
  assert.isFalse(result.disturbed);
});

test("しきい値ちょうどは乱れとみなし、それ未満は乱れとみなさない", () => {
  // ホストの停止
  assert.isFalse(
    classifySoakDisturbance(observation({ mainThreadStallMs: SOAK_MAIN_THREAD_STALL_MS - 1 }))
      .hostDisturbed,
  );
  // 送信側の遅れ
  assert.isFalse(
    classifySoakDisturbance(observation({ worstSendLagMs: SOAK_SEND_LAG_MS - 1 })).senderDisturbed,
  );
  // 経路の遅れ
  assert.isFalse(
    classifySoakDisturbance(observation({ videoArrivalP95MaxMs: SOAK_VIDEO_ARRIVAL_MS - 1 }))
      .pathDisturbed,
  );
});
