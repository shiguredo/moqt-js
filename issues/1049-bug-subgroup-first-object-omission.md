# Subgroup の先頭を見送ったときの FIRST_OBJECT と終了方法を整合させる

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-subgroup-first-object-omission
- Polished: {YYYY-MM-DD}

## 目的

draft-ietf-moq-transport-23 §2.2 / §11.3.1 の `FIRST_OBJECT` は元の Publisher がその Subgroup で発行した先頭を表す。§11.3.2 の FIN / RESET の判定にも同じ Subgroup の境界を使い、別の Subgroup の欠落を理由に完全なストリームを reset しない。

## 現状

- 開始位置の制約がない購読が 1 つだけのとき、pause 中に Group 0 の Object 0 を見送り、再開後に Object 1 を `endOfSubgroup: true` で送る。`PublisherImpl` は後者を Subgroup ID 1、先頭 Object ID 1 として扱う。一方、`getSubgroupOmissions` には Group 0 の Object 0 が残る。
- `recordCurrentSubgroup` は送信を受け付けたときに識別値を記録する。`recordOmittedSubgroupObject` と `recordWrittenSubgroupObject` は Group ごとに見送りを管理する。publish モジュールの `requiresSubgroupReset` は同じ Group に見送りが残っていれば、どの Subgroup のものかを問わず RESET と判定する。

## 設計方針

- 先頭の決定は現在の発行側の規則を維持する。他の購読も先頭を確定していない例では Object 1 が新しい Subgroup の先頭となる。別の購読で既に Object 0 を先頭として発行している場合は、その Subgroup と先頭を共有する。
- 見送りの登録、書き込み成功時の取り消し、ストリーム終了時の参照を同じ Subgroup に対応付ける。購読ごとの Start Location より前の Object は不足に数えない。終了待ちのストリームが見る履歴を次の Subgroup の開始で失わないようにする。

## 完了条件

- 上記の単独購読で Object 1 から開くストリームは `FIRST_OBJECT=1` で FIN する。別の購読で先頭が確定済みで、同じ Subgroup の配信対象の先頭だけを見送った購読では `FIRST_OBJECT=0` で RESET する。
- 同一 Group の別 Subgroup、Start Location より前の見送り、見送った Object の再送成功を区別し、ヘッダーと実際の終了方法をテストで確認する。
