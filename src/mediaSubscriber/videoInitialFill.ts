import type { MoqtObject } from "../dataStream";
import type { Location } from "../message";
import type { SubscribeOptions } from "../session";
import { compareLocations } from "../session/params";

export const VIDEO_INITIAL_FILL_TIMEOUT_MS = 5_000;

/**
 * クライアントが初期 fill の完了を待つ上限 (ミリ秒)
 *
 * relay へ渡す FILL_TIMEOUT と同時に打ち切ると、relay が送った最後の fill や FIN が
 * 届く前にクライアントが諦める競合が起きる。relay のタイムアウト後に届く応答を
 * 受け取れるよう、ネットワークの遅延分の余裕を持たせる。
 */
export const VIDEO_INITIAL_FILL_ABANDON_TIMEOUT_MS = VIDEO_INITIAL_FILL_TIMEOUT_MS + 1_000;

// §9.19.5: FILL_TIMEOUT は relay が不足分を上流から取得するために待つ最大時間である。
// 0 を送ると relay は上流を待たず、MUST で不足分を Timed-Out gap にする。購読ノードの
// cache が冷えているだけで現在の Group の先頭が gap になり、次のキーフレームまで復号
// できなくなるため、クライアントが fill を待つのと同じ猶予を relay に与える。
const VIDEO_INITIAL_FILL_TIMEOUT = BigInt(VIDEO_INITIAL_FILL_TIMEOUT_MS);

// §3.4 / §3.5: 購読時点までを補完し、その次からライブで受ける。
// §9.19.7: fill はライブより低い優先度で取得する。
export const VIDEO_INITIAL_FILL_OPTIONS = {
  filter: { nextObject: true },
  fill: {
    filter: { startGroup: 1n },
    fillTimeout: VIDEO_INITIAL_FILL_TIMEOUT,
    subscriberPriority: 192,
  },
} as const satisfies Pick<SubscribeOptions, "filter" | "fill">;

export interface ReceivedVideoObject {
  readonly object: MoqtObject;
  readonly receivedAtMs: number;
}

// SUBSCRIBE_OK や fill を待つ間に積める映像を制限する。
const MAX_HELD_BYTES = 16 * 1024 * 1024;
const MAX_HELD_OBJECTS = 2048;

function locationOf({ object }: ReceivedVideoObject): Location {
  return { group: object.groupId, object: object.objectId };
}

function sortByLocation(items: ReceivedVideoObject[]): ReceivedVideoObject[] {
  if (items.length > 1)
    items.sort((left, right) => compareLocations(locationOf(left), locationOf(right)));
  return items;
}

/**
 * draft-ietf-moq-transport-23 §3.4 / §3.5 の初回 fill と Next Object のライブをつなぐ。
 * fill は閉じた範囲を Object ID 順に運ぶ。ライブは別ストリームのため先着しうる。
 * この仕様は将来の版で変わり得る。
 */
export class VideoInitialFill {
  private boundary: Location | null | undefined;
  private phase: "filling" | "waiting-for-key" | "live" = "filling";
  private endedBeforeResponse = false;
  private cancelRequested = false;
  private lastReleased: Location | null = null;
  private readonly held = new Map<string, ReceivedVideoObject>();
  private heldBytes = 0;
  private readonly deferLiveOrder: boolean;

  constructor(
    private readonly isKeyFrame: (object: MoqtObject) => boolean,
    options: { readonly deferLiveOrder?: boolean } = {},
  ) {
    this.deferLiveOrder = options.deferLiveOrder ?? false;
  }

  get pending(): boolean {
    return this.phase === "filling";
  }

  takeCancelRequest(): boolean {
    const requested = this.cancelRequested;
    this.cancelRequested = false;
    return requested;
  }

  /** SUBSCRIBE_OK までは Track Properties も境界も確定していない。 */
  start(boundary: Location | null): ReceivedVideoObject[] {
    this.boundary = boundary;
    if (boundary === null) this.phase = "live";
    const held = this.takeHeld();
    // 応答までに揃っている分は、ライブの期限判定へ渡す前に補完と連続部分から使う。
    if (this.deferLiveOrder) sortByLocation(held);
    const ready = held.flatMap((item) => this.push(item));
    if (this.endedBeforeResponse) ready.push(...this.finish());
    return ready;
  }

  push(item: ReceivedVideoObject): ReceivedVideoObject[] {
    const object = item.object;
    if (object.payload.byteLength === 0) return [];
    if (this.boundary === undefined) {
      if (this.pending) this.hold(item);
      return [];
    }
    const location = locationOf(item);
    if (this.phase === "live") {
      if (object.fillDelivered) return [];
      if (this.deferLiveOrder) {
        // Object 単位の配送では、先着したライブで位置を進めると遅着した参照を捨ててしまう。
        // 補完の境界だけを扱い、ライブの重複・順序・期限は後段の並べ直しへ委ねる。
        return this.boundary !== null && compareLocations(location, this.boundary) <= 0
          ? []
          : [item];
      }
      // 合流した Group の重複を省く。その次の Group からは通常の復号順の判定に任せる。
      if (this.lastReleased?.group !== location.group) return [item];
      if (location.object <= this.lastReleased.object) return [];
      this.lastReleased = location;
      return [item];
    }
    if (this.lastReleased !== null && compareLocations(location, this.lastReleased) <= 0) {
      return [];
    }
    const boundary = this.boundary;
    if (boundary === null) return [];
    if (object.fillDelivered) {
      if (!this.pending || location.group !== boundary.group || location.object > boundary.object) {
        return [];
      }
      const ready = this.release([item]);
      if (location.object === boundary.object) ready.push(...this.finish());
      return ready;
    }
    if (compareLocations(location, boundary) <= 0) return [];
    if (this.deferLiveOrder && this.phase === "waiting-for-key") {
      // 補完失敗後は不足した Group の suffix を使わない。次の Group のライブは、キーが
      // 届くまでこの段に溜めず、通常の短い期限と容量がある並べ直しへ渡す。
      if (location.group === boundary.group) return [];
      if (this.isKeyFrame(object)) this.phase = "live";
      return [item];
    }
    if (location.group > boundary.group && this.isKeyFrame(object)) {
      if (this.pending) this.cancelRequested = true;
      this.phase = "live";
      // 参照を持つ旧 Group を捨てる。先着した同じ Group の delta はキーフレームの後に使う。
      return this.releaseLive([
        item,
        ...this.takeHeld().filter(
          (held) =>
            held.object.groupId === location.group && held.object.objectId > location.object,
        ),
      ]);
    }
    if (this.pending || location.group > boundary.group) this.hold(item);
    return [];
  }

  /** FIN では Largest Object が状態だけの場合もある。復号順の検査は後段で行う。 */
  finish(): ReceivedVideoObject[] {
    if (!this.pending) return [];
    if (this.boundary === undefined) {
      this.endedBeforeResponse = true;
      return [];
    }
    this.phase = "live";
    const held = this.takeHeld();
    if (this.deferLiveOrder) return this.releaseLive(held);
    const group = this.boundary?.group;
    return [
      ...this.release(held.filter(({ object }) => object.groupId === group)),
      ...held.filter(({ object }) => object.groupId !== group),
    ];
  }

  abandon(): void {
    if (this.phase === "live") return;
    if (this.pending) this.cancelRequested = true;
    this.phase = "waiting-for-key";
    this.takeHeld();
  }

  private hold(item: ReceivedVideoObject): void {
    const { object } = item;
    const key = `${object.groupId}:${object.objectId}`;
    if (this.held.has(key)) return;
    const bytes = object.payload.byteLength + (object.properties?.byteLength ?? 0);
    if (this.held.size >= MAX_HELD_OBJECTS || this.heldBytes + bytes > MAX_HELD_BYTES) {
      this.abandon();
      return;
    }
    this.held.set(key, item);
    this.heldBytes += bytes;
  }

  private takeHeld(): ReceivedVideoObject[] {
    const items = [...this.held.values()];
    this.held.clear();
    this.heldBytes = 0;
    return items;
  }

  private release(items: ReceivedVideoObject[]): ReceivedVideoObject[] {
    return sortByLocation(items).filter((item) => {
      const location = locationOf(item);
      if (this.lastReleased !== null && compareLocations(location, this.lastReleased) <= 0) {
        return false;
      }
      this.lastReleased = location;
      return true;
    });
  }

  private releaseLive(items: ReceivedVideoObject[]): ReceivedVideoObject[] {
    // 同じタイミングで手元に揃った分だけ並べる。未着のライブをここで待つことはしない。
    return this.deferLiveOrder ? sortByLocation(items) : this.release(items);
  }
}
