/**
 * 受信した音声パケットを保持し、再生時刻に合わせて必要なときだけ復号へ渡す jitter buffer
 *
 * NetEq の `InsertPacket` と `GetAudio` の分離に対応する。受信した符号化パケットを
 * タイムスタンプ順のバッファへ入れ、目標の再生時刻の `decodeLeadMs` 前になったものから
 * 順に復号へ渡す。復号器の中に音を溜め続けず、パケットを溜めることで、遅延の目標や
 * 順序の回復をここで扱えるようにする。
 *
 * 再生時刻は呼び出し側の `targetPerformanceMs` が決める。時間軸 (`PlayoutTimeline`) が
 * パケットの到着から目標遅延を求める場合は、その値をそのまま使う。
 * パケットの並びは挿入順ではなくタイムスタンプ順に保ち、既に復号へ渡した時刻より古い
 * パケットは遅着として捨てる。件数とバイト数の上限を超えたときは古い方から捨てる。
 * ブラウザ API に依存せず、時計とタイマーは差し替えられる。
 */

/** jitter buffer が保持する 1 つの音声パケット */
export interface AudioJitterPacket<T> {
  /** 媒体のタイムスタンプ (マイクロ秒)。並び順と再生時刻の決定に使う */
  readonly timestampMicros: number;
  /** 受信した時刻 (Unix epoch ミリ秒)。統計とログのための値である */
  readonly arrivalWallClockMs: number;
  /** 停止の flush で流したパケットか。drain の待ちに使う */
  readonly flushed: boolean;
  /** 呼び出し側が復号に使う値 */
  readonly value: T;
  /** バッファへ数えるバイト数 */
  readonly bytes: number;
}

/** jitter buffer の設定 */
export interface AudioJitterBufferOptions<T> {
  /** パケットの目標再生時刻 (performance.now() と同じ軸のミリ秒)。決められないときは null */
  targetPerformanceMs: (timestampMicros: number) => number | null;
  /** パケットを復号へ渡す。受け付けたときは true、渡さなかったときは false を返す */
  decode: (packet: AudioJitterPacket<T>) => boolean;
  /** 現在時刻 (performance.now() と同じ軸のミリ秒)。省略時は performance.now() */
  nowMs?: () => number;
  /** タイマーを設定する。省略時は setTimeout */
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  /** タイマーを解除する。省略時は clearTimeout */
  clearTimer?: (timer: unknown) => void;
  /** 再生時刻よりどれだけ前に復号へ渡すか (ミリ秒)。既定は 25 ms */
  decodeLeadMs?: number;
  /** 同時に復号へ渡しておく最大のパケット数。既定は 4 */
  maxInFlight?: number;
  /** 保持する最大のパケット数。既定は 256 */
  maxQueuedPackets?: number;
  /** 保持する最大のバイト数。既定は 4 MiB */
  maxQueuedBytes?: number;
  /** 再生時刻を過ぎてから復号を諦めるまでの時間 (ミリ秒)。既定は 500 ms */
  maxLateMs?: number;
  /** 遅着または上限超過でパケットを捨てたときに呼ぶ */
  onDrop?: (reason: "late" | "overflow") => void;
}

/** jitter buffer の観測値 */
export interface AudioJitterBufferStats {
  /** 現在保持しているパケット数 */
  readonly queuedPackets: number;
  /** 現在保持しているバイト数 */
  readonly queuedBytes: number;
  /** 復号へ渡して出力を待っているパケット数 */
  readonly inFlight: number;
  /** 復号へ渡したパケット数 (累積) */
  readonly submitted: number;
  /** 復号の出力が届いたパケット数 (累積) */
  readonly decoded: number;
  /** 遅着で捨てたパケット数 (累積) */
  readonly droppedLate: number;
  /** 上限超過で捨てたパケット数 (累積) */
  readonly droppedOverflow: number;
}

/** 再生時刻よりどれだけ前に復号へ渡すか (ミリ秒)。AudioDecodeOrder の締切計算と共有する */
export const AUDIO_JITTER_BUFFER_DECODE_LEAD_MS = 25;
const DEFAULT_DECODE_LEAD_MS = AUDIO_JITTER_BUFFER_DECODE_LEAD_MS;
const DEFAULT_MAX_IN_FLIGHT = 4;
const DEFAULT_MAX_QUEUED_PACKETS = 256;
const DEFAULT_MAX_QUEUED_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_LATE_MS = 500;
const RETRY_DELAY_MS = 5;

function defaultSetTimer(callback: () => void, delayMs: number): unknown {
  return setTimeout(callback, delayMs);
}

function defaultClearTimer(timer: unknown): void {
  clearTimeout(timer as ReturnType<typeof setTimeout>);
}

/** パケットレベル jitter buffer */
export class AudioJitterBuffer<T> {
  private readonly options: AudioJitterBufferOptions<T>;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, delayMs: number) => unknown;
  private readonly clearTimer: (timer: unknown) => void;
  private readonly decodeLeadMs: number;
  private readonly maxInFlight: number;
  private readonly maxQueuedPackets: number;
  private readonly maxQueuedBytes: number;
  private readonly maxLateMs: number;
  private queue: AudioJitterPacket<T>[] = [];
  private queuedBytes = 0;
  private inFlight = 0;
  private submitted = 0;
  private decoded = 0;
  private droppedLate = 0;
  private droppedOverflow = 0;
  private lastSubmittedTimestampMicros: number | null = null;
  private timer: unknown = null;
  private scheduling = false;
  private scheduleAgain = false;

  constructor(options: AudioJitterBufferOptions<T>) {
    this.options = options;
    this.now = options.nowMs ?? (() => performance.now());
    this.setTimer = options.setTimer ?? defaultSetTimer;
    this.clearTimer = options.clearTimer ?? defaultClearTimer;
    this.decodeLeadMs = Math.max(0, options.decodeLeadMs ?? DEFAULT_DECODE_LEAD_MS);
    this.maxInFlight = Math.max(1, Math.floor(options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT));
    this.maxQueuedPackets = Math.max(
      1,
      Math.floor(options.maxQueuedPackets ?? DEFAULT_MAX_QUEUED_PACKETS),
    );
    this.maxQueuedBytes = Math.max(
      1,
      Math.floor(options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES),
    );
    this.maxLateMs = Math.max(0, options.maxLateMs ?? DEFAULT_MAX_LATE_MS);
  }

  /** パケットを追加し、必要なら復号を始める */
  insert(packet: Omit<AudioJitterPacket<T>, "flushed"> & { readonly flushed?: boolean }): void {
    const entry: AudioJitterPacket<T> = { ...packet, flushed: packet.flushed ?? false };
    if (
      this.lastSubmittedTimestampMicros !== null &&
      entry.timestampMicros < this.lastSubmittedTimestampMicros
    ) {
      this.droppedLate++;
      this.options.onDrop?.("late");
      return;
    }
    const target = this.targetTimeOf(entry);
    if (target !== null && this.now() > target + this.maxLateMs) {
      this.droppedLate++;
      this.options.onDrop?.("late");
      return;
    }
    this.insertOrdered(entry);
    this.trimOverflow();
    this.schedule();
  }

  /** 復号の出力が 1 つ届いた。次のパケットの復号を検討する */
  noteDecoded(): void {
    this.decoded++;
    if (this.inFlight > 0) this.inFlight--;
    this.schedule();
  }

  /**
   * 保持しているパケットをすべて今すぐ復号へ渡す
   *
   * 停止時の drain と設定の切り替えで使う。再生時刻を待たず、件数と並びを保って渡す。
   * @returns 復号へ渡した件数
   */
  flush(): number {
    this.cancelTimer();
    let submitted = 0;
    while (this.queue.length > 0) {
      const packet = this.queue.shift();
      if (packet === undefined) break;
      this.queuedBytes -= packet.bytes;
      if (this.submit(packet)) submitted++;
    }
    return submitted;
  }

  /** 保持しているパケットを捨てる。復号器の作り直しや購読の停止で使う */
  clear(): void {
    this.cancelTimer();
    this.queue = [];
    this.queuedBytes = 0;
    this.inFlight = 0;
    this.lastSubmittedTimestampMicros = null;
    this.scheduling = false;
    this.scheduleAgain = false;
  }

  /** 観測値を返す */
  snapshot(): AudioJitterBufferStats {
    return {
      queuedPackets: this.queue.length,
      queuedBytes: this.queuedBytes,
      inFlight: this.inFlight,
      submitted: this.submitted,
      decoded: this.decoded,
      droppedLate: this.droppedLate,
      droppedOverflow: this.droppedOverflow,
    };
  }

  /** 再生時刻の変化に合わせてタイマーを張り直す */
  refresh(): void {
    this.schedule();
  }

  private targetTimeOf(packet: AudioJitterPacket<T>): number | null {
    const target = this.options.targetPerformanceMs(packet.timestampMicros);
    return target !== null && Number.isFinite(target) ? target : null;
  }

  private insertOrdered(packet: AudioJitterPacket<T>): void {
    let low = 0;
    let high = this.queue.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      const candidate = this.queue[middle];
      if (candidate !== undefined && candidate.timestampMicros <= packet.timestampMicros) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    this.queue.splice(low, 0, packet);
    this.queuedBytes += packet.bytes;
  }

  private trimOverflow(): void {
    while (
      this.queue.length > this.maxQueuedPackets ||
      (this.queue.length > 0 && this.queuedBytes > this.maxQueuedBytes)
    ) {
      const dropped = this.queue.shift();
      if (dropped === undefined) break;
      this.queuedBytes -= dropped.bytes;
      this.droppedOverflow++;
      this.options.onDrop?.("overflow");
    }
  }

  private schedule(): void {
    if (this.scheduling) {
      this.scheduleAgain = true;
      return;
    }
    this.scheduling = true;
    try {
      do {
        this.scheduleAgain = false;
        this.scheduleOnce();
      } while (this.scheduleAgain);
    } finally {
      this.scheduling = false;
    }
  }

  private scheduleOnce(): void {
    this.cancelTimer();
    while (this.queue.length > 0 && this.inFlight < this.maxInFlight) {
      const head = this.queue[0];
      if (head === undefined) return;
      if (
        this.lastSubmittedTimestampMicros !== null &&
        head.timestampMicros < this.lastSubmittedTimestampMicros
      ) {
        this.queue.shift();
        this.queuedBytes -= head.bytes;
        this.droppedLate++;
        this.options.onDrop?.("late");
        continue;
      }
      const nowMs = this.now();
      const targetMs = this.targetTimeOf(head);
      if (targetMs !== null) {
        if (nowMs > targetMs + this.maxLateMs) {
          this.queue.shift();
          this.queuedBytes -= head.bytes;
          this.droppedLate++;
          this.options.onDrop?.("late");
          continue;
        }
        const decodeAtMs = targetMs - this.decodeLeadMs;
        if (nowMs < decodeAtMs) {
          this.timer = this.setTimer(
            () => {
              this.timer = null;
              this.schedule();
            },
            Math.max(0, decodeAtMs - nowMs),
          );
          return;
        }
      }
      this.queue.shift();
      this.queuedBytes -= head.bytes;
      if (!this.submit(head)) {
        // 復号器が設定中・復帰中などで受け付けなかった。次の機会に再試行する
        this.queue.unshift(head);
        this.queuedBytes += head.bytes;
        this.timer = this.setTimer(() => {
          this.timer = null;
          this.schedule();
        }, RETRY_DELAY_MS);
        return;
      }
    }
  }

  private submit(packet: AudioJitterPacket<T>): boolean {
    if (!this.options.decode(packet)) return false;
    this.inFlight++;
    this.submitted++;
    if (
      this.lastSubmittedTimestampMicros === null ||
      packet.timestampMicros > this.lastSubmittedTimestampMicros
    ) {
      this.lastSubmittedTimestampMicros = packet.timestampMicros;
    }
    return true;
  }

  private cancelTimer(): void {
    if (this.timer === null) return;
    this.clearTimer(this.timer);
    this.timer = null;
  }
}
