/**
 * テスト用 API
 *
 * Playwright (Python/JavaScript) から統計情報を取得するための
 * window.moqtDevTools グローバルオブジェクトを公開する。
 *
 * 定期統計の組み立ては signals/statsSnapshot.ts が唯一の実装である。デバッグパネルの
 * 「Copy for LLM」も同じスナップショットを読む (画面のパネルは表示の粒度が合わないため
 * signal を直接読む)。getVideoContinuity だけは定期統計と異なる区間を同じ計器から即時に読む。
 */

import { buildPublisherStats, buildSubscriberStats } from "./signals/statsSnapshot";
import type { PublisherStats, SubscriberStats } from "./signals/statsSnapshot";
import { subscriberInstances } from "./signals/subscriber";
import type { VideoContinuity } from "./utils/playoutTimingStats";
import { url, certificateHash } from "./signals/connectionSettings";

// 統計の型は E2E が参照するため、ここから再 export する
export type { PublisherStats, SubscriberStats };

/**
 * 接続設定
 */
export interface ConnectionSettings {
  serverUrl: string;
  certificateHash: string;
}

/**
 * テスト用 API インターフェース
 */
export interface MoqtDevToolsApi {
  getPublisher(): PublisherStats;
  getSubscribers(): SubscriberStats[];
  getSubscriber(id: string): SubscriberStats | null;
  /** ページの時計で sinceMs から現在までの映像の連続性を読み出す。 */
  getVideoContinuity(id: string, sinceMs: number): VideoContinuity | null;
  getConnection(): ConnectionSettings;
}

/**
 * テスト用 API を初期化して window オブジェクトに公開する
 */
export function initTestApi(): void {
  const api: MoqtDevToolsApi = {
    getPublisher: () => buildPublisherStats(),

    getSubscribers: () =>
      Array.from(subscriberInstances.value.values()).map((sub) => buildSubscriberStats(sub)),

    getSubscriber: (id: string) => {
      const sub = subscriberInstances.value.get(id);
      return sub ? buildSubscriberStats(sub) : null;
    },

    getVideoContinuity: (id, sinceMs) =>
      subscriberInstances.value.get(id)?.readVideoContinuity?.(sinceMs, performance.now()) ?? null,

    getConnection: () => ({
      serverUrl: url.value,
      certificateHash: certificateHash.value,
    }),
  };

  (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools = api;
}

declare global {
  interface Window {
    moqtDevTools: MoqtDevToolsApi;
  }
}
