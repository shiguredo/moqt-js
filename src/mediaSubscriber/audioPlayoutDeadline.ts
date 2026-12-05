import { audioPacketCodec, audioPacketOutputFormat } from "../codec/audioDecoderTimestamps";
import { isSameCodecDescription } from "../codec/config";
import type { AudioCodecType } from "../codec/types";
import type { MoqtObject } from "../dataStream";
import type { CatalogTrack } from "../msf";
import type { AudioRecoverySuccessor } from "../playout/audioReservationOrder";
import type { MediaPlayout } from "../playout/mediaPlayout";
import { readObjectTrackingProperties, type Property } from "../properties";
import { AudioDecodeOrder, type AudioDecodeOrderOptions } from "./audioDecodeOrder";
import { hasAudioPayload, readLocAudioObject } from "./locAudioObject";

interface ConfiguredAudioRecovery {
  readonly description: Uint8Array | undefined;
  readonly useTrackDescription: boolean;
}

/** 復号入力と出力の対応が分かる形式だけ、既存の PCM 予約から締切を逆算できる。 */
export function configuredAudioRecovery(
  codec: string,
  appliedDescription: Uint8Array | undefined,
  useTrackDescription: boolean,
): ConfiguredAudioRecovery | null {
  const config =
    appliedDescription === undefined ? { codec } : { codec, description: appliedDescription };
  return audioPacketOutputFormat(config) === null
    ? null
    : { description: appliedDescription, useTrackDescription };
}

/** 明示的に存在しない位置、構成の境界、復号と同じ時刻に換算できない入力には締切を作らない。 */
export function audioRecoverySuccessor(
  object: MoqtObject,
  trackProperties: readonly Property[] | undefined,
  recovery: ConfiguredAudioRecovery | null,
): AudioRecoverySuccessor | null {
  if (recovery === null || !hasAudioPayload(object)) return null;
  // draft-ietf-moq-transport-23 §10.8 (将来変更され得る)。直前の Group が存在しなければ待たない。
  if ((readObjectTrackingProperties(object.properties).priorGroupIdGap ?? 0n) > 0n) return null;
  const { mediaTime, description } = readLocAudioObject(
    trackProperties,
    object.properties,
    recovery.useTrackDescription,
  );
  if (
    recovery.description !== undefined &&
    description !== undefined &&
    !isSameCodecDescription(recovery.description, description.data)
  )
    return null;
  return mediaTime;
}

interface AudioRecoveryState {
  readonly playout: MediaPlayout | null;
  readonly trackProperties: readonly Property[] | undefined;
  readonly appliedDescription: Uint8Array | undefined;
  readonly useTrackDescription: boolean;
}

/** 順序器と再生締切の結線を共有する。検証対象外の形式や非 LOC では従来の復号経路を保つ。 */
export function createLocAudioDecodeOrder<Packet extends { readonly object: MoqtObject }>(
  codec: AudioCodecType,
  track: Pick<CatalogTrack, "codec" | "packaging">,
  options: Omit<AudioDecodeOrderOptions<Packet>, "deadline"> & {
    readonly recoveryState: () => AudioRecoveryState | null;
  },
): AudioDecodeOrder<Packet> | null {
  if (track.packaging !== "loc") return null;
  const packetCodec = audioPacketCodec(codec, track.codec);
  if (packetCodec === null) return null;
  return new AudioDecodeOrder({
    submit: options.submit,
    ...(options.discard === undefined ? {} : { discard: options.discard }),
    deadline: (preceding, successor) => {
      const state = options.recoveryState();
      if (state === null || state.playout === null) return null;
      const recovery = configuredAudioRecovery(
        packetCodec,
        state.appliedDescription,
        state.useTrackDescription,
      );
      const media = audioRecoverySuccessor(successor, state.trackProperties, recovery);
      return media === null ? null : state.playout.missingAudioDecodeDeadline(preceding, media);
    },
  });
}
