# MSF カタログ発行時に変数参照に含まれないパーセント記号を拒否する

- Created: 2026-12-27
- Completed: 2026-12-27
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

## 解決方法

- `src/msf/variables.ts` に、非空の名前を `%` で挟む参照を除去する `stripVariableReferences`、参照以外の `%` を表す `literalPercentError`、文字列単位の `assertOnlyVariableReferences`、parse 済みの JSON 値を再帰して object のキー以外の全 string を検査する `assertVariableReferenceSyntax` を追加した。置換時の判定と発行時の検査は同じ参照パターンと除去処理を使う。
- `substituteString` は置換前の値で参照構文を検査し、置換後も `%` が残る場合は拒否する。置換後の値で参照の除去をやり直すと、元の literal `%` が変数値と結合して新しい参照に見えるため、置換前の検査を残した。置換エラーには置換前の値だけを表示し、変数値を含めない。
- MSF の `buildCatalogBytes` と `buildCatalogDeltaBytes` は、`JSON.stringify` した JSON を parse した値に対して検査する。`createCatalog` が呼ぶ `assertCatalogEncodable` は `buildCatalogBytes` を通るため同じ検査を受ける。`encodeCmsfCatalog` は既存の parse 結果を検査する。検査は decode の正規化より前に行うため、decode で落ちる未知フィールドや入れ子の値も対象になる。
- 発行時は変数参照を置換せず、正しい参照をそのまま保持する。キーと JSON に出力されない値は検査対象外とし、`toJSON` で変換された後の出力、非列挙プロパティ、`toJSON` が `undefined` を返す値をテストした。受信側の `decodeCatalogMessage` と `decodeCmsfCatalog` には検査を追加せず、literal `%` を受理することをテストで固定した。
- テストで、`100%`、単独の `%`、閉じていない参照、`%%`、`%%a%%`、正常な参照に単独の `%` が混ざる値を、MSF full、MSF delta の add / clone / update / remove、`createCatalog`、CMSF full で拒否することを確認した。出力に残る未知の入れ子、decode 正規化で落ちる `initDataList[].extra` と `accessibility[].extra`、CMSF の `contentProtections[].drmSystem.laURL.url` も拒否し、キーのみの `%`、出力されない値、`toJSON` の変換前だけの `%` は拒否しないことを確認した。`%name%` と `%a%%b%` の保持、置換の大文字小文字の区別、変数値の文字制約、置換前の literal `%` が変数値と結合して参照になる回帰がないことも確認した。
- `src/msf.prop.ts` に `withVariableReferenceSyntax` を追加し、`%` を `%v%` に置き換えることで、`catalogTrackArb` の label / mimeType / codec / keyId / trackBaseKey / authInfo の値 / accessibility の scheme と value、`initDataEntryArb` の id を参照構文を満たすよう調整した。
- JSDoc に MSF §5.4.1 の逐語と将来変更の注記、CMSF §2 による適用、キーと出力されない値の扱いを明記した。`encodeCatalog` と `buildCatalogBytes` の JSDoc 配置ずれも修正した。`vp check`、`vp exec tsc --noEmit`、`vp test run` (6592 件)、関連 3 ファイル (388 件)、`prek run` が成功し、差分レビュー 3 周で致命的・重要 0 件を確認した。
