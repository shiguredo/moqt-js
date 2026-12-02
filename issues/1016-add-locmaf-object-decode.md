# LOCMAF の Object デコードと canonical CMAF chunk 再構築を実装する

- Created: 2026-12-02
- Completed: {YYYY-MM-DD}
- Branch: feature/add-locmaf-object-decode
- Polished: 2026-12-02

## 目的

draft-einarsson-moq-locmaf-02 は、低遅延 CMAF の moof を delta 符号化して MOQT Object に載せ、受信側で CMAF chunk に復元する packaging である。LOCMAF は CMAF chunk の moof を圧縮するため、LOC では扱えない CENC の per-sample metadata、prft、emsg、uuid なども運べる。現行の moqt-js はメディアの packaging として LOC だけを実装しており、LOCMAF の Object を解析する codec が無い。LOCMAF の受信対応を始めるには、まず Object payload を要素列として解析し、full header / delta header を適用して CMAF chunk を再構築できる codec が必要である。canonical な再構築は §15 の golden-vector conformance に必要であり、再生経路は機能等価な別の CMAF でもよい (§16)。

## 現状

- `refs/moq/` の LOCMAF を -01 から -02 に更新した。-02 は packaging version 0.4 であり、catalog の `packagingMetadata` で `version=0.4` を通知する。`packagingMetadata` と `initRef` は locmaf track で必須である (§5)
- `refs/moq/draft-einarsson-moq-locmaf-02.txt` の Appendix A.1 によると、-02 で `mfhdSequenceNumber` (ID 18) と `mfhdSequenceNumberStep` (ID 20)、canonical な trun version 1、moof と mdat の間の box を rawBoxes で運ぶ規則が追加された
- `rg -n "locmaf|LOCMAF" src` は 0 件で、LOCMAF 用のモジュール・型・テストは無い
- `src/loc.ts` は draft-ietf-moq-loc-05 の LOC を実装する。Object payload は LOC Private Properties + LOC Payload として扱うが、LOCMAF の要素列・moof header・canonical 再構築は扱わない
- `src/varint.ts` の `encodeVarint` / `decodeVarint` は MOQT の vi64 を扱う。LOCMAF の `element_type` / `box_size` / `properties_length` / field ID / scalar value も vi64 である
- `src/error.ts` の `IncompleteDataError` / `ProtocolViolationError` は、長さ不足とプロトコル違反の表現に使える
- `src/msf/version.ts` の `MSF_PACKAGING_VALUES` は `locmaf` を受理しない。LOCMAF は §5 のとおり CMSF catalog の packaging 値であり、MSF の値集合には追加しない。`src/createMediaSubscriber.ts` は packaging を判別せず LOC の Property を前提に Object を復号する。catalog の受理と再生経路への接続は本 issue の対象外とする
- `src/` には ISO BMFF の `moov` / `trak` / `trex` / `tenc` / `elst` を解析するコードが無い。CMAF Header から canonical 再構築用の track 情報を取り出す処理も本 issue の対象外とする

## 設計方針

### モジュール構成

- `src/locmaf/` を追加し、`src/locmaf/index.ts` を公開の入口にする。`src/index.ts` では `LOC` と同じく `export * as LOCMAF from "./locmaf";` で公開する
- 解析 (`decodeObject`)、グループ状態 (`GroupState`)、canonical 再構築 (`reconstructCanonicalChunk`) を分ける。解析は副作用の無い関数とし、状態の更新は呼び出し側が明示的に行う。`GroupState` は Group ごとに 1 つ保持し、Group が変わったら新しい状態を使う
- `decodeObject` は `payload` / `GroupState` / `CmafTrackInfo` を、`reconstructCanonicalChunk` は実効値と `CmafTrackInfo` を入力に取る。`CmafTrackInfo` は single trak の `track_ID`、`hdlr` の handler type (映像か)、`elst` の有無、`mdhd.timescale`、`trex` の default 値 4 つ、`tenc` の保護情報 (少なくとも `default_isProtected` と `default_Per_Sample_IV_Size`) を持つ
- CMAF Header (ftyp / moov) の解析は本 issue の対象外とし、呼び出し側が解析済みの `CmafTrackInfo` を渡す。テストでは固定の `CmafTrackInfo` を使う
- LOC の Property ID と LOCMAF の field ID は別の名前空間である。LOCMAF の field ID は §10 Table 3 の値を持つ独立した定数として定義し、LOC の `LOCPropertyId` と混ぜない
- 公開する型と関数の JSDoc には、根拠となる draft 名・版・節番号、値の意味、将来の draft 改版で変更される可能性があることを書く

### Object の解析 (§7 / §8 / §9)

- `element_type` を vi64 で読み、1 = genBox、2 = locmafFullHeader、3 = locmafDeltaHeader、4 = rawBoxes として分岐する。rawBoxes は要素列の先頭にだけ現れ、単独で Object 全体を占める。要素列の走査中に rawBoxes が先頭以外で現れた場合は malformed とする (header を読んだ後のバイト列は mdat であり、rawBoxes として解釈しない)
- genBox は `box_size` で区切り、`box_name` 4 バイトと payload を読む。`box_size < 4` と `box_size > 0xFFFFFFFB` を拒否する。uuid の usertype は payload の先頭 16 バイトとして扱う
- header は `properties_length` で property block を区切り、その直後から Object の終端までを mdat とする。header を読んだ時点で要素列の走査を終え、残りを mdat として扱う (mdat を要素として再解釈しない)。要素列の走査中に header が現れずに Object が終わる場合、未知の `element_type` を読んだ場合は malformed とする。`genBox` が header の後ろにある Object や header が複数ある Object は、header 以降が mdat になるため受信側では検出できず、エンコーダ側の違反である
- rawBoxes は残りの全バイトを ISO BMFF box の連結として扱い、1 つ以上の box を含むこと、各 box の size が 8 以上であること (ISO の size escape 0 / 1 を拒否する)、合計が残りと一致することを検証する。空の rawBoxes は malformed とする

### full header / delta header (§7.2 / §7.3 / §7.4 / §10 / §11 / §12)

- property block は `(field_id, value)` の列として読む。偶数 ID は vi64 (full は絶対値、delta は zigzag の差分)、奇数 ID は length prefix 付き bytes とする。既知の奇数 ID のうち ID 9 (raw bytes) 以外は、length prefix の内側を vi64 の列として読む。ID 5 は full / delta とも zigzag、ID 27 は delta header 専用で常に unsigned、それ以外の vi64 list (ID 1 / 3 / 7 / 11 / 13 / 15) は full では unsigned、delta では各要素が zigzag の差分である。per-sample list の要素数は §10.3 / §12.1.1 に従い、`trunSampleCount` と `sencSubsampleCount` から決める (ID 27 は length prefix を使い切るまで unsigned vi64 を読む)。未知の ID は parity rule に従って読み飛ばす
- 同じ field ID の重複を拒否する。入力の field ID 順序は任意であり、受信側は任意の順序を受理する (§7.3 の MUST)。§15.9 の昇順は canonical な LOCMAF encoding (encode 側) の条件であり、本 issue の decode / canonical 再構築では順序を要求しない
- §7.3 の例外を実装する。ID 5 は full / delta とも zigzag、ID 9 は raw bytes、ID 27 は unsigned vi64 のリストである
- header kind の制約を実装する。ID 10 / 18 は full header だけ、ID 20 / 27 は delta header だけに現れる。違反は malformed とする。full header は ID 14 (`trunSampleCount`) と ID 10 (`tfdtBaseMediaDecodeTime`) を必ず持ち、欠落は malformed とする (§11.1)。delta header は ID 14 を変更時だけ持つ。ID 18 の値が 0xFFFFFFFF を超える場合も malformed とする (§10.1)
- CENC の field (ID 9 / 11 / 13 / 15 / 16) は、`CmafTrackInfo` が保護トラック (`tenc.default_isProtected = 1`) を示さない限り malformed とする (§10.4)
- delta header は直前の chunk (full または delta) が残した in-group 参照状態に差分を適用する。直近の full header はその状態の再アンカーであり、各 delta は直前の chunk の状態を更新する。§12.1.1 の list length の変化、§12.2 の `tfdtBaseMediaDecodeTime` の導出、§12.3 の `mfhdSequenceNumber` の導出を仕様どおりに扱う。`mfhdSequenceNumberStep` は符号付きで、差分適用後の step が `-2^31` から `2^31 - 1` の範囲を外れる場合は拒否する
- delta header の ID 27 (`deltaDeletedLocmafIDs`) は、delta を適用する前に参照状態から該当 field を削除し、既定値 (trex 由来または不在) に戻す (§12.4)
- 空の delta header (`properties_length == 0`) は有効であり、前の chunk の状態をそのまま使う (§12.5)
- full header は状態を置き換える。rawBoxes は状態を破棄し、その後の delta header を full header なしで拒否する。呼び出し側は解析に失敗した Object の状態を破棄し、その Group の次の full header または rawBoxes まで delta header を拒否する (§3 の gap と同じ扱い)。Group をまたいだ状態を持ち越さない

### canonical 再構築 (§15)

- `reconstructCanonicalChunk` は、解析済みの genBox 列、full / delta header を適用して得た実効値 (§15.1)、mdat、`CmafTrackInfo` から、§15.2 の順序で `genBox` 列 / `moof` / `mdat` を組み立てる。`styp` は genBox の一例であり、常に存在するとは限らない
- `moof` は `mfhd` と `traf` を含み、`traf` 内の box 順は `tfhd` / `tfdt` / `trun` / (CENC 時のみ) `saiz` / `saio` / `senc` である (§15.2)
- §15.3 の mfhd sequence number、§15.4 の tfhd、§15.5 の tfdt (version 1)、§15.6 の trun version と tr_flags、§15.6.1 のサンプルサイズ配置、§15.7 の data_offset と mdat header、§15.8 の CENC box の再計算を実装する。trun version は、負の composition time offset を持つ chunk、または edit list の無い映像 track で 1、それ以外で 0 とする (§15.6)
- §11.2 のサンプルサイズ導出を実装する。`trunSampleSizes` がある場合は n - 1 個の値と mdat 長から最後の sample size を導出し、無い場合は `tfhdDefaultSampleSize`、n = 1 の mdat 長、trex default、mdat 長 0 の順で決める (それでも決まらない場合は malformed)
- `trunSampleCount` = 0 の chunk (event-only track) は空の mdat を持ち、そのまま canonical 再構築できる (§14)
- rawBoxes Object は decode 結果として受信した box 列をそのまま返し、canonical 再構築の対象外とする (canonical form は受信バイト列と同一) (§9.4)
- mdat のサンプルデータは受信したバイト列をそのまま使う。再構築は同じ入力に対して常に同じバイト列を返す
- full header だけの Object でも canonical 再構築でき、delta header は直前の chunk の状態を適用した結果から再構築できるようにする

### エラーとテスト

- 解析と再構築のエラーは `ProtocolViolationError` を基本とし、どの要素・field ID で失敗したかをメッセージに含める。`decodeObject` は完全な Object payload を受け取るため、内部の `decodeVarint` が投げる `IncompleteDataError` は `decodeObject` の境界で `ProtocolViolationError` + `SessionErrorCode.MALFORMED_OBJECT` に変換し、外向けに漏らさない。再構築の失敗は、受信データの違反は `ProtocolViolationError(MALFORMED_OBJECT)`、ローカル API の誤用は専用の `Error` とする。エラー時にグループ状態を部分的に更新しない (状態の破棄は上記のとおり)
- テストは固定の `CmafTrackInfo` と固定のバイト列を使い、genBox / rawBoxes (空・size 8 未満の拒否を含む) / full header / delta header / 空の delta / 未知 ID の読み飛ばし / 重複 ID / header kind 違反 / full header の必須 field 欠落 / 保護なしトラックの CENC field / rawBoxes 後の delta 拒否 / `mfhdSequenceNumber` の導出と 32 ビット超過 / `mfhdSequenceNumberStep` の範囲 / list length の変化 / ID 27 の削除 / `tfdtBaseMediaDecodeTime` の導出 / サンプルサイズ導出 / canonical 再構築 (tfhd の canonical flags、tfdt version 1、trun version と CENC box) を検証する。テストのコメントには、どの仕様のどの規則を固定するかを日本語で書く
- 参照実装 `https://github.com/Eyevinn/locmaf` の conformance test vectors と golden files は、出典・ライセンス・取得時点の commit を確認したうえで fixture として取り込めるか判断する。取り込む場合も、外部ネットワークに依存せずテストできるようにする
- モックやスタブは使わない
- `CHANGES.md` は `CODEBASE.md` の「MOQT RFC ドラフト中の特別ルール」により変更しない

## 完了条件

- `src/locmaf/` が LOCMAF の Object payload と `CmafTrackInfo` を入力に取り、full header / delta header を適用して canonical CMAF chunk を再構築できる
- `LOCMAF` が `src/index.ts` から公開され、公開する型と関数の JSDoc に draft-einarsson-moq-locmaf-02 の節番号と将来変更される可能性が書かれている
- 固定ベクタで、genBox / rawBoxes / full header / delta header / 空の delta / 未知 ID の読み飛ばし / 重複 ID の拒否 / header kind 制約 / full header の必須 field / 保護なしトラックの CENC field 拒否 / rawBoxes 後の full header 必須 / `mfhdSequenceNumber` の導出と 32 ビット超過 / `mfhdSequenceNumberStep` の範囲 / list length の変化 / ID 27 の削除 / `tfdtBaseMediaDecodeTime` の導出 / サンプルサイズ導出 / canonical 再構築 (tfhd の canonical flags、tfdt version 1、trun version (負の CTO または edit list の無い映像 track で 1)、CENC box の再計算) を検証している
- 不正な入力 (長さ不足、`box_size < 4`、`properties_length` の超過、未知の要素型、先頭以外の rawBoxes、空の rawBoxes、size 8 未満の raw box、full header の必須 field 欠落、header kind 違反、保護なしトラックの CENC field、`mfhdSequenceNumber` の 32 ビット超過、`mfhdSequenceNumberStep` の範囲外) が、状態を壊さずにエラーになる
- 同一 Group 内での delta の連鎖適用と、Group をまたいだ状態の持ち越し禁止、full header / rawBoxes / 解析エラーによる状態の破棄がテストで固定されている
- `vp check` / `vp exec tsc --noEmit` / `vp test run` が通る
- `CHANGES.md` を変更していない

## 参照

- `refs/moq/draft-einarsson-moq-locmaf-02.txt` §5 (Catalog Signaling)、§6 (CMAF Header Delivery)、§7 (Object Encoding)、§8 (genBox)、§9 (rawBoxes)、§10 (Field Reference)、§11 (Full Chunk Encoding)、§12 (Delta Chunk Encoding)、§13 (DRM and Common Encryption)、§14 (Event-Only Tracks)、§15 (Canonical Reconstruction)、§16 (Consumption)、Appendix A.1 (Since -01)
- `refs/moq/draft-ietf-moq-transport-23.txt` §8.1 (vi64)
- `src/varint.ts` の `encodeVarint` / `decodeVarint`
- `src/loc.ts` (LOC の Object payload と公開 API の参考)
- `src/error.ts` の `IncompleteDataError` / `ProtocolViolationError`
- `https://github.com/Eyevinn/locmaf` (参照実装と conformance test vectors)

## 解決方法

{未着手}
