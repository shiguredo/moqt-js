# 配信中のトラック差し替え API を追加する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-publisher-replace-track
- Polished: 2026-12-14
- Deps-Open: 1024

## 目的

カメラとマイクの切り替え、画面共有の開始と終了など、配信の途中で入力トラックを差し替えたい場面がある。現状は `start(stream)` が開始時にトラックを保持するため、`addTrack` と `removeTrack` では配信が変わらない。`stop()` は Session を閉じるため、stop と start の組み合わせでは購読者が切断され、再接続、catalog の再取得、購読のやり直しが必要になる。その間、会議の参加者はメディアを受け取れない。Session と購読を維持したまま入力だけを差し替えられるようにする。

## 現状

- `MediaPublisher` は `start`、`pause`、`resume`、`stop`、`startNewGroup`、`close`、`getStats`、`getCatalog` を持ち、`replaceTrack` と `setStream` はない
- `start(stream)` は音声と映像のトラックを取得して保持し、以後の `addTrack` と `removeTrack` は配信に反映しない (公開契約に明記)
- エンコーダーとフレームの取り出し経路は `start()` の中で、開始時に解決した設定 (`resolveAudioPublishSettings` と `resolveVideoPublishSettings`) で作る
  - 映像の幅と高さは `VideoPublishOptions.width` / `height` を優先し、未指定なら `track.getSettings()`、それも無ければ 640x480 を使う。フレームレートは `VideoPublishOptions.framerate`、未指定なら既定値 30 を使い、`track.getSettings()` のフレームレートは読まない。codec は options で固定される
  - 音声は取り出し経路が実際に流すサンプルレートとチャンネルで解決し直し、実符号化の確認も行う
- 音声と映像のエンコーダーの `configure` は繰り返し呼べる。直接実行モードでは `configure` が同期的に旧エンコーダーを閉じて差し替える。Worker モードでは `configure` の並行呼び出しの世代分離をラッパーが行い、新しい `configure` の完了までは旧 Worker が符号化を受け続け、旧設定の出力もコールバックへ届き得る。古い設定の出力を送らないのは、処理ループの世代 (`processingGeneration`) による判定である (映像は `shouldSendEncodedChunk`、音声は取り出し時に `audioPublishCatchUp` へ記録した世代と `handleAudioEncodedChunk` で比較する)
- `processingActive` と `processingGeneration` は音声と映像で共有しており、`pause()` はこの 1 つの世代を進めて両方を止める。`closeSubgroups` は catalog、音声、映像の Subgroup を一括で閉じる
- 映像エンコーダーの wrapper と Worker には `flush` がない (issue 1024 で追加予定)。音声の Worker には flush 要求と応答がある
- catalog は `start()` で 1 度だけ組み立てて保持し、送り直しでは同じ catalog instance を新しい Group で送る。トラック構成が変わったときに組み立て直す経路はない。送り直しは `paused` が `false` になった時点と 30 秒の予約で、内容が変わらなくても送る
- `pause()` は処理ループの世代を進めて開いている Subgroup を閉じ、`resume()` は次のフレームをキーフレームにして新しい Group から始める。`startNewGroup()` は次のフレームをキーフレームにする
- 購読側の `MediaSubscriber` は最初の catalog で解決した Track 情報と復号器の構成を保持し、後から届く catalog で作り直さない (issue 0741 の記述。issue 1024 も購読側の `VideoDecoder` の再構成を対象外としている)
- `stop()` は Session を閉じ、再 `start()` では接続からやり直す

## 設計方針

### API

- `MediaPublisher.replaceTrack(kind: "audio" | "video", track: MediaStreamTrack): Promise<void>` を追加する。音声と映像を独立に差し替えられる形にする
- 引数と状態の検証は次の順で行い、違反は Promise の reject で返す (既存の async な `start()` と同じ扱い。入口の拒否であり、`onError` は通知しない)
  1. `kind` が配信中のメディア (`MediaPublisherOptions.audio` または `video`) であること
  2. `track.kind === kind` であること
  3. `state` が `"publishing"` であること。それ以外 (`created`、`paused`、`stopped`、`closed`) は、既存の `cannot ... in state` に倣ったメッセージで reject する
  4. `closing`、`disposalInFlight`、`stopInProgress` のいずれも進行していないこと。進行中は既存に倣って `cannot replace track while closing` / `cannot replace track while stopping` で reject する
  5. 別の `replaceTrack()` が進行中でないこと。進行中は `cannot replace track while replacing` で reject する (音声と映像を並行に差し替えず、順に呼ぶ)
- 用意と catalog の送信には await が挟まるため、await の後にも状態と解放の進行をもう一度確認する。その間に `pause()`、`stop()`、`close()`、ピア起点の close が進んでいたら、新しいものと catalog instance を破棄して reject する
- 入力トラック (ここでは `MediaStreamTrack`) と、catalog が宣言する Track を区別して記述する

### 差し替えの手順と失敗時の契約

- 次の順で行う
  1. 新しい入力トラックから、解決済み設定、新しい取り出し経路、新しいエンコーダーの構成を用意する。映像は新しいトラックの寸法と既存の解決規則で設定を解決し、新しいエンコーダーを用意して `configure` する。音声は新しい取り出し経路が実際に流す形式で設定を解決し、新しいエンコーダーで実符号化の確認まで行う。この時点では配信中の経路を変えない
  2. 宣言が変わるときだけ、新しい catalog instance を組み立てて新しい Group の先頭 Object として送る (後述)
  3. 対象メディアの処理ループを進めて止め、開いている対象メディアの Subgroup を FIN で閉じる。もう一方のメディアの処理ループと catalog の Publisher、catalog の送り直しの予約は止めない
  4. 対象メディアの取り出し経路とエンコーダーを新しいものに入れ替え、古い経路と古い入力トラックの参照を捨てる。処理ループを再開する
- 1 の用意に失敗したら、新しく作った経路・エンコーダー・catalog instance を破棄し、元の入力トラックと設定のまま配信を続け、`replaceTrack()` の Promise を reject する。`onError` は通知せず、もう一方のメディアの配信も変えない。用意中の新しいエンコーダーのエラーも、呼び出し元への reject として扱い `onError` へ流さない
- 2 の catalog の送信で、catalog の Publisher が `"active"` でない場合 (ピアが catalog の PUBLISH を cancel した場合など) と `paused` の場合は、送信できないため新しい経路・エンコーダー・catalog instance を破棄し、`catalogGroupId` を消費せずに reject する。`onError` は通知しない
- 2 の catalog の実送信に失敗した場合、転送の失敗では `sendObject` の Promise が解決するため、差し替えでは送信の間に catalog の Publisher の `error` で失敗を記録し、送信の await の後にその記録を判定する。失敗を検出したら新しい経路・エンコーダー・catalog instance を破棄して reject する。この失敗は既存の Publisher の契約どおり `onError` に 1 回通知される (同じ失敗を重ねて通知しない)。送信の事前検証の違反は Promise が reject されるので、同じく新しいものを破棄して reject する。配信中の経路を変える前に用意と catalog の送信を済ませるため、失敗時の復元は行わない
- 3 と 4 は同期的に行い、失敗しない
- 差し替えでは、旧入力の未送信の符号化出力は送らずに破棄する。対象メディアの世代を進めて、旧エンコーダーや旧 Worker から遅れて届いた出力も送らない。同一の入力トラックで寸法や形式が変わるときに投入済みの出力を `flush` して送り切る issue 1024 の経路とは、この点で分ける
- 対象メディアの処理ループの世代と有効フラグを音声と映像で分ける。`pause()` は従来どおり両方を止める。処理ループの再開や停止の判定を、もう一方のメディアの差し替えが変えないことをテストで固定する

### 新しい Group と形式

- 映像は、差し替え後の最初の符号化フレームをキーフレームにし、新しい Group の先頭 Object として送る。直前の Group の Subgroup は 3 の手順で FIN で閉じる (draft-ietf-moq-transport-23 §11.3.2)
- 音声はキーフレームを持たず 1 chunk が 1 Object かつ 1 Group であるため、差し替え後の最初の chunk が新しい Group になる。AAC の AudioSpecificConfig は、形式が変わったときに差し替え後の最初の Object へ載せる。形式が同じときは既存の重複抑止 (`resolveAudioConfigToSend`) に従う

### catalog の更新

- 差し替えを契機に catalog を組み立て直して送るのは、宣言が変わるときだけとする。既存の 30 秒の予約による送り直しと `paused` が `false` になった時点の送り直しは、内容が変わらなくても従来どおり行う
- 差し替えで変わり得る宣言は、映像の幅と高さ、音声のサンプルレートとチャネル構成である。映像の幅と高さは issue 1024 の規則で最大符号化寸法として扱い、新しい `width` が現在の catalog の `width` を上回るときだけ `width` を、新しい `height` が `height` を上回るときだけ `height` を更新する。両方とも上回らないときは catalog を送らず、エンコーダーだけを再構成する。codec とフレームレートは options で固定され、差し替えでは変わらない
- 宣言が変わるときは、新しい時刻の `generatedAt` を持つ新しい catalog instance を組み立て、`catalogGroupId` を 1 つ進めた新しい Group の Object ID 0 / Subgroup 0 で、新しい Group の最初のメディア Object より前に送る。`getCatalog()` は新しい instance を返す
- 宣言が変わらないときは、catalog instance と `generatedAt` を維持し、差し替えを契機に送らない
- catalog の送信は、新しい取り出し経路を用意した後、配信中の経路を切り替える前に行う
- 購読側の復号器の再構成は本 issue の対象外とし、別 issue 1042 で扱う。差し替えによる catalog の更新は購読側の `onCatalog` で観測できることを完了条件にする

### issue 1024 との関係

- issue 1024 (実際のフレームサイズに追随して映像エンコーダーを構成する) の完了後に着手する (`Deps-Open: 1024`)。映像の寸法の解決、catalog の最大符号化寸法の更新、エンコーダーの再構成の経路は issue 1024 が定めたものを使い、本 issue で別の経路を作らない

### ドキュメント

- 高レベル API のドキュメントの `MediaPublisher` のメソッド一覧と状態遷移に `replaceTrack` を追加し、受理する状態、reject の条件、失敗時に元の入力トラックで配信が続くこと、音声と映像を独立に差し替えられること、`MediaPublisherOptions` は変わらないことを書く
- カタログの節に、差し替えを契機に catalog を組み立て直す条件、新しい Group で送る順序、`generatedAt` と `catalogGroupId` の扱い、映像の最大符号化寸法の規則を書く
- 購読側の復号器の再構成が対象外であることを書く
- 変更履歴は MOQT の RFC ドラフト中の特別ルールにより更新しない

### 対象外

- catalog からの Track の削除 (そのメディアの配信を終える操作)
- 同じメディアに複数の入力トラックを割り当てることと、`replaceTrack()` の並行呼び出し
- catalog への Track の追加と、3 本目以降の Track の配信 (音声と映像の同時配信は従来どおり対象に含み、差し替えは `replaceTrack()` を順に呼ぶ)
- 購読側の復号器の再構成 (issue 1042)
- catalog の独自フィールドの追加

## 完了条件

- 配信中の差し替えで Session と PUBLISH と購読が切れず、新しい入力の Object が届く
- 映像と音声の差し替えがそれぞれ独立に動き、差し替えていないメディアの配信と Group が継続する
- 映像は差し替え後の最初のフレームがキーフレームになり新しい Group から送られ、直前の Group の Subgroup が FIN で閉じる。音声は差し替え後の最初の chunk が新しい Group になる
- 宣言が変わったときだけ差し替えを契機に catalog が組み立て直され、新しい `generatedAt` の新しい instance が `catalogGroupId` を進めた新しい Group で新しい Group の最初のメディア Object より前に送られ、`onCatalog` で届く。新しい幅が現在の catalog の `width` を上回らず、かつ新しい高さが `height` を上回らないときと、宣言が変わらないときは差し替えを契機に送らない。映像の寸法の変わらない項目は catalog で維持する
- 30 秒の予約による送り直しと `paused` 解除時の送り直しは従来どおり
- 用意の失敗と、catalog の Publisher が `"active"` でない場合または `paused` の場合は、元の入力トラックと設定のまま配信が続き、`replaceTrack()` は reject し、`onError` は通知されない。用意中のエンコーダーのエラーも同じ扱いにする
- 宣言が変わるときの catalog の実送信に失敗したら (転送の失敗は `error` の記録で判定する)、新しいものと catalog instance を破棄し、元の入力トラックと設定のまま配信を続けて `replaceTrack()` は reject する。この失敗は既存の Publisher の契約どおり `onError` に 1 回通知され得る
- `publishing` 以外の状態、解放の進行中、別の `replaceTrack()` の進行中と、配信中のメディアでない `kind`、`track.kind` が一致しない入力トラックは、入口で reject され、状態も配信も変わらない。用意と catalog の送信の await の間に `pause()`、`stop()`、`close()`、ピア起点の close が進んだ場合も、新しいものを破棄して reject し、状態をその操作に従わせる
- 旧入力の未送信の符号化出力が新しい Group に混ざらない
- 追加したテストと既存のテストがすべて通る
- 高レベル API のドキュメントとカタログの節が実装と一致する

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- draft-ietf-moq-msf-02 §5 (Catalog) / §5.1.2 (generatedAt) / §5.2.27 / §5.2.28 (width / height)
- draft-ietf-moq-transport-23 §11.3.2 (Subgroup の FIN)
- 公開型 `MediaPublisher`、`MediaPublisherOptions`、`VideoPublishOptions`、`AudioPublishOptions`
- シンボル: `resolveAudioPublishSettings`、`resolveVideoPublishSettings`、`processingGeneration`、`closeSubgroups`、`buildCatalog`、`republishCatalog`、`resolveAudioConfigToSend`、`ConfigureGenerationTracker`
- issue 1024 (open。映像の寸法追随と最大符号化寸法の規則)
- issue 0741 (open。購読側は後から届く catalog で作り直さない)
- issue 1042 (購読側の catalog 更新時の復号器の再構成)

## 解決方法

{未着手}
