# 実装状況

moqt-js が対応している仕様と、機能ごとの実装状況をまとめる。
API の契約は [高レベル API](HIGH_LEVEL_API.md)、[低レベル API](LOW_LEVEL_API.md)、
[MOQT Streaming Format](MSF.md) を正とする。

## Media over QUIC Transport

[draft-ietf-moq-transport-23](https://datatracker.ietf.org/doc/html/draft-ietf-moq-transport-23) の機能実装状況である。

draft-23 対応の実リレー（CI の `e2e-test` の relay ジョブ）との相互接続は、SUBSCRIBE / PUBLISH / FETCH / namespace 告知の経路を実ブラウザで確認している。publisher 側 SUBSCRIBE_TRACKS は、リレーが上流へ転送した要求を受理して PUBLISH を返すところまで確認済みであり、結果 PUBLISH での Object 配送はリレーが上流へ送る通常 SUBSCRIBE との組み合わせで未確認である（クライアント専用のため受信 SUBSCRIBE を処理しない）。

### MOQT URI

- `moqt://` スキーム
- Fragment Identifier

### Track Namespace

- 予約 namespace の送信拒否
  - 先頭フィールドが `.` で始まる Track Namespace (`.session` 含む) は publish / subscribe / fetch / trackStatus / subscribeNamespace / subscribeTracks / publishNamespace で送信前に拒否される
  - `.session` namespace と空 Track Name の組み合わせは DOES_NOT_EXIST 相当で拒否される
- 接続の前に送信できる Track Namespace かを検証する `validateTrackNamespaceForSend` を公開する (draft-ietf-moq-transport-23 §8.7 の 32 フィールド上限、各フィールド 1 バイト以上、4,096 バイト上限と、§2.4.3 / §6.5 の予約 namespace)
  - Full Track Name (Track Namespace と Track Name の合計) の 4,096 バイト上限は Track Name を含めて決まるため、Request の送信時に検証する

### Publisher

- PUBLISH メッセージ
- PUBLISH_DONE メッセージ (Stream Count 対応)
- PUBLISH_STATE_NOTIFY メッセージ (購読状態の変化の通知)
- Object Stream 送信 (Subgroup Header)
- Object Datagram 送信
- Datagram と Subgroup の混在送信
- Publisher Priority
- PAUSED パラメータ (購読の pause / resume)
- Track Properties
  - OBJECT_DELIVERY_TIMEOUT
  - SUBGROUP_DELIVERY_TIMEOUT
  - MAX_CACHE_DURATION
  - DEFAULT_PUBLISHER_PRIORITY
  - DEFAULT_PUBLISHER_GROUP_ORDER
  - DYNAMIC_GROUPS
- EXPIRES パラメータ

### Subscriber

- SUBSCRIBE メッセージ
- SUBSCRIBE_OK メッセージ
- REQUEST_UPDATE メッセージ
- サブスクリプションのキャンセル (双方向ストリームのクローズ)
- PUBLISH_DONE メッセージ (Status Code、Stream Count、Reason Phrase を `SubscribeCallbacks.end` で通知する)
- Object Stream 受信 (Subgroup Header)
- Object Datagram 受信
- Pending Subgroup Buffer
- FETCH メッセージ
- FETCH 成功応答 (REQUEST_OK。FETCH_OK は draft-ietf-moq-transport-23 §1.5 の別名。旧 Type 0x18 は予約値であり、受信すると未知型としてセッションを閉じる)
- Fetch Group Order (Ascending / Descending)
- Location Filter (0x00 None / 0x01 Relative Start / 0x02 Absolute Start / 0x03 Absolute Start, Group End / 0x04 Absolute Range / 0x05 Next Object。fetch() は 0x01 / 0x05 を送信前に拒否する)
- Range Filters (subscribe() / subscribeTracks() / fetch() / update() で送信可能。publisher は受信した Range Filter を送信 Object に適用する)
  - Subgroup Filter
  - Object ID Filter
  - Priority Filter
  - Object Property Filter
  - Track Property Filter (subscribeTracks() のみ)
- Subscriber Priority
- Group Order (Ascending / Descending)
- OBJECT_DELIVERY_TIMEOUT パラメータ
- SUBGROUP_DELIVERY_TIMEOUT パラメータ
- RENDEZVOUS_TIMEOUT パラメータ
- FILL_TIMEOUT パラメータ (Fetch)
- NEW_GROUP_REQUEST パラメータ
- LARGEST_OBJECT パラメータ (0x09。`Subscriber.largestLocation` として公開し、相対 Location Filter と Next Object の基準にする)
- FILL_PARAMETERS パラメータ (subscribe() の `fill` で live 手前の範囲を fill fetch する)
- INCLUDE_PROPERTIES パラメータ (subscribe() / subscribeTracks() / fetch() / trackStatus() で、応答の OK メッセージと SUBSCRIBE_TRACKS が生む PUBLISH に Track Properties を含めるかを指定する)
- TRACK_NAMESPACE_PREFIX パラメータ (namespace 系の REQUEST_UPDATE で購読する prefix を更新する)
- SUBSCRIBE_TRACKS_ID パラメータ (SUBSCRIBE_TRACKS の結果として送る PUBLISH に載せ、元の要求の Request ID を示す)

### コントロールメッセージ

- SETUP
  - AUTHORIZATION_TOKEN Setup Option (REGISTER / USE_VALUE)
  - MAX_AUTH_TOKEN_CACHE_SIZE Setup Option
  - MOQT_IMPLEMENTATION Setup Option
  - MAX_FILTER_RANGES Setup Option
  - MAX_REQUEST_UPDATES Setup Option
  - MAX_CONTROL_MESSAGE_SIZE Setup Option
  - WebTransport 利用時の AUTHORITY Setup Option / PATH Setup Option の受信拒否 (INVALID_AUTHORITY / INVALID_PATH)
- GOAWAY
  - Timeout 対応
  - リクエストストリーム上での受信
- REQUEST_OK (Track Properties 対応)
- REQUEST_ERROR
  - Retry Interval
  - REDIRECT Error Detail
  - REDIRECT / UNSUPPORTED_EXTENSION エラーコード
- PUBLISH_NAMESPACE
- NAMESPACE
- NAMESPACE_DONE
- PUBLISH_SKIPPED (subscriber としての受信と、publisher としての送信)
- SUBSCRIBE_NAMESPACE (Namespace 発見)
- SUBSCRIBE_TRACKS (subscriber としての送信と、publisher としての受理。受理した要求への PUBLISH 返却、REQUEST_UPDATE の処理、PUBLISH_SKIPPED の送信を含む)
- TRACK_STATUS
- Parameter Scope 検証 (draft-ietf-moq-transport-23 §9.19.1 の許可パラメータ集合に無い Message Parameter を INVALID_PARAMETER で拒否する)

### データストリーム

- Subgroup Header (FIRST_OBJECT bit 対応)
- Fetch Header
- Object Datagram
- PADDING Stream / Datagram (受信時破棄)
- Object Status (Normal / End of Group / End of Track)
- Object Properties
  - Prior Group ID Gap / Prior Object ID Gap / Immutable Properties
  - OBJECT_DELIVERY_TIMEOUT / SUBGROUP_DELIVERY_TIMEOUT
  - Key-Value-Pairs (Figure 4) の delta encoding
- GREASE

## Low Overhead Media Container

[draft-ietf-moq-loc-05](https://datatracker.ietf.org/doc/html/draft-ietf-moq-loc-05) の機能実装状況である。

### LOC Properties

- Timestamp
- Timescale
- Video Config
- Video Frame Marking
- Audio Config
- Audio Level
- Codec String

### LOC の公開 API

- `LOC` 名前空間として Properties と Object payload の encode / decode を公開する
  - `LOCPropertyId` と各 Property の encode / decode (`encodeVideoProperties` / `decodeAudioProperties` など)
  - Object payload の encode / decode (`encodeLocObjectPayload` / `decodeLocObjectPayload`)
  - Timescale / Video Config / Audio Config / Codec String は `PublishOptions` で Track Property としても広告できる (draft-ietf-moq-loc-05 §6.1 Table 1 の Scope: Track, Object)

CODEC_STRING Property の送信契約は [`PublishOptions.locCodecString`](LOW_LEVEL_API.md#codec_string-loc) を参照。

## MOQT Streaming Format

[draft-ietf-moq-msf-02](https://datatracker.ietf.org/doc/html/draft-ietf-moq-msf-02) の機能実装状況である。draft-01 の catalog は受理しない (互換性は維持しない)。

MSF-02 §5 は catalog の取得に Joining FETCH を MUST としているが、Joining FETCH は draft-ietf-moq-transport-23 §A.4 で fill fetch stream に置き換えられ、Joining variant が削除された (Since draft-ietf-moq-transport-19 の変更)。MSF-02 §5 の Joining FETCH は draft-23 に存在しないという不整合があるため、moqt-js は draft-23 を前提としてこの要件を draft-23 §3.4 の fill fetch stream (`FILL_PARAMETERS`) として解釈する。catalog の購読は FILL_PARAMETERS の Location Filter Relative Start (0x01) の `StartGroup=1` を載せた SUBSCRIBE で行い (§3.5 / §9.19.9)、明示 FETCH は送らない。catalog の fill は `video.initialFill` の有無にかかわらず要求する。購読で届いた catalog の Object は fill fetch stream との到着順を保証されないため fill が完了するまでバッファし、fill の Object を適用してから到着順に適用する。fill の失敗 (`fillError`、§3.4.1) と FIN (`fillEnd`) は購読を止めない。§3.4.1 は reset / cancel を購読に波及させず、明示 FETCH へのフォールバックを要求しないため、fill fetch のみを使う。

### Catalog

- Root
  - version (`draft-02`) / generatedAt / isComplete / tracks
  - publishTracks / initDataList (inline / track-property / object-property)
- Delta Update
  - deltaUpdate (operation 配列形式)
  - add / remove / clone / update
- Track
  - namespace / name / packaging / isLive
  - packaging: loc / mediatimeline / eventtimeline / moqlog / moqmetrics / catalog
  - role / label / lang / eventType
  - targetLatency / buffers / trackDuration / accessibleWindowTime
  - initRef / template / packagingMetadata (streamMapping)
  - parentName / parentNamespace
- Track Grouping
  - renderGroup / altGroup / depends (Track Name と renderGroup の両方) / keyframeSpacing
  - temporalId / spatialId
- Codec / Media
  - codec / mimeType
  - width / height / displayWidth / displayHeight
  - framerate / timescale / bitrate / avgBitrate
  - maxGopDuration / maxGroupDuration
  - samplerate / channelConfig
- Encryption / Auth
  - encryptionScheme / cipherSuite / keyId / trackBaseKey
  - authInfo / accessibility
- Publish Track
  - connectionURI
- 追跡 (Property)
  - PRIOR_GROUP_ID_GAP の送信 (`priorGroupIdGap` オプション)
  - MSF_COMPRESSION (0x78) の GZIP 圧縮 / 展開 (catalog は `catalogCompression` で送信し、購読側は自動展開する)
  - MSF_EVENT_TIMELINE_HEADER (0x7B) の購読側での解決

### Timeline

- Media Timeline
- Event Timeline
- Timeline の payload は無圧縮 JSON を前提とする。MSF_COMPRESSION (0x78) の GZIP 圧縮 / 展開は実装済みで、Track と Object の併用を拒否する

### MOQ Log / MOQ Metrics

MSF-02 §9.1 / §10.1 は payload の形式を companion draft に委ねているが、§9.1 の JSON 形式、§10.1 の参照節番号、§9.3 の Group と Object、§10.3 の Object 0 の契約は companion draft と一致しない。moqt-js は companion draft を正とし、Log は log-04 のバイナリ Log Record / 秒 Group、Metrics の catalog は metrics-03 §5.3、data Object は metrics-03 §5.4 のバイナリ Capture Info / Metric Value に従う。MSF-02 §9.2 / §10.2 の Track Namespace の field 構成と Track Name は companion draft と整合する。log-04 §6 / metrics-03 §6 は publishTracks の namespace を MOQT の `-` 区切り表現で示すが、moqt-js は MSF-02 §5.2.2 の `/` 区切りを使う。

- `MOQLOG` 名前空間として Log track の payload を公開する
  - 名前は [draft-jennings-moq-log-04](https://datatracker.ietf.org/doc/html/draft-jennings-moq-log-04) §4 / §5.1、publishTracks template は MSF-02 §5.1.5 / §5.2.2 の `/` 区切り
  - payload は log-04 §5.3 のバイナリ Log Record、Group は §5.2 の秒単位。MSF-02 §9.1 の JSON 形式と参照節は log-04 と一致せず、§9.3 は 62-bit マイクロ秒の Group ID を定めている
  - `LogRecord` / `LogAttribute` のエンコード / デコード (`encodeLogRecord` / `decodeLogRecord`) と、Group ID / Object ID / Prior Group ID Gap / 3 field の namespace / ASCII 数字の track name / publishTracks template の算出
- `MOQMETRICS` 名前空間として Metrics track の payload を公開する
  - 名前は [draft-jennings-moq-metrics-03](https://datatracker.ietf.org/doc/html/draft-jennings-moq-metrics-03) §4.1 / §5.1 / §5.2、publishTracks template は MSF-02 §5.1.5 / §5.2.2 の `/` 区切り
  - catalog は metrics-03 §5.3 の Header / Metric Description、data Object は metrics-03 §5.4 のバイナリ Capture Info / Metric Value。catalog の Group ID は catalog version、data の Group ID は Unix epoch ミリ秒で、Header の format Version とは別
  - MSF-02 §10.1 の参照節番号と §10.3 の Object 0 の timestamp / attributes は metrics-03 §5.3 / §5.4 と一致しない
  - `MetricsCatalogHeader` / `MetricDescription` と `MetricsCaptureInfo` / `MetricValue` のエンコード / デコード、`metricsGroupId` / `metricsCatalogGroupId` / `metricObjectId` / `metricsPriorGroupIdGap` / `metricsPriorObjectIdGap` / `metricsEndOfGroupObjectId` の算出
  - 利用者が Object 0 を先頭に Subgroup 0 の 1 本で送り、Datagram を使わない前提の helper を提供する。End of Group は最大の Metric Object ID + 1 を空 payload・properties なしで送る。3 field の namespace / ASCII 数字の track name / catalog Track Name / publishTracks template も算出する
  - Metric Index は 1 つの catalog version 内で resource 全体に一意で、data track ごとに振り直さない。新しい version では再割当できるが、Object ID filter を保つため可能な限り維持する

### URI / 認可

- MSF URI Fragment の `cat` を `SETUP` の Authorization Token として送出する
- `SETUP` に載せたトークンを catalog の `SUBSCRIBE` と `authInfo` を持つトラックの購読に付与する
- `SETUP` に載せたトークンを `PUBLISH` / `PUBLISH_NAMESPACE` に付与する

Fragment の解析と認可の契約は [MOQT Streaming Format](MSF.md)、
C4M の claim と認可の契約は [低レベル API](LOW_LEVEL_API.md) を参照。

## CMSF / LOCMAF

[draft-ietf-moq-cmsf-02](https://datatracker.ietf.org/doc/html/draft-ietf-moq-cmsf-02) と
[draft-einarsson-moq-locmaf-02](https://datatracker.ietf.org/doc/html/draft-einarsson-moq-locmaf-02)
の実装状況である。LOCMAF の配信と購読、CMAF Header の生成と解析、CENC の ClearKey 暗号化と復号を実装している。

### 対応済み

- CMSF catalog
  - `cmaf` / `locmaf` packaging の検証、encode / decode
  - `contentProtections` と track の `contentProtectionRefIDs` の検証。ClearKey の systemID は DASH-IF の Clear Key system ID を使う
  - `initDataList` の `inline` / `track-property` を検証し、`cmaf` の `object-property` と role に合わない `track-property` を拒否する
  - `emsg`、`maxGrpSapStartingType`、`maxObjSapStartingType`、`streamMapping`、SAP Type timeline の catalog 要件を検証する
  - SAP Type timeline の payload を検証してデコードする
  - `resolveCmsfTrackHeader` は `inline` または `track-property` の `initDataList` から CMAF Header を解決する
  - CMSF のフル catalog を購読する (`MediaSubscriberCatalog` = `Catalog | CmsfCatalog`)
- CMAF Header
  - sample entry から codec 設定と CENC の `schm` / `tenc` 既定値を解析する (`parseCmafPlaybackHeader`)
  - 映像の `avcC` / `hvcC`、音声の `esds` から WebCodecs の description を取り出す
  - 保護された `encv` / `enca` の `sinf` (`frma` / `schm` / `schi` / `tenc`) を解析する
  - `buildCmafHeader` の `protection` で `encv` / `enca` の `sinf` (`frma` / `schm` / `schi` / `tenc`) を生成する (`cenc`、`tenc.default_KID`、per-sample IV 長 8 / 16 バイト)
- LOCMAF Object
  - full header / delta header / rawBoxes の受信と canonical CMAF chunk の再構成
  - 高レベル API の再生処理は rawBoxes から音声・映像の sample を抽出しない。新たに受理した rawBoxes の Object ごとに `onError` で再生非対応を通知する。低レベル API は rawBoxes のバイト列を保持し、devtools の購読はこの通知を行わない
  - sample ごとの presentation time、duration、key/delta、CENC の per-sample IV と subsample map の抽出
  - per-sample IV を使う保護された track では sample に CENC 情報 (per-sample IV、subsample 暗号化では subsample map) を必須にし、LOCMAF の chunk に載せる
  - LOCMAF Publisher は sample の subsample map を VP9 の uncompressed header / AV1 の OBU / H.265 の NAL と slice header の解析から生成する。解析できない入力は、不正な CENC metadata を作らずエラーにする
  - subsample map の protected 長を 16 バイトの倍数へ揃える。AV1 は AV1 ISOBMFF Binding の要求、VP9 と H.265 は ISO/IEC 23001-7:2023 §9.5.1 の SHOULD に合わせる (FFmpeg の CENC 復号との互換性)
- 再生
  - 高レベル `createMediaSubscriber` と moqt-devtools の Subscriber が CMSF の `locmaf` track を購読し、音声と映像を WebCodecs で再生する
  - LOCMAF の共通メディア時刻を、音声と映像で共有するオフセットにより壁時計へ写して A/V 同期する
- ClearKey (CENC)
  - `cenc` scheme の full-sample / subsample 暗号化と復号を AES-128-CTR で行う
  - CMSF の `contentProtections` と `tenc.default_KID` を照合し、`clearKeys` の KID から content key を選ぶ
  - `ClearKeyMap` (KID は 32 桁の 16 進数または UUID、鍵は 32 桁の 16 進数) を公開する
  - moqt-devtools の Publisher は Connection Settings の ClearKey 節にある Publisher KID で選んだ KID と content key を使い、LOCMAF の音声 / 映像 track を `cenc` で暗号化する。映像は codec binding が要求する subsample 暗号化を行い、音声は full-sample 暗号化を行う。CMAF Header に `sinf` と `tenc.default_KID` を書き、catalog に ClearKey の `contentProtections` と track の `contentProtectionRefIDs` を載せる。KID を選ばない場合と Packaging が LOC の場合は暗号化しない
  - moqt-devtools の Subscriber は登録した複数 KID のうち、track の `tenc.default_KID` と catalog の `contentProtections` の `defaultKID` が一致する KID の content key を LOCMAF の復号に使う
  - content key はメモリ上だけで扱い、ログ、エラー、共有 URL に載せない。KID は CMSF catalog の `defaultKID` と CMAF Header の `tenc.default_KID` に載る公開情報であり、復号に使う KID のエラーには含まれることがある
  - moqt-devtools の ClearKey UI の Use sample ボタンは、空き行へテスト用の KID と content key を入れ、Publisher KID の選択もサンプルの KID に合わせる。サンプル値は公開のテスト用であり、本番の鍵には使わない
  - 16 バイトの per-sample IV では、LOCMAF の `saiz` の `aux_size` 上限 (255) から 1 sample あたり 39 subsample が上限になる。これを超える tile や slice を持つ映像は、不正な CENC metadata を送らずに処理を停止する
- 検証
  - CMAF Header の生成と解析、CENC 暗号化と復号、VP9 / AV1 / H.265 の subsample map 生成、CMSF catalog、LOCMAF sample 抽出、高レベル購読と moqt-devtools Subscriber / Publisher の単体テスト
  - moqt-devtools の ClearKey UI (行の追加と削除、Publisher KID の選択と解除、サンプル値の入力) の E2E テスト
  - 実リレー経由の moqt-devtools Subscriber LOCMAF 再生 E2E テスト (CI で実行)
  - 実リレー経由の VP9 / AV1 の ClearKey 保護 LOCMAF 配信と再生 E2E テスト (CI で実行)
  - H.265 の subsample 範囲は hvcC と NAL / slice header の単体テストで検証する。WebCodecs の HEVC encoder は実行環境に依存するため、実リレー経由の H.265 ClearKey 再生 E2E は行わない

### 未対応

- CENC の `cbcs` scheme (constant IV と pattern 暗号) の暗号化と復号
- ClearKey 以外の DRM
- ClearKey の `pssh` と `laURL` の生成 (moqt-devtools の Publisher は raw key を指定するクライアント向けに `refID`・`scheme`・`drmSystem.systemID`・`defaultKID` を生成し、`laURL` と `pssh` は生成しない。CMSF §5.4 の `laURL` と `pssh` の SHOULD を満たさない)
- 高レベル `createMediaPublisher` の LOCMAF ClearKey 暗号化オプション (暗号化は moqt-devtools の Publisher が内部の CENC 実装を直接利用する)
- `cmaf` packaging の購読再生
- SAP Type timeline の更新ルールの適用 (独立 timeline と増分更新)
- 高レベル LOCMAF 再生経路での `track-property` 型初期化データの解決
- 高レベル LOCMAF 再生経路の rawBoxes Object からの音声・映像の再生
- CMSF catalog の delta update と `catalogVariables` による変数置換
- LOCMAF の track を始点または終点とする track 切り替え

## C4M

[draft-ietf-moq-c4m-02](https://datatracker.ietf.org/doc/html/draft-ietf-moq-c4m-02) の CAT (Common Access Token) の実装状況である。
API の契約は [低レベル API](LOW_LEVEL_API.md) の C4M の節を参照。

### 対応済み

- `C4M` 名前空間の CBOR (RFC 8949) / COSE (RFC 9052) / CAT / JWK (RFC 7517) のコーデック
- CAT のデコード (`CatToken.decode` / `decodeCose`) と検証 (`CatToken.verify`)、発行 (`CatTokenBuilder`)
- ML-DSA-44 / ML-DSA-65 / ML-DSA-87 の COSE / JOSE アルゴリズムと AKP 鍵 (RFC 9964) の署名 / 検証
- `moqt` / `moqt-reval` / `catdpop` クレームの解釈と、action / namespace / track の認可 (`authorizeCatClaims`)
- `cnf` の ckt (key 5) / jkt (key 323) の保持と取り出し
- JWK のデコード / エンコードと、サムプリント (RFC 7638) の算出
- MSF URI Fragment の `cat` を `SETUP` の Authorization Token として送出

### 未対応

- DPoP proof の作成、送信、検証。`cnf` を持つトークンは、呼び出し側が DPoP proof を検証済みと明示した場合だけ認可する ([認可](LOW_LEVEL_API.md#未知の-raw-claim-と認可))
- 複合クレーム (`or` / `and` / `nor`、draft-ietf-moq-c4m-02 付録 A.6) の評価
- ckt (COSE Key Thumbprint、RFC 9679) の算出

### 制約

- `moqt` / `moqt-reval` の claim key は IANA 未割当のため、`C4mClaimLabels` で peer と事前に合意した値を明示する ([claim label](LOW_LEVEL_API.md#c4m-の-claim-label))
- ML-DSA の署名 / 検証は Web Crypto API の ML-DSA 実装に依存する。2026-12 時点では Chrome / Edge 155+ と Node 24.7 以降で動作し、Firefox と Safari では利用できない。c4m-devtools の ML-DSA の鍵生成も同じ制限を受ける
- C4M 01 の API (`CLAIM_MOQT` / `CLAIM_MOQT_REVAL` / `Confirmation.c4mDraftJwkThumbprint` など) は C4M 02 対応で削除または改名しており、後方互換の alias は無い
