/**
 * 音声と映像の表示時刻を決める時間軸
 *
 * 同じ render group の track は同じ targetLatency を持ち (draft-ietf-moq-msf-02 §5.2.9)、
 * 同時に描画するよう設計されている (§5.2.12)。LOC の TIMESTAMP は Timescale が無ければ
 * Unix epoch マイクロ秒の壁時計である (draft-ietf-moq-loc-05 §2.3.1.1)。
 *
 * 表示時刻 = TIMESTAMP + 基準の遅れ + 表示の遅れ
 *
 * - 基準の遅れ: トラックごとの「復号の出力の壁時計の時刻 - TIMESTAMP」の直近 10 秒の
 *   最小値 (ミリ秒)。受信側と送信側の時計のずれと、経路と復号の最小遅延を含む。遅れは
 *   到着ではなく復号の出力の時刻で測る (表示できる時刻には復号の時間も含まれるため)
 * - 表示の遅れ: トラックごとの jitter buffer の遅延 (ミリ秒)。経路の揺らぎから求める
 *   - 音声と映像の揺らぎは直近 2 秒の百分位で求める。映像は揺らぎそのものを使う
 *   - 音声は、繰り返す一時的な遅着を別の推定 (`AudioJitterEstimator`: 500 ms の区間ごとの
 *     最大値を約 30 秒覚える) でも求める。音声単独ではこの推定に出力時計の先行量を足す
 *     (`audioOnlyDelayMs`)。共有の時間軸では直近 2 秒の百分位と先行量の和も 100 ms を上限に
 *     考慮し、大きい方を使う (`updateAudioDelay`)。いずれも既定の下限は 50 ms
 *   - 追いつき中と停滞後のまとめた復号を分布へ混ぜず、古い観測が消えたら必要値へ戻す
 * - A/V 同期: 基準を共有できるときは先行側を同じ表示時刻へ揃える。
 *   合わせる量は「基準の遅れ + 表示の遅れ」の差であり、直近の経路の遅れではない。
 *   基準を共有できない場合だけ、音声の到着予算へ許容幅を残して映像を合わせる。
 *   いずれも両方に新しい復号出力の時刻が必要であり、停止した相手に向けた補償は徐々に戻す。
 *   ただし基準の差を補償する量は
 *   `PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS` までにする。既知のバッファの差と出力の残差は
 *   別に補償する。時計のずれの証拠を見たかどうかに
 *   関わらず常に掛ける (実測では、証拠を見る前に音声の TIMESTAMP が 600 ms 段差でずれ、
 *   段差を揺らぎとして学習した音声の遅延へ映像を合わせて 600 ms 足し、映像が 500 ms
 *   遅れたまま数十秒戻らなかった)。現在の到着の分布と音声の予約から毎回引き直し、
 *   過去の同期の待ちを、次の自動予算の下限として保持しない
 * - `targetLatency` はエンコーダーに入った時刻から表示するまでの総遅延であり
 *   (draft-ietf-moq-msf-02 §5.2.9。壁時計は §11.6 の Unix epoch ミリ秒)、基準の遅れを
 *   差し引いた分が 2 つのトラックの表示の遅れの下限になる。基準の遅れが負のときは総遅延と
 *   して解釈できないため、従来どおり TIMESTAMP からの相対の下限として扱う。同期の制御の
 *   分はその上に乗る
 * - 表示の遅れの上限: `MAX_PLAYOUT_DELAY_MS` と、表示待ちのキューが吸収できる長さの
 *   小さい方を表示の遅れに掛ける。基準の遅れは送受信の時計のずれでありキューを消費しない
 *   ため、上限は掛けない
 * - 2 つのトラックの基準の差が、表示の遅れの上限から下限を引いた閾値を超えたら同期しない。
 *   TIMESTAMP が壁時計からずれているトラック (音声のドリフトなど) に、もう片方を
 *   合わせないため
 * - 同期しない側が音声のときは、同期をやめずに映像だけを音声へ合わせる。音声の TIMESTAMP が
 *   信用できないと基準は共有できないが、音声の並べ方は分かっている (「到着 + 到着基準の
 *   再生の遅れ」= `audioArrivalPlayoutDelayMs`) ため、映像の到着からの遅れをその値へ
 *   合わせられる。合わせないと 2 つのトラックの相対関係を見る相手がいなくなり、音声と
 *   映像が別々に並ぶ (実測では音声が 195 ms、映像が 98 ms で 100 ms のずれが残っていた)
 * - 基準の差が `PLAYOUT_BASE_DRIFT_MS` を超えて動いたまま (`PLAYOUT_BASE_DRIFT_CONFIRM_MS`
 *   の間) 続いたら (差が経路の遅れではなく時計のずれである)、大きさの閾値を待たずに同期
 *   しない。合わせると片側の表示の遅れが上限まで伸びて戻せなくなるためである。動いた幅が
 *   元へ戻る一瞬の動き (読み出しが遅れた分の差) では共有を解除しない。同期しない間は、
 *   その時点までに足した分を毎秒 `PLAYOUT_DELAY_DECAY_MS_PER_SECOND` までで戻す
 *
 *   動きを見る値には直近の窓 (`BASE_DIFFERENCE_RECENT_WINDOW_MS`) の最小値の差を使う
 *   (窓全体の最小値の差は、遅れる向きのずれでは窓が埋まるまで動かない)。ただし短い窓は
 *   経路と復号が一瞬つまずくだけでも大きく動くため (実測: CI の 4 vCPU の runner で毎秒
 *   200 ms 前後の速さで 1000 ms 近く往復し、窓全体の差は 3 ms 以内で安定していた)、
 *   待たずに判定するのは 1 回の記録で段差として現れたか、表示時刻が使う基準 (窓全体の
 *   最小値) の差も同じ向きに動いているときだけにする (`updateBaseDifferenceDrift`)
 * - 同期をやめた後は、閾値が動いても往復させないために `PLAYOUT_BASE_UNSHARED_HOLD_MS`
 *   の間は戻さない。ただし解除のきっかけになった動きが去って差が元の水準へ戻った状態が
 *   `PLAYOUT_BASE_UNSHARED_RELEASE_MS` 続いたら、往復の恐れが無いため保持を待たずに戻す
 * - 遅延の内訳 (基準の遅れ・jitter buffer の遅延・足した分・共有できているかとその理由・
 *   差の動き・解除の判断) は `delayBreakdown` が返す。音声と映像の遅れを比べて改善する
 *   ために使う
 *
 * ブラウザ API に依存せず、時刻は引数で受ける (`performance.now()` と
 * `performance.timeOrigin` は呼び出し側が渡す)。
 */

import { AudioJitterEstimator } from "./audioJitterEstimator";
import type { AudioOutputMediaPosition, AudioOutputSkew } from "./audioOutputSync";
import { TimedValues } from "./timedValues";

/** 時計と経路の最小の遅れを求める直近の窓 (ミリ秒) */
export const PLAYOUT_WINDOW_MS = 10_000;

/** 到着の揺らぎを使う窓。時計の基準の 10 秒と分け、一度の停滞を保持し続けない。 */
export const PLAYOUT_JITTER_WINDOW_MS = 2_000;

/** 到着と出力時計から求めた、音声の再生予算の内訳。未観測の値は null とする。 */
export interface AudioPlayoutDelayStats {
  /** 直近 2 秒の到着の揺らぎの百分位 (ミリ秒)。未観測なら null */
  readonly jitterMs: number | null;
  /**
   * 繰り返す一時的な遅着から求めた、吸収すべき遅れ (ミリ秒)。未観測なら null
   *
   * 500 ms の区間ごとの遅れの最大値を約 30 秒覚え、その 95 百分位と、直近で繰り返した
   * 遅れの大きい方を 10 ms 刻みへ切り上げる。10 ms 以下は 1 ms 単位の値になる
   * (src/playout/audioJitterEstimator.ts)
   */
  readonly peakJitterMs: number | null;
  /** 今予約できる最早位置の先行量の p95 (ミリ秒)。有効な出力時計が未観測なら null */
  readonly outputLeadMs: number | null;
  /** 自動予算 (ミリ秒)。catalog の明示下限と同期の補償は別に扱う */
  readonly targetMs: number;
}

/**
 * 表示時刻の後に届くことを許すフレームの数 (1 秒あたり)
 *
 * 表示時刻の後に届いたフレームは、その表示周期に描けず止まりになる。見る側が感じるのは
 * 1 秒あたりの止まりの数であり、同じ割合で遅れを許すと、配信 fps が高いほど止まりが
 * 増える (5% なら 30 fps で 1 秒に 1.5 回、120 fps で 6 回)。許す数を 1 秒あたりで決め、
 * 再生遅延の目標にする揺らぎの百分位を配信 fps から求める (`playoutDelayPercentile`)
 */
export const LATE_FRAMES_PER_SECOND = 1;

/**
 * 再生遅延の目標にする揺らぎの百分位の下限
 *
 * 配信 fps が低い (20 fps 以下) と 1 秒に 1 枚は 5% を超えるため、95% のフレームは
 * 表示時刻までに届く長さを保つ。経路のまれな大きな遅延の跳ね (数分に数回、300 ms 前後)
 * まで吸収しようとすると、常に大きく遅れて表示することになるため、百分位は 100% にしない
 */
export const MIN_PLAYOUT_DELAY_PERCENTILE = 0.95;

/** 表示の遅れの上限 (ミリ秒)。これ以上遅らせるよりは、止まりを受け入れる */
export const MAX_PLAYOUT_DELAY_MS = 500;

/** 追いつき中かを確かめる間隔 (ミリ秒) */
export const CATCH_UP_CHECK_INTERVAL_MS = 250;

/**
 * 追いつき中とみなす、`CATCH_UP_CHECK_INTERVAL_MS` の間の基準の遅れの下がり幅 (ミリ秒)
 *
 * 実時間の 1.1 倍の速さで追いつく場合も 25 ms 下がる。live に追いついた後の経路の
 * 最小の遅延の変化 (数ミリ秒) より十分大きくする
 */
export const CATCH_UP_MIN_BASE_DROP_MS = 20;

/** 基準を共有できない間に、同期の補償を戻す速さ (ミリ秒 / 秒) */
export const PLAYOUT_DELAY_DECAY_MS_PER_SECOND = 20;

/**
 * 遅れが基準からこれ以上離れたら、TIMESTAMP の飛びとみなして基準を取り直す (ミリ秒)
 *
 * publisher の時計の変更や別の publisher への切り替えで TIMESTAMP が大きく戻ると、以降の
 * フレームがすべて遅れて見えて再生遅延が上限に張り付き、大きく進むとフレームが先の時刻で
 * 待ち続ける。再生遅延の上限 (500 ms) と通常の揺らぎより十分大きくする
 */
export const PLAYOUT_DISCONTINUITY_MS = 2_000;

/**
 * 音声の再生遅延の下限 (ミリ秒)
 *
 * 壁時計の TIMESTAMP を持たない音 (TIMESTAMP 無し、Timescale あり) と、時間軸がまだ
 * 音声を観測していないときに使う。観測できる音声でも、到着の揺らぎと出力の先行量の
 * 合計がこの値を下回る間は同じ予算にする。基準を共有できないときは、映像を音声の
 * 到着基準の再生へ合わせるため、予約側と同じ値を使う。
 *
 * 2026-10-15 の実リレーの実測 (60 秒の配信と購読、下限だけを変えて交互に 3 回) で決めた。
 * 適用中の目標は、当時の揺らぎの学習が下限を超えていなければ下限そのものになる:
 *
 * | 下限  | 適用中の目標 | 鳴り始め p50 | 時間圧縮 / 60 秒 | 補間     | 基準の取り直し |
 * | ----- | ------------ | ------------ | ----------------- | -------- | -------------- |
 * | 80 ms | 80 ms        | 78.6〜95.3   | 5〜9 ms           | 0〜17 ms | 0              |
 * | 50 ms | 50 ms        | 45.6〜67.7   | 32〜65 ms         | 0〜8 ms  | 0              |
 * | 30 ms | 30〜40 ms    | 34.6〜56.8   | 496〜1143 ms      | 0〜48 ms | 3 回中 1 回で 2 |
 *
 * 揺らぎの学習が下限を超えたときは、そちらが使われる (この実測では jitter 100〜140 ms の
 * とき、適用中の目標は当時の上限の 100 ms になり、下限の値は効かなかった)。下限は経路が静かなときに遅延を
 * 積まないための値である。50 ms は時間圧縮を 60 秒で 65 ms 以下 (鳴らす音の 0.1 % 程度) に
 * 保ったまま 80 ms より 30 ms 低く、30 ms は圧縮が 1 桁増えるため採らない
 */
export const AUDIO_PLAYOUT_DELAY_FLOOR_MS = 50;

/**
 * 映像と同期する音声を到着基準で並べるときの予算の上限 (ミリ秒)
 *
 * 音声の予約と、基準を共有できないときに映像を音声の到着基準へ合わせる処理で同じ上限を使う。
 * 時刻基準の自動予算でも、直近 2 秒の百分位だけで決まる分はこの値までにする
 * (`updateAudioDelay`)。
 */
export const AUDIO_PLAYOUT_ARRIVAL_DELAY_MS = 100;

/**
 * 映像と同期する音声を到着基準で並べるときの予算 (ミリ秒)
 *
 * 学習した値 (`learnedDelayMs`) は経路の揺らぎを吸収するために必要である。ただし上限
 * (`AUDIO_PLAYOUT_ARRIVAL_DELAY_MS`) を超える分は使わない。TIMESTAMP が壁時計から
 * ずれているトラックでは、ずれそのものを揺らぎとして学習してしまうためである。下限は
 * 共有の時間軸と同じ設定値 (既定 `AUDIO_PLAYOUT_DELAY_FLOOR_MS`) にする。
 *
 * 呼び出し側 (音声を鳴らす時刻を決めるとき) と時間軸 (映像を合わせるとき) の両方がこの
 * 規則を使う。値がずれると A/V の合わせ先がずれる
 *
 * @param learnedDelayMs - 共有の時間軸が学習した再生の遅れ (ミリ秒)
 */
export function audioArrivalPlayoutDelayMs(
  learnedDelayMs: number,
  minimumDelayMs = AUDIO_PLAYOUT_DELAY_FLOOR_MS,
): number {
  return Math.min(Math.max(learnedDelayMs, minimumDelayMs), AUDIO_PLAYOUT_ARRIVAL_DELAY_MS);
}

/**
 * 表示待ちのキューの上限のうち、揺らぎで一時的に増える分として空けておく枚数
 *
 * 再生遅延は (上限 - この枚数) 枚分のフレーム間隔までに抑える。フレーム間隔が短い
 * (120 fps など) ほど長く待てない
 */
export const PLAYOUT_QUEUE_HEADROOM_FRAMES = 4;

/**
 * 2 つのトラックの基準の差の閾値の下限 (ミリ秒)
 *
 * 閾値は表示の遅れの上限から下限を引いた値になる。これが 0 に近いと、同期の制御と解除を
 * 往復して基準の学習とキューの到着順化が繰り返し起きるため、下限を置く
 */
export const PLAYOUT_BASE_MAX_DIFFERENCE_MIN_MS = 100;

/**
 * 2 つのトラックの基準の差が、この幅を超えて動いたら時計がずれているとみなす (ミリ秒)
 *
 * 差が大きいだけなら「経路と復号の遅い側」であり、同期の制御で合わせられる。しかし
 * 差が動き続ける場合、それは経路の遅れではなく、片方の TIMESTAMP が壁時計から
 * ずれていくこと (音声の TIMESTAMP が毎秒 20〜50 ms ずれるドリフトなど) を意味する。
 * ずれ続ける差を合わせると、
 * もう片方の表示の遅れが上限まで伸びて戻せなくなるため、動きで見分ける。
 *
 * 実時間に対する時計の進み方の違いは 500 ppm (毎秒 0.5 ms) 未満であり、経路と復号の
 * 最小遅延の差も毎秒ミリ秒の桁でしか動かない。したがってこの幅を超える動きは時計の
 * ずれとみなしてよい
 */
export const PLAYOUT_BASE_DRIFT_MS = 50;

/**
 * 差が基準から離れたまま、この時間が続いたら時計がずれているとみなす (ミリ秒)
 *
 * 動きが一過性かどうかは、動いた幅では分からない。読み出しが一瞬遅れただけでも差は
 * `PLAYOUT_BASE_DRIFT_MS` を超えて動き、元へ戻る (実測では 95 ms)。元へ戻る動きで共有を
 * 解除すると、`PLAYOUT_BASE_UNSHARED_HOLD_MS` の間は戻らないため、A/V の基準の共有が
 * 一瞬の読み出しの遅れで 30 秒失われる。そこで、離れた幅がこの時間続いたときだけ時計の
 * ずれとみなす。基準 (離れる前の水準) へ戻れば、その動きは一過性だったと分かる。
 *
 * 音声の TIMESTAMP が毎秒 20〜50 ms ずれるドリフトのように離れた幅が縮まらないずれは、この待ちの
 * 間に検出できる。実際には毎秒 20〜50 ms で動くため、後述の段差とみなす幅を超えるのは
 * 4 秒程度であり、待ち時間より早く検出できる。検出が遅れる分だけ相手へ足す遅延が増えるが、
 * 足す量は `PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS` で抑えられるため、上限までで留まる
 */
export const PLAYOUT_BASE_DRIFT_CONFIRM_MS = 6_000;

/**
 * この幅を超えて離れた動きは、待たずに時計のずれと判定する (ミリ秒)
 *
 * 配信側も 200 ms 以上の段差は音声の時計そのものが飛んだとみなして補正を取り直す
 * (`src/audioTimestampClock.ts` の `AUDIO_TIMESTAMP_OFFSET_STEP_MICROS` と同じ値)。
 *
 * 待たずに判定してよいのは、次のどちらかである (`updateBaseDifferenceDrift`)。
 *
 * - 1 回の記録で `BASE_DIFFERENCE_JUMP_MS` を超えて水準から離れた (段差そのもの)
 * - **表示時刻が使う基準の差も同じ向きに動いている** (基準が動く向きのずれ)
 *
 * 動きを見る短い窓の最小値の差は、経路と復号がつまずくとこの幅を超えて動く (実測: CI の
 * 4 vCPU の runner で毎秒 200 ms 前後の速さで 1000 ms 近く往復した)。どちらも満たさない
 * 動きは到着と復号の乱れであり得るため、持続の確認 (`PLAYOUT_BASE_DRIFT_CONFIRM_MS`) を待つ
 */
export const PLAYOUT_BASE_DRIFT_STEP_MS = 200;

/**
 * 基準の差の動きを見る窓 (ミリ秒)
 *
 * 履歴に残す長さである。動きの速さ (`baseDriftMsPerSecond`) はこの窓の最も古い記録と
 * 今の差から求める
 */
export const PLAYOUT_BASE_DRIFT_WINDOW_MS = 5_000;

/**
 * 基準の差が 1 回の記録で水準からこれ以上離れたら、待たずに段差とみなす (ミリ秒)
 *
 * 段差 (時計そのものが飛ぶ) は 1 回の記録で現れる。経路と復号の乱れは、短い窓の最小値が
 * 入れ替わることで現れるため、記録の間隔 (250 ms) では数十 ms ずつしか動かない (実測:
 * CI の 4 vCPU の runner では毎秒 200 ms 前後の速さ、記録 1 回で 50 ms 程度)。段差と
 * みなす幅 (200 ms) より小さく、乱れの速さより十分大きい値にする
 */
const BASE_DIFFERENCE_JUMP_MS = 150;

/**
 * 基準の差が動いていないとみなす、記録 1 回あたりの変化 (ミリ秒)
 *
 * 定常状態の差は 1 ms 程度しか動かない (実測)。時計のドリフトは毎秒 20〜50 ms であり、
 * 記録の間隔 (250 ms) では 5〜12 ms 動く
 */
const BASE_DIFFERENCE_QUIET_MS = 5;

/**
 * 基準の差が落ち着いたとみなすのに必要な、動きが無い時間 (ミリ秒)
 *
 * 購読の直後は、relay の cache から届いた分と購読を始めるまでにたまった分をまとめて
 * 復号しており、基準の遅れが数百 ms から数秒動く。落ち着く前の動きを時計のずれとみなすと、
 * 共有を `PLAYOUT_BASE_UNSHARED_HOLD_MS` (30 秒) 解除してしまい、観測がすべて解除された
 * ままになる (実測: 1 vCPU の runner でも手元でも 5 回中 3 回起きた)
 */
const BASE_DIFFERENCE_SETTLE_MS = 3_000;

/**
 * 基準の差が落ち着かないままでも判定を始めるまでの時間 (ミリ秒)
 *
 * 音声の TIMESTAMP が毎秒 20〜50 ms ずれるドリフトのように差が動き続ける場合は落ち着くことがない。いつまでも判定を
 * 始めないと、ずれを見つけられない。ドリフトは毎秒 20〜50 ms で動くため、この時間で水準を
 * 決めても、段差とみなす幅 (`PLAYOUT_BASE_DRIFT_STEP_MS`) を超えるのは 4 秒程度後であり、
 * 検出は遅れない
 */
const BASE_DIFFERENCE_START_MS = 10_000;

/**
 * A/V 同期で補償する基準の差の上限 (ミリ秒)
 *
 * 基準には経路の最小遅延だけでなく、送信側の時計のずれも含まれる。後者に際限なく
 * 合わせないため、基準の差にだけ保護を掛ける。自分で決めたバッファの差と、出力の
 * 時計で測った残差は別に補償する。最終的な待ち時間はキューと表示の上限で切る
 */
export const PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS = 100;

/**
 * いったん基準を共有しないと決めた後、判定を戻さない時間 (ミリ秒)
 *
 * 閾値は「表示の遅れの上限 - そのトラックの遅延」で決まるため、jitter buffer の目標遅延が
 * 段差で動くたびに閾値も動く。実測では差が 300 ms でほぼ動かないまま、音声の目標遅延が
 * 380 ms と 100 ms を行き来して閾値が 120 ms と 400 ms を行き来し、13 秒間に 5 回
 * 共有と解除を往復した。往復のたびに、足した分を戻して (間に合わないフレームを捨てる)
 * すぐ足し直す (表示が待って止まる) ことになるため、しばらくは戻さない
 */
export const PLAYOUT_BASE_UNSHARED_HOLD_MS = 30_000;

/**
 * 解除の原因が去って差が戻った状態が、この時間続いたら保持を解除する (ミリ秒)
 *
 * 保持は「差が同じ水準のままで、表示の遅れの上限から決まる閾値だけが動く」場合に必要で
 * ある (`PLAYOUT_BASE_UNSHARED_HOLD_MS`)。逆に、解除の原因が去って差が戻ったなら、同じ
 * 水準へ留まる理由は無い。戻ったかどうかは、動きの判定が解けていること・直近に往復して
 * いないこと・差が閾値の内側にあること・差が水準へ戻っていることで見る
 * (`canReleaseUnsharedHold`)。
 *
 * 実測 (CI の 4 vCPU の runner、run 38023970857) では、購読の直後に relay の cache から
 * 届いた分をまとめて復号している間だけ差が 1 秒近く開き、復号が実時間に追いつくと 5 ms
 * 前後へ戻った。この一過性の動きで解除した後、30 秒の保持がそのまま効き、25 秒の観測が
 * すべて解除のままになった。
 *
 * 続ける時間は、実リレーの観測が解除の判断を待たない長さにする。観測は受信側の基準の遅れが
 * 3 秒 (`tests/e2e/relay/audio-timestamp.spec.ts` の `READY_SETTLED_MS`) 動かなくなってから
 * 始まる。差の動きが止まるのは基準の遅れが動かなくなるのと同じか、それより早いため、
 * それより短い 2 秒にすれば解除が観測の前に済む。差を記録する間隔 (250 ms) の 8 回分でも
 * あり、一瞬の停止ではなく動きが去ったと見なせる
 */
export const PLAYOUT_BASE_UNSHARED_RELEASE_MS = 2_000;

/** 基準の差を記録する間隔 (ミリ秒) */
const BASE_DIFFERENCE_SAMPLE_INTERVAL_MS = 250;

/**
 * 基準の差の動きを見るときに使う、直近の基準を求める窓 (ミリ秒)
 *
 * 窓全体 (`PLAYOUT_WINDOW_MS`) の最小値は、TIMESTAMP が壁時計から遅れていくときも
 * 窓が埋まるまで動かない。短い窓で取り直すことで、合わせる側の遅れが上限へ伸びる前に
 * 動きを見つける。短くするほど経路と復号の乱れの影響を受けやすいため、待たずに判定する
 * 段差では窓全体の差 (`baseDifferenceMs`) を参照する (`PLAYOUT_BASE_DRIFT_STEP_MS`)
 */
const BASE_DIFFERENCE_RECENT_WINDOW_MS = 2_000;

/**
 * 基準を共有できず、音声の到着予算へ映像を合わせる場合だけ残す許容幅。
 * 共有する媒体時刻が有効な経路では固定の先行量を残さない。
 */
export const SYNC_MIN_DELTA_MS = 5;

/**
 * 実際に先行する側へ足してよい補償量 (ミリ秒)
 *
 * 基準の差には保護を掛け、同じ方向の既知のバッファ差は別に補償する。
 * バッファが基準の差を相殺している場合、その分をさらに予算へ足すことはしない。
 * 先行側は必ず両方を合成した実際の表示時刻から決める
 */
export function syncCompensationLimitMs(
  baseDifferenceMs: number,
  bufferDifferenceMs: number,
): number {
  return (
    PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS +
    Math.max(0, Math.sign(baseDifferenceMs + bufferDifferenceMs) * bufferDifferenceMs)
  );
}

// フレーム間隔を求めるために保持する TIMESTAMP の差の数
const FRAME_INTERVAL_SAMPLES = 32;

// 一時的に 1〜2 枚欠けても同期を外さない。通常は最大の表示予算まで待ち、低 fps のときは
// 数周期を許す。周期がまだ分からない 1 枚目も上限まで許し、低 fps の最初の間隔を測れるようにする。
const SYNC_OBSERVATION_MIN_LIFETIME_MS = 500;
const SYNC_OBSERVATION_MAX_LIFETIME_MS = 5_000;
const SYNC_OBSERVATION_LIFETIME_FRAMES = 3;

// 実績を同期の推定に使う期間 (ミリ秒)
const SKEW_SAMPLE_WINDOW_MS = 1_000;

// 出力先行量の百分位と到着基準の深さは、同期実績とは独立した鮮度として扱う。
const AUDIO_OUTPUT_LEAD_WINDOW_MS = 1_000;
const AUDIO_ARRIVAL_DELAY_WINDOW_MS = 1_000;

// 出力の残差を平滑化する時定数 (ミリ秒)。単発の予約の揺れを抑え、数フレームで追従する
const AUDIO_PLAYOUT_CORRECTION_SMOOTHING_MS = 250;

/** 表示時刻を求める相手 (音声と映像) */
export type PlayoutStream = "audio" | "video";

/** 2 つのトラックで基準を共有できているか、できていない理由 */
export type PlayoutUnsharedReason =
  // 共有している (どちらも TIMESTAMP を使えている)
  | "none"
  // 現在の基準が足りない (未観測、失効または復帰直後、表示の遅れが未確定)
  | "unobserved"
  // 基準の差が表示の遅れの上限を超えている (上限では合わせられない)
  | "difference"
  // 基準の差が動き続けている (TIMESTAMP が壁時計からずれている)
  | "drift"
  // 直前にやめた判定を保持している (閾値が動いても往復させない)
  | "hold";

/**
 * トラックごとの表示時刻の内訳 (遅延の解析に使う)
 *
 * 表示時刻 = TIMESTAMP + 基準の遅れ + 表示の遅れ であり、表示の遅れは jitter buffer の
 * 遅延と、`targetLatency` を総遅延として満たすために必要な待ち (`targetLatency -
 * 基準の遅れ`) の大きい方に、同期の制御が足した分を加えて上限で切った値である。
 * どこで遅れが生じているかを分けるために、この 3 つを別々に出す。
 */
export interface PlayoutTrackBreakdown {
  /** 基準の遅れ (ミリ秒)。送受信の時計のずれと、経路と復号の最小遅延。未観測なら null */
  baseDelayMs: number | null;
  /**
   * jitter buffer の遅延 (ミリ秒)。音声は到着の揺らぎと実出力の先行量から求めた予算、
   * 映像は到着の揺らぎの百分位。未観測なら null
   */
  jitterDelayMs: number | null;
  /** 同期の制御が足した分 (ミリ秒)。0 以上 */
  syncExtraDelayMs: number;
  /**
   * 表示の遅れ (ミリ秒)。TIMESTAMP から表示時刻までの差そのものである。上限で切った後の
   * 値であり、`presentationDelayMsOf` が null を返すとき (未観測、または基準がずれている) は
   * null。この値が null のトラックは、TIMESTAMP を使わず到着基準で再生される
   */
  presentationDelayMs: number | null;
  /** 表示の遅れの上限 (ミリ秒)。切り下げが起きているかはこの値との比較で分かる */
  presentationDelayCapMs: number;
}

/** 音声と映像の遅延の内訳 (遅延の解析に使う) */
export interface PlayoutDelayBreakdown {
  audio: PlayoutTrackBreakdown;
  video: PlayoutTrackBreakdown;
  /** 音声の予定から実際の出力までの残差。映像の合わせ先にだけ足す (ミリ秒) */
  audioPlayoutCorrectionMs: number;
  /** 基準の差「音声 - 映像」(ミリ秒)。どちらかを観測していなければ null */
  baseDifferenceMs: number | null;
  /**
   * 直近の窓 (`BASE_DIFFERENCE_RECENT_WINDOW_MS`) の最小値で見た基準の差 (ミリ秒)
   *
   * 動きの判定 (`baseDifferenceDeviationMs`) に使う値である。基準 (`baseDifferenceMs`) との
   * 隔たりが、経路と復号の乱れ (読み出しや復号が一瞬遅れた分) の大きさになる。時計のずれは
   * 基準も同じ向きに動かし、到着の乱れはこの値だけを動かす
   */
  baseDifferenceRecentMs: number | null;
  /**
   * 動きの判定に使っている水準 (ミリ秒)。まだ決まっていなければ null
   *
   * 動きの側の値からではなく、表示時刻が使う基準 (窓全体の最小値) の差から取る。動きの側から
   * 取ると、経路と復号の乱れの位相で水準がずれ、乱れが去っても離れた幅が戻らなくなる
   */
  baseDifferenceSettledMs: number | null;
  /** 動きの判定に使う水準からの隔たり (ミリ秒)。水準がまだ無ければ null */
  baseDifferenceDeviationMs: number | null;
  /** 2 つのトラックで基準を共有しているか */
  sharingBases: boolean;
  /** 共有できていない理由 */
  unsharedReason: PlayoutUnsharedReason;
  /**
   * 直近の基準の差の動き (ミリ秒 / 秒)。まだ履歴が無ければ null
   *
   * `PLAYOUT_BASE_DRIFT_MS` を超えて水準から離れたまま `PLAYOUT_BASE_DRIFT_CONFIRM_MS`
   * 続くと、経路の遅れではなく時計のずれとみなして共有をやめる。段差として現れた動き
   * (`BASE_DIFFERENCE_JUMP_MS`) と、表示時刻が使う基準も同じ向きに動いた動きは待たない
   */
  baseDriftMsPerSecond: number | null;
  /**
   * 時計のずれとみなす、基準の差の水準からの隔たりの幅 (ミリ秒)
   *
   * `baseDriftMsPerSecond` と並ぶが**次元が違う** (あちらは動きの速さ、こちらは隔たりの幅)。
   * 判定 (`baseDifferenceDrifted`) が使うのは隔たりの幅であり、動きの速さは計器として出す
   * だけで判定には使わない。隔たりがこの幅を超えたまま `PLAYOUT_BASE_DRIFT_CONFIRM_MS`
   * 続いたとき (または 1 回の記録で段差として現れたとき) に時計のずれとみなす
   */
  baseDriftLimitMs: number;
  /**
   * 保持を早く解除する条件 (解除のきっかけが去って差が戻った状態) が続いている時間
   * (ミリ秒)。数えていなければ null
   *
   * `PLAYOUT_BASE_UNSHARED_RELEASE_MS` に達すると保持を解除する。解除の判断がどこまで
   * 進んだかを、共有できていない理由 (`unsharedReason` が "hold") とあわせて読むために使う
   */
  baseUnsharedReturnMs: number | null;
  /** jitter buffer の遅延を切り下げる上限 (ミリ秒。`MAX_PLAYOUT_DELAY_MS` とキューの小さい方) */
  presentationDelayCapMs: number;
  /** 音声の到着と実出力の時計から求めた自動予算の内訳 */
  audioDelay: AudioPlayoutDelayStats;
}

/** 直近に表示すると決めた実績 */
interface PresentationRecord {
  timestampMicros: number;
  presentedWallClockMicros: bigint;
  atMs: number;
}

/** トラックごとの窓と学習 */
interface StreamState {
  readonly offsets: TimedValues;
  readonly learningOffsets: TimedValues;
  baseMs: number | null;
  delayMs: number | null;
  lastArrivalMs: number | null;
  lastTimestampMs: number | null;
  syncObservation: SyncObservation | null;
  frameIntervals: number[];
  catchingUp: boolean;
  catchUpCheckpoint: { atMs: number; baseMs: number; rechecked: boolean } | null;
}

/** 他のトラックと合わせる根拠に使える、進行した媒体時刻の観測 */
interface SyncObservation {
  readonly atMs: number;
  readonly expiresAtMs: number;
  readonly timestampMs: number;
  readonly recovering: boolean;
}

/** 昇順に並べた値の nearest-rank 法の百分位 */
function percentile(sorted: readonly number[], ratio: number): number {
  return sorted[Math.max(0, Math.ceil(ratio * sorted.length) - 1)] ?? 0;
}

/**
 * 再生遅延の目標にする揺らぎの百分位
 *
 * 表示時刻の後に届くフレームが 1 秒に `LATE_FRAMES_PER_SECOND` 枚までになる百分位
 * (1 - フレーム間隔 × 枚数 / 1 秒) と下限の大きい方。30 fps で約 96.7%、60 fps で約 98.3%、
 * 120 fps で約 99.2% になる。
 *
 * @param frameIntervalMs - フレーム間隔 (ミリ秒)。不明なら null
 */
export function playoutDelayPercentile(frameIntervalMs: number | null): number {
  if (frameIntervalMs === null || frameIntervalMs <= 0) {
    return MIN_PLAYOUT_DELAY_PERCENTILE;
  }
  return Math.max(
    MIN_PLAYOUT_DELAY_PERCENTILE,
    1 - (frameIntervalMs * LATE_FRAMES_PER_SECOND) / 1_000,
  );
}

/**
 * 表示待ちのキューが吸収できる表示の遅れ (ミリ秒)
 *
 * (キューの上限 - 余裕) 枚分のフレーム間隔。フレーム間隔が分からないときは上限
 * (`MAX_PLAYOUT_DELAY_MS`) を返す。
 */
export function playoutQueueCapMs(maxQueuedFrames: number, frameIntervalMs: number | null): number {
  if (frameIntervalMs === null) {
    return MAX_PLAYOUT_DELAY_MS;
  }
  return Math.max(0, maxQueuedFrames - PLAYOUT_QUEUE_HEADROOM_FRAMES) * frameIntervalMs;
}

/** `PlayoutTimeline` の設定 */
export interface PlayoutTimelineOptions {
  /** 音声の待ち時間の下限。出力の先行量と揺らぎがこれを超える場合はそちらを使う。 */
  audioMinDelayMs?: number;
  /** 時刻原点の壁時計 (ミリ秒。呼び出し側が `performance.timeOrigin` を渡す) */
  timeOriginMs: number;
  /** 映像の表示待ちのキューの上限 (枚) */
  maxQueuedFrames: number;
  /** 表示の遅れの上限 (ミリ秒)。省略時は `MAX_PLAYOUT_DELAY_MS` */
  maxPresentationDelayMs?: number;
}

export class PlayoutTimeline {
  private readonly audioMinDelayMs: number;
  private readonly timeOriginMs: number;
  private readonly maxQueuedFrames: number;
  private readonly maxPresentationDelayMs: number;
  private readonly streams: Record<PlayoutStream, StreamState>;
  // 到着の揺らぎと、実際に予約できる最早時刻の先行量を直接足して音声の予算を作る。
  private audioJitterMs: number | null = null;
  // 繰り返す一時的な遅着は、区間の最大値を約 30 秒覚える推定で別に求める。直近 2 秒の
  // 百分位 (`audioJitterMs`) は遅着が止まると 2 秒で忘れ、毎秒 1 回の遅着を許してしまう
  private readonly audioPeakJitter = new AudioJitterEstimator(MAX_PLAYOUT_DELAY_MS);
  private audioPeakJitterMs: number | null = null;
  // 有効な学習が続き始めた時刻。10 秒の基準窓の古さとは区別する。
  private audioLearningSinceMs: number | null = null;
  private audioArrivalDelayObservation: { delayMs: number; atMs: number } | null = null;
  private audioOutputLeadMs: number | null = null;
  private readonly audioOutputLeads = new TimedValues();
  // 復号の出力と、現在の時計を採った音声の観測だけで進める。過去や未来の提示実績では動かさない。
  private syncInputClockMs: number | null = null;
  // 同期相手を失って補償を戻し始める時刻。観測が疎でも、同期中の時間を減衰に使わない。
  private syncDecayNotBeforeMs: number | null = null;
  // 同期の制御が各トラックへ足した遅延 (ミリ秒)。0 以上
  private syncExtraMs: Record<PlayoutStream, number> = { audio: 0, video: 0 };
  // 直前に同期の制御を行った時刻 (ミリ秒)。まだ行っていなければ null
  private lastSyncMs: number | null = null;
  // 基準を共有しないと決めた直近の時刻と、そのときの側 (ミリ秒、トラック)。往復を防ぐ
  private lastUnsharedAtMs: number | null = null;
  private lastUnsharedStream: PlayoutStream | null = null;
  // その前の解除の時刻 (ミリ秒)。直近に共有と解除を往復しているかを見るために持つ。
  // 保持が満了して戻した場合も含める (往復の検出に使う)
  private previousUnsharedAtMs: number | null = null;
  // 差が戻った状態 (閾値の内側で動かない) になってからの時刻 (ミリ秒)。戻っていなければ null
  private unsharedReturnedSinceMs: number | null = null;
  // 直前に同期の制御に使った「自分の遅延の下限」(ミリ秒)。下げる速さの残りを求めるために持つ
  private lastOwnFloorMs: Record<PlayoutStream, number> | null = null;
  // 2 つのトラックの基準の差の直近の履歴 (ミリ秒)。動きの速さを出すために使う
  private readonly baseDifferences = new TimedValues();
  // 直前に基準の差を記録した時刻 (ミリ秒)。まだ記録していなければ null
  private lastBaseDifferenceAtMs: number | null = null;
  // 直前に記録した基準の差 (ミリ秒)。短い窓の最小値の差であり、動きの判定が使う値である
  private baseDifferenceValueMs: number | null = null;
  // 差が離れ始めたときの、表示時刻が使う基準の差 (ミリ秒)。離れていなければ null。
  // 動きが時計のずれか (経路と復号の乱れか) を見分ける参照になる
  private baseDifferenceDeviationReferenceMs: number | null = null;
  // 直前に記録したときの、表示時刻が使う基準の差 (ミリ秒)。離れ始めの参照に使う
  private lastReferenceMs: number | null = null;
  // 差が動いていないときの水準 (ミリ秒)。一過性の動きを見分ける基準になる
  private settledBaseDifferenceMs: number | null = null;
  // 差がその水準から `PLAYOUT_BASE_DRIFT_MS` を超えて離れたままになっている始まりの時刻
  // (ミリ秒)。離れていなければ null
  private baseDifferenceDeviationSinceMs: number | null = null;
  // 差が動かなくなってからの時刻 (ミリ秒)。動いていれば null
  private baseDifferenceQuietSinceMs: number | null = null;
  // 差を最初に記録した時刻 (ミリ秒)。落ち着かないまま判定を始める上限に使う
  private baseDifferenceFirstAtMs: number | null = null;
  // 直近の記録で求めた、差が動き続けているかどうか。判定は記録のたびに 1 回だけ行う
  private baseDifferenceDriftedValue = false;
  private targetLatencyValue: number | null = null;
  private limitedValue = 0;
  private generationValue = 0;
  private audioPresentation: PresentationRecord | null = null;
  private audioPresentationEpochValue = 0;
  private videoPresentation: PresentationRecord | null = null;
  private latestVideoPresentationIsTimed = false;
  // 予約時の予定と実際の出力の差。予定そのものを測り直すと、補償した分が再び残差へ入る
  private audioPlayoutCorrectionMs = 0;
  // 有効な出力時計で残差を測れた最後の時刻。代用の時計での予約では延長しない
  private audioPlayoutCorrectionAtMs: number | null = null;

  constructor(options: PlayoutTimelineOptions) {
    this.audioMinDelayMs = options.audioMinDelayMs ?? AUDIO_PLAYOUT_DELAY_FLOOR_MS;
    this.timeOriginMs = options.timeOriginMs;
    this.maxQueuedFrames = options.maxQueuedFrames;
    this.maxPresentationDelayMs = options.maxPresentationDelayMs ?? MAX_PLAYOUT_DELAY_MS;
    this.streams = {
      audio: this.createStreamState(),
      video: this.createStreamState(),
    };
  }

  /**
   * 復号の出力の到着を記録する (音声と映像の両方から呼ぶ)
   *
   * @param stream - 音声か映像
   * @param wallClockMs - 復号の出力の時刻 (Unix epoch ミリ秒。
   *   呼び出し側が `performance.timeOrigin + performance.now()` を渡す)
   * @param timestampMicros - 復号の出力の TIMESTAMP (Unix epoch マイクロ秒)
   */
  observe(stream: PlayoutStream, wallClockMs: number, timestampMicros: number): void {
    if (!Number.isFinite(wallClockMs) || !Number.isFinite(timestampMicros)) return;
    // 復帰したフレームで観測を更新する前に、直前の期限が既に過ぎていないか確認する。
    this.advanceSyncInputClock(wallClockMs);
    const timestampMs = timestampMicros / 1_000;
    const offsetMs = wallClockMs - timestampMs;
    if (this.hasTimestampDiscontinuity(stream, wallClockMs, timestampMicros)) {
      // 共有の時間軸ごと取り直す。両方のトラックが同じだけ動くため同期は保たれる
      this.reset();
    }
    // 出力時計が代用へ切り替わると先行量の新しい観測は届かない。
    // フレーム到着で時刻が進む場合も、古い観測を窓から外して予算へ反映する。
    this.refreshAudioOutputLead(wallClockMs);
    // 真の時計補正を処理した後で、古い復号出力を学習から外す。同じ時刻の到着を
    // 窓へ入れ続けると、正常な最小値が期限切れになり、復帰を時計補正と取り違える。
    const state = this.streams[stream];
    const previous = state.syncObservation;
    if (
      previous !== null &&
      (timestampMs <= previous.timestampMs ||
        wallClockMs < previous.atMs ||
        ((this.syncInputClockMs ?? wallClockMs) >= previous.expiresAtMs &&
          wallClockMs < previous.expiresAtMs))
    ) {
      this.updateSyncDelays();
      this.updateLimitedMs();
      return;
    }

    // 最初のフレームと、まとまって届いたフレームは再生遅延の目標に使わない
    let learns = false;
    let regularArrival = false;
    if (state.lastTimestampMs !== null && state.lastArrivalMs !== null) {
      const intervalMs = timestampMs - state.lastTimestampMs;
      if (intervalMs > 0) {
        state.frameIntervals.push(intervalMs);
        if (state.frameIntervals.length > FRAME_INTERVAL_SAMPLES) {
          state.frameIntervals.shift();
        }
      }
      const arrivalIntervalMs = wallClockMs - state.lastArrivalMs;
      learns = arrivalIntervalMs >= intervalMs / 2;
      // まとめた出力とは逆に、長い停止の最初の出力も通常の周期とは区別する。
      // 媒体の欠落で両方の間隔が同じだけ開く場合は、通常の到着として扱う。
      regularArrival = intervalMs > 0 && learns && arrivalIntervalMs <= intervalMs * 2;
    }
    state.lastTimestampMs = timestampMs;
    state.lastArrivalMs = wallClockMs;
    const frameIntervalMs = this.frameIntervalMs(state);
    this.recordSyncObservation(state, wallClockMs, timestampMs, frameIntervalMs);

    const minAtMs = wallClockMs - PLAYOUT_WINDOW_MS;
    state.offsets.push(wallClockMs, offsetMs);
    state.offsets.prune(minAtMs);
    const window = state.offsets.current();
    if (window.length === 0) {
      // 窓の外の観測だけになった (呼び出し側が時刻を戻したなど)。基準は更新しない
      return;
    }
    const baseMs = Math.min(...window);
    state.baseMs = baseMs;
    this.recordBaseDifference(wallClockMs);

    state.learningOffsets.prune(wallClockMs - PLAYOUT_JITTER_WINDOW_MS);
    if (stream === "audio" && state.learningOffsets.oldest() === null)
      this.audioLearningSinceMs = null;
    // 追いつき中の出力と、停滞後にまとめて復号した分を経路の分布へ混ぜない。
    const learned =
      learns && !this.isCatchingUp(state, wallClockMs, baseMs, offsetMs, regularArrival);
    if (learned) {
      state.learningOffsets.push(wallClockMs, offsetMs);
    }
    state.learningOffsets.prune(wallClockMs - PLAYOUT_JITTER_WINDOW_MS);
    const jitters = state.learningOffsets
      .current()
      .map((offset) => Math.max(0, offset - baseMs))
      .filter((jitter) => jitter <= MAX_PLAYOUT_DELAY_MS)
      .sort((left, right) => left - right);
    const jitterMs = percentile(jitters, playoutDelayPercentile(frameIntervalMs));
    if (stream === "audio") {
      this.audioJitterMs = jitters.length === 0 ? null : jitterMs;
      if (this.audioJitterMs === null) this.audioLearningSinceMs = null;
      else this.audioLearningSinceMs ??= wallClockMs;
      // 水準 (区間の最小値) はすべての出力から、遅れの最大値は学習する出力だけから求める
      this.audioPeakJitter.observe(wallClockMs, offsetMs, learned);
      this.audioPeakJitterMs = this.audioPeakJitter.targetMs();
      this.updateAudioDelay();
    } else {
      // 古い分布が窓から消えたら必要値へ戻す。音声は実際の予約の残差から追従し、
      // 映像の不要な待ちを音声の目標へ何段階にも移さない。
      // 上限超過しか残らない空の分布は、正常な 0 ms の観測ではない。
      state.delayMs = Math.min(
        jitters.length === 0 ? (state.delayMs ?? 0) : jitterMs,
        this.delayCapMs(frameIntervalMs),
      );
    }

    this.updateSyncDelays();
    this.updateLimitedMs();
  }

  /** 復号出力の観測を追加せず、現在の基準から時刻が飛んだかを判定する。 */
  hasTimestampDiscontinuity(
    stream: PlayoutStream,
    wallClockMs: number,
    timestampMicros: number,
  ): boolean {
    const state = this.streams[stream];
    const timestampMs = timestampMicros / 1_000;
    const previous = state.syncObservation;
    if (previous !== null && wallClockMs < previous.atMs) return false;
    // 同じ媒体位置が期限を過ぎて届き続けても、到着と媒体時刻の差が開くだけで時計は変わっていない。
    // 逆向きの再基準化には時刻ラベル自体の段差を求める。
    if (previous !== null && timestampMs <= previous.timestampMs) {
      const backwardsMs = previous.timestampMs - timestampMs;
      // 1 周期後の 2 秒補正なら、ラベルの差は実際の補正量より 1 周期短い。
      // 長い無着時間の全体を媒体の進行とはみなさない。
      const stepMs = Math.min(
        Math.max(0, wallClockMs - previous.atMs),
        this.frameIntervalMs(state) ?? 0,
      );
      if (backwardsMs === 0 || backwardsMs + stepMs < PLAYOUT_DISCONTINUITY_MS) return false;
    }
    return (
      state.baseMs !== null &&
      Math.abs(wallClockMs - timestampMs - state.baseMs) >= PLAYOUT_DISCONTINUITY_MS
    );
  }

  /**
   * 音声単独の到着基準で確保する深さ。映像への同期分も、経路の水準の変化に反応する
   * 短期の百分位も足さない。繰り返す遅着と出力の先行量だけを時刻基準と共有する。
   */
  get audioOnlyDelayMs(): number {
    const peakMs = (this.audioPeakJitterMs ?? 0) + (this.audioOutputLeadMs ?? 0);
    return Math.min(Math.max(this.audioMinDelayMs, peakMs), MAX_PLAYOUT_DELAY_MS);
  }

  /** 直近の遅着のうち、既に音声の予算に含めた分だけを到着基準の伸縮から除く。 */
  get bufferedAudioJitterMs(): number {
    return Math.min(this.audioPeakJitterMs ?? 0, this.audioPeakJitter.currentJitterMs);
  }

  /** 実出力の時計から、今予約できる最早時刻までの先行量を記録する。 */
  observeAudioOutputLead(leadMs: number, wallClockMs: number): void {
    if (!Number.isFinite(leadMs) || !Number.isFinite(wallClockMs)) return;
    this.advanceSyncInputClock(wallClockMs);
    this.audioOutputLeads.push(wallClockMs, Math.max(0, leadMs));
    this.refreshAudioOutputLead(wallClockMs);
    this.updateSyncDelays();
  }

  /** 時刻が進む入口で先行量の窓と派生値を同時に更新し、空の窓は未観測へ戻す。 */
  private refreshAudioOutputLead(wallClockMs: number): void {
    this.audioOutputLeads.prune(wallClockMs - AUDIO_OUTPUT_LEAD_WINDOW_MS);
    const values = this.audioOutputLeads.current().sort((left, right) => left - right);
    this.audioOutputLeadMs = values.length === 0 ? null : percentile(values, 0.95);
    this.updateAudioDelay();
  }

  /** 到着基準で予約した実出力の深さ。目標の予算と混同せず、映像の同期先へ使う。 */
  observeAudioArrivalDelay(delayMs: number | null, wallClockMs: number): void {
    if (!Number.isFinite(wallClockMs) || (delayMs !== null && !Number.isFinite(delayMs))) return;
    this.advanceSyncInputClock(wallClockMs);
    this.refreshAudioOutputLead(wallClockMs);
    this.audioArrivalDelayObservation =
      delayMs === null
        ? null
        : {
            delayMs: Math.max(0, Math.min(MAX_PLAYOUT_DELAY_MS, delayMs)),
            atMs: wallClockMs,
          };
    this.updateSyncDelays();
  }

  /** 反復する一括遅着かどうかの判別中は、予算を動かさず、溜まった音の圧縮だけを待つ。 */
  get awaitingAudioBurstRepeat(): boolean {
    return this.audioPeakJitter.awaitingRepeat;
  }

  /** 到着の分布が揃うまでは既存の不感帯を保ち、静かな経路だけ細かく回復する。 */
  compressionDeadbandSeconds(defaultSeconds: number): number {
    const state = this.streams.audio;
    if (
      this.audioLearningSinceMs === null ||
      state.lastArrivalMs === null ||
      state.lastArrivalMs - this.audioLearningSinceMs < PLAYOUT_JITTER_WINDOW_MS ||
      this.audioJitterMs === null
    ) {
      return defaultSeconds;
    }
    // 目標は繰り返す遅着の推定でも動く。静かな経路とは、どちらの揺らぎも小さい経路である
    const jitterMs = Math.max(this.audioJitterMs, this.audioPeakJitterMs ?? 0);
    return Math.min(defaultSeconds, Math.max(0.005, jitterMs / 1000));
  }

  /**
   * 既に届く音の揺らぎに、出力バッファの先行量を一度だけ足す。
   *
   * 予約の締切は可聴時刻より出力の先行量だけ手前にあるため、揺らぎを吸収できる深さは
   * 「予算 - 先行量」である。揺らぎは 2 つの見方で求め、大きい方を使う。
   *
   * - 繰り返す一時的な遅着 (`audioPeakJitterMs`): 先行量を足して `MAX_PLAYOUT_DELAY_MS` まで
   *   使う。合計を 100 ms で切ると、先行量が 34 ms の出力では 66 ms を超える遅着を
   *   吸収できず、遅着のたびに補間と時間圧縮を繰り返す (実会議の統計で確認した)。先行量が
   *   100 ms を超える出力 (Bluetooth など) では、切った予算が先行量にも届かない
   * - 直近 2 秒の百分位 (`audioJitterMs`): 先行量を足して `AUDIO_PLAYOUT_ARRIVAL_DELAY_MS`
   *   までに限る。経路の遅れの水準が上がった直後、基準の遅れ (直近 10 秒の最小値) が
   *   追い付くまでの間は、すべての音がこの値だけ遅れて届く。TIMESTAMP の段差も同じ形で
   *   現れるため、こちらは広げない (広げると、段差の大きさだけ映像まで遅らせる)
   */
  private updateAudioDelay(): void {
    if (this.streams.audio.baseMs === null) return;
    const outputLeadMs = this.audioOutputLeadMs ?? 0;
    const recentMs = Math.min(
      (this.audioJitterMs ?? 0) + outputLeadMs,
      AUDIO_PLAYOUT_ARRIVAL_DELAY_MS,
    );
    this.streams.audio.delayMs = Math.max(recentMs, this.audioOnlyDelayMs);
  }

  /** 音声の待ちを増やす根拠と、共有の時間軸へ適用する予算。 */
  audioDelayStats(): AudioPlayoutDelayStats {
    return {
      jitterMs: this.audioJitterMs,
      peakJitterMs: this.audioPeakJitterMs,
      outputLeadMs: this.audioOutputLeadMs,
      targetMs: this.playoutDelayMs ?? this.audioMinDelayMs,
    };
  }

  /**
   * 使う `targetLatency` を決める (ミリ秒。使わないときは null)
   *
   * 同じ render group の track は同じ値でなければならない (draft-ietf-moq-msf-02 §5.2.9)
   * ため、音声と映像で 1 つの値を使う。解決の規則は呼び出し側が持ち、ここへは確定した
   * 値だけを渡す。値はエンコーダーに入った時刻から表示するまでの総遅延であり、基準の
   * 遅れを差し引いた分が 2 つのトラックの表示の遅れの下限になる。基準の遅れが負のときは
   * 総遅延として解釈できないため、TIMESTAMP からの相対の下限として扱う
   * (`naturalDelayMsOf`)。
   */
  setTargetLatencyMs(value: number | null): void {
    this.targetLatencyValue = value;
    // 総遅延の目標は 2 つのトラックの表示の遅れの下限になる。片方だけがこの下限に当たる
    // ことがあるため、差が開いていればその場で合わせ直す (次の観測を待つと、その間だけ
    // 表示時刻の差が開いたままになる)。過去の補償を保持せず、現在の必要量を計算する
    const naturalMs =
      this.updateUnsharedStream() === null ? this.syncNaturalPresentationMs() : null;
    if (naturalMs !== null) {
      this.alignSyncExtras(naturalMs);
    }
    this.updateLimitedMs();
  }

  /** 使っている `targetLatency` (ミリ秒)。無い、または使わないときは null */
  get targetLatencyMs(): number | null {
    return this.targetLatencyValue;
  }

  /** 上限に収まらず切り下げた分 (ミリ秒) */
  get targetLatencyLimitedMs(): number {
    return this.limitedValue;
  }

  /**
   * 映像の表示の遅れ (ミリ秒)。TIMESTAMP から表示時刻までの差で、時計のずれの分だけ
   * 負にもなる。映像を観測していなければ音声の値、どちらも無ければ null
   */
  get presentationDelayMs(): number | null {
    return this.presentationDelayMsOf("video") ?? this.presentationDelayMsOf("audio");
  }

  /**
   * 音声の jitter buffer の遅延 (ミリ秒)。まだ観測していなければ null
   *
   * 到着の揺らぎと、出力時計で測った先行量を足す (`updateAudioDelay`)。既定の下限は 50 ms であり、
   * 100 ms を超えるのは、繰り返す遅着と先行量の和がそれを求めるときだけである。
   * 過去の穴や時間圧縮を理由に、別の上限を広げない。
   *
   * 壁時計の TIMESTAMP を持たない音を到着基準で並べるときの再生の遅れに使う。`targetLatency`
   * と同期の制御による下限は含まない (`presentationExtraDelayMs` を使う)
   */
  get playoutDelayMs(): number | null {
    const ownDelayMs = this.streams.audio.delayMs;
    return ownDelayMs === null ? null : Math.min(ownDelayMs, this.presentationDelayCapMs());
  }

  /**
   * 音声の表示の遅れのうち、基準の遅れを除いた分 (ミリ秒)。自分の揺らぎと、`targetLatency`
   * を総遅延として満たすために必要な待ちの大きい方に同期の制御が足した分を加えた値であり、
   * 上限で切る。まだ観測していなければ null
   *
   * 音声の並べすぎの上限は、この値と揺らぎから求めた値の大きい方から決める
   */
  get presentationExtraDelayMs(): number | null {
    return this.delayMsOf("audio");
  }

  /**
   * 映像の jitter buffer の遅延 (ミリ秒)。映像の表示待ちのキューが保持する長さである。
   * `targetLatency` と同期の制御が足した分を含む。まだ観測していなければ null
   */
  get videoDelayMs(): number | null {
    return this.delayMsOf("video");
  }

  /**
   * 目標の表示時刻 (Unix epoch マイクロ秒)
   *
   * @returns 表示時刻。このトラックの TIMESTAMP を使わない (基準がまだ無い) ときは null
   */
  presentationWallClockMicros(stream: PlayoutStream, timestampMicros: number): bigint | null {
    const delayMs = this.presentationDelayMsOf(stream);
    if (delayMs === null) {
      return null;
    }
    return BigInt(Math.round(timestampMicros + delayMs * 1_000));
  }

  /**
   * 目標の表示時刻 (`performance.now()` のミリ秒)
   *
   * @returns 表示時刻。このトラックの TIMESTAMP を使わないときは null
   */
  presentationPerformanceMs(stream: PlayoutStream, timestampMicros: number): number | null {
    const wallClockMicros = this.presentationWallClockMicros(stream, timestampMicros);
    if (wallClockMicros === null) {
      return null;
    }
    return Number(wallClockMicros) / 1_000 - this.timeOriginMs;
  }

  /**
   * 表示した実績、または描画済み音声の出力時計上の位置を記録する
   *
   * @param stream - 音声か映像
   * @param timestampMicros - 表示した TIMESTAMP (Unix epoch マイクロ秒)
   * @param presentedWallClockMicros - 実際に表示する (鳴らす) 時刻 (Unix epoch マイクロ秒)
   * @param targetWallClockMicros - 音声を予約した時点の予定。出力の時計が有効なときだけ渡す
   */
  recordPresentation(
    stream: PlayoutStream,
    timestampMicros: number,
    presentedWallClockMicros: bigint,
    targetWallClockMicros?: bigint,
  ): void {
    const record: PresentationRecord = {
      timestampMicros,
      presentedWallClockMicros,
      atMs: Number(presentedWallClockMicros) / 1_000 - this.timeOriginMs,
    };
    if (stream === "audio") {
      if (targetWallClockMicros !== undefined) {
        // 出力の都合で予定より遅れた分を、映像の合わせ先へ反映する。残差そのものを
        // 平滑化し、既に補償した映像の遅延を入力へ戻さない。250 ms の時定数で瞬間的な
        // 予約の揺れを抑える。最初の出力と長い停止の後は、その場で対応を作り直す
        const elapsedMs =
          this.audioPlayoutCorrectionAtMs === null
            ? null
            : record.atMs - this.audioPlayoutCorrectionAtMs;
        const residualMs = Math.max(
          0,
          Math.min(
            MAX_PLAYOUT_DELAY_MS,
            Number(presentedWallClockMicros - targetWallClockMicros) / 1_000,
          ),
        );
        const weight =
          elapsedMs === null || elapsedMs > SKEW_SAMPLE_WINDOW_MS
            ? 1
            : Math.max(0, elapsedMs) /
              (AUDIO_PLAYOUT_CORRECTION_SMOOTHING_MS + Math.max(0, elapsedMs));
        this.audioPlayoutCorrectionMs += weight * (residualMs - this.audioPlayoutCorrectionMs);
        this.audioPlayoutCorrectionAtMs = record.atMs;
      }
      this.audioPresentation = record;
    } else {
      this.videoPresentation = record;
      this.latestVideoPresentationIsTimed = true;
    }
    // 過去に描画した音声の通知や、次の tick に映る映像の推定時刻は、現在の観測時計ではない。
    // 実績は同期の目標に反映するが、鮮度や減衰予算の時計を進めない。
    this.updateSyncDelays();
  }

  /**
   * 同期ずれの推定値 (ミリ秒)。映像の表示が音声より遅れていれば正
   *
   * 直近に表示した音声と映像それぞれの「表示時刻 - TIMESTAMP」の差を取る。両方が
   * `SKEW_SAMPLE_WINDOW_MS` 以内の実績を持つときだけ値を返す。捨てた音と write しなかった
   * フレームは実績に含めないため、捨てが続くと実績が古くなり null になる。
   *
   * 実績は、そのトラックの表示時刻を決めて表示したときだけ記録する (`recordPresentation`
   * の呼び出し側の条件)。基準を共有できないと保持された側は到着基準で再生されるため、その
   * 側は表示時刻が決まらず実績を作らない。したがってこの推定は基準を共有している間のずれ
   * であり、解除している間 (どちらかが到着基準で再生されている間) は null になる。
   *
   * @param nowMs - performance.now() と同じ時間軸の現在時刻 (ミリ秒)
   */
  skewMs(nowMs: number): number | null {
    const audio = this.audioPresentation;
    const video = this.videoPresentation;
    if (audio === null || video === null) {
      return null;
    }
    // 描画した音声にも出力待ちがあるため、実績間の距離と現在からの鮮度を検査する。
    // 実績だけを基準にすると、両方の出力が止まった後も過去の値が失効しない。
    const latestMs = Math.max(nowMs, audio.atMs, video.atMs);
    if (
      latestMs - audio.atMs > SKEW_SAMPLE_WINDOW_MS ||
      latestMs - video.atMs > SKEW_SAMPLE_WINDOW_MS
    ) {
      return null;
    }
    const audioOffsetMs =
      Number(audio.presentedWallClockMicros) / 1_000 - audio.timestampMicros / 1_000;
    const videoOffsetMs =
      Number(video.presentedWallClockMicros) / 1_000 - video.timestampMicros / 1_000;
    return videoOffsetMs - audioOffsetMs;
  }

  /** 最後に提示した映像と、その提示時刻に対応する音声の媒体時刻を照合する。 */
  audioOutputSkew(
    nowMs: number,
    positionAt: (atMs: number) => AudioOutputMediaPosition | null,
  ): AudioOutputSkew | null {
    const video = this.videoPresentation;
    if (
      !this.latestVideoPresentationIsTimed ||
      video === null ||
      video.atMs > nowMs ||
      nowMs - video.atMs > SKEW_SAMPLE_WINDOW_MS
    )
      return null;
    const audio = positionAt(video.atMs);
    return audio === null
      ? null
      : {
          skewMs: (audio.timestampMicroseconds - video.timestampMicros) / 1000,
          audioKind: audio.kind,
        };
  }

  /** 時刻なしの映像は照合に使わない。従来の実績とは別に扱う。 */
  recordUntimedVideoPresentation(): void {
    this.latestVideoPresentationIsTimed = false;
  }

  /**
   * 2 つのトラックで基準を共有しているか
   *
   * 共有できないのは、どちらかに新しい観測がないときと、基準の差が
   * 「遅い側を待つ」ことで合わせられないときである (差が表示の遅れの上限を超えている、
   * または差が動き続けている = TIMESTAMP が壁時計からずれている)。理由は
   * `delayBreakdown` の `unsharedReason` に出る
   */
  get sharingBases(): boolean {
    return this.unsharedReason() === "none";
  }

  /**
   * 音声と映像の遅延の内訳 (遅延の解析に使う)
   *
   * 「表示の遅れがどこで生じているか」と「2 つのトラックを同じ時計として扱えているか」を
   * 1 つの値にまとめる。表示時刻そのものは `presentationPerformanceMs` が返す。
   */
  get delayBreakdown(): PlayoutDelayBreakdown {
    // 動きの判定に使っている水準と、そこからの隔たり。水準がまだ無ければ隔たりも無い
    const settledMs = this.settledBaseDifferenceMs;
    const valueMs = this.baseDifferenceValueMs;
    const reason = this.unsharedReason();
    return {
      audio: this.trackBreakdownOf("audio"),
      video: this.trackBreakdownOf("video"),
      audioPlayoutCorrectionMs: this.audioPlayoutCorrectionMs,
      baseDifferenceMs: this.syncObservationsFresh() ? this.currentBaseDifferenceMs() : null,
      baseDifferenceRecentMs: this.baseDifferenceValueMs,
      baseDifferenceSettledMs: settledMs,
      baseDifferenceDeviationMs:
        settledMs === null || valueMs === null ? null : Math.abs(valueMs - settledMs),
      sharingBases: reason === "none",
      unsharedReason: reason,
      baseDriftMsPerSecond: this.baseDriftMsPerSecond(),
      baseDriftLimitMs: PLAYOUT_BASE_DRIFT_MS,
      baseUnsharedReturnMs: this.baseUnsharedReturnMs(),
      presentationDelayCapMs: this.presentationDelayCapMs(),
      audioDelay: this.audioDelayStats(),
    };
  }

  /**
   * 基準を共有できていない理由
   *
   * 未観測 (どちらかに新しい基準が無い、または表示の遅れがまだ無い) を先に見る。差と動きの判定は基準が
   * そろってから意味を持つ (差が 0 であるとも、動きが無いとも言えない)。動きは差より
   * 先に見る。動き続けている差は経路の遅れではなく時計のずれであり、合わせることを
   * やめる原因そのものであるため、差の大きさより先に知りたい
   */
  private unsharedReason(): PlayoutUnsharedReason {
    const audio = this.streams.audio;
    const video = this.streams.video;
    if (
      !this.syncObservationsFresh() ||
      audio.baseMs === null ||
      video.baseMs === null ||
      audio.delayMs === null ||
      video.delayMs === null
    ) {
      return "unobserved";
    }
    if (this.baseDifferenceDrifted()) {
      return "drift";
    }
    if (Math.abs(this.currentBaseDifferenceMs() ?? 0) > this.baseDifferenceLimitMs()) {
      return "difference";
    }
    // 直前にやめた判定を保持している (閾値が動いても往復させない)
    return this.heldUnsharedStream() === null ? "none" : "hold";
  }

  /** 直近の基準の差の動き (ミリ秒 / 秒)。まだ履歴が無ければ null */
  private baseDriftMsPerSecond(): number | null {
    const history = this.baseDifferenceHistory();
    if (history === null || history.spanMs <= 0) {
      return null;
    }
    return (history.movementMs * 1_000) / history.spanMs;
  }

  /**
   * 解除を早める条件が続いている時間 (ミリ秒)。数えていなければ null
   *
   * 最後に基準の差を記録した時刻から測る。記録のたびに `updateUnsharedRelease` が数え直す
   */
  private baseUnsharedReturnMs(): number | null {
    if (this.unsharedReturnedSinceMs === null || this.lastBaseDifferenceAtMs === null) {
      return null;
    }
    return Math.max(0, this.lastBaseDifferenceAtMs - this.unsharedReturnedSinceMs);
  }

  /** トラックごとの表示時刻の内訳 */
  private trackBreakdownOf(stream: PlayoutStream): PlayoutTrackBreakdown {
    return {
      baseDelayMs: this.streams[stream].baseMs,
      jitterDelayMs: this.streams[stream].delayMs,
      syncExtraDelayMs: this.syncExtraMs[stream],
      presentationDelayMs: this.presentationDelayMsOf(stream),
      presentationDelayCapMs: this.presentationDelayCapMs(),
    };
  }

  /**
   * 2 つのトラックの基準の差を記録する (`BASE_DIFFERENCE_SAMPLE_INTERVAL_MS` ごと)
   *
   * 記録するのは短い区間の最小値の差である。窓全体の最小値の差は、TIMESTAMP が壁時計から
   * 遅れていくときも窓が埋まるまで動かないため、動きを早く見つけられない。短い窓は経路と
   * 復号の乱れでも動くため、待たずに判定するときは窓全体の差 (`referenceMs`) を確かめる
   */
  private recordBaseDifference(nowMs: number): void {
    if (
      !this.syncObservationsFresh() ||
      (this.lastBaseDifferenceAtMs !== null &&
        nowMs - this.lastBaseDifferenceAtMs < BASE_DIFFERENCE_SAMPLE_INTERVAL_MS)
    ) {
      return;
    }
    const audioMs = this.recentBaseMs("audio", nowMs);
    const videoMs = this.recentBaseMs("video", nowMs);
    if (audioMs === null || videoMs === null) {
      return;
    }
    // 表示時刻が使う基準 (窓全体の最小値) の差。動きが時計のずれかを見分ける参照になる
    const referenceMs = this.currentBaseDifferenceMs();
    if (referenceMs === null) {
      return;
    }
    const previousValueMs = this.baseDifferenceValueMs;
    const previousReferenceMs = this.lastReferenceMs;
    this.lastBaseDifferenceAtMs = nowMs;
    this.baseDifferenceValueMs = audioMs - videoMs;
    this.lastReferenceMs = referenceMs;
    this.baseDifferences.push(nowMs, this.baseDifferenceValueMs);
    this.baseDifferences.prune(nowMs - PLAYOUT_BASE_DRIFT_WINDOW_MS);
    this.baseDifferenceFirstAtMs ??= nowMs;
    this.updateBaseDifferenceDrift(
      nowMs,
      this.baseDifferenceValueMs,
      previousValueMs,
      referenceMs,
      previousReferenceMs,
    );
    this.updateUnsharedRelease(nowMs);
  }

  /**
   * 記録した差から、動きの持続を判定する
   *
   * 差が「離れた幅のまま」になっている時間を測り、`PLAYOUT_BASE_DRIFT_CONFIRM_MS` 続いた
   * ときだけ時計のずれとみなす。離れた水準が元へ戻れば、その動きは一過性 (読み出しが一瞬
   * 遅れた、経路が一瞬つまずいた) だったと分かるため、判定を消して水準を取り直す。
   *
   * 水準 (基準) は動きが戻ったときにだけ取り直す。記録のたびに取り直すと、ゆっくりした
   * ドリフトでも水準が一緒に動いてしまい、離れた幅が `PLAYOUT_BASE_DRIFT_MS` を超えない
   * (毎秒 20〜50 ms で動くドリフトを見つけられない)。
   *
   * 待たずに判定する段差 (`PLAYOUT_BASE_DRIFT_STEP_MS`) だけは、参照 (`referenceMs`) が
   * 同じ向きに `PLAYOUT_BASE_DRIFT_MS` を超えて動いていることも確かめる。短い窓の最小値の
   * 差は、経路と復号がつまずくと 200 ms を超えて動くが、表示時刻が使う基準は動かない。
   * 参照を確かめないと、その乱れを時計のずれとみなして共有を解除し、しかも水準が乱れの
   * 側で取られると解除が解けなくなる (実測: CI の 4 vCPU の runner、run 38035814270)
   *
   * 判定は落ち着いた水準を観測してから始める。購読の直後は、relay の cache から届いた分と
   * 購読を始めるまでにたまった分をまとめて復号しており、基準の遅れが数百 ms から数秒動く
   * (実測: 音声の基準の遅れが 800 ms から 18 ms へ落ちた)。この動きを時計のずれとみなすと
   * 共有を 30 秒解除してしまい、落ち着いた後の観測がすべて解除されたままになる
   *
   * @param nowMs - 記録した時刻 (ミリ秒)
   * @param valueMs - 記録した差 (ミリ秒)
   * @param previousValueMs - 直前に記録した差 (ミリ秒)。まだ無ければ null
   * @param referenceMs - 表示時刻が使う基準の差 (ミリ秒)
   * @param previousReferenceMs - 直前に記録したときの基準の差 (ミリ秒)。まだ無ければ null
   */
  private updateBaseDifferenceDrift(
    nowMs: number,
    valueMs: number,
    previousValueMs: number | null,
    referenceMs: number,
    previousReferenceMs: number | null,
  ): void {
    // 差が動いているかどうか。記録の間隔ごとの変化であり、窓の最小値のような遅れが無い
    const changeMs = previousValueMs === null ? 0 : Math.abs(valueMs - previousValueMs);
    this.baseDifferenceQuietSinceMs =
      changeMs <= BASE_DIFFERENCE_QUIET_MS ? (this.baseDifferenceQuietSinceMs ?? nowMs) : null;

    const settledMs = this.settledBaseDifferenceMs;
    if (settledMs === null) {
      // まだ「動いていない水準」を観測していない。動き続ける差 (ドリフト) のために、待つ
      // 時間には上限を置く
      const settledByQuietMs =
        this.baseDifferenceQuietSinceMs === null
          ? null
          : this.baseDifferenceQuietSinceMs + BASE_DIFFERENCE_SETTLE_MS;
      const settledByLatestMs =
        this.baseDifferenceFirstAtMs === null
          ? null
          : this.baseDifferenceFirstAtMs + BASE_DIFFERENCE_START_MS;
      const settledAtMs =
        settledByQuietMs === null
          ? settledByLatestMs
          : settledByLatestMs === null
            ? settledByQuietMs
            : Math.min(settledByQuietMs, settledByLatestMs);
      if (settledAtMs !== null && nowMs >= settledAtMs) {
        // 水準は参照 (表示時刻が使う基準の差) から取る。動きを見る短い窓の差は経路と復号の
        // 乱れの位相で動くため、そこから取ると乱れの側の水準を基準にしてしまい、乱れが
        // 去っても離れた幅が戻らず、解除が解けなくなる (実測: CI の 4 vCPU の runner、
        // run 38035814270 では解除が 25 秒間解けなかった)
        this.settledBaseDifferenceMs = referenceMs;
      }
      this.baseDifferenceDriftedValue = false;
      return;
    }

    const deviationMs = Math.abs(valueMs - settledMs);
    if (deviationMs <= PLAYOUT_BASE_DRIFT_MS) {
      this.baseDifferenceDriftedValue = false;
      if (this.baseDifferenceDeviationSinceMs !== null) {
        // 離れた水準から戻った。動いていた幅は一過性だったので、今の水準を基準にする
        this.settledBaseDifferenceMs = valueMs;
        this.baseDifferenceDeviationSinceMs = null;
        this.baseDifferenceDeviationReferenceMs = null;
      }
      return;
    }
    if (this.baseDifferenceDeviationSinceMs === null) {
      // 離れ始めの参照を残す。動きと同じ向きに参照が動いていなければ、この動きは経路と
      // 復号の乱れであり、待たずに判定してはいけない
      this.baseDifferenceDeviationReferenceMs = previousReferenceMs;
    }
    const sinceMs = this.baseDifferenceDeviationSinceMs ?? nowMs;
    this.baseDifferenceDeviationSinceMs = sinceMs;
    // 1 回の記録で水準から離れた幅。段差はここに現れ、経路と復号の乱れは数十 ms ずつしか
    // 動かない (乱れは窓の最小値が入れ替わることで現れるため)
    const previousDeviationMs =
      previousValueMs === null ? 0 : Math.abs(previousValueMs - settledMs);
    const jumpedAway = deviationMs - previousDeviationMs > BASE_DIFFERENCE_JUMP_MS;
    // 段差とみなせる大きさで、参照も同じ向きに離れていれば待たない。読み出しの遅れが戻るのを
    // 待つのは、その大きさでは時計のずれと読み出しの遅れを見分けられないためである
    const referenceFromMs = this.baseDifferenceDeviationReferenceMs ?? referenceMs;
    const referenceMovementMs = referenceMs - referenceFromMs;
    const deviationSignedMs = valueMs - settledMs;
    const referenceMovedSameWay =
      deviationSignedMs * referenceMovementMs > 0 &&
      Math.abs(referenceMovementMs) > PLAYOUT_BASE_DRIFT_MS;
    this.baseDifferenceDriftedValue =
      (deviationMs > PLAYOUT_BASE_DRIFT_STEP_MS && (jumpedAway || referenceMovedSameWay)) ||
      nowMs - sinceMs >= PLAYOUT_BASE_DRIFT_CONFIRM_MS;
  }

  /**
   * 直近の基準 (ミリ秒。まだ観測していなければ null)
   *
   * 窓全体の最小値 (`baseMs`) ではなく `BASE_DIFFERENCE_RECENT_WINDOW_MS` の最小値である。
   * 窓全体の最小値は、TIMESTAMP が壁時計から遅れていくときも窓が埋まるまで動かないため、
   * 動きを早く見つけるには短い窓が要る (`recordBaseDifference`)
   */
  private recentBaseMs(stream: PlayoutStream, nowMs: number): number | null {
    return this.streams[stream].offsets.minAfter(nowMs - BASE_DIFFERENCE_RECENT_WINDOW_MS);
  }

  /**
   * 基準の差が動き続けているか (時計がずれているとみなすか)
   *
   * 差が動いていないときの水準から `PLAYOUT_BASE_DRIFT_MS` を超えて離れたまま
   * `PLAYOUT_BASE_DRIFT_CONFIRM_MS` 続いたかで決める (`updateBaseDifferenceDrift` が記録の
   * たびに求める)。差が大きいだけでは動きとみなさないため、同期の制御で合わせられる差
   * (経路と復号の遅い側) を時計のずれと誤判定しない。離れた幅が元へ戻る一過性の動きも
   * 動き続けているとはみなさない
   *
   * 動きを見る値 (短い窓の最小値の差) は経路と復号の乱れでも動くため、待たずに判定する
   * 段差では、表示時刻が使う基準 (窓全体の最小値) の差が同じ向きに動いていることも
   * 確かめる (`updateBaseDifferenceDrift`)
   */
  private baseDifferenceDrifted(): boolean {
    return this.baseDifferenceDriftedValue;
  }

  /**
   * 基準の差の履歴の、最も古い記録から今までの動き (遅延の解析に使う)
   *
   * 履歴の値と今の差は同じ求め方でなければ比べられない。どちらも動きの判定が使う値
   * (短い窓の最小値の差) である
   *
   * @returns 動いた幅 (ミリ秒) と、その幅を測った時間 (ミリ秒)。まだ記録が無ければ null
   */
  private baseDifferenceHistory(): { movementMs: number; spanMs: number } | null {
    const oldest = this.baseDifferences.oldest();
    if (oldest === null || this.baseDifferenceValueMs === null) {
      return null;
    }
    return {
      movementMs: this.baseDifferenceValueMs - oldest.value,
      spanMs: this.lastBaseDifferenceAtMs === null ? 0 : this.lastBaseDifferenceAtMs - oldest.atMs,
    };
  }

  /** 今の「音声の基準 - 映像の基準」(ミリ秒)。どちらかを観測していなければ null */
  private currentBaseDifferenceMs(): number | null {
    const audioBase = this.streams.audio.baseMs;
    const videoBase = this.streams.video.baseMs;
    if (audioBase === null || videoBase === null) {
      return null;
    }
    return audioBase - videoBase;
  }

  /** 非同期の音声描画通知が、初期化前の基準へ戻さないための世代。 */
  get audioPresentationEpoch(): number {
    return this.audioPresentationEpochValue;
  }

  /** 音声の出力時計を取り直したとき、旧対応で値を出した実績を破棄する。 */
  discardAudioOutputObservations(): void {
    this.audioPresentation = null;
    this.audioPlayoutCorrectionMs = 0;
    this.audioPlayoutCorrectionAtMs = null;
    this.audioArrivalDelayObservation = null;
    this.audioOutputLeadMs = null;
    this.audioOutputLeads.clear();
    this.updateAudioDelay();
  }

  /**
   * 1 つのトラックの基準と学習と実績だけを消す。映像の世代は進めない
   *
   * 音声の再生を止めたときなど、そのトラックを観測していない状態に戻す。表示時刻の式は
   * 残ったトラックの値だけで決まるようになる。世代を進めると、既に積んでいる映像フレームの
   * 表示時刻が決められなくなり、到着順に落ちてしまう
   *
   * 同期が足していた分は即座に 0 に戻す。残ったトラックの表示時刻が前に動くため、その
   * トラックのキューに積んだフレームは表示時刻を過ぎ、目標表示時刻に最も近い 1 枚以外が捨てられ得る。
   * 消えたトラックの遅延を引きずり続けるより、この副作用を受け入れる
   */
  resetStream(stream: PlayoutStream): void {
    this.streams[stream] = this.createStreamState();
    if (stream === "audio") {
      this.audioPresentationEpochValue++;
      this.audioPeakJitter.reset();
      this.audioPeakJitterMs = null;
      this.audioJitterMs = null;
      this.audioLearningSinceMs = null;
      this.discardAudioOutputObservations();
    } else {
      this.videoPresentation = null;
      this.recordUntimedVideoPresentation();
    }
    // 同期の制御の状態も、そのトラックの観測が無い状態に戻す。基準の遅延
    // (targetLatency) は呼び出し側が決めた値であり、残す。もう片方に足した分は、消した
    // トラックとの差を合わせるためのものなので残さない (残すと、消えたトラックの遅延を
    // 引きずり続ける)
    this.syncExtraMs = { audio: 0, video: 0 };
    this.lastSyncMs = null;
    this.lastOwnFloorMs = null;
    this.syncDecayNotBeforeMs = null;
    // 基準の差の履歴も消す (片方の基準が無い状態の差に意味は無い)
    this.clearBaseDifferenceObservations();
    // 学習を消すとキューの上限 (フレーム間隔) も変わるため、切り下げた分を取り直す
    this.updateLimitedMs();
  }

  /** 相手が再び来ても、途切れる前後の差を連続したドリフトの証拠にしない。 */
  private clearBaseDifferenceObservations(): void {
    this.baseDifferences.clear();
    this.lastBaseDifferenceAtMs = null;
    this.baseDifferenceValueMs = null;
    this.settledBaseDifferenceMs = null;
    this.baseDifferenceDeviationSinceMs = null;
    this.baseDifferenceDeviationReferenceMs = null;
    this.lastReferenceMs = null;
    this.baseDifferenceQuietSinceMs = null;
    this.baseDifferenceFirstAtMs = null;
    this.baseDifferenceDriftedValue = false;
    // 解除を早める判断のうち、差の記録を数える分はやり直す。保持そのものは残す
    // (基準を取り直しても、解除の原因が去ったかどうかの判断は続ける)
    this.unsharedReturnedSinceMs = null;
  }

  /** 基準と学習をすべて消す。次の観測で作り直す (TIMESTAMP の飛び、購読のやり直し) */
  reset(): void {
    this.generationValue += 1;
    for (const stream of ["audio", "video"] as const) {
      this.resetStream(stream);
    }
  }

  /**
   * 基準を取り直した回数
   *
   * 取り直すと、それより前に積んだフレームの表示時刻は新しい基準では決められない
   * (飛びの分だけ未来になる)。積む側が世代を見て、古いフレームを到着順に扱えるようにする。
   */
  get generation(): number {
    return this.generationValue;
  }

  private createStreamState(): StreamState {
    return {
      offsets: new TimedValues(),
      learningOffsets: new TimedValues(),
      baseMs: null,
      delayMs: null,
      lastArrivalMs: null,
      lastTimestampMs: null,
      syncObservation: null,
      frameIntervals: [],
      catchingUp: true,
      catchUpCheckpoint: null,
    };
  }

  /** 単調な観測時計で同期相手の停止を検出する。各トラックの表示時刻や予約は破棄しない。 */
  private advanceSyncInputClock(wallClockMs: number): void {
    if (this.syncInputClockMs !== null && wallClockMs < this.syncInputClockMs) return;
    const audio = this.streams.audio.syncObservation;
    const video = this.streams.video.syncObservation;
    if (this.syncDecayNotBeforeMs === null && audio !== null && video !== null) {
      const expiresAtMs = Math.min(audio.expiresAtMs, video.expiresAtMs);
      if (wallClockMs >= expiresAtMs) {
        // 映像の基準を棄却して既に両方の補償を戻していた場合、その減衰予算は失わない。
        this.syncDecayNotBeforeMs =
          this.driftedStream() === "video" ? (this.syncInputClockMs ?? expiresAtMs) : expiresAtMs;
        this.clearBaseDifferenceObservations();
      }
    }
    this.syncInputClockMs = wallClockMs;
  }

  /** 復帰後は、媒体時刻が進み、出力間隔が媒体の間隔に見合うことを再確認する。 */
  private recordSyncObservation(
    state: StreamState,
    wallClockMs: number,
    timestampMs: number,
    frameIntervalMs: number | null,
  ): void {
    const previous = state.syncObservation;
    const nowMs = this.syncInputClockMs ?? wallClockMs;
    let recovering = false;
    if (previous !== null) {
      if (nowMs >= previous.expiresAtMs) {
        recovering = true;
      } else if (previous.recovering) {
        const arrivalIntervalMs = wallClockMs - previous.atMs;
        const timestampIntervalMs = timestampMs - previous.timestampMs;
        recovering =
          arrivalIntervalMs < timestampIntervalMs / 2 ||
          arrivalIntervalMs > timestampIntervalMs * 2;
      }
    }
    const lifetimeMs =
      frameIntervalMs === null
        ? SYNC_OBSERVATION_MAX_LIFETIME_MS
        : Math.max(
            SYNC_OBSERVATION_MIN_LIFETIME_MS,
            Math.min(
              SYNC_OBSERVATION_MAX_LIFETIME_MS,
              frameIntervalMs * SYNC_OBSERVATION_LIFETIME_FRAMES,
            ),
          );
    state.syncObservation = {
      atMs: wallClockMs,
      expiresAtMs: wallClockMs + lifetimeMs,
      timestampMs,
      recovering,
    };
  }

  private syncObservationsFresh(): boolean {
    return this.syncObservationFresh("audio") && this.syncObservationFresh("video");
  }

  private syncObservationFresh(stream: PlayoutStream): boolean {
    const observation = this.streams[stream].syncObservation;
    return (
      this.syncInputClockMs !== null &&
      observation !== null &&
      !observation.recovering &&
      this.syncInputClockMs < observation.expiresAtMs
    );
  }

  /**
   * 2 つのトラックの表示時刻の差を不感帯に収める (観測のたびに行う)
   *
   * 表示時刻は「基準の遅れ + 表示の遅れ」であり、2 つのトラックの差はこの和の差である。
   * したがって合わせる量は「下限を外した表示の遅れ」の差そのものであり、経路の相対遅延
   * (直近の観測の offset) ではない。直近の観測を使うと、観測のたびに動く揺らぎがそのまま
   * 制御量に入り、表示時刻の差を合わせられない。また、合わせる量はどちらのトラックも
   * 到着の分布から決めた値と、平滑化した予約の残差を使う。
   *
   * - 先行側だけ不感帯を残し、現在の必要量をキューの上限まで補償する
   * - 過去の共有の下限を保持しない。音声キューの回復は実際の予約の残差から追従する
   * - 映像では古い待ちが減るとフレームを捨てる場合がある。不要な遅延を残さないためである
   * - 音声と映像の両方を観測していて、基準の差が閾値の中にあるときだけ行う。TIMESTAMP が
   *   壁時計からずれているトラックがあると、ずれが単調に増えて、もう片方の表示が未来へ
   *   伸びてしまうためである
   */
  private updateSyncDelays(): void {
    const nowMs = this.syncInputClockMs;
    if (nowMs === null) return;
    // 音声が止まった後に、最後の予約の残差だけを映像へ掛け続けない
    if (
      this.audioPlayoutCorrectionAtMs !== null &&
      nowMs - this.timeOriginMs - this.audioPlayoutCorrectionAtMs > SKEW_SAMPLE_WINDOW_MS
    ) {
      this.audioPlayoutCorrectionMs = 0;
      this.audioPlayoutCorrectionAtMs = null;
    }
    if (!this.syncObservationsFresh()) {
      // 補償の計算だけを停止する。壁時計基準も、音声の到着基準へ合わせる経路も新しく足さない。
      const decayNotBeforeMs = this.syncDecayNotBeforeMs;
      if (decayNotBeforeMs !== null) {
        this.lastSyncMs = Math.max(this.lastSyncMs ?? decayNotBeforeMs, decayNotBeforeMs);
      }
      this.decaySyncExtras(nowMs, () => 0);
      return;
    }
    this.syncDecayNotBeforeMs = null;
    const unsharedStream = this.updateUnsharedStream();
    if (unsharedStream === "audio") {
      // 音声の TIMESTAMP が信用できず、到着基準で鳴っている。基準は共有できないが、
      // 音声の並べ方は分かっているため、映像だけをその時刻へ合わせる
      this.updateSyncDelaysToArrivalAudio(nowMs);
      return;
    }
    const naturalMs = unsharedStream === null ? this.syncNaturalPresentationMs() : null;
    if (naturalMs === null) {
      // 2 つのトラックの基準を共有できない (基準がずれている、またはまだ観測していない)。
      // 合わせる相手がいないため、足した分を自分の基準だけの表示時刻へ戻す。戻さないと、
      // ずれたトラックへ合わせて足した分がそのまま残り (観測のたびに増え続けて上限で
      // 頭打ちになる)、その分だけ 2 つの表示時刻が離れたままになる
      this.decaySyncExtras(nowMs, () => 0);
      return;
    }

    // 必要な表示時刻は現在の到着の分布と音声の予約から決める。
    // 過去に同期のために足した待ちを、次の音声の下限として保持しない。
    this.alignSyncExtras(naturalMs);
    this.lastSyncMs = nowMs;
    this.lastOwnFloorMs = {
      audio: this.naturalDelayMsOf("audio") ?? 0,
      video: this.naturalDelayMsOf("video") ?? 0,
    };
  }

  /**
   * 音声が到着基準で鳴っているときの同期の制御 (映像だけを音声へ合わせる)
   *
   * 音声の TIMESTAMP が信用できないと 2 つのトラックの基準は共有できず、これまでは同期の
   * 制御そのものを止めていた。止めると相対関係を見る相手がいなくなり、音声は「到着 + 到着
   * 基準の再生の遅れ」、映像は自分の jitter buffer の遅延で別々に並ぶ。実測では音声が
   * 195 ms、映像が 98 ms で 100 ms のずれが残っていた。
   *
   * 音声の並べ方は分かっている (`audioArrivalPlayoutDelayMs`) ため、映像の到着からの遅れ
   * (`naturalDelayMsOf("video")`) をその値へ合わせることはできる。これで基準を共有
   * できない状態でもリップシンクが取れる。音声と映像の到着が同じ時刻であることは前提に
   * する (同じ publisher・同じ経路の 2 つのトラック)。
   *
   * - 足すのは映像だけである。音声を遅らせると到着から鳴るまでの時間がその分だけ増える
   *   (音声の目標は `AUDIO_PLAYOUT_ARRIVAL_DELAY_MS` であり、それ以上は遅らせない)
   * - 足す量は `PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS` までにする (既存の同期の規則と
   *   同じ)。映像が音声より遅いときは戻さない (音声を遅らせないと合わせられないため、
   *   その分は A/V のずれとして残す)
   * - 足すのは即座、戻すのは毎秒 `PLAYOUT_DELAY_DECAY_MS_PER_SECOND` までにする
   *   (既存の同期と同じ)
   */
  private updateSyncDelaysToArrivalAudio(nowMs: number): void {
    const audioMs = this.audioArrivalDelayMs;
    const videoMs = this.naturalDelayMsOf("video");
    if (audioMs === null || videoMs === null) {
      // 音声の jitter buffer の遅延か、映像の遅延がまだ決まっていない
      this.decaySyncExtras(nowMs, () => 0);
      return;
    }
    // 目指す差は不感帯にする。ただし合わせる量は上限までにする (足りない分は A/V のずれと
    // して残す)。差の大きさで不感帯に収まる場合も、既存の規則と同じく足さない
    const desiredMs = Math.max(
      SYNC_MIN_DELTA_MS,
      Math.abs(audioMs - videoMs) - PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS,
    );
    const targetExtraMs = videoMs < audioMs ? Math.max(0, audioMs - desiredMs - videoMs) : 0;
    // 戻す向きは毎秒の速さまでにする (音声は足さない。足すと到着から鳴るまでが増える)
    this.decaySyncExtras(nowMs, (stream) => (stream === "video" ? targetExtraMs : 0));
    // 足す向きは即座に行う (減らすのは decaySyncExtras だけにする)
    const videoWithExtraMs = videoMs + this.syncExtraMs.video;
    if (videoWithExtraMs < audioMs - desiredMs) {
      this.syncExtraMs.video = audioMs - desiredMs - videoMs;
    }
  }

  /**
   * 映像を音声の到着基準へ合わせるときの再生の遅れ (ミリ秒)。まだ観測していなければ null
   *
   * 音声の TIMESTAMP が信用できないとき (基準を共有できないとき) に、映像を合わせる先の
   * 時刻である。有効な実出力時計による新鮮な予約の深さを使う。まだ実値が無い場合だけ
   * 予定の予算 (`audioArrivalPlayoutDelayMs`) へフォールバックする。
   */
  get audioArrivalDelayMs(): number | null {
    const observation = this.audioArrivalDelayObservation;
    const nowMs = Math.max(
      this.streams.audio.lastArrivalMs ?? -Infinity,
      this.streams.video.lastArrivalMs ?? -Infinity,
    );
    if (observation !== null && nowMs - observation.atMs <= AUDIO_ARRIVAL_DELAY_WINDOW_MS)
      return observation.delayMs;
    const playoutDelayMs = this.playoutDelayMs;
    if (playoutDelayMs === null) {
      return null;
    }
    return audioArrivalPlayoutDelayMs(playoutDelayMs, this.audioMinDelayMs);
  }

  /**
   * 足した分を目標へ戻す (毎秒 `PLAYOUT_DELAY_DECAY_MS_PER_SECOND` まで)
   *
   * 観測の間隔で按分するため、観測が疎でも速さは変わらない。自分の遅延の下限が同時に
   * 下がっているときは、その分だけ戻す量を減らす (下限が下がるだけでも表示時刻は前に
   * 動くため、戻しすぎると不感帯を通り越す)
   *
   * @param nowMs - 今の時刻 (ミリ秒)
   * @param targetExtraMs - トラックごとの、戻す先の足した分 (ミリ秒)
   */
  private decaySyncExtras(nowMs: number, targetExtraMs: (stream: PlayoutStream) => number): void {
    const previousSyncMs = this.lastSyncMs;
    this.lastSyncMs = nowMs;
    const elapsedMs = previousSyncMs === null ? 0 : Math.max(0, nowMs - previousSyncMs);
    const budgetMs = (PLAYOUT_DELAY_DECAY_MS_PER_SECOND * elapsedMs) / 1_000;
    for (const stream of ["audio", "video"] as const) {
      const ownDecreaseMs =
        this.lastOwnFloorMs === null
          ? 0
          : Math.max(0, this.lastOwnFloorMs[stream] - (this.naturalDelayMsOf(stream) ?? 0));
      const allowedMs = Math.max(0, budgetMs - ownDecreaseMs);
      const excessMs = this.syncExtraMs[stream] - targetExtraMs(stream);
      this.syncExtraMs[stream] -= Math.min(allowedMs, Math.max(0, excessMs));
    }
    // 次の制御で「自分の下限が下がった分」を求めるために、今の下限を残す
    this.lastOwnFloorMs = {
      audio: this.naturalDelayMsOf("audio") ?? 0,
      video: this.naturalDelayMsOf("video") ?? 0,
    };
  }

  /**
   * 共有する表示時刻の下限から、各トラックへ足す遅延を求め直す
   *
   * 信頼できる共通基準では同じ時刻へ合わせ、固定の先行量を残さない。
   * 基準を共有できないときだけ `updateSyncDelays` が残った補償を徐々に戻す。
   *
   * @param naturalMs - 同期が足した分を除いた、トラックごとの表示の遅れ (ミリ秒)
   */
  private alignSyncExtras(naturalMs: Record<PlayoutStream, number>): void {
    const floorMs = Math.max(naturalMs.audio, naturalMs.video);
    for (const stream of ["audio", "video"] as const) {
      // 自分の jitter が既存の補償を埋めたら、その分を必ず差し引く。表示時刻そのものを
      // 前へ動かさずに余分な補償を解消でき、共通の待ち時間も積み上がらない
      this.syncExtraMs[stream] = Math.min(
        Math.max(0, this.presentationDelayCapMs() - (this.naturalDelayMsOf(stream) ?? 0)),
        Math.max(0, floorMs - naturalMs[stream]),
      );
    }
  }

  /**
   * トラックの表示の遅れ (ミリ秒)。TIMESTAMP から表示時刻までの差であり、基準の遅れと
   * jitter buffer の遅延の和。まだ基準が無ければ null
   */
  private presentationDelayMsOf(stream: PlayoutStream): number | null {
    const state = this.streams[stream];
    if (state.baseMs === null) {
      return null;
    }
    // 基準が大きく離れているときは、大きい方のトラックの TIMESTAMP は壁時計からずれて
    // いるとみなし、表示時刻を返さない (使う側が到着基準の再生へフォールバックする)。
    // 表示時刻を返すと、ずれた分だけ未来の時刻になり、そのトラックがすべて捨てられる
    if (this.driftedStream() === stream) {
      return null;
    }
    const delayMs = this.delayMsOf(stream);
    if (delayMs === null) {
      return null;
    }
    return state.baseMs + delayMs;
  }

  /**
   * トラックの jitter buffer の遅延 (ミリ秒)。自分の揺らぎから求めた値と、`targetLatency`
   * を総遅延として満たすために必要な待ちの大きい方に、同期の制御が足した分を加えた値で
   * あり、上限 (`presentationDelayCapMs`) で切る。映像をまだ観測していなければ null
   */
  private delayMsOf(stream: PlayoutStream): number | null {
    const uncappedMs = this.uncappedDelayMsOf(stream);
    if (uncappedMs === null) {
      return null;
    }
    return Math.min(uncappedMs, this.presentationDelayCapMs());
  }

  /**
   * 上限を掛ける前の jitter buffer の遅延 (ミリ秒)
   *
   * 同期が足した分を含む。観測が無ければ null
   */
  private uncappedDelayMsOf(stream: PlayoutStream): number | null {
    const naturalMs = this.naturalDelayMsOf(stream);
    if (naturalMs === null) {
      return null;
    }
    // 同期が足した分は、自分の下限の上に乗る
    return naturalMs + this.syncExtraMs[stream];
  }

  /**
   * 基準を共有できないトラック。無ければ null (共有している)
   *
   * 次のどちらかで共有できないと判定する。どちらの場合も、遅い側へ合わせて足した分は
   * `updateSyncDelays` が戻す。
   *
   * - 2 つのトラックの基準の差が、表示の遅れの上限 (`presentationDelayCapMs`) から、
   *   同期が足した分を含まない表示の遅れを引いた閾値を超えている。上限で切られる分は
   *   合わせられないため、同期の制御では足りない (キューが保持する時間は「表示時刻 -
   *   復号の出力時刻」= 2 つのトラックの基準の差 + 表示の遅れであり、基準の遅れそのものは
   *   含まない)
   * - 基準の差が動き続けている (`baseDifferenceDrifted`)。これは経路の遅れではなく
   *   TIMESTAMP の時計のずれであり、合わせると片側の表示の遅れが上限まで伸びる
   *
   * 大きい側 (遅れて届いている側) が、TIMESTAMP が壁時計からずれている側である
   */
  private driftedStream(): PlayoutStream | null {
    return this.currentUnsharedStream() ?? this.heldUnsharedStream();
  }

  /** 読み出しだけでは、時計や共有解除の保持を進めない。 */
  private currentUnsharedStream(): PlayoutStream | null {
    if (!this.syncObservationsFresh()) return null;
    const difference = this.currentBaseDifferenceMs();
    if (difference === null) {
      return null;
    }
    if (Math.abs(difference) > this.baseDifferenceLimitMs() || this.baseDifferenceDrifted()) {
      return difference > 0 ? "audio" : "video";
    }
    return null;
  }

  private updateUnsharedStream(): PlayoutStream | null {
    const stream = this.currentUnsharedStream();
    if (stream === null) return this.heldUnsharedStream();
    this.holdUnsharedStream(stream);
    return stream;
  }

  /**
   * 共有をやめた側を保持する (解除を早めてよいかの判断に使う、解除の時刻も記録する)
   *
   * 保持の間は閾値が動いても共有を戻さない (`PLAYOUT_BASE_UNSHARED_HOLD_MS`)。ただし解除の
   * 原因が去って差が戻ったなら、解除を早めてよい (`updateUnsharedRelease`)。閾値
   * (`baseDifferenceLimitMs`) だけが動いて解除した場合、差は同じ水準に留まっており、閾値が
   * 戻ればまた解除される (往復する) ため、直近の解除の時刻を控えて往復を見る
   * (`isUnsharedRepeatedly`)
   *
   * @param stream - 共有をやめる側
   */
  private holdUnsharedStream(stream: PlayoutStream): void {
    if (this.heldUnsharedStream() === null) {
      // 新しく解除する。前の解除の時刻を控える (直近に往復していないかを見る)。
      // 前の解除の判断 (戻った状態を数えた分) は持ち越さない
      this.previousUnsharedAtMs = this.lastUnsharedAtMs;
      this.unsharedReturnedSinceMs = null;
    }
    this.lastUnsharedAtMs = this.syncInputClockMs;
    this.lastUnsharedStream = stream;
  }

  /**
   * 解除を早めてよいかを見る (基準の差を記録するたびに 1 回)
   *
   * 解除のきっかけが去り (`canReleaseUnsharedHold`)、差が戻った状態が
   * `PLAYOUT_BASE_UNSHARED_RELEASE_MS` 続いたら、保持を待たずに解除する。戻った状態が
   * 崩れたら数え直す
   *
   * @param nowMs - 記録した時刻 (ミリ秒)
   */
  private updateUnsharedRelease(nowMs: number): void {
    if (!this.canReleaseUnsharedHold()) {
      this.unsharedReturnedSinceMs = null;
      return;
    }
    this.unsharedReturnedSinceMs ??= nowMs;
    if (nowMs - this.unsharedReturnedSinceMs < PLAYOUT_BASE_UNSHARED_RELEASE_MS) {
      return;
    }
    // 原因が去って差が戻った状態が続いた。同じ水準へ留まる理由が無いため解除する。
    // 解除の時刻は残す (直近に往復していないかを次の解除で見る)
    this.lastUnsharedStream = null;
    this.unsharedReturnedSinceMs = null;
  }

  /**
   * 保持を早く解除してよい状態か (解除の原因が去り、差が戻っているか)
   *
   * 次のすべてを見たすこと。どれかが崩れれば、差はまだ解除の水準の側にあり、共有と解除を
   * 往復し得る (保持の対象である)
   *
   * - 保持していること
   * - 動きの判定 (`baseDifferenceDrifted`) が解けていること。離れた幅が続いている間
   *   (真のドリフト) は、その幅が元の水準へ戻ったことにならない
   * - 直近に往復していないこと (`isUnsharedRepeatedly`)。閾値 (表示の遅れの上限 - 再生の
   *   遅れ) が動き続けている間は、差が閾値の内側にあっても解除と解除を繰り返す
   * - 差が閾値 (`baseDifferenceLimitMs`) を超えていないこと (超えていれば合わせられない)
   * - 差が水準へ戻っていること (`baseDifferenceDeviationSinceMs` が消えていること)。記録の
   *   間隔ごとの変化 (`baseDifferenceQuietSinceMs`) ではなく水準への復帰を見るのは、負荷の
   *   ある runner では差が数十 ms の幅で細かく動き続け、変化が 0 になる瞬間が来ないためで
   *   ある (実測: CI の 4 vCPU の runner、run 38035814270 で解除が 25 秒間解けなかった)
   *
   * 解除のきっかけが動きだったかは見ない。購読の直後の cache の再生では差が静かに動き
   * (記録 1 回あたり 5 ms 以下)、時計のずれと判定されて解除されることがある。この場合も
   * 差が水準へ戻れば原因は去っている (実測: CI の runner、run 38532917082 では差が 8 ms、
   * 水準からの隔たりが 19〜39 ms まで戻っても、きっかけが動きでないため 30 秒解除されず、
   * 25 秒の観測がすべて解除のままになった)
   */
  private canReleaseUnsharedHold(): boolean {
    if (this.lastUnsharedStream === null || this.heldUnsharedStream() === null) {
      return false;
    }
    if (this.baseDifferenceDrifted() || this.isUnsharedRepeatedly()) {
      return false;
    }
    const differenceMs = this.currentBaseDifferenceMs();
    if (differenceMs === null || Math.abs(differenceMs) > this.baseDifferenceLimitMs()) {
      return false;
    }
    return this.baseDifferenceDeviationSinceMs === null;
  }

  /**
   * 直近に共有と解除を往復しているか
   *
   * 2 回の解除が `PLAYOUT_BASE_UNSHARED_HOLD_MS` の内側で起きていれば、閾値 (表示の遅れの
   * 上限 - 再生の遅れ) が動き続けており、解除してもまた解除される。往復のたびに、同期が
   * 足した分を戻して (間に合わないフレームを捨てる) すぐ足し直す (表示が待って止まる)
   * ことになるため、落ち着くまで解かない
   */
  private isUnsharedRepeatedly(): boolean {
    return (
      this.previousUnsharedAtMs !== null &&
      this.lastUnsharedAtMs !== null &&
      this.lastUnsharedAtMs - this.previousUnsharedAtMs < PLAYOUT_BASE_UNSHARED_HOLD_MS
    );
  }

  /**
   * 直前に共有をやめた側。保持していなければ null
   *
   * 閾値は jitter buffer の目標遅延で動くため、差が変わらなくても共有と解除を往復し得る。
   * 往復のたびに、足した分を戻して (フレームを捨てる) すぐ足し直す (表示が止まる) ため、
   * 一度やめたら `PLAYOUT_BASE_UNSHARED_HOLD_MS` の間は戻さない。ただし解除のきっかけに
   * なった動きが去って差が戻った状態が続いたときは、往復の恐れが無いため `updateUnsharedRelease`
   * が保持を解除する (そのときは null になる)
   */
  private heldUnsharedStream(): PlayoutStream | null {
    if (
      this.lastUnsharedStream === null ||
      this.lastUnsharedAtMs === null ||
      this.syncInputClockMs === null ||
      this.syncInputClockMs - this.lastUnsharedAtMs >= PLAYOUT_BASE_UNSHARED_HOLD_MS
    ) {
      return null;
    }
    return this.lastUnsharedStream;
  }

  /**
   * 2 つのトラックの基準の差の閾値 (ミリ秒)
   *
   * 表示の遅れの上限 (`presentationDelayCapMs`) から、同期が足した分を含まない表示の遅れ
   * (2 つのトラックの大きい方) を引いた値である。上限で切られる分は合わせられないため、
   * キューが吸収できる長さではなく上限から引く。下限を置くのは、閾値が 0 に近いと同期の
   * 制御と解除を往復するため
   */
  private baseDifferenceLimitMs(): number {
    // 同期が足した分は含めない。含めると、合わせるために遅らせた結果で閾値が下がり、
    // 合わせた直後に「基準がずれている」と判定されてしまう。
    // 引くのは表示の遅れの上限 (`presentationDelayCapMs`) である。キューが吸収できる
    // 長さを使うと、上限で切られる分だけ実際には合わせられない差を「共有できる」と
    // 誤判定し、合わせ残しが不感帯を超える
    const delayMs = Math.max(
      this.naturalDelayMsOf("audio") ?? 0,
      this.naturalDelayMsOf("video") ?? 0,
    );
    return Math.max(PLAYOUT_BASE_MAX_DIFFERENCE_MIN_MS, this.presentationDelayCapMs() - delayMs);
  }

  /**
   * 同期の制御に使う、トラックごとの「同期が足した分を除いた表示の遅れ」(ミリ秒)
   *
   * 基準の遅れと、同期が足した分を除いた表示の遅れ (自分の jitter buffer の遅延と
   * 総遅延の目標までの残りの大きい方) の和である。2 つのトラックのこの値の差が、同期で
   * 合わせる対象になる。呼び出し側が基準の信頼性を確かめる。どちらかの有効な観測が無ければ null
   */
  private syncNaturalPresentationMs(): Record<PlayoutStream, number> | null {
    if (!this.syncObservationsFresh()) return null;
    const audio = this.streams.audio;
    const video = this.streams.video;
    const audioDelayMs = this.naturalDelayMsOf("audio");
    const videoDelayMs = this.naturalDelayMsOf("video");
    if (audioDelayMs === null || videoDelayMs === null) {
      return null;
    }
    if (audio.baseMs === null || video.baseMs === null) {
      return null;
    }
    const capMs = this.presentationDelayCapMs();
    const audioOwnMs = Math.min(audioDelayMs, capMs) + this.audioPlayoutCorrectionMs;
    const videoOwnMs = Math.min(videoDelayMs, capMs);
    const audioMs = audio.baseMs + audioOwnMs;
    const videoMs = video.baseMs + videoOwnMs;
    const differenceMs = audioMs - videoMs;
    const limitMs = syncCompensationLimitMs(audio.baseMs - video.baseMs, audioOwnMs - videoOwnMs);
    // 先行側は実際の表示時刻から決める。基準を先に切ると、バッファが逆方向へ働くときに
    // 前後が逆転する。補償しない差だけを先行側の計算上の下限へ移し、足す量を制限する
    const uncorrectedMs = Math.max(0, Math.abs(differenceMs) - limitMs);
    return differenceMs >= 0
      ? { audio: audioMs, video: videoMs + uncorrectedMs }
      : { audio: audioMs + uncorrectedMs, video: videoMs };
  }

  /**
   * 同期が足した分を含まない、トラックの表示の遅れの下限 (ミリ秒)
   *
   * 自分の jitter buffer の遅延と、`targetLatency` を総遅延として満たすために必要な待ちの
   * 大きい方である。`targetLatency` はエンコーダーに入った時刻から表示するまでの壁時計の
   * 差であり (draft-ietf-moq-msf-02 §5.2.9)、基準の遅れ (TIMESTAMP から復号の出力までの
   * 最小の遅れ) はその中に含まれる。したがって必要とする待ちは
   * `targetLatency - 基準の遅れ` になる。
   *
   * 基準の遅れが負のとき (TIMESTAMP が受信側の壁時計より未来) は、送受信の時計の対応が
   * 総遅延の定義に使えない。そのときは従来どおり、`targetLatency` を TIMESTAMP からの
   * 相対の下限として扱う。基準の遅れが目標以上に大きいとき (UNIX 時刻と相対時刻の混同や、
   * 経路が目標より遅い場合) は目標の時刻を既に過ぎているため、負の待ちを作らず、
   * 自分の jitter buffer の遅延だけを使う。
   *
   * 観測が無ければ null
   */
  private naturalDelayMsOf(stream: PlayoutStream): number | null {
    const ownDelayMs = this.streams[stream].delayMs;
    if (ownDelayMs === null) {
      return null;
    }
    const targetLatencyMs = this.targetLatencyValue;
    if (targetLatencyMs === null) {
      return ownDelayMs;
    }
    const baseMs = this.streams[stream].baseMs;
    if (baseMs === null) {
      return ownDelayMs;
    }
    // 早く届く側のキューだけが上限に当たると、別々に切り下げた分がそのまま同期ずれになる。
    // 両方を観測している間は、両方のキューに収まる総遅延を共通の目標とする。
    const targetMs = this.syncObservationsFresh()
      ? Math.min(targetLatencyMs, this.targetLatencyCapMs())
      : targetLatencyMs;
    return Math.max(ownDelayMs, targetMs - Math.max(0, baseMs));
  }

  /** 最も早く届くトラックの待ちが最長になる。未観測、停止中のトラックは除く。 */
  private targetLatencyCapMs(): number {
    const audioMs = this.syncObservationFresh("audio") ? this.streams.audio.baseMs : null;
    const videoMs = this.syncObservationFresh("video") ? this.streams.video.baseMs : null;
    const earliestMs = Math.min(audioMs ?? videoMs ?? 0, videoMs ?? audioMs ?? 0);
    return Math.max(0, earliestMs) + this.presentationDelayCapMs();
  }

  /**
   * 上限に収まらず切り下げた分を更新する
   *
   * `targetLatency` は基準の遅れを含む総遅延であるため、切り下げた分は
   * `targetLatency - (基準の遅れ + 上限)` になる。基準の遅れの分を二重に数えない。
   * 総遅延として解釈できるトラックが無いとき (未観測、または基準の遅れが負) は、従来どおり
   * 基準の遅れを 0 として上限との差を出す。
   */
  private updateLimitedMs(): void {
    const targetLatencyMs = this.targetLatencyValue;
    if (targetLatencyMs === null) {
      // targetLatency を使っていないときは切り下げも起きない
      this.limitedValue = 0;
      return;
    }
    this.limitedValue = Math.max(0, targetLatencyMs - this.targetLatencyCapMs());
  }

  /** 表示の遅れの上限 (ミリ秒) */
  private presentationDelayCapMs(): number {
    return Math.min(this.maxPresentationDelayMs, this.queueCapMs());
  }

  /** キューが吸収できる表示の遅れ (ミリ秒) */
  private queueCapMs(): number {
    return playoutQueueCapMs(this.maxQueuedFrames, this.frameIntervalMs(this.streams.video));
  }

  /**
   * 開始 (と基準の取り直し) の後、live に追いつくまでの間かを決める
   *
   * `CATCH_UP_CHECK_INTERVAL_MS` ごとに基準の遅れの下がり幅を見て、
   * `CATCH_UP_MIN_BASE_DROP_MS` より小さければ追いついたとみなす。不規則な遅着の最中なら
   * もう 1 期間だけ確認し、周期的な揺らぎで学習を止め続けることを防ぐ。
   * 起動直後に処理が止まると、最小値が動かないまま古い出力だけが返ることがある。
   * その最初の遅着で完了すると、解消した停滞を通常の jitter として保持してしまう。
   * 一度追いついたら、基準を取り直すまで追いつき中に戻らない (live の揺らぎは学習する)
   */
  private isCatchingUp(
    state: StreamState,
    nowMs: number,
    baseMs: number,
    offsetMs: number,
    regularArrival: boolean,
  ): boolean {
    if (!state.catchingUp) {
      return false;
    }
    const checkpoint = state.catchUpCheckpoint;
    if (checkpoint === null) {
      state.catchUpCheckpoint = { atMs: nowMs, baseMs, rechecked: false };
      return true;
    }
    if (nowMs - checkpoint.atMs < CATCH_UP_CHECK_INTERVAL_MS) {
      return true;
    }
    // 最小の経路より 1 フレーム分を超えて古く、到着間隔も長い出力はまだ追いつき中である。
    // 遅い経路でも媒体の周期で届く場合は、通常の学習へ進める。
    const delayedArrival =
      !regularArrival &&
      offsetMs - baseMs > Math.max(CATCH_UP_MIN_BASE_DROP_MS, this.frameIntervalMs(state) ?? 0);
    if (checkpoint.baseMs - baseMs >= CATCH_UP_MIN_BASE_DROP_MS) {
      state.catchUpCheckpoint = { atMs: nowMs, baseMs, rechecked: false };
      return true;
    }
    // 最小値が動かない不規則な遅着では、1 期間だけ確認し直す。周期的な揺らぎしか
    // 観測できない経路でも、その都度延期して初期学習を止め続けない。
    if (delayedArrival && !checkpoint.rechecked) {
      state.catchUpCheckpoint = { atMs: nowMs, baseMs, rechecked: true };
      return true;
    }
    state.catchingUp = false;
    state.catchUpCheckpoint = null;
    return false;
  }

  /** キューの上限を超えない長さ ((上限 - 余裕) 枚分のフレーム間隔) */
  private delayCapMs(frameIntervalMs: number | null): number {
    return Math.min(
      this.maxPresentationDelayMs,
      playoutQueueCapMs(this.maxQueuedFrames, frameIntervalMs),
    );
  }

  /** 直近のフレーム間隔 (TIMESTAMP の差の中央値、ミリ秒)。まだ分からなければ null */
  private frameIntervalMs(state: StreamState): number | null {
    if (state.frameIntervals.length === 0) {
      return null;
    }
    const sorted = [...state.frameIntervals].sort((a, b) => a - b);
    return percentile(sorted, 0.5);
  }
}
