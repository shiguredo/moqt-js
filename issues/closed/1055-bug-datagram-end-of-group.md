# Datagram で宣言した Group の終端を超える Object の送信を拒否する

- Created: 2026-12-27
- Completed: 2026-12-27
- Branch: feature/fix-datagram-end-of-group
- Polished: 2026-12-27

## 目的

draft-ietf-moq-transport-23 §11.2.1 の Datagram の `END_OF_GROUP` ビットは、その Object より大きい ID の Object が同じ Group に存在しないことを示す。§2.1.2 は、過去にも将来にも存在しないと分かっていない Object の非存在を通知することを禁じる。両送信 API で追跡中の履歴とこのビットによる宣言が矛盾する送信を、順序によらず防ぐ (§12.1 条件 10)。

## 現状

- `PublisherImpl` は `sendObject` で END_OF_GROUP のステータスを受け付けると `endOfGroupSentGroupId` を記録する。`sendDatagramToSubscription` は `endOfGroup` を送信処理に渡すが、後続の `guardSend` から参照できる状態を残さない。
- 同じ購読で、空でない Object ID 5 の Datagram を `endOfGroup: true` で送っても、同じ Group の ID 6 を `sendDatagram` または `sendObject` で送信できる。受信側の終端検査だけではこの送信を防げない。
- 逆に ID 6 を送った後でも ID 5 を終端と宣言できる。片方の購読だけに ID 5 の終端を送り、その購読の終了後に残った購読へ ID 6 を送ることもできる。
- `publishSendDatagram` はサイズや配送期限による見送り、非同期の書き込み失敗でも正常終了する。`publishSendObject` にも未送信で正常終了する経路があり、委譲先の Promise の解決だけでは送信を確定できない。

## 設計方針

- `PublishedTrackState` で同じセッションの同じ Full Track Name の履歴を共有する。`PublisherImpl` の両送信経路で、後着や SUBSCRIBE_TRACKS 由来を含む各購読への配信時に照合する。別 Track とは共有しない。
- Group ごとに両 API の実 Object の最大 ID と、ビットで宣言した終端 ID を区別する。終端を超える実 Object と、既知の実 Object より小さい ID での終端宣言を拒否する。終端ビット付き Datagram 自身も実 Object として扱う。
- §11.1.1 の END_OF_GROUP / END_OF_TRACK ステータスは実 Object ではない。前者は同じ Group の指定 ID 以上、後者は指定 Location 以上を非存在とする。これらの範囲と終端ビット付き Datagram 自身の存在が矛盾する場合も両順序で拒否する。ステータス送信後の既存の禁止条件は緩めない。ビットに関係しない矛盾の検査は広げない。
- `sendObjectToSubscription` ではフィルター通過後、Subgroup の確定やキュー投入の前に、`publishSendDatagram` ではサイズと期限の検査後、書き込みの前に同期的に照合・予約する。先の予約と矛盾する呼び出しも拒否する。違反は `ProtocolViolationError` を通知し、`sendObject` は Promise を reject、`sendDatagram` は同期 throw とする。他の購読への配信でも矛盾を送出しない。
- WebTransport への Object 本体の書き込み成功時にだけ予約を確定する。pause、フィルター、期限、終了による途中の見送りや失敗では、その送信の予約だけを解除する。`onOmitted` を通らない早期終了も対象とし、他の購読での成功や未完了の予約を消さない。Datagram の書き込み失敗時の通知と Promise の扱いは変えない。
- 長寿命の Track でも確定履歴は Track ごとに初回確定順で直近 1024 Group までとし、最古の Group から破棄する。Track 全体の終端境界は別に保持し、未完了の予約は件数超過で捨てない。個々の購読の終了では共有履歴を消さず、公開 Track またはセッションの終了で解放し、遅れて完了した書き込みで復活させない。
- この上限は仕様値ではなく、追跡外では矛盾を検出できない。非存在を保証する責任はアプリケーションに残ることと、拒否条件を両 API の説明に明記する。

## 完了条件

- 終端ビット付き ID 5 と同一 Group の実 Object ID 6 は、両 API、両順序、別 Group を経由した場合、先の送信を待たない場合のいずれでも、矛盾する後続の送信を通知付きで拒否し、書き込まない。
- ID 5 の終端宣言後、ID 4 での再宣言や ID 5 以下での同一 Group の終端ステータスは拒否する。他の制約に反しない通常の ID 4、同一 Datagram の再送、ID 6 での終端ステータス、別 Group の通常送信は妨げない。
- 全購読で見送りまたは失敗した場合は誤った制約を残さず、どれかで書き込みが成功した場合はその購読の終了後も他の購読で検出する。上限を超えたときの破棄と予約の維持、別 Track の独立性、終了時の解放、既存のステータス制約もテストする。

## 解決方法

- `src/session/publishedSendHistory.ts` を追加し、公開 Track ごとに同じ Track の全 PUBLISH 購読で共有する送信履歴を持たせた。Group ごとに、終端ビット付き Datagram を含む実 Object の最大 ID、終端ビットで宣言した最小 ID、END_OF_GROUP ステータスの最小 ID を保持し、Track 全体の END_OF_TRACK の終端 Location を別に保持する。検査は終端ビットに関係する矛盾に限定し、通常 Object と END_OF_GROUP / END_OF_TRACK ステータスの矛盾は対象外とした。
- 送信前に確定済みと予約中の内容へ照合する `reservePublishedSend` を追加し、書き込み成功時に確定、見送りや失敗時に解除するようにした。`sendObject` は Subgroup の確定とキュー投入の前、`sendDatagram` はサイズと期限の検査後、書き込みの前に予約し、矛盾は `ProtocolViolationError` を通知して、`sendObject` は返値の Promise を reject、`sendDatagram` は同期 throw するようにした。見送り、失敗、早期終了ではその送信の予約だけを解除し、他の購読の成功や未確定の予約を消さない。
- 確定履歴は Track ごとに初回確定順で直近 1024 Group を保持し、破棄された Group の確定履歴に依存する矛盾は検出できない。未確定の予約は件数上限で捨てず、END_OF_TRACK の終端境界は Group の上限と関係なく保持する。個々の購読の終了では履歴を消さず、公開 Track とセッションの終了で解放し、遅れて完了した書き込みで復活させないようにした。
- `END_OF_GROUP` ステータスの購読内の記録は世代トークンで管理し、古い送信の解除が後から受理した記録を消さないようにした。公開 `Publisher.sendObject` / `sendDatagram` の JSDoc と `docs/LOW_LEVEL_API.md` に拒否条件、検査対象、1024 Group が本実装の上限であること、非存在を保証する責任がアプリケーションに残ることを明記した。
- 単体テストと実セッションの結合テストを追加し、両 API、両順序、別 Group 経由、未確定の予約、全購読の見送りと失敗、SUBSCRIBE_TRACKS 由来の購読、別 Track の独立性、Track とセッション終了での解放、上限超過を確認した。`vp test run` (6564 件)、`vp check`、`vp exec tsc --noEmit`、`prek run` が成功し、差分レビュー 5 周で致命的・重要 0 件を確認した。
