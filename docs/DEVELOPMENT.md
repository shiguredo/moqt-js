# 開発と検証

## 開発環境

Node.js 22.22.2 以降が必要である。Node.js の下限と package manager の指定は
[package.json](../package.json) を参照すること。CI では Node.js 22 / 24 / 26 を使う。
ビルドとテストには [Vite+](https://github.com/voidzero-dev/vite-plus) の `vp` コマンドを使う。

```bash
vp install
```

## ビルド

`vp install` は prepare スクリプトを通して `vp pack` を実行し、dist/ に index.js と
index.d.ts を生成する。ソースを変更した後は、次のコマンドでビルドし直す。

```bash
vp run build
vp run build:devtools
vp run build:examples
```

SDK のビルド先は dist/、DevTools は devtools/dist/、サンプルは examples/dist/ である。
開発サーバーは `vp run dev`、サンプルの開発サーバーは `vp run dev:examples` で起動する。

DevTools の Preact 変換は UI のソースに限定する。SDK の AudioWorklet に HMR のコードを
混ぜると、Worklet に無い API の呼び出しでプロセッサー登録前に失敗する。
通常のテストページに加え、DevTools のサーバー経由でも実プロセッサーの準備を検査する。

### git 依存として取り込む場合

git から取得したツリーには dist/ が含まれないため、消費側で prepare の実行を許可する。
許可が無い場合、配布物の生成前に import すると解決に失敗する。

pnpm の `allowBuilds` は、git 依存を単なるパッケージ名では許可しない。
解決された取得元または対応する repository URL の設定が必要である。
設定形式と対応バージョンは [pnpm の build 設定](https://github.com/pnpm/pnpm.io/blob/main/docs/settings/build.md#allowbuilds)
を参照すること。

npm を使う消費側でも、git の取得許可と依存スクリプトの実行許可を分けて確認する。
`allow-git` だけで prepare の実行まで許可したと扱わない。
対応する設定は [npm の config](https://docs.npmjs.com/cli/v12/using-npm/config) を参照すること。

## 整形、lint、型検査

```bash
vp check
```

E2E の型解決には SDK の dist/ が必要である。新しい checkout で解決に失敗した場合は、
先に `vp install` または `vp run build` を実行する。

## 単体テスト

```bash
vp test
vp run test:cov
```

新しい PBT は `@fast-check/vitest` の `test.prop` を使う。既存の `fast-check` と
`fc.assert` の試験も同じ生成と縮小の仕組みを使うため維持し、記法だけを目的に一括置換しない。
各試験内では記法を統一する。

## E2E テスト

初回は Playwright の Chromium をインストールする。

```bash
vp exec playwright install --with-deps chromium
```

| コマンド                     | 検証対象                                                 | 実リレー |
| ---------------------------- | -------------------------------------------------------- | -------- |
| `vp run e2e-test`            | DevTools、codec wrapper、再生などの Chromium 試験        | 不要     |
| `vp run e2e-test:production` | SDK の dist/ を使うアプリの production ビルドと実 Worker | 不要     |
| `vp run e2e-test:relay`      | 接続、配信、購読、FETCH、媒体の往復、production 経路     | 必要     |

Playwright の project は上の 3 つに加え、ブラウザー別の再生確認用に
`firefox-playout`、`webkit-playout`、`webkit`、`webkit-relay` がある。
`webkit` と `webkit-relay` は macOS の開発機で実行する。
`webkit-playout` は CI の専用 job でも実行する。

production の試験は、利用側 Vite で最小アプリをビルドし、Worker の参照先が自己完結して
実ブラウザーで初期化できることを確認する。

### 実リレーの設定

Playwright の設定は、リポジトリルートに .env があれば読み込む。
`TEST_MOQT_URI` が無ければ、実リレーの試験は skip する。
複数のリレーをまたぐ試験は `TEST_MOQT_URIS` (カンマ区切り) を使い、
2 本に満たない場合はその試験だけを skip する。
設定の形式は [.env.example](../.env.example) を参照すること。
CI は `secrets.TEST_MOQT_URI` と `secrets.TEST_MOQT_URIS` を環境変数として渡す。

CI の通常の実リレー試験は、1 worker を維持してテスト単位で 2 分割する。
各試行は最大 8 分、再試行を含めて 16 分、ジョブは準備を含め最大 20 分である。
`調査:` で始まる手動計測は通常の CI から除く。設定の正本は
[e2e-test.yml](../.github/workflows/e2e-test.yml) である。

### CI で失敗したときの診断情報

CI の e2e job が失敗したときは、Playwright が残した `test-results/` を artifact
`e2e-test-results-node22` として 7 日間保存する。失敗したテストの `trace.zip` と
`error-context.md` が入っている。artifact を取得して展開し、次のコマンドで trace を開ける。

```bash
vp exec playwright show-trace test-results/<テスト名>/trace.zip
```

実リレーの e2e-test は失敗時に 1 回だけ再実行する。診断情報は再実行で上書きされるため、
1 回目の結果を `e2e-relay-test-results-shard<N>-attempt1`、再実行の結果を
`e2e-relay-test-results-shard<N>-attempt2` として別々に保存する。relay project は
trace を記録しないため、artifact に含まれるのは `error-context.md` だけである。

### WebKit の確認

WebKit の確認は macOS の開発機で実行する。
音声の Web Audio 取り出し経路も、実際の WebKit で確認する。

```bash
vp exec playwright install webkit
vp exec playwright test --project=webkit
```

実リレーへ配信する経路も WebKit で確かめる場合は、接続先 (`TEST_MOQT_URI`) を設定して
`--project=webkit-relay` を実行する。この project も macOS の開発機だけで実行する
(CI の runner は WebKit に WebTransport と音声デバイスを持たない)。

```bash
vp exec playwright test --project=webkit-relay
```

### ブラウザー別の再生確認

出力のブラウザー間の違いは、専用の project を手動で実行して確認する。
Firefox は次のコマンドで実行する。CI では実行しない。

```bash
vp exec playwright install firefox
vp exec playwright test --project=firefox-playout
```

WebKit の出力確認は macOS の開発機で実行する。CI の `webkit-playout` job と同じコマンドである。

```bash
vp exec playwright install webkit
vp exec playwright test --project=webkit-playout
```

両 project はネイティブのリサンプラーとの一致を要求する 44.1 kHz の試験を除外する。
その比較は Chromium の `vp run e2e-test` で行う。

## DevTools の publisher の namespace 告知

DevTools の Publisher パネルの `PUBLISH_NAMESPACE` チェックボックス (Announce namespace) を
有効にすると、配信の開始時に catalog と映像・音声・event timeline の PUBLISH を終えた後で
`PUBLISH_NAMESPACE` を送り、relay の `REQUEST_OK` を待つ。既定は有効であり、Publisher パネルのチェックを外すと送らない。確立した告知は
停止時に `done()` で撤回する。接続に使う namespace が空のときは送らない (0 フィールドの
Track Namespace Prefix はすべての namespace に一致し (§2.4.2)、SUBSCRIBE_NAMESPACE では
0 フィールドが全 namespace を意味する (§4.2) ため)。

実リレーでの確認は [devtools-namespace-announcement.spec.ts](../tests/e2e/relay/devtools-namespace-announcement.spec.ts)
が行う。統計 API (`window.moqtDevTools.getPublisher()`) の `namespaceAnnouncement` が
`"active"` になることで告知の受理 (REQUEST_OK) を確かめ、別 Session の
`SUBSCRIBE_NAMESPACE` で `NAMESPACE` として観測できることを確かめる。relay が告知を
受理しても `NAMESPACE` を返さない実装はあり得るため、受理と発見は分けて assert する
(現行の relay は両方を通す)。告知した namespace は `SUBSCRIBE_TRACKS` のルーティング先にも
なる (draft-ietf-moq-transport-23 §7.7)。

この spec は `TEST_MOQT_URI` が必要なため、CI では `vp run e2e-test:relay` の一部として
実行する。

## 再生品質を測る場合

E2E の合格件数と実際の発話の品質は分けて評価する。
同じ入力の保存、出力時計、収録の採否、WebRTC との比較は
[再生の計測](PLAYOUT_MEASUREMENT.md) にまとめている。
波形のレート変換と欠落補間の回帰は E2E の `media-playout-resampling.spec.ts` と
`media-playout-low-pitch.spec.ts` が担い、`scripts/` は再現可能な計測に使う。
過去のテスト件数と監査結果は [調査記録](archive/README.md) に残す。
