# MSF カタログ発行時に変数参照に含まれないパーセント記号を拒否する

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-msf-literal-percent
- Polished: {YYYY-MM-DD}

## 目的

draft-ietf-moq-msf-02 §5.4.1 は、カタログのフィールド値に変数参照以外の `%` を含めることを禁止する。購読側が変数を解決するかどうかに依存せず、発行時に不正な文字列を排除する。

## 現状

- variables モジュールの `resolveCatalogVariables` は置換時にリテラルの `%` を検出するが、catalogCodec モジュールの `encodeCatalog` はこの処理を通らない。
- それ以外は妥当なトラックで `label: "100%"` を指定しても full の符号化と `decodeCatalogMessage` による復号が成功する。

## 設計方針

- `buildCatalogBytes` と `buildCatalogDeltaBytes` で実際に出力するフィールド値の構文を検証する。`assertCatalogEncodable` も同じ full の検証経路を使う。発行時には変数を解決せず、正しい参照をそのまま保持する。
- 非空の名前を `%` で挟む既存の解釈を置換と構文検査で共有する。キーは対象外とし、既知のフィールドに限らず、出力に含める拡張フィールドや配列内の文字列値も検査する。受信専用の API に新たな拒否条件を加えない。

## 完了条件

- `100%`、閉じていない参照、空の参照 `%%`、正常な参照に単独の `%` が混ざった値を発行前に拒否する。full、delta、事前検査の経路をテストする。
- `%name%`、隣接する `%a%%b%`、参照を含まない通常の文字列が変更されずに出力される。置換時の名前の大文字小文字の区別と値の制約も維持する。
