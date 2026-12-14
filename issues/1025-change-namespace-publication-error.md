# namespace 告知の撤回失敗を区別して観測できるようにする

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/change-namespace-publication-error
- Polished: {YYYY-MM-DD}

## 目的

配信を続けたまま namespace の告知だけを先に終えたい場合、`NamespacePublication.done()` を呼ぶ。現状の `done()` は撤回の RESET_STREAM と STOP_SENDING の送信が失敗しても例外を握り潰すため、撤回が届かなかったことと、撤回に伴ってリレーが制御ストリームを RESET_STREAM して Session が閉じたことをアプリが区別できない。

実リレーによっては、告知の撤回の直後に制御ストリームを RESET_STREAM することがある。制御ストリームの閉鎖は `CLOSED_CONTROL_STREAM` として Session を閉じるため、アプリは「告知だけを終えた。配信は続けられる」のか「リレーとの接続ごと失った」のかを判断できないまま、次の動作を決めることになる。

あわせて、`done()` 単独の経路 (Session を閉じずに告知だけを終える) は実リレー E2E で固定されていない。実リレー E2E は `close()` の解放中に呼ばれる `done()` だけを記録しており、この経路の挙動が未検証である。

## 現状

- `NamespacePublication.done()` は `namespacesCloseNamespacePublication` を呼ぶだけである
- `namespacesCloseNamespacePublication` は state を `"closed"` にしてから `namespacesCancelStream` で RESET_STREAM (`writer.abort`) と STOP_SENDING (`reader.cancel`) を行い、最後に台帳から削除する
- `namespacesCancelStream` は cancel と abort の例外を握り潰す。既に閉じている場合と解放済みの場合を正常として扱うため、`done()` は失敗しない
- 制御ストリームの RESET_STREAM は `CLOSED_CONTROL_STREAM` として Session を閉じる。アプリへは Session のエラーとして届く
- 公開ドキュメントは、告知だけを先に終えたい場合は `done()` を呼び、配信は続き `"closed"` の publication を返すとだけ書き、撤回の失敗の扱いを定めていない
- 実リレー E2E の namespace 告知のテストは、`close()` の解放中の `done()` の経路を記録する。E2E のハーネスは `done()` の直後に Session を閉じるため、`done()` 単独の経路を固定していない
- 関連する 0890 / 0926 / 0927 / 0929 は closed、0928 / 0930 は open である

## 設計方針

### 失敗を返す

- 撤回の要求が失敗したことを専用のエラー型 (`NamespacePublicationWithdrawError` など) で返す。原因の Error を `cause` に保持し、RESET_STREAM と STOP_SENDING のどちらで失敗したかをメッセージに含める
- 既に閉じているストリームへの cancel / abort を失敗にしない。現状の catch は「既に閉じている」「解放済み」「送信の失敗」を同じ扱いで握り潰しているため、まず両者を区別できるかを Web Streams の実際の挙動で確かめ、区別できない場合は「撤回を要求した結果が返らなかった」ことを失敗として返す側に倒す。この区別は未確認であり、実装時に挙動を確かめて決める
- `done()` の signature は `Promise<void>` のままにする。成功は解決、失敗は reject とし、結果オブジェクトへは変えない。既存の `await done()` は成功時の振る舞いを変えない
- state の契約は変えない。撤回を試みた時点で `"closed"` にし、台帳から削除する。失敗しても publication は `"closed"` のままで、再試行の API は設けない。同じ Session での再告知は本 issue の範囲外とする

### 解放からの呼び出し

- `stop()` / `close()` の解放から `done()` を呼ぶ場合も同じ失敗を返し、解放の失敗として扱う。既存の「解放の失敗時は state と `onClose` を変えず元のエラーを throw する」契約を変えない
- ピア起点の close の解放から呼ぶ場合も同じ扱いにし、通知の回数を増やさない

### 告知の終了通知との整合

- 告知の終了 (FIN / RESET_STREAM / GOAWAY) を通知する変更 (issue 1038) と、契機と回数が重複しないようにする。本 issue は撤回を要求した側の失敗の観測だけを扱い、ピア起点の終了の通知は扱わない
- 撤回の失敗を `onError` に流すか `done()` の reject だけにするかは、`done()` の呼び出し元が観測できることを優先して reject だけにし、解放経路では解放の失敗として観測できる形にする

## 完了条件

- `done()` の撤回が失敗したとき、専用のエラー型で観測できる。失敗を握り潰さない
- 撤回が成功した場合と、既に閉じている場合の扱いが決まり、テストで固定されている。区別できない場合は失敗として返す判断がドキュメントに書かれている
- 解放中の撤回の失敗が `stop()` / `close()` の失敗として観測できる
- `done()` 単独の経路の実リレー E2E があり、Session を閉じずに告知だけが終わること、リレーが制御ストリームを RESET_STREAM した場合の通知が記録されることを確かめる
- 撤回の成功、失敗、既に閉じている場合の単体テストがある
- 公開ドキュメントの「namespace の告知」に、撤回の失敗と `done()` 単独の経路の契約を書く
- 既存の検証 (型検査・lint・テスト) が通る

## 参照

- draft-ietf-moq-transport-23 §4.1 (Publishing Namespaces) / §6.3 (制御ストリームを閉じた場合の `CLOSED_CONTROL_STREAM`) / §6.4.2.2 (Graceful Request Stream Closure) / §6.4.2.3 (Request Cancellation and Rejection)
- issue 0928 / 0930
- issue 1038 (告知の終了通知と再告知)

## 解決方法

{未着手}
