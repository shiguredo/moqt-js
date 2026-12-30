# 音声パケット jitter buffer の導入 (2026-12-30)

調査日: 2026-12-30。対象は moqt-js の受信側音声再生 (`createMediaSubscriber` と moqt-devtools) である。

## 目的

従来の再生は、受信した音声 Object を到着時に復号し、復号済み PCM を時間軸と予約器で並べていた。
到着の揺らぎ、順序の逆転、復号器の詰まり、遅着の補修は復号後の PCM とヒューリスティックで
扱っており、NetEq の「符号化パケットを溜め、出力時計に合わせて取り出す」構造ではなかった。
破壊的変更を許容して、音声の受信経路にパケットレベルの jitter buffer を導入する。

## 構造

```text
受信した音声 Object
  → 復号前の遅延 (設定した場合)
  → LOC の解釈と復号順の判定 (AudioDecodeOrder)
  → AudioJitterBuffer
      - TIMESTAMP 順のパケットバッファ
      - 件数 256 / 4 MiB の上限、古い方から破棄
      - 目標再生時刻の 25 ms 前に、同時 4 件まで復号へ渡す
      - 目標を 500 ms 過ぎたパケットは破棄
  → AudioDecoderWrapper (WebCodecs。必要なときだけ decode)
  → MediaPlayout (時間軸・予約・出力 Worklet)
```

- `AudioJitterBuffer<T>` は `src/playout/audioJitterBuffer.ts` にあり、ブラウザ API に依存しない。
  時計とタイマーはオプションで差し替えられる。
- 目標再生時刻は `MediaPlayout.audioPresentationPerformanceMs` が返す。時間軸は
  `MediaPlayout.observeAudioPacket` で符号化パケットの到着を学習する。復号の出力側では
  到着を重ねて記録しない (`MediaPlayoutAudioDecodeInput.packetBuffered`)。
- 復号へ渡したパケットの出力が届いたら `noteDecoded()` で待ち件数を戻し、次のパケットを
  取り出す。停止・設定変更・復号器の破棄では保持分を `flush` または `clear` する。
- ライブラリ (`createMediaSubscriber`) と DevTools (`useSubscriber`) は同じ実装を使う。
- 映像は従来どおり受信時に復号し、復号済み `VideoFrame` を `PlayoutBuffer` で保持する。
  パケットレベルの jitter buffer は今回音声だけである。

## 設定の切り替えと停止

- 音声の Audio Config が変わるときは、古い設定で保持しているパケットを先に復号へ流してから
  復号器を再構成する。
- 停止時は復号前の段と復号順の保留に加え、jitter buffer の保持分も復号へ流してから drain する。
  停止の flush で流した Object は `drainFlushed` として保持し、jitter buffer を挟んでも
  drain の未復号件数に数える。
- 復号器のエラー後と再購読では jitter buffer を破棄し、古いパケットを次の購読へ持ち越さない。
- 追いつき (`AudioReceiveCatchUp`) の観測は残し、パケット jitter buffer が意図的に待たせた分を
  出力の遅れから差し引いて復号器の遅れだけを見る。

## NetEq との比較

| NetEq の機構                         | 今回の実装                                                          | 残る差                                                                                                      |
| ------------------------------------ | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `InsertPacket` / `GetAudio` の分離   | パケットバッファへの挿入と、目標再生時刻に合わせた復号の取り出し    | 取り出しは AudioWorklet からの pull ではなく、メインスレッドのタイマーと出力時計の予測で行う                |
| `DelayManager` / `UnderrunOptimizer` | 時間軸がパケットの到着と TIMESTAMP から基準の遅れと揺らぎを学習する | 遅延目標の計算は既存の時間軸に残しており、jitter buffer 内に独立したクラスは持たない                        |
| `DecisionLogic`                      | 予約器が圧縮・伸長・破棄を決め、出力 Worklet が補間する             | Normal / Expand / Merge / Accelerate / PreemptiveExpand を jitter buffer 内の単一の状態機械としては持たない |
| `Expand` / `Merge`                   | 出力側の周期補間と 2 ms の復帰フェード                              | `Merge` の相関位置合わせは未実装                                                                            |
| `Accelerate` / `PreemptiveExpand`    | 既存の `audioTimeStretch.ts` の周期単位の短縮と伸長                 | 変更なし                                                                                                    |
| コーデック内部の PLC / FEC           | WebCodecs の `AudioDecoder` を使う                                  | `AudioDecoder` に明示的な PLC / FEC 操作が無いため未対応                                                    |

## 破壊的変更

- `AudioJitterBuffer` と型 (`AudioJitterBufferOptions` / `AudioJitterBufferStats` / `AudioJitterPacket`) を `moqt-js` から公開した。
- `MediaPlayout` に `observeAudioPacket` と `audioPresentationPerformanceMs` を追加した。
- `MediaPlayoutAudioDecodeInput` に `packetBuffered` を追加した。
- `AudioReceiverStats.framesReceived` は、jitter buffer へ入れる判定まで進んだ件数を数える。
  復号の完了を待たずに増える点は従来と同じだが、jitter buffer が保持している間も含む。
- 既存のテストは、復号が到着時ではなく目標再生時刻の 25 ms 前になることを前提に更新した。

## 検証

- `src/playout/audioJitterBuffer.test.ts`: 挿入順と復号順、decodeLead、同時復号数の上限、
  遅着と上限超過の破棄、flush、受け付けなかったときの再試行、clear、refresh を固定する。
- `src/playout/audioJitterBuffer.prop.ts`: 任意の到着列で、順序・上限・件数の不変条件を検証する。
- `tests/e2e/media-subscriber-audio-jitter-buffer.spec.ts`: 実 Opus デコーダーと実 AudioContext で、
  受信直後は復号せずパケットとして保持し、目標時刻に復号され、復号済みより古いパケットを
  捨てることを検証する。
- 既存の単体・PBT・Chromium E2E (playout、購読、DevTools の音声) を再実行する。

最終検証の結果:

- `vp check`: 整形 2,076 ファイル、lint / 型検査 947 ファイルが成功。
- `vp run typecheck`: ルートと devtools が成功。
- `vp test run`: 367 ファイル、6,629 件が成功。
- `vp run build` / `vp run build:devtools`: 成功。
- Chromium の playout 関連 E2E (28 spec): 138 件が成功。
- DevTools の音声・同期 E2E: 26 件が成功。
- Chromium production の `audio-renderer.spec.ts`: 7 件が成功。
- 実リレー、Firefox / WebKit、物理出力での確認はこの環境では実行していない。

## 残る課題

- 映像のパケットレベル jitter buffer と、映像の復号を必要なときだけ行う経路は未実装である。
- jitter buffer の観測値 (`snapshot`) はまだ高レベル API の統計へ公開していない。
- 遅延目標と再生判断は時間軸・予約器・出力 Worklet に分かれており、NetEq の `DelayManager` と
  `DecisionLogic` のように 1 か所へまとめる余地がある。
- 実リレー、Firefox / WebKit、物理出力での確認はこの環境では実行していない。
