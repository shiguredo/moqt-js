/**
 * LOCMAF packaging の Publisher 側ヘルパー
 *
 * 高レベル MediaPublisher の LOCMAF 配信で使う CMAF Header・CMSF catalog・
 * LOCMAF Object の生成と、codec の対応検証をまとめる。Object codec そのものは
 * src/locmaf/、CMAF Header の生成は src/cmaf/、CMSF catalog の encode は src/cmsf/ が
 * 担当し、ここでは Publisher の配信状態との接続だけを行う。
 *
 * 根拠の仕様は draft-einarsson-moq-locmaf-02 §5 / §6 と draft-ietf-moq-cmsf-02 §3.1 であり、
 * どちらもドラフトであるため将来変更される可能性がある。
 */

import { buildCmafHeader } from "../cmaf";
import { encodeInlineInitData, type CmsfCatalog, type CmsfCatalogTrack } from "../cmsf";
import type { AudioCodecType, VideoCodecType } from "../codec/types";
import {
  GroupState,
  LOCMAF_VERSION,
  buildLocmafChunkFromSample,
  encodeDeltaObject,
  encodeFullObject,
  encodeObject,
  type CmafTrackInfo,
  type LocmafSampleInput,
  type LocmafSampleTimingState,
} from "../locmaf";
import { MSF_VERSION, type InitDataEntry } from "../msf";
import type { ResolvedAudioPublishSettings, ResolvedVideoPublishSettings } from "./settings";

/**
 * LOCMAF の CMAF Header に置く timescale
 *
 * WebCodecs の timestamp と duration はマイクロ秒なので、track の timescale を
 * 1,000,000 にすると換算せずにそのまま sample の時刻として使える。
 */
export const LOCMAF_TRACK_TIMESCALE = 1_000_000;

/** 単一 trak の CMAF Header に置く track_ID。Header ごとに独立する */
export const LOCMAF_TRACK_ID = 1;

/** LOCMAF の音声 track が参照する CMAF Header の initDataList の id */
export const LOCMAF_INIT_AUDIO = "init-audio";

/** LOCMAF の映像 track が参照する CMAF Header の initDataList の id */
export const LOCMAF_INIT_VIDEO = "init-video";

/** LOCMAF の packagingMetadata。LOCMAF の version を載せる (draft-einarsson-moq-locmaf-02 §5) */
export const LOCMAF_PACKAGING_METADATA = `version=${LOCMAF_VERSION}`;

/** LOCMAF の Object には LOC の Properties を載せないため、空のバイト列を使う */
export const LOCMAF_EMPTY_PROPERTIES = new Uint8Array(0);

/**
 * H.265 の LOCMAF CMAF Header に使う初期化データ
 *
 * WebCodecs の H.265 encoder を `hevc` format で構成したとき、最初のキーフレームの
 * metadata.decoderConfig.description として得られる HEVCDecoderConfigurationRecord (hvcC)
 * と、そこから導出した codec 文字列をまとめる。hvcC は CMAF Header の hvcC box に
 * そのまま入れ、codec 文字列は catalog の track 宣言と CMAF Header の両方で使う。
 */
export interface LocmafVideoInit {
  /** hvcC から導出した codec 文字列 (hvc1... または hev1...) */
  readonly codecString: string;
  /** hvcC の payload (box header を含まない) */
  readonly description: Uint8Array;
}

/**
 * LOCMAF で配信できる映像 codec か
 *
 * src/cmaf/ の CMAF Header 生成は VP8 / VP9 / AV1 / H.265 に対応するが、LOCMAF 配信では
 * VP9 / AV1 / H.265 を受理する。VP8 / H.264 は接続前の検証で拒否する。H.265 は
 * WebCodecs の最初のキーフレームから得る hvcC を CMAF Header に使う。
 */
export function isLocmafVideoCodec(codec: VideoCodecType): boolean {
  return codec === "vp9" || codec === "av1" || codec === "h265";
}

/**
 * LOCMAF で配信できる音声 codec か
 *
 * src/cmaf/ の CMAF Header 生成が対応するのは Opus と AAC-LC である。
 */
export function isLocmafAudioCodec(codec: AudioCodecType): boolean {
  return codec === "opus" || codec === "aac";
}

/**
 * LOCMAF の配信を始める前に codec の対応を検証する
 *
 * 映像 / 音声のどちらも、宣言する track についてだけ検証する。LOC のときは呼ばない。
 * CMAF Header は接続前には作らないため、対応外の codec をここで接続の前に拒否して
 * relay に中途半端な publish を作らない。
 *
 * @throws Error 映像が VP9 / AV1 / H.265 でない、または音声が Opus / AAC-LC でない場合
 */
export function assertLocmafMediaCodecSupport(options: {
  readonly videoCodec: VideoCodecType | null;
  readonly audioCodec: AudioCodecType | null;
}): void {
  const { videoCodec, audioCodec } = options;
  if (videoCodec !== null && !isLocmafVideoCodec(videoCodec)) {
    throw new Error(
      `LOCMAF publishing supports VP9, AV1, and H.265 video, got codec '${videoCodec}'`,
    );
  }
  if (audioCodec !== null && !isLocmafAudioCodec(audioCodec)) {
    throw new Error(`LOCMAF publishing supports Opus and AAC-LC audio, got codec '${audioCodec}'`);
  }
}

/**
 * 映像の duration が無いときのフォールバックを作る
 *
 * CMAF Header の timescale は 1,000,000 なので、フレームレートからマイクロ秒の
 * 間隔を求める。実際の WebCodecs の出力に duration があればそちらを優先する。
 */
export function resolveLocmafVideoDefaultDuration(framerate: number): number {
  if (!Number.isFinite(framerate) || framerate <= 0) {
    throw new Error(`invalid framerate: expected a finite number > 0, got ${framerate}`);
  }
  return Math.max(1, Math.round(1_000_000 / framerate));
}

/**
 * 音声の duration が無いときのフォールバックを作る
 *
 * Opus の既定フレームは 20 ms。AAC-LC は 1024 サンプルを 1 フレームとするため、
 * サンプルレートからマイクロ秒に換算する。実際の WebCodecs の出力に duration が
 * あればそちらを優先する。
 */
export function resolveLocmafAudioDefaultDuration(
  codec: AudioCodecType,
  sampleRate: number,
): number {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error(`invalid sampleRate: expected a finite number > 0, got ${sampleRate}`);
  }
  switch (codec) {
    case "opus":
      return 20_000;
    case "aac":
      return Math.max(1, Math.round((1_024 * 1_000_000) / sampleRate));
    default: {
      const exhaustive: never = codec;
      throw new Error(`unsupported audio codec for LOCMAF: ${String(exhaustive)}`);
    }
  }
}

/**
 * 1 track の LOCMAF 配信状態
 *
 * GroupState は Group 内の直前の Object の effective 値と delta の基準を持ち、
 * timing は sequence number と decode time を持つ。どちらも track 内で引き継ぎ、
 * Object の送信に成功した時点で次の状態へ進める。
 */
export interface LocmafTrackPublishState {
  /** 対象 track の CMAF Header 情報 */
  readonly trackInfo: CmafTrackInfo;
  /** duration が null のときのフォールバック (track timescale 単位) */
  readonly defaultDuration: number;
  /** Group 内の LOCMAF 参照状態。Object ごとに次の状態へ置き換える */
  groupState: GroupState;
  /** sample 時刻と sequence number の状態。Object ごとに次の状態へ置き換える */
  timing: LocmafSampleTimingState;
}

/**
 * LOCMAF 配信の track ごとの状態
 */
export interface LocmafPublishState {
  /** 音声 track の状態。音声を配信しない場合は null */
  readonly audio: LocmafTrackPublishState | null;
  /** 映像 track の状態。映像を配信しない場合は null */
  readonly video: LocmafTrackPublishState | null;
}

/**
 * 新しい LOCMAF の sample 時刻状態を作る
 *
 * `originTimestamp` を 0 で始めるのが要点である。`createLocmafSampleTimingState()` の
 * ように null で始めると、最初の sample の timestamp が track ごとの原点になり、
 * 音声と映像の開始位置の差 (A/V の基準のずれ) が失われる。ここでは呼び出し側が
 * 配信共通の原点を引いたタイムライン上の timestamp を渡すため、その原点 (0) を
 * presentation time の基準として保持する。これにより最初の sample の
 * presentation time が共通タイムライン上の位置になり、tfdt と CTO に A/V の
 * 開始位置の差が残る。
 */
function createLocmafTimelineTimingState(): LocmafSampleTimingState {
  return { originTimestamp: 0, nextDecodeTime: 0, sequenceNumber: 0 };
}

/**
 * 1 track の LOCMAF 配信状態を作る
 *
 * 配信を始めるときに track ごとに 1 つ作る。停止後に再開するときは作り直す。
 */
export function createLocmafTrackPublishState(
  trackInfo: CmafTrackInfo,
  defaultDuration: number,
): LocmafTrackPublishState {
  return {
    trackInfo,
    defaultDuration,
    groupState: new GroupState(),
    timing: createLocmafTimelineTimingState(),
  };
}

/**
 * LOCMAF の catalog を組み立てる
 *
 * 音声 / 映像 track の CMAF Header を track ごとに 1 つ作り、initDataList に inline の
 * Base64 で載せる。track の initRef はその initDataList の id を指す
 * (draft-einarsson-moq-locmaf-02 §5 / §6、draft-ietf-moq-cmsf-02 §3.1)。
 * CMAF Header は track_ID 1、timescale 1,000,000 とする。映像は resolvedVideo の
 * codec / width / height、音声は encoder config の codec / sampleRate / channels を使う
 * (framerate は CMAF Header ではなく duration のフォールバックに使う)。
 *
 * `tracks` は呼び出し側が LOC と同じその他の track フィールド (latency / grouping /
 * authInfo など) を載せて組み立てたものを渡す。音声 / 映像のどちらか一方だけでもよい。
 *
 * H.265 の映像では videoInit に hvcC と hvcC から導出した codec 文字列を渡す。渡した
 * 場合は catalog の映像 track の codec をその codec 文字列に揃え、CMAF Header の hvcC を
 * 書く。videoInit を渡さない H.265 の映像は CMAF Header を作れず CmafError になる。
 */
export function createLocmafCatalog(options: {
  readonly tracks: CmsfCatalogTrack[];
  readonly audio: ResolvedAudioPublishSettings | null;
  readonly video: ResolvedVideoPublishSettings | null;
  readonly generatedAt: number;
  readonly videoInit?: LocmafVideoInit;
}): {
  readonly catalog: CmsfCatalog;
  readonly state: LocmafPublishState;
} {
  const initDataList: InitDataEntry[] = [];
  // H.265 の codec 文字列は hvcC から導出した値を使う。設定由来の codec 文字列は
  // encoder へ渡す値であり、実際の hvcC と一致しない場合があるため、catalog の
  // track 宣言も hvcC 由来の値に揃える。
  const videoInit = options.videoInit;
  const tracks: CmsfCatalogTrack[] =
    videoInit === undefined
      ? options.tracks
      : options.tracks.map((track): CmsfCatalogTrack => {
          if (track.role !== "video") {
            return track;
          }
          return { ...track, codec: videoInit.codecString };
        });
  let audioState: LocmafTrackPublishState | null = null;
  if (options.audio !== null) {
    const audio = options.audio;
    // resolvedAudio.codecString は getAudioEncoderConfig が返した codec 文字列であり、
    // Catalog の codec と AudioEncoder の configure に使う値と同じである
    const header = buildCmafHeader({
      trackId: LOCMAF_TRACK_ID,
      timescale: LOCMAF_TRACK_TIMESCALE,
      track: {
        kind: "audio",
        codec: audio.codecString,
        sampleRate: audio.sampleRate,
        channelCount: audio.channels,
      },
    });
    initDataList.push({
      id: LOCMAF_INIT_AUDIO,
      type: "inline",
      data: encodeInlineInitData(header.bytes),
    });
    audioState = createLocmafTrackPublishState(
      header.trackInfo,
      resolveLocmafAudioDefaultDuration(audio.codec, audio.sampleRate),
    );
  }

  let videoState: LocmafTrackPublishState | null = null;
  if (options.video !== null) {
    const video = options.video;
    // H.265 では hvcC から導出した codec 文字列と hvcC を渡す。それ以外の codec は
    // resolvedVideo.codecString をそのまま使う。
    const videoCodecString = options.videoInit?.codecString ?? video.codecString;
    const header = buildCmafHeader({
      trackId: LOCMAF_TRACK_ID,
      timescale: LOCMAF_TRACK_TIMESCALE,
      track: {
        kind: "video",
        codec: videoCodecString,
        width: video.width,
        height: video.height,
        ...(options.videoInit === undefined ? {} : { description: options.videoInit.description }),
      },
    });
    initDataList.push({
      id: LOCMAF_INIT_VIDEO,
      type: "inline",
      data: encodeInlineInitData(header.bytes),
    });
    videoState = createLocmafTrackPublishState(
      header.trackInfo,
      resolveLocmafVideoDefaultDuration(video.framerate),
    );
  }

  const catalog: CmsfCatalog = {
    version: MSF_VERSION,
    generatedAt: options.generatedAt,
    tracks,
    initDataList,
  };
  return { catalog, state: { audio: audioState, video: videoState } };
}

/**
 * 1 sample を LOCMAF Object payload にする
 *
 * Group の先頭 Object なら full header、それ以外は delta header で符号化する。
 * timestamp と duration は track の timescale (1,000,000) 単位で渡す。state は
 * 変更せず、成功時の次の状態を返す (失敗した場合は呼び出し側の状態が変わらない)。
 *
 * @param state - 現在の track 状態
 * @param sample - WebCodecs の出力 1 sample
 * @param atGroupStart - この sample が MOQT Group の先頭 Object か
 */
export function encodeLocmafTrackSample(
  state: LocmafTrackPublishState,
  sample: LocmafSampleInput,
  atGroupStart: boolean,
): {
  readonly payload: Uint8Array;
  readonly nextGroupState: GroupState;
  readonly nextTiming: LocmafSampleTimingState;
} {
  const built = buildLocmafChunkFromSample(sample, state.timing, {
    trackInfo: state.trackInfo,
    defaultDuration: state.defaultDuration,
  });
  const encoded = atGroupStart
    ? encodeFullObject(built.chunk, state.groupState, state.trackInfo)
    : encodeDeltaObject(built.chunk, state.groupState, state.trackInfo);
  return {
    payload: encodeObject(encoded.object),
    nextGroupState: encoded.nextState,
    nextTiming: built.nextState,
  };
}

/**
 * 壁時計のマイクロ秒から、配信共通の原点を引いた LOCMAF のタイムライン時刻を求める
 *
 * LOCMAF の chunk は track の timescale (1,000,000) 単位の presentation time を持つ。
 * 音声と映像で共通の壁時計を基準にし、配信開始時に決めた共通の原点を引くことで、
 * 両 track の時刻を同じタイムラインに載せたまま CTO (signed 32 bit) に収まる
 * 大きさにする。負の値は原点より前の時刻を表す (音声と映像の取得開始のずれで
 * 生じ得る)。
 *
 * @param wallClockMicros - 壁時計 (Unix epoch マイクロ秒)
 * @param originMicros - 配信共通の原点 (Unix epoch マイクロ秒)
 * @throws Error 差が safe integer に収まらない場合
 */
export function resolveLocmafTimelineTimestamp(
  wallClockMicros: bigint,
  originMicros: bigint,
): number {
  const relative = wallClockMicros - originMicros;
  if (relative < BigInt(Number.MIN_SAFE_INTEGER) || relative > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(
      `LOCMAF timeline timestamp out of range: wallClockMicros=${wallClockMicros}, originMicros=${originMicros}`,
    );
  }
  return Number(relative);
}
