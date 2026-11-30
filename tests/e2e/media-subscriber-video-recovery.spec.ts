/** 実 decoder の再構成・復旧で購読位置を保持し、待機中に入力を通さない。 */
import { test } from "@playwright/test";
import assert from "node:assert/strict";
import { evaluatePlayout, openPlayoutPage } from "./playoutTestPage";

for (const useWorker of [false, true]) {
  for (const operation of ["error", "configure"] as const) {
    test(`同じ購読の映像復旧で位置を保持する: ${operation}, worker=${useWorker}`, async ({
      page,
    }) => {
      await openPlayoutPage(page);
      const result = await evaluatePlayout(
        page,
        async ({ moduleUrl, useWorker, operation }) => {
          const { MediaSubscriberImpl } = await import(
            new URL("./createMediaSubscriber.ts", moduleUrl).href
          );
          const { VideoDecoderWrapper } = (await import(
            new URL("./codec/VideoDecoder.ts", moduleUrl).href
          )) as typeof import("../../src/codec/VideoDecoder");
          const { playoutVideoInputsOf } = (await import(
            new URL("./testSupport/mediaPlayoutInternals.ts", moduleUrl).href
          )) as typeof import("../../src/testSupport/mediaPlayoutInternals");
          const errors: string[] = [];
          const frames: number[] = [];
          const subscriber = new MediaSubscriberImpl(
            "https://localhost.invalid",
            { namespace: ["video-recovery"], video: {} },
            {
              onError: (error: Error) => {
                errors.push(error.message);
                throw new Error("通知の失敗");
              },
            },
          );
          const decoder = new VideoDecoderWrapper(useWorker, {
            output: ({ frame }: { frame: VideoFrame }) => {
              frames.push(frame.timestamp);
              frame.close();
            },
            error: (error: Error) => errors.push(error.message),
          });
          await decoder.configure("vp8", 64, 64);
          const control = subscriber as unknown as {
            videoDecoder: typeof decoder;
            videoDecoderConfigured: boolean;
            videoTrackInfo: object;
            playout: import("../../src/playout/mediaPlayout").MediaPlayout;
            videoDecodeOrder: import("../../src/videoDecodeOrder").VideoDecodeOrder;
            handleVideoDecoderError(error: Error): Promise<void>;
            reconfigureVideoDecoder(description: Uint8Array): Promise<void>;
          };
          control.videoDecoder = decoder;
          control.videoDecoderConfigured = true;
          control.videoTrackInfo = { name: "video", codec: "vp8", width: 64, height: 64 };
          const key = (groupId: bigint, objectId: bigint) => ({
            groupId,
            objectId,
            isKeyFrame: true,
            priorObjectIdGap: 0n,
          });
          control.videoDecodeOrder.admit(key(5n, 10n));
          // 復旧で出力されなくなった旧入力を残すと、同じ timestamp の新しい出力が旧位置を引く。
          control.playout.trackVideoDecodeInput(1000000, {
            timestampKind: "wallClock",
            location: { group: 5n, object: 10n },
          });
          try {
            const pending =
              operation === "error"
                ? control.handleVideoDecoderError(new Error("Decoder failure"))
                : control.reconfigureVideoDecoder(new Uint8Array());
            const configuredDuring = control.videoDecoderConfigured;
            await pending;
            return {
              configuredDuring,
              configuredAfter: control.videoDecoderConfigured,
              pendingInputsAfter: playoutVideoInputsOf(control.playout).size,
              old: control.videoDecodeOrder.admit(key(1n, 0n)),
              repeated: control.videoDecodeOrder.admit(key(5n, 10n)),
              next: control.videoDecodeOrder.admit(key(5n, 11n)),
              errors,
              frames,
            };
          } finally {
            await subscriber.close();
          }
        },
        { useWorker, operation },
      );
      assert.equal(result.configuredDuring, false, "復旧中は旧 decoder へ入力を通さないこと");
      assert.equal(result.configuredAfter, true, "実 decoder の復旧後に入力を再開すること");
      assert.equal(result.pendingInputsAfter, 0, "復旧前の未出力の入力情報を残さないこと");
      assert.deepEqual(result.old, { decode: false, reason: "stale" });
      assert.deepEqual(result.repeated, { decode: false, reason: "stale" });
      assert.deepEqual(result.next, { decode: true });
      assert.deepEqual(result.errors, operation === "error" ? ["Decoder failure"] : []);
    });
  }
}

test("同じ失敗した映像設定を繰り返さず、異なる設定なら実 decoder を再構成できる", async ({
  page,
}) => {
  await openPlayoutPage(page);
  const result = await evaluatePlayout(page, async ({ moduleUrl }) => {
    const { MediaSubscriberImpl } = await import(
      new URL("./createMediaSubscriber.ts", moduleUrl).href
    );
    const { VideoDecoderWrapper } = (await import(
      new URL("./codec/VideoDecoder.ts", moduleUrl).href
    )) as typeof import("../../src/codec/VideoDecoder");
    const errors: string[] = [];
    const frames: number[] = [];
    const subscriber = new MediaSubscriberImpl(
      "https://localhost.invalid",
      { namespace: ["video-config"], video: {} },
      { onError: (error: Error) => errors.push(error.message) },
    );
    const decoder = new VideoDecoderWrapper(false, {
      output: ({ frame }: { frame: VideoFrame }) => {
        frames.push(frame.timestamp);
        frame.close();
      },
      error: (error: Error) => errors.push(error.message),
    });
    await decoder.configure("vp8", 64, 64);
    const control = subscriber as unknown as {
      videoDecoder: typeof decoder;
      videoDecoderConfigured: boolean;
      videoTrackInfo: { codec: string; width: number; height: number };
      reconfigureVideoDecoder(description: Uint8Array): Promise<void>;
    };
    control.videoDecoder = decoder;
    control.videoDecoderConfigured = true;
    control.videoTrackInfo = { codec: "unsupported-video-codec", width: 64, height: 64 };
    try {
      await control.reconfigureVideoDecoder(new Uint8Array());
      await control.reconfigureVideoDecoder(new Uint8Array());
      const repeatedErrors = errors.length;
      control.videoTrackInfo = { codec: "vp8", width: 64, height: 64 };
      await control.reconfigureVideoDecoder(new Uint8Array());
      return { repeatedErrors, configured: control.videoDecoderConfigured, state: decoder.state };
    } finally {
      await subscriber.close();
    }
  });
  assert.equal(result.repeatedErrors, 1, "同一の恒久エラーを Object ごとに再通知しないこと");
  assert.equal(result.configured, true, "異なる構成では再試行すること");
  assert.equal(result.state, "configured");
});

for (const useWorker of [false, true]) {
  test(`新しい config のキーと同時に解放された delta を 1 回の遅延で復号する: worker=${useWorker}`, async ({
    page,
  }) => {
    await openPlayoutPage(page);
    const result = await evaluatePlayout(
      page,
      async ({ moduleUrl, harnessUrl, useWorker }) => {
        const { MediaSubscriberImpl } = (await import(
          new URL("./createMediaSubscriber.ts", moduleUrl).href
        )) as typeof import("../../src/createMediaSubscriber");
        const { VideoDecoderWrapper } = (await import(
          new URL("./codec/VideoDecoder.ts", moduleUrl).href
        )) as typeof import("../../src/codec/VideoDecoder");
        const { SubscriberImpl } = (await import(
          new URL("./subscriber.ts", moduleUrl).href
        )) as typeof import("../../src/subscriber");
        const loc = (await import(
          new URL("./loc.ts", moduleUrl).href
        )) as typeof import("../../src/loc");
        const { waitFor } = await import(harnessUrl);
        const errors: string[] = [];
        const frames: number[] = [];
        const chunks: { payload: Uint8Array; type: EncodedVideoChunkType }[] = [];
        const encoder = new VideoEncoder({
          output: (chunk) => {
            const payload = new Uint8Array(chunk.byteLength);
            chunk.copyTo(payload);
            chunks.push({ payload, type: chunk.type });
          },
          error: (error) => errors.push(error.message),
        });
        // Worker なしは受信バッチから直接、Worker ありは期限済みの一括解放から試す。
        const subscriber = new MediaSubscriberImpl(
          "https://localhost.invalid",
          {
            namespace: ["video-config-key"],
            video: {},
            pendingObjectQueue: { maxObjects: 2 },
            preDecodeDelayMs: useWorker ? 10_000 : 0,
          },
          { onError: (error) => errors.push(error.message) },
        );
        const decoder = new VideoDecoderWrapper(useWorker, {
          output: ({ frame }) => {
            frames.push(frame.timestamp);
            frame.close();
          },
          error: (error) => errors.push(error.message),
        });
        type VideoObject = import("../../src/dataStream").MoqtObject;
        const control = subscriber as unknown as {
          videoDecoder: typeof decoder;
          videoDecoderGeneration: number;
          videoTrackInfo: import("../../src/msf").CatalogTrack;
          trackSubscriptions: import("../../src/mediaSubscriber/trackSubscriptions").TrackSubscriptions;
          videoPreDecodeStage:
            | import("../../src/playout/preDecodeDelayStage").PreDecodeDelayStage<VideoObject>
            | null;
          configureVideoOrdering(track: import("../../src/msf").CatalogTrack): void;
          applyInitialVideoConfig(): Promise<void>;
          receiveVideoObject(object: VideoObject): void;
          decodeVideoObject(object: VideoObject): void;
        };
        control.videoDecoder = decoder;
        control.videoTrackInfo = {
          name: "video",
          codec: "vp8",
          width: 64,
          height: 64,
          packaging: "loc",
          packagingMetadata: "streamMapping=object",
          isLive: true,
        };
        control.configureVideoOrdering(control.videoTrackInfo);
        const transport = new SubscriberImpl(["video-config-key"], "video", 0n, 0n, (object) => {
          control.receiveVideoObject(object);
        });
        // VP8 では description を復号に使わないが、異なるバイト列で設定の変化を再現できる。
        transport.setTrackProperties([
          { id: loc.LOCPropertyId.VIDEO_CONFIG, data: new Uint8Array([1]) },
        ]);
        control.trackSubscriptions.adopt("video", transport);
        try {
          encoder.configure({
            codec: "vp8",
            width: 64,
            height: 64,
            framerate: 30,
            latencyMode: "realtime",
          });
          const canvas = new OffscreenCanvas(64, 64);
          const context = canvas.getContext("2d");
          if (context === null) throw new Error("映像テストの描画先を作れなかった");
          for (const [index, color] of ["red", "green", "blue"].entries()) {
            context.fillStyle = color;
            context.fillRect(index, index, 64 - index, 64 - index);
            const frame = new VideoFrame(canvas, { timestamp: 1_000_000 + index * 33_333 });
            encoder.encode(frame, { keyFrame: index === 0 });
            frame.close();
          }
          await encoder.flush();
          if (
            chunks[0]?.type !== "key" ||
            chunks[1]?.type !== "delta" ||
            chunks[2]?.type !== "delta"
          ) {
            throw new Error("期待した VP8 のキーと 2 本の delta を生成できなかった");
          }
          await control.applyInitialVideoConfig();
          const makeObject = (
            objectId: number,
            groupId = 1n,
            config?: Uint8Array,
          ): VideoObject => ({
            groupId,
            objectId: BigInt(objectId),
            subgroupId: BigInt(objectId),
            status: 0,
            payload: chunks[Math.min(objectId, 2)]?.payload ?? new Uint8Array(),
            properties: loc.encodeVideoProperties({
              timestamp: 1_000_000n + BigInt(objectId) * 33_333n,
              config,
            }),
          });
          // Object 1 は先着するがキー到着で 0, 1 の順に解放される。2 も configure と同じバッチに届く。
          // 3 と 4 は上限を超えるので保留せず、エラー通知を重複させない。
          for (const objectId of [1, 0, 2, 3, 4]) {
            transport.handleObject(
              makeObject(objectId, 1n, objectId === 0 ? new Uint8Array() : undefined),
            );
          }
          // 期限を迎えたバッチを実物の段から解放する。再構成後に再度 10 秒は待たせない。
          const flushed = control.videoPreDecodeStage?.flush() ?? null;
          await waitFor(() => frames.length === 3, 2000, "キーと同じバッチの 2 本の delta の復号");
          const batch = [...frames];
          const generation = control.videoDecoderGeneration;
          control.decodeVideoObject(makeObject(0, 0n, new Uint8Array([2])));
          const staleChangedConfig = control.videoDecoderGeneration !== generation;
          const framesBefore = subscriber.getStats().video?.framesReceived ?? 0;
          control.decodeVideoObject(makeObject(0, 2n));
          const healthySynchronous =
            subscriber.getStats().video?.framesReceived === framesBefore + 1;
          return { batch, errors, flushed, staleChangedConfig, healthySynchronous };
        } finally {
          encoder.close();
          await subscriber.close();
        }
      },
      { useWorker },
    );
    assert.deepEqual(result.batch, [1_000_000, 1_033_333, 1_066_666]);
    assert.equal(result.flushed, useWorker ? 5 : null);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0] ?? "", /video pending object queue overflow/);
    assert.equal(result.staleChangedConfig, false, "古い Group で再構成しないこと");
    assert.equal(result.healthySynchronous, true, "通常入力は Promise を待たず復号へ進むこと");
  });
}

test("映像の切替は旧表示と構成を破棄し、先着した小さい Group ID のキーを新しい Track Properties で復号する", async ({
  page,
}) => {
  await openPlayoutPage(page);
  const result = await evaluatePlayout(page, async ({ moduleUrl, harnessUrl }) => {
    const { MediaSubscriberImpl } = (await import(
      new URL("./createMediaSubscriber.ts", moduleUrl).href
    )) as typeof import("../../src/createMediaSubscriber");
    const { SubscriberImpl } = (await import(
      new URL("./subscriber.ts", moduleUrl).href
    )) as typeof import("../../src/subscriber");
    const { planTrackSwitch } = (await import(
      new URL("./msf.ts", moduleUrl).href
    )) as typeof import("../../src/msf");
    const loc = (await import(
      new URL("./loc.ts", moduleUrl).href
    )) as typeof import("../../src/loc");
    const { waitFor } = await import(harnessUrl);
    const errors: string[] = [];
    const frames: number[] = [];
    let payload: Uint8Array | null = null;
    const encoder = new VideoEncoder({
      output: (chunk) => {
        payload = new Uint8Array(chunk.byteLength);
        chunk.copyTo(payload);
      },
      error: (error) => errors.push(error.message),
    });
    const subscriber = new MediaSubscriberImpl(
      "https://localhost.invalid",
      {
        namespace: ["video-switch"],
        useWorker: true,
        video: {
          output: {
            isAvailable: () => true,
            presentationLatencyTicks: 0,
            present: (frame) => {
              frames.push(frame.timestamp);
              frame.close();
              return true;
            },
          },
        },
      },
      { onError: (error) => errors.push(error.message) },
    );
    type Track = import("../../src/msf").CatalogTrack;
    type VideoObject = import("../../src/dataStream").MoqtObject;
    const control = subscriber as unknown as {
      readonly sessionGeneration: number;
      videoTrackInfo: Track;
      videoDecoder: import("../../src/codec/VideoDecoder").VideoDecoderWrapper | null;
      lastAppliedVideoConfig: Uint8Array | null;
      trackSubscriptions: import("../../src/mediaSubscriber/trackSubscriptions").TrackSubscriptions;
      videoDecodeOrder: import("../../src/videoDecodeOrder").VideoDecodeOrder;
      setupDecoders(generation: number): Promise<void>;
      prepareVideoSource(
        track: Track,
        generation: number,
        replaceDecoder?: boolean,
      ): {
        activate(): boolean;
        object: (object: VideoObject) => void;
      };
      applyInitialVideoConfig(): Promise<void>;
      reconfigureVideoDecoder(description: Uint8Array): Promise<void>;
      handleVideoDecodedData(data: { frame: VideoFrame }): void;
    };
    const currentTrack: Track = {
      name: "current",
      codec: "vp8",
      width: 64,
      height: 64,
      packaging: "loc",
      isLive: true,
      keyframeSpacing: 30,
    };
    const targetTrack: Track = {
      ...currentTrack,
      name: "target",
      keyframeSpacing: 60,
      packagingMetadata: "streamMapping=object",
    };
    try {
      encoder.configure({ codec: "vp8", width: 64, height: 64 });
      const canvas = new OffscreenCanvas(64, 64);
      canvas.getContext("2d")?.fillRect(0, 0, 64, 64);
      const frame = new VideoFrame(canvas, { timestamp: 1_000_000 });
      encoder.encode(frame, { keyFrame: true });
      frame.close();
      await encoder.flush();
      if (payload === null) throw new Error("VP8 のキーを生成できなかった");
      control.videoTrackInfo = currentTrack;
      await control.setupDecoders(control.sessionGeneration);
      const current = control.prepareVideoSource(currentTrack, control.sessionGeneration, false);
      current.activate();
      const previous = new SubscriberImpl(
        ["video-switch"],
        currentTrack.name,
        0n,
        0n,
        current.object,
      );
      control.trackSubscriptions.adopt("video", previous);
      await control.applyInitialVideoConfig();
      const oldPosition = { groupId: 4n, objectId: 0n };
      const { startGroupId } = planTrackSwitch(currentTrack, targetTrack, oldPosition);
      control.videoDecodeOrder.admit({ ...oldPosition, isKeyFrame: true, priorObjectIdGap: 0n });
      const oldFrame = new VideoFrame(canvas, { timestamp: 100 });
      control.handleVideoDecodedData({ frame: oldFrame });
      const oldQueued = oldFrame.codedWidth !== 0;
      const oldDecoder = control.videoDecoder;
      // 旧 Worker の対応確認・構成が完了する前に、切替先の最初の Object が届く。
      const oldConfigure = control.reconfigureVideoDecoder(new Uint8Array([7]));
      const target = control.prepareVideoSource(targetTrack, control.sessionGeneration);
      const next = new SubscriberImpl(["video-switch"], targetTrack.name, 2n, 1n, target.object);
      next.setTrackProperties([
        { id: loc.LOCPropertyId.VIDEO_CONFIG, data: new Uint8Array() },
        { id: loc.LOCPropertyId.TIMESCALE, value: 1_000n },
      ]);
      next.handleObject({
        groupId: startGroupId,
        objectId: 0n,
        status: 0,
        payload,
        properties: loc.encodeVideoProperties({ timestamp: 1_000n }),
      });
      control.trackSubscriptions.adopt("video", next);
      target.activate();
      const oldClosed = oldFrame.codedWidth === 0;
      const replaced = control.videoDecoder !== oldDecoder;
      await Promise.all([oldConfigure, control.applyInitialVideoConfig()]);
      await waitFor(
        () => frames.includes(1_000_000),
        2000,
        "新しい Track TIMESCALE で復号したキーの表示",
      );
      return {
        frames,
        errors,
        oldQueued,
        oldClosed,
        replaced,
        config: Array.from(control.lastAppliedVideoConfig ?? [255]),
      };
    } finally {
      encoder.close();
      await subscriber.close();
    }
  });
  assert.deepEqual(result, {
    frames: [1_000_000],
    errors: [],
    oldQueued: true,
    oldClosed: true,
    replaced: true,
    config: [],
  });
});
