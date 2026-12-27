# COSE の同じ層で IV と Partial IV の併記やラベルの重複を拒否する

- Created: 2026-12-27
- Completed: 2026-12-27
- Branch: feature/fix-cose-header-validation
- Polished: 2026-12-27

## 目的

RFC 9052 §3 / §3.1 / §9 に従い、COSE ヘッダーの入力形式によって競合するパラメーターを見逃さないようにする。同じ層に IV と Partial IV を両方置くことは禁止されており、同一のヘッダーマップ内ではラベルが一意でなければならない。

## 現状

- cose モジュールの `decodeCoseMessage` は、ラベル 5 (IV) と 6 (Partial IV) をともに unprotected に置いた `d28443a10126a20541010641024040` も、領域を分けた `d28446a20126054101a10641024040` も受理する。`encodeCoseMessage` に `{ coseTag: false, cwtTag: false }` を指定すると元のバイト列に戻る。いずれも構造検査用で、署名の検証は行っていない。
- バイト列からの復号では CBOR のマップ内重複が拒否される。一方、`decodeCoseMessageValue` に手で組み立てた `CborValue` を渡すと、unprotected 内にラベル 4 が 2 回あっても受理し、返すメッセージには両方の項目が残る。`coseMessageHeader` で統合した `keyId` は後の値になる。

## 設計方針

- `decodeProtectedHeader` と `decodeUnprotectedHeader` は、個々のパラメーターを格納する前に同一マップ内のラベルの重複と整数ラベル 5 と 6 の併記を拒否する。整数と文字列のラベルは区別する。
- `encodeCoseHeader` も、専用フィールドと `raw` を合わせた出力マップを返す前に同じ検査を行う。
- メッセージの復号、`coseMessageHeader` でのヘッダー取得、`encodeCoseMessage` での符号化では、さらに protected と unprotected に分かれた 5 と 6 の併記を同じ層で拒否する。既存の領域間の同一ラベル検査と `crit` の検証を維持する。暗号処理やアルゴリズムは変更しない。

## 完了条件

- 5 と 6 が一方の領域にそろった場合も両領域に分かれた場合も拒否する。どちらか一方だけの場合は、この排他検査では拒否しない。
- 重複するマップをバイト列と `CborValue` の両経路で拒否する。ヘッダー単体の復号・符号化でも重複と併記を拒否する。
- 正常な COSE_Sign1 と COSE_Mac0 の往復、未知の一意なラベルの保持をテストで確認する。正常系のプロパティテストの生成器では、領域をまたぐ場合も含めて同じ層での 5 と 6 の併記を除き、片方だけの入力は残す。

## 解決方法

- `HEADER_IV` と `HEADER_PARTIAL_IV` を追加し、IV と Partial IV の併記を表す `ivAndPartialIvPresent` エラーコードを追加した。
- ヘッダーマップのラベル検証を `assertHeaderLabelConstraints` に集約した。`decodeProtectedHeader` と `decodeUnprotectedHeader` はパラメーターを格納する前に同じマップ内のラベル重複と整数ラベル 5 / 6 の併記を拒否し、整数ラベルとテキスト文字列ラベルを区別して判定する。
- `encodeCoseHeader` は専用フィールド、`raw`、`crit` を合わせた出力マップに同じ検査を適用する。
- `decodeMergedHeader` で protected / unprotected をまたぐ IV / Partial IV の併記を拒否し、メッセージ復号、`coseMessageHeader`、`encodeCoseMessage` のすべての経路で検証する。
- 正常系のプロパティテスト生成器で、protected / unprotected の各マップと領域をまたぐ IV / Partial IV の併記を除外し、片方だけの入力は残すようにした。
- バイト列と `CborValue` の重複拒否、ヘッダー単体の復号・符号化、メッセージの全経路、単独の IV / Partial IV の往復、整数ラベルとテキスト文字列ラベルの共存をテストで確認した。`vp test run`（6512 件）、`vp check`、`vp exec tsc --noEmit`、`prek run` が成功した。
