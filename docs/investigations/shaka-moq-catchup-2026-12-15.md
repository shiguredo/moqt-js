# Shaka Player 最新版の MOQT / MSF 実装キャッチアップ

- 調査日: 2026-12-15
- 固定 commit: `8977120326a36c5751e244a4e80b2ad977e5a249` (`v5.3.7-main-29-g897712032`)
- 前回の固定 commit: `ef7e1bf63845df228665af0f93a77667fb84f8b0` (`v5.3.6-main-13-gef7e1bf63`)
- 確認した upstream main: `07278e0577a40c96b0b48d41c79d807d7e33a700` (2026-12-15)
- 調査方法: `README.md`、`docs/tutorials/moq.md`、`lib/msf`、`externs`、テスト、commit 差分、GitHub API の upstream 差分を読んだ。再生による実測はしていない。shaka-player と moqt-js のコードは変更していない
- shaka-player 側のパスはリポジトリルートからの相対パスとし、行番号は固定 commit 時点のものとする

## 結論

- 前回の固定 commit から固定 commit の間に MOQT / MSF の実装へ入った変更は 3 件である
  - `d29e2a8c8` (PR #11042): MSF draft-02 の catalog に対応
  - `1aaca764a` (PR #11086): `manifest.msf.catalogTrackName` を追加
  - `361e9d698` (PR #11120): LOCMAF を draft-02 (version 0.4) に対応
- 固定 commit から upstream main までは 12 commit 進んでいるが、`lib/msf` と MSF のドキュメントに変更は無い。2026-12-15 時点の最新の MOQT 実装は固定 commit と同じである
- Shaka Player の MOQT は受信と再生に限定した実装である。MOQT draft-18 / 20 / 21 / 22 / 23 を交渉し、MSF draft-01 / draft-02 の catalog、LOC / LOCMAF 0.4 / CMAF / MPEG-2 TS、media timeline / event timeline、SCTE-35、広告クリエイティブ シグナリング、CMSF の DRM を扱う
- 最新リリースの v5.3.7 (2026-12-04) は v5.3.x ブランチ由来で、draft-23 と今回の 3 変更を含まない。最新の MOQT 実装は main の experimental build にあり、5.4.0 のリリース PR (#10760) が 2026-12-15 時点で open である。moqt-devtools が使う固定 commit は main 由来なので、今回の 3 変更を含む
- 再生に使ううえでの主な制限は、VOD 非対応、catalog 更新の未適用、property 渡し初期化データの一部未対応、namespace 自動発見の未配線、datagram 受信の未実装である (3 章)

## 1. 前回の固定 commit からの変更

前回の固定 commit `ef7e1bf` から `8977120` の間に、MOQT transport の変更は無い。MSF に関係する変更は次の 3 件である。

| commit      | PR                                                                 | 日付       | 内容                                    |
| ----------- | ------------------------------------------------------------------ | ---------- | --------------------------------------- |
| `d29e2a8c8` | [#11042](https://github.com/shaka-project/shaka-player/pull/11042) | 2026-11-25 | MSF draft-02 の catalog に対応          |
| `1aaca764a` | [#11086](https://github.com/shaka-project/shaka-player/pull/11086) | 2026-11-27 | `manifest.msf.catalogTrackName` を追加  |
| `361e9d698` | [#11120](https://github.com/shaka-project/shaka-player/pull/11120) | 2026-12-07 | LOCMAF を draft-02 (version 0.4) に対応 |

### 1.1 MSF draft-02 の catalog に対応

draft-01 の catalog も読み続けつつ、draft-02 で追加された次の 4 点を扱えるようにした変更である。

1. `depends` の Number を renderGroup として解決する。文字列は従来どおり track name として扱い、`renderGroup` が一致する track のうち自分自身を除いた名前を返す。該当 track が無い renderGroup は警告を出して読み飛ばす。media timeline と event timeline の両方がこの解決結果を使う (`lib/msf/msf_parser.js:2420-2443`、`lib/msf/msf_parser.js:925-927`、`lib/msf/msf_parser.js:1028-1030`)。
2. `initDataList` の `type` を区別する。`inline` (または `type` なし) だけを Base64 として復号し、`track-property` と `object-property` は `data` を property type として扱って復号しない。これにより、property type の文字列を初期化データとして track に渡すことを防いでいる (`lib/msf/msf_parser.js:853-866`)。
3. LOC の Video Config (0x0D) を Track Property から読む。Object Property の Video Config が優先され、無ければ Track Property のものを Group の先頭 Object (Frame Marking があればそれ) の前に付ける。parameter set をキーフレームの前に復元する用途である (`lib/msf/loc_parser.js:133-197`、`lib/msf/loc_parser.js:217-230`、`lib/msf/loc_parser.js:248-252`)。
4. GZIP の展開結果を 16 MiB に制限する。上限を超えた payload は読み捨ててエラーにする (`lib/msf/compression.js:123-146`、`lib/msf/compression.js:185`)。

この変更は draft-02 の catalog 全体を厳密に検証するものではない。property で運ばれる初期化データのうち、Shaka が Object から復元するのは LOC の Video Config だけである。CMAF と LOCMAF の初期化データが `track-property` または `object-property` で運ばれる場合、catalog からも Object からも初期化データが得られず、該当 track はスキップされる (3.2 節)。

### 1.2 `catalogTrackName` 設定の追加

`manifest.msf.catalogTrackName` で、各 namespace で購読する catalog の Track Name を指定できるようにした。既定値は MSF が要求する `catalog` であり、既存の挙動は変わらない。`catalog_svta` のような別名の catalog を置く publisher 向けの設定である (`externs/shaka/player.js:1748-1755`、`lib/util/player_configuration.js:171-178`、`lib/msf/msf_parser.js:513-516`)。

### 1.3 LOCMAF を draft-02 (version 0.4) に対応

LOCMAF の読み方を draft-02 に合わせた変更である。

- LOCMAF の version を track の `packagingMetadata` の `version` キーから読む。対応するのは `0.4` だけで、値が無い track や別の値の track はスキップする。`locmafVersion` フィールドは使わない (`lib/msf/packaging/locmaf.js:60-74`、`lib/msf/packaging/locmaf.js:218`、`lib/msf/msf_utils.js:86-108`)。
- `mfhd` の sequence number を再構成する。
  - full header は `mfhdSequenceNumber` (ID 18) を絶対値として持つ。full header に step がある場合は拒否する (`lib/msf/locmaf_parser.js:414-422`)。
  - delta header は `mfhdSequenceNumberStep` (ID 20) を現在値に加算する。delta header に絶対値がある場合は拒否する。step が 32 bit の範囲を超える場合も拒否する (`lib/msf/locmaf_parser.js:452-454`、`lib/msf/locmaf_parser.js:494-504`)。
  - 加算結果は 32 bit で wrap する。絶対値が 32 bit を超える場合は拒否する。フィールド ID は 18 と 20 である (`lib/msf/locmaf_parser.js:1329-1330`)。
- edit list を持たない映像 track の `trun` は、sample の composition offset がすべて非負でも version 1 にする。version 0 と version 1 の混在を避けるためである (`lib/msf/locmaf_parser.js:944-952`、`lib/msf/packaging/locmaf.js:176-205`)。

## 2. 2026-12-15 時点の実装の全体像

Shaka Player の MOQT は `application/msf` の manifest parser として組み込まれている。`player.load(uri, null, 'application/msf')` で読み込み、再生専用の経路だけを持つ。

### 2.1 層

- `shaka.msf.MSFParser`: `shaka.extern.ManifestParser` の実装。namespace の決定、catalog の購読と解釈、track ごとの購読、segment の生成、timeline の適用、DVR の availability window、シーク時の再購読、ABR 向けの帯域サンプル通知を行う (`lib/msf/msf_parser.js:42-51`)。
- `shaka.msf.MSFTransport`: WebTransport 接続、サブプロトコルによる draft 交渉、dialect の選択、session への委譲を行う。接続では `allowPooling: false` と `congestionControl: 'low-latency'` を指定し、`fingerprintUri` があれば `serverCertificateHashes` で証明書を固定する (`lib/msf/msf_transport.js:18-33`、`lib/msf/msf_transport.js:86-97`)。
- `shaka.msf.DialectRegistry` と `lib/msf/drafts/draft18`: draft-18 を基底に、draft-20 / 21 / 22 / 23 が message writer を差し替える。セッションは制御用の単方向ストリームの組、リクエストごとの双方向ストリーム、Object の単方向ストリームを扱う (`lib/msf/dialect_registry.js:20-36`、`lib/msf/drafts/draft18/session.js:21-43`)。
- `shaka.msf.PackagingRegistry`: packaging が自分自身を登録する。track ごとに packaging のインスタンスを作り、対応しない `packaging` の track はスキップして残りを再生する (`lib/msf/packaging/registry.js:19-35`、`lib/msf/packaging/registry.js:69-79`)。
- `shaka.msf.CatalogStore`: catalog track の Object 0 の完全な catalog と、同じ Group の以降の delta を適用して現在の catalog を組み立てる。Object の到達順が前後しても、Location の順に適用できるものを溜めて処理する (`lib/msf/catalog_store.js:14-33`)。
- `shaka.msf.MediaTimeline` と `shaka.msf.EventTimeline`、`shaka.msf.JoinGate`: timing の対応付け、event の配置、subscription と fill fetch の到着順の調整を担当する。

### 2.2 対応範囲

| 項目                   | 2026-12-15 時点                                                                                                                                       |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| MOQT transport         | draft-18 / 20 / 21 / 22 / 23。subprotocol は `moqt-NN`                                                                                                |
| draft 交渉             | `AUTO` は 23 → 22 → 21 → 20 → 18 の順に提示する。サーバーが subprotocol を返さず 2 つ以上提示していた場合は、新しい順に 1 つずつ接続を試す            |
| MSF catalog            | draft-01 と draft-02 を読む。`version` は `draft-NN` と `1` を受理する                                                                                |
| MSF packaging          | `cmaf`、`chunk-per-object`、`loc`、`locmaf` (0.4)、`mpeg2ts` (`unmodified-program` / `per-program` / `unmodified-multiplex`)                          |
| MSF metadata packaging | `mediatimeline`、`eventtimeline`                                                                                                                      |
| 圧縮                   | `MSF_COMPRESSION` (0x78) の GZIP を catalog / media timeline / event timeline の Track Property と Object Property で受信する。展開結果は 16 MiB まで |
| Timeline               | media timeline (明示 track と `template`)、event timeline (SCTE-35、広告クリエイティブ シグナリング)                                                  |
| DRM                    | CMSF の `contentProtections` を既存の DRM 経路へ渡す (Widevine / PlayReady / FairPlay / WisePlay / ClearKey)                                          |
| ライブ / VOD           | ライブのみ。`isLive` が false の presentation は `MSF_VOD_CONTENT_NOT_SUPPORTED` で失敗する (`lib/msf/msf_parser.js:336-343`)                         |
| catalog 更新           | 受信して store で追跡するが、再生には最初の完全な catalog だけを使う (`lib/msf/msf_parser.js:583-588`)                                                |
| 配信側                 | 無し (publisher の実装は無い)                                                                                                                         |
| datagram               | 受信経路が無い (3.4 節)                                                                                                                               |

### 2.3 設定

`manifest.msf` で設定できる項目は次の 6 つである (`externs/shaka/player.js:1729-1785`、`lib/util/player_configuration.js:171-178`)。

| 項目                  | 既定値      | 内容                                                                               |
| --------------------- | ----------- | ---------------------------------------------------------------------------------- |
| `fingerprintUri`      | `''`        | 自己署名証明書の SHA-256 fingerprint を取得する URL                                |
| `namespaces`          | `[]`        | catalog を購読する namespace。空なら `PUBLISH_NAMESPACE` を待つ経路に入る (3.3 節) |
| `catalogTrackName`    | `'catalog'` | catalog の Track Name                                                              |
| `authorizationToken`  | `''`        | SETUP の AUTHORIZATION TOKEN (Alias Type は USE_VALUE = 0x03)                      |
| `version`             | `AUTO`      | 交渉する MOQT draft の指定                                                         |
| `catalogPreprocessor` | no-op       | catalog を解析した直後に呼ばれるコールバック                                       |

## 3. 現行実装の制限と注意点

### 3.1 カタログ更新は再生に反映されない

catalog track の購読は続き、`CatalogStore` は完全な catalog と delta を適用して最新の catalog を保持する。
しかし `MSFParser` は最初の完全な catalog を受け取った後、それ以降の catalog Object を
`MSF catalog updates are not supported yet` と警告して無視する (`lib/msf/msf_parser.js:583-588`)。
再生中に track の追加・削除・属性変更が起きても、ページを読み直すまで Shaka の再生構成は変わらない。
`README.md:232-234` も catalog 更新を未対応としている。

### 3.2 property 渡しの初期化データは LOC の Video Config だけを復元する

MSF-02 の `initDataList` は `inline`、`track-property`、`object-property` の 3 種類を持つ。
Shaka は catalog から Base64 を復号するのを `inline` と `type` 省略の場合に限定し、
property 型の `data` は property type として扱う (`lib/msf/msf_parser.js:853-866`)。

Object から初期化データを読む実装は LOC parser の Video Config (0x0D) だけであり、
Track Property と Object Property のどちらも扱う (`lib/msf/loc_parser.js:133-197`、`lib/msf/loc_parser.js:217-230`)。
CMAF と LOCMAF の初期化データが `track-property` または `object-property` で運ばれる catalog では、
初期化データが得られないため該当 track がスキップされる。LOC の Audio Config (0x0F) を読む経路も無い。

### 3.3 namespace の自動発見は配線されていないように見える

`manifest.msf.namespaces` が空のとき、`MSFParser` は `listenForAnnouncements_()` で
`PUBLISH_NAMESPACE` のコールバックを登録し、catalog の購読を待つ
(`lib/msf/msf_parser.js:270-277`、`lib/msf/msf_parser.js:460-483`)。
一方で `lib/msf/drafts/draft18/session.js` の制御ストリーム処理は GOAWAY 以外のメッセージを無視し
(`lib/msf/drafts/draft18/session.js:1089-1109`)、`publishNamespaceCallbacks_` を呼び出す箇所が無い
(`lib/msf/drafts/draft18/session.js:993-998` は登録だけ)。`SUBSCRIBE_NAMESPACE` を送る呼び出しも無い。

このため、コードを読む限り、`namespaces` を空にすると catalog が届かず 10 秒後の
`MSF_CATALOG_TIMEOUT` になる (`lib/msf/msf_parser.js:312-333`)。実行による確認はしていない。
moqt-js の devtools の Shaka Player ページが 1 つの Track Namespace を必須としているのは、
この現状と整合する (`devtools/src/shaka-player/app.tsx:286-289`)。

### 3.4 そのほかの制限

- datagram: `lib/msf` に WebTransport の datagram を受信する処理は無い。Shaka は Subgroup stream と Fetch stream から Object を受け取る。moqt-js の devtools の注記も datagram の音声は再生できないとしている (`devtools/src/shaka-player/app.tsx:293-296`)。
- 圧縮: 対応する `MSF_COMPRESSION` は GZIP だけである。GZIP 以外の値は `MSF_UNSUPPORTED_COMPRESSION` になる (`lib/msf/compression.js:70-90`)。catalog で非対応の compression が見つかった場合は catalog 自体が使えず、timeline の場合はその track だけ購読をやめて再生を続ける。
- MPEG-2 TS: `mpeg2tsMode` が `es-packets` の track は未対応でスキップする (`lib/msf/packaging/mpeg2ts.js:59-64`)。
- catalog の version 検証: `CatalogStore.checkVersion_` は `draft-NN` 形式であれば数字を問わず受理し、`1` も受理する (`lib/msf/catalog_store.js:386-404`)。理解できない version を拒否するという MSF の MUST に対して、実装は緩い。
- ドキュメント: `README.md:218` の対応一覧は MSF draft-1 のままで、draft-02 対応が反映されていない。`docs/tutorials/moq.md` は draft-02 の `depends` や LOCMAF 0.4 を説明しているが、namespace 自動発見については実際のセッション実装と食い違っている (3.3 節)。

## 4. moqt-js との対比

moqt-js は MOQT draft-23 のみ、MSF draft-02 のみ、LOC draft-05、C4M draft-02 を実装し、Publisher と Subscriber の両方を持つ。重なる範囲では次のとおりである。

| 項目                  | Shaka Player (固定 commit)                                     | moqt-js                                                                     |
| --------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------- |
| MOQT transport        | draft-18 / 20 / 21 / 22 / 23 を交渉                            | draft-23 のみ (`README.md`)                                                 |
| MSF catalog           | draft-01 / draft-02 を読む。`draft-NN` と `1` を広く受理       | draft-02 のみ。`draft-01` と `1` は拒否 (`src/msf/version.ts`)              |
| catalog 更新          | 受信するが再生には最初の完全な catalog だけを使う              | full catalog の置換と delta 適用を処理する (`src/createMediaSubscriber.ts`) |
| catalog の Track Name | `manifest.msf.catalogTrackName` で変更可能。既定 `catalog`     | `CATALOG_TRACK_NAME = 'catalog'` で固定                                     |
| メディア packaging    | `cmaf` / `chunk-per-object` / `loc` / `locmaf` 0.4 / `mpeg2ts` | LOC (`packaging: 'loc'`)                                                    |
| metadata packaging    | `mediatimeline` / `eventtimeline`                              | `mediatimeline` / `eventtimeline` / `moqlog` / `moqmetrics` / `catalog`     |
| 役割                  | 受信と再生のみ                                                 | Publisher と Subscriber                                                     |

moqt-js の Publisher は LOC の Audio Config と Video Config を Object Property で送り、
`initDataList` には `object-property` のエントリを載せる
(`src/createMediaPublisher.ts:128-139`、`src/createMediaPublisher.ts:2054-2072`)。
Shaka の LOC parser は Object Property の Video Config を以前から読み、
今回の変更で Track Property の Video Config も読むようになった。
moqt-js の draft-23 / MSF-02 / LOC の配信は Shaka の対応範囲に入っており、
今回の固定 commit 更新で moqt-js 側に追加の対応は要らない。

ただし次の点は Shaka 側に合わせる必要がある。

- moqt-js の Subscriber は catalog 更新を適用できるが、Shaka は適用しない。track の追加・変更が catalog に載っても、Shaka で新しい構成を見るには読み込み直しが要る。
- Shaka の LOCMAF 0.4、MPEG-2 TS、CMAF は moqt-js がまだ配信しない packaging である。今回の 3 変更はこれらの packaging を広げるものなので、LOC のみの moqt-js には直接関係しない。
- Shaka は `namespace` を明示しないと catalog を取得できない。moqt-js の Publisher を使う場合も、購読側で namespace を明示する必要がある。

固定 commit を更新する commit (`42b033db`) で moqt-devtools の同梱ビルドも新しくなっている。devtools は `namespaces` を明示し、`catalogTrackName` を使わない設定なので、今回の 3 変更に合わせた devtools 側の追加変更は不要である。`catalogTrackName` を使う配信を試す場合は、devtools の Shaka Player ページに設定を足す必要がある。

## 5. 参照

### Shaka Player

- 変更 commit: `d29e2a8c8`、`1aaca764a`、`361e9d698`
- 固定 commit の更新: `42b033db` (moqt-js)
- 対応一覧: `README.md:214-236`
- 利用手順: `docs/tutorials/moq.md`
- 実装: `lib/msf/msf_parser.js`、`lib/msf/msf_transport.js`、`lib/msf/catalog_store.js`、`lib/msf/dialect_registry.js`、`lib/msf/drafts/draft18/session.js`、`lib/msf/packaging/`、`lib/msf/loc_parser.js`、`lib/msf/locmaf_parser.js`
- 設定: `externs/shaka/player.js:1729-1785`、`lib/util/player_configuration.js:171-178`
- テスト: `test/msf/msf_parser_unit.js`、`test/msf/loc_parser_unit.js`、`test/msf/locmaf_parser_unit.js`、`test/msf/locmaf_packaging_unit.js`、`test/msf/compression_unit.js`

### moqt-js

- `README.md:30-56`
- `docs/MSF.md`
- `src/msf/version.ts:14-36`
- `src/createMediaPublisher.ts:128-139`、`src/createMediaPublisher.ts:2054-2072`
- `src/createMediaSubscriber.ts:469-500`
