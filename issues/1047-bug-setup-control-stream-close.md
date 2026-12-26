# SETUP 受信中の制御ストリーム閉鎖を CLOSED_CONTROL_STREAM で通知する

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-setup-control-stream-close
- Polished: {YYYY-MM-DD}

## 目的

ピアが接続を維持したまま、制御ストリームと識別できたストリームだけを SETUP 完了前に閉じた場合も、draft-ietf-moq-transport-23 §6.3 に従い `CLOSED_CONTROL_STREAM` (0x306) でセッションを閉じる。

## 現状

- connection モジュールは先頭の Type が SETUP (0x2F00) なら制御ストリームとして扱う (§6.4.1)。Type だけを受け取り、Length を待つ間に FIN が届くと、`connectionReadSetupMessages` は `NO_ERROR` の `SessionError` を投げる。ピアによるストリームの reset では read の例外が伝播する。
- 同関数の catch でセッションを閉じるのは `sessionHandleFieldLengthExceeded` が扱う長さ超過だけである。制御ストリームの閉鎖を通知しないまま初期化に失敗すると、`connect` の後始末が `INTERNAL_ERROR` で接続を閉じようとする。確立後の制御メッセージ受信ループはまだ動いていない。

## 設計方針

- `connectionReadSetupMessages` で read の完了とピア起因のストリームエラーを判別する。確立後の lifecycle モジュールの判定に合わせ、セッションが有効なら `closeWithError` で終了し、同じコードの `SessionError` で初期化を失敗させる。reader のロックは従来どおり解放する。
- Type の識別前や WebTransport セッション全体の終了を制御ストリームだけの閉鎖とみなさない。既に終了したセッションへ重ねてエラーを通知しない。`ControlStreamReader.feed` による長さ超過や他の例外は従来の扱いを維持する。

## 完了条件

- SETUP の Type だけ、または本文の途中まで受信した後の FIN とストリーム起因の read 失敗について、初期化の失敗とセッションの終了コードがともに `CLOSED_CONTROL_STREAM` になることを単体テストで確認する。
- セッション起因の read 失敗や終了済みの状態では誤通知せず、上限超過は `FIELD_LENGTH_EXCEEDED` のままである。分割された正常な SETUP も受理する。
