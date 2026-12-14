# 復号器エラーを購読の失敗と区別して通知する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/change-decoder-error-notification
- Polished: {YYYY-MM-DD}

## 目的

音声と映像の復号器のエラー、および復号器の作り直しの失敗が `MediaSubscriberCallbacks.onError` に流れる。公開ドキュメントは `onError` を「購読の失敗」と定義しているため、アプリは復号器のエラーを受けると購読を作り直す。復帰できるエラーでも購読を張り直すことになり、音声と映像が数秒止まる。

復帰を打ち切ったことも型では分からない。購読を閉じずに復号だけが止まるため、アプリは受信の進み具合を観測しないと作り直すべきかを判断できない。復号器のエラーを専用の通知に分け、回復可能性と復帰の打ち切りを型で表す。

既存の `onError` で復号器のエラーを扱っていたアプリは、この変更で通知を受け取れなくなる。`onDecoderError` へ移行する必要がある (破壊的変更)。

## 現状

- 音声の復号器がエラーで閉じると、購読は同じ設定で復号器を作り直して再生を再開する。復帰の開始時、再試行の失敗ごと、打ち切り時に `onError` を呼ぶ。打ち切りは 3 回の試行の後で、購読自体は閉じない
- 映像の復号器がエラーになると、`onError` を 1 回呼んだあと復号器をリセットし、購読位置を保持して次のキーフレームを待つ。リセットは同じ設定での再初期化の予算があり、使い切ると復号器を破棄して以降の復号を止めるが、その打ち切りは通知されない
- 復号器の `error` コールバックで受けた WebCodecs の `DOMException` は `new Error(error.message)` に包んで通知するため、元の `name` が残らない。Worker 経由のエラーはメッセージ文字列だけが転送されるため、名前はさらに失われる
- `onError` は、エラーを示す Status Code の PUBLISH_DONE、`RequestError`、catalog の受信タイムアウト、復号器のエラーなど複数の意味で使われている
- 復帰を打ち切っても購読は閉じず、state も変わらない
- issue 1031 は切断理由と `onError` の回復可能性を扱う。本 issue は復号器のエラーに限定し、購読の終了理由は扱わない

## 設計方針

復号器のエラーと復帰の打ち切りを専用の通知に分け、`onError` は購読の失敗だけを表す契約に揃える。

- `MediaSubscriberCallbacks` に `onDecoderError?: (info: DecoderErrorInfo) => void` を追加する。公開型 `DecoderErrorInfo` は次を持つ
  - `kind`: `"audio"` または `"video"`
  - `phase`: `"decode-failed"` (復号器がエラーで閉じた)、`"recovery-failed"` (復帰の試行が失敗した)、`"gave-up"` (復帰を打ち切った)
  - `error`: 失敗理由。元のエラーの `name` を保つ
  - `attempt`: 復号フレームを出力しないまま行った復帰の回数 (1 始まり)
  - `maxAttempts`: 復帰の試行の上限 (音声は 3、映像はリセット予算と同じ 3)
- 音声では、復号器のエラーで `phase: "decode-failed"`、復帰の試行の失敗で `phase: "recovery-failed"`、上限に達した時点で `phase: "gave-up"` を通知する。打ち切りは購読期間あたり 1 回だけ通知し、以後は復帰しない
- 映像では、復号器のエラーで `phase: "decode-failed"` を通知し、復号器を破棄して以降の復号を止めた時点で `phase: "gave-up"` を通知する。リセットに成功してキーフレーム待ちに入る場合は、復帰の途中であり失敗ではないため `phase: "recovery-failed"` を通知しない
- 映像のリセットは打ち切りと、後発の構成操作に追い越された場合を区別できる結果を返す。追い越された場合は復号器の所有権が後発の構成操作にあるため、`gave-up` を通知しない
- 復号器のエラーでは `onError` を呼ばない。`onError` は購読と受信の失敗だけを表す契約に揃える。復号器のエラー以外の既存の通知 (受信バッファの上限超過など) の分類は変えない
- `onDecoderError` の例外は握り潰し、復帰の処理を止めない。通知の失敗を伝える経路が他に無いためであり、既存の復号器の通知と同じ扱いにする
- 復帰を打ち切っても購読は閉じない。state も `mediaStream` も変えず、以後は復号をせずに受信だけを続ける。アプリは `onDecoderError` の `phase: "gave-up"` を受けて、購読を作り直すか受信だけを続けるかを決める
- 元のエラーの `name` を残す。包む場合は `name` と `message` を写し、元のエラーを `cause` に置く。Worker 側のエラー応答にも `name` を加え、Worker の境界で失わない
- 復帰の試行回数と間隔の上限、映像のリセット予算の値は変えない。`maxAttempts` との対応を公開ドキュメントに書く
- 復号器の構成の失敗 (`start()` の中の configure の失敗) は購読の開始の失敗であり、`onError` と `start()` の reject を使う既存の契約を変えない。対象は購読中の復号器のエラーに限る
- issue 1031 が扱う `onError` の回復可能性の型付けとは分ける。本 issue では `onError` の signature を変えない

## 完了条件

- 音声の復号器のエラーで `onDecoderError` が `kind: "audio"`、`phase: "decode-failed"` で 1 回呼ばれ、`onError` は呼ばれない
- 音声の復帰の試行の失敗で `phase: "recovery-failed"` が試行ごとに呼ばれ、上限に達すると `phase: "gave-up"` が 1 回呼ばれる。購読は閉じず、state も変わらない
- 映像の復号器のエラーで `onDecoderError` が `kind: "video"`、`phase: "decode-failed"` で 1 回呼ばれ、`onError` は呼ばれない。リセットの予算を使い切った場合は `phase: "gave-up"` が 1 回呼ばれる
- 復帰できる音声のエラーと、復帰を打ち切った音声のエラーで、アプリが `phase` から購読を作り直すかを決められる
- `onDecoderError` の `error.name` に元のエラーの名前が残る。直接の復号経路と Worker 経由の復号経路の両方で成り立つ
- 購読の失敗 (SUBSCRIBE の拒否、エラーを示す Status Code の PUBLISH_DONE、セッション切断) では `onDecoderError` を呼ばず、従来どおり `onError` を呼ぶ
- 復号器のエラー、復帰の失敗と打ち切り、購読の失敗との区別、元のエラー名の保持を固定するテストがある
- 高レベル API の公開ドキュメントに、`onDecoderError`、`phase` と `maxAttempts`、購読を閉じない契約、`onError` との区別、元のエラー名の保持を記述する
- 既存のチェック (整形・lint・型チェック) とテストが通る

## 参照

- W3C WebCodecs の `AudioDecoder` / `VideoDecoder`
- issue 1031
- issue 1039

## 解決方法

{未着手}
