# 復号器エラーを購読の失敗と区別して通知する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/change-decoder-error-notification
- Polished: 2026-12-14

## 目的

音声の復号器のエラー、復帰の失敗、復帰の打ち切りは `MediaSubscriberCallbacks.onError` に流れる。映像の復号器のエラーも `onError` に流れるが、映像の作り直しの失敗と打ち切りは通知されない。公開ドキュメントは `onError` を「購読の失敗」と定義しているため、アプリは復号器のエラーを受けると購読を作り直す。復帰できるエラーでも購読を張り直すことになり、音声と映像が数秒止まる。

アプリは `onError` のメッセージ文字列から復帰の失敗と打ち切りを推測している。映像は打ち切りの通知自体が無い。購読を閉じずに復号だけが止まるため、アプリは受信の進み具合を観測しないと作り直すべきかを判断できない。復号器のエラーを専用の通知に分け、回復可能性と復帰の打ち切りを型で表す。

既存の `onError` で復号器のエラーを扱っていたアプリは、この変更で通知を受け取れなくなる。`onDecoderError` へ移行する必要がある (破壊的変更)。

## 現状

- 音声の復号器がエラーで閉じると、購読は同じ設定で復号器を作り直して再生を再開する。復帰の開始時、1 回目と 2 回目の再試行の失敗 (`retry`)、3 回目の失敗による打ち切り (`exhausted`) のそれぞれで `onError` を呼ぶ。打ち切りは 3 回の試行の後で、購読自体は閉じない。打ち切りの通知は合成した `Error` で、元の失敗の `name` は残らない
- 映像の復号器がエラーになると、`onError` を 1 回呼んだあと復号器をリセットし、購読位置を保持して次のキーフレームを待つ。リセットは同じ設定での再初期化の予算 (3 回) があり、予算を使い切った状態での次のエラーの再初期化の拒否、またはリセットの失敗で復号器を破棄して以降の復号を止める。どちらの打ち切りも通知されない。3 回目のリセットが成功した時点では破棄されず、キーフレーム待ちで復帰する
- 復号器の `error` コールバックで受けた WebCodecs の `DOMException` は `new Error(error.message)` に包んで通知するため、元の `name` が残らない。Worker 経由のエラーはメッセージ文字列だけが転送されるため、名前はさらに失われる
- 購読中の再構成 (Object Property の `AUDIO_CONFIG` / `VIDEO_CONFIG` の変化による `configure`) の失敗は `onError` に流れる。catalog の更新による再構成はまだ無く、issue 1042 で追加する。音声の追いつきのための復号器の作り直しの失敗は、復帰の経路に入ってから `onError` に流れる (復帰の開始の通知は出ない)
- `onError` は、エラーを示す Status Code の PUBLISH_DONE、`RequestError`、catalog の受信タイムアウト、復号器のエラーなど複数の意味で使われている
- 復帰を打ち切っても購読は閉じず、state も変わらない
- 既存の単体テストと E2E テストが、復号器のエラーの `onError` 通知と `VideoDecoderWrapper.reset()` の `Promise<boolean>` を固定している
- issue 1031 は切断理由と `onError` の回復可能性を扱う。本 issue は復号器のエラーに限定し、購読の終了理由は扱わない

## 設計方針

復号器のエラーと復帰の打ち切りを専用の通知に分け、`onError` から復号器のエラーを外す。

### 通知

- `MediaSubscriberCallbacks` に `onDecoderError?: (info: DecoderErrorInfo) => void` を追加する。公開型 `DecoderErrorInfo` はパッケージのルートから export する
- `DecoderErrorInfo` は次を持つ
  - `kind`: `"audio"` または `"video"`
  - `phase`: `"decode-failed"` (復号器がエラーで閉じた)、`"recovery-failed"` (復帰の試行が失敗した)、`"gave-up"` (復帰を打ち切った)
  - `error`: 失敗理由。元のエラーの `name` と `message` を保ち、包む場合は元のエラーを `cause` に置く
  - `attempt`: その通知が指す試行の番号。`decode-failed` は 0、音声の `recovery-failed` は失敗した試行の番号 (1 または 2)、`gave-up` は打ち切った時点の試行の番号 (音声は 3、映像は打ち切った時点までに試みた再初期化の回数 (1〜3、予算超過で拒否した場合は 3))
  - `maxAttempts`: 復帰の試行の上限 (音声は 3、映像はリセット予算と同じ 3)
- 音声の通知
  - 復号器のエラーで `phase: "decode-failed"`、`attempt: 0`、`error` は復号器の `error` を通知する
  - 1 回目と 2 回目の復帰の試行の失敗で `phase: "recovery-failed"`、`attempt` は 1 または 2、`error` は復帰の失敗理由を通知する
  - 3 回目の失敗では `phase: "gave-up"`、`attempt: 3` だけを通知し、`recovery-failed` は通知しない。打ち切りは購読期間あたり 1 回だけ通知し、以後は `start()` まで復帰しない
  - `gave-up` の `error` は 3 回目の復帰の失敗理由とする
- 映像の通知
  - 復号器のエラーで `phase: "decode-failed"`、`attempt: 0`、`error` は復号器の `error` を通知する
  - リセットが成功してキーフレーム待ちに入る場合は復帰の途中であり、`recovery-failed` と `gave-up` を通知しない
  - 予算を使い切った状態で次のエラーにより再初期化が拒否された時点、または対応確認・`configure` の失敗でリセットが打ち切りになった時点で、復号器を破棄し、`phase: "gave-up"` を 1 回通知する。3 回目のリセットが成功した時点では通知しない。`attempt` は打ち切った時点までに試みた再初期化の回数 (1〜3、予算超過で拒否した場合は 3) とし、`error` は最後の再初期化の失敗理由 (無ければ直前の復号器の `error`) とする
  - 後発の構成操作に追い越された場合は、復号器の所有権が後発の構成操作にあるため、`gave-up` を通知しない
- 音声の追いつきのための復号器の作り直しの失敗は、復帰の失敗として `recovery-failed` / `gave-up` を通知する (`decode-failed` は伴わない。試行は 1 始まり)
- 復号器のエラーと今回分離する復帰・打ち切りでは `onError` を呼ばない。残る `onError` の用途 (購読の失敗、受信バッファと保留キューの上限超過、catalog の不備、`start()` の失敗、セッション全体のエラー、購読中の再構成の失敗、再生の失敗など) の分類は変えず、公開ドキュメントの既存の記述も削除しない
- 購読中の再構成 (`configure`) の失敗の通知先は変えない (従来どおり `onError`)。復号器のエラーの専用通知に含めるのは、復号器がエラーで閉じた場合と、その復帰・打ち切り、音声の追いつきのための作り直しの失敗である
- `onDecoderError` の例外は握り潰し、復帰の処理を止めない。通知の失敗を伝える経路が他に無いためであり、既存の復号器の通知と同じ扱いにする
- 復帰を打ち切っても購読は閉じない。state も `mediaStream` も変えず、以後は復号をせずに受信だけを続ける。アプリは `onDecoderError` の `phase: "gave-up"` を受けて、購読を作り直すか受信だけを続けるかを決める

### gave-up の保持と解除

- 映像の `gave-up` は購読期間の終端状態として保持する。`gave-up` の後は、Object Property の `VIDEO_CONFIG` の変化や catalog の更新 (issue 1042) による再構成と構成の適用を行わず、復号を再開しない。`start()` で解除する
- 音声の `gave-up` も同じく購読期間の終端状態として保持し、`start()` で解除する

### 元のエラー名とリセットの結果

- 元のエラーの `name` を残す。包む場合は `name` と `message` を写し、元のエラーを `cause` に置く。既存の合成したメッセージ文字列だけの `Error` は使わない
- Worker 側のエラー応答にも `name` を加え、Worker の境界で失わない
- 映像の `VideoDecoderWrapper.reset()` を、成功・打ち切り (予算超過、対応確認の失敗、`configure` の失敗)・後発の構成操作による追い越し・configure 前 (`lastConfig` が無い) を区別する結果型に変える。失敗理由の `Error` を返せるようにする。configure 前の `reset()` は再初期化せず状態も変えない既存の契約を保持する。この変更は issue 0677 (closed) が定めた `Promise<boolean>` の契約を置き換える
- 復帰の試行回数と間隔の上限 (音声は 3 回、再試行の間隔は 500 ms)、映像のリセット予算の値 (3) は変えない。`maxAttempts` との対応を公開ドキュメントに書く
- 復号器の構成の失敗 (`start()` の中の configure の失敗) は購読の開始の失敗であり、`onError` と `start()` の reject を使う既存の契約を変えない
- issue 1031 が扱う `onError` の回復可能性の型付けとは分ける。本 issue では `onError` の signature を変えない

### ドキュメントと既存テスト

- 高レベル API のドキュメントに、`onDecoderError`、`DecoderErrorInfo` の各フィールド、`phase` ごとの `attempt` / `error` の意味、`maxAttempts` と復帰の上限の対応、購読を閉じない契約、`onError` との区別、元のエラー名の保持、`gave-up` が購読期間の終端状態であることを書く
- 既存の単体テストと E2E テストのうち、復号器のエラーを `onError` で期待するテストと、`VideoDecoderWrapper.reset()` の `Promise<boolean>` を期待するテストを新しい契約に合わせて更新する

## 完了条件

- 音声の復号器のエラーで `onDecoderError` が `kind: "audio"`、`phase: "decode-failed"`、`attempt: 0` で 1 回呼ばれ、`onError` は呼ばれない
- 音声の復帰の 1 回目と 2 回目の失敗で `phase: "recovery-failed"` が `attempt: 1`、`attempt: 2` で呼ばれ、3 回目の失敗では `phase: "gave-up"`、`attempt: 3` が 1 回だけ呼ばれる (`recovery-failed` は 2 回)。購読は閉じず、state も変わらない
- 映像の復号器のエラーで `onDecoderError` が `kind: "video"`、`phase: "decode-failed"`、`attempt: 0` で 1 回呼ばれ、`onError` は呼ばれない。3 回目のリセット成功時は `gave-up` を通知せず、予算を使い切った状態での次のエラーまたはリセットの失敗で `gave-up` が 1 回呼ばれる。そのときの `attempt` は打ち切った時点までに試みた再初期化の回数 (1〜3) になる
- 映像のリセットで予算超過、対応確認の失敗、`configure` の失敗、後発の構成操作による追い越し、configure 前を区別でき、追い越しと configure 前では `gave-up` を通知しない。configure 前の `reset()` は状態を変えない
- 音声の追いつきのための復号器の作り直しの失敗で、`decode-failed` を伴わず `recovery-failed` / `gave-up` が通知される
- 復帰できる音声のエラーと、復帰を打ち切った音声のエラーで、アプリが `phase` から購読を作り直すかを決められる
- `onDecoderError` の `error.name` に元のエラーの名前が残る。直接の復号経路と Worker 経由の復号経路の両方で成り立ち、`recovery-failed` と `gave-up` でも元の失敗の名前が残る
- `gave-up` の後は、Object Property や catalog の更新による再構成でも映像と音声の復号を再開せず、次の `start()` で解除される
- 確立後のセッション切断では `onDecoderError` を呼ばず、既存どおり `onClose` を呼ぶ (解放が失敗した場合だけ `onError`)。`start()` 実行中の切断では既存どおり `start()` が失敗し、`onError` と `onClose` が呼ばれ得る
- 購読の失敗 (SUBSCRIBE の拒否、エラーを示す Status Code の PUBLISH_DONE) では `onDecoderError` を呼ばず、従来どおり `onError` を呼ぶ
- 公開型 `DecoderErrorInfo` がパッケージのルートから export される
- 復号器のエラー、復帰の失敗と打ち切り、購読の失敗との区別、元のエラー名の保持、`gave-up` の保持と解除を固定するテストがある。既存の復号器のテストの期待値が新しい契約に合わせて更新されている
- 高レベル API の公開ドキュメントに、`onDecoderError`、`phase` と `attempt`、`maxAttempts`、購読を閉じない契約、`onError` との区別、元のエラー名の保持を記述する
- 既存のチェック (整形・lint・型チェック) とテストが通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- W3C WebCodecs の `AudioDecoder` / `VideoDecoder` (仕様の一次資料は refs/ に無いため節番号は引用しない)
- 公開型 `MediaSubscriberCallbacks`、`MediaSubscriber`
- シンボル: `handleAudioDecoderError`、`recoverAudioDecoder`、`AudioDecoderRecovery`、`handleVideoDecoderError`、`VideoDecoderWrapper.reset`、`DecoderResetBudget`、`reconfigureAudioDecoder`、`reconfigureVideoDecoder`、`resetAudioDecoderForCatchUp`、`WorkerErrorResponse`
- issue 1031 (open。切断理由と `onError` の回復可能性)
- issue 1039 (open。Track の不在を `onTrackMissing` へ分離)
- issue 1042 (open。catalog の更新で変わった Track の宣言への追随。再構成の失敗の通知先と `gave-up` 後の扱いを揃える)
- closed の issue 0677 (`VideoDecoderWrapper.reset()` の `Promise<boolean>` の契約)

## 解決方法

{未着手}
