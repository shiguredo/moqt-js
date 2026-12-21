/**
 * Subscriber の LOCMAF 再生の補助
 *
 * CMSF catalog の locmaf track を `LocmafTrackPlayback` に接続し、CMAF Header から
 * WebCodecs の decoder 設定を作る。受信した LOCMAF Object の sample 復号と、sample の
 * 壁時計への時刻変換を、既存の再生経路（順序器・復号器・再生の入口）へ渡す。
 *
 * フックの外へ切り出しているのは、Node には WebCodecs が無いため境界（VideoDecoder /
 * AudioDecoder / EncodedVideoChunk / EncodedAudioChunk）だけを置き換えて、復号へ渡す
 * chunk と時刻・ClearKey の経路を検証できるようにするためである。
 */

import type {
  ClearKeyMap,
  MediaPlayout,
  MediaSubscriberCatalog,
  MediaSubscriberTrack,
  MoqtObject,
} from "moqt-js";
import type { AudioDecoderWrapper } from "../../../src/codec/AudioDecoder.ts";
import { isCmsfCatalog, type CmsfCatalog, type CmsfCatalogTrack } from "../../../src/cmsf";
import { LocmafMissingReferenceError } from "../../../src/locmaf";
import type { LocmafFrame } from "../../../src/mediaSubscriber/locmafFrames";
import {
  LocmafTrackPlayback,
  type LocmafWallClockMapper,
} from "../../../src/mediaSubscriber/locmafPlayback";
import { audioDecodeInputOf } from "../../../src/mediaSubscriber/locAudioObject";
import type { ReceivedVideoObject } from "../../../src/mediaSubscriber/videoInitialFill";
import { priorObjectIdGapOf, type VideoDecodeOrder } from "../../../src/videoDecodeOrder";
import { addLog } from "../signals/debugLog";
import type { SubscriberInstance } from "../signals/subscriber";
import type { DecoderWrapper } from "../utils/DecoderWrapper";
import type { PlayoutTimingStats } from "../utils/playoutTimingStats";
import type { SubscriberAudioStop } from "./subscriberAudioStop";

/**
 * LOCMAF の track か判定する
 *
 * `MediaSubscriberTrack` は MSF の `CatalogTrack` と CMSF の `CmsfCatalogTrack` の
 * union である。`locmaf` は添字の型によって CMSF の track に絞り込める。
 */
export function isLocmafTrack(track: MediaSubscriberTrack): track is CmsfCatalogTrack {
  return track.packaging === "locmaf";
}

/**
 * LOCMAF の再生に必要な CMSF catalog を取り出す
 *
 * @throws Error catalog が CMSF の拡張を含まないとき
 */
export function requireCmsfCatalog(catalog: MediaSubscriberCatalog): CmsfCatalog {
  if (!isCmsfCatalog(catalog)) {
    throw new Error("LOCMAF playback requires a CMSF catalog");
  }
  return catalog;
}

/**
 * LOCMAF の再生に未対応の CMSF packaging を拒否する
 *
 * CMSF の `cmaf` packaging は再生経路を持たない。LOC と LOCMAF だけを扱う
 * (`src/createMediaSubscriber.ts` の setupDecoders と同じ境界)。
 */
export function assertSupportedSubscriberTrack(track: MediaSubscriberTrack): void {
  if (track.packaging === "cmaf") {
    throw new Error(
      `unsupported track packaging '${track.packaging}' for track '${track.name}': only LOC and LOCMAF playback are supported`,
    );
  }
}

/**
 * LOCMAF track の再生アダプターを作る
 *
 * ClearKey は KID から content key へのマップのまま `LocmafTrackPlayback.create` へ渡す。
 * 鍵の値はログや例外に含めない。
 */
export async function createLocmafPlayback(
  catalog: MediaSubscriberCatalog,
  track: MediaSubscriberTrack,
  clearKeys: ClearKeyMap,
): Promise<LocmafTrackPlayback> {
  if (!isLocmafTrack(track)) {
    throw new Error(
      `LOCMAF playback requires a locmaf track, got '${track.packaging}' for track '${track.name}'`,
    );
  }
  return LocmafTrackPlayback.create(requireCmsfCatalog(catalog), track, { clearKeys });
}

// decoder 設定の規則は高レベル API と共有する
export {
  buildLocmafAudioDecoderConfig,
  buildLocmafVideoDecoderConfig,
} from "../../../src/mediaSubscriber/locmafDecoderConfig.ts";

/** LOCMAF 映像の 1 Object を復号するときに使う依存 */
export interface LocmafVideoDecodeOptions {
  /** 統計と再生の状態を持つ Subscriber */
  readonly instance: SubscriberInstance;
  /** 受信した映像 Object と到着時刻 */
  readonly received: ReceivedVideoObject;
  /** 対象 track の LOCMAF 再生アダプター */
  readonly playback: LocmafTrackPlayback;
  /** 復号器 */
  readonly decoder: DecoderWrapper;
  /** Group と Object の順序で復号を許可する順序器 */
  readonly decodeOrder: VideoDecodeOrder;
  /** 映像と音声で共有する壁時計の写像 */
  readonly timeline: LocmafWallClockMapper;
  /** 再生の入口。映像を構成していないときは null */
  readonly playout: MediaPlayout | null;
  /** 受信から表示までの時間の計器 */
  readonly playoutTiming: PlayoutTimingStats;
  /** 事前の判定 (Object ID 0 / VIDEO_FRAME_MARKING) がキーフレームか */
  readonly preDecodeKeyFrame: boolean;
  /** 事前の判定に使った TIMESTAMP。TIMESTAMP が無い場合は null */
  readonly timelineTimestamp: number | null;
  /**
   * 復号を続けてよいか
   *
   * await の前後で呼ぶ。停止・再構成・別の購読へ変わった場合は false を返し、
   * 古い Object の sample を新しい復号器へ渡さない。
   */
  readonly isCurrent: () => boolean;
}

/**
 * LOCMAF の映像 Object を sample に戻して復号器へ渡す
 *
 * Object の順序は事前の順序器で確定している。ここでは実際の sample flags で
 * `VideoDecodeOrder` への admission を判定し、sample ごとに CENC を解除して
 * `EncodedVideoChunk` を作る。複数 sample は順に await して復号する。
 * `LocmafMissingReferenceError` は Group の途中参加で先着した delta として静かに捨て、
 * それ以外の解析エラーは呼び出し側へ投げる (既存の decode error として扱う)。
 */
export async function decodeLocmafVideoObject(options: LocmafVideoDecodeOptions): Promise<void> {
  const {
    instance,
    received,
    playback,
    decoder,
    decodeOrder,
    timeline,
    playout,
    playoutTiming,
    preDecodeKeyFrame,
    timelineTimestamp,
    isCurrent,
  } = options;
  const obj = received.object;
  const recordDiscarded = (): void => {
    if (timelineTimestamp !== null) {
      playoutTiming.recordDiscarded(timelineTimestamp);
    }
  };

  if (!isCurrent()) {
    return;
  }
  // 古い Group と復号済みの位置以前の Object は、LOCMAF の参照状態を進める前に捨てる
  if (decodeOrder.isStale({ groupId: obj.groupId, objectId: obj.objectId })) {
    addLog("debug", `[${instance.id}] locmaf video stale`, {
      groupId: obj.groupId.toString(),
      objectId: obj.objectId.toString(),
      payloadLength: obj.payload.byteLength,
      fillDelivered: obj.fillDelivered,
      subgroupId: obj.subgroupId?.toString() ?? null,
    });
    instance.staleFramesDropped.value += 1;
    recordDiscarded();
    return;
  }

  let frames: readonly LocmafFrame[];
  try {
    frames = playback.receiveObject(obj);
  } catch (error) {
    if (error instanceof LocmafMissingReferenceError) {
      // Group の途中から購読した場合の先着 delta は、次の full header まで待つ
      addLog("debug", `[${instance.id}] locmaf video missing reference`, {
        groupId: obj.groupId.toString(),
        objectId: obj.objectId.toString(),
        payloadLength: obj.payload.byteLength,
        fillDelivered: obj.fillDelivered,
        subgroupId: obj.subgroupId?.toString() ?? null,
      });
      instance.missingReferenceFramesDropped.value += 1;
      recordDiscarded();
      return;
    }
    addLog("error", `[${instance.id}] locmaf video receive failed`, {
      groupId: obj.groupId.toString(),
      objectId: obj.objectId.toString(),
      payloadLength: obj.payload.byteLength,
      fillDelivered: obj.fillDelivered,
      subgroupId: obj.subgroupId?.toString() ?? null,
      message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  addLog("debug", `[${instance.id}] locmaf video object`, {
    groupId: obj.groupId.toString(),
    objectId: obj.objectId.toString(),
    payloadLength: obj.payload.byteLength,
    fillDelivered: obj.fillDelivered,
    subgroupId: obj.subgroupId?.toString() ?? null,
    frameCount: frames.length,
  });

  const priorObjectIdGap = priorObjectIdGapOf(obj.properties);
  if (frames.length === 0) {
    // rawBoxes や sample を持たない Object はチャンクを作らない。後続の delta を
    // 復号できるよう、位置の連続性だけを進める (キーフレームではない扱い)
    const admission = decodeOrder.admit({
      groupId: obj.groupId,
      objectId: obj.objectId,
      isKeyFrame: false,
      priorObjectIdGap,
    });
    if (!admission.decode) {
      if (admission.reason === "stale") {
        instance.staleFramesDropped.value += 1;
      } else {
        instance.missingReferenceFramesDropped.value += 1;
      }
      recordDiscarded();
    }
    return;
  }

  const firstFrame = frames[0];
  if (firstFrame === undefined) {
    // frames.length > 0 なので到達しないが、noUncheckedIndexedAccess のための絞り込み
    return;
  }
  const admission = decodeOrder.admit({
    groupId: obj.groupId,
    objectId: obj.objectId,
    isKeyFrame: firstFrame.isKeyFrame,
    priorObjectIdGap,
  });
  if (!admission.decode) {
    if (admission.reason === "stale") {
      instance.staleFramesDropped.value += 1;
    } else {
      instance.missingReferenceFramesDropped.value += 1;
    }
    recordDiscarded();
    return;
  }

  // 既存の Object ID 0 / VIDEO_FRAME_MARKING によるキーフレーム判定は統計にも使う
  if (preDecodeKeyFrame) {
    instance.keyFramesDecoded.value += 1;
  }

  const location = { group: obj.groupId, object: obj.objectId };
  const arrivalWallClockMicros = (performance.timeOrigin + received.receivedAtMs) * 1000;
  for (const frame of frames) {
    if (!isCurrent()) {
      return;
    }
    const data = await playback.dataForFrame(frame);
    if (!isCurrent()) {
      return;
    }
    const wallClockMicros = timeline.toWallClockMicros(frame.timestamp, arrivalWallClockMicros);
    playoutTiming.recordDecodeStart(performance.now(), wallClockMicros);
    const decodeTimestamp =
      playout?.trackVideoDecodeInput(wallClockMicros, {
        timestampKind: "wallClock",
        location,
        keyframe: frame.isKeyFrame,
        arrivalMs: received.receivedAtMs,
      }) ?? wallClockMicros;
    const chunk = new EncodedVideoChunk({
      type: frame.isKeyFrame ? "key" : "delta",
      timestamp: decodeTimestamp,
      data,
    });
    instance.chunksCreated.value += 1;
    decoder.decode(chunk);
    instance.chunksDecoded.value += 1;
  }
}

/** LOCMAF 音声の 1 Object を復号するときに使う依存 */
export interface LocmafAudioDecodeOptions {
  /** 統計と再生の状態を持つ Subscriber */
  readonly instance: SubscriberInstance;
  /** 受信した音声 Object */
  readonly object: MoqtObject;
  /** Object を受け取った時刻 (`performance.now()`) */
  readonly receivedAtMs: number;
  /** 停止の flush で復号へ流した Object か */
  readonly flushed: boolean;
  /** 対象 track の LOCMAF 再生アダプター */
  readonly playback: LocmafTrackPlayback;
  /** 復号器 */
  readonly decoder: AudioDecoderWrapper;
  /** 映像と共有する壁時計の写像 */
  readonly timeline: LocmafWallClockMapper;
  /** 再生の入口 */
  readonly playout: MediaPlayout | null;
  /** 停止時の drain の計数 */
  readonly audioStop: SubscriberAudioStop;
  /**
   * 復号を続けてよいか
   *
   * await の前後で呼ぶ。停止・再構成・別の購読へ変わった場合は false を返し、
   * 古い Object の sample を新しい復号器へ渡さない。
   */
  readonly isCurrent: () => boolean;
}

/**
 * LOCMAF の音声 Object を sample に戻して復号器へ渡す
 *
 * LOCMAF の音声は LOC の境界構成を持たないため、AUDIO_CONFIG や AUDIO_LEVEL は
 * 読まない。sample の presentation time を共通の壁時計へ写し、`wallClock` の入力として
 * 再生の入口へ記録する。複数 sample は順に await して復号する。
 * LOC の復号順序器は使わない (呼び出し側が非同期チェーンで順序を保つ)。
 */
export async function decodeLocmafAudioObject(options: LocmafAudioDecodeOptions): Promise<void> {
  const {
    instance,
    object,
    receivedAtMs,
    flushed,
    playback,
    decoder,
    timeline,
    playout,
    audioStop,
    isCurrent,
  } = options;
  // LOC 専用の metadata は LOCMAF では持たない。前の Object のレベルを持ち越さない
  instance.audioLastLevel.value = null;

  if (!isCurrent()) {
    return;
  }

  let frames: readonly LocmafFrame[];
  try {
    frames = playback.receiveObject(object);
  } catch (error) {
    if (error instanceof LocmafMissingReferenceError) {
      return;
    }
    throw error;
  }
  if (frames.length === 0) {
    return;
  }

  const location = { group: object.groupId, object: object.objectId };
  const arrivalWallClockMs = performance.timeOrigin + receivedAtMs;
  const arrivalWallClockMicros = arrivalWallClockMs * 1000;
  for (const frame of frames) {
    if (!isCurrent()) {
      return;
    }
    const data = await playback.dataForFrame(frame);
    if (!isCurrent()) {
      return;
    }
    const wallClockMicros = timeline.toWallClockMicros(frame.timestamp, arrivalWallClockMicros);
    const { timestamp, record } = audioDecodeInputOf(
      { kind: "wallClock", timestampMicroseconds: wallClockMicros },
      location,
      arrivalWallClockMs,
      performance.timeOrigin + performance.now(),
    );
    playout?.trackAudioDecodeInput(timestamp ?? 0, record);
    // 復号へ渡す直前に採番する。非同期チェーンに積んだ flush 分も、採番されるまで
    // drain が待つ (SubscriberAudioStop.isFlushSettled の未提出分)
    audioStop.noteAudioDecode(flushed);
    decoder.decode(data, "key", timestamp);
    instance.audioChunksDecoded.value += 1;
  }
}
