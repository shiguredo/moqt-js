# LOCMAF の rawBoxes を再生できないときに非対応を明示する

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/update-locmaf-raw-boxes-playback
- Polished: 2026-12-27

## 目的

draft-einarsson-moq-locmaf-02 §8.4 / §9 は `rawBoxes` による Object の伝送を定義し、§9.4 では格納されたバイト列そのものを再構築結果とする。高レベル API の音声や映像の再生処理がこの形式からサンプルを取り出せないときに、利用者が理由を把握できるようにする。再生機能の追加は対象外とする。

## 現状

- LOCMAF の receiver モジュールの `receive` は `rawBoxes` のバイト列を `object` に保持し、`chunk` と `canonicalChunk` を null にする。`LocmafTrackPlayback.receiveObject` は `chunk` からしかフレームを抽出せず、`rawBoxes` では空配列を返す。
- Opus のサンプルを 1 個含む full header の場合は 1 フレーム得られる。対応する CMAF の moof と mdat の間に free box を挿入し `trun.data_offset` を補正したものを `rawBoxes` で渡すと 0 フレームとなり、高レベル API の購読側ではエラーの通知もない。
- 共有の `LocmafTrackPlayback.receiveObject` はフレーム配列だけを返し、高レベルの例外通知 `notifyErrorSafely` は `MediaSubscriberImpl` が持つ。`receiveObject` から例外を投げると、同じアダプターを使う devtools の購読でも復号エラーとして扱われ、映像では次のキーフレーム待ちが入る。

## 設計方針

- 通知の対象は高レベル API の音声・映像の再生処理だけとする。devtools の購読は現状の動作を維持し、`rawBoxes` を再生非対応のエラーとして扱わない。
- `LocmafTrackReceiver.receive` が成功した後に結果の `object.kind === "rawBoxes"` を判別し、参照状態の破棄・位置の更新・キャッシュの扱いを保ったまま、再生処理へフレーム配列とは別に受理結果を伝える。判別や通知のための追加の解析や、共有の再生処理からの例外送出はしない。
- 高レベル API の音声・映像で、新たに受理した `rawBoxes` の Object ごとに 1 回、`notifyErrorSafely` を通じて `onError` へ `rawBoxes` からの再生に対応していないことが分かる通常の `Error` を通知する。キャッシュヒットや無視した遅着・重複では再通知しない。解析エラーと `LocmafMissingReferenceError` の扱いは既存通りとする。通常のサンプルがない Object まで一律にエラーにしない。
- 低レベルのバイト列の保持と §9.3 の参照状態の破棄を維持する。box の解析やサンプル抽出は追加しない。
- 再生上の制限を利用者向けにも明記する。

## 完了条件

- 高レベル API の音声と映像の両方で `rawBoxes` からフレームを生成せず、新たに受理した Object ごとに再生非対応と判別できる通知を 1 回行う。キャッシュヒット・遅着・重複では再通知しない。イベントのみの通常の Object や空のステータスではこの通知を行わない。devtools の購読ではこの通知を行わない。
- 元のバイト列を低レベル API で取得できる。低レベルのテストで、`rawBoxes` の直後に同じ Group の delta header を適用せず、次の full header から復帰できることを確認する。
- 高レベル API のテストで、映像の `rawBoxes` の位置更新と復帰、音声・映像の通知と非通知の条件を確認する。`VideoDecodeOrder` を飛ばさずに `isKeyFrame: false` と `priorObjectIdGap` で位置を更新するため、同じ Group の `full` (key) → `rawBoxes` → `full` (非 key) が位置判定で欠落扱いにならないこと、および `full` → `rawBoxes` → `delta` は拒否され、その後に独立して再生可能な `full` から復帰できることをテストする。いずれの full header でも映像再生できることや、抽出できない非キーを復号すべきことは要求しない。
- 高レベル API 文書の「LOCMAF と CMSF catalog」の未対応一覧と、実装状況文書の LOCMAF の項目に、高レベル API では `rawBoxes` から音声・映像のフレームを生成できず非対応を通知することを記載する。
