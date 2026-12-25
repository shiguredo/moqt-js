/// <reference types="node" />
/** 発話開始の音声 Object が後続より遅れて届いても、復号順を戻して PCM を保つ。 */
import { test } from "@playwright/test";
import assert from "node:assert/strict";
import { evaluatePlayout, openPlayoutPage } from "./playoutTestPage";

test.use({ launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] } });

for (const useWorker of [false, true]) {
  test(`発話開始の音声が後続の 3 件より遅れて届いても復号順を戻す: worker=${useWorker}`, async ({
    page,
  }) => {
    test.setTimeout(30_000);

    await openPlayoutPage(page);
    const result = await evaluatePlayout(
      page,
      async ({ moduleUrl, harnessUrl, useWorker }) => {
        const { MediaSubscriberImpl } = await import(
          new URL("./createMediaSubscriber.ts", moduleUrl).href
        );
        const loc = (await import(
          new URL("./loc.ts", moduleUrl).href
        )) as typeof import("../../src/loc");
        const harness = (await import(harnessUrl)) as typeof import("./playoutBrowserHarness");

        // 20 ms の音声を 60 件作る。25 件目から発話に相当する倍音を置く。
        const frames = 960;
        const total = 60;
        const onset = 25;
        const input: Float32Array<ArrayBuffer>[] = [];
        for (let index = 0; index < total; index++) {
          const samples = new Float32Array(frames);
          if (index >= onset) {
            const base = (index - onset) * frames;
            for (let sample = 0; sample < frames; sample++) {
              const time = (base + sample) / 48_000;
              const envelope = Math.min(1, (base + sample) / (48_000 * 0.005));
              samples[sample] =
                envelope *
                (0.16 * Math.sin(2 * Math.PI * 187 * time) +
                  0.042 * Math.sin(2 * Math.PI * 374 * time + 0.4) +
                  0.03 * Math.sin(2 * Math.PI * 561 * time + 0.9));
            }
          }
          input.push(samples);
        }

        const encoded: { timestamp: number; payload: Uint8Array }[] = [];
        const encoder = new AudioEncoder({
          output: (chunk) => {
            const payload = new Uint8Array(chunk.byteLength);
            chunk.copyTo(payload);
            encoded.push({ timestamp: chunk.timestamp, payload });
          },
          error: (error) => {
            throw error;
          },
        });
        encoder.configure({ codec: "opus", sampleRate: 48_000, numberOfChannels: 1 });
        for (let index = 0; index < total; index++) {
          const data = new AudioData({
            format: "f32",
            sampleRate: 48_000,
            numberOfChannels: 1,
            numberOfFrames: frames,
            timestamp: index * 20_000,
            data: input[index] ?? new Float32Array(frames),
          });
          encoder.encode(data);
          data.close();
        }
        await encoder.flush();
        encoder.close();
        const packets = encoded
          .filter((chunk) => chunk.timestamp >= 0 && chunk.timestamp < total * 20_000)
          .map((chunk) => chunk.payload);
        if (packets.length !== total)
          throw new Error(`エンコード済みのパケット数が ${packets.length}`);

        // 同じパケットを順序どおりに復号した基準 PCM。
        const reference: Float32Array[] = [];
        const decoder = new AudioDecoder({
          output: (data) => {
            const samples = new Float32Array(data.numberOfFrames);
            data.copyTo(samples, { planeIndex: 0, format: "f32-planar" });
            reference.push(samples);
            data.close();
          },
          error: (error) => {
            throw error;
          },
        });
        decoder.configure({ codec: "opus", sampleRate: 48_000, numberOfChannels: 1 });
        for (const packet of packets)
          decoder.decode(new EncodedAudioChunk({ type: "key", timestamp: 0, data: packet }));
        await decoder.flush();
        decoder.close();
        if (reference.length !== total) throw new Error(`基準 PCM の数が ${reference.length}`);

        const output = await harness.createSilentAudioOutput({ sampleRate: 48_000 });
        const errors: string[] = [];
        const subscriber = new MediaSubscriberImpl(
          "https://localhost.invalid",
          {
            namespace: ["audio-reorder"],
            useWorker,
            audio: {
              minDelayMs: 50,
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
          handleAudioDecodedData(frame: import("../../src/codec/types").DecodedAudioOutput): void;
        };
        const decoded = new Map<number, Float32Array>();
        const decodeOrder: number[] = [];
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
          const epoch = harness.wallClockNowMicros();
          const original = control.handleAudioDecodedData.bind(subscriber);
          control.handleAudioDecodedData = (frame) => {
            const offset = frame.timestampMicroseconds - epoch;
            const samples = new Float32Array(frame.data.numberOfFrames);
            frame.data.copyTo(samples, { planeIndex: 0, format: "f32-planar" });
            decoded.set(offset, samples);
            decodeOrder.push(offset);
            original(frame);
          };

          const start = performance.now() + 100;
          const receive = (index: number): void => {
            control.receiveAudioObject(
              {
                groupId: BigInt(index),
                objectId: 0n,
                status: 0,
                payload: packets[index] ?? new Uint8Array(),
                properties: loc.encodeAudioProperties({
                  timestamp: BigInt(epoch + index * 20_000),
                }),
              },
              "datagram",
            );
          };
          for (let index = 0; index < total; index++) {
            const wait = start + index * 20 - performance.now();
            if (wait > 0)
              await new Promise<void>((resolve) => {
                setTimeout(resolve, wait);
              });
            // Group 25 が来るはずの時刻に、後続の 26、27、28 を先に届け、その直後に 25 を
            // 届ける。現行の 1 件だけの保留では 25 は遅着として捨てられる条件である。
            if (index === onset) {
              receive(onset + 1);
              receive(onset + 2);
              receive(onset + 3);
              receive(onset);
              continue;
            }
            if (index > onset && index <= onset + 3) continue;
            receive(index);
          }
          await harness.waitFor(
            () => {
              const audio = subscriber.getStats().audio;
              return (
                audio !== undefined && audio.framesReceived + audio.lateAudioObjectsDropped >= total
              );
            },
            5000,
            "全 Object の受信または遅着",
          );
          await harness.waitFor(() => decoded.size === total, 5000, "全 Object の復号");
          let maximumDifference = 0;
          let differentFrames = 0;
          for (let index = 0; index < total; index++) {
            const actual = decoded.get(index * 20_000);
            const expected = reference[index];
            if (actual === undefined || expected === undefined)
              throw new Error(`PCM が無い: ${index}`);
            for (let sample = 0; sample < Math.min(actual.length, expected.length); sample++) {
              const difference = Math.abs((actual[sample] ?? 0) - (expected[sample] ?? 0));
              if (difference > 1e-7) {
                differentFrames++;
                maximumDifference = Math.max(maximumDifference, difference);
                break;
              }
            }
          }
          return {
            useWorker,
            decoded: decoded.size,
            decodeOrder,
            differentFrames,
            maximumDifference,
            late: subscriber.getStats().audio?.lateAudioObjectsDropped,
            errors,
          };
        } finally {
          await subscriber.close();
          await harness.closeSilentAudioOutput(output);
        }
      },
      { useWorker },
    );
    assert.equal(result.decoded, 60, "全 Object を復号すること");
    assert.equal(result.late, 0, "後続より遅れた Object を遅着として捨てないこと");
    assert.equal(result.differentFrames, 0, "順序どおりに復号した PCM と一致すること");
    assert.equal(result.maximumDifference, 0);
    assert.deepEqual(
      result.decodeOrder,
      Array.from({ length: 60 }, (_, index) => index * 20_000),
      "復号へ渡した媒体時刻の順序が連続すること",
    );
    assert.deepEqual(result.errors, []);
  });
}
