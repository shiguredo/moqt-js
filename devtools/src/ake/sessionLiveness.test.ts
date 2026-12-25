import { test, assert } from "vite-plus/test";
import { isSessionOpen, liveSessionIdsFromLocks, type SessionLiveness } from "./sessionLiveness";

/** 生存判定のテスト用に値を組み立てる */
function makeLiveness(lockSupported: boolean, liveSessionIds: readonly string[]): SessionLiveness {
  return { lockSupported, liveSessionIds: new Set(liveSessionIds) };
}

test("liveSessionIdsFromLocks: セッションのロックの名前から ID を取り出す", () => {
  // 同じオリジンのほかの機能もロックを使うため、接頭辞が一致するロックだけを拾い、
  // 接頭辞より後ろをセッション ID として扱う
  const ids = liveSessionIdsFromLocks([
    { name: "moqt-devtools-session:session-a" },
    { name: "moqt-devtools-session:session-b" },
    { name: "another-feature-lock" },
    {},
  ]);

  assert.deepEqual([...ids].sort(), ["session-a", "session-b"]);
});

test("isSessionOpen: close イベントがあればロックを保持していても閉じている", () => {
  // 停止猶予で close を書いたセッションは、ページが生きてロックを保持していても閉じている
  assert.isFalse(
    isSessionOpen("session-1", "close", 1_000, makeLiveness(true, ["session-1"]), 2_000),
  );
});

test("isSessionOpen: Web Lock を保持していれば古い heartbeat でも開いているとみなす", () => {
  // 背景タブでは heartbeat のタイマーが間引かれる。ロックを保持していればページは
  // 生きているので、最後の heartbeat が古くても Interrupted にしない
  assert.isTrue(
    isSessionOpen("session-1", "heartbeat", 1_000, makeLiveness(true, ["session-1"]), 200_000),
  );
});

test("isSessionOpen: ロックが無いセッションは heartbeat の鮮度で判定する", () => {
  // Web Locks が使える環境ではロックの無い旧いセッションを 15 秒で閉じる。
  // Web Locks が使えない環境では背景タブのタイマー間引きを考慮して 90 秒猶予する
  const withLocks = makeLiveness(true, []);
  const withoutLocks = makeLiveness(false, []);

  assert.isTrue(isSessionOpen("session-1", "heartbeat", 1_000, withLocks, 10_000));
  assert.isFalse(isSessionOpen("session-1", "heartbeat", 1_000, withLocks, 20_000));
  assert.isTrue(isSessionOpen("session-1", "heartbeat", 1_000, withoutLocks, 60_000));
  assert.isFalse(isSessionOpen("session-1", "heartbeat", 1_000, withoutLocks, 100_000));
});
