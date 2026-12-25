import type { SessionSummary } from "../ake/reader";

/**
 * Session History のセッション状態
 *
 * 一覧と詳細ヘッダーで同じ判定・同じ表示名を使う。判定を画面ごとに持つと、
 * 終了イベントの無いセッションの表記が食い違う。セッションが開いているかと、
 * Publisher または Subscriber が接続中かは別の軸として扱う。
 */

/** セッションの状態 */
export type SessionState = "live" | "idle" | "closed" | "inactive";

/** セッションの状態を判定する */
export function sessionStateOf(session: SessionSummary): SessionState {
  if (!session.open) {
    // close イベントを記録できないまま heartbeat が途絶えたセッション
    return session.endedAt !== null ? "closed" : "inactive";
  }
  return session.active ? "live" : "idle";
}

/** セッションの状態の表示名 */
const SESSION_STATE_LABELS: Readonly<Record<SessionState, string>> = {
  live: "Live",
  idle: "Idle",
  closed: "Saved",
  inactive: "No close event",
};

/** セッションの状態の表示名を返す */
export function sessionStateLabel(state: SessionState): string {
  return SESSION_STATE_LABELS[state];
}
