/**
 * Catalog 購読フェーズ
 *
 * `MediaSubscriberImpl` から切り出した、catalog トラックの SUBSCRIBE (fill fetch) と、
 * 受信した catalog からのトラック解決を受け持つ。受信タイムアウトの起点は
 * SUBSCRIBE_OK の後であり、エラー通知と解決の順序は `MediaSubscriberImpl` に置いていた
 * ときと同じである。
 *
 * catalog の受信状態 (`CatalogSubscriptionState`) は `MediaSubscriberImpl` が持ち、
 * このクラスは getter / setter を通して読み書きする。状態を実装クラスに残すのは、
 * 単体テストが制御口として同じ名前のフィールドを直接読み書きするためである
 * (`MediaSubscriberImpl` の該当フィールドの JSDoc を参照)。フェーズの処理だけを
 * ここへ移し、状態の置き場所は変えない。
 *
 * 購読の開始 (`subscribe`) とトラックの解決 (`extractTrackInfo`) は
 * `MediaSubscriberImpl.start` から呼ばれる。catalog オブジェクトの適用そのものは
 * `MediaSubscriberImpl.handleCatalogObject` が持ち、`applyObject` で呼び出す。
 */

import { DEFAULT_AUDIO_TRACK_NAME, DEFAULT_VIDEO_TRACK_NAME } from "../createMedia/settings";
import type {
  MediaSubscriberCatalog,
  MediaSubscriberOptions,
  MediaSubscriberTrack,
} from "../codec/types";
import type { MoqtObject } from "../dataStream";
import type { AuthorizationToken } from "../message";
import { CATALOG_TRACK_NAME, getAudioTracks, getVideoTracks } from "../msf";
import { effectiveTargetLatencyMs, resolveSharedTargetLatencyMs } from "../msf/tracks";
import type { PublishDoneInfo, Session } from "../session";
import type { Subscriber } from "../subscriber";

/**
 * Catalog の受信タイムアウト (ミリ秒)
 *
 * SUBSCRIBE_OK を受けた時点から数える (relay が publisher の出現を待って
 * SUBSCRIBE_OK を保留する間は進めない)。
 */
const CATALOG_RECEIVE_TIMEOUT = 5000;

/**
 * 値が Error ならそのまま throw する
 *
 * `end` などのコールバックで記録した値を `await` の後に throw するための経路である。
 * クロージャで代入した変数を直接 throw すると、oxlint の `typescript(only-throw-error)` が
 * 型を絞り込めずに指摘するため、引数で受ける関数に寄せる。
 *
 * @param error - throw する値 (null なら何もしない)
 */
function throwIfError(error: Error | null): void {
  if (error !== null) {
    throw error;
  }
}

/**
 * Catalog 購読フェーズの可変な状態
 *
 * `MediaSubscriberImpl` がフィールドとして持ち、このクラスは getter / setter 経由で
 * 読み書きする。フィールドの意味と不変条件は `MediaSubscriberImpl` の JSDoc を参照。
 */
export interface CatalogSubscriptionState {
  /** Catalog 購読の Subscriber (live 更新用) */
  catalogSubscriber: Subscriber | null;
  /** 受信済みの catalog */
  receivedCatalog: MediaSubscriberCatalog | null;
  /** Catalog 受信待ちの resolve */
  catalogResolve: ((catalog: MediaSubscriberCatalog) => void) | null;
  /** Catalog 受信待ちの reject */
  catalogReject: ((error: Error) => void) | null;
  /** Catalog 受信待ちを await しているか */
  catalogWaiting: boolean;
  /** fill の完了を待って、購読で届いた catalog オブジェクトをバッファしているか */
  catalogFillInProgress: boolean;
  /** fill の完了を待つ間にバッファした、購読で届いた catalog オブジェクト */
  pendingCatalogObjects: MoqtObject[];
  /** Catalog 受信タイムアウトのタイマー (解除用に保持する) */
  catalogTimer: ReturnType<typeof setTimeout> | null;
  /** Catalog 受信失敗済みか (失敗後の遅延オブジェクトを無害化するガード) */
  catalogReceiveFailed: boolean;
  /** Catalog から取得した音声トラック情報 */
  audioTrackInfo: MediaSubscriberTrack | null;
  /** Catalog から取得した映像トラック情報 */
  videoTrackInfo: MediaSubscriberTrack | null;
}

/**
 * `CatalogSubscription` が使う依存
 *
 * 購読と catalog の適用に必要なものだけを明示的に受け取る。`MediaSubscriberImpl` の
 * 状態へは `state` の getter / setter を通してだけ触れる。
 */
interface CatalogSubscriptionDependencies {
  /** MediaSubscriberImpl が持つ catalog 購読フェーズの状態 */
  readonly state: CatalogSubscriptionState;
  /** 購読の設定 (namespace / 音声・映像の要求) */
  readonly options: Pick<MediaSubscriberOptions, "namespace" | "audio" | "video">;
  /** SUBSCRIBE に載せる RENDEZVOUS_TIMEOUT (ミリ秒、未指定は undefined) */
  readonly rendezvousTimeout: bigint | undefined;
  /** 接続済みの Session (未接続なら null) */
  readonly session: () => Session | null;
  /** 利用者の onError への通知。通知の例外は呼び出し元の経路へそのまま伝わる */
  readonly reportError: (error: Error) => void;
  /**
   * 利用者の onGoaway への通知 (リクエストストリームの GOAWAY の新しい Session URI)
   *
   * 通知の例外は呼び出し元へ伝えない (後始末を止めないため)。
   */
  readonly reportGoaway: (newSessionUri: string) => void;
  /** PUBLISH_DONE の終了通知 (購読の失敗として扱うかの判定は MediaSubscriberImpl が持つ) */
  readonly handlePublishDone: (publishDone: PublishDoneInfo) => void;
  /**
   * PUBLISH_DONE の Status Code から、購読の失敗として通知すべき Error を作る
   *
   * エラーを示す Status Code でなければ null を返す (正常終了)。
   * `createMediaSubscriber.ts` の `resolvePublishDoneError` を注入する。
   */
  readonly resolvePublishDoneError: (publishDone: PublishDoneInfo) => Error | null;
  /** 解放が先行していないかの検査 (start の開始時に捕捉した世代番号を渡す) */
  readonly assertStartNotDisposed: (startGeneration: number) => void;
  /** 解決した targetLatency (エンコーダーからの総遅延の目標) を再生の入口へ渡す */
  readonly applyTargetLatencyMs: (latencyMs: number | null) => void;
  /**
   * 受信した catalog オブジェクトの適用 (MediaSubscriberImpl.handleCatalogObject)
   *
   * 圧縮 payload の展開は非同期のため Promise を返す。呼び出し時点で無圧縮なら
   * 同期に適用される。
   */
  readonly applyObject: (obj: MoqtObject) => Promise<void>;
}

/**
 * Catalog 購読フェーズの処理
 *
 * catalog トラックの購読 (live 更新) を 1 回の SUBSCRIBE で開始し、fill fetch stream
 * による既存 catalog の取得も同じ SUBSCRIBE で要求する。明示 FETCH は使わない。
 * fill fetch stream で届いたオブジェクトと購読で届いたオブジェクトは別ストリームで
 * あり到着順を保証されないため、購読で届いたオブジェクトは fill が完了するまで
 * バッファし、fill のオブジェクトを適用してから到着順に適用する。フルカタログが
 * 揃った時点で受信待ちを解決し、`extractTrackInfo` で要求メディアのトラックを解決する。
 *
 * 失敗時の契約: 受信タイムアウト後は `catalogReceiveFailed` を立てて以降のオブジェクトを
 * 破棄し、購読の失敗は `reportError` へ流す。受信タイムアウトとエラー status の
 * PUBLISH_DONE は、バッファを捨てずにドレインしてから判定する。解放が先行した場合は
 * `resetCatalogFillPhase` と `clearCatalogTimer` で受信経路を止め、
 * `MediaSubscriberImpl.disposeAllResources` が受信待ちを打ち切る。
 */
export class CatalogSubscription {
  private readonly deps: CatalogSubscriptionDependencies;
  private readonly state: CatalogSubscriptionState;
  /**
   * catalog オブジェクトの展開と適用の完了を追う Promise チェーン
   *
   * catalog オブジェクトは MSF_COMPRESSION の展開が非同期になることがあるため、
   * fill の完了後にバッファした購読のオブジェクトを適用する前に、fill のオブジェクトの
   * 適用完了を待つ。無圧縮の適用は `applyObject` が同期に行うため、呼び出し順のまま記録する。
   */
  private catalogApplicationChain: Promise<void> = Promise.resolve();
  /**
   * 購読の開始ごとに進める世代番号
   *
   * fill の完了を待って予約したドレインや、受信タイムアウト・エラー status の
   * PUBLISH_DONE の決着が、次の購読の状態を操作しないようにするための判定である。
   */
  private subscriptionGeneration = 0;
  /**
   * fill の完了を受けて開始したドレインの Promise
   *
   * fillError / fillEnd / 受信タイムアウト / PUBLISH_DONE のどの契機から呼ばれても
   * ドレインは 1 回だけ行う。呼び出し元はこの Promise を待って決着させる。
   */
  private catalogFillDrainPromise: Promise<void> | null = null;

  /**
   * @param deps - 購読と catalog の適用に必要な依存 (状態は getter / setter で受け取る)
   */
  constructor(deps: CatalogSubscriptionDependencies) {
    this.deps = deps;
    this.state = deps.state;
  }

  /**
   * 利用者コールバックの例外を onError へ流す
   *
   * コールバックの外 (タイマー・受信ループ) へ例外を出さないための経路である。
   * `onError` 自体の例外は握る (通知の失敗を伝える経路がこれ以上無い)。
   *
   * @param error - 利用者コールバックが投げた値 (Error 以外もあり得る)
   */
  private reportCallbackError(error: unknown): void {
    try {
      this.deps.reportError(error instanceof Error ? error : new Error(String(error)));
    } catch {
      // 通知の失敗を伝える経路がこれ以上無い
    }
  }

  /**
   * catalog オブジェクトを適用し、その完了をチェーンへ記録する
   *
   * `applyObject` は無圧縮なら同期に適用し、圧縮 payload は展開を Promise で返す。
   * 呼び出し時点で同期的に適用される経路を変えないため、ここでは呼び出しを待たずに
   * 開始し、完了だけを `catalogApplicationChain` へ積む。同期の例外は呼び出し元へ
   * そのまま伝わる。展開の失敗は `handleCatalogObject` が onError へ通知して解決する
   * ため、チェーンは失敗で止めない。
   *
   * @param obj - 適用する catalog オブジェクト
   */
  private applyCatalogObject(obj: MoqtObject): void {
    const applied = this.deps.applyObject(obj);
    this.catalogApplicationChain = this.catalogApplicationChain
      .then(() => applied)
      .catch(() => {
        // 展開の失敗は handleCatalogObject が通知済みであり、後続の適用は止めない
      });
  }

  /**
   * catalog トラックの SUBSCRIBE に付与する Authorization Token
   *
   * draft-ietf-moq-msf-02 §11.5.3: track に紐づくトークンは、そのトラックに関係する
   * AUTHORIZATION TOKEN パラメータを受け付けるすべての制御メッセージへ MUST 付与する。
   * catalog の authInfo (§5.2.42) は catalog を受信するまで分からないため、SETUP に載せた
   * トークン (MOQT URI の msf fragment の `cat`、または `authorizationToken` オプション) を
   * catalog の SUBSCRIBE に付与する。fill fetch stream は購読のパラメータを継承するため
   * (§3.4)、fill 用の別リクエストでトークンを送る必要はない。
   *
   * @returns SETUP に載せたトークン (無ければ undefined)
   */
  private catalogAuthorizationToken(): AuthorizationToken | undefined {
    return this.deps.session()?.setupAuthorizationToken;
  }

  /**
   * Catalog を subscribe して受信を待つ
   *
   * 既存の catalog と live の catalog 更新を 1 回の SUBSCRIBE で受信する。
   * Joining FETCH は draft-ietf-moq-transport-23 §A.4「Replace Joining FETCH with
   * fill fetch streams」で fill fetch stream に置き換えられ、Joining variant が削除された
   * (Since draft-ietf-moq-transport-19 の変更)。MSF-02 §5 は SUBSCRIBE with Joining FETCH
   * (offset = 0) を MUST とするが、draft-23 に Joining FETCH は存在しない。この不整合の
   * ため、MSF-02 §5 の取得経路は §3.4 の FILL_PARAMETERS による fill fetch として解釈する。
   * SUBSCRIBE には次の 2 つを載せる:
   * 1. Next Object (Location Filter Type 0x05) の Location Filter で live の catalog
   *    更新を受信する
   * 2. FILL_PARAMETERS の Location Filter Relative Start (Type 0x01) に StartGroup=1 を
   *    指定する。§9.19.9 のとおり開始位置は {Largest Object.Group + 1 - 1, 0} になり、
   *    現行 Group の先頭 Object から Largest Object までが fill fetch stream で届く
   *    (§3.5「Joining an Ongoing Track」のパターン)
   * 購読の範囲 (Next Object 以降) と fill の範囲は重複しない (§3.4 の exactly-once)。
   * 明示 FETCH は使わない (MSF-02 §5 の取得経路を fill fetch に揃える)。
   * catalog の fill は `video.initialFill` の有無にかかわらず要求する。`video.initialFill` は
   * 映像トラックの購読の fill を切り替えるだけで、catalog の取得経路を変えない。
   *
   * fill fetch stream で届いたオブジェクトと購読で届いたオブジェクトは別ストリームで
   * あり、到着順を保証されない。購読で届いたオブジェクトは fill が完了するまで
   * `pendingCatalogObjects` にバッファし、fill のオブジェクトを適用してから到着順に
   * 適用する (delta が full より先に適用される順序逆転を防ぐ)。fill の完了は FIN
   * (`fillEnd`) または reset (`fillError`) で通知される (§3.4.1)。§3.4.1 は reset / cancel が
   * 購読に波及しないと定め、明示 FETCH へのフォールバックを要求しない。そのためどちらも
   * 購読を止めず、受信待ちを失敗させずにバッファをドレインする。LARGEST_OBJECT が
   * 無い場合は何も publish されていないため fill fetch stream は開かれない (§3.4)。
   * この場合は SUBSCRIBE_OK の時点で fill 待ちを終え、購読で届いた完全な catalog で
   * 解決する。
   *
   * fill のオブジェクトと終了通知は SUBSCRIBE_OK より先に届くことがある
   * (fill fetch stream は SUBSCRIBE_OK と同じタイミングで開かれ得る)。SUBSCRIBE_OK の前に
   * 完全な catalog が適用されていれば、待ちを作った直後に tryResolveCatalog で解決する。
   * 前に fill が終わっていれば、待ちを作った後にバッファをドレインする。
   *
   * 異常系契約: 受信タイムアウトで失敗した後は catalogReceiveFailed で以降の
   * オブジェクトを破棄する (ドレインでフル catalog を resolve した場合は破棄せず、
   * 以降の live 更新も適用する)。session.subscribe の失敗時点では受信タイマーも
   * catalogResolve / catalogReject もまだ作られていないため、解除は不要である
   * (fill の待ち受け状態だけを戻して throw する)。成功時はタイマーを解除する。
   * fill の失敗 (`fillError`) は購読の失敗ではない (§3.4.1) ため、購読を止めずに
   * バッファをドレインする。受信タイムアウトの時点で fill が完了していなくても、
   * バッファした live のフル catalog は破棄せずドレインしてから判定する。fill の
   * オブジェクトの展開を待っている場合は、その完了を待ってから判定する。
   *
   * PUBLISH_DONE の契約 (draft-ietf-moq-transport-23 §9.9): 購読の終了の理由は
   * Status Code が表す (§12.4)。待ちの状態によって次の 3 通りに分け、1 つの終了で
   * PUBLISH_DONE の通知は 1 回だけにする。
   * 1. 受信待ちを作る前の終了 (SUBSCRIBE_OK と同じチャンクで届く場合): 購読の確立
   *    そのものが終わっているため、受信待ちも fill の待ちも作らずに PUBLISH_DONE の Error で
   *    throw する。onError は start() の失敗経路が 1 回だけ呼ぶ
   * 2. 待ちの間の終了: fill の完了を待たずにバッファをドレインする。ドレインでフル catalog を
   *    resolve できたら起動を続け、handlePublishDone で 1 回通知する。できなければ
   *    PUBLISH_DONE の Error で待ちを reject する (onError は start() の失敗経路が 1 回)
   * 3. 待ちの決着後の終了: handlePublishDone で 1 回通知するだけ (起動は失敗させない)。
   *    正常終了 (TRACK_ENDED 等) はどの状態でも通知だけを行う
   *
   * 2 のドレインは利用者の onCatalog を呼ぶため、そこで例外が起きると onError の通知
   * (onCatalog の例外) と start() の失敗 (PUBLISH_DONE の Error) の 2 件になる。契機が
   * 異なるため、1 つの終了に対する PUBLISH_DONE の通知は 1 回のままである。
   * 根拠の仕様はドラフトであり将来変更される可能性がある。
   *
   * @param startGeneration start の開始時に捕捉した世代番号 (解放が先行していないかの検査用)
   * @param timeoutMs Catalog 受信タイムアウト (ミリ秒、省略時は CATALOG_RECEIVE_TIMEOUT)。
   *   SUBSCRIBE_OK を受けた時点から数える
   */
  async subscribe(
    startGeneration: number,
    timeoutMs: number = CATALOG_RECEIVE_TIMEOUT,
  ): Promise<void> {
    const session = this.deps.session();
    if (session === null) {
      throw new Error("session not connected");
    }

    const namespace = this.deps.options.namespace;
    const catalogAuthorizationToken = this.catalogAuthorizationToken();
    const subscriptionGeneration = ++this.subscriptionGeneration;

    // Catalog 受信を待つ Promise は SUBSCRIBE_OK の後で作る。SUBSCRIBE_OK より前に
    // タイマーを張ると、relay が publisher の出現を待って SUBSCRIBE_OK を保留する間
    // (rendezvousTimeout) に受信タイマーが進み、購読確立の直後に timeout で失敗する。
    // Promise を先に作ると、購読失敗時にハンドラの無い rejection も残る
    let catalogPromise: Promise<MediaSubscriberCatalog>;
    // 受信待ちを作ったか。SUBSCRIBE_OK と同じチャンクで PUBLISH_DONE が届くと、end は
    // await session.subscribe の継続より先に走る。待ちを作る前の終了を、待ちの間の
    // 終了と取り違えないための判定である
    let catalogReceiveWaitCreated = false;
    // 受信待ちが決着したか。resolve / reject が呼ばれた時点で同期に立てる
    // (await の継続や finally で立てると、その間に end が走ったとき決着後を決着前と
    // 誤判定し、onError が 0 回になる)
    let catalogReceiveSettled = false;
    // 受信待ちを作る前に届いた、エラー status の PUBLISH_DONE の終了情報
    // (待ちが無いため通知も失敗もできず、記録だけして subscribe() が throw する)
    let publishDoneBeforeWait: Error | null = null;
    // SUBSCRIBE_OK より前に fill が終わったか (fillError または fillEnd)。
    // 受信待ちを作る前はドレインもできないため、記録して待ち作成後に判定する
    let fillFinishedBeforeWait = false;

    // fill が完了するまで、購読で届いた catalog オブジェクトはバッファする。
    // LARGEST_OBJECT が無い場合は fill fetch stream が開かれないため、SUBSCRIBE_OK の
    // 時点で待ちを終える (§3.4)
    this.state.catalogFillInProgress = true;
    this.state.pendingCatalogObjects = [];
    this.state.catalogReceiveFailed = false;
    this.catalogFillDrainPromise = null;
    // 前の購読の catalog 適用の完了を引き継がない (この購読のオブジェクトだけで
    // 適用完了を追う)
    this.catalogApplicationChain = Promise.resolve();

    // Catalog サブスクライバー (live 更新用)
    let catalogSubscriber: Subscriber | null = null;
    /**
     * fill fetch stream の終了 (reset または FIN) を処理する
     *
     * draft-ietf-moq-transport-23 §3.4.1: reset は fill の失敗、FIN は fill の完了を
     * 表し、どちらも購読を止めない。fill fetch stream は SUBSCRIBE_OK と同じタイミングで
     * 開かれ得るため、終了通知が SUBSCRIBE_OK より先に届くことがある。受信待ちを
     * 作る前は記録だけをして、待ちを作った後に判定する。§3.4.1 は reset / cancel を
     * 購読に波及させず、明示 FETCH へのフォールバックを要求しないため、ここでは
     * 購読を継続し、バッファした live をドレインするだけにする。
     */
    const handleFillFinished = (): void => {
      if (!catalogReceiveWaitCreated) {
        fillFinishedBeforeWait = true;
        return;
      }
      void this.finishCatalogFill();
    };
    try {
      catalogSubscriber = await session.subscribe(
        namespace,
        CATALOG_TRACK_NAME,
        {
          object: (obj) => {
            // 購読 (Next Object) で届いた Object は fill fetch stream との到着順を
            // 保証されない。fill が完了するまでバッファし、fill の Object を適用して
            // から到着順に適用する (delta が full より先に適用されるのを防ぐ)
            if (obj.fillDelivered !== true && this.state.catalogFillInProgress) {
              this.state.pendingCatalogObjects.push(obj);
              return;
            }
            // fill の完了後に届いた fill-delivered の Object は適用しない。FIN または
            // reset の後に同じ fill stream から Object は届かない (§3.4.1)
            if (obj.fillDelivered === true && !this.state.catalogFillInProgress) {
              return;
            }
            this.applyCatalogObject(obj);
          },
          end: (publishDone) => {
            // 受信待ちを作る前の終了 (SUBSCRIBE_OK と同じチャンクで PUBLISH_DONE が届き、
            // await session.subscribe の継続より先に end が走る場合) は、購読の確立そのものが
            // 終わっている。受信待ちも fill の待ちも無いため通知も失敗もできず、記録だけして
            // subscribe() が throw する。正常終了 (TRACK_ENDED 等) は記録しない
            if (!catalogReceiveWaitCreated) {
              // エラー status のときだけ記録する (正常終了は購読の確立前なので通知もしない)
              publishDoneBeforeWait ??= this.deps.resolvePublishDoneError(publishDone);
              return;
            }
            const publishDoneError = this.deps.resolvePublishDoneError(publishDone);
            // 正常終了と、待ちが既に決着したあとの終了は、従来どおり通知だけを行う
            // (start() は失敗させない)
            if (publishDoneError === null || catalogReceiveSettled) {
              this.deps.handlePublishDone(publishDone);
              return;
            }
            // 待ちの間のエラー status の PUBLISH_DONE は、fill の完了を待たずに
            // バッファをドレインして判定する (購読の確立そのものがエラーで終わっている
            // ため、fill の FIN を待って 5 秒待たない)。ドレインは利用者コールバック
            // (onCatalog) を呼ぶが、例外は finishCatalogFill が onError へ流す
            void this.finishCatalogFill().then(() => {
              if (subscriptionGeneration !== this.subscriptionGeneration) {
                return;
              }
              // ドレインでフル catalog を resolve できた場合は起動を続け、終了を 1 回だけ通知する
              if (catalogReceiveSettled) {
                try {
                  this.deps.handlePublishDone(publishDone);
                } catch {
                  // end の呼び出し元 (受信ループ) と同じく、通知の例外は握る
                }
                return;
              }
              // 決着できなかった場合は PUBLISH_DONE の Error で待ちを reject する。
              // end からは通知せず、start() の失敗経路が 1 回だけ通知する
              // (ドレイン中の onCatalog の例外は onError へ通知済みであり、この 2 件は
              // 別の原因である)
              this.rejectCatalogReceive(publishDoneError);
            });
          },
          error: (error) => this.deps.reportError(error),
          goaway: (newSessionUri) => this.deps.reportGoaway(newSessionUri),
          // draft-ietf-moq-transport-23 §3.4.1: fill fetch stream の reset は fill 失敗。
          // 購読は継続するため購読の失敗として通知せず、バッファした live の適用へ進める
          fillError: handleFillFinished,
          // FIN は fill 完了。バッファした live の適用へ進める
          fillEnd: handleFillFinished,
        },
        {
          // Next Object (Location Filter Type 0x05): live は現在の最新 catalog の次から受信する
          filter: { nextObject: true },
          // draft-ietf-moq-transport-23 §3.4: FILL_PARAMETERS を SUBSCRIBE に載せると、
          // publisher は同じ Request ID の fill fetch stream で Largest Object までの
          // Object を送る。Location Filter Relative Start (Type 0x01) に StartGroup=1 を
          // 指定すると、§9.19.9 のとおり開始位置が {Largest Object.Group + 1 - 1, 0}、
          // つまり現行 Group の先頭 Object になる (§3.5 の現在の Group で join するパターン)。
          // 明示 FETCH は送らず、この fill fetch stream を catalog 取得の唯一の経路にする
          // (catalog の fill は video.initialFill の有無にかかわらず要求する)
          fill: { filter: { startGroup: 1n } },
          // draft-02 §5: A subscriber to a catalog track SHOULD use a higher subscriber priority
          // for the catalog subscription than for any other concurrent subscriptions.
          // 0 が最高優先であり、メディア track の購読 (既定 128) より先に届く
          subscriberPriority: 0,
          // draft-ietf-moq-transport-23 §9.19.6 (RENDEZVOUS_TIMEOUT): publisher の出現を
          // 待つ上限 (SUBSCRIBE ごと)。0 は明示的な即時要求、未指定は載せない
          ...(this.deps.rendezvousTimeout === undefined
            ? {}
            : { rendezvousTimeout: this.deps.rendezvousTimeout }),
          // draft-ietf-moq-msf-02 §11.5.3: catalog に紐づくトークンは SUBSCRIBE にも MUST 付与
          ...(catalogAuthorizationToken === undefined
            ? {}
            : { authorizationToken: catalogAuthorizationToken }),
        },
      );
    } catch (error) {
      // 受信タイマーと受信待ちは SUBSCRIBE_OK の後に作るため、この時点では存在しない。
      // 購読も未登録なので unsubscribe も不要である。fill の待ち受け状態だけを戻す
      this.resetCatalogFillPhase();
      throw error;
    }
    this.state.catalogSubscriber = catalogSubscriber;

    // 購読の await 中に解放が先行していれば、受信待ちもしない
    // (確保した購読は start の巻き戻しが解放する)
    this.deps.assertStartNotDisposed(startGeneration);

    // 受信待ちを作る前にエラー status の PUBLISH_DONE が届いていた場合 (SUBSCRIBE_OK と
    // 同じチャンクで購読が終わった場合)、待ちもタイマーも作らずに失敗する。
    // 購読は catalogSubscriber に代入済みであり、start の巻き戻しが解除する。
    // 終了の理由は Status Code が表す (§9.9 / §12.4) ため、受信タイムアウトではなく
    // PUBLISH_DONE の Error をそのまま渡す
    if (publishDoneBeforeWait !== null) {
      this.resetCatalogFillPhase();
      throwIfError(publishDoneBeforeWait);
    }

    // SUBSCRIBE_OK を受けたので、ここから catalog Object の受信タイムアウトを数える。
    // タイマーは「未 resolve」で reject する。fill の完了を待って live をバッファして
    // いる間に live のフルが来ても、その場では resolve しないため、`!receivedCatalog`
    // だけでは待ちが未完了時にハングする。期限に達したときは、バッファをドレインして
    // から判定する
    catalogPromise = new Promise<MediaSubscriberCatalog>((resolve, reject) => {
      // 決着は resolve / reject が呼ばれた時点で同期に記録する。await の継続や finally で
      // 立てると、その間に end が走ったとき決着後を決着前と誤判定する
      this.state.catalogResolve = (catalog) => {
        catalogReceiveSettled = true;
        resolve(catalog);
      };
      this.state.catalogReject = (error) => {
        catalogReceiveSettled = true;
        reject(error);
      };

      this.state.catalogTimer = setTimeout(() => {
        this.state.catalogTimer = null;
        if (this.state.catalogResolve === null) {
          return;
        }
        // fill の完了を待っている間に期限に達した場合も、購読で届いていた catalog は
        // 破棄しない。まずバッファをドレインし、フル catalog があれば resolve する
        void this.finishCatalogFill().then(() => {
          if (subscriptionGeneration !== this.subscriptionGeneration) {
            return;
          }
          // ドレインで resolve 済みなら何もしない
          this.rejectCatalogReceive(new Error("catalog receive timeout"));
        });
      }, timeoutMs);
    });

    // ここから先の end は「待ちの間の終了」として扱う。待ちの Promise とタイマーは
    // 揃ったので、end は必ずこの待ちを決着させられる
    catalogReceiveWaitCreated = true;
    // SUBSCRIBE_OK より前に完全な catalog が適用されていた場合は、待ちを作った直後に
    // 解決する (fill fetch stream は SUBSCRIBE_OK と同じタイミングで開かれ得るため、
    // fill の Object が SUBSCRIBE_OK の処理より先に適用されることがある)
    this.tryResolveCatalog();
    // LARGEST_OBJECT が無ければ fill fetch stream は開かれない (§3.4)。SUBSCRIBE_OK より
    // 前に fill が終わっていた場合も、ここで fill 待ちを終えてバッファした live を
    // 適用する
    if (catalogSubscriber.largestLocation === null || fillFinishedBeforeWait) {
      void this.finishCatalogFill();
    }

    // Catalog を受信するまで待つ
    try {
      // 解放で打ち切る対象にする (await が付いた待ちだけを打ち切る)
      this.state.catalogWaiting = true;
      await catalogPromise;
    } finally {
      this.state.catalogWaiting = false;
      this.clearCatalogTimer();
    }

    // 受信の await 中に解放が先行していれば、トラック情報の抽出も出力の作成も行わない
    this.deps.assertStartNotDisposed(startGeneration);
  }

  /**
   * fill の完了を受けて、バッファした live の catalog オブジェクトを適用する
   *
   * 購読で届いた Object は fill fetch stream との到着順を保証されない。fill が
   * 完了するまで `pendingCatalogObjects` にバッファし、fill の Object を適用して
   * から到着順に適用する。fill の Object に MSF_COMPRESSION が付いている場合は
   * 展開が非同期になるため、直前の適用 (`catalogApplicationChain`) の完了を待って
   * からドレインする。
   *
   * 同じ購読で複数回呼ばれてもドレインは 1 回だけ行う。返す Promise はドレインと、
   * ドレインした Object の適用完了を待つ (受信タイムアウトや PUBLISH_DONE の決着を
   * ドレインの後に回す呼び出し元が使う)。
   *
   * @returns バッファした live の適用が終わったら解決する Promise
   */
  private finishCatalogFill(): Promise<void> {
    if (this.catalogFillDrainPromise !== null) {
      return this.catalogFillDrainPromise;
    }
    if (!this.state.catalogFillInProgress) {
      return Promise.resolve();
    }
    const generation = this.subscriptionGeneration;
    // この時点の適用チェーン (fill の展開待ち) の完了を待ってからドレインする
    const drain = this.catalogApplicationChain.then(async () => {
      if (generation !== this.subscriptionGeneration) {
        return;
      }
      if (!this.state.catalogFillInProgress) {
        return;
      }
      const pending = this.state.pendingCatalogObjects;
      this.state.pendingCatalogObjects = [];
      this.state.catalogFillInProgress = false;
      try {
        for (const pendingObj of pending) {
          this.applyCatalogObject(pendingObj);
        }
      } catch (error) {
        // ドレインは利用者コールバック (onCatalog / onError) を呼ぶため、例外は
        // onError へ流し、待ちの決着 (タイムアウト / PUBLISH_DONE) は進める
        this.reportCallbackError(error);
      }
      // ドレインで適用を開始した Object (圧縮の展開待ち) の完了を待つ
      await this.catalogApplicationChain;
    });
    this.catalogFillDrainPromise = drain.then(
      () => {},
      (error: unknown) => {
        // 適用チェーンの想定外の reject でも後続の決着を止めない
        this.reportCallbackError(error);
      },
    );
    return this.catalogFillDrainPromise;
  }

  /**
   * Catalog からトラック情報を取得する
   *
   * 要求した音声・映像のトラックを解決して保持し、解決した track から
   * targetLatency (エンコーダーからの総遅延の目標) を決めて再生の入口へ渡す
   * (draft-ietf-moq-msf-02 §5.2.9)。
   */
  extractTrackInfo(): void {
    const catalog = this.state.receivedCatalog;
    if (!catalog) {
      throw new Error("catalog not received");
    }

    // Audio トラック情報を取得
    if (this.deps.options.audio) {
      this.state.audioTrackInfo = this.resolveTrackInfo(
        catalog,
        getAudioTracks<MediaSubscriberTrack>(catalog),
        this.deps.options.audio.trackName,
        "audio",
      );
    }

    // Video トラック情報を取得
    if (this.deps.options.video) {
      this.state.videoTrackInfo = this.resolveTrackInfo(
        catalog,
        getVideoTracks<MediaSubscriberTrack>(catalog),
        this.deps.options.video.trackName,
        "video",
      );
    }

    // 解決した track から targetLatency を決めて共有の時間軸へ渡す (draft-ietf-moq-msf-02 §5.2.9)
    this.deps.applyTargetLatencyMs(this.resolveSharedTargetLatencyMs());
  }

  /**
   * Catalog 受信タイマーを解除する
   */
  clearCatalogTimer(): void {
    if (this.state.catalogTimer !== null) {
      clearTimeout(this.state.catalogTimer);
      this.state.catalogTimer = null;
    }
  }

  /**
   * 受信待ちの Promise を打ち切る (解放時)
   *
   * 解放の後に await が残ると `start()` が永久に解決しないため、受信待ちを reject する。
   * 戻すのは受信待ちの 3 状態 (`catalogWaiting` / `catalogResolve` / `catalogReject`)
   * だけであり、fill の待ち受け状態とタイマーは呼び出し側が先に落とす
   * (`resetCatalogFillPhase` / `clearCatalogTimer`)。
   *
   * @param error - 待っている呼び出し元へ渡すエラー
   */
  abortReceive(error: Error): void {
    const reject = this.state.catalogReject;
    const waiting = this.state.catalogWaiting;
    this.state.catalogWaiting = false;
    this.state.catalogResolve = null;
    this.state.catalogReject = null;
    if (waiting) {
      reject?.(error);
    }
  }

  /**
   * fill の待ち受け状態を解除する
   *
   * バッファと fill の完了待ちを捨てる。予約済みのドレインと、受信タイムアウト・
   * PUBLISH_DONE の決着は世代番号を進めて無効にする。以降に届く購読のオブジェクトは
   * catalogReceiveFailed が false なら適用され続ける (fill の完了後に届く
   * fill-delivered のオブジェクトは object コールバックが捨てる)。
   */
  resetCatalogFillPhase(): void {
    // 予約済みのドレイン (世代番号で判定) と決着を無効にする
    this.subscriptionGeneration++;
    this.state.catalogFillInProgress = false;
    this.state.pendingCatalogObjects = [];
    this.catalogFillDrainPromise = null;
  }

  /**
   * catalogResolve 契約に従い、未解決ならフルカタログで resolve する
   *
   * 受信済みのフルカタログがあれば resolve する。fill の完了待ちの間でも、fill で
   * フルカタログを適用した時点で解決して起動を続ける (fill の残りの delta は
   * 引き続き適用する)。未受信の間に呼ばれた場合は、後続のフル適用時に呼ばれる。
   */
  tryResolveCatalog(): void {
    if (this.state.catalogResolve === null || this.state.receivedCatalog === null) {
      return;
    }
    this.state.catalogResolve(this.state.receivedCatalog);
    this.state.catalogResolve = null;
    this.state.catalogReject = null;
  }

  /**
   * 受信の失敗として catalog の待ちを決着させる
   *
   * 決着済みなら何もしない。未解決なら fill の待ち受け状態を解除して reject する。
   * ドレインが利用者コールバック (onCatalog / onError) の例外で中断した場合も、
   * 待ち受け状態を解除して決着させる (解除しないと以降の live オブジェクトが
   * 永久にバッファされる)。
   *
   * 契機 (受信タイムアウト / エラー status の PUBLISH_DONE) は呼び出し側が決め、
   * 失敗の理由を Error として渡す。
   *
   * @param error - 待っている呼び出し元へ渡すエラー (失敗の契機を表す)
   */
  private rejectCatalogReceive(error: Error): void {
    const reject = this.state.catalogReject;
    if (this.state.catalogResolve === null || reject === null) {
      return;
    }
    this.state.catalogResolve = null;
    this.state.catalogReject = null;
    // 失敗後に live object が永久バッファされないよう待ち受け状態を解除する
    this.resetCatalogFillPhase();
    // 失敗後の遅延オブジェクトを無害化するため失敗を記録する
    this.state.catalogReceiveFailed = true;
    reject(error);
  }

  /**
   * 音声と映像で使う `targetLatency` を 1 つ決める (ミリ秒)
   *
   * 解決の規則は純関数 (`resolveSharedTargetLatencyMs`) が持ち、ここでは同じ render
   * group / alternate group の track で値が異なるとき (draft-ietf-moq-msf-02 §5.2.9 の
   * MUST 違反) の通知だけを行う。
   *
   * @returns 共有する targetLatency (未解決なら null)
   */
  private resolveSharedTargetLatencyMs(): number | null {
    const resolved = resolveSharedTargetLatencyMs(
      this.state.audioTrackInfo,
      this.state.videoTrackInfo,
    );
    if (resolved.conflict) {
      this.deps.reportError(
        new Error(
          `targetLatency differs between tracks in the same render group: audio ${effectiveTargetLatencyMs(this.state.audioTrackInfo)}, video ${effectiveTargetLatencyMs(this.state.videoTrackInfo)} (draft-ietf-moq-msf-02 Section 5.2.9)`,
        ),
      );
    }
    return resolved.value;
  }

  /**
   * 要求メディアのトラック情報を解決する
   *
   * 名前を明示した場合は一致するトラックだけを採る。名前を省略した場合は
   * 既定名で探し、一致しなければ要求した role の先頭を採る。
   * role は draft-ietf-moq-msf-02 §5.2.7 で省略可能である。要求した role の候補が
   * 無いときだけ role を省略したトラックを名前で探す。別の role は採らない。
   * 未解決時は onError で通知する (throw せず他方メディアは継続する)。
   *
   * @param catalog 解決対象のカタログ (role を省略したトラックの検索用)
   * @param candidates role 絞り込み結果の候補配列
   * @param trackName 明示されたトラック名 (省略時は undefined)
   * @param kind 既定名とエラー文言を決めるメディア種別
   * @returns 解決したトラック情報 (未解決時は null)
   */
  private resolveTrackInfo(
    catalog: MediaSubscriberCatalog,
    candidates: readonly MediaSubscriberTrack[],
    trackName: string | undefined,
    kind: "audio" | "video",
  ): MediaSubscriberTrack | null {
    const name =
      trackName ?? (kind === "audio" ? DEFAULT_AUDIO_TRACK_NAME : DEFAULT_VIDEO_TRACK_NAME);
    const named =
      candidates.length === 0
        ? catalog.tracks.find((track) => track.name === name && track.role === undefined)
        : candidates.find((track) => track.name === name);
    const found = named ?? (trackName === undefined ? candidates[0] : undefined) ?? null;
    if (found === null) {
      this.deps.reportError(new Error(`${kind} track '${name}' not found in catalog`));
    }
    return found;
  }
}
