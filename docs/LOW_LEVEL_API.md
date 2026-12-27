# 低レベル API 実装

## 概要

`moqt-js` の低レベル API は、MOQT の制御メッセージ、データストリーム、データグラムをアプリケーションから直接扱うための層である。高レベル API のような `MediaStream` / `WebCodecs` の抽象化は行わず、`MoqtObject` の `payload` と `properties` をそのまま受け渡す。

公開 API の入口は `connect()` で、返された `Session` から `publish()` / `subscribe()` / `fetch()` / `trackStatus()` / `subscribeNamespace()` / `subscribeTracks()` / `publishNamespace()` を呼び出す。バイナリの encode / decode は `src/message/*`、`src/controlStream.ts`、`src/dataStream.ts` に分離され、`SessionImpl` がそれらを束ねている。

## 関連する API

MediaStream を配信、視聴する場合は [高レベル API](HIGH_LEVEL_API.md)、
各層の責務とモジュールの対応は [内部構成](ARCHITECTURE.md) を参照すること。

---

## 公開 API の入口

### `connect()`

```typescript
import { connect } from "moqt-js"

const session = await connect(url, callbacks?, options?)
```

#### `ConnectCallbacks`

| 名前                         | 説明                                                         |
| ---------------------------- | ------------------------------------------------------------ |
| `close`                      | `WebTransport.closed` の結果を受け取る                       |
| `error`                      | セッションレベルのエラーを受け取る                           |
| `debug`                      | 送受信した MOQT メッセージの raw 情報を受け取る              |
| `goaway`                     | `GOAWAY` 受信時に新しい Session URI を受け取る               |
| `authorizeSubscribeTracks`   | 受信した `SUBSCRIBE_TRACKS` の受理可否を返す                 |
| `unsupportedSubscribeTracks` | UTF-8 文字列に変換できない受信 `SUBSCRIBE_TRACKS` を通知する |

#### 受信 `SUBSCRIBE_TRACKS` の受理

publisher として接続した Session は、双方向ストリームの先頭に `SUBSCRIBE_TRACKS` が届くと
`REQUEST_OK` (SUBSCRIBE_TRACKS_OK) を返して応答ストリームを維持し、prefix と
TRACK_PROPERTY_FILTER に一致する公開済み Track へ `SUBSCRIBE_TRACKS_ID` 付きの `PUBLISH` を
送る (draft-ietf-moq-transport-23 §3.6 / §9.19.21)。応答ストリームでは `REQUEST_UPDATE` を
受け付け、`PUBLISH_SKIPPED` を送ることもある (§3.6.3)。

`ConnectCallbacks.authorizeSubscribeTracks` は、protocol の検証を通過した要求に対して呼ぶ。
引数の `IncomingSubscribeTracksRequest` は Request ID、Track Namespace Prefix、受信した
Message Parameters を持ち、戻り値の `SubscribeTracksDecision` で受理 / 拒否と、拒否時の
`RequestErrorCode` (既定は UNAUTHORIZED) を指定する。省略時は、prefix が active な
`PUBLISH_NAMESPACE` または公開済み Track に一致すれば受理し、一致しなければ
`DOES_NOT_EXIST` で拒否する。

Track Namespace はバイト列の組であり、UTF-8 である必要はない
(draft-ietf-moq-transport-23 §2.4.1)。正当な Request ID と初期パラメータの検証を
通過した後、文字列に変換できない prefix の要求は `authorizeSubscribeTracks` へ渡さず、
拒否する前に `ConnectCallbacks.unsupportedSubscribeTracks` へ `UnsupportedSubscribeTracksRequest`
(Request ID、元の prefix の各フィールド、受信した Message Parameters) を通知する。
通知は受理判定ではなく、Promise の完了は待たない。
通知先の同期例外や Promise の reject は受信処理へ伝播させず、通知先を省略しても
要求は `DOES_NOT_EXIST` の `REQUEST_ERROR` で拒否して応答ストリームを FIN する。
`REQUEST_ERROR` はプロトコル違反ではなく、本実装が文字列で扱えない要求に対する
不提供の応答である。対象は初回の `SUBSCRIBE_TRACKS` のみで、`REQUEST_UPDATE` の
`TRACK_NAMESPACE_PREFIX` は通知せず従来どおり扱う。先頭が `.` 単体または `.session` の
予約名前空間は文字列変換より先に拒否し、後続が非 UTF-8 でも通知しない。正常な UTF-8 の
未認識の `.foo` と 0 フィールドの prefix は従来どおり認可判定へ進む。

`PUBLISH` を送れない Track は `PUBLISH_SKIPPED` で通知し、アプリがその Track を新たに
公開するまで `PUBLISH` を送らない (§3.6.3)。

結果 `PUBLISH` には、配信者が元の `PUBLISH` に指定した `AUTHORIZATION_TOKEN` を載せる
(draft-ietf-moq-msf-02 §11.5.3)。`SUBSCRIBE_TRACKS` に載っていた `AUTHORIZATION_TOKEN`
は結果 `PUBLISH` へコピーしない (draft-ietf-moq-transport-23 §9.19.2 の MUST NOT)。
同じ Track を複数回 publish した場合は、生存している最後に登録された Publisher の
うちトークンを持つもののトークンを使い、トークンを持たない Publisher は飛ばす。
トークンを持つ生存中の Publisher がない場合は載せない。`SETUP` にトークンを載せていても、
元の `PUBLISH` にトークンを渡していなければ自動で補わない。`SETUP` に登録した Alias と
Token Type / Token Value も一致する `REGISTER` は既存の正規化に従い、登録成功なら
`USE_ALIAS`、失敗なら `USE_VALUE` になる (§8.9 / §9.1.4)。正規化後に `REGISTER` が
残った場合は、結果 `PUBLISH` では `USE_VALUE` に変換する。`SETUP` の Alias が DELETE で
退役した後の `REGISTER` も、正規化後に残るため `USE_VALUE` になる。これは元の
`PUBLISH` の応答を受け取る前に、その `REGISTER` とは別のストリームで `USE_ALIAS` を
使えない (§8.9 の MUST NOT) ためである。`DELETE` は Alias の退役指示であり認可トークンでは
ないため、結果 `PUBLISH` に載せない。

結果 `PUBLISH` には、同じ Track が複数の `SUBSCRIBE_TRACKS` に一致した場合も含めて
要求ごとに別の Track Alias を割り当てる (draft-ietf-moq-transport-23 §3.1 / §3.1.3)。
同じ Track Alias を購読間で共有すると、購読ごとに異なる `PAUSED` の解除や
TRACK_PROPERTY_FILTER の変更を適用したときに、到着した Object がどちらの購読のものかを
受信側が判別できない。仕様は同じ Track Alias の共有を許すが、購読ごとの状態を分離するため
moqt-js は共有しない。Alias を分けても、複数の購読のフィルタに一致する Object は購読ごとに
1 回ずつ送る MUST (§3.1) があるため、送信回数は増えない。

制限: 結果 `PUBLISH` には `FILL_PARAMETERS` を載せない。`FILL_PARAMETERS` を載せた
`PUBLISH` は publisher に fill fetch ストリームを開く義務を負わせる (§3.4) が、
moqt-js の結果 `PUBLISH` の送信経路 (アプリの `Session.publish`) は fill fetch ストリームを
送らないため、約束を果たせない。受信した `SUBSCRIBE_TRACKS` に `FILL_PARAMETERS` が
あっても、結果 `PUBLISH` には載せない。

#### `ConnectOptions`

| 名前                            | 説明                                                                                                                                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `serverCertificateHashes`       | 自己署名証明書用の `WebTransportOptions.serverCertificateHashes`                                                                                                                                 |
| `authorizationToken`            | `SETUP` Option `0x03` として送る認証トークン。省略時は MOQT URI の msf fragment の `cat` を使う                                                                                                  |
| `maxControlMessageSize`         | `SETUP` Option `0x09` として広告する受信上限 (バイト、Message Length)。65535 以上 Number.MAX_SAFE_INTEGER 以下の整数。省略時は Option を送らず 65535。送信はピアの広告値 (受信前は 65535) に従う |
| `pendingSubgroup`               | `PendingSubgroupBuffer` のオプション (上限バイト数 / タイムアウト)                                                                                                                               |
| `moqtImplementation`            | `SETUP` Option `0x07` (MOQT_IMPLEMENTATION) として送る実装名                                                                                                                                     |
| `grease`                        | 送受信に GREASE 拡張を注入するか                                                                                                                                                                 |
| `dataStreamMaxBufferBytes`      | 受信データストリーム 1 本が保持してよいバッファの上限。超過時はそのストリームを打ち切り (セッションは閉じない)、0 以下で上限なし (既定 32 MiB)                                                   |
| `dataStreamMaxTotalBufferBytes` | 受信データストリーム全体が保持してよいバッファの合計上限。超過時は超過の原因になったストリームを打ち切り (セッションは閉じない)、0 以下で上限なし (既定 64 MiB)                                  |

#### MSF URI Fragment の `cat`

MOQT URI が `msf` fragment を持ち、その parameter に `cat` がある場合、`connect()` は
`cat` の値を復号して `SETUP` の `AUTHORIZATION TOKEN` Setup Option (`0x03`) として送る。

- `cat` は Base64 でエンコードされた C4M トークンである。標準 Base64 (RFC 4648 Section 4) と
  base64url (Section 5)、パディングの有無の両方を受け入れる
- 復号は `WebTransport` を生成する前に済ませる。復号できない場合は `Error` を throw する
  (認可トークンの値はエラーメッセージに含めない)
- Token Type は `0x01` (CAT)、Alias Type は Alias を持たない `USE_VALUE` (`0x3`) を使う。
  `SETUP` で `DELETE` (`0x0`) / `USE_ALIAS` (`0x2`) を送ってはならない
- `options.authorizationToken` を指定した場合はそちらを優先し、URI の `cat` は使わない
- fragment はサーバーへ送信されないため、`cat` がそのまま URL として送られることはない

根拠は draft-ietf-moq-msf-02 §11.1.1 / §11.5.2 / §11.5.3、draft-ietf-moq-c4m-02 §2 / §8.2 Table 4 /
§8.2.1、draft-ietf-moq-transport-23 §6.1.1 / §9.1.4 / §8.9。いずれも draft 版であり、
将来の改版で変わる可能性がある。

#### SETUP に載せたトークンの制御メッセージへの付与

`SETUP` に載せたトークン (`ConnectOptions.authorizationToken`、または MOQT URI の `cat` から
解決したもの) は `Session.setupAuthorizationToken` から参照できる。

draft-ietf-moq-msf-02 §11.5.3: track に紐づくトークンは、そのトラックに関係する
`AUTHORIZATION TOKEN` パラメータを受け付けるすべての制御メッセージへ MUST 付与する
(`SETUP` に載せていても免除されない)。高レベル API はこれを使って次を送る。

- `createMediaSubscriber` は catalog の `SUBSCRIBE` にこのトークンを付与する
  (catalog 自身の `authInfo` は catalog を受信するまで分からないため、常に付与する。
  fill fetch stream は購読の認可を継承するため、fill 用の別リクエストは送らない)
- `createMediaSubscriber` は catalog が `authInfo` を持つと示したトラックの `SUBSCRIBE` に
  このトークンを付与する。`MediaSubscriberOptions.getAuthorizationToken` を指定した場合は
  そちらが優先される
- `REQUEST_UPDATE` は `SUBSCRIBE` と同じトークンを `Subscriber` が保持して送る
- `subscribeNamespace` / `subscribeTracks` に渡したトークンは、それぞれの購読の
  `update()` が送る `REQUEST_UPDATE` にも同じ値で付与する (`REGISTER` は初回要求で
  送信済みのため `USE_ALIAS` に変換する)。更新時にトークンを差し替える手段は無い
- `subscribeTracks()` に渡したトークンは、その要求から `PUBLISH` で確立した購読の
  `Subscriber.update()` にも引き継ぐ (`onPublishEstablished` が渡すハンドル)。
  `PUBLISH` が運ぶトークンは publisher 側の値であり、こちらは使わない
- `createMediaPublisher` は catalog / 音声 / 映像の `PUBLISH` と、`announceNamespace` を
  有効にしたときの `PUBLISH_NAMESPACE` にこのトークンを付与する
  (`PublishOptions.authorizationToken` / `PublishNamespaceOptions.authorizationToken`)

低レベル API では、`Session.subscribe(options.authorizationToken)` /
`Session.fetch(options.authorizationToken)` / `Session.publish(options.authorizationToken)` などに
`Session.setupAuthorizationToken` をそのまま渡せば同じ挙動になる。

### `Session`

| API                                                        | 役割                                                                                    |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `state`                                                    | `"connected"` / `"closed"`                                                              |
| `goawayReceived`                                           | peer から `GOAWAY` を受信済みかどうか                                                   |
| `fragment`                                                 | 接続時に渡した `moqt` URI の Fragment Identifier (`MoqtFragment` または `null`)         |
| `setupAuthorizationToken`                                  | `SETUP` Option `0x03` として送った Authorization Token (送っていない場合は `undefined`) |
| `publish(namespace, trackName, callbacks?, options?)`      | 新しい双方向ストリームで `PUBLISH` を送る                                               |
| `subscribe(namespace, trackName, callbacks, options?)`     | 新しい双方向ストリームで `SUBSCRIBE` を送る                                             |
| `fetch(namespace, trackName, options, callbacks)`          | 新しい双方向ストリームで `FETCH` を送る                                                 |
| `trackStatus(namespace, trackName)`                        | `TRACK_STATUS` を送り `REQUEST_OK` を待つ                                               |
| `subscribeNamespace(namespacePrefix, callbacks, options?)` | 専用双方向ストリームで Namespace 発見を行う                                             |
| `subscribeTracks(namespacePrefix, callbacks, options?)`    | 専用双方向ストリームで `SUBSCRIBE_TRACKS` を送る                                        |
| `publishNamespace(namespace, callbacks?, options?)`        | 専用双方向ストリームで `PUBLISH_NAMESPACE` を送る                                       |
| `goaway(newSessionUri?, timeout?)`                         | 制御ストリームで `GOAWAY` を送る                                                        |
| `close()`                                                  | セッション内部状態と保留中 Promise をクリーンアップする                                 |
| `getStatistics()`                                          | セッション統計を取得する                                                                |

`fragment` は draft-ietf-moq-transport-23 §6.1.1 の Fragment Identifier である。

> Fragment identifiers MAY be used with moqt URIs. The fragment is not
> transmitted to the server; it is processed locally by the client
> after establishing the MOQT session.

サーバーへは送信されず、`connect()` に渡した URI から `{ type, value }` として
クライアント側でのみ解釈する。指定が無ければ `null`。

### `Publisher`

| プロパティ / メソッド         | 説明                                                                                                                                |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `state`                       | `"active"` / `"closed"`                                                                                                             |
| `paused`                      | `PUBLISH` 送信時の `options.paused`、`REQUEST_UPDATE`、`notifyStateChange` で更新された paused 状態 (true = 一時停止)               |
| `sendObject(params)`          | Subgroup stream に Object を送る                                                                                                    |
| `sendDatagram(params)`        | Datagram として Object を送る。返値の Promise は datagram の write の完了で resolve する（失敗は `onError` へ通知し reject しない） |
| `notifyStateChange(options?)` | 購読状態の変化を `PUBLISH_STATE_NOTIFY` で購読者へ通知する                                                                          |
| `closeSubgroup()`             | 開いている Subgroup を Object を送らずに閉じる                                                                                      |
| `done()`                      | 現在のデータストリームを閉じて `PUBLISH_DONE` を送る                                                                                |

`sendObject()` / `sendDatagram()` の送信パラメータは `number` ベースだが、受信した `MoqtObject` は `bigint` ベースで返る。

`sendObject()` の `endOfSubgroup` に `true` を渡すと、その Object の書き込み完了後に Subgroup を `FIN` で閉じる (draft-ietf-moq-transport-23 §11.3.2)。Subgroup に載せる Object が残っていないことを送信側が知っている場合に使う (catalog は 1 Group に 1 Object だけを載せるため常にこれに当たる)。

- 送信が見送られた場合 (`paused` が `true`、購読の `LOCATION_FILTER` の範囲外、または Range Filters の不通過) は閉じない。送信先の Subgroup が既に確定していればその省略として記録され、その Subgroup を閉じるときに `RESET` になる。確定していない見送りだけでは Subgroup を確定せず、全購読が先頭の候補を見送った場合は次の Object が新しい Subgroup を開く
- 閉じた Group への後続の `sendObject()` は error 通知になる (返値の Promise は解決する)。`paused` が `true` の場合は送信前に見送られるため通知も出ない。`FIN` の完了がタイムアウトして `RESET` に切り替わった場合は、同じ Group へ再び送信できる
- `FIN` で閉じた Group は Track 全体で完了する。同じ Track の他の購読も、その Group の Subgroup を継続したり新しい Subgroup を開いたりできない (Group の終了処理が始まる前に受け付けられた送信を配信するために開く場合は除く)。他の購読がその Group のストリームを開いている (または開こうとしている) 場合も、終了処理開始前に受け付けられた送信を配信し切ってから、その購読の省略履歴に従って `FIN` または `RESET` で閉じる
- 同じ Track の同じ (Group, Object) を複数の購読へ送るときは、Subgroup ID と Publisher Priority を揃える。Track は Group ごとに確定した値を保持し、すべての購読が参照する
- `SubgroupHeader` の `END_OF_GROUP` ビット (§11.3.1) は立てない。`FIN` の受信で相手側の `DATA_STREAM_TIMEOUT` は解除できるため、同ビットの「FIN から Group の最終 Object を推論する」経路は使わない
- `sendDatagram()` の `endOfGroup` とは別のものである。あちらは Datagram の wire で Group の最後を示すビット (§11.2.1) を立てる。同じパラメータオブジェクトを使い回さないこと
- `sendObject()` と `sendDatagram()` は、同じ Track の共有履歴に対して、`END_OF_GROUP` ビット (`sendDatagram()` の `endOfGroup`) が宣言した終端を超える実 Object、既知の実 Object より小さい ID での終端ビットの宣言、`END_OF_GROUP` / `END_OF_TRACK` ステータスと終端ビット付き Datagram の矛盾を拒否する (draft-ietf-moq-transport-23 §2.1.2 / §11.1.1 / §11.2.1 / §12.1 条件 10)。終端ビット付きの Datagram 自身も実 Object として扱い、同じ Track の全購読の先行送信と未確定の書き込みも照合する。`sendObject()` は返値の Promise を reject し、`sendDatagram()` は同期 throw する。確定履歴は Track ごとに初回確定順で直近 1024 Group を保持し、破棄された Group の確定履歴に依存する矛盾は検出できない (END_OF_TRACK の終端境界は Group の上限と関係なく保持する)。1024 は仕様値ではなく本実装の上限である。非存在を保証する責任はアプリケーションに残る

`closeSubgroup()` は、送信を止める時点で「その Subgroup に続く Object は無い」と分かったときに、Object を送らずに開いている Subgroup を閉じる (draft-ietf-moq-transport-23 §11.3.2)。`sendObject()` の `endOfSubgroup` は「送信する Object が Subgroup の最後である」ことを示す経路であり、送る Object が無い場合は使えない。

- 開いている Subgroup が無い場合と、Publisher が既に `"closed"` の場合は何もしない (例外も投げない)
- `FIN` と `RESET` は §11.3.2 の判定に従う。見送った Object がある Subgroup は `RESET` になる
- 送信キューに載せ、キュー済みの送信が終わってから閉じる。`FIN` の完了は待たず、`done()` が完了を待つ
- 閉じる処理は送信キューに載せてから始まる。同じ Track の他の購読から送信する場合は、競合を避けるため返値の Promise を await して閉じる処理の開始を待つ。開始より前に他の購読で受け付けられた送信は `FIN` 後も配信される
- `writer.close()` が失敗・タイムアウトした場合は `RESET` に切り替わる (これは通知しない)
- 返値の Promise は解決する。内部コールバックの失敗は error 通知になる
- 閉じた後に同じ Group へ `sendObject()` すると error 通知になる。`FIN` の完了がタイムアウトして `RESET` に切り替わった場合は、`endOfSubgroup` と同じく同じ Group へ再び送信できる。`FIN` で閉じた Group は Track 全体で完了するため、同じ Track の他の購読も同じ Group へ送信できない

`notifyStateChange()` が通知に載せるパラメータは `LARGEST_OBJECT` / `PAUSED` / `LOCATION_FILTER` のみである。

- `LARGEST_OBJECT` は送信済み Object があり値が既知なら、現在値から変化していなくても必ず載る (§9.19.17 の MUST)
- `PAUSED` / `LOCATION_FILTER` は現在値から変化した場合だけ載る
- `PAUSED` と `LOCATION_FILTER` のどちらも変化していなければ、`LARGEST_OBJECT` を載せられる場合でも送信しない

送信できた変更だけを publisher の状態 (`paused` / Location Filter) に反映する。

#### CODEC_STRING (LOC)

`publish()` の `options.locCodecString` を渡した場合だけ、PUBLISH の Track Properties として CODEC_STRING Property を送る (draft-ietf-moq-loc-05 §6.1 Table 1 の Scope: Track, Object)。

- Value は UTF-8 のバイト列で、上限は 2^16-1 バイト (draft-ietf-moq-transport-23 §8.3)
- 空文字列、孤立サロゲート、文字列以外は送信時に `Error` にする
- 受信側は Length 0 の Value を空文字列として受理する (空文字列の拒否は送信側だけの規則)
- 先頭 BOM (U+FEFF) は Value の一部として保持する
- 高レベル API (MediaPublisher / MediaSubscriber) はメディアの構成に Codec String を使わない
- 詳細は `PublishOptions.locCodecString` の JSDoc を正とする

### `Subscriber`

| プロパティ / メソッド     | 説明                                                                                                                                                            |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `state`                   | `"active"` / `"closed"`                                                                                                                                         |
| `largestLocation`         | `SUBSCRIBE_OK` / `PUBLISH` / `REQUEST_UPDATE_OK` / `PUBLISH_STATE_NOTIFY` で更新される `LARGEST_OBJECT`                                                         |
| `largestReceivedLocation` | 購読で受信した Object の最大 Location (Subgroup / Datagram / fill fetch。§3.1.4)                                                                                |
| `trackProperties`         | 購読の確立時に受信した Track Properties (`SUBSCRIBE_OK` / `PUBLISH`。LOC の TIMESTAMP は Object scope のため含まれない)                                         |
| `paused`                  | `SUBSCRIBE` 送信時の `options.paused`、受信 `PUBLISH`、`REQUEST_UPDATE` の `REQUEST_OK` 受信、`PUBLISH_STATE_NOTIFY` で更新される paused 状態 (true = 一時停止) |
| `update(options?)`        | 同じ双方向ストリームで `REQUEST_UPDATE` を送る                                                                                                                  |
| `unsubscribe()`           | 双方向ストリームを close して購読を終了する                                                                                                                     |

#### 購読の終了通知

`SubscribeCallbacks.end` は、publisher が PUBLISH_DONE を送って購読を終えたときに呼ばれる (draft-ietf-moq-transport-23 §3.1 / §9.9)。引数の `PublishDoneInfo` が終了の理由を運ぶ。

```typescript
import type { PublishDoneInfo } from "moqt-js";
import { PublishDoneStatusCode, isPublishDoneErrorStatus } from "moqt-js";

interface PublishDoneInfo {
  statusCode: PublishDoneStatusCode;
  streamCount: bigint;
  reasonPhrase: string;
}
```

- `statusCode` は §12.4 (Publish Done Codes) の値で、`TRACK_ENDED` / `GOING_AWAY` / `EXPIRED` / `TOO_FAR_BEHIND` / `INTERNAL_ERROR` などを区別する。未知の値は §13 (Grease) により `INTERNAL_ERROR` に正規化して渡す
- `streamCount` は publisher がこの購読のために開いたデータストリーム数である (§9.9)。空の Subgroup を含むデータストリームと fill fetch ストリームを数える。受信済みのストリーム数と比較して、同じ数まで処理した時点で購読状態を破棄できる。`2^64-1` は publisher が正確な値を設定できなかったことを表すため、受信済みストリーム数との比較には使えず、タイムアウトなどの別の手段で購読状態を破棄する
- エラーを示すかどうかは `isPublishDoneErrorStatus(statusCode)` で判定する。`INTERNAL_ERROR` / `UNAUTHORIZED` / `TOO_FAR_BEHIND` / `EXPIRED_AUTH_TOKEN` / `UPDATE_FAILED` / `EXCESSIVE_LOAD` / `MALFORMED_TRACK` がエラーである
- エラーを示す Status Code の PUBLISH_DONE でも `end` だけを 1 回呼び、`error` は呼ばない。エラーかどうかは Status Code で判定する
- `error` は次の 2 つの場合に呼ばれる。購読が PUBLISH_DONE を伴わない失敗で終わった場合 (§6.4.2.2 の PUBLISH_DONE を伴わない FIN、RESET_STREAM、§12.1 の Malformed Track) と、アプリのコールバック (`object` / `datagram` / `subgroupEnd`) が throw した場合である。後者では購読は終わらない (state は `"active"` のまま) ため、受信を続けるアプリは状態を破棄しないこと
- セッションの終了 (§6.6 Termination) では `end` を呼ばない。セッションの終了は `ConnectCallbacks.close` が通知する
- `error` だけを登録していたアプリは、PUBLISH_DONE による終了 (エラーを示す Status Code を含む) を一切受け取れなくなる。終了は `end` で受け取る

### `Fetcher`

| プロパティ / メソッド | 説明                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------- |
| `state`               | `"active"` / `"closed"`                                                                           |
| `endOfTrack`          | Track 終端を確認済みか。FETCH 応答受理時は `false`、End of Track indicator (0x81) の受理で `true` |
| `endLocation`         | FETCH 応答がカバーする範囲の inclusive な上限                                                     |
| `trackProperties`     | FETCH 応答で受信した Track Properties                                                             |
| `cancel()`            | 双方向ストリームを close して Fetch を中断する                                                    |

### `MoqtObject`

```typescript
interface MoqtObject {
  groupId: bigint;
  subgroupId?: bigint;
  objectId: bigint;
  publisherPriority?: number;
  status: ObjectStatus;
  properties?: Uint8Array;
  payload: Uint8Array;
}
```

- `payload` は生のバイト列で、LOC やアプリケーション独自フォーマットの解釈は呼び出し側が行う
- `properties` も raw のまま返るため、必要なら `properties.ts` や `LOC` helper と組み合わせる

## C4M のワイヤ形式

C4M 02 の Token Type 1 (CAT) のワイヤ形式は COSE (COSE_Mac0 / COSE_Sign1) である。
`CatToken.decode` は生の COSE と Base64 / base64url で包んだ COSE を受理し、
`CatTokenBuilder.buildCose` が COSE を発行する。

- Token Type 1 の Token Value (`CatToken.decodeMoqtAuthToken`) は CBOR でエンコードされた
  CWT (COSE_Mac0 / COSE_Sign1) だけを受理する。Base64 テキストは受理しない
- CAT 発行時の COSE ヘッダの `kid` (ラベル 4) は bstr とする。`CatTokenBuilder` に文字列で
  渡した `kid` は UTF-8 のバイト列に変換し、バイト列は元の内容で出力する。未指定なら
  `kid` を追加しない。汎用 COSE の符号化・復号では `kid` の型を保ち、受信側は従来の
  tstr の `kid` も保持して検証する
- `moqt` claim の namespace / track のマッチ値 (`bin-match`) は draft-ietf-moq-c4m-02 §2.1 の
  CDDL (`bstr` / `[match-type, match-value]`) と付録 A.5 のベクタに従う。§2.1.2 には
  `{ /exact/ 0: ... }` の map 形式で書いた例があるが、CDDL と付録 A に反するため採用しない
- JWK のデコード / エンコード (EC / OKP / AKP / oct) と、サムプリント (RFC 7638) の算出を公開する。`decodeJwk` は base64url メンバーの文字列を検証・正規化せず保持し、`encodeJwk` は `x` / `y` / `d` / `pub` / `priv` / `k` をパディングなしの base64url に正規化する。復号できない値は `encodeJwk` や JWK の変換関数が `JwkError` (`invalidBase64`) で拒否する。AKP のサムプリントは RFC 9964 §6 に従い `alg` / `kty` / `pub` を辞書順に並べる
- 署名 / 検証は Web Crypto API だけで行い、外部依存を持たない。対応アルゴリズムは HMAC-SHA256 / 384 / 512、ES256 / 384 / 512、EdDSA、ML-DSA-44 / 65 / 87 である
- ML-DSA は RFC 9964 の COSE / JOSE アルゴリズムと AKP 鍵種別 (`kty` = 7) を使う。`C4M.mlDsaKey` / `C4M.mlDsaKeyWithPrivateKey` で鍵を作り、JWK は `kty` = `"AKP"` に `alg` / `pub` / `priv` を持つ。`priv` は RFC 9964 §4 の 32 バイトの seed であり、展開済みの秘密鍵は受理しない
- ML-DSA は Web Crypto API の ML-DSA 実装に依存する。2026-12 時点では Chrome / Edge 155+ と Node 24.7 以降で動作し、未対応のブラウザでは署名 / 検証が `CryptoError` (`unsupportedAlgorithm`) で失敗する。c4m-devtools の鍵生成と署名 / 検証も同じ制限を受ける

## C4M の claim label

`C4M` 名前空間の CAT コーデックは、`moqt` / `moqt-reval` クレームの claim key を
`C4mClaimLabels` (`{ readonly moqt: number; readonly moqtReval: number }`) として
呼び出し側から受け取る。

- draft-ietf-moq-c4m-02 §8 の Table 2 は両クレームの claim key を TBD_MOQT とし
  (`TBD_MOQT_REVAL` は §2.2 の CDDL で定義)、IANA の CWT Claims レジストリに登録して
  いない。そのため暗黙の既定値は無い
- `decodeCatClaims` / `encodeCatClaims` / `CatToken.decode` / `CatToken.decodeCose` /
  `CatToken.decodeMoqtAuthToken` の各入口と
  `CatTokenBuilderOptions` では `claimLabels` が必須である
- 付録 A の検証用ベクタが使う Private Use (RFC 8392 Section 9.1.1 の -65536 未満) の
  値は `C4M_DRAFT_02_EXAMPLE_CLAIM_LABELS` (`-65537` / `-65538`) として公開している。
  テストと devtools はこの preset を明示して使う。実運用では peer と事前に合意した
  暫定値を渡す
- 設定は安全な整数に限る。`moqt` と `moqtReval` が同じ値である場合、IANA の
  CWT Claims レジストリに登録済みの claim key との重複、未指定、不正型、範囲外は
  `CatError` (`invalidClaimLabels`) として処理開始時に拒否する。IANA が
  `moqt` / `moqt-reval` に公式値を割り当てた場合は、その claim に割り当てられた
  値だけを label として許可する (他方の claim の値と取り違えない)
- claim key 0 は RFC 8392 Section 9.1.2 が RESERVED として予約しており、label に
  指定できない。claim set に key 0 を持つトークンも `invalidClaimKey` で拒否する。
  draft-ietf-moq-c4m-02 付録 A.6 の複合クレームのベクタは未割当の key を 0 に
  しているため、CAT としては受理しない
- 複合クレーム (`or` / `and` / `nor`) の評価は未実装である。そのため key 0 の
  プレースホルダを持つ付録 A.6 のベクタは fail-closed で拒否し、複合クレームを
  含むトークンを認可に使わない
- Token / builder は設定をコピーして保持する。呼び出し元が設定元のオブジェクトを
  後から変更しても解釈は変わらない。`CatToken.verify` は署名 / MAC を検証し、
  `expectedAlgorithm` / `expectedType` を指定した場合にだけ `alg` / `typ` を
  検証する。claims の値 (`exp` / `nbf` / `iss` / `aud`) の検証は
  `validateCatClaims` が行う。`verify` は別の label 設定で claims を再解釈しない
- 旧 draft の 327 / 328 は preset では解釈しない。`claimLabels` に明示した場合だけ
  その値を使う

MSF fragment の `cat` を扱う `src/msf/c4mAuthorization.ts` はトークンを復号せず
Base64 を復号して運ぶだけであり、claim label の設定を必要としない。

## C4M のクレーム検証

推奨する検証順序は `CatToken.verify` (署名 / MAC) → `validateCatClaims` (`exp` /
`nbf` / `iss` / `aud` / `moqt-reval` / `catdpop`) → `authorizeCatClaims` (認可)
である。`authorizeCatClaims` はこれらの検証を行わないため、順序を守らずに単独で
呼ぶと未検証の claims が認可され得る。

`validateCatClaims(claims, options)` は、デコード済みのクレームに対して `exp` /
`nbf` / `iss` / `aud` に加えて `moqt-reval` と `catdpop` の値域を検証する。署名
または MAC の検証は `CatToken.verify` が別途行う。

- `options.referenceTimeSeconds` は検証に使う現在時刻 (UNIX 秒) である。
  **省略すると 0 (1970-01-01T00:00:00Z) 基準になる。** `exp` だけを持つトークンは
  1970 年時点では期限切れでないため、省略すると期限切れトークンを通してしまう。
  呼び出し側で現在時刻を明示して渡すこと
- `exp` の処理は RFC 8392 §3.1.4 が RFC 7519 §4.1.4 に委ねており、同節の
  "on or after" に従う。`referenceTimeSeconds === exp` は期限切れであり、
  `exp + clockToleranceSeconds === referenceTimeSeconds` も期限切れである
- `nbf` の処理は RFC 8392 §3.1.5 が RFC 7519 §4.1.5 に委ねており、同節の
  "after or equal to" に従う。`referenceTimeSeconds === nbf` は有効であり、
  `referenceTimeSeconds + clockToleranceSeconds === nbf` も有効である
- `options.clockToleranceSeconds` は `exp` / `nbf` に許容するずれ (秒) である。
  `exp` には加算し、`nbf` との比較では `referenceTimeSeconds` に加算する
- `options.expectedIssuers` は期待する `iss`、`options.expectedAudiences` は
  期待する `aud` の一覧であり、空の場合は検証しない
- `options.revalidationSupported` は継続ストリームでトークンを再検証できるかを
  表し、既定は `false` である。`moqt-reval` が 0 の場合は再検証が不要であり
  (claim が無い場合と同じ)、`false` でも受理する。正の値を持つトークンは、
  `false` の場合 `revalidationNotSupported` で拒否する。本ライブラリは再検証を
  行わないため、呼び出し側が再検証を実装している場合だけ `true` を渡す
  (draft-ietf-moq-c4m-02 §2.2 の「再検証できない受信者は moqt-reval 付きトークンを
  すべて拒否しなければならない」)。受信者が対応できる最小 interval より
  `moqt-reval` が小さい場合は `true` を渡してはならない (§2.2 の MUST reject)。
  負の再検証間隔は `revalidationSupported` の値に関係なく `invalidMoqtReval` で
  拒否する。`encodeCatClaims` / `CatTokenBuilder` も発行時に負値を拒否する
- `moqt` claim の action (`moqt-action`) は安全な整数のみ受理する。2^53 以上の
  action は `invalidAction` で拒否し、`CatToken` / `decodeCatClaims` の経路では
  `CatError` の `cat` cause になる
- `catdpop.windowSeconds` は有限かつ非負でなければならない。
  `catdpop.honorJti` は decode が真偽値と整数 0 / 1 を受け、encode / validate は
  真偽値だけを受理する。負のウィンドウと `honorJti` の値域外の値は
  `invalidCatDpopWindow` / `invalidCatDpopHonorJti` で拒否する。
  draft-ietf-moq-c4m-02 §4.1 は `catdpop` の値域を明示していないため、これらは
  実装の防御的検証である

## 未知の raw claim と認可

`authorizeCatClaims` は `claims.moqt` で認可を判定し、`claims.raw` に保持した
未知の claim は認可判断に使わない。RFC 8392 §3 の「理解できない claim は無視する
(all claims that are not understood by implementations MUST be ignored)」に従う
挙動である。

- 未知の raw claim は、`moqt` の許可を広げない。`moqt` が許可しないアクションは、
  raw claim に許可に見える値があっても許可しない
- 未知の raw claim は、`moqt` の許可を狭めない。`moqt` が許可するアクションは、
  raw claim に拒否に見える値があっても許可する
- トップレベルの claim key は CBOR の整数 (major type 0 / 1) 全体を受理する。
  2^63 以上の未知の key は `unexpectedType` にせず、`raw` に保持する。
  `getCatClaim` には `bigint` で key を指定でき、`CatTokenBuilder.claim` にも
  `bigint` で key を渡せる

`cnf` (confirmation) を持つトークンは、呼び出し側が `{ dpopProofVerified: true }`
を渡し、かつ `cnf` が ckt / jkt を持つ場合だけ認可する (fail-closed)。既定は
`false` であり、本ライブラリは DPoP proof の作成・送信・検証を行わない。
draft-ietf-moq-c4m-02 §4.1 は「有効な DPoP proof が伴わない限り、MOQT アクションに
対して cnf クレームを含むトークンを受け入れてはならない (MUST NOT)」と定めている。
§4.3 の条件 4 は proof の鍵と `cnf` の一致を求めるため、`cnf` が ckt / jkt を
持たない場合は `dpopProofVerified: true` でも拒否する。proof を検証して `cnf` の
鍵との束縛を確認した呼び出し側だけが `true` を渡す。

`dpopProofVerified: true` を渡せるのは、これから認可する action / namespace /
track について §4.3 の条件をすべて満たす proof を検証した場合だけである。§4.4 は
「proof はちょうど 1 つの MOQT action を認可する」と定めるため、同じ claims でも
別の action には認可結果を使い回さず、他のトークンへも流用しない。

`authorizeCatClaims` は署名 / MAC も `exp` / `nbf` / `iss` / `aud` / `moqt-reval` /
`catdpop` の値域も検証しない。`validateCatClaims` を呼ばずにこの関数を単独で使うと、
期限切れ・`nbf` 未到来・`iss` / `aud` 不一致・正または負の `moqt-reval`・
`catdpop` の値域外でも、`moqt` クレームが許可する action は true になる。
`validateCatClaims` に `expectedAudiences` を渡さない場合も `aud` は検証されない。
認可する前に `CatToken.verify` → `validateCatClaims` → `authorizeCatClaims` の順で
検証すること。

ただし、将来 Composite Claims (`or` / `and` / `nor`) に claim key が割り当てられた
場合、未知の claim を無視すると複合クレームの制約を迂回して外側の `moqt` だけで
認可が通る過剰認可になり得る。その時点で、割り当てられた key を持つ claim を
拒否する fail-closed へ変更する必要がある。`crit` は [Composite] で複合クレーム
自体ではないと定義される関連クレームであり、key が割り当てられた場合は同じ
fail-closed の対象にする必要がある。draft-ietf-moq-c4m-02 付録 A.6 は
複合クレームの key をまだ 0 のプレースホルダにしており、0 は claim key として
無効なため、現時点では key 0 を持つ claim set を `invalidClaimKey` で拒否している。

## C4M の confirmation

`C4M` 名前空間の `Confirmation` は `cnf` の confirmation method を保持する。

- `ckt` は confirmation key 5 の COSE Key Thumbprint (RFC 9679) である。
  draft-ietf-moq-c4m-02 §4.1 は DPoP の鍵束縛に `ckt` を推奨し、relay は MUST
  support とする
- `jkt` は confirmation key 323 の JWK SHA-256 Thumbprint (RFC 7638) である。
  §4.1 が既存の CAT issuer との互換用に定義し、relay は SHOULD support とする
- IANA の CWT Confirmation Methods レジストリで 3 は `kid` (RFC 8747 §3.4) で
  ある。C4M 02 の `jkt` ではないため、key 3 は `raw` に保持し、
  `confirmationJkt` は key 323 の値だけを返す。key 3 をサムプリントとして
  読み替えない
- `decodeConfirmation` は `ckt` / `jkt` だけを型付きで解釈する。それ以外の
  key は意味を捏造せず `raw` に保持する。同じ confirmation key が重複した
  マップは CBOR のマップとして不正であるため拒否する
- 重複判定は、キーがエンコードできない手組みの値 (予約済みの simple value など)
  でも黙って除外せず `CborError` として拒否する。除外すると同じキーの重複が検査を
  すり抜けて `raw` に残るためである
- ckt の算出は行わない。COSE Key Thumbprint は JWK サムプリントと異なる計算で
  あり、`jwkThumbprintSha256` を流用してはならない。算出を公開する場合は
  RFC 9679 の一次資料と固定ベクタで別途検証する
- このライブラリは DPoP proof の作成・送信・検証を行わない。`cnf` を持つ
  トークンを受理しても、proof を検証して鍵の束縛を確認するまで DPoP の
  認証・検証が完了したとは扱わない

---

## モジュール分割

ソースの役割分担は [内部構成の低レベルセッション](ARCHITECTURE.md#低レベルセッション) を参照すること。
以下は接続確立と各操作の処理手順を説明する。

---

## セッション確立

### 1. `connect()` の入口

`src/index.ts` の `connect()` は以下を行う。

1. MOQT URI を `https` URL と fragment に分解する
2. fragment を検証する (`connection` の transport 指定と `cat` の復号)
3. `new WebTransport(url, transportOptions)` を生成する
4. `transport.ready` を待つ
5. `SessionImpl` を作る
6. `session.initialize()` を呼ぶ

`serverCertificateHashes` はそのまま `WebTransport` に渡し、`authorizationToken` (URI の `cat` から
解決したものを含む) は `initialize()` 内で `SETUP` Option に変換される。

### 2. `SessionImpl.initialize()`

初期化時の流れは以下のとおり。

1. `ControlStreamReader` / `ControlStreamWriter` を生成する
2. クライアント側の送信用単方向ストリームを開く
3. `SETUP` をエンコードして送る（先頭の Type `0x2F00` が制御ストリームのストリーム種別を兼ねる）
4. サーバー側の受信用単方向ストリームを 1 本受け取る
5. 先頭 varint が `0x2F00` であることを確認する（SETUP メッセージの Type と同一で、ストリーム種別を兼ねる）
6. 先頭 varint を含む受信バイト列から最初の `SETUP` をデコードする
7. 背景ループを開始する

開始される背景ループは 4 つある。

- `startControlMessageLoop()`
- `startIncomingStreamLoop()`
- `startIncomingBidirectionalStreamLoop()` (受信 PUBLISH 等の双方向ストリーム処理)
- `startDatagramLoop()`

`close` callback は `transport.closed` の監視結果から呼ばれる。

---

## リクエストとレスポンスの扱い

### Request ID と Track Alias

- クライアントは `0n, 2n, 4n, ...` の偶数 `Request ID` を使う
- `publish()` は送信前にローカルで `Track Alias` を採番する
- `subscribe()` は `SUBSCRIBE_OK` で返された `Track Alias` を採用する
- `SessionImpl` は以下の Map で状態を持つ
  - `publishers`
  - `subscribers`
  - `subscribersByAlias`
  - `fetchers`
  - `requestStreams`
  - `pending*`

### 通常の request stream

`PUBLISH` / `SUBSCRIBE` / `FETCH` / `TRACK_STATUS` の送信は、同期部と送信の async 部に分かれる。

同期部 (`requestsPublish()` / `requestsSubscribe()` / `requestsFetch()` / `requestsTrackStatus()`) は、検証、認可トークンの正規化、パラメータ構築、payload の encode を行い、`bidiFrameRequestMessage()` で `controlWriter` の存在を確認して `ControlStreamWriter` でメッセージをフレーミングする。ここまでの失敗 (ピアの `MAX_CONTROL_MESSAGE_SIZE` の超過を含む) は、認可トークンの予約も `pending*` への登録もしないまま同期の `Error` になる。成功したら応答待ちの Promise を作って `pending*` に登録し (`subscribe()` は fill の関連付けも同時に登録する)、送信の async 部 (`requestsSendRequest()`) を detached に開始して、Promise を送信より先に返す。

送信の async 部は次の順で進める。

1. 新しい双方向ストリームを開く
2. Session の状態を確認する。閉じていれば、ロックを取らずにストリームを `"session closed"` で解放する
3. 受信用の `ControlStreamReader` (上限は自 endpoint の `MAX_CONTROL_MESSAGE_SIZE`) と `writer` を作る
4. 次を 1 つの try の中で順に行う (予約を取り消す catch を 1 つにするため)
   1. 認可トークン (REGISTER) を予約する
   2. 統計を加算して debug の `send` イベントを出す
   3. Session の状態を確認する。debug コールバックが同期的に Session を閉じていれば、write せずに try を抜け、予約を取り消してストリームを `"session closed"` で解放する
   4. フレーミング済みのメッセージを write する
5. Session の状態を確認する。閉じていれば、`requestStreams` に登録せず、受信ループも開始せずに、ストリームを `"session closed"` で解放する (予約は送信済みのため取り消さない)。開いていれば、`requestStreams` に `{ stream, writer, controlReader }` を登録し、受信ループを開始する。受信ループは `bidiReadResponseFromBidiStream()` で最初のレスポンスを待つ

受信ループを開始しない場合 (送信を終えられなかった、または送信後に Session が閉じていた場合) は、`pending*` のエントリと fill の関連付けを削除し、`subscribe()` / `fetch()` は Track 単位の追跡 (§12.1 条件 10 の検出に使う状態。その Track の購読と FETCH が尽きていれば解放する) も解放してから、呼び出し元の Promise を reject し、最後にストリームを解放する (readable の cancel と writable の abort。FIN は使わない。cancel / abort の理由は、失敗した場合は `"request send failed"`、Session が閉じていた場合は `"session closed"`)。予約した認可トークンは、write の前に終わった場合 (予約より後の debug コールバックの失敗、debug コールバックによる同期的な終了) と write が失敗した場合に取り消し、write の完了後に Session が閉じていた場合は送信済みのため取り消さない。reject の理由は、ストリーム作成 / writer の取得 / 予約 / debug コールバック / write が失敗した場合は元のエラー、Session が閉じていた場合は先に終了を検出した経路の理由 (自分からの `close()` なら `"session closed"`、ピア起点なら `"session closed by peer"`、受信ループが先に検出したならその読み取りエラー) である。手順 5 の reject は、先に settle していれば no-op になる防御である。

Session の終了時は、送信待ち (ストリーム作成 / write の await) の間を含めて、未確立の `publish()` / `subscribe()` / `fetch()` / `trackStatus()` の Promise を reject してアプリを待たせ続けない (§6.6 は終了の手段を定めるのみで、保留中の待ちの settle は定めない。以下はライブラリの方針であり、根拠の仕様はドラフトで将来変更される可能性がある)。Promise は終了の理由 (自分からの `close()` では `"session closed"`、ピア起点の終了では `"session closed by peer"`、transport が failed で閉じた場合は `transport.closed` の reject のエラー、受信中のストリームの読み取りがセッション終了を先に検出した場合はその読み取りエラー) で 1 回だけ settle し、未処理の rejection は残らない。送信の完了後に Session が終了していた場合は、受信ループを開始せずにストリームを解放する。

最初のレスポンスは request ごとに専用メソッドで処理する。

- `bidiReadPublishResponse()`
- `bidiReadSubscribeResponse()`
- `bidiReadFetchResponse()`
- `bidiReadTrackStatusResponse()`

`PUBLISH_OK` / `SUBSCRIBE_OK` の後は、同じ双方向ストリームを `bidiReadRequestStreamMessages()` が監視し続ける。ここで `PUBLISH_DONE` や `REQUEST_UPDATE` の応答を受け取る。

### Namespace 系の扱い

- `publishNamespace()` は専用双方向ストリームで `PUBLISH_NAMESPACE` を送り、専用ループで `REQUEST_OK` / `REQUEST_ERROR` を待つ
- `subscribeNamespace()` は専用双方向ストリームを別実装で開き、`REQUEST_OK` の後も `NAMESPACE` / `NAMESPACE_DONE` を受け続ける
- `subscribeTracks()` も専用双方向ストリームを別実装で開き、`REQUEST_OK` の後は prefix に一致する `PUBLISH` / `PUBLISH_SKIPPED` を受け続ける
- `subscribeNamespace()` / `subscribeTracks()` の送信
  - 送信の分け方: 「通常の request stream」と同じく、同期部と送信の async 部 (`namespacesSendSubscription()`) に分かれる。検証、認可トークンの正規化、パラメータ構築、encode、フレーミングの失敗は、ストリームを開かずに同期の `Error` になる
  - 受信ループを開始しない場合の後始末: 送信待ちの登録 (`pendingNamespaceSubscription` / `pendingTracksSubscription`) を削除して Promise を reject してから、作成済みのストリームを解放する (reader / writer を取得済みならそれらも。cancel と abort で閉じ、FIN は使わない)。`getWriter()` が失敗した経路 (writable が他でロック済み) は、取得済みの reader の cancel と releaseLock だけを行い、writable の abort はしない
  - 通常の request stream との差: 手順 3 で reader も取得し、解放では reader を cancel / releaseLock すること、手順 4-2 で制御メッセージの送信統計 (`controlMessagesSent`) を加算しないこと、手順 5 で送信待ちの登録を Session の状態の確認より前に無条件で削除すること、手順 5 で開いていれば `requestStreams` ではなく `namespaceSubscriptions` / `tracksSubscriptions` に購読の state (確立前の reject を含む) を登録して専用の受信ループを開始すること、失敗した場合の解放の理由が `"namespace request send failed"` であることの 5 点である
  - Session 終了時の契約: 送信待ち (ストリーム作成 / write の await) の間と `REQUEST_OK` を受ける前を含めて、未確立の `subscribeNamespace()` / `subscribeTracks()` の Promise を reject してアプリを待たせ続けない (§6.6 は終了の手段を定めるのみで、保留中の待ちの settle は定めない。以下はライブラリの方針であり、根拠の仕様はドラフトで将来変更される可能性がある)。reject の理由は、自分からの `close()` では `"session closed"`、ピア起点の終了では `"session closed by peer"`、transport が failed で閉じた場合は `transport.closed` の reject のエラーである。送信待ちの間を含め、他の受信ループが Session の終了を先に検出した場合と、`REQUEST_OK` を受ける前に購読ストリーム自身の読み取りエラーが Session の終了の処理より先に届いた場合は、その読み取りエラーで settle する。W3C WebTransport の cleanup は受信ストリームを error にしてから `closed` を settle するため、実ブラウザでは登録後 (`REQUEST_OK` の前) の窓のピア起点の終了は、通常この読み取りエラー (`source` が `"session"` の `WebTransportError`) で settle する
- `subscribeTracks()` のコールバック (`TracksSubscriptionCallbacks`)
  - `onPublish(namespaceSuffix, trackName)` は、この SUBSCRIBE_TRACKS に一致し TRACK_PROPERTY_FILTER を通った PUBLISH ごとに呼ぶ。戻り値の `SubscribeCallbacks` がその PUBLISH から確立する購読のコールバックになる (省略時は何もしない購読。フィルタ不通過の PUBLISH は UNINTERESTED で拒否するため呼ばない)
  - `onPublishEstablished(namespaceSuffix, trackName, subscriber, callbacks)` は PUBLISH から購読が確立したときに呼ぶ。`subscriber` は確立した購読のハンドル (`Subscriber`) であり、PUBLISH が運んだ Track Properties と `LARGEST_OBJECT` / `PAUSED` を反映済みで、`update()` / `unsubscribe()` が使える。`callbacks` は `onPublish` が返した `SubscribeCallbacks` であり、同一 Track に複数の PUBLISH が届いた場合の購読の対応付けに使う
    - 呼ぶ位置は `PUBLISH_OK` の送信に成功した後である。§3.1 は PUBLISH への `PUBLISH_OK` を 1 通だけ送る MUST とし、PUBLISH_OK の送信で購読が Established になる。§9.5 の `REQUEST_UPDATE` (a subscription established with PUBLISH) と §3.6.2 の "in a REQUEST_UPDATE following PUBLISH_OK" は Established の購読だけを対象にするため、送信より前にハンドルを渡さない
    - `PUBLISH_OK` の送信に失敗した場合、送信を待つ間に購読が閉じた場合 (malformed track の検出など)、セッションが終了した場合は呼ばない。`onPublish` の await 中に元の SUBSCRIBE_TRACKS が取消された / prefix の更新で一致しなくなった / 応答が UNINTERESTED で拒否された場合も呼ばない (この経路では `onPublish` だけが呼ばれ、`error` / `end` も呼ばない)
    - `object` / `datagram` コールバックより後に呼ばれる場合がある。`subscribersByAlias` への登録は `PUBLISH_OK` の送信より前に済むため、Datagram (`datagram` コールバックが設定されていればそちらへ届く)、`PUBLISH` の後に届いた通常の Subgroup ストリーム、初期 fill fetch、`PUBLISH` より前に `PendingSubgroupBuffer` に保留されていた Subgroup (送信を待つ間に FIN を検出すると保留を待たずに合流する) は、確立通知より先に届き得る。初期 fill fetch が失敗した場合の `fillError` も先に届き得る。Track Properties が揃うまで Object を復号できないアプリは、`object` で Object を保留し、このコールバックで解放する。このコールバックが呼ばれない経路 (`PUBLISH_OK` の送信失敗、セッションの終了、`onPublish` の await 中の一致失効) に備え、`SubscribeCallbacks.error` / `end` でも保留を破棄すること。セッションの終了では `error` / `end` は呼ばれないため、`ConnectCallbacks.close` でも破棄すること。ただし `error` は `object` などのコールバック例外でも呼ばれ、そのとき購読は active のまま確立通知が来る (`error` の受信だけで確立しないと判断しないこと)
    - 同一 Track に複数の PUBLISH が届くと `onPublish` と `onPublishEstablished` が PUBLISH ごとに 1 回ずつ呼ばれる (§3.1 は同一 Track への複数同時購読を許す)。購読を取り違えないよう、第 4 引数の `callbacks` と `onPublish` が返した `SubscribeCallbacks` を同一性 (`===`) で対応付けること
    - このコールバックを省略しても購読は確立する (PUBLISH_OK は送られ、Object は `onPublish` が返したコールバックへ届く)。通知されないだけである
    - `TracksSubscription.unsubscribe()` で SUBSCRIBE_TRACKS を解除しても、既に確立した PUBLISH の購読は残る (§3.6)。逆に、解除と PUBLISH_OK の送信が競合した場合は解除後にこのコールバックが呼ばれ得る。渡された `Subscriber` は購読単位で `unsubscribe()` すること
    - 戻り値は `void` で同期のコールバックだけを受け付ける。async 関数を渡すと返り値の Promise は観測されず、reject すると unhandled rejection になる。コールバックが throw しても購読の確立は止まらず、例外は握り潰す
    - 確立通知の直後に `end` が届く場合がある。`PUBLISH` と同一チャンクに `PUBLISH_DONE` が連結されていれば、通知の直後に購読が closed になる (active 期間が必ずあると仮定しないこと)
  - `onPublishSkipped(namespaceSuffix, trackName)` は `PUBLISH_SKIPPED` を受信したときに呼ぶ (§3.6.3)
  - `error` は確立前の `REQUEST_ERROR` の受信時と、応答ストリームの読み取り失敗時 (購読が active で GOAWAY 未受信のとき) に呼ぶ。確立後の `REQUEST_ERROR` (REQUEST_UPDATE の失敗) は該当する `update()` の Promise を reject するだけで `error` は呼ばない。セッション終了起源のエラーと GOAWAY 受信後の `REQUEST_ERROR` でも呼ばない。`goaway` は応答ストリームで GOAWAY を受信したときに呼ぶ (§9.2)
  - 各コールバックの詳細な契約は `TracksSubscriptionCallbacks` の JSDoc を正本とする
- `PUBLISH_NAMESPACE` の終了を通知する専用メッセージは draft-23 に存在しない。公開の終了は request のキャンセル (`RESET_STREAM` と `STOP_SENDING`、§4.1 / §6.4.2.3) で行う。`NamespacePublication.done()` がこの撤回を行う。Session の終了時は、送信待ち (ストリーム作成 / write の await) の間を含めて、未確立の `publishNamespace()` の Promise を reject してアプリを待たせ続けない
- `publishNamespace()` の `NamespacePublicationCallbacks.error` は、ライブラリが `closeWithError` でセッションを閉じる原因 (`SessionError` / `ProtocolViolationError` / `IncompleteDataError`) では呼ばず、`ConnectCallbacks.error` だけが通知する
  - 呼ぶのは次の場合である。確立前にデコードと namespace-scoped Redirect の検証を通った `REQUEST_ERROR` (要求ストリームで GOAWAY を受信した後を除く) と、読み取り失敗 (確立前後を問わない)
  - 読み取り失敗では、次も呼ばない。要求ストリームで GOAWAY を受信した後、対象の publication が既に closed のとき (セッション終了処理が先に閉じた場合や `done()` の後)、セッション終了起源 (`source: "session"`) のとき。セッションの終了は `ConnectCallbacks.close` が通知する
  - `REQUEST_ERROR` の処理では、セッションが既に閉じている場合は確立前後を問わず呼ばない
  - 確立後の `REQUEST_ERROR` では呼ばない。要求ストリームで GOAWAY を受信した後を除き、セッションがまだ開いていればセッションを閉じる。デコードと Redirect の検証を通ったものは、draft-ietf-moq-transport-23 §4.1 の 2 通目の応答として `UNEXPECTED_MESSAGE` で閉じる。通らないものは、その失敗のコードで閉じる
  - 詳しい条件は `NamespacePublicationCallbacks.error` の JSDoc を正本とする。根拠の仕様はドラフトであり、将来変更される可能性がある
- 接続の前に `validateTrackNamespaceForSend(namespace, trackName?)` で送信できる Track Namespace かを検証できる。§8.7 の構造の制約 (33 フィールド以上、空のフィールド、4,096 バイト超) と、§2.4.3 の予約 namespace (先頭フィールドが `.` で始まる値、`.` 単体)、§6.5 の `.session` (Application は publish できない) と `.session` と空 Track Name の組み合わせ (DOES_NOT_EXIST) を拒否する
  - Request の送信時にも同じ検証が走り、失敗は同期の `Error` になる (アプリケーションの入力ミスとして扱い、セッションは閉じない)。Full Track Name (Track Namespace と Track Name の合計) の 4,096 バイト上限は Track Name を含めて判定するため、送信時に検証する

---

## Publish 実装

### `publish()` の流れ

`Session.publish()` は以下を行う。

1. 新しい `Request ID` と `Track Alias` を採番する
2. `PublishOptions` から Message Parameters と Track Properties を構築する
3. `PublisherImpl` を作る
4. `PUBLISH` を双方向ストリームで送る
5. `PUBLISH_OK` を待つ
6. 成功時に `publishers` に登録する
7. `PAUSED` は `PUBLISH` 送信時の `options.paused` (省略時は `false` = 一時停止していない、つまり Object を送る) で初期化し、以後は `REQUEST_UPDATE` と `notifyStateChange` で更新する

`PublisherImpl` 自体は状態と callback の保持だけを行い、実際の送信は `onSendObject` / `onSendDatagram` / `onDoneInternal` を通じて `SessionImpl` に委譲する。

### `sendObject()` の内部実装

`sendObject()` は fire-and-forget で呼ばれる前提なので、`publisherSendQueues` でトラック単位に直列化している。これにより `createUnidirectionalStream()` の await 中に次の送信が割り込んで、同一トラックでストリームが二重作成されることを防ぐ。

送信の実際の流れは以下のとおり。

1. `trackAlias` ごとの現在ストリームを `publisherStreams` から探す
2. 最初の Object または `groupId` 変更時は前のストリームを §11.3.2 の判定で閉じる (省略があれば `RESET`)
3. 新しい単方向ストリームを開く
4. Subgroup ID がストリームの先頭 Object ID と等しければ `FIRST_OBJ_EXT`、異なれば `EXPLICIT_EXT` で Subgroup Header を書く
5. `objectIdDelta` を計算する
6. Object fields と payload を書く
7. `previousObjectId` を更新する
8. `endOfSubgroup` が `true` のとき、その Subgroup を `FIN` で閉じる (省略がある場合は `RESET`)

#### 現在の送信モデル

- 1 Group に 1 つ以上の Subgroup を割り当てる。通常は 1 つの Subgroup だが、見送りで Subgroup を確定しなかった Object が新しい Subgroup を始める場合や、RESET の後に同じ Group を再訪する場合は複数になる
- 同じ (Group, Object) を複数の購読へ送るときは、Track が Group ごとに確定した Subgroup ID と Publisher Priority を共有する
- Group は FIN で Track 全体が完了する。完了した Group への Subgroup ストリームの送信は、どの購読も新たに行わない (RESET の場合は再び送信できる)。Group の終了処理が始まる前に他の購読で受け付けられた送信は配信し、そのために未オープンのストリームを開く場合はある。他の購読の Group ストリームも、終了処理開始前に受け付けられた送信を配信し切ってから省略の有無に応じて `FIN` または `RESET` で閉じる
- Group の終了処理中に受け付けた送信は、その Group が FIN か RESET に確定するまで送信キューで待つ。待機中は同じ Publisher の後続送信も待ち、配送期限は待っている間も受付時刻から進む。FIN の完了待ちは実装で 5 秒打ち切る
- Group の終了待ちの途中で Publisher が終了した場合、待機中の送信は error 通知を出さずに終わる
- `publisherPriority` のデフォルトは `128`
- `Stream Count` は実際に開いたデータストリーム数を `PUBLISH_DONE` に反映する
- `FIN` を出す契機は、Group の切り替え、`endOfSubgroup` を付けた Object の送信、`ObjectStatus.END_OF_GROUP` の送信、`closeSubgroup()`、`done()`、セッション終了時の後始末である

#### Subgroup Header 種別の選び方

`FIRST_OBJ_EXT` は Subgroup ID をストリームの先頭 Object ID から導く形式であり、Group の途中から参加する購読や `RESET` 後の再訪など、Subgroup ID がストリームの先頭 Object ID と異なる場合は使えない。その場合は Subgroup ID を明示する `EXPLICIT_EXT` を使う。`FIRST_OBJECT` ビットは、そのストリームの先頭 Object が Subgroup で最初に発行された Object と等しいときだけ立てる。

Subgroup Header の `Properties Present` ビットはストリーム全体に効く。Object ごとに `properties` の有無が変わり得るため、実装では `*_EXT` 形式を使い、`properties` がない Object には `Properties Length = 0` を書く。

### `sendDatagram()` の内部実装

`sendDatagram()` は以下の 3 つから `DatagramType` を決める。

- `priority` の有無
- `properties` の有無
- `endOfGroup` の有無

その後 `encodeObjectDatagram()` でバイト列にして datagram 送信用の `WritableStream` へ送る。送信経路は実装が持つ API に合わせ、現行仕様の `datagrams.createWritable()` を優先し、無ければ旧仕様の `datagrams.writable` を使う (Chrome は後者だけを持つ)。同一トラックで Stream と Datagram の混在を許可している。

### `done()` の内部実装

`Publisher.done()` は次の順で終了する。

1. 現在の Subgroup stream を閉じる
2. リクエスト双方向ストリーム上で `PUBLISH_DONE` を送る
3. `Publisher` を `closed` にする

`done(TRACK_ENDED)` が Subgroup stream を `FIN` で閉じた場合、その Group は Track 全体で完了する。返値の Promise は `FIN` と `PUBLISH_DONE` の完了で resolve するため、同じ Track の他の購読と競合する場合は完了を await する。Group の終了処理が始まる前に受け付けられた他の購読の送信は、後から `FIN` が完了しても配信される。

`REQUEST_UPDATE` 拒否による購読終了 (`UPDATE_FAILED`) は購読単位の早期終了である。開いている Subgroup stream は `RESET` で閉じ、Track 全体の Group 完了としては扱わない。

`done(EXPIRED_AUTH_TOKEN)` も購読単位の早期終了である。開いている Subgroup stream は `RESET` で閉じ、Track 全体の Group 完了としては扱わない。同じ Track の他の購読は同じ Group へ送信し続けられる。

Safari 系の `WebTransport` では `writer.close()` が resolve しない場合があるため、現在の実装は `5 秒` の timeout をかけて FIN 完了待ちを打ち切る。

---

## Subscribe / Fetch 実装

### `subscribe()` の流れ

`Session.subscribe()` は以下を行う。

1. `SubscriberImpl` を仮の `trackAlias = 0n` で作る
2. `SUBSCRIBE` を双方向ストリームで送る
3. `SUBSCRIBE_OK` を待つ
4. `trackAlias` / `largestLocation` / `trackProperties` を反映する
5. `subscribers` と `subscribersByAlias` に登録する

#### `RENDEZVOUS_TIMEOUT`

`SubscribeOptions.rendezvousTimeout` (ミリ秒、`bigint`) を指定すると、`SUBSCRIBE` に
`RENDEZVOUS_TIMEOUT` (draft-ietf-moq-transport-23 §9.19.6) を載せる。省略した場合の既定は
0 であり、0 または未指定 (既定 0) の場合は publisher が居なければ relay は即
`REQUEST_ERROR` (`DOES_NOT_EXIST`) を返す MUST。0 より大きい場合は relay は期限まで
publisher を待つ SHOULD であり、期限切れでは `TIMEOUT` を返す SHOULD (relay は要求より
短い時間で `TIMEOUT` を返し得る MAY)。0 を指定した場合も 0 のパラメータを載せる。この値は
`SUBSCRIBE` のみに意味を持つ。`REQUEST_ERROR` は
`RequestError` で reject され、`code` と Retry Interval (§9.4.1) の生値である
`retryInterval` (「ミリ秒 + 1」、0 は「そのままでは再試行しない」) を読める。

#### `REQUEST_UPDATE`

`Subscriber.update()` は新しい `Request ID` を採番するが、メッセージ自体は元の subscription と同じ双方向ストリームに送る。成功時の `REQUEST_OK` は `bidiHandleRequestUpdateOk()` が処理し、`LARGEST_OBJECT` が含まれていれば `Subscriber.largestLocation` も更新する。

#### `unsubscribe()`

`UNSUBSCRIBE` メッセージは使わず、双方向ストリームの close で購読終了を表す。`cancelSubscription()` が `requestStreams` から該当ストリームを取り出して閉じ、Map から購読状態を削除する。

#### fill 失敗の通知

`SubscribeOptions.fill` で fill を要求した購読では、publisher が開いた fill fetch ストリームを購読に紐付けて受信する。fill fetch ストリームには `REQUEST_ERROR` が無く、publisher は reset で fill の失敗を伝える (§3.4.1)。reset / cancel は購読に波及しない (§3.4.1) ため、購読の `error` コールバックではなく `SubscribeCallbacks.fillError` で通知する。

- FIN による fill の正常完了では通知しない
- Malformed Track の検出時は購読自体を cancel するため、購読の `error` コールバックで通知する (`fillError` は呼ばない)
- セッション終了起源の失敗はセッション単位の `error` コールバックで通知する (`fillError` は呼ばない)
- `fillError` コールバックの throw は握り潰し、`FILL_ERROR_CALLBACK_ERROR` として debug コールバックに記録する

#### paused 中の fill

draft-ietf-moq-transport-23 §3.4.1 (Opening and Closing Fill Fetch Streams):
「FILL_PARAMETERS carried while the subscription is paused opens no fill fetch stream.
Resuming the subscription without re-sending FILL_PARAMETERS does not open one either.」

そのため `paused: true` と `fill` は同時に指定できるが、paused 中の購読では publisher は
fill fetch ストリームを開かない。`FILL_PARAMETERS` を載せたまま paused を解除しても、
`FILL_PARAMETERS` を再送しない限り fill fetch ストリームは開かれない。fill が必要な場合は、
paused を解除する `REQUEST_UPDATE` に `FILL_PARAMETERS` を載せる。

### `fetch()` の流れ

`Session.fetch()` は `FETCH` を新しい双方向ストリームで送り、成功応答 (`REQUEST_OK`) を待つ。取得範囲は `FetchOptions.filter` の Location Filter として `LOCATION_FILTER` パラメータで送る。省略時はフィルタなし ({0, 0} から Largest Object まで) を要求する。省略は仕様上は有効だが、実リレーでは応答が返らないことがあるため、catalog を明示 FETCH で取得する場合 (devtools など) は `catalogFetchFilter` が返す絶対開始の Location Filter を常に載せる。

相対指定 (Type 0x01) は §3.2 が FETCH での相対 Location Filter を `INVALID_RANGE` と定める。Next Object (Type 0x05) も Largest Object + 1 を指して既存 Object の範囲にならない。どちらも送信前に `InvalidFilterError` で拒否する。同一 Group で End Object が Start Object より小さい空範囲も拒否する。この制約は SUBSCRIBE や fill の Location Filter には適用しない。

応答受理時には、要求範囲と応答の `LARGEST_OBJECT` から範囲の終端を確定する。

- `LARGEST_OBJECT` が要求範囲内なら、その位置が `endLocation` になる
- 要求 End Location より後なら要求 End Location が `endLocation` になる
- 開端の要求 (フィルタなし / Type 0x00 / Type 0x02) は `LARGEST_OBJECT` が必須であり、欠く成功応答は `MALFORMED_MESSAGE` になる
- `LARGEST_OBJECT` が要求 Start より前にある応答は、開端・閉端のどちらでも `INVALID_FIELD` になる
- 閉端の要求 (Type 0x03 / 0x04) で `LARGEST_OBJECT` を欠く成功応答は、要求 End Location で終わる
- Type 0x03 で `LARGEST_OBJECT` による終端が得られない場合は `{ StartGroup + EndGroupDelta, 2^64-1 }` に正規化する。この Object ID は Group 全体を含む境界値であり、実在する最後の Object ID ではない

成功時は `FetcherImpl` に `endLocation` と `trackProperties` を保存する。`endOfTrack` は FETCH 応答では変更せず `false` のままとする。FETCH データストリームの End of Track indicator (0x81) を受信したときだけ `true` になり、単なる FIN では変わらない。`Fetcher.cancel()` も subscription と同様に双方向ストリームを close して終了する。

Joining FETCH は draft-ietf-moq-transport-23 §A.4 で fill fetch stream に置き換えられ、Joining variant が削除された (Since draft-ietf-moq-transport-19 の変更)。MSF-02 §5 は Joining FETCH (offset = 0) を MUST とするが draft-23 に Joining FETCH は存在しないという不整合があるため、draft-23 では `FILL_PARAMETERS` (§9.19.15) を持つ SUBSCRIBE が fill fetch stream (§3.4) を開かせる形を正式な置換とし、catalog 取得も draft-23 前提ではこの fill fetch として解釈する。高レベル API の catalog 取得 (`createMediaSubscriber`) は、Next Object (Location Filter Type 0x05) の購読に FILL_PARAMETERS の Location Filter Relative Start (0x01) の `StartGroup=1` を載せ、1 つの SUBSCRIBE で現行 Group の先頭から Largest Object までの fill と live の両方を受ける (§3.5 / §9.19.9)。catalog の取得には fill fetch だけを使い、明示 FETCH は送らない。catalog の fill は `video.initialFill` の有無にかかわらず要求する。fill fetch stream で届いた Object と購読で届いた Object は別ストリームで到着順を保証されないため、購読で届いた Object は fill が完了するまでバッファし、fill の Object を適用してから到着順に適用する。fill の失敗 (`fillError`、§3.4.1) と FIN (`fillEnd`) は購読を止めず、バッファした live の適用へ進める。§3.4.1 は reset / cancel を購読に波及させず、明示 FETCH へのフォールバックを要求しないため、fill fetch のみを使う。LARGEST_OBJECT が無い場合は fill fetch stream が開かれないため、購読で届いた catalog で解決する。受信タイムアウトまでに完全な catalog が届かなければ失敗する。

成功応答 (`REQUEST_OK`。`FETCH_OK` は別名) が返る前にデータストリームが先着する可能性があるため、受信側は `waitForFetcher()` で待機する。

---

## データ受信実装

### 背景ループ

- `startIncomingStreamLoop()` が単方向ストリームを受け取り `handleIncomingStream()` に渡す
- `startDatagramLoop()` が Datagram を受け取り `handleIncomingDatagram()` に渡す

### `handleIncomingStream()`

`handleIncomingStream()` は chunk 単位でバッファを伸ばしながら、先頭 varint でストリーム種別を判定する。

- `FetchHeaderType` なら Fetch data stream
- `0x10-0x1F` / `0x30-0x3F` / `0x50-0x5F` / `0x70-0x7F` なら Subgroup stream (FIRST_OBJECT bit の有無を含む)
  - ただし SUBGROUP_ID_MODE = 0b11 の予約値 (`0x16` / `0x17` / `0x1E` / `0x1F` / `0x36` / `0x37` / `0x3E` / `0x3F`) は `INVALID_STREAM_HEADER`
- `0x132b3e28` なら PADDING stream (データをすべて読み捨てる)
- それ以外は `INVALID_STREAM_HEADER`

#### 先行到着への対応

MOQT / QUIC ではレスポンスとデータストリームの順序が保証されないため、以下を待ち合わせる。

- Subgroup stream: `PendingSubgroupBuffer` にバッファし、対応する `SUBSCRIBE_OK` が来てから処理する (pending mode)
- Fetch data stream: `waitForFetcher(requestId)`

`waitForFetcher()` は最大 `5 秒` 待ち、対応する `REQUEST_OK` が来なければそのストリームは処理しない。

#### Graceful 終了 (FIN) と未完成 Object

FIN (ピアの graceful 終了) 検出時点で残バッファが非空、つまりシリアライズされた Object の途中なら、draft-ietf-moq-transport-23 §11.3 に従い `TRUNCATED_OBJECT` でセッションを閉じる。
失効範囲は Object 1 個ではなくセッション全体 (全 Track・全 Fetch) であり、アプリは再接続が必要になる。
早期終了が RESET_STREAM で行われた場合は read が reject されるだけで本判定には該当しない (§11.3.2 は配信途中での終了を reset と規定している)。

- Subgroup stream: `dataStreamHandleSubgroupStream()` の subscriber mode ループで FIN 検出後に残バッファを検査する。pending mode (subscribers 未登録) は payload を decode していないため対象外
- Fetch data stream: `handleIncomingStream()` の終了処理で残バッファが非空なら `fetcher.handleEnd()` を呼ばずにセッションを閉じる
- sessionState が既に closed の経路 (transport.closed ハンドラ経由など) で検出した違反は黙殺し、通知しない (終了済みセッションへの通知は spurious になるため)

残バッファが空の FIN は正常終了であり、セッションは閉じない (Subgroup は §11.3.2 が全 Object 配信後の FIN を MUST とし、Fetch data stream は §3.2.1 が Object 0 件の FETCH_HEADER + FIN を含めて正常終了を規定する)。

### `processSubgroupObjects()`

Subgroup stream の各 Object について以下を行う。

1. `decodeObjectFields()` で `objectIdDelta` と `payloadLength` を読む
2. 前回の `objectId` から絶対 `objectId` を復元する
3. `FIRST_OBJ` モードなら最初の `objectId` を `subgroupId` とみなす
4. `payload` を切り出す
5. `MoqtObject` を組み立てて `subscriber.handleObject()` を呼ぶ

統計は `objectsReceivedViaSubscribe` と `bytesReceivedViaSubscribe` に加算する。

### `processFetchObjects()`

Fetch stream は `decodeFetchObjectFields()` が前回の context を使いながら復元する。Fetch Object Fields には `Object Status` が存在しないため、現在の実装では常に `ObjectStatus.NORMAL` として `Fetcher` に渡す。

End of Range / End of Group / End of Track の indicator は Object ではないため、`Fetcher` へ配送せず Object 数・ペイロードバイト数の統計にも加算しない。End of Group (0x80) と End of Track (0x81) は、直前の実 Object の位置を Group / Track の終端として Track 単位の追跡に記録する。End of Track を受理したときは `Fetcher.endOfTrack` が `true` になり、単なる FIN では変わらない。

統計は受信したストリームの種別で分ける。通常 FETCH のデータストリームは `objectsReceivedViaFetch` / `bytesReceivedViaFetch`、fill fetch ストリームは `objectsReceivedViaFill` / `bytesReceivedViaFill` に加算し、購読側へは合算しない。fill 範囲と購読の Location Filter が重なる Object は publisher が両経路で送るため、受信したストリームの種別どおりに 1 回ずつ計上する。

ストリーム末尾 (ピアの FIN) まで読んで残バッファが空なら `fetcher.handleEnd()` を呼び、`fetchers` から外す。
未完成 Object の途中バイトが残る場合は `fetcher.handleEnd()` を呼ばず、§11.3 に従い `TRUNCATED_OBJECT` でセッションを閉じる。

### `handleIncomingDatagram()`

Datagram 受信時は `decodeObjectDatagram()` で decode し、`trackAlias` から `Subscriber` を引く。

- `datagram` callback がある場合は `subscriber.handleDatagram()`
- ない場合は通常の `subscriber.handleObject()`

このフォールバックにより、アプリが Datagram 専用 callback を用意しなくても受信を継続できる。

---

## 制御メッセージ処理

### 制御ストリーム

`startControlMessageLoop()` はセッション期間中ずっと制御ストリームを読み続ける。制御ストリームが途中で閉じた場合は `CLOSED_CONTROL_STREAM` とする。

制御メッセージの `Message Length` が自 endpoint の受信上限 (`maxControlMessageSize`、既定 65535) を超えた場合は `FIELD_LENGTH_EXCEEDED` (0x401) でセッションを閉じる (draft-ietf-moq-transport-23 §9)。

制御ストリームで処理するメッセージは `GOAWAY` のみである (SETUP の後、制御ストリームで送られるメッセージは `GOAWAY` だけ。draft-ietf-moq-transport-23 §9 のメッセージ表 / §9.2)。リクエスト / レスポンスは双方向ストリームで送る (§6.3 / §6.4.2)。

- `PUBLISH_DONE` を制御ストリームで受け取った場合は仕様違反としてセッションを閉じる。`PUBLISH_DONE` は request 双方向ストリーム側でのみ処理する。
- `PUBLISH_NAMESPACE` / `REQUEST_OK` / `REQUEST_ERROR` は制御ストリーム上で受け取った場合も仕様違反としてセッションを閉じる。これらは専用の双方向ストリームで送受信される。

### `GOAWAY`

`Session.goaway()` は制御ストリームで `GOAWAY` を送る。`moqt-js` はクライアント実装なので、送信時の `newSessionUri` は空文字列しか許可しない。timeout を指定した場合は、期限までにセッションが閉じなければ `GOAWAY_TIMEOUT` で close する。

`GOAWAY` 受信時は以下を行う。

1. `goawayReceived = true` にする
2. `callbacks.goaway` を呼ぶ
3. timeout が指定されていればローカルタイマーを張る
4. timeout 経過後も接続中なら graceful shutdown を試みる

`GOAWAY` を複数回受信した場合は `UNEXPECTED_MESSAGE` とする。`goawayReceived` が立った後は新しい `publish()` / `subscribe()` / `fetch()` / `trackStatus()` / Namespace 系 request を拒否する。

---

## デバッグと統計

### `ConnectCallbacks.debug`

`debug` callback には以下のような情報が送られる。

- `direction`: `send` / `recv`
- `type`
- `typeName`
- `payload`
- `decoded`
- `timestamp`

通常の MOQT メッセージに加えて、実装内部の補助イベントも流す。

- `STREAM_LOOP_ERROR`
- `DATAGRAM_LOOP_ERROR`
- `DATA_STREAM_ERROR`
- `DATAGRAM_DECODE_ERROR`

### `SessionStatistics`

`getStatistics()` は以下のカテゴリのカウンターを返す。

- 受信 Object 数 / 受信バイト数
  - `objectsReceivedViaFetch` (通常 FETCH のデータストリーム経由。fill 経由は含まない)
  - `objectsReceivedViaFill` (fill fetch ストリーム経由)
  - `objectsReceivedViaSubscribe`
  - `bytesReceivedViaFetch` (通常 FETCH のデータストリーム経由。fill 経由は含まない)
  - `bytesReceivedViaFill` (fill fetch ストリーム経由)
  - `bytesReceivedViaSubscribe`
- Pending Subgroup バッファ
  - `pendingSubgroupStreamsCount`
  - `pendingSubgroupStreamsBytes`
- アクティブなハンドル数
  - `activePublishers`
  - `activeSubscribers`
  - `activeFetchers`
  - `activeIncomingTracksSubscriptions` (publisher として受理している SUBSCRIBE_TRACKS の数)
- ストリーム関連
  - `publisherStreamsOpen`
  - `subscriberStreamsActive`
  - `unidirectionalStreamsOpened`
  - `unidirectionalStreamsReceived`
- パーサ関連
  - `subgroupHeadersReceived`
  - `fetchHeadersReceived`
  - `controlMessagesSent`
  - `controlMessagesReceived`
  - `publishSkipped` (PUBLISH_SKIPPED を送った累計数)
  - `subscribeTracksPublishSent` (SUBSCRIBE_TRACKS への結果として PUBLISH の送信を開始した累計数)

---

## 実装上の注意

- `moqt-js` はクライアント専用実装であり、サーバー側の振る舞いは持たない
- 実装の中心は `SessionImpl` で、公開ハンドルは状態と callback の薄いラッパーである
- 現在の送信モデルは、1 Group に 1 つ以上の Subgroup を割り当て、同じ (Group, Object) を複数の購読へ送るときは Group ごとの確定値を共有する
- Group の FIN は Track 全体で共有し、FIN 済みの Group は再訪しない。Group の終了処理が始まる前に他の購読で受け付けられた送信を配信するために未オープンのストリームが開くことはある。RESET の場合だけ同じ Group に新しい Subgroup を開ける。FIN 完了時には、他の購読が開いている Group ストリームも省略履歴に従って閉じる
- `Closed Subgroup Tracking` は、購読ごとの `closedSubgroups` (Group ID を 64 個ずつビット集合で保持する Map) と Track 共通の FIN 済み Group で管理し、`STOP_SENDING` 等で閉じた Subgroup や Group への Subgroup ストリーム送信は `ClosedSubgroupError` で拒否される (送信時・write 失敗時・done 時・セッション close 時に登録・クリアされる)。Datagram はこの追跡の対象外である
- `close()` は主にローカル状態と pending Promise の cleanup を担当し、protocol error 時の `transport.close()` は `closeWithError()` 側で行う

低レベル API はあくまで「MOQT のワイヤ表現をほぼそのまま扱う層」であり、LOC / MSF / WebCodecs を組み合わせるかどうかは利用側の責務になる。
