# 切断理由の通知と、close 後の復帰を扱えるようにする

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/change-subscriber-close-recovery
- Polished: 2026-12-14
- Deps-Open: 1027

## 目的

`onClose` は引数を持たず、`onError` も回復可能性を持たない。`closed` は `start()` の終端であり、ピア起点の close の後は同じインスタンスで `start()` を呼べない。会議アプリでは瞬断で通話が終わり、インスタンスを作り直す必要がある。アプリは切断の理由と、復帰してよいかを型で判断できない。

## 現状

- `MediaPublisherCallbacks` / `MediaSubscriberCallbacks` の `onClose` は引数なし、`onError` は `Error` だけを受け取る
- `start()` は `created` と `stopped` からだけ呼べ、`closed` では `cannot start in state` で拒否される
- ピア起点の close は解放のあとに `closed` へ遷移し、`onClose` を 1 回だけ通知する。解放が失敗した場合は `onError` だけを通知し、`closed` には遷移せず `onClose` も呼ばない
- 低レベルの `ConnectCallbacks.close` は `WebTransportCloseInfo` を受け取るが、高レベル API はこれを捨てて引数なしで扱う
- そのセッションで観測した `SessionError` の code と、GOAWAY の新しい Session URI は `onError` / `onGoaway` で別々に届き、close の理由としてはまとまらない
- `onGoaway` は制御ストリームとリクエストストリームの両方の GOAWAY で呼ばれ、`lastGoawayUri` も両方で更新される。リクエストストリームの GOAWAY はその要求だけの移行であり、セッションと `onClose` は変わらない
- `onError` は購読・配信の失敗以外にも、Track の不在 (issue 1039) と復号器のエラー (issue 1040) に使われている。どちらも専用のコールバックへ分離する設計が別 issue にある
- 自動再接続と `reconnect()` はない。GOAWAY のあとは、アプリが新しいインスタンスを作る契約である
- 正常な PUBLISH_DONE の通知は issue 0842 の範囲であり、本 issue では扱わない

## 設計方針

### 切断理由 (MediaCloseInfo)

- `MediaPublisherCallbacks.onClose` / `MediaSubscriberCallbacks.onClose` を `(info: MediaCloseInfo) => void` にする。公開型 `MediaCloseInfo` はパッケージのルートから export する
- `MediaCloseInfo` のフィールドは次のとおりとする
  - `source: "user" | "peer"`。`"user"` は `close()` による終端、`"peer"` は `close()` 以外の終端 (ピア起点の close と、ライブラリが検出してセッションを閉じた場合を含む)。`close()` とピア起点の close の解放が重なった場合は、終端を決めた側の既存の優先順位に従う
  - `closeCode: number | null`。`ConnectCallbacks.close` の `WebTransportCloseInfo.closeCode` をそのまま入れる。ユーザーの `close()` では得られないため null
  - `closeReason: string | null`。`WebTransportCloseInfo.reason` をそのまま入れる。得られない場合は null。WebTransport の `reason` と名前が衝突しないよう `closeReason` とする
  - `sessionError: SessionError | null`。そのセッションで最後に観測した `SessionError`。無ければ null。`SessionError` 以外の Error (セッションを閉じない読み取りエラー、アプリコールバックの throw) は入れない
  - `newSessionUri: string | null`。そのセッションの制御ストリームで最後に受けた GOAWAY の新しい Session URI。無ければ null。0 バイトの URI は空文字列 `""` のまま入れる。リクエストストリームの GOAWAY は入れない (既存の `onGoaway` だけが通知する)
- `closeCode` / `closeReason` はユーザーの `close()` では null とし、`onClose` の 1 回の終端につき 1 回だけ通知する
- `onClose` は 1 回の終端につき 1 回とし、`reconnect()` に成功して再び終端に達した場合はもう 1 回通知する。`reconnect()` の失敗では通知しない。公開ドキュメントの「1 回だけ」の記述をこの意味に直す

### エラーの回復可能性 (MediaErrorRecovery)

- `MediaPublisherCallbacks.onError` / `MediaSubscriberCallbacks.onError` を `(error: Error, recovery: MediaErrorRecovery) => void` にする。公開型 `MediaErrorRecovery` はパッケージのルートから export する。第 2 引数を省略する呼び出しは残さない
- `MediaErrorRecovery` の値は次の 4 つとする
  - `"continue"`: 購読・配信が続いている。同じインスタンスでそのまま続けられる
  - `"restart"`: 購読・配信は動いていないか終わったが、同じインスタンスで `start()` をやり直せる (`stop()` のあとに `start()` する場合も含む)。やり直して成功する見込みや、インスタンスを作り直す必要があるかは、issue 1027 の `isRetryableStartError` と error の `code` / `retryInterval` から判断する
  - `"reconnect"`: Session を失った。`onClose` のあとに `reconnect()` を呼ぶと新しい Session で再開できる
  - `"fatal"`: 同じインスタンス・同じ設定では復帰できない。設定や購読要求を見直すか、別のインスタンスを作る必要がある。`start()` / `reconnect()` の完了後に `onSessionError` で届いた `SessionError` の終了理由が認可の code (`UNAUTHORIZED` / `EXPIRED_AUTH_TOKEN`) の場合もここに含み、新しいトークンでインスタンスを作り直す
- 分類は呼び出し箇所ではなく、Error の種類と現在の state で決める
  - `onSessionError` に届く `SessionError` のうち、`start()` / `reconnect()` の完了後に届いたものは、認可の code (`UNAUTHORIZED` / `EXPIRED_AUTH_TOKEN`) なら `"fatal"`、それ以外なら `"reconnect"` とする。Session を閉じない Error (読み取りエラー、アプリコールバックの throw) は `"continue"` とする
  - `start()` の実行中に届いた `SessionError` は開始の失敗として扱い、下の `start()` の失敗の規則で判定する。同じ原因で `onSessionError` と `start()` の失敗の両方が通知される場合は、`onError` を 1 回だけ (開始の失敗の通知) にまとめ、recovery も開始の失敗の分類に揃える
  - Session を失った後の解放の失敗で `onClose` が呼ばれない場合は `"reconnect"` とし、アプリは `close()` で解放を回収してから `reconnect()` を呼ぶ
  - エラー status の PUBLISH_DONE は issue 1027 の PUBLISH_DONE の code 分類に従い、再試行可能な code は `"restart"`、`MALFORMED_TRACK` は `"fatal"` とする。`start()` の失敗に載る場合は下の `start()` の失敗の規則を優先する
  - `start()` の失敗の recovery は、次の順で決める
    1. 解放 (close / ピア起点の close) が先行している場合 (`state` が `"closed"` か、`closing` / `disposalInFlight` が進行中) は `"reconnect"` (`onClose` のあとに `reconnect()` を呼ぶ)
    2. `MediaSubscriber` は issue 1027 の `isRetryableStartError` が true なら `"restart"`、false なら `"fatal"` とする
    3. `MediaPublisher` は `"restart"` とする (出版社側の `start()` 失敗の再試行可否は本 issue の対象外)
  - やり直して成功する見込みは `isRetryableStartError` だけでなく `code` と `retryInterval` でも変わる。認可の code の再試行は issue 1027 の公開ドキュメントの案内に従う (媒体トラックは `getAuthorizationToken` の再呼び出し、catalog は `authorizationToken` を更新してインスタンスを作り直す)。`retryInterval` が `0n` の `RequestError` と `MALFORMED_TRACK` は `"fatal"` になり、同じ設定のままでは再試行しない
  - 解放が進行していない `start()` の失敗では state が遷移前に戻るため、次の `start()` は呼べる
  - 購読・配信が続く失敗 (保留キューの上限超過、前処理の期限、catalog の live のエラーなど) は `"continue"` とする
- issue 1039 の `onTrackMissing` と issue 1040 の `onDecoderError` で `onError` から外れる通知は本 issue の分類の対象外とする。本 issue が先に実装される場合、Track の不在と復号器のエラーは `"continue"` とし、1039 / 1040 の実装時に通知ごと削除する
- `onError` の型を変えるため、既存の第 1 引数だけを使う呼び出しはそのまま動く。第 2 引数を使わない実装は減るが、型の検査で漏れを防げる

### close 後の復帰 (reconnect)

- `MediaSubscriber.reconnect(url?: string): Promise<void>` と `MediaPublisher.reconnect(stream: MediaStream, url?: string): Promise<void>` を追加する
- 呼べるのは `"closed"` からだけとし、それ以外の state では `cannot reconnect in state` で拒否する。`start()` / `stop()` / `close()` は従来どおりの state で受け付ける
- 呼ぶと state を `"closed"` から `"created"` に遷移させ (`onStateChange` を通知)、そのあと `start()` と同じ開始の経路を実行する。開始の本体は `start()` と共通にし、state の入口と失敗時の扱い (state を `closed` に戻し、`onError` を通知しない) だけを分ける
- 接続先は、生成時に渡された URL と、前回の `reconnect()` で指定した URL を保持する。`url` を省略した場合は最後に使った URL を使う。`url` に空文字列を指定した場合は、draft-ietf-moq-transport-23 §9.2 の 0 バイトの新しい Session URI (現在の URI を再利用する) として同じく最後に使った URL を使う。したがって `onGoaway("")` に対しては `reconnect()` または `reconnect("")` を呼べる
- `reconnect()` の実行中 (`reconnectInFlight`) は、`start()` を `cannot start while reconnecting` で拒否する。`stop()` / `close()` は従来どおり受け付け、実行中の解放と終端の優先順位は `start()` 中と同じにする。`reconnect()` の 2 回目の呼び出しは state が `"closed"` でないため拒否される
- `reconnect()` が失敗した場合は state を `"closed"` に戻し (`onStateChange` を通知)、Promise を reject する。呼び出し元が `await` で観測できるため `onError` は通知せず、`onClose` も通知しない。呼び直せる
- `reconnect()` が `close()` / ピア起点の close と競合した場合は、state と終端の扱いを既存の優先順位に従わせ、reconnect 側は state を書き換えず reject だけを行う。`close()` が成功して `closed` に達していれば state は `closed` のままで `onClose` は 1 回、`close()` が失敗して終端に進んでいなければ state は変わらず、アプリは `close()` を呼び直して解放を回収する
- `reconnect()` のあとに旧セッションの close やエラーが届いても、世代の検査で新しいセッションと資源を壊さない
- ユーザーの `close()` の後も `reconnect()` で復帰できる。`closed` は `start()` の終端という記述を残し、`reconnect()` だけが例外であることを型の JSDoc と公開ドキュメントに書く

### ドキュメント

- 公開ドキュメントの publisher / subscriber のコールバックの節に `MediaCloseInfo` のフィールドと `source` の意味、`MediaCloseInfo` の `onClose` への引数を書く
- `onError` の節に `MediaErrorRecovery` の 4 値と分類の規則、`reconnect` の使い方 (onClose の後、解放が失敗した場合は close() の後) を書く
- 状態の節に `reconnect()` を追加し、`closed` は `start()` の終端であること、`reconnect()` は `closed` から呼べること、`reconnect()` 中の `start()` を拒否することを書く
- GOAWAY の扱いの節に、制御ストリームの GOAWAY の URI が `MediaCloseInfo.newSessionUri` に載ること、リクエストストリームの GOAWAY は載らないこと、`reconnect(url)` に渡せることを書く
- 変更履歴は MOQT のドラフト期間中の扱いに従い更新しない

## 完了条件

- ピア起点の close で `onClose` が `MediaCloseInfo` を受け取り、`source` が `"peer"` になる。利用者起点の `close()` では `"user"` になる
- `MediaCloseInfo` から `closeCode` / `closeReason` (WebTransport の close 情報)、`sessionError` (そのセッションで最後に観測した `SessionError`)、`newSessionUri` (制御ストリームの最後の GOAWAY の URI) が読める。ユーザーの `close()` では `closeCode` / `closeReason` が null になり、リクエストストリームの GOAWAY は `newSessionUri` に入らない
- `onError` の第 2 引数から、購読・配信を続けてよいか (`continue`)、同じインスタンスで `start()` をやり直せるか (`restart`。やり直して成功する見込みは issue 1027 の分類と `code` / `retryInterval` で判断する)、`onClose` の後に `reconnect()` で復帰できるか (`reconnect`)、同じインスタンス・同じ設定では復帰できないか (`fatal`) を型で判別できる
- `MediaSubscriber.start()` の失敗で、解放が先行している場合 (state が `closed` または解放が進行中) は `reconnect`、それ以外は `isRetryableStartError` が true なら `restart`、false なら `fatal` が渡る。エラー status の PUBLISH_DONE は再試行可能な code なら `restart`、`MALFORMED_TRACK` なら `fatal`。`start()` 完了後に `onSessionError` で届く `SessionError` は認可の code (`UNAUTHORIZED` / `EXPIRED_AUTH_TOKEN`) なら `fatal`、それ以外は `reconnect`、購読が続く失敗は `continue` が渡る
- ピア起点の close のあとに `reconnect()` を呼ぶと、同じインスタンスで購読または配信が再開する。`reconnect()` は `closed` 以外からは `cannot reconnect in state` で拒否され、実行中の `start()` は `cannot start while reconnecting` で拒否される
- `reconnect()` が失敗すると state が `closed` に戻り、`onError` と `onClose` を通知せずに reject して呼び直せる。`close()` と競合した場合は state を close 側の結果に従わせ、reconnect は reject だけを行う。`reconnect(url)` の URL が次の接続先として使われ、`reconnect("")` と `reconnect()` は最後に使った URL を使う
- `start()` の実行中に `SessionError` が届いた場合、`onError` は開始の失敗として 1 回だけ通知され、recovery は開始の失敗の分類に従う
- `reconnect()` のあとに旧セッションの close が届いても、新しいセッションは閉じない
- 公開ドキュメントの publisher / subscriber のコールバック、状態、GOAWAY の扱いの節を更新する
- 型検査、lint、テストが通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- draft-ietf-moq-transport-23 §6.6 (Termination) / §9.2 (GOAWAY) / §12.2 (Session Termination Codes)
- issue 0842 (open)
- issue 0891 (closed)
- issue 1027 (open。start の失敗の分類 `isRetryableStartError`)
- issue 1039 (open。Track の不在を `onTrackMissing` へ分離)
- issue 1040 (open。復号器のエラーを `onDecoderError` へ分離)

## 解決方法

{未着手}
