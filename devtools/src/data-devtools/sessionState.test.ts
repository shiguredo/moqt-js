import { test, assert } from "vite-plus/test";
import type { SessionSummary } from "../ake/reader";
import { sessionStateLabel, sessionStateOf } from "./sessionState";

/**
 * 状態判定のテスト用にセッションの概要を作る
 *
 * 状態は open / active / endedAt だけで決まるため、それ以外の値は最小限にする。
 */
function makeSession(overrides: Partial<SessionSummary>): SessionSummary {
  return {
    sessionId: "session-1",
    startedAt: 1_000,
    lastRecordedAt: 2_000,
    endedAt: null,
    statsRows: 0,
    logRows: 0,
    publisherStatus: null,
    subscriberCount: 0,
    connectedSubscriberCount: 0,
    event: "heartbeat",
    open: true,
    active: false,
    ...overrides,
  };
}

test("sessionStateOf: 開いていて接続中なら Live、接続が無ければ Idle にする", () => {
  // 停止後にページのセッションが開いたままでも、配信・購読が接続していなければ
  // Live にしない。Live と Idle を分けることがこの判定の要
  assert.equal(sessionStateOf(makeSession({ open: true, active: true })), "live");
  assert.equal(sessionStateOf(makeSession({ open: true, active: false })), "idle");
});

test("sessionStateOf: 閉じたセッションと終了イベントの無いセッションを区別する", () => {
  // close イベントがあれば Saved、close が無いまま heartbeat が途絶えたら No close event
  assert.equal(sessionStateOf(makeSession({ open: false, endedAt: 2_000 })), "closed");
  assert.equal(sessionStateOf(makeSession({ open: false, endedAt: null })), "inactive");
});

test("sessionStateLabel: 状態ごとの表示名を返す", () => {
  assert.equal(sessionStateLabel("live"), "Live");
  assert.equal(sessionStateLabel("idle"), "Idle");
  assert.equal(sessionStateLabel("closed"), "Saved");
  assert.equal(sessionStateLabel("inactive"), "No close event");
});
