import { C4M } from "moqt-js";
import { assert, test } from "vite-plus/test";
import {
  buildCat,
  buildCatWithoutMoqtClaim,
  buildCatWithTrackNames,
} from "../utils/c4mTestSupport";
import { buildCustomPlan, emptyCustomTracks, selectCustomTracks } from "../utils/customTracks";
import * as settings from "./connectionSettings";
import { pubCandidateSelection } from "./publisher";

const encoder = new TextEncoder();
const uri = "moqt://example.com/moqt#msf:15551-spam--catalog";

// 方向、名前空間、トラック名の許可を異なるスコープから寄せ集めないことを確かめる。
function scope(action: C4M.MoqtAction, track: C4M.Match, field = "spam") {
  const value = C4M.createMoqtScope([action]);
  for (const name of ["15551", field]) {
    value.namespace.push(C4M.namespaceMatchValue(C4M.exactMatch(encoder.encode(name))));
  }
  value.namespace.push(C4M.namespaceMatchEnd());
  value.track = track;
  return value;
}

function exact(name: string) {
  return C4M.exactMatch(encoder.encode(name));
}

function reset(): void {
  settings.activeCustomTarget.value = null;
  settings.applyRelayUriInput("");
  settings.clearImportedC4mToken();
  settings.fragment.value = "";
  settings.serverUrlPoolEnabled.value = false;
  settings.serverUrlCandidates.value = [];
  pubCandidateSelection.value = { mode: "auto" };
  settings.refreshMsfFragmentSettings();
  settings.customTracks.value = emptyCustomTracks();
  settings.audioTrackName.value = "audio";
  settings.videoTrackName.value = "video";
  settings.mode.value = "both";
}

test("Custom は共有 URL の復元と全選択の両方で CAT の方向と名前空間を守る", async () => {
  const cat = await buildCat([
    scope("Publish", exact("catalog")),
    scope("Subscribe", exact("catalog")),
    scope("Publish", C4M.suffixMatch(encoder.encode("dio"))),
    scope("Subscribe", C4M.prefixMatch(encoder.encode("vid"))),
    scope("Publish", exact("video"), "other"),
    scope("Fetch", exact("events")),
  ]);
  try {
    const query = new URLSearchParams(
      "mode=custom&publishAudio=&publishVideo=&subscribeVideo=&subscribeEvents=",
    );
    query.set("url", `${uri}&cat=${cat}`);
    settings.initFromUrl(query.toString());
    const { tracks, allowed } = settings.customTrackSelection.value;
    assert.isTrue(tracks.audio.publish);
    assert.isTrue(tracks.video.subscribe);
    assert.isFalse(tracks.video.publish);
    assert.isFalse(tracks.events.subscribe);
    assert.isFalse(allowed.audio.subscribe);
    assert.isFalse(allowed.events.publish);
    // URL の再出力でチェックできない行を復活させない。
    settings.customTracks.value = selectCustomTracks(emptyCustomTracks(), true);
    const params = new URLSearchParams(settings.buildQueryString());
    assert.deepEqual(
      [...params.keys()].filter((key) => /^(publish|subscribe)(Audio|Video|Events)$/.test(key)),
      ["publishAudio", "subscribeVideo"],
    );
    assert.equal(params.get("publishAudio"), "15551-spam");
    assert.deepEqual(params.getAll("subscribeVideo"), ["15551-spam"]);
  } finally {
    reset();
  }
});

test("Custom の名前の候補には同じ名前空間と方向で使える名前だけを出す", async () => {
  const cat = await buildCat([
    scope("Publish", exact("catalog")),
    scope("Publish", exact("audio")),
    scope("Publish", exact("events")),
    scope("Publish", exact("cam-1")),
    scope("Publish", exact("cam-2"), "other"),
    // Catalog の購読は許可されていない。購読用の prefix で自由入力に戻さない。
    scope("Subscribe", C4M.prefixMatch(encoder.encode("cam"))),
  ]);
  try {
    settings.mode.value = "custom";
    settings.applyRelayUriInput(`${uri}&cat=${cat}`);
    assert.deepEqual(settings.customTrackSelection.value.names?.video, ["cam-1"]);
    for (const name of ["catalog", "events", "audio", "cam-2"]) {
      settings.videoTrackName.value = name;
      assert.isFalse(settings.customTrackSelection.value.allowed.video.publish);
    }
    settings.videoTrackName.value = "cam-1";
    assert.isTrue(settings.customTrackSelection.value.allowed.video.publish);
  } finally {
    reset();
  }
});

test("Custom は既定名も許可する CAT で、共有した名前の配信と購読を区別する", async () => {
  const cat = await buildCat([
    scope("Publish", exact("catalog")),
    scope("Publish", exact("cam-1")),
    scope("Subscribe", exact("catalog")),
    scope("Subscribe", exact("video")),
  ]);
  try {
    settings.mode.value = "custom";
    settings.applyRelayUriInput(`${uri}&cat=${cat}`);
    settings.videoTrackName.value = "cam-1";
    settings.customTracks.value = selectCustomTracks(emptyCustomTracks(), true);
    const query = settings.buildQueryString();
    reset();
    settings.initFromUrl(query);
    assert.equal(settings.videoTrackName.value, "cam-1");
    const { tracks, allowed } = settings.customTrackSelection.value;
    assert.isTrue(tracks.video.publish);
    assert.isFalse(allowed.video.subscribe);
    // 既定名の許可を手入力した別の名前に適用しない。
    settings.videoTrackName.value = "cam-2";
    assert.isFalse(settings.customTrackSelection.value.allowed.video.subscribe);
    assert.isFalse(new URLSearchParams(settings.buildQueryString()).has("videoTrackName"));
    // Copy URL で復元した後も、欄から CAT を取り除けばその許可による制限は残らない。
    settings.applyRelayUriInput("moqt://example.com/moqt");
    assert.isUndefined(settings.customTrackSelection.value.access);
    assert.isNull(settings.customTrackSelection.value.fixedNamespace);
  } finally {
    reset();
  }
});

test("Custom は CAT の差し替えで再判定し、不正な CAT と未指定を区別する", async () => {
  try {
    settings.mode.value = "custom";
    settings.applyRelayUriInput(`${uri}&cat`);
    assert.isFalse(settings.customTrackSelection.value.allowed.audio.publish);
    for (const cat of [await buildCatWithoutMoqtClaim(), "QUFB", "!", ""]) {
      settings.applyRelayUriInput(`${uri}&cat=${cat}`);
      const { allowed } = settings.customTrackSelection.value;
      assert.isTrue(Object.values(allowed).every((row) => !row.publish && !row.subscribe));
    }
    const cat = await buildCatWithTrackNames(["catalog", "events"]);
    settings.applyRelayUriInput(`${uri}&cat=${cat}`);
    assert.isTrue(settings.customTrackSelection.value.allowed.events.subscribe);
    assert.isFalse(settings.customTrackSelection.value.allowed.video.publish);
    // 同じフィールドで始まっても、末尾指定を越える名前空間には適用しない。
    settings.applyRelayUriInput(`${uri.replace("spam", "spam-more")}&cat=${cat}`);
    assert.isFalse(settings.customTrackSelection.value.allowed.events.subscribe);
    settings.applyRelayUriInput(uri);
    assert.isTrue(
      Object.values(settings.customTrackSelection.value.allowed).every(
        (row) => row.publish && row.subscribe,
      ),
    );
  } finally {
    reset();
  }
});

test("Custom の開始時は実際の配信名と同じ方向の Catalog の両方を検証する", async () => {
  const cat = await buildCat([
    scope("Publish", exact("catalog")),
    scope("Publish", C4M.prefixMatch(encoder.encode("cam-"))),
    scope("Subscribe", exact("video")),
  ]);
  try {
    settings.mode.value = "custom";
    settings.applyRelayUriInput(`${uri}&cat=${cat}`);
    const tracks = emptyCustomTracks();
    tracks.video.publish = true;
    const { fixedNamespace, access, allowed } = settings.customTrackSelection.value;
    assert.isFalse(allowed.video.subscribe);
    assert.throws(() => buildCustomPlan(tracks, fixedNamespace, access), /Video Publish.*CAT/);
    settings.videoTrackName.value = "cam-1";
    const updated = settings.customTrackSelection.value;
    assert.isNull(updated.names?.video);
    assert.isTrue(updated.allowed.video.publish);
    assert.lengthOf(buildCustomPlan(tracks, fixedNamespace, updated.access).publish, 1);
    // グループ化の後も 1 件ずつ照合する。許可されない宛先だけを黙って無視しない。
    tracks.video.publishNamespace = "15551-other";
    assert.throws(() => buildCustomPlan(tracks, null, updated.access), /Video Publish.*CAT/);
  } finally {
    reset();
  }
});

test("Custom の候補ごとに CAT が違うとき、固定した接続先の許可を使う", async () => {
  const audio = `${uri}&cat=${await buildCatWithTrackNames(["catalog", "audio"])}`;
  const video = `${uri}&cat=${await buildCatWithTrackNames(["catalog", "video"])}`;
  try {
    settings.mode.value = "custom";
    settings.serverUrlCandidates.value = [audio, video].map((url) => ({ url, enabled: true }));
    settings.serverUrlPoolEnabled.value = true;
    settings.refreshMsfFragmentSettings();
    // 自動では Setup で決まるまで許可を推測せず、切断すると再び候補待ちに戻る。
    assert.isTrue(settings.customTrackSelection.value.pending);
    assert.isFalse(settings.customTrackSelection.value.allowed.audio.publish);
    settings.activeCustomTarget.value = settings.customTargetFor(video);
    assert.isFalse(settings.customTrackSelection.value.pending);
    assert.isTrue(settings.customTrackSelection.value.allowed.video.subscribe);
    assert.isFalse(settings.customTrackSelection.value.allowed.audio.publish);
    settings.activeCustomTarget.value = null;
    assert.isTrue(settings.customTrackSelection.value.pending);
    pubCandidateSelection.value = { mode: "fixed", url: audio };
    assert.isTrue(settings.customTrackSelection.value.allowed.audio.publish);
    assert.isFalse(settings.customTrackSelection.value.allowed.video.subscribe);
    pubCandidateSelection.value = { mode: "fixed", url: video };
    assert.isFalse(settings.customTrackSelection.value.allowed.audio.publish);
    assert.isTrue(settings.customTrackSelection.value.allowed.video.subscribe);
  } finally {
    reset();
  }
});
