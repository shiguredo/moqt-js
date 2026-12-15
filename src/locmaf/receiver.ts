/**
 * LOCMAF 購読側の track 状態
 *
 * 1 つの LOCMAF track について GroupState を保持し、MOQT Object の payload を
 * 解析して canonical CMAF chunk まで復元する。MOQT の購読、Group / Object の
 * 順序制御、復号器や MSE への接続は呼び出し側が行う。
 *
 * draft-einarsson-moq-locmaf-02 §6 / §7 / §15: 購読側は CMAF Header から得た
 * CmafTrackInfo と、full header で確立した in-group の参照状態を使って
 * delta header の chunk を再構成する。
 */

import { reconstructCanonicalChunk } from "./chunk";
import { GroupState, decodeObject } from "./state";
import { validateCmafTrackInfo } from "./track";
import type { CmafTrackInfo, LocmafChunk, LocmafObject } from "./types";

/**
 * 受信した LOCMAF Object の解析結果
 */
export interface LocmafReceiveResult {
  /** 解析した LOCMAF Object */
  readonly object: LocmafObject;
  /** 解析した chunk。rawBoxes Object の場合は null */
  readonly chunk: LocmafChunk | null;
  /**
   * canonical CMAF chunk (moof + mdat) のバイト列
   *
   * chunk が無い rawBoxes Object の場合は null。chunk がある場合は、CMAF Header と
   * 組み合わせて再生パイプラインへ渡せる正規形の chunk になる。
   */
  readonly canonicalChunk: Uint8Array | null;
}

/**
 * 1 つの LOCMAF track を購読する間の状態
 *
 * 呼び出し側は受信した Object payload を順に `receive` へ渡す。full header は
 * in-group の参照状態を確立し、delta header は直前の状態を使って解析する。
 * `receive` が throw した場合、内部の参照状態は変わらないため、その Object を
 * 捨てて次の Object を処理できる。
 */
export class LocmafTrackReceiver {
  private groupState = new GroupState();
  private readonly trackInfo: CmafTrackInfo;

  /**
   * 購読する track の CMAF Header から得た情報で receiver を作る
   *
   * @param trackInfo - CMAF Header から解決した track 情報
   * @throws LocmafError trackInfo が再構成に使えない場合
   */
  constructor(trackInfo: CmafTrackInfo) {
    validateCmafTrackInfo(trackInfo);
    this.trackInfo = trackInfo;
  }

  /**
   * LOCMAF Object payload を受け取り、chunk と canonical CMAF chunk を返す
   *
   * rawBoxes Object は chunk を持たないため、chunk と canonicalChunk を null にし、
   * in-group の参照状態を破棄する。chunk を持つ Object は、解析に成功した後で
   * 参照状態を進める。解析または再構築が失敗した場合は参照状態を変更しない。
   *
   * @param payload - MOQT Object の payload (LOCMAF Object)
   * @returns 解析結果。chunk が無い場合は canonicalChunk も null
   * @throws ProtocolViolationError payload が LOCMAF の仕様に違反する場合
   * @throws LocmafError trackInfo や chunk が再構成に使えない場合
   */
  receive(payload: Uint8Array): LocmafReceiveResult {
    const decoded = decodeObject(payload, this.groupState, this.trackInfo);
    if (decoded.chunk === null) {
      this.groupState = decoded.nextState;
      return { object: decoded.object, chunk: null, canonicalChunk: null };
    }
    // 再構築に失敗した場合は参照状態を進めない。decodeObject は入力を変更せず、
    // decoded.nextState を採用するまで現在の groupState は元のままである。
    const canonicalChunk = reconstructCanonicalChunk(decoded.chunk, this.trackInfo);
    this.groupState = decoded.nextState;
    return { object: decoded.object, chunk: decoded.chunk, canonicalChunk };
  }

  /**
   * track の購読をやり直すときに参照状態を破棄する
   *
   * 別の配信や別の Group の先頭から受け直す場合に使う。次の Object は full header
   * である必要がある。
   */
  reset(): void {
    this.groupState = new GroupState();
  }
}
