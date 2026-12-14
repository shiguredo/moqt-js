# namespace prefix から購読を自動生成する購読プールを追加する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-media-subscriber-pool
- Polished: {YYYY-MM-DD}

## 目的

会議では参加者が任意個の相手 namespace を購読し、相手は会議の途中で出入りする。現状は相手ごとに `createMediaSubscriber` を作り、購読の失敗時の再試行、`NAMESPACE_DONE` の後の後始末、停止時の解放をアプリが持つ。namespace の発見と、発見した namespace ごとの購読の生成・破棄・再試行をライブラリで扱えるようにする。

## 現状

- `createMediaSubscriber` は 1 つの Track Namespace を `namespace` で受け取る。複数の namespace をまとめて購読する入口はない
- namespace の発見 (`SUBSCRIBE_NAMESPACE`) は低レベル `Session.subscribeNamespace` にだけあり、高レベル API からは使えない
- `MediaSubscriber.start()` は接続の後に catalog を購読し、受信した catalog から音声と映像の Track を解決して購読する。catalog は namespace ごとに異なるため、namespace ごとに 1 つの `MediaSubscriber` が要る
- `MediaSubscriberOptions.rendezvousTimeout` は 1 つの購読に付き、`start()` は catalog、音声、映像の最大 3 回分待ち得る。プールが作る購読ごとに同じ上限が載る
- `MediaSubscriber.stop()` は復号器と音声の出力を閉じ、予約済みの音が鳴り終わるまで最大 300 ms 待つ。ピアの後始末を直列に行うと、ピア数に比例して停止が遅れる
- 購読の失敗は `RequestError` として `start()` から届く。再試行可否の分類は issue 0888 が公開ドキュメントに定めている
- 低レベルの `NamespaceSubscription` は `state` と `unsubscribe()` を持ち、`NAMESPACE_DONE` は `onNamespaceDone` で 1 回だけ通知される (FIN / RESET でも補完される)
- issue 0888 は複数 namespace を購読するプールと自動のバックオフ再試行を対象外とした

## 設計方針

- `createMediaSubscriberPool` と `MediaSubscriberPool` を追加する。`MediaSubscriberPoolOptions` は `MediaSubscriberOptions` から `namespace` を除き、`namespacePrefix: string[]` を足した型にする。音声、映像、認可、`rendezvousTimeout`、`preDecodeDelayMs` などは各ピアの購読へそのまま渡す
- 状態は `MediaSubscriberPoolState` (`"created"` / `"starting"` / `"active"` / `"stopped"` / `"closed"`) とし、`start()` / `stop()` / `close()` の状態遷移は `MediaSubscriber` の契約に揃える
- プールは 1 本の Session を共有する。`Session.subscribeNamespace` で prefix を購読し、`onNamespace` の suffix を prefix と連結した namespace ごとに購読を作る。同じ namespace の `NAMESPACE` の再送は Parameters の更新として扱い、購読を作り直さない
- ピアの同一性は連結した namespace のフィールド列で判定する。同じ namespace で 2 つ目の購読は作らない
- コールバックは `onPeer(namespace, subscriber)` / `onPeerCatalog(namespace, catalog)` / `onPeerError(namespace, error)` / `onPeerDone(namespace)` / `onError` / `onStateChange` とする。`onPeer` は購読の確立後に 1 回だけ呼ぶ
- `start()` は namespace 購読の確立までを待ち、各ピアの購読の完了は待たない。ピアは任意個であり、1 つのピアの待ちで全体を遅らせない。ピアごとの失敗は `onPeerError` で通知する
- 再試行はピア単位で行う。issue 0888 の分類に従い、`RequestError` の `code` が `DOES_NOT_EXIST` / `TIMEOUT` / `GOING_AWAY` / `EXCESSIVE_LOAD` / `INTERNAL_ERROR` のときは `retryInterval` を尊重して再試行し、`NOT_SUPPORTED` / `MALFORMED_AUTH_TOKEN` では再試行しない。上限回数と間隔の上限をオプションで指定できるようにする
- `NAMESPACE_DONE` と namespace 購読の終了で、その namespace の購読を停止して資源を片付ける。catalog とメディアの購読、復号器、出力、タイマーを含める
- `stop()` は namespace 購読を解除して全ピアの購読を並行に止め、Session は閉じない。`close()` は同じ解放のあとに Session を閉じる。並行に止めるのは、ピアごとの停止が音声の drain で最大 300 ms 待つためである
- プール自身は catalog を持たない。catalog は各ピアの `MediaSubscriber` が持ち、`onPeerCatalog` で通知する

## 完了条件

- prefix に一致する namespace が現れると自動で購読が始まり、`onPeer` と `onPeerCatalog` が呼ばれる
- 同じ namespace の `NAMESPACE` が再送されても購読を作り直さない
- `NAMESPACE_DONE` で購読と資源が片付き、`onPeerDone` が呼ばれる
- 一時的な失敗ではピア単位の再試行が走り、恒久的な失敗では走らない
- `stop()` / `close()` で namespace 購読、全ピアの購読、タイマーが片付く。`stop()` は Session を閉じない
- 公開ドキュメントに型、状態遷移、コールバック、再試行、停止の契約、`rendezvousTimeout` が購読ごとに載ることを書く
- 型検査、lint、単体テストが通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- 公開型 `MediaSubscriberOptions` / `MediaSubscriberCallbacks` / `MediaSubscriber`
- 低レベル `Session.subscribeNamespace` / `NamespaceSubscription` / `NamespaceSubscriptionCallbacks`
- draft-ietf-moq-transport-23 §4.2 / §9.5 / §9.15 / §9.16
- issue 0888 (購読の失敗の分類。本 issue の再試行はこの分類に従う)
- issue 1019 (Session の注入。publisher と同じ Session に載せる場合に使う)

## 解決方法

{未着手}
