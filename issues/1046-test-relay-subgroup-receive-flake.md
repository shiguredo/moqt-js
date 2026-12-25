# 実リレーの音声 E2E で Subgroup の受信数が送信数を大きく下回る原因を調べる

- Created: 2026-12-22
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-relay-subgroup-receive-flake
- Polished: {YYYY-MM-DD}

## 目的

音声の Subgroup 配送で送受信数に差が開いたとき、観測終了後に追いつく一時的な遅れと、送信や受信の処理が進まない状態を区別する。再試行の成功だけでは、初回に起きたことが分からない。

## 現状

2026-12-22 のコミット `cc48589f` で、`tests/e2e/relay/audio-delivery.spec.ts` の `runDeliveryRound` が受信開始を確認した後、約 10 秒間の増加数に次の差が出た。

| GitHub Actions の実行                                                                                        |   送信 |   受信 | 判定 |
| ------------------------------------------------------------------------------------------------------------ | -----: | -----: | ---- |
| [プッシュ時の初回](https://github.com/shiguredo/moqt-js/actions/runs/50974098651/job/157366328906)           | 501 件 | 394 件 | 失敗 |
| 同じジョブの自動再試行                                                                                       | 502 件 | 501 件 | 成功 |
| [プルリクエスト作成時の初回](https://github.com/shiguredo/moqt-js/actions/runs/50974145109/job/157366479972) | 501 件 | 502 件 | 成功 |

`expectDeliveryInvariants` は移動中の音声を 50 件まで許す。初回の差は 107 件で、補間率や捨て率を調べる前に失敗した。失敗ログの `Received: 444` は実際の受信数 394 件に許容分を加えた値である。

`src/createMediaPublisher.ts` は `sendAudioFrameFireAndForget` を呼ぶ前に `framesSent` を増やす。`src/createMediaSubscriber.ts` の LOC 経路は復号器に渡す直前に `framesReceived` を増やす。両者の差だけでは、リレーで 107 件が欠落したとは判断できない。

## 調査方針

- `runDeliveryRound` は観測の前後だけで `readRound` を呼んでいる。観測中も時刻と送受信数を対にして残し、どの時点で差が開いたかを調べる。
- 差が許容分を超えた場合は元の判定を保持し、後続の短い観測で差が縮むかを調べる。送信の滞留と受信側で復号に渡すまでの遅れを切り分ける。後続の観測値で初回の判定を上書きしない。

## 完了条件

GitHub Actions の実リレー試験で、送受信数の差が発生した区間と、その後の進み方を観測値で説明できる。許容件数を広げたり再試行を増やしたりせず、継続する受信不足を検出できることを確認する。
