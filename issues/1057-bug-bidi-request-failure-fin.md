# PUBLISH・SUBSCRIBE・FETCH の要求失敗時に送信方向を FIN する

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-bidi-request-failure-fin
- Polished: 2026-12-27

## 目的

draft-ietf-moq-transport-23 §6.4.2.2 は、送るものがなく今後の REQUEST_UPDATE への応答も不要なら速やかに FIN を送ることを推奨する (SHOULD)。失敗が確定したリクエストで送信方向だけを開いたままにしない。

## 現状

- requests モジュールは PUBLISH、SUBSCRIBE、FETCH の送信後も双方向ストリームの writer を保持する。bidi モジュールの `bidiReadPublishResponse`、`bidiReadSubscribeResponse`、`bidiReadFetchResponse` は初回の REQUEST_ERROR や確立前の GOAWAY で保留状態と `requestStreams` の登録を削除するが、writer を閉じない。
- `bidiReadTrackStatusResponse` は REQUEST_OK と REQUEST_ERROR では `closeRequestStreamWriter` で送信を終了するが、確立前の GOAWAY では閉じない。TRACK_STATUS は今回の変更対象に含めない。過去の 0595 は他の要求種別を対象とし、これら 3 種類は扱っていない。
- 3 種類とも確立前の GOAWAY で `goawayCallback` が通常の `Error` を同期的に投げると、要求の失敗理由がその例外に置き換わり、重複 GOAWAY の読み取りも始まらない。

## 設計方針

- 上記 3 種類の初回応答の `handleRequestError` と `handleGoaway` で、応答の復号後、`requestStreams.delete` より前に `void closeRequestStreamWriter(session, requestId)` で FIN を発行する。削除後は writer を取得できず、`close()` の完了を待つと後始末が止まり得る。完了を待たずに既存の後始末を行い、元の `RequestError` または `request stream goaway` のエラーで要求を reject する。
- 確立前の GOAWAY では送信方向だけを閉じる。`goawayCallback` の同期例外は確立後と同様に呼び出し箇所で捕捉し、reject と `bidiContinueReadingForDuplicateGoaway` の開始を妨げない。確立後の REQUEST_UPDATE に対するエラーを初回要求の失敗として扱わず、確立済みの publisher が PUBLISH_DONE を送ってから FIN する順序も変えない。

## 完了条件

- 各要求について、初回の REQUEST_ERROR と確立前の GOAWAY で、開いている送信方向に FIN を 1 回だけ発行し、RESET しないことをストリームで確認する。`close()` が未完了、失敗、または送信方向が既に閉じている場合も、元のエラーで要求が失敗し、保留状態と `requestStreams` の登録が残らないことを確認する。
- `close()` の完了を待たず、同一チャンクでも後続チャンクでも同じストリームの 2 通目の GOAWAY でセッションを UNEXPECTED_MESSAGE で閉じること (§9.2)。通知が同期例外を投げる場合も確認する。通常の成功応答、更新可能な要求の継続、確立後の PUBLISH_DONE と FIN の順序をテストする。
