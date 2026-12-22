import { assert, test } from "vite-plus/test";
import { CMSF, decodeCatalogMessage, encodeCatalog } from "moqt-js";
import { createTestBidiSession } from "../../../src/testSupport/bidi";
import * as settings from "../signals/connectionSettings";
import * as pub from "../signals/publisher";
import { EVENT_TRACK_NAME } from "../utils/eventTimeline";
import {
  buildPublisherCatalog,
  buildPublisherCatalogOptionsFromSettings,
  buildPublisherLocmafCatalog,
  resolvePublisherTrackPlan,
  usePublisher,
} from "./usePublisher";

// マイクから取得した形式は配信全体で 1 つだが、音声を載せるのは選んだ namespace だけ。
const audioFormat = { sampleRate: 48000, channels: 2 };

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
