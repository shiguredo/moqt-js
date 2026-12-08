/**
 * 一つ先に届いた音声 Object を再生締切まで保留し、隣接する Group の逆転を復号前に戻す
 *
 * Group ごとに 1 Object (Object ID 0) の音声配置 (draft-ietf-moq-loc-05 §4.1 の例。一般の
 * 要件ではない) では、隣接する Group の到着順が逆転し得る。音声の復号器には前のパケットの
 * 状態を次のパケットに使うものがあり (Opus など)、逆転した順の復号は PCM を並べ直しても
 * 戻らない差を残す (docs/investigations/playout-audio-onset-2026-12-01.md)。
 *
 * 欠けは 1 件だけとは限らない。ある Group が遅れて届く間にも後続の Group が届くため、
 * 1 件だけを保留すると、次の Object の到着で保留を打ち切らざるを得ず、実際の逆転幅は
 * Object の間隔 (20 ms) より短くなる。ここでは再生締切までの範囲で複数の後続を媒体順に
 * 積み、欠けた Object が届いた時点でまとめて復号へ渡す。締切を過ぎたら積んだ順に渡し、
 * それ以降に届いた古い Object は遅着として破棄する。
 *
 * 状態付き Object と空 payload は decoder に入らないため、順序にも位置にも関与させない。
 */

import type { MoqtObject } from "../dataStream";
import type { Location } from "../message";
import { compareLocations } from "../session/params";
import { hasAudioPayload } from "./locAudioObject";

/**
 * 保留の上限 (ミリ秒)
 *
 * 再生締切が先にあっても、待つ価値がある範囲に限る。40 ms 遅れた Object が後続の 20 ms
 * 後着より後に届く条件まで戻せる長さとして 40 ms とする。実際の待ちは再生締切
 * (`AudioPlayoutSession.missingAudioDecodeDeadline` が後続の再生位置から配送余裕を
 * 引いた時刻) との小さい方であり、締切が近ければそれより短くなる。
 */
export const AUDIO_DECODE_ORDER_MAX_HOLD_MS = 40;

/** 保留する 1 件のバイト数の上限 (payload と properties の合計) */
export const AUDIO_DECODE_ORDER_MAX_HOLD_BYTES = 64 * 1024;

/**
 * 同時に保留する件数の上限
 *
 * 40 ms の保留に 20 ms の音声が 2〜3 件入る。締切を過ぎる前に必ず解放するため、通常は
 * これを超えない。上限を超えたときは、順序を壊さないよう保留を先に全部渡す。
 */
export const AUDIO_DECODE_ORDER_MAX_PENDING_PACKETS = 4;

/**
 * 同時に保留するバイト数の上限
 *
 * 音声の 1 Object は小さいが、properties を含む入力でも上限を超えて保持しない。
 */
export const AUDIO_DECODE_ORDER_MAX_PENDING_BYTES =
  AUDIO_DECODE_ORDER_MAX_HOLD_BYTES * AUDIO_DECODE_ORDER_MAX_PENDING_PACKETS;

/** 再生締切 (performance.now() と同じ軸のミリ秒)。保留できなければ null */
export type AudioDecodeOrderDeadline = (previous: Location, next: MoqtObject) => number | null;

/** `AudioDecodeOrder` の設定 */
export interface AudioDecodeOrderOptions<Packet extends { readonly object: MoqtObject }> {
  /**
   * 復号へ渡す。`flushed` は停止の flush の境界かどうか。throw しないこと。タイマーから
   * 呼ばれる場合、例外は呼び出し元へ伝播しない (SDK は notifyPreDecodeDueError、DevTools
   * は Promise chain へ流す)。
   */
  readonly submit: (packet: Packet, flushed: boolean) => void;
  /** 再生締切を求める。保留してよい組み合わせでだけ呼ばれる */
  readonly deadline: AudioDecodeOrderDeadline;
  /** 復号へ渡さない Object の通知 (遅着)。throw しないこと */
  readonly discard?: (packet: Packet) => void;
}

interface Pending<Packet> {
  readonly packet: Packet;
  /** payload と properties の合計。上限の判定に使う */
  readonly bytes: number;
}

function locationOf(object: MoqtObject): Location {
  return { group: object.groupId, object: object.objectId };
}

/** 1 Object = 1 Group の配置で、直前の Group の次か */
function isNextGroup(previous: Location, next: Location): boolean {
  return previous.object === 0n && next.object === 0n && next.group === previous.group + 1n;
}

/** 1 Object = 1 Group の配置で、Group が 1 つだけ欠けているか */
function isSingleMissingGroup(previous: Location, next: Location): boolean {
  return previous.object === 0n && next.object === 0n && next.group === previous.group + 2n;
}

function packetBytes(object: MoqtObject): number {
  return object.payload.byteLength + (object.properties?.byteLength ?? 0);
}

/** 保留を位置の昇順に保つ。同じ位置は push の入口で除いている */
function insertPending<Packet extends { readonly object: MoqtObject }>(
  pending: Pending<Packet>[],
  item: Pending<Packet>,
): void {
  let index = pending.length;
  while (
    index > 0 &&
    compareLocations(
      locationOf(pending[index - 1]!.packet.object),
      locationOf(item.packet.object),
    ) > 0
  )
    index--;
  pending.splice(index, 0, item);
}

/** 時刻を引数で受ける順序器。購読ごとに 1 つ持ち、作り直しで reset する */
export class AudioDecodeOrderCore<Packet extends { readonly object: MoqtObject }> {
  private lastSubmitted: Location | null = null;
  /** 欠けた Object を待つ間の後続。位置の昇順を保つ */
  private readonly pending: Pending<Packet>[] = [];
  private pendingBytes = 0;
  /** 先頭の保留を解放する時刻。保留が無ければ null */
  private deadlineMs: number | null = null;
  constructor(private readonly options: AudioDecodeOrderOptions<Packet>) {}

  /** 保留している件数 */
  get pendingCount(): number {
    return this.pending.length;
  }

  /** 保留を解放する時刻 (performance.now() の軸)。保留が無ければ null */
  get holdDeadlineMs(): number | null {
    return this.deadlineMs;
  }

  /** Object を受け取る。flushed なら待ちを開始しない */
  push(packet: Packet, nowMs: number, flushed = false): void {
    const next = packet.object;
    // decoder に入らない Object は、位置も保留も変えない (遅着としても数えない)。
    if (!hasAudioPayload(next)) {
      this.expire(nowMs, flushed);
      return;
    }
    const location = locationOf(next);
    // 復号済みの位置以前は、重複か締切を過ぎた遅着である。
    if (this.lastSubmitted !== null && compareLocations(location, this.lastSubmitted) <= 0) {
      // 期限切れの保留は、この Object を待たずに先へ進めてよい。
      this.expire(nowMs, flushed);
      this.options.discard?.(packet);
      return;
    }
    // 保留中の欠けを埋める Object は、締切をわずかに過ぎていても先に並びへ入れる。
    // 後続をまだ復号へ渡していなければ、後続が数 ms 遅れるより、復号器の状態を
    // 崩さない方がよい。タイマーが先に保留を解放していた場合は、この経路に来ない。
    if (
      this.pending.length > 0 &&
      this.lastSubmitted !== null &&
      isNextGroup(this.lastSubmitted, location) &&
      this.canBuffer(packet)
    ) {
      if (flushed) {
        // 停止の境界では、保留とこの Object を位置順にまとめて flushed で渡す。
        this.submitAllWith(packet, true);
      } else {
        insertPending(this.pending, { packet, bytes: packetBytes(next) });
        this.pendingBytes += packetBytes(next);
        this.releaseContiguous(false);
        if (this.pending.length === 0) this.deadlineMs = null;
        else this.refreshDeadline(nowMs);
      }
      return;
    }
    // タイマーが遅れても期限切れの保留を残さないよう、同じターンで先に処理する。
    this.expire(nowMs, flushed);
    // 期限切れの保留を解放した結果、この Object が復号済みの位置以前になる場合がある。
    if (this.lastSubmitted !== null && compareLocations(location, this.lastSubmitted) <= 0) {
      this.options.discard?.(packet);
      return;
    }
    // 保留より古い Object でも、位置が重複していなければ並び順に入れる。
    for (const item of this.pending) {
      if (compareLocations(locationOf(item.packet.object), location) === 0) {
        this.options.discard?.(packet);
        return;
      }
    }
    if (flushed) {
      // 停止の境界では、積んだ後続とこの Object を位置順にまとめて渡す。
      this.submitAllWith(packet, true);
      return;
    }
    if (this.pending.length === 0) {
      // 通常の連続した入力は待たない。1 つだけ欠けている場合に限り保留する。
      if (
        this.lastSubmitted !== null &&
        !isNextGroup(this.lastSubmitted, location) &&
        this.tryHold(packet, this.lastSubmitted, nowMs)
      )
        return;
      this.submitNow(packet, false);
      return;
    }
    // 既に欠けを待っている。後続は位置順に積み、先頭の締切だけを守る。
    if (!this.canBuffer(packet)) {
      // 上限を超えた。順序を壊さないよう、この Object も含めて位置順にまとめて渡す。
      this.submitAllWith(packet, false);
      return;
    }
    const headBefore =
      this.pending[0] === undefined ? null : locationOf(this.pending[0].packet.object);
    insertPending(this.pending, { packet, bytes: packetBytes(next) });
    this.pendingBytes += packetBytes(next);
    // 欠けていた Object が届いたら、連続する後続までまとめて渡す。
    this.releaseContiguous(false);
    const headAfter =
      this.pending[0] === undefined ? null : locationOf(this.pending[0].packet.object);
    // 同じ欠けを待っている間は期限を延ばさない。先頭が変わったときだけ取り直す。
    if (headAfter === null) this.deadlineMs = null;
    else if (headBefore === null || compareLocations(headBefore, headAfter) !== 0)
      this.refreshDeadline(nowMs);
  }

  /** 期限を過ぎた保留を解放する (タイマーからも呼ぶ) */
  expire(nowMs: number, flushed = false): void {
    if (this.pending.length === 0) return;
    if (this.deadlineMs !== null && nowMs < this.deadlineMs) return;
    this.releaseAll(flushed);
  }

  /** 停止の flush。保留を flushed=true で位置順に渡し、件数を返す */
  flush(): number {
    const count = this.pending.length;
    this.releaseAll(true);
    return count;
  }

  /**
   * 保留だけを破棄する
   *
   * 設定の切り替えなど、保留中の Object を古い設定で復号したくない境界で呼ぶ。保留は
   * 復号へ渡さず、遅着としても通知しない。復号へ渡した最後の位置は残すため、以後の
   * Object はその位置との比較を続ける。
   */
  discardPending(): void {
    this.pending.length = 0;
    this.pendingBytes = 0;
    this.deadlineMs = null;
  }

  /** 保留と位置を破棄する。購読の lifecycle なので遅着としては通知しない */
  reset(): void {
    this.discardPending();
    this.lastSubmitted = null;
  }

  /** 位置の昇順に渡し、最後に渡した位置を進める */
  private submitNow(packet: Packet, flushed: boolean): void {
    const location = locationOf(packet.object);
    this.lastSubmitted = location;
    this.options.submit(packet, flushed);
  }

  /** 保留中の先頭と連続する分だけを渡す。停止の flush では全部 flushed にする */
  private releaseContiguous(flushed: boolean): void {
    while (this.pending.length > 0) {
      const head = this.pending[0]!;
      if (
        this.lastSubmitted === null ||
        !isNextGroup(this.lastSubmitted, locationOf(head.packet.object))
      )
        return;
      this.pending.shift();
      this.pendingBytes -= head.bytes;
      this.submitNow(head.packet, flushed);
    }
  }

  /** 保留を位置順にすべて渡す */
  private releaseAll(flushed: boolean): void {
    while (this.pending.length > 0) {
      const head = this.pending.shift()!;
      this.pendingBytes -= head.bytes;
      this.submitNow(head.packet, flushed);
    }
    this.pendingBytes = 0;
    this.deadlineMs = null;
  }

  /** 停止の境界で、保留とこの Object を位置順に渡す */
  private submitAllWith(packet: Packet, flushed: boolean): void {
    insertPending(this.pending, { packet, bytes: packetBytes(packet.object) });
    this.pendingBytes += packetBytes(packet.object);
    this.releaseAll(flushed);
  }

  /** 保留の先頭がまだ間に合うなら、解放時刻を取り直す */
  private refreshDeadline(nowMs: number): void {
    const head = this.pending[0];
    if (head === undefined) {
      this.deadlineMs = null;
      return;
    }
    if (this.lastSubmitted === null) {
      this.releaseAll(false);
      return;
    }
    if (!isSingleMissingGroup(this.lastSubmitted, locationOf(head.packet.object))) {
      // 2 件以上欠けており、1 件の後着では順序を戻せない。
      this.releaseAll(false);
      return;
    }
    const deadlineMs = this.holdDeadlineFor(head.packet.object, this.lastSubmitted, nowMs);
    if (deadlineMs === null) {
      this.releaseAll(false);
      return;
    }
    this.deadlineMs = deadlineMs;
  }

  /** 1 件の欠けを待てるなら保留に加える。待てないなら false */
  private tryHold(packet: Packet, previous: Location, nowMs: number): boolean {
    if (!isSingleMissingGroup(previous, locationOf(packet.object))) return false;
    if (!this.canBuffer(packet)) return false;
    const deadlineMs = this.holdDeadlineFor(packet.object, previous, nowMs);
    if (deadlineMs === null) return false;
    this.pending.push({ packet, bytes: packetBytes(packet.object) });
    this.pendingBytes += packetBytes(packet.object);
    this.deadlineMs = deadlineMs;
    return true;
  }

  /** 保留の上限以内か */
  private canBuffer(packet: Packet): boolean {
    const bytes = packetBytes(packet.object);
    return (
      bytes <= AUDIO_DECODE_ORDER_MAX_HOLD_BYTES &&
      this.pending.length < AUDIO_DECODE_ORDER_MAX_PENDING_PACKETS &&
      this.pendingBytes + bytes <= AUDIO_DECODE_ORDER_MAX_PENDING_BYTES
    );
  }

  /** 保留してよい組み合わせなら解放時刻を返す */
  private holdDeadlineFor(next: MoqtObject, previous: Location, nowMs: number): number | null {
    const deadlineMs = this.options.deadline(previous, next);
    if (deadlineMs === null || !Number.isFinite(deadlineMs)) return null;
    // 再生締切まで待つと復号を遅らせすぎるため、短い上限で打ち切る。
    const holdDeadlineMs = Math.min(deadlineMs, nowMs + AUDIO_DECODE_ORDER_MAX_HOLD_MS);
    return holdDeadlineMs > nowMs ? holdDeadlineMs : null;
  }
}

/**
 * core を実時間で駆動する順序器
 *
 * 停止時は固定遅延の段を flush する前に `pendingCount` を取る。段から戻った Object を
 * `push(packet, true)` で渡すと、消費された保留も `flushed` が真の submit になる。
 */
export class AudioDecodeOrder<Packet extends { readonly object: MoqtObject }> {
  private readonly core: AudioDecodeOrderCore<Packet>;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerDueMs: number | null = null;
  constructor(options: AudioDecodeOrderOptions<Packet>) {
    this.core = new AudioDecodeOrderCore(options);
  }

  /** 停止時に固定遅延の段を flush する前に取る保留件数 */
  get pendingCount(): number {
    return this.core.pendingCount;
  }

  push(packet: Packet, flushed = false): void {
    this.core.push(packet, performance.now(), flushed);
    this.schedule();
  }

  /** 保留を待たずに解放し、復号へ渡した件数を返す */
  flush(): number {
    const count = this.core.flush();
    this.schedule();
    return count;
  }

  /**
   * 保留だけを破棄する
   *
   * core の保留と、その解放のために張ったタイマーだけを止める。復号へ渡した最後の
   * 位置は残す。購読のやり直しでは reset を使う。
   */
  discardPending(): void {
    this.core.discardPending();
    this.cancelTimer();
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
