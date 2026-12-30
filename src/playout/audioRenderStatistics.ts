/** 音声描画のカウンタと境界しきい値。Worklet へタイミング計測を持ち込まないためここに置く */
/** バッファ境界の段差を異常とみなす振幅。`audioPlayoutTimingStats.ts` の同名定数はこの値を再 export する */
export const AUDIO_RENDER_BOUNDARY_STEP_THRESHOLD = 0.05;
/** 音声を描画したときに数えるカウンタ。すべて累積または最大である */
export interface AudioRenderCounters {
  readonly concealedFrames: number;
  readonly uncoveredFrames: number;
  readonly concealments: number;
  readonly gaps: number;
  readonly uncoveredMaxFrames: number;
  readonly boundaryStepMax: number;
  readonly boundaryStepCount: number;
}
/** メインスレッドへ通知する描画の統計 */
export type AudioRenderStatistics = AudioRenderCounters & { readonly type: "rendered" };
/** すべての描画カウンタが 0 の状態を作る */
export function emptyAudioRenderCounters(): AudioRenderCounters {
  return {
    concealedFrames: 0,
    uncoveredFrames: 0,
    concealments: 0,
    gaps: 0,
    uncoveredMaxFrames: 0,
    boundaryStepMax: 0,
    boundaryStepCount: 0,
  };
}
/** 描画されたカウンタを複製し、後から元のオブジェクトが変わっても影響を受けないようにする */
export function audioRenderCountersOf(source: AudioRenderCounters): AudioRenderCounters {
  return {
    concealedFrames: source.concealedFrames,
    uncoveredFrames: source.uncoveredFrames,
    concealments: source.concealments,
    gaps: source.gaps,
    uncoveredMaxFrames: source.uncoveredMaxFrames,
    boundaryStepMax: source.boundaryStepMax,
    boundaryStepCount: source.boundaryStepCount,
  };
}
/** 2 つの描画カウンタがすべてのフィールドで等しいか */
export function sameAudioRenderCounters(
  left: AudioRenderCounters,
  right: AudioRenderCounters,
): boolean {
  return (
    left.concealedFrames === right.concealedFrames &&
    left.uncoveredFrames === right.uncoveredFrames &&
    left.concealments === right.concealments &&
    left.gaps === right.gaps &&
    left.uncoveredMaxFrames === right.uncoveredMaxFrames &&
    left.boundaryStepMax === right.boundaryStepMax &&
    left.boundaryStepCount === right.boundaryStepCount
  );
}
/** 前回通知した値からの差分を利用側の統計にする。累積は差を取り、最大はそのまま返す */
export function audioRenderStatisticsDelta(
  current: AudioRenderCounters,
  previous: AudioRenderCounters,
): AudioRenderStatistics {
  return {
    type: "rendered",
    concealedFrames: current.concealedFrames - previous.concealedFrames,
    uncoveredFrames: current.uncoveredFrames - previous.uncoveredFrames,
    concealments: current.concealments - previous.concealments,
    gaps: current.gaps - previous.gaps,
    uncoveredMaxFrames: current.uncoveredMaxFrames,
    boundaryStepMax: current.boundaryStepMax,
    boundaryStepCount: current.boundaryStepCount - previous.boundaryStepCount,
  };
}
