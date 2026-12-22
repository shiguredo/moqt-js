import type { AuthorizationToken } from "moqt-js";

// 購読 (SUBSCRIBE / FETCH) のトークンの組み立てはライブラリの共有実装
// (src/mediaSubscriber/trackSubscriptions.ts の resolveAuthorizationToken / subscribeTrack) が
// 持つ。本モジュールは配信側の制御メッセージを扱う。
/**
 * TRACK_STATUS / PUBLISH / PUBLISH_NAMESPACE に載せる Authorization Token を組み立てる
 *
 * draft-ietf-moq-msf-02 §11.5.3: track に紐づくトークンは、そのトラックに関係する
 * AUTHORIZATION TOKEN パラメータを受け付けるすべての制御メッセージへ MUST 付与する。
 * 配信前の照会にも SETUP に載せたトークンをそのまま使う
 * (subscriber 側と違い authInfo のような事前のシグナルは無い)。
 *
 * @param setupAuthorizationToken moqt-js が SETUP に載せたトークン
 * @returns 各要求のオプションへ展開するオブジェクト。付与しない場合は空のオブジェクト
 *   (exactOptionalPropertyTypes では optional なフィールドに undefined を渡せないため)
 */
export function publishAuthorizationTokenOptions(
  setupAuthorizationToken: AuthorizationToken | undefined,
): { authorizationToken?: AuthorizationToken } {
  if (setupAuthorizationToken === undefined) {
    return {};
  }
  return { authorizationToken: setupAuthorizationToken };
}
