# preDecodeDelayMs を購読中に変更できるようにする

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-pre-decode-delay-setter
- Polished: {YYYY-MM-DD}

## 目的

ライブ視聴で再生遅延を変えるには、購読を閉じて作り直すしかない。作り直すと映像と音声が途切れ、受信統計、復号器、再生の累積、catalog の取得もやり直しになる。会議では回線の状態に合わせて遅延を調整したい場面があり、調整のたびにメディアが止まるのは避けたい。遅延の変更だけを購読の途中で行えるようにする。

## 現状

- `MediaSubscriberOptions.preDecodeDelayMs` は生成時に `resolvePreDecodeDelayMs` で解決され、読み取り専用のフィールドに保持される。音声と映像の復号前の段は `start()` のたびにその値で作られる
- 公開 `MediaSubscriber` に setter はない。公開ドキュメントは「生成時に固定する。購読中の動的変更は高レベル API では対象外」と明記している
- 低レベルの部品は変更に対応している
  - `PreDecodeDelayQueue.setDelayMs` は保持中の Object の期限を新しい値で計算し直す
  - `PreDecodeDelayStage.setDelayMs` は期限のタイマーを張り直す。`flush()` は「動的に遅延を 0 にしたときに保持中の Object を捨てずに復号へ流してライブへ追いつく」ためにある
  - `MediaPlayout.setIntentionalDelayMs` は、購読の途中で復号前の遅延の設定が変わったときに呼ぶ前提で定義されている
  - `MediaPlayout.resetPlayout()` は、復号前の遅延の段の設定を変えたときと購読を始めるときに呼び、時間軸の基準と学習、表示待ち、復号へ渡した入力の対応表、音声の追いつきの観測を取り直す
- 開発者向けツールは段を直接持ち、購読中の変更を実装している。遅延を 0 にすると保持分を flush して段を止め、値の変更では期限を計算し直し、`setIntentionalDelayMs` と `resetPlayout()` で表示の基準を取り直す。公開 API ではない

## 設計方針

- `MediaSubscriber.setPreDecodeDelayMs(ms: number): void` を追加する。値の検証は生成時と同じにする (`0` 以上 `MAX_PRE_DECODE_DELAY_MS` 以下、有限数。違反は throw)
- 状態ごとの扱い
  - `active` は即時に反映する
  - `created` と `stopped` は、次の `start()` で使う値として保持するだけにする
  - `subscribing` と解放の進行中は拒否し、`closed` は throw する
- `active` での反映
  - 0 より大きいときは、段が無ければ作り、あれば `setDelayMs` で期限とタイマーを更新する
  - 0 のときは音声と映像の段を `flush` してから破棄し、保持中の Object を待たずに復号へ流す
  - あわせて `setIntentionalDelayMs` を呼び、`resetPlayout()` で表示の基準と学習を取り直す
- 音声と映像には同じ値を適用する。上限超過による遅延の短縮を両方で揃える処理 (`synchronizePreDecodeDelayShorten`) を壊さない
- 受信統計、復号器、計器の累積は変えない。購読の作り直しで失われる値が残ることを契約にする
- 増やすと保持中の Object の期限が後ろへずれ、減らすと前倒しになる。期限を過ぎた Object はその場で復号へ流れる。表示の基準の学習を取り直すため、変更直後は表示と音声の並びが一時的に変わり得る。catalog の `targetLatency` からは基準の遅れとして差し引かれるため、変更直後は実際の総遅延が目標からずれ得る。これらを公開ドキュメントに書く
- 対象外
  - 音声と映像で別々の値
  - 復号前の遅延の保持上限 (`PRE_DECODE_QUEUE_MAX_BYTES`、`PRE_DECODE_QUEUE_MAX_OBJECTS`) の変更
  - `targetLatency` の変更
  - 変更履歴の更新 (MOQT の RFC ドラフト中の特別ルール)

## 完了条件

- `active` の購読で `setPreDecodeDelayMs` を呼ぶと、保持中の Object と以後の Object の期限が新しい値で計算される。増やすと期限が後ろへずれ、減らすと前倒しになる
- 0 を指定すると保持中の Object が復号へ流れ、以後は追加遅延なしで復号される
- 購読を閉じずに変更でき、受信統計、復号器、計器の累積が消えない
- `created` と `stopped` で設定した値が次の `start()` に使われる
- `subscribing` と解放の進行中の拒否、`closed` の throw がテストで固定される
- `MAX_PRE_DECODE_DELAY_MS` の上限と不正値の検証がテストで固定される
- 音声と映像の期限が同じ値で更新され、A/V の並びが同じだけずれることがテストで固定される
- 追加したテストと既存のテストがすべて通る
- 公開ドキュメントが実装と一致する

## 参照

- 公開型 `MediaSubscriberOptions`、`MediaSubscriber`
- `MAX_PRE_DECODE_DELAY_MS`

## 解決方法

{未着手}
