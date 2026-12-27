# MSF の fragment の各キーを予約名も含めてカタログ変数として保持する

- Created: 2026-12-27
- Completed: 2026-12-27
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

## 解決方法

- `src/msf/fragment.ts` の `catalogVariablesFromFragment` から `cat` / `connection` / `*-range` の除外をなくし、`parseMsfFragmentValue` の parameters の全 key を変数にした。重複は `Object.hasOwn` で判定し、`setOwnField` で `__proto__` も own property として保持する。キーは大文字小文字を区別し、同じ key は最初の値を使う。query parameter は変数にせず、msf 以外の fragment では空 map を返す。値の文字集合はこの関数では検証せず、`resolveCatalogVariables` が §5.4.1 に従って拒否する。
- `src/msf/fragment.ts`、`src/codec/types.ts`、`docs/HIGH_LEVEL_API.md`、`docs/MSF.md` の公開説明に、予約名も含むすべての fragment parameter が変数になること、`cat` の値が `authInfo` の `%cat%` とそれ以外の置換対象から参照できること、高レベル API では `catalogVariables` を指定したときだけ置換され、MSF catalog に空 map を渡すと変数参照が空文字になること、置換しない場合はオプション自体を省略することを明記した。仕様由来の JSDoc には将来変更の注記を追加した。
- `src/msf/variables.ts` の `validateVariableValues` は、許可されない文字を含む変数値のエラーに値そのものを載せず、変数名と節番号だけを示すようにした。§5.4.1 の値検証自体は維持した。`resolveCatalogVariables` と `resolveCatalogDeltaVariables`、高レベル購読のすべてが同じ検証を通る。
- `src/msf/authInfo.ts` とテストコメントに残っていた `c4m` の誤記を `cat` に修正し、認可情報の説明にある許可文字を draft-02 §5.4.1 の現行の集合に合わせた。
- テストで、予約名 5 個と予約名以外の `-range`、重複時の先頭優先、`toString` / `constructor` / `__proto__` の指定時と未指定、大文字小文字違い、上記の置換結果 `alice/a/b`、query の拒否、非 MSF の空 map を確認した。直接の置換と高レベル購読の両方で、`catalogAuthInfoForSetupToken` が返す `%cat%` が fragment の `cat` で置換されること、不正な変数値は拒否されて値がエラーに含まれないことを確認した。
- `vp check`、`vp exec tsc --noEmit`、`vp test run` (6596 件)、関連 4 ファイル (701 件)、`prek run` が成功し、差分レビュー 3 周で致命的・重要 0 件を確認した。
