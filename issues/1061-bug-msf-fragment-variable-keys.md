# MSF の fragment から予約名以外の変数が消えないようにする

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-msf-fragment-variable-keys
- Polished: {YYYY-MM-DD}

## 目的

draft-ietf-moq-msf-02 §5.4.2 の変数解決で、fragment に指定された変数を名前の末尾や JavaScript の継承プロパティとの一致だけで失わないようにする。予約パラメーターは §11.1.1 の表 12 に従って識別する。

## 現状

- fragment モジュールの `catalogVariablesFromFragment` は `-range` で終わるキーを一律に除外する。また、`key in variables` で既出かを判断するため `constructor` や `toString` は初回から除外される。
- MSF fragment 値 `ns--catalog&user=alice&foo-range=a&constructor=b` を渡し、得られた変数で `%user%/%foo-range%/%constructor%` を置換すると `alice//` になり、末尾の 2 変数が失われる。

## 設計方針

- `wallclock-range`、`mediatime-range`、`location-range`、`cat`、`connection` だけを大文字小文字を区別した完全一致で変数から除外する。予約名を変数に含めないのは既存の実装方針である。
- 重複は自身のプロパティだけで判定する。`__proto__` などもプロトタイプを書き換えず通常のデータとして格納し、`resolveCatalogVariables` で自身の値だけを参照する。重複時の先頭優先と query を使用しない規則は変えない。

## 完了条件

- 上記の置換結果が `alice/a/b` になる。`toString` や `__proto__` も指定時だけ対応する文字列に置換できる。
- 予約名 5 個、大文字小文字だけ違う名前、重複、未指定の継承プロパティ名、MSF 以外の fragment をテストし、予約名や継承された値が変数として混入しないことを確認する。
