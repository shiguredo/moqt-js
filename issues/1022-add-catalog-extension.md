# catalog にアプリ独自の Track とフィールドを載せられるようにする

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-catalog-extension
- Polished: 2026-12-14

## 目的

表示名のような小さな状態は catalog に載せられるため、catalog を拡張できれば制御専用の Track を減らせる。アプリ独自のフィールドと追加の Track を catalog に載せ、購読側がそれを読めるようにする。

## 現状

- `MediaPublisher.getCatalog()` と `MediaSubscriber.catalog` で catalog を読めるが、catalog の生成は音声と映像、publisher の catalog 系オプション (`targetLatency` / `renderGroup` / `altGroup` / `keyframeSpacing`)、`authorizationToken` から作る `authInfo` から行う。`catalogCompression` は送信時の符号化の出力を圧縮する。任意の Track や独自フィールドを載せる入口はない
- catalog の組み立ては音声と映像の 2 つの Track に固定され、`label` / `depends` / `initRef` などを高レベルから指定できない。`CatalogTrack` の `label` は低レベル型にだけある
- 音声と映像の初期化データは `initDataList` のエントリと `initRef` を publisher が自動で宣言する。任意の Track が初期化データを持つ場合に宣言する入口はない
- catalog の検証は未知フィールドを拒否しない。root と track の未知フィールドは「解析器は理解できないフィールドを無視する MUST」に従って保持され、変数置換と再符号化のために残る
- 受信した catalog の `Catalog` 型は既知のフィールドだけを持ち、独自フィールドは型で読めない (実行時には保持されている)
- 高レベル publisher は catalog の delta を送らず、Group の先頭 Object 1 つとして catalog 全体を送る。既定 30 秒間隔で同じ catalog を送り直し、`isComplete` は送らない
- 公開関数 `createCatalog` は既知の root フィールドだけを写す
- 既知の root フィールドは `version` / `tracks` / `generatedAt` / `isComplete` / `publishTracks` / `deltaUpdate` / `initDataList` の 7 つである (draft-ietf-moq-msf-02 §5.1 Table 2)。MSF は独自フィールド名が draft で定義されたフィールド名と衝突することを禁止する (§5)

## 設計方針

### publisher 側

- `MediaPublisherOptions` に `catalogTracks?: readonly CatalogTrackExtension[]`、`catalogFields?: Readonly<Record<string, unknown>>`、`catalogInitData?: readonly InitDataEntry[]` を追加する
- `CatalogTrackExtension` は `CatalogTrack` の既知フィールドから `namespace` を除いたものに、`fields?: Readonly<Record<string, unknown>>` を足した型とする。追加 Track は publisher の namespace に属し、別の namespace の Track は宣言できない
- 独自フィールドの名前は、root と track のどちらでも、MSF が定義するフィールド名 (root の 7 つと Track の既知フィールドすべて) と衝突してはならない。衝突する名前は `createMediaPublisher()` で拒否する。同じ規則を `catalogFields` と `CatalogTrackExtension.fields` の両方に適用する
- 独自フィールドの値は JSON にできる値 (`null` / boolean / 有限の number / string / 配列 / オブジェクト) に限る。`undefined` / 関数 / symbol / `bigint` / 非有限数 / 循環参照は `createMediaPublisher()` で拒否する。これも root と track の両方に適用する
- `catalogInitData` は publisher が自動で宣言する音声と映像のエントリに追加する。追加 Track が `initRef` を持つ場合に使う。自動分を含めた id の重複は `createMediaPublisher()` で拒否する
- 音声と映像にも `label` を指定できるようにする (`AudioPublishOptions.label` / `VideoPublishOptions.label`)。catalog の Track は音声、映像、追加 Track の順に並べる
- 追加 Track の名前が音声・映像・catalog の Track Name と重複する場合、追加 Track 同士で重複する場合、`depends` / `initRef` が解決できない場合は `createMediaPublisher()` で拒否する。検証は `createMediaPublisher()` で行い、`encodeCatalog()` は送信直前の最終の検証として残す
- 拡張を含む catalog は `createCatalog` を通さずに組み立て、送信の直前に catalog の検証を通す。`createCatalog` は既知の root フィールドだけを写すため、独自フィールドが落ちる
- delta は送らない。追加 Track と独自フィールドも catalog 全体の Object 1 つに載せ、既存の送り直しと同じ間隔で送る。`catalogCompression` を指定した場合は従来どおり符号化の出力を圧縮する
- 追加 Track は catalog への宣言だけを行い、その Track の publish は行わない。`publishTrack` (issue 1021) で同じ `name` の Track を公開した場合、追加 Track と同じ Track を指す (namespace も publisher の namespace で一致する)。両者の整合の検証は行わない
- `MediaPublisher.customCatalogFields: CatalogCustomFields | null` を追加し、送信する catalog の独自フィールドを読めるようにする。null になる条件は `getCatalog()` と同じ (catalog を保持していないとき) とする。`getCatalog()` は従来どおり既知フィールドだけの `Catalog` を返す

### 購読側

- `MediaSubscriber.customCatalogFields: CatalogCustomFields | null` と `MediaSubscriberCallbacks.onCatalogFields?: (fields: CatalogCustomFields) => void` を追加する
- `CatalogCustomFields` は root と Track を別の名前空間に分け、同じ Track Name が異なる namespace に併存しても区別できるようにする

```ts
export interface CatalogCustomFields {
  readonly root: Readonly<Record<string, unknown>>;
  readonly tracks: readonly CatalogTrackCustomFields[];
  readonly publishTracks: readonly CatalogTrackCustomFields[];
}

export interface CatalogTrackCustomFields {
  readonly namespace: string | undefined;
  readonly name: string;
  readonly fields: Readonly<Record<string, unknown>>;
}
```

- `tracks` と `publishTracks` は catalog のそれぞれの配列のすべての Track を含め、独自フィールドが無い Track は `fields` を空のオブジェクトにする。`namespace` は catalog の Track の `namespace` フィールドの値 (未宣言なら `undefined`) をそのまま入れる
- `customCatalogFields` は catalog を受信する前と `stop()` / `close()` の後は null とする。再 `start()` では新しい catalog を受信するまで null である
- `onCatalogFields` は `onCatalog` と同じ契機 (full / delta の適用時と、送り直しの受信時) に、適用後の `CatalogCustomFields` を引数として呼ぶ。`onCatalog` の例外の扱いに揃える
- 購読側は独自フィールドの値を型付きで読める。JSON の値であることを公開ドキュメントに書く
- 独自フィールドの値も catalog の変数置換の対象になる (受信側の `catalogVariables` で `%name%` が置換される)。この挙動を公開ドキュメントに書く

## 完了条件

- `createMediaPublisher()` で、独自フィールドの名前が MSF の既知フィールド名 (root の 7 つと Track の既知フィールドすべて) と衝突する場合、JSON でない値の場合、追加 Track の名前が重複する場合、`catalogInitData` の id が重複する場合、`depends` / `initRef` が解決できない場合を拒否する
- `catalogTracks` と `catalogFields` が catalog に載り、送信した catalog を decode した結果と `MediaPublisher.customCatalogFields` から読める。`getCatalog()` からは既知フィールドを読める
- 音声と映像に `label` を付けられ、catalog に載る
- `catalogFields` に既知の root フィールド名 (`deltaUpdate` を含む 7 つ) を指定すると `createMediaPublisher()` で拒否する
- `CatalogTrackExtension.fields` に既知の Track フィールド名を指定すると `createMediaPublisher()` で拒否する
- `catalogInitData` のエントリが音声と映像の自動宣言に追加され、id が重複すると `createMediaPublisher()` で拒否する
- 購読側で `customCatalogFields` と `onCatalogFields` から root と Track の独自フィールドを読める。root の独自フィールドと同じ名前の Track Name を持つ catalog でも両方を区別できる
- 未受信時と `stop()` / `close()` 後の `customCatalogFields` は null で、`onCatalogFields` は `onCatalog` と同じ契機で呼ばれる
- `publishTracks` の独自フィールドも `CatalogCustomFields.publishTracks` から読める
- catalog の送り直しの後でも独自フィールドと追加 Track の値が保たれる
- 追加 Track は catalog に載るが、その Track の publish は行われない
- 公開ドキュメントに型、検証、delta を送らないこと、送り直し、変数置換、購読側の読み出し、`getCatalog()` と `customCatalogFields` の違いを書く
- 型検査、lint、単体テストが通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- draft-ietf-moq-msf-02 §5 / §5.1 / §5.1.6 / §5.2 / §5.2.2 / §5.2.3 / §5.4
- 公開型 `Catalog` / `CatalogTrack` / `InitDataEntry` / `MediaPublisherOptions` / `MediaSubscriberOptions` / `MediaPublisher` / `MediaSubscriber`
- 公開関数 `createCatalog` / `encodeCatalog`
- issue 1021 (任意の Track の公開と購読)

## 解決方法

{未着手}
