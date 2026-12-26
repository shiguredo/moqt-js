# PUBLISH・SUBSCRIBE・FETCH の要求失敗時に送信方向を FIN する

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-bidi-request-failure-fin
- Polished: {YYYY-MM-DD}

## 目的

draft-ietf-moq-transport-23 §6.4.2.2 は、送るものがなく今後の REQUEST_UPDATE への応答も不要なら速やかに FIN を送ることを推奨する (SHOULD)。失敗が確定したリクエストで送信方向だけを開いたままにしない。

## 現状

- requests モジュールは PUBLISH、SUBSCRIBE、FETCH の送信後も双方向ストリームの writer を保持する。bidi モジュールの各応答処理は REQUEST_ERROR や確立前の GOAWAY で保留状態を除去するが、その際に writer を閉じない。
- TRACK_STATUS の処理は `closeRequestStreamWriter` で送信を終了する。過去の 0595 は他の要求種別を対象とし、これら 3 種類は扱っていない。

## 設計方針

- 3 種類の要求で、初回の応答が REQUEST_ERROR の場合と、確立前の GOAWAY で失敗した場合に、対象の writer の終了を `closeRequestStreamWriter` に委ねる。終了時の失敗で元の要求エラーを上書きしない。
- 送信方向の終了と読み取りの終了は分ける。§9.2 に関わる重複 GOAWAY の検出を維持する。確立後の REQUEST_UPDATE に対するエラーを、初回要求の失敗として扱わない。

## 完了条件

- 各要求について、REQUEST_ERROR と確立前の GOAWAY で要求が失敗し、保留状態が解消され、送信方向が 1 回だけ正常に閉じることをストリームで確認する。
- 重複 GOAWAY の検出、通常の成功応答、更新可能な要求の継続、既に送信方向が閉じている場合の後始末をテストする。
