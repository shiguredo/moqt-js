/**
 * 音声の到着に繰り返し現れる一時的な遅着から、jitter buffer が吸収すべき遅れを求める
 *
 * 音声は 1 フレームの遅着がそのまま 1 回の補間 (可聴の乱れ) になる。映像と同じ
 * 「1 秒に 1 フレームの遅着を許す百分位」を直近 2 秒の窓へ掛けると、毎秒 1 回の遅着を
 * 設計として受け入れることになり、遅着が止まると 2 秒で忘れる。実会議の統計
 * (docs/investigations/playout-audio-jitter-2026-12-08.md) では、約 2 % の音声フレームが
 * 50〜65 ms 遅れて届く経路でこの状態になり、補間と時間圧縮を繰り返していた。
 *
 * そこで WebRTC NetEq の UnderrunOptimizer と同じ統計を使う
 * (https://webrtc.googlesource.com/src/+/dd414f9a218bd7f19cdff8a594733cd190488fa2/modules/audio_coding/neteq/underrun_optimizer.cc)。
 * 上流の移植ではなく、考え方の採用である。上流の方式は将来変わり得る。
 *
 * - 区間 (`AUDIO_JITTER_PEAK_INTERVAL_MS`) ごとの遅れの最大値を 1 つの標本にする。
 *   フレーム単位の百分位は「遅着するフレームの割合」を決めるが、聞こえるのは
 *   「乱れる区間の割合」であるため、区間の最大値で数える
 * - 標本は区間が進むたびに `AUDIO_JITTER_FORGET_FACTOR` 倍へ減衰させる。重みの合計は
 *   約 59 区間 (約 30 秒) 分であり、毎秒 1 回の遅着も 10 秒に 1 回の遅着も同じ分布に残る
 * - 重み付きの `AUDIO_JITTER_QUANTILE` 分位を目標にする。重みの 5 % に満たない
 *   まれな停滞 (目安として 12 秒に 1 回より少ないもの) のために常時の待ちを増やさない
 * - 目標は `AUDIO_JITTER_STEP_MS` の倍数へ切り上げる。分位そのものを目標にすると、
 *   定義上 5 % の区間は目標を超える。同じ大きさの遅着が並ぶ経路では、切り上げた分が
 *   その並びの幅を吸収する。目標が数 ms ずつ動いて再生位置を動かすことも防ぐ
 * - ただし分位が刻み 1 つ以下のときは切り上げず、1 ms 単位の値をそのまま使う。揺らぎが
 *   ほぼ無い経路の分位は 1〜2 ms であり、これを刻みへ切り上げると、低遅延の設定や
 *   先行量の大きい出力で待ちが約 9 ms 増える (実ブラウザの直接出力で、到着から可聴までの
 *   p95 が 45.5 ms から 54.2 ms へ増えた)。この範囲の目標の動きは予約側の不感帯
 *   (5 ms 以上) の内側であり、再生位置を動かさない
 * - 下げるときは、分位が刻みの半分を下回るまで 1 つ上の刻みに留まる。分位は標本の値を
 *   飛び移るため、刻みの境界をまたぐ 2 つの値の間を往復すると、目標と再生位置
 *   (時間圧縮と時間伸長) も往復する。上げる向きは待たない
 *
 * 上流と違う点は次のとおりである。
 *
 * - 遅れは、直前と当該の 2 区間の最小値から測る (上流は直近 2 秒の最小値)。一時的な
 *   遅着は、遅れた音の後に溜まった音がまとめて届き、同じ区間の中で元の水準へ戻る。
 *   経路の遅れの水準が上がったまま戻らない場合と、TIMESTAMP の段差 (実測では到着が
 *   乱れないまま 445 ms ずれた) では、区間の最小値も一緒に上がるため、標本は多くても
 *   2 つしか大きくならない。水準の変化は基準の遅れが吸収するものであり、ここで覚えると、
 *   その大きさの待ちを約 30 秒持ち続け、映像も同じだけ遅らせてしまう
 * - 記録が約 30 秒分に満たない間は、足りない分を遅れ 0 の標本として数える。分位を
 *   動かすには常に重みの 5 % (新しい標本で 3〜4 つ) が必要になり、起動直後の 1 回の
 *   停滞や、上の 2 つの標本だけで目標が跳ねない
 * - 直近 4 秒で 3 区間に現れた遅着は、減衰で分位にわずかに届かなくても覆う。逆に通常の
 *   出力が 32 秒分続いて一度も現れない大きさは、古い経路の遅れとして忘れる
 * - 補間の上限を超えて遅れた音に後続が一気に追いつく場合は、段差と区別できる。
 *   短時間に 2 回確認したら、分位の重みを増やさずに次の停滞に備える。反復が続く間は
 *   最初に確認した値を保ち、遅着の大きさが変わっても予算を上下させない
 *
 * ブラウザ API に依存せず、時刻は引数で受ける。
 */
import { AUDIO_EXPANSION_SECONDS } from "./audioExpansion";

/** 遅れの最大値を 1 つの標本にまとめる区間 (ミリ秒) */
export const AUDIO_JITTER_PEAK_INTERVAL_MS = 500;

/** 区間が 1 つ進むたびに過去の標本へ掛ける重み。約 59 区間 (約 30 秒) の記憶になる */
export const AUDIO_JITTER_FORGET_FACTOR = 0.983;

/** 目標にする、区間の最大値の重み付き分位 */
export const AUDIO_JITTER_QUANTILE = 0.95;

/** 目標を切り上げる刻み (ミリ秒)。分位がこの値以下のときは切り上げず、1 ms 単位で使う */
export const AUDIO_JITTER_STEP_MS = 10;

/** 減衰が釣り合ったときの重みの合計。記録がこれに満たない分は遅れ 0 として数える */
const FULL_WEIGHT = 1 / (1 - AUDIO_JITTER_FORGET_FACTOR);

/** 重みがこれを下回った標本は分位へ影響しないため捨てる (約 270 区間後) */
const MIN_PEAK_WEIGHT = 0.01;

/** 直近の繰り返しと、経路が改善したことを確認する有効区間数 */
const REPEAT_WINDOW_MS = 4_000;
const REPEAT_INTERVALS = REPEAT_WINDOW_MS / AUDIO_JITTER_PEAK_INTERVAL_MS;
const RECOVERY_INTERVALS = 32_000 / AUDIO_JITTER_PEAK_INTERVAL_MS;
// 反復の窓の端で到着の揺れだけで解除しないよう、次の区間まで待つ。
const BURST_WINDOW_MS = REPEAT_WINDOW_MS + AUDIO_JITTER_PEAK_INTERVAL_MS;

interface Burst {
  readonly atMs: number;
  readonly baselineMs: number;
  readonly jitterMs: number;
}

/** 確定した区間の最大の遅れ */
interface Peak {
  jitterMs: number;
  /** 分位での重み。確定した直後が 1 で、区間が進むたびに減衰する */
  weight: number;
}

/** 進行中の区間 */
interface OpenInterval {
  readonly startedAtMs: number;
  /** 区間に届いたすべての出力の「復号の出力の時刻 - TIMESTAMP」の最小値 (ミリ秒) */
  minOffsetMs: number;
  /** 通常の周期で届いた出力の同じ値の最大値 (ミリ秒)。まだ無ければ null */
  maxOffsetMs: number | null;
}

export class AudioJitterEstimator {
  private readonly maxJitterMs: number;
  // 確定した区間の標本。古い順に並ぶ
  private readonly peaks: Peak[] = [];
  // 進行中の区間が加わる前に、直近の確定済みの分布を一度だけ評価する
  private closedQuantileMs = 0;
  private repeatedMs = 0;
  private secondLargestMs = 0;
  private previousAtMs = -Infinity;
  private previousOffsetMs: number | null = null;
  private pendingBurst: Burst | null = null;
  private lastBurst: Burst | null = null;
  private repeatedBurstMs = 0;
  private open: OpenInterval | null = null;
  // 直前の区間の最小値 (ミリ秒)。区間が連続していなければ null
  private previousMinOffsetMs: number | null = null;
  // 直前に返した目標 (ミリ秒)。下げる向きの往復を防ぐために持つ
  private lastTargetMs: number | null = null;

  /**
   * @param maxJitterMs - 学習する遅れの上限 (ミリ秒)。これを超える遅れは再生遅延では
   *   吸収できないため、分布へ入れない
   */
  constructor(maxJitterMs: number) {
    this.maxJitterMs = maxJitterMs;
  }

  /**
   * 復号出力を 1 つ記録する
   *
   * 水準 (区間の最小値) はすべての出力から求める。停滞の後にまとめて届いた後続が、
   * 元の水準へ戻ったことを示すためである。遅れの最大値は `regular` の出力だけから
   * 求める。停滞の後は最初に届いた出力が最も遅れているため、それだけで停滞の長さを
   * 学習できる。追いつき中の古い出力は遅着ではないため、最大値に使わない。
   *
   * @param atMs - 復号の出力の時刻 (ミリ秒)
   * @param offsetMs - 復号の出力の時刻 - TIMESTAMP (ミリ秒)
   * @param regular - 通常の周期で届いた出力か (まとめて届いた後続と追いつき中は false)
   */
  observe(atMs: number, offsetMs: number, regular: boolean): void {
    if (!Number.isFinite(atMs) || !Number.isFinite(offsetMs)) return;
    this.observeBurst(atMs, offsetMs, regular);
    const open = this.open;
    if (open !== null && atMs < open.startedAtMs) {
      // 時計が戻った。進行中の区間は長さを決められないため、確定させずに取り直す
      this.open = null;
      this.previousMinOffsetMs = null;
    } else if (open !== null && atMs - open.startedAtMs >= AUDIO_JITTER_PEAK_INTERVAL_MS) {
      this.close(open);
      // 区間 1 つ分より長く何も届かなかった。古い水準を次の区間の起点にしない
      this.previousMinOffsetMs =
        atMs - open.startedAtMs >= 2 * AUDIO_JITTER_PEAK_INTERVAL_MS ? null : open.minOffsetMs;
    }
    this.open ??= { startedAtMs: atMs, minOffsetMs: offsetMs, maxOffsetMs: null };
    this.open.minOffsetMs = Math.min(this.open.minOffsetMs, offsetMs);
    if (regular) {
      this.open.maxOffsetMs = Math.max(this.open.maxOffsetMs ?? offsetMs, offsetMs);
    }
  }

  /** 直近に一括遅着があり、次の停滞で後続が追いつくかどうかを判別している間だけ真。 */
  get awaitingRepeat(): boolean {
    return this.lastBurst !== null && this.pendingBurst !== null;
  }

  /** 区間の最大値ではなく、最後に届いた音が通常の水準から遅れた分 (ミリ秒)。 */
  get currentJitterMs(): number {
    if (this.open === null || this.previousOffsetMs === null) return 0;
    return this.previousOffsetMs - this.baselineMs(this.open);
  }

  /** 区間境界をまたいでも、遅れた先頭とそれに追いつく後続を 1 回だけ数える。 */
  private observeBurst(atMs: number, offsetMs: number, regular: boolean): void {
    if (atMs < this.previousAtMs) {
      this.resetBursts();
    } else if (this.lastBurst !== null && atMs - this.lastBurst.atMs > BURST_WINDOW_MS) {
      this.lastBurst = null;
      this.repeatedBurstMs = 0;
    }
    const previous = this.previousOffsetMs;
    this.previousAtMs = atMs;
    this.previousOffsetMs = offsetMs;
    if (regular) {
      // 到着間隔から媒体の進みを引いた分だけが遅れ。媒体の欠落では増えない。
      const jitterMs = previous === null ? 0 : offsetMs - previous;
      this.pendingBurst =
        previous !== null &&
        jitterMs > AUDIO_EXPANSION_SECONDS * 1_000 &&
        jitterMs <= this.maxJitterMs
          ? { atMs, baselineMs: previous, jitterMs }
          : null;
      return;
    }
    const pending = this.pendingBurst;
    if (pending === null) return;
    if (atMs - pending.atMs > AUDIO_JITTER_PEAK_INTERVAL_MS) {
      this.pendingBurst = null;
      return;
    }
    // 次の通常出力までに、まとめて届いた後続が元の水準へ刻み 1 つ以内まで戻る必要がある。
    if (Math.abs(offsetMs - pending.baselineMs) > AUDIO_JITTER_STEP_MS) return;
    // 反復の最中に遅着の大きさが変わっても、予算を毎回 min(lastBurst, pending) で
    // 更新しない。隣り合う 2 回の大きい方が入れ替わるたびに目標が上下し、そのたびに
    // 再生側が時間伸縮と圧縮を繰り返して音質を落とすためである。最初に反復を確認した
    // 2 回に共通する遅れで予算を決め、4.5 秒の窓が切れるまでは同じ値を使う。
    if (this.lastBurst !== null && this.repeatedBurstMs === 0) {
      this.repeatedBurstMs = Math.min(this.lastBurst.jitterMs, pending.jitterMs);
    }
    this.lastBurst = pending;
    this.pendingBurst = null;
  }

  private resetBursts(): void {
    this.previousAtMs = -Infinity;
    this.previousOffsetMs = null;
    this.pendingBurst = null;
    this.lastBurst = null;
    this.repeatedBurstMs = 0;
  }

  /**
   * 吸収すべき遅れ (ミリ秒)。まだ何も記録していなければ null
   *
   * 進行中の区間は、確定した分布の分位を上げる場合だけ含める。区間の始めは最大値が
   * まだ小さく、そのまま含めると区間のたびに目標が下がって戻る。上げる向きは待たない:
   * 遅着は届いた時点で予約に穴を作っており、その音から深さを取り直せる。
   */
  targetMs(): number | null {
    const openJitterMs = this.open === null ? null : this.jitterOf(this.open);
    if (this.peaks.length === 0 && openJitterMs === null) return null;
    let quantileMs = this.closedQuantileMs;
    if (openJitterMs !== null && openJitterMs > quantileMs) {
      quantileMs = weightedQuantile(
        [...this.peaks, { jitterMs: openJitterMs, weight: 1 }],
        AUDIO_JITTER_QUANTILE,
      );
    }
    // 水準の段差だけでも大きな標本が 2 つできるため、区間の最大値からは 3 つに共通する
    // 遅れまで広げる。後続の追いつきを確認した一括遅着だけは 2 回で反映する。
    quantileMs = Math.max(
      quantileMs,
      this.repeatedMs,
      this.repeatedBurstMs,
      Math.min(this.secondLargestMs, openJitterMs ?? 0),
    );
    const steppedMs = Math.ceil(quantileMs / AUDIO_JITTER_STEP_MS) * AUDIO_JITTER_STEP_MS;
    // 刻み 1 つ以下の揺らぎへ、刻み 1 つ分の待ちを足さない
    let targetMs = quantileMs <= AUDIO_JITTER_STEP_MS ? Math.ceil(quantileMs) : steppedMs;
    const last = this.lastTargetMs;
    if (
      last !== null &&
      last > AUDIO_JITTER_STEP_MS &&
      steppedMs < last &&
      steppedMs > 0 &&
      quantileMs > steppedMs - AUDIO_JITTER_STEP_MS / 2
    ) {
      // 刻みを超える目標から下げるとき、刻みの上半分にいる間は 1 つ上に留まる。2 つ以上
      // 離れていれば、その手前までは下げる。遅れが全く無い (分位が 0 の) ときは、留まる
      // 理由が無いため 0 まで下げる
      targetMs = Math.min(last, steppedMs + AUDIO_JITTER_STEP_MS);
    }
    this.lastTargetMs = targetMs;
    return targetMs;
  }

  /** 記録をすべて消す (基準の取り直し、購読のやり直し) */
  reset(): void {
    this.peaks.length = 0;
    this.closedQuantileMs = 0;
    this.repeatedMs = 0;
    this.secondLargestMs = 0;
    this.resetBursts();
    this.open = null;
    this.previousMinOffsetMs = null;
    this.lastTargetMs = null;
  }

  /** 区間をまたいだ遅着も、遅れる前の水準から測る。予算と個々の音で同じ起点を使う。 */
  private baselineMs(interval: OpenInterval): number {
    return Math.min(interval.minOffsetMs, this.previousMinOffsetMs ?? interval.minOffsetMs);
  }

  /** 区間の最大の遅れ (ミリ秒)。通常の周期の出力がまだ無いか、吸収できない大きさなら null */
  private jitterOf(interval: OpenInterval): number | null {
    if (interval.maxOffsetMs === null) return null;
    const jitterMs = interval.maxOffsetMs - this.baselineMs(interval);
    return jitterMs <= this.maxJitterMs ? jitterMs : null;
  }

  /** 進行中の区間を確定し、それより古い標本を減衰させる */
  private close(open: OpenInterval): void {
    const jitterMs = this.jitterOf(open);
    this.open = null;
    // 通常の周期の出力が無かった区間は、遅着があったとも無かったとも言えない
    if (jitterMs === null) return;
    for (const peak of this.peaks) peak.weight *= AUDIO_JITTER_FORGET_FACTOR;
    while ((this.peaks[0]?.weight ?? 1) < MIN_PEAK_WEIGHT) this.peaks.shift();
    this.peaks.push({ jitterMs, weight: 1 });

    // 減衰だけでは、すべての区間で遅れていた経路が改善しても約 90 秒待たされる。
    // 分位の結果だけを制限すると単発の遅着で古い分布が復活するため、標本自体を抑える。
    // 10 秒おきの遅着など、続いている遅れの重みはそのまま残す。
    const firstRecent = this.peaks.length - RECOVERY_INTERVALS;
    if (firstRecent > 0) {
      let recentMaxMs = 0;
      for (const peak of this.peaks.slice(firstRecent)) {
        recentMaxMs = Math.max(recentMaxMs, peak.jitterMs);
      }
      for (const peak of this.peaks.slice(0, firstRecent)) {
        peak.jitterMs = Math.min(peak.jitterMs, recentMaxMs);
      }
    }
    this.closedQuantileMs = weightedQuantile(this.peaks, AUDIO_JITTER_QUANTILE);
    const recent = this.peaks.slice(-REPEAT_INTERVALS).map((peak) => peak.jitterMs);
    this.repeatedMs = recent.toSorted((left, right) => right - left)[2] ?? 0;
    this.secondLargestMs =
      recent.slice(1 - REPEAT_INTERVALS).sort((left, right) => right - left)[1] ?? 0;
  }
}

/**
 * 重み付きの分位 (nearest-rank 法)
 *
 * 重みの合計が `FULL_WEIGHT` に満たない分は、遅れ 0 の標本として先に数える。小さい方から
 * 重みを足し、合計の `ratio` に達した最初の値を返す。
 */
function weightedQuantile(
  samples: readonly { readonly jitterMs: number; readonly weight: number }[],
  ratio: number,
): number {
  const sorted = [...samples].sort((left, right) => left.jitterMs - right.jitterMs);
  let recorded = 0;
  for (const sample of sorted) recorded += sample.weight;
  const total = Math.max(recorded, FULL_WEIGHT);
  // 浮動小数点の誤差で、最後の標本まで足しても閾値に届かないことを避ける
  const threshold = total * ratio - total * 1e-12;
  let accumulated = total - recorded;
  if (accumulated >= threshold) return 0;
  for (const sample of sorted) {
    accumulated += sample.weight;
    if (accumulated >= threshold) return sample.jitterMs;
  }
  return sorted[sorted.length - 1]?.jitterMs ?? 0;
}
