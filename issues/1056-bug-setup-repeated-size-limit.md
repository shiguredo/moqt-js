# SETUP で受け取った MAX_CONTROL_MESSAGE_SIZE をすべて検証する

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-setup-repeated-size-limit
- Polished: {YYYY-MM-DD}

## 目的

draft-ietf-moq-transport-23 §9.1.8 は `MAX_CONTROL_MESSAGE_SIZE` (0x09) を 65535 以上の可変長整数とする。先に正常な値があっても後続の不正な値を見逃さず、§8.3 に従い `MALFORMED_KEY_VALUE` として扱う。

## 現状

- setup モジュールの `getSetupMaxControlMessageSize` は `getSetupParameter` が返す先頭の値だけを検証する。connection モジュールはその結果からピアへの送信上限を決める。
- SETUP 本文 `0900` は空の値のためエラーになる。同じオプションの先頭に 65535 を指定した `0903c0ffff0000` は 65535 として通る。後続の値が 1 の `0903c0ffff000101` も同様である。2 件目の型は前の型との差分 0 で表される。

## 設計方針

- `getSetupMaxControlMessageSize` で該当する全要素について、値全体がちょうど 1 個の vi64 であることと下限を検証する。後続での違反も、単独の場合と同じくセッション終了へ伝える。
- §9.1 の送信側の重複禁止と受信側の値検証を区別する。複数あること自体では拒否せず、すべて正常なら従来どおり先頭を採用する。省略時の既定値、数値への変換方針、未知のオプションを無視する動作は変えない。

## 完了条件

- 正常値の後に空、途中で切れた vi64、余剰バイト、65535 未満のいずれかを置くと `MALFORMED_KEY_VALUE` になる。SETUP 受信時のセッション終了コードも確認する。
- 省略、最小値、正常値の複数指定、未知のオプションの重複について既存の受信動作をテストする。
