# namespace 告知の撤回失敗を区別して観測できるようにする

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/change-namespace-publication-error
- Polished: 2026-12-14

## 目的

配信を続けたまま namespace の告知だけを先に終えたい場合、`NamespacePublication.done()` を呼ぶ。現状の `done()` は撤回の RESET_STREAM と STOP_SENDING の要求が失敗しても例外を握り潰すため、アプリは要求が完了したかどうかを観測できず、後始末の判断ができない。

制御ストリームの閉鎖による Session の終了は `CLOSED_CONTROL_STREAM` として既存の `ConnectCallbacks.error` と `close` で観測できる。`done()` の失敗は撤回要求の送信が完了しなかったことを示し、ピアが撤回を受け取ったことや Session の終了を示すものではない。

あわせて、`done()` 単独の経路 (Session を閉じずに告知だけを終える) は実リレー E2E で固定されていない。実リレー E2E は `close()` の解放中に呼ばれる `done()` と、低レベルの `stopPublishNamespace` が `done()` を直接呼ぶ経路を通るが、いずれも直後に Session を閉じるため、この経路の挙動が未検証である。

## 現状

- `NamespacePublication.done()` は `namespacesCloseNamespacePublication` を呼ぶだけである
- `namespacesCloseNamespacePublication` は state を `"closed"` にしてから `namespacesCancelStream` で RESET_STREAM (`writer.abort`) と STOP_SENDING (`reader.cancel`) を行い、最後に台帳から削除する
- `namespacesCancelStream` は cancel と abort の例外を握り潰す。既に閉じている場合と解放済みの場合を正常として扱うため、`done()` は失敗しない。同じ関数を namespace 購読と tracks 購読の `unsubscribe()` も使っている
- 制御ストリームの RESET_STREAM は `CLOSED_CONTROL_STREAM` として Session を閉じ、既存の `ConnectCallbacks.error` と `close` (高レベルでは `onError` と `onClose`) で観測できる
- 公開ドキュメントは、告知だけを先に終えたい場合は `done()` を呼び、配信は続き `"closed"` の publication を返すとだけ書き、撤回の失敗の扱いを定めていない
- 実リレー E2E の namespace 告知のテストは、`close()` の解放中の `done()` と、低レベルの `stopPublishNamespace` が `done()` を直接呼ぶ経路を通る。いずれも `done()` の直後に Session を閉じるため、`done()` 単独の経路を固定していない。既存の実リレー E2E では、停止時の close や close の途中でリレーが制御ストリームを RESET_STREAM することがある
- 関連する 0890 / 0926 / 0927 / 0929 は closed、0928 / 0930 は open である

## 設計方針

### 失敗を返す

- 撤回要求の失敗を `NamespacePublicationWithdrawError` で返す。このクラスと、失敗の要素である `NamespacePublicationWithdrawFailure` を公開型としてパッケージのルートから export し、`instanceof` で判定できるようにする。`name` はクラス名に揃える
- `NamespacePublicationWithdrawFailure` は `{ direction: "reset" | "stop"; cause: Error }` を持つ。`direction` は `"reset"` が RESET_STREAM (`writer.abort`)、`"stop"` が STOP_SENDING (`reader.cancel`) を表す
- `NamespacePublicationWithdrawError` は `failures: readonly NamespacePublicationWithdrawFailure[]` を持ち、`cause` には `failures[0].cause` を入れる。1 方向だけの失敗でも、両方向の失敗でも reject し、失敗した方向をすべて `failures` に含める
- `namespacesCancelStream` は cancel と abort の例外を throw せず、失敗した方向と原因の配列を返す。両方向を独立に試みる。既に閉じている、または解放済みで cancel / abort が成功する場合は失敗に含めない。Web Streams の挙動で既に閉じている場合と送信の失敗を区別できない場合は、「撤回要求の結果が返らなかった」ことを失敗として含める側に倒す。この区別が実装時に確認できた場合は、結果を公開ドキュメントに書く
- `namespacesCloseNamespacePublication` は `namespacesCancelStream` が返した失敗を `NamespacePublicationWithdrawError` にして reject する
- `done()` の signature は `Promise<void>` のままにする。成功は解決、失敗は reject とし、結果オブジェクトへは変えない。既存の `await done()` は成功時の振る舞いを変えない
- state の契約は変えない。撤回を試みた時点で `"closed"` にし、台帳から削除する。失敗しても publication は `"closed"` のままで、再試行の API は設けない。同じ Session での再告知は本 issue の範囲外とする (issue 1038)

### 解放からの呼び出し

- `stop()` / `close()` の解放から `done()` を呼ぶ場合も同じ失敗を返し、解放の失敗として扱う。既存の「解放の失敗時は state と `onClose` を変えず元のエラーを throw する」契約を変えない
- ピア起点の close では、Session の終了処理が publication を `"closed"` にするため、解放経路から `done()` は呼ばれない。既存のテスト (done 0 回) を変えず、通知の回数も増やさない
- namespace 購読と tracks 購読の `unsubscribe()` は `namespacesCancelStream` の戻り値を無視し、現行の成功契約を変えない。購読側の失敗契約の変更は本 issue の対象外とする
- 告知の終了 (FIN / RESET_STREAM / GOAWAY) を通知する変更 (issue 1038) と、契機と回数が重複しないようにする。本 issue は撤回を要求した側の失敗の観測だけを扱い、ピア起点の終了の通知は扱わない
- 撤回の失敗を `onError` に流すか `done()` の reject だけにするかは、`done()` の呼び出し元が観測できることを優先して reject だけにし、解放経路では解放の失敗として観測できる形にする

## 完了条件

- `done()` の撤回が失敗したとき、`NamespacePublicationWithdrawError` で reject され、`failures` から失敗した方向と原因を読める。`instanceof` で判定でき、パッケージのルートから import できる
- 撤回が成功した場合と、既に閉じている場合の扱いが決まり、テストで固定されている。Web Streams の挙動で区別できない場合は失敗として返す判断がドキュメントに書かれている
- 片方向だけ失敗した場合と、両方向が失敗した場合の単体テストがある
- 解放中の撤回の失敗が `stop()` / `close()` の失敗として観測できる
- ピア起点の close では `done()` を呼ばず、通知の回数が増えないことが既存テストで維持されている
- `done()` 単独の経路の実リレー E2E があり、`done()` が解決して publication が `"closed"` になり、`done()` の直後に Session を閉じないことを確かめる。その後の Session が開いている場合は別の操作を続けられることを確認し、リレーが制御ストリームを RESET_STREAM した場合の `ConnectCallbacks` の記録は許容して合否にしない。`CLOSED_CONTROL_STREAM` の通知は既存の単体テストで固定する
- namespace 購読と tracks 購読の `unsubscribe()` の既存の成功契約が変わらないテストがある
- 公開ドキュメントの「namespace の告知」と低レベル API の「Namespace 系の扱い」、`NamespacePublication` の JSDoc に、撤回の失敗と `done()` 単独の経路の契約を書く
- 型検査、lint、単体テストが通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- draft-ietf-moq-transport-23 §4.1 (Publishing Namespaces) / §6.3 (制御ストリームを閉じた場合の `CLOSED_CONTROL_STREAM`) / §6.4.2.2 (Graceful Request Stream Closure) / §6.4.2.3 (Request Cancellation and Rejection)
- issue 0928 / 0930
- issue 1038 (告知の終了通知と再告知)

## 解決方法

{未着手}
