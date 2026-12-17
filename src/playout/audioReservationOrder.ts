import type { Location } from "../message/types";
import type { AudioPlayoutBasis } from "./audioPlayout";
import type { PlayoutTimestampKind } from "./decodeInputTimestamps";

// TIMESTAMP の整数マイクロ秒への丸めを、別の媒体区間への逆行とみなさない。
const MEDIA_ROUNDING_MICROSECONDS = 1;
// 秒の加減算の誤差だけを許す。出力で重なるサンプルは Worklet で拒否する。
const OUTPUT_ROUNDING_SECONDS = 1e-9;
const MAX_OPEN_GAPS = 32;

export interface OrderedAudioMedia {
  readonly kind: Exclude<PlayoutTimestampKind, "none">;
  readonly timestampMicroseconds: number;
  readonly durationSeconds: number;
  readonly sampleRate: number;
  readonly channelCount: number;
  readonly epoch: number;
  readonly location?: Location | undefined;
}

export type AudioRecoverySuccessor = Pick<OrderedAudioMedia, "kind" | "timestampMicroseconds">;

interface Gap {
  readonly basis: AudioPlayoutBasis;
  readonly after: number;
  readonly before: number;
  readonly startAtSeconds: number;
  readonly endAtSeconds: number;
  readonly epoch: number;
  readonly afterLocation: Location | undefined;
  readonly beforeLocation: Location | undefined;
}

interface Repair {
  readonly kind: "repair";
  readonly startAtSeconds: number;
  readonly endAtSeconds: number;
  readonly gap: Gap;
  readonly mediaAfter: number;
  readonly mediaBefore: number;
  readonly location: Location | undefined;
}

export type AudioReservationPlacement =
  | { readonly kind: "append" }
  | { readonly kind: "drop" }
  | Repair;

function mediaEnd(media: OrderedAudioMedia): number {
  return media.timestampMicroseconds + media.durationSeconds * 1_000_000;
}

function sameFormat(left: OrderedAudioMedia, right: OrderedAudioMedia): boolean {
  return left.sampleRate === right.sampleRate && left.channelCount === right.channelCount;
}

function compareLocated(left: Location | undefined, right: Location | undefined): number | null {
  if (left === undefined || right === undefined) return null;
  if (left.group !== right.group) return left.group < right.group ? -1 : 1;
  return left.object < right.object ? -1 : left.object > right.object ? 1 : 0;
}

/**
 * 予約の出力順と、媒体上の未確定区間を分ける。
 * 後続の音は未着の音を待たずに予約する。遅着は既に空いている区間に全体が入り、
 * 先頭をまだ書ける場合だけ採用する。主スレッドの判定後に遅れた配送は Worklet でも拒否する。
 */
export class AudioReservationOrder {
  private latest: { readonly media: OrderedAudioMedia; readonly endAtSeconds: number } | null =
    null;
  private latestLocation: Location | undefined;
  private untimedSinceLatest = false;
  private readonly gaps: Gap[] = [];

  /** 欠落の直前の予約が現世代にあるときだけ、復号前に使える出力上の始点を返す。 */
  missingStartSeconds(
    preceding: Location,
    successor: AudioRecoverySuccessor & { readonly epoch: number },
  ): number | null {
    const latest = this.latest;
    if (
      latest === null ||
      this.untimedSinceLatest ||
      compareLocated(latest.media.location, preceding) !== 0 ||
      latest.media.epoch !== successor.epoch ||
      latest.media.kind !== successor.kind
    )
      return null;
    const gapMicros = successor.timestampMicroseconds - mediaEnd(latest.media);
    // 一つの欠落を回収するための始点であり、無時間の境界や時計の段差は推定しない。
    return gapMicros > MEDIA_ROUNDING_MICROSECONDS &&
      gapMicros <= 2_000_000 * latest.media.durationSeconds + MEDIA_ROUNDING_MICROSECONDS
      ? latest.endAtSeconds
      : null;
  }

  /**
   * 欠けた音の次に置く後続を、まだ予約できる出力時刻
   *
   * 欠けを復号へ渡す期限ではなく、その後続の復号を始められる期限を求める。欠けた音の
   * 再生位置を過ぎても、後続の再生位置までに復号れば順序を戻せるためである。欠けが
   * 2 音分以上あるときや、位置・世代・形式が合わないときは null を返す。
   */
  successorStartSeconds(
    preceding: Location,
    successor: AudioRecoverySuccessor & { readonly epoch: number },
  ): number | null {
    const start = this.missingStartSeconds(preceding, successor);
    const latest = this.latest;
    if (start === null || latest === null) return null;
    const gapMicros = successor.timestampMicroseconds - mediaEnd(latest.media);
    return start + gapMicros / 1_000_000;
  }

  plan(
    media: OrderedAudioMedia | null,
    writableFromSeconds: number,
    timestampDiscontinuity = false,
  ): AudioReservationPlacement {
    while ((this.gaps[0]?.endAtSeconds ?? Infinity) <= writableFromSeconds) this.gaps.shift();
    const latest = this.latest;
    if (media === null) return { kind: "append" };
    const locationOrder = compareLocated(media.location, this.latestLocation);
    if (locationOrder === 0) return { kind: "drop" };
    if (latest === null || media.kind !== latest.media.kind) {
      return { kind: locationOrder === -1 ? "drop" : "append" };
    }

    const start = media.timestampMicroseconds;
    const stop = mediaEnd(media);
    const previousEnd = mediaEnd(latest.media);
    // 壁時計補正で別の Object の時刻ラベルは前後し得る。両方の位置が分かれば位置を優先する。
    // 直前の出力の位置が不明でも、時間軸の段差と既知の位置の前進が両方あれば再開する。
    // 時刻だけでは段差と古い Object の遅着を区別できないので、基準を自動では捨てない。
    if (
      (locationOrder === 1 &&
        (timestampDiscontinuity ||
          (latest.media.location !== undefined && !this.untimedSinceLatest))) ||
      (locationOrder !== -1 && start > latest.media.timestampMicroseconds && stop > previousEnd)
    )
      return { kind: "append" };

    if (sameFormat(media, latest.media)) {
      for (const gap of this.gaps) {
        if (
          gap.epoch !== media.epoch ||
          start < gap.after - MEDIA_ROUNDING_MICROSECONDS ||
          stop > gap.before + MEDIA_ROUNDING_MICROSECONDS ||
          (compareLocated(media.location, gap.afterLocation) ?? 1) <= 0 ||
          (compareLocated(media.location, gap.beforeLocation) ?? -1) >= 0
        )
          continue;
        const desired = gap.startAtSeconds + Math.max(0, start - gap.after) / 1_000_000;
        const lastStart = gap.endAtSeconds - media.durationSeconds;
        // 端数の場合だけ既存の穴へ収める。物理的な隙間が短い場合は波形を無理に詰めない。
        if (desired - lastStart > MEDIA_ROUNDING_MICROSECONDS / 1_000_000 + OUTPUT_ROUNDING_SECONDS)
          continue;
        const startAtSeconds = Math.max(gap.startAtSeconds, Math.min(desired, lastStart));
        const endAtSeconds = startAtSeconds + media.durationSeconds;
        if (
          startAtSeconds >= writableFromSeconds - OUTPUT_ROUNDING_SECONDS &&
          endAtSeconds <= gap.endAtSeconds + OUTPUT_ROUNDING_SECONDS
        )
          return {
            kind: "repair",
            startAtSeconds,
            endAtSeconds,
            gap,
            mediaAfter: stop,
            mediaBefore: start,
            location: media.location,
          };
      }
    }
    return { kind: "drop" };
  }

  /**
   * 末尾への予約を確定し、この時点で欠けている媒体の長さ (ミリ秒) を返す。
   * 連続なら 0、前後を比較できない場合は null。後の差し込みや伸縮で長さを変えない。
   */
  commitAppend(
    media: OrderedAudioMedia | null,
    startAtSeconds: number,
    playedSeconds: number,
    basis: AudioPlayoutBasis,
  ): number | null {
    if (media === null) {
      // 時刻が分からない実音をまたいで、過去の媒体と出力の対応を引き伸ばさない。
      this.gaps.length = 0;
      this.untimedSinceLatest = true;
      return null;
    }
    const latest = this.latest;
    let mediaGapMs: number | null = null;
    if (
      latest !== null &&
      latest.media.kind === media.kind &&
      latest.media.epoch === media.epoch &&
      media.timestampMicroseconds > latest.media.timestampMicroseconds &&
      sameFormat(latest.media, media) &&
      !this.untimedSinceLatest
    ) {
      const after = mediaEnd(latest.media);
      const before = media.timestampMicroseconds;
      // 媒体時刻が重なるときは、予約が空いても連続した音の遅着とは言えない。
      const gapMicroseconds = before - after;
      if (Math.abs(gapMicroseconds) <= MEDIA_ROUNDING_MICROSECONDS) mediaGapMs = 0;
      else if (gapMicroseconds > 0) mediaGapMs = gapMicroseconds / 1_000;
      if (mediaGapMs !== null && mediaGapMs > 0 && startAtSeconds > latest.endAtSeconds)
        this.gaps.push({
          basis,
          after,
          before,
          startAtSeconds: latest.endAtSeconds,
          endAtSeconds: startAtSeconds,
          epoch: media.epoch,
          afterLocation: latest.media.location,
          beforeLocation: media.location,
        });
    } else this.gaps.length = 0;
    this.limitGaps();
    this.latest = { media, endAtSeconds: startAtSeconds + playedSeconds };
    if (media.location !== undefined) this.latestLocation = media.location;
    this.untimedSinceLatest = false;
    return mediaGapMs;
  }

  commitRepair(repair: Repair): void {
    const gap = repair.gap;
    const index = this.gaps.indexOf(gap);
    if (index === -1) throw new Error("Cannot commit an expired or already committed audio repair");
    // 使った媒体だけを取り除く。隣に残る空き区間の対応と期限は延ばさない。
    const remaining: Gap[] = [];
    if (
      repair.mediaBefore - gap.after > MEDIA_ROUNDING_MICROSECONDS &&
      repair.startAtSeconds > gap.startAtSeconds
    )
      remaining.push({
        ...gap,
        before: repair.mediaBefore,
        endAtSeconds: repair.startAtSeconds,
        beforeLocation: repair.location ?? gap.beforeLocation,
      });
    if (
      gap.before - repair.mediaAfter > MEDIA_ROUNDING_MICROSECONDS &&
      gap.endAtSeconds > repair.endAtSeconds
    )
      remaining.push({
        ...gap,
        after: repair.mediaAfter,
        startAtSeconds: repair.endAtSeconds,
        afterLocation: repair.location ?? gap.afterLocation,
      });
    this.gaps.splice(index, 1, ...remaining);
    this.limitGaps();
  }

  private limitGaps(): void {
    if (this.gaps.length > MAX_OPEN_GAPS) this.gaps.splice(0, this.gaps.length - MAX_OPEN_GAPS);
  }

  /** 時刻基準だけを使い直す。既知の購読位置は巻き戻さない。 */
  resetTimestampOrder(): void {
    this.latest = null;
    this.gaps.length = 0;
    this.untimedSinceLatest = false;
  }

  reset(): void {
    this.resetTimestampOrder();
    this.latestLocation = undefined;
  }
}
