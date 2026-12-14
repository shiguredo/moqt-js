# 配信中のトラック差し替え API を追加する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-publisher-replace-track
- Polished: {YYYY-MM-DD}

## 目的

カメラとマイクの切り替え、画面共有の開始と終了など、配信の途中で入力トラックを差し替えたい場面がある。現状は `start(stream)` が開始時にトラックを保持するため、`addTrack` と `removeTrack` では配信が変わらない。`stop()` は Session を閉じるため、stop と start の組み合わせでは購読者が切断され、再接続、catalog の再取得、購読のやり直しが必要になる。その間、会議の参加者はメディアを受け取れない。Session と購読を維持したまま入力だけを差し替えられるようにする。

## 現状

- `MediaPublisher` は `start`、`pause`、`resume`、`stop`、`startNewGroup`、`close`、`getStats`、`getCatalog` を持ち、`replaceTrack` と `setStream` はない
- `start(stream)` は音声と映像のトラックを取得して保持し、以後の `addTrack` と `removeTrack` は配信に反映しない (公開契約に明記)
- エンコーダーとフレームの取り出し経路は `start()` の中で、開始時に解決した設定 (`resolveAudioPublishSettings` と `resolveVideoPublishSettings`) で作る。映像の解像度とフレームレートはトラックの `getSettings()` から解決する。音声は取り出し経路が実際に流すサンプルレートとチャンネルで解決し直し、実符号化の確認も行う
- 映像と音声のエンコーダーの `configure` は繰り返し呼べる。設定の世代を管理し、古い設定の出力は捨てる
- catalog は `start()` で 1 度だけ組み立てて保持し、送り直しでは同じ catalog instance を新しい Group で送る。トラック構成が変わったときに組み立て直す経路はない
- `pause()` は処理ループの世代を進めて開いている Subgroup を閉じ、`resume()` は次のフレームをキーフレームにして新しい Group から始める。`startNewGroup()` は次のフレームをキーフレームにする
- `stop()` は Session を閉じ、再 `start()` では接続からやり直す

## 設計方針

- Session と PUBLISH を維持したまま入力トラックを差し替える API を追加する。`replaceTrack(kind, track)` のようにメディアごとに差し替える形か、音声と映像をまとめて差し替える `setStream(stream)` の形にする
- `"publishing"` から受け付ける。`"paused"` で受け付けて再開時に新しいトラックを使う形も可とする。状態ごとの拒否と throw の契約を決める
- 受け取るトラックは、その publisher が配信しているメディアのトラックでなければならない。足りない場合は入口で拒否する (現行の `start()` と同じ扱い)
- 差し替えの手順
  - 対象メディアの処理ループを世代で止め、開いている Subgroup を閉じる
  - 古い取り出し経路とトラックの参照を切り離す
  - 新しいトラックから取り出し経路を作り、解決済み設定を更新してエンコーダーの `configure` をやり直す
  - 音声は、取り出し経路が実際に流す形式での実符号化の確認もやり直す
- catalog は、解像度、フレームレート、codec、音声の samplerate と channelConfig など宣言が変わるときだけ組み立て直し、新しい Group で送る。変わらないときは送らない。`generatedAt` と Group ID の扱いを決める
- 音声の初期化データ (AAC の AudioSpecificConfig) は、差し替え後の形式で作り直して次の Object に載せる
- 差し替えの直後に次のフレームをキーフレームにして新しい Group から送る。購読側が復号を継続できる境界を契約にする
- 失敗時の扱いを決める。新しい取り出し経路かエンコーダーの作成に失敗したら、元のトラックと設定へ戻すか、そのメディアだけ止めて `onError` で通知する。もう一方のメディアの配信は続ける
- issue 1024 (実際のフレームサイズに追随して映像エンコーダーを構成する) と整合させる。サイズが変わったときの catalog とエンコーダーの再構成は同じ経路を使う
- 対象外
  - トラックの削除 (catalog から外してそのメディアの配信を終える操作)
  - 複数トラックの同時配信
  - catalog の独自フィールドの追加
  - 変更履歴の更新 (MOQT の RFC ドラフト中の特別ルール)

## 完了条件

- 配信中の差し替えで Session と購読が切れず、新しい入力の Object が届く
- 映像と音声の差し替えがそれぞれ動く
- 差し替え直後のフレームがキーフレームになり、新しい Group から送られる
- 宣言が変わったときだけ catalog が更新され、購読側が新しい宣言で復号できる。宣言が変わらないときは catalog を送らない
- 失敗したときに元のトラックで配信が続く、またはそのメディアだけ止まって `onError` が届く (選んだ契約をテストで固定する)
- 追加したテストと既存のテストがすべて通る
- 公開ドキュメントが実装と一致する

## 参照

- 公開 `MediaPublisher`
- issue 1024
- draft-ietf-moq-msf-02 §5 (catalog)
- draft-ietf-moq-transport-23 §11.3.2 (Subgroup の FIN)

## 解決方法

{未着手}
