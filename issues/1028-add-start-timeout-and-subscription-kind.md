# start() 全体の期限と、失敗した購読種別を扱えるようにする

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-start-timeout-and-subscription-kind
- Polished: {YYYY-MM-DD}

## 目的

`MediaSubscriberOptions.rendezvousTimeout` は catalog / 音声 / 映像の各 SUBSCRIBE に載るため、`start()` は同じ時間を最大 3 回分待ち得る。アプリが `start()` 全体に許す時間を指定する入口がないため、publisher が現れないときに待ちが積み上がり、画面に何も出ないまま待ち続ける。また、`start()` が `RequestError` で失敗しても、catalog / 音声 / 映像のどれが失敗したかを区別できず、再試行の対象を絞れない。

## 現状

- `MediaSubscriberOptions.rendezvousTimeout` は catalog / 音声 / 映像の SUBSCRIBE にそのまま渡る。公開ドキュメントも、`SUBSCRIBE` ごとの上限であるため `start()` は catalog / 音声 / 映像の最大 3 回分待ち得ると明記する
- `start()` は接続、catalog の購読と受信、出力の作成、復号器の構成、音声と映像の購読を直列に進める。全体の期限を持つタイマーはない
- catalog の受信タイムアウト (5000 ms) は `SUBSCRIBE_OK` を受けてから数える別の上限であり、`start()` 全体を打ち切るものではない
- `RequestError` は message / code / retryInterval / redirect / unsupportedPropertyTypes を持ち、購読種別を持たない
- `start()` は `Promise<void>` を返し、購読ごとの成否を読む入口がない。失敗したエラーは `onError` にも同じ値で渡る
- `rendezvousTimeout` は生成時に 0 以上 `Number.MAX_SAFE_INTEGER` 以下の整数か検証される
- 待機中の SUBSCRIBE は、解放で session を閉じることで打ち切られる。開始の打ち切りは、既存の巻き戻し (解放の共有と世代の検査) と同じ経路を使える
- `start()` が失敗したときは確保済みを解放し、終端へ進んでいなければ遷移前の state に戻る。やり直しは可能である

## 設計方針

- `MediaSubscriberOptions.startTimeoutMs?: number` を追加する。`start()` の呼び出しから完了までを測る全体の期限 (ミリ秒) であり、接続、catalog の購読と受信、復号器の構成、音声と映像の購読、初期 configure を含む
- 生成時に 1 以上 `Number.MAX_SAFE_INTEGER` 以下の整数だけを受け付け、それ以外は拒否する。未指定は期限なし (現行の挙動) とする
- 期限切れでは、進行中の解放があれば共有し、無ければ既存の巻き戻しを 1 回だけ実行する。解放は session を閉じるため、待機中の SUBSCRIBE は失敗する。期限後に解決した購読は世代の検査で確立させない
- 期限切れの失敗は新しい公開エラー型 `MediaStartTimeoutError` で reject する。issue 1027 の失敗の分類と整合する形にし、1027 が未着手なら本 issue で必要な基底を用意する。再試行可能として分類する。`timeoutMs` と、期限に達した段階 (`connection` / `catalog` / `decoder` / `audio` / `video`) を持つ。`onError` にも同じ値を 1 回だけ渡す。state は他の失敗と同じく遷移前に戻す (解放が先行して `closed` になった場合は `closed` を優先する)
- `rendezvousTimeout` と `startTimeoutMs` の優先順位を定める。`rendezvousTimeout` はワイヤの `RENDEZVOUS_TIMEOUT` であり `SUBSCRIBE` ごとの上限のまま、`startTimeoutMs` はワイヤに載らない全体の上限とする。先に到達した側の失敗が `start()` の結果になる。catalog の受信タイムアウトも残し、先に到達すればその失敗を返す
- 失敗した購読種別は、`RequestError` を包む公開エラー型 `MediaSubscriptionRequestError extends RequestError` で表す。`subscription: "catalog" | "audio" | "video"` を持ち、code / retryInterval / redirect / unsupportedPropertyTypes を引き継ぐ。`instanceof RequestError` は保たれるため、issue 1027 が定める再試行可否の判定は変えない
- 包むのは `RequestError` だけとする。接続とセッションの失敗、catalog の受信タイムアウト、解放による打ち切りは従来の型のまま返す
- 公開ドキュメントのオプションと「`start()` の失敗」の節を更新する

## 完了条件

- `startTimeoutMs` を指定すると、publisher の不在などで購読が確立しないときに、指定した時間で `start()` が `MediaStartTimeoutError` で失敗する
- 期限切れのあと state は遷移前に戻り、確保済みの資源と session は解放される。`start()` をやり直せる
- 待機中の SUBSCRIBE が期限後に解決しても、購読は確立されず `onError` も追加で呼ばれない
- `RequestError` で失敗したとき、`error.subscription` から catalog / 音声 / 映像を判別できる。`instanceof RequestError` と code / retryInterval は従来どおり読める
- `startTimeoutMs` を省略したときの挙動が変わらない
- テスト用の接続で catalog の購読を解決させないまま期限切れにするテスト、音声の `REQUEST_ERROR` で `subscription` が `"audio"` になるテスト、期限切れのあとにやり直せるテストがある
- 公開ドキュメントに期限と購読種別の契約を書く
- 型検査、lint、テストが通る

## 参照

- draft-ietf-moq-transport-23 §9.19.6
- issue 1027 (open)
- issue 0888 (closed)

## 解決方法

{未着手}
