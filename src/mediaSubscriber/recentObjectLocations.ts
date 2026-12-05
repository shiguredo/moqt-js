import type { Location } from "../message";

/** 購読ごとに最近の位置だけを覚え、冗長送信などで届いた同じ Object を区別する。 */
export class RecentObjectLocations {
  private readonly keys = new Set<string>();

  constructor(private readonly maxObjects = 256) {}

  has(location: Location): boolean {
    return this.keys.has(locationKey(location));
  }

  /** 初出なら位置を記録し、既に記録していたときだけ true を返す。 */
  remember(location: Location): boolean {
    const key = locationKey(location);
    if (this.keys.has(key)) return true;
    this.keys.add(key);
    if (this.keys.size > this.maxObjects) {
      const oldest = this.keys.values().next().value;
      if (oldest !== undefined) this.keys.delete(oldest);
    }
    return false;
  }

  clear(): void {
    this.keys.clear();
  }
}

function locationKey({ group, object }: Location): string {
  return `${group}:${object}`;
}
