/**
 * LOCMAF Publisher の映像 / 音声サンプルを LOCMAF Object payload にする
 *
 * WebCodecs の出力 1 サンプルを CMAF の effective chunk にし、Group の先頭なら
 * full Object、それ以外なら delta Object としてエンコードする。Group の割り当て
 * (MOQT の Group ID / Object ID) は呼び出し側が行い、このモジュールは LOCMAF の
 * 時刻状態と GroupState だけを持つ。
 */

import { LOCMAF } from "moqt-js";
import type {
  CmafTrackInfo,
  LocmafSampleCencInput,
  LocmafSampleInput,
  LocmafSampleTimingState,
} from "../../../src/locmaf/index.ts";
import type { GroupState } from "../../../src/locmaf/state.ts";
import { encryptCencSample, type CencSubsample } from "../../../src/cenc/index.ts";
import type { AudioCodecType } from "../types";

/**
 * track ごとの LOCMAF エンコード状態
 *
 * GroupState は前の Object の effective 値と delta の基準を持ち、timing は
 * sequence number と decode time を持つ。どちらも track 内で引き継ぐ。
 */
export interface LocmafMediaEncoderState {
  readonly groupState: GroupState;
  readonly timing: LocmafSampleTimingState;
}

/**
 * 新しい LOCMAF エンコード状態を作る
 *
 * 配信を始めるときに track ごとに 1 つ作る。停止後に再開するときは作り直す。
 */
export function createLocmafMediaEncoderState(): LocmafMediaEncoderState {
  return {
    groupState: new LOCMAF.GroupState(),
    timing: LOCMAF.createLocmafSampleTimingState(),
  };
}

/**
 * LOCMAF サンプルを作るための track 設定
 */
export interface LocmafMediaSampleOptions {
  /** 対象 track の CMAF Header 情報 */
  trackInfo: CmafTrackInfo;
  /** duration が null のときのフォールバック (track timescale 単位) */
  defaultDuration: number;
}

/**
 * LOCMAF Object payload と次の状態
 */
export interface LocmafMediaSampleResult {
  /** 送信する LOCMAF Object payload */
  payload: Uint8Array;
  /** 次の sample に渡す状態 */
  nextState: LocmafMediaEncoderState;
}

/**
 * エンコード済みの 1 sample を LOCMAF Object payload にする
 *
 * @param state - 現在の track 状態。変更しない
 * @param sample - WebCodecs の出力 1 サンプル
 * @param options - CMAF Header 情報と duration のフォールバック
 * @param atGroupStart - この sample が MOQT Group の先頭 Object か
 * @throws LocmafError track 情報、sample、状態が不正な場合
 */
export function encodeLocmafMediaSample(
  state: LocmafMediaEncoderState,
  sample: LocmafSampleInput,
  options: LocmafMediaSampleOptions,
  atGroupStart: boolean,
): LocmafMediaSampleResult {
  const built = LOCMAF.buildLocmafChunkFromSample(sample, state.timing, {
    trackInfo: options.trackInfo,
    defaultDuration: options.defaultDuration,
  });
  const encoded = atGroupStart
    ? LOCMAF.encodeFullObject(built.chunk, state.groupState, options.trackInfo)
    : LOCMAF.encodeDeltaObject(built.chunk, state.groupState, options.trackInfo);
  return {
    payload: LOCMAF.encodeObject(encoded.object),
    nextState: {
      groupState: encoded.nextState,
      timing: built.nextState,
    },
  };
}

/**
 * 暗号化した LOCMAF の 1 sample と CENC メタデータ
 */
export interface EncryptedLocmafSample {
  /** 暗号文 */
  readonly data: Uint8Array;
  /** chunk に載せる per-sample IV */
  readonly cenc: LocmafSampleCencInput;
}

/**
 * LOCMAF の 1 sample を ClearKey (cenc) で暗号化する
 *
 * per-sample IV は 8 バイトまたは 16 バイトの乱数を生成する。呼び出し側の trackInfo の
 * tenc が指定する IV サイズと一致させる必要がある。暗号化には Web Crypto API を使い、
 * 鍵の値をエラーに含めない。`subsamples` を渡すと、その clear / protected の範囲で
 * subsample 暗号化を行い、LOCMAF chunk に載せる subsample map も返す。空の
 * `subsamples` は拒否し、full-sample 暗号化は `subsamples` を省略して表す。
 *
 * @throws subsamples が空の配列のとき
 */
export async function encryptLocmafSample(
  key: CryptoKey,
  ivSize: 8 | 16,
  data: Uint8Array,
  subsamples?: readonly CencSubsample[],
): Promise<EncryptedLocmafSample> {
  // 空の一覧を full-sample とみなすと mapper の契約と矛盾するため、明示的に拒否する。
  // full-sample 暗号化は subsamples を省略して表す
  if (subsamples !== undefined && subsamples.length === 0) {
    throw new Error("LOCMAF sample encryption requires at least one subsample");
  }
  const iv = new Uint8Array(ivSize);
  globalThis.crypto.getRandomValues(iv);
  const encrypted = await encryptCencSample(key, data, iv, subsamples);
  if (subsamples === undefined) {
    return { data: encrypted, cenc: { iv } };
  }
  return {
    data: encrypted,
    cenc: {
      iv,
      subsampleMap: {
        counts: [subsamples.length],
        bytesOfClearData: subsamples.map((subsample) => subsample.clearBytes),
        bytesOfProtectedData: subsamples.map((subsample) => subsample.protectedBytes),
      },
    },
  };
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
