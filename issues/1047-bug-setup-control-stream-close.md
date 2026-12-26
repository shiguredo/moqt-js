# SETUP 受信中の制御ストリーム閉鎖を CLOSED_CONTROL_STREAM で通知する

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-setup-control-stream-close
- Polished: 2026-12-27

## 目的

ピアが接続を維持したまま、制御ストリームと識別できたストリームだけを SETUP 完了前に閉じた場合も、draft-ietf-moq-transport-23 §6.3 に従い `CLOSED_CONTROL_STREAM` (0x306) でセッションを閉じる。

## 現状

- connection モジュールは先頭の Type が SETUP (0x2F00) なら制御ストリームとして扱う (§6.4.1)。Type だけを受け取り、Length を待つ間に FIN が届くと、`connectionReadSetupMessages` は `NO_ERROR` の `SessionError` を投げる。ピアによるストリームの reset では read の例外が伝播する。
- 同関数の catch でセッションを閉じるのは `sessionHandleFieldLengthExceeded` が扱う長さ超過だけである。制御ストリームの閉鎖を通知しないまま初期化に失敗すると、`connect` の後始末が `INTERNAL_ERROR` で接続を閉じようとする。確立後の制御メッセージ受信ループはまだ動いていない。

## 設計方針

- 従来 `Connection closed before SETUP` を識別前の終了と同様に扱っていた判断を、Type が確定した後に限って変更する。`connectionReadSetupMessages` で `sessionState === "connected"` のときに FIN または `isPeerStreamError` に該当する read 失敗を検出したら、`CLOSED_CONTROL_STREAM` の `SessionError` を `closeWithError` に渡し、同じ例外で初期化を失敗させる。reader のロックは従来どおり解放する。
- `closeWithError` が開始する `sessionClose` は制御送信ストリームの終了を待ってから `transport.close` を呼ぶ。この失敗に対しては `connect` の後始末が先に実行されても `INTERNAL_ERROR` ではなく `CLOSED_CONTROL_STREAM` で閉じるようにする。他の初期化失敗時の後始末は変えない。
- Type の識別前は従来どおりとする。終了済みなら再通知せず、初期化は FIN では `NO_ERROR` の `SessionError`、read 失敗では元の例外で失敗させる。WebTransport セッション全体の終了に起因する read 失敗も元の例外を伝播させる。`ControlStreamReader.feed` による長さ超過や他の例外は従来の扱いを維持する。

## 完了条件

- 接続が有効なまま SETUP の Type だけ、または本文の途中まで受信した後の FIN とストリーム起因の read 失敗について、初期化の失敗とセッションの終了コードがともに `CLOSED_CONTROL_STREAM` になることを単体テストで確認する。`connect` 経由で制御送信ストリームの終了が遅れても、最初の `transport.close` のコードが同じになる。
- セッション起因の read 失敗や終了済みの状態では誤通知せず、元の例外または FIN 時の `NO_ERROR` を維持する。上限超過は `FIELD_LENGTH_EXCEEDED` のままである。分割された正常な SETUP も受理する。
