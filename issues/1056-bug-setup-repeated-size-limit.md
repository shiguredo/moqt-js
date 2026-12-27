# SETUP で受け取った MAX_CONTROL_MESSAGE_SIZE をすべて検証する

- Created: 2026-12-27
- Completed: 2026-12-27
- Branch: feature/fix-setup-repeated-size-limit
- Polished: 2026-12-27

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

## 解決方法

- `getSetupMaxControlMessageSize` が `MAX_CONTROL_MESSAGE_SIZE` の全 Option 要素を走査し、各 Value を `decodeSetupMaxControlMessageSizeValue` で検証するようにした。空や途中で切れた vi64、宣言 Length と vi64 のバイト数不一致、65535 未満は、単独の場合と同じ `MALFORMED_KEY_VALUE` の `SessionError` として扱う。
- 重複自体では拒否せず、すべての Value が正常なら先頭の値を採用し、省略時は既定値 65535 を返す。§9.1 の重複禁止は送信側の規則であり、受信側に MUST として求められているのは未知の Setup Option の重複許容だけであることを JSDoc に明記した。
- 正常値の後に空、途中で切れた vi64、余剰バイト、65535 未満を置く 4 ケースと、正常値の重複 2 順序で先頭を採用することをテストした。ピアの SETUP の後続値が 65534 の場合に `initialize` が `MALFORMED_KEY_VALUE` で reject し、セッションも同じコードで閉じることを確認した。`vp test run` (6567 件)、`vp check`、`vp exec tsc --noEmit`、`prek run` が成功し、差分レビュー 2 周で致命的・重要 0 件を確認した。
