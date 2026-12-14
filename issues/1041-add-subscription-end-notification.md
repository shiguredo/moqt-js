# namespace / tracks 購読のストリーム終了を通知するコールバックが無い

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-subscription-end-notification
- Polished: {YYYY-MM-DD}

## 目的

`Session.subscribeNamespace` / `Session.subscribeTracks` の購読は、ピアが応答ストリームを FIN または RESET で閉じても、アプリが購読自体の終了を直接観測できない。`onNamespaceDone` は active な namespace への補完として呼ばれるが、active な namespace が無いときは何も届かず、明示的な `NAMESPACE_DONE` とも区別できない。購読が終了したことを明示的に通知し、購読のプール (issue 1020) やアプリが後始末と再購読の判断に使えるようにする。

## 現状

- `NamespaceSubscriptionCallbacks` は `onNamespace` / `onNamespaceDone` / `error` / `goaway` を持つ。応答ストリーム自体の終了 (FIN / RESET) を通知するコールバックはない
- FIN は active な namespace に `onNamespaceDone` を補完する。active な namespace が 0 件のときは何も通知されない
- RESET は読み取りエラーとして `error` に流れるが、セッション終了起源の読み取りエラーは `error` を呼ばない。RESET が購読を閉じたことと、単なる読み取り失敗とを区別できない
- `goaway` は GOAWAY の受信を通知するが、その後のストリーム終了 (FIN / RESET) は通知されない
- `NamespaceSubscription.state` と `TracksSubscription.state` は `"active"` / `"closed"` を公開するが、変化を通知する入口はない
- `TracksSubscriptionCallbacks` も同じく購読の終了通知を持たない

## 設計方針

- `NamespaceSubscriptionCallbacks` と `TracksSubscriptionCallbacks` に `end?: (end: SubscriptionEnd) => void` を追加する
- 公開型 `SubscriptionEnd` は `reason: "fin" | "reset"` と `error: Error | null` を持つ。`reason: "reset"` のときだけ `error` に失敗理由を入れる
- 通知は購読ごとに 1 回だけ行う。FIN / RESET のどちらかで応答ストリームが終わったときに呼ぶ
- `onNamespaceDone` の補完は残す。`end` は `onNamespaceDone` の後に呼び、active な namespace が 0 件でも必ず呼ぶ
- `error` は従来どおり読み取りエラーで呼ぶ。セッション終了起源では `error` を呼ばない契約を変えない。`end` はセッション終了起源でも呼ぶ (セッション終了による終了も知る必要があるため)。`reason` はセッション終了起源の読み取りエラーなら `"reset"`、正常な FIN なら `"fin"` とする
- GOAWAY は既存の `goaway` で通知し、`end` は呼ばない。GOAWAY を受けた後も購読は読み取りを続け、その後の FIN / RESET で終わったときに `end` を 1 回呼ぶ
- ローカルな `unsubscribe()` と購読の解放 (セッションの終了による解放を含む) では `end` を呼ばない
- `end` の通知後に `unsubscribe()` を呼んでも失敗にしない。多重に終了した場合も 1 回に抑える
- `end` のコールバックの例外は握り潰す (既存の namespace 系コールバックと同じ扱い)
- 公開ドキュメントに、`end` の契機・順序・回数、`onNamespaceDone` との違い (namespace 単位と購読単位)、`error` / `goaway` との関係を書く

## 完了条件

- FIN で応答ストリームが終わると、active な namespace が 0 件でも `end` が 1 回呼ばれ、`reason` が `"fin"` になる
- RESET で終わると `end` が 1 回呼ばれ、`reason` が `"reset"`、`error` に失敗理由が入る
- GOAWAY では `end` を呼ばず、`goaway` だけが呼ばれる。GOAWAY の後に FIN / RESET で終わったときは `end` が 1 回呼ばれる
- active な namespace がある場合、`onNamespaceDone` の補完の後に `end` が 1 回呼ばれる
- セッション終了起源の読み取りエラーでは `error` は呼ばれず、`end` は呼ばれる
- 同じ購読で FIN と RESET の両方が届いても `end` は 1 回に抑える
- ローカルな `unsubscribe()` と購読の解放では `end` を呼ばない
- `end` の後に `unsubscribe()` を呼んでも失敗しない
- 公開ドキュメントに `end` の契約を書く
- 型検査、lint、単体テストが通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- draft-ietf-moq-transport-23 §4.2.2 (Namespace Subscription State Management) / §6.4.2.2 (Graceful Request Stream Closure) / §9.14 (SUBSCRIBE_NAMESPACE) / §9.17 (SUBSCRIBE_TRACKS)
- 公開型 `NamespaceSubscriptionCallbacks` / `TracksSubscriptionCallbacks` / `NamespaceSubscription` / `TracksSubscription`
- issue 1020 (購読プール。namespace 購読の終了を観測するために使う)
- issue 1038 (publication の終了通知。本 issue は購読側)

## 解決方法

{未着手}
