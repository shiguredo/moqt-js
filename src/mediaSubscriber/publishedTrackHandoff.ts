import type { MoqtObject } from "../dataStream";
import {
  GROUP_OBJECT_MAX_PENDING,
  GROUP_OBJECT_MAX_PENDING_BYTES,
  GROUP_OBJECT_MAX_WAIT_MS,
} from "../groupObjectOrderer";
import { type Location, ObjectStatus } from "../message";
import type { PublishDoneInfo, SubgroupStreamEnd } from "../session";
import { compareLocations } from "../session/params";
import { SubscriberImpl, type Subscriber } from "../subscriber";
import { priorObjectIdGapOf } from "../videoDecodeOrder";

const MAX_HELD_OBJECTS = 2048;
const MAX_HELD_BYTES = 16 * 1024 * 1024;

type Delivery = "subgroup" | "datagram";

interface Options {
  canStart(object: MoqtObject): boolean;
  onResume(subscriber: Subscriber): void;
  /** Object 単位配送の待機候補を引き継ぐときだけ、元の受信時刻を一緒に渡す。 */
  onObject(object: MoqtObject, delivery: Delivery, receivedAtMs?: number): void;
  /**
   * 待機候補に Object が届いた時点の受信時刻
   *
   * 順序の判定には使わない計測用の通知である。引き継ぎの `onObject` は Group 配送で
   * 受信時刻を渡さないため、受信から表示までの計測はこの通知で元の時刻を残す。通知が
   * throw しても引き継ぎを止めない。
   */
  onStandbyObject?(object: MoqtObject, receivedAtMs: number): void;
  /** 採用した Group に限り、先着差分の受信位置を計器に渡す。復号への再投入はしない。 */
  onLeadingObjectReceived?(position: LeadingPosition): void;
  onSubgroupEnd?(end: SubgroupStreamEnd): void;
  onEnd?(done: PublishDoneInfo): void;
  onError?(error: Error): void;
  requireNewGroup?: boolean;
  /** LOC の Object 単位配送でだけ、独立キーより早く届いた delta を短時間保留する。 */
  bufferLeadingDeltas?: boolean;
}

interface Received {
  readonly object: MoqtObject;
  readonly delivery: Delivery;
  readonly receivedAtMs: number | undefined;
}

interface LeadingPosition {
  readonly groupId: bigint;
  readonly objectId: bigint;
  readonly priorObjectIdGap: bigint;
}

interface Candidate {
  held: Received[];
  readonly leading: LeadingDeltas | null;
  leadingPositions: Map<string, LeadingPosition> | null;
  bytes: number;
  subscriber: Subscriber | null;
}

function locationOf(object: MoqtObject): Location {
  return { group: object.groupId, object: object.objectId };
}

function objectBytes(object: MoqtObject): number {
  return object.payload.byteLength + (object.properties?.byteLength ?? 0);
}

function compareObjectIds({ object: left }: Received, { object: right }: Received): number {
  return left.objectId === right.objectId ? 0 : left.objectId < right.objectId ? -1 : 1;
}

interface LeadingPending {
  readonly objects: Map<bigint, Received>;
  readonly deadlineMs: number;
  bytes: number;
}

/**
 * draft-ietf-moq-msf-02 §4.1.1 / §6.2: LOC の Object 単位配送ではキーより delta が先着し得る。
 * 仕様の節番号と要件は将来の版で変わり得る。
 * これは待機候補のキーを待つための保留で、引き継いだ後のライブの欠けを待つ順序器とは別の段。
 */
class LeadingDeltas {
  private groupId: bigint | null = null;
  private pending: LeadingPending | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  hold(received: Received, receivedAtMs: number): void {
    const { object } = received;
    if (this.groupId === null || object.groupId > this.groupId) {
      this.reset();
      this.groupId = object.groupId;
      this.pending = {
        objects: new Map(),
        deadlineMs: receivedAtMs + GROUP_OBJECT_MAX_WAIT_MS,
        bytes: 0,
      };
    } else if (object.groupId < this.groupId) {
      return;
    }
    const pending = this.pending;
    if (pending === null) return;
    if (receivedAtMs >= pending.deadlineMs) {
      this.discard();
      return;
    }
    if (pending.objects.has(object.objectId)) return;
    const bytes = objectBytes(object);
    if (
      pending.objects.size >= GROUP_OBJECT_MAX_PENDING ||
      pending.bytes + bytes > GROUP_OBJECT_MAX_PENDING_BYTES
    ) {
      this.discard();
      return;
    }
    pending.objects.set(object.objectId, received);
    pending.bytes += bytes;
    if (this.timer === undefined) this.scheduleExpiration();
  }

  take(key: MoqtObject, receivedAtMs: number): Received[] {
    const heldGroup = this.groupId;
    if (heldGroup === null || heldGroup > key.groupId) return [];
    const pending = this.pending;
    this.reset();
    // タイマーの実行が遅れても、締切以降に着いたキーから期限切れの delta を使わない。
    if (heldGroup !== key.groupId || pending === null || receivedAtMs >= pending.deadlineMs)
      return [];
    // 非ゼロ ID の独立キーで再開する場合も、キーより前の Object には戻らない。
    return [...pending.objects.values()]
      .filter(({ object }) => object.objectId > key.objectId)
      .sort(compareObjectIds);
  }

  reset(): void {
    this.discard();
    this.groupId = null;
  }

  private discard(): void {
    // 期限切れや容量超過の後、同じ候補・Group で保留を再開しない。
    this.pending = null;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private scheduleExpiration(): void {
    // キーも後続の delta も来ない場合にも保留のメモリーを解放する。
    const releaseAtMs = performance.now() + GROUP_OBJECT_MAX_WAIT_MS;
    const expire = () => {
      const remainingMs = Math.ceil(releaseAtMs - performance.now());
      if (remainingMs > 0) this.timer = setTimeout(expire, remainingMs);
      else this.discard();
    };
    this.timer = setTimeout(expire, GROUP_OBJECT_MAX_WAIT_MS);
  }
}

/** 旧購読の drain 中に先着した再配信を、独立して復号できる位置から引き継ぐ。 */
export class PublishedTrackHandoff {
  private primaryEnded = false;
  private lastLocation: Location | null = null;
  private standby: Candidate | null = null;
  private active: Candidate | null = null;

  constructor(private readonly options: Options) {}

  open() {
    const candidate: Candidate = {
      held: [],
      leading: this.options.bufferLeadingDeltas ? new LeadingDeltas() : null,
      leadingPositions:
        this.options.bufferLeadingDeltas && this.options.onLeadingObjectReceived !== undefined
          ? new Map()
          : null,
      bytes: 0,
      subscriber: null,
    };
    if (this.standby !== null) this.clear(this.standby);
    this.standby = candidate;
    return {
      object: (object: MoqtObject, delivery: Delivery = "subgroup", receivedAtMs?: number) => {
        if (candidate === this.active) {
          this.options.onObject(object, delivery);
        } else if (candidate === this.standby) {
          const standbyReceivedAtMs = receivedAtMs ?? performance.now();
          this.hold(candidate, {
            object,
            delivery,
            receivedAtMs: candidate.leading === null ? undefined : standbyReceivedAtMs,
          });
          try {
            this.options.onStandbyObject?.(object, standbyReceivedAtMs);
          } catch {
            // 計測の失敗で引き継ぎを止めない
          }
          this.tryResume();
        }
      },
      establish: (subscriber: Subscriber) => {
        candidate.subscriber = subscriber;
        this.tryResume();
      },
      subgroupEnd: (end: SubgroupStreamEnd) => {
        if (candidate === this.active) this.options.onSubgroupEnd?.(end);
      },
      end: (done?: PublishDoneInfo) => {
        this.finish(candidate, done);
        this.tryResume();
      },
      error: (error: Error) => {
        const wasActive = candidate === this.active;
        this.finish(candidate);
        if (wasActive) this.options.onError?.(error);
        this.tryResume();
      },
    };
  }

  endPrimary(location: Location | null): void {
    if (this.primaryEnded) return;
    this.primaryEnded = true;
    this.lastLocation = location;
    this.tryResume();
  }

  reset(): void {
    if (this.standby !== null) this.clear(this.standby);
    this.standby = null;
    this.active = null;
    this.primaryEnded = false;
    this.lastLocation = null;
  }

  private finish(candidate: Candidate, done?: PublishDoneInfo): void {
    if (this.standby === candidate) {
      this.clear(candidate);
      this.standby = null;
    }
    if (this.active !== candidate) return;
    this.active = null;
    this.lastLocation = candidate.subscriber?.largestReceivedLocation ?? this.lastLocation;
    if (done !== undefined) this.options.onEnd?.(done);
  }

  private clear(candidate: Candidate): void {
    this.clearHeld(candidate);
    candidate.leading?.reset();
    candidate.leadingPositions?.clear();
  }

  private clearHeld(candidate: Candidate): void {
    candidate.held.length = 0;
    candidate.bytes = 0;
  }

  private hold(candidate: Candidate, received: Received): void {
    const { object, receivedAtMs } = received;
    if (object.status !== ObjectStatus.NORMAL || object.payload.byteLength === 0) return;
    const leading = candidate.leading;
    if (leading !== null && this.precedesBoundary(object)) return;
    const first = candidate.held[0]?.object;
    if (first === undefined || object.groupId > first.groupId) {
      // 開始できる待機列は、後の Group の delta 単体では捨てない。
      if (!this.options.canStart(object)) {
        if (leading !== null && receivedAtMs !== undefined) {
          this.rememberLeadingPosition(candidate, object);
          leading.hold(received, receivedAtMs);
        }
        return;
      }
      this.clearHeld(candidate);
      if (!this.appendHeld(candidate, received) || leading === null || receivedAtMs === undefined) {
        return;
      }
      // 先着分に欠けがあっても、参照が残りの期限内に届くかどうかは後段で判断する。
      for (const held of leading.take(object, receivedAtMs)) {
        if (!this.appendHeld(candidate, held)) break;
      }
      return;
    }
    if (object.groupId < first.groupId || object.objectId < first.objectId) return;
    if (!this.appendHeld(candidate, received)) this.clearHeld(candidate);
  }

  private appendHeld(candidate: Candidate, received: Received): boolean {
    const bytes = objectBytes(received.object);
    if (candidate.held.length >= MAX_HELD_OBJECTS || candidate.bytes + bytes > MAX_HELD_BYTES) {
      return false;
    }
    candidate.held.push(received);
    candidate.bytes += bytes;
    return true;
  }

  /** ローカル期限で映像を捨てても、採用までは有限の位置情報だけを残す。 */
  private rememberLeadingPosition(candidate: Candidate, object: MoqtObject): void {
    const positions = candidate.leadingPositions;
    if (positions === null) return;
    const { groupId, objectId } = object;
    const key = `${groupId}:${objectId}`;
    if (positions.has(key)) return;
    if (positions.size >= MAX_HELD_OBJECTS) {
      const oldest = positions.keys().next().value;
      if (oldest !== undefined) positions.delete(oldest);
    }
    let priorObjectIdGap = 0n;
    try {
      priorObjectIdGap = priorObjectIdGapOf(object.properties);
    } catch {
      // Properties に関わらず、受信した位置は分かる。
    }
    positions.set(key, { groupId, objectId, priorObjectIdGap });
  }

  private precedesBoundary(object: MoqtObject): boolean {
    const boundary = this.lastLocation;
    return (
      boundary !== null &&
      (this.options.requireNewGroup
        ? object.groupId <= boundary.group
        : compareLocations(locationOf(object), boundary) <= 0)
    );
  }

  private tryResume(): void {
    const candidate = this.standby;
    if (!this.primaryEnded || this.active !== null || candidate === null) return;
    const subscriber = candidate.subscriber;
    if (
      subscriber?.state !== "active" ||
      (subscriber instanceof SubscriberImpl && subscriber.isDrainingPublishDone)
    ) {
      return;
    }
    const start = candidate.held[0]?.object;
    if (start === undefined) return;
    if (this.precedesBoundary(start)) {
      this.clearHeld(candidate);
      return;
    }
    this.standby = null;
    this.active = candidate;
    candidate.leading?.reset();
    // コールバックで停止や例外が起きても、候補には大きな保留を残さない。
    const held = candidate.held;
    candidate.held = [];
    candidate.bytes = 0;
    const leadingPositions = candidate.leadingPositions;
    candidate.leadingPositions = null;
    this.options.onResume(subscriber);
    // 複数の Subgroup を経由して到着した Object も、保留した分は Object ID 順に渡す。
    held.sort(compareObjectIds);
    for (const { object, delivery, receivedAtMs } of held) {
      if (this.active !== candidate) break;
      this.options.onObject(object, delivery, receivedAtMs);
      // まずキー自体を計器に渡す。旧購読で未受信でも、採用前の候補で計測範囲を始めない。
      if (object === start && this.active === candidate && leadingPositions !== null) {
        for (const position of leadingPositions.values()) {
          if (position.groupId === start.groupId && position.objectId > start.objectId)
            this.options.onLeadingObjectReceived?.(position);
        }
      }
    }
  }
}
