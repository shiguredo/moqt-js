# LOCMAF の Object デコードと canonical CMAF chunk 再構築を実装する

- Created: 2026-12-02
- Completed: {YYYY-MM-DD}
- Branch: feature/add-locmaf-object-decode
- Polished: {YYYY-MM-DD}

## 目的

draft-einarsson-moq-locmaf-02 は、低遅延 CMAF の moof を delta 符号化して MOQT Object に載せ、受信側で CMAF chunk に復元する packaging である。LOCMAF は CMAF chunk の moof を圧縮するため、LOC では扱えない CENC の per-sample metadata、prft、emsg、uuid なども運べる。現行の moqt-js は LOC だけを実装しており、LOCMAF の Object を解析する codec が無い。LOCMAF の受信対応を始めるには、まず Object payload を要素列として解析し、full header / delta header を適用して canonical CMAF chunk を再構築できる codec が必要である。

## 現状

- `refs/moq/` の LOCMAF を -01 から -02 に更新した。-02 は packaging version 0.4 であり、catalog の `packagingMetadata` で `version=0.4` を通知する。`packagingMetadata` と `initRef` は locmaf track で必須である (§5)
- `refs/moq/draft-einarsson-moq-locmaf-02.txt` の Appendix A.1 によると、-02 で `mfhdSequenceNumber` (ID 18) と `mfhdSequenceNumberStep` (ID 20)、canonical な trun version 1、moof と mdat の間の box を rawBoxes で運ぶ規則が追加された
- `rg -n "locmaf|LOCMAF" src` は 0 件で、LOCMAF 用のモジュール・型・テストは無い
- `src/loc.ts` は draft-ietf-moq-loc-05 の LOC を実装する。Object payload は LOC Private Properties + LOC Payload として扱うが、LOCMAF の要素列・moof header・canonical 再構築は扱わない
- `src/varint.ts` の `encodeVarint` / `decodeVarint` は MOQT の vi64 を扱う。LOCMAF の `element_type` / `box_size` / `properties_length` / field ID / scalar value も vi64 である
- `src/error.ts` の `IncompleteDataError` / `ProtocolViolationError` は、長さ不足とプロトコル違反の表現に使える
- `src/msf/version.ts` の `MSF_PACKAGING_VALUES` は `locmaf` を受理しない。`src/createMediaSubscriber.ts` は packaging を判別せず LOC の Property を前提に Object を復号する。catalog の受理と再生経路への接続は本 issue の対象外とする

## 設計方針

### モジュール構成

- `src/locmaf/` を追加し、`src/locmaf/index.ts` を公開の入口にする。`src/index.ts` では `LOC` と同じく `export * as LOCMAF from "./locmaf";` で公開する
- 解析 (`decodeObject`)、グループ状態 (`GroupState`)、canonical 再構築 (`reconstructCanonicalChunk`) を分ける。解析は副作用の無い関数とし、状態の更新は呼び出し側が明示的に行う
- LOC の Property ID と LOCMAF の field ID は別の名前空間である。LOCMAF の field ID は §10 Table 3 の値を持つ独立した定数として定義し、LOC の `LOCPropertyId` と混ぜない
- 公開する型と関数の JSDoc には、根拠となる draft 名・版・節番号と、値の意味を書く

### Object の解析 (§7 / §8 / §9)

- `element_type` を vi64 で読み、1 = genBox、2 = locmafFullHeader、3 = locmafDeltaHeader、4 = rawBoxes として分岐する。rawBoxes は Object の先頭にだけ現れ、単独で Object 全体を占める。それ以外の位置の 4 は malformed とする
- genBox は `box_size` で区切り、`box_name` 4 バイトと payload を読む。`box_size < 4` と `box_size > 0xFFFFFFFB` を拒否する。uuid の usertype は payload の先頭 16 バイトとして扱う
- header は `properties_length` で property block を区切り、その直後から Object の終端までを mdat とする。header が無い、複数ある、genBox が header の後ろにある、といった要素列の違反を拒否する
- rawBoxes は残りの全バイトを ISO BMFF box の連結として扱い、各 box の size が 0 / 1 でないことと、合計が残りと一致することを検証する

### full header / delta header (§7.2 / §7.3 / §7.4 / §10 / §11 / §12)

- property block は `(field_id, value)` の列として読む。偶数 ID は vi64 (full は絶対値、delta は zigzag の差分)、奇数 ID は length prefix 付き bytes とする。未知の ID は parity rule に従って読み飛ばす
- 同じ field ID の重複を拒否する。順序は任意だが、canonical 再構築では §15.9 の昇順に従う
- §7.3 の例外を実装する。ID 5 は full / delta とも zigzag、ID 9 は raw bytes、ID 27 は unsigned vi64 のリストである
- header kind の制約を実装する。ID 10 / 18 は full header だけ、ID 20 / 27 は delta header だけに現れる。違反は malformed とする
- delta header は直前の full header の状態に差分を適用する。§12.1.1 の list length の変化、§12.2 の `tfdtBaseMediaDecodeTime`、§12.3 の `mfhdSequenceNumber` の導出を仕様どおりに扱う。`mfhdSequenceNumberStep` は符号付きで、`-2^31` から `2^31 - 1` の範囲を外れる delta を拒否する
- full header は状態を置き換える。rawBoxes は状態を破棄し、その後の delta header を full header なしで拒否する。Group をまたいだ状態を持ち越さない

### canonical 再構築 (§15)

- `reconstructCanonicalChunk` は解析済みの header と mdat から、§15 の順序で `styp` / `moof` / `mdat` を組み立てる。`moof` は `mfhd` / `traf` (`tfhd` / `tfdt` / `trun` / `senc` / `saiz` / `saio`) を含む
- §15.3 の mfhd sequence number、§15.6 の trun version 1 (edit list の無い映像 track)、§15.7 の data_offset と mdat header、§15.8 の CENC box の再計算を実装する
- mdat のサンプルデータは受信したバイト列をそのまま使う。再構築は同じ入力に対して常に同じバイト列を返す
- full header だけの Object でも canonical 再構築でき、delta header は直前の状態を適用した結果から再構築できるようにする

### エラーとテスト

- 解析と再構築のエラーは `IncompleteDataError` / `ProtocolViolationError` に合わせ、どの要素・field ID で失敗したかをメッセージに含める。エラー時にグループ状態を部分的に更新しない
- テストは固定のバイト列を使い、genBox / rawBoxes / full header / delta header / 未知 ID の読み飛ばし / 重複 ID / header kind 違反 / rawBoxes 後の delta 拒否 / `mfhdSequenceNumber` の導出 / canonical 再構築 (trun version 1 と CENC box) を検証する。テストのコメントには、どの仕様のどの規則を固定するかを日本語で書く
- 参照実装 `https://github.com/Eyevinn/locmaf` の conformance test vectors と golden files は、出典・ライセンス・取得時点の commit を確認したうえで fixture として取り込めるか判断する。取り込む場合も、外部ネットワークに依存せずテストできるようにする
- モックやスタブは使わない
- `CHANGES.md` は `CODEBASE.md` の「MOQT RFC ドラフト中の特別ルール」により変更しない

## 完了条件

- `src/locmaf/` が LOCMAF の Object payload を解析し、full header / delta header を適用して canonical CMAF chunk を再構築できる
- `LOCMAF` が `src/index.ts` から公開され、公開する型と関数の JSDoc に draft-einarsson-moq-locmaf-02 の節番号が書かれている
- 固定ベクタで、genBox / rawBoxes / full header / delta header / 未知 ID の読み飛ばし / 重複 ID の拒否 / header kind 制約 / rawBoxes 後の full header 必須 / `mfhdSequenceNumber` の導出 / canonical trun version 1 / CENC box の再計算を検証している
- 不正な入力 (長さ不足、`box_size < 4`、`properties_length` の超過、未知の要素型、rawBoxes の位置違反、順序違反、範囲外の sequence number) が、状態を壊さずにエラーになる
- グループ状態をまたいだ delta の適用と、full header / rawBoxes による状態のリセットがテストで固定されている
- `vp check` / `vp exec tsc --noEmit` / `vp test run` が通る
- `CHANGES.md` を変更していない

## 参照

- `refs/moq/draft-einarsson-moq-locmaf-02.txt` §5 (Catalog Signaling)、§7 (Object Encoding)、§8 (genBox)、§9 (rawBoxes)、§10 (Field Reference)、§11 (Full Chunk Encoding)、§12 (Delta Chunk Encoding)、§13 (DRM and Common Encryption)、§15 (Canonical Reconstruction)、§16 (Consumption)、Appendix A.1 (Since -01)
- `refs/moq/draft-ietf-moq-transport-23.txt` §8.1 (vi64)
- `src/varint.ts` の `encodeVarint` / `decodeVarint`
- `src/loc.ts` (LOC の Object payload と公開 API の参考)
- `src/error.ts` の `IncompleteDataError` / `ProtocolViolationError`
- `https://github.com/Eyevinn/locmaf` (参照実装と conformance test vectors)

## 解決方法

{未着手}
