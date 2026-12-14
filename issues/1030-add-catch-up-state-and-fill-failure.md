# 購読開始時の cache 追いつきの状態と fill の不足を公開する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-catch-up-state-and-fill-failure
- Polished: {YYYY-MM-DD}

## 目的

映像の `video.initialFill` は opt-in であり、fill が境界まで届かないと次のキーフレームまで映像が出ない。アプリは欠落したフレーム数の増加からキーフレーム待ちを推定している。追いつきの最中かどうか、fill が途中で終わったかも読めないため、画面の接続中表示や再試行の判断を推定に頼っている。追いつきの方式も選べない。

## 現状

- `video.initialFill` は既定 false で、catalog の受信を FETCH へ即座に切り替えたうえで現行 Group を fill fetch で補完し、境界を越えるまで表示しない
- fill が境界まで届かないまま FIN した場合は live へ移り、`fillError` で失敗した場合と 5 秒の打ち切りに達した場合はキーフレーム待ちに倒れる。どちらの経路も `onError` を呼ばない
- `VideoReceiverStats` は受信数と欠落数、再生の累積値を持つが、追いつきの最中か、キーフレーム待ちか、fill が不足したかを読む項目がない
- 音声は `CatchUpGate` で `SUBSCRIBE_OK` の `LARGEST_OBJECT` 以前の Object を復号へ渡さない。捨てた数は `catchUpObjectsSkipped` で読めるが、追いつきの最中かどうかは読めない
- `CatchUpGate` は追いつきを越えたかを内部に持つが、公開されていない
- `requestNewGroup()` は公開されているが、購読が active で、`DYNAMIC_GROUPS` が 1 でなければエラーになる。高レベルの購読が fill の不足のあとに自動で呼ぶ経路はない
- 追いつきの方式 (cache の再生 / fill / `NEW_GROUP_REQUEST`) を選ぶオプションはない

## 設計方針

- `MediaSubscriberCallbacks` に `onCatchUpIncomplete?: (info: CatchUpIncompleteInfo) => void` を追加する。初回の追いつきが境界まで届かなかったことを、購読期間あたり 1 回だけ通知する
- `CatchUpIncompleteInfo` は理由 (`fill-error` / `fill-timeout` / `boundary-not-reached`)、境界の `Location`、復帰の見込み (`live-keyframe` / `new-group-request`) を持つ
- `AudioReceiverStats` と `VideoReceiverStats` に `catchUp` を追加する。累積値ではなく現在値を返すことを明記する
  - 音声: 境界を越えていない間 `inProgress` が true
  - 映像: 境界を越えていない間 `inProgress`、キーフレームを待つ間 `waitingForKeyFrame`、初回の追いつきが不足した購読期間は `initialFillIncomplete` が true
- `VideoSubscribeOptions.catchUp?: "cache" | "fill" | "new-group-request"` を追加する。省略時と `"cache"` は現行どおり `LARGEST_OBJECT` 以前を捨てて live を待つ。`"fill"` は `initialFill: true` と同じである
- `initialFill` は残し、`catchUp: "fill"` の別名として扱う。両方の指定が食い違う場合は生成時に拒否する
- `"new-group-request"` では fill を行わず、映像の SUBSCRIBE に `NEW_GROUP_REQUEST` 0 を載せる (§9.19.19 は `SUBSCRIBE` での指定を MAY とする)。購読確立後に `DYNAMIC_GROUPS` が 1 で、現行 Group の先頭から始まっていない場合は `requestNewGroup()` を 1 回だけ呼ぶ
- `DYNAMIC_GROUPS` が 1 でない Track では `REQUEST_UPDATE` を送らない (MUST NOT)。キーフレーム待ちに倒し、`onCatchUpIncomplete` で通知する
- 既定は cache のままとし、`NEW_GROUP_REQUEST` による復帰は opt-in にする
- 公開ドキュメントの映像のオプション、コールバック、統計の節を更新する

## 完了条件

- 初回の追いつきの不足 (fill の失敗、期限の打ち切り、境界に届かない FIN) が `onCatchUpIncomplete` で型付きで 1 回通知される
- `getStats()` から音声と映像の追いつき中、映像のキーフレーム待ち、初回の追いつきの不足が読める
- `catchUp` で cache / fill / `NEW_GROUP_REQUEST` を選べる。既定は cache であり、`NEW_GROUP_REQUEST` は opt-in である
- `DYNAMIC_GROUPS` が 1 の Track で `NEW_GROUP_REQUEST` を選ぶと、購読確立後に新しい Group の要求が 1 回送られる。1 でない Track では `REQUEST_UPDATE` を送らない
- 追いつきの不足のあとにキーフレーム待ちから復帰する経路のテストがある
- 公開ドキュメントに通知、状態、方式の契約を書く
- 型検査、lint、テストが通る

## 参照

- draft-ietf-moq-transport-23 §3.5 / §3.5.1 / §9.19.5 / §9.19.15 / §9.19.17 / §9.19.19
- issue 0865 (closed)

## 解決方法

{未着手}
