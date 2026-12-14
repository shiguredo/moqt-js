# エンコーダー設定とコーデック対応判定、既定 Track Name を公開する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-codec-config-exports
- Polished: 2026-12-14

## 目的

アプリの準備画面で「符号化できるコーデック」を出すには、moqt-js と同じエンコーダー設定を自前で組み立てて `isConfigSupported()` に問い合わせる必要がある。設定の表がずれると、選択肢として出したコーデックと実際の符号化が食い違う。既定の Track Name もアプリが複製しており、ライブラリの既定が変わると表示と実際の配信が食い違う。アプリが moqt-js と同じ設定、判定、既定名を公開 API から使えるようにする。

## 現状

- 映像と音声のエンコーダー設定を組み立てる `getVideoEncoderConfig` と `getAudioEncoderConfig` は内部にあり、パッケージから export されていない。catalog に載せる codec 文字列も同じ表から作る
- 対応判定は、内部の `isVideoDecoderConfigSupported` (デコーダー用) と `isAudioEncoderConfigSupported`、および音声の実符号化の確認 (`probeAudioEncoderConfig`) がある。`isConfigSupported` が対応と申告しても実際の符号化が失敗する組み合わせがあり、音声の publisher は実符号化まで確認する
- 映像エンコーダーの設定の対応を確かめる関数は内部にも無い。準備画面は `VideoEncoder.isConfigSupported` を自分で呼ぶしかない
- コーデックの種別は `VideoCodecType` と `AudioCodecType` の固定の集合で表され、どちらも公開されている
- `isCodecSupported` に相当する公開 API はない
- 既定の Track Name の定数 (`DEFAULT_AUDIO_TRACK_NAME` と `DEFAULT_VIDEO_TRACK_NAME`) は内部にあり、公開されていない。開発者向けツールは同じ値の定数を複製し、ライブラリと同じ値にすることをコメントで維持している
- 開発者向けツールは映像のエンコーダー設定の表と catalog の codec 文字列の表も複製している
- publisher の映像の幅と高さは `VideoPublishOptions.width` / `height` を優先し、未指定なら `track.getSettings()`、それも無ければ 640x480 を使う。フレームレートは `VideoPublishOptions.framerate`、未指定なら既定値 30 を使い、`track.getSettings()` のフレームレートは読まない。音声は `AudioPublishOptions.sampleRate` / `channels` を要求値とし、取り出し経路が実際に流す形式で解決し直す。codec は options で固定される
- issue 1024 (open) は、映像の幅と高さの解決で `VideoPublishOptions.width` / `height` を優先したうえで、未指定の項目を `track.getSettings()` ではなく最初のフレームの visible 寸法から解決するように変える。issue 1035 (open) は、配信中のトラック差し替えで設定と catalog を更新する。どちらも実行中の設定を変え得る

## 設計方針

### エンコーダー設定の組み立て

- 公開関数 `buildVideoEncoderConfig(input: VideoEncoderConfigInput): VideoEncoderConfig` と `buildAudioEncoderConfig(input: AudioEncoderConfigInput): AudioEncoderConfig` を追加し、パッケージのルートから export する
- 入力の型は次のとおりとする
  - `VideoEncoderConfigInput`: `codec: VideoCodecType`、`width: number`、`height: number`、`bitrate: number`、`framerate?: number` (省略時 30)。`width` と `height` は呼び出し側が解決済みの値を渡す (publisher の `resolveVideoPublishSettings` が解決するのと同じ値。issue 1024 の実装後は、未指定の項目が最初のフレームの visible 寸法になる)
  - `AudioEncoderConfigInput`: `codec: AudioCodecType`、`bitrate: number`、`sampleRate?: number` (省略時 48000)、`channels?: number` (省略時 2)。`sampleRate` と `channels` は呼び出し側が解決済みの値を渡す (publisher の `withCapturedAudioFormat` が取り出し経路の実形式で解決するのと同じ値)
- 戻り値は WebCodecs の `VideoEncoder.configure()` / `AudioEncoder.configure()` と `isConfigSupported()` にそのまま渡せる設定とする。`config.codec` が catalog に載せる codec 文字列である (catalog の `codec` と同じ表から作る)
- 戻り値を包む専用の型は作らない。`config.codec` を読めば catalog の codec 文字列が得られる
- 値の範囲検証はビルダーでは追加しない (既存の `getVideoEncoderConfig` と `getAudioEncoderConfig` と同じ扱いとする)。フレームレートなどの値域の検証は公開オプション側の既存の規則と issue 0815 に従う
- publisher の設定解決 (`resolveVideoPublishSettings`、`withCapturedAudioFormat`、音声の実際の形式での解決) は公開ビルダーを使い、内部に別の表を持たない。これで「公開ビルダーが返す設定」と「publisher がエンコーダーへ渡す設定」が同じ関数から作られる
- 公開ビルダーは初期設定を作るためのもので、実行中の寸法追随 (issue 1024) やトラックの差し替え (issue 1035) による設定の変化には追随しない。アプリが準備画面で候補を出すときは、その時点で解決した寸法または選ばせた寸法を渡す
- issue 1024 への依存は置かない (`Deps-Open` なし)。公開ビルダーは解決済みの寸法を受け取るため、issue 1024 が寸法の解決元を変えてもビルダーの入出力は変わらない

### 対応判定

- 公開関数 `checkVideoEncoderConfigSupport(config: VideoEncoderConfig): Promise<EncoderSupportResult>` と `checkAudioEncoderConfigSupport(config: AudioEncoderConfig, options?: { probe?: boolean }): Promise<EncoderSupportResult>` を追加し、パッケージのルートから export する
- 結果型 `EncoderSupportResult` は次のフィールドを持つ
  - `support`: `"supported"` (設定に対応)、`"unsupported"` (非対応)、`"webcodecs-unavailable"` (`VideoEncoder` または `AudioEncoder` が無い環境)
  - `probed`: 実際の符号化の確認を行ったか
  - `encoded`: 実符号化の確認を行ったときの成否。`probed` が `false` の場合と `support` が `"supported"` でない場合は `null`
  - `reason`: `support` が `"unsupported"` か `"webcodecs-unavailable"` の理由、または実符号化に失敗した理由。成功時は `null`
- `support` の判定は既存の内部関数と同じ規則にする。`isConfigSupported` の応答の `supported` が明示的に `true` のときだけ `"supported"` とし、`false`、`supported` の省略、reject は `"unsupported"` とする。WebCodecs が無い環境は `"webcodecs-unavailable"` とし、非対応 codec と区別する
- 実符号化の確認は音声だけが持つ (`probeAudioEncoderConfig`)。`checkAudioEncoderConfigSupport` の `probe: true` で設定に対応した場合に実符号化を確認し、失敗したら `encoded: false` と `reason` を返す。`probe` の既定は `false` とし、設定の対応だけを確かめる用途と、実際に符号化できることまで確かめる用途を選べるようにする。映像は設定の対応の判定までとし、実符号化の確認は対象外とする
- reject する設定でも公開関数は reject させず、`support: "unsupported"` と `reason` を返す
- 既存の内部関数 (`isAudioEncoderConfigSupported`、`probeAudioEncoderConfig`) の規則を公開関数へ移すか委譲させ、`isVideoDecoderConfigSupported` は公開する判定関数と共通の内部実装 (応答の解釈と WebCodecs 不在の判別) を使う。デコーダーの対応判定は公開せず、規則を 2 か所に持たない

### 既定の Track Name

- `DEFAULT_AUDIO_TRACK_NAME` と `DEFAULT_VIDEO_TRACK_NAME` をパッケージのルートから export する。値は変えない

### 開発者向けツール

- 開発者向けツールの既定 Track Name の複製を消し、公開された定数を使う
- 開発者向けツールの映像のエンコーダー設定の表と catalog の codec 文字列の表の複製を消し、`buildVideoEncoderConfig` と `config.codec` を使う
- 開発者向けツールのエンコーダーの対応確認も、公開された判定関数を使う

### ドキュメント

- 高レベル API のドキュメントに「エンコーダー設定と対応判定」の節を追加し、公開する関数名と型、入力の既定値 (フレームレート 30、サンプルレート 48000、チャンネル数 2)、`config.codec` が catalog の codec 文字列であること、`EncoderSupportResult` の各フィールドと状態、`support` と `probed` / `encoded` の違い、実符号化の確認が音声のみであることを書く
- 既定の Track Name の定数と値を書く
- 公開ビルダーが運転中の寸法追随 (issue 1024) とトラック差し替え (issue 1035) を追随しないことを書く

### 対象外

- デコーダーの設定を組み立てる関数とデコーダーの対応判定の公開
- 映像の実符号化の確認
- catalog の拡張
- 変更履歴の更新 (MOQT の RFC ドラフト中の特別ルール)

## 完了条件

- 公開 API で映像と音声のエンコーダー設定を組み立てられ、`isConfigSupported()` に渡せる。`config.codec` が catalog に載せる codec 文字列と一致する
- 公開 API で、設定の対応と実際の符号化の可否を区別して判定できる。`support` が `"supported"` / `"unsupported"` / `"webcodecs-unavailable"` を区別し、非対応か実符号化失敗の理由が `reason` で読める
- 既定の Track Name が公開され、開発者向けツールの複製がなくなる
- 対応判定の規則がテストで固定される (`supported` を省略する応答、reject する設定、WebCodecs が無い環境、実符号化の失敗、音声の `probe: true` と `probe` 省略の違い、映像に実符号化の確認がないこと)
- 同じ解決済みの値から、公開ビルダーが返す設定と publisher がエンコーダーへ渡す設定が一致することがテストで固定される。publisher の設定解決が公開ビルダーを使っていることをテストで固定する
- 開発者向けツールから複製した定数と設定の表が消え、公開 API を使っていることがテストまたは型検査で固定される
- 追加したテストと既存のテストがすべて通る
- 高レベル API のドキュメントが実装と一致する

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- WebCodecs の `VideoEncoder.isConfigSupported` と `AudioEncoder.isConfigSupported` (仕様の一次資料は refs/ に無いため節番号は引用しない)
- 公開型 `VideoPublishOptions`、`AudioPublishOptions`、`VideoCodecType`、`AudioCodecType`
- シンボル: `getVideoEncoderConfig`、`getAudioEncoderConfig`、`isAudioEncoderConfigSupported`、`isVideoDecoderConfigSupported`、`probeAudioEncoderConfig`、`resolveVideoPublishSettings`、`withCapturedAudioFormat`、`DEFAULT_AUDIO_TRACK_NAME`、`DEFAULT_VIDEO_TRACK_NAME`
- issue 0815 (open。フレームレートの値域の検証)
- issue 1024 (open。映像の寸法を最初のフレームから解決する)
- issue 1035 (open。トラック差し替えで設定と catalog を更新する)
- issue 0860 (open。開発者向けツールの音声 codec 対応確認の規則)

## 解決方法

{未着手}
