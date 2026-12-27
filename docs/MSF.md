# MOQT Streaming Format (MSF)

MOQT Streaming Format (MSF) は、Media Over QUIC Transport (MOQT) 上で
メディアコンテンツを配信するためのストリーミングフォーマットである。
フィールド定義・ワイヤ形式・手順の詳細は正本を参照すること。本ドキュメントは
moqt-js からの入口のみを示す。

## 仕様参照

- 正本: [`refs/moq/draft-ietf-moq-msf-02.txt`](../refs/moq/draft-ietf-moq-msf-02.txt)
- 公開版: [draft-ietf-moq-msf-02](https://datatracker.ietf.org/doc/html/draft-ietf-moq-msf-02)
- LOC: [draft-ietf-moq-loc-05](https://datatracker.ietf.org/doc/html/draft-ietf-moq-loc-05)

## draft-23 前提

MSF-02 §5 は catalog の取得に SUBSCRIBE + Joining FETCH (offset = 0) を MUST としているが、Joining FETCH は draft-ietf-moq-transport-23 §A.4 で fill fetch stream に置き換えられ、Joining variant が削除された (Since draft-ietf-moq-transport-19 の変更)。MSF-02 §5 の Joining FETCH は draft-23 に存在しないという不整合があるため、moqt-js は draft-23 §3.4 の fill fetch stream (`FILL_PARAMETERS` §9.19.15) として解釈する。catalog の取得は 1 つの SUBSCRIBE で行い、`FILL_PARAMETERS` の Location Filter には Relative Start (0x01) の `StartGroup=1` を載せる。これは §3.5 の「現在の Group で join する」パターンであり、§9.19.9 のとおり fill の開始位置が現行 Group の先頭 Object になる。購読の Location Filter は Next Object (0x05) であり、現行 Group の先頭から Largest Object までが fill fetch stream で、それ以降が live で届く (重複しない)。catalog の fill は `video.initialFill` の有無にかかわらず要求する。

catalog の取得には fill fetch だけを使い、明示 FETCH は送らない。fill fetch stream で届いた Object と購読で届いた Object は別ストリームで到着順を保証されないため、購読で届いた Object は fill が完了するまでバッファし、fill の Object を適用してから到着順に適用する。fill の完了は FIN (`fillEnd`) か reset (`fillError`) で通知され、どちらも購読を止めない (§3.4.1)。§3.4.1 は reset / cancel を購読に波及させず、明示 FETCH へのフォールバックを要求しないため、fill の失敗・終了後も fill fetch のみを使い、バッファした live をドレインする。LARGEST_OBJECT が無い場合は fill fetch stream が開かれないため、購読で届いた catalog で解決する。受信タイムアウトまでに完全な catalog が届かなければ `start()` は失敗する。

## log / metrics の payload 契約

MSF 本文 §9.1 / §10.1 は log / metrics の payload 形式を companion draft
([draft-jennings-moq-log-04](https://datatracker.ietf.org/doc/html/draft-jennings-moq-log-04) /
[draft-jennings-moq-metrics-03](https://datatracker.ietf.org/doc/html/draft-jennings-moq-metrics-03))
に委ねるが、§9.3 / §10.3 はマイクロ秒 Group や Object 0 の timestamp など独自の契約も定めており、
両者は一致しない。moqt-js は **companion draft を正** とし、MSF 本文の独自契約には合わせない。
理由は、相互接続では companion draft の実装どうしが一致する方が実用的であり、MSF 本文の記述が
参照先の版とずれているためである。実装の詳細は [実装状況](IMPLEMENTATION_STATUS.md) を参照する。

## moqt-js での公開 API

- 高レベル: [`createMediaPublisher`](HIGH_LEVEL_API.md) / [`createMediaSubscriber`](HIGH_LEVEL_API.md)
- URI fragment の `cat`（Base64 でエンコードされた C4M トークン）を `SETUP` の `AUTHORIZATION TOKEN` として送る: [`connect()`](LOW_LEVEL_API.md)（`src/msf/c4mAuthorization.ts`）
- msf fragment の track-identifier（MSF namespace-name）を解析して Track Namespace、Track Name、parameter を取り出す（draft-ietf-moq-msf-02 §11.1）: `parseMsfFragmentValue` / `MsfFragmentValue`（`src/msf/fragment.ts`）
- MSF fragment の parameter を catalog の変数として取り出し、`%name%` を置換する: `catalogVariablesFromFragment` / `resolveCatalogVariables`（`src/msf/fragment.ts` / `src/msf/variables.ts`）
- `SETUP` に載せたトークンを、catalog の `SUBSCRIBE` と `authInfo` を持つトラックの `SUBSCRIBE` / `REQUEST_UPDATE` へ付与する（draft-ietf-moq-msf-02 §11.5.3）: [`createMediaSubscriber`](HIGH_LEVEL_API.md)（catalog の fill fetch stream は購読の認可を継承する）
- `SETUP` に載せたトークンを `PUBLISH` / `PUBLISH_NAMESPACE` へ付与する（draft-ietf-moq-msf-02 §11.5.3）: [`createMediaPublisher`](HIGH_LEVEL_API.md) / [`connect()`](LOW_LEVEL_API.md)
- Catalog（主要エントリポイント）: `encodeCatalog` / `encodeCatalogDelta` / `decodeCatalogMessage` / `applyCatalogDelta` / `createCatalog` / `createCompleteCatalog` / `MSF_VERSION` / `CATALOG_TRACK_NAME`（`src/msf/`）
- Authorization Info（§5.2.42）: `catalogAuthInfoForSetupToken` が、SETUP の Authorization Token が C4M のトークン (CAT) のときに track に載せる `authInfo` (`{"cat": "%cat%"}`) を返す（`src/msf/authInfo.ts`）
- Timeline（いずれも同期関数）: `encodeMediaTimeline` / `decodeMediaTimeline` / `encodeEventTimeline` / `decodeEventTimeline`（`src/msf/`）
- Timeline encode/decode は無圧縮 JSON を前提とする。MSF_COMPRESSION (0x78) の GZIP 圧縮 / 展開は `compressGzip` / `decompressGzip` / `decompressObjectPayload` として実装済みで、Track と Object の併用は拒否する
- catalog の送受信は MSF_COMPRESSION に対応する。配信側は `catalogCompression: "gzip"` で catalog の Object を圧縮して 0x78 を載せ、購読側は Track / Object property を見て展開してから適用する。展開後のサイズは §13.7 に従って `DEFAULT_MAX_DECOMPRESSED_BYTES` で制限する
- draft-01 以前の Catalog wire 形式および Timeline 圧縮オプションとは非互換 (draft-01 の catalog は受理しない)
- 実装状況の詳細は [実装状況](IMPLEMENTATION_STATUS.md#moqt-streaming-format) を参照

## 関連ドキュメント

- [高レベル API](HIGH_LEVEL_API.md)
- [実装状況](IMPLEMENTATION_STATUS.md#moqt-streaming-format)
