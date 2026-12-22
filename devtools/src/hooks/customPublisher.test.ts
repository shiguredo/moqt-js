import { assert, onTestFinished, test } from "vite-plus/test";
import { C4M, CMSF, decodeCatalogMessage, encodeCatalog, RequestErrorCode } from "moqt-js";
import { createRef, h } from "preact";
import prerender from "preact-iso/prerender";
import { ControlStreamReader, ControlStreamWriter } from "../../../src/controlStream";
import { decodePublishPayload } from "../../../src/message/publish";
import { encodeRequestErrorPayload, encodeRequestOkPayload } from "../../../src/message/session";
import { decodeSubscribePayload, encodeSubscribeOkPayload } from "../../../src/message/subscribe";
import { decodeTrackStatusPayload } from "../../../src/message/trackstatus";
import { MessageType, ObjectStatus } from "../../../src/message/types";
import { SessionImpl } from "../../../src/session";
import { SubscriberImpl } from "../../../src/subscriber";
import {
  createTestBidiSession,
  createTestWebTransport,
  waitForCondition,
} from "../../../src/testSupport/bidi";
import * as settings from "../signals/connectionSettings";
import * as pub from "../signals/publisher";
import * as sub from "../signals/subscriber";
import { buildCustomPlan, emptyCustomTracks } from "../utils/customTracks";
import { EVENT_TRACK_NAME } from "../utils/eventTimeline";
import {
  buildPublisherCatalog,
  buildPublisherCatalogOptionsFromSettings,
  buildPublisherLocmafCatalog,
  resolvePublisherTrackPlan,
  usePublisher,
} from "./usePublisher";
import { useSubscriber } from "./useSubscriber";

// マイクから取得した形式は配信全体で 1 つだが、音声を載せるのは選んだ namespace だけ。
const audioFormat = { sampleRate: 48000, channels: 2 };

// 実際の Session が送った制御メッセージを読み、その双方向ストリームに応答する。
// 購読先も指定し、配信側の事前照会や PUBLISH が購読先へ漏れないことを確認する。
function startMessages(publisher: ReturnType<typeof usePublisher>, claim?: C4M.MoqtClaim) {
  const tracks = emptyCustomTracks();
  tracks.events = {
    publish: true,
    publishNamespace: "room-alice",
    subscribe: true,
    subscribeNamespaces: ["room-bob"],
  };
  const plan = buildCustomPlan(tracks, null, claim && { claim, audio: "audio", video: "video" });
  const { transport, bidirectionalStreams } = createTestWebTransport();
  const session = new SessionImpl(transport, {});
  session.controlWriter = new ControlStreamWriter();
  const controller = new AbortController();
  const status = pub.pubStatus.value;
  const message = pub.pubStatusMessage.value;
  const starting = publisher.startCustomPublishing(session, plan.publish, controller.signal);
  onTestFinished(async () => {
    controller.abort();
    await session.close();
    await starting;
    pub.pubStatus.value = status;
    pub.pubStatusMessage.value = message;
  });
  async function request(
    index: number,
    type:
      | typeof MessageType.TRACK_STATUS
      | typeof MessageType.PUBLISH
      | typeof MessageType.SUBSCRIBE,
  ) {
    await waitForCondition(
      () => Boolean(bidirectionalStreams[index]?.written.length),
      `要求 ${index} の送信`,
    );
    const stream = bidirectionalStreams[index]!;
    const [frame] = new ControlStreamReader().feed(stream.written[0]!);
    assert.isDefined(frame);
    assert.equal(frame.type, type);
    const decoded =
      type === MessageType.TRACK_STATUS
        ? decodeTrackStatusPayload(frame.payload)
        : type === MessageType.PUBLISH
          ? decodePublishPayload(frame.payload)
          : decodeSubscribePayload(frame.payload);
    const decoder = new TextDecoder();
    assert.deepEqual(
      decoded.trackNamespace.tuple.map((field) => decoder.decode(field)),
      ["room", type === MessageType.SUBSCRIBE ? "bob" : "alice"],
    );
    const writer = new ControlStreamWriter();
    return {
      name: decoder.decode(decoded.trackName),
      accept() {
        if (type === MessageType.SUBSCRIBE) {
          const payload = encodeSubscribeOkPayload({
            type: MessageType.SUBSCRIBE_OK,
            trackAlias: BigInt(index),
            parameters: [],
            trackProperties: [],
          });
          stream.readableController.enqueue(writer.encode(MessageType.SUBSCRIBE_OK, payload));
          return;
        }
        const payload = encodeRequestOkPayload({
          type: MessageType.REQUEST_OK,
          parameters: [],
          trackProperties: [],
        });
        stream.readableController.enqueue(writer.encode(MessageType.REQUEST_OK, payload));
        if (type === MessageType.TRACK_STATUS) stream.readableController.close();
      },
      reject(code: RequestErrorCode, reasonPhrase: string) {
        const payload = encodeRequestErrorPayload({
          type: MessageType.REQUEST_ERROR,
          errorCode: BigInt(code),
          retryInterval: 0n,
          reasonPhrase,
        });
        stream.readableController.enqueue(writer.encode(MessageType.REQUEST_ERROR, payload));
        stream.readableController.close();
      },
    };
  }
  return { request, starting, session, bidirectionalStreams, plan };
}

test("Custom: 既存の Events を検出したら Catalog も配信せず、購読用の接続は残す", async () => {
  const { request, starting, session, bidirectionalStreams } = startMessages(usePublisher());
  const checks = [
    await request(0, MessageType.TRACK_STATUS),
    await request(1, MessageType.TRACK_STATUS),
  ];
  assert.sameMembers(
    checks.map(({ name }) => name),
    ["catalog", "events"],
  );
  // 他の照会が未応答でも、競合が確定した時点で配信を打ち切る。
  checks.find(({ name }) => name === "events")!.accept();
  await starting;
  assert.lengthOf(bidirectionalStreams, 2);
  assert.equal(pub.pubStatus.value, "error");
  assert.include(pub.pubStatusMessage.value, "room-alice--events");
  assert.include(pub.pubStatusMessage.value, "another publisher");
  assert.isFalse(pub.isPublishing.value);
  assert.isNull(pub.pubSession.value);
  assert.equal(session.state, "connected");
});

test("Custom: CAT が Catalog だけの照会を許可した場合も既存の配信を検出する", async () => {
  const status = C4M.createMoqtScope(["TrackStatus"]);
  status.track = C4M.exactMatch(new TextEncoder().encode("catalog"));
  const { request, starting, bidirectionalStreams } = startMessages(usePublisher(), {
    scopes: [C4M.createMoqtScope(["Publish", "Subscribe"]), status],
  });
  const check = await request(0, MessageType.TRACK_STATUS);
  assert.equal(check.name, "catalog");
  check.accept();
  await starting;
  assert.lengthOf(bidirectionalStreams, 1);
  assert.include(pub.pubStatusMessage.value, "room-alice--catalog");
  assert.include(pub.pubStatusMessage.value, "another publisher");
});

test("Custom: 照会の拒否とトラックの不在は競合とみなさず、PUBLISH の拒否理由を表示する", async () => {
  const { request, starting } = startMessages(usePublisher());
  const first = await request(0, MessageType.TRACK_STATUS);
  const second = await request(1, MessageType.TRACK_STATUS);
  first.reject(RequestErrorCode.UNAUTHORIZED, "Not allowed");
  second.reject(RequestErrorCode.DOES_NOT_EXIST, "Not found");
  const catalog = await request(2, MessageType.PUBLISH);
  assert.equal(catalog.name, "catalog");
  catalog.reject(RequestErrorCode.UNAVAILABLE, "Insufficient stream credit");
  await starting;
  assert.include(pub.pubStatusMessage.value, "room-alice--catalog");
  assert.include(pub.pubStatusMessage.value, "Insufficient stream credit");
  assert.notInclude(pub.pubStatusMessage.value, "another publisher");
});

test("Custom: Events が拒否されたら、先に配信した Catalog を終了して拒否理由を表示する", async () => {
  const { request, starting, session } = startMessages(usePublisher(), {
    scopes: [C4M.createMoqtScope(["Publish", "Subscribe"])],
  });
  const catalog = await request(0, MessageType.PUBLISH);
  catalog.accept();
  const events = await request(1, MessageType.PUBLISH);
  assert.equal(events.name, "events");
  // 拒否理由は相手が指定する。制御文字で別の行や逆向きの表示を作らせない。
  events.reject(RequestErrorCode.UNAVAILABLE, "Publisher\nalready exists\u202E");
  await starting;
  assert.include(pub.pubStatusMessage.value, "room-alice--events: Publisher already exists");
  assert.notInclude(pub.pubStatusMessage.value, "\u202E");
  assert.equal(pub.pubStatus.value, "error");
  assert.isNull(pub.eventPublisher.value);
  await waitForCondition(() => session.publishers.size === 0, "配信済みの Catalog の終了");
  assert.equal(session.state, "connected");
});

test("Custom: 照会権限なしでも Message の配信先と購読先に同じ接続で PUBLISH と SUBSCRIBE を送る", async () => {
  const { request, starting, bidirectionalStreams, session, plan } = startMessages(usePublisher(), {
    scopes: [C4M.createMoqtScope(["Publish", "Subscribe"])],
  });
  const catalog = await request(0, MessageType.PUBLISH);
  assert.equal(catalog.name, "catalog");
  catalog.accept();
  const events = await request(1, MessageType.PUBLISH);
  assert.equal(events.name, "events");
  events.accept();
  await starting;
  assert.lengthOf(bidirectionalStreams, 2);
  assert.isTrue(pub.isPublishing.value);
  assert.equal(pub.eventPublisher.value?.state, "active");

  // Preact のコンポーネント内で購読フックを作り、配信に使った Session をそのまま渡す。
  const id = sub.addSubscriber({ sharedSession: true });
  const instance = sub.getSubscriber(id);
  assert.isDefined(instance);
  let subscriber!: ReturnType<typeof useSubscriber>;
  function Receiver() {
    subscriber = useSubscriber(id, createRef<HTMLCanvasElement>());
    return null;
  }
  await prerender(h(Receiver, {}));
  onTestFinished(() => {
    subscriber.cleanupCustomSubscriber();
    sub.removeSubscriber(id);
  });
  const [group] = plan.subscribe;
  assert.isDefined(group);
  const subscribing = subscriber.startCustomSubscribing(session, group);
  const remoteCatalog = await request(2, MessageType.SUBSCRIBE);
  assert.equal(remoteCatalog.name, "catalog");
  remoteCatalog.accept();
  await waitForCondition(
    () => instance.catalogSubscriber.value !== null,
    "購読先の Catalog の確立",
  );

  // 配信先の既定名ではなく、購読先の Catalog が示す名前で次の SUBSCRIBE を送る。
  const options = buildPublisherCatalogOptionsFromSettings(audioFormat, group);
  const remote = buildPublisherCatalog(options);
  remote.tracks[0]!.name = "chat";
  const receiver = instance.catalogSubscriber.value;
  assert.instanceOf(receiver, SubscriberImpl);
  receiver.handleObject({
    groupId: 1n,
    objectId: 0n,
    status: ObjectStatus.NORMAL,
    payload: encodeCatalog(remote),
  });
  const chat = await request(3, MessageType.SUBSCRIBE);
  assert.equal(chat.name, "chat");
  chat.accept();
  await subscribing;
  assert.equal(instance.status.value, "connected");
  assert.isNotNull(instance.eventSubscriber.value);
  assert.equal(pub.eventPublisher.value?.state, "active");
  assert.lengthOf(bidirectionalStreams, 4);
});

test("Custom: 配信の開始を中断しても、借りた接続を閉じたり設定を解放したりしない", async () => {
  const { impl } = createTestBidiSession();
  const controller = new AbortController();
  const disabled = settings.settingsDisabled.value;
  try {
    settings.settingsDisabled.value = true;
    const starting = usePublisher().startCustomPublishing(
      impl,
      [{ namespace: ["alice"], audio: false, video: false, events: true }],
      controller.signal,
    );
    // 開始処理が待っている間も、親から渡された Session をそのまま使う。
    assert.strictEqual(pub.pubSession.value, impl);
    assert.isTrue(pub.isStarting.value);
    controller.abort();
    await starting;
    assert.isFalse(pub.isStarting.value);
    assert.isNull(pub.pubSession.value);
    assert.isTrue(settings.settingsDisabled.value);
    assert.equal(impl.state, "connected");
  } finally {
    controller.abort();
    settings.settingsDisabled.value = disabled;
    await impl.close();
  }
});

test("Custom: Events 単独のときに未選択の映像と音声の設定を参照しない", () => {
  const resolution = settings.resolution.value;
  const packaging = settings.packaging.value;
  try {
    settings.resolution.value = "1280";
    settings.packaging.value = "locmaf";
    const messages = { namespace: ["chat"], audio: false, video: false, events: true };
    const plan = resolvePublisherTrackPlan([messages]);
    // 映像と音声はエンコーダーもデバイス取得も無効にする。暗号化も LOCMAF のみの設定。
    assert.equal(plan.videoSource, "none");
    assert.equal(plan.audioSource, "none");
    assert.equal(plan.packaging, "loc");
    assert.equal(plan.eventGroup, messages);
    assert.isNull(plan.resolution);
  } finally {
    settings.resolution.value = resolution;
    settings.packaging.value = packaging;
  }
});

test("Custom: 映像と Events が別の namespace なら同じトラック名でも開始できる", () => {
  const name = settings.videoTrackName.value;
  const source = settings.videoSource.value;
  try {
    settings.videoSource.value = "dummy";
    settings.videoTrackName.value = EVENT_TRACK_NAME;
    const video = { namespace: ["camera"], audio: false, video: true, events: false };
    const messages = { namespace: ["chat"], audio: false, video: false, events: true };
    const plan = resolvePublisherTrackPlan([video, messages]);
    assert.equal(plan.videoGroup, video);
    assert.equal(plan.eventGroup, messages);
    assert.throws(() => resolvePublisherTrackPlan([{ ...video, events: true }]), /must be unique/);
    // 明示選択したソースを開始できなければ別のトラックだけを暗黙に広告しない。
    settings.videoSource.value = "none";
    assert.throws(() => resolvePublisherTrackPlan([video, messages]), /video source/);
  } finally {
    settings.videoTrackName.value = name;
    settings.videoSource.value = source;
  }
});

test("Custom: 映像と Events をまとめ、別の namespace の音声を依存先に含めない", () => {
  const video = buildPublisherCatalogOptionsFromSettings(audioFormat, {
    namespace: ["room", "screen"],
    video: true,
    audio: false,
    events: true,
  });
  const audio = buildPublisherCatalogOptionsFromSettings(audioFormat, {
    namespace: ["room", "mic"],
    video: false,
    audio: true,
    events: false,
  });

  // 購読側の検証は同じ catalog 内で依存先を解決するため、実際のバイト列を復号する。
  const screen = decodeCatalogMessage(encodeCatalog(buildPublisherCatalog(video)));
  const mic = decodeCatalogMessage(encodeCatalog(buildPublisherCatalog(audio)));
  if (!("version" in screen) || !("version" in mic)) throw new Error("完全なカタログが必要");
  assert.deepEqual(
    screen.tracks.map((track) => track.name),
    [settings.videoTrackName.value, EVENT_TRACK_NAME],
  );
  assert.deepEqual(screen.tracks[1]?.depends, [settings.videoTrackName.value]);
  assert.deepEqual(
    mic.tracks.map((track) => track.name),
    [settings.audioTrackName.value],
  );
});

test("Custom: LOCMAF 設定でも Events 単独の namespace はメディアに依存しない MSF になる", () => {
  const previous = settings.packaging.value;
  settings.packaging.value = "locmaf";
  try {
    const options = buildPublisherCatalogOptionsFromSettings(audioFormat, {
      namespace: ["messages"],
      video: false,
      audio: false,
      events: true,
    });
    const catalog = decodeCatalogMessage(encodeCatalog(buildPublisherCatalog(options)));
    if (!("version" in catalog)) throw new Error("完全なカタログが必要");
    assert.deepEqual(
      catalog.tracks.map((track) => track.name),
      [EVENT_TRACK_NAME],
    );
    assert.isUndefined(catalog.tracks[0]?.depends);
  } finally {
    settings.packaging.value = previous;
  }
});

test("Custom: 同名の音声と映像を別の namespace へ分けた場合だけそれぞれの CMAF Header が解決する", () => {
  const previousAudio = settings.audioTrackName.value;
  const previousVideo = settings.videoTrackName.value;
  settings.videoTrackName.value = "live";
  settings.audioTrackName.value = "live";
  try {
    // 名前の一意性は namespace の中だけで必要。ヘッダーにも別の種類を混ぜない。
    for (const role of ["audio", "video"]) {
      const options = buildPublisherCatalogOptionsFromSettings(audioFormat, {
        namespace: [role],
        video: role === "video",
        audio: role === "audio",
        events: false,
      });
      const catalog = CMSF.decodeCmsfCatalog(buildPublisherLocmafCatalog(options).bytes);
      assert.deepEqual(
        catalog.tracks.map((track) => track.role),
        [role],
      );
      assert.deepEqual(
        catalog.initDataList?.map((entry) => entry.id),
        [`init-${role}`],
      );
    }
    const combined = buildPublisherCatalogOptionsFromSettings(audioFormat, {
      namespace: ["all"],
      video: true,
      audio: true,
      events: false,
    });
    assert.throws(() => buildPublisherCatalog(combined), /must be unique/);
  } finally {
    settings.audioTrackName.value = previousAudio;
    settings.videoTrackName.value = previousVideo;
  }
});

test("Custom: 映像を選択しないプレビューでは映像の設定を検証せず入力を取得しない", async () => {
  const previous = settings.resolution.value;
  const publisher = usePublisher();
  // 映像の設定が不正でも、音声だけのプレビューや Events の開始を妨げない。
  settings.resolution.value = "1280";
  try {
    await publisher.startPreview({ audio: false, video: false });
    assert.isTrue(pub.isPreviewActive.value);
    assert.isNull(pub.mediaStream.value);
    assert.isNull(pub.audioStream.value);
    assert.equal(pub.pubStatusMessage.value, "Preview: no video");
  } finally {
    publisher.stopPreview();
    settings.resolution.value = previous;
  }
});

test("Custom: 取得完了を待たずにプレビューを閉じても、完了時に再表示されない", async () => {
  // 再描画後の別のハンドラーからも、開始側が待機しているプレビューを破棄できる。
  const previous = settings.audioSource.value;
  settings.audioSource.value = "none";
  try {
    const starting = usePublisher().startPreview({ audio: true, video: false });
    usePublisher().stopPreview();
    await starting;
    assert.isFalse(pub.isPreviewActive.value);
    assert.equal(pub.pubStatusMessage.value, "Ready to publish");
  } finally {
    usePublisher().stopPreview();
    settings.audioSource.value = previous;
  }
});
