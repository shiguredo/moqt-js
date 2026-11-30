import type { ReceivedVideoObject } from "./mediaSubscriber/videoInitialFill";
import type { VideoObjectDropReason, VideoObjectPosition } from "./videoDecodeOrder";
import { ObjectStatus } from "./message";

/** ライブの順序逆転に使う受信側の上限。復号や実提示の期限を保証する値ではない。 */
export const GROUP_OBJECT_MAX_WAIT_MS = 20;
const GROUP_OBJECT_MAX_PENDING = 32;
const GROUP_OBJECT_MAX_PENDING_BYTES = 4 * 1024 * 1024;

type DecodeMetadata = Pick<VideoObjectPosition, "isKeyFrame" | "priorObjectIdGap">;

/** 終端の状態通知や空の Object を映像サンプルと混同しない。 */
function carriesVideo({ object }: ReceivedVideoObject): boolean {
  return object.status === ObjectStatus.NORMAL && object.payload.byteLength !== 0;
}

interface PendingObject {
  readonly received: ReceivedVideoObject;
  readonly priorObjectIdGap: bigint;
  readonly bytes: number;
}

export interface GroupObjectDrop {
  readonly received: ReceivedVideoObject;
  readonly isKeyFrame: boolean;
  readonly reason: VideoObjectDropReason;
}

export interface GroupObjectOrderResult {
  readonly ready: ReceivedVideoObject[];
  readonly dropped: GroupObjectDrop[];
}

interface GroupObjectOrdererOptions {
  readonly maxWaitMs?: number;
  readonly maxObjects?: number;
  readonly maxBytes?: number;
}

/**
 * draft-ietf-moq-msf-02 §4.1.1 / §6.2 の LOC `object` モード用の順序回復。
 * Object ごとに別の Subgroup に載るため、同一 Group でも後続が先着し得る。先着 ID は購読開始の
 * 根拠ではない。Group 先頭に限らず、独立したキーが実際に届いたらすぐに復号へ流せる。
 * 仕様の節番号と要件は将来の版で変わり得る。
 *
 * 既知の連続区間に待ちは入れない。欠けを検出してからの期限を後続の受信で延ばさず、
 * 期限に達するか容量を超える場合は参照不明の delta を廃棄する。最新の Group を優先して古い Group の
 * 保留を持ち越さない。Object の FIN は Group の完了を示さないため、期限は FIN に依存しない。
 * 時計とタイマーは呼び出し側が持つ。保留の上限はアプリケーションが受信してからの時間で、
 * コールバックの遅延、復号、再生機器までを含む遅延ではない。
 */
export class GroupObjectOrderer {
  private readonly maxWaitMs: number;
  private readonly maxObjects: number;
  private readonly maxBytes: number;
  private groupId: bigint | null = null;
  private lastReleasedId: bigint | null = null;
  // Group 冒頭ではキーの到着も短く待つが、欠落確定後の delta に同じ待ちを繰り返さない。
  private phase: "joining" | "ready" | "await-key" = "joining";
  private readonly pending = new Map<bigint, PendingObject>();
  private bufferedBytes = 0;
  private deadlineMs: number | null = null;

  constructor(options: GroupObjectOrdererOptions = {}) {
    this.maxWaitMs = options.maxWaitMs ?? GROUP_OBJECT_MAX_WAIT_MS;
    this.maxObjects = options.maxObjects ?? GROUP_OBJECT_MAX_PENDING;
    this.maxBytes = options.maxBytes ?? GROUP_OBJECT_MAX_PENDING_BYTES;
  }

  get holdDeadlineMs(): number | null {
    return this.deadlineMs;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  get pendingBytes(): number {
    return this.bufferedBytes;
  }

  /** FILL の既に順序付けられた履歴をライブの起点にする。ここでは保持も解放もしない。 */
  observeFill(received: ReceivedVideoObject, metadata: DecodeMetadata): void {
    if (!carriesVideo(received)) return;
    const { groupId, objectId } = received.object;
    if (this.isStale(groupId, objectId)) return;
    if (this.groupId !== groupId) this.startGroup(groupId);
    // 履歴に説明できない飛びがあれば、実際に復号へ渡せる連続区間だけを起点とする。
    if (metadata.isKeyFrame || this.isContinuous(objectId, metadata.priorObjectIdGap)) {
      this.lastReleasedId = objectId;
      this.phase = "ready";
    } else {
      this.phase = "await-key";
    }
  }

  push(
    received: ReceivedVideoObject,
    metadata: DecodeMetadata,
    nowMs: number,
  ): GroupObjectOrderResult {
    // タイマーが遅れて実行されても、期限を過ぎた参照で連続性を回復させない。
    const result = this.expire(nowMs);
    if (!carriesVideo(received)) return result;
    const { object } = received;
    const { groupId, objectId } = object;
    if (this.isStale(groupId, objectId)) {
      result.dropped.push({ received, isKeyFrame: metadata.isKeyFrame, reason: "stale" });
      return result;
    }
    if (this.groupId !== groupId) {
      this.discardPending(result);
      this.startGroup(groupId);
    }
    if (this.pending.has(objectId)) {
      result.dropped.push({ received, isKeyFrame: metadata.isKeyFrame, reason: "stale" });
      return result;
    }
    if (metadata.isKeyFrame || this.isContinuous(objectId, metadata.priorObjectIdGap)) {
      this.phase = "ready";
      this.lastReleasedId = objectId;
      result.ready.push(received);
      this.drain(result);
      return result;
    }
    // 初回補完などから渡された Object は受信から既に時間が経っていることがある。
    const deadlineMs = received.receivedAtMs + this.maxWaitMs;
    const bytes = object.payload.byteLength + (object.properties?.byteLength ?? 0);
    if (
      this.phase === "await-key" ||
      nowMs >= deadlineMs ||
      this.pending.size >= this.maxObjects ||
      this.bufferedBytes + bytes > this.maxBytes
    ) {
      this.discardPending(result);
      this.phase = "await-key";
      result.dropped.push({ received, isKeyFrame: false, reason: "missing-reference" });
    } else {
      this.pending.set(objectId, { received, priorObjectIdGap: metadata.priorObjectIdGap, bytes });
      this.bufferedBytes += bytes;
      this.deadlineMs = Math.min(this.deadlineMs ?? deadlineMs, deadlineMs);
    }
    return result;
  }

  /** 新しい受信が無くても保留を解放する。期限と同時に来た delta は期限切れとする。 */
  expire(nowMs: number): GroupObjectOrderResult {
    const result: GroupObjectOrderResult = { ready: [], dropped: [] };
    if (this.deadlineMs !== null && nowMs >= this.deadlineMs) {
      this.discardPending(result);
      this.phase = "await-key";
    }
    return result;
  }

  /** 購読や出し元を切り替えるときは以前の位置と保留を持ち越さない。 */
  reset(): void {
    this.clearPending();
    this.groupId = null;
    this.lastReleasedId = null;
    this.phase = "joining";
  }

  private startGroup(groupId: bigint): void {
    this.groupId = groupId;
    this.lastReleasedId = null;
    this.phase = "joining";
  }

  private isStale(groupId: bigint, objectId: bigint): boolean {
    return (
      this.groupId !== null &&
      (groupId < this.groupId ||
        (groupId === this.groupId &&
          this.lastReleasedId !== null &&
          objectId <= this.lastReleasedId))
    );
  }

  private isContinuous(objectId: bigint, priorObjectIdGap: bigint): boolean {
    // draft-ietf-moq-transport-23 §10.9: ID の飛びだけでは未着と非存在を区別できない。
    // 直前に非存在と明示された範囲が次の期待 ID まで届く場合だけ、保留せずに通す。
    // この規則はドラフトの将来の版で変わり得る。
    return (
      this.phase === "ready" &&
      this.lastReleasedId !== null &&
      objectId - this.lastReleasedId - 1n <= priorObjectIdGap
    );
  }

  private drain(result: GroupObjectOrderResult): void {
    if (this.pending.size === 0) return;
    const ordered = [...this.pending.keys()].sort((left, right) => (left < right ? -1 : 1));
    for (const objectId of ordered) {
      const entry = this.pending.get(objectId);
      if (entry === undefined) continue;
      if (this.lastReleasedId !== null && objectId <= this.lastReleasedId) {
        // 後続の独立キーから進んだ場合、前にあった delta はもう使用できない。
        result.dropped.push({
          received: entry.received,
          isKeyFrame: false,
          reason: "missing-reference",
        });
      } else if (this.isContinuous(objectId, entry.priorObjectIdGap)) {
        this.lastReleasedId = objectId;
        result.ready.push(entry.received);
      } else {
        break;
      }
      this.pending.delete(objectId);
      this.bufferedBytes -= entry.bytes;
    }
    if (this.pending.size === 0) this.deadlineMs = null;
  }

  private discardPending(result: GroupObjectOrderResult): void {
    for (const entry of this.pending.values()) {
      result.dropped.push({
        received: entry.received,
        isKeyFrame: false,
        reason: "missing-reference",
      });
    }
    this.clearPending();
  }

  private clearPending(): void {
    this.pending.clear();
    this.bufferedBytes = 0;
    this.deadlineMs = null;
  }
}
