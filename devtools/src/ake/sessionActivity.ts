import type { SubscriberStats } from "../signals/statsSnapshot";
import type { StatusType } from "../types";

/**
 * セッションの稼働判定
 *
 * Session History の Live / Idle は、記録しているページが開いているかとは別に、
 * Publisher または Subscriber が現在接続しているかで決める。記録側と閲覧側で
 * 同じ判定を使う。
 */

/** Publisher または Subscriber が接続中か */
export function isSessionActive(
  publisherStatus: StatusType | null | undefined,
  subscribers: readonly SubscriberStats[],
): boolean {
  return (
    publisherStatus === "connected" ||
    subscribers.some((subscriber) => subscriber.status === "connected")
  );
}

/** 接続中の Subscriber の数 */
export function countConnectedSubscribers(subscribers: readonly SubscriberStats[]): number {
  return subscribers.filter((subscriber) => subscriber.status === "connected").length;
}
