# 再生の計測

低遅延と音切れの削減を一緒に評価するための手順をまとめる。
実行した版と各試行の結果は [調査記録](archive/README.md#再生) に分けて残す。
過去の計測を再現する場合は、記録当時のリビジョンの計測コードを使う。
診断の入口は [音声再生の診断](AUDIO_GLITCH_CAUSES.md) を参照すること。
フレーム境界の波形比較と修正内容は [2026-11-06 の音声 playout 見直し](PLAYOUT_AUDIO_REVIEW.md) にある。
波形のレート変換、継ぎ目、低い声の欠落補間の回帰は E2E の
[media-playout-resampling.spec.ts](../tests/e2e/media-playout-resampling.spec.ts) と
[media-playout-low-pitch.spec.ts](../tests/e2e/media-playout-low-pitch.spec.ts) を回帰ゲートとして確認する。
この文書の計測スクリプトは、再現可能な計測と記録の保存に使う。

## 計測する境界

| 計測                   | 入力と条件                                  | 分かること                                      |
| ---------------------- | ------------------------------------------- | ----------------------------------------------- |
| DSP の単体計測         | PCM、レート、加工の上限                     | 周期判定、継ぎ目、加工した長さ                  |
| Worklet の波形比較     | 復号 PCM、出力レート、媒体時刻と再生目標    | レート変換、欠落前後の補間、継ぎ目 (E2E)        |
| Chrome WebRTC との比較 | 受信 transform で複製した同じ Opus パケット | 実 NetEq 経路と SDK の遅延、出力の差            |
| 実リレーの比較         | 実際の配信と購読、受信列、復号と再生の記録  | QUIC を含む経路の振る舞い                       |
| 実機の音響測定         | 同じ入力と実際の出力機器                    | Bluetooth、スピーカー、外部出力までの遅延と症状 |

WebTransport / QUIC の転送と媒体の再生期限は別の層である。
ブラウザー内の収録だけで実機の音質を確認したと扱わず、受信後に損失を注入した条件を
回線の輻輳まで含む損失と同一視しない。

## 用意するもの

SDK の依存関係と Chromium を [開発と検証](DEVELOPMENT.md) の手順で用意する。
Google Chrome を使う場合は `PLAYOUT_BROWSER_CHANNEL=chrome` を指定する。
日本語の音源は次のスクリプトで用意する。取得元と音源の条件は
[音源の調査記録](archive/playout/AUDIO_PLAYOUT_QUALITY_INVESTIGATION.md#日本語の音源) にある。
この準備スクリプトは macOS の say、指定した音声、ffmpeg とネットワーク接続を必要とする。

```bash
vp exec node scripts/prepare-playout-japanese.mjs
```

## 実行するモード

```bash
PLAYOUT_BROWSER_CHANNEL=chrome PLAYOUT_AV_SECONDS=6 \
  vp exec node scripts/investigate-playout-audio.mjs webrtc
```

| モード                                | 用途                                            |
| ------------------------------------- | ----------------------------------------------- |
| `dsp`                                 | 加工の単体計測                                  |
| `render` / `speech` / `live` / `long` | 合成入力と発話の再生、長時間の出力              |
| `datagram` / `datagramLive`           | 制御した媒体欠落と再生                          |
| `relay` / `avRelay`                   | 実リレーを使う音声と A/V の計測                 |
| `replay`                              | 保存した音声の到着記録を現在の予約器へ再投入    |
| `av`                                  | 音声予約と実 canvas 描画の比較                  |
| `webrtc`                              | 同じ Opus パケットによる Chrome WebRTC との比較 |

`all` は DSP、合成音声、発話、Datagram のあらかじめ決めた条件を実行する。
`relay`、`avRelay`、`replay`、`av`、`webrtc` は個別に指定する。
`--help` でモードの一覧を確認できる。

## 計測条件を選ぶ

計測は作業ツリーにある SDK を使用する。次は 4 種類の到着パターンで Chrome WebRTC と比較する例である。

```bash
PLAYOUT_BROWSER_CHANNEL=chrome PLAYOUT_AV_SECONDS=6 \
  PLAYOUT_WEBRTC_PATTERNS=clean,recurring60,jitter30,step60 \
  vp exec node scripts/investigate-playout-audio.mjs webrtc
```

`PLAYOUT_WEBRTC_PATTERNS` は上記の 4 種類を選択し、`PLAYOUT_CASE_FILTER` はケース名で絞り込む。
`av` では `PLAYOUT_AV_TRACE_FILE` に保存した A/V 到着列を指定できる。
指定した到着列が同じでも、実時間での投入と出力時計は反復ごとに変動するため、複数回測る。
`replay` は予約時刻を比較する計測であり、実音の補間量や音切れは測らない。

生データ、環境、ソースと音源のハッシュ、WAV / Float32 は
investigation-logs/playout-quality-2026-10-28/runs/ の実行ごとのディレクトリへ保存する。
この保存先は既定であり、`PLAYOUT_LOG_DIR` を指定するとそのディレクトリへ上書きできる。
相対パスは作業ディレクトリ基準で解決する。日本語音源は保存先にかかわらず
investigation-logs/playout-quality-2026-10-28/speech-input から読む。
日付を含むパスは既存の保存先の名前であり、実行日は各環境記録を読む。
収録中はソースを変更せず、解析、ビルド、別の媒体試験を並行しない。

## 収録を採用する条件

- ソース、計測コード、音源のハッシュが収録中に変わっていない
- 必要な AudioContext と AudioWorklet が実際に動き、後始末まで確認できている
- 全フレームと収録区間を確認し、収録器の例外やサンプルの欠落が無い
- 同じ Opus の比較では、送受信パケットの対応と保存パケットの再復号 PCM が一致する
- 予約時刻の観測と、出力側で実際に描画した補間・欠落の観測を区別する
- 振幅が消えて段差だけが減った結果を合格にしない

例外や欠落で無効な収録と、収録は有効だが波形を照合できない区間を分ける。
起動、定常、回復後、停止後の無送信を同じ分布へ混ぜない。
終端が分かる試験は drain と予約の終了フレームで収録完了を待つ。

## 波形と遅延を解析する

WebRTC 比較は原音、Chrome WebRTC、SDK、時間伸縮していない復号 PCM の 4 系統を同じ出力時計で収録する。
収録が終わってから、run ディレクトリを解析スクリプトへ渡す。

```bash
run_directory=investigation-logs/playout-quality-2026-10-28/runs/RUN_DIRECTORY
vp exec node scripts/summarize-webrtc-playout.mjs "$run_directory"
```

RUN_DIRECTORY は実行時に生成されたディレクトリ名へ置き換える。
保存先を上書きした場合は `$PLAYOUT_LOG_DIR` 配下の実行ディレクトリを渡す。

時間伸縮する出力には、全体で 1 個の相関や遅延を当てない。
局所的に照合し、原音の活動量、相関、競合ピークとの差で採否を決める。
符号化と復号の固定遅延の校正が不安定な条件は、原音基準の遅延を null として残す。
出力ごとに採用窓が異なるため、各出力の中央値だけで比較せず、同じ参照位置の差も確認する。

完全無音は、前後の高相関の区間から参照音声の活動が確認できるもの、静かなもの、
判定できないものに分ける。活動中の無音が 0 ms でも、判定できない区間を含む音切れ 0 の
証明にはならない。相関、段差、振幅は MOS や聴感の評価値ではない。

A/V は映像の直前 40 ms 以内の音声と組にし、それぞれの媒体時刻から求めた遅延の差を読む。
音声と映像の実際の組数を結果に残し、同じ TIMESTAMP の組数へ固定しない。
集計の百分位の定義と標本数はスクリプトごとに確認する。異なる定義の過去の表を上書きしない。

## DevTools の実経路を測る

実リレーと DevTools の購読経路を通して、遅延と A/V 同期を計測する。
日本語音源を使う場合は `PLAYOUT_SPEECH_SOURCE` に `julius`、`kyoko`、`eddy`、`grandpa` のいずれかを指定する。

```bash
PLAYOUT_RELAY_URI=<moqt-uri> vp exec node scripts/investigate-devtools-latency.mjs
```

`PLAYOUT_AV_SECONDS` は 10 から 120 の整数 (既定 20)、`PLAYOUT_BROWSER_CHANNEL` は
`chromium` または `chrome`、`PLAYOUT_STARTUP_STALL_MS` は 0 から 500 の整数 (既定 0) を指定できる。
結果は investigation-logs/devtools-audio-latency/ に保存する。
この保存先も `PLAYOUT_LOG_DIR` で上書きできる。

## 結果を記録する

対象の commit または source tree のハッシュ、ブラウザー、OS、レート、音源、条件、反復数、
採用と棄却の件数を記録する。遅延、活動確認付きの無音、不明区間、処理負荷、
振幅と継ぎ目を併記し、採用しなかった案も理由を残す。

現在の方式の説明へ測定表を複製せず、[調査記録](archive/README.md) に日付と比較元を付けて残す。
実機で未確認の範囲、実リレーの有無、再生計器だけでは見えない後段も明記する。
