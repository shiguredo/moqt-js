/**
 * LOCMAF track の WebCodecs decoder 設定を組み立てる共通 helper
 *
 * 高レベル MediaSubscriber と moqt-devtools の Subscriber で同じ規則を使う。
 * codec 文字列は catalog の宣言 (完全な文字列) をそのまま使い、description には
 * CMAF Header の avcC / hvcC / AudioSpecificConfig などを渡す。
 */

import type { MediaSubscriberTrack } from "../codec/types";
import type { LocmafTrackPlayback } from "./locmafPlayback";

/**
 * LOCMAF の映像 decoder 設定を作る
 *
 * codec は catalog の完全な文字列を使い、LOC 用の VideoCodecType からの固定 codec
 * 文字列への変換は行わない。codedWidth / codedHeight は track の値とし、未指定の
 * ときは高レベル API と同じ既定値 (640x480) にする。
 */
export function buildLocmafVideoDecoderConfig(
  playback: LocmafTrackPlayback,
  track: MediaSubscriberTrack,
): VideoDecoderConfig {
  const codec = track.codec;
  if (codec === undefined || codec.length === 0) {
    throw new Error(`LOCMAF track '${track.name}' requires a codec`);
  }
  const description = playback.codec.description;
  return {
    codec,
    codedWidth: track.width ?? 640,
    codedHeight: track.height ?? 480,
    ...(description === undefined ? {} : { description }),
  };
}

/**
 * LOCMAF の音声 decoder 設定を作る
 *
 * sampleRate と numberOfChannels は再生の時間軸に合わせて解決した値を渡す。
 * AAC は CMAF Header の AudioSpecificConfig を description に渡し、Opus は
 * description を渡さない。
 */
export function buildLocmafAudioDecoderConfig(
  playback: LocmafTrackPlayback,
  track: MediaSubscriberTrack,
  sampleRate: number,
  numberOfChannels: number,
): AudioDecoderConfig {
  const codec = track.codec;
  if (codec === undefined || codec.length === 0) {
    throw new Error(`LOCMAF track '${track.name}' requires a codec`);
  }
  // Opus に description (OpusHead 等) を渡すと codec delay の適用で復号時刻が変わるため、
  // 渡さない。CMAF Header の Opus の設定も WebCodecs には不要である
  const isOpus = codec.slice(0, 4).toLowerCase() === "opus";
  const description = isOpus ? undefined : playback.codec.description;
  return {
    codec,
    sampleRate,
    numberOfChannels,
    ...(description === undefined ? {} : { description }),
  };
}
