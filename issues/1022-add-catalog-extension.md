# catalog にアプリ独自の Track とフィールドを載せられるようにする

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-catalog-extension
- Polished: {YYYY-MM-DD}

## 目的

表示名のような小さな状態は catalog に載せられるため、catalog を拡張できれば制御専用の Track を減らせる。アプリ独自のフィールドと追加の Track を catalog に載せ、購読側がそれを読めるようにする。

## 現状

- `MediaPublisher.getCatalog()` と `MediaSubscriber.catalog` で catalog を読めるが、catalog の生成は音声と映像、および publisher の catalog 系オプション (`targetLatency` / `renderGroup` / `altGroup` / `keyframeSpacing` / `catalogCompression`) から行う。任意の Track や独自フィールドを載せる入口はない
- catalog の組み立ては音声と映像の 2 つの Track に固定され、`label` / `depends` / `initRef` などを高レベルから指定できない。`CatalogTrack` の `label` は低レベル型にだけある
- 音声と映像の初期化データは `initDataList` のエントリと `initRef` を publisher が自動で宣言する。任意の Track が初期化データを持つ場合に宣言する入口はない
- catalog の検証は未知フィールドを拒否しない。root と track の未知フィールドは「解析器は理解できないフィールドを無視する MUST」に従って保持され、変数置換と再符号化のために残る
- 受信した catalog の `Catalog` 型は既知のフィールドだけを持ち、独自フィールドは型で読めない (実行時には保持されている)
- 高レベル publisher は catalog の delta を送らず、Group の先頭 Object 1 つとして catalog 全体を送る。既定 30 秒間隔で同じ catalog を送り直し、`isComplete` は送らない
- catalog の組み立てが通る公開関数 `createCatalog` は、既知の root フィールドだけを写す

## 設計方針

- `MediaPublisherOptions` に `catalogTracks?: readonly CatalogTrackExtension[]`、`catalogFields?: Readonly<Record<string, unknown>>`、`catalogInitData?: readonly InitDataEntry[]` を追加する
- `CatalogTrackExtension` は追加する Track の `name` / `role` / `label` / `depends` / `codec` など `CatalogTrack` の既知フィールドと、`fields?: Readonly<Record<string, unknown>>` による独自フィールドを持つ
- 音声と映像にも `label` を指定できるようにする (`AudioPublishOptions.label` / `VideoPublishOptions.label`)。catalog の Track は音声、映像、追加 Track の順に並べる
- `catalogFields` は root レベルの独自フィールドとして載せる。既知の root フィールド (`version` / `tracks` / `generatedAt` / `isComplete` / `publishTracks` / `initDataList`) と同じ名前は入口で拒否し、ライブラリが管理する値を上書きさせない。値は JSON にできる値に限り、それ以外は生成時に拒否する
- `catalogInitData` は publisher が自動で宣言する音声と映像のエントリに追加する。追加 Track が `initRef` を持つ場合に使う。id の重複は生成時に拒否する
- 拡張を含む catalog は `createCatalog` を通さずに組み立て、送信の直前に catalog の検証を通す。`createCatalog` は既知の root フィールドだけを写すため、独自フィールドが落ちる
- delta は送らない。追加 Track と独自フィールドも catalog 全体の Object 1 つに載せ、既存の送り直しと同じ間隔で送る。`catalogCompression` を指定した場合は従来どおり符号化の出力を圧縮する
- 追加 Track は catalog への宣言だけを行い、その Track の publish は行わない。実際に publish する場合は任意の Track の公開 API (issue 1021) を併用し、`name` が一致するときに同じ Track を指す。両者の整合の検証は行わない
- 購読側は `MediaSubscriber.customCatalogFields` と `MediaSubscriberCallbacks.onCatalogFields` で独自フィールドを読めるようにする。型は `Readonly<Record<string, unknown>>` とし、JSON の値であることを公開ドキュメントに書く。root と track のどちらの独自フィールドも含め、track のものは Track Name をキーにした入れ子で返す
- 独自フィールドの値も catalog の変数置換の対象になる (受信側の `catalogVariables` で `%name%` が置換される)。この挙動を公開ドキュメントに書く

## 完了条件

- `catalogTracks` と `catalogFields` が catalog に載り、`getCatalog()` と送信した catalog の両方で読める
- 音声と映像に `label` を付けられ、catalog に載る
- 既知の root フィールド名を `catalogFields` で指定すると生成時に拒否する
- `catalogInitData` のエントリが音声と映像の自動宣言に追加され、id が重複すると拒否される
- 購読側で `customCatalogFields` と `onCatalogFields` から独自フィールドを読める
- catalog の送り直しの後でも独自フィールドと追加 Track の値が保たれる
- 追加 Track は catalog に載るが、その Track の publish は行われない
- 公開ドキュメントに型、検証、delta を送らないこと、送り直し、変数置換、購読側の読み出しを書く
- 型検査、lint、単体テストが通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- draft-ietf-moq-msf-02 §5 / §5.1 / §5.2 / §5.4
- 公開型 `Catalog` / `CatalogTrack` / `InitDataEntry` / `MediaPublisherOptions` / `MediaSubscriberOptions` / `MediaPublisher` / `MediaSubscriber`
- 公開関数 `createCatalog` / `encodeCatalog`
- issue 1021 (任意の Track の公開と購読)

## 解決方法

{未着手}
