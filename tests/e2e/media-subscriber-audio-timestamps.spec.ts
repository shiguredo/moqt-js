/** Subscriber の LOC 解決から実 Opus decoder まで、時刻なし・0・TIMESCALE を通す。 */
import { test } from "@playwright/test";
import assert from "node:assert/strict";
import { evaluatePlayout, openPlayoutPage } from "./playoutTestPage";

for (const useWorker of [false, true]) {
  test(`購読者の時刻なしと媒体時刻 0 を区別し TIMESCALE を復号時刻へ変換する: worker=${useWorker}`, async ({
    page,
  }) => {
    await openPlayoutPage(page);
    const result = await evaluatePlayout(
      page,
      async ({ moduleUrl, harnessUrl, useWorker }) => {
        const { MediaSubscriberImpl } = await import(
          new URL("./createMediaSubscriber.ts", moduleUrl).href
        );
        const { AudioDecoderWrapper } = (await import(
          new URL("./codec/AudioDecoder.ts", moduleUrl).href
        )) as typeof import("../../src/codec/AudioDecoder");
        const loc = (await import(
          new URL("./loc.ts", moduleUrl).href
        )) as typeof import("../../src/loc");
        const { waitFor } = await import(harnessUrl);
        const packets: Uint8Array[] = [];
        const errors: string[] = [];
        const timestamps: number[] = [];
        const encoder = new AudioEncoder({
          output: (chunk) => {
            const bytes = new Uint8Array(chunk.byteLength);
            chunk.copyTo(bytes);
            packets.push(bytes);
          },
          error: (error) => errors.push(error.message),
        });
        const subscriber = new MediaSubscriberImpl(
          "https://localhost.invalid",
          { namespace: ["audio-timestamps"], audio: {} },
          { onError: (error: Error) => errors.push(error.message) },
        );
        const decoder = new AudioDecoderWrapper(useWorker, {
          output: ({ data }) => {
            timestamps.push(data.timestamp);
            data.close();
          },
          error: (error) => errors.push(error.message),
        });
        const control = subscriber as unknown as {
          audioDecoder: typeof decoder;
          audioDecoderConfigured: boolean;
          decodeAudioObject(obj: object, delivery: string, arrivalMs: number): void;
        };
        try {
          encoder.configure({ codec: "opus", sampleRate: 48000, numberOfChannels: 1 });
          for (let index = 0; index < 6; index++) {
            const data = new AudioData({
              format: "f32",
              sampleRate: 48000,
              numberOfChannels: 1,
              numberOfFrames: 960,
              timestamp: index * 20000,
              data: Float32Array.from(
                { length: 960 },
                (_, sample) => 0.1 * Math.sin(((index * 960 + sample) * Math.PI) / 120),
              ),
            });
            encoder.encode(data);
            data.close();
          }
          await encoder.flush();
          if (packets.length < 4) throw new Error("エンコード済みの Opus パケットが無い");
          await decoder.configure("opus", 48000, 1);
          control.audioDecoder = decoder;
          control.audioDecoderConfigured = true;
          const properties = [
            undefined,
            undefined,
            loc.encodeAudioProperties({ timestamp: 0n, timescale: 1000n }),
            loc.encodeAudioProperties({ timestamp: 30n, timescale: 1000n }),
          ];
          for (let index = 0; index < 4; index++)
            control.decodeAudioObject(
              {
                groupId: 1n,
                objectId: BigInt(index),
                status: 0,
                payload: packets[index],
                properties: properties[index],
              },
              "datagram",
              performance.timeOrigin + performance.now(),
            );
          await waitFor(() => timestamps.length === 4, 2000, "実 Opus の出力");
          return { timestamps, errors };
        } finally {
          encoder.close();
          await subscriber.close();
        }
      },
      { useWorker },
    );
    assert.deepEqual(result, { timestamps: [0, 20000, 0, 30000], errors: [] });
  });

  test(`LOC Opus は再生期限内で復号順を戻し、確定後の遅着を復号しない: worker=${useWorker}`, async ({
    page,
  }) => {
    test.setTimeout(10_000);
    await openPlayoutPage(page);
    const result = await evaluatePlayout(
      page,
      async ({ moduleUrl, harnessUrl, useWorker }) => {
        const { MediaSubscriberImpl } = (await import(
          new URL("./createMediaSubscriber.ts", moduleUrl).href
        )) as typeof import("../../src/createMediaSubscriber");
        const { encodeAudioProperties } = (await import(
          new URL("./loc.ts", moduleUrl).href
        )) as typeof import("../../src/loc");
        const harness = (await import(harnessUrl)) as typeof import("./playoutBrowserHarness");
        const output = await harness.createSilentAudioOutput({ latencyHint: "interactive" });
        const errors: string[] = [];
        const packets: Uint8Array[] = [];
        const encoder = new AudioEncoder({
          output: (chunk) => {
            const payload = new Uint8Array(chunk.byteLength);
            chunk.copyTo(payload);
            packets.push(payload);
          },
          error: (error) => errors.push(error.message),
        });
        const subscriber = new MediaSubscriberImpl(
          "https://localhost.invalid",
          {
            namespace: ["audio-order"],
            useWorker,
            // 順序回復の境界を検証するため、テストでは既存の再生予約に余裕を持たせる。
            audio: {
              minDelayMs: 100,
              output: { context: output.context, destination: output.destination },
            },
          },
          { onError: (error) => errors.push(error.message) },
        );
        const control = subscriber as unknown as {
          audioTrackInfo: import("../../src/msf").CatalogTrack;
          createOutputStream(): Promise<void>;
          setupDecoders(generation: number): Promise<void>;
          receiveAudioObject(
            object: import("../../src/dataStream").MoqtObject,
            delivery: "datagram" | "subgroup",
          ): void;
        };
        try {
          encoder.configure({ codec: "opus", sampleRate: 48_000, numberOfChannels: 1 });
          for (let sequence = 0; sequence < 6; sequence++) {
            const data = harness.createAudioData(sequence * 20_000, {
              fill: sequence === 1 ? 0 : 0.15,
            });
            encoder.encode(data);
            data.close();
          }
          await encoder.flush();
          control.audioTrackInfo = { name: "audio", packaging: "loc", codec: "opus", isLive: true };
          await control.createOutputStream();
          await control.setupDecoders(0);
          const start = BigInt(Math.round((performance.timeOrigin + performance.now()) * 1000));
          const receive = (sequence: number) => {
            const payload = packets[sequence];
            if (payload === undefined) throw new Error("符号化した音声がない");
            control.receiveAudioObject(
              {
                groupId: BigInt(sequence),
                objectId: 0n,
                status: 0,
                properties: encodeAudioProperties({ timestamp: start + BigInt(sequence * 20_000) }),
                payload,
              },
              sequence % 2 === 0 ? "datagram" : "subgroup",
            );
          };
          receive(0);
          await harness.waitFor(
            () => subscriber.getStats().audio?.playoutTiming.playedFrames === 1,
            2_000,
            "実 Opus の最初の再生予約",
          );
          // 間に固定の待ちを入れず、先に到着した音が復号されないことを同じターンで確認する。
          receive(2);
          const whileHolding = subscriber.getStats().audio?.framesReceived;
          receive(1);
          const afterRepair = subscriber.getStats().audio?.framesReceived;
          // 次の穴は実際の順序器のタイマーで確定させてから、古いパケットを届ける。
          receive(4);
          await harness.waitFor(
            () => subscriber.getStats().audio?.framesReceived === 4,
            2_000,
            "保留した音の解放",
          );
          receive(3);
          receive(5);
          await harness.waitFor(
            () => subscriber.getStats().audio?.playoutTiming.playedFrames === 5,
            2_000,
            "復号した音の再生予約",
          );
          const stats = subscriber.getStats().audio;
          return {
            whileHolding,
            afterRepair,
            late: stats?.lateOpusObjectsDropped,
            arrivals: [stats?.datagramFramesReceived, stats?.subgroupFramesReceived],
            pcmRepairs: stats?.playoutTiming.repairScheduledFrames,
            errors,
          };
        } finally {
          encoder.close();
          await subscriber.close();
          await harness.closeSilentAudioOutput(output);
        }
      },
      { useWorker },
    );
    assert.deepEqual(result, {
      whileHolding: 1,
      afterRepair: 3,
      late: 1,
      arrivals: [3, 2],
      pcmRepairs: 0,
      errors: [],
    });
  });
}
