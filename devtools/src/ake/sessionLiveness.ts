import type { StoredSessionEvent } from "./serialization";

/**
 * セッションの生存判定
 *
 * Session History の Live / Idle は「記録中のページが生きているか」で決める。ページが
 * 背景タブでタイマーを間引かれても正しく判定できるよう、記録側は Web Locks を
 * セッション ID の名前で保持し、閲覧側は同じ名前のロックが保持されているかを見る。
 * Web Locks が使えない環境やロックを持たないセッションは、最後の heartbeat からの
 * 時間で判定する。
 */

/** セッションの生存を表す Web Lock の名前の接頭辞 */
const SESSION_LOCK_PREFIX = "moqt-devtools-session:";

/** Web Locks で生存を確かめられる環境で、ロックの無いセッションを開いているとみなす時間 (ミリ秒) */
export const SESSION_FRESHNESS_MS = 15_000;

/**
 * Web Locks を使えない環境で、最後の heartbeat から開いているとみなす時間 (ミリ秒)
 *
 * 背景タブではタイマーが 1 分に 1 回程度まで間引かれることがあるため、5 秒ごとの
 * heartbeat が 60 秒以上空いても開いていると判定できるようにする。
 */
export const SESSION_FRESHNESS_WITHOUT_LOCK_MS = 90_000;

/** セッションの生存状況 */
export interface SessionLiveness {
  /** Web Locks を使えるか */
  readonly lockSupported: boolean;
  /** 記録中のページが保持しているセッションの ID */
  readonly liveSessionIds: ReadonlySet<string>;
}

/** セッションの Web Lock の名前を作る */
function sessionLockName(sessionId: string): string {
  return `${SESSION_LOCK_PREFIX}${sessionId}`;
}

/**
 * 保持されている Web Lock の一覧から、セッションの ID を取り出す
 *
 * 同じオリジンのほかの機能もロックを使うため、接頭辞が一致するロックだけを拾う。
 */
export function liveSessionIdsFromLocks(
  locks: readonly { readonly name?: string | undefined }[],
): ReadonlySet<string> {
  const sessionIds = new Set<string>();
  for (const lock of locks) {
    const name = lock.name;
    if (name === undefined || !name.startsWith(SESSION_LOCK_PREFIX)) {
      continue;
    }
    sessionIds.add(name.slice(SESSION_LOCK_PREFIX.length));
  }
  return sessionIds;
}

/**
 * セッションが開いているか
 *
 * close イベントがあれば閉じている。Web Lock を保持していれば、heartbeat が古くても
 * 開いているとみなす。ロックが無いセッションは最後の heartbeat からの時間で判定する。
 */
export function isSessionOpen(
  sessionId: string,
  event: StoredSessionEvent,
  recordedAt: number,
  liveness: SessionLiveness,
  now: number,
): boolean {
  if (event === "close") {
    return false;
  }
  if (liveness.liveSessionIds.has(sessionId)) {
    return true;
  }
  const freshnessMs = liveness.lockSupported
    ? SESSION_FRESHNESS_MS
    : SESSION_FRESHNESS_WITHOUT_LOCK_MS;
  return now - recordedAt < freshnessMs;
}

/**
 * セッションの間、Web Lock を保持する
 *
 * ページがクラッシュしたり閉じられたりするとブラウザがロックを解放するため、
 * 閲覧側はロックの有無で記録中のページが生きているかを判定できる。失敗しても
 * 記録は止めず、閲覧側は heartbeat の時間判定にフォールバックする。
 */
export function holdSessionLock(sessionId: string): void {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (locks === undefined) {
    return;
  }
  void locks
    .request(sessionLockName(sessionId), { ifAvailable: true }, () => new Promise<void>(() => {}))
    .catch((error: unknown) => {
      console.warn("failed to hold session lock", error);
    });
}

/** 記録中のページが保持しているセッションの ID を読む */
export async function readSessionLiveness(): Promise<SessionLiveness> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (locks === undefined) {
    return { lockSupported: false, liveSessionIds: new Set() };
  }
  try {
    const snapshot = await locks.query();
    return {
      lockSupported: true,
      liveSessionIds: liveSessionIdsFromLocks(snapshot.held ?? []),
    };
  } catch {
    // ロックの一覧を取れない環境では、heartbeat の時間判定にフォールバックする
    return { lockSupported: false, liveSessionIds: new Set() };
  }
}
