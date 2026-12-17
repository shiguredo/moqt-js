/**
 * Catalog 購読フェーズ
 *
 * `MediaSubscriberImpl` から切り出した、catalog トラックの SUBSCRIBE / FETCH と、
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
import type { AuthorizationToken, Location, LocationFilter } from "../message";
import { CATALOG_TRACK_NAME, getAudioTracks, getVideoTracks } from "../msf";
import { effectiveTargetLatencyMs, resolveSharedTargetLatencyMs } from "../msf/tracks";
import { compareLocations } from "../session/params";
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
 * fill fetch の応答を待つ猶予 (ミリ秒)
 *
 * FILL_PARAMETERS を解釈しない relay では fill fetch stream が開かれず、catalog が届かない。
 * 猶予の間にフル catalog が届かなければ、従来の FETCH にフォールバックする。
 */
export const CATALOG_FILL_GRACE_MS = 3000;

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
  /** Catalog FETCH フェーズ中フラグ */
  catalogFetchInProgress: boolean;
  /** FETCH フェーズ中にバッファした live SUBSCRIBE のオブジェクト */
  pendingCatalogObjects: MoqtObject[];
  /** FETCH で配信された最大 Location (live バッファドレイン時の重複除去用) */
  catalogFetchLastLocation: Location | null;
  /** Catalog 受信タイムアウトのタイマー (解除用に保持する) */
  catalogTimer: ReturnType<typeof setTimeout> | null;
  /** fill fetch の猶予タイマー (解除用に保持する) */
  catalogFillGraceTimer: ReturnType<typeof setTimeout> | null;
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
  /** fill fetch の応答を待つ猶予 (ミリ秒)。テストが差し替えられるよう関数で受ける */
  readonly fillGraceMs: () => number;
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
  /** 受信した catalog オブジェクトの適用 (MediaSubscriberImpl.handleCatalogObject) */
  readonly applyObject: (obj: MoqtObject) => void;
  /** live バッファから適用対象を選ぶ純関数 (`filterPendingCatalogObjects`) */
  readonly filterPendingObjects: (
    pending: MoqtObject[],
    lastFetchedLocation: Location,
  ) => MoqtObject[];
  /** FETCH の開始位置を決める純関数 (`catalogFetchFilter`) */
  readonly fetchFilter: (largestLocation: Location | null) => LocationFilter;
}

/**
 * Catalog 購読フェーズの処理
 *
 * catalog トラックの購読 (live 更新) と FETCH (既存 catalog) を開始し、FETCH フェーズ
 * 中に届いた live オブジェクトをバッファして FETCH 終了後に到着順で適用する。フル
 * カタログが揃った時点で受信待ちを解決し、`extractTrackInfo` で要求メディアのトラックを
 * 解決する。
 *
 * 失敗時の契約: 受信タイムアウト後は `catalogReceiveFailed` を立てて以降のオブジェクトを
 * 破棄し、購読の失敗は `reportError` へ流す。FETCH の終了 (end / error / reject) と
 * 受信タイムアウトは同じ `finishCatalogFetchPhase` に集約し、バッファを捨てずにドレイン
 * してから判定する。解放が先行した場合は `resetCatalogFetchPhase` と `clearCatalogTimer`
 * で受信経路を止め、`MediaSubscriberImpl.disposeAllResources` が受信待ちを打ち切る。
 */
export class CatalogSubscription {
  private readonly deps: CatalogSubscriptionDependencies;
  private readonly state: CatalogSubscriptionState;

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
   * catalog トラックの制御メッセージ (SUBSCRIBE / FETCH) に付与する Authorization Token
   *
   * draft-ietf-moq-msf-02 §11.5.3: track に紐づくトークンは、そのトラックに関係する
   * AUTHORIZATION TOKEN パラメータを受け付けるすべての制御メッセージへ MUST 付与する。
   * catalog の authInfo (§5.2.42) は catalog を受信するまで分からないため、SETUP に載せた
   * トークン (MOQT URI の msf fragment の c4m、または `authorizationToken` オプション) を
   * catalog の SUBSCRIBE / FETCH にも付与する。
   *
   * @returns SETUP に載せたトークン (無ければ undefined)
   */
  private catalogAuthorizationToken(): AuthorizationToken | undefined {
    return this.deps.session()?.setupAuthorizationToken;
  }

  /**
   * Catalog を subscribe して受信を待つ
   *
   * 既存の catalog と live の catalog 更新をまとめて受信する。Joining FETCH は
   * draft-20 で削除された (draft-ietf-moq-transport-23 §A.4「Replace Joining FETCH
   * with fill fetch streams」)。MSF-02 §5 は Joining FETCH を MUST とするが、
   * draft-23 前提では §3.4 の FILL_PARAMETERS による fill fetch として解釈する。
   * 本実装では以下の 2 リクエストで代替しており、fill fetch 化は未実装である:
   * 1. SUBSCRIBE (Next Object (Location Filter Type 0x05) の Location Filter) で
   *    live の catalog 更新を受信する
   * 2. 独立した FETCH で既存の catalog を取得する。要求範囲は SUBSCRIBE_OK の
   *    LARGEST_OBJECT が示す Group の先頭 Object から Largest Object までとする
   *    (catalogFetchFilter を参照。LARGEST_OBJECT が不明なときも絶対位置 {0, 0} の
   *    Location Filter を載せ、フィルタ無しの FETCH は送らない)
   * FETCH フェーズ中の live オブジェクトはバッファし、FETCH の終了 (end / error)
   * で順に適用する (delta が full より先に適用される順序逆転を防ぐ)。
   * FETCH と live で二重に届いたオブジェクトは filterPendingCatalogObjects で除去する。
   *
   * SUBSCRIBE_OK 受信後に FETCH を送ることが重要: Next Object の Largest (L1) が
   * FETCH 処理時の Largest (L2) 以下になることを保証し、どちらのリクエストにも
   * 届かない (L2, L1] の取りこぼしを防ぐ。リレーが FETCH を先に処理すると
   * L2 < L1 になり得るため、順序を入れ替えてはならない。
   *
   * 異常系契約: 受信タイムアウトで失敗した後は catalogReceiveFailed で以降の
   * オブジェクトを破棄する (ドレインでフル catalog を resolve した場合は破棄せず、
   * 以降の live 更新も適用する)。session.subscribe の失敗時点では受信タイマーも
   * catalogResolve / catalogReject もまだ作られていないため、解除は不要である
   * (FETCH フェーズの状態だけを戻して throw する)。成功時はタイマーを解除する。
   * FETCH の応答が期限までに終わらない場合も、live で届いていたフル catalog は
   * 破棄せずドレインして resolve する (FETCH が end も error も通知しないリレーでも
   * 受信済みの catalog を使い切る)。この場合 FETCH は FETCH_OK を受ける前に
   * 保留のまま残る (Fetcher を取得できないため取り消す経路が無い)。
   *
   * PUBLISH_DONE の契約 (draft-ietf-moq-transport-23 §9.9): 購読の終了の理由は
   * Status Code が表す (§12.4)。待ちの状態によって次の 3 通りに分け、1 つの終了で
   * PUBLISH_DONE の通知は 1 回だけにする。
   * 1. 受信待ちを作る前の終了 (SUBSCRIBE_OK と同じチャンクで届く場合): 購読の確立
   *    そのものが終わっているため、待ちも FETCH も作らずに PUBLISH_DONE の Error で
   *    throw する。onError は start() の失敗経路が 1 回だけ呼ぶ
   * 2. 待ちの間の終了: FETCH の応答を待たずにドレインする。ドレインでフル catalog を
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

    // fill fetch の応答を待つ間は live をバッファしない (fill が届けばそのまま適用する)。
    // 猶予を過ぎても catalog が届かない場合に FETCH フェーズへ入る
    this.state.catalogFetchInProgress = false;
    this.state.pendingCatalogObjects = [];
    this.state.catalogFetchLastLocation = null;
    this.state.catalogReceiveFailed = false;

    // Catalog サブスクライバー (live 更新用)
    let catalogSubscriber: Subscriber;
    try {
      catalogSubscriber = await session.subscribe(
        namespace,
        CATALOG_TRACK_NAME,
        {
          object: (obj) => {
            // FETCH フェーズ中の live SUBSCRIBE オブジェクトはバッファする
            if (this.state.catalogFetchInProgress) {
              this.state.pendingCatalogObjects.push(obj);
              return;
            }
            this.deps.applyObject(obj);
          },
          end: (publishDone) => {
            // 受信待ちを作る前の終了 (SUBSCRIBE_OK と同じチャンクで PUBLISH_DONE が届き、
            // await session.subscribe の継続より先に end が走る場合) は、購読の確立そのものが
            // 終わっている。待ちも FETCH も無いため通知も失敗もできず、記録だけして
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
            // 待ちの間のエラー status の PUBLISH_DONE は、FETCH の応答を待たずに
            // ドレインして判定する (購読の確立そのものがエラーで終わっているため、
            // FETCH の応答が返らない場合に 5 秒待たない)。ドレインは利用者コールバック
            // (onCatalog) を呼ぶため、その例外は onError へ流し、受信ループへは出さない
            try {
              this.finishCatalogFetchPhase();
            } catch (error) {
              this.reportCallbackError(error);
            }
            // ドレインでフル catalog を resolve できた場合は起動を続け、終了を 1 回だけ通知する
            if (catalogReceiveSettled) {
              this.deps.handlePublishDone(publishDone);
              return;
            }
            // 決着できなかった場合は PUBLISH_DONE の Error で待ちを reject する。
            // end からは通知せず、start() の失敗経路が 1 回だけ通知する
            // (ドレイン中の onCatalog の例外は上で通知済みであり、この 2 件は別の原因である)
            this.rejectCatalogReceive(publishDoneError);
          },
          error: (error) => this.deps.reportError(error),
          goaway: (newSessionUri) => this.deps.reportGoaway(newSessionUri),
        },
        {
          // Next Object (Location Filter Type 0x05): live は現在の最新 catalog の次から受信する
          filter: { nextObject: true },
          // draft-ietf-moq-transport-23 §3.4: FILL_PARAMETERS を SUBSCRIBE に載せると、
          // publisher は同じ Request ID の fill fetch stream で Largest Object までの
          // Object を送る。Location Filter None (0x00) はトラック全体を表す。
          // FILL_PARAMETERS を解釈しない relay では stream が開かれないため、猶予後に
          // FETCH へフォールバックする
          // 映像の初回 FILL を使うときは Catalog を先に確定させるため、履歴を直接 FETCH する。
          ...(this.deps.options.video?.initialFill ? {} : { fill: { filter: { reset: true } } }),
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
      // 購読も未登録なので unsubscribe も不要である。FETCH フェーズの状態だけを戻す
      this.resetCatalogFetchPhase();
      throw error;
    }
    this.state.catalogSubscriber = catalogSubscriber;

    // 購読の await 中に解放が先行していれば、FETCH の発行も受信待ちもしない
    // (確保した購読は start の巻き戻しが解放する)
    this.deps.assertStartNotDisposed(startGeneration);

    // 受信待ちを作る前にエラー status の PUBLISH_DONE が届いていた場合 (SUBSCRIBE_OK と
    // 同じチャンクで購読が終わった場合)、待ちもタイマーも FETCH も作らずに失敗する。
    // 購読は catalogSubscriber に代入済みであり、start の巻き戻しが解除する。
    // 終了の理由は Status Code が表す (§9.9 / §12.4) ため、受信タイムアウトではなく
    // PUBLISH_DONE の Error をそのまま渡す
    if (publishDoneBeforeWait !== null) {
      this.resetCatalogFetchPhase();
      throwIfError(publishDoneBeforeWait);
    }

    // SUBSCRIBE_OK を受けたので、ここから catalog Object の受信タイムアウトを数える。
    // タイマーは「未 resolve」で reject する。FETCH フェーズ中にフルが来ても
    // その場では resolve しない契約のため、`!receivedCatalog` だけではフェーズ未完了時に
    // ハングする。フェーズが終わらないまま期限に達したときは、ドレインしてから判定する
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
        // 受信待ちが期限に達したら fill の猶予は不要である (FETCH のフォールバックも行わない)
        if (this.state.catalogFillGraceTimer !== null) {
          clearTimeout(this.state.catalogFillGraceTimer);
          this.state.catalogFillGraceTimer = null;
        }
        if (this.state.catalogResolve === null) {
          return;
        }
        try {
          // FETCH の応答が end も error も通知されないまま期限に達しても、live の
          // SUBSCRIBE で届いていた catalog は破棄しない。まずバッファをドレインし、
          // フル catalog があれば resolve する (FETCH に応答しない、または応答が
          // 終わらないリレーでは、受信済みの catalog が使われないまま期限に達していた)
          this.finishCatalogFetchPhase();
        } catch (error) {
          // ドレインは利用者コールバック (onCatalog) を呼ぶ。live 配送経路と同じく
          // 例外は onError へ流し、タイマーコールバックの外へは出さない
          // (呼び出し元がライブラリ内に無く、未処理例外になるため)
          this.reportCallbackError(error);
        }
        // ドレインで resolve 済みなら何もしない
        this.rejectCatalogReceive(new Error("catalog receive timeout"));
      }, timeoutMs);
    });

    // fill fetch の応答を待つ猶予を開始する。猶予内にフル catalog が届かなければ、
    // FILL_PARAMETERS を解釈しない relay とみなして FETCH にフォールバックする
    this.state.catalogFillGraceTimer = setTimeout(
      () => {
        this.state.catalogFillGraceTimer = null;
        // 受信待ちが解放で打ち切られていたら何もしない (タイマー作成後に dispose が走る競合)
        if (this.state.catalogResolve === null) {
          return;
        }
        if (this.state.receivedCatalog !== null || this.state.catalogReceiveFailed) {
          return;
        }
        try {
          this.startCatalogFetchFallback(
            session,
            namespace,
            catalogAuthorizationToken,
            catalogSubscriber,
          );
        } catch (error) {
          // タイマーコールバックの外へ例外を出さない (利用者の onError へ流す)
          this.reportCallbackError(error);
        }
      },
      this.deps.options.video?.initialFill ? 0 : this.deps.fillGraceMs(),
    );
    // ここから先の end は「待ちの間の終了」として扱う。待ちの Promise とタイマーは
    // 揃ったので、end は必ずこの待ちを決着させられる
    catalogReceiveWaitCreated = true;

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
   * fill fetch の猶予後に FETCH へフォールバックする
   *
   * FILL_PARAMETERS を解釈しない relay では fill fetch stream が開かれない。猶予の間に
   * フル catalog が届かなかった場合に、従来の SUBSCRIBE + FETCH の経路へ入る。
   * FETCH の応答が end も error も通知されないまま期限に達しても、live の SUBSCRIBE で
   * 届いていた catalog は破棄せずドレインして resolve する。
   *
   * @param session - 接続済みの Session
   * @param namespace - catalog の Track Namespace
   * @param catalogAuthorizationToken - catalog に紐づくトークン
   * @param catalogSubscriber - 確立済みの catalog 購読 (LARGEST_OBJECT を使う)
   */
  private startCatalogFetchFallback(
    session: Session,
    namespace: string[],
    catalogAuthorizationToken: AuthorizationToken | undefined,
    catalogSubscriber: Subscriber,
  ): void {
    // FETCH フェーズに入る。ここから live のオブジェクトはバッファする
    this.state.catalogFetchInProgress = true;
    this.state.pendingCatalogObjects = [];
    this.state.catalogFetchLastLocation = null;

    const fetchFilter = this.deps.fetchFilter(catalogSubscriber.largestLocation ?? null);
    void session
      .fetch(
        namespace,
        CATALOG_TRACK_NAME,
        {
          filter: fetchFilter,
          // draft-ietf-moq-msf-02 §11.5.3: catalog に紐づくトークンは FETCH にも MUST 付与
          ...(catalogAuthorizationToken === undefined
            ? {}
            : { authorizationToken: catalogAuthorizationToken }),
        },
        {
          // FETCH 経由は即時適用。live は object コールバックでバッファする
          object: (obj: MoqtObject) => {
            // フェーズ終了後に届いた FETCH は破棄する。適用すると catalog が古い内容へ
            // 巻き戻り、delta の再適用はトラックの重複追加になり得る
            if (!this.state.catalogFetchInProgress) {
              return;
            }
            // FETCH で配信された最大 Location を記録する (ドレイン時の重複除去用)
            const location: Location = { group: obj.groupId, object: obj.objectId };
            const current = this.state.catalogFetchLastLocation;
            if (current === null || compareLocations(location, current) > 0) {
              this.state.catalogFetchLastLocation = location;
            }
            this.deps.applyObject(obj);
          },
          end: () => {
            this.finishCatalogFetchPhase();
          },
          error: (_error: Error) => {
            // FETCH 失敗時もバッファを破棄せずドレインする (Catalog は初回待ちのため)
            this.finishCatalogFetchPhase();
          },
          goaway: (newSessionUri) => this.deps.reportGoaway(newSessionUri),
        },
      )
      .catch(() => {
        // fetch() 自体の reject も終了トリガとして扱う
        this.finishCatalogFetchPhase();
      });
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
    if (this.state.catalogFillGraceTimer !== null) {
      clearTimeout(this.state.catalogFillGraceTimer);
      this.state.catalogFillGraceTimer = null;
    }
  }

  /**
   * 受信待ちの Promise を打ち切る (解放時)
   *
   * 解放の後に await が残ると `start()` が永久に解決しないため、受信待ちを reject する。
   * 戻すのは受信待ちの 3 状態 (`catalogWaiting` / `catalogResolve` / `catalogReject`)
   * だけであり、FETCH フェーズの状態とタイマーは呼び出し側が先に落とす
   * (`resetCatalogFetchPhase` / `clearCatalogTimer`)。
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
   * Catalog FETCH フェーズの状態を解除する
   *
   * バッファと Location の記録を捨て、フェーズが終わったことを示す。以降に届く
   * live のオブジェクトは catalogReceiveFailed が false なら適用され続け、
   * FETCH のオブジェクトはフェーズが終わったこと自体で捨てられる
   * (FETCH が運ぶのは適用済みの live より古いか重複した Location だけである)。
   */
  resetCatalogFetchPhase(): void {
    this.state.catalogFetchInProgress = false;
    this.state.pendingCatalogObjects = [];
    this.state.catalogFetchLastLocation = null;
  }

  /**
   * catalogResolve 契約に従い、未解決ならフルカタログで resolve する
   *
   * FETCH フェーズ中は resolve しない。フェーズ終了後に receivedCatalog が
   * あれば resolve。終了時点で null なら、後続の初回フル適用時に呼ばれる。
   * フェーズは FETCH の end / error のほか、受信タイムアウト時にも
   * finishCatalogFetchPhase で終了する (バッファ済みのフル catalog を resolve するため)。
   */
  tryResolveCatalog(): void {
    if (this.state.catalogFetchInProgress) {
      return;
    }
    if (this.state.catalogResolve === null || this.state.receivedCatalog === null) {
      return;
    }
    if (this.state.catalogFillGraceTimer !== null) {
      clearTimeout(this.state.catalogFillGraceTimer);
      this.state.catalogFillGraceTimer = null;
    }
    this.state.catalogResolve(this.state.receivedCatalog);
    this.state.catalogResolve = null;
    this.state.catalogReject = null;
  }

  /**
   * 受信の失敗として catalog の待ちを決着させる
   *
   * 決着済みなら何もしない。未解決ならフェーズ状態を解除して reject する。ドレインが
   * 利用者コールバック (onCatalog) の例外で中断した場合も、フェーズ状態を解除して
   * 決着させる (解除しないと以降の live オブジェクトが永久にバッファされる)。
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
    // 失敗後に live object が永久バッファされないようフェーズ状態を解除する
    this.resetCatalogFetchPhase();
    // 失敗後の遅延オブジェクトを無害化するため失敗を記録する
    this.state.catalogReceiveFailed = true;
    reject(error);
  }

  /**
   * Catalog FETCH フェーズを終了する
   *
   * live バッファを順適用（ドレイン）してからフラグを下ろし、
   * その時点でフルカタログがあれば catalogResolve する。
   * FETCH と live で二重に届いたオブジェクトは
   * filterPendingCatalogObjects で除去してから適用する。
   *
   * catalog トラックは 1 Subgroup の in-order 送出 (draft-ietf-moq-msf-02 §5)
   * を前提とし、live バッファは到着順のまま適用する。
   */
  private finishCatalogFetchPhase(): void {
    if (!this.state.catalogFetchInProgress) {
      return;
    }

    let pending = this.state.pendingCatalogObjects;
    this.state.pendingCatalogObjects = [];
    if (this.state.catalogFetchLastLocation !== null) {
      pending = this.deps.filterPendingObjects(pending, this.state.catalogFetchLastLocation);
    }
    for (const pendingObj of pending) {
      this.deps.applyObject(pendingObj);
    }

    this.state.catalogFetchInProgress = false;
    this.tryResolveCatalog();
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
