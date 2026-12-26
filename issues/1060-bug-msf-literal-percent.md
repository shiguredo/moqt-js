# MSF カタログ発行時に変数参照に含まれないパーセント記号を拒否する

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-msf-literal-percent
- Polished: 2026-12-27

## 目的

draft-ietf-moq-msf-02 §5.4.1 は、カタログのフィールド値に変数参照以外の `%` を含めることを禁止する。draft-ietf-moq-cmsf-02 §2 により、この制約は CMSF にも適用される。購読側が変数を解決するかどうかに依存せず、発行時に不正な文字列を排除する。

## 現状

- variables モジュールの `resolveCatalogVariables` は置換時にリテラルの `%` を検出するが、catalogCodec モジュールの `encodeCatalog` はこの処理を通らない。
- それ以外は妥当なトラックで `label: "100%"` を指定しても full の符号化と `decodeCatalogMessage` による復号が成功する。
- `encodeMediaPublisherCatalog` が LOCMAF / CMAF 用に呼ぶ `encodeCmsfCatalog` は別の発行経路で、同じ不正な `label` を出力できる。

## 設計方針

- MSF の `buildCatalogBytes` と `buildCatalogDeltaBytes`、CMSF の `encodeCmsfCatalog` で同じ構文検査を行う。`createCatalog` から呼ぶ `assertCatalogEncodable` も MSF の full と同じ検証経路を使う。発行時には変数を解決せず、正しい参照をそのまま保持する。
- 実際に送る JSON をパースした値を、復号時の正規化で拡張フィールドが落ちる前に検査する。`toJSON` の結果も含めて出力と検査対象を一致させ、入力を再度シリアライズしない。
- 非空の名前を `%` で挟む既存の解釈を置換と構文検査で共有する。キーは対象外とし、既知のフィールドに限らず、出力に含める拡張フィールドや配列内の文字列値も検査する。受信専用の API に新たな拒否条件を加えない。

## 完了条件

- `100%`、閉じていない参照、空の参照 `%%`、正常な参照に単独の `%` が混ざった値を発行前に拒否する。MSF の full、delta、事前検査と CMSF の full で確認する。出力に残る入れ子の拡張値も検査し、キーや出力されない値だけにリテラルの `%` があっても拒否しない。
- `%name%`、隣接する `%a%%b%`、参照を含まない通常の文字列が変更されずに出力される。置換時の名前の大文字小文字の区別と値の制約も維持する。
- MSF の full と delta の往復テストで使う `catalogTrackArb` と `initDataEntryArb` などの正常系の生成器を、文字列値がこの構文を満たすように調整し、往復の検証を維持する。
