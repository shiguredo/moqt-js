# CAT 発行時に COSE の kid をバイト列で符号化する

- Created: 2026-12-27
- Completed: 2026-12-27
- Branch: feature/fix-cat-kid-byte-string
- Polished: 2026-12-27

## 目的

RFC 8392 §7.1 に従って有効な COSE ヘッダーを発行する。RFC 9052 §3.1 の表 3 は `kid` (ラベル 4) の型を `bstr` としており、文字列の識別子を渡したときにも相互運用可能な型で出力する必要がある。

## 現状

- cat モジュールの `CatTokenBuilder` は指定された鍵識別子の表現を COSE ヘッダーに引き継ぐ。cose モジュールで `coseKeyIdText("a")` をそのまま格納すると、`kid` だけのマップは `a1046161` (テキスト) となり、`a1044161` (バイト列) にならない。
- 発行のテストにもテキストとして戻ることを期待する例がある。受信側ではテキストとバイト列を区別して読み取れる。

## 設計方針

- CAT から COSE メッセージを組み立てる時点で `coseKeyIdAsBytes` など既存の変換を使い、文字列は UTF-8 バイト列、バイト列は元の内容で `kid` を格納する。未指定なら追加しない。
- 変換は `CatTokenBuilder` が署名または MAC の入力を作る前に protected ヘッダーを組み立てる箇所に限る。汎用 COSE の符号化・復号では `kid` の型を保ち、テキストの `kid` を持つ既存のトークンも元の protected ヘッダーで検証できるようにする。

## 完了条件

- 文字列の `kid` を指定して発行した CAT の COSE ヘッダーで、ラベル 4 の値が UTF-8 の `bstr` である。非 ASCII 文字、任意のバイト列、未指定の場合も発行結果を検証する。
- 発行したトークンの検証に成功し、従来のテキスト形式の受信も維持することをテストで確認する。

## 解決方法

- `CatTokenBuilder` が protected ヘッダーを組み立てる `encodeProtectedHeaderBytes` で、`keyIdentifier` が指定されている場合に `coseKeyIdAsBytes` と `coseKeyIdBytes` で `kid` を `bstr` として格納するようにした。文字列は UTF-8 のバイト列、バイト列は元の内容で出力し、未指定ならラベル 4 を追加しない。
- `coseKeyIdAsBytes` のテキスト経路で `isWellFormed()` を検証し、孤立サロゲートを含む不正な UTF-16 を `CborError("invalidUtf8")` で拒否するようにした。CAT の発行経路では `CatError("cbor")` になる。
- 汎用 COSE の符号化・復号は変更せず、`kid` の型 (text / bytes) を保持する。従来の tstr の `kid` を持つトークンも `CatToken.decode` と `verify` で受理できることをテストで確認した。
- 文字列 (ASCII / 非 ASCII / サロゲートペア / 空文字列)、任意のバイト列、空のバイト列、未指定、発行後の検証、孤立サロゲートの拒否をテストで確認した。`CatTokenBuilder` の JSDoc と `docs/LOW_LEVEL_API.md` に `kid` の変換規則を追記した。
- `vp test run` (6516 件)、`vp check`、`vp exec tsc --noEmit`、`prek run` が成功し、差分レビュー 2 周で致命的・重要 0 件を確認した。
