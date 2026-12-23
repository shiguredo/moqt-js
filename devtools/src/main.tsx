import { render } from "preact";
import { App } from "./App";
import {
  initFromUrl,
  mode,
  serverUrlCandidates,
  serverUrlPoolEnabled,
} from "./signals/connectionSettings";
import { applyCandidateSelectionsFromUrl } from "./signals/candidateSelection";
import * as sub from "./signals/subscriber";
import { initTestApi } from "./testApi";
import { startPreconditionWatch } from "./signals/preconditionWatch";
import { readServerUrlPool } from "./utils/serverUrlStore";
import { startAkeRecorder } from "./ake/recorder";
import "./index.css";

async function start(): Promise<void> {
  // OPFS に保存した接続先の候補プール (登録した候補と、プールを使うかどうか) を読む。
  // 候補プールを使う設定は、共有リンクの urlCandidates を読めた場合に initFromUrl が上書きする
  const storedPool = await readServerUrlPool();
  serverUrlCandidates.value = storedPool.entries;
  serverUrlPoolEnabled.value = storedPool.poolEnabled;

  // URL のクエリパラメータから設定を読み込む
  initFromUrl(window.location.search);
  // パネルごとの接続先の選択 (自動 / 固定) は接続設定とは別に復元する。候補の一覧を
  // 読み込んだ後でないと有効な候補を判定できないため、initFromUrl の後に呼ぶ
  applyCandidateSelectionsFromUrl(window.location.search);

  // テスト用 API を初期化 (window.moqtDevTools を公開)
  initTestApi();

  // 統計とデバッグログを Ake に保存し始める。保存できない環境でも画面は止めない
  void startAkeRecorder();

  // A/V 同期と再生の判断が前提から外れていないかの判定を始める (1 秒ごと)。パネルの
  // 開け閉めや購読の有無に依らず動かし、「Copy for LLM」にも同じ値を出す
  startPreconditionWatch();

  // Custom は開始時に購読先の名前空間ごとに作る。パネル用の購読は作らない。
  if (
    (mode.value === "both" || mode.value === "subscriber") &&
    sub.subscriberIds.value.length === 0
  ) {
    sub.addSubscriber();
  }

  const root = document.getElementById("app");
  if (root) {
    render(<App />, root);
  }
}

void start();
