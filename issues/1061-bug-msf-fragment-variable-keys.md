# MSF の fragment の各キーを予約名も含めてカタログ変数として保持する

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-msf-fragment-variable-keys
- Polished: 2026-12-27

## 目的

draft-ietf-moq-msf-02 §5.4.2 に従い、MSF fragment の各パラメーターのキーを変数名として使えるようにする。§11.1.1 の表 12 は予約名に専用の用途を定めているが、変数解決からは除外していない。

## 現状

- fragment モジュールの `catalogVariablesFromFragment` は `cat`、`connection` と `-range` で終わるキーを一律に除外する。また、`key in variables` で既出かを判断するため `constructor` や `toString` は初回から除外される。
- MSF fragment 値 `ns--catalog&user=alice&foo-range=a&constructor=b` を渡し、得られた変数で `%user%/%foo-range%/%constructor%` を置換すると `alice//` になり、末尾の 2 変数が失われる。
- `catalogAuthInfoForSetupToken` が CAT 用に生成する `authInfo` の `%cat%` は、fragment に `cat` があっても抽出結果を `resolveCatalogVariables` に渡すと空文字になる。既存の置換テストは `cat` を直接渡しており、抽出を通らない。

## 設計方針

- `catalogVariablesFromFragment` は `parseMsfFragmentValue` の `parameters` から名前による除外をなくし、`wallclock-range`、`mediatime-range`、`location-range`、`cat`、`connection` も含める。大文字小文字を区別し、変数には従来どおり同一キーの最初の値を使う。接続方式、認可、同名の複数範囲を扱う専用処理は変えない。
- 重複は `Object.hasOwn` で判定し、`setOwnField` で `__proto__` もプロトタイプを書き換えずに格納する。`resolveCatalogVariables` は引き続き自身のプロパティだけを参照する。
- query を使わず、購読側は `catalogVariables` の明示指定時だけ置換する。抽出結果に認可情報が含まれ、`authInfo` 以外の置換対象からも参照できることを公開 API の説明に明記する。`resolveCatalogVariables` での §5.4.1 の値検証は維持し、許可されない文字を含む場合のエラーに変数値を載せない。

## 完了条件

- 上記の置換結果が `alice/a/b` になる。`toString` や `__proto__` も指定時だけ対応する文字列に置換できる。
- 予約名 5 個と大文字小文字だけ違う名前を別々に置換できる。重複時の先頭優先、継承された値や query の不使用、MSF 以外の fragment では空の変数マップになることをテストする。
- `catalogVariablesFromFragment` の結果を使い、`authInfo` の `%cat%` が fragment の値に置き換わることを直接の置換と高レベル購読の両方でテストする。不正な変数値は拒否し、その値が検証エラーに含まれないことを確認する。
