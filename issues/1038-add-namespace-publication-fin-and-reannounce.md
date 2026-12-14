# namespace 告知の終了通知と、同じ Session での再告知を追加する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-namespace-publication-fin-and-reannounce
- Polished: 2026-12-14

## 目的

高レベル API で namespace を告知した後、ピアの FIN で告知だけが終わってもコールバックが無く、`MediaPublisher.namespacePublication.state` をポーリングするしかない。告知の終了を観測できないと、配信を続けたまま告知をやり直す判断ができない。

また、告知が終わった後に同じ Session で告知をやり直す API が無い。`stop()` / `start()` は Session を閉じて作り直すため、配信中の音声と映像の購読が切れる。告知だけを再送する入口を追加する。

## 現状

- `MediaPublisher.namespacePublication` は告知の状態を `"active"` / `"closed"` で返す。告知を開始したときだけ値を持つ
- 確立後の RESET_STREAM はリクエスト単位の `error` から高レベル publisher の `onError` に流れる。GOAWAY は `onGoaway` に流れるが、`onGoaway` は直前と同じ URI の連続通知を抑止する
- ピアの FIN は graceful な終了として扱われ、低レベル API はエラーを通知しない。高レベル API も `state` が `"closed"` になるだけで、終了を知らせるコールバックは無い
- 高レベルの `MediaPublisher` には告知だけを再送する操作が無い。`announceNamespace` を有効にしたとき、告知は `start()` の中で 1 回だけ送られる
- `stop()` は Session を閉じ、`start()` で再接続する。告知をやり直すために `stop()` / `start()` を使うと、配信中の購読が切れる。`stop()` と `close()` は受け付けた後に音声の末尾 flush などを待つため、解放の進行中も publication の要求ストリームの読み取りは続く
- 低レベルの `NamespacePublicationCallbacks` には `error` と `goaway` があるが、確立後の FIN を通知するコールバックは無い
- 確立前の FIN は低レベルの `error` も `goaway` も呼ばずに要求を reject し、高レベルの `start()` は失敗する。確立前の RESET と `REQUEST_ERROR` は `error`、GOAWAY は `goaway` を呼んだうえで要求を reject し、高レベルの `start()` は失敗する (RESET の通知はセッション終了起源などでは通知しない既存の条件に従う)
- 要求ストリームで受けた GOAWAY は `NamespacePublication.state` を変えず、書き込み側だけを閉じて読み取りを続ける。その後の FIN / RESET で `state` が `"closed"` になり、台帳から外れる。制御ストリームの GOAWAY は内部フラグを立て (`Session.goawayReceived` で観測できる)、以降の `PUBLISH_NAMESPACE` の送信を拒否する
- 高レベルの `MediaPublisher` は GOAWAY をすべてセッション全体の再接続として扱い、単一リクエストの再発行 API を持たない (issue 0943 が open)
- GOAWAY による終了理由を publication 単位で観測する件は issue 0928 が `NamespacePublication.goawayUri` を追加しようとしている。本 issue は終了の通知と再告知を扱い、URI は運ばない
- issue 1025 は `done()` の失敗の観測を扱い、告知の終了通知は本 issue が扱う前提で書かれている

## 設計方針

告知の終了を型付きで通知し、同じ Session で告知だけを再送できるようにする。

### 終了通知

- 低レベルの `NamespacePublicationCallbacks` に `end?: (end: NamespacePublicationEnd) => void` を追加する。公開型 `NamespacePublicationEnd` は `reason` (`"fin"` / `"reset"` / `"goaway"`) と `error` (`"reset"` のときの失敗理由、それ以外は null) を持つ
- 高レベルの `MediaPublisherCallbacks` に `onNamespacePublicationEnd?: (end: NamespacePublicationEnd) => void` を追加し、低レベルの `end` をそのまま流す
- `end` は `REQUEST_OK` を受けて確立した publication でだけ呼ぶ。確立前の FIN / RESET / GOAWAY / `REQUEST_ERROR` では呼ばず、既存の失敗の通知 (`error` / `goaway` と `start()` の失敗) に従う
- 通知は publication ごとに 1 回だけ行う。FIN と RESET は `NamespacePublication.state` が `"closed"` になった後、GOAWAY は受信した時点で行う。GOAWAY の後に FIN または RESET で `state` が `"closed"` になっても通知は増やさない
- 順序とレベル: 低レベルでは FIN で `end(reason: "fin")`、RESET では既存の `error` の後に `end(reason: "reset")`、GOAWAY では既存の `goaway` の後に `end(reason: "goaway")` を呼ぶ。高レベルでは FIN で `onNamespacePublicationEnd`、RESET では既存の `onError` の後に `onNamespacePublicationEnd`、GOAWAY では既存の `onGoaway` が呼ばれた場合はその後に `onNamespacePublicationEnd` を呼ぶ
- 高レベルの `onGoaway` は直前と同じ URI の連続通知を抑止するため、GOAWAY の `onNamespacePublicationEnd` は `onGoaway` の呼び出し有無にかかわらず 1 回通知する。`onGoaway` の抑止の規則は変えない
- GOAWAY の新しい Session URI は既存の `onGoaway` が運ぶ。`NamespacePublicationEnd` には載せず、issue 0928 の `goawayUri` と重複させない。issue 0928 は URI の観測を、本 issue は終了通知を担当する
- リクエスト単位の GOAWAY の終了を publication の `end` で通知する点は、購読 (issue 1041) が GOAWAY では `end` を呼ばず `goaway` だけを通知するのと異なる。publication は告知の移行を判断するため、終了の契機を 1 本に揃える
- GOAWAY 時点では `NamespacePublication.state` は `"active"` のままであり、`end(reason: "goaway")` はストリームの終了ではなく移行の契機を表す。この非対称を型の JSDoc と公開ドキュメントに書く
- `done()` による撤回、`stop()` / `close()` の解放、ピア起点のセッション終了では `end` を通知しない。高レベルの `end` の配線では、`start()` が捕捉する世代と解放の状態 (`closing`、`stopInProgress`、`disposalInFlight`、`state` が `"closed"`、世代の不一致) を判定し、解放が始まった後 (末尾 flush 中を含む) に届いた通知を捨てる
- `end` のコールバックの例外は握り潰す (低レベルの `goaway` と同じ扱い)

### 再告知

- `MediaPublisher` に `reannounceNamespace(): Promise<void>` を追加する。現在の Session で同じ namespace の `PUBLISH_NAMESPACE` を送り、確立したら `namespacePublication` を新しい `"active"` の publication に置き換える。音声と映像の配信と購読は変更しない (Session を閉じず、音声 / 映像 / catalog の Publisher の `done()` を呼ばない)
- 受け付けるのは、`announceNamespace` が有効で、次をすべて満たす場合とする (名前に `MediaPublisher.state` と `namespacePublication.state` を明記する)
  - `MediaPublisher.state` が `"publishing"` または `"paused"` であること
  - `namespacePublication` が存在し、`namespacePublication.state` が `"closed"` であること
  - 現在の publication が GOAWAY で終わっていないこと (制御ストリームの GOAWAY 後、および要求ストリームの GOAWAY を受けた publication の終了後は reject し、新しい Session への移行 (既存の `onGoaway` の方針) に従う)
  - 解放が進行していないこと (`closing`、`stopInProgress`、`disposalInFlight`、および `stop()` / `close()` の末尾 flush 中でないこと)
  - 別の `reannounceNamespace()` が進行中でないこと (`reannounceNamespace()` は並行に呼ばない。進行中の 2 回目は reject する)
- 次の場合も reject し、状態と告知を変えない
  - `announceNamespace` が無効
  - `MediaPublisher.state` が `"created"`、`"stopped"`、`"closed"` (`"stopped"` からの再開は `start()` を使う。`"closed"` は終端であり `start()` も `reannounceNamespace()` も使えない)
  - `start()` の実行中
- 拒否のメッセージは既存の `cannot ... in state` に倣う。入口の拒否と確立前の失敗では `onError` を通知しない
- 確立前の再告知の要求レベルの失敗 (`REQUEST_ERROR`、FIN、RESET、GOAWAY) は `reannounceNamespace()` の reject で返し、`onError` を呼ばない (1 回の失敗で `onError` は 0 回)。セッションを閉じる原因 (`SessionError`) では既存どおり `onError` と `onClose` が呼ばれ、Promise も reject される (通知と reject の前後関係は保証しない。解放の失敗時は `onClose` が呼ばれない既存契約のまま)。正常なピア起点の close では `onClose` のみが呼ばれ、`onError` は呼ばれず、Promise は reject される
- 再告知の await の後にも世代と状態を確認する。その間に `stop()`、`close()`、ピア起点の close が始まっていたら、確立した新しい publication に対して `done()` を呼んで解放し、`namespacePublication` を置き換えずに reject する (解放の進行中の Session に publication を残さない)
- `NamespacePublication` の終了理由が GOAWAY だったかを publication ごとに記録し、`reannounceNamespace()` の拒否の判定に使う。制御ストリームの GOAWAY は `Session.goawayReceived` でも判定する
- 再告知は現在の Session の認可トークンを使う。トークンを更新する必要がある場合は publisher を作り直す。`reannounceNamespace()` の中で新しいトークンは解決しない
- 再告知で確立した publication も、終了時に同じ `onNamespacePublicationEnd` を 1 回呼ぶ
- `done()` の失敗 (issue 1025) の後で `namespacePublication.state` が `"closed"` になった場合は、他の終了理由と同じく `reannounceNamespace()` を受け付ける。`done()` の失敗の通知は本 issue で扱わない
- `pause()` / `resume()` が告知に影響しない既存の契約を変えない
- 既存の要求ストリームの FIN を告知の終了として扱う契約の上で、同じ namespace に対する複数の `PUBLISH_NAMESPACE` を同じ Session で送れる (draft-ietf-moq-transport-23 §4.1) ことを利用する。FIN が撤回を意味しない (§6.4.2.2) ため、この再告知はライブラリの契約上の操作である
- issue 0943 の「高レベル API は GOAWAY をセッション全体の移行として扱い、単一リクエストの再発行 API を持たない」という契約と整合させる。GOAWAY 後の再告知は行わず、GOAWAY を受けていない通常の終了 (FIN / RESET / `done()`) の後だけ再告知できる

### ドキュメント

- 高レベル API のドキュメントの `MediaPublisher` のメソッド一覧と状態遷移に `reannounceNamespace` を追加し、前提、拒否の条件、失敗時の契約、配信と購読が切れないことを書く
- 高レベル API と低レベル API のドキュメントに、`onNamespacePublicationEnd` と `end` の契機・順序・単発性、`reason` の値、GOAWAY 時点では `state` が `"active"` のままであること、`onGoaway` の抑止との関係、確立前の失敗では呼ばないこと、`done()` / `stop()` / `close()` / セッション終了との区別を書く
- `NamespacePublicationEnd` の JSDoc と `end` の JSDoc に同じ契約を書く

### 対象外

- `NamespacePublication.goawayUri` の追加 (issue 0928)
- `done()` の失敗の型付き通知 (issue 1025)
- 購読側の `end` の追加 (issue 1041)
- 新しい認可トークンの解決

## 完了条件

- 告知の確立後にピアが FIN で要求ストリームを閉じると、`onNamespacePublicationEnd` が `reason: "fin"` で 1 回呼ばれ、`state` は `"closed"` になる
- 確立後に RESET_STREAM を受けると、既存どおり `onError` が 1 回呼ばれ、その後に `onNamespacePublicationEnd` が `reason: "reset"` と `error` で 1 回呼ばれる
- 要求ストリームで GOAWAY を受けると、`onNamespacePublicationEnd` が `reason: "goaway"` で 1 回呼ばれる。`onGoaway` は既存の規則に従い、直前と同じ URI の場合は抑止されて呼ばれない。その後の FIN / RESET で `onNamespacePublicationEnd` は二重に呼ばれない
- 確立前の FIN / RESET / GOAWAY / `REQUEST_ERROR` では `end` と `onNamespacePublicationEnd` が呼ばれない
- `done()`、`stop()`、`close()`、ピア起点のセッション終了では `onNamespacePublicationEnd` が呼ばれない。`stop()` / `close()` の末尾 flush 中に届いた FIN / RESET でも呼ばれない
- 告知が終わった後、配信を続けたまま `reannounceNamespace()` で同じ Session の告知を再送でき、`namespacePublication` が新しい `"active"` を返す。音声と映像の配信と購読は切れない
- `namespacePublication.state` が `"active"` のまま、`announceNamespace` が無効、`MediaPublisher.state` が `"created"` / `"stopped"` / `"closed"`、`start()` の実行中、解放の進行中 (`closing` / `stopInProgress` / `disposalInFlight` / 末尾 flush 中)、別の `reannounceNamespace()` の進行中に呼んだ場合は reject し、状態と告知を変えない
- 制御ストリームの GOAWAY の後と、要求ストリームで GOAWAY を受けて終了した publication の後は `reannounceNamespace()` が reject する
- `done()` が失敗して `namespacePublication.state` が `"closed"` になった後も、GOAWAY 以外の終了理由と同じく `reannounceNamespace()` を受け付ける
- 再告知の確立前の要求レベルの失敗 (`REQUEST_ERROR`、FIN、RESET、GOAWAY) では `onError` が 0 回で reject される。セッションを閉じる原因 (`SessionError`) では `onError` と `onClose` が呼ばれ、Promise も reject される (通知と reject の前後関係は保証しない。解放の失敗時は `onClose` が呼ばれない既存契約のまま)。正常なピア起点の close では `onClose` のみで reject される。再告知の await 中に解放が始まった場合は、確立した publication を `done()` して解放し、`namespacePublication` を置き換えずに reject する
- 再告知で確立した publication も、終了時に `onNamespacePublicationEnd` が 1 回呼ばれる
- 終了通知の契機と単発性、確立前の扱い、再告知の前提と失敗、配信と購読が切れないことを固定するテストがある
- 高レベル API と低レベル API の公開ドキュメント、`NamespacePublicationEnd` と `end` の JSDoc が実装と一致する
- 既存のチェック (整形・lint・型チェック) とテストが通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- draft-ietf-moq-transport-23 §4.1 / §6.4.2.2 / §9.2 / §9.13
- 公開型 `MediaPublisher`、`MediaPublisherCallbacks`、`MediaPublisherState`、`NamespacePublication`、`NamespacePublicationCallbacks`
- シンボル: `MediaPublisher.namespacePublication`、`announceNamespace`、`notifyGoaway`、`disposeAllResources`、`Session.goawayReceived`、`namespaceHandleGoawayStep`、`NamespacePublication.done`
- issue 0928 (open。`NamespacePublication.goawayUri`)
- issue 0943 (open。高レベル API の GOAWAY の扱い)
- issue 1025 (open。`done()` の失敗の観測)
- issue 1041 (open。購読側の `end`。GOAWAY で `end` を呼ばない点が publication と異なる)

## 解決方法

{未着手}
