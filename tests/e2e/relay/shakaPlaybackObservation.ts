import type { Page } from "@playwright/test";
import type { PublisherStats } from "../../../devtools/src/testApi";

/** 提示時の映像の状態 */
interface VideoSample {
  readonly currentTime: number;
  readonly buffered: readonly (readonly [number, number])[];
  readonly readyState: number;
}

/** 観測中で最も長かったフレーム間隔と、その前後の状態 */
interface LongestFrameGap {
  readonly gapMs: number;
  readonly atMs: number;
  readonly before: VideoSample;
  readonly after: VideoSample;
}

/** Shaka Player の周期停止を観測した結果 */
export interface ShakaPlaybackObservation {
  readonly presentedFrames: number;
  readonly longestFrameGapMs: number;
  readonly longestGap: LongestFrameGap | null;
  readonly totalVideoFrames: number;
  readonly droppedVideoFrames: number;
  readonly crossedKeyframe: boolean;
  readonly warmupMs: number;
  readonly firstCurrentTime: number;
  readonly observationStartCurrentTime: number;
}

/** 失敗時に残す配信側の状態 */
export type ShakaPublisherObservation = Pick<
  PublisherStats,
  | "status"
  | "statusMessage"
  | "framesEncoded"
  | "keyFramesEncoded"
  | "objectsSent"
  | "encodeErrors"
  | "publishTiming"
>;

/** 配信側の統計を読む */
export async function readShakaPublisherObservation(
  publisher: Page,
): Promise<ShakaPublisherObservation> {
  return publisher.evaluate(() => {
    const api = (
      window as unknown as {
        moqtDevTools: {
          getPublisher: () => ShakaPublisherObservation;
        };
      }
    ).moqtDevTools;
    const stats = api.getPublisher();
    return {
      status: stats.status,
      statusMessage: stats.statusMessage,
      framesEncoded: stats.framesEncoded,
      keyFramesEncoded: stats.keyFramesEncoded,
      objectsSent: stats.objectsSent,
      encodeErrors: stats.encodeErrors,
      publishTiming: stats.publishTiming,
    };
  });
}

/** 観測の前にキーフレーム境界を 1 つ越える */
async function waitForKeyframeBoundary(
  player: Page,
  firstCurrentTime: number,
  keyframeIntervalSeconds: number,
  timeoutMs: number,
): Promise<boolean> {
  try {
    await player.waitForFunction(
      ({ first, interval }) => {
        const video = document.querySelector("video");
        return video !== null && video.currentTime - first >= interval;
      },
      { first: firstCurrentTime, interval: keyframeIntervalSeconds },
      { timeout: timeoutMs },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Shaka Player の再生が周期停止しないかを観測する
 *
 * 再生開始直後は、現在の Group の先頭 (キーフレーム) を待つことがある。これは周期停止では
 * ないため、再生時刻がキーフレーム間隔を 1 つ越えてから 15 秒間を観測する。待ちが長引いた
 * 場合もその回だけを隠さず、観測結果と失敗メッセージに残す。キーフレーム境界を越えられない
 * ままなら、その後の観測で停止として検出される。
 *
 * 観測中は `requestVideoFrameCallback` で実際に提示されたフレームの間隔を測り、最長の
 * 間隔の前後で `currentTime`、`buffered`、`readyState` を残す。バッファの枯渇と復号の
 * 詰まりを後から切り分けられるようにする。
 */
export async function observeShakaPlaybackAfterKeyframe(
  player: Page,
  keyframeIntervalSeconds: number,
): Promise<ShakaPlaybackObservation> {
  const firstCurrentTime = await player.evaluate(() => {
    const video = document.querySelector("video");
    if (video === null) throw new Error("再生を観測する映像要素が見つからない");
    return video.currentTime;
  });
  const warmupStartedAt = Date.now();
  const crossedKeyframe = await waitForKeyframeBoundary(
    player,
    firstCurrentTime,
    keyframeIntervalSeconds,
    25_000,
  );
  const warmupMs = Date.now() - warmupStartedAt;
  const observation = await player.evaluate(async () => {
    interface Sample {
      currentTime: number;
      buffered: [number, number][];
      readyState: number;
    }
    const video = document.querySelector("video");
    if (video === null) throw new Error("再生を観測する映像要素が見つからない");
    const startedAt = performance.now();
    const sample = (): Sample => {
      const buffered: [number, number][] = [];
      for (let index = 0; index < video.buffered.length; index += 1) {
        buffered.push([video.buffered.start(index), video.buffered.end(index)]);
      }
      return {
        currentTime: video.currentTime,
        buffered,
        readyState: video.readyState,
      };
    };
    const observationStartCurrentTime = video.currentTime;
    let presentedFrames = 0;
    let lastFrameAt = performance.now();
    let longestFrameGapMs = 0;
    let longestGap: {
      gapMs: number;
      atMs: number;
      before: Sample;
      after: Sample;
    } | null = null;
    let previousSample = sample();
    let callback = 0;
    const observe = (now: number): void => {
      const currentSample = sample();
      const gapMs = now - lastFrameAt;
      if (gapMs > longestFrameGapMs) {
        longestFrameGapMs = gapMs;
        longestGap = {
          gapMs,
          atMs: now - startedAt,
          before: previousSample,
          after: currentSample,
        };
      }
      lastFrameAt = now;
      previousSample = currentSample;
      presentedFrames += 1;
      callback = video.requestVideoFrameCallback(observe);
    };
    callback = video.requestVideoFrameCallback(observe);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 15_000);
    });
    video.cancelVideoFrameCallback(callback);
    const endAt = performance.now();
    const tailGapMs = endAt - lastFrameAt;
    if (tailGapMs > longestFrameGapMs) {
      longestFrameGapMs = tailGapMs;
      longestGap = {
        gapMs: tailGapMs,
        atMs: endAt - startedAt,
        before: previousSample,
        after: sample(),
      };
    }
    const quality = video.getVideoPlaybackQuality();
    return {
      presentedFrames,
      longestFrameGapMs,
      longestGap,
      totalVideoFrames: quality.totalVideoFrames,
      droppedVideoFrames: quality.droppedVideoFrames,
      observationStartCurrentTime,
    };
  });
  return {
    ...observation,
    crossedKeyframe,
    warmupMs,
    firstCurrentTime,
  };
}
