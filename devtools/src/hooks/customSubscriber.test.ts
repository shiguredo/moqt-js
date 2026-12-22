import { assert, test } from "vite-plus/test";
import { createCatalog, type CatalogTrack } from "moqt-js";
import { SubscriberImpl } from "../../../src/subscriber";
import { createTestBidiSession } from "../../../src/testSupport/bidi";
import { decodeC4mTokenInfo } from "../utils/c4m";
import { buildCatWithTrackNames } from "../utils/c4mTestSupport";
import { buildCustomPlan, emptyCustomTracks } from "../utils/customTracks";
import * as settings from "../signals/connectionSettings";
import * as sub from "../signals/subscriber";
import {
  applySubscribedStatus,
  closeSubscriberResources,
  failCustomMediaTrack,
  reportCustomTrackError,
  resetSubscriberState,
  resolveCustomSubscriberTracks,
  shouldSendSubscribeTracks,
  waitForCatalog,
} from "./useSubscriber";

// Track Name は種類を判定する根拠ではない。Catalog が広告した実際の名前を購読に使う。
const video: CatalogTrack = {
  name: "camera-1",
  packaging: "loc",
  isLive: true,
  role: "video",
  codec: "vp8",
  framerate: 30,
  bitrate: 1_000_000,
};
const audio: CatalogTrack = {
  name: "mic-1",
  packaging: "loc",
  isLive: true,
  role: "audio",
  codec: "opus",
  samplerate: 48_000,
  channelConfig: "2",
  bitrate: 128_000,
};
const events: CatalogTrack = {
  name: "chat",
  packaging: "eventtimeline",
  isLive: true,
  eventType: "com.example.chat",
};

test("Custom では同じ Catalog にある 3 種類のうち選択したトラックだけを購読する", () => {
  const catalog = createCatalog([video, audio, events]);
  // 映像も音声も購読しないときはメディア再生の経路そのものを作らない。
  for (const wantVideo of [true, false]) {
    for (const wantAudio of [true, false]) {
      for (const wantEvents of [true, false]) {
        if (!wantVideo && !wantAudio && !wantEvents) continue;
        const selected = resolveCustomSubscriberTracks(catalog, {
          namespace: ["alice"],
          video: wantVideo,
          audio: wantAudio,
          events: wantEvents,
        });
        assert.equal(selected.media === null, !wantVideo && !wantAudio);
        assert.equal(selected.media?.video?.name, wantVideo ? "camera-1" : undefined);
        assert.equal(selected.media?.audio?.name, wantAudio ? "mic-1" : undefined);
        assert.equal(selected.events?.name, wantEvents ? "chat" : undefined);
        assert.deepEqual(selected.missing, []);
      }
    }
  }
});

test("Custom では Catalog 内の実名を CAT と照合してから各種類の先頭を選ぶ", async () => {
  const cat = await buildCatWithTrackNames(["catalog", "audio", "camera-2", "events"]);
  const claim = decodeC4mTokenInfo(cat)?.moqtClaim;
  if (!claim) assert.fail("テスト用 CAT のクレームがない");
  const access = { claim, audio: "audio", video: "video" };
  const group = { namespace: ["15551", "spam"], audio: true, video: true, events: true, access };
  // 最初に広告された camera-1 と mic-1、chat はいずれも選べない。
  const catalog = createCatalog([audio, video, { ...video, name: "camera-2" }, events]);
  const selected = resolveCustomSubscriberTracks(catalog, group);
  assert.equal(selected.media?.video?.name, "camera-2");
  assert.isUndefined(selected.media?.audio);
  assert.isUndefined(selected.events);
  assert.deepEqual(selected.missing, ["Audio", "Events"]);
  assert.throws(
    () => resolveCustomSubscriberTracks(catalog, { ...group, namespace: ["other"] }),
    /CAT/,
  );
});

test("Custom で CAT が許可する複数の非既定名から選んだ名前を購読する", async () => {
  const cat = await buildCatWithTrackNames(["catalog", "camera-1", "camera-2"]);
  const claim = decodeC4mTokenInfo(cat)?.moqtClaim;
  if (!claim) assert.fail("テスト用 CAT のクレームがない");
  const tracks = emptyCustomTracks();
  tracks.video.subscribe = true;
  const plan = buildCustomPlan(tracks, "15551-spam", { claim, audio: "audio", video: "camera-2" });
  const group = plan.subscribe[0];
  if (!group) assert.fail("映像の購読先がない");
  const catalog = createCatalog([video, { ...video, name: "camera-2" }]);
  assert.equal(resolveCustomSubscriberTracks(catalog, group).media?.video?.name, "camera-2");
  // 指定したトラックがなければ、別の許可済みトラックに勝手に切り替えない。
  assert.throws(() => resolveCustomSubscriberTracks(createCatalog([video]), group), /Video/);
});

test("Custom では Events だけの Catalog でも購読でき、広告されていない種類を区別する", () => {
  const selected = resolveCustomSubscriberTracks(createCatalog([events]), {
    namespace: ["room", "bob"],
    audio: true,
    video: false,
    events: true,
  });
  assert.isNull(selected.media);
  assert.equal(selected.events?.name, "chat");
  assert.deepEqual(selected.missing, ["Audio"]);
});

test("Custom の指定が Catalog に無ければ、未選択の映像へ切り替えずに失敗する", () => {
  assert.throws(
    () =>
      resolveCustomSubscriberTracks(createCatalog([video]), {
        namespace: ["alice"],
        audio: false,
        video: false,
        events: true,
      }),
    /Events/,
  );
});

test("Custom の購読では SUBSCRIBE_TRACKS を送らず、削除時には自分の映像も解除する", () => {
  const id = sub.addSubscriber({ sharedSession: true });
  const instance = sub.getSubscriber(id);
  assert.isDefined(instance);
  const track = new SubscriberImpl(["alice"], "camera-1", 0n, 0n, () => {});
  try {
    // Namespace 全体の購読を許すと、未選択の種類まで PUBLISH によって配信される。
    instance.subscribeTracksEnabled.value = true;
    assert.isFalse(shouldSendSubscribeTracks(instance));
    instance.subscriber.value = track;
  } finally {
    sub.removeSubscriber(id);
  }
  assert.equal(track.state, "closed");
});

test("Custom の最後の購読が失敗しても親が無効にした接続設定は戻さない", () => {
  const id = sub.addSubscriber({ sharedSession: true });
  const instance = sub.getSubscriber(id);
  assert.isDefined(instance);
  const disabled = settings.settingsDisabled.value;
  try {
    settings.settingsDisabled.value = true;
    instance.isStarting.value = true;
    resetSubscriberState(instance, {
      video: { current: Promise.resolve() },
      audio: { current: Promise.resolve() },
    });
    assert.isFalse(instance.isStarting.value);
    assert.isTrue(settings.settingsDisabled.value);
  } finally {
    sub.removeSubscriber(id);
    settings.settingsDisabled.value = disabled;
  }
});

test("Custom の 1 つの Namespace の後始末は、同じ Session の別の購読を閉じない", async () => {
  const { impl } = createTestBidiSession();
  const alice = sub.createSubscriberInstance("alice", { sharedSession: true });
  const bob = sub.createSubscriberInstance("bob", { sharedSession: true });
  const videoTrack = new SubscriberImpl(["alice"], "camera-1", 0n, 0n, () => {});
  const eventTrack = new SubscriberImpl(["bob"], "chat", 2n, 1n, () => {});
  try {
    alice.session.value = impl;
    alice.subscriber.value = videoTrack;
    bob.session.value = impl;
    bob.eventSubscriber.value = eventTrack;
    // 失敗時と親からの終了時に続けて後始末が呼ばれる場合も同じ。
    closeSubscriberResources(alice, null);
    closeSubscriberResources(alice, null);
    assert.isNull(alice.session.value);
    assert.equal(videoTrack.state, "closed");
    assert.strictEqual(bob.session.value, impl);
    assert.equal(impl.state, "connected");
    assert.equal(eventTrack.state, "active");
    assert.isTrue(sub.hasEstablishedSubscription(bob));
    closeSubscriberResources(bob, null);
    assert.equal(eventTrack.state, "closed");
    assert.equal(impl.state, "connected");
  } finally {
    await impl.close();
  }
});

test("同じ Namespace の映像が失敗しても音声と Events は購読を続ける", async () => {
  const { impl } = createTestBidiSession();
  const instance = sub.createSubscriberInstance("alice", { sharedSession: true });
  const videoTrack = new SubscriberImpl(["alice"], "camera-1", 0n, 0n, () => {});
  const audioTrack = new SubscriberImpl(["alice"], "mic-1", 2n, 1n, () => {});
  const eventTrack = new SubscriberImpl(["alice"], "chat", 4n, 2n, () => {});
  try {
    instance.session.value = impl;
    instance.subscriber.value = videoTrack;
    instance.audioSubscriber.value = audioTrack;
    instance.eventSubscriber.value = eventTrack;
    failCustomMediaTrack(instance, "video", new Error("Decoder failed"));
    assert.equal(videoTrack.state, "closed");
    assert.isNull(instance.subscriber.value);
    assert.equal(audioTrack.state, "active");
    assert.equal(eventTrack.state, "active");
    // 音声も失敗しても、受信済みのエラーやメッセージの購読は残る。
    failCustomMediaTrack(instance, "audio", new Error("Unsupported codec"));
    assert.equal(audioTrack.state, "closed");
    assert.equal(eventTrack.state, "active");
    assert.include(instance.statusMessage.value, "Video: Decoder failed");
    assert.include(instance.statusMessage.value, "Audio: Unsupported codec");
    assert.strictEqual(instance.session.value, impl);
    assert.equal(impl.state, "connected");
  } finally {
    closeSubscriberResources(instance, null);
    await impl.close();
  }
});

test("一部の購読が失敗した後に他の種類を購読しても、種類ごとの最新の失敗を表示する", async () => {
  const { impl } = createTestBidiSession();
  const instance = sub.createSubscriberInstance("alice", { sharedSession: true });
  try {
    instance.session.value = impl;
    // 確立前の通知と確立後の通知が前後しても、他の種類のエラーを消さない。
    reportCustomTrackError(instance, "events", "Rejected");
    reportCustomTrackError(instance, "audio", "Unsupported codec");
    reportCustomTrackError(instance, "events", "Stream closed");
    applySubscribedStatus(instance);
    assert.equal(instance.status.value, "error");
    assert.include(instance.statusMessage.value, "Events: Stream closed");
    assert.include(instance.statusMessage.value, "Audio: Unsupported codec");
    assert.notInclude(instance.statusMessage.value, "Rejected");
    // 購読終了後に届いた通知は、確定した表示へ反映しない。
    closeSubscriberResources(instance, null);
    reportCustomTrackError(instance, "events", "Late error");
    assert.notInclude(instance.statusMessage.value, "Late error");
  } finally {
    await impl.close();
  }
});

test("Catalog 待ちの中断は応答やタイムアウトを待たずに伝わる", async () => {
  const controller = new AbortController();
  const pending = waitForCatalog(new Promise<never>(() => {}), 60_000, controller.signal);
  controller.abort();
  assert.strictEqual(await pending.catch((error: unknown) => error), controller.signal.reason);
});
