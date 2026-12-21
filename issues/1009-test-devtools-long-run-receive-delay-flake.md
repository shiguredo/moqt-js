# 長時間配信の受信遅延テストの間欠的な失敗を解消する

- Created: 2026-11-17
- Completed: 2026-12-21
- Branch: feature/fix-devtools-long-run-receive-delay-flake
- Polished: 2026-11-17

## 目的

実リレーを使う長時間配信テストの間欠的な失敗を調査し、受信遅延の退行を検出する目的を保ちながら、CI の判定を安定させる。実装の退行と実行環境の乱れを区別できていない状態で、上限値の緩和や再実行だけによって失敗を隠さない。

## 現状

- `devtools-both-audio` の「長時間の配信で、送信の遅れと受信の遅れが悪化しない」は、配信と購読を継続し、`worstReceiveDelayMs` が 1,000 ms 未満であることを確認する。
- 2026-11-17 の [e2e-test run 43977216169](https://github.com/shiguredo/moqt-js/actions/runs/43977216169) の shard 2 の初回試行で、`worstReceiveDelayMs` が 1226.39990234375 ms となり失敗した。診断 artifact は `e2e-relay-test-results-shard2-attempt1` に保存されている。
- 同じコミット `3fa772dadc2a4e5b1eb37ecd136ea7ec57502961` に対する [e2e-test run 43976854292](https://github.com/shiguredo/moqt-js/actions/runs/43976854292) の shard 2 は、初回試行で成功している。今回の操作変更との因果関係は未確認であり、原因を実行環境と断定しない。
- テストはメインスレッドの停止、送受信の遅れ、音声と映像の `DelayStallSample` を採り、`disturbed` を使って一部の判定を分けている。ただし、`worstReceiveDelayMs` の上限は `disturbed` にかかわらず判定する。
- `testInfo.attach` へ本体として渡す時系列データは、relay project の trace を無効にした現在の artifact 保存方法では残らない。原因の調査では、CI ログと失敗時の時系列を合わせて確認できるようにする必要がある。

## 設計方針

- GitHub Actions で対象テストを繰り返し、正常時と失敗時の `worstReceiveDelayMs`、送信の遅れ、メインスレッド停止、音声時計と再生の状態を比較する。必要な接続設定は既存の `TEST_MOQT_URI` を使い、接続情報の実値は記録しない。
- 失敗した試行の時系列を artifact に残し、送信、配送、復号、再生待ちのどこで遅れが生じたかを特定する。観測が足りない箇所だけを補う。
- 実装が原因ならその経路を修正し、実行環境が原因なら独立した観測で示す。固定 sleep の追加、上限値の緩和、根拠のない失敗の無視は行わない。
- open 0949 の音声時計の停止検出との関連は調査で確認する。open 0959 は WebKit の実時間テストを対象としており、本件の実リレーを使う Chromium の試験とは区別する。

## 完了条件

- 受信遅延の上限を超えた原因を、失敗時の時系列とコードの経路に基づいて説明できる。
- 原因に対応した修正と検証があり、実装の退行を検出する判定を維持している。
- 修正後の対象テストを GitHub Actions で複数回実行し、すべての試行結果と実行環境の観測を残している。

## 解決方法

長時間の配信テストの失敗は、経路と relay の乱れが原因だった。2026-12-21 の失敗 ([e2e-test run 50707124542](https://github.com/shiguredo/moqt-js/actions/runs/50707124542) の attempt 2) では、音声の受信の遅れの最大が 1271 ms のとき、映像の到着の遅れの p95 も 447 ms に跳ね、配信側の送信の遅れの最大は 72 ms、メインスレッドの停止は 21 ms だった。2026-12-19 の失敗 ([e2e-test run 50470361948](https://github.com/shiguredo/moqt-js/actions/runs/50470361948)) も、音声の受信の遅れ 1514 ms に対して映像の到着の遅れ 1485 ms、送信の遅れ 41 ms、メインスレッドの停止 24 ms だった。音声と映像の両方の到着が跳ね、送信側とメインスレッドが静かなことから、受信側の実装の退行ではなく経路と relay の乱れと判断できる。音声の受信の遅れは到着時点で測る値であり、`AudioContext` の時計の停止 (open 0949) とは独立である。映像の到着も同時に跳ねているため、0949 の影響ではない。

判定は、受信の遅れとは独立した観測から環境の乱れを判定する純関数 (`devtools/src/utils/soakDisturbance.ts` の `classifySoakDisturbance`) に切り出した。メインスレッドの停止 (100 ms 以上)、配信側の送信の遅れ (200 ms 以上)、映像の到着の遅れの p95 (300 ms 以上) から、ホスト・送信側・経路の乱れを判定する。音声の受信の遅れそのものは判定に使わない。判定の単体テストを `devtools/src/utils/soakDisturbance.test.ts` に追加した。

`tests/e2e/relay/devtools-both-audio.spec.ts` の長時間テストは、環境の乱れがある回は絶対値の上限を判定せず、乱れた後に live へ戻ったこと (最後の受信の遅れが 200 ms 未満、追いつきが終わっていること) だけを判定するようにした。静かな回は従来どおりの絶対値の上限で判定する。実装の退行は静かな回の判定で検出する。送信の遅れの上限 (1000 ms)、警告が無いこと、配信側の棄却、鳴り続けていることは、乱れた回でも判定する。

1 秒ごとの時系列と delay-stall サンプルを `testInfo.outputDir` に書き出し、relay project の失敗時の artifact から読めるようにした。`testInfo.attach` の本文は trace を無効にしている relay project では artifact に残らないためである。失敗メッセージには、送信の遅れ、メインスレッドの停止、映像の到着の遅れ、時系列のパスを残す。

検証:

- `vp check`、`tsc --noEmit`、devtools の型チェック、`vp test run` (6,346 件) が成功
- 修正後のコミット `aea18b95` で、GitHub Actions の `e2e-test` を 3 回実行した。対象の長時間テストは 5 回の試行ですべて成功し、すべて「環境の乱れ: なし」だった
  - [e2e-test run 50725346911](https://github.com/shiguredo/moqt-js/actions/runs/50725346911): 初回と再実行の 2 回とも成功 (run 全体は他の不安定テストで失敗)
  - [e2e-test run 50727485830](https://github.com/shiguredo/moqt-js/actions/runs/50727485830): success
  - [e2e-test run 50727482643](https://github.com/shiguredo/moqt-js/actions/runs/50727482643): 初回と再実行の 2 回とも成功 (run 全体は他の不安定テストで失敗)
- 長時間テストの受信の遅れの最大は 146〜212 ms、映像の到着の遅れの p95 の最大は 149〜217 ms、送信の遅れの最大は 40〜52 ms、メインスレッドの停止は 23〜30 ms だった
- 単体テストで、2026-12-21 の失敗の値 (映像の到着 447 ms、送信の遅れ 72 ms、メインスレッド 21 ms) を経路の乱れと判定することを確認した
