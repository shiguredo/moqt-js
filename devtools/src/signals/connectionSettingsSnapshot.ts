import type {
  AudioCodecType,
  AudioDelivery,
  AudioSourceType,
  CodecType,
  DevtoolsMode,
  PublisherPackaging,
  VideoSourceType,
} from "../types";
import { maskC4mValue } from "../utils/c4m";
import { selectedCustomNamespaces } from "../utils/customTracks";
import type { AuthorizationTokenAliasTypeUi } from "./connectionSettings";
import * as settings from "./connectionSettings";

/**
 * 接続設定のスナップショット
 *
 * 接続設定の signal は接続と URL への書き出し (`buildQueryParams`) が使うほか、
 * デバッグパネルの「Copy for LLM」も設定の一覧をテキストにする。同じ一覧を
 * 2 箇所で手書きすると、設定を足したときにどちらかへ足し忘れる。
 * テキスト用の一覧はこの 1 箇所にまとめる。
 *
 * 認可トークンの値は入れない。コピーしたテキストは外部 (LLM など) へ渡す前提のため、
 * Token Value と `cat` パラメータの Base64 は載せず、設定されているかどうかと種別だけを持つ。
 * MOQT URI と URI Fragment の中の `cat` パラメータの値は伏せ字にする
 * (`utils/c4m.ts` の `maskC4mValue`)。
 */
export interface ConnectionSettingsSnapshot {
  /** MOQT URI。`cat` パラメータの値 (Base64 encoded C4M token) は伏せ字にして入る */
  url: string;
  /** URI Fragment (type:value)。画面の URI Fragment 欄と同じ値で、`cat` パラメータの値は伏せ字にして入る */
  fragment: string;
  /** 表示モード。既定は both */
  mode: DevtoolsMode;
  /** Custom は共通の名前空間を使わず、配信先と購読先を種類ごとに出す。 */
  namespace: string | ReturnType<typeof selectedCustomNamespaces>;
  /** 映像トラック名。catalog の映像トラックの名前になる */
  videoTrackName: string;
  /** 音声トラック名。catalog の音声トラックの名前になる (既定は audio) */
  audioTrackName: string;
  /** Event Timeline の GZIP 圧縮を有効にするか */
  eventTimelineCompression: boolean;
  codec: CodecType;
  /** Publisher がメディアトラックを送るときの Object packaging。既定は loc */
  packaging: PublisherPackaging;
  videoSource: VideoSourceType;
  /** 選んだカメラの deviceId。既定は空文字列 (ブラウザが選ぶ) */
  cameraDeviceId: string;
  resolution: string;
  framerateFps: number;
  /** ビットレート (bps) */
  bitrateBps: number;
  /** キーフレーム間隔 (秒) */
  keyframeIntervalSeconds: number;
  /** リレーへ要求するキャッシュ時間 (ms) */
  maxCacheDurationMs: number;
  audioSource: AudioSourceType;
  audioDelivery: AudioDelivery;
  /** 音声 Object を 1 つにつき何回送るか (1 か 2)。2 のときは経路の損失に備えて 2 回送る */
  audioRedundancy: number;
  audioCodec: AudioCodecType;
  /** 音声のビットレート (bps) */
  audioBitrateBps: number;
  /** 音声のサンプルレート (Hz) */
  audioSampleRateHz: number;
  /** 音声のチャンネル数 */
  audioChannels: number;
  /** 選んだ音声入力の deviceId。既定は空文字列 */
  microphoneDeviceId: string;
  /** 選んだ音声出力の deviceId。既定は空文字列 (音声の再生は購読側で切り替える) */
  audioOutputDeviceId: string;
  audioEchoCancellation: boolean;
  audioNoiseSuppression: boolean;
  audioAutoGainControl: boolean;
  /** 目標遅延 (ms)。未指定は null (指定が無いことを 0 と区別する) */
  targetLatencyMs: number | null;
  /** renderGroup。未指定は null */
  renderGroup: number | null;
  /** Catalog の購読がタイムアウトするまで (ms) */
  catalogSubscriptionTimeoutMs: number;
  /** Certificate Hash (Base64)。未設定は空文字列。証明書の公開情報のため伏せない */
  certificateHash: string;
  /** 認可トークンを送るかどうか。値そのものは持たない */
  authorizationTokenConfigured: boolean;
  /** Token Type (10 進文字列) */
  authorizationTokenType: string;
  /** SETUP での Alias Type。useValue または register */
  authorizationTokenAliasType: AuthorizationTokenAliasTypeUi;
  /** REGISTER のときに使う Token Alias (10 進文字列) */
  authorizationTokenAlias: string;
  /** `cat` パラメータからトークンを取り込んだかどうか。値そのものは持たない */
  authorizationTokenFromC4m: boolean;
  /** 符号化を Dedicated Worker で行うかどうか */
  useDedicatedWorker: boolean;
  /** jitter buffer を有効にするかどうか */
  jitterBufferEnabled: boolean;
  /** 復号前の再生遅延 (ms)。0 は追加遅延なし */
  preDecodeDelayMs: number;
  /** 購読の開始時に音声の再生を有効にするかどうか */
  playAudioEnabled: boolean;
}

/** 現在の接続設定をスナップショットへ変換する */
export function buildConnectionSettingsSnapshot(): ConnectionSettingsSnapshot {
  return {
    // MOQT URI と URI Fragment のどちらにも `cat` パラメータで認可トークンを書けるため、
    // テキストへ出す値の時点で伏せる。URI Fragment は画面と同じ表示値を使う
    // (候補の fragment がすべて同一のときは、その値が画面と接続の実効値になる)
    url: maskC4mValue(settings.url.value),
    fragment: maskC4mValue(settings.uriFragmentDisplayValue.value),
    mode: settings.mode.value,
    namespace:
      settings.mode.value === "custom"
        ? selectedCustomNamespaces(
            settings.customTrackSelection.value.tracks,
            settings.customTrackSelection.value.fixedNamespace,
          )
        : settings.namespace.value,
    videoTrackName: settings.videoTrackName.value,
    audioTrackName: settings.audioTrackName.value,
    eventTimelineCompression: settings.eventTimelineCompression.value,
    codec: settings.codec.value,
    packaging: settings.packaging.value,
    videoSource: settings.videoSource.value,
    cameraDeviceId: settings.selectedCameraDeviceId.value,
    resolution: settings.resolution.value,
    framerateFps: settings.framerate.value,
    bitrateBps: settings.bitrate.value,
    keyframeIntervalSeconds: settings.keyframeInterval.value,
    maxCacheDurationMs: settings.maxCacheDuration.value,
    audioSource: settings.audioSource.value,
    audioDelivery: settings.audioDelivery.value,
    audioRedundancy: settings.audioRedundancy.value,
    audioCodec: settings.audioCodec.value,
    audioBitrateBps: settings.audioBitrate.value,
    audioSampleRateHz: settings.audioSampleRate.value,
    audioChannels: settings.audioChannels.value,
    microphoneDeviceId: settings.selectedMicrophoneDeviceId.value,
    audioOutputDeviceId: settings.selectedAudioOutputDeviceId.value,
    audioEchoCancellation: settings.audioEchoCancellation.value,
    audioNoiseSuppression: settings.audioNoiseSuppression.value,
    audioAutoGainControl: settings.audioAutoGainControl.value,
    targetLatencyMs: settings.targetLatency.value,
    renderGroup: settings.renderGroup.value,
    catalogSubscriptionTimeoutMs: settings.catalogSubscriptionTimeout.value,
    certificateHash: settings.certificateHash.value,
    authorizationTokenConfigured:
      settings.authorizationTokenValue.value.length > 0 ||
      settings.authorizationTokenBase64.value.length > 0,
    authorizationTokenType: settings.authorizationTokenType.value,
    authorizationTokenAliasType: settings.authorizationTokenAliasType.value,
    authorizationTokenAlias: settings.authorizationTokenAlias.value,
    authorizationTokenFromC4m: settings.authorizationTokenBase64.value.length > 0,
    useDedicatedWorker: settings.useDedicatedWorker.value,
    jitterBufferEnabled: settings.jitterBufferEnabled.value,
    preDecodeDelayMs: settings.preDecodeDelayMs.value,
    playAudioEnabled: settings.playAudioEnabled.value,
  };
}
