# Datagram で宣言した Group の終端を超える Object の送信を拒否する

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-datagram-end-of-group
- Polished: {YYYY-MM-DD}

## 目的

draft-ietf-moq-transport-23 §2.1.2 / §11.2.1 の `END_OF_GROUP` ビットは、その Object が Group 内で最大の Object ID を持つことを示す。送信側でこの宣言に反する送信を防ぎ、受信側で §12.1 の条件 10 に該当するデータを作らない。

## 現状

- `PublisherImpl` は `sendObject` で END_OF_GROUP のステータスを受け付けると `endOfGroupSentGroupId` を記録する。`sendDatagramToSubscription` は `endOfGroup` を送信処理に渡すが、後続の `guardSend` から参照できる状態を残さない。
- 同じ購読で、空でない Object ID 5 の Datagram を `endOfGroup: true` で送っても、同じ Group の ID 6 を `sendDatagram` または `sendObject` で送信できる。受信側の終端検査だけではこの送信を防げない。

## 設計方針

- Datagram のビットによる終端 ID を Group ごとに管理し、同じ購読の両送信経路で照合する。最大値を示すビットと、END_OF_GROUP ステータス送信後の既存の禁止条件を混同しない。より小さい ID の送信はこのビットだけを理由に拒否しない。
- 送信を待たない連続呼び出しにも対応する。pause やフィルターによる見送り、委譲先で送信されなかった場合に誤った終端を残さず、他の購読への配信でも同じ条件を適用する。購読終了後は状態を保持しない。

## 完了条件

- ID 5 で終端を宣言した後、同一 Group の ID 6 は両 API で送信前に拒否される。別 Group の送信や他の制約に反しない ID 4 の送信は妨げない。
- Group をまたいで戻る場合、連続呼び出し、見送り、送信失敗、複数購読をテストし、既存の END_OF_GROUP ステータスと END_OF_TRACK の制約も維持する。
