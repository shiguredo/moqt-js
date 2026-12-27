import { test, assert, beforeEach } from "vite-plus/test";
import {
  buildAllExportText,
  buildPublisherExportText,
  buildSubscriberExportText,
} from "./debugExport";
import * as settings from "./connectionSettings";
import { __resetLogStateForTest, addLog, clearLog } from "./debugLog";
import * as pub from "./publisher";
import { emptyCustomTracks } from "../utils/customTracks";
import { PublishTimingStats } from "../utils/publishTimingStats";
import { addSubscriber, removeSubscriber, subscriberInstances } from "./subscriber";

/**
 * Copy for LLM の本文の組み立て
 *
 * どの節を出すかはここで決める。項目の整形は `utils/debugExportText.ts` が行うため、
 * このテストは節の選択と絞り込みだけを見る。
 */

/** Publisher の状態を既定値へ戻す (前のテストの値を持ち越さない) */
function resetPublisherState(): void {
  pub.pubStatus.value = "disconnected";
  pub.pubCodec.value = "";
  pub.framesEncoded.value = 0;
  // 破棄したフレーム数を数える記録も作り直す (配信を始めるときと同じ扱い)
  pub.publishTimingStats.value = new PublishTimingStats();
  pub.catalog.value = null;
}

beforeEach(() => {
  __resetLogStateForTest();
  resetPublisherState();
  // 削除で Map が置き換わるため、先に ID を控えてから消す
  for (const id of Array.from(subscriberInstances.value.keys())) {
    removeSubscriber(id);
  }
});

test("buildAllExportText: 配信していないときは Publisher の節を出さず、ログは全部出す", () => {
  // 起動したまま何も配信していないページでは、全て 0 の統計を出しても読む側の役に立たない
  addLog("info", "[publisher] [SEND] SETUP");
  addLog("info", "[subscriber-1] [RECV] SETUP");

  const text = buildAllExportText();

  assert.include(text, "=== Connection Settings ===");
  assert.notInclude(text, "Publisher Statistics");
  assert.include(text, "=== Debug Logs ===");
  assert.include(text, "[publisher] [SEND] SETUP");
  assert.include(text, "[subscriber-1] [RECV] SETUP");
});

test("buildAllExportText: 配信を始めたら Publisher の節を出す", () => {
  // 配信を始めたかどうかは、状態・codec・符号化したフレーム数・Catalog のどれかで分かる
  const usedStates: [string, () => void][] = [
    ["状態が接続済み", () => (pub.pubStatus.value = "connected")],
    ["codec が決まっている", () => (pub.pubCodec.value = "vp8")],
    ["フレームを符号化した", () => (pub.framesEncoded.value = 1)],
    // tracks が空でも Catalog を受け取ったこと自体が配信の開始を意味する
    ["Catalog を送った", () => (pub.catalog.value = { version: "draft-02", tracks: [] })],
  ];

  for (const [label, markUsed] of usedStates) {
    resetPublisherState();
    markUsed();
    assert.include(buildAllExportText(), "=== Publisher Statistics ===", label);
  }
});

test("Custom では選択した名前空間と各配信の Catalog をコピーし、チェックを外した入力は含めない", () => {
  const mode = settings.mode.value;
  const previousTracks = settings.customTracks.value;
  const previousCatalogs = pub.customCatalogs.value;
  try {
    const tracks = emptyCustomTracks();
    tracks.audio.publishNamespace = "unchecked";
    tracks.video.publish = true;
    tracks.video.publishNamespace = "alice";
    tracks.video.subscribe = true;
    tracks.video.subscribeNamespaces = ["alice", "bob"];
    tracks.events.publish = true;
    tracks.events.publishNamespace = "messages";
    settings.mode.value = "custom";
    settings.customTracks.value = tracks;
    // 送信済みの Catalog はプリセット用の単一の catalog には入らない。
    pub.customCatalogs.value = [
      { namespace: ["alice"], catalog: { version: "draft-02", tracks: [] } },
      { namespace: ["messages"], catalog: { version: "draft-02", tracks: [] } },
    ];
    const text = buildAllExportText();
    assert.include(text, "publishVideo: alice");
    assert.include(text, 'subscribeVideo: ["alice","bob"]');
    assert.notInclude(text, "unchecked");
    assert.include(text, '"namespace":["alice"]');
    assert.include(text, '"namespace":["messages"]');
  } finally {
    settings.mode.value = mode;
    settings.customTracks.value = previousTracks;
    pub.customCatalogs.value = previousCatalogs;
  }
});

test("buildAllExportText: Subscriber ごとに節を出す", () => {
  const first = addSubscriber();
  const second = addSubscriber();

  const text = buildAllExportText();

  assert.include(text, `=== Subscriber Statistics (${first}) ===`);
  assert.include(text, `=== Subscriber Statistics (${second}) ===`);
});

test("buildPublisherExportText: Publisher の節と [publisher] のログだけを出す", () => {
  pub.framesEncoded.value = 3;
  addLog("info", "[publisher] [SEND] OBJECT");
  addLog("info", "[subscriber-1] [RECV] OBJECT");

  const text = buildPublisherExportText();

  assert.include(text, "=== Publisher Statistics ===");
  assert.include(text, "framesEncoded: 3");
  assert.include(text, "=== Debug Logs ([publisher]) ===");
  assert.include(text, "[publisher] [SEND] OBJECT");
  // 他の Subscriber のログと統計は出さない
  assert.notInclude(text, "[subscriber-1] [RECV] OBJECT");
  assert.notInclude(text, "Subscriber Statistics");
});

// 映像の破棄したフレーム数は publishTiming の統計 (encodeQueueDrops) の 1 箇所にだけ出す。
// 同じ値を別名でも出すと同じ数字が 2 行並び、不具合の報告を読む側が内訳と誤解する。
// 音声の追いつきの droppedFrames は別の値 (遅れた音声を捨てた数) であり、audio の catchUp の
// 下に出る
test("buildPublisherExportText: 映像の破棄したフレーム数を 1 つの名前でだけ出す", () => {
  // 配信を始めた状態にして Publisher の節を出させる
  pub.framesEncoded.value = 1;
  // 破棄したフレーム数は publishTimingStats が数える (2 件の破棄を記録する)
  pub.publishTimingStats.value.recordEncodeQueueDrop(0);
  pub.publishTimingStats.value.recordEncodeQueueDrop(33_333);

  const text = buildPublisherExportText();

  assert.include(text, "encodeQueueDrops: 2");
  const droppedLines = text
    .split("\n")
    .filter((line) => line.trimStart().startsWith("droppedFrames:"));
  assert.lengthOf(droppedLines, 1, "破棄したフレーム数の行が 1 つでない");
  // 音声の追いつきの統計の下 (audio → catchUp) に出る
  assert.match(
    droppedLines[0] ?? "",
    /^ {4}droppedFrames: /,
    "音声の追いつきの統計の下に出ていない",
  );
});

test("buildSubscriberExportText: 指定した Subscriber の節と、その id のログだけを出す", () => {
  const target = addSubscriber();
  const other = addSubscriber();
  addLog("info", `[${target}] [RECV] OBJECT`);
  addLog("info", `[${other}] [RECV] OBJECT`);

  const text = buildSubscriberExportText(target);

  assert.include(text, `=== Subscriber Statistics (${target}) ===`);
  assert.include(text, `=== Debug Logs ([${target}]) ===`);
  assert.include(text, `[${target}] [RECV] OBJECT`);
  assert.notInclude(text, `[${other}] [RECV] OBJECT`);
  assert.notInclude(text, "Publisher Statistics");
});

test("buildSubscriberExportText: 見つからない id では接続設定とログだけを出す", () => {
  // 消した Subscriber のコピーボタンが残っていても本文は壊さない
  addLog("info", "[gone] [RECV] OBJECT");

  const text = buildSubscriberExportText("gone");

  assert.include(text, "=== Connection Settings ===");
  assert.notInclude(text, "Subscriber Statistics");
  assert.include(text, "=== Debug Logs ([gone]) ===");
});

test("Copy for LLM の 3 つの本文が MOQT URI の cat パラメータの値 (認可トークン) を伏せ字にする", () => {
  // MOQT URI は設定の節 (url / fragment) と統計の節 (serverUrl) の両方に出る。
  // 配信を始めたページでは Publisher の節も出るため、節ごとではなく本文全体で伏せる。
  // ボタンは 3 つ (All / Publisher / Subscriber) あるため、どの本文でも伏せ字にする
  const c4mBase64 = "c2VudGluZWwtYzRtLXRva2Vu";
  const relayUri = `moqt://relay.example/moqt#msf:room-123--video&cat=${c4mBase64}`;
  settings.url.value = relayUri;
  settings.fragment.value = `msf:room-123--video&cat=${c4mBase64}`;
  pub.pubStatus.value = "connected";
  const subscriber = addSubscriber();

  try {
    const texts: [string, string][] = [
      ["All", buildAllExportText()],
      ["Publisher", buildPublisherExportText()],
      ["Subscriber", buildSubscriberExportText(subscriber)],
    ];

    for (const [label, text] of texts) {
      assert.notInclude(text, c4mBase64, label);
      assert.include(text, "cat=<redacted>", label);
    }
    // 節ごとの値も伏せ字になっている (設定の節と統計の節の両方)
    const allText = texts[0]?.[1] ?? "";
    const publisherText = texts[1]?.[1] ?? "";
    assert.include(allText, "url: moqt://relay.example/moqt#msf:room-123--video&cat=<redacted>");
    assert.include(allText, "fragment: msf:room-123--video&cat=<redacted>");
    assert.include(
      publisherText,
      "serverUrl: moqt://relay.example/moqt#msf:room-123--video&cat=<redacted>",
    );
  } finally {
    settings.url.value = "moqt://127.0.0.1:4443/";
    settings.fragment.value = "";
    resetPublisherState();
  }
});

test("buildAllExportText: ログを消しても節は残る", () => {
  // ログが無いときも設定と統計はコピーできる
  addLog("info", "before");
  clearLog();

  const text = buildAllExportText();

  assert.include(text, "=== Connection Settings ===");
  assert.include(text, "=== Debug Logs ===");
  assert.notInclude(text, "before");
});
