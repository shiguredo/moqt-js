/**
 * CMSF の SAP Type timeline のデコード
 *
 * draft-ietf-moq-cmsf-02 §3.8.1: SAP Type timeline は Event Timeline track の
 * eventType `org.ietf.moq.cmsf.sap` で使う JSON 配列である。各エントリは Location の
 * index reference `L` と、[sapType, timeMs] の 2 整数からなる `data` を持つ。
 *
 * MSF_EVENT_TIMELINE_HEADER は SAP Type timeline では送信禁止であり、購読側は存在しても
 * 無視する (§3.8.1)。この関数は payload だけを受け取り、header を参照しない。
 */

import { decodeEventTimeline } from "../msf/timeline";

/**
 * SAP Type timeline の 1 レコード
 */
export interface CmsfSapTimelineEntry {
  /** 対象 Object の Location [groupId, objectId] */
  readonly location: readonly [bigint, bigint];
  /** Object が開始する SAP type (0〜3) */
  readonly sapType: 0 | 1 | 2 | 3;
  /**
   * メディア presentation time (ミリ秒、floor)
   *
   * SAP type 1〜3 では T_SAP、SAP type 0 では Object 内の全 sample の最も早い
   * presentation time を表す (§3.8.1)。
   */
  readonly timeMs: number;
}

/**
 * SAP Type timeline の payload を検証してデコードする (draft-ietf-moq-cmsf-02 §3.8.1)
 *
 * 汎用の Event Timeline デコードを通した後、index reference が `L` であること、
 * `data` が 2 整数の配列であること、SAP type が 0〜3 であること、Group の先頭 Object
 * (objectId が 0) では SAP type が 1 か 2 であることを確認する。
 *
 * @param data - SAP Type timeline track の Object payload
 * @returns 検証済みのレコード
 * @throws Error payload が SAP Type timeline として不正なとき
 */
export function decodeCmsfSapTimeline(data: Uint8Array): CmsfSapTimelineEntry[] {
  const entries = decodeEventTimeline(data);
  return entries.map((entry, index) => {
    if (entry.L === undefined) {
      throw new Error(
        `invalid CMSF SAP timeline entry at index ${index}: index reference must be 'L' per §3.8.1`,
      );
    }
    const value = entry.data;
    if (!Array.isArray(value) || value.length !== 2) {
      throw new Error(
        `invalid CMSF SAP timeline entry at index ${index}: data must be an array of two integers per §3.8.1`,
      );
    }
    const sapType = value[0];
    if (typeof sapType !== "number" || !Number.isInteger(sapType) || sapType < 0 || sapType > 3) {
      const sapTypeDescription = typeof sapType === "number" ? `${sapType}` : typeof sapType;
      throw new Error(
        `invalid CMSF SAP timeline entry at index ${index}: SAP type must be an integer from 0 to 3 per §3.8.1, got ${sapTypeDescription}`,
      );
    }
    const timeMs = value[1];
    if (typeof timeMs !== "number" || !Number.isInteger(timeMs)) {
      const timeDescription = typeof timeMs === "number" ? `${timeMs}` : typeof timeMs;
      throw new Error(
        `invalid CMSF SAP timeline entry at index ${index}: time must be an integer number of milliseconds per §3.8.1, got ${timeDescription}`,
      );
    }
    if (entry.L[1] === 0n && sapType !== 1 && sapType !== 2) {
      throw new Error(
        `invalid CMSF SAP timeline entry at index ${index}: the first Object in a Group must have SAP type 1 or 2 per §3.8.1, got ${sapType}`,
      );
    }
    return {
      location: [entry.L[0], entry.L[1]] as const,
      sapType: sapType as 0 | 1 | 2 | 3,
      timeMs,
    };
  });
}
