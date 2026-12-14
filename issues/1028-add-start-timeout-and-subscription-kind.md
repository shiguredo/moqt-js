# 購読の start() 全体の期限と、失敗した購読種別を扱えるようにする

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-start-timeout-and-subscription-kind
- Polished: 2026-12-14
- Deps-Open: 1027

## 目的

`MediaSubscriberOptions.rendezvousTimeout` は catalog / 音声 / 映像の各 SUBSCRIBE に載るため、`start()` は同じ時間を最大 3 回分待ち得る。アプリが `start()` 全体に許す時間を指定する入口がないため、publisher が現れないときに待ちが積み上がり、画面に何も出ないまま待ち続ける。また、`start()` が `RequestError` で失敗しても、catalog / 音声 / 映像のどれが失敗したかを区別できず、再試行の対象を絞れない。

## 現状

- `MediaSubscriberOptions.rendezvousTimeout` は catalog / 音声 / 映像の SUBSCRIBE にそのまま渡る。公開ドキュメントも、`SUBSCRIBE` ごとの上限であるため `start()` は catalog / 音声 / 映像の最大 3 回分待ち得ると明記する
- `start()` は接続、catalog の購読と受信、出力の作成、復号器の構成、音声と映像の購読を直列に進める。全体の期限を持つタイマーはない
- catalog の受信タイムアウト (5000 ms) は `SUBSCRIBE_OK` を受けてから数える別の上限であり、`start()` 全体を打ち切るものではない
- `RequestError` は message / code / retryInterval / redirect / unsupportedPropertyTypes を持ち、購読種別を持たない
- `start()` は `Promise<void>` を返し、購読ごとの成否を読む入口がない。開始処理中の失敗は `onError` にも同じ値で渡る
- `rendezvousTimeout` は生成時に 0 以上 `Number.MAX_SAFE_INTEGER` 以下の整数か検証される。ローカルのタイマーには `MAX_SETTIMEOUT_DELAY` (2,147,483,647 ms) の上限がある
- 待機中の SUBSCRIBE は、解放で session を閉じることで打ち切られる。ただし接続の `await` 中は `this.session` が未代入なので閉じられない
- start の巻き戻しは `disposeAllResources` を直接呼ぶ。`runDisposal` による解放の共有は `stop()` / `close()` / ピア起点の close だけが使う
- `start()` が失敗したときは確保済みを解放し、終端へ進んでいなければ遷移前の state に戻る。やり直しは可能である

## 設計方針

### 期限

- `MediaSubscriberOptions.startTimeoutMs?: number` を追加する。`start()` の呼び出しから完了までを測る全体の期限 (ミリ秒) であり、接続、catalog の購読と受信、出力の作成、復号器の構成、音声と映像の購読、初期 configure を含む
- 生成時に 1 以上 2,147,483,647 以下の整数だけを受け付け、それ以外は拒否する。これは `setTimeout` の上限 (`MAX_SETTIMEOUT_DELAY`) であり、2^31 - 1 を超える遅延は 0 に丸められて即発火するためである。未指定は期限なし (現行の挙動) とする
- 期限切れは試行 ID (`startAttempt`) で扱う。`start()` の呼び出しごとに試行 ID を採番し、期限切れのタイマーは「その試行を終端にした」ことを記録してから、`start()` の Promise を `MediaStartTimeoutError` で reject する。待機中の `await` の決着は待たない (接続の `await` は解放で打ち切れないため)
- 期限切れの reject と同時に `runDisposal` を開始し、確保済みの資源と session を解放する。接続中で `this.session` が未代入の場合は、解放は何もせず、遅れて解決した session を `connectToServer` の既存の世代検査で閉じる
- 期限切れの後、同じ `start()` の内部チェーンは残る。内部チェーンの catch は、自分が現在の試行でなくなっていれば `onError` を通知せず、state も動かさず、自分が確保した資源だけを解放する。現在の `this.session` や新しい試行の資源を掴んで閉じない
- 期限切れの後に再 `start()` した場合、旧チェーンの catch が新しい session / 出力 / デコーダを破棄せず、state を巻き戻さないことをテストで固定する。再 `start()` は解放の完了を待たず、既存の `cannot start while closing` の判定に従う
- 期限切れの後、catalog / 音声 / 映像の `error` コールバックが届いても `onError` に追加で流さない。issue 1032 の世代付けの扱いに合わせる
- 最初の失敗が確定したらタイマーを止め、その失敗を期限切れで上書きしない。期限切れの `onError` は 1 回だけ通知する
- `rendezvousTimeout` はワイヤの `RENDEZVOUS_TIMEOUT` であり `SUBSCRIBE` ごとの上限のまま、`startTimeoutMs` はワイヤに載らない全体の上限とする。先に到達した側の失敗が `start()` の結果になる。catalog の受信タイムアウトも残し、先に到達すればその失敗を返す
- `MediaStartTimeoutError` は issue 1027 の `MediaStartError` を継承し、`reason: "start-timeout"`、`retryable: true`、`timeoutMs` を持つ。期限に達した段階 (`stage`) は `"connection"` / `"catalog"` / `"output"` / `"decoder"` / `"audio"` / `"video"` のいずれかとする。`timeoutMs` は実効値 (指定値) とする
- `MediaStartTimeoutError` はパッケージのルートから export し、`isRetryableStartError` が true を返す。`MediaStartErrorReason` に `"start-timeout"` を足す (1027 の設計に含まれる)
- 基底 (`MediaStartError` / `MediaStartErrorReason` / `isRetryableStartError`) は issue 1027 が定義する。本 issue は 1027 の実装を前提とし、同じ基底を再定義しない (`Deps-Open: 1027`)

### 購読種別

- 失敗した購読種別は、`RequestError` を包む公開エラー型 `MediaSubscriptionRequestError extends RequestError` で表す。`subscription: "catalog" | "audio" | "video"` を持ち、code / retryInterval / redirect / unsupportedPropertyTypes を引き継ぐ。`instanceof RequestError` は保たれるため、issue 1027 が定める再試行可否の判定は変えない
- 包むのは `RequestError` だけとする。catalog の受信タイムアウト、解放による打ち切り、Session の失敗は包まない。1027 の実装後はそれぞれ `MediaStartCatalogTimeoutError` / `MediaStartAbortedError` / `MediaStartSessionClosedError` で届く。1027 未実装なら現行の型のまま届く
- 既存のテスト `start: 購読の REQUEST_ERROR は RequestError として届く` は、`MediaSubscriptionRequestError` で届き `subscription` が読めることを固定する形に更新する

### ドキュメント

- 公開ドキュメントの `MediaSubscriberOptions` に `startTimeoutMs` を追加し、上限と既定値を書く
- 「`start()` の失敗」に `MediaStartTimeoutError` と `MediaSubscriptionRequestError` の契約を追加する。`isRetryableStartError` の結果と、`subscription` の読み方を書く
- 「状態遷移」の `"subscribing"` の記述を更新し、`startTimeoutMs` を指定した場合は `start()` が購読確立前に返り得ることを書く
- catalog の受信タイムアウト (5000 ms) の記述に、`startTimeoutMs` がそれより短ければ `MediaStartTimeoutError` が先に返ることを追記する
- `rendezvousTimeout` の「最大 3 回分待ち得る」の記述に、`startTimeoutMs` との早い方が `start()` の上限になることを追記する
- 変更履歴は MOQT のドラフト期間中の扱いに従い更新しない

## 完了条件

- `startTimeoutMs` を指定すると、publisher の不在などで購読が確立しないときに、指定した時間で `start()` が `MediaStartTimeoutError` で失敗する。接続の `await` が解決しない場合も、指定した時間で失敗する
- 期限切れのあと state は遷移前に戻り、確保済みの資源と session は解放される。`start()` をやり直せる
- 期限切れのあと旧チェーンの catch が、新しい試行の session / 資源 / state / `onError` に影響しないことをテストで固定する
- 待機中の SUBSCRIBE が期限後に解決しても、購読は確立されず `onError` も追加で呼ばれない
- `RequestError` で失敗したとき、`error.subscription` から catalog / 音声 / 映像を判別できる。`instanceof RequestError` と code / retryInterval は従来どおり読める
- `MediaStartTimeoutError` が `MediaStartError` を継承し、`reason: "start-timeout"`、`retryable: true`、`timeoutMs`、`stage` を持ち、パッケージのルートから export され、`isRetryableStartError` が true を返す
- `startTimeoutMs` の境界値 (1、2,147,483,647、0、2,147,483,648、非整数) の検証テストがある
- `startTimeoutMs` を省略したときは全体の期限が設定されず、期限切れによる失敗は起きない。購読種別の `MediaSubscriptionRequestError` への変更を除き、既存の挙動を変えない
- テスト用の接続で catalog の購読を解決させないまま期限切れにするテスト、音声の `REQUEST_ERROR` で `subscription` が `"audio"` になるテスト、期限切れのあとにやり直せるテストがある
- 公開ドキュメントに期限と購読種別の契約を書き、指定した節 (オプション、`start()` の失敗、状態遷移、catalog の受信タイムアウト、`rendezvousTimeout`) を更新する
- 型検査、lint、テストが通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- draft-ietf-moq-transport-23 §9.19.6
- issue 1027 (open。`MediaStartError` / `MediaStartErrorReason` / `isRetryableStartError`)
- issue 1032 (古い試行の `error` を通知しない世代付け)
- issue 0888 (closed)

## 解決方法

{未着手}
