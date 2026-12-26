# JWK の base64url メンバーをパディングなしで出力する

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-jwk-base64url-padding
- Polished: {YYYY-MM-DD}

## 目的

RFC 7517 が参照する RFC 7515 §2 の base64url は末尾の `=` を省略する。RFC 7518 §6.4.1 の `oct` の `k` など、バイト列を base64url で表す JWK メンバーを通常の JSON 出力でもこの形式にする。

## 現状

- jwk モジュールの `decodeJwk` は `k` を文字列として取り込み、`encodeJwk` はそのまま出力する。末尾に `==` が付く値を渡して往復すると、出力にも `==` が残る。
- `canonicalJwkJson` は `normalizeBase64Url` を利用するが、通常の `encodeJwk` は EC、OKP、AKP、oct についてこの正規化を行っていない。サムプリント用の出力と通常の出力では必要なメンバーと並び順が異なる。

## 設計方針

- `encodeJwk` の EC の `x` / `y` / `d`、OKP の `x` / `d`、AKP の `pub` / `priv`、oct の `k` に `normalizeBase64Url` を適用する。任意の値が未指定なら出力しない。`kty`、`crv`、`alg` は変換しない。
- 入力の受理範囲を `decodeJwk` で狭めず、既存の変換が復号できない値は符号化時に `JwkError` の `invalidBase64` とする。鍵の内容や暗号処理、サムプリントの仕様は変更しない。

## 完了条件

- 各鍵種でパディングの有無にかかわらず同じバイト列から同じパディングなしの値が出力される。直接渡した JWK と `decodeJwk` を介した入力の両方をテストする。
- 任意メンバーの有無、通常の出力順、サムプリント用の正規化を維持する。復号不能な値のエラーもテストする。
