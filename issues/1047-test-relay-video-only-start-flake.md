# 実リレーの映像のみの E2E で初期描画の待機がタイムアウトする原因を調べる

- Created: 2026-12-22
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-relay-video-only-start-flake
- Polished: {YYYY-MM-DD}

## 目的

音声トラックなしの映像を購読したとき、最初の 31 枚を表示するまでにどの処理で待たされたかを特定する。音声再生の切り替え後に映像が止まる場合と、切り替えの検査に入れない場合を区別する。

## 現状

2026-12-22 のコミット `cc48589f` の [プッシュ時の実リレー試験](https://github.com/shiguredo/moqt-js/actions/runs/50974098651/job/157366329414) で「音声トラックなしでも音声再生の ON / OFF に依存せず映像を表示する」が初回に失敗した。同じジョブの自動再試行と [プルリクエスト作成時の初回](https://github.com/shiguredo/moqt-js/actions/runs/50974145109/job/157366480486) は、どちらも試験全体が 16.8 秒で成功した。

`tests/e2e/relay/devtools-video-without-audio.spec.ts` の `startBoth(page, "none")` は、配信側の `objectsSent > 0` を確認して購読ボタンを押した後、`(api.getSubscribers()[0]?.framesDecoded ?? 0) > 30` を 30 秒以内に確認できなかった。

`devtools/src/hooks/useSubscriber.ts` の `drawFrame` は、映像をキャンバスに描いた後に `framesDecoded` を増やす。購読側の情報がまだない場合も待機条件は成立しない。今回の失敗は `readProgress` の初回呼び出しより前で、`saveProgress` による時系列の保存対象にも入らない。復号で止まったとは断定できない。

## 調査方針

- 購読の開始要求から、購読側の情報が得られた時刻と、受信数、復号の呼び出し数、描画数、復号エラー数の推移を記録する。購読側の情報がない状態と、各値が 0 の状態を分ける。
- `startBoth` の待機中に失敗しても、最後に進んだ段階と時刻を GitHub Actions の試験結果に残す。音声再生の切り替え前後の連続性は、引き続き `checkProgress` で判定する。

## 完了条件

GitHub Actions の実リレー試験で、初期描画が進まないときに購読の成立、受信、復号への投入、描画のどこまで進んだかを判別できる。待ち時間の延長や再試行の追加に頼らず、成功時は音声再生の切り替え前後の検査まで通ることを確認する。
