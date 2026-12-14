# preDecodeDelayMs を購読中に変更できるようにする

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-pre-decode-delay-setter
- Polished: 2026-12-14

## 目的

ライブ視聴で再生遅延を変えるには、購読を閉じて作り直すしかない。作り直すと映像と音声が途切れ、受信統計、復号器、再生の累積、catalog の取得もやり直しになる。会議では回線の状態に合わせて遅延を調整したい場面があり、調整のたびにメディアが止まるのは避けたい。遅延の変更だけを購読の途中で行えるようにする。

## 現状

- `MediaSubscriberOptions.preDecodeDelayMs` は生成時に `resolvePreDecodeDelayMs` で解決され (0 以上 `MAX_PRE_DECODE_DELAY_MS` 以下の有限数)、読み取り専用のフィールドに保持される
- 音声と映像の復号前の段は生成時に一度だけ作られ、`stop()` では中身とタイマーを破棄するだけで、段そのものは再利用される。`start()` は段を作り直さない
- `MediaPlayout` は生成時に一度だけ作られ、生成時の `preDecodeDelayMs` を `intentionalDelayMs` として固定する。`setIntentionalDelayMs` は `MediaSubscriber` からは呼ばれない
- 公開 `MediaSubscriber` に setter はない。公開ドキュメントは「生成時に固定する。購読中の動的変更は高レベル API では対象外」と明記している
- 低レベルの部品は変更に対応している
  - `PreDecodeDelayQueue.setDelayMs` は保持中の Object の期限を新しい値で計算し直す
  - `PreDecodeDelayStage.setDelayMs` は期限のタイマーを張り直す。期限を過ぎた Object は 0 ms のタイマーで次のタスクに復号へ流れる。`flush()` は「動的に遅延を 0 にしたときに保持中の Object を捨てずに復号へ流してライブへ追いつく」ためにあり、保持中の Object を同期的に流す
  - `MediaPlayout.setIntentionalDelayMs` は、購読の途中で復号前の遅延の設定が変わったときに呼ぶ前提で定義されている
  - `MediaPlayout.resetPlayout()` は、復号前の遅延の段の設定を変えたときと購読を始めるときに呼び、時間軸の基準と学習、表示待ちのフレーム、映像入力の対応表、音声の追いつきの観測と累積 (`playoutCatchUp` の `catchUpStarts` / `skippedFrames` / `skippedMs`) を取り直す。音声入力の対応表は残る
  - 上限超過による遅延の短縮を音声と映像で揃える `synchronizePreDecodeDelayShorten` がある
  - 上限超過の通知済みフラグは段が持ち、段を作ると false になり、`resetPreDecodeOverflowNotifications` が購読開始時に解除する
- 開発者向けツールは段を直接持ち、購読中の変更を実装している。遅延を 0 にすると保持分を flush して段を止め、値の変更では期限を計算し直し、`setIntentionalDelayMs` と `resetPlayout()` で表示の基準を取り直す。同じ値なら何もしない。公開 API ではない

## 設計方針

- `MediaSubscriber.setPreDecodeDelayMs(ms: number): void` を追加する
- 値と状態の検証は次の順で行い、違反は throw する (状態・保持する値・段・再生状態を変えない)
  1. 値の検証は生成時と同じにする (`0` 以上 `MAX_PRE_DECODE_DELAY_MS` 以下の有限数)
  2. `state` が `"subscribing"`、解放の進行中 (`closing` または `disposalInFlight` が進行中)、`state` が `"closed"` または `closed` フラグが立っている場合は、状態に応じたメッセージで throw する (既存の `cannot ... in state` の形に倣う)
- `created` と `stopped` でも、保持する値を更新し、段と `MediaPlayout` の意図的遅延を新しい値に揃える。段は `start()` で作られないため、値の変更時に段を作る・破棄する・`setDelayMs` を呼ぶところまで行う。`MediaPlayout.setIntentionalDelayMs` も状態に関係なく呼ぶ
- `resetPlayout()` は `active` のときだけ呼ぶ。`created` と `stopped` では時間軸が動いていないため呼ばず、次の `start()` の `resetPlayout()` に任せる
- 現在保持している値と同じ値のときは、検証だけを行って何もしない (段の更新、`setIntentionalDelayMs`、`resetPlayout` を呼ばない)
- 段の生成関数はフィールドではなく引数の遅延値を受け取るようにする
- `active` での反映
  - 0 より大きいときは、段が無ければ作り、あれば `setDelayMs` で期限とタイマーを更新する
  - 0 のときは音声と映像の段を `flush` してから破棄し、保持中の Object を待たずに復号へ流す
  - `setIntentionalDelayMs` を呼び、`resetPlayout()` で表示の基準と学習を取り直す
- 音声と映像には同じ値を適用する。`synchronizePreDecodeDelayShorten` を壊さない
- 上限超過の通知済みフラグを購読インスタンス側に移し、購読期間の開始 (`resetPreDecodeOverflowNotifications`) でリセットする。購読中に 0 へ変更して段を破棄し、その後正の値へ戻して段を作り直しても、同じ購読期間では上限超過を `onError` でメディアごとに 1 回しか通知しない
- 受信カウンタ (`framesReceived` / `bytesReceived` など)、再生計器の累積 (`playoutTiming`)、復号器の状態は変えない。一方で `resetPlayout()` により、音声の追いつきの観測と累積 (`playoutCatchUp` の `catchUpStarts` / `skippedFrames` / `skippedMs`)、映像の表示待ちのフレーム、時間軸の基準と学習、映像入力の対応表は初期化される。この副作用を公開ドキュメントに書く
- 増やすと保持中の Object の期限が後ろへずれ、減らすと前倒しになる。期限を過ぎた Object は 0 ms のタイマーで次のタスクに復号へ流れる。0 を指定したときだけ `flush()` で同期的に流れる。表示の基準の学習を取り直すため、変更直後は表示のタイミングが一時的に変わり得る。catalog の `targetLatency` からは基準の遅れとして差し引かれるため、変更直後は実際の総遅延が目標からずれ得る。これらを公開ドキュメントに書く
- 対象外
  - 音声と映像で別々の値
  - 復号前の遅延の保持上限 (`PRE_DECODE_QUEUE_MAX_BYTES`、`PRE_DECODE_QUEUE_MAX_OBJECTS`) の変更
  - `targetLatency` の変更
  - 変更履歴の更新 (MOQT の RFC ドラフト中の特別ルール)

## 完了条件

- `active` の購読で `setPreDecodeDelayMs` を呼ぶと、保持中の Object と以後の Object の期限が新しい値で計算される。増やすと期限が後ろへずれ、減らすと前倒しになる
- 0 を指定すると保持中の Object が復号へ流れ、以後は追加遅延なしで復号される
- 購読を閉じずに変更でき、受信カウンタ、再生計器の累積 (`playoutTiming`)、復号器の状態が消えない。音声の追いつきの観測と累積、映像の表示待ちのフレームは `resetPlayout()` で初期化される
- 初期値 0 から `created` / `stopped` で正の値に増やした場合も、初期値ありから 0 に減らした場合も、次の `start()` で新しい値の段と意図的遅延が使われる
- `subscribing`、解放の進行中 (`closing` または `disposalInFlight`)、`closed` (解放の失敗で `state` が `closed` でなく `closed` フラグだけが立っている場合を含む) では throw し、状態・保持する値・段・再生状態が変わらない。値の検証が先に行われる
- `MAX_PRE_DECODE_DELAY_MS` の上限と不正値の検証がテストで固定される
- 現在の値と同じ値を設定しても、段・`setIntentionalDelayMs`・`resetPlayout` が変わらない
- 音声と映像の段に保持された Object の期限が同じ値で計算し直され、両方の期限が同じ量だけ移動することが段のキューで固定される
- 購読中に正の値 → 0 → 正の値と変更し、段を作り直しても、上限超過の `onError` が購読期間あたりメディアごとに 1 回しか通知されない
- 追加したテストと既存のテストがすべて通る
- 高レベル API のドキュメント (オプション節、`preDecodeDelayMs` の説明、`MediaSubscriber` のメソッドと状態遷移の節) と再生遅延のドキュメント (復号前の遅延の動的変更、`resetPlayout()` の副作用、`targetLatency` とのずれ) が実装と一致する

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- 公開型 `MediaSubscriberOptions`、`MediaSubscriber`
- シンボル: `resolvePreDecodeDelayMs`、`PreDecodeDelayStage`、`PreDecodeDelayQueue`、`MediaPlayout.setIntentionalDelayMs`、`MediaPlayout.resetPlayout`、`synchronizePreDecodeDelayShorten`、`resetPreDecodeOverflowNotifications`
- closed の issue 0866 (復号前の遅延)、0867 (開発者向けツールの復号前の遅延)

## 解決方法

{未着手}
