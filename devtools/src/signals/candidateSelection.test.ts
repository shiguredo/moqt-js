import { test, assert } from "vite-plus/test";
import * as settings from "./connectionSettings";
import * as pub from "./publisher";
import {
  appendCandidateSelections,
  applyCandidateSelectionsFromUrl,
  buildCopyUrlQueryString,
  PUBLISHER_CANDIDATE_QUERY_KEY,
  SUBSCRIBER_CANDIDATES_QUERY_KEY,
  takeInitialSubscriberCandidateSelection,
} from "./candidateSelection";
import { AUTO_CANDIDATE_SELECTION } from "../utils/candidateSelection";

const RELAY_A = "moqt://relay-a.example:4443/";
const RELAY_B = "moqt://relay-b.example:4443/";

// テスト間で候補と選択を持ち越さないためのリセット
function resetCandidateSelectionTestState(): void {
  applyCandidateSelectionsFromUrl("");
  settings.serverUrlCandidates.value = [];
  settings.serverUrlPoolEnabled.value = false;
  settings.url.value = "";
  pub.pubSelectedServerUrl.value = null;
}

/** 有効な候補を 2 件登録し、候補プールを使う状態にする */
function setTwoEnabledCandidates(): void {
  settings.serverUrlCandidates.value = [
    { url: RELAY_A, enabled: true },
    { url: RELAY_B, enabled: true },
  ];
  settings.serverUrlPoolEnabled.value = true;
}

test("applyCandidateSelectionsFromUrl: Publisher と購読ごとの固定を復元する", () => {
  resetCandidateSelectionTestState();
  setTwoEnabledCandidates();
  const search = new URLSearchParams({
    [PUBLISHER_CANDIDATE_QUERY_KEY]: RELAY_A,
    [SUBSCRIBER_CANDIDATES_QUERY_KEY]: JSON.stringify([null, RELAY_B]),
  }).toString();

  applyCandidateSelectionsFromUrl(search);

  assert.deepEqual(pub.pubCandidateSelection.value, { mode: "fixed", url: RELAY_A });
  // Subscriber は作られた順に取り出す
  assert.deepEqual(takeInitialSubscriberCandidateSelection(), AUTO_CANDIDATE_SELECTION);
  assert.deepEqual(takeInitialSubscriberCandidateSelection(), { mode: "fixed", url: RELAY_B });
  assert.deepEqual(takeInitialSubscriberCandidateSelection(), AUTO_CANDIDATE_SELECTION);

  resetCandidateSelectionTestState();
});

test("applyCandidateSelectionsFromUrl: 無効な候補と壊れた値は無視する", () => {
  resetCandidateSelectionTestState();
  settings.serverUrlCandidates.value = [
    { url: RELAY_A, enabled: true },
    { url: RELAY_B, enabled: false },
  ];
  const search = new URLSearchParams({
    [PUBLISHER_CANDIDATE_QUERY_KEY]: RELAY_B,
    [SUBSCRIBER_CANDIDATES_QUERY_KEY]: "not-json",
  }).toString();

  applyCandidateSelectionsFromUrl(search);

  assert.deepEqual(pub.pubCandidateSelection.value, AUTO_CANDIDATE_SELECTION);
  assert.deepEqual(takeInitialSubscriberCandidateSelection(), AUTO_CANDIDATE_SELECTION);

  resetCandidateSelectionTestState();
});

test("appendCandidateSelections: 固定した選択だけを URL に載せる", () => {
  resetCandidateSelectionTestState();
  setTwoEnabledCandidates();
  pub.pubCandidateSelection.value = { mode: "fixed", url: RELAY_A };

  const search = appendCandidateSelections("url=&urlCandidates=x", [
    AUTO_CANDIDATE_SELECTION,
    { mode: "fixed", url: RELAY_B },
  ]);

  const params = new URLSearchParams(search);
  assert.equal(params.get(PUBLISHER_CANDIDATE_QUERY_KEY), RELAY_A);
  assert.equal(params.get(SUBSCRIBER_CANDIDATES_QUERY_KEY), JSON.stringify([null, RELAY_B]));
  // 元のクエリは残す
  assert.equal(params.get("urlCandidates"), "x");

  resetCandidateSelectionTestState();
});

test("appendCandidateSelections: 固定が無ければパラメータを載せない", () => {
  resetCandidateSelectionTestState();
  setTwoEnabledCandidates();

  const search = appendCandidateSelections("url=", [AUTO_CANDIDATE_SELECTION]);
  const params = new URLSearchParams(search);
  assert.isNull(params.get(PUBLISHER_CANDIDATE_QUERY_KEY));
  assert.isNull(params.get(SUBSCRIBER_CANDIDATES_QUERY_KEY));

  resetCandidateSelectionTestState();
});

test("appendCandidateSelections: 候補が 1 件のときは選択を載せない", () => {
  resetCandidateSelectionTestState();
  settings.serverUrlCandidates.value = [{ url: RELAY_A, enabled: true }];
  pub.pubCandidateSelection.value = { mode: "fixed", url: RELAY_A };

  const search = appendCandidateSelections("url=", [{ mode: "fixed", url: RELAY_A }]);
  const params = new URLSearchParams(search);
  assert.isNull(params.get(PUBLISHER_CANDIDATE_QUERY_KEY));
  assert.isNull(params.get(SUBSCRIBER_CANDIDATES_QUERY_KEY));

  resetCandidateSelectionTestState();
});

// 候補プールを使っていない page では、パネルごとの選択は接続に効かないため URL に載せない
test("appendCandidateSelections: 候補プールを使っていない page では選択を載せない", () => {
  resetCandidateSelectionTestState();
  setTwoEnabledCandidates();
  settings.serverUrlPoolEnabled.value = false;
  pub.pubCandidateSelection.value = { mode: "fixed", url: RELAY_A };

  const search = appendCandidateSelections("url=", [{ mode: "fixed", url: RELAY_B }]);
  const params = new URLSearchParams(search);
  assert.isNull(params.get(PUBLISHER_CANDIDATE_QUERY_KEY));
  assert.isNull(params.get(SUBSCRIBER_CANDIDATES_QUERY_KEY));

  resetCandidateSelectionTestState();
});

// 接続を試みた後でも、Copy URL は候補一覧を残し、パネルごとの固定した選択を共有する。
// 接続に使った relay を url に写して urlCandidates を外すと、共有先で候補が 1 件に
// 減り、固定した選択も候補に無いので捨てられる。
test("buildCopyUrlQueryString: 接続後も候補一覧と固定した選択を共有する", () => {
  resetCandidateSelectionTestState();
  setTwoEnabledCandidates();
  pub.pubCandidateSelection.value = { mode: "fixed", url: RELAY_A };
  // 接続を試みた状態。Copy URL はこの接続先ではなく候補一覧を共有する
  pub.pubSelectedServerUrl.value = RELAY_A;

  const params = new URLSearchParams(
    buildCopyUrlQueryString([AUTO_CANDIDATE_SELECTION, { mode: "fixed", url: RELAY_B }]),
  );

  assert.equal(params.get("url"), "");
  assert.equal(params.get("urlCandidates"), JSON.stringify([RELAY_A, RELAY_B]));
  assert.equal(params.get(PUBLISHER_CANDIDATE_QUERY_KEY), RELAY_A);
  assert.equal(params.get(SUBSCRIBER_CANDIDATES_QUERY_KEY), JSON.stringify([null, RELAY_B]));

  resetCandidateSelectionTestState();
});
