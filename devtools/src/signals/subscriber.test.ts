import { test, assert } from "vite-plus/test";
import { effect } from "@preact/signals";
import {
  addSubscriber,
  removeSubscriber,
  getSubscriber,
  getSubscriberInstanceSignal,
  createSubscriberInstance,
  generateUniqueSubscriberId,
  subscriberInstances,
  subscriberInstanceSignalCache,
  subscriberIds,
  hasActiveSubscriber,
} from "./subscriber";
import {
  FakeSession,
  FakeSubscriber,
  RecordingAudioDecoderWrapper,
  RecordingDecoderWrapper,
  type FakeCallLog,
} from "../testSupport/fakes";

// テスト間の独立性を保つためのリセットヘルパー。
function resetSubscribers(): void {
  subscriberInstances.value = new Map();
  subscriberInstanceSignalCache.clear();
}

test("createSubscriberInstance returns an instance with the given id", () => {
  const instance = createSubscriberInstance("test-id-1");
  assert.equal(instance.id, "test-id-1");
});

test("createSubscriberInstance initializes signals with expected defaults", () => {
  const instance = createSubscriberInstance("test-id-2");
  assert.equal(instance.session.value, null);
  assert.equal(instance.subscriber.value, null);
  assert.equal(instance.catalog.value, null);
  assert.equal(instance.decoder.value, null);
  assert.equal(instance.decoderConfigured.value, false);
  assert.equal(instance.status.value, "disconnected");
  assert.equal(instance.statusMessage.value, "Ready to subscribe");
  assert.equal(instance.codec.value, "");
  // ClearKey は画面で入力するまで空であり、メモリ上の signal にだけ保持する
  assert.equal(instance.clearKeysText.value, "");
  assert.equal(instance.isStopping.value, false);
  assert.equal(instance.newGroupRequestEnabled.value, false);
  assert.equal(instance.framesDecoded.value, 0);
  assert.equal(instance.objectsReceived.value, 0);
});

test("addSubscriber inserts a new instance with a fresh Map reference", () => {
  resetSubscribers();
  const previousMap = subscriberInstances.value;
  const id = addSubscriber();
  assert.notStrictEqual(subscriberInstances.value, previousMap, "Map reference must change");
  assert.ok(subscriberInstances.value.has(id));
  assert.equal(getSubscriber(id)?.id, id);
});

test("addSubscriber generates unique ids", () => {
  resetSubscribers();
  const id1 = addSubscriber();
  const id2 = addSubscriber();
  const id3 = addSubscriber();
  assert.notEqual(id1, id2);
  assert.notEqual(id2, id3);
  assert.notEqual(id1, id3);
  assert.equal(subscriberInstances.value.size, 3);
});

test("removeSubscriber drops the entry and changes the Map reference", () => {
  resetSubscribers();
  const id = addSubscriber();
  const mapAfterAdd = subscriberInstances.value;
  removeSubscriber(id);
  assert.notStrictEqual(subscriberInstances.value, mapAfterAdd);
  assert.equal(subscriberInstances.value.has(id), false);
  assert.equal(getSubscriber(id), undefined);
});

// 存在しない id の削除は何もしない (例外を投げず、既存の購読も落とさない)。
// 空の Map と、既存の購読がある Map の両方で確かめる
test("removeSubscriber: 存在しない id の削除は何もしない", () => {
  resetSubscribers();
  // 空の Map でも例外にならず、何も積まない
  removeSubscriber("nonexistent");
  assert.equal(subscriberInstances.value.size, 0);

  // 既存の購読があるときも、存在しない id の削除でそのエントリを落とさない
  const id = addSubscriber();
  removeSubscriber("nonexistent");
  assert.equal(subscriberInstances.value.has(id), true);
  assert.equal(subscriberInstances.value.size, 1);
});

test("removeSubscriber does not throw when decoder / session are null", () => {
  resetSubscribers();
  const id = addSubscriber();
  const instance = getSubscriber(id);
  assert.ok(instance);
  // decoder / session が null のまま remove しても例外を投げず Map から消える。
  assert.equal(instance.decoder.value, null);
  assert.equal(instance.session.value, null);
  removeSubscriber(id);
  assert.equal(subscriberInstances.value.has(id), false);
});

test("subscriberIds reflects added and removed subscribers", () => {
  resetSubscribers();
  assert.deepEqual(subscriberIds.value, []);
  const id1 = addSubscriber();
  const id2 = addSubscriber();
  assert.deepEqual(subscriberIds.value, [id1, id2]);
  removeSubscriber(id1);
  assert.deepEqual(subscriberIds.value, [id2]);
});

test("hasActiveSubscriber tracks instance.subscriber.value updates", () => {
  resetSubscribers();
  assert.equal(hasActiveSubscriber.value, false);
  const id = addSubscriber();
  const instance = getSubscriber(id);
  assert.ok(instance);
  // subscriber.value が null のままなら false。
  assert.equal(hasActiveSubscriber.value, false);
  // subscriber.value を non-null に切り替えると true。
  // Subscriber の実装は WebTransport セッションを要求するため、テスト用の
  // Fake を代入する (型アサーションによるすり替えはしない)。
  instance.subscriber.value = new FakeSubscriber();
  assert.equal(hasActiveSubscriber.value, true);
  // null に戻すと false。
  instance.subscriber.value = null;
  assert.equal(hasActiveSubscriber.value, false);
});

// 購読の確立を待っている (isStarting) インスタンスを数えることは、hasActiveSubscriber の PBT が
// 任意の数のインスタンスで固定する

test("getSubscriberInstanceSignal returns the same signal for the same id (cached)", () => {
  resetSubscribers();
  const id = addSubscriber();
  const signalA = getSubscriberInstanceSignal(id);
  const signalB = getSubscriberInstanceSignal(id);
  assert.strictEqual(signalA, signalB);
});

test("getSubscriberInstanceSignal does not notify subscribers when other ids are added", () => {
  resetSubscribers();
  const id = addSubscriber();
  const instanceSignal = getSubscriberInstanceSignal(id);
  let notifyCount = 0;
  const dispose = effect(() => {
    // signal を参照して effect の依存として登録する (値自体は使わない)
    void instanceSignal.value;
    notifyCount += 1;
  });
  try {
    const initialCount = notifyCount;
    addSubscriber();
    addSubscriber();
    assert.equal(notifyCount, initialCount);
  } finally {
    dispose();
  }
});

test("getSubscriberInstanceSignal does not notify subscribers when other ids are removed", () => {
  resetSubscribers();
  const id = addSubscriber();
  const otherId = addSubscriber();
  const instanceSignal = getSubscriberInstanceSignal(id);
  let notifyCount = 0;
  const dispose = effect(() => {
    // signal を参照して effect の依存として登録する (値自体は使わない)
    void instanceSignal.value;
    notifyCount += 1;
  });
  try {
    const initialCount = notifyCount;
    removeSubscriber(otherId);
    assert.equal(notifyCount, initialCount);
  } finally {
    dispose();
  }
});

test("getSubscriberInstanceSignal notifies subscribers when its own id is removed", () => {
  resetSubscribers();
  const id = addSubscriber();
  const instanceSignal = getSubscriberInstanceSignal(id);
  let lastValue: unknown = "<unset>";
  const dispose = effect(() => {
    lastValue = instanceSignal.value;
  });
  try {
    assert.ok(lastValue !== undefined);
    removeSubscriber(id);
    assert.equal(lastValue, undefined);
  } finally {
    dispose();
  }
});

test("removeSubscriber clears the cached signal entry for the removed id", () => {
  resetSubscribers();
  const id = addSubscriber();
  // キャッシュエントリを生成する。
  getSubscriberInstanceSignal(id);
  assert.equal(subscriberInstanceSignalCache.has(id), true);
  removeSubscriber(id);
  assert.equal(subscriberInstanceSignalCache.has(id), false);
});

test("generateUniqueSubscriberId returns first candidate when no collision", () => {
  const candidates = ["subscriber-aaaaaaaa"];
  const result = generateUniqueSubscriberId(new Set(), () => {
    const next = candidates.shift();
    if (next === undefined) {
      throw new Error("generator が提供数より多く呼ばれた");
    }
    return next;
  });
  assert.equal(result, "subscriber-aaaaaaaa");
});

test("generateUniqueSubscriberId retries when first candidate collides", () => {
  const candidates = ["subscriber-aaaaaaaa", "subscriber-bbbbbbbb"];
  const result = generateUniqueSubscriberId(new Set(["subscriber-aaaaaaaa"]), () => {
    const next = candidates.shift();
    if (next === undefined) {
      throw new Error("generator が提供数より多く呼ばれた");
    }
    return next;
  });
  assert.equal(result, "subscriber-bbbbbbbb");
});

test("generateUniqueSubscriberId retries through multiple collisions", () => {
  const candidates = ["subscriber-aaaaaaaa", "subscriber-bbbbbbbb", "subscriber-cccccccc"];
  const result = generateUniqueSubscriberId(
    new Set(["subscriber-aaaaaaaa", "subscriber-bbbbbbbb"]),
    () => {
      const next = candidates.shift();
      if (next === undefined) {
        throw new Error("generator が提供数より多く呼ばれた");
      }
      return next;
    },
  );
  assert.equal(result, "subscriber-cccccccc");
});

test("hasActiveSubscriber notifies effect subscribers on change", () => {
  resetSubscribers();
  const observed: boolean[] = [];
  const dispose = effect(() => {
    observed.push(hasActiveSubscriber.value);
  });
  try {
    const id = addSubscriber();
    const instance = getSubscriber(id);
    assert.ok(instance);
    instance.subscriber.value = new FakeSubscriber();
    instance.subscriber.value = null;
  } finally {
    dispose();
  }
  // 最初の購読で false → 何らかの更新で true → null 化で false。
  assert.ok(observed.includes(false));
  assert.ok(observed.includes(true));
});

test("removeSubscriber sends catalog unsubscribe", () => {
  // 削除時に catalog 購読へ unsubscribe が送出されることの検証
  resetSubscribers();
  const id = addSubscriber();
  const instance = getSubscriber(id);
  assert.isDefined(instance);
  const calls: FakeCallLog = [];
  instance!.decoder.value = new RecordingDecoderWrapper({ label: "decoder.close", calls });
  instance!.session.value = new FakeSession({ label: "session.close", calls });
  const catalogSubscriber = new FakeSubscriber({ label: "catalog.unsubscribe", calls });
  instance!.catalogSubscriber.value = catalogSubscriber;
  removeSubscriber(id);
  // unsubscribe が 1 回だけ呼ばれ、state が closed になる
  assert.equal(catalogSubscriber.state, "closed");
  assert.equal(instance!.catalogSubscriber.value, null);
  assert.deepEqual(calls, ["decoder.close", "catalog.unsubscribe", "session.close"]);
});

test("removeSubscriber closes the audio decoder and unsubscribes the audio track", () => {
  // パネル削除時は Map から entry が先に消えるため hook 側の teardownSubscriber は
  // 早期 return し、実際に走るのはこの経路になる。映像と同じ順序で音声も解放すること
  resetSubscribers();
  const id = addSubscriber();
  const instance = getSubscriber(id);
  assert.isDefined(instance);
  const calls: FakeCallLog = [];
  instance!.decoder.value = new RecordingDecoderWrapper({ label: "decoder.close", calls });
  instance!.session.value = new FakeSession({ label: "session.close", calls });
  instance!.catalogSubscriber.value = new FakeSubscriber({ label: "catalog.unsubscribe", calls });
  const audioSubscriber = new FakeSubscriber({ label: "audio.unsubscribe", calls });
  instance!.audioSubscriber.value = audioSubscriber;
  instance!.audioDecoder.value = new RecordingAudioDecoderWrapper({
    label: "audioDecoder.close",
    calls,
  });
  instance!.audioDecoderConfigured.value = true;
  instance!.audioPlaybackEnabled.value = true;

  removeSubscriber(id);

  assert.equal(audioSubscriber.state, "closed");
  assert.equal(instance!.audioSubscriber.value, null);
  assert.equal(instance!.audioDecoder.value, null);
  assert.equal(instance!.audioDecoderConfigured.value, false);
  assert.equal(instance!.audioPlaybackEnabled.value, false);
  // decoder → audioDecoder → catalog → audio → session の順で送出されること
  assert.deepEqual(calls, [
    "decoder.close",
    "audioDecoder.close",
    "catalog.unsubscribe",
    "audio.unsubscribe",
    "session.close",
  ]);
  assert.isUndefined(getSubscriber(id));
});

test("removeSubscriber swallows catalog unsubscribe failure", async () => {
  // 削除時の unsubscribe 失敗を握り潰すことの検証。
  // 拒否の捕捉を microtask の flush で待ってから検証する
  resetSubscribers();
  const id = addSubscriber();
  const instance = getSubscriber(id);
  assert.isDefined(instance);
  const calls: FakeCallLog = [];
  instance!.session.value = new FakeSession({ label: "session.close", calls });
  instance!.catalogSubscriber.value = new FakeSubscriber({
    label: "catalog.unsubscribe",
    calls,
    unsubscribeError: new Error("unsubscribe failed"),
  });
  removeSubscriber(id);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(calls, ["catalog.unsubscribe", "session.close"]);
  assert.equal(instance!.catalogSubscriber.value, null);
  assert.isUndefined(getSubscriber(id));
});
