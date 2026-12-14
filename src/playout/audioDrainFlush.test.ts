/**
 * 停止時の復号待ちの計数 (AudioDrainFlush) の単体テスト
 *
 * 復号へ渡す直前に採番した通し番号と、投入順に届く復号の出力を対応させ、停止ごとの
 * flush 分だけを数えることを、純粋なイベント列で検証する。未提出の flush 分を待つかは
 * 呼び出し側がゲッターを組み合わせて決めるため、ここでは計数そのものを固定する。
 */
import { assert, test } from "vite-plus/test";
import { AudioDrainFlush } from "./audioDrainFlush";

test("購読の開始で通し番号と停止ごとの計数を初期化する", () => {
  const drain = new AudioDrainFlush();
  // 通し番号は 0 から採番し、出力の対応に使う
  assert.equal(drain.noteSubmit(false), 0);
  assert.equal(drain.noteSubmit(false), 1);
  // 停止していないため、待つ flush 分は無い
  assert.isTrue(drain.isFlushSettled);
  assert.equal(drain.remainingFlushedObjects, 0);

  drain.reset();

  // 購読を始め直したら通し番号も 0 から採番し直す
  assert.equal(drain.noteSubmit(false), 0);
  assert.equal(drain.unsubmittedFlushedObjects, 0);
  assert.isTrue(drain.isFlushSettled);
  assert.equal(drain.remainingFlushedObjects, 0);
});

test("停止の外で flush として採番した分は、その停止の待ちに含めない", () => {
  const drain = new AudioDrainFlush();
  // 停止が始まる前の flushed の採番は、どの停止の flush でもない
  drain.noteSubmit(true);
  drain.beginStop();

  assert.equal(drain.unsubmittedFlushedObjects, 0);
  assert.equal(drain.pendingFlushedObjects, 0);
  assert.isTrue(drain.isFlushSettled);
  assert.equal(drain.remainingFlushedObjects, 0);
});

test("復号へ渡す前の flush 分は未提出として数え、isFlushSettled には含めない", () => {
  const drain = new AudioDrainFlush();
  drain.beginStop();
  drain.setFlushedObjects(3);

  // flush したが、まだ復号へ渡っていない
  assert.equal(drain.unsubmittedFlushedObjects, 3);
  assert.equal(drain.pendingFlushedObjects, 0);
  assert.equal(drain.remainingFlushedObjects, 3);
  // SDK のように投入済みだけを待つ呼び出し側は、この時点で待ち終えたと判断できる
  assert.isTrue(drain.isFlushSettled);
});

test("flush 分を復号へ渡したら未提出が減り、出力が投入順に届くまで待つ", () => {
  const drain = new AudioDrainFlush();
  drain.beginStop();
  drain.setFlushedObjects(3);

  // 停止前の投入 (flushed ではない) を先に採番し、その出力が届く。
  // 停止前の出力では flush 分の待ちを減らさない
  drain.noteSubmit(false);
  drain.noteOutput();
  assert.equal(drain.pendingFlushedObjects, 0);

  // flush 分を復号へ渡す。採番は復号へ渡す直前に同期で行う
  drain.noteSubmit(true);
  drain.noteSubmit(true);
  drain.noteSubmit(true);
  assert.equal(drain.unsubmittedFlushedObjects, 0);
  assert.equal(drain.pendingFlushedObjects, 3);
  assert.isFalse(drain.isFlushSettled);

  // 出力は投入順に 1 つずつ届く
  drain.noteOutput();
  assert.equal(drain.pendingFlushedObjects, 2);
  assert.isFalse(drain.isFlushSettled);
  assert.equal(drain.remainingFlushedObjects, 2);

  drain.noteOutput();
  drain.noteOutput();
  assert.equal(drain.pendingFlushedObjects, 0);
  assert.isTrue(drain.isFlushSettled);
  assert.equal(drain.remainingFlushedObjects, 0);
});

test("復号器を作り直したら、未出力の通番を捨てて数え直す", () => {
  const drain = new AudioDrainFlush();
  // 復号器へ渡したが、出力が届いていない音の通番が残っている
  drain.noteSubmit(false);
  drain.noteSubmit(false);
  assert.equal(drain.pendingOutputs, 2);

  // 復号器を作り直すと、作り直す前の出力は届かない
  drain.discardOutputs();
  assert.equal(drain.pendingOutputs, 0);

  // 作り直した復号器へ渡した音は、新しい通番として数え直す
  drain.noteSubmit(false);
  assert.equal(drain.pendingOutputs, 1);
  drain.noteOutput();
  assert.equal(drain.pendingOutputs, 0);
});

test("復号器が未到着の出力を捨てたら、待ちを外して未復号の flush 分に数える", () => {
  const drain = new AudioDrainFlush();
  drain.beginStop();
  drain.setFlushedObjects(2);
  drain.noteSubmit(true);
  drain.noteSubmit(true);
  assert.isFalse(drain.isFlushSettled);

  drain.discardOutputs();

  // 捨てた flush 分では待ち続けない
  assert.isTrue(drain.isFlushSettled);
  assert.equal(drain.pendingFlushedObjects, 0);
  assert.equal(drain.remainingFlushedObjects, 2);
  // 捨てたあとに古い出力が届いても、未復号の件数は変わらない
  drain.noteOutput();
  assert.isTrue(drain.isFlushSettled);
  assert.equal(drain.remainingFlushedObjects, 2);
});

test("未提出・未着・破棄を合わせて remainingFlushedObjects に数える", () => {
  const drain = new AudioDrainFlush();
  drain.beginStop();
  drain.setFlushedObjects(4);
  drain.noteSubmit(true);
  drain.noteSubmit(true);
  // 2 件は復号へ渡り、2 件はまだ渡っていない。渡った 2 件の出力は捨てられた
  drain.discardOutputs();

  assert.equal(drain.unsubmittedFlushedObjects, 2);
  assert.equal(drain.remainingFlushedObjects, 4);

  // 未提出の 2 件が後から復号へ渡っても、捨てた 2 件は残る
  drain.noteSubmit(true);
  drain.noteSubmit(true);
  assert.equal(drain.unsubmittedFlushedObjects, 0);
  assert.isFalse(drain.isFlushSettled);

  drain.noteOutput();
  drain.noteOutput();
  assert.isTrue(drain.isFlushSettled);
  assert.equal(drain.remainingFlushedObjects, 2);
});

test("前の停止の flush 分は次の停止の待ちに含めない", () => {
  const drain = new AudioDrainFlush();
  // 停止 1: flush した 1 件が復号へ渡るが、出力が届かないまま停止が終わる
  drain.beginStop();
  drain.setFlushedObjects(1);
  drain.noteSubmit(true);
  assert.isFalse(drain.isFlushSettled);

  // 停止 2: flush は 0 件。前の停止の通し番号は境界より前なので待たない
  drain.beginStop();
  drain.setFlushedObjects(0);
  assert.isTrue(drain.isFlushSettled);
  assert.equal(drain.remainingFlushedObjects, 0);

  // 停止 1 の出力が遅れて届いても、対応がずれず停止 2 の待ちも増えない
  drain.noteOutput();
  assert.isTrue(drain.isFlushSettled);
  assert.equal(drain.remainingFlushedObjects, 0);
});

test("停止の開始は前回の停止の未提出分も今の停止へ持ち越さない", () => {
  const drain = new AudioDrainFlush();
  // 停止 1 で 2 件 flush したが、1 件だけ復号へ渡ったまま停止が終わる
  drain.beginStop();
  drain.setFlushedObjects(2);
  drain.noteSubmit(true);
  assert.equal(drain.unsubmittedFlushedObjects, 1);

  // 停止 2 の計数は停止 2 の flush 分だけで始まる
  drain.beginStop();
  assert.equal(drain.unsubmittedFlushedObjects, 0);
  assert.equal(drain.remainingFlushedObjects, 0);
});
