# 再生 API (MediaPlayout)

再生方式と予算の概要は [音声と映像の再生](PLAYOUT.md)、MediaStream の配信と視聴は
[高レベル API](HIGH_LEVEL_API.md) を参照すること。この文書は復号済みフレームを直接渡す API を説明する。

`createMediaPlayout` は、復号済みの音声と映像を再生するための共通の入口である。内部では、
共有の時間軸、音声の再生の組み立て、映像の表示の組み立て、計器、復号へ渡した入力の対応表
(音声と映像で別の表) を 1 か所にまとめる。

`MediaPlayout` は型としてだけ公開しており、値 (コンストラクタ) は公開していない。生成には
`createMediaPlayout(options)` を使う。時間軸と組み立てのクラスも公開していない。公開している
型と値は「公開している型と値」に列挙する。

`createMediaSubscriber` (ライブラリ) と moqt-devtools はこの入口を使う。音声と映像の時間軸が
同じであること、目標の開始時刻を守るかどうか、音声だけを購読しているときの到着基準の下限と
いった判断は、すべて入口の中で行う。呼び出し側が持つのは、復号 (WebCodecs)、受信、購読の
管理、画面への反映である。

## アプリケーションが直接使う API

毎フレーム使う API は次の 5 つである。

- `trackAudioDecodeInput` / `trackVideoDecodeInput` — 復号へ渡す直前に入力の情報を記録する
- `pushAudio` / `pushVideo` — 復号の出力を渡す
- `getStats` — 統計情報を読む

再生の開始と停止、`AudioContext` の作り直しでは、続く「ライフサイクル」の API を使う。
`createMediaSubscriber` を使う場合は、この入口の API を直接呼ばない。moqt-devtools は入口を
直接使い、毎フレームの API とライフサイクルの API の両方を呼ぶ。

## パケットレベルの jitter buffer

高レベル購読と moqt-devtools は、受信した音声 Object を復号せずに `AudioJitterBuffer` へ入れ、
時間軸が決めた再生時刻に合わせて復号へ渡す。低レベルで同じ構成を使う場合は、次の API を
組み合わせる。

- `observeAudioPacket(timestampMicros, arrivalWallClockMs)` — 符号化パケットの到着を時間軸へ記録する。
  復号の出力側では到着を記録しない
- `audioPresentationPerformanceMs(timestampMicros)` — パケットの目標再生時刻を `performance.now()` と
  同じ軸で返す。`AudioJitterBuffer` の `targetPerformanceMs` に渡す
- `trackAudioDecodeInput` に `{ ..., packetBuffered: true }` を記録してから復号し、復号の出力を
  `pushAudio` へ渡す

`AudioJitterBuffer<T>` は TIMESTAMP 順のパケットバッファ、件数とバイト数の上限、同時に復号へ
渡す件数の上限、`decodeLeadMs` 前の復号、遅着と上限超過の破棄、停止時の `flush` を持つ。
時間軸とタイマーはオプションで差し替えられる。統計は `snapshot()` で読む。

## 待ち時間と直接出力

`audio.minDelayMs` は待ち時間の下限であり、0〜100 ms、既定は 50 ms である。
例えば `audio: { context, destination: context.destination, minDelayMs: 10 }` と指定できる。
同期する時間軸と音声の予約は同じ下限を使う。出力の先行量、到着の揺らぎ、
同期のために必要な待ち時間は残るため、指定値以下の実遅延を保証する設定ではない。
音声だけの再生でも、jitter buffer が有効で壁時計の TIMESTAMP を特定できるときは、
繰り返す遅着の幅と出力の先行量を足し、設定した下限から最大 500 ms まで待ち時間を調整する。
それ以外の音声単独再生は、設定した下限を到着基準の目標に使う。

この低レイヤー API は復号済みフレームの投入と出力先の管理を利用者が行う。
受信と復号を SDK に任せる場合は、高レベル API の `audio.output` / `video.output` でも
同じ出力契約を指定できる。省略時は MediaStream を返す。
video 要素での視聴と直接出力の選択は [高レベル API](HIGH_LEVEL_API.md#音声と映像の直接出力) を参照すること。

### 短い欠落時の同期

音声を `AudioContext.destination` へ出し、映像を rAF 内で canvas へ描く場合は、
`video.syncToAudioOutput: true` を指定できる。既定は `false` である。MediaStream や別の
出力キューを経由する場合は、下流の遅れを把握できないため有効にしない。

AudioWorklet がすでに描画した範囲を出力時計で引く。復号から受け取った実音の位置と、直前の
実音から進めた補間中の推定位置を区別する。予測波形の長さは最大 100 ms であり、欠落の原因や
失われた音そのものは分からない。予測不能な区間、時間伸縮や復帰の混合中、未描画の位置、
古い世代、時計を取得できない場合は、付近の観測から補外しない。

両トラックが壁時計の基準を共有しており、その提示時刻に対応する音声の位置がある場合、
映像を選ぶ周期の目標だけを補正する。補正は表示周期の半分と 20 ms の小さい方を上限とする。
共有の目標遅延、映像の破棄期限、音声の予約は変更しない。`targetLatencyMs` の指定がある場合や音声の位置を
取得できない場合は、共有の時間軸による選択に戻る。

## 作成

```typescript
import { createMediaPlayout } from "moqt-js";

const audioContext = new AudioContext();
const generator = new MediaStreamTrackGenerator({ kind: "video" });
const writer = generator.writable.getWriter();

const playout = createMediaPlayout({
  // 音声の再生。AudioContext と、予約した音を繋ぐ出力を渡す
  audio: { context: audioContext, destination: audioContext.destination },
  // 映像の表示。表示すると決めたフレームの出し先を渡す
  video: {
    output: {
      // 書き込みの次の vsync で表示されるため 1
      presentationLatencyTicks: 1,
      isAvailable: () => true,
      present: (frame, presentationMs) => {
        // 受け取ったフレームはここで表示し、writer へ渡す。所有権は戻り値にかかわらず
        // writer へ移り、閉じるのは writer の先 (ブラウザ) である。書き込みが失敗した
        // ときは出し先が閉じないため、ここで閉じる。
        // presentationMs は時間軸が決めた表示時刻 (performance.now() と同じ軸のミリ秒)。
        // 届いた順に表示するときは null
        writer.write(frame).catch(() => {
          frame.close();
        });
        return true;
      },
    },
  },
});
// 利用者の操作を受けてから、出力時計と出力側の処理を準備する。
await audioContext.resume();
await playout.prepareAudio();
```

戻り値の型は `MediaPlayout` である。`AudioContext` と映像の出し先はブラウザ依存であり、
利用側の実物を注入する。映像の出し先と表示の周期は「映像の出し先と表示の周期」を参照する
こと。

`audio` と `video` は少なくとも片方を指定する。両方を省略するか null を渡すと throw する。
省略した側は構成しないため、後から足すことはできない。

音声だけを再生する場合は `video` を省略する。

```typescript
import { createMediaPlayout } from "moqt-js";

const audioContext = new AudioContext();
// 自動再生ポリシーで suspended のまま作られることがある。利用者の操作を受けてから
// resume() する (suspended の間は currentTime が進まず、予約した音も鳴らない)
if (audioContext.state === "suspended") {
  await audioContext.resume();
}
const playout = createMediaPlayout({
  audio: { context: audioContext, destination: audioContext.destination },
});
await playout.prepareAudio();

// 受信した Object を復号へ渡す直前に呼ぶ (AudioDecoder.decode() の直前)
function onEncodedObject(decoder: AudioDecoder, chunk: EncodedAudioChunk): void {
  playout.trackAudioDecodeInput(chunk.timestamp, { timestampKind: "wallClock" });
  decoder.decode(chunk);
}

// 復号の出力で呼ぶ (AudioDecoder の output)。push だけを呼ぶ
function onDecodedFrame(data: AudioData): void {
  try {
    playout.pushAudio(data);
  } finally {
    // pushAudio は AudioData を閉じない。所有権は呼び出し側に残る
    data.close();
  }
}
```

復号器が入力の時刻を書き換える場合は、対応が確認できる元の媒体時刻を
`pushAudio(data, mediaTimestampMicroseconds)` の第 2 引数で指定する。
省略時は従来どおり `data.timestamp` を使う。再生の入力記録、予約と A/V 同期には同じ時刻を使い、
`AudioData` の時刻や PCM は変更しない。

映像だけを再生する場合は `audio` を省略する。

```typescript
import { createMediaPlayout, type Location } from "moqt-js";

const generator = new MediaStreamTrackGenerator({ kind: "video" });
const writer = generator.writable.getWriter();
const playout = createMediaPlayout({
  video: {
    output: {
      // 書き込みの次の vsync で表示されるため 1
      presentationLatencyTicks: 1,
      isAvailable: () => true,
      present: (frame) => {
        writer.write(frame).catch(() => {
          frame.close();
        });
        return true;
      },
    },
  },
});

// 受信した Object を復号へ渡す直前に呼ぶ (VideoDecoder.decode() の直前)。
// location は受信した Object の位置 (Group ID と Object ID)
function onEncodedObject(
  decoder: VideoDecoder,
  chunk: EncodedVideoChunk,
  location: Location,
): void {
  playout.trackVideoDecodeInput(chunk.timestamp, { timestampKind: "wallClock", location });
  decoder.decode(chunk);
}

// 復号の出力で呼ぶ (VideoDecoder の output)。push だけを呼ぶ
function onDecodedFrame(frame: VideoFrame): void {
  // present へ渡したフレームの所有権は出し先 (writer) へ移る。表示しないフレームは入口が閉じる
  playout.pushVideo(frame);
}
```

`AudioContext` は自動再生ポリシーにより `suspended` の状態で作られることがある。`suspended` の
間は `currentTime` が進まず、予約した音は鳴らない。利用者の操作 (クリックなど) を受けた時点で
`await audioContext.resume()` してから音を渡すこと。`createMediaSubscriber` は購読の開始時に
内部で `resume()` し、失敗は `onError` で通知する。

## オプション

```typescript
interface MediaPlayoutOptions {
  // 音声の再生。省略または null で音声を構成しない
  // (audio と video の両方を省略するか null を渡すと throw する)
  audio?: MediaPlayoutAudioOptions | null;
  // 映像の表示。省略または null で映像を構成しない
  video?: MediaPlayoutVideoOptions | null;
  // 共有の時間軸 (jitter buffer) を使うか。既定は true。
  // false のときは TIMESTAMP の対応付けと表示時刻の決定をせず、届いた順に鳴らし / 表示する
  // (音声の予算は audio.minDelayMs、既定 50 ms。admit 用の入力記録と予約の計器は動く)
  jitterBuffer?: boolean;
  // catalog から解決した総遅延の目標 (エンコーダー入力から表示まで、ミリ秒)。既定は null。
  // 基準の遅れ (TIMESTAMP から復号の出力まで) を差し引いた分を待つ。
  // 購読の途中で変わったときは setTargetLatencyMs で変える。有限数で 0 以上
  targetLatencyMs?: number | null;
  // 映像の表示待ちのキューの上限 (枚)。既定は JITTER_BUFFER_MAX_QUEUED_FRAMES (24)。
  // 時間軸が許す表示の遅れの上限もこの値から決まる。1 以上の整数
  maxQueuedFrames?: number;
  // 復号の出力で入力が引けなかったときに使う、意図した復号前の遅延 (ミリ秒)。既定は 0。
  // 復号前の遅延の段を使う呼び出し側は、その設定値を渡す。有限数で 0 以上
  intentionalDelayMs?: number;
  // 復号へ渡した入力を覚えておく上限 (音声と映像それぞれの対応表に適用)。
  // 既定は 256。1 以上の整数。超えたら古い方から忘れる
  maxTrackedDecodeInputs?: number;
}

interface MediaPlayoutAudioOptions {
  // AudioContext と、予約した音を繋ぐ出力。2 つ同時に指定する
  // (片方だけでは throw する)。鳴らす先が無いときは 2 つとも省略する
  context?: AudioPlayoutContext;
  destination?: AudioNode;
  // 計器。省略すると内部で作る。「鳴らなかった量」を自分の実行周期で画面へ出すときは、
  // 作ったものを渡して直接読む
  // (new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, performance.timeOrigin))
  timing?: AudioPlayoutTimingStats;
  // 鳴らすかどうかの選別。false を返すとその音は鳴らさず notAdmitted を返す。
  // 鳴らす先が無いときも呼ばれ、そのときは skipped が優先される。
  // throw しない契約であり、throw した場合は pushAudio が status: "error" を返す
  admit?: (input: MediaPlayoutAudioDecodeInput | null) => boolean;
  // 揃える相手 (映像) がいるかを返す。省略すると映像の出力が構成されているかで決める。
  // catalog に映像のトラックが無い購読では、映像の出力があっても揃える相手はいない。
  // 映像の出力を構成していない (video を省略した) ときは、この値によらず揃える相手はいない。
  // throw しない契約であり、throw した場合は pushAudio が status: "error" を返す
  hasCounterpart?: () => boolean;
}

interface MediaPlayoutVideoOptions {
  // 表示すると決めたフレームの出し先 (必須)。presentationLatencyTicks も指定する
  output: VideoPlayoutOutput;
  // 直接出力で、音声の出力位置に映像の選択を合わせる (既定 false)
  syncToAudioOutput?: boolean;
  // 捨てたフレームの記録先 (計器)。省略すると記録しない
  timing?: VideoPlayoutTiming;
  // 表示するかどうかの選別。false を返すとそのフレームは表示せずに閉じて notAdmitted を返す。
  // admit と output.isAvailable は throw しない契約であり、throw した場合はフレームを
  // 閉じて status: "skipped" を返す (表示しない扱いにする)
  admit?: (input: MediaPlayoutVideoDecodeInput | null) => boolean;
}
```

数値のオプションは入口で検証し、違反は throw する。`maxQueuedFrames` と
`maxTrackedDecodeInputs` は 1 以上の整数、`targetLatencyMs` / `intentionalDelayMs` は
有限数で 0 以上である。範囲外の値でハングや無音を起こさないよう、構成する前に弾く。
`drainAudio` の `maxWaitMs` も呼び出し時に検証し、範囲外なら非同期の reject になる
(`drainAudio` は Promise を返す)。

resume の Promise が解決しても実出力時計がまだ止まっている場合があるため、壁時計が
予定時刻を過ぎただけでは完了しない。実出力位置を予約と同じ軸へ戻して残りを確認し、
予約終端の描画も待つ。待機の上限はこの場合にも適用する。

`targetLatencyMs` の既定は null であり、catalog の `targetLatency`
(draft-ietf-moq-msf-02 §5.2.9) を解決した値を渡す。値はエンコーダーに入った時刻から表示
するまでの総遅延であり、基準の遅れ (TIMESTAMP から復号の出力までの最小の遅れ) はこの値に
含まれる。同じ render group と alternate group の
track が同じ値を持つことは MUST だが、音声と映像で同じ値を使うこと自体は MUST ではない。
この入口は 1 つの値しか持てないため、呼び出し側が同じ group の track に同じ値を載せて渡す
(ライブラリは catalog から解決した 1 値を渡す)。catalog の `targetLatency` が負や非有限の
ときは、宣言が無いものとして null を渡す (ライブラリはそう解決する)。

`maxTrackedDecodeInputs` の既定 256 は、音声の通常の購読では足りる。relay の cache から
まとめて復号する購読では、復号へ渡してから復号の出力が届くまでの件数が数百以上に増える
ため不足し得る。moqt-devtools は 8192 を渡す。

## 音声を構成する場合と省略する場合

`audio` を省略する (または null を渡す) と音声を構成しない。`audio: {}` のように指定すると、
鳴らす先が無くても音声を構成する。違いは次のとおりである。

| 指定                              | `getStats().audio` | `pushAudio` | `setAudioOutput`       |
| --------------------------------- | ------------------ | ----------- | ---------------------- |
| `audio: { context, destination }` | 非 null            | 鳴らす      | 差し替えられる         |
| `audio: {}`                       | 非 null            | `skipped`   | 後から出力を付けられる |
| `audio` を省略、または null       | null               | `skipped`   | throw する             |

`audio: {}` の間も、復号へ渡した入力の記録と選別 (`admit`) は行う。`pushAudio` は
`status: "skipped"` を返し、時間軸へも計器へも記録しない。鳴らし始めるときに
`setAudioOutput` で出力を付ける (`context` と `destination` は 2 つ同時に指定する)。

`video` を省略する (または null を渡す) と映像を構成しない。`pushVideo` はフレームを閉じて
`status: "skipped"` を返し、`getStats().video` は null になる。

## 公開している型と値

`src/index.ts` から公開している再生の型と値は次のとおりである。

- 入口: `createMediaPlayout` (値) と `MediaPlayout` (型のみ)
- オプション: `MediaPlayoutOptions`、`MediaPlayoutAudioOptions`、`MediaPlayoutVideoOptions`
- 復号へ渡した入力: `MediaPlayoutAudioDecodeInput` / `MediaPlayoutVideoDecodeInput`、
  `PlayoutTimestampKind`
- 復号の出力を渡した結果: `MediaPlayoutAudioResult` / `MediaPlayoutVideoResult`
- 停止: `MediaPlayoutDrainOptions` / `MediaPlayoutDrainStats`、
  `AUDIO_PLAYOUT_DRAIN_MAX_MS` (300 ms) / `AUDIO_PLAYOUT_DRAIN_CLOSE_MAX_MS` (150 ms)
- 統計情報: `MediaPlayoutStats`、`MediaPlayoutAudioStats`、`MediaPlayoutVideoStats`、
  `AudioPlayoutTimingSnapshot`、`AudioReceiveCatchUpStats`、`AudioPlayoutDelayStats`、
  `AvSyncStats` (MediaSubscriber と共通)、`TimingSummary`、
  `PlayoutDelayBreakdown`、`PlayoutTrackBreakdown`、`PlayoutUnsharedReason`、
  `AudioMissEvent`、`AudioMissReason`、`AudioMissTotal`
- 注入する実物の型: `AudioPlayoutContext` / `AudioPlayoutOutput`、`VideoPlayoutOutput`、
  `VideoPlayoutTiming`
- 計器: `AudioPlayoutTimingStats` (公開クラス)、`AUDIO_PLAYOUT_TIMING_WINDOW_MS`、
  `AUDIO_PLAYOUT_BOUNDARY_STEP_THRESHOLD`、`AUDIO_MISS_REASONS`、
  `EMPTY_AUDIO_PLAYOUT_TIMING`、`formatAudioMissEvent`、`AudioPlayoutBasis`、
  `AudioPlayoutMiss`
- 受信側の追いつき: `AUDIO_RECEIVE_CATCH_UP_MIN_MS`、`AUDIO_RECEIVE_CATCH_UP_GROWTH_MS`、
  `AUDIO_RECEIVE_CATCH_UP_JUMP_MS`、`AUDIO_RECEIVE_CATCH_UP_FLOOR_WINDOW_MS`、
  `AUDIO_RECEIVE_CATCH_UP_CONFIRM_MS`、`AUDIO_RECEIVE_CATCH_UP_COOLDOWN_MS`、
  `AUDIO_RECEIVE_CATCH_UP_SKIP_MIN_MS`、`EMPTY_AUDIO_RECEIVE_CATCH_UP`
- `present` へ渡る型: `VideoPlayoutPresentation`
- 高レベル購読が公開する型: `VideoPlayoutTimingSnapshot` (映像の再生の累積値)
- 既定値: `JITTER_BUFFER_MAX_QUEUED_FRAMES`
- パケットレベルの jitter buffer: `AudioJitterBuffer` (公開クラス)、`AudioJitterBufferOptions`、
  `AudioJitterBufferStats`、`AudioJitterPacket`

`AudioPlayoutTimingStats` のメソッド引数と戻り値の型 (`AudioPlayoutBasis` /
`AudioPlayoutMiss`) も公開している。

次の型は、音声の再生に注入する実物の型である。`AudioContext` の実物は `AudioPlayoutContext`
を構造的に満たすため、そのまま渡せる。

```typescript
interface AudioPlayoutContext {
  // AudioContext.currentTime (秒)。予約の基準であり、時計の対応を作るのにも使う
  readonly currentTime: number;
  // AudioContext のサンプルレート (Hz)。復号フレームのレートと異なる場合は、
  // AudioWorklet で連続した PCM としてレート変換する。両レートは計器にも残す
  readonly sampleRate: number;
  // AudioContext.getOutputTimestamp()
  getOutputTimestamp(): AudioTimestamp;
}

interface AudioPlayoutOutput {
  context: AudioPlayoutContext;
  // 予約した音を繋ぐ出力 (MediaStreamAudioDestinationNode など)
  destination: AudioNode;
}
```

`AudioPlayoutTimingStats` は「鳴るはずの時刻、鳴り始める時刻、鳴らなかった量」を記録する
計器であり、`audio.timing` に渡せる公開クラスである。渡さない場合は入口が内部で作る。
入口が記録に使う `recordPlay` / `recordMiss` / `recordDrain` などのメソッドと、
引数の型 (`AudioPlayoutBasis` / `AudioPlayoutMiss`) も import できる。
`record*` は入口が計器へ記録するために呼ぶ API である。アプリケーションが独自に再生を
組み立てて同じ計器へ記録する場合にも使える (計器へ記録する実装が呼ぶ)。
`recordPlay` と `recordRepairScheduled` には、予定と到着の時刻とは別に、予約開始位置
(`startMs`) と実出力位置 (`outputPositionMs`) を同じ `AudioContext` のミリ秒で渡す。
`recordStopped` には記録時刻と実出力位置の両方を渡す。経過時間だけでは未再生分を減らさない。
自分の実行周期で画面へ出すときは、次のように作って渡し、`snapshot(performance.now())` を
直接読む。

```typescript
import {
  AUDIO_PLAYOUT_TIMING_WINDOW_MS,
  AudioPlayoutTimingStats,
  createMediaPlayout,
} from "moqt-js";

const audioContext = new AudioContext();
const timing = new AudioPlayoutTimingStats(AUDIO_PLAYOUT_TIMING_WINDOW_MS, performance.timeOrigin);
const playout = createMediaPlayout({
  audio: { context: audioContext, destination: audioContext.destination, timing },
});

setInterval(() => {
  // 入口が記録した観測値を、自分の実行周期で読む
  const snapshot = timing.snapshot(performance.now());
  console.log(snapshot.playedFrames, snapshot.missedFrames);
}, 1_000);
```

## 映像の出し先と表示の周期

表示の出し先は `VideoPlayoutOutput` として注入する。高レベル API は映像トラック (Generator または Canvas capture)
の writer、moqt-devtools は canvas へ出す。`present` は true / false にかかわらず、渡された
フレームの所有権を受け取り、閉じる責任を負う。false を返したときは、表示できなかったものと
して扱い、同期の実績にも記録しない。フレームを閉じるのは出し先である。
`isAvailable` が false を返したときは、
フレームを表示せずに閉じ、表示待ちのフレームも捨てる (出せないままメモリを占め続けない
ため)。`present` と `isAvailable` は throw しない契約である。throw した場合は、入口が
フレームを閉じて表示しない扱いにする。

```typescript
interface VideoPlayoutOutput {
  // 表示先の提示遅延 (表示周期の tick 数、0〜4 の整数。実用値は 0〜2)。present() を
  // 呼んでから実際に表示されるまでの遅延を表す。canvas への描画は rAF のコールバック内で
  // その vsync に含まれるため 0、MediaStreamTrackGenerator は書き込みの次の vsync で
  // 表示されるため 1 (Chromium 156 の実測。ブラウザの仕様として保証された値ではない)
  presentationLatencyTicks: number;
  // フレームを表示する。presentationMs は時間軸が決めた表示時刻
  // (performance.now() と同じ軸のミリ秒)。届いた順に表示するフレームは null。
  // true / false にかかわらずフレームの所有権を受け取り、必ず閉じる
  // presentation は復号へ渡した入力のメタデータであり、記録から引けない項目は null
  present(
    frame: VideoFrame,
    presentationMs: number | null,
    presentation?: VideoPlayoutPresentation,
  ): boolean;
  // 今フレームを出せるか
  isAvailable(): boolean;
}

interface VideoPlayoutPresentation {
  // Object の位置 (Group ID と Object ID)
  location: Location;
  // キーフレームか。分からないときは null
  keyframe: boolean | null;
  // Object を受信した時刻 (performance.now() と同じ軸のミリ秒)。分からないときは null
  arrivalMs: number | null;
}

interface VideoPlayoutTiming {
  // 表示待ちの上限を超えて捨てたフレーム
  recordQueueDrop(timestamp: number): void;
  // 提示しなかったフレーム (表示時刻を過ぎたフレームと、同じ表示周期に重なって
  // 提示できなかったフレーム)。presentationMs は表示時刻。決められないときは同期補正前の
  // 選択の目標時刻
  recordLateDrop(timestamp: number, presentationMs: number): void;
}
```

表示は rAF の tick ごとに 1 枚だけ行う。書き込み tick の時刻に `presentationLatencyTicks` を
足した時刻を目標の表示時刻とし、その時刻に最も近いフレームを表示周期の半分の許容幅で選ぶ。
目標より古いフレームは原則として提示せずに捨てる (遅れて提示すると、次のフレームを早く
出して表示間隔が半分になるため)。ただし、目標に合うフレームがキューに無く、目標に最も近い
フレームの遅れが `MAX_PRESENTATION_LAG_MS` (20 ms) 以内なら、表示を止めないため 1 枚だけ
遅れて提示する。`presentationLatencyTicks` が 1 の `MediaStreamTrackGenerator` は、
書き込みの次の vsync で表示されるため、表示時刻の 1 tick 前に書き、遅れてよい上限も
1 tick の分だけ広げる。時間軸の映像の表示の遅れが 1 tick 未満のときは、書き込みの次の
vsync より前に表示できないため、最も近い vsync ではなく次の vsync 以降に表示される
(到着の位相により 1〜2 tick 遅れる。フレームは捨てない)。

`timing` は、捨てたフレームの記録先である。再生の入口 (`createMediaPlayout`) は映像の計器を
持たないため、計器が要る呼び出し側が注入する。高レベル購読は自分の累積値を数える計器を
渡し、`VideoReceiverStats.playoutTiming` (presented / presentFailed / lateDropped /
queueDropped) として公開する。moqt-devtools は「受信から表示までの時間」の統計へ記録する。
`presentFailed` は、出し先の `present` が false を返した、または throw したフレームの数である。
映像の計器クラス (`VideoPlayoutTimingStats`) は購読の内部でだけ使い、公開しない。同じ記録が
低レベルで要る場合は `VideoPlayoutTiming` を実装して `video.timing` に渡す。

`present` の 3 番目の引数は、復号へ渡した入力の記録から引いた per-Object のメタデータである。
`trackVideoDecodeInput` に `keyframe` / `arrivalMs` を載せると、表示するときに同じ値が渡る。
高レベル購読は受信のコールバックで記録した受信時刻と、Frame Marking
(draft-ietf-moq-loc-05 §2.3.2.2) または Group の先頭 (Object ID 0 の定義は
draft-ietf-moq-msf-02 §6.2、GOP を同じ Group に置く MUST は同 §4.1、Group ID を IDR 境界で
進める例は draft-ietf-moq-loc-05 §4.2) から判定したキーフレームかを載せる。仕様はドラフトで
あり将来変更され得る。TIMESTAMP を持たず
`initialFill` も無効な映像は復号の出力から Object を特定できないため、この記録を作らず、
`present` の引数自体を省略する。

`VideoPlayoutTiming.recordQueueDrop` / `recordLateDrop` の `timestamp` は、復号の出力の
`VideoFrame.timestamp` である。TIMESTAMP を持たないフレームは `MediaPlayout.pushVideo` が
`0` に戻すため 0 になり、受信時刻や表示予定時刻ではない。この `timestamp` からは TIMESTAMP を
持たないフレームの Object の位置を特定できない。受信から表示までの計測には、`present` の
メタデータを使う。

## 復号へ渡した入力の記録

復号の出力には TIMESTAMP の種類が無い (`AudioData`) か、Object の位置・キーフレームか・
受信時刻が分からない (`VideoFrame`)。そのため、decoder へ渡す直前に
`trackAudioDecodeInput` / `trackVideoDecodeInput` で記録し、復号の出力を push したときに対応を
引く。記録した Object の位置・キーフレームか・受信時刻は、表示するときの `present` の
per-Object メタデータにも使う。

```typescript
// TIMESTAMP の種類。音声と映像で共通 (draft-ietf-moq-loc-05 §2.3.1.1 / §2.3.1.2)
// - "wallClock": TIMESCALE が無い TIMESTAMP (Unix epoch マイクロ秒)
// - "mediaTime": TIMESCALE がある TIMESTAMP (メディア時刻)
// - "none": TIMESTAMP が無い。音声の復号には 0 を使い、映像の対応には照合用の時刻を割り当てる
type PlayoutTimestampKind = "none" | "wallClock" | "mediaTime";

// 復号へ渡した音声 Object の情報。内部の記録型の別名であり、形は次のとおりである
interface MediaPlayoutAudioDecodeInput {
  // "none" や時刻が重なった音は、種類や付加情報を覚えない (同じ時刻の古い記録も消す)
  timestampKind: PlayoutTimestampKind;
  // LOC の Object の位置 (Group ID と Object ID)。配送順序の確認と admit に使う。省略できる
  location?: Location | null;
  // 受信の入口で測った入力の遅れ (ミリ秒)。測れないときは省略する
  inputLagMs?: number | null;
  // 復号へ渡すまで実際に保持した時間 (ミリ秒)。復号前の遅延の段を使うときは、
  // 設定値ではなく実際に保持した時間を渡す
  intentionalDelayMs?: number | null;
  // パケットレベル jitter buffer から復号へ渡した音か。true のとき、復号の出力側では
  // 到着を記録しない (パケットの到着を observeAudioPacket で記録している)
  packetBuffered?: boolean;
}

// 復号へ渡した映像 Object の情報。内部の記録型の別名であり、形は次のとおりである
interface MediaPlayoutVideoDecodeInput {
  // TIMESTAMP が無い映像も、照合用の時刻から種類と位置を引ける
  timestampKind: PlayoutTimestampKind;
  // Object の位置 (Group ID と Object ID)。選別 (admit) と、present へ渡すメタデータに使う
  location: Location;
  // キーフレームか。分からないときは省略する。present へ渡すメタデータに使う
  keyframe?: boolean;
  // Object を受信した時刻 (performance.now() と同じ軸のミリ秒)。分からないときは省略する。
  // present へ渡すメタデータに使う
  arrivalMs?: number;
}
```

```typescript
import type { Location, MediaPlayout } from "moqt-js";

// 受信した Object を復号へ渡す直前に呼ぶ。track と decode をこの関数にまとめる。
// audioLocation は音声 Object の位置 (配送順序の確認と admit に使う)、videoLocation は映像
// Object の位置、inputLagMs と intentionalDelayMs は受信側で測った値である
function onEncodedObject(
  playout: MediaPlayout,
  audioDecoder: AudioDecoder,
  videoDecoder: VideoDecoder,
  audioChunk: EncodedAudioChunk,
  videoChunk: EncodedVideoChunk,
  audioLocation: Location,
  videoLocation: Location,
  inputLagMs: number,
  intentionalDelayMs: number,
): void {
  playout.trackAudioDecodeInput(audioChunk.timestamp, {
    timestampKind: "wallClock",
    location: audioLocation,
    inputLagMs,
    intentionalDelayMs,
  });
  playout.trackVideoDecodeInput(videoChunk.timestamp, {
    timestampKind: "wallClock",
    location: videoLocation,
  });
  audioDecoder.decode(audioChunk);
  videoDecoder.decode(videoChunk);
}

// 復号の出力で呼ぶ。push だけを呼ぶ (track は decode の前である)。
// 音声と映像の出力が別のコールバックに来る場合は、それぞれで同じ形にする
function onDecodedFrame(playout: MediaPlayout, audioData: AudioData, videoFrame: VideoFrame): void {
  try {
    playout.pushAudio(audioData);
  } finally {
    // pushAudio は AudioData を閉じない。所有権は呼び出し側に残る
    audioData.close();
  }
  // present へ渡したフレームの所有権は出し先へ移る。表示しないフレームは入口が閉じる
  playout.pushVideo(videoFrame);
}
```

TIMESTAMP が無い映像を記録するときは `trackVideoDecodeInput(undefined, { timestampKind: "none", location })`
の戻り値を `EncodedVideoChunk` の `timestamp` に渡す。この値は位置の照合にだけ使い、提示時刻には使わない。
TIMESTAMP がある場合は、数値の時刻と `"wallClock"` または `"mediaTime"` の種類を渡す。

復号へ渡した TIMESTAMP と復号の出力の TIMESTAMP の照合規則は、音声と映像で異なる。

- 音声は、完全一致で引けないときも、音 1 つの長さの半分までの許容の中で最も近い記録を
  引く (実測では 100 マイクロ秒程度ずれる)。それでも引けないときは、直前に分かっている
  種類で補う (10 秒以内に記録が残っているとき)。種類は TIMESTAMP に TIMESCALE があるかで
  決まり、ストリームの途中で変わらないためである。補った音は位置と遅れを使わない
  (どの Object の値か決められないため)
  許容範囲が複数の入力に重なるときは、最も近い記録でも順序の根拠にしない。
  その音は既存の隙間に差し込まず、位置を特定できない到着基準の入力として扱う。
  送信時計が大きく後退し、位置を渡していない場合は、古い Object の遅着と区別できない。
  時計の切り替わりが別途分かっている場合は `resetAudioTimeline()` で時刻基準を取り直す。
- 映像は完全一致でしか引かず、同じ時刻の入力が重なったときは入力順で引く。
  引けないフレームは `timestampKind: "none"` として扱う
  (位置も分からないため、選別には null を渡す)

照合の詳細と根拠は `docs/AV_SYNC_DECISIONS.md` の「8. 復号の出力と投入の対応づけ」を参照
すること。

## pushAudio の結果

```typescript
type MediaPlayoutAudioResult =
  | {
      status: "played";
      rebased: boolean;
      catchUpStarted: boolean;
      timestampKind: PlayoutTimestampKind;
    }
  | {
      status: "dropped";
      reason: "backlog" | "staleMedia";
      rebased: boolean;
      catchUpStarted: boolean;
      timestampKind: PlayoutTimestampKind;
    }
  | {
      status: "error";
      error: Error;
      rebased: boolean;
      catchUpStarted: boolean;
      timestampKind: PlayoutTimestampKind;
    }
  | { status: "notAdmitted"; timestampKind: PlayoutTimestampKind }
  | { status: "skipped"; timestampKind: PlayoutTimestampKind };
```

`played` は鳴らすと決めて予約した音であり、実際の描画の確認ではない。`dropped` は並べすぎ
(`backlog`) か、順序が逆転した音を既存の空きに差し込めず (`staleMedia`) 捨てた音である。
`error` は鳴らす準備の途中で失敗した音 (計器には「鳴らなかった (error)」として記録する) か、`admit` /
`hasCounterpart` が throw した音 (計器へは記録しない) である。`notAdmitted` は
`audio.admit` が false を返した音 (時間軸へも計器へも記録しない)、`skipped` は音声を構成して
いないか、鳴らす先が無い音である。`admit` は鳴らす先が無いときも呼ばれるが、戻り値は
`skipped` が優先される (`notAdmitted` より先に判定する)。`admit` と `hasCounterpart` は
throw しない契約であり、throw した場合は `status: "error"` を返す。`catchUpStarted` が true
のときは、呼び出し側が復号器を作り直す (WebCodecs の `AudioDecoder.reset()` など)。復号器の
中に溜まった音は実時間と同じ速さでしか出てこないため、鳴らす側で捨てても遅れは戻らない。
判定の条件は「内部実装」の「音声の再生の組み立て (AudioPlayoutSession)」を参照すること。

## pushVideo の結果

```typescript
type MediaPlayoutVideoResult =
  | { status: "queued"; wallClockTimestamp: number | null }
  | { status: "notAdmitted" }
  | { status: "skipped" };
```

`queued` は表示待ちへ積んだフレームである。`wallClockTimestamp` は表示時刻に使った壁時計の
TIMESTAMP であり、種類が `wallClock` で時間軸を使うときだけ入る。`notAdmitted` は
`video.admit` が false を返したフレーム (閉じている)、`skipped` は映像を構成していないか、
出し先が無いフレーム、または `video.admit` / `output.isAvailable` が throw したフレームで
ある (閉じている)。`video.admit` と `output.isAvailable` は throw しない契約である。
`output.present` は表示の周期の中で呼ばれるため戻り値に現れないが、throw しない契約であり、
throw した場合は入口がフレームを閉じて同期の実績に記録しない。表示すると決めたフレームは
出し先 (`present`) へ所有権が移り、`present` の戻り値にかかわらず閉じるのは出し先である。
表示しないと決めたフレームは入口が閉じる。

閉じた `VideoFrame` を渡してはならない。WebCodecs の仕様では閉じたフレームの `timestamp` を
読めるため、入口では検出できず、表示待ちへ積んでから `present` に渡すことになる。

閉じた `AudioData` も渡してはならない。WebCodecs の仕様では、`close()` した `AudioData` の
`sampleRate` / `numberOfFrames` / `numberOfChannels` は 0、`format` は null になり、
`timestamp` は保持される (実装によっては getter が throw することもある)。`pushAudio` は
寸法を読めない音を `status: "error"` として返す。寸法が 0 として読める実装では、計器に
鳴らなかった音として残る (getter が throw する実装では記録できない)。

## 統計情報

```typescript
interface MediaPlayoutStats {
  // 音声の再生の統計 (音声を構成していないときだけ null)
  audio: {
    rebases: number; // 鳴らす時刻の基準を取り直した回数
    drops: number; // 並べすぎなどで鳴らさなかった音の数
    concealments: number; // 補間した回数
    compressedMs: number; // 波形を詰めた合計
    expandedMs: number; // 波形を伸ばした合計。浅くなった予約の深さを戻した量
    starvations: number; // 供給不足とみなした回数。続いている間は 1 回と数える
    concealedMs: number; // 補間した合計
    latenessMs: number; // 最後の予約の目標超過。到着基準では到着 + 予算からの超過
    timing: AudioPlayoutTimingSnapshot; // 鳴るはずの時刻、鳴り始める時刻、鳴らなかった量
    catchUp: AudioReceiveCatchUpStats; // 受信側の追いつきの観測値
    delay: AudioPlayoutDelayStats; // 音声へ適用した再生予算の内訳
  } | null;
  // 映像の表示の統計 (映像を構成していないときだけ null)
  video: {
    queuedFrames: number; // 表示待ちのフレーム数
    playoutDelayMs: number | null; // 表示待ちのフレームの遅れ
  } | null;
  // 音声と映像の同期の推定値。片方を構成していないとき、時間軸を使わないときは null
  avSync: AvSyncStats | null;
}
```

`getStats().audio` / `video` は、その側を構成していないときだけ null になる。`audio: {}` で
出力を付けていない間も `audio` は非 null であり、`pushAudio` は `skipped` を返す。`avSync`
は音声と映像の両方を構成し、時間軸を使うときにだけ値を持つ。壁時計の TIMESTAMP を観測して
いるかどうかの判断は、購読しているトラックを知っている呼び出し側が行う
(`createMediaSubscriber` は音声と映像の両方で壁時計の TIMESTAMP を観測するまで null を
返す)。`AvSyncStats` の定義は「MediaSubscriber」の「統計情報」を参照すること。音声だけを
使うときは `avSync` が null のため、再生予算の内訳は
`getStats().audio.delay` (`AudioPlayoutDelayStats`) から読む。

直接出力で `syncToAudioOutput` を指定した場合は、次の値も報告する。

- `audioOutputPosition`: 今の音声出力に対応する媒体時刻 (Unix epoch マイクロ秒) と、その根拠 (`real` / `concealed`)
- `audioOutputSkew`: 最後に提示した映像の推定提示時刻で照合した、音声と映像の媒体時刻の差。`skewMs` は映像が遅いと正になり、`audioKind` はその照合に使った音声の根拠を示す

`audioOutputSkew.audioKind` は `audioOutputPosition.kind` と異なる場合がある。観測できないときは
各項目を `null` にする。`avSync.skewMs` は別々に採った直近の出力実績の差であり、
短い欠落中は前の実音の値が残る場合がある。どちらも、スピーカーの音や画面の発光を測定した値ではない。

`jitterMs`、`peakJitterMs`、`outputLeadMs` は観測が無ければ null であり、`targetMs` は実際に
適用した予算である。音声だけの自動調整では `peakJitterMs + outputLeadMs` と `audio.minDelayMs`
の大きい方を使う。例えば繰り返す遅着の推定値が 70 ms、先行量が 34 ms、下限が 50 ms なら
`targetMs` は 104 ms になる。A/V の時間軸では `jitterMs + outputLeadMs` も 100 ms を上限に
考慮する。catalog の下限と同期の補償は別に `avSync.delays` で読み、実際の待ちとずれは
`audio.timing` と併せて読む。

## 音声出力の準備

`createMediaPlayout` へ音声の出力を渡した場合は、最初の `pushAudio` より前に
`await playout.prepareAudio()` を呼ぶ。AudioContext を作り直したときも、出力の付け替えと
`resetAudioPlayback()` の後に準備を待つ。準備前の投入は `status: "error"` を返す。
実 AudioContext は `resume()` → `prepareAudio()` の順で呼ぶと、起動時の実出力時計も確認する。
意図的に停止した Context と OfflineAudioContext では、モジュールと制御の受理を確認する。
OfflineAudioContext に予約を先行投入して描画する場合は、予約後にも prepareAudio を待ってから startRendering を呼ぶ。

CSP でスクリプトの実行を制限する場合は、AudioWorklet のモジュールの読み込みを `script-src` で
許可する ([CSP3](https://www.w3.org/TR/CSP3/))。

欠落時の補間と実音への復帰は AudioWorklet が出力時計で判断する。
正常到着のたびに 100 ms 分の予測音を作る処理は行わない。
補間量と未補間区間は、値が変わったときに出力スレッドから非同期に通知されるため、
投入直後の統計値を再生済みの実績と同一視しない。`createMediaSubscriber` は媒体の購読前に準備を行う。

## 音声の再生予算の読み方

`MediaPlayout` の統計では `audio.delay` を読む。`MediaSubscriber` の統計では
`audio.playoutTiming` と `avSync.delays` を読み、moqt-devtools の表示用スナップショットでは
`audio.audioDelay` を読む。

`avSync.delays.audioDelay` は時間軸が推定した予算であり、`MediaPlayout` の `audio.delay` は
その音声に適用した予算を持つ。音声だけの購読では、直近 2 秒の揺らぎ (`jitterMs`) を観測しても
`targetMs` の計算には使わない。時計の段差で一時的に大きくなるためである。
両者とも `targetMs` に catalog の明示下限や同期の補償は含めず、実際の待ちは `audio.timing` と
遅延の内訳を併せて読む。

`outputLeadMs` は有効な出力時計で得た観測値である。時計の切り替わりと出力の初期化では、
以前の時計で得た観測を捨てる。復号の到着から学習した予算も消すには
`resetAudioTimeline()` または `resetPlayout()` を使う。時間軸を初期化した後は、再び
有効な時計を観測するまで `outputLeadMs` は null になる。

## ライフサイクル

- `prepareAudio(output?: AudioPlayoutOutput | null)` — 音声の投入前に出力側の初期化を待つ。
  引数を省略すると、現在の出力を準備する。出力を渡す場合は、音声の投入を止めた状態で準備を先行する。
  準備中に別の出力へ投入しない。出力先の付け替えは setAudioOutput で行う。
  AudioContext を作り直した場合も再度待つ。音声を構成していない場合と出力が null の場合は何もしない
- `setAudioOutput(output: AudioPlayoutOutput | null)` — 鳴らす先を差し替える (`AudioContext`
  を作り直したとき、音声の再生を止めるとき)。null を渡すと鳴らさず、以降の `pushAudio` は
  `skipped` を返す。null を渡したときは、出力の時計の対応と直前の音も捨てる (閉じた
  `AudioContext` の時計で次の音を予約しないため)。既に予約した音は `AudioContext` を閉じる
  まで鳴り続ける。音声を構成していない
  (`audio` を省略または null にした) 場合は throw する。`AudioContext` を作り直したときは、
  新しい出力を付けたあとに `resetAudioPlayback()` を呼ぶ (予約の基準を旧 `AudioContext` の
  秒のまま残さない)
- `resetAudioPlayback()` — 音声の再生の状態 (予約の基準、出力の時計の対応、追いつきの観測)
  を取り直す (`AudioContext` を作り直したとき)。計器の累積 (鳴った量、鳴らなかった量、詰め、
  補間、基準の取り直し、捨て) は購読の統計として引き継ぐため消さない
- `resetAudioTimeline()` — 時間軸から音声の状態だけを消す (音声の再生を止めたとき)。残すと
  共有の再生遅延に音声の下限が残り、映像の表示が音声を一度も再生していない購読より遅れた
  まま固定される
- `resetPlayout()` — 時間軸の基準と学習を取り直し、映像の表示待ちと復号へ渡した映像入力の
  対応表を捨てる。音声の追いつきの観測と差し込みに使う時刻基準も消す。既知の音声 Object
  の位置、PCM の予約、計器の累積は消さない
  (`preDecodeDelayMs` の設定を変えたときや、購読を始めるとき)
- `clearAll()` — 時間軸の基準と学習、復号へ渡した入力の対応表、映像の表示待ちを捨てる
  (購読の停止)。計器の累積と追いつきの観測は残す (追いつきの観測は次の
  `resetAudioPlayback()` で消える)
- `recordAudioStopped()` — 予約済みで鳴り終わっていない音を「切った量」として計器へ残す
  (出力を閉じる直前)
- `drainAudio(options)` — 予約済みの音が鳴り終わるまで待つ (停止時)。待ち時間の上限 (既定は
  `AUDIO_PLAYOUT_DRAIN_MAX_MS` = 300 ms) で鳴り終わらなかった分は「切った量」として計器へ残る。
  差し込みは、期限までに主スレッドへ受理が届いた区間だけを数える。未応答の分は、
  鳴らせた量にも切った量にも含めない
- `clearVideoQueue()` — 表示待ちの映像を捨て、予約した表示を取り消し、復号へ渡した映像入力
  の対応表も消す
- `clearVideoDecodeInputs()` — decoder の復旧・再構成後、未出力の映像入力の対応だけを消す。
  復号済みの表示待ちと時間軸は維持する。次の入力を渡す前に呼ぶ
- `clearAudioDecodeInputs()` — decoder が捨てた未出力の音声入力の対応だけを消す。予約済みの
  PCM と時間軸は維持する。復号器を作り直した場合に、次の入力を渡す前に呼ぶ
- `setTargetLatencyMs(value)` — 総遅延の目標を変える (catalog の `targetLatency` が
  更新されたとき)。0 以上の有限数だけを受け付け、範囲外は throw する。null で目標を
  使わない。catalog の負の値はライブラリが null に正規化してから渡す
- `setIntentionalDelayMs(value)` — 復号の出力で入力が引けなかったときに使う、意図した復号
  前の遅延を変える (`preDecodeDelayMs` の設定が変わったとき)
- `getStats()` — 統計情報を読む

`drainAudio` は、flush した Object の復号の出力を待つ条件 (`isFlushSettled` など) と、flush
した件数 (`flushedObjects`) も受け取れる。予約の消化は `getOutputTimestamp()` の出力位置で
判定する。位置を取得できない間は最後に取得した位置から進めない。長時間観測できない場合も
停止台帳と Worklet の未応答はそれぞれ最大 2,048 件とし、古い分を集計から外す。待ち時間の上限だけは
`performance.now()` で測る。上限で残った予約は「切った量」として記録するが、`drainAudio`
だけでは `AudioContext` を閉じない。既定の上限は `AUDIO_PLAYOUT_DRAIN_MAX_MS` = 300 ms (通常の停止) であり、
終端の停止 (`close()`) では呼び出し側が `AUDIO_PLAYOUT_DRAIN_CLOSE_MAX_MS` = 150 ms を
`maxWaitMs` に渡す。`maxWaitMs` は呼び出し時に検証し、範囲外なら非同期の reject になる
(`drainAudio` は Promise を返す)。

```typescript
interface MediaPlayoutDrainOptions {
  // drain を待つ上限 (ミリ秒)。既定は AUDIO_PLAYOUT_DRAIN_MAX_MS (300 ms)。
  // 終端の停止では AUDIO_PLAYOUT_DRAIN_CLOSE_MAX_MS (150 ms) を呼び出し側が渡す。
  // 有限数で 0 以上 (違反は非同期の reject)
  maxWaitMs?: number;
  // 復号前の段から flush した Object の復号出力を待ち終えたか。
  // false の間は drain を終えない (予約が尽きていても復号の出力がまだ届いていない)
  isFlushSettled?: () => boolean;
  // flush した Object の件数 (計器に残す)
  flushedObjects?: number;
  // flush したが、まだ復号の出力が届いていない Object の数を返す
  remainingFlushedObjects?: () => number;
}

interface MediaPlayoutDrainStats {
  pendingMsAtStart: number; // drain を始めた時点で予約されていた長さ (ミリ秒)
  requestedMs: number; // drain で待つと決めた上限の時間 (ミリ秒)
  waitedMs: number; // 実際に待った時間 (ミリ秒)
  playedMs: number; // drain で鳴らすことになった合計 (ミリ秒)
  cutMs: number; // 上限で切った長さ (ミリ秒)
  flushedObjects: number; // 停止時に復号前の段から flush した Object の件数
  undecodedFlushedObjects: number; // flush したが、drain の終了までに復号の出力が届かなかった件数
}
```

```typescript
// playout は createMediaPlayout() で作った入口、audioContext は作成に使った AudioContext である

// 停止の例 (音声を鳴らし切ってから、映像は残したまま音声だけを止める)
await playout.drainAudio({ maxWaitMs: 300 });
playout.setAudioOutput(null);
playout.resetAudioTimeline();
playout.resetAudioPlayback();
await nextAudioContext.resume();
await playout.prepareAudio();

// 購読を終える例 (すべてを捨てて、鳴っている音も止める)
playout.recordAudioStopped();
playout.setAudioOutput(null);
playout.clearAll();
await audioContext.close();
```

`setAudioOutput(null)` は以降の `pushAudio` を `skipped` にし、出力の時計の対応と直前の音を
捨てるが、既に `AudioContext` へ予約した音は鳴り続ける。予約済みの音を止めるには
`AudioContext` を閉じる (ブラウザが予約を破棄する)。`recordAudioStopped()` は閉じる直前の
残りを計器へ「切った量」として残すだけで、音は止めない。

```typescript
// AudioContext を作り直す例。oldAudioContext は作り直す前の AudioContext、
// sampleRate は音声トラックのサンプルレートである
// 出力を外すと、時計の対応と直前の音も捨てる (閉じる直前に外す)
playout.setAudioOutput(null);
await oldAudioContext.close();

const nextAudioContext = new AudioContext({ sampleRate });
playout.setAudioOutput({
  context: nextAudioContext,
  destination: nextAudioContext.createMediaStreamDestination(),
});
// 新しい出力を付けたあとに呼ぶ (予約の基準を新しい Context の秒で作り直す)
playout.resetAudioPlayback();
await nextAudioContext.resume();
await playout.prepareAudio();
```

`createMediaSubscriber` は、購読の停止で `drainAudio` → `setAudioOutput(null)` →
`clearAll()` を呼び、購読を始めるとき (`AudioContext` を作り直すとき) に
`setAudioOutput(新しい出力)` → `resetAudioPlayback()` → `resetPlayout()` → `prepareAudio()` を呼ぶ。

---

## 受信の経路で使う公開 API

受信から復号へ渡すまでを自分で組み立てるときに使う公開 API である。`createMediaSubscriber`
はこの経路を内部で組み立てるため、通常は使わない。

- `VideoDecodeOrder` — Object を復号してよいかを Group の順序と参照するフレームの欠落から
  決める (`priorObjectIdGapOf` も公開する)
- `GroupSwitchGate` — 前の Group の Subgroup の stream が開いている間、次の Group の Object を
  保留する (draft-ietf-moq-transport-23 Section 2.3.1 の順不同の到着への対応)
- `CatchUpGate` — relay の cache から追いつく途中の Object を、SUBSCRIBE_OK の
  LARGEST_OBJECT を境界に選別する (`CatchUpDecision` も公開する。
  draft-ietf-moq-transport-23 Section 9.19.17)

---
