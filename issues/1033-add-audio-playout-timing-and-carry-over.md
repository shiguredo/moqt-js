# 音声の再生計器の注入と、MediaSubscriber を作り直したときの累積引継ぎを追加する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-audio-playout-timing-and-carry-over
- Polished: 2026-12-14

## 目的

映像の購読では `VideoSubscribeOptions.timing` に計器を注入でき、`getStats().video.playoutTiming` から再生の累積を読める。高レベル購読の音声には同じ入口がない。ライブラリは音声の計器 (`AudioPlayoutTimingStats`) を内部で作り、`getStats()` のたびに snapshot を返すだけである。そのためアプリは次のことができない。

- 自分の実行周期で計器を直接読み、鳴らなかった量や再生予算の余裕を監視画面などへ出す
- 分布の窓と時刻の基準を自分で選ぶ
- 購読より長生きする計器を持ち、購読を作り直しても累積を続ける

また、`MediaSubscriber` を作り直すと映像の再生の累積も消える。同じインスタンスの `stop()` から `start()` では引き継がれるが、アプリが購読を作り直す経路 (サーバーの切り替え、再接続、設定の変更) では 0 から始まる。アプリは累積を保つために自前で積算するしかないが、`presented` と `presentFailed` は注入した `VideoPlayoutTiming` に渡らないため、記録先を注入しても正しい累積を作れない。

## 現状

- `VideoSubscribeOptions.timing?: VideoPlayoutTiming` に、捨てたフレームの記録先を注入できる。高レベル購読はライブラリの計器 (`VideoPlayoutTimingStats`) を先に更新し、同じイベントを注入した記録先へ渡す。`presented` と `presentFailed` はライブラリの計器にだけ数える
- `getStats().video.playoutTiming` は `VideoPlayoutTimingSnapshot` を返す。`VideoPlayoutTimingStats` は公開されておらず、公開されているのは snapshot の型だけである
- 音声は再生の入口 (`createMediaPlayout`) の `MediaPlayoutAudioOptions.timing` に `AudioPlayoutTimingStats` を渡せる。しかし高レベル購読は `AudioPlayoutTimingStats` を内部で作り、`AudioSubscribeOptions` に注入口がない。`getStats().audio.playoutTiming` から snapshot は読める
- 映像の累積は購読インスタンスのフィールド、音声の累積は再生の入口が持つ計器に保持される。同じインスタンスの `stop()` から `start()` では引き継がれ (`disposeAllResources` は統計を消さない)、インスタンスを作り直すと新しい計器になる
- `AudioPlayoutTimingStats` は、分布を求める窓 (`AUDIO_PLAYOUT_TIMING_WINDOW_MS`) と `performance.timeOrigin` を受け取る公開クラスである。高レベル購読の音声の計器は購読の作成時に 1 つ作られ、注入も差し替えもできない

## 設計方針

### 音声の計器の注入

- `AudioSubscribeOptions.timing?: AudioPlayoutTimingStats` を追加する。指定したときは再生の入口の `audio.timing` にそのインスタンスを渡し、ライブラリは内部で作らない。`getStats().audio.playoutTiming` はそのインスタンスの snapshot になる
- 注入したインスタンスは呼び出し側が所有する。`stop()` と `close()` で破棄せず、ライブラリは `reset()` を呼ばない。停止時の drain の結果 (`lastDrain`) は、同じインスタンスを使い続ける限り次の停止まで残る
- 未指定のときは現行どおりライブラリが計器を作る

### 累積の引継ぎ

- 映像の計器 `VideoPlayoutTimingStats` を公開し、累積の入れ物を購読の外から渡せるようにする。`VideoSubscribeOptions.playoutTiming?: VideoPlayoutTimingStats` のような新しいオプションを設ける。`timing` は従来どおり捨てたフレームの記録先であり、累積の入れ物とは役割を分ける
- ライブラリは注入された入れ物へ `presented`、`presentFailed`、queue drop、late drop を数える。`timing` と `playoutTiming` に同じインスタンスを渡したときは、`timing` への転送を行わず二重に数えない
- 同じインスタンスを次の購読へ渡せば累積が続く。音声は同じ `AudioPlayoutTimingStats` を `AudioSubscribeOptions.timing` に渡す
- snapshot の数値を注入して復元する形は採らない。音声の snapshot は直近の窓の分布と最後の音の時刻を含み、時刻は `performance.now()` の軸であるため、数値だけを戻しても連続した観測にならない

### ドキュメントと検証

- 高レベル API のドキュメントのオプション節に `audio.timing` と `video.playoutTiming` を追加し、統計の節に注入した計器の所有権、`reset` の有無、購読を作り直したときの引継ぎ、`timing` と `playoutTiming` の違いを書く。`VideoReceiverStats.playoutTiming` の説明にある「`presented` / `presentFailed` は注入先へ渡らない」は `timing` の注入先についての記述であることを限定する
- 再生のドキュメントの「映像の出し先と表示の周期」にある「`VideoPlayoutTimingStats` は内部でだけ使い、公開しない」という記述を撤回し、`VideoPlayoutTimingStats` を公開することと `VideoPlayoutTiming` との役割の違いを書く。「公開している型と値」の一覧に `VideoPlayoutTimingStats`、`AudioSubscribeOptions.timing`、`VideoSubscribeOptions.playoutTiming` を追加する
- `AudioPlayoutTimingStats` と `VideoPlayoutTimingStats` の JSDoc の所有権と `reset` の説明を、注入したインスタンスは呼び出し側が所有しライブラリが `reset` を呼ばない契約に合わせる
- 変更履歴はリポジトリの方針 (MOQT の RFC ドラフト中の特別ルール) により更新しない

## 完了条件

- 音声だけを購読し、`AudioSubscribeOptions.timing` に渡した計器を自分の周期で読める。`getStats().audio.playoutTiming` の値がその計器の snapshot と一致する
- `MediaSubscriber` を作り直しても、同じ入れ物を渡せば `video.playoutTiming` と `audio.playoutTiming` の累積が続く
- `timing` と `playoutTiming` に同じインスタンスを渡しても、捨てたフレームが二重に数えられない
- 未指定のときに `getStats()` の値と既存の挙動が変わらない
- 追加したテストと既存のテストがすべて通る
- 高レベル API のドキュメント (オプション節、統計の節、`VideoReceiverStats.playoutTiming` の説明) と再生のドキュメント (映像の出し先と表示の周期、公開している型と値) が実装と一致し、`AudioPlayoutTimingStats` と `VideoPlayoutTimingStats` の JSDoc が新しい契約と一致する

## 参照

- 公開型 `VideoSubscribeOptions`、`AudioSubscribeOptions`、`AudioPlayoutTimingStats`、`VideoPlayoutTiming`、`VideoPlayoutTimingSnapshot`
- closed の issue 1015 (高レベル購読の映像再生計器と per-Object メタデータ)

## 解決方法

{未着手}
