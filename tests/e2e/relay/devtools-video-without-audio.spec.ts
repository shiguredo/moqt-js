/// <reference types="node" />
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { DEVTOOLS_URL } from "../urls";
import { createTestNamespace, setMoqtUri, requireRelayUri, RELAY_TEST_TIMEOUT_MS } from "./support";
import { formatTrackNamespace } from "../../../src/fullTrackName";
import type { MoqtDevToolsApi } from "../../../devtools/src/testApi";
import type { SubscriberInstance } from "../../../devtools/src/signals/subscriber";

// マイクとカメラの代わりに実 Web Audio と canvas の生成器を配信する。
// API は置き換えず、音声トラックの enabled / stop を操作して無音と途絶を作る。
test.use({ launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] } });

/** 同じタスクで配信から描画までを読む。atMs は画素を走査する直前の区間終端。 */
async function readProgress(page: Page, sinceMs?: number) {
  return page.evaluate((fromMs) => {
    const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
    const publisher = api.getPublisher();
    const subscriber = api.getSubscribers()[0];
    const canvas = document.querySelector<HTMLCanvasElement>(
      '[data-testid="subscriber-video-canvas"]',
    );
    const context = canvas?.getContext("2d");
    if (subscriber === undefined || canvas === null || !context) {
      throw new Error("映像の観測が利用できない");
    }
    // 500 ms ごとの画面用の発行を待たず、カウンターと同じタスクで区間を閉じる。
    // 初回だけ直近の窓を取得し、以後は直前の読み出しからの区間に限定する。
    const continuity = api.getVideoContinuity(subscriber.id, fromMs ?? 0);
    const atMs = continuity?.atMs ?? performance.now();
    // 全画素を保存せず、実際に描かれた映像の変化をハッシュで観測する。
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let hash = 2166136261;
    for (let index = 0; index < pixels.length; index += 16) {
      hash = Math.imul(hash ^ (pixels[index] ?? 0), 16777619);
    }
    return {
      atMs,
      continuity,
      visible: document.visibilityState,
      videoSent: publisher.objectsSent,
      // continuity.arrival.count は保留前の到着数。従来の受信数は保留後の処理と順序器での破棄を含む。
      videoReceivedAfterOrdering: subscriber.objectsReceived,
      videoDecodeCalls: subscriber.chunksDecoded,
      videoDisplayed: subscriber.framesDecoded,
      audioReceived: subscriber.audio.objectsReceived,
      audioDecoded: subscriber.audio.chunksDecoded,
      audioPlayed: subscriber.audio.playoutTiming.playedFrames,
      audioPeakDbfs: subscriber.audio.peakDbfs,
      playbackEnabled: subscriber.audio.playbackEnabled,
      decodeErrors: subscriber.decodeErrors,
      hash,
    };
  }, sinceMs);
}

type Progress = Awaited<ReturnType<typeof readProgress>>;
const PROGRESS_INTERVAL_MS = 500;

async function sampleProgress(page: Page, rows: Progress[]) {
  await page.waitForTimeout(PROGRESS_INTERVAL_MS);
  rows.push(await readProgress(page, rows.at(-1)?.atMs));
}

/** 失敗区間の後に追いついたかも確認できるよう、観測と判定を分ける。 */
async function collectProgress(page: Page, rows: Progress[]) {
  for (let index = 0; index < 12; index++) await sampleProgress(page, rows);
}

/** relay は trace を保存しないため、本文添付ではなく CI が回収する出力先へ直接残す。 */
async function saveProgress(name: string, data: unknown) {
  await writeFile(test.info().outputPath(`${name}.json`), JSON.stringify(data, null, 2));
}

/** 短い一時停止も累積値に隠れないよう、各 500 ms の進行を検査する。 */
function checkProgress(name: string, rows: readonly Progress[], toggleAtMs?: number) {
  for (let index = 1; index < rows.length; index++) {
    const previous = rows[index - 1];
    const current = rows[index];
    assert.ok(previous && current);
    const seconds = (current.atMs - previous.atMs) / 1000;
    const detail = JSON.stringify({ toggleAtMs, previous, current, next: rows[index + 1] });
    assert.equal(current.visible, "visible", "前面のページで表示を計測すること");
    if (toggleAtMs !== undefined) {
      const { continuity } = current;
      assert.ok(continuity, `購読中に映像の連続性を読めること: ${detail}`);
      assert.equal(continuity.fromMs, previous.atMs, `観測が保持期間を超えた: ${detail}`);
      // 区間の描画枚数が足りても、境界をまたぐ 1 区間分の停止は失敗とする。
      const { display } = continuity;
      assert.ok(
        display.pendingMs !== null &&
          Math.max(display.maxGapMs ?? 0, display.pendingMs) < PROGRESS_INTERVAL_MS,
        `映像の表示が止まった: ${detail}`,
      );
    }
    for (const key of [
      "videoSent",
      "videoReceivedAfterOrdering",
      "videoDecodeCalls",
      "videoDisplayed",
    ] as const) {
      assert.ok(
        (current[key] - previous[key]) / seconds >= 15,
        `${name}: ${key} が無音でも毎秒 15 枚以上進むこと: ${detail}`,
      );
    }
    assert.notEqual(current.hash, previous.hash, `${name}: 映像の画素も更新されること: ${detail}`);
    assert.equal(current.decodeErrors, 0, `${name}: 復号エラーがないこと`);
  }
}

async function measureProgress(page: Page, name: string) {
  const rows = [await readProgress(page)];
  try {
    await collectProgress(page, rows);
    checkProgress(name, rows);
    return rows;
  } finally {
    await saveProgress(name, rows);
  }
}

/** DevTools 自身の配信と購読を開始し、立ち上がりの cache 追いつきを除外する。 */
async function startBoth(
  page: Page,
  audioSource: "dummy" | "none",
  extraParams: Record<string, string> = {},
) {
  const relayUri = requireRelayUri();
  if (relayUri === null) return false;
  const namespace = formatTrackNamespace(createTestNamespace());
  const params = new URLSearchParams({
    mode: "both",
    namespace,
    codec: "vp9",
    resolution: "640x360",
    keyframeInterval: "10",
    audioSource,
    ...extraParams,
  });
  await page.goto(`${DEVTOOLS_URL}?${params.toString()}`);
  await setMoqtUri(page, relayUri);
  await page.getByTestId("publisher-publish-button").click();
  // 配信側が最初の catalog と映像を送る前に購読を始め、準備待ちで失敗しないようにする。
  await page.waitForFunction(
    () => {
      const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
      return api.getPublisher().objectsSent > 0;
    },
    undefined,
    { timeout: 30000 },
  );
  await page.getByTestId("subscriber-subscribe-button").click();
  await page.waitForFunction(
    () => {
      const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
      return (api.getSubscribers()[0]?.framesDecoded ?? 0) > 30;
    },
    undefined,
    { timeout: 30000 },
  );
  return true;
}

for (const phase of ["starting", "playing"] as const) {
  test(`出力機器の選択失敗後も復号前遅延の接続を保ち、音声と映像を再生する (${phase === "starting" ? "開始時" : "再生中"})`, async ({
    page,
  }) => {
    test.setTimeout(RELAY_TEST_TIMEOUT_MS);

    if (!(await startBoth(page, "dummy", { preDecodeDelayMs: "500" }))) return;
    try {
      const configuredDelay = await page.evaluate(async () => {
        const moduleUrl = "/src/signals/connectionSettings.ts";
        const settings = await import(moduleUrl);
        return settings.preDecodeDelayMs.value;
      });
      assert.equal(configuredDelay, 500, "復号前遅延が実際に設定されていること");
      if (phase === "playing") {
        await page.getByTestId("subscriber-audio-playback-toggle").click();
        await page.waitForFunction(
          () => {
            const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
            return (api.getSubscribers()[0]?.audio.playoutTiming.playedFrames ?? 0) > 30;
          },
          undefined,
          { timeout: 10000 },
        );
      }
      const before = await readProgress(page);
      // 存在しない機器を実 AudioContext に指定し、ブラウザ本体のエラーを通す。
      await page.evaluate(async () => {
        const moduleUrl = "/src/signals/connectionSettings.ts";
        const settings = await import(moduleUrl);
        settings.selectedAudioOutputDeviceId.value = `missing-output-${crypto.randomUUID()}`;
      });
      if (phase === "starting") await page.getByTestId("subscriber-audio-playback-toggle").click();
      await page.waitForFunction(
        () => {
          const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
          const subscriber = api.getSubscribers()[0];
          return (
            subscriber !== undefined &&
            !subscriber.audio.playbackEnabled &&
            subscriber.audioOutput.contextState === null
          );
        },
        undefined,
        { timeout: 5000 },
      );
      await page.evaluate(async () => {
        const moduleUrl = "/src/signals/connectionSettings.ts";
        const settings = await import(moduleUrl);
        settings.selectedAudioOutputDeviceId.value = "";
      });
      // 失敗時に flush した古い入力の増分だけで復帰を判定しない。
      await page.waitForTimeout(1000);
      const paused = await readProgress(page);
      await page.getByTestId("subscriber-audio-playback-toggle").click();
      // トグルだけの復帰では成功させない。復号前キューから新しい音声が届く必要がある。
      await page.waitForFunction(
        (previous) => {
          const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
          const subscriber = api.getSubscribers()[0];
          return (
            subscriber !== undefined &&
            subscriber.audio.playbackEnabled &&
            subscriber.audio.chunksDecoded > previous.audioDecoded + 30 &&
            subscriber.audio.playoutTiming.playedFrames > previous.audioPlayed + 30 &&
            subscriber.framesDecoded > previous.videoDisplayed + 10
          );
        },
        paused,
        { timeout: 5000 },
      );
      const after = await readProgress(page);
      assert.equal(after.decodeErrors, 0, "音声を再開しても映像の復号を継続すること");

      await test.info().attach("output-device-recovery.json", {
        body: JSON.stringify({ before, after }),
        contentType: "application/json",
      });
    } finally {
      await page.getByTestId("subscriber-stop-button").click();
      await page.getByTestId("publisher-stop-button").click();
    }
  });
}

test("音声トラックなしでも音声再生の ON / OFF に依存せず映像を表示する", async ({ page }) => {
  test.setTimeout(90000);

  if (!(await startBoth(page, "none"))) return;
  const rows: Progress[] = [];
  let toggleAtMs: number | null = null;
  try {
    const toggle = page.getByTestId("subscriber-audio-playback-toggle");
    await toggle.evaluate((button) =>
      button.addEventListener(
        "click",
        () => {
          performance.mark("video-only-audio-toggle");
        },
        { once: true, capture: true },
      ),
    );
    rows.push(await readProgress(page));
    await collectProgress(page, rows);
    const before = rows.at(-1);
    // click 自体の待ちと AudioContext の準備中も採取する。即座に切り替わった場合も
    // 短すぎる区間を作らず、最後の OFF 標本から 500 ms ごとの検査を続ける。
    const observation = new AbortController();
    const enable = async () => {
      try {
        await toggle.click({ timeout: 5_000 });
        toggleAtMs = await page.evaluate(
          () =>
            performance.getEntriesByName("video-only-audio-toggle", "mark")[0]?.startTime ?? null,
        );
        await page.waitForFunction(
          () => window.moqtDevTools.getSubscribers()[0]?.audio.playbackEnabled,
          undefined,
          { timeout: 5_000 },
        );
      } finally {
        observation.abort();
      }
    };
    const observe = async () => {
      do {
        await sampleProgress(page, rows);
      } while (!observation.signal.aborted);
    };
    // 失敗時も採取を終えてから保存し、停止後のページにはアクセスしない。
    const results = await Promise.allSettled([enable(), observe()]);
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
    // OFF の読み出しとその結果が届く間に有効化が完了した場合は、次の標本から ON を測る。
    if (!rows.at(-1)?.playbackEnabled) await sampleProgress(page, rows);
    const after = rows.at(-1);
    await collectProgress(page, rows);
    assert.ok(
      before &&
        after &&
        toggleAtMs !== null &&
        Number.isFinite(toggleAtMs) &&
        before.atMs <= toggleAtMs &&
        toggleAtMs <= after.atMs,
      "切り替えの前後を観測すること",
    );
    const firstOn = rows.findIndex((row) => row.playbackEnabled);
    assert.ok(
      firstOn > rows.indexOf(before) &&
        after.playbackEnabled &&
        rows.slice(firstOn).every((row) => row.playbackEnabled),
      "音声再生が無効から有効に切り替わること",
    );
    assert.ok(
      rows.every((row) => row.audioReceived === 0 && row.audioDecoded === 0),
      "音声トラックがないこと",
    );
    checkProgress("video-only", rows, toggleAtMs);
  } catch (error) {
    // 最終区間で失敗した場合も、その後に届いたかを診断できるよう次の 1 行を残す。
    await sampleProgress(page, rows).catch(() => {});
    throw error;
  } finally {
    await saveProgress("video-only-progress", { toggleAtMs, rows });
    await page.getByTestId("subscriber-stop-button").click();
    await page.getByTestId("publisher-stop-button").click();
  }

  // 購読中の即時読み出しは停止時に解除する。画面用に残った最後の統計とは区別する。
  await expect(page.getByTestId("subscriber-subscribe-button")).toBeEnabled();

  const stopped = await page.evaluate(() => {
    const api = window.moqtDevTools;
    const subscriber = api.getSubscribers()[0];
    if (!subscriber) throw new Error("停止した購読のパネルがない");
    return api.getVideoContinuity(subscriber.id, 0);
  });
  assert.equal(stopped, null, "購読を停止した後は直前の購読から読み出せないこと");
});

test("音声を無音化・復帰・停止しても映像の配信と表示を継続する", async ({ page }) => {
  test.setTimeout(120000);

  if (!(await startBoth(page, "dummy"))) return;
  const changeAudio = async (state: "silent" | "audible" | "stopped") => {
    await page.evaluate(async (next) => {
      const moduleUrl = "/src/signals/publisher.ts";
      const publisher = (await import(moduleUrl)) as {
        audioStream: { value: MediaStream | null };
      };
      const track = publisher.audioStream.value?.getAudioTracks()[0];
      if (track === undefined) throw new Error("publish 済みの audio track が利用できない");
      if (next === "stopped") track.stop();
      else track.enabled = next === "audible";
    }, state);
  };
  try {
    await changeAudio("silent");
    await page.getByTestId("subscriber-audio-playback-toggle").click();
    await page.waitForFunction(
      () => {
        const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
        const audio = api.getSubscribers()[0]?.audio;
        return audio?.peakDbfs !== null && (audio?.peakDbfs ?? 0) < -70;
      },
      undefined,
      { timeout: 10000 },
    );
    const silent = await measureProgress(page, "silent-audio");
    assert.ok(silent.every((row) => row.audioPeakDbfs !== null && row.audioPeakDbfs < -70));
    await changeAudio("audible");
    // 無音化だけが成功して音が復帰しない測定を、比較の対照として採用しない。
    await page.waitForFunction(
      () => {
        const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
        return (api.getSubscribers()[0]?.audio.peakDbfs ?? -100) > -30;
      },
      undefined,
      { timeout: 10000 },
    );
    await measureProgress(page, "audible-audio");
    await changeAudio("silent");
    await measureProgress(page, "silent-again");
    await changeAudio("stopped");
    await measureProgress(page, "audio-track-stopped");
    await page.getByTestId("subscriber-audio-playback-toggle").click();
    await measureProgress(page, "audio-playback-off");
  } finally {
    await page.getByTestId("subscriber-stop-button").click();
    await page.getByTestId("publisher-stop-button").click();
  }
});

test("映像の実復号エラー後は新しい Group を要求し、次の定期キーフレームまで待たない", async ({
  page,
}) => {
  test.setTimeout(RELAY_TEST_TIMEOUT_MS);

  if (!(await startBoth(page, "dummy"))) return;
  try {
    await page.getByTestId("subscriber-audio-playback-toggle").click();
    // 間隔は 10 秒であり、配信開始から約 3 秒で壊すと自然な復帰は約 7 秒後になる。
    await page.waitForFunction(
      () => {
        const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
        return api.getPublisher().framesEncoded > 90;
      },
      undefined,
      { timeout: 10000 },
    );
    const before = await page.evaluate(async () => {
      const moduleUrl = "/src/signals/subscriber.ts";
      const subscribers = (await import(moduleUrl)) as {
        subscriberInstances: { value: ReadonlyMap<string, SubscriberInstance> };
      };
      const instance = subscribers.subscriberInstances.value.values().next().value;
      if (!instance?.decoder.value) throw new Error("有効な video decoder が利用できない");
      const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
      const subscriber = api.getSubscribers()[0];
      if (!subscriber) throw new Error("有効な subscriber が利用できない");
      const snapshot = {
        atMs: performance.now(),
        errors: subscriber.decodeErrors,
        displayed: subscriber.framesDecoded,
        played: subscriber.audio.playoutTiming.playedFrames,
        keyFrames: subscriber.keyFramesDecoded,
        requests: api.getPublisher().newGroupRequests,
      };
      // 壊れた入力を実 WebCodecs へ渡す。エラーコールバックも decoder も置き換えない。
      instance.decoder.value.decode(
        new EncodedVideoChunk({
          type: "delta",
          timestamp: Math.round((performance.timeOrigin + performance.now()) * 1000),
          data: new Uint8Array([0]),
        }),
      );
      return snapshot;
    });
    // 単なる入力の破棄ではなく、ブラウザ本体が実際にエラーを通知したことを必要とする。
    await page.waitForFunction(
      (errors) => {
        const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
        return (api.getSubscribers()[0]?.decodeErrors ?? 0) > errors;
      },
      before.errors,
      { timeout: 2000 },
    );
    await page.waitForFunction(
      (previous) => {
        const api = (window as unknown as { moqtDevTools: MoqtDevToolsApi }).moqtDevTools;
        const subscriber = api.getSubscribers()[0];
        return (
          subscriber !== undefined &&
          subscriber.decodeErrors > previous.errors &&
          subscriber.framesDecoded > previous.displayed + 10 &&
          subscriber.keyFramesDecoded > previous.keyFrames &&
          subscriber.audio.playoutTiming.playedFrames > previous.played + 10 &&
          api.getPublisher().newGroupRequests > previous.requests
        );
      },
      before,
      { timeout: 2000 },
    );
    const after = await readProgress(page);
    assert.ok(
      after.atMs - before.atMs < 2000,
      "定期キーフレームを待たず 2 秒以内に表示を再開すること",
    );

    // 復帰用のキーフレームがデコーダーへ渡ると、Video ヘッダーの累計も増える。
    // 統計の表示は 1 秒ごとのため、復帰時間の検証後に表示の更新を待つ。
    await expect
      .poll(async () => Number(await page.getByTestId("subscriber-video-keyframes").textContent()))
      .toBeGreaterThan(before.keyFrames);

    await test.info().attach("native-decode-recovery.json", {
      body: JSON.stringify({ before, after }),
      contentType: "application/json",
    });
  } finally {
    await page.getByTestId("subscriber-stop-button").click();
    await page.getByTestId("publisher-stop-button").click();
  }
});
