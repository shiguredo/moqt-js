# 高レベル API に既存の Session を注入できるようにする

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-media-session-injection
- Polished: 2026-12-14

## 目的

会議アプリでは 1 参加者を 1 本の Session で扱い、その参加者が持つ複数の namespace を同じ接続に載せたい。ここでいう制御プレーンは、namespace の告知・namespace の購読・アプリ独自の制御メッセージ (control Track) を指す。現状の高レベル API は publisher と subscriber の生成時に URL から内部で接続するため、同じ参加者に publisher と subscriber を 1 つずつ作るだけで Session が 2 本になり、相手ごとの subscriber や画面共有の publisher を足すたびに増える。Session が増えると、QUIC 接続の確立、GOAWAY への追従、認可トークンの管理をアプリ側で重複して持つことになる。制御プレーンとメディアを同じ Session に載せられるようにする。

## 現状

- `createMediaPublisher(url, options, callbacks)` / `createMediaSubscriber(url, options, callbacks)` は第 1 引数に URL を取り、内部の `connectToServer` → `openSession` で Session を確保する。`MediaPublisherOptions` / `MediaSubscriberOptions` に Session を受け取る入口はない
- `openSession` は単体テストが接続境界として差し替えている関数であり、注入の分岐を置く場所として適している
- publisher と subscriber は確保した Session を内部に保持し、公開インターフェースに Session を読む入口はない
- `stop()` と `close()` は公開契約として Session を閉じる (再開は `start()` での再接続)。そのため 2 つの高レベルインスタンスで 1 つの Session を共有できない
- `start()` は接続、PUBLISH / SUBSCRIBE、catalog の送信、復号器の構成などの段階を await で進め、段階の切れ目で世代番号により解放の先行を検査する
- 高レベル API から `subscribeNamespace` を使う入口はない。namespace の購読は低レベル API にだけある
- 高レベル API の設計メモ (namespace の告知) は、`MediaPublisher` から内部の Session を公開する案を、解放の責務がアプリへ漏れるとして採らないと決めている
- 公開インターフェース `Session` には close / error / goaway を購読する入口がない。セッションの終了は接続時の `ConnectCallbacks` が通知し、低レベルの PUBLISH / SUBSCRIBE のコールバックはセッション終了を通知しない
- `serverCertificateHashes` / `pendingSubgroup` / `acceptSubscribeTracks` / `authorizeSubscribeTracks` は接続時にしか効かないオプションである。`authorizationToken` は SETUP のトークンと catalog の `authInfo` に使い、PUBLISH / SUBSCRIBE へのトークン付与は `Session.setupAuthorizationToken` を使う

## 設計方針

既存の `createMediaPublisher` / `createMediaSubscriber` の signature は変えず、Session を受け取る専用の生成関数を追加する。

- `createMediaPublisherWithSession(session, options, callbacks)` と `createMediaSubscriberWithSession(session, options, callbacks)` を追加する。注入した Session の所有権は呼び出し側にあり、`stop()` / `close()` は Session を閉じず、高レベルが作った Publisher / Subscriber とタイマーだけを解放する。`stop()` のあとの `start()` は同じ Session を再利用し、接続を作らない
- 注入用のオプション型は、接続時にしか効かない `serverCertificateHashes` / `pendingSubgroup` / `acceptSubscribeTracks` / `authorizeSubscribeTracks` と、SETUP のトークンを決める `authorizationToken` を受け付けない。これらを渡した場合は入口で拒否する (黙って無視すると、指定した設定が効いていないことに気づけない)
- 注入した Session では、PUBLISH / SUBSCRIBE へのトークン付与と catalog の `authInfo` を `session.setupAuthorizationToken` から作る。接続経路では SETUP と catalog の `authInfo` に `options.authorizationToken` を使うが、注入時は SETUP が既に済んでいるため、catalog の `authInfo` も `session.setupAuthorizationToken` に揃える
- `connectToServer` は Session が注入されている場合に `openSession` を呼ばない。`start()` の各段階の解放検査 (世代番号) は従来どおり行うが、注入時は世代不一致でも Session を閉じず、`START_ABORTED_DISPOSED` だけを投げる
- 注入した Session の close / error / goaway は注入した側が `ConnectCallbacks` で受ける。公開インターフェース `Session` に購読入口が無いため、制御ストリーム由来のセッション終了に対して高レベルの `onClose` / `onGoaway` を通知しない。リクエストストリーム由来の GOAWAY (`PUBLISH` / `SUBSCRIBE` の `goaway`) とリクエスト単位の失敗は従来どおり `onGoaway` / `onError` に流す。この区別を公開ドキュメントと公開型の JSDoc に明記する
- 注入した Session が閉じても高レベルの state は変えない。送信の失敗は `onError` に流し、利用者が `stop()` / `close()` を呼ぶまで解放しない。既に閉じている Session を注入した場合は入口で拒否する
- セッション終了時の解放は呼び出し側の責務とする。ライブラリからも観測できるようにする案 (公開インターフェース `Session` に通知の購読入口を足す) は別 issue の範囲とする
- 高レベル API から namespace 購読を使う入口は本 issue の対象外とする (issue 1020 の購読プールが担う)

## 完了条件

- 同じ Session を注入して publisher と subscriber を 1 つずつ作れ、両方の `start()` が接続を作らない
- 注入した Session に対して `stop()` / `close()` が Session を閉じない
- `stop()` のあとの `start()` が同じ Session で再開し、接続を作らない
- `start()` の実行中に `close()` が重なっても、注入した Session を閉じない
- 接続専用のオプション (`serverCertificateHashes` / `pendingSubgroup` / `acceptSubscribeTracks` / `authorizeSubscribeTracks`) と `authorizationToken` を注入用の関数へ渡すと入口で拒否する
- 既に閉じている Session を注入すると入口で拒否する
- 注入した Session の制御ストリーム由来の close / error / goaway で高レベルの `onClose` / `onGoaway` が呼ばれない。リクエストストリーム由来の GOAWAY では `onGoaway` が呼ばれる。`openSession` が呼ばれないことは別途確認する
- 注入した Session を閉じても state と `onClose` が変わらず、その後 `stop()` / `close()` が成功する
- 注入時に catalog の `authInfo` と PUBLISH / SUBSCRIBE のトークンが `session.setupAuthorizationToken` から作られる
- 公開ドキュメントの高レベル API の節と公開型の JSDoc に、所有権、Session を閉じないこと、通知の受け手 (制御ストリームとリクエストストリームの区別)、`stop()` から `start()` への再利用、SETUP の扱いを書く
- 型検査、lint、単体テストが通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- 公開型 `MediaPublisherOptions` / `MediaSubscriberOptions` / `MediaPublisher` / `MediaSubscriber`
- 公開関数 `createMediaPublisher` / `createMediaSubscriber`
- 低レベル `Session` / `ConnectOptions` / `ConnectCallbacks` / `NamespaceSubscription`
- 高レベル API の設計メモ (namespace の告知): Session を公開する案を採らない決定
- draft-ietf-moq-transport-23 §6.6 (Termination) / §9.2 (GOAWAY)
- draft-ietf-moq-msf-02 §11.5.3 (AUTHORIZATION TOKEN)
- issue 1020 (namespace prefix からの購読プール)

## 解決方法

{未着手}
