# CBOR の符号化時に範囲外や整数でない単純値を拒否する

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-cbor-simple-value-range
- Polished: {YYYY-MM-DD}

## 目的

RFC 8949 §3.3 に沿って CBOR の単純値を出力する。`CborValue` を直接組み立てた場合でも、不正なバイト列の生成や別の値への切り捨てを防ぐ。

## 現状

- cbor モジュールの `cborSimple` は 0 以上 255 以下の整数かを検査する。`encodeCbor` の `simple` 分岐は 20 〜 31 を拒否するが、整数かどうかと上下限を検査しない。
- `encodeCbor({ type: "simple", value: 256 })` は `f800` を返す。`0xf8` の次のバイトが `0x20` 未満のため同じ実装で復号できない。CAT の拡張クレームのように、外部から直接 `CborValue` を渡せる経路でも生じる。

## 設計方針

- `simple` の出力前に `cborSimple` と共通の整数・範囲検査を行い、不正なら `CborError` の `invalidSimpleValue` で拒否する。ネストした値にも適用する。
- 20 〜 23 は専用の型を使い、24 〜 31 は予約値として引き続き `simple` での符号化を拒否する。これらを拒否する時点や正常な単純値のバイト表現は変えない。

## 完了条件

- 直接指定した負数、256、小数、NaN、正負の無限大、20 〜 31 を符号化時に拒否する。コンテナー内の不正な値でも同じエラーになる。
- 0、19、32、255 の符号化と復号の往復をテストし、255 は `f8ff` のままである。専用の真偽値、null、undefined の表現も維持する。
