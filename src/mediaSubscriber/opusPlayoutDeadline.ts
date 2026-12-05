import type { MoqtObject } from "../dataStream";
import { resolveAudioProperties, toDecoderMicroseconds } from "../loc";
import { ObjectStatus, type Location } from "../message/types";
import type { AudioRecoverySuccessor } from "../playout/audioReservationOrder";
import type { MediaPlayout } from "../playout/mediaPlayout";
import { readObjectTrackingProperties, type Property } from "../properties";

/** 明示的に存在しない位置や、復号と同じ時刻に換算できない入力には回収期限を作らない。 */
export function opusRecoverySuccessor(
  object: MoqtObject,
  trackProperties: readonly Property[] | undefined,
): AudioRecoverySuccessor | null {
  if (object.status !== ObjectStatus.NORMAL || object.payload.byteLength === 0) return null;
  // draft-ietf-moq-transport-23 §10.8: 直前の Group の非存在が分かれば、後着を待たない。
  // LOC の時刻の解決は draft-ietf-moq-loc-05 §2.3.1 の定義に従う。いずれも変更され得る。
  if ((readObjectTrackingProperties(object.properties).priorGroupIdGap ?? 0n) > 0n) return null;
  const { timestamp, timescale } = resolveAudioProperties(trackProperties, object.properties);
  if (timestamp === undefined || (timescale !== undefined && timescale <= 0n)) return null;
  const timestampMicroseconds = Number(toDecoderMicroseconds(timestamp, timescale));
  if (!Number.isSafeInteger(timestampMicroseconds)) return null;
  return { kind: timescale === undefined ? "wallClock" : "mediaTime", timestampMicroseconds };
}

/** ライブラリと開発ツールは同じ媒体時刻と再生予約の座標を使う。 */
export function opusPlayoutDeadline(
  playout: MediaPlayout | null,
  preceding: Location,
  successor: MoqtObject,
  trackProperties: readonly Property[] | undefined,
): number | null {
  if (playout === null) return null;
  const media = opusRecoverySuccessor(successor, trackProperties);
  return media === null ? null : playout.missingAudioDecodeDeadline(preceding, media);
}
