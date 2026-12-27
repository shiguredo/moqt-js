# Subgroup の先頭を見送ったときの FIRST_OBJECT と終了方法を整合させる

- Created: 2026-12-27
- Completed: 2026-12-27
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
- 同じ Track の複数 PUBLISH subscription で Subgroup ID と Publisher Priority を一致させるため、Group ごとに確定した Subgroup を Track 共通に保持する。別 Group の受付で上書きせず、購読が確定値を使わなくなった時点で解放する。受付済みで未実行の送信も使用中として扱う。
- FIN で完了した Group は Track 全体で完了する。FIN は `endOfSubgroup`、`ObjectStatus.END_OF_GROUP`、Group の切り替え、`closeSubgroup()`、`done(TRACK_ENDED)` のすべてを対象とし、同じ Track の他の購読もその Group の Subgroup を継続したり新しい Subgroup を開いたりできない。FIN 完了時点で他の購読がその Group のストリームを開いている、または開こうとしている場合は、Group の終了処理が始まる前に受け付けられた送信を配信し切ってからその購読の省略履歴に従って FIN または RESET で閉じる。終了処理中の Group への送信は完了を待ち、FIN なら拒否して、RESET なら同じ Group へ送信できる。Group の終了処理が始まる前に受け付けられた他の購読の送信は、後から FIN が完了しても配信する。
- `REQUEST_UPDATE` 拒否による購読終了 (`UPDATE_FAILED`) と、`done(EXPIRED_AUTH_TOKEN)` による認可トークン期限切れの終了は、購読単位の早期終了である。Group 完了の FIN とせず、開いている Subgroup を RESET で閉じる。
- ストリームを開かずに終了した購読が確定させた値も解放する。閉じた Group の記録は 64 Group ごとのビット集合に格納し、1 Group に 1 Object を送る Track でも Set より領域を抑える。

## 完了条件

- 上記の単独購読と、全購読が同様に Object 0 を見送った場合は、Object 1 から Subgroup ID 1、`FIRST_OBJECT=1` で開き、FIN する。ストリーム作成前の見送りを一律に RESET とする単体テストと、`groupsWithOmissions` を使うプロパティテストの期待を修正する。
- 同じ `sendObject` で片方だけが Object 0 を受け付け、両方が Object 1 を送る場合は、どちらが呼び出し元でも Subgroup ID 0 と Publisher Priority を共有する。先頭から送った側は `FIRST_OBJECT=1` で FIN、先頭を見送った側は `FIRST_OBJECT=0` で RESET する。ただし後者の Start Location が Group 0 の Object 1 なら `FIRST_OBJECT=0` で FIN する。
- Object 0 を受け付けた後にキュー内で見送り、同じ Subgroup の Object 1 だけを送れば `FIRST_OBJECT=0` で RESET する。Object 0 を送り、見送った Object 1 も同じ Subgroup で再送に成功すれば FIN する。
- Group 0 の Subgroup 0 で Object 1 を見送り、Group 1 への切り替えで RESET が完了した後、Group 0 の Object 2 だけを新たに送ると、Subgroup ID 2、`FIRST_OBJECT=1` で FIN する。以上のヘッダーと実際の終了方法をテストで確認する。
- 別 Group の受付で確定値が上書きされても、受付済みで未オープンの Group の Subgroup を失わない。2 つの購読が同じ Group の途中から同じ Subgroup へ参加できる。
- Group の終了処理が始まる前に他の購読で受け付けられた Object は、FIN 後もその購読のストリームへ配信される。`endOfSubgroup`、`ObjectStatus.END_OF_GROUP`、`closeSubgroup()`、`done(TRACK_ENDED)` の FIN の後は、同じ Track のどの購読も同じ Group へ新たに送信できず、新しいストリームを開かない。ただし終了処理開始前に受け付けられた送信を配信するため、既存の購読が未オープンのストリームを開く場合はある。他の購読がその Group のストリームを開いている、または開こうとしている場合も、終了処理開始前に受け付けられた送信を配信した後に省略の有無に応じて FIN または RESET で閉じる。
- すべての購読が RESET で閉じた Group と、ストリームを開かずに終了した購読が確定させた Group の値は解放される。同じ Group を再訪すると、前の Subgroup ではなく新しい Object を先頭とする Subgroup を開く。
- `REQUEST_UPDATE` 拒否による購読終了 (`UPDATE_FAILED`) と、`done(EXPIRED_AUTH_TOKEN)` による終了は、対象購読の Subgroup を RESET で閉じ、同じ Track の他の購読が同じ Group へ送信し続けられる。他の購読の Group ストリームを FIN で閉じない。

## 解決方法

- 見送り履歴を Group ID と Subgroup ID の組で管理し、`requiresSubgroupReset` が閉じるストリームの Subgroup だけを参照するようにした。`FIRST_OBJECT` は Subgroup の先頭 Object と Object ID が一致するときだけ立て、先頭を見送った場合はその Object を欠落として RESET する。
- 同じ Track の公開済み購読で、Group ごとの Subgroup ID と Publisher Priority、終了した Group、終了処理中の Group を共有するようにした。受付済みで未実行の送信、未オープンのストリーム、開いているストリームが確定値を使っている間は解放しない。
- FIN で完了した Group は Track 全体で完了とする。FIN 完了時には他の購読の Group ストリームも、終了処理開始前に受け付けた送信を配信し切ってから、省略履歴に応じて FIN または RESET で閉じる。RESET の場合は同じ Group へ再送できる。
- 購読単位の早期終了 (`REQUEST_UPDATE` 拒否の `UPDATE_FAILED` と `done(EXPIRED_AUTH_TOKEN)`) は、Group 完了の FIN とせず、開いている Subgroup を RESET で閉じる。`done(TRACK_ENDED)` の FIN だけを Track 全体の完了として扱う。
- 終了待ちの送信、FIN 拒否時の状態、見送り送信、再 publish、閉じた Group の状態を購読ごとおよび Track 単位で解放する。終了した Group の記録は 64 Group ごとのビット集合で保持する。
- Group ID / Object ID / Publisher Priority の検証を、フィルタ評価と Subgroup の確定より前に移し、不正な送信が Track 共通の確定値を残さないようにした。
- 見送り、Track 共有、FIN / RESET、状態解放、再 publish、購読単位の早期終了を検証する単体テストとプロパティテストを追加し、公開文書と完了条件を更新した。`vp test run`（6497 件）、`vp check`、`vp exec tsc --noEmit`、`prek run` が成功した。
