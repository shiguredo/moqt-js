# 購読の start() の失敗を再試行可否で分類できるようにする

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-start-error-classification
- Polished: 2026-12-14

## 目的

`MediaSubscriber.start()` の失敗のうち、catalog の受信タイムアウト、エラー status の PUBLISH_DONE、解放による打ち切り、Session の終了、接続前の GOAWAY、`MalformedTrackError` は素の `Error` や export されていない型で届く。アプリは、再試行しても直らない失敗 (catalog が壊れている、購読要求や認可が誤っている) と、再試行で直りうる失敗 (relay が遅い、Session が切れた) を型で区別できない。区別できないため、恒久の失敗に対しても同じ再試行を繰り返す。

公開ドキュメントも「それ以外の `Error` は型で再試行可否を区別できない」と明記しており、この分類をアプリの責務として残している。購読の再試行を安全に自動化したいアプリにとって、ここが最後の穴になっている。

malformed な catalog は `start()` の reject ではなく `onError` にだけ届き、catalog の受信待ちはタイムアウトまで残る。この場合の `start()` の reject は `catalog receive timeout` になる。malformed な catalog を `start()` の失敗にする変更は本 issue の対象外とし、`onError` に届く値を判定関数で再試行不可として分類できるようにする。

## 現状

- `MediaSubscriber.start()` の reject に載る値は `RequestError` (`code` と `retryInterval` を持つ)、`SessionError` / `WebTransportError` / `DOMException`、`MalformedTrackError`、素の `Error` である
- `MalformedTrackError` は未知の Mandatory Track Property の Type 一覧 (`unsupportedPropertyTypes`) を持つ型として定義されているが、パッケージから export されていない。アプリは `instanceof` でも import でも判定できない。`SUBSCRIBE_OK` の未知の Mandatory Track Property で `start()` の reject に直接載る
- catalog の受信タイムアウトは素の `Error` (`catalog receive timeout`) で、待ちの上限は 5000 ms である
- malformed な catalog の Error は `onError` にだけ届き、catalog の受信待ちを reject しない。`start()` は 5000 ms 後に `catalog receive timeout` で失敗する
- catalog の購読がエラー status の PUBLISH_DONE で終わった場合は素の `Error` (`PUBLISH_DONE with status 0x{code}: {reason}`) で届く。reason が空なら `: {reason}` は付かない
- 解放による打ち切りは素の `Error` (`start aborted: resources were disposed during start`、catalog では `catalog receive aborted: resources disposed` など) で届く
- Session の終了は素の `Error` (`session closed` / `session closed by peer`)、接続前の GOAWAY は素の `Error` (`request stream goaway`) で届く。送信側の再接続対象として、既存の公開ドキュメントも再接続を案内している
- `MoqtError` は `SessionError` と `RequestError` の基底だが、`MalformedTrackError` / `IncompleteDataError` / `ProtocolViolationError` は `Error` を直接継承している
- 公開ドキュメントの「start() の失敗」は relay の REQUEST_ERROR、接続・セッションの失敗、それ以外の 3 分類を定め、3 番目は型で区別できないとしている。2 番目には `DOMException` と素の `Error` も含まれる
- 0842 は正常な PUBLISH_DONE の通知であり、失敗の分類は対象外である。正常な PUBLISH_DONE で catalog の受信待ちがどうなるかは issue 1011、`onCatalog` の例外で `start()` が失敗する経路は issue 0836 が扱っている

## 設計方針

### 対象と型

- 対象は `MediaSubscriber.start()` とする。`MediaPublisher.start(stream)` は対象外である。タイトルと目的の `start()` は購読を指す
- `MediaStartError extends Error` を基底とする。`MoqtError` は継承しない (`MoqtError` は MOQT のエラーコードを持つプロトコルエラーの基底であり、catalog のタイムアウトや解放による打ち切りには対応するコードがないため)
- `MediaStartError` は `retryable: boolean` と `reason: MediaStartErrorReason` を持ち、`cause` を設定できる。`name` は各クラス名に揃える。基底・派生型・理由の型はパッケージのルートから export し、`instanceof` で判定できるようにする
- `MediaStartErrorReason` は少なくとも `"catalog-timeout"` / `"start-aborted"` / `"publish-done"` / `"session-closed"` / `"goaway"` を持つ。issue 1028 が追加する `MediaStartTimeoutError` はこの基底と型を使い、`"start-timeout"` を足す
- 素の `Error` で投げている `start()` 由来の失敗を、メッセージを変えずに次の派生型へ置き換える。既存のテストとドキュメントがメッセージで経路を見分けているため、文言は変えない
  - `catalog receive timeout`: `MediaStartCatalogTimeoutError` (`retryable: true`、`reason: "catalog-timeout"`)
  - 解放による打ち切り: `MediaStartAbortedError` (`retryable: false`、`reason: "start-aborted"`)
  - エラー status の PUBLISH_DONE: `MediaStartPublishDoneError` (`reason: "publish-done"`、`statusCode` と `reasonPhrase` を持ち、`retryable` は下の表で決める)
  - `session closed` / `session closed by peer`: `MediaStartSessionClosedError` (`retryable: true`、`reason: "session-closed"`、元の Error を `cause` に持つ)
  - `request stream goaway`: `MediaStartGoawayError` (`retryable: true`、`reason: "goaway"`、元の Error を `cause` に持つ)
- 上の置き換えは、投げる側または `MediaSubscriber.start()` の失敗経路で行う。`MediaSubscriber.start()` は型付きに置き換えた値を `onError` に通知し、同じ値で reject する。入口の拒否 (`cannot start in state` / `cannot start while closing`) は `onError` に通知せず、素の `Error` のまま reject する
- `MalformedTrackError` は型を変えずにパッケージから export する。未知の Mandatory Track Property は購読要求を直すまで解消しないため、恒久の失敗として分類する
- malformed な catalog は素の `Error` のままとし、`onError` に届く値として判定関数で再試行不可に分類する。`start()` の reject は `catalog receive timeout` (`retryable: true`) のままである。この違いを公開ドキュメントに明記し、アプリは `onError` の分類で malformed な catalog を検知する
- `start(): Promise<void>` の signature は変えず、結果オブジェクトを返す形へは変えない。既存の `await start()` と `catch` の書き方を壊さないためである

### PUBLISH_DONE の分類

draft-ietf-moq-transport-23 §12.4 の各 code の意味に基づき、次のように分類する。

- `retryable: true`: INTERNAL_ERROR (0x0)、TOO_FAR_BEHIND (0x5)、EXCESSIVE_LOAD (0x9)、UPDATE_FAILED (0x8)、UNAUTHORIZED (0x1)、EXPIRED_AUTH_TOKEN (0x7)。認可の 2 つは、トークンを取り直して購読要求をやり直すと解消し得るため再試行可能とする (既存の公開ドキュメントの案内に合わせた設計判断である)
- `retryable: false`: MALFORMED_TRACK (0x12)。購読要求を直すまで解消しない
- 未知の code: 受信経路で `INTERNAL_ERROR` に正規化されるため、`statusCode` は正規化後の値になる。§13 (Grease) により INTERNAL_ERROR と等価に扱うため `retryable: true` とする
- TRACK_ENDED (0x2)、GOING_AWAY (0x4)、EXPIRED (0x6) は購読の正常な終わりであり、エラー status の PUBLISH_DONE としては `start()` の失敗に届かない。これらが catalog の受信待ちを失敗させる経路 (issue 1011) は本 issue の型付きエラーの対象外とし、判定関数では未分類の Error として false を返す
- `PUBLISH_DONE` の `reasonPhrase` が空の場合は、`MediaStartPublishDoneError` の `reasonPhrase` を空文字とし、メッセージに `: {reason}` を付けない

### 判定関数

- 既存の型を含めて `start()` の失敗を 1 か所で分類する `isRetryableStartError(error: unknown): boolean` を公開する
- `MediaStartError` の派生型は自身の `retryable` を返す。`MalformedTrackError` は false を返す
- `RequestError` は `code` と `retryInterval` で判定する。`retryInterval` は `bigint | undefined` である。`retryInterval` が `0n` の場合は false を返し、REDIRECT の追従は妨げない。`0n` でない場合と `undefined` の場合は、次の code 表で判定する
  - true: `DOES_NOT_EXIST`、`TIMEOUT`、`UNAUTHORIZED`、`EXPIRED_AUTH_TOKEN`、`GOING_AWAY`、`EXCESSIVE_LOAD`、`INTERNAL_ERROR`
  - false: `MALFORMED_AUTH_TOKEN`、`NOT_SUPPORTED`、`REDIRECT`、上記以外の code (アプリが `code` と `retryInterval` を読んで上書きできる)
- `UNAUTHORIZED` と `EXPIRED_AUTH_TOKEN` を true とするのは設計判断である。draft §12.3 (Request Error Codes) の `UNAUTHORIZED` は「トークンがまだ有効でない場合は再試行できるかもしれない」とし、`EXPIRED_AUTH_TOKEN` は再試行可否を定めない。既存の公開ドキュメントの案内に合わせる
- `SessionError` は true を返す。`WebTransportError` は true を返し、`WebTransportError` を `DOMException` より先に判定する。`WebTransportError` は環境によっては存在しないため、既存の `globalThis` ガード方式で判定する。`WebTransportError` でない `DOMException` は false を返す (API の誤用や codec の構成失敗)
- `MediaStartSessionClosedError` と `MediaStartGoawayError` は true を返す (派生型は自身の `retryable` を返す)。`MediaStartGoawayError` の再試行は新しい Session を作ることを指す。`onGoaway` の URI を使うか、既存の接続先で新しい Session を作るかをアプリが決める
- 上記以外の素の `Error` (malformed な catalog、`cannot start in state`、入力の検証エラー、issue 1011 の正常終了由来の catalog 失敗、issue 0836 の `catalog receive failed: callback threw` など) は false を返す
- 判定関数の対象は `start()` の reject と、`start()` の開始処理中に `onError` に届く値とする。`start()` 完了後の `onError` 全般を分類する契約ではない。`onError` のすべての値が `start()` の失敗と 1 対 1 に対応するわけではない
- 非 `Error` の値は `onError` へは `new Error(String(error))` に正規化して渡され、`start()` は元の値を reject する。入口の拒否と非 `Error` の値では「同じ値で 1 回通知される」を保証しない。`onError` が throw した場合の既存の挙動も変えない

### ドキュメント

- 公開ドキュメントの「start() の失敗」を更新し、3 分類の 3 番目を型付きの分類へ置き換える。`retryable` の意味、`RequestError` の code 表と `retryInterval` との優先順位、`WebTransportError` と `DOMException` の区別、`MalformedTrackError` が export されたことを書く
- 接続・セッションの失敗の節も更新し、`session closed` / `session closed by peer` / `request stream goaway` が型付きで再試行可能になること、`WebTransportError` は DOMException を継承するため先に判定すること、`WebTransportError` でない `DOMException` は再試行不可であることを書く
- malformed な catalog が `start()` の reject ではなく `onError` に届くこと、`start()` は `catalog receive timeout` で失敗することを書く
- 変更履歴は MOQT のドラフト期間中の扱いに従い更新しない

## 完了条件

- 恒久の失敗と一時的な失敗を型と `retryable` で判別できる
- `MediaStartError` と次の派生型 (`MediaStartCatalogTimeoutError` / `MediaStartAbortedError` / `MediaStartPublishDoneError` / `MediaStartSessionClosedError` / `MediaStartGoawayError`) がパッケージのルートから export され、`instanceof` と `retryable` / `reason` で判別できる。メッセージは従来と同じ情報を含む
- `MediaStartPublishDoneError` が `statusCode` (正規化後の値) と `reasonPhrase` を持ち、`retryable` が表のとおりになる
- catalog の受信タイムアウトと解放による打ち切りが型付きで届き、それぞれ `retryable: true` / `false` になる
- `MalformedTrackError` がパッケージから export され、`unsupportedPropertyTypes` を読める。判定関数は false を返す
- `session closed` / `session closed by peer` / `request stream goaway` が型付きで再試行可能として分類される
- 判定関数が `MediaStartError` / `MalformedTrackError` / `RequestError` (retryInterval 0、非 0、undefined と code 表) / `SessionError` / `WebTransportError` / `DOMException` / 素の `Error` を分類できる
- malformed な catalog は `start()` の reject ではなく `onError` に届き、判定関数で false になる。`start()` は `catalog receive timeout` で失敗することをテストで固定する
- 入口の拒否 (`cannot start in state` / `cannot start while closing`) は `onError` に通知されず、素の `Error` のまま reject されることをテストで固定する
- issue 1011 の正常終了由来の catalog 失敗と issue 0836 の `catalog receive failed: callback threw` は本 issue の型付きエラーの対象外であり、判定関数では false になることをテストで固定する
- 分類ごとの単体テストがあり、公開ドキュメントの失敗の契約が更新されている
- 既存の検証 (型検査・lint・テスト) が通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- draft-ietf-moq-transport-23 §9.4.1 (Retry Interval) / §9.9 (PUBLISH_DONE) / §12.3 (Request Error Codes) / §12.4 (Publish Done Codes) / §13 (Grease)
- issue 0684 (Retry Interval の送信側の扱い)
- issue 0842 (正常な PUBLISH_DONE の通知。失敗の分類は対象外)
- issue 0836 (FETCH 中の `onCatalog` の例外の扱い)
- issue 1011 (正常な PUBLISH_DONE と catalog の受信待ち)
- issue 1028 (start 全体の期限と `MediaStartTimeoutError`。この基底と `reason` を共有する)
- issue 1031 / 1039 / 1040 (`onError` の通知分離。本 issue は `start()` の失敗の分類だけを扱う)

## 解決方法

{未着手}
