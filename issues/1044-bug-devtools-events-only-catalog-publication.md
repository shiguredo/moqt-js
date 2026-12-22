# Custom の Events 単独配信で catalog を PUBLISH して already_owned になるのを修正する

- Created: 2026-12-22
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-devtools-events-only-catalog-publication
- Polished: {YYYY-MM-DD}

## 目的

Custom モードで Events だけを PUBLISH する配信を開始すると、同じ namespace の catalog を別の publisher がすでに PUBLISH している環境では、devtools が events の PUBLISH に到達する前に catalog の PUBLISH で `already_owned` になる。Events だけを配信したい利用者が、catalog を所有している別 publisher と共存できるようにする。

## 現状

- `devtools/src/hooks/usePublisher.ts` の `prepareTracksForPublishing` は、Custom の publish group すべてについて `openCatalogPublication` を呼ぶ
- `openCatalogPublication` は `session.publish(namespace, CATALOG_TRACK_NAME, ...)` で catalog を PUBLISH する
- Events だけを選択した group でも同じ処理が走るため、別の publisher が同じ namespace の catalog を所有していると、そこで `already_owned` になる
- events の PUBLISH は `finishTrackSetup` の `startEventPublisher` で後から行われるため、この時点ではまだ送られていない
- `customPublisher.test.ts` は Events 単独の catalog を組み立てることを前提にしているが、catalog を PUBLISH せずに events だけを PUBLISH する経路を固定していない
- 再現例: 別の publisher が同じ namespace の video / audio / catalog を PUBLISH している状態で、Custom の Events Publish だけを選んで開始すると、devtools に `Publish: Failed: already_owned` が表示される

## 設計方針

- Custom の publish group のうち、video も audio も選択していない Events 単独の group では catalog を PUBLISH しない
- video または audio を選択している group は従来どおり catalog を PUBLISH し、その catalog に events トラックを含める
- Events 単独の group では `startEventPublisher` による events トラックの PUBLISH だけを行う
- Events 単独の配信で、subscriber が events トラックを発見するために catalog が必要な場合は、同じ namespace の既存 catalog が events トラックを広告していることを前提にする。catalog の広告はこの issue の範囲外とする

## 完了条件

- Custom の Events 単独配信で catalog の PUBLISH が送られず、`already_owned` にならない
- 同じ状況で events トラックの PUBLISH が行われ、別 publisher の catalog と共存できる
- video / audio を含む Custom 配信では従来どおり catalog を PUBLISH し、events も含む catalog を送る
- Events 単独で catalog を PUBLISH しないことを固定するテストを追加する
- 既存のテストがすべて通る

## 参照

- `devtools/src/hooks/usePublisher.ts` の `prepareTracksForPublishing`、`openCatalogPublication`、`finishTrackSetup`、`startEventPublisher`
- `devtools/src/hooks/customPublisher.test.ts`
- `devtools/src/hooks/useCustomSession.ts` の `start`、`buildCustomPlan`
- `devtools/src/utils/customTracks.ts` の `buildCustomPlan`

## 解決方法

{未着手}
