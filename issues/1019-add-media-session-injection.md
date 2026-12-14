# 高レベル API に既存の Session を注入できるようにする

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-media-session-injection
- Polished: {YYYY-MM-DD}

## 目的

会議アプリでは 1 参加者を 1 本の Session で扱い、その参加者が持つ複数の namespace を同じ接続に載せたい。現状の高レベル API は publisher と subscriber の生成時に URL から内部で接続するため、参加者 1 人につき最低 2 本、namespace ごとに分けるとさらに Session が増える。Session が増えると、QUIC 接続の確立、GOAWAY への追従、認可トークンの管理、接続数の上限がアプリ側で重複する。制御プレーンとメディアを同じ Session に載せられるようにする。

## 現状

- `createMediaPublisher` / `createMediaSubscriber` は第 1 引数に URL を取り、内部の接続処理で Session を確保する。`MediaPublisherOptions` / `MediaSubscriberOptions` に Session を受け取る入口はない
- 接続処理は publisher と subscriber の各実装の `connectToServer` に集約され、Session の確保は `openSession` の 1 か所で行う。`openSession` は単体テストが接続境界として差し替えている関数であり、注入の分岐を置く場所としても適している
- publisher と subscriber は確保した Session を内部に保持し、公開インターフェースに Session を読む入口はない
- `stop()` と `close()` は公開契約として Session を閉じる (再開は `start()` での再接続)。そのため 2 つの高レベルインスタンスで 1 つの Session を共有できない
- `start()` は接続、catalog とメディアの publish / subscribe、catalog の送信、復号器の構成の順に進み、各段階の直後に世代番号で解放の先行を検査する
- 高レベル API から `subscribeNamespace` を使う入口はない。namespace の購読は低レベル API にだけある
- 高レベル API の設計メモは、`MediaPublisher` から内部の Session を公開する案を、解放の責務がアプリへ漏れるとして採らないと決めている
- 公開インターフェース `Session` には close / error / goaway を購読する入口がなく、`state` と `goawayReceived` でしか読めない。低レベルの購読と配信のコールバックはセッション終了を通知せず、セッション終了は接続時の `ConnectCallbacks` が通知する
- 接続にしか使わない `serverCertificateHashes` と `pendingSubgroup` は、接続処理の中で `ConnectOptions` へ写される

## 設計方針

`MediaPublisherOptions.session?: Session` と `MediaSubscriberOptions.session?: Session` を追加し、指定されたときは接続を作らずその Session を使う。

- 既存の `createMediaPublisher` / `createMediaSubscriber` の URL 引数の signature は変えない。Session を受け取る専用の生成関数を追加するか、URL と Session のどちらかを必須にする新しい入口を追加するかは実装時に決める。どの形でも、URL と `session` の同時指定、どちらも無い指定は入口で拒否する。接続にしか使わない `serverCertificateHashes` / `pendingSubgroup` の同時指定も拒否する (黙って無視すると、指定した設定が効いていないことに気づけない)
- `connectToServer` は Session が注入されている場合に `openSession` を呼ばない。採用した Session を保持し、`start()` の各段階の解放検査 (世代番号) は従来どおり行う
- 注入した Session の所有権は呼び出し側にある。`stop()` / `close()` は Session を閉じず、高レベルが作った Publisher / Subscriber とタイマーだけを解放する。`stop()` のあとの `start()` は同じ Session を再利用し、接続を作らない
- Session の close / error / goaway は注入した側が `ConnectCallbacks` で受ける。公開インターフェース `Session` に購読入口が無いため、注入時はセッション終了に対して高レベルの `onClose` / `onGoaway` を通知しない。リクエスト単位の失敗は従来どおり `onError` に流す。この契約を公開ドキュメントに明記する
- セッション終了時の解放は呼び出し側の責務とする。ライブラリからも観測できるようにする案 (公開インターフェース `Session` に通知の購読入口を足す) は別 issue の範囲とする
- `authorizationToken` は PUBLISH / SUBSCRIBE への付与にだけ使う。SETUP に載るトークンは Session を作ったときの値になる
- 高レベル API から namespace 購読を使う入口は本 issue の対象外とする (issue 1020 の購読プールが担う)

## 完了条件

- 同じ Session を注入して publisher と subscriber を 1 つずつ作れ、両方の `start()` が接続を作らない
- 注入した Session に対して `stop()` / `close()` が Session を閉じない
- `stop()` のあとの `start()` が同じ Session で再開し、接続を作らない
- 注入した Session が既に閉じている場合に `start()` が失敗し、`close()` の二重 close も起きない (注入した側が 1 回だけ閉じる)
- URL と `session` の同時指定、どちらも無い指定、`serverCertificateHashes` / `pendingSubgroup` の同時指定を入口で拒否する
- 注入した Session では `onClose` / `onGoaway` をセッション終了に対して通知しないことを、`openSession` の差し替えテストで固定する
- 公開ドキュメントの高レベル API の節に、所有権、Session を閉じないこと、通知の受け手、`stop()` から `start()` への再利用、SETUP の扱いを書く
- 型検査、lint、単体テストが通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- 公開型 `MediaPublisherOptions` / `MediaSubscriberOptions` / `MediaPublisher` / `MediaSubscriber`
- 公開関数 `createMediaPublisher` / `createMediaSubscriber`
- 低レベル `Session` / `ConnectOptions` / `ConnectCallbacks` / `NamespaceSubscription`
- 高レベル API の設計メモ (namespace の告知): Session を公開する案を採らない決定
- draft-ietf-moq-transport-23 §6.6 / §9.2
- issue 1020 (namespace prefix からの購読プール)

## 解決方法

{未着手}
