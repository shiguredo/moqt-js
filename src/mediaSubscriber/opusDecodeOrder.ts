/**
 * 一つ先に届いた Opus Object を短く保留し、隣接する Group の逆転を復号前に戻す
 *
 * Group ごとに 1 Object (Object ID 0) の音声配置 (draft-ietf-moq-loc-05 §4.1 の例。一般の
 * 要件ではない) では、隣接する Group の到着順が逆転し得る。Opus の復号器は前のパケットの
 * 状態を次のパケットに使うため、逆転した順の復号は PCM を並べ直しても戻らない差を残す
 * (docs/investigations/playout-audio-onset-2026-12-01.md)。2 つ先の Group が届いたときだけ
 * 再生締切まで保留し、期限内に欠けた Group が届けば先に渡す。状態付き Object と空 payload は
 * decoder に入らないため、順序にも位置にも関与させない。
 */

import type { MoqtObject } from "../dataStream";
import { ObjectStatus, type Location } from "../message";
import { compareLocations } from "../session/params";

/**
 * 保留の上限 (ミリ秒)
 *
 * この調査の人工条件では 20 ms の音声で隣接 2 件の逆転が 6 ms 程度で解消したが、一般の
 * 配送を代表する値ではない。再生締切が先でも、待つ価値がある短い範囲に限る。
 */
export const OPUS_DECODE_ORDER_MAX_HOLD_MS = 10;

/** 保留する 1 件のバイト数の上限 (payload と properties の合計) */
export const OPUS_DECODE_ORDER_MAX_HOLD_BYTES = 64 * 1024;

/** 再生締切 (performance.now() と同じ軸のミリ秒)。保留できなければ null */
export type OpusDecodeOrderDeadline = (previous: Location, next: MoqtObject) => number | null;

/** `OpusDecodeOrder` の設定 */
export interface OpusDecodeOrderOptions<Packet extends { readonly object: MoqtObject }> {
  /**
   * 復号へ渡す。`flushed` は停止の flush の境界かどうか。throw しないこと。タイマーから
   * 呼ばれる場合、例外は呼び出し元へ伝播しない (SDK は notifyPreDecodeDueError、DevTools
   * は Promise chain へ流す)。
   */
  readonly submit: (packet: Packet, flushed: boolean) => void;
  /** 再生締切を求める。保留してよい組み合わせでだけ呼ばれる */
  readonly deadline: OpusDecodeOrderDeadline;
  /** 復号へ渡さない Object の通知 (遅着)。throw しないこと */
  readonly discard?: (packet: Packet) => void;
}

interface Pending<Packet> {
  readonly packet: Packet;
  readonly deadlineMs: number;
}

function locationOf(object: MoqtObject): Location {
  return { group: object.groupId, object: object.objectId };
}

/** 状態付き Object と空 payload は decoder に入らない */
function isDecodable(object: MoqtObject): boolean {
  return object.status === ObjectStatus.NORMAL && object.payload.byteLength > 0;
}

/** 時刻を引数で受ける順序器。購読ごとに 1 つ持ち、作り直しで reset する */
export class OpusDecodeOrderCore<Packet extends { readonly object: MoqtObject }> {
  private lastSubmitted: Location | null = null;
  private pending: Pending<Packet> | null = null;
  constructor(private readonly options: OpusDecodeOrderOptions<Packet>) {}

  /** 保留している件数 */
  get pendingCount(): number {
    return this.pending === null ? 0 : 1;
  }
  /** 保留を解放する時刻 (performance.now() の軸)。保留が無ければ null */
  get holdDeadlineMs(): number | null {
    return this.pending?.deadlineMs ?? null;
  }

  /** Object を受け取る。flushed なら待ちを開始しない */
  push(packet: Packet, nowMs: number, flushed = false): void {
    // タイマーが遅れても期限切れの保留を残さないよう、同じターンで先に処理する。
    this.expire(nowMs, flushed);
    const next = packet.object;
    // decoder に入らない Object は、位置も保留も変えない (遅着としても数えない)。
    if (!isDecodable(next)) return;
    const location = locationOf(next);
    // 復号済みの位置以前は、重複か締切を過ぎた遅着である。
    if (this.lastSubmitted !== null && compareLocations(location, this.lastSubmitted) <= 0) {
      this.options.discard?.(packet);
      return;
    }
    const pending = this.pending;
    if (pending !== null) {
      const pendingObject = pending.packet.object;
      const pendingLocation = locationOf(pendingObject);
      const comparison = compareLocations(location, pendingLocation);
      if (comparison === 0) {
        this.options.discard?.(packet);
        return;
      }
      // 保留より古い Object は、直前の Group のときだけ媒体順を戻せる。
      if (comparison < 0) {
        if (
          !(
            next.objectId === 0n &&
            pendingObject.objectId === 0n &&
            next.groupId + 1n === pendingObject.groupId
          )
        ) {
          this.options.discard?.(packet);
          return;
        }
        this.pending = null;
        this.lastSubmitted = pendingLocation;
        this.options.submit(packet, flushed);
        this.options.submit(pending.packet, flushed);
        return;
      }
      // 後続が届いた。欠けは戻せないため、古い保留を先に渡す。
      this.pending = null;
      this.lastSubmitted = pendingLocation;
      this.options.submit(pending.packet, flushed);
    }
    if (!flushed) {
      const deadlineMs = this.holdDeadlineMsFor(next, nowMs);
      if (deadlineMs !== null) {
        this.pending = { packet, deadlineMs };
        return;
      }
    }
    this.lastSubmitted = location;
    this.options.submit(packet, flushed);
  }

  /** 期限を過ぎた保留を解放する (タイマーからも呼ぶ) */
  expire(nowMs: number, flushed = false): void {
    const pending = this.pending;
    if (pending === null || nowMs < pending.deadlineMs) return;
    this.pending = null;
    this.lastSubmitted = locationOf(pending.packet.object);
    this.options.submit(pending.packet, flushed);
  }

  /** 停止の flush。保留一件を flushed=true で直ちに渡し、件数を返す */
  flush(): number {
    const pending = this.pending;
    if (pending === null) return 0;
    this.pending = null;
    this.lastSubmitted = locationOf(pending.packet.object);
    this.options.submit(pending.packet, true);
    return 1;
  }

  /** 保留と位置を破棄する。購読の lifecycle なので遅着としては通知しない */
  reset(): void {
    this.pending = null;
    this.lastSubmitted = null;
  }

  /** 保留してよい組み合わせなら解放時刻を返す */
  private holdDeadlineMsFor(next: MoqtObject, nowMs: number): number | null {
    const previous = this.lastSubmitted;
    // 復号へ渡した Object の位置だけを覚え、送信データは保持しない。
    if (
      previous === null ||
      previous.object !== 0n ||
      next.objectId !== 0n ||
      next.groupId !== previous.group + 2n ||
      next.payload.byteLength + (next.properties?.byteLength ?? 0) >
        OPUS_DECODE_ORDER_MAX_HOLD_BYTES
    ) {
      return null;
    }
    const deadlineMs = this.options.deadline(previous, next);
    if (deadlineMs === null || !Number.isFinite(deadlineMs)) return null;
    // 再生締切まで待つと復号を遅らせすぎるため、短い上限で打ち切る。
    const holdDeadlineMs = Math.min(deadlineMs, nowMs + OPUS_DECODE_ORDER_MAX_HOLD_MS);
    return holdDeadlineMs > nowMs ? holdDeadlineMs : null;
  }
}

/**
 * core を実時間で駆動する順序器
 *
 * 停止時は固定遅延の段を flush する前に `pendingCount` を取る。段から戻った Object を
 * `push(packet, true)` で渡すと、消費された保留も `flushed` が真の submit になる。
 */
export class OpusDecodeOrder<Packet extends { readonly object: MoqtObject }> {
  private readonly core: OpusDecodeOrderCore<Packet>;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerDueMs: number | null = null;
  constructor(options: OpusDecodeOrderOptions<Packet>) {
    this.core = new OpusDecodeOrderCore(options);
  }

  /** 停止時に固定遅延の段を flush する前に取る保留件数 */
  get pendingCount(): number {
    return this.core.pendingCount;
  }

  push(packet: Packet, flushed = false): void {
    this.core.push(packet, performance.now(), flushed);
    this.schedule();
  }

  /** 保留一件を待たずに解放し、復号へ渡した件数を返す */
  flush(): number {
    const count = this.core.flush();
    this.schedule();
    return count;
  }

  reset(): void {
    this.core.reset();
    this.cancelTimer();
  }

  /** 同じ期限でタイマーを張り直さない */
  private schedule(): void {
    const dueMs = this.core.holdDeadlineMs;
    if (dueMs !== null && this.timer !== null && this.timerDueMs === dueMs) return;
    this.cancelTimer();
    if (dueMs === null) return;
    this.timerDueMs = dueMs;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        this.timerDueMs = null;
        this.core.expire(performance.now());
        this.schedule();
      },
      Math.max(0, dueMs - performance.now()),
    );
  }

  private cancelTimer(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.timerDueMs = null;
  }
}
