# 購読開始時の cache 追いつきの状態と不足を公開し、方式を選べるようにする

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-catch-up-state-and-fill-failure
- Polished: 2026-12-14

## 目的

映像の `video.initialFill` は opt-in であり、fill が境界まで届かないと次のキーフレームまで映像が出ない。アプリは欠落したフレーム数の増加からキーフレーム待ちを推定している。購読開始時の cache 追いつきの最中かどうか、fill が途中で終わったかも読めないため、画面の接続中表示や再試行の判断を推定に頼っている。追いつきの方式も選べない。

## 現状

- `video.initialFill` は既定 false で、catalog の受信を FETCH へ即座に切り替えたうえで現行 Group を fill fetch で補完し、境界を越えるまで表示しない
- 既定の映像購読 (`initialFill` なし) は Location Filter も境界判定も持たず、relay が返す Object をそのまま受ける。`SUBSCRIBE_OK` の `LARGEST_OBJECT` 以前の Object もキーフレームから復号できるなら表示される
- fill が境界まで届かないまま FIN した場合は live へ移り、`fillError` で失敗した場合と 5 秒の打ち切りに達した場合はキーフレーム待ちに倒れる。保持する Object の件数・バイト数の上限を超えた場合も打ち切り、キーフレーム待ちになる。どの経路も `onError` を呼ばない
- `VideoReceiverStats` は受信数と欠落数、再生の累積値を持つが、購読開始時の cache 追いつきの最中か、キーフレーム待ちか、fill が不足したかを読む項目がない
- 音声は `CatchUpGate` で `SUBSCRIBE_OK` の `LARGEST_OBJECT` 以前の Object を復号へ渡さない。捨てた数は `catchUpObjectsSkipped` で読めるが、追いつきの最中かどうかは読めない
- `CatchUpGate` と `catchUpCompleted` / `CatchUpDecision.boundaryReached` は低レベル API として公開済みである。公開されていないのは、高レベル API の `MediaSubscriber` が持つインスタンスと `getStats()` からの読み取りである
- `AudioReceiverStats.playoutCatchUp.catchingUp` は復号の遅れへの追いつきであり、購読開始時の cache 追いつきとは別概念である。送信側の `AudioStats.catchUp` も別である
- `requestNewGroup()` は公開されているが、購読が `"active"` でないとき (start の確立前を含む) や映像の購読が無いときは何もせず return し、`DYNAMIC_GROUPS` が 1 でない Track では throw する
- 高レベルの購読が fill の不足のあとに `requestNewGroup()` を自動で呼ぶ経路はない
- 追いつきの方式を選ぶオプションはない (`initialFill` の有無だけ)

## 設計方針

### 用語

- 「購読開始時の cache 追いつき」を、`SUBSCRIBE_OK` の `LARGEST_OBJECT` 以前の Object (購読前に relay の cache にあった分) を境界として扱うことと定義する
- 復号の遅れへの追いつき (`playoutCatchUp.catchingUp`) と送信側の `catchUp` とは別物として扱い、新しい公開フィールドは `subscriptionCatchUp` と命名する

### 方式の選択

- `VideoSubscribeOptions.catchUp?: "cache" | "fill" | "new-group-request"` を追加する。既定は `"cache"` とする
  - `"cache"`: 現行の既定と同じ。Location Filter を付けず、`LARGEST_OBJECT` による境界判定も fill もしない。relay が返す Object をそのまま受け、キーフレームから復号できるものは表示する
  - `"fill"`: `initialFill: true` と同じ。fill で現行 Group の先頭まで補完し、境界を越えるまで表示しない
  - `"new-group-request"`: fill を行わない。映像の SUBSCRIBE に Next Group の Location Filter (`filter: { startGroup: 0n }`) と `NEW_GROUP_REQUEST` 0 を載せる (draft-ietf-moq-transport-23 §3.5.1 の 2 つ目のパターン、§9.19.19 は SUBSCRIBE での指定を MAY とする)。確立後に `requestNewGroup()` は呼ばない。`DYNAMIC_GROUPS` が 1 でない Track では publisher がこのパラメータを無視するため、次の自然な Group の先頭を待つ
- `initialFill` は残し、`catchUp: "fill"` の別名として扱う。`catchUp` を省略した場合は `initialFill` に従い、`initialFill: true` を `"fill"`、`initialFill: false` と `initialFill` も `catchUp` も未指定を `"cache"` として扱う。`initialFill` と `catchUp` の両方を明示して食い違う場合だけ `createMediaSubscriber()` で拒否する (`initialFill: true` と `catchUp !== "fill"`、`initialFill: false` と `catchUp === "fill"`)
- 音声の cache 追いつき (`CatchUpGate` による境界以前の破棄) は変えない。`catchUp` は映像の購読だけのオプションとする
- 既定の `"cache"` は現行の挙動を変えない。`"fill"` と `"new-group-request"` は opt-in とする

### 状態と通知

- `MediaSubscriberCallbacks` に `onCatchUpIncomplete?: (info: CatchUpIncompleteInfo) => void` を追加する。映像の購読開始時の cache 追いつきが境界まで届かなかったこと、または選択した方式が publisher で支持されず追いつきを開始できなかったことを、購読期間あたり 1 回だけ通知する。音声の cache 追いつきは対象外とする
- 購読期間は、映像の購読が確立した時点 (`SUBSCRIBE_OK` を受け、fill では `VideoInitialFill.start()` を呼ぶ時) から `stop()` / `close()` / セッション終了 / ピア起点の close までとする。`start()` の完了前に起きた不足もこの購読期間に属し、`start()` が成功した後に通知する。再 `start()` では新しい購読期間になり、通知済みの状態と `waitingForKeyFrame` / `incomplete` をリセットする。`resumeOnRepublish` による再配信の引き継ぎでは購読期間を変えない
- `CatchUpIncompleteInfo` は次の形とする
  - `reason`: `"fill-error"` (fill の失敗)、`"fill-timeout"` (5 秒の打ち切り)、`"boundary-not-reached"` (境界に届かない FIN)、`"buffer-overflow"` (保持上限の超過)、`"new-group-request-unsupported"` (`"new-group-request"` で `DYNAMIC_GROUPS` が 1 でない)。`new-group-request-unsupported` は `SUBSCRIBE_OK` の Track Properties で判定し、`recovery` は `"live-keyframe"`、`boundary` は `SUBSCRIBE_OK` の `LARGEST_OBJECT` (省略時は null) とする
  - `boundary`: `SUBSCRIBE_OK` の `LARGEST_OBJECT`。省略されていた場合は null (このとき fill は不足にならない)
  - `recovery`: 不足のあとライブラリが復帰に使う経路。`"live-keyframe"` (ライブの次のキーフレームを待つ) か `"new-group-request"` (下の自動要求で新しい Group の先頭を待つ)
- `"fill"` で不足した場合、`DYNAMIC_GROUPS` が 1 の Track では `recovery` を `"new-group-request"` とし、`start()` が完了して `"active"` になった時点で `requestNewGroup()` を 1 回だけ送る (不足が `start()` の完了前に起きた場合も、完了後に送る)。`DYNAMIC_GROUPS` が 1 でない Track では `recovery` を `"live-keyframe"` とし、`REQUEST_UPDATE` を送らない
- `requestNewGroup()` の自動送信が失敗した場合は `onError` に通知し、`waitingForKeyFrame` は true のままにする (ライブのキーフレームを待つ)
- `reason` の優先順位は最初の契機を採る。5 秒の打ち切りと `fillEnd` が同時に起きた場合も、先に記録した理由だけを通知する
- `AudioReceiverStats.subscriptionCatchUp` を追加する。型は `{ inProgress: boolean }` とし、購読確立後、`LARGEST_OBJECT` の境界を越えるまで `inProgress` が true になる。境界が無い (省略された) 場合は false、停止・終了後も false とする
- `VideoReceiverStats.subscriptionCatchUp` を追加する。型は `{ mode: "cache" | "fill" | "new-group-request"; inProgress: boolean; waitingForKeyFrame: boolean; incomplete: boolean }` とする
  - `mode` は `initialFill` と `catchUp` を解決した結果の方式 (`initialFill: true` だけなら `"fill"`)
  - `inProgress` は `"cache"` では常に false、`"fill"` では fill の境界を越えるまで true、`"new-group-request"` では新しい Group の最初の Object を受け取るまで true
  - `waitingForKeyFrame` は、追いつきの不足のあと次のキーフレームを受け取るまで true。キーフレームの受信、停止、終了で false に戻す
  - `incomplete` は、その購読期間で追いつきの不足を通知したら true。停止、終了、再 `start()` で false に戻す
  - 累積値ではなく現在値を返す。停止・`PUBLISH_DONE` による終了の後は `inProgress` と `waitingForKeyFrame` を false にする
- `getStats()` は既存の再生統計の追加 (issue 1026) と同じく、`MediaPlayout` やゲートの値を 1 か所で読んで写す。購読側で状態を計算し直さない

### ドキュメント

- 公開ドキュメントの映像のオプション (`VideoSubscribeOptions`) に `catchUp` と `initialFill` の関係を書き、`"cache"` / `"fill"` / `"new-group-request"` の挙動と既定を書く
- コールバックの節に `onCatchUpIncomplete` の契機、購読期間あたり 1 回、`reason` / `boundary` / `recovery` の意味、自動の `requestNewGroup()` の条件を書く
- 音声と映像の統計の節に `subscriptionCatchUp` を追加し、`playoutCatchUp` との違い、終了・停止後の値、累積値ではないことを書く
- 変更履歴は MOQT のドラフト期間中の扱いに従い更新しない

## 完了条件

- 映像の購読で fill の失敗、5 秒の打ち切り、境界に届かない FIN、保持上限の超過が起きたとき、`onCatchUpIncomplete` が `reason` / `boundary` / `recovery` を持つ `CatchUpIncompleteInfo` で購読期間あたり 1 回通知される
- `"cache"` / `"fill"` / `"new-group-request"` を指定でき、既定は `"cache"` で現行の挙動が変わらない。`catchUp` を省略した `initialFill: true` は `"fill"` として扱われ、`mode` も `"fill"` になる。`initialFill` と `catchUp` の両方を明示して食い違う指定は `createMediaSubscriber()` で拒否される
- `"fill"` で不足し `DYNAMIC_GROUPS` が 1 の Track では、`recovery` が `"new-group-request"` になり、`"active"` になった後に `requestNewGroup()` が 1 回だけ送られる。1 でない Track では `REQUEST_UPDATE` が送られず `recovery` が `"live-keyframe"` になる
- `"new-group-request"` を選ぶと、映像の SUBSCRIBE に `filter: { startGroup: 0n }` と `newGroupRequest: 0n` が載り、確立後に `REQUEST_UPDATE` を送らない。`DYNAMIC_GROUPS` が 1 でない Track では `onCatchUpIncomplete` に `reason: "new-group-request-unsupported"`、`recovery: "live-keyframe"` が 1 回通知される
- `getStats().audio.subscriptionCatchUp.inProgress` と `getStats().video.subscriptionCatchUp` の `mode` / `inProgress` / `waitingForKeyFrame` / `incomplete` が、境界未達・追いつき中・不足後・キーフレーム受信後・停止後・終了後・再 `start()` 後で期待どおりの値になる
- 追いつきの不足のあとにキーフレーム待ちから復帰する経路のテストがある
- 公開ドキュメントに方式、通知、状態の契約を書く
- 型検査、lint、テストが通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- draft-ietf-moq-transport-23 §3.5 / §3.5.1 / §9.19.5 / §9.19.15 / §9.19.17 / §9.19.19
- issue 0865 (closed)

## 解決方法

{未着手}
