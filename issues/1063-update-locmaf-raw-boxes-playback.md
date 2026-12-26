# LOCMAF の rawBoxes を再生できないときに非対応を明示する

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/update-locmaf-raw-boxes-playback
- Polished: {YYYY-MM-DD}

## 目的

draft-einarsson-moq-locmaf-02 §8 / §9 は `rawBoxes` による Object の伝送を定義し、§9.4 では格納されたバイト列そのものを再構築結果とする。音声や映像の再生 API がこの形式からサンプルを取り出せないときに、利用者が理由を把握できるようにする。再生機能の追加は対象外とする。

## 現状

- LOCMAF の receiver モジュールの `receive` は `rawBoxes` のバイト列を `object` に保持し、`chunk` と `canonicalChunk` を null にする。`LocmafTrackPlayback.receiveObject` は `chunk` からしかフレームを抽出せず、`rawBoxes` では空配列を返す。
- Opus のサンプルを 1 個含む full header の場合は 1 フレーム得られる。対応する CMAF の moof と mdat の間に free box を挿入し `trun.data_offset` を補正したものを `rawBoxes` で渡すと 0 フレームとなり、購読側ではエラーの通知もない。

## 設計方針

- 音声・映像の再生処理で `rawBoxes` を識別し、既存の `notifyErrorSafely` を通じてこの形式の再生に対応していないことを通知する。プロトコル違反や `LocmafMissingReferenceError` と区別する。通常のサンプルがない Object まで一律にエラーにしない。
- 低レベルのバイト列の保持と §9.3 の参照状態の破棄を維持する。box の解析やサンプル抽出は追加しない。再生上の制限を利用者向けにも明記する。

## 完了条件

- 音声と映像の両方で `rawBoxes` からフレームを生成せず、再生非対応と判別できる通知を行う。イベントのみの通常の Object や空のステータスではこの通知を行わない。
- 元のバイト列を低レベル API で取得できる。`rawBoxes` の直後に同じ Group の delta header を適用せず、次の full header から復帰できることをテストする。
