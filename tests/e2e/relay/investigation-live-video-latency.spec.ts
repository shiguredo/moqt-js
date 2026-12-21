import { writeFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { DEVTOOLS_URL } from "../urls";
import { RELAY_TEST_TIMEOUT_MS, requireRelayUri, setMoqtUri } from "./support";

/**
 * 実機 publisher へ実リレー経由で購読するための、遅延計測用テスト
 *
 * moqt-js の通常のテスト用 publisher ではなく、外部で動いている実機 publisher の
 * namespace へ接続する。テスト API から受信、復号、描画、表示遅延、
 * GOP・NEW_GROUP_REQUEST の状態を読む。
 *
 * 実機 publisher と共有の実リレーに依存し、遅延の絶対値も環境で変わるため、通常の
 * relay CI では実行しない。テスト名の先頭を `調査:` にしてあり、relay project の
 * 通常実行では `--grep-invert='調査:'` で除外される。ローカルで動かすときは
 * `MOQT_INVESTIGATION=1` を指定する。例:
 *
 * `MOQT_INVESTIGATION=1 vp exec playwright test --project=relay tests/e2e/relay/investigation-live-video-latency.spec.ts`
 */

interface Snapshot {
  status: string;
  statusMessage: string;
  codec: string;
  dynamicGroupsSupported: boolean;
  newGroupRequestEnabled: boolean;
  framesDecoded: number;
  keyFramesDecoded: number;
  objectsReceived: number;
  chunksCreated: number;
  chunksDecoded: number;
  chunksSkipped: number;
  staleFramesDropped: number;
  missingReferenceFramesDropped: number;
  decodeErrors: number;
  decoderState: string;
  decoderConfigured: boolean;
  currentGroup: number;
  largestLocation: { group: string; object: string } | null;
  catalog: unknown;
  playoutTiming: {
    displayFps: number;
    displayStalls: number;
    displayStallMs: number;
    displayQueueDrops: number;
    lateFramesDropped: number;
    playoutDelayMs: number | null;
    missingObjects: number;
    missingGroups: number;
    latencyMs: { p50: number; p95: number; max: number } | null;
    arrivalJitterMs: { p50: number; p95: number; max: number } | null;
    displayIntervalMs: { p50: number; p95: number; max: number } | null;
    continuity: {
      atMs: number;
      arrival: { count: number; maxGapMs: number | null; pendingMs: number | null };
      display: { count: number; maxGapMs: number | null; pendingMs: number | null };
    };
    latencyBreakdown: Record<string, { p50: number; p95: number; max: number } | null>;
  };
}

interface LatencySample {
  atMs: number;
  displayFps: number;
  displayStalls: number;
  decodeErrors: number;
  displayLatency: Snapshot["playoutTiming"]["latencyBreakdown"]["displayLatency"];
  decode: Snapshot["playoutTiming"]["latencyBreakdown"]["decode"];
  arrival: Snapshot["playoutTiming"]["latencyBreakdown"]["arrival"];
}

async function snapshot(page: Page): Promise<Snapshot> {
  return page.evaluate(() => {
    const api = (
      window as unknown as {
        moqtDevTools: {
          getSubscribers: () => Array<Record<string, unknown>>;
        };
      }
    ).moqtDevTools;
    const subscriber = api.getSubscribers()[0];
    if (subscriber === undefined) {
      throw new Error("no subscriber instance yet");
    }
    const timing = subscriber.playoutTiming as Record<string, unknown>;
    return {
      status: subscriber.status as string,
      statusMessage: subscriber.statusMessage as string,
      codec: subscriber.codec as string,
      dynamicGroupsSupported: subscriber.dynamicGroupsSupported as boolean,
      newGroupRequestEnabled: subscriber.newGroupRequestEnabled as boolean,
      framesDecoded: subscriber.framesDecoded as number,
      keyFramesDecoded: subscriber.keyFramesDecoded as number,
      objectsReceived: subscriber.objectsReceived as number,
      chunksCreated: subscriber.chunksCreated as number,
      chunksDecoded: subscriber.chunksDecoded as number,
      chunksSkipped: subscriber.chunksSkipped as number,
      staleFramesDropped: subscriber.staleFramesDropped as number,
      missingReferenceFramesDropped: subscriber.missingReferenceFramesDropped as number,
      decodeErrors: subscriber.decodeErrors as number,
      decoderState: subscriber.decoderState as string,
      decoderConfigured: subscriber.decoderConfigured as boolean,
      currentGroup: subscriber.currentGroup as number,
      largestLocation: subscriber.largestLocation as Snapshot["largestLocation"],
      catalog: subscriber.catalog,
      playoutTiming: {
        displayFps: timing.displayFps as number,
        displayStalls: timing.displayStalls as number,
        displayStallMs: timing.displayStallMs as number,
        displayQueueDrops: timing.displayQueueDrops as number,
        lateFramesDropped: timing.lateFramesDropped as number,
        playoutDelayMs: timing.playoutDelayMs as number | null,
        missingObjects: timing.missingObjects as number,
        missingGroups: timing.missingGroups as number,
        latencyMs: timing.latencyMs as Snapshot["playoutTiming"]["latencyMs"],
        arrivalJitterMs: timing.arrivalJitterMs as Snapshot["playoutTiming"]["arrivalJitterMs"],
        displayIntervalMs:
          timing.displayIntervalMs as Snapshot["playoutTiming"]["displayIntervalMs"],
        continuity: timing.continuity as Snapshot["playoutTiming"]["continuity"],
        latencyBreakdown: timing.latencyBreakdown as Snapshot["playoutTiming"]["latencyBreakdown"],
      },
    };
  });
}

test("調査: 実機 publisher を購読して映像と遅延を観測する", async ({ page }) => {
  // 遅延の絶対値を測る計測用のテストであり、通常の relay CI の合否には使わない
  test.skip(process.env.MOQT_INVESTIGATION !== "1", "MOQT_INVESTIGATION=1 のときだけ動かす");
  const namespace = process.env.MOQT_INVESTIGATION_LIVE_NAMESPACE ?? "live-moq";
  // 1 分未満の計測では周期や stall の傾向を判断できない。既定は 90 秒連続で測る。
  const measureMs = Number(process.env.MOQT_INVESTIGATION_LIVE_MEASURE_MS ?? "90000");
  if (!Number.isFinite(measureMs) || measureMs < 60_000) {
    throw new Error(
      "MOQT_INVESTIGATION_LIVE_MEASURE_MS must be a finite number of at least 60000 ms",
    );
  }
  const reportPath =
    process.env.MOQT_INVESTIGATION_LIVE_REPORT_PATH ?? "/tmp/live-check-playwright-report.json";
  const screenshotPath =
    process.env.MOQT_INVESTIGATION_LIVE_SCREENSHOT_PATH ??
    "/tmp/live-check-playwright-subscriber.png";
  test.setTimeout(Math.max(RELAY_TEST_TIMEOUT_MS, measureMs + 90_000));
  const moqtUri = requireRelayUri();
  if (moqtUri === null) return;

  const browserLogs: string[] = [];
  page.on("console", (message) => {
    browserLogs.push(`${message.type()}: ${message.text()}`);
  });
  page.on("pageerror", (error) => {
    browserLogs.push(`pageerror: ${error.message}`);
  });

  const params = new URLSearchParams({
    mode: "subscriber",
    namespace,
  });
  // 遅延の切り分け用: `MOQT_INVESTIGATION_LIVE_TEST_QUERY='useDedicatedWorker=0'` のように追加できる
  for (const [key, value] of new URLSearchParams(
    process.env.MOQT_INVESTIGATION_LIVE_TEST_QUERY ?? "",
  )) {
    params.set(key, value);
  }
  await page.goto(`${DEVTOOLS_URL}?${params.toString()}`);
  await setMoqtUri(page, moqtUri);
  await expect(page.getByTestId("namespace")).toHaveValue(namespace);
  await expect(page.getByTestId("settings-pre-decode-delay")).toHaveValue("0");

  // NEW_GROUP_REQUEST を SUBSCRIBE に載せる。DYNAMIC_GROUPS=1 の広告と、
  // 新しい Group を publisher が即座に開始できることを合わせて確認する。
  await page.getByTestId("subscriber-new-group-request").check();
  await page.getByTestId("subscriber-subscribe-button").click();

  await expect
    .poll(
      async () => {
        const current = await snapshot(page);
        return current.framesDecoded;
      },
      {
        message: "最初の IDR が復号されて framesDecoded が進むこと",
        timeout: 45_000,
      },
    )
    .toBeGreaterThan(0);

  const afterStart = await snapshot(page);
  const fullAfterStart = await page.evaluate(() => {
    const api = (
      window as unknown as {
        moqtDevTools: { getSubscribers: () => Array<Record<string, unknown>> };
      }
    ).moqtDevTools;
    // devtools の購読インスタンスは signal を含み structuredClone できない
    // oxlint-disable-next-line unicorn/prefer-structured-clone
    return JSON.parse(JSON.stringify(api.getSubscribers()[0] ?? null)) as unknown;
  });
  // headed Chrome は起動直後の数秒だけ表示間隔が乱れることがあるため、
  // 定常状態の遅延を測る前に 10 秒待つ。
  await page.waitForTimeout(10000);
  const beforeWindow = await snapshot(page);
  const latencySamples: LatencySample[] = [];
  const sampleIntervalMs = 5000;
  let measuredMs = 0;
  while (measuredMs < measureMs) {
    const waitMs = Math.min(sampleIntervalMs, measureMs - measuredMs);
    await page.waitForTimeout(waitMs);
    measuredMs += waitMs;
    const sample = await snapshot(page);
    const timing = sample.playoutTiming;
    latencySamples.push({
      atMs: timing.continuity.atMs - beforeWindow.playoutTiming.continuity.atMs,
      displayFps: timing.displayFps,
      displayStalls: timing.displayStalls - beforeWindow.playoutTiming.displayStalls,
      decodeErrors: sample.decodeErrors,
      displayLatency: timing.latencyBreakdown.displayLatency,
      decode: timing.latencyBreakdown.decode,
      arrival: timing.latencyBreakdown.arrival,
    });
  }
  const afterWindow = await snapshot(page);
  const fullAfterWindow = await page.evaluate(() => {
    const api = (
      window as unknown as {
        moqtDevTools: { getSubscribers: () => Array<Record<string, unknown>> };
      }
    ).moqtDevTools;
    // devtools の購読インスタンスは signal を含み structuredClone できない
    // oxlint-disable-next-line unicorn/prefer-structured-clone
    return JSON.parse(JSON.stringify(api.getSubscribers()[0] ?? null)) as unknown;
  });
  const bodyText = await page.locator("body").textContent();
  const elapsedMilliseconds =
    afterWindow.playoutTiming.continuity.atMs - beforeWindow.playoutTiming.continuity.atMs;
  const frames = afterWindow.framesDecoded - beforeWindow.framesDecoded;
  const measurement = {
    durationMs: elapsedMilliseconds,
    sampleCount: latencySamples.length,
    frames,
    fps: frames / (elapsedMilliseconds / 1000),
    displayStalls:
      afterWindow.playoutTiming.displayStalls - beforeWindow.playoutTiming.displayStalls,
    decodeErrors: afterWindow.decodeErrors - beforeWindow.decodeErrors,
    staleFramesDropped: afterWindow.staleFramesDropped - beforeWindow.staleFramesDropped,
    missingReferenceFramesDropped:
      afterWindow.missingReferenceFramesDropped - beforeWindow.missingReferenceFramesDropped,
    displayQueueDrops:
      afterWindow.playoutTiming.displayQueueDrops - beforeWindow.playoutTiming.displayQueueDrops,
    lateFramesDropped:
      afterWindow.playoutTiming.lateFramesDropped - beforeWindow.playoutTiming.lateFramesDropped,
    latencySamples,
  };

  await page.screenshot({ path: screenshotPath, fullPage: true });
  await writeFile(
    reportPath,
    JSON.stringify(
      {
        afterStart,
        beforeWindow,
        afterWindow,
        fullAfterStart,
        fullAfterWindow,
        bodyText,
        browserLogs,
        measurement,
      },
      null,
      2,
    ),
  );

  // continuity.atMs はサンプラーのスナップショット時刻なので、指定時間を最大 1 秒ほど
  // 下回ることがある。1 サンプル分 (5 秒) の欠落は検出しつつ、丸めは許容する。
  expect(elapsedMilliseconds).toBeGreaterThanOrEqual(measureMs - 1000);
  expect(afterStart.dynamicGroupsSupported).toBe(true);
  expect(afterWindow.decodeErrors).toBe(0);
  expect(afterWindow.decoderConfigured).toBe(true);
  expect(measurement.fps).toBeGreaterThan(10);
  expect(measurement.displayStalls).toBe(0);
  // Video カードの Dropped を構成する 4 つのカウンターをすべて 0 に保つ
  expect(measurement.staleFramesDropped).toBe(0);
  expect(measurement.missingReferenceFramesDropped).toBe(0);
  expect(measurement.displayQueueDrops).toBe(0);
  expect(measurement.lateFramesDropped).toBe(0);
  // 5 秒ごとの各サンプルで表示遅延の p95 が 300 ms 未満であること
  for (const sample of measurement.latencySamples) {
    const displayLatency = sample.displayLatency;
    if (displayLatency === null) {
      throw new Error("displayLatency is not available in the measurement window");
    }
    expect(displayLatency.p95).toBeLessThan(300);
  }
});
