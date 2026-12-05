/**
 * MediaSubscriber の PUBLISH_DONE と停止時の drain の単体テスト
 *
 * resolvePublishDoneError の解釈、PUBLISH_DONE の終了通知の配線、
 * 停止時に予約済みの音声を鳴らし切る drain を検証する。
 * 共通の fixture とヘルパーは src/testSupport/mediaSubscriberTestSupport.ts が持つ。
 */
import { test, assert } from "vite-plus/test";

import type { Session, SubscribeCallbacks } from "./session";

import type { Subscriber } from "./subscriber";

import type { MediaSubscriberState } from "./codec/types";

import { resolvePublishDoneError } from "./createMediaSubscriber";

import { PublishDoneStatusCode } from "./message/types";

import {
  createTestSubscriber,
  makeIdentifiedObject,
  createPreDecodeDelaySubscriber,
  createCatalogTestSession,
  makeCatalogObject,
  makeVideoCatalog,
  type SubscriberCatalogControl,
  type SubscriberFrameControl,
  sleep,
  type SubscriberLifecycleControl,
  captureThrown,
  makeAudioTrackInfo,
  makeVideoTrackInfo,
} from "./testSupport/mediaSubscriberTestSupport";

import { encodeCatalog } from "./msf";

import type { MoqtObject } from "./dataStream";

// ============================================================================
// resolvePublishDoneError
// ============================================================================

/**
 * draft-ietf-moq-transport-23 §9.9 (PUBLISH_DONE) / §12.4 (Publish Done Codes):
 * エラーを示す Status Code の PUBLISH_DONE だけを購読の失敗として扱い、
 * 正常終了 (TRACK_ENDED 等) では失敗にしないことを検証する。
 */
test("resolvePublishDoneError: 正常終了の Status Code では null を返す", () => {
  assert.isNull(
    resolvePublishDoneError({
      statusCode: PublishDoneStatusCode.TRACK_ENDED,
      streamCount: 0n,
      reasonPhrase: "",
    }),
  );
  assert.isNull(
    resolvePublishDoneError({
      statusCode: PublishDoneStatusCode.GOING_AWAY,
      streamCount: 0n,
      reasonPhrase: "bye",
    }),
  );
  assert.isNull(
    resolvePublishDoneError({
      statusCode: PublishDoneStatusCode.EXPIRED,
      streamCount: 0n,
      reasonPhrase: "expired",
    }),
  );
});

test("resolvePublishDoneError: エラーを示す Status Code では status code と reason を載せた Error を返す", () => {
  const error = resolvePublishDoneError({
    statusCode: PublishDoneStatusCode.UPDATE_FAILED,
    streamCount: 0n,
    reasonPhrase: "update failed",
  });
  assert.isNotNull(error);
  assert.equal(error!.message, "PUBLISH_DONE with status 0x8: update failed");
});

test("resolvePublishDoneError: reason が空でも Error のメッセージに余分な区切りを残さない", () => {
  const error = resolvePublishDoneError({
    statusCode: PublishDoneStatusCode.MALFORMED_TRACK,
    streamCount: 0n,
    reasonPhrase: "",
  });
  assert.isNotNull(error);
  assert.equal(error!.message, "PUBLISH_DONE with status 0x12");
});

// ============================================================================
// PUBLISH_DONE の終了通知の配線
// ============================================================================

/**
 * 完了条件: エラー status の PUBLISH_DONE が高レベル API の onError に届く。
 *
 * 低レベル API は PUBLISH_DONE を end だけで通知するため、高レベル API が購読の失敗として
 * 扱うかどうかは購読の end の配線が決める。映像トラックの経路を実際の購読で固定する。
 */
test("subscribeMediaTracks: エラー status の PUBLISH_DONE で映像の購読が onError に届く", async () => {
  const { subscriber, errors } = createTestSubscriber({ video: { codec: "vp8" } });
  const control = subscriber as unknown as SubscriberLifecycleControl & {
    subscribeMediaTracks(startGeneration: number): Promise<void>;
  };
  let videoCallbacks: SubscribeCallbacks | undefined;
  control.session = {
    subscribe: async (_namespace: string[], _trackName: string, callbacks: SubscribeCallbacks) => {
      videoCallbacks = callbacks;
      return {
        state: "active",
        trackProperties: [],
        unsubscribe: async () => {},
      } as unknown as Subscriber;
    },
    close: async () => {},
  } as unknown as Session;
  control.videoTrackInfo = makeVideoTrackInfo({ codec: "vp8" });
  control.currentState = "subscribing";

  await control.subscribeMediaTracks(control.sessionGeneration);
  assert.isDefined(videoCallbacks);

  // 正常終了 (TRACK_ENDED) では購読の失敗として通知しない
  videoCallbacks?.end?.({
    statusCode: PublishDoneStatusCode.TRACK_ENDED,
    streamCount: 0n,
    reasonPhrase: "",
  });
  assert.deepEqual(errors, []);

  // エラー status では理由を載せた Error が onError に届く
  videoCallbacks?.end?.({
    statusCode: PublishDoneStatusCode.MALFORMED_TRACK,
    streamCount: 0n,
    reasonPhrase: "bad track",
  });
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.message, "PUBLISH_DONE with status 0x12: bad track");
});

/**
 * 完了条件: 音声だけの購読でも、エラー status の PUBLISH_DONE が onError に届く。
 *
 * 音声は映像より先に購読するため、映像側の配線だけを直しても音声だけの購読は失敗を
 * 通知しないままになる。音声の経路を実際の購読で固定する。
 */
test("subscribeMediaTracks: エラー status の PUBLISH_DONE で音声だけの購読が onError に届く", async () => {
  const { subscriber, errors } = createTestSubscriber({ audio: { codec: "opus" } });
  const control = subscriber as unknown as SubscriberLifecycleControl & {
    subscribeMediaTracks(startGeneration: number): Promise<void>;
  };
  let audioCallbacks: SubscribeCallbacks | undefined;
  control.session = {
    subscribe: async (_namespace: string[], _trackName: string, callbacks: SubscribeCallbacks) => {
      audioCallbacks = callbacks;
      return {
        state: "active",
        largestLocation: null,
        trackProperties: [],
        unsubscribe: async () => {},
      } as unknown as Subscriber;
    },
    close: async () => {},
  } as unknown as Session;
  control.audioTrackInfo = makeAudioTrackInfo({ codec: "opus" });
  control.currentState = "subscribing";

  await control.subscribeMediaTracks(control.sessionGeneration);
  assert.isDefined(audioCallbacks);

  audioCallbacks?.end?.({
    statusCode: PublishDoneStatusCode.EXCESSIVE_LOAD,
    streamCount: 0n,
    reasonPhrase: "loaded",
  });
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.message, "PUBLISH_DONE with status 0x9: loaded");
});

/**
 * 完了条件: catalog の購読がエラー status の PUBLISH_DONE で終わったとき、受信タイムアウトを
 * 待たずに失敗として通知する。
 *
 * catalog は購読の確立そのものなので、失敗の理由を待ち時間ではなく PUBLISH_DONE から
 * 受け取れる必要がある。FETCH を失敗させて live のカタログ待ちに入れ、その購読の終了を
 * エラー status で終わらせる。通知は start() の失敗経路が 1 回だけ行う契約であるため、
 * end では onError を呼ばず、購読の待ちを PUBLISH_DONE の Error で reject する。
 */
test("subscribeCatalog: エラー status の PUBLISH_DONE で catalog の購読が失敗する", async () => {
  const { subscriber, errors } = createTestSubscriber({ video: {} });
  const control = subscriber as unknown as SubscriberCatalogControl;
  let catalogCallbacks: SubscribeCallbacks | undefined;
  control.session = {
    subscribe: async (_namespace: string[], _trackName: string, callbacks: SubscribeCallbacks) => {
      catalogCallbacks = callbacks;
      return {
        state: "active",
        largestLocation: null,
        unsubscribe: async () => {},
      } as unknown as Subscriber;
    },
    // FETCH を失敗させ、FETCH フェーズを終わらせる (live のカタログ待ちに入る)
    fetch: async () => {
      throw new Error("fetch に失敗した");
    },
    close: async () => {},
  } as unknown as Session;
  control.currentState = "subscribing";

  const pending = control.subscribeCatalog(control.sessionGeneration, 60_000);
  // 購読の await を解決させ、カタログの受信待ちに入れる
  await sleep(0);
  assert.isNotNull(control.catalogResolve);
  assert.isDefined(catalogCallbacks);

  // カタログが届く前に購読がエラー status の PUBLISH_DONE で終わる
  catalogCallbacks?.end?.({
    statusCode: PublishDoneStatusCode.INTERNAL_ERROR,
    streamCount: 0n,
    reasonPhrase: "catalog broken",
  });
  // 受信待ちの間の終了は、end からは通知せず待ちを PUBLISH_DONE の Error で reject する
  // (通知は start() の失敗経路が 1 回だけ行う)
  assert.deepEqual(errors, []);
  const thrown = await captureThrown(pending);
  assert.instanceOf(thrown, Error);
  assert.equal((thrown as Error).message, "PUBLISH_DONE with status 0x0: catalog broken");
  // 受信タイマーを待たないこと (60 秒のタイマーが残っていればテストが終わらない)
  assert.isNull(control.catalogResolve);
  assert.isTrue(control.catalogReceiveFailed);
  assert.isFalse(control.catalogFetchInProgress);
});

/**
 * 完了条件: (a) SUBSCRIBE_OK と同じチャンクで届いたエラー status の PUBLISH_DONE では、
 * 受信待ちも FETCH も作らずに PUBLISH_DONE の Error で失敗する。
 *
 * SUBSCRIBE_OK の処理と同じ同期区間で end が走るため、await session.subscribe の継続より
 * 先に PUBLISH_DONE が処理される。この時点では受信待ちが存在しないため、待ちを作ったあとの
 * 経路と取り違えると onError が 0 回になったり、FETCH を送ってしまう。
 */
test("subscribeCatalog: SUBSCRIBE_OK と同じチャンクの PUBLISH_DONE で待ちも FETCH も作らない", async () => {
  // SUBSCRIBE_OK の解決直前に end を呼び、同じチャンクの処理を再現する
  const { session, calls } = createCatalogTestSession({
    beforeSubscribeResolve: (callbacks) => {
      callbacks.end?.({
        statusCode: PublishDoneStatusCode.UNAUTHORIZED,
        streamCount: 0n,
        reasonPhrase: "no token",
      });
    },
  });
  const { subscriber, errors } = createTestSubscriber({ video: {} });
  const control = subscriber as unknown as SubscriberCatalogControl;
  control.session = session;
  control.currentState = "subscribing";
  // FETCH の猶予を 0 にして、猶予タイマーが先に走っても FETCH を送らないことを見る
  control.catalogFillGraceMs = 0;

  const thrown = await captureThrown(control.subscribeCatalog(control.sessionGeneration, 60_000));
  assert.instanceOf(thrown, Error);
  assert.equal((thrown as Error).message, "PUBLISH_DONE with status 0x1: no token");
  // 購読より後に何も送っていないこと (FETCH を送らない)
  assert.deepEqual(calls, ["subscribe"]);
  // 待ちもタイマーも作っていないこと
  assert.isNull(control.catalogResolve);
  assert.isNull(control.catalogTimer);
  // 通知は start() の失敗経路が行うため、subscribeCatalog 単体では呼ばない
  assert.deepEqual(errors, []);
});

/**
 * 完了条件: (b-1) 待ちの間にエラー status の PUBLISH_DONE が届き、フル catalog が得られない
 * ときは、受信タイムアウトを待たずに PUBLISH_DONE の Error で失敗し、onError は 1 回だけ。
 *
 * 従来は待ちが解放されず、5 秒後に `catalog receive timeout` で失敗していた。終了の理由が
 * Status Code から待ち時間へ置き換わり、relay の切り分けを誤らせる。
 */
test("subscribeCatalog: 待ちの間の PUBLISH_DONE でフル catalog が無ければタイムアウトを待たない", async () => {
  const { subscriber, errors } = createTestSubscriber({ video: {} });
  const control = subscriber as unknown as SubscriberCatalogControl;
  const { session, liveEnd } = createCatalogTestSession({});
  control.session = session;
  control.currentState = "subscribing";

  // 60 秒の受信タイムアウトより先に PUBLISH_DONE が届くことを確かめる
  const startedAtMs = performance.now();
  const pending = control.subscribeCatalog(control.sessionGeneration, 60_000);
  await sleep(0);
  assert.isNotNull(control.catalogResolve);

  liveEnd({
    statusCode: PublishDoneStatusCode.EXCESSIVE_LOAD,
    streamCount: 0n,
    reasonPhrase: "loaded",
  });
  const thrown = await captureThrown(pending);
  const elapsedMs = performance.now() - startedAtMs;

  assert.instanceOf(thrown, Error);
  assert.equal((thrown as Error).message, "PUBLISH_DONE with status 0x9: loaded");
  // 受信タイムアウトを待っていないこと
  assert.isAtMost(elapsedMs, 1_000, "受信タイムアウトを待たずに失敗すること");
  // 通知は start() の失敗経路が 1 回だけ行う
  assert.deepEqual(errors, []);
  assert.isNull(control.catalogResolve);
  assert.isTrue(control.catalogReceiveFailed);
});

/**
 * FETCH フェーズ中の live バッファに、フル catalog の Object を 1 件積む
 *
 * fill fetch の猶予 (5 ms) を過ぎるまで待って FETCH フェーズへ入らせ、そこへ live の
 * フル catalog を届ける。タイマーを差し替えず、短い猶予で実時間で駆動する。
 *
 * 返り値をオブジェクトにするのは、TypeScript が `Promise<Promise<void>>` を
 * `Promise<void>` へ平坦化して `await` の結果が `void` になるためである。
 *
 * @param control - catalog の購読を駆動する制御口
 * @param liveObject - live の購読へ Object を届ける関数
 * @param timeoutMs - 受信タイムアウト (ミリ秒)。テストが期限を制御する
 * @returns 購読の待ちを持つオブジェクト
 */
async function startWithBufferedCatalog(
  control: SubscriberCatalogControl,
  liveObject: (obj: MoqtObject) => void,
  timeoutMs: number,
): Promise<{ pending: Promise<void> }> {
  // 猶予を 5 ms に短縮し、FETCH フェーズへ確実に入る
  control.catalogFillGraceMs = 5;
  const pending = control.subscribeCatalog(control.sessionGeneration, timeoutMs);
  await sleep(0);
  // 猶予を過ぎるまで待ち、FETCH フェーズへ入って live をバッファさせる
  await sleep(30);
  liveObject({
    ...makeCatalogObject(0n, 0n),
    payload: encodeCatalog(makeVideoCatalog()),
  });
  assert.equal(control.pendingCatalogObjects.length, 1, "フル catalog がバッファされること");
  return { pending };
}

/**
 * 完了条件: (b-2) 待ちの間のエラー status の PUBLISH_DONE でドレインするとき、`onCatalog` が
 * 例外を投げても `end` の外へ出さず、`onError` へ通知したうえで待ちを決着させる。
 *
 * ドレインは利用者コールバックを呼ぶため例外が起き得る。例外をそのまま `end` から投げると、
 * `SubscribeCallbacks.end` の呼び出し元である `src/session/bidi.ts` の
 * `bidiHandlePublishDone` の `catch` で無言で握り潰され、通知も記録も残らない。
 * catalog の層で止めて、catalog の失敗として決着させる。
 */
test("subscribeCatalog: ドレイン中の onCatalog の例外で待ちを決着させ、end から例外を出さない", async () => {
  // ドレインの対象になる live のフル catalog をバッファさせ、そこで例外を投げる
  const catalogError = new Error("onCatalog failed");
  const { subscriber, errors } = createTestSubscriber(
    { video: {} },
    {
      onCatalog: () => {
        throw catalogError;
      },
    },
  );
  const control = subscriber as unknown as SubscriberCatalogControl;
  const { session, liveObject, liveEnd } = createCatalogTestSession({});
  control.session = session;
  control.currentState = "subscribing";

  const { pending } = await startWithBufferedCatalog(control, liveObject, 60_000);

  // end から例外を投げないこと (投げると受信ループの catch に入り、記録だけで捨てられる)
  assert.doesNotThrow(() => {
    liveEnd({
      statusCode: PublishDoneStatusCode.MALFORMED_TRACK,
      streamCount: 0n,
      reasonPhrase: "bad track",
    });
  });

  // ドレインの例外は onError へ通知し、待ちは PUBLISH_DONE の Error で reject する。
  // ここで駆動するのは subscribeCatalog 単体であるため、観測できるのはドレインの例外の
  // 1 件だけである。start() の経路では、この reject を受けた失敗経路が PUBLISH_DONE の
  // Error をもう 1 件通知する (契機が異なる 2 件)
  const thrown = await captureThrown(pending);
  assert.instanceOf(thrown, Error);
  assert.equal((thrown as Error).message, "PUBLISH_DONE with status 0x12: bad track");
  assert.equal(errors.length, 1);
  assert.strictEqual(errors[0], catalogError);
  // 失敗後の遅延オブジェクトを捨てるラッチと、フェーズ状態の解除
  assert.isTrue(control.catalogReceiveFailed);
  assert.isFalse(control.catalogFetchInProgress);
  assert.isNull(control.catalogResolve);
});

/**
 * 完了条件: (b-3) 待ちの間にエラー status の PUBLISH_DONE が届いても、その時点でフル catalog
 * があるときはドレインで resolve して起動を続け、onError を 1 回だけ呼ぶ。
 *
 * FETCH フェーズ中に live のフル catalog がバッファされていれば、FETCH の応答を待たずに
 * ドレインして resolve できる。ここで reject すると、受信済みの完全な catalog を捨てて
 * 開始を失敗させることになる。
 */
test("subscribeCatalog: 待ちの間の PUBLISH_DONE でもフル catalog があれば成功して 1 回通知する", async () => {
  const { subscriber, errors, catalogs } = createTestSubscriber({ video: {} });
  const control = subscriber as unknown as SubscriberCatalogControl;
  const { session, liveObject, liveEnd } = createCatalogTestSession({});
  control.session = session;
  control.currentState = "subscribing";

  const { pending } = await startWithBufferedCatalog(control, liveObject, 60_000);

  liveEnd({
    statusCode: PublishDoneStatusCode.MALFORMED_TRACK,
    streamCount: 0n,
    reasonPhrase: "bad track",
  });
  await pending;

  // バッファ済みのフル catalog をドレインして起動を続けること
  assert.isNotNull(subscriber.catalog);
  assert.deepEqual(catalogs, [subscriber.catalog]);
  // 終了の通知は 1 回だけ行うこと
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.message, "PUBLISH_DONE with status 0x12: bad track");
  // タイマーが残らないこと
  assert.isNull(control.catalogResolve);
  assert.isFalse(control.catalogFetchInProgress);
  assert.isFalse(control.catalogReceiveFailed);
});

/**
 * 完了条件: (c) 待ちが決着した後にエラー status の PUBLISH_DONE が届いたときは、onError を
 * 1 回だけ呼び、start() は失敗しない。
 *
 * catalog の待ちがフル catalog で resolve したあとの終了は、音声・映像の購読の end と
 * 同じ扱いである (起動は止めず、失敗として通知するだけ)。
 */
test("subscribeCatalog: 決着後の PUBLISH_DONE は通知だけを行い待ちを操作しない", async () => {
  const { subscriber, errors, catalogs } = createTestSubscriber({ video: {} });
  const control = subscriber as unknown as SubscriberCatalogControl;
  // 決着後の end を捕捉するため、購読の callbacks を保持する
  let catalogCallbacks: SubscribeCallbacks | undefined;
  control.session = {
    subscribe: async (_namespace: string[], _trackName: string, callbacks: SubscribeCallbacks) => {
      catalogCallbacks = callbacks;
      return {
        state: "active",
        largestLocation: null,
        unsubscribe: async () => {},
      } as unknown as Subscriber;
    },
    // FETCH を失敗させ、FETCH フェーズを終わらせる
    fetch: async () => {
      throw new Error("fetch に失敗した");
    },
    close: async () => {},
  } as unknown as Session;
  control.currentState = "subscribing";

  const pending = control.subscribeCatalog(control.sessionGeneration, 60_000);
  await sleep(0);
  // live のフル catalog で待ちを resolve させる
  catalogCallbacks?.object?.({
    ...makeCatalogObject(0n, 0n),
    payload: encodeCatalog(makeVideoCatalog()),
  });
  await pending;
  assert.deepEqual(catalogs, [subscriber.catalog]);
  // 決着後は待ちが残っていないこと
  assert.isNull(control.catalogResolve);

  // 決着後のエラー status の PUBLISH_DONE は通知だけを行う (subscribeCatalog は失敗しない)
  catalogCallbacks?.end?.({
    statusCode: PublishDoneStatusCode.TOO_FAR_BEHIND,
    streamCount: 0n,
    reasonPhrase: "behind",
  });
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.message, "PUBLISH_DONE with status 0x5: behind");
  // 待ちを操作しないこと (購読の状態を壊さない)
  assert.isNull(control.catalogResolve);
  assert.isFalse(control.catalogReceiveFailed);
});

// ============================================================================
// 停止時の drain (予約済みの音声を鳴らし切ってから AudioContext を閉じる)
// ============================================================================

/**
 * 停止時に復号の flush 待ちと破棄が完了することを確かめるための制御口
 */
interface SubscriberDrainControl extends SubscriberFrameControl {
  currentState: MediaSubscriberState;
  // 停止の drain の状態 (復号の停止と flush の復号待ちの残り)
  audioDecodeStopped: boolean;
  audioDrain: import("./playout/audioDrainFlush").AudioDrainFlush;
  discardPendingAudioDecodes: () => void;
}

/**
 * 完了条件: drain の flush 待ちは、flush した Object の復号出力だけを減らす。停止の前に
 * 復号器へ投入していた Object の出力では減らさない (drain が早く終わって末尾を切らないため)。
 */
test("handleAudioDecodedData: flush 由来の復号出力だけを drain の待ちから減らす", () => {
  const subscriber = createTestSubscriber({
    audio: {},
  }).subscriber;
  const control = subscriber as unknown as SubscriberDrainControl;
  const makeAudioData = (timestamp: number): AudioData =>
    ({
      numberOfChannels: 1,
      sampleRate: 48_000,
      numberOfFrames: 960,
      timestamp,
      copyTo: () => {},
      close: () => {},
    }) as unknown as AudioData;

  control.audioDecodeStopped = true;
  // 停止の前に復号へ渡した音 (通し番号 0) と、flush で復号へ渡した音 (通し番号 1)
  control.audioDrain.noteSubmit(false);
  control.audioDrain.beginStop();
  control.audioDrain.noteSubmit(true);
  control.audioDrain.setFlushedObjects(1);

  // 停止の前に投入していた Object の出力 (通し番号 0) では減らない
  control.handleAudioDecodedData({ data: makeAudioData(100_000), timestampMicroseconds: 100_000 });
  assert.equal(control.audioDrain.pendingFlushedObjects, 1, "flush 分以外では減らさないこと");

  // flush した Object の出力 (通し番号 1) では減る
  control.handleAudioDecodedData({ data: makeAudioData(200_000), timestampMicroseconds: 200_000 });
  assert.equal(control.audioDrain.pendingFlushedObjects, 0, "flush 分の出力で減ること");
});

/**
 * 完了条件: 復号器の作り直しで未処理の出力が捨てられたら、投入順の対応も捨てる。
 * 残すと以後の対応がずれ、drain が上限まで待って実際は再生済みの分を未復号と数える。
 */
test("discardPendingAudioDecodes: 復号器の作り直しで投入順の対応を捨てる", () => {
  const subscriber = createTestSubscriber({
    audio: {},
  }).subscriber;
  const control = subscriber as unknown as SubscriberDrainControl;
  control.audioDrain.noteSubmit(false);
  control.audioDrain.beginStop();
  control.audioDrain.noteSubmit(true);
  control.audioDrain.setFlushedObjects(1);

  control.discardPendingAudioDecodes();

  assert.isTrue(control.audioDrain.isFlushSettled, "flush の待ちを残さないこと");
  assert.equal(control.audioDrain.remainingFlushedObjects, 1, "捨てた flush 分を数えること");
});

/**
 * 完了条件: 復号前の段から flush した Object の件数を drain の結果に残す。
 * 復号の出力が届かない場合は上限で打ち切る (停止が終わらないことはない)。
 */
test("stop: preDecodeDelayMs の保持分を flush し、drain の結果に件数を残す", async () => {
  const { subscriber, control } = createPreDecodeDelaySubscriber(2_000);
  control.receiveAudioObject(makeIdentifiedObject(0n, 0x11), "subgroup");
  control.receiveAudioObject(makeIdentifiedObject(1n, 0x22), "subgroup");
  control.currentState = "active";
  assert.equal(control.audioPreDecodeStage?.size, 2);

  const stopStartedAtMs = performance.now();
  await subscriber.stop();
  const waitedMs = performance.now() - stopStartedAtMs;

  const timing = subscriber.getStats().audio?.playoutTiming;
  assert.equal(timing?.lastDrain?.flushedObjects, 2, "flush した件数を残すこと");
  // 復号の出力を待つが、届かないため上限 (余裕の 100 ms) で打ち切る
  assert.isAtMost(waitedMs, 400, "復号の出力が無くても停止が長引かないこと");
});
