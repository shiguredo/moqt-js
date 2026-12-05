import type { MoqtObject } from "../dataStream";
import { decodeAudioProperties, resolveAudioProperties, toDecoderMicroseconds } from "../loc";
import { ObjectStatus, type Location } from "../message";
import type { AudioDecodeInputRecord } from "../playout/decodeInputTimestamps";
import type { Property } from "../properties";

interface LocAudioMediaTime {
  readonly kind: "wallClock" | "mediaTime";
  readonly timestampMicroseconds: number;
}

export function hasAudioPayload(object: MoqtObject): boolean {
  return object.status === ObjectStatus.NORMAL && object.payload.byteLength > 0;
}

/** 遅着した音声を復号せず、明示された設定だけを再構成に回せるか。 */
export function hasLocAudioDescription(object: MoqtObject): boolean {
  return (
    object.properties !== undefined && decodeAudioProperties(object.properties).config !== undefined
  );
}

/** LOC の音声設定は Object が優先。Track の設定を初期値として使ったかも呼び出し側へ返す。 */
export function readLocAudioObject(
  trackProperties: readonly Property[] | undefined,
  properties: Uint8Array | undefined,
  useTrackDescription: boolean,
) {
  const object = properties === undefined ? undefined : decodeAudioProperties(properties);
  const track =
    trackProperties === undefined ? undefined : resolveAudioProperties(trackProperties, undefined);
  const timescale = object?.timescale ?? track?.timescale;
  const timestamp = object?.timestamp;
  let mediaTime: LocAudioMediaTime | null = null;
  // draft-ietf-moq-loc-05 §2.3.1.1 / §2.3.1.2 (将来変更され得る)。壊れた単位や精度を
  // 失う時刻は、復号順の判断にも A/V の共有時計にも使わない。時刻 0 は有効である。
  if (timestamp !== undefined && (timescale === undefined || timescale > 0n)) {
    const timestampMicroseconds = Number(toDecoderMicroseconds(timestamp, timescale));
    if (Number.isSafeInteger(timestampMicroseconds)) {
      mediaTime = {
        kind: timescale === undefined ? "wallClock" : "mediaTime",
        timestampMicroseconds,
      };
    }
  }
  const description =
    object?.config !== undefined
      ? { data: object.config, origin: "object" as const }
      : useTrackDescription && track?.config !== undefined
        ? { data: track.config, origin: "track" as const }
        : undefined;
  return { mediaTime, description, audioLevel: object?.audioLevel };
}

export function audioInputLagMs(
  mediaTime: LocAudioMediaTime | null,
  arrivalWallClockMs: number,
): number | null {
  return mediaTime?.kind === "wallClock"
    ? arrivalWallClockMs - mediaTime.timestampMicroseconds / 1000
    : null;
}

/** 同じ媒体時刻を WebCodecs の入力と再生の対応表に使う。時刻が無ければ null のまま渡す。 */
export function audioDecodeInputOf(
  mediaTime: LocAudioMediaTime | null,
  location: Location,
  arrivalWallClockMs: number,
  decodeWallClockMs: number,
): { timestamp: number | null; record: AudioDecodeInputRecord } {
  return {
    timestamp: mediaTime?.timestampMicroseconds ?? null,
    record: {
      location,
      timestampKind: mediaTime?.kind ?? "none",
      inputLagMs: audioInputLagMs(mediaTime, arrivalWallClockMs),
      intentionalDelayMs: Math.max(0, decodeWallClockMs - arrivalWallClockMs),
    },
  };
}
