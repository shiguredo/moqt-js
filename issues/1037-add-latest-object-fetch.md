# 購読開始時に最新 Object を取得するオプションを追加する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-latest-object-fetch
- Polished: {YYYY-MM-DD}

## 目的

状態のスナップショットを 1 件だけ送る Track では、後から購読を開始した参加者が購読開始前の最新状態を受け取れないことがある。Location Filter を指定しない購読は、リレーが保持する Object の範囲から配送するため、購読を開始した時点の最新 Object が配送に含まれるかはリレーのキャッシュが保持する範囲に依存する。

SUBSCRIBE_OK の `LARGEST_OBJECT` は購読開始時点の最新位置を運ぶが、その位置の Object 自体を live の配送とは別に取得する手段が公開 API にない。低レベル API では `Subscriber.largestLocation` と `Session.fetch` を組み合わせれば取得できるが、購読の確立と FETCH の保留・順序・重複の除去をアプリが実装しなければならない。購読の確立時に最新 Object を 1 回取得する組み込みの入口を追加する。

## 現状

- 高レベル API の `MediaSubscriberOptions` に最新 Object を FETCH するオプションはなく、低レベルの `SubscribeOptions` にもない。`SubscribeOptions` には Location Filter、Range Filters、fill の要求などがある
- `SubscribeCallbacks` には `fillError` / `fillEnd` があり、fill の失敗と正常終了は購読の失敗と区別して通知されるが、最新 Object の取得に対応する通知はない
- 状態のスナップショットを送る Track は現在も低レベルの `Session.subscribe` で購読している。高レベル API から任意の Track を購読する入口は issue 1021 が扱う
- catalog の購読は、内部で live の購読と FETCH を組み合わせ、FETCH の間の live Object を保留し、重複を除去して適用している。同じ処理を任意の Track から使う入口は公開されていない
- `video.initialFill` は購読時点の現行 Group を FILL で補完する機能であり、最新 Object の FETCH ではない
- `Session.fetch` の Location Filter は None (0x00) と絶対指定 (0x02 / 0x03 / 0x04) を受け付け、相対指定は FETCH で拒否される

## 設計方針

`SubscribeOptions` に `latestObject?: boolean` を追加し、既定を false にする。true のとき、購読の確立後に `LARGEST_OBJECT` が示す 1 件の Object を FETCH で取得し、live の Object より先にアプリへ渡す。

- `LARGEST_OBJECT` が SUBSCRIBE_OK に無いときは FETCH を送らない。まだ 1 件も Object が公開されておらず、取得できる最新 Object が無い。保留も行わない
- FETCH の Location Filter は絶対範囲 (0x04) で、開始を `LARGEST_OBJECT`、`endGroupDelta` を 0、`endObject` を開始と同じ値にする。開始だけを指定する 0x02 は、応答の終端が応答受理時点の `LARGEST_OBJECT` になるため、購読開始後に進んだ位置まで範囲に含まれ得る。指定した 1 件だけを対象にする
- FETCH の応答で届いた Object は、配送方式にかかわらず `SubscribeCallbacks.object` へ渡す。取得できるのは指定した 1 件だけであり、0 件または 1 件になる
- 最新 Object の取得は購読の Location Filter と独立して行う。購読の Location Filter では配送されない位置の Object でも、`LARGEST_OBJECT` が示す Object は渡す
- FETCH が終わるまで、購読経路 (Subgroup / Datagram / fill) で届いた live Object を保持する。FETCH の正常終了、失敗、タイムアウトのいずれでも、保持した live Object を到着順に流す
- 保持した live Object のうち、FETCH で渡した Object の Location 以下のものは破棄する。FETCH で 1 件も渡せなかった場合は破棄しない。FETCH で渡した Location より後の live Object は破棄しない
- FETCH の応答を待つ上限を 5000 ms とし、超えたら FETCH をキャンセルして保持した live Object を流す。catalog の受信待ちと同じ値であり、状態のスナップショットの取得で購読の開始を長く止めない
- FETCH の失敗とタイムアウトは購読の失敗にしない。`SubscribeCallbacks.error` は呼ばず、購読は live の配送を続ける
- `SubscribeCallbacks` に `latestObjectEnd?: (location: Location | null) => void` と `latestObjectError?: (error: Error) => void` を追加する。`latestObjectEnd` は FETCH が FIN で正常に終わり、保持した live Object を流し終えた後に 1 回呼ぶ。引数は FETCH で渡した Object の Location であり、0 件のときは null にする。`latestObjectError` は FETCH の失敗またはタイムアウトで 1 回呼び、その後に保持した live Object を流す。どちらも購読期間あたり 1 回だけ呼ぶ
- `Session.subscribe` の返値の Promise は、FETCH の完了を待たずに SUBSCRIBE_OK の受理で解決する。FETCH の完了で購読の状態は変えない
- FETCH の保留と重複の除去は、catalog の購読が持つ処理と同じ規則に揃える。共通化する範囲は、Location Filter の組み立て、保持した Object の順序、重複の判定に限り、catalog 固有の受信待ちのタイマーとは分ける
- 購読を停止または解放したときは FETCH をキャンセルし、保持した live Object は流さず、`latestObjectEnd` / `latestObjectError` も呼ばない。`unsubscribe()` の完了を待たない経路でも、FETCH の後始末を購読の解放に含める
- オプションは `Session.subscribe` で確立する購読だけを対象にする。ピア起点の PUBLISH で生成される購読は SUBSCRIBE_OK を受けないため対象外とする
- 高レベル API の音声と映像は継続して届く Track であり、状態のスナップショットではない。本 issue では高レベル API に専用のオプションを追加しない。任意の Track を高レベル API から購読する issue 1021 の API から、同じ `latestObject` を指定できるようにする (統合は 1021 の実装時に行う)

## 完了条件

- `SubscribeOptions.latestObject` を true にして購読すると、`LARGEST_OBJECT` が示す Object が live の Object より先に `SubscribeCallbacks.object` へ渡る
- FETCH の完了後、保持していた live Object が重複なく到着順に渡る。FETCH で渡した Location 以下の live Object は渡らない
- `LARGEST_OBJECT` を持たない SUBSCRIBE_OK では FETCH を送らず、live の Object が遅延なく渡る
- FETCH の失敗とタイムアウトで `latestObjectError` が 1 回呼ばれ、購読の `error` は呼ばれず、live の配送が続く
- FETCH で Object を渡せた場合、`latestObjectEnd` にその Location が渡る。0 件の場合は null が渡る
- 購読の停止と解放で FETCH がキャンセルされ、`latestObjectEnd` / `latestObjectError` が呼ばれない
- 低レベル API の公開ドキュメントに、オプション、通知の順序、重複の除去、タイムアウト、購読の失敗との区別を記述する
- 最新 Object の取得、live との重複の除去、到着順、タイムアウト、停止時のキャンセル、`latestObject` を指定しない既定の挙動を固定するテストがある
- 既存のチェック (整形・lint・型チェック) とテストが通る

## 参照

- draft-ietf-moq-transport-23 §3.2
- draft-ietf-moq-transport-23 §3.5
- draft-ietf-moq-transport-23 §9.19.17
- issue 0948
- issue 1021

## 解決方法

{未着手}
