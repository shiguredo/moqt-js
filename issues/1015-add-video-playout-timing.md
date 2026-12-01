# 高レベル購読の映像再生計器と per-Object メタデータを公開する

- Created: 2026-12-01
- Completed: 2026-12-01
- Branch: feature/add-video-playout-timing
- Polished: {YYYY-MM-DD}

## 目的

高レベル購読 (`createMediaSubscriber`) で映像を受信・表示する利用者が、受信から表示までの内訳を測れるようにする。会議アプリのように、遅延・欠落・表示待ちのあふれを運用中に観測する用途では、受信した Object と表示したフレームの対応、表示待ちの破棄理由、キーフレームの提示状況が必要になる。

現状は音声の `AudioReceiverStats.playoutTiming` に対して映像の公開計器がなく、利用者は `VideoPlayoutOutput.present` の呼び出しを自前で観測し、`VideoReceiverStats` のカウンタから近似するしかない。`present` には Object の位置、キーフレームか、受信時刻が渡らないため、キーフレームの受信 (`keyFramesReceived`) と実際に表示したフレームを対応づけられない。また、キーフレームの増分を Object 単位の受信時刻に置けず、短い時間窓では粒度が粗くなる。

publisher 側の `VideoStats` には `framesSent` / `bytesSent` / `droppedFrames` / `keyFramesSent` があり、この issue の対象外である。

## 現状

- `src/codec/types.ts` の `VideoSubscribeOptions` には `timing` がなく、再生の入口 (`createMediaPlayout`) の `MediaPlayoutVideoOptions.timing` を高レベル購読から注入できない。高レベル購読は `VideoPlayoutTiming` を再生の入口へ渡しておらず、計器のインスタンスも利用者へ渡さない (型は公開済み)。
- `VideoReceiverStats` は受信量と復号前の破棄数だけを持ち、表示を渡した数・出し先が表示できなかった数・提示しなかった数・表示待ちの上限超過を持たない。
- `src/playout/videoPlayoutSession.ts` の `VideoPlayoutOutput.present` は `(frame, presentationMs)` の 2 引数であり、`VideoDecodeInput` は `timestampKind` と `location` だけを持つ。復号へ渡した入力の記録 (`VideoDecodeInputs`) は位置を `admit` に渡すために使われるが、`present` へは渡らない。
- 受信時刻は `src/createMediaSubscriber.ts` の `receiveVideoObject` が `ReceivedVideoObject.receivedAtMs` として順序待ちへ渡す。しかし復号へ渡す入力の記録には残らず、復号前の遅延、初期 configure の保留、Group の順序待ち、track 切替、再配信の待機を挟むと、復号時点の時刻しか得られない。
- `VideoPlayoutTiming` は queue drop と late drop だけを通知し、表示を渡した数を通知する経路がない。`present` が false または throw したフレームは、どの計器にも残らない。
- 高レベル購読専用の映像の計器型はなく、`src/mediaSubscriber/publishedTrackHandoff.ts` は待機候補の Object を保持するとき、Object 単位配送 (`bufferLeadingDeltas`) 以外では受信時刻を捨てている。

## 設計方針

### 高レベル購読の映像計器

- `src/playout/videoPlayoutTimingStats.ts` を追加し、`VideoPlayoutTimingSnapshot` とその計器クラスを持つ。高レベル購読は 1 つを保持し、購読をやり直しても累積値を消さない。
- `VideoPlayoutTimingSnapshot` は次の 4 つの累積値を持つ。`presented` は `VideoPlayoutOutput.present` が true を返した数、`presentFailed` は false を返した / throw した数、`lateDropped` は表示時刻を過ぎた、または同じ表示周期に重なって提示しなかった数、`queueDropped` は表示待ちの上限 (24 枚) を超えて捨てた数である。
- `VideoReceiverStats` に `playoutTiming` を追加し、`getStats().video.playoutTiming` で読めるようにする。
- 購読の停止、track の切替、出し先が使えなくなったときの表示待ちの破棄は、いずれの値にも含めない。計器は「再生の入口が表示の判断をしたフレーム」だけを数える。
- `VideoSubscribeOptions.timing` を追加し、`MediaPlayoutVideoOptions.timing` へ渡す。利用者の記録先とライブラリの計器の両方へ記録し、ライブラリの値を先に更新する。利用者の記録先が throw してもフレームを閉じて表示を続け、ライブラリの値は残す。
- `present` が throw した場合も `presentFailed` を数えてから再生の入口へ返し、既存の「フレームを閉じて表示を続ける」契約を変えない。

### per-Object メタデータ

- `VideoDecodeInput` に任意の `keyframe` と `arrivalMs` を追加する。`arrivalMs` は `performance.now()` と同じ軸のミリ秒である。
- `VideoPlayoutOutput.present` の第 3 引数に任意の `VideoPlayoutPresentation` を追加する。`location` は必須で、`keyframe` と `arrivalMs` は記録から引けないとき null とする。既存の出し先が 2 引数のまま実装できるよう省略可能にする。
- `VideoPlayoutRequest` に入力の情報を追加し、`MediaPlayout.pushVideo` が `VideoDecodeInputs.take` で引いた入力を `VideoPlayoutSession` へ渡す。`VideoPlayoutSession` は表示待ちの `VideoFrame` と入力を対応づけ、表示・あふれ破棄・遅延破棄・clear の各経路で対応を消す。対応は `VideoFrame` の実体をキーにし、timestamp の合成値の衝突を避ける。
- 高レベル購読は `receiveVideoObject` の入口で Object を受信した時刻を `WeakMap<MoqtObject, number>` に記録し、`decodeVideoObject` で取り出して `trackVideoDecodeInput` に渡す。順序待ち、初期 configure の保留、初期補完、復号前の遅延、track 切替は同じ `MoqtObject` の実体を保持するため、元の受信時刻を引ける。
- 再配信の待機 (`PublishedTrackHandoff`) は、引き継ぎの順序判定に使う `receivedAtMs` の契約を変えない。待機候補に届いた時点の受信時刻を新しい通知 (`onStandbyObject`) で高レベル購読へ渡し、計測用の `WeakMap` にだけ残す。Group 配送の引き継ぎでは `onObject` の `receivedAtMs` を従来どおり渡さない。
- キーフレームかは既存の `isVideoKeyFrameObject` の判定結果を載せる。
- TIMESTAMP を持たず `initialFill` も無効な映像は、復号の出力から Object を特定できないため `VideoDecodeInputs` に記録しない。この場合は `present` の第 3 引数自体を省略する。
- `VideoPlayoutTiming.recordQueueDrop` / `recordLateDrop` の `timestamp` は `VideoFrame.timestamp` であり、受信時刻ではない。受信から表示までの計測は `present` のメタデータを使うことを docs に明記する。

### ドキュメントと検証

- `docs/HIGH_LEVEL_API.md`、`docs/MEDIA_PLAYOUT.md`、`docs/PLAYOUT_DELAY.md`、`docs/ARCHITECTURE.md`、`docs/PLAYOUT.md` と JSDoc を更新する。`CHANGES.md` は CODEBASE.md の MOQT RFC ドラフト中の特別ルールにより更新しない。
- 単体テストで、計器の 4 つの値、注入した記録先への転送と throw 時の順序、`pushVideo` から `present` までのメタデータの配線、`present` の false / throw、再配信待機中の受信時刻を固定する。
- `vp check`、`tsc --noEmit` (本体と devtools)、`vp test run`、`vp pack` を通す。

## 完了条件

- `video.timing` を指定した高レベル購読で、queue drop と late drop が利用者の記録先へ届くこと。
- `getStats().video.playoutTiming` が `presented` / `presentFailed` / `lateDropped` / `queueDropped` を累積で返し、購読の停止後も消えないこと。
- `present` の第 3 引数に Object の位置、キーフレームか、受信時刻が渡り、受信の入口で記録した時刻が復号前の遅延や再配信の待機を挟んでも変わらないこと。
- TIMESTAMP を持たず `initialFill` も無効な映像では第 3 引数自体が省略されること。第 3 引数が
  渡る場合、記録に無い `keyframe` / `arrivalMs` は null になること。`initialFill` が有効なら
  第 3 引数が渡ること。
- 注入した記録先や `present` が throw しても、フレームを閉じて表示を続け、ライブラリの累積値が失われないこと。
- 追加したテストと既存のテストがすべて通ること。
- docs と JSDoc が実装と一致し、`CHANGES.md` を更新していないこと。

## 解決方法

高レベル購読の映像に、再生の累積値と per-Object メタデータを追加した。

- `src/playout/videoPlayoutTimingStats.ts` を追加し、`presented` / `presentFailed` / `lateDropped` / `queueDropped` を累積で数える `VideoPlayoutTimingStats` を購読の内部に持たせた。`VideoPlayoutTimingSnapshot` として `VideoReceiverStats.playoutTiming` から読める。`VideoSubscribeOptions.timing` で注入した記録先へ queue drop / late drop を渡し、throw してもフレームを閉じて表示を続ける。
- `VideoDecodeInput` に `keyframe` / `arrivalMs` を追加し、`VideoPlayoutOutput.present` の第 3 引数 `VideoPlayoutPresentation` へ位置・キーフレーム・受信時刻を渡す。`VideoPlayoutRequest.input` と `VideoPlayoutSession` の対応表を追加し、表示・あふれ・遅延破棄・clear で対応を消す。高レベル購読は受信入口と再配信の待機候補で受信時刻を `WeakMap` に記録し、復号時に `arrivalMs` として渡す。
- 既定出力の write が同期 throw したフレームは `presentFailed` に数える。`present` の false は「表示できなかった」と定義し、同期 throw では入口がフレームを閉じる。
- docs (`HIGH_LEVEL_API` / `MEDIA_PLAYOUT` / `PLAYOUT_DELAY` / `ARCHITECTURE` / `PLAYOUT`) を更新した。`CHANGES.md` は CODEBASE.md の MOQT RFC ドラフト中の特別ルールにより更新していない。

テスト:

- `src/createMediaSubscriber.playout.test.ts`: presented / presentFailed / queueDropped / lateDropped、注入した記録先の throw、`present` の false / throw / 同期 throw、`pushVideo` のメタデータ、停止前後の計器。
- `src/createMediaSubscriber.media.test.ts`: 受信時刻が復号前の遅延、初期 configure、Group の順序待ち、`initialFill`、再配信の待機、復号入力まで保たれること。
- `src/playout/videoPlayoutSession.test.ts`: `present` のメタデータ、false / 0 と null、表示待ちの対応表の削除、clear。
- `src/mediaSubscriber/publishedTrackHandoff.test.ts`: 待機候補の受信時刻の通知と、通知が throw しても引き継ぐこと。
- `tests/e2e/media-playout-presentation.spec.ts`: 実ブラウザの合成 timestamp 経路で `present` の第 3 引数と timestamp の 0 戻しを確認する。

`vp check`、`tsc --noEmit` (本体と devtools)、`vp test run` (5736 件)、`vp pack` を通した。E2E は CI の `e2e-test` で確認する。

## 参照

- `src/codec/types.ts` の `VideoSubscribeOptions` / `VideoReceiverStats` / `VideoStats`
- `src/createMediaSubscriber.ts` の `receiveVideoObject` / `decodeVideoObject` / `createVideoPlayoutOutput` / `createVideoPlayoutTiming`
- `src/playout/videoPlayoutSession.ts` の `VideoDecodeInput` / `VideoPlayoutOutput.present` / `VideoPlayoutTiming`
- `src/playout/mediaPlayout.ts` の `pushVideo` / `trackVideoDecodeInput`
- `src/mediaSubscriber/publishedTrackHandoff.ts` の `PublishedTrackHandoff`
- `docs/HIGH_LEVEL_API.md` の統計情報、`docs/MEDIA_PLAYOUT.md` の映像の出し先、
  `docs/PLAYOUT_DELAY.md` の確認方法、`docs/ARCHITECTURE.md` の復号入力と出力の対応、
  `docs/PLAYOUT.md` の復号入力の記録
- `CODEBASE.md` の「MOQT RFC ドラフト中の特別ルール」
