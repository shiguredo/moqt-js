import type { MoqtObject } from "../dataStream";
import type { Location } from "../message";
import { compareLocations } from "../session/params";

/**
 * 音声デコーダーの設定を古い Object で戻さない。直近の復号位置ではなく、明示の設定の位置を覚える。
 * draft-ietf-moq-loc-05 §2.3.3.1 (将来変更され得る) の Audio Config は毎回届くとは限らない。
 * 遅着でその Object の音を捨てても、新しい設定は後続のために使う。
 */
export class AudioConfigLocation {
  private latest: Location | null = null;

  accept(object: Pick<MoqtObject, "groupId" | "objectId">): boolean {
    const location = { group: object.groupId, object: object.objectId };
    if (this.latest !== null && compareLocations(location, this.latest) <= 0) return false;
    this.latest = location;
    return true;
  }

  reset(): void {
    this.latest = null;
  }
}
