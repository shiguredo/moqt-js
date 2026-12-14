# 購読開始時に最新 Object を取得するオプションを追加する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-latest-object-fetch
- Polished: 2026-12-14
- Deps-Open: 0835

## 目的

状態のスナップショットを 1 件だけ送る Track では、後から購読を開始した参加者が購読開始前の最新状態を受け取れないことがある。Location Filter を指定しない購読は、リレーが保持する Object の範囲から配送するため、購読を開始した時点の最新 Object が配送に含まれるかはリレーのキャッシュが保持する範囲に依存する。

SUBSCRIBE_OK の `LARGEST_OBJECT` は購読開始時点の最新位置を運ぶが、その位置の Object 自体を live の配送とは別に取得する手段が公開 API にない。低レベル API では `Subscriber.largestLocation` と `Session.fetch` を組み合わせれば取得できるが、購読の確立と FETCH の保留・順序・重複の除去をアプリが実装しなければならない。購読の確立時に最新 Object を 1 回取得する組み込みの入口を追加する。

既存の fill (`video.initialFill` などの FILL による補完) は購読時点の現行 Group の先頭から補完する機能であり、次を満たさない。スナップショットの Track は状態が変わったときだけ Object を送るため、現行 Group に Object が無いことがある。最新 Object が前の Group にあることもある。fill は Group の先頭から `LARGEST_OBJECT` までの複数の Object を返し、対応しない relay では fill 自体が届かない。

## 現状

- 高レベル API の `MediaSubscriberOptions` に最新 Object を FETCH するオプションはなく、低レベルの `SubscribeOptions` にもない。`SubscribeOptions` には Location Filter、Range Filters、fill の要求などがある
- `SubscribeCallbacks` には `fillError` / `fillEnd` があり、fill の失敗と正常終了は購読の失敗と区別して通知されるが、最新 Object の取得に対応する通知はない
- 状態のスナップショットを送る Track は現在も低レベルの `Session.subscribe` で購読している。高レベル API から任意の Track を購読する入口は issue 1021 が扱う
- catalog の購読は、内部で live の購読と FETCH を組み合わせ、FETCH の間の live Object を保留し、重複を除去して適用している。catalog の FETCH は Group の先頭から `LARGEST_OBJECT` までの範囲を取得し、購読は Next Object から始まる。同じ処理を任意の Track から使う入口は公開されていない
- `video.initialFill` は購読時点の現行 Group を fill で補完する機能であり、最新 Object の FETCH ではない
- `Session.fetch` の Location Filter は None (0x00) と絶対指定 (0x02 / 0x03 / 0x04) を受け付け、相対指定は FETCH で拒否される
- `Session.fetch` の返値は FETCH_OK の受理で解決し、`Fetcher.cancel()` は FETCH_OK の後にしか呼べない。FETCH_OK を受ける前の保留中の FETCH をキャンセルする公開 API はない (issue 0835 が `FetchCallbacks.requestId` と `Session.cancelFetch(requestId)` を追加する)
- `LARGEST_OBJECT` を欠く SUBSCRIBE_OK は、送信エンドポイントがまだ Object を publish していないか、上流から受信していないことを示す (draft-ietf-moq-transport-23 §9.19.17)
- `SubscribeOptions` の `authorizationToken` は SUBSCRIBE と REQUEST_UPDATE に自動付与され、`Session.fetch` は別途 `FetchOptions.authorizationToken` を受け取る。msf-02 §11.5.3 は Track に紐づくトークンを FETCH を含む関連する制御メッセージすべてに MUST で付けると定める

## 設計方針

`SubscribeOptions` に `latestObject?: boolean` を追加し、既定を false にする。true のとき、購読の確立後に `LARGEST_OBJECT` が示す 1 件の Object を FETCH で取得し、live の Object より先にアプリへ渡す。

- `LARGEST_OBJECT` が SUBSCRIBE_OK に無いときは FETCH を送らず、保留も行わず、購読の確立直後に `latestObjectEnd(null)` を 1 回呼ぶ。live の Object は遅延なく渡す
- FETCH の Location Filter は絶対範囲 (0x04) で、開始を `LARGEST_OBJECT`、`endGroupDelta` を 0、`endObject` を開始と同じ値にする。開始だけを指定する 0x02 は、応答の終端が要求処理時点の `LARGEST_OBJECT` になるため、購読開始後に進んだ位置まで範囲に含まれ得る。指定した 1 件だけを対象にする
- FETCH の応答で届いた Object は、配送方式にかかわらず `SubscribeCallbacks.object` へ渡す。取得できるのは指定した 1 件だけであり、0 件または 1 件になる
- 最新 Object の取得は購読の Location Filter と独立して行う。購読の Location Filter では配送されない位置の Object でも、`LARGEST_OBJECT` が示す Object は渡す。購読の `rangeFilters` は内部 FETCH に引き継がない。`subscriberPriority` は購読と同じ値を渡す
- 内部 FETCH には、購読が REQUEST_UPDATE に使うのと同じ正規化済みのトークンを使い、SUBSCRIBE で REGISTER を送った Alias は USE_ALIAS に変換して付与する。SETUP に載せた REGISTER の成否に応じた正規化も通す。未指定なら付けない。msf-02 §11.5.3 の MUST を満たす
- 購読の確立 (SUBSCRIBE_OK の受理) から FETCH が終わるまで、購読経路 (Subgroup / Datagram / fill) で届いた live Object を保持する。SUBSCRIBE_OK の受理から FETCH の送信までの間も保持し、live の Object を FETCH の Object より先にアプリへ渡さない
- 保持した live Object は、FETCH の正常終了、失敗、タイムアウトのいずれでも、到着順に流す。FETCH で渡した Object と同じ Location の live Object だけを重複として破棄する。FETCH で 1 件も渡せなかった場合は破棄しない。FETCH で渡した Location より前の live Object と、より後の live Object は破棄しない (catalog の FETCH は Group の先頭からの範囲なので `Location` 以下を破棄するが、単一 Object の FETCH では一致する Location だけが重複である)
- FETCH の応答を待つ上限を 5000 ms とし、FETCH を送信した時点から数える。超えたら FETCH をキャンセルして保持した live Object を流す。5000 ms は catalog の受信待ちと同じ値であり、状態のスナップショットの取得で購読を長く止めない。catalog は SUBSCRIBE_OK の受信時点から数え、live の catalog で確定すれば FETCH の応答を待たずに FETCH を破棄する (issue 0835) のに対し、本 issue は FETCH 送信時点から数えて応答が来なければ FETCH をキャンセルする
- FETCH の待機中のキャンセルには、issue 0835 が追加する `FetchCallbacks.requestId` と `Session.cancelFetch(requestId)` を使う (`Deps-Open: 0835`)。FETCH_OK 受理前のキャンセルと、FETCH_OK 受理後の `Fetcher.cancel()` の両方を対象にする。キャンセル後に遅れて届いた FETCH の Object は配信しない
- FETCH の要求レベルの失敗 (応答のエラー、データストリームの reset、タイムアウト) は購読の失敗にしない。`SubscribeCallbacks.error` は呼ばず、購読は live の配送を続ける
- Malformed Track はこの規定の対象外とし、draft-ietf-moq-transport-23 §12.1 に従って既存どおり購読と FETCH を cancel して `SubscribeCallbacks.error` を呼ぶ。セッション終了は §6.6 に従い、`SubscribeCallbacks.error` と `end` は呼ばず `ConnectCallbacks.close` で通知する。いずれでも `latestObjectError` は呼ばない
- `SubscribeCallbacks` に `latestObjectEnd?: (location: Location | null) => void` と `latestObjectError?: (error: Error) => void` を追加する。`latestObjectEnd` は FETCH が FIN で正常に終わり、保持した live Object を流し終えた後に 1 回呼ぶ。引数は FETCH で渡した Object の Location であり、0 件のときは null にする。`latestObjectError` は FETCH の要求レベルの失敗またはタイムアウトで 1 回呼び、その後に保持した live Object を流す。Object を渡した後に FETCH が失敗またはタイムアウトした場合は `latestObjectError` を呼び、`latestObjectEnd` は呼ばない。どちらも購読期間あたり 1 回だけ呼ぶ
- `Session.subscribe` の返値の Promise は、FETCH の完了を待たずに SUBSCRIBE_OK の受理で解決する。FETCH の完了で購読の状態は変えない
- 保持した Object の順序と重複の判定は catalog の購読と共通の内部処理にする。catalog の fill 優先、3 秒の猶予、受信待ちのタイマーとは分ける。Location Filter の組み立ては、catalog が Group 先頭からの 0x02 を使うのに対し本 issue は単一 Object の 0x04 なので、共通化しない
- 購読を停止または解放したときは FETCH をキャンセルし、保持した live Object は流さず、`latestObjectEnd` / `latestObjectError` も呼ばない。`unsubscribe()` の完了を待たない経路でも、FETCH の後始末を購読の解放に含める
- オプションは `Session.subscribe` で確立する購読だけを対象にする。ピア起点の PUBLISH で生成される購読は SUBSCRIBE_OK を受けないため対象外とする
- 高レベル API の音声と映像は継続して届く Track であり、状態のスナップショットではない。本 issue では高レベル API に専用のオプションを追加しない。任意の Track を高レベル API から購読する issue 1021 の API から、同じ `latestObject` と通知 (`onLatestObjectEnd` / `onLatestObjectError`) を指定できるようにする (統合は 1021 の実装時に行い、1021 の設計と完了条件も合わせて更新する)

## 完了条件

- `SubscribeOptions.latestObject` を true にして購読すると、`LARGEST_OBJECT` が示す Object が live の Object より先に `SubscribeCallbacks.object` へ渡る
- FETCH の完了後、保持していた live Object が重複なく到着順に渡る。FETCH で渡した Object と同じ Location の live Object は渡らず、それより前と後の live Object は渡る。`latestObject` と `fill` を併用しても、fill で取得した Object のうち FETCH の Object と Location が異なるものは保持される
- `LARGEST_OBJECT` を持たない SUBSCRIBE_OK では FETCH を送らず、`latestObjectEnd(null)` が 1 回呼ばれ、live の Object が遅延なく渡る
- FETCH の要求レベルの失敗とタイムアウトで `latestObjectError` が 1 回呼ばれ、購読の `error` は呼ばれず、live の配送が続く。FETCH_OK が返らないままのタイムアウトと、FETCH_OK 前の購読の解放でも FETCH がキャンセルされる
- FETCH が FIN で正常に終了して Object を渡せた場合、`latestObjectEnd` にその Location が渡る。0 件の場合は null が渡る。Object を渡した後に FETCH が失敗またはタイムアウトした場合は `latestObjectError` が呼ばれ、`latestObjectEnd` は呼ばれない
- Malformed Track では `latestObjectError` を呼ばず、既存どおり購読を cancel して `SubscribeCallbacks.error` を呼ぶ。セッション終了では `latestObjectError` も `SubscribeCallbacks.error` も呼ばず、`ConnectCallbacks.close` で通知する
- 購読の停止と解放で FETCH がキャンセルされ、`latestObjectEnd` / `latestObjectError` が呼ばれない。キャンセル後に遅れて届いた FETCH の Object は配信されない
- 内部 FETCH に購読の正規化済みの `authorizationToken` が付与され (`SubscribeOptions` に REGISTER を渡した場合は USE_ALIAS に変換されて付与される)、`rangeFilters` は引き継がれず、`subscriberPriority` は購読と同じ値になる
- 低レベル API の公開ドキュメントに、オプション、通知の順序と回数、重複の除去 (同じ Location だけを破棄すること)、タイムアウトの起算点とキャンセル、購読の失敗との区別、Malformed Track とセッション終了の扱いを記述する
- 最新 Object の取得、live との重複の除去 (同じ Location だけを破棄)、`fill` との併用、到着順、タイムアウト、停止時のキャンセル、認可トークンの付与、`latestObject` を指定しない既定の挙動を固定するテストがある
- 既存のチェック (整形・lint・型チェック) とテストが通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- draft-ietf-moq-transport-23 §3.2 / §3.2.4 / §3.3.1 / §3.5 / §6.6 / §9.19.9 / §9.19.17 / §12.1
- draft-ietf-moq-msf-02 §11.5.3 (Track に紐づく Authorization Token)
- 公開型 `SubscribeOptions`、`SubscribeCallbacks`、`FetchOptions`、`FetchCallbacks`、`Location`
- シンボル: `Subscriber.largestLocation`、`Session.fetch`、`Session.cancelFetch` (issue 0835)、`Fetcher.cancel`、`filterPendingCatalogObjects`、`catalogFetchFilter`、`resolveFetchRequestRange`、`catalogAuthorizationToken`
- issue 0835 (open。保留中の FETCH のキャンセル)
- issue 0948 (open。低レベル publisher の Object 保持と FETCH 応答)
- issue 1021 (open。高レベル API の任意 Track 対応)

## 解決方法

{未着手}
