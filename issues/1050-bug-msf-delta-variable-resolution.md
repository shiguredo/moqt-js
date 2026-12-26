# MSF の delta で変数を解決してからトラックを照合する

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-msf-delta-variable-resolution
- Polished: {YYYY-MM-DD}

## 目的

draft-ietf-moq-msf-02 §5.2.2 / §5.2.3 / §5.3 / §5.4.1 / §13.5 に沿って、変数置換と名前空間の継承を反映した Full Track Name で delta の対象を特定し、更新後も一意性を保つ。

## 現状

- createMediaSubscriber モジュールの `processCatalogPayload` は full を `resolveCatalogVariables` で置換し、`assertTrackNameUnique` で継承後の重複を検査する。delta は置換済みの現カタログに未置換の操作を `applyCatalogDelta` で適用してから置換する。`resolveCatalogVariables` 内の `validateCatalog` だけでは省略された名前空間と明示値が継承後に一致する重複を検出できない。
- `catalogNamespace: "ns"`、変数 `prefix: "v"` と `ns: "ns"` を指定する。名前空間を省略した `v` があるときに、名前 `v`、名前空間 `%ns%` の add は同じ Full Track Name を 2 件残す。同じ組み合わせを full で渡すと拒否される。
- `%prefix%` として受け取って `v` に置換したトラックを `%prefix%` で remove すると対象が見つからない。`v` での remove は成功する。

## 設計方針

- 購読側で変数が指定された場合、delta の操作を照合する前に、対象名と名前空間、clone の親参照、追加・変更する値に full と同じ置換規則を適用する。操作の順序を保ち、差分の部分的なフィールドに full の必須条件を課さない。
- 合成後は置換後のカタログ全体の検証と、`publishTracks` も含めた継承後の一意性検査を行う。低レベルの `applyCatalogDelta` に変数の取得や置換を持ち込まない。失敗時は現カタログを変更しない。

## 完了条件

- 上記の add は `kind: "error"` で現カタログを保ち、remove は変数名でも解決済みの名前でも成功する。update と clone の親の照合にも同じ規則が働く。
- 置換後に初めて生じる不整合、正常な複数操作、変数指定なしの既存動作を `processCatalogPayload` のテストで確認する。
