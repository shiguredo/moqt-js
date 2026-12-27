# 実リレーの Ake セッション削除 E2E が記録中のページを残したまま削除して間欠的に失敗するのを解消する

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-devtools-ake-session-delete-flake
- Polished: {YYYY-MM-DD}

## 目的

CI の実リレー E2E で、DevTools の Ake セッション削除テストが実行順やタイミングによって間欠的に失敗し、PR の CI を不安定にするのをなくす。2026-12-27 の PR #615 では、同じコミットでも push の実行では初回と自動再試行の 2 回とも失敗し、手動再実行では成功した。

## 現状

- `tests/e2e/relay/devtools-ake-data.spec.ts` の「保存したセッションと全データを削除できる」が、[push の e2e-test 実行](https://github.com/shiguredo/moqt-js/actions/runs/51989557835) の `relay shard 1/2` で失敗した。同じジョブの自動再試行でも同じ箇所で失敗し、手動再実行と [pull_request の実行](https://github.com/shiguredo/moqt-js/actions/runs/51989573145) では成功した。
- エラーは、`dataPage.getByTestId("session-item")` が 0 件になることを期待したが、10 秒待っても 1 件のままというもの。`delete-session` を押し、`confirm-delete` を押した後に起きる。
- テストは `openPublisherDevtools` で Publisher 用の DevTools ページを開き、`waitForPublisherSending` で配信開始を待ってから、`openDataPageWithSession` で Session History ページを開く。Publisher のページ (`page`) を開いたまま `delete-session` を実行している。同じテストの後半にある全データ削除では、記録側のタブがストアを開いたままだと全削除できないため `page.close()` と 500 ms の待機をしてから `delete-all-data` を押す、とコメントに書かれている。
- Session History 側は `devtools/src/session-history/App.tsx` の `confirmDelete` が `deleteSession(selectedSessionId)` を呼び、その後 `refresh()` で一覧を更新する。`devtools/src/ake/reader.ts` の `deleteSession` は `withStore` でストアを開き、統計・デバッグログ・セッションの各テーブルから対象の `session_id` の行を `deleteWhere` で削除し、削除があれば `store.commit()` する。
- 記録側は `devtools/src/ake/recorder.ts` の `activateAkeRecorder` がストアを開き、`holdSessionLock(sessionId)` を保持したまま、`recordStats` を 1 秒ごと、`appendSessionRow("heartbeat")` を 5 秒ごとに実行する。セッションは接続が無い状態が `SESSION_IDLE_CLOSE_MS` (30 秒) 続くまで閉じない。
- 原因は未確定。記録中の Publisher ページを残して削除しているため、削除後に同じ `session_id` の heartbeat や統計行が再び書かれてセッションが一覧に現れる、または 2 つのページのストア操作が競合している可能性がある。失敗した artifact の `error-context.md` には `session-item` が 1 件残ったことだけが記録されており、残った行が同じ `session_id` かは確認できていない。

## 設計方針

- タイムアウトを延ばす、待ちを増やす、Playwright の retries を追加するといった対処で失敗を隠さない。
- 原因を「記録側が削除後に同じセッションを再作成している」のか「ストア操作の競合」なのか「一覧の更新漏れ」なのかに切り分ける。残った行の `session_id` と、削除前後の記録側の書き込みを観測して判断する。
- 記録中のページを残したまま削除できるべきか、削除の前に記録側を閉じるべきかを、既存の UI とテストの契約から決める。テストのためだけに製品コードを変更する場合は、`shiguredo-test` に従いユーザーに確認を取る。
- テスト側の問題なら、同じテストの全データ削除と同じく記録側の書き込みを止めてから削除する手順に揃える。製品側の問題なら、削除後に記録が再開しないようにする修正と単体テストを追加する。

## 完了条件

- 「保存したセッションと全データを削除できる」が実リレーの E2E で複数回安定して成功する。
- 原因を説明でき、再発を防ぐテストまたは修正が入っている。タイムアウト延長や再試行の追加だけで通る状態にしない。
- `vp check`、`tsc --noEmit`、`vp test run` が通る。

## 参照

- `tests/e2e/relay/devtools-ake-data.spec.ts` の「保存したセッションと全データを削除できる」/ `openPublisherDevtools` / `openDataPageWithSession` / `waitForPublisherSending`
- `devtools/src/session-history/App.tsx` の `confirmDelete` / `refresh`
- `devtools/src/ake/reader.ts` の `deleteSession` / `deleteAllAkeData`
- `devtools/src/ake/recorder.ts` の `activateAkeRecorder` / `recordStats` / `appendSessionRow` / `SESSION_IDLE_CLOSE_MS`
- `devtools/src/ake/sessionLiveness.ts` の `holdSessionLock`
- `.github/workflows/e2e-test.yml` の relay ジョブと自動再実行
- 失敗した run: https://github.com/shiguredo/moqt-js/actions/runs/51989557835 (最初の失敗と自動再試行) / 成功した pull_request run: https://github.com/shiguredo/moqt-js/actions/runs/51989573145
- open `1046-test-relay-subgroup-receive-flake.md` / open `0959-test-webkit-playout-residual-flake.md`
