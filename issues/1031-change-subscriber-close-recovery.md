# 切断理由の通知と、close 後の復帰を扱えるようにする

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/change-subscriber-close-recovery
- Polished: {YYYY-MM-DD}

## 目的

`onClose` は引数を持たず、`onError` も回復可能性を持たない。`closed` は終端であり、ピア起点の close の後は同じインスタンスで `start()` を呼べない。会議アプリでは瞬断で通話が終わり、ページの再読み込みでしか復帰できない。アプリは切断の理由と、復帰してよいかを型で判断できない。

## 現状

- `MediaPublisherCallbacks` / `MediaSubscriberCallbacks` の `onClose` は引数なし、`onError` は `Error` だけを受け取る
- `start()` は `created` と `stopped` からだけ呼べ、`closed` では `cannot start in state` で拒否される
- ピア起点の close は解放のあとに `closed` へ遷移し、`onClose` を 1 回だけ通知する
- 低レベルの `ConnectCallbacks.close` は `WebTransportCloseInfo` を受け取るが、高レベル API はこれを捨てて引数なしで扱う
- そのセッションで観測した `SessionError` の code と、GOAWAY の新しい Session URI は `onError` / `onGoaway` で別々に届き、close の理由としてはまとまらない
- 自動再接続と `reconnect()` はない。GOAWAY のあとは、アプリが新しいインスタンスを作る契約である
- 正常な PUBLISH_DONE の通知は issue 0842 の範囲であり、本 issue では扱わない

## 設計方針

- `MediaCloseInfo` を追加し、`MediaPublisherCallbacks.onClose` / `MediaSubscriberCallbacks.onClose` の引数にする
  - `reason`: `"user"` (`close()` による終端) か `"peer"` (ピア起点の close)
  - WebTransport の close 情報が得られたときの code と reason
  - そのセッションで最後に観測したセッションのエラー (無ければ null)
  - そのセッションで最後に受けた GOAWAY の新しい Session URI (無ければ null)
- `onError` の第 2 引数に `MediaErrorRecovery` (`"continue"` / `"reconnect"` / `"fatal"`) を渡す。`"continue"` は購読や配信が続く失敗、`"reconnect"` は Session を失った失敗で `reconnect()` による復帰が可能、`"fatal"` は同じインスタンスでは復帰できない失敗である
- 既存の `onError` の呼び出しはすべてどれかに分類し、分類の根拠をコメントに残す。第 2 引数を省略する呼び出しは残さない
- `MediaSubscriber.reconnect(url?: string): Promise<void>` と `MediaPublisher.reconnect(stream: MediaStream, url?: string): Promise<void>` を追加する
  - `closed` からのみ呼べる。それ以外は `cannot reconnect in state` で拒否し、`start()` / `stop()` / `close()` を使わせる
  - URL を省略したときは生成時の URL に接続する。GOAWAY の新しい Session URI を渡せる
  - 開始の本体は `start()` と同じ経路を共有し、失敗したときは `closed` に戻して呼び直せるようにする
  - 実行中に `close()` が重なった場合は、既存の解放と終端の優先順位に従う
- `onClose` は 1 回の終端につき 1 回とし、`reconnect()` のたびに新しい終端の機会を持つ。公開ドキュメントの「1 回だけ」の記述をこの意味に直す
- 公開ドキュメントの publisher / subscriber のコールバック、状態、GOAWAY の扱いの節を更新する

## 完了条件

- ピア起点の close で `onClose` が `MediaCloseInfo` を受け取り、利用者起点の close と区別できる
- WebTransport の close 情報、そのセッションで観測した `SessionError` の code、GOAWAY の新しい Session URI が close の理由として読める
- `onError` の第 2 引数から、購読や配信を続けてよいか、`reconnect()` で復帰できるか、復帰できないかを型で判別できる
- ピア起点の close のあとに `reconnect()` を呼ぶと、同じインスタンスで購読または配信が再開する。`reconnect()` は `closed` 以外からは拒否される
- `reconnect()` のあとに旧セッションの close が届いても、新しいセッションは閉じない
- 公開ドキュメントを更新する
- 型検査、lint、テストが通る

## 参照

- draft-ietf-moq-transport-23 §9.2 / §9.9
- issue 0842 (open)
- issue 0891 (closed)

## 解決方法

{未着手}
