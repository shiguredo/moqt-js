# LOCMAF の再生で欠落した Object の delta を適用してしまう

- Created: 2026-12-21
- Completed: 2026-12-21
- Branch: feature/fix-devtools-locmaf-clearkey-flake
- Polished: {YYYY-MM-DD}

## 目的

LOCMAF の再生で Group 内の Object が 1 つでも欠けると、次の delta header が欠ける前の参照状態へ適用され、`ProtocolViolationError` になって再生が止まる。ClearKey の LOCMAF 再生の e2e-test が間欠的に `decodeErrors` 1 で失敗していた原因であり、欠落時に参照状態を捨てて次の full header で復帰できるようにする。

## 現状

- `src/mediaSubscriber/locmafPlayback.ts` の `LocmafTrackPlayback.receiveObject` は、Group 内の直前の Object からの連続性を確認せずに delta header を適用する。
- `src/videoDecodeOrder.ts` の `VideoDecodeOrder` は Object ID の欠落を検出するが、devtools の `decodeLocmafVideoObject` と高レベル API は `receiveObject` を `VideoDecodeOrder.admit` より先に呼ぶため、参照状態が壊れたまま解析が走る。
- 初期 fill と live の受け渡しで Object が 1 つ欠けると、subsample map の合計が sample size と一致しなくなり、`ProtocolViolationError: invalid LOCMAF chunk: subsample sizes for sample 0 sum to 5259, expected sample size 4383` のようなエラーになる。CI の失敗では `missingReferenceFramesDropped=275` と旧 Group の残りの Object 数が一致した。
- 保護された VP9 の LOCMAF Object を Object 0 (full header)、Object 1 (delta)、Object 2 (delta) の順に作り、Object 1 を飛ばして Object 2 を `receiveObject` へ渡すと、`ProtocolViolationError` が再現する。

## 設計方針

- `LocmafTrackPlayback` で Group ごとの最後の Object ID を保持する。
- delta header の Object ID が直前の Object と `Prior Object ID Gap` から連続しない場合は、Group の参照状態を破棄して `LocmafMissingReferenceError` を投げる。
- full header と rawBoxes は参照状態を確立し直すものとして適用する。
- sample を持たない Object も位置の連続性に反映する。
- Group の状態を破棄する経路 (解析エラー、欠落、上限による追い出し) で最後の Object ID も破棄する。
- devtools の `decodeLocmafVideoObject` と高レベル API は `LocmafMissingReferenceError` を missing reference として扱い、次の full header まで待つ (既存の経路)。

## 完了条件

- Group 内で Object が欠けた delta が `LocmafMissingReferenceError` になり、`decodeErrors` を増やさずに次の full header で復帰すること。
- `Prior Object ID Gap` が示す非存在の範囲は連続として扱い、delta を適用できること。
- 欠落後の full header が参照状態を確立し直すこと。
- 上記を検証する単体テストがあり、全単体テストと `vp check` が通ること。
- e2e-test の `devtools-locmaf-playback.spec.ts` の ClearKey テストが複数回の実行で成功すること。

## 解決方法

- `src/mediaSubscriber/locmafPlayback.ts` の `LocmafTrackPlayback` に Group ごとの最後の Object ID を保持する `lastObjectIds` を追加した。delta header の Object ID が直前の Object と `Prior Object ID Gap` から連続しない場合は、Group の参照状態を破棄して `LocmafMissingReferenceError` を投げる。
- full header と rawBoxes は参照状態を確立し直すものとして適用する。sample を持たない Object も位置の連続性に反映する。解析エラー、欠落、上限による追い出しで Group の状態を破棄する経路では、最後の Object ID も破棄する。
- `src/mediaSubscriber/locmafPlayback.test.ts` に、保護された VP9 の LOCMAF Object で欠落後の delta を拒否して次の full header で復帰するテスト、`Prior Object ID Gap` が示す欠けを連続として delta を適用するテスト、欠落後の full header が参照状態を確立し直すテストを追加した。
- `devtools/src/hooks/subscriberLocmaf.test.ts` に、`decodeLocmafVideoObject` が欠落した delta を missing reference として扱い、`decodeErrors` を増やさずに次の full header で復帰するテストを追加した。
- 検証: 全単体テスト 6350 件と `vp check` が成功した。e2e-test の `devtools-locmaf-playback.spec.ts` の ClearKey テストが複数回の実行で成功し、PR の CI もすべて成功した。欠落から復帰する 12.3 秒の attempt も成功した。
