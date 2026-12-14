# start() の失敗を再試行可否で分類できるようにする

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-start-error-classification
- Polished: {YYYY-MM-DD}

## 目的

`start()` の失敗のうち、catalog の受信タイムアウト、malformed な catalog、解放による打ち切りは素の `Error` で届く。アプリは、再試行しても直らない失敗 (catalog が壊れている、購読要求や認可が誤っている) と、再試行で直りうる失敗 (relay が遅い、Session が切れた) を型で区別できない。区別できないため、恒久の失敗に対しても同じ再試行を繰り返す。

公開ドキュメントも「それ以外の `Error` は型で再試行可否を区別できない」と明記しており、この分類をアプリの責務として残している。購読の再試行を安全に自動化したいアプリにとって、ここが最後の穴になっている。

## 現状

- `start()` の reject に載る値は `RequestError` (`code` と `retryInterval` を持つ)、`SessionError` / `WebTransportError` / `DOMException`、素の `Error` である
- catalog の受信タイムアウトは素の `Error` (`catalog receive timeout`) で、待ちの上限は 5000 ms である
- catalog の購読がエラー status の PUBLISH_DONE で終わった場合は素の `Error` (`PUBLISH_DONE with status 0x{code}: {reason}`) で届く
- `MalformedTrackError` は未知の Mandatory Track Property の Type 一覧 (`unsupportedPropertyTypes`) を持つ型として定義されているが、パッケージから export されていない。アプリは `instanceof` でも import でも判定できない
- 解放による打ち切りは素の `Error` (`start aborted: resources were disposed during start`、catalog では `catalog receive aborted: resources disposed` など) で届く
- `MoqtError` は `SessionError` と `RequestError` の基底だが、`MalformedTrackError` / `IncompleteDataError` / `ProtocolViolationError` は `Error` を直接継承している
- 公開ドキュメントの「start() の失敗」は relay の REQUEST_ERROR、接続・セッションの失敗、それ以外の 3 分類を定め、3 番目は型で区別できないとしている
- 0842 は正常な PUBLISH_DONE の通知であり、失敗の分類は対象外である

## 設計方針

### 型

- 失敗の分類を持つ基底 (`MediaStartError extends MoqtError`) を追加し、`retryable: boolean` と分類を表す値 (理由の種別) を持たせる。名前は実装時に決める
- 素の `Error` で投げている `start()` 由来の失敗を、メッセージを変えずに基底の派生型へ置き換える。既存のテストとドキュメントがメッセージで経路を見分けているため、文言は変えない
  - catalog の受信タイムアウト: `retryable: true`
  - エラー status の PUBLISH_DONE: `statusCode` と `reason` を持たせ、`retryable` は下の表で決める
  - 解放による打ち切り: `retryable: false`
- `MalformedTrackError` は型を変えずにパッケージから export する。未知の Mandatory Track Property は購読要求を直すまで解消しないため、恒久の失敗として分類する
- malformed な catalog は素の `Error` のままとし、判定関数で再試行不可として扱う。catalog の payload の不整合は relay か publisher が直すまで解消しないため、新しい型を増やさず分類だけで扱う
- `start(): Promise<void>` の signature は変えず、結果オブジェクトを返す形へは変えない。既存の `await start()` と `catch` の書き方を壊さないためである

### PUBLISH_DONE の分類

draft-ietf-moq-transport-23 §12.4 の各 code の意味に基づき、次のように分類する。

- `retryable: true`: INTERNAL_ERROR (0x0)、TOO_FAR_BEHIND (0x5)、EXCESSIVE_LOAD (0x9)、UPDATE_FAILED (0x8)、UNAUTHORIZED (0x1)、EXPIRED_AUTH_TOKEN (0x7)。認可の 2 つはトークンを取り直せば再試行できる
- `retryable: false`: MALFORMED_TRACK (0x12)。購読要求を直すまで解消しない
- 未知の code: §13 (Grease) により INTERNAL_ERROR と等価に扱うため `retryable: true`
- TRACK_ENDED (0x2)、GOING_AWAY (0x4)、EXPIRED (0x6) は購読の正常な終わりであり、`start()` の失敗としては届かない

### 判定関数

- 既存の型を含めて `start()` の失敗を 1 か所で分類する判定関数 (`isRetryableStartError` など) を公開する
- `MediaStartError` の派生型は自身の `retryable` を返す。`MalformedTrackError` は false を返す
- `RequestError` は `code` と `retryInterval` で判定する。`retryInterval` が 0 の場合は、その code だけでは再試行しないことを表すため false を返す。relay が指定した間隔を尊重し、アプリが間隔を上書きできるよう `retryInterval` は引き続き読める
- `SessionError` と `WebTransportError` は再接続で状態が変わりうるため true を返す。どの code だったかは引き続き読める
- `DOMException` と残りの素の `Error` (malformed な catalog、利用者 API の誤用である `cannot start in state`、入力の検証エラーなど) は false を返す
- 判定関数の対象は `start()` の reject と `onError` に届く値の両方とする。`start()` の失敗は `onError` にも同じ値で 1 回通知されるため、同じ分類で読めることを契約にする

### ドキュメント

- 公開ドキュメントの「start() の失敗」を更新し、3 分類の 3 番目を型付きの分類へ置き換える。`retryable` の意味、`retryInterval` との優先順位、`MalformedTrackError` が export されたことを書く
- 変更履歴は MOQT のドラフト期間中の扱いに従い更新しない

## 完了条件

- 恒久の失敗と一時的な失敗を型と `retryable` で判別できる
- catalog の受信タイムアウトとエラー status の PUBLISH_DONE が型付きで届き、メッセージは従来と同じ情報を含む
- `MalformedTrackError` がパッケージから export され、`unsupportedPropertyTypes` を読める
- 解放による打ち切りが型付きで届き、再試行不可として分類される
- 判定関数が `RequestError` / `SessionError` / `WebTransportError` / `DOMException` / 素の `Error` を分類できる
- 分類ごとの単体テストがあり、公開ドキュメントの失敗の契約が更新されている
- 既存の検証 (型検査・lint・テスト) が通る

## 参照

- draft-ietf-moq-transport-23 §9.4.1 (Retry Interval) / §9.9 (PUBLISH_DONE) / §12.4 (Publish Done Codes) / §13 (Grease)
- issue 0684 (Retry Interval の送信側の扱い)
- issue 0842

## 解決方法

{未着手}
