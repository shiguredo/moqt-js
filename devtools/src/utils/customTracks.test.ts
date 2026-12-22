import { assert, test } from "vite-plus/test";
import { buildCustomPlan, emptyCustomTracks, selectCustomTracks } from "./customTracks";

test("Custom は全項目が未選択で、全選択と全解除でも入力済みの宛先を変えない", () => {
  const tracks = emptyCustomTracks();
  tracks.audio.publishNamespace = "my-mic";
  tracks.video.subscribeNamespaces = ["alice", "bob"];
  assert.deepEqual(buildCustomPlan(tracks), { publish: [], subscribe: [] });
  const all = selectCustomTracks(tracks, true);
  for (const row of Object.values(all)) {
    assert.isTrue(row.publish);
    assert.isTrue(row.subscribe);
  }
  assert.deepEqual(selectCustomTracks(all, false), tracks);
});

test("Custom は同じ名前空間への配信と購読を別々に保ち、購読は種類をまたいでまとめる", () => {
  const tracks = emptyCustomTracks();
  tracks.audio.subscribe = true;
  tracks.audio.subscribeNamespaces = ["bob-cam"];
  tracks.video = {
    publish: true,
    publishNamespace: "alice-cam",
    subscribe: true,
    subscribeNamespaces: ["alice-cam", "bob-cam", "bob-cam"],
  };
  tracks.events.publish = true;
  tracks.events.publishNamespace = "alice.2dcam";
  // フィールドの中のハイフンは境界ではないので別の Catalog が必要。
  const local = { namespace: ["alice", "cam"], audio: false, video: true, events: false };
  assert.deepEqual(buildCustomPlan(tracks), {
    publish: [local, { namespace: ["alice-cam"], audio: false, video: false, events: true }],
    subscribe: [{ namespace: ["bob", "cam"], audio: true, video: true, events: false }, local],
  });
});

test("選んだ行の未入力、壊れたフィールド、フィールド数超過を開始前に検出する", () => {
  const tracks = emptyCustomTracks();
  tracks.audio.subscribe = true;
  assert.throws(() => buildCustomPlan(tracks), /Audio Subscribe/);
  tracks.audio.subscribeNamespaces = ["a--b"];
  assert.throws(() => buildCustomPlan(tracks), /Audio Subscribe/);
  tracks.audio.subscribe = false;
  tracks.events.publish = true;
  tracks.events.publishNamespace = "a-".repeat(32) + "b";
  assert.throws(() => buildCustomPlan(tracks), /Events Publish/);
  tracks.events.publishNamespace = "alice";
  assert.deepEqual(buildCustomPlan(tracks).publish, [
    { namespace: ["alice"], audio: false, video: false, events: true },
  ]);
});

test("MSF の名前空間を表示に反映しても元の入力とチェック状態は保つ", () => {
  const tracks = emptyCustomTracks();
  tracks.events.subscribe = true;
  tracks.events.subscribeNamespaces = ["a", "b"];
  tracks.audio.publish = true;
  const plan = buildCustomPlan(tracks, "fixed");
  assert.deepEqual(plan, {
    publish: [{ namespace: ["fixed"], audio: true, video: false, events: false }],
    subscribe: [{ namespace: ["fixed"], audio: false, video: false, events: true }],
  });
  assert.deepEqual(tracks.events.subscribeNamespaces, ["a", "b"]);
});
