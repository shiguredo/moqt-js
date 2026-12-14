# 解放中や購読の作り直しの途中に旧購読のエラーを新しい購読期間の onError へ流さない

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-stale-request-error-generation
- Polished: 2026-12-14

## 目的

`MediaSubscriber` の `stop()` / `close()` は解放の完了を待ち、`start()` は解放中の実行を拒否する。そのため、解放が完了して `start()` から作り直した後の購読期間へ、旧購読のリクエスト単位エラーが遅れて届くことはない。

一方で、解放の開始から各購読の解除が完了するまでは、旧購読がまだ `"active"` のまま残る。この間に届いた音声の購読の `error` や、解放後に完了した catalog の非同期展開の失敗は、世代や購読の同一性を判定せずに `onError` へ流れる。アプリは購読ごとの世代を持って古い通知を捨てる必要があり、取りこぼすと誤って購読を作り直す。

## 現状

- `MediaSubscriber` の解放は `disposeAllResources` の冒頭で `sessionGeneration` を進め、その後に購読を解除する。`stop()` は解放の完了を待ち、`start()` は解放中 (`disposalInFlight` / `closing`) の実行を拒否する
- 低レベルの `SubscribeCallbacks.error` は、PUBLISH_DONE を伴わない購読の失敗と、アプリの `object` / `datagram` / `subgroupEnd` コールバックの throw の両方で呼ばれる。後者では購読は `"active"` のまま維持される。購読の解除では、低レベルの購読を closed にして登録を削除する
- catalog の購読は、購読の `error`、Track の不在、`targetLatency` の競合、利用者コールバックの例外を `reportError` 経由で高レベルの `onError` へそのまま流す。世代や購読の同一性を判定しない
- catalog の `onError` は `reportError` 経由だけではない。catalog Object の圧縮解決と展開の失敗、不正な catalog Object の検証、catalog の購読の `end` からのエラー status の PUBLISH_DONE は、`handleCatalogObject` / `applyCatalogPayload` / `handlePublishDone` から `onError` へ直接流れる。catalog Object の展開は非同期のチェーン (`catalogObjectChain`) で処理され、解放で無効化されない。解放後に展開が完了すると、旧購読の catalog Object が新しい購読期間の `applyCatalogPayload` に到達し、検証エラーで `onError` を呼び得る。展開自体の失敗 (圧縮の解決の失敗、未対応のアルゴリズム、非同期チェーンの catch) では、`catalogReceiveFailed` を立てたうえで `onError` を呼び得る。`applyCatalogPayload` の検証エラーは `catalogReceiveFailed` を立てない
- catalog の購読の `end` には、音声の `end` にある `closed` と `sessionGeneration` の判定がない
- 音声の購読は、`error` コールバックで受けたエラーを判定なしに `onError` へ流す。同じ購読の `end` は `closed` と `sessionGeneration` を判定してから流す
- 映像の購読は `source.isCurrent()` で判定してから流す。この判定は `closed`、解放中 (`activeDisposals`)、`sessionGeneration`、`activeVideoSource === source` の同一性を見る。トラック切替では切替先の購読を開始した後に `source.activate` で現在の source を置き換え、その後に旧 source を解除する。したがって切替先を購読している間、`isCurrent()` が true なのは旧 source である
- 再配信の引き継ぎ (`resumeOnRepublish`) は `PublishedTrackHandoff` の `open` が、`active` な候補のときだけ `onError` を呼ぶ。解放では `disposeAllResources` の先頭で全引き継ぎを `reset()` する
- セッション全体の `onSessionError` は issue 0929 で世代ガードが入り、解放で進む世代と一致する通知だけを流す。リクエスト単位の通知は 0929 の対象外である
- issue 0930 は namespace / tracks 購読のリクエスト単位とセッション単位の通知の重複を扱う (open)。本 issue は高レベル購読の判定だけを扱う
- 同じ `onError` は購読の失敗以外にも使われている (`start()` の失敗、セッション全体のエラー、保留キューと復号前遅延の上限超過、catalog の不備、エラー status の PUBLISH_DONE、復号器のエラー、Track の不在)。issue 1031 は `onError` に第 2 引数を足し、issue 1039 / 1040 は Track の不在と復号器のエラーを別のコールバックへ分離する

## 設計方針

### 現在の購読の判定

- 購読の種別 (catalog / 音声 / 映像 / 再配信の引き継ぎ) ごとに「現在の購読」を持つ。単調増加の番号を比較するのではなく、購読ごとのトークン (同一性) で「このコールバックの購読が現在の購読か」を判定する
- 購読のエラーのコールバックは、購読を作った時点のトークンを捕まえる。通知の直前に、捕まえたトークンが現在の購読のトークンと一致し、かつ閉じていないこと (解放が進行していないこと) を確かめ、一致しないときは通知を捨てる。状態も変えない
- 音声と catalog は、購読を作った時点 (購読の要求を出した時点) で現在の購読のトークンを置き換える
- 映像は既存の `source.isCurrent()` の判定を維持し、トークンの有効化の時点を `activate` に合わせる。トラック切替の間は旧 source が現在の購読のままであり、切替先のエラーは `activate` まで流さない。`activate` 後は切替先のエラーだけを流す
- 旧購読の解除 (`unsubscribe`) は、現在の購読のトークンがその旧購読を指しているときだけトークンを外す。現在の購読が別の購読に替わっているときに、解除で現在の購読のトークンを消さない
- 解放 (disposeAllResources の開始) で、すべての種別の現在の購読のトークンを無効にする。解放中に届いた旧購読のエラーは `onError` に流さない
- 音声と catalog の `end` も同じ判定に揃える。catalog の購読の `end` には音声と同じ `closed` と現在の購読の判定を追加する
- 再配信の引き継ぎは、既存の `PublishedTrackHandoff` の `active` 判定を現在の購読の判定として扱い、世代番号を重ねない。解放で `reset()` された後の旧 handoff からは `onError` が呼ばれない既存の契約を維持し、現在の引き継ぎのエラーがトークン判定で落ちないことをテストで固定する

### catalog の非同期処理と直接通知

- catalog Object の展開チェーン (`catalogObjectChain`) に、catalog の購読のトークンを持たせる。解放で無効になった旧購読の catalog Object は、展開が完了した時点で破棄し、`applyCatalogPayload` を呼ばない。新しい購読期間の `catalogReceiveFailed` も立てない
- `handleCatalogObject` の圧縮解決と展開の失敗、`applyCatalogPayload` の検証エラー、`handlePublishDone` のエラー status の PUBLISH_DONE は、直接 `onError` を呼ぶ前に同じ現在の購読の判定を通す
- 上記の対象は高レベル API の `MediaSubscriber` が受け取る catalog の経路とする。catalog の購読の `error` の `reportError` 経由と直接通知の両方を対象にし、`onError` の呼び出しを判定のないまま残さない

### 通知の契約

- 購読の失敗 (リクエスト単位のエラー) と catalog の不備について、通知時点で現在の購読のものだけが `onError` に届き、旧購読のものは届かないことを公開ドキュメントに書く。`onError` が購読の失敗以外の既存の通知にも使われている契約は変えず、その記述は削除しない
- 同じ失敗を重複して通知しない。既存の単発性 (1 つの PUBLISH_DONE につき 1 回、保留キューと復号前遅延の上限超過は購読期間あたりメディアごとに 1 回、同じ購読の `error` ごとに 1 回) を変えず、`onError` 全体に 1 回だけのフラグを入れない
- 通知に購読の識別子は足さない。`onError` の第 1 引数 (エラー本体) は変えない
- issue 1031 の `onError(error, recovery)` への変更と issue 1039 / 1040 の通知の分離とは独立に、本 issue の判定は高レベル側で行う。それらの issue と同じ通知経路を判定するときも、本 issue の判定を通過した値だけを渡す
- issue 0930 の低レベル通知の整理とは独立に、高レベル側で確実に捨てる

## 完了条件

- 解放の開始から各購読の解除が完了するまでの間に旧購読 (catalog と音声) のエラーが届いても、`onError` に流れない
- `start()` の失敗の巻き戻し中と後に旧購読のエラーが届いても、`onError` に流れない
- 解放前に開始した catalog Object の非同期展開が解放後に失敗・完了しても、`onError` に流れず、新しい購読期間の `catalogReceiveFailed` も立てない。新しい購読の catalog Object は従来どおり処理される
- catalog の直接通知 (圧縮解決と展開の失敗、不正な catalog Object、catalog の `end` のエラー status の PUBLISH_DONE) と `reportError` 経由の通知のすべてが、現在の購読の判定を通る
- 現在の購読のリクエスト単位エラーは従来どおり 1 回届く。同じ失敗の重複通知は増えない
- 映像のトラック切替で、切替先の購読を始めてから `activate` するまでは旧 source のエラーが届き切替先のエラーは届かず、`activate` 後は切替先のエラーだけが届く。旧 source の解除が新しい現在の購読のエラーを止めない
- 音声の `end` と catalog の `end` が、`closed` と現在の購読の判定を通す。catalog の `end` に追加した判定をテストで固定する
- 再配信の引き継ぎで、現在の引き継ぎのエラーは届き、解放後に `reset()` された旧 handoff からの通知は届かない
- 解放中の旧購読のエラー、開始の失敗の巻き戻し、catalog の非同期展開、映像のトラック切替、再配信の引き継ぎ、現在の購読のエラーを固定する単体テストがある
- 公開ドキュメントの `MediaSubscriber` のコールバックと状態遷移の節、および `MediaSubscriberCallbacks.onError` の JSDoc に、購読の失敗 (リクエスト単位のエラー) と catalog の不備について、通知時点で現在の購読のものだけが `onError` に届き、旧購読のものは届かないことを書く。`onError` が購読の失敗以外の既存の通知にも使われている契約は変えず、その記述は削除しない旨も併記する
- 型検査、lint、テストが通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- シンボル: `MediaSubscriberCallbacks.onError` / `SubscribeCallbacks.error` / `subscribeMediaTracks` / `prepareTrackEnd` / `prepareVideoSource` / `switchVideoTrack` / `enableRepublishHandoff` / `resumePublishedTrack` / `disposeAllResources` / `CatalogSubscription.subscribe` / `reportError` / `handleCatalogObject` / `applyCatalogPayload` / `handlePublishDone` / `PublishedTrackHandoff.open` / `PublishedTrackHandoff.reset`
- issue 0929 (closed)
- issue 0930 (open)
- issue 1031 (open。`onError` の第 2 引数と `reconnect()`)
- issue 1039 / 1040 (open。`onError` からの通知の分離)

## 解決方法

{未着手}
