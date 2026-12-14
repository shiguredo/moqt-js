/**
 * 音声の復号器のエラー後の復帰 (AudioDecoderRecovery) の単体テスト
 *
 * 復号器のエラーで作り直しを始める条件、作り直し中の入力の遮断、作り直しの失敗の
 * 再試行と打ち切りを、時刻を明示した純粋な状態遷移として検証する。実際の復号器の
 * 作り直しと復号の再開はブラウザの E2E (tests/e2e/media-audio-decoder-recovery.spec.ts)
 * が確かめる。
 */
import { assert, test } from "vite-plus/test";
import {
  AUDIO_DECODER_RECOVERY_MAX_ATTEMPTS,
  AUDIO_DECODER_RECOVERY_RETRY_DELAY_MS,
  AudioDecoderRecovery,
} from "./audioDecoderRecovery";

/**
 * 復帰を始めた世代番号を取り出す
 *
 * 開始する前提の場面で null が返るのは状態遷移の誤りであり、テストの前提が崩れて
 * いるため throw する。以降の検証を null のまま進めない。
 */
function startedGeneration(generation: number | null): number {
  if (generation === null) {
    throw new Error("復号器の復帰が始まりませんでした");
  }
  return generation;
}

test("初期状態は入力を通し、復帰も再試行もしていない", () => {
  const recovery = new AudioDecoderRecovery();

  // 復号器が正常な間は、届いた Object をそのまま復号へ渡せる
  assert.equal(recovery.state, "ready");
  assert.isTrue(recovery.acceptsInput);
  assert.equal(recovery.attemptCount, 0);
  // 正常な間は入力を受けても復帰を始めない
  assert.isNull(recovery.beginAfterInput(1_000));
});

test("エラーは即座に復帰を始め、復帰中は入力を通さない", () => {
  const recovery = new AudioDecoderRecovery();

  const generation = startedGeneration(recovery.beginAfterError(1_000));

  // 復帰の世代番号を返し、呼び出し側はこの世代で作り直しの結果を判定する
  assert.equal(typeof generation, "number");
  assert.equal(recovery.state, "recovering");
  assert.isFalse(recovery.acceptsInput);
  assert.equal(recovery.attemptCount, 1);
  // 復帰中の Object は復号器へ渡さない
  assert.isNull(recovery.beginAfterInput(1_010));
  // 復帰中に届いた別のエラーは、進行中の作り直しに任せる (非同期 reset を重ねない)
  assert.isNull(recovery.beginAfterError(1_020));
  assert.equal(recovery.attemptCount, 1);
});

test("復帰に成功すると入力と即時の復帰を再開する", () => {
  const recovery = new AudioDecoderRecovery();
  const generation = startedGeneration(recovery.beginAfterError(1_000));

  assert.isTrue(recovery.succeeded(generation));

  assert.equal(recovery.state, "ready");
  assert.isTrue(recovery.acceptsInput);
  assert.equal(recovery.attemptCount, 0);
  // 成功のあとの新しいエラーは、待たずに次の復帰を始められる
  assert.isNotNull(recovery.beginAfterError(2_000));
});

test("追い越された世代の成功と失敗は状態を変えない", () => {
  const recovery = new AudioDecoderRecovery();
  const generation = startedGeneration(recovery.beginAfterError(1_000));
  // 購読のやり直しで世代が進んだ (進行中の作り直しの結果は反映しない)
  recovery.reset();

  assert.isFalse(recovery.succeeded(generation));
  assert.equal(recovery.state, "ready");
  assert.equal(recovery.failed(generation, 2_000), "stale");
  assert.equal(recovery.state, "ready");
});

test("復帰の失敗は間隔を置いて再試行し、待機中の入力では間隔前は作り直さない", () => {
  const recovery = new AudioDecoderRecovery();
  const generation = startedGeneration(recovery.beginAfterError(1_000));

  assert.equal(recovery.failed(generation, 1_000), "retry");
  assert.equal(recovery.state, "waiting");
  assert.isFalse(recovery.acceptsInput);
  // 間隔の前は、入力が届いても作り直さない (同じ失敗を連続で繰り返さない)
  assert.isNull(recovery.beginAfterInput(1_000 + AUDIO_DECODER_RECOVERY_RETRY_DELAY_MS - 1));
  assert.equal(recovery.state, "waiting");
  // 間隔を過ぎた入力は次の試行の契機になる
  const retryGeneration = startedGeneration(
    recovery.beginAfterInput(1_000 + AUDIO_DECODER_RECOVERY_RETRY_DELAY_MS),
  );
  assert.notEqual(retryGeneration, generation);
  assert.equal(recovery.state, "recovering");
  assert.equal(recovery.attemptCount, 2);
});

test("遅れて届いたエラーでも間隔と同じ復帰の試行上限を守る", () => {
  const recovery = new AudioDecoderRecovery();
  const generation = startedGeneration(recovery.beginAfterError(1_000));
  recovery.failed(generation, 1_000);

  // 待機中に届いた遅延したエラーでは、間隔を短くしない
  assert.isNull(recovery.beginAfterError(1_200));
  assert.equal(recovery.state, "waiting");
  // 正常に戻る前のエラーで回数を初期化すると無限に復帰し続ける
  const second = startedGeneration(recovery.beginAfterError(1_500));
  assert.equal(recovery.attemptCount, 2);
  assert.equal(recovery.failed(second, 1_500), "retry");
  const third = startedGeneration(recovery.beginAfterError(2_000));
  assert.equal(recovery.failed(third, 2_000), "exhausted");
  assert.isFalse(recovery.succeeded(third), "完了済みの試行で復帰しないこと");
  assert.isFalse(recovery.acceptsInput);
});

test("成功した試行に遅れて失敗が届いても入力を止めない", () => {
  const recovery = new AudioDecoderRecovery();
  const generation = startedGeneration(recovery.beginAfterError(0));
  assert.isTrue(recovery.succeeded(generation));
  assert.equal(recovery.failed(generation, 1_000), "stale");
  assert.isTrue(recovery.acceptsInput);
});

test("失敗が上限に達したら打ち切り、以後は復帰しない", () => {
  const recovery = new AudioDecoderRecovery();
  let generation = startedGeneration(recovery.beginAfterError(0));
  // 上限の 1 回手前までは再試行する
  for (let attempt = 1; attempt < AUDIO_DECODER_RECOVERY_MAX_ATTEMPTS; attempt++) {
    assert.equal(recovery.failed(generation, attempt * 1_000), "retry");
    generation = startedGeneration(
      recovery.beginAfterInput(attempt * 1_000 + AUDIO_DECODER_RECOVERY_RETRY_DELAY_MS),
    );
    assert.equal(recovery.attemptCount, attempt + 1);
  }

  assert.equal(recovery.failed(generation, 10_000), "exhausted");
  assert.equal(recovery.state, "exhausted");
  // 打ち切った後は、エラーでも入力でも作り直さない (失敗のループを止める)
  assert.isFalse(recovery.acceptsInput);
  assert.isNull(recovery.beginAfterError(20_000));
  assert.isNull(recovery.beginAfterInput(20_000));
  assert.equal(recovery.state, "exhausted");
});

test("復帰に成功すると失敗回数が戻り、上限まで数え直す", () => {
  const recovery = new AudioDecoderRecovery();
  let generation = startedGeneration(recovery.beginAfterError(0));
  recovery.failed(generation, 0);
  generation = startedGeneration(recovery.beginAfterInput(AUDIO_DECODER_RECOVERY_RETRY_DELAY_MS));
  assert.isTrue(recovery.succeeded(generation));

  // 成功のあとは、上限まで数え直せる
  generation = startedGeneration(recovery.beginAfterError(0));
  assert.equal(recovery.failed(generation, 0), "retry");
  for (let attempt = 2; attempt < AUDIO_DECODER_RECOVERY_MAX_ATTEMPTS; attempt++) {
    const dueMs = (attempt - 1) * AUDIO_DECODER_RECOVERY_RETRY_DELAY_MS;
    generation = startedGeneration(recovery.beginAfterInput(dueMs));
    assert.equal(recovery.failed(generation, dueMs), "retry");
  }
  generation = startedGeneration(recovery.beginAfterInput(9_000));
  assert.equal(recovery.failed(generation, 9_000), "exhausted");
});

test("購読の終了後は入力を通さず、進行中の作り直しの結果も反映しない", () => {
  const recovery = new AudioDecoderRecovery();
  const generation = startedGeneration(recovery.beginAfterError(1_000));

  recovery.close();

  assert.equal(recovery.state, "closed");
  assert.isFalse(recovery.acceptsInput);
  assert.isFalse(recovery.succeeded(generation));
  assert.equal(recovery.failed(generation, 2_000), "stale");
  // 終了した購読では、新しいエラーも入力を契機にした再試行もしない
  assert.isNull(recovery.beginAfterError(3_000));
  assert.isNull(recovery.beginAfterInput(3_000));
});

test("購読のやり直しは待機も打ち切りも解除して ready に戻す", () => {
  const recovery = new AudioDecoderRecovery();
  const generation = startedGeneration(recovery.beginAfterError(0));
  recovery.failed(generation, 0);
  startedGeneration(recovery.beginAfterInput(AUDIO_DECODER_RECOVERY_RETRY_DELAY_MS));
  recovery.close();

  recovery.reset();

  assert.equal(recovery.state, "ready");
  assert.isTrue(recovery.acceptsInput);
  assert.equal(recovery.attemptCount, 0);
  // 購読のやり直しのあとは、最初のエラーで即座に復帰できる
  assert.isNotNull(recovery.beginAfterError(5_000));
});
