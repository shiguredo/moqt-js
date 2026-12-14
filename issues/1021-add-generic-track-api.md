# 高レベル API で任意の Track を publish / subscribe できるようにする

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-generic-track-api
- Polished: {YYYY-MM-DD}

## 目的

会議アプリは表示名、ミュート、チャットなどの制御情報を control という普通の Track に載せている。この Track の Group と Object の採番、後着者への状態の再送、終端の送出をアプリが持ち、低レベル API を直接扱っている。高レベル API で任意の Track を扱えるようにし、採番と終端をライブラリへ寄せる。

## 現状

- `MediaPublisherOptions` は `audio` / `video` だけを持ち、任意の Track を宣言する入口はない。`MediaPublisher` に任意の Track を追加する API はない
- `MediaPublisher` が内部で作る Publisher は catalog、音声、映像の 3 つに固定され、`stop()` / `close()` はこの 3 つを解放する
- `MediaSubscriber` は catalog を購読して音声と映像を解決するだけで、任意の Track を購読する API はない。`createMediaSubscriber` は audio と video のどちらも指定しない場合に生成を拒否し、`start()` は必ず catalog を購読する
- 任意の Track を扱うには低レベル `Session.publish` / `Session.subscribe` を使う。`Publisher.sendObject` は Group ID と Object ID を毎回要求し、`done()` を呼ばないと購読が終端にならない
- 終端は `Publisher.done()` の PUBLISH_DONE と、`sendObject` の `END_OF_GROUP` / `END_OF_TRACK` の Object の 2 通りがあり、どちらをどの順で送るかをアプリが決めている
- 低レベル Publisher には新しい購読者の通知がない。後着者への再送は、アプリが同じ payload を新しい Group として定期的に送るか、状態が変わるたびに送ることで実現している
- 高レベル publisher の catalog は音声と映像から組み立てるため、任意の Track は catalog に載らない

## 設計方針

- `MediaPublisher.publishTrack(options)` で任意の Track の公開を始め、`GenericTrackPublisher` を返す。`MediaPublisher.unpublishTrack(name)` で公開をやめる
- `GenericTrackPublishOptions` は `name`、`initialGroupId`、Publisher Priority を持つ。呼べるのは `start()` の後 ("publishing" / "paused") だけとし、それ以外の state では拒否する。`stop()` / `close()` とピア起点の close では、開いている任意の Track の Publisher を `done()` してから既存の解放を進める
- `GenericTrackPublisher` は `send(payload)` / `startNewGroup()` / `end()` / `state` を持つ。`send()` は現在の Group の次の Object ID を自動で採番し、Group が無ければ開始する。Group ID は 1 つ目を `initialGroupId` (省略時は壁時計由来 + 単調ガード) とし、以降 1 ずつ増やす
- `end()` は現在の Group を閉じてから `done()` を呼び、PUBLISH_DONE を送る。Object 単位の `END_OF_TRACK` は送らない (PUBLISH_DONE だけで購読を終える)。`end()` のあとの `send()` は拒否する。`unpublishTrack()` は `end()` と同じ解放を行う
- 後着者への再送は、最後に送った payload を保持し、`republishIntervalMs` を指定したときだけ同じ payload を新しい Group として送り直す。既定は無効とし、間隔に上限を設ける (catalog の送り直しと同じ考え方)
- `pause()` / `resume()` は音声と映像の符号化を止める操作であり、任意の Track の送信には影響しない。この契約を公開ドキュメントに書く
- 購読側は `MediaSubscriber.subscribeTrack(options)` で任意の Track を購読し、`GenericTrackSubscription` を返す。`onObject(payload, location)` / `onEnd` / `onError` と `close()` を持つ。payload と location はそのまま渡し、内容の解釈はアプリに任せる
- 任意 Track の購読オプションは低レベルの `SubscribeOptions` を透過し、最新 Object の取得 (issue 1037) などの追加オプションをそのまま指定できるようにする
- 任意の Track の購読に catalog は要らない。`createMediaSubscriber` の入口検証を「audio / video / 任意の Track のいずれか 1 つ以上」に広げ、audio も video も指定せず任意の Track だけを購読するときは catalog を購読しない (`catalog` は null のまま)
- 任意の Track を catalog に載せるかは本 issue の対象外とする (issue 1022)

## 完了条件

- 任意の Track を高レベル API で publish でき、購読側が payload と location を受け取れる
- Object ID の自動採番と、`startNewGroup()` による Group の切り替えがテストで固定されている
- `end()` で PUBLISH_DONE が送られ、購読側の `onEnd` が呼ばれる。`end()` のあとの `send()` が拒否される
- `republishIntervalMs` を指定したときだけ、最後の payload が新しい Group として送り直される
- 任意の Track だけを購読する `MediaSubscriber` が catalog を購読せずに動作する
- `stop()` / `close()` で任意の Track の Publisher が `done()` され、購読も閉じる
- 公開ドキュメントに型、採番、終端、再送の間隔、`pause()` / `resume()` との関係、catalog との関係を書く
- 型検査、lint、単体テストが通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- 公開型 `MediaPublisherOptions` / `MediaPublisher` / `MediaSubscriber` / `MediaSubscriberOptions`
- 低レベル `Session.publish` / `Session.subscribe` / `Publisher` / `Subscriber` / `PublishCallbacks` / `SubscribeCallbacks`
- draft-ietf-moq-transport-23 §9.6 / §9.8 / §9.9 / §11.3
- issue 1022 (catalog への任意の Track の掲載)

## 解決方法

{未着手}
