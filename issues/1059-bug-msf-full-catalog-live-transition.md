# MSF の full カタログ更新で同じトラックの isLive が false から true に戻るのを防ぐ

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-msf-full-catalog-live-transition
- Polished: {YYYY-MM-DD}

## 目的

draft-ietf-moq-msf-02 §5.2.8 はカタログ更新で `isLive` が false の後に true を送ることを禁止する。本実装では delta と同様に full 更新でもこの遷移を拒否し、購読側で終了済みのトラックを再び live と扱わないようにする。受信時の拒否方法自体を仕様の MUST とはしない。

## 現状

- catalogDelta モジュールの `assertLiveTransitionAllowed` は update や clone の合成時に遷移を検査する。createMediaSubscriber モジュールの `processCatalogPayload` は full の置き換え時に `isComplete` の取り消しを検査するが、前回と今回のトラックの `isLive` は比較しない。
- `isLive: false` のトラックを含む MSF full の後に、同じ名前空間と名前で `isLive: true` とした full を渡すと、新しいカタログが採用される。

## 設計方針

- MSF full の受信時、変数の置換と一意性検査を済ませてから、直前と今回のトラックを名前空間の継承を反映した Full Track Name で比較する。並び順や名前だけで比較しない。`tracks` と `publishTracks` の両方を照合対象に含める。
- 禁止遷移があれば `kind: "error"` で直前のカタログを返す。初回、直前に該当トラックがない場合、異なる名前空間の同名トラックには適用しない。履歴をさかのぼった追跡は行わない。

## 完了条件

- 同じ Full Track Name の false から true への full 更新を拒否する。名前空間の省略と明示が継承で一致する場合や変数の置換後に一致する場合も同様とする。
- true から false、同じ値の継続、新規トラック、別名前空間は許容する。`isComplete` の制約と delta の既存検証も維持することをテストする。
