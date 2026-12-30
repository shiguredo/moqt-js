# playout の NetEq 比較と整理 (2026-12-30)

調査日: 2026-12-30。対象は moqt-js の `src/playout/` と、その検証スクリプトである。
参照した NetEq は libwebrtc の commit `dd414f9a218bd7f19cdff8a594733cd190488fa2` である。
既存の [NetEq の採用記録](../archive/playout/NETEQ_PLAYOUT_ADOPTION.md) と
[音声の jitter buffer の予算](playout-audio-jitter-2026-12-08.md) の測定を前提に、
現在の実装と突き合わせて残す機能と整理する機能を選んだ。

## 目的

playout のコードが肥大化し、時間軸の補正・計器・計測用の重複が再生の理解と変更を難しくしていた。
NetEq の必須機構と比較し、再生に必要な処理だけを残し、重複と過剰な状態を整理する。
公開 API と計器の名前・意味は変えず、既存の E2E と単体テストが固定する挙動を維持する。

## NetEq の機構との対応

| NetEq の機構                         | 現在の実装                                                                              | 判断                                                                           |
| ------------------------------------ | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `InsertPacket` / `GetAudio` の分離   | 復号出力の到着を時間軸へ記録し、`AudioWorklet` の出力時計で PCM を取り出す              | 出力側で未着を判断する構成を維持する                                           |
| `UnderrunOptimizer` / `DelayManager` | `AudioJitterEstimator` の区間最大・忘却・重み付き分位と、時間軸の到着揺らぎ・出力先行量 | 計測に基づく2つの推定を維持し、派生キャッシュを廃止して `peaks` から直接求める |
| `DecisionLogic`                      | `AudioPlayoutScheduler` の予約上限、供給不足判定、圧縮と伸長の選択                      | 供給不足の状態と上限検査は維持し、重複する判定を整理する                       |
| `Normal` (復帰のクロスフェード)      | `AudioRenderConcealer` の実音復帰フェード                                               | 維持する                                                                       |
| `Expand` (有声・無声)                | `concealSamples` の周期繰り返しと `expandAudio` の線形予測                              | 周期解析の重複を `audioConcealment.ts` へまとめる                              |
| `Merge` (相関による位置合わせ)       | 2 ms のクロスフェードで復帰                                                             | 未実装のまま残す。相関位置合わせは行わない                                     |
| `Accelerate` / `PreemptiveExpand`    | `compressSamples` / `preemptivelyExpandSamples`                                         | 周期1つ分の伸縮を維持する。相関しきい値と探索範囲は NetEq を参考にする         |
| `BufferLevelFilter`                  | 予約の深さと出力先行量で代用                                                            | 独立した平滑化フィルタは持たない                                               |
| CNG / FEC / コーデック内部の PLC     | 未実装                                                                                  | 今回の範囲外とする                                                             |

## 今回の整理

### 削減したもの

- 周期推定の二重実装 (`analyze` / `findLag` / `refineLag` と `findTailPeriod`) を、4 kHz 間引き・相関・放物線補間の共有部品へ統合した。
  - 欠落補間とその周期解析を `src/playout/audioConcealment.ts` に分け、時間伸縮側の `src/playout/audioTimeStretch.ts` から切り離した。
  - AudioWorklet へ時間伸縮のメインスレッド専用コードをバンドルしないことを確認した。
- 描画カウンタの型・コピー・比較・差分計算と境界しきい値を `src/playout/audioRenderStatistics.ts` に集約し、`audioRenderProcessor.ts` と `audioOutputRenderer.ts` の重複をなくした。
- `AudioRenderQueue` のブロック単位の不変値 (チャンネル対応・連続性・位相) をサンプルループの外へ出し、同率かつ整数位置の直接コピー経路を追加した。
- `AudioRenderConcealer` の通常実音再生で予測音の参照とゲイン計算を省く高速経路を入れ、境界計測の更新を境界時と量子末尾だけにした。
- `AudioPlayoutTimingStats` の累積カウンタを1つの状態にまとめ、`reset` と `snapshot` の列挙を廃止した。
- `AudioJitterEstimator` の派生キャッシュ (`closedQuantileMs` / `repeatedMs` / `secondLargestMs`) を廃止し、`peaks` から直接求めるようにした。
- 復号前遅延の音声と映像の短縮量を揃える処理が `createMediaSubscriber.ts` と devtools に重複していたため、`PreDecodeDelayShortenSynchronizer` に寄せた。
- 受信側と配信側で同値だった追いつきのしきい値 (60 / 40 / 100 / 1,000 ms) を1か所にまとめた。
- 時間軸の基準差ドリフト判定の補助関数と、使われない定数・ノブを削った。
- `MediaPlayout.clearAll` が映像表示待ちの破棄処理を再実装していたため、`clearVideoQueue` を呼ぶようにした。
- 時間伸縮の波形計測 (`waveform` モードと `scripts/playout-audio-waveforms.mjs`) を削除した。
  - 同じレート組と判定を `tests/e2e/media-playout-resampling.spec.ts` と `tests/e2e/media-playout-low-pitch.spec.ts` が回帰ゲートとして実行しており、二重に持つ必要がなかった。
- 現行コードから参照されない `scripts/fixtures/playout-startup-arrivals.json` を削除した。

### 残したもの

- 予約上限 (到着予算 + 300 ms) と、実投入の成功後だけ確定する予約手順。
- 出力側の未着判定と 100 ms の補間上限、実音復帰の短いクロスフェード。
- 出力時計の停止検出と、復号出力から描画位置を観測する仕組み。
- A/V 同期の基準共有、基準差のドリフト判定、`targetLatency` による総遅延の制御。
  - NetEq の範囲外だが、MOQT の音声と映像を共通の表示時刻へ合わせるための要件である。
- 復号器の詰まりを検出して作り直す `AudioReceiveCatchUp`、復号前の意図した遅延 (`PreDecodeDelayStage`)、
  復号後の順序回復 (`AudioReservationOrder`)、計器の公開フィールド。
  - いずれも公開 API・実リレーの E2E・既存の測定で根拠が固定されており、削除すると挙動の退行になる。
- 補間の非周期音 (線形予測)、窓付き sinc のダウンサンプリング、描画位置の計測。
  - それぞれ品質・レート変換・同期の E2E と単体テストが要求している。

## 検証環境の整備

- `scripts/playout-audio-waveforms.mjs` と `waveform` モードを削除し、E2E を回帰ゲート、scripts を再現可能な計測という役割分担にした。
- `scripts/playout-measurement-guards.mjs` の `hasAvCoverage` が 48 kHz 固定だったため、サンプルレートを受け取るようにした。44.1 kHz の A/V 計測も検証できる。
- 保存先を既定のディレクトリのまま `PLAYOUT_LOG_DIR` で上書きできるようにした。
- 未テストだった `playout-output-path.mjs`、`playout-source-fingerprint.mjs`、`playout-audio-input.mjs`、`playout-log-directory.mjs` に単体テストを追加した。
- `docs/DEVELOPMENT.md` にブラウザー別の再生確認手順 (Firefox / WebKit の手動 project) を追記した。
- `tests/e2e` の型検査は今回の範囲に含めていない。既存の open issue に残す。

## 変更規模

- `src/playout/` の本番 TypeScript (`.test.ts` / `.prop.ts` を除く): 12,363 行から 12,052 行 (-311 行)。
  - `audioTimeStretch.ts` は 1,021 行から 411 行、新設の `audioConcealment.ts` (356 行) と合わせても重複が減っている。
  - `audioPlayoutTimingStats.ts` は 917 行から 874 行、`timeline.ts` は 2,188 行から 2,132 行。
- `scripts/` の playout / WebRTC 関連: 4,744 行から 4,644 行 (-100 行)。削除した 2 ファイル分を含む。
- 単体・PBT のテストは 15,591 行から 15,625 行 (+34 行、同一バッファ経路の検証を追加)。

## 残る差と制約

- `Merge` の相関位置合わせ、背景雑音、コーデック内部の PLC / FEC は NetEq と比べて未実装である。
- 適応遅延は NetEq の `BufferLevelFilter` と `DecisionLogic` の完全な移植ではなく、実測に基づく予約側の規則である。
- A/V 同期と復号器の追いつきは NetEq の範囲外であり、ブラウザーの WebCodecs / Web Audio の制約に合わせた独自実装である。
- 物理出力 (Bluetooth、スピーカー、ディスプレイ) の遅延と、実機での聴感はこの整理の対象外である。

## 検証結果

- `vp check`: 整形 (2,071 ファイル) と lint / 型検査 (943 ファイル) が成功。
- `vp run typecheck`: ルートと devtools の両方が成功。
- `vp test run`: 365 ファイル、6,620 件が成功。
- `vp run build` / `vp run build:devtools`: 成功。AudioWorklet のバンドルは 51.31 kB。
- Chromium の playout 関連 E2E (27 spec): 137 件が成功。
- Chromium production の `audio-renderer.spec.ts`: 7 件が成功。
- 実リレーの E2E は接続先が無いため実行していない。Firefox / WebKit の実機確認も未実行である。
