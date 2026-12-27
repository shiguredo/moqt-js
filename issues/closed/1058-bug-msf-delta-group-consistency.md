# MSF の delta 適用後にグループ内の遅延とバッファ設定を検証する

- Created: 2026-12-27
- Completed: 2026-12-27
- Branch: feature/fix-msf-delta-group-consistency
- Polished: 2026-12-27

## 目的

draft-ietf-moq-msf-02 §5.2.9 / §5.2.10 に従い、同じ renderGroup または altGroup に属する live トラック間の `targetLatency` と `buffers` の整合性を、full と delta 適用結果の両方で保つ。

## 現状

- catalogValidation モジュールは full に `assertGroupFieldsConsistent` を適用する。catalogDelta モジュールの `applyCatalogDelta` は合成後の個々のトラックを検査しても、結果全体にこの検査を行わない。
- 同じ renderGroup の live トラック 2 本で `targetLatency` を 100 と 200 にする差分や、同じ altGroup で `buffers.target` を 100 と 200 にする差分を適用できる。同じ結果を full として入力すると拒否される。

## 設計方針

- `applyCatalogDelta` が全操作を終えて結果を返す前に `assertGroupFieldsConsistent` を使い、合成した `tracks` と維持される `publishTracks` をまとめて検査する。途中で一時的に異なっても最終結果がそろう更新は許容する。
- `isLive: false` の扱い、任意項目の省略と `buffers` 各項目の比較は full とそろえる。現カタログを持たない delta 単体の符号化ではグループを判定しない。

## 完了条件

- 上記の不整合が適用時にエラーになる。購読側の `processCatalogPayload` でも変数指定なしで拒否し、直前のカタログを保つ。
- `publishTracks` を含む衝突、両トラックの一括変更による整合、別グループ、非 live、片方の設定省略をテストして full と同じ判定を確認する。

## 解決方法

- `applyCatalogDelta` の全操作適用後に `assertGroupFieldsConsistent(tracks, current.publishTracks)` を呼び、full の `validateCatalog` と同じ順序と関数で、renderGroup / altGroup 内の live トラックの targetLatency と buffers の一致を最終結果に対して検証するようにした。途中操作の一時的な不一致は許容する。
- 既存の add の PBT が新しい最終検証と衝突して確率失敗しないよう、既存 tracks と追加トラックを `unifyGroupFields` で合同に揃えてから適用する入力に修正した。`encodeCatalogDelta` の JSDoc に、グループ整合は `applyCatalogDelta` が合成後に検証し、delta 単体の符号化と復号では判定しないことを明記した。
- テストで、renderGroup / altGroup の targetLatency / buffers の不一致 (target / min / max と任意キーの省略)、publishTracks をまたぐ衝突、別操作での一時的な不一致からの最終整合、別グループ、非 live、フィールド省略、buffers の任意キー省略、delta 単体の符号化と復号を確認した。購読側の `processCatalogPayload` で変数指定なしに拒否し、直前のカタログを保つことも確認した。
- `vp test run` (6578 件)、`vp check`、`vp exec tsc --noEmit`、`prek run` が成功し、対象 PBT を 30 回、`src/msf.prop.ts` を 5 回反復しても失敗がなく、差分レビュー 2 周で致命的・重要 0 件を確認した。
