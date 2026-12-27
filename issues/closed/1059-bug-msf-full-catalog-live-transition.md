# MSF の full カタログ更新で同じトラックの isLive が false から true に戻るのを防ぐ

- Created: 2026-12-27
- Completed: 2026-12-27
- Branch: feature/fix-msf-full-catalog-live-transition
- Polished: 2026-12-27

## 目的

draft-ietf-moq-msf-02 §5.2.8 はカタログ更新で `isLive` が false の後に true を送ることを禁止する。draft-ietf-moq-cmsf-02 §2 により、この制約は MSF を拡張する CMSF にも適用される。本実装では delta と同様に full 更新でもこの遷移を拒否し、購読側で終了済みのトラックを再び live と扱わないようにする。受信時の拒否方法自体を仕様の MUST とはしない。

## 現状

- catalogDelta モジュールの `assertLiveTransitionAllowed` は update や clone の合成時に遷移を検査する。createMediaSubscriber モジュールの `processCatalogPayload` は full の置き換え時に `isComplete` の取り消しを検査するが、前回と今回のトラックの `isLive` は比較しない。
- `isLive: false` のトラックを含む MSF full の後に、同じ名前空間と名前で `isLive: true` とした full を渡すと、新しいカタログが採用される。

## 設計方針

- `processCatalogPayload` の MSF と CMSF の両方の full 受信経路で、既存の変数置換 (MSF で変数を指定した場合のみ)、一意性検査、`isComplete` の検査を済ませてから、直前と今回のトラックを名前空間の継承を反映した Full Track Name で比較する。並び順や名前だけで比較しない。`tracks` と `publishTracks` の両方を照合対象に含める。
- 禁止遷移があれば `kind: "error"` で直前のカタログを返す。初回、直前に該当トラックがない場合、異なる名前空間の同名トラックには適用しない。履歴をさかのぼった追跡は行わない。

## 完了条件

- 同じ Full Track Name の false から true への full 更新を拒否する。名前空間の省略と明示が継承で一致する場合や MSF の変数置換後に一致する場合も同様とする。
- true から false、同じ値の継続、新規トラック、別名前空間は許容する。拒否と許容を MSF 同士、CMSF 同士、両形式の切り替えでテストする。`isComplete` の制約と delta の既存検証を維持し、CMSF の変数置換と delta は引き続き未対応として拒否する。

## 解決方法

- `processCatalogPayload` に `assertFullCatalogLiveTransitionAllowed` を追加し、MSF と CMSF の full カタログ受信経路の両方で、変数置換 (MSF のみ)、一意性検査、`isComplete` 検査の後に、直前と今回の tracks / publishTracks を名前空間の継承を反映した Full Track Name で比較するようにした。直前で `isLive` が false だった同じ Full Track Name が今回 true なら拒否し、`kind: "error"` で直前のカタログを返す。
- Full Track Name は `track.namespace ?? catalogNamespace` を解決して `/` でフィールドに分け、`fullTrackNameKey` で比較する。初回、直前に該当トラックがない場合、異なる名前空間の同名トラック、削除を挟んだ再登場は拒否せず、履歴はさかのぼらない。true から false、同値の継続、新規トラック、並び替えは許容する。
- テストで、MSF 同士、CMSF 同士、MSF→CMSF、CMSF→MSF の拒否と許容、名前空間の省略と明示、複数フィールド名前空間、変数置換後の一致と不一致、tracks / publishTracks をまたぐ照合、配列の 2 件目以降の違反、削除後の再登場、既存の `isComplete` / delta / CMSF の制約を確認した。
- §5.2.8 の既存引用 3 箇所 (`src/msf/types.ts`、`src/msf/catalogDelta.ts`、`src/msf.test.ts`) を draft-02 の逐語に揃え、将来変更注記を追加した。`vp test run` (6582 件)、`vp check`、`vp exec tsc --noEmit`、`prek run` が成功し、差分レビュー 3 周で致命的・重要 0 件を確認した。
