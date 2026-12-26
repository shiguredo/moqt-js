# COSE の同じ層で IV と Partial IV の併記やラベルの重複を拒否する

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-cose-header-validation
- Polished: {YYYY-MM-DD}

## 目的

RFC 9052 §3 / §3.1 / §9 に従い、COSE ヘッダーの入力形式によって競合するパラメーターを見逃さないようにする。同じ層に IV と Partial IV を両方置くことは禁止されており、同一のヘッダーマップ内ではラベルが一意でなければならない。

## 現状

- cose モジュールの `decodeCoseMessage` と `encodeCoseMessage` は、ラベル 5 (IV) と 6 (Partial IV) をともに unprotected に置いた `d28443a10126a20541010641024040` も、領域を分けた `d28446a20126054101a10641024040` も往復できる。いずれも構造検査用で、署名の検証は行っていない。
- バイト列からの復号では CBOR のマップ内重複が拒否される。一方、`decodeCoseMessageValue` に手で組み立てた `CborValue` を渡すと、unprotected 内にラベル 4 が 2 回あっても後の値が残る。

## 設計方針

- `CborValue` のヘッダーマップは、個々のパラメーターを格納して情報が失われる前に同一ラベルの重複を拒否する。整数と文字列のラベルは区別する。
- protected と unprotected を合わせて同じ層で 5 と 6 の存在を検査する。構造の復号と新たな符号化の両方で適用し、既存の領域間の同一ラベル検査と `crit` の検証を維持する。暗号処理やアルゴリズムは変更しない。

## 完了条件

- 5 と 6 が一方の領域にそろった場合も両領域に分かれた場合も拒否する。どちらか一方だけの場合は、この排他検査では拒否しない。
- 重複するマップをバイト列と `CborValue` の両経路で拒否する。正常な COSE_Sign1 と COSE_Mac0 の往復、未知の一意なラベルの保持もテストで確認する。
