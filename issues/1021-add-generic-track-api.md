# 高レベル API で任意の Track を publish / subscribe できるようにする

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-generic-track-api
- Polished: 2026-12-14
- Deps-Open: 1037

## 目的

会議アプリは表示名、ミュート、チャットなどの制御情報を control という普通の Track に載せている。この Track の Group と Object の採番、後着者への状態の再送、終端の送出をアプリが持ち、低レベル API を直接扱っている。高レベル API で任意の Track を扱えるようにし、採番と終端をライブラリへ寄せる。あわせて、音声と映像を持たず任意の Track だけを扱う publisher と subscriber を作れるようにする。

## 現状

- `MediaPublisherOptions` は音声と映像の Track を宣言するフィールド (`audio` / `video`) だけを持ち (接続や catalog のオプションは別にある)、任意の Track を宣言する入口はない。`MediaPublisher` に任意の Track を追加する API はない
- `createMediaPublisher` は `audio` と `video` のどちらも指定しない場合に生成を拒否する。`MediaPublisher.start(stream: MediaStream)` は MediaStream を必須とし、catalog を必ず publish する。内部で作る Publisher は catalog、音声、映像の 3 つに固定され、`stop()` / `close()` はこの 3 つを解放する
- `MediaSubscriber` は catalog を購読して音声と映像を解決するだけで、任意の Track を購読する API はない。`createMediaSubscriber` は `audio` と `video` のどちらも指定しない場合に生成を拒否し、`start()` は必ず catalog を購読する
- 任意の Track を扱うには低レベル `Session.publish` / `Session.subscribe` を使う。`Publisher.sendObject` は Group ID と Object ID を毎回要求する。`Publisher.done()` を呼ばないと購読は終端にならない
- 購読の終端は `Publisher.done()` が送る PUBLISH_DONE である (draft-ietf-moq-transport-23 §3.1 / §9.9)。`END_OF_GROUP` は同じ Group の終端、`END_OF_TRACK` は指定 Location 以降に Object が無いことを示す Object Status (§11.1.1) であり、購読の終端ではない。Subgroup ストリームは、全 Object を配送し切った場合は FIN、未送信の Object がある場合は RESET で閉じる (§11.3.2)
- 低レベル Publisher には新しい購読者の通知がない。後着者への再送は、アプリが同じ payload を新しい Group として定期的に送るか、状態が変わるたびに送ることで実現している
- 高レベル publisher の catalog は音声と映像から組み立てるため、任意の Track は catalog に載らない

## 設計方針

### 共通

- 任意の Track は、音声と映像の有無にかかわらず扱えるようにする。`createMediaPublisher` / `createMediaSubscriber` の audio / video 必須の検証を外し、どちらも未指定でも生成できるようにする
- 任意の Track は publisher / subscriber の Track Namespace に属するものとする。別の namespace の Track を扱う場合は、その namespace の publisher / subscriber を作るか低レベル API を使う
- `publishTrack` は任意の Track を catalog に自動で追加しない。catalog に宣言する場合は issue 1022 の `catalogTracks` で別に行う

### 公開側

- `MediaPublisher.publishTrack(options)` を追加し、任意の Track の PUBLISH を始めて `GenericTrackPublisher` を返す。`publishTrack` は `MediaPublisher` が `"publishing"` か `"paused"` の間に呼べ、PUBLISH_OK で解決する `Promise<GenericTrackPublisher>` を返す。それ以外の state と、`stop()` / `close()` / ピア起点の close による解放が進行している間は入口で reject し、入口の拒否では `onError` を通知しない
- `GenericTrackPublishOptions` は次のフィールドを持つ
  - `name: string`。音声、映像、catalog の Track Name と、公開済みの任意 Track の名前とは重複できない。重複は `publishTrack` の入口で拒否する。`catalogTracks` で宣言された Track の名前は拒否しない (issue 1022 の宣言と同じ Track を指す)
  - `initialGroupId?: bigint`。既存の `MediaPublisherOptions.initialGroupId` と同じ型とし、0 以上 `Number.MAX_SAFE_INTEGER` 以下の整数だけを受け付ける。省略時は壁時計由来の値に単調ガードを掛ける (既存の `allocateInitialGroupId` と同じ規則)
  - `publisherPriority?: number`。0〜255 の整数、既定 128。PUBLISH の Publisher Priority と各 Object の Priority の両方に使う
  - `republishIntervalMs?: number`。省略時は再送しない。指定時は 1,000〜30,000 ms の整数とし、範囲外は `publishTrack` の入口で拒否する (既存の catalog の送り直しの下限と上限に合わせる)
- `GenericTrackPublisher` は `state` (`"active"` / `"closed"`)、`send(payload: Uint8Array): Promise<void>`、`startNewGroup(): void`、`end(): Promise<void>` を持つ
  - `send()` は現在の Group の次の Object ID (先頭は 0) を自動で採番し、Group が無ければ `initialGroupId` または直前の Group ID + 1 で開始する。`sendObject` に payload、採番した Group ID と Object ID、Priority を渡し、その Promise を返す
  - `startNewGroup()` は次の `send()` が新しい Group (Object ID 0) を開始するようにする。前の Subgroup は、新しい Group の最初の Object を `send()` した時点で低レベルの `sendObject` が閉じる。`pause()` / `resume()` は呼ばない
  - `end()` は `Publisher.done()` を呼ぶ。`done()` が開いている Subgroup ストリームを閉じてから PUBLISH_DONE を送る既存の挙動に任せ、`END_OF_GROUP` / `END_OF_TRACK` Status の Object は送らない。`end()` は冪等とし、`end()` のあとの `send()` は rejected Promise を返し、`startNewGroup()` は throw する
  - 低レベル `Publisher` の `error` は高レベルの `onError` に転送する。`send()` の失敗は `sendObject` と同じ契約 (fail-fast は reject、送信失敗は通知のみ) に従うが、終了処理中・closed の `sendObject` が同期 throw する経路は `send()` が rejected Promise に変換し、`onError` は通知しない
- 後着者への再送は `republishIntervalMs` を指定したときだけ行う。最初の `send()` の後にタイマーを始め、間隔ごとに最後に送った payload を新しい Group (Object ID 0) として送る。`send()` で最後の payload が変わるたびにタイマーを張り直す。`end()`、`unpublishTrack()`、`stop()`、`close()`、ピア起点の close でタイマーを止める。`pause()` / `resume()` と PAUSED の変化は再送の契機にしない
- `MediaPublisher.unpublishTrack(name)` は公開中の任意 Track を `end()` してから一覧から外す `Promise<void>` とする。存在しない名前と、音声 / 映像 / catalog の名前は reject する
- `MediaPublisher.start(stream?: MediaStream)` は、`audio` または `video` を指定したときは対応するトラックを含む MediaStream を必須とし、どちらも指定していないときは省略できるようにする。catalog は従来どおり publish し、音声と映像が無い場合は `tracks` が空の catalog を送る (draft-ietf-moq-msf-02 §11.3 が catalog を media より前に publish する MUST を定めるため)
- `pause()` / `resume()` は音声と映像の符号化と、catalog / 音声 / 映像の Subgroup だけを止める。任意の Track の `send()` と Subgroup には影響せず、`pause()` は任意の Track の Subgroup を閉じない。この契約を公開ドキュメントに書く。任意の Track の Subgroup を開いたまま長く送らないと購読側の `DATA_STREAM_TIMEOUT` の対象になるため、アプリが定期的に送るか、`startNewGroup()` のあとに `send()` するか、`end()` で閉じる必要があることも書く
- `stop()` / `close()` とピア起点の close では、開いている任意の Track の Publisher を `end()` してから既存の解放を進める

### 購読側

- `MediaSubscriber.subscribeTrack(options)` を追加し、任意の Track の SUBSCRIBE を確立して `Promise<GenericTrackSubscription>` を返す。呼べるのは `"active"` の間だけとし、それ以外の state と、`stop()` / `close()` / ピア起点の close による解放が進行している間は reject する。入口の拒否では `onError` を通知しない。SUBSCRIBE の Track Namespace は購読の `namespace` を使う
- `GenericTrackSubscribeOptions` は低レベルの `SubscribeOptions` の全フィールドを透過し、`name: string` と `onObject` / `onDatagram` / `onEnd` / `onError` のコールバックを追加した型とする。`latestObject` (issue 1037) などの追加オプションも自動で指定できる。Track Name は `name`、Track Namespace は購読の `namespace` を使う
  - `onObject?: (object: MoqtObject) => void`。Subgroup で届いた Object を、payload、Group ID / Object ID、status、properties をそのまま渡す
  - `onDatagram?: (object: MoqtObject) => void`。Datagram で届いた Object を同じ形で渡す
  - `onEnd?: (done: PublishDoneInfo) => void`。PUBLISH_DONE で購読が終わったときに呼ぶ
  - `onError?: (error: Error) => void`。購読の失敗で呼ぶ
  - `onLatestObjectEnd?: (location: Location | null) => void` と `onLatestObjectError?: (error: Error) => void`。`latestObject` (issue 1037) の取得の正常終了と失敗・タイムアウトを、低レベルの `SubscribeCallbacks.latestObjectEnd` / `latestObjectError` から転送する
- `GenericTrackSubscription` は `state` (`"active"` / `"closed"`) と `close(): Promise<void>` を持つ。`close()` は SUBSCRIBE を解除して後始末をする。`close()` は冪等で、`close()` のあとはコールバックを呼ばない
- `subscribeTrack()` の SUBSCRIBE の失敗は Promise の reject で返し、`MediaSubscriberCallbacks.onError` にも同じ値を 1 回通知する (start() の失敗と同じ扱い)
- `latestObject` の取得の失敗とタイムアウトは購読の失敗にしない (issue 1037)。`onError` は呼ばず、`onLatestObjectError` を 1 回呼ぶ。`onLatestObjectEnd` は取得が正常に終わったときと `LARGEST_OBJECT` が無いときに 1 回呼ぶ
- 任意 Track の SUBSCRIBE には、`GenericTrackSubscribeOptions.authorizationToken` があればそれを使い、無ければ `Session.setupAuthorizationToken` を使う。`getAuthorizationToken` は catalog の `authInfo` 用なので使わない
- `MediaSubscriber.start()` は、`audio` か `video` のどちらかが指定されているときだけ catalog を購読する。どちらも指定されていない場合は catalog を購読せず、接続だけを行う。この場合 `catalog` は null、`mediaStream` はトラック 0 本の `MediaStream`、`getStats()` の `audio` / `video` / `avSync` は null になる
- `MediaSubscriber.stop()` / `close()` は、開いている任意の Track の購読も閉じる。`stop()` からの再 `start()` では任意の Track の購読を自動で再開しない (アプリが再び `subscribeTrack()` を呼ぶ)

## 完了条件

- 音声と映像を指定せずに `createMediaPublisher` と `createMediaSubscriber` を作れる。`MediaPublisher.start()` は MediaStream を省略して呼べる
- 任意の Track を `publishTrack()` で公開し、`GenericTrackPublisher.send()` が自動採番で送り、購読側の `onObject` が Subgroup の `MoqtObject`、`onDatagram` が Datagram の `MoqtObject` を受け取る
- `startNewGroup()` の後の `send()` が新しい Group の Object ID 0 で送られ、そのとき前の Subgroup が閉じる
- `end()` で PUBLISH_DONE が送られ、購読側の `onEnd` が呼ばれる。`end()` のあとの `send()` は rejected Promise を返し、`startNewGroup()` は throw する。`END_OF_GROUP` / `END_OF_TRACK` Status の Object は送られず、開いていた Subgroup は `done()` が閉じる (全 Object を配送し切った場合は FIN、未送信の Object がある場合は RESET)
- `republishIntervalMs` を指定したときだけ、最後の payload が新しい Group として送り直される。指定しないときは送り直されない
- `publishTrack` の名前が音声、映像、catalog、公開済みの任意 Track と重複する場合、`publisherPriority` の範囲外、`republishIntervalMs` の範囲外、`"publishing"` / `"paused"` 以外の state での呼び出しが入口で拒否される。`catalogTracks` で宣言された名前は拒否しない
- 任意の Track だけを購読する `MediaSubscriber` が catalog を購読せず (`catalog` が null、`mediaStream` はトラック 0 本)、`start()` が通り、`subscribeTrack()` が動く
- `MediaSubscriber` の `stop()` / `close()` で任意の Track の購読が閉じ、再 `start()` では自動で再開しない
- 任意 Track の PUBLISH に `Session.setupAuthorizationToken` が付き、SUBSCRIBE には `authorizationToken` があればそれ、無ければ `Session.setupAuthorizationToken` が付く
- `pause()` / `resume()` が任意 Track の `send()` と Subgroup に影響せず、`pause()` で任意 Track の Subgroup が閉じない
- `publishTrack` は任意の Track を catalog に自動で追加しない (catalog への宣言は issue 1022 の `catalogTracks` で別に行う)。音声と映像が無い publisher は空の `tracks` の catalog を publish する
- 公開ドキュメントに型、状態、採番、終端、再送の間隔と範囲、認可、`pause()` / `resume()` との関係、catalog との関係、任意 Track だけの購読の契約を書く
- `latestObject` を指定した購読で、取得の正常終了と失敗・タイムアウトが `onLatestObjectEnd` / `onLatestObjectError` に届き、`onError` には届かない
- 型検査、lint、単体テストが通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- 公開型 `MediaPublisherOptions` / `MediaPublisher` / `MediaSubscriber` / `MediaSubscriberOptions`
- 低レベル `Session.publish` / `Session.subscribe` / `Publisher` / `Subscriber` / `PublishCallbacks` / `SubscribeCallbacks` / `MoqtObject`
- draft-ietf-moq-transport-23 §3.1 / §9.6 / §9.8 / §9.9 / §11.1.1 / §11.3.2
- draft-ietf-moq-msf-02 §6.1 / §6.2 / §11.3
- issue 1022 (catalog への任意の Track の掲載)
- issue 1037 (SubscribeOptions.latestObject)

## 解決方法

{未着手}
