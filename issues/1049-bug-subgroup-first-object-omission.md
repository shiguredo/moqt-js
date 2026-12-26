# Subgroup の先頭を見送ったときの FIRST_OBJECT と終了方法を整合させる

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-subgroup-first-object-omission
- Polished: 2026-12-27

## 目的

draft-ietf-moq-transport-23 §2.2 / §11.3.1 の `FIRST_OBJECT` は元の Publisher がその Subgroup で発行した先頭を表す。§11.3.2 の FIN / RESET の判定にも同じ Subgroup の境界を使い、別の Subgroup の欠落を理由に完全なストリームを reset しない。

## 現状

- 開始位置の制約がない購読が 1 つだけのとき、pause 中に Group 0 の Object 0 を見送り、再開後に Object 1 を `endOfSubgroup: true` で送る。`PublisherImpl` は後者を Subgroup ID 1、先頭 Object ID 1 として扱う。一方、`getSubgroupOmissions` には Group 0 の Object 0 が残る。
- `recordCurrentSubgroup` は送信を受け付けたときに識別値を記録する。`recordOmittedSubgroupObject` と `recordWrittenSubgroupObject` は Group ごとに見送りを管理する。publish モジュールの `requiresSubgroupReset` は同じ Group に見送りが残っていれば、どの Subgroup のものかを問わず RESET と判定する。

## 設計方針

- 発行側の `resolveSubgroupForObject` の規則を維持する。同じ Group でその購読が使っている Subgroup、Track 共通の Subgroup の順に参照し、どちらもなければ Object ID を新しい Subgroup ID の候補とする。見送りだけでは先頭を確定せず、いずれかの購読が送信を受け付けた時点で先頭と Publisher Priority を確定する。
- `sendObject` は呼び出し元の購読を評価してから他の購読へ配信する。先頭候補を先に見送った購読でも、同じ呼び出しで他の購読がその候補を受け付ければ、その Subgroup の先頭の不足として扱う。全購読が未確定の候補を見送った場合は、次に別の Object から始まる Subgroup の不足に数えない。
- 送信受付後にキュー内で pause やフィルターの変更により見送った場合は、ヘッダー送信前でも当該 Object の送信先として確定した Subgroup に記録する。開いているストリームの値に補正した場合はその値を使う。
- 見送りは購読ごとに Group ID と Subgroup ID で区別し、同じ Subgroup で同じ Object の書き込みに成功したときだけ取り消す。Start Location より前の Object は不足に数えない。`requiresSubgroupReset` は閉じるストリームの履歴を参照し、次の Subgroup の開始や `markClosed` で失わないようにする。別途 `omittedObjects` が立っている場合の RESET は維持する。

## 完了条件

- 上記の単独購読と、全購読が同様に Object 0 を見送った場合は、Object 1 から Subgroup ID 1、`FIRST_OBJECT=1` で開き、FIN する。ストリーム作成前の見送りを一律に RESET とする単体テストと、`groupsWithOmissions` を使うプロパティテストの期待を修正する。
- 同じ `sendObject` で片方だけが Object 0 を受け付け、両方が Object 1 を送る場合は、どちらが呼び出し元でも Subgroup ID 0 と Publisher Priority を共有する。先頭から送った側は `FIRST_OBJECT=1` で FIN、先頭を見送った側は `FIRST_OBJECT=0` で RESET する。ただし後者の Start Location が Group 0 の Object 1 なら `FIRST_OBJECT=0` で FIN する。
- Object 0 を受け付けた後にキュー内で見送り、同じ Subgroup の Object 1 だけを送れば `FIRST_OBJECT=0` で RESET する。Object 0 を送り、見送った Object 1 も同じ Subgroup で再送に成功すれば FIN する。
- Group 0 の Subgroup 0 で Object 1 を見送り、Group 1 への切り替えで RESET が完了した後、Group 0 の Object 2 だけを新たに送ると、Subgroup ID 2、`FIRST_OBJECT=1` で FIN する。以上のヘッダーと実際の終了方法をテストで確認する。
