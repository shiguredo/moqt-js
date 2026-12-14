# エンコーダー設定とコーデック対応判定、既定 Track Name を公開する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-codec-config-exports
- Polished: {YYYY-MM-DD}

## 目的

アプリの準備画面で「符号化できるコーデック」を出すには、moqt-js と同じエンコーダー設定を自前で組み立てて `isConfigSupported()` に問い合わせる必要がある。設定の表がずれると、選択肢として出したコーデックと実際の符号化が食い違う。既定の Track Name もアプリが複製しており、ライブラリの既定が変わると表示と実際の配信が食い違う。アプリが moqt-js と同じ設定、判定、既定名を公開 API から使えるようにする。

## 現状

- 映像と音声のエンコーダー設定を組み立てる `getVideoEncoderConfig` と `getAudioEncoderConfig` は内部にあり、パッケージから export されていない。catalog に載せる codec 文字列も同じ表から作る
- 対応判定は、内部の `isVideoDecoderConfigSupported` と `isAudioEncoderConfigSupported`、および音声の実符号化の確認 (`probeAudioEncoderConfig`) がある。`isConfigSupported` が対応と申告しても実際の符号化が失敗する組み合わせがあり、音声の publisher は実符号化まで確認する
- 映像エンコーダーの設定の対応を確かめる関数は内部にも無い。準備画面は `VideoEncoder.isConfigSupported` を自分で呼ぶしかない
- コーデックの種別は `VideoCodecType` と `AudioCodecType` の固定の集合で表され、どちらも公開されている
- `isCodecSupported` に相当する公開 API はない
- 既定の Track Name の定数 (`DEFAULT_AUDIO_TRACK_NAME` と `DEFAULT_VIDEO_TRACK_NAME`) は内部にあり、公開されていない。開発者向けツールは同じ値の定数を複製し、ライブラリと同じ値にすることをコメントで維持している
- 開発者向けツールは映像のエンコーダー設定の表も複製している

## 設計方針

- エンコーダー設定を組み立てる関数を公開する。`VideoPublishOptions` と `AudioPublishOptions` から設定を作れる形にし、フレームレート、サンプルレート、チャンネル数の既定値を省略できるようにする。戻り値は `isConfigSupported()` にそのまま渡せる設定と、catalog に載せる codec 文字列を含む
- 対応判定を公開する。設定の対応 (`isConfigSupported`) と、実際に符号化できることの確認を区別し、アプリがどちらを必要とするかを選べる結果型にする。結果には対応しない理由を含める
- 非対応の扱いを区別する。WebCodecs が無い環境、codec が非対応、設定は対応だが実際の符号化が失敗する場合を、アプリが取り違えない形にする
- 既定の Track Name の定数を公開する
- 公開する範囲は、アプリが準備画面を作るのに必要な設定、判定、定数に限る。worker の使い方や catalog の組み立てなど、内部の実装詳細は固定しない
- 開発者向けツールの複製を消し、公開 API を使うようにする。複製が残ると、公開 API が実際の設定を表していることを保証できない
- 対象外
  - デコーダーの設定を組み立てる関数の公開 (公開する関数の範囲を広げすぎない)
  - catalog の拡張
  - 変更履歴の更新 (MOQT の RFC ドラフト中の特別ルール)

## 完了条件

- 公開 API で映像と音声のエンコーダー設定を組み立てられ、`isConfigSupported()` に渡せる。catalog に載せる codec 文字列も同じ API から読める
- 公開 API で、設定の対応と実際の符号化の可否を区別して判定できる。非対応の理由が読める
- 既定の Track Name が公開され、開発者向けツールの複製がなくなる
- 対応判定の規則がテストで固定される (`supported` を省略する応答、reject する設定、WebCodecs が無い環境、実符号化の失敗)
- 組み立てた設定が、publisher が実際に符号化へ渡す設定と一致することがテストで固定される
- 追加したテストと既存のテストがすべて通る
- 公開ドキュメントが実装と一致する

## 参照

- WebCodecs の `VideoEncoder.isConfigSupported` と `AudioEncoder.isConfigSupported`
- 公開型 `VideoPublishOptions`、`AudioPublishOptions`

## 解決方法

{未着手}
