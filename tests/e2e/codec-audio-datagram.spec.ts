/** 復号前の Datagram 欠落でも、実 Opus の出力が媒体の時刻を保つことを検証する。 */
import { test, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { evaluatePlayout, openPlayoutPage } from "./playoutTestPage";

test("媒体時刻の対応付けは PCM を複製せず、復号器の timestamp と所有権を変えない", async ({
  page,
}) => {
  await openPlayoutPage(page);
  const result = await evaluatePlayout(page, async ({ moduleUrl }) => {
    const { AudioDecoderTimestamps } = await import(
      new URL("./codec/audioDecoderTimestamps.ts", moduleUrl).href
    );
    const timestamps = new AudioDecoderTimestamps(true);
    const original = Float32Array.from(
      { length: 1920 },
      (_, index) => Math.sin(index * 0.01) * 0.3,
    );
    const data = new AudioData({
      format: "f32-planar",
      sampleRate: 48000,
      numberOfChannels: 2,
      numberOfFrames: 960,
      timestamp: 20000,
      data: original,
    });
    timestamps.submit(60000);
    const mediaTimestamp = timestamps.resolveTimestamp(data);
    // 対応付けは AudioData を触らない。復号器の timestamp とフレーム数、PCM はそのまま
    // 残り、呼び出し側が引き続き所有する
    const actual = new Float32Array(1920);
    for (let planeIndex = 0; planeIndex < 2; planeIndex++)
      data.copyTo(actual.subarray(planeIndex * 960, (planeIndex + 1) * 960), {
        planeIndex,
        format: "f32-planar",
      });
    const nativeTimestamp = data.timestamp;
    const framesAfterResolve = data.numberOfFrames;
    timestamps.submit(null);
    const withoutTimestamp = timestamps.resolveTimestamp(data);
    timestamps.submit(0);
    const zeroTimestamp = timestamps.resolveTimestamp(data);
    data.close();
    return {
      mediaTimestamp,
      nativeTimestamp,
      withoutTimestamp,
      zeroTimestamp,
      framesAfterResolve,
      maxError: actual.reduce(
        (maximum, value, index) => Math.max(maximum, Math.abs(value - (original[index] ?? 0))),
        0,
      ),
    };
  });

  expect(result.mediaTimestamp).toBe(60000);
  // 復号器の timestamp は書き換えず、時刻なしでは同じ値を返す
  expect(result.nativeTimestamp).toBe(20000);
  expect(result.withoutTimestamp).toBe(20000);
  // 媒体時刻 0 は「時刻なし」と区別する
  expect(result.zeroTimestamp).toBe(0);
  // 波形を複製していれば、元の AudioData は閉じられてフレーム数が 0 になる
  expect(result.framesAfterResolve).toBe(960);
  expect(result.maxError).toBe(0);
});

test("raw AAC-LC の想定外の形状は対応付けを無効化し、以降は復号器の時刻を返す", async ({
  page,
}) => {
  await openPlayoutPage(page);
  const result = await evaluatePlayout(page, async ({ moduleUrl }) => {
    const { AudioDecoderTimestamps } = await import(
      new URL("./codec/audioDecoderTimestamps.ts", moduleUrl).href
    );
    const timestamps = new AudioDecoderTimestamps(true, {
      numberOfFrames: 1024,
      sampleRate: 48000,
      numberOfChannels: 1,
    });
    const data = new AudioData({
      format: "f32-planar",
      sampleRate: 48000,
      numberOfChannels: 1,
      // ASC が示す 1024 フレームではない出力
      numberOfFrames: 2048,
      timestamp: 0,
      data: new Float32Array(2048),
    });
    timestamps.submit(20000);
    const mismatched = timestamps.resolveTimestamp(data);
    const afterMismatch = data.timestamp;
    // 無効化後は期待する形状の出力でも復号器の時刻を使う
    const next = new AudioData({
      format: "f32-planar",
      sampleRate: 48000,
      numberOfChannels: 1,
      numberOfFrames: 1024,
      timestamp: 1024,
      data: new Float32Array(1024),
    });
    timestamps.submit(40000);
    const afterDisable = timestamps.resolveTimestamp(next);
    const framesAfterDisable = next.numberOfFrames;
    data.close();
    next.close();
    return { mismatched, afterMismatch, afterDisable, framesAfterDisable };
  });
  assert.deepEqual(result, {
    mismatched: 0,
    afterMismatch: 0,
    afterDisable: 1024,
    // 対応付けは所有権を移さず、呼び出し側が閉じるまで AudioData は有効である
    framesAfterDisable: 1024,
  });
});

for (const useWorker of [false, true]) {
  for (const frameDuration of [2500, 5000, 10000, 20000, 40000, 60000]) {
    test(`Opus の Datagram 欠落後と時刻 0 への復帰で timestamp を保つ: Worker=${String(useWorker)}, ${String(frameDuration)} us`, async ({
      page,
    }) => {
      await openPlayoutPage(page);
      const result = await evaluatePlayout(
        page,
        async ({ moduleUrl, useWorker, frameDuration }) => {
          const { AudioDecoderWrapper } = await import(
            new URL("./codec/AudioDecoder.ts", moduleUrl).href
          );
          const { encodeObjectDatagram, decodeObjectDatagram } = await import(
            new URL("./dataStream/datagram.ts", moduleUrl).href
          );
          const chunks: EncodedAudioChunk[] = [];
          const errors: Error[] = [];
          const encoder = new AudioEncoder({
            output: (chunk) => chunks.push(chunk),
            error: (error) => {
              errors.push(error);
            },
          });
          encoder.configure({
            codec: "opus",
            sampleRate: 48000,
            numberOfChannels: 1,
            opus: { frameDuration },
          });
          const frames = (frameDuration * 48000) / 1000000;
          for (let index = 0; index < 20; index++) {
            const data = new AudioData({
              format: "f32-planar",
              sampleRate: 48000,
              numberOfChannels: 1,
              numberOfFrames: frames,
              timestamp: index * frameDuration,
              data: Float32Array.from(
                { length: frames },
                (_, offset) =>
                  0.3 * Math.sin((2 * Math.PI * 170 * (index * frames + offset)) / 48000),
              ),
            });
            encoder.encode(data);
            data.close();
          }
          await encoder.flush();
          encoder.close();
          // 複数の連続欠落を含める。欠落分を詰めた timestamp なら 5 番目以降で失敗する。
          const received = chunks.filter((_, index) => ![4, 5, 6, 13].includes(index));
          const timestamps: number[] = [];
          const nativeTimestamps: number[] = [];
          const lengths: number[] = [];
          const decoder = new AudioDecoderWrapper(useWorker, {
            output: ({
              data,
              timestampMicroseconds,
            }: {
              data: AudioData;
              timestampMicroseconds: number;
            }) => {
              timestamps.push(timestampMicroseconds);
              // 復号器の timestamp は書き換えない (PCM を複製しない)
              nativeTimestamps.push(data.timestamp);
              lengths.push(data.numberOfFrames);
              data.close();
            },
            error: (error: Error) => {
              errors.push(error);
            },
          });
          try {
            await decoder.configure("opus", 48000, 1);
            for (const [index, chunk] of received.entries()) {
              const payload = new Uint8Array(chunk.byteLength);
              chunk.copyTo(payload);
              const wire = encodeObjectDatagram({
                type: 0x0c,
                trackAlias: 1n,
                groupId: BigInt(index),
                objectId: 0n,
                payload,
              });
              const [object] = decodeObjectDatagram(wire);
              if (object.payload === undefined)
                throw new Error("デコード済みの音声 payload が無い");
              // 途中で媒体時刻が 0 に戻っても、復号器の連続時計と区別して保つ。
              // LOC は再生長を運ばないため duration は渡さない
              decoder.decode(object.payload, "key", index === 3 ? 0 : chunk.timestamp);
            }
            const deadline = performance.now() + 3000;
            while (timestamps.length < received.length && performance.now() < deadline) {
              const error = errors[0];
              if (error !== undefined) throw error;
              await new Promise<void>((resolve) => {
                setTimeout(resolve, 10);
              });
            }
            const error = errors[0];
            if (error !== undefined) throw error;
            return {
              timestamps,
              nativeTimestamps,
              expected: received.map((chunk, index) => (index === 3 ? 0 : chunk.timestamp)),
              lengths,
              frames,
            };
          } finally {
            decoder.close();
          }
        },
        { useWorker, frameDuration },
      );

      expect(result.timestamps).toEqual(result.expected);
      // 媒体時刻 0 を入力した位置でも、復号器の連続時計を書き換えていないこと
      // (書き換えていれば native も 0 になり、旧実装との区別が付かない)
      expect(result.nativeTimestamps[3]).not.toBe(0);
      expect(result.lengths.every((length) => length === result.frames)).toBe(true);
    });
  }
}
