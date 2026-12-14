# namespace 告知の終了通知と、同じ Session での再告知を追加する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-namespace-publication-fin-and-reannounce
- Polished: {YYYY-MM-DD}

## 目的

高レベル API で namespace を告知した後、ピアの FIN で告知だけが終わってもコールバックが無く、`MediaPublisher.namespacePublication.state` をポーリングするしかない。告知の終了を観測できないと、配信を続けたまま告知をやり直す判断ができない。

また、告知が終わった後に同じ Session で告知をやり直す API が無い。`stop()` / `start()` は Session を閉じて作り直すため、配信中の音声と映像の購読が切れる。告知だけを再送する入口を追加する。

## 現状

- `MediaPublisher.namespacePublication` は告知の状態を `"active"` / `"closed"` で返す。告知を開始したときだけ値を持つ
- 確立後の RESET_STREAM はリクエスト単位の `error` から高レベル publisher の `onError` に流れる。GOAWAY は `onGoaway` に流れる
- ピアの FIN は graceful な終了として扱われ、低レベル API はエラーを通知しない。高レベル API も `state` が `"closed"` になるだけで、終了を知らせるコールバックは無い
- 高レベルの `MediaPublisher` には告知だけを再送する操作が無い。`announceNamespace` を有効にしたとき、告知は `start()` の中で 1 回だけ送られる
- `stop()` は Session を閉じ、`start()` で再接続する。告知をやり直すために `stop()` / `start()` を使うと、配信中の購読が切れる
- 低レベルの `NamespacePublicationCallbacks` には `error` と `goaway` があるが、確立後の FIN を通知するコールバックは無い
- GOAWAY による終了理由を publication 単位で観測する件は issue 0928 が扱う。本 issue は終了の通知と再告知に限定する

## 設計方針

告知の終了を型付きで通知し、同じ Session で告知だけを再送できるようにする。

- 低レベルの `NamespacePublicationCallbacks` に `end?: (end: NamespacePublicationEnd) => void` を追加する。公開型 `NamespacePublicationEnd` は `reason` (`"fin"` / `"reset"` / `"goaway"`) と `error` (`"reset"` のときの失敗理由、それ以外は null) を持つ
- 高レベルの `MediaPublisherCallbacks` に `onNamespacePublicationEnd?: (end: NamespacePublicationEnd) => void` を追加し、低レベルの `end` をそのまま流す
- 通知は publication ごとに 1 回だけ行う。FIN と RESET は `namespacePublication.state` が `"closed"` になった後、GOAWAY は受信した時点で行う。GOAWAY の後に FIN または RESET で `state` が `"closed"` になっても通知は増やさない
- FIN では `reason: "fin"` を通知する。RESET_STREAM では既存どおり `onError` を呼んだ後に `reason: "reset"` と `error` を通知する。GOAWAY では既存どおり `onGoaway` を呼んだ後に `reason: "goaway"` を通知する
- GOAWAY の新しい Session URI は既存の `onGoaway` が運ぶ。`NamespacePublicationEnd` には載せず、issue 0928 の `goawayUri` と重複させない
- `done()` による撤回、`stop()` / `close()` の解放、ピア起点のセッション終了では `end` を通知しない。利用者の操作による終了と、観測したい終了を区別する
- `MediaPublisher` に `reannounceNamespace(): Promise<void>` を追加する。現在の Session で同じ namespace の `PUBLISH_NAMESPACE` を送り、確立したら `namespacePublication` を新しい `"active"` の publication に置き換える。配信と購読は変更しない
- `reannounceNamespace()` は `announceNamespace` を有効にした `start()` の後だけ受け付ける。次の場合は reject し、状態と告知を変えない
  - 告知が `"active"` のまま (`done()` を先に呼ぶ。GOAWAY の後も `state` は `"active"` のままなので、再告知ではなく既存の `onGoaway` に従って新しい Session へ移行する)
  - `announceNamespace` が無効
  - state が `"closed"` または `"stopped"` (再開は `start()` を使う)
  - `start()` の実行中、または解放の進行中
- 再告知の失敗は `reannounceNamespace()` の reject で返す。確立前の `REQUEST_ERROR` を `onError` と二重に通知しない。セッションを閉じる原因では既存どおり `onError` / `onClose` が呼ばれ、Promise も reject される
- 再告知は現在の Session の認可トークンを使う。トークンを更新する必要がある場合は publisher を作り直す。`reannounceNamespace()` の中で新しいトークンは解決しない
- 再告知で確立した publication も、終了時に同じ `onNamespacePublicationEnd` を 1 回呼ぶ
- `pause()` / `resume()` が告知に影響しない既存の契約を変えない
- issue 1025 が扱う `done()` の失敗の観測とは分ける。本 issue では `done()` の失敗の型付き通知を扱わない

## 完了条件

- 告知の確立後にピアが FIN で要求ストリームを閉じると、`onNamespacePublicationEnd` が `reason: "fin"` で 1 回呼ばれ、`state` は `"closed"` になる
- 確立後に RESET_STREAM を受けると、既存どおり `onError` が 1 回呼ばれ、`onNamespacePublicationEnd` が `reason: "reset"` と `error` で 1 回呼ばれる
- 要求ストリームで GOAWAY を受けると、既存どおり `onGoaway` が呼ばれ、`onNamespacePublicationEnd` が `reason: "goaway"` で 1 回呼ばれる。その後の FIN / RESET で二重に呼ばれない
- `done()`、`stop()`、`close()`、ピア起点のセッション終了では `onNamespacePublicationEnd` が呼ばれない
- 告知が終わった後、配信を続けたまま `reannounceNamespace()` で同じ Session の告知を再送でき、`namespacePublication` が新しい `"active"` を返す。音声と映像の購読は切れない
- 告知が `"active"` のまま呼んだ場合、`announceNamespace` が無効な場合、state が `"closed"` / `"stopped"` の場合、`start()` の実行中または解放の進行中に呼んだ場合は reject し、状態と告知を変えない
- 再告知の失敗で `onError` が二重に呼ばれない
- 終了通知の契機と単発性、再告知の前提と失敗、配信と購読が切れないことを固定するテストがある
- 高レベル API と低レベル API の公開ドキュメントに、終了通知の契機・順序・単発性、再告知の前提と失敗時の契約、`done()` / `stop()` / `close()` との区別を記述する
- 既存のチェック (整形・lint・型チェック) とテストが通る

## 参照

- draft-ietf-moq-transport-23 §4.1
- draft-ietf-moq-transport-23 §6.4.2.2
- draft-ietf-moq-transport-23 §9.2
- draft-ietf-moq-transport-23 §9.13
- issue 0928
- issue 1025

## 解決方法

{未着手}
