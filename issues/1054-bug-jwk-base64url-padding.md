# JWK の base64url メンバーをパディングなしで出力する

- Created: 2026-12-27
- Completed: 2026-12-27
- Branch: feature/fix-jwk-base64url-padding
- Polished: 2026-12-27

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

## 解決方法

- `encodeJwk` の EC の `x` / `y` / `d`、OKP の `x` / `d`、AKP の `pub` / `priv`、oct の `k` に `normalizeBase64Url` を適用し、パディングなしに正規化するようにした。任意メンバー (`d` / `priv`) は未指定なら出力せず、`kty` / `crv` / `alg` は変換しない。
- `decodeJwk` は変更せず、パディング付きの値も復号できない値も文字列のまま保持する。
- `normalizeBase64Url` は `decodeField` に復号とエラー変換を任せ、`invalidBase64` の detail を `decodeField` と同じ `${name}: ${error.message}` 形式にした。
- 直接組み立てた JWK と `decodeJwk` を経由した JWK の両方で、パディングの有無にかかわらず同じパディングなしの出力になること、任意メンバーの省略、復号できない値の拒否、パディング保持をテストで確認した。
- PBT の生成器を、往復用の base64url として復号できる任意の JWK と、`decodeJwk` の受理範囲を確認する任意文字列の JWK に分けた。不正メンバー PBT は AKP の `pub` / `priv` を含む全 8 位置で `encodeJwk` の拒否と detail を確認する。
- `Jwk` 型、`encodeJwk`、`decodeJwk` の JSDoc と `docs/LOW_LEVEL_API.md` の JWK の記述を更新した。`vp test run` (6524 件)、`vp check`、`vp exec tsc --noEmit`、`prek run` が成功し、差分レビュー 3 周で致命的・重要 0 件を確認した。
