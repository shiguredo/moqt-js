# namespace prefix から購読を自動生成する購読プールを追加する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-media-subscriber-pool
- Polished: 2026-12-14
- Deps-Open: 1019, 1027, 1041

## 目的

会議では参加者が任意個の相手 namespace を購読し、相手は会議の途中で出入りする。現状は相手ごとに `createMediaSubscriber` を作り、購読の失敗時の再試行、`NAMESPACE_DONE` の後の後始末、停止時の解放をアプリが持つ。namespace の発見と、発見した namespace ごとの購読の生成・破棄・再試行をライブラリで扱えるようにする。

## 現状

- `createMediaSubscriber` は 1 つの Track Namespace を `namespace` で受け取る。複数の namespace をまとめて購読する入口はない
- namespace の発見 (`SUBSCRIBE_NAMESPACE`) は低レベル `Session.subscribeNamespace` にだけあり、高レベル API からは使えない
- `MediaSubscriber.start()` は接続の後に catalog を購読し、受信した catalog から音声と映像の Track を解決して購読する。catalog は namespace ごとに異なるため、namespace ごとに 1 つの `MediaSubscriber` が要る
- `MediaSubscriberOptions.rendezvousTimeout` は 1 つの購読に付き、`start()` は catalog、音声、映像の最大 3 回分待ち得る。プールが作る購読ごとに同じ上限が載る
- `MediaSubscriber.stop()` は復号器と音声の出力を閉じ、予約済みの音が鳴り終わるまで最大 300 ms 待つ。`close()` とピア起点の close の drain の上限は 150 ms。ピアの後始末を直列に行うと、ピア数に比例して停止が遅れる
- `start()` の失敗は `RequestError` だけでなく、`SessionError` / `WebTransportError` / `DOMException` / 素の `Error` / `MalformedTrackError` / 解放による打ち切りも含む。再試行の分類は公開ドキュメントの「start() の失敗」にある (issue 0888 が定めた)
- 低レベルの `NamespaceSubscription` は `state` / `update()` / `unsubscribe()` を持ち、`onNamespaceDone` は FIN / RESET による補完と明示的な `NAMESPACE_DONE` が重複しないことを保証する。同じ suffix の明示的な `NAMESPACE_DONE` が重複した場合の呼び出し回数は保証しない
- issue 0888 は複数 namespace を購読するプールと自動のバックオフ再試行を対象外とした
- draft-ietf-moq-transport-23 §4.2 は NAMESPACE がそれ自体 prefix であり得るとする。現行の実リレーは告知された完全な namespace を返す。この前提は issue 0946 で e2e の一致判定として扱っている

## 設計方針

### 公開 API と Session

- `createMediaSubscriberPool(url, options, callbacks)` と `MediaSubscriberPool` を追加する。プールが URL から 1 本の Session を作って所有し、`stop()` と `close()` で閉じる。`start()` は接続、namespace 購読の確立、ピアの購読開始を行う。`stop()` は namespace 購読と全ピアの購読を止めて Session を閉じ、`start()` は再接続する。注入した Session を共有する形は本 issue の対象外とする
- 各ピアの `MediaSubscriber` は `createMediaSubscriberWithSession` (issue 1019) でプールの Session を注入して作る。ピアは Session を所有しない
- オプションは `MediaSubscriberPoolOptions` とする。`MediaSubscriberOptions` から `namespace` を除いて `namespacePrefix: string[]` を足し、再試行のオプションを加えた型にする。接続専用の `serverCertificateHashes` / `authorizationToken` / `pendingSubgroup` はプールの Session を作るときにだけ使い、各ピアの `MediaSubscriber` には渡さない。その他のオプション (`audio` / `video` / `catalogVariables` / `useWorker` / `getAuthorizationToken` / `pendingObjectQueue` / `preDecodeDelayMs` / `rendezvousTimeout` など) はピアへそのまま渡す
- 状態は `MediaSubscriberPoolState` (`"created"` / `"subscribing"` / `"active"` / `"stopped"` / `"closed"`) とする。`"subscribing"` は namespace 購読の確立まで、`"active"` は namespace 購読が確立した後で、ピアの購読完了は含まない。`stop()` は `"active"` からのみ受け付け、`close()` はどの状態からでも受け付ける。`start()` は `"created"` と `"stopped"` から受け付ける。失敗時は確保済みを解放して遷移前の状態に戻す。ただし `close()` が先に始まった場合や並行した場合は `"closed"` を優先し、`start()` は失敗する

### namespace の発見と購読

- プールは `Session.subscribeNamespace` で `namespacePrefix` を購読し、`onNamespace` の suffix を prefix と連結した namespace ごとに、`createMediaSubscriberWithSession` で 1 つの `MediaSubscriber` を作る。`subscribeNamespace` には `Session.setupAuthorizationToken` を渡す
- relay が NAMESPACE で返すのは catalog を直接持つ完全な Track Namespace とする。NAMESPACE 自体が prefix であり得る仕様上の制約 (draft-ietf-moq-transport-23 §4.2) に対する prefix 配下の解決は本 issue の対象外とし、本 issue では解決しない (issue 0946 は e2e の一致判定だけを扱う)。この前提を公開ドキュメントに明記する
- active な namespace 購読の間に同じ suffix の `NAMESPACE` を受けたら、Parameters の更新として扱い、ピアを作り直さない。`NAMESPACE_DONE` の後に同じ suffix の `NAMESPACE` を受けたら再追加として新しいピアを作り、`onPeer` を呼ぶ
- ピアの同一性は連結した namespace のフィールド列で判定する。同じ namespace で 2 つ目のピアは作らない
- `NAMESPACE_DONE` を受けたら、その namespace のピアの購読を止めて資源を片付ける。仕様上 NAMESPACE_DONE は新しい購読を止める表明だが、プールは既存の購読も止める方針とする。重複した `NAMESPACE_DONE` でも解放と `onPeerDone` は 1 回にする
- namespace 購読の終了 (FIN / RESET) は issue 1041 の `end` 通知で観測し、すべてのピアを止めて Session を閉じ、状態を `"closed"` にして `onClose` を通知する。GOAWAY は `onGoaway` で通知する

### コールバック

- コールバックは `onPeer(namespace, subscriber)` / `onPeerCatalog(namespace, catalog)` / `onPeerError(namespace, error)` / `onPeerDone(namespace)` / `onError` / `onClose` / `onGoaway` / `onStateChange` とする
- `onPeer` はピアの `MediaSubscriber.start()` が解決した後に 1 回だけ呼ぶ。`onPeerCatalog` は `onPeer` より後に届いた catalog の更新で呼ぶ。`onPeer` の時点で先行して受信した catalog は `subscriber.catalog` から読める
- `onPeerError(namespace, error)` は次のときに呼ぶ。(a) ピアの `start()` が再試行の対象にならない失敗または再試行の上限に達して失敗したとき (1 回)、(b) `onPeer` の後にピアの `MediaSubscriber` が `onError` を通知したとき (そのたび)。(a) では再試行の各回で呼ばない。プール自身がピアを中断したとき (`stop()` / `close()` / `NAMESPACE_DONE`) は呼ばない
- `onPeerDone(namespace)` は `onPeer` を呼んだピアが終了したときに 1 回だけ呼ぶ。契機は `NAMESPACE_DONE`、プールの `stop()` / `close()`、Session の終了、namespace 購読の終了である。`onPeer` 後に `MediaSubscriber` が `onError` を通知しても、ピアは終了しないため `onPeerError` だけを呼び、`onPeerDone` は呼ばない。`onPeer` を呼ぶ前に失敗したピアでは `onPeerDone` を呼ばない
- `onError` はプール自身の失敗 (namespace 購読の失敗、プールの Session のエラー、プールの `start()` の失敗) に使い、ピアの失敗には使わない

### 再試行

- 再試行の可否は、issue 1027 が追加する `start()` の失敗の分類 (`isRetryableStartError` など) を基本とする。ただし、注入した Session を使うピアでは `SessionError` とセッション由来の `WebTransportError` をピア単位で再試行しない (同じ Session の再接続はピアの `start()` では行えないため、プールの Session のエラー / 終了として扱う)。`RequestError` の `retryInterval` が 0 のときは再試行しない。`UNAUTHORIZED` / `EXPIRED_AUTH_TOKEN` は 1027 の分類ではトークンを取り直して再試行するが、共有 Session の SETUP のトークンはピア単位で取り直せないため、プールでは再試行せず `onPeerError` でアプリへ返す
- 再試行の待ちは、`RequestError` の `retryInterval` があればそれに従う (`retryInterval` は「ミリ秒 + 1」の生値なので、待ちは `retryInterval - 1` ms)。これは relay が示す最小時間なので `retryMaxDelayMs` で短縮しない。それ以外は 1 秒から 2 倍ずつ増やし、`retryMaxDelayMs` で抑える
- オプションは `retryMaxAttempts` (初回を含む試行回数、1 で再試行なし、既定 3) と `retryMaxDelayMs` (指数バックオフの待ちの上限、既定 30000) とする
- 再試行の対象はピアの `start()` の失敗だけとする。namespace 購読の確立の失敗は `start()` の失敗にする
- 再試行の待ちの間と、開始中のピアがある間の `stop()` / `close()` / `NAMESPACE_DONE` は、タイマーを消して開始を打ち切る。`MediaSubscriber.stop()` は `"subscribing"` で拒否されるため、ピアの中断には `MediaSubscriber.close()` を使う

### 停止と解放

- `stop()` は namespace 購読を解除し、全ピアの購読を並行に `close()` する。ピアごとの `close()` は音声の drain で最大 150 ms 待つため、直列にするとピア数に比例して遅れる。そのあと Session を閉じる
- `close()` は `stop()` と同じ解放に加えて終端にし、`onClose` を 1 回だけ通知する。ピア起点の Session の close でも同じ解放を行い、状態を `"closed"` にして `onClose` を通知する
- プール自身は catalog を持たない。catalog は各ピアの `MediaSubscriber` が持ち、`onPeerCatalog` で通知する

## 完了条件

- prefix に一致する namespace が現れると自動で購読が始まり、`onPeer` が呼ばれる。先行して受信した catalog は `onPeer` の時点で `subscriber.catalog` から読める
- `onPeer` の後に catalog の更新があると `onPeerCatalog` が呼ばれる
- 同じ namespace の `NAMESPACE` が再送されても (active な間) ピアを作り直さない。`NAMESPACE_DONE` の後の再告知では新しいピアを作り `onPeer` を再度呼ぶ
- `NAMESPACE_DONE` でピアの購読と資源が片付き、`onPeerDone` が 1 回呼ばれる。重複した `NAMESPACE_DONE` でも 1 回に抑える
- 一時的な失敗では `retryMaxAttempts` の範囲で再試行し、恒久的な失敗と上限到達では `onPeerError` が 1 回呼ばれる。再試行の各回では `onPeerError` を呼ばない。`start()` の失敗は `onPeer` の前なので `onPeerDone` は呼ばない。`onPeer` 後の `MediaSubscriber.onError` は `onPeerError` へそのたび転送し、`onPeerDone` は呼ばない
- プールの `stop()` / `close()` / `NAMESPACE_DONE` で開始中のピアを中断したときは `onPeerError` を呼ばず、`onPeer` を呼んだピアでは `onPeerDone` を呼ぶ
- `close()` と並行した `start()` の失敗では状態を `"closed"` のままにする
- namespace 購読の FIN / RESET で Session を閉じて `"closed"` になり、`onClose` が 1 回呼ばれる
- `UNAUTHORIZED` / `EXPIRED_AUTH_TOKEN` / `NOT_SUPPORTED` / `MALFORMED_AUTH_TOKEN` と `retryInterval` 0 の失敗では再試行しない
- `stop()` は `"active"` からのみ受け付け、`"subscribing"` では拒否する。`close()` はどの状態からでも受け付け、開始中のピアと再試行のタイマーを止める
- `stop()` / `close()` で namespace 購読、全ピアの購読、タイマー、Session が片付く。ピアの `close()` は並行に行う
- Session がピアから閉じられたら、ピアと購読を片付けて状態を `"closed"` にして `onClose` を 1 回呼ぶ。GOAWAY は `onGoaway` で通知する
- namespace 購読の失敗では `start()` が reject し、状態を遷移前に戻す
- 公開ドキュメントに、型、状態遷移、コールバックの順序と回数、NAMESPACE が完全な namespace である前提、再試行、停止の契約、`rendezvousTimeout` が購読ごとに載ることを書く
- 型検査、lint、単体テストが通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- 公開型 `MediaSubscriberOptions` / `MediaSubscriberCallbacks` / `MediaSubscriber`
- 低レベル `Session.subscribeNamespace` / `NamespaceSubscription` / `NamespaceSubscriptionCallbacks`
- draft-ietf-moq-transport-23 §4.2 (Subscribing to Namespaces) / §4.2.2 / §9.14 (SUBSCRIBE_NAMESPACE) / §9.15 (NAMESPACE) / §9.16 (NAMESPACE_DONE)
- draft-ietf-moq-msf-02 §11.5.3 (AUTHORIZATION TOKEN)
- issue 0888 (購読の失敗の分類)
- issue 0946 (NAMESPACE の prefix 返却の前提)
- issue 1019 (Session の注入)
- issue 1027 (start() の失敗の分類)
- issue 1031 (切断理由と復帰)

## 解決方法

{未着手}
