/** 受信した音声パケットが目標時刻まで jitter buffer に保持され、必要なときに復号されること。 */
import { test } from "@playwright/test";
import assert from "node:assert/strict";
import { evaluatePlayout, openPlayoutPage } from "./playoutTestPage";

test.use({ launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] } });

test("音声パケットは目標時刻まで保持され、再生時刻に合わせて復号される", async ({ page }) => {
  test.setTimeout(15_000);
  await openPlayoutPage(page);
  const result = await evaluatePlayout(page, async ({ moduleUrl, harnessUrl }) => {
    const { MediaSubscriberImpl } = await import(
      new URL("./createMediaSubscriber.ts", moduleUrl).href
    );
    const loc = (await import(
      new URL("./loc.ts", moduleUrl).href
    )) as typeof import("../../src/loc");
    const harness = (await import(harnessUrl)) as typeof import("./playoutBrowserHarness");
    const packets: Uint8Array[] = [];
    const errors: string[] = [];
    const encoder = new AudioEncoder({
      output: (chunk) => {
        const payload = new Uint8Array(chunk.byteLength);
        chunk.copyTo(payload);
        packets.push(payload);
      },
      error: (error) => errors.push(error.message),
    });
    encoder.configure({ codec: "opus", sampleRate: 48_000, numberOfChannels: 1 });
    for (let sequence = 0; sequence < 4; sequence++) {
      const data = harness.createAudioData(sequence * 20_000, { fill: 0.15 });
      encoder.encode(data);
      data.close();
    }
    await encoder.flush();
    encoder.close();
    const output = await harness.createSilentAudioOutput({ sampleRate: 48_000 });
    const subscriber = new MediaSubscriberImpl(
      "https://localhost.invalid",
      {
        namespace: ["jitter-buffer"],
        useWorker: false,
        audio: {
          minDelayMs: 100,
          output: { context: output.context, destination: output.destination },
        },
      },
      { onError: (error: Error) => errors.push(error.message) },
    );
    const control = subscriber as unknown as {
      audioTrackInfo: import("../../src/msf").CatalogTrack;
      createOutputStream(): Promise<void>;
      setupDecoders(generation: number): Promise<void>;
      receiveAudioObject(
        object: import("../../src/dataStream").MoqtObject,
        delivery: "datagram" | "subgroup",
      ): void;
      audioJitterBuffer: {
        snapshot(): {
          queuedPackets: number;
          queuedBytes: number;
          inFlight: number;
          submitted: number;
          decoded: number;
          droppedLate: number;
          droppedOverflow: number;
        };
      };
    };
    try {
      control.audioTrackInfo = {
        name: "audio",
        packaging: "loc",
        codec: "opus",
        isLive: true,
        samplerate: 48_000,
        channelConfig: "mono",
      };
      await control.createOutputStream();
      await control.setupDecoders(0);
      const start = BigInt(harness.wallClockNowMicros());
      const receive = (sequence: number, timestamp: bigint) => {
        const payload = packets[sequence];
        if (payload === undefined) throw new Error("符号化した音声がない");
        control.receiveAudioObject(
          {
            groupId: BigInt(sequence),
            objectId: 0n,
            status: 0,
            payload,
            properties: loc.encodeAudioProperties({ timestamp }),
          },
          "datagram",
        );
      };
      receive(0, start);
      // 受信直後はまだ復号へ渡さず、パケットとして保持している
      const afterReceive = control.audioJitterBuffer.snapshot();
      await harness.waitFor(
        () => control.audioJitterBuffer.snapshot().decoded >= 1,
        2_000,
        "jitter buffer からの復号",
      );
      const afterDecoded = control.audioJitterBuffer.snapshot();
      await harness.waitFor(
        () => subscriber.getStats().audio?.playoutTiming.playedFrames === 1,
        2_000,
        "最初の再生予約",
      );
      // 既に復号へ渡した時刻より古いパケットは、順序を壊さないよう捨てる
      receive(1, start - 500_000n);
      const stats = subscriber.getStats().audio;
      return {
        afterReceive,
        afterDecoded,
        afterLate: control.audioJitterBuffer.snapshot(),
        lateAudioObjectsDropped: stats?.lateAudioObjectsDropped ?? 0,
        playedFrames: stats?.playoutTiming.playedFrames ?? 0,
        errors,
      };
    } finally {
      await subscriber.close();
      await harness.closeSilentAudioOutput(output);
    }
  });
  assert.equal(result.afterReceive.queuedPackets, 1, "受信したパケットを復号前に保持すること");
  assert.equal(result.afterReceive.submitted, 0, "受信直後は復号へ渡さないこと");
  assert.ok(result.afterDecoded.submitted >= 1, "目標時刻に復号へ渡すこと");
  assert.equal(result.afterDecoded.inFlight, 0, "復号の出力を受けたら待ち件数を戻すこと");
  assert.ok(result.afterDecoded.decoded >= 1, "目標時刻に復号されること");
  assert.ok(
    result.afterLate.droppedLate + result.lateAudioObjectsDropped >= 1,
    "復号済みの時刻より古いパケットを捨てること",
  );
  assert.equal(result.afterLate.decoded, result.afterDecoded.decoded, "遅着を復号しないこと");
  assert.equal(result.playedFrames, 1);
  assert.deepEqual(result.errors, []);
});
