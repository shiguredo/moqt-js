# 高レベル API から残りの ConnectOptions を透過する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-high-level-connect-options-remaining
- Polished: 2026-12-14

## 目的

会議とライブ視聴では回線の性質が大きく違う。会議は参加者ごとに短い制御メッセージを多くやりとりし、ライブ視聴は 1 本のセッションで長く受信し続ける。高レベル API の利用者は、制御メッセージの受信上限、認可トークンの Alias の扱い、未応答の REQUEST_UPDATE の上限、Range Filter の受信可否、実装名の通知、GREASE の注入を、配信や購読の開始前に決めたい。

低レベル API の `ConnectOptions` ではこれらを指定できるが、高レベル API の `MediaPublisherOptions` / `MediaSubscriberOptions` には入口がない。アプリは低レベル API へ降りるか、既定値のまま運用するしかない。

issue 0884 は接続のタイムアウトと受信バッファ上限を高レベル API へ通す。本 issue は 0884 が扱わない残りの 6 フィールドを扱う。

## 現状

- `ConnectOptions` へ写る接続フィールドは `serverCertificateHashes` / `authorizationToken` / `pendingSubgroup` の 3 つである。このほか、接続時にだけ効く `acceptSubscribeTracks` / `authorizeSubscribeTracks` がある
- `createMediaPublisher` / `createMediaSubscriber` はこの 3 つを `MediaConnectSettings` へ渡し、`connectMediaSession` が定義済みのフィールドだけを `ConnectOptions` へ写して `connect()` を呼ぶ
- `ConnectOptions` には次の 6 フィールドがあり、低レベル API では指定できる
  - `maxControlMessageSize` (SETUP Option 0x09): 自 endpoint が受信を許す制御メッセージの Message Length の上限 (バイト)。65535 以上を指定する。省略時は Option を送らず 65535 を使う
  - `maxAuthTokenCacheSize` (0x04): ピアが保持してよい Authorization Token Alias の最大バイト数。省略時は Option を送らず、既定値 0 (Alias 使用禁止) になる
  - `maxRequestUpdates` (0x08): リクエストストリームごとに未応答で許可する REQUEST_UPDATE の最大数。0 は無制限。省略時は Option を送らず、既定値 0 (無制限) になる
  - `maxFilterRanges` (0x06): ピアが購読や FETCH ごとに送信できる Range Filter の合計 Ranges 数。省略時は Option を送らず、既定値 0 になり、Range Filter を受信すると INVALID_FILTER で拒否する
  - `moqtImplementation` (0x07): 未指定なら `moqt-js/{version}` を送り、`false` なら送らず、文字列ならその値をそのまま送る
  - `grease`: true のとき SETUP に GREASE Setup Option を 1 つ追加する。低レベルの `ConnectOptions.grease` と同じく、publisher では PUBLISH の Track Property と Normal な Object / Datagram の Object Property にも GREASE Property を 1 つ追加する
- `maxControlMessageSize` の範囲と整数の検証は、`connect()` では接続を確立する前、`initialize()` を直接呼ぶ場合は制御ストリームを開く前に失敗する
- 公開ドキュメントの高レベル API のオプションに 6 フィールドは無い。低レベル API の `ConnectOptions` 型の JSDoc には 6 フィールドの説明があるが、公開ドキュメントの `ConnectOptions` 表には `maxControlMessageSize` / `moqtImplementation` / `grease` の 3 つしか載っておらず、`maxAuthTokenCacheSize` / `maxRequestUpdates` / `maxFilterRanges` は issue 0670 で不足として追跡されている

## 設計方針

- `MediaPublisherOptions` / `MediaSubscriberOptions` に 6 フィールドを optional で追加する。型は `ConnectOptions` の同名フィールドと同じ `number` / `string | false` / `boolean` にする
- `MediaConnectSettings` にも同じ 6 フィールドを optional で追加する
- `createMediaPublisher` / `createMediaSubscriber` の接続処理で、定義済みのフィールドだけを `MediaConnectSettings` へ渡す。`exactOptionalPropertyTypes` のため undefined を明示的に渡さない
- `connectMediaSession` で、定義済みのフィールドだけを `ConnectOptions` へ渡す。未指定のフィールドは `ConnectOptions` に載せない。これにより低レベルの既定値がそのまま使われ、高レベル側で既定値を複製しない
- 値の検証は低レベルの検証に委ね、高レベルで同じ検証を重複させない。`maxControlMessageSize` の範囲外の値は接続の失敗として `start()` から届く
- `moqtImplementation` は SETUP の送信だけに影響する。`grease` は低レベルの `ConnectOptions.grease` と同じく、SETUP の GREASE Setup Option と、publisher が送る PUBLISH の Track Property と Normal な Object / Datagram の Object Property に影響する。認可トークンの付与、`pendingSubgroup` の解決、msf fragment の扱いは変えない
- `connectMediaSession` の `ConnectOptions` の組み立てを純粋関数へ切り出す計画は issue 0688 が定義している (`connectBuildConnectOptions` と `connect.test.ts`)。0688 または 0884 が実装済みならその関数とテストに 6 フィールドを足し、いずれも未実装なら本 issue で同じ関数名・テストファイルで切り出して 6 フィールドを固定する。0884 の 4 フィールドを後から足せる形にする
- 公開ドキュメントの高レベル API のオプションに 6 フィールドを追記し、未指定時は低レベルの既定が使われることを書く。`grease` の Property 注入への影響も書く。低レベル API の `ConnectOptions` 表の不足 3 フィールドは issue 0670 の範囲とする
- 6 フィールドは接続専用オプションである。issue 1019 の注入用 API で入口から拒否する接続専用オプションの一覧と、issue 1020 の `MediaSubscriberPoolOptions` で各ピアへ渡さない接続専用オプションの一覧に、この 6 フィールド (と issue 0884 の 4 フィールド) を加える必要がある。それらの issue の実装時に同じ一覧を使う
- 変更履歴は MOQT のドラフト期間中の扱いに従い更新しない

## 完了条件

- 6 フィールドが `MediaPublisherOptions` / `MediaSubscriberOptions` から指定できる
- 指定した値が `MediaConnectSettings` と `ConnectOptions` を経由して SETUP の送信まで届く
- 未指定のフィールドは `ConnectOptions` に載らず、低レベルの既定値が使われる
- `maxControlMessageSize` に範囲外の値を指定すると、接続の確立前に `start()` が失敗する
- `grease` に true を指定すると、SETUP の GREASE Setup Option と、publisher が送る PUBLISH の Track Property と Normal な Object / Datagram の Object Property に GREASE Property が追加される
- `moqtImplementation` に `false` を指定すると MOQT_IMPLEMENTATION を送らず、文字列を指定するとその値が送られる
- 公開ドキュメントのオプション表に 6 フィールドと参照先がある
- `connectBuildConnectOptions` の 6 フィールドの写しと未指定除外を固定するテストと、既存の `openSession` 差し替えテストで `MediaPublisherOptions` / `MediaSubscriberOptions` からの写しを固定するテストがある
- 既存の検証 (型検査・lint・テスト) が通る

## 参照

- draft-ietf-moq-transport-23 §9.1.3 (MAX_AUTH_TOKEN_CACHE_SIZE) / §9.1.5 (MOQT IMPLEMENTATION) / §9.1.6 (MAX FILTER RANGES) / §9.1.7 (MAX REQUEST UPDATES) / §9.1.8 (MAX CONTROL MESSAGE SIZE) / §13 (Grease) / §15.5 (Resource Exhaustion)
- issue 0670 (低レベル API のドキュメントの不足)
- issue 0688 (接続オプションの組み立ての切り出しとテスト)
- issue 0884
- issue 1019 (Session の注入。接続専用オプションの扱い)
- issue 1020 (購読プール。接続専用オプションの扱い)

## 解決方法

{未着手}
