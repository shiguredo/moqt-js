/**
 * AudioDecoderWrapper の設定適用と、復号へ渡す chunk の契約のテスト
 *
 * Node には WebCodecs が無いため、境界 (globalThis.AudioDecoder と
 * globalThis.EncodedAudioChunk) だけを置き換え、復号へ渡す EncodedAudioChunk に
 * duration を載せないこと、timestamp / type が渡した値になること、渡した設定が補正されずに
 * 復号器へ渡ることを固定する。
 * 復号そのものの挙動は e2e の codec-wrappers が実ブラウザで確認する。
 */

import { test, assert } from "vite-plus/test";
import { AudioDecoderWrapper } from "./AudioDecoder";
import type { DecodedAudioOutput } from "./types";
import { withAudioDecoder, withEncodedAudioChunk } from "../testSupport/helpers";

/** 置き換えた AudioDecoder の decode() が受け取った chunk の記録 */
interface ObservedChunk {
  /** chunk の type */
  readonly type: "key" | "delta";
  /** chunk の timestamp (マイクロ秒) */
  readonly timestamp: number;
  /** chunk の duration (マイクロ秒)。未指定なら null */
  readonly duration: number | null;
}

/** 置き換える EncodedAudioChunk の init */
interface ObservedChunkInit {
  readonly type: "key" | "delta";
  readonly timestamp: number;
  readonly duration?: number;
  readonly data: AllowSharedBufferSource;
}

/**
 * decode() へ渡された chunk を記録する EncodedAudioChunk を組み立てる
 *
 * W3C WebCodecs (Working Draft 2026-11-09) 8.1.2 Constructors の「init.duration があれば
 * それを、無ければ null を [[duration]] に入れる」をそのまま実装する。0 は null に変換
 * しないため、Wrapper が duration: 0 を載せる実装に戻るとテストが失敗する。
 */
function createObservedEncodedAudioChunk(): unknown {
  return class {
    readonly type: "key" | "delta";
    readonly timestamp: number;
    readonly duration: number | null;

    constructor(init: ObservedChunkInit) {
      this.type = init.type;
      this.timestamp = init.timestamp;
      this.duration = init.duration ?? null;
    }
  };
}

/** 置き換えた AudioDecoder へ Wrapper が渡した output callback の記録先 */
interface ObservedOutputCallback {
  output: ((data: unknown) => void) | null;
}

/**
 * 復号器の代役を組み立てる
 *
 * isCodecConfigured() は state === "configured" を要求するため、state を持たせる。
 * 出力の検証をするときは outputCallback を渡し、復号器が返す AudioData の代わりに
 * 形式だけを持つ値を Wrapper の output callback へ流す。
 */
function createObservedAudioDecoder(
  decoded: ObservedChunk[],
  outputCallback?: ObservedOutputCallback,
  configuredConfigs?: AudioDecoderConfig[],
): unknown {
  return class {
    readonly state = "configured";

    constructor(init: { output: (data: unknown) => void }) {
      if (outputCallback !== undefined) outputCallback.output = init.output;
    }

    configure(config: AudioDecoderConfig): void {
      configuredConfigs?.push(config);
    }

    decode(chunk: ObservedChunk): void {
      decoded.push({ type: chunk.type, timestamp: chunk.timestamp, duration: chunk.duration });
    }

    close(): void {}
  };
}

/** 復号器が返す AudioData のうち、対応付けの判断と波形の不変性の確認に使う値 */
interface ObservedDecodedAudioData {
  timestamp: number;
  numberOfFrames: number;
  sampleRate: number;
  numberOfChannels: number;
}

test("configureConfig: 渡した任意の WebCodecs 設定を補正せずに復号器へ渡す", async () => {
  const decoded: ObservedChunk[] = [];
  const configuredConfigs: AudioDecoderConfig[] = [];
  await withAudioDecoder(
    createObservedAudioDecoder(decoded, undefined, configuredConfigs),
    async () => {
      const errors: Error[] = [];
      const wrapper = new AudioDecoderWrapper(false, {
        output: () => {},
        error: (error) => {
          errors.push(error);
        },
      });
      // LOC の固定設定 (mp4a.40.2 / 48 kHz / 2 ch) ではない codec 文字列と値、CMAF Header
      // から得た description を組む。configureConfig() が値も参照もそのまま使うことを固定する
      const config: AudioDecoderConfig = {
        codec: "mp4a.40.5",
        sampleRate: 44_100,
        numberOfChannels: 1,
        description: Uint8Array.from([0x2b, 0x92, 0x08, 0x00]),
      };

      await wrapper.configureConfig(config);

      // 直接実行の configure() へ同じ設定オブジェクトをそのまま渡す
      assert.equal(wrapper.state, "configured");
      assert.equal(configuredConfigs.length, 1);
      assert.equal(configuredConfigs[0], config);
      assert.deepEqual(errors, []);

      // lastConfig に configureConfig() へ渡した設定が残り、reset() も同じ設定で作り直す
      await wrapper.reset();
      assert.equal(configuredConfigs.length, 2);
      assert.equal(configuredConfigs[1], config);
      assert.equal(wrapper.state, "configured");
      wrapper.close();
      assert.deepEqual(errors, []);
    },
  );
});

test("decode: 直接モードは chunk に duration を載せない", async () => {
  const decoded: ObservedChunk[] = [];
  await withEncodedAudioChunk(createObservedEncodedAudioChunk(), async () => {
    await withAudioDecoder(createObservedAudioDecoder(decoded), async () => {
      const errors: Error[] = [];
      const wrapper = new AudioDecoderWrapper(false, {
        output: () => {},
        error: (error) => {
          errors.push(error);
        },
      });
      await wrapper.configure("opus", 48_000, 2);

      wrapper.decode(new Uint8Array([0x11, 0x22]), "key", 12_345);
      wrapper.close();

      assert.deepEqual(errors, []);
    });
  });

  assert.equal(decoded.length, 1);
  assert.deepEqual(decoded[0], { type: "key", timestamp: 12_345, duration: null });
});

test("decode: timestamp が null のときは chunk の timestamp が 0 になり、duration は載らない", async () => {
  const decoded: ObservedChunk[] = [];
  await withEncodedAudioChunk(createObservedEncodedAudioChunk(), async () => {
    await withAudioDecoder(createObservedAudioDecoder(decoded), async () => {
      const errors: Error[] = [];
      const wrapper = new AudioDecoderWrapper(false, {
        output: () => {},
        error: (error) => {
          errors.push(error);
        },
      });
      await wrapper.configure("opus", 48_000, 2);

      wrapper.decode(new Uint8Array([0x33]), "key", null);
      wrapper.close();

      assert.deepEqual(errors, []);
    });
  });

  // LOC TIMESTAMP が無い Object は媒体時刻 0 として復号へ渡す (既存の契約)
  assert.equal(decoded.length, 1);
  assert.deepEqual(decoded[0], { type: "key", timestamp: 0, duration: null });
});

test("output: 波形を複製せず、投入した媒体時刻を付加値で返す (時刻 0 と 1 µs 差を含む)", async () => {
  const decoded: ObservedChunk[] = [];
  const callback: ObservedOutputCallback = { output: null };
  await withEncodedAudioChunk(createObservedEncodedAudioChunk(), async () => {
    await withAudioDecoder(createObservedAudioDecoder(decoded, callback), async () => {
      const outputs: DecodedAudioOutput[] = [];
      const errors: Error[] = [];
      const wrapper = new AudioDecoderWrapper(false, {
        output: (output) => {
          outputs.push(output);
        },
        error: (error) => {
          errors.push(error);
        },
      });
      await wrapper.configure("opus", 48_000, 2);

      // 媒体時刻 0 は「時刻なし」と区別し、復号器の連続時計 (12_345) に置き換えない
      wrapper.decode(new Uint8Array([0x01]), "key", 0);
      const zeroNative: ObservedDecodedAudioData = {
        timestamp: 12_345,
        numberOfFrames: 960,
        sampleRate: 48_000,
        numberOfChannels: 2,
      };
      callback.output?.(zeroNative);

      // 復号器の時刻と 1 µs 違うだけでも、付加値は投入した媒体時刻のままにする
      wrapper.decode(new Uint8Array([0x02]), "key", 20_001);
      const roundingNative: ObservedDecodedAudioData = {
        timestamp: 20_000,
        numberOfFrames: 960,
        sampleRate: 48_000,
        numberOfChannels: 2,
      };
      callback.output?.(roundingNative);
      wrapper.close();

      assert.deepEqual(errors, []);
      assert.deepEqual(
        outputs.map((output) => output.timestampMicroseconds),
        [0, 20_001],
      );
      // 復号した AudioData は複製せず、復号器が付けた timestamp も書き換えない
      assert.equal(outputs[0]?.data, zeroNative as unknown as AudioData);
      assert.equal(outputs[1]?.data, roundingNative as unknown as AudioData);
      assert.equal(zeroNative.timestamp, 12_345);
      assert.equal(roundingNative.timestamp, 20_000);
    });
  });
});

test("output: AAC の想定外の形状を見た世代は、以降の出力へ復号器の時刻を渡す", async () => {
  const decoded: ObservedChunk[] = [];
  const callback: ObservedOutputCallback = { output: null };
  await withEncodedAudioChunk(createObservedEncodedAudioChunk(), async () => {
    await withAudioDecoder(createObservedAudioDecoder(decoded, callback), async () => {
      const outputs: DecodedAudioOutput[] = [];
      const errors: Error[] = [];
      const wrapper = new AudioDecoderWrapper(false, {
        output: (output) => {
          outputs.push(output);
        },
        error: (error) => {
          errors.push(error);
        },
      });
      // 48 kHz モノラルの AAC-LC の AudioSpecificConfig では 1024 フレームを期待する
      await wrapper.configure("aac", 48_000, 1, Uint8Array.from([0x11, 0x88]));

      wrapper.decode(new Uint8Array([0x03]), "key", 20_000);
      // 1 AU 1 出力の前提が崩れる 2048 フレームを見た世代は、対応付けを無効化する
      callback.output?.({
        timestamp: 0,
        numberOfFrames: 2048,
        sampleRate: 48_000,
        numberOfChannels: 1,
      });

      wrapper.decode(new Uint8Array([0x04]), "key", 40_000);
      // 無効化後は期待する 1024 フレームに戻っても、復号器の時刻をそのまま渡す
      callback.output?.({
        timestamp: 1_024,
        numberOfFrames: 1_024,
        sampleRate: 48_000,
        numberOfChannels: 1,
      });
      wrapper.close();

      assert.deepEqual(errors, []);
      assert.deepEqual(
        outputs.map((output) => output.timestampMicroseconds),
        [0, 1_024],
      );
    });
  });
});
