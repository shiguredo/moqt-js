/**
 * LOCMAF track を既存の購読・再生経路へ渡すための共通アダプター
 *
 * CMSF catalog の locmaf track から CMAF Header を解決し、Group ごとの
 * LocmafTrackReceiver で LOCMAF Object を sample に戻す。sample の時刻・key/delta・
 * CENC の per-sample 情報は LocmafFrame として返す。
 *
 * 呼び出し側は、Group と Object の順序を既存の順序器で確定した後、復号の入口で
 * `receiveObject` を呼ぶ。LOCMAF Object の Properties は変更しない。Group 先頭の
 * Object ID 0 をキーフレームとして扱う既存のフォールバックは、LOCMAF の出版側が
 * Group をキーフレームで開始する構成と一致する。
 *
 * 保護された track は ClearKey の cenc scheme だけを扱う。鍵はテキスト入力ではなく
 * KID から content key へのマップとして受け取り、鍵の値をログや例外に含めない。
 */

import {
  parseCmafPlaybackHeader,
  type CmafPlaybackCodec,
  type CmafPlaybackProtection,
} from "../cmaf";
import {
  clearKeyIdToHex,
  decryptCencSample,
  importCencKey,
  normalizeClearKeyId,
  normalizeClearKeyMap,
  type ClearKeyMap,
} from "../cenc";
import {
  CMSF_CLEARKEY_SYSTEM_ID,
  resolveCmsfInlineInitData,
  resolveCmsfTrackContentProtections,
  type CmsfCatalog,
  type CmsfCatalogTrack,
  type CmsfContentProtection,
} from "../cmsf";
import type { MoqtObject } from "../dataStream";
import {
  LocmafMissingReferenceError,
  LocmafTrackReceiver,
  type CmafTrackInfo,
  type LocmafReceiveResult,
} from "../locmaf";
import { parseLocmafObject } from "../locmaf/object";
import { ObjectStatus } from "../message";
import { priorObjectIdGapOf } from "../videoDecodeOrder";
import { extractLocmafFrames, type LocmafFrame } from "./locmafFrames";

/**
 * 同時に参照状態を保持する LOCMAF Group の上限
 *
 * Group ごとに LocmafTrackReceiver の delta chain の状態を保持する。Group は別々の
 * Subgroup ストリームで届くため、前の Group の遅着 Object が次の Group の後に届く
 * ことがある。直近の Group を一定数だけ保持し、それを超えた古い Group は捨てる。
 * 捨てた Group の delta Object は full header が来るまで受け入れない。
 */
const MAX_GROUP_RECEIVERS = 256;

/**
 * ClearKey の systemID を小文字 32 桁の 16 進数にしたもの
 *
 * contentProtection の照合に使う。CMSF の検証で UUID 形式が保証されているため、
 * ここでは大文字小文字と区切りの違いを吸収するだけである。
 */
const CLEARKEY_SYSTEM_ID_HEX = normalizeClearKeyId(CMSF_CLEARKEY_SYSTEM_ID);

/**
 * LOCMAF の共通メディア時刻を購読側の壁時計へ写す
 *
 * LOCMAF の sample 時刻は track timescale 単位の共通メディア時刻であり、音声と映像で
 * 同じ原点を使う。CMAF Header にはその原点が載らないため、購読側で最初に観測した
 * sample の到着壁時計とメディア時刻の差を共通のオフセットにし、以後 audio と video で
 * 同じオフセットを使う。これにより相対的な A/V タイミングを保ったまま、既存の壁時計
 * TIMESTAMP を前提とする再生の時間軸へ渡せる。
 *
 * 壁時計の原点は送信側の値ではないため、経路の絶対遅延は基準の遅れに含まれない。
 * targetLatency はその上で追加の待ちとして扱われる。原点の推定方法は将来の版で
 * 変わる可能性がある。
 */
export class LocmafWallClockMapper {
  private offsetMicros: number | null = null;

  /**
   * 新しい配信や購読の開始時にオフセットを捨てる
   */
  reset(): void {
    this.offsetMicros = null;
  }

  /**
   * メディア時刻 (マイクロ秒) を購読側の壁時計 (マイクロ秒) へ写す
   *
   * WebCodecs の timestamp は整数のマイクロ秒であり、小数のまま渡すと復号器の
   * 出力で丸められて入力記録の位置と一致しなくなる (受信から表示の対応が引けず、
   * 追いつきの境界を越えたと判定できなくなる)。写した結果は整数へ丸める。
   *
   * @param mediaTimestampMicros - LOCMAF sample の presentation time (マイクロ秒)
   * @param arrivalWallClockMicros - その sample を含む Object の到着壁時計 (マイクロ秒)
   * @returns 再生の時間軸へ渡す壁時計のタイムスタンプ (マイクロ秒)
   */
  toWallClockMicros(mediaTimestampMicros: number, arrivalWallClockMicros: number): number {
    this.offsetMicros ??= arrivalWallClockMicros - mediaTimestampMicros;
    return Math.round(mediaTimestampMicros + this.offsetMicros);
  }
}

/**
 * 映像 track の sample entry と catalog の codec 文字列が対応するか判定する
 *
 * 対応関係は WebCodecs の codec 文字列と ISO BMFF の sample entry の結び付きに従う。
 * VP8 は catalog の登録名 `vp8` と sample entry の `vp08` の両方を受理し、Opus は
 * 大文字小文字を区別しない。
 */
function catalogCodecMatches(sampleEntryType: string, codec: string): boolean {
  switch (sampleEntryType) {
    case "avc1":
    case "avc3":
      return codec.startsWith(sampleEntryType);
    case "hvc1":
    case "hev1":
    case "av01":
      return codec.startsWith(sampleEntryType);
    case "vp08":
      return codec === "vp8" || codec === "vp08" || codec.startsWith("vp08.");
    case "vp09":
      return codec === "vp09" || codec.startsWith("vp09.");
    case "Opus":
      return codec.slice(0, 4).toLowerCase() === "opus";
    case "mp4a":
      return codec === "mp4a" || codec.startsWith("mp4a.");
    default:
      return false;
  }
}

/**
 * 保護された LOCMAF track の ClearKey を解決し、復号用の鍵を import する
 *
 * draft-ietf-moq-cmsf-02 §5.2.2 / §5.3 / §5.4 に従い、CMAF Header の tenc が保護を示すときは
 * catalog の contentProtectionRefIDs に ClearKey の entry があり、tenc.default_KID が
 * その defaultKID に含まれていなければならない。cenc scheme だけを扱い、鍵は
 * clearKeys の KID から探す。鍵が見つからない場合は接続前にエラーにする。
 *
 * @param catalog - track を含む CMSF catalog
 * @param track - 対象 track
 * @param protection - CMAF Header から解析した保護情報。暗号化されていない場合は undefined
 * @param clearKeys - KID から content key へのマップ
 * @returns 保護された track の復号鍵。保護されていない track は null
 * @throws Error 保護の有無が catalog と CMAF Header で食い違う、cenc 以外の scheme、
 *   ClearKey 以外の DRM、tenc.default_KID と catalog の不一致、鍵の欠落があるとき
 */
export async function resolveLocmafClearKey(
  catalog: CmsfCatalog,
  track: CmsfCatalogTrack,
  protection: CmafPlaybackProtection | undefined,
  clearKeys: ClearKeyMap | undefined,
): Promise<CryptoKey | null> {
  const contentProtections: readonly CmsfContentProtection[] = resolveCmsfTrackContentProtections(
    catalog,
    track,
  );
  const headerProtected = protection?.defaultIsProtected === true;

  if (!headerProtected) {
    if (contentProtections.length > 0) {
      throw new Error(
        `invalid LOCMAF track '${track.name}': catalog contentProtectionRefIDs signals protection, but the CMAF Header tenc is not protected`,
      );
    }
    return null;
  }
  if (protection === undefined) {
    // headerProtected は protection が存在するときだけ true になるため到達しないが、
    // 型の絞り込みのために明示する
    throw new Error(
      `invalid LOCMAF track '${track.name}': CMAF Header is protected without tenc defaults`,
    );
  }
  if (contentProtections.length === 0) {
    throw new Error(
      `invalid LOCMAF track '${track.name}': a protected CMAF Header requires contentProtectionRefIDs in the CMSF catalog`,
    );
  }
  for (const entry of contentProtections) {
    if (entry.scheme !== protection.schemeType) {
      throw new Error(
        `invalid LOCMAF track '${track.name}': contentProtection scheme '${entry.scheme}' does not match CMAF Header scheme '${protection.schemeType}'`,
      );
    }
  }
  if (protection.schemeType !== "cenc") {
    throw new Error(
      `unsupported LOCMAF protection scheme '${protection.schemeType}' for track '${track.name}': ClearKey cenc is supported`,
    );
  }

  const clearKeyProtections = contentProtections.filter(
    (entry) => normalizeClearKeyId(entry.drmSystem.systemID) === CLEARKEY_SYSTEM_ID_HEX,
  );
  if (clearKeyProtections.length === 0) {
    throw new Error(
      `unsupported LOCMAF content protection for track '${track.name}': ClearKey is required`,
    );
  }
  const keyId = clearKeyIdToHex(protection.defaultKID);
  const keyIdMatches = clearKeyProtections.some((entry) =>
    entry.defaultKID.some((catalogKeyId) => normalizeClearKeyId(catalogKeyId) === keyId),
  );
  if (!keyIdMatches) {
    throw new Error(
      `invalid LOCMAF track '${track.name}': tenc.default_KID ${keyId} is not listed in the ClearKey contentProtection`,
    );
  }

  const rawKey = normalizeClearKeyMap(clearKeys).get(keyId);
  if (rawKey === undefined) {
    throw new Error(`LOCMAF track '${track.name}' requires a ClearKey for KID ${keyId}`);
  }
  return importCencKey(rawKey);
}

/**
 * LOCMAF の track 再生に必要な入力
 */
export interface LocmafTrackPlaybackOptions {
  /**
   * KID から content key へのマップ
   *
   * KID は 32 桁の 16 進数または UUID、鍵は 32 桁の 16 進数で指定する。
   * 値をログや例外に含めない。
   */
  readonly clearKeys?: ClearKeyMap;
}

/**
 * `receiveObject` が返す受理結果
 *
 * `frames` は、この呼び出しで sample を抽出できなかった場合に空になる。sample を抽出しない
 * Object だけでなく、無視した重複・遅着でも空になる。キャッシュヒットではキャッシュ済みの
 * frames を返す。
 * `rawBoxesAccepted` は、`frames` とは別に、この呼び出しで rawBoxes Object を
 * 新たに受理したかどうかを表す。キャッシュヒットや受理しなかった Object では false になる。
 */
export interface LocmafReceiveObjectResult {
  /**
   * 抽出した sample。sample を抽出しない Object や受理しない Object では空配列。
   * キャッシュヒットではキャッシュ済みの配列を返す。
   */
  readonly frames: readonly LocmafFrame[];
  /**
   * この呼び出しで rawBoxes Object を新たに受理したか
   *
   * 同じ Object に対する 2 回目以降の呼び出し (キャッシュヒット) と、重複・遅着として
   * 無視した Object では false。rawBoxes からの sample 抽出に対応するかは呼び出し側が
   * 判断する。
   */
  readonly rawBoxesAccepted: boolean;
}

/**
 * 1 つの LOCMAF track を既存の購読・再生経路へ渡すアダプター
 *
 * 呼び出し側は既存の順序器を通した Object を復号の入口で `receiveObject` へ渡し、
 * 返った `frames` を `dataForFrame` で平文にして復号器へ渡す。
 */
export class LocmafTrackPlayback {
  readonly trackInfo: CmafTrackInfo;
  readonly codec: CmafPlaybackCodec;
  readonly protection: CmafPlaybackProtection | undefined;
  /** CENC の復号が必要な track か */
  readonly isEncrypted: boolean;

  private readonly trackName: string;
  private readonly cryptoKey: CryptoKey | null;
  private readonly receivers = new Map<bigint, LocmafTrackReceiver>();
  /**
   * Group ごとの、最後に receiveObject へ渡した Object の位置
   *
   * delta header は直前の Object の参照状態から差分を適用する。Group 内で Object が
   * 欠けたまま次へ進むと、参照状態が実際のストリームとずれて後続の解析が失敗する。
   * 位置の連続性を検査するために保持する。
   */
  private readonly lastObjectIds = new Map<bigint, bigint>();
  private readonly framesByObject = new WeakMap<MoqtObject, readonly LocmafFrame[]>();

  /**
   * CMSF catalog と locmaf track から再生アダプターを作る
   *
   * @param catalog - track と initDataList を持つ CMSF catalog
   * @param track - 再生する locmaf track
   * @param options - ClearKey の鍵
   * @returns 初期化済みのアダプター
   * @throws Error packaging / role / codec が不正、CMAF Header が不正、
   *   ClearKey の保護情報と鍵が不足しているとき
   */
  static async create(
    catalog: CmsfCatalog,
    track: CmsfCatalogTrack,
    options: LocmafTrackPlaybackOptions = {},
  ): Promise<LocmafTrackPlayback> {
    if (track.packaging !== "locmaf") {
      throw new Error(
        `LOCMAF playback requires a locmaf track, got '${track.packaging}' for track '${track.name}'`,
      );
    }
    if (track.role !== "video" && track.role !== "audio") {
      throw new Error(
        `LOCMAF playback requires a video or audio track, got role '${String(track.role)}' for track '${track.name}'`,
      );
    }
    const initRef = track.initRef;
    if (initRef === undefined || initRef.length === 0) {
      throw new Error(`LOCMAF track '${track.name}' requires initRef`);
    }
    const codec = track.codec;
    if (codec === undefined || codec.length === 0) {
      throw new Error(`LOCMAF track '${track.name}' requires a codec`);
    }

    const headerBytes = resolveCmsfInlineInitData(catalog, initRef);
    const header = parseCmafPlaybackHeader(headerBytes);
    const isVideo = track.role === "video";
    if (header.trackInfo.isVideo !== isVideo) {
      throw new Error(
        `invalid LOCMAF track '${track.name}': catalog role '${track.role}' does not match the CMAF Header track kind`,
      );
    }
    if (!catalogCodecMatches(header.codec.sampleEntryType, codec)) {
      throw new Error(
        `invalid LOCMAF track '${track.name}': CMAF Header sample entry '${header.codec.sampleEntryType}' does not match catalog codec '${codec}'`,
      );
    }

    const cryptoKey = await resolveLocmafClearKey(
      catalog,
      track,
      header.protection,
      options.clearKeys,
    );
    return new LocmafTrackPlayback(track.name, header, cryptoKey);
  }

  private constructor(
    trackName: string,
    header: {
      readonly trackInfo: CmafTrackInfo;
      readonly codec: CmafPlaybackCodec;
      readonly protection?: CmafPlaybackProtection;
    },
    cryptoKey: CryptoKey | null,
  ) {
    this.trackName = trackName;
    this.trackInfo = header.trackInfo;
    this.codec = header.codec;
    this.protection = header.protection;
    this.cryptoKey = cryptoKey;
    this.isEncrypted = cryptoKey !== null;
  }

  /**
   * 受信した LOCMAF Object を sample に戻す
   *
   * Group の参照状態は呼び出し側が保証する Object の到着順に進む。同じ Object の実体に
   * 対して 2 回呼ばれた場合は、解析を繰り返さずキャッシュした同じフレーム配列を返す。
   * Object 自体は変更しない。
   * `frames` は、rawBoxes や event-only の Object のようにこの処理で sample を抽出しない
   * Object では空配列になる。rawBoxes は ISO BMFF box の列を運ぶが、このクラスは box を
   * 解析して sample を取り出さない (draft-einarsson-moq-locmaf-02 §8.4 / §9 / §9.4)。
   * 仕様の節番号と要件は将来の版で変わり得る。
   * rawBoxes を新たに受理した場合は、`frames` とは別に `rawBoxesAccepted` を true にする。
   * この判別は `LocmafTrackReceiver.receive` が成功した結果の `object.kind` で行い、
   * rawBoxes の追加の解析は行わない。例外は投げず、受理結果を戻り値で伝える。
   *
   * 参照状態のない Group で delta header を受けた場合は
   * LocmafMissingReferenceError を throw し、Group の状態を破棄する。呼び出し側は
   * 次の full header または rawBoxes まで待てばよい。Group 内で直前の Object から
   * Object ID が連続しない delta header も同じく LocmafMissingReferenceError を throw し、
   * 参照状態を破棄する (Prior Object ID Gap が示す非存在の範囲は連続として扱う)。
   * その他の解析失敗も Group の状態を破棄して throw する。
   *
   * @param object - 順序の確定した LOCMAF Object
   * @returns sample 情報と、この呼び出しで新たに受理した rawBoxes Object の有無
   * @throws Error LOCMAF Object の解析に失敗したとき
   */
  receiveObject(object: MoqtObject): LocmafReceiveObjectResult {
    const cached = this.framesByObject.get(object);
    if (cached !== undefined) {
      // キャッシュヒットは新しい受理ではない。rawBoxes を再度通知しない
      return { frames: cached, rawBoxesAccepted: false };
    }

    let frames: readonly LocmafFrame[] = [];
    let rawBoxesAccepted = false;
    if (object.status === ObjectStatus.NORMAL && object.payload.byteLength > 0) {
      const previousObjectId = this.lastObjectIds.get(object.groupId);
      if (previousObjectId !== undefined && this.receivers.has(object.groupId)) {
        if (object.objectId <= previousObjectId) {
          // 重複または遅着した Object は参照状態を進めない。キャッシュ済みなら
          // 先頭で返しているため、ここへ来るのは別の Object である。
          return { frames: [], rawBoxesAccepted: false };
        }
        if (!this.isReferenceEstablishingObject(object.payload)) {
          const expectedObjectId = previousObjectId + 1n + priorObjectIdGapOf(object.properties);
          if (object.objectId > expectedObjectId) {
            // 間の Object が届いていないため、この delta は適用しない。Group の
            // 参照状態を捨てて、次の full header または rawBoxes まで待つ。
            this.receivers.delete(object.groupId);
            this.lastObjectIds.delete(object.groupId);
            throw new LocmafMissingReferenceError(
              `LOCMAF delta object ${object.objectId} in group ${object.groupId} is not continuous with object ${previousObjectId}`,
            );
          }
        }
      }
      this.lastObjectIds.set(object.groupId, object.objectId);
      const receiver = this.receiverFor(object.groupId);
      let received: LocmafReceiveResult;
      try {
        received = receiver.receive(object.payload);
      } catch (error) {
        // spec は失敗した Object の後で状態を破棄し、次の full header / rawBoxes まで
        // delta を受け入れないことを求める。Group の状態を消して次に備える。
        this.receivers.delete(object.groupId);
        this.lastObjectIds.delete(object.groupId);
        throw error;
      }
      if (received.chunk !== null) {
        frames = extractLocmafFrames(received.chunk, this.trackInfo);
      } else {
        // chunk を持たない受理結果は rawBoxes だけである (draft-einarsson-moq-locmaf-02 §9.4)。
        // ここでは追加の解析をせず、新たに受理したことだけを再生処理へ伝える
        rawBoxesAccepted = received.object.kind === "rawBoxes";
      }
    } else if (this.receivers.has(object.groupId)) {
      // sample を持たない Object も位置の連続性には影響する。参照状態は変えない
      this.lastObjectIds.set(object.groupId, object.objectId);
    }
    this.framesByObject.set(object, frames);
    return { frames, rawBoxesAccepted };
  }

  /**
   * Object が Group の参照状態を確立し直すものかを返す
   *
   * full header と rawBoxes は直前の Object の状態に依存せず、Group の参照状態を
   * 置き換える。delta header だけが直前の Object からの連続性を必要とする。
   * 解析できない Object は receiver にエラーを出させるため true を返す。
   */
  private isReferenceEstablishingObject(payload: Uint8Array): boolean {
    try {
      const object = parseLocmafObject(payload);
      return object.kind === "rawBoxes" || object.header.kind === "full";
    } catch {
      return true;
    }
  }

  /**
   * sample の平文データを返す
   *
   * 保護された track では CENC の per-sample IV と subsample map で復号する。鍵は
   * track の作成時に tenc.default_KID で解決済みである。平文の track では入力の
   * sample data をそのまま返す。
   *
   * @param frame - extractLocmafFrames が作った sample
   * @returns 復号器へ渡す平文データ
   * @throws Error 保護された track で CENC metadata、IV、鍵が不足するとき
   */
  async dataForFrame(frame: LocmafFrame): Promise<Uint8Array> {
    if (!this.isEncrypted) {
      return frame.data;
    }
    const protection = this.protection;
    const cryptoKey = this.cryptoKey;
    if (protection === undefined || cryptoKey === null) {
      throw new Error(`LOCMAF track '${this.trackName}' is encrypted but has no ClearKey`);
    }
    const cenc = frame.cenc;
    if (cenc === undefined) {
      throw new Error(
        `invalid LOCMAF track '${this.trackName}': protected sample is missing CENC metadata`,
      );
    }
    if (cenc.iv === undefined) {
      throw new Error(
        `invalid LOCMAF track '${this.trackName}': protected sample is missing a per-sample IV`,
      );
    }
    if (cenc.perSampleIvSize !== protection.defaultPerSampleIvSize) {
      throw new Error(
        `invalid LOCMAF track '${this.trackName}': sample per-sample IV size ${cenc.perSampleIvSize} does not match tenc default ${protection.defaultPerSampleIvSize}`,
      );
    }
    return decryptCencSample(cryptoKey, frame.data, cenc.iv, cenc.subsamples);
  }

  /**
   * Group の LOCMAF 参照状態を取得する
   *
   * 存在しない Group は新しい LocmafTrackReceiver を作る。保持数が上限を超えたら
   * 最も古い Group の状態を捨てる。
   */
  private receiverFor(groupId: bigint): LocmafTrackReceiver {
    const existing = this.receivers.get(groupId);
    if (existing !== undefined) {
      // 直近に使った Group を新しい側へ移し、古い Group から捨てる
      this.receivers.delete(groupId);
      this.receivers.set(groupId, existing);
      return existing;
    }
    const receiver = new LocmafTrackReceiver(this.trackInfo);
    this.receivers.set(groupId, receiver);
    if (this.receivers.size > MAX_GROUP_RECEIVERS) {
      const oldest = this.receivers.keys().next();
      if (!oldest.done) {
        this.receivers.delete(oldest.value);
        this.lastObjectIds.delete(oldest.value);
      }
    }
    return receiver;
  }
}
