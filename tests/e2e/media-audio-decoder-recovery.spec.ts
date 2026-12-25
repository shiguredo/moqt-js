/**
 * 復号エラー後に同じ購読で実 Opus の復号を再開する (直接復号と Worker の両方)
 *
 * 1 バイトの不正な Opus を 1 件渡すと実 `AudioDecoder` はエラーで `closed` になる。
 * そのままでは以後の正常なパケットを渡しても復号出力が 0 件のままになるため、購読が
 * 復号器を作り直して復号を再開することと、復帰のあとに未出力の通番が残らないことを
 * 実際の復号器で確かめる。
 *
 * E2E は GitHub Actions でのみ実行する。
 */
import { test } from "@playwright/test";
import assert from "node:assert/strict";
import { evaluatePlayout, openPlayoutPage } from "./playoutTestPage";

for (const useWorker of [false, true]) {
  test(`復号エラー後に実 Opus の復号を再開する: worker=${useWorker}`, async ({ page }) => {
    test.setTimeout(10_000);

    await openPlayoutPage(page);
    const result = await evaluatePlayout(
      page,
      async ({ moduleUrl, harnessUrl, useWorker }) => {
        const { MediaSubscriberImpl } = (await import(
          new URL("./createMediaSubscriber.ts", moduleUrl).href
        )) as typeof import("../../src/createMediaSubscriber");
        const { AudioDecoderWrapper } = (await import(
          new URL("./codec/AudioDecoder.ts", moduleUrl).href
        )) as typeof import("../../src/codec/AudioDecoder");
        const { subscriberInternalsOf } = (await import(
          new URL("./testSupport/mediaSubscriberInternals.ts", moduleUrl).href
        )) as typeof import("../../src/testSupport/mediaSubscriberInternals");
        const { waitFor } = (await import(harnessUrl)) as typeof import("./playoutBrowserHarness");

        const errors: string[] = [];
        const outputs: number[] = [];
        const packets: Uint8Array[] = [];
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
          { namespace: ["audio-decoder-recovery"], audio: {} },
          { onError: (error: Error) => errors.push(error.message) },
        );
        const control = subscriber as unknown as {
          audioDecoder: InstanceType<typeof AudioDecoderWrapper>;
          audioDecoderConfigured: boolean;
          decodeAudioObject(obj: object, delivery: string, arrivalMs: number): void;
          handleAudioDecoderError(error: Error): void;
          handleAudioDecodedData(output: { data: AudioData; timestampMicroseconds: number }): void;
        };
        // 復号器の出力とエラーは購読の実装と同じ結線で、復帰と drain の計数まで通す
        const decoder = new AudioDecoderWrapper(useWorker, {
          output: ({ data, timestampMicroseconds }) => {
            outputs.push(timestampMicroseconds);
            control.handleAudioDecodedData({ data, timestampMicroseconds });
          },
          error: (error) => control.handleAudioDecoderError(error),
        });
        const drain = subscriberInternalsOf(subscriber).audioDrain;
        const feed = (index: number, payload: Uint8Array) => {
          control.decodeAudioObject(
            {
              groupId: 1n,
              objectId: BigInt(index),
              status: 0,
              payload,
            },
            "datagram",
            performance.timeOrigin + performance.now(),
          );
        };
        try {
          // 実 encoder で有効な Opus のパケットを作る (20 ms の無音に近いサイン波)
          encoder.configure({ codec: "opus", sampleRate: 48_000, numberOfChannels: 1 });
          for (let index = 0; index < 12; index++) {
            const data = new AudioData({
              format: "f32",
              sampleRate: 48_000,
              numberOfChannels: 1,
              numberOfFrames: 960,
              timestamp: index * 20_000,
              data: Float32Array.from(
                { length: 960 },
                (_, sample) => 0.1 * Math.sin(((index * 960 + sample) * Math.PI) / 120),
              ),
            });
            encoder.encode(data);
            data.close();
          }
          await encoder.flush();
          if (packets.length < 9) {
            throw new Error(`encoded Opus packets are too few: ${packets.length}`);
          }

          await decoder.configure("opus", 48_000, 1);
          control.audioDecoder = decoder;
          control.audioDecoderConfigured = true;

          // 正常な 4 件は復号され、未出力の通番も残らない
          for (const [index, packet] of packets.slice(0, 4).entries()) feed(index, packet);
          await waitFor(() => outputs.length === 4, 2_000, "正常な 4 件の復号出力");

          // 1 バイトの不正な Opus (TOC だけ) で実 decoder をエラーにする
          feed(4, new Uint8Array([0xff]));
          await waitFor(() => errors.length > 0, 2_000, "不正な Opus の復号エラー");
          // 復帰が終わるまで、購読は復号器を構成済みとして扱わない
          await waitFor(() => control.audioDecoderConfigured, 2_000, "復号器の復帰");

          // 復帰後の正常な 4 件が復号される (復帰しなければ出力は増えない)
          for (const [index, packet] of packets.slice(5, 9).entries()) feed(index + 5, packet);
          await waitFor(() => outputs.length === 8, 2_000, "復帰後の 4 件の復号出力");
          // 復帰の前後で捨てた入力の通番が残らない
          await waitFor(() => drain.pendingOutputs === 0, 1_000, "未出力の通番の解消");

          return {
            outputs: outputs.length,
            pendingOutputs: drain.pendingOutputs,
            errors,
          };
        } finally {
          encoder.close();
          await subscriber.close();
        }
      },
      { useWorker },
    );

    assert.equal(result.outputs, 8, "復帰後も実 Opus の復号を続けること");
    assert.equal(result.pendingOutputs, 0, "復帰の前後で未出力の通番を残さないこと");
    assert.equal(result.errors.length, 1, "不正な Opus の失敗だけを 1 回通知すること");
  });
}
