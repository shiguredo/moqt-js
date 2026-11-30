import { assert, test } from "vite-plus/test";
import * as fc from "fast-check";
import { AudioReservationOrder, type OrderedAudioMedia } from "./audioReservationOrder";
import { AudioPlayoutScheduler } from "./audioPlayout";
import { AudioRenderQueue } from "./audioRenderQueue";
import { AudioRenderConcealer, enqueueAudioRenderBlock } from "./audioRenderConcealer";

test("到着基準の予約で先着した後続を動かさず、描画で媒体順に出す", () => {
  const sampleRate = 48_000;
  const durationSeconds = 0.02;
  const scheduler = new AudioPlayoutScheduler({ minLeadSeconds: 0.003 });
  const order = new AudioReservationOrder();
  const queue = new AudioRenderQueue(sampleRate);
  const concealer = new AudioRenderConcealer(sampleRate, { trackPositions: true });
  // 入力順は 0、40、20 ms。同じフレーム数でも識別できる振幅を使う。
  for (const [arrivalSeconds, offset, value] of [
    [1, 0, 0.1],
    [1, 40, 0.3],
    [1.01, 20, 0.2],
  ] as const) {
    const media: OrderedAudioMedia = {
      kind: "mediaTime",
      timestampMicroseconds: offset * 1000,
      durationSeconds,
      sampleRate,
      channelCount: 1,
      epoch: 1,
    };
    const placement = order.plan(media, arrivalSeconds + 0.003);
    const channels = [new Float32Array(960).fill(value)];
    if (placement.kind === "repair") {
      assert.equal(offset, 20);
      assert.closeTo(placement.startAtSeconds, 1.12, 1e-12);
      assert.isTrue(
        enqueueAudioRenderBlock(
          queue,
          concealer,
          { start: placement.startAtSeconds * sampleRate, sampleRate, channels },
          Math.ceil(arrivalSeconds * sampleRate),
        ),
      );
      order.commitRepair(placement);
    } else {
      assert.equal(placement.kind, "append");
      assert.notEqual(offset, 20);
      const decision = scheduler.schedule(
        arrivalSeconds,
        media.timestampMicroseconds,
        durationSeconds,
        {
          targetStartSeconds: null,
          arrivalSeconds,
          enforceTarget: false,
          delaySeconds: 0.1,
          arrivalDelaySeconds: 0.1,
          presentationDelaySeconds: 0.1,
        },
      );
      assert.equal(decision.kind, "play");
      if (decision.kind !== "play") continue;
      assert.closeTo(decision.startAt, 1.1 + offset / 1000, 1e-12);
      assert.isTrue(
        enqueueAudioRenderBlock(queue, concealer, {
          start: decision.startAt * sampleRate,
          sampleRate,
          channels,
        }),
      );
      scheduler.commit(decision, { startAt: decision.startAt, playedSeconds: durationSeconds });
      order.commitAppend(media, decision.startAt, durationSeconds, decision.basis);
    }
  }
  const firstFrame = 52_800;
  const input = [new Float32Array(2_880)];
  const result = new Float32Array(2_880);
  queue.process(input, firstFrame);
  concealer.process(input, [result], firstFrame);
  assert.closeTo(result[480] ?? 0, 0.1, 1e-7);
  assert.closeTo(result[1_440] ?? 0, 0.2, 1e-7);
  assert.closeTo(result[2_400] ?? 0, 0.3, 1e-7);
  assert.equal(concealer.concealments, 0);
});

test("既存の空き区間は任意の順で回収でき、元の予約と媒体時刻を動かさない", () => {
  fc.assert(
    fc.property(
      fc.uniqueArray(fc.integer({ min: 1, max: 30 }), { minLength: 1, maxLength: 30 }),
      fc.integer({ min: 3, max: 40 }),
      (arrivalOrder, durationMs) => {
        const order = new AudioReservationOrder();
        const duration = durationMs / 1000;
        const firstStart = 10;
        const entry = (index: number): OrderedAudioMedia => ({
          kind: "mediaTime",
          timestampMicroseconds: index * durationMs * 1000,
          durationSeconds: duration,
          sampleRate: 48_000,
          channelCount: 1,
          epoch: 1,
        });
        order.commitAppend(entry(0), firstStart, duration, "arrival");
        // 末尾が先着しても待たせない。開始時刻から元の一定間隔を保つこと。
        const lastIndex = Math.max(...arrivalOrder) + 1;
        order.commitAppend(
          entry(lastIndex),
          firstStart + lastIndex * duration,
          duration,
          "arrival",
        );
        for (const index of arrivalOrder) {
          const repair = order.plan(entry(index), firstStart);
          assert.equal(repair.kind, "repair");
          if (repair.kind !== "repair") continue;
          assert.closeTo(repair.startAtSeconds, firstStart + index * duration, 1e-10);
          order.commitRepair(repair);
        }
        for (const index of arrivalOrder)
          assert.equal(order.plan(entry(index), firstStart).kind, "drop");
        assert.equal(order.plan(entry(lastIndex + 1), firstStart).kind, "append");
      },
    ),
  );
});
