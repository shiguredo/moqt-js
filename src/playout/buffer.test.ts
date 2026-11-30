/**
 * PlayoutBuffer の単体テスト
 *
 * 復号したフレームを積み、共有の時間軸 (PlayoutTimeline) が決めた表示時刻で選ぶ。
 * 個々の規則 (目標表示時刻に最も近いフレームの選択、遅れて提示してよい上限、TIMESTAMP を
 * 持たないフレームの到着順の再生、キューの上限、clear) をここで固定する。
 *
 * 表示時刻の式と学習 (基準の遅れ、再生遅延、フレーム間隔) は src/playout/timeline.test.ts が
 * 固定する。このテストは時間軸を実物で作り、キューが学習の結果に従うことだけを見る。
 *
 * 時刻の軸は 2 つある。時間軸へ渡す観測の時刻は受信側の壁時計 (`EPOCH_MS + 経過`) で、
 * キューへ渡す選択の時刻は `performance.now()` (経過) である。表示時刻は
 * `presentationTimeMs` が `performance.now()` の軸で返す。
 */

import { test, assert } from "vite-plus/test";
import {
  JITTER_BUFFER_MAX_QUEUED_FRAMES,
  PlayoutBuffer,
  type PlayoutNearestSelection,
} from "./buffer";
import { MAX_PLAYOUT_DELAY_MS, PLAYOUT_DISCONTINUITY_MS, PlayoutTimeline } from "./timeline";

// 送信側の壁時計 (Unix epoch ミリ秒)。メディア時刻 0 のフレームの TIMESTAMP にする
const EPOCH_MS = 1_790_263_445_000;
// 受信側の観測の軸 (`performance.now()`) の原点。メディア時刻 0 のフレームが揺らぎ無しで
// 復号の出力へ出る時刻
const LOCAL_ORIGIN_MS = 1_000;
// 30 fps のフレーム間隔 (ミリ秒)
const FRAME_MS = 1_000 / 30;
// TIMESTAMP (約 1.79e15 マイクロ秒) とミリ秒の変換で生じる誤差を許す幅 (ミリ秒)
const TOLERANCE_MS = 0.01;

/** メディア時刻 (ミリ秒) のフレームの TIMESTAMP (Unix epoch マイクロ秒) */
function timestampOf(mediaMs: number): number {
  return Math.round((EPOCH_MS + mediaMs) * 1_000);
}

/** `performance.now()` の時刻 (ミリ秒) を、時間軸へ渡す壁時計 (Unix epoch ミリ秒) にする */
function epochOf(localMs: number): number {
  return EPOCH_MS + localMs;
}

/**
 * 表示時刻を決める時間軸を作る
 *
 * 映像の表示の遅れは映像の揺らぎだけで決まる (音声の jitter buffer の遅延は同期の制御を
 * 通してだけ効く)。音声を観測しないこの時間軸は、映像だけの遅れを確かめるテストで使う
 */
function createTimeline(): PlayoutTimeline {
  return new PlayoutTimeline({
    // 受信側の壁時計は `EPOCH_MS + 経過`、観測の軸 (`performance.now()`) は経過そのものである。
    // `presentationTimeMs` は「メディア時刻 + 表示の遅れ」を返す
    timeOriginMs: EPOCH_MS,
    maxQueuedFrames: JITTER_BUFFER_MAX_QUEUED_FRAMES,
  });
}

/**
 * 復号の出力を時間軸へ観測させる
 *
 * `createMediaSubscriber` は復号の出力のたびに `timeline.observe` を呼ぶ。時間軸を実物で
 * 使うテストでは、キューへ積む前に同じ観測を与える。
 *
 * @param mediaMs - 復号の出力の TIMESTAMP のメディア時刻 (ミリ秒)
 * @param jitterMs - 経路と復号の揺らぎ (ミリ秒)。基準の遅れと再生遅延の元になる
 */
function observeFrame(
  timeline: PlayoutTimeline,
  mediaMs: number,
  jitterMs: number,
  stream: "audio" | "video" = "video",
): void {
  const localMs = LOCAL_ORIGIN_MS + mediaMs + jitterMs;
  timeline.observe(stream, epochOf(localMs), timestampOf(mediaMs));
}

/**
 * 音声と映像の両方を観測する時間軸を作る
 *
 * 音声を購読している購読と同じ構成にする (同期の制御が働き得る状態にする)。映像の表示の
 * 遅れは映像の揺らぎだけで決まり、音声の jitter buffer の遅延には引きずられない
 */
function createSharedTimeline(): PlayoutTimeline {
  const timeline = createTimeline();
  observeFrame(timeline, 0, 0, "audio");
  observeFrame(timeline, 0, 0);
  return timeline;
}

/**
 * 観測の時刻 (`performance.now()` のミリ秒) から、そのメディア時刻のフレームの表示時刻を
 * 求める。時間軸の `presentationPerformanceMs` は「観測の時刻 - 原点」ではなく
 * 「メディア時刻 + 表示の遅れ」を返すため、選択の時刻に直すには原点とメディア時刻を足す
 */
function selectionTimeOf(timeline: PlayoutTimeline, mediaMs: number): number {
  const presentationMs = timeline.presentationPerformanceMs("video", timestampOf(mediaMs));
  assert.isNotNull(presentationMs, "表示時刻が決まること");
  return (presentationMs ?? 0) + LOCAL_ORIGIN_MS - mediaMs;
}

/** 選択の結果から、描くフレームと捨てるフレームだけを取り出す */
function drawAndDropped<T>(selection: PlayoutNearestSelection<T>): {
  draw: T | null;
  dropped: T[];
} {
  return { draw: selection.draw, dropped: selection.dropped };
}

// ============================================================================
// 表示時刻と選択
// ============================================================================

// 目標表示時刻に最も近いフレームを 1 枚選ぶ。描くフレームの表示時刻を返すのは、止まりの
// 原因を決めるとき、フレームが表示時刻に間に合ったか (受け取り、復号) と、表示時刻その
// ものが遅れたか (再生遅延の増加) を見るためである
test("selectNearest: 目標表示時刻に最も近いフレームを 1 枚描く", () => {
  const timeline = createSharedTimeline();
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  observeFrame(timeline, 0, 0);
  observeFrame(timeline, FRAME_MS, 0);
  buffer.enqueue(0, timestampOf(0));
  buffer.enqueue(1, timestampOf(FRAME_MS));

  const firstMs = buffer.presentationTimeMs(timestampOf(0)) ?? 0;
  const secondMs = buffer.presentationTimeMs(timestampOf(FRAME_MS)) ?? 0;
  // 目標表示時刻をちょうど 1 枚目の表示時刻にすると、1 枚目を描く
  const first = buffer.selectNearest(firstMs, 1);
  assert.deepEqual(drawAndDropped(first), { draw: 0, dropped: [] });
  assert.closeTo(first.drawPresentationMs ?? 0, firstMs, TOLERANCE_MS, "表示時刻を返すこと");
  // 目標表示時刻を 2 枚目の表示時刻にすると、2 枚目を描く
  const second = buffer.selectNearest(secondMs, 1);
  assert.deepEqual(drawAndDropped(second), { draw: 1, dropped: [] });
  assert.closeTo(second.drawPresentationMs ?? 0, secondMs, TOLERANCE_MS, "表示時刻を返すこと");
});

// 目標表示時刻から許容幅より古いフレームは、そのフレームを提示できた表示周期を過ぎて
// いるため、描かずに捨てる。捨てたフレームは呼び出し側が閉じ、計器へ記録する
test("selectNearest: 許容幅より古いフレームを捨て、残りの最新を描く", () => {
  const timeline = createSharedTimeline();
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  const presentationTimes: number[] = [];
  for (let index = 0; index < 3; index++) {
    observeFrame(timeline, index * FRAME_MS, 0);
    buffer.enqueue(index, timestampOf(index * FRAME_MS));
    presentationTimes.push(buffer.presentationTimeMs(timestampOf(index * FRAME_MS)) ?? 0);
  }
  // 3 枚目の表示時刻を目標にする。1 枚目と 2 枚目は許容幅 (1 ms) より古い
  const targetMs = presentationTimes[2] ?? 0;
  const selection = buffer.selectNearest(targetMs, 1);
  assert.deepEqual(drawAndDropped(selection), { draw: 2, dropped: [0, 1] });
  assert.closeTo(selection.drawPresentationMs ?? 0, targetMs, TOLERANCE_MS);
});

// 許容幅より未来のフレームしかないときは何も描かず、待つ。古いフレームだけが残っている
// ときは、提示できないため捨てる
test("selectNearest: 未来のフレームしかなければ描かず、古いフレームだけなら捨てる", () => {
  const timeline = createSharedTimeline();
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  observeFrame(timeline, 0, 0);
  observeFrame(timeline, FRAME_MS, 0);
  buffer.enqueue(0, timestampOf(0));
  buffer.enqueue(1, timestampOf(FRAME_MS));

  const firstMs = buffer.presentationTimeMs(timestampOf(0)) ?? 0;
  // 表示時刻より十分前なら、未来のフレームしかないため何も描かない
  assert.deepEqual(drawAndDropped(buffer.selectNearest(firstMs - 100, 1)), {
    draw: null,
    dropped: [],
  });
  // 2 枚とも許容幅より古い目標なら、両方とも捨てる
  const secondMs = buffer.presentationTimeMs(timestampOf(FRAME_MS)) ?? 0;
  assert.deepEqual(drawAndDropped(buffer.selectNearest(secondMs + 100, 1)), {
    draw: null,
    dropped: [0, 1],
  });
});

test("selectNearest: 音声に合わせる選択目標は映像の破棄期限を変えない", () => {
  const timeline = createSharedTimeline();
  const buffer = new PlayoutBuffer<string>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  buffer.enqueue("期限切れ", timestampOf(0));
  buffer.enqueue("期限内", timestampOf(4));
  const baseMs = (buffer.presentationTimeMs(timestampOf(0)) ?? 0) + 21;
  // 映像を遅らせる補正で、名目の 20 ms 上限を過ぎたフレームは復活しない。
  assert.deepEqual(drawAndDropped(buffer.selectNearest(baseMs, 8, 20, baseMs - 8)), {
    draw: "期限内",
    dropped: ["期限切れ"],
  });
  // 映像を早める補正でも、まだ期限内の唯一のフレームを早く捨てない。
  buffer.enqueue("期限内", timestampOf(4));
  assert.deepEqual(drawAndDropped(buffer.selectNearest(baseMs, 8, 20, baseMs + 8)), {
    draw: "期限内",
    dropped: [],
  });
});

test("selectNearest: 期限切れを捨てた直後の時刻なしフレームを同じ周期に描く", () => {
  const timeline = createSharedTimeline();
  const buffer = new PlayoutBuffer<string>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  buffer.enqueue("期限切れ", timestampOf(0));
  buffer.enqueue("時刻なし", null);
  // 先頭を除く前は壁時計で評価するが、除いた後は次のフレームの種類で選ぶ。
  const targetMs = (buffer.presentationTimeMs(timestampOf(0)) ?? 0) + 100;
  assert.deepEqual(buffer.selectNearest(targetMs, 1), {
    draw: "時刻なし",
    dropped: ["期限切れ"],
    drawPresentationMs: null,
    drawLate: false,
  });
  assert.equal(buffer.size, 0);
});

// 許容幅の中に複数の候補があるときは、目標表示時刻に最も近い 1 枚を選ぶ
test("selectNearest: 許容幅の中では目標に最も近いフレームを選ぶ", () => {
  const timeline = createSharedTimeline();
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  observeFrame(timeline, 0, 0);
  observeFrame(timeline, FRAME_MS, 0);
  buffer.enqueue(0, timestampOf(0));
  buffer.enqueue(1, timestampOf(FRAME_MS));
  const firstMs = buffer.presentationTimeMs(timestampOf(0)) ?? 0;
  const secondMs = buffer.presentationTimeMs(timestampOf(FRAME_MS)) ?? 0;
  // 2 枚の表示時刻の中間より 1 ms だけ 1 枚目寄りの目標にする
  const targetMs = (firstMs + secondMs) / 2 - 1;
  const selection = buffer.selectNearest(targetMs, FRAME_MS / 2);
  assert.equal(selection.draw, 0, "近い方のフレームを選んでいない");
  assert.deepEqual(selection.dropped, []);
  // 続けて次の表示周期では 2 枚目を選ぶ
  const next = buffer.selectNearest(targetMs + FRAME_MS, FRAME_MS / 2);
  assert.equal(next.draw, 1);
});

// 60 fps のフレームが 60 Hz の同じ目標表示周期に入ったときも、1 tick に 1 枚ずつ出し、
// 2 枚を同じ tick に出さない
test("selectNearest: 同じ target に入った 2 枚は 1 tick に 1 枚ずつ出す", () => {
  const timeline = createSharedTimeline();
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  observeFrame(timeline, 0, 0);
  observeFrame(timeline, FRAME_MS / 2, 0);
  buffer.enqueue(0, timestampOf(0));
  buffer.enqueue(1, timestampOf(FRAME_MS / 2));
  const firstMs = buffer.presentationTimeMs(timestampOf(0)) ?? 0;
  const secondMs = buffer.presentationTimeMs(timestampOf(FRAME_MS / 2)) ?? 0;
  const targetMs = (firstMs + secondMs) / 2;
  const first = buffer.selectNearest(targetMs, FRAME_MS / 2);
  assert.isNotNull(first.draw);
  const second = buffer.selectNearest(targetMs + 1_000 / 60, FRAME_MS / 2);
  assert.isNotNull(second.draw);
  assert.notEqual(first.draw, second.draw, "同じフレームを 2 回出している");
});

// 許容幅の中でも、選ばれたフレームより前にあるフレームは提示できないため捨てる
test("selectNearest: 選ばなかった窓内のフレームを捨てる", () => {
  const frameMs = 1_000 / 60;
  const timeline = createSharedTimeline();
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  observeFrame(timeline, 0, 0);
  observeFrame(timeline, frameMs, 0);
  buffer.enqueue(0, timestampOf(0));
  buffer.enqueue(1, timestampOf(frameMs));
  const firstMs = buffer.presentationTimeMs(timestampOf(0)) ?? 0;
  const secondMs = buffer.presentationTimeMs(timestampOf(frameMs)) ?? 0;
  const toleranceMs = frameMs / 2;
  // 2 枚目から 6.67 ms 前を目標にする。1 枚目は 10 ms 遅れで maxLateMs (20 ms) 以内、
  // 許容幅 (8.33 ms) の外側。2 枚目が選ばれ、1 枚目は窓内だが古いため捨てられる
  const targetMs = secondMs - 6.67;
  assert.isBelow(firstMs, targetMs - toleranceMs);
  const selection = buffer.selectNearest(targetMs, toleranceMs);
  assert.equal(selection.draw, 1);
  assert.deepEqual(selection.dropped, [0]);
});

// 目標表示時刻と遅れてよい上限の不正値は受け付けない
test("selectNearest: 目標表示時刻と遅れの上限の不正値を拒否する", () => {
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, createTimeline());
  assert.throws(() => buffer.selectNearest(Number.NaN, 1), "targetMs");
  assert.throws(() => buffer.selectNearest(0, 1, Number.NaN), "maxLateMs");
  assert.throws(() => buffer.selectNearest(0, 1, -1), "maxLateMs");
});

// 遅れの境界: 20 ms 以内は遅れて描き、超えたら捨てる
test("selectNearest: 遅れが 20 ms 以内なら描き、超えたら捨てる", () => {
  const timeline = createSharedTimeline();
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  observeFrame(timeline, 0, 0);
  buffer.enqueue(0, timestampOf(0));
  const presentationMs = buffer.presentationTimeMs(timestampOf(0)) ?? 0;
  const within = buffer.selectNearest(presentationMs + 19.9, 1);
  assert.equal(within.draw, 0);
  assert.isTrue(within.drawLate);

  const timeline2 = createSharedTimeline();
  const buffer2 = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline2);
  buffer2.enqueue(0, timestampOf(0));
  const presentation2Ms = buffer2.presentationTimeMs(timestampOf(0)) ?? 0;
  const beyond = buffer2.selectNearest(presentation2Ms + 20.1, 1);
  assert.isNull(beyond.draw);
  assert.deepEqual(beyond.dropped, [0]);
});

// 30 秒の tick 列で、30 / 60 / 120 fps のフレームを、実際の tick のうち表示時刻に最も
// 近いものへ 1 回ずつ出す。tick には ±3 ms の揺れを与え、累積した表示時刻で参照する
test("selectNearest: 30 秒・複数の fps と表示周期・位相揺れでも近い vsync に出す", () => {
  const durationMs = 30_000;
  const jitters = [0, 3, -3];
  for (const fps of [30, 60, 120]) {
    for (const refreshHz of [60, 120]) {
      const frameMs = 1_000 / fps;
      const refreshMs = 1_000 / refreshHz;
      const frames = Math.floor(durationMs / frameMs);
      const timeline = createTimeline();
      timeline.setTargetLatencyMs(120);
      const buffer = new PlayoutBuffer<number>(frames, timeline);
      for (let index = 0; index < frames; index++) {
        const mediaMs = index * frameMs;
        timeline.observe("video", EPOCH_MS + LOCAL_ORIGIN_MS + mediaMs, timestampOf(mediaMs));
        buffer.enqueue(index, timestampOf(mediaMs));
      }
      // 30 秒分の tick を、±3 ms の揺れを与えて作る
      const ticks: number[] = [];
      for (let index = 0; index < Math.ceil((durationMs + 500) / refreshMs); index++) {
        ticks.push(LOCAL_ORIGIN_MS + index * refreshMs + (jitters[index % jitters.length] ?? 0));
      }
      const draws: { index: number; tickMs: number }[] = [];
      for (const tickMs of ticks) {
        const selection = buffer.selectNearest(tickMs, refreshMs / 2);
        if (selection.draw !== null) {
          draws.push({ index: selection.draw, tickMs });
        }
      }
      if (fps * 2 <= refreshHz) {
        // 表示周期に十分収まる fps では、すべてのフレームを 1 回ずつ出す
        assert.deepEqual(
          draws.map((draw) => draw.index),
          Array.from({ length: frames }, (_, index) => index),
          `${fps} fps / ${refreshHz} Hz でフレームを落とした`,
        );
      } else {
        // 表示周期と近い、または速い fps では、位相の揺れで表示周期に重なったフレームが
        // 間引かれる。順序は保ち、表示周期の回数程度は出す
        assert.isAbove(draws.length, frames * 0.5);
        for (let position = 1; position < draws.length; position++) {
          assert.isAbove(
            draws[position]?.index ?? 0,
            draws[position - 1]?.index ?? 0,
            `${fps} fps / ${refreshHz} Hz で順序が逆転した`,
          );
        }
      }
      // 各フレームの提示 tick が、その表示時刻に最も近い実際の tick であること
      for (const draw of draws) {
        const presentationMs = buffer.presentationTimeMs(timestampOf(draw.index * frameMs)) ?? 0;
        let nearestTickMs = ticks[0] ?? 0;
        for (const tickMs of ticks) {
          if (Math.abs(tickMs - presentationMs) < Math.abs(nearestTickMs - presentationMs)) {
            nearestTickMs = tickMs;
          }
        }
        assert.isAtMost(Math.abs(draw.tickMs - nearestTickMs), 1, `${fps} fps / ${refreshHz} Hz`);
      }
    }
  }
});

// 位相を変えた 60 Hz の tick 列で、30 fps のフレームをすべて 1 回ずつ出す
test("selectNearest: tick の位相が変わっても 30 fps のフレームを落とさない", () => {
  const refreshMs = 1_000 / 60;
  const frameMs = 1_000 / 30;
  for (const phaseMs of [0, 4, 8.33]) {
    const timeline = createTimeline();
    timeline.setTargetLatencyMs(0);
    const frames = 60;
    const buffer = new PlayoutBuffer<number>(frames, timeline);
    const draws: number[] = [];
    for (let index = 0; index < frames; index++) {
      const mediaMs = index * frameMs;
      const localMs = LOCAL_ORIGIN_MS + mediaMs;
      timeline.observe("video", EPOCH_MS + localMs, timestampOf(mediaMs));
      buffer.enqueue(index, timestampOf(mediaMs));
    }
    for (
      let tickMs = LOCAL_ORIGIN_MS + phaseMs;
      tickMs < LOCAL_ORIGIN_MS + frames * frameMs + 100;
      tickMs += refreshMs
    ) {
      const selection = buffer.selectNearest(tickMs, refreshMs / 2);
      if (selection.draw !== null) {
        draws.push(selection.draw);
      }
    }
    assert.deepEqual(
      draws,
      Array.from({ length: frames }, (_, index) => index),
      `位相 ${phaseMs} ms でフレームを落とした`,
    );
  }
});

// 目標表示時刻に合うフレームが無いときは、遅れが上限 (20 ms) 以内なら 1 枚だけ遅れて描く
// (表示を止めないための逃げ道)
test("selectNearest: 目標に合うフレームが無く、遅れが上限以内なら遅れて描く", () => {
  const timeline = createSharedTimeline();
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  observeFrame(timeline, 0, 0);
  observeFrame(timeline, FRAME_MS, 0);
  buffer.enqueue(0, timestampOf(0));
  buffer.enqueue(1, timestampOf(FRAME_MS));
  const secondMs = buffer.presentationTimeMs(timestampOf(FRAME_MS)) ?? 0;
  // 2 枚目の表示時刻を 3 ms 過ぎた目標にする。許容幅 1 ms には合わないが、遅れは 3 ms
  const selection = buffer.selectNearest(secondMs + 3, 1);
  assert.equal(selection.draw, 1);
  assert.isTrue(selection.drawLate, "遅れて描いたことを返していない");
  assert.deepEqual(selection.dropped, [0]);
});

// TIMESTAMP を持たないフレームは届いた順に 1 枚ずつ描く
test("selectNearest: TIMESTAMP の無いフレームは届いた順に 1 枚ずつ描く", () => {
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, createTimeline());
  buffer.enqueue(0, null);
  buffer.enqueue(1, null);
  buffer.enqueue(2, null);
  assert.deepEqual(drawAndDropped(buffer.selectNearest(0, 1)), { draw: 0, dropped: [] });
  assert.deepEqual(drawAndDropped(buffer.selectNearest(0, 1)), { draw: 1, dropped: [] });
  assert.deepEqual(drawAndDropped(buffer.selectNearest(0, 1)), { draw: 2, dropped: [] });
  assert.deepEqual(drawAndDropped(buffer.selectNearest(0, 1)), { draw: null, dropped: [] });
});

// 許容幅は負にできない (呼び出し側の取り違えを黙って受け入れない)
test("selectNearest: 負の許容幅は受け付けない", () => {
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, createTimeline());
  assert.throws(() => buffer.selectNearest(0, -1), "toleranceMs");
});

// 表示時刻は時間軸が決める。映像の表示の遅れは映像の揺らぎだけで決まる (音声の jitter
// buffer の遅延には引きずられない) ため、揺らぎ 0 のフレームは到着の順に描く
test("presentationTimeMs: 表示時刻は時間軸が決める", () => {
  // 音声は観測しない (同期の制御を働かせない)。基準の遅れは観測の時刻 (LOCAL_ORIGIN_MS) になる
  const timeline = createTimeline();
  observeFrame(timeline, 0, 0);
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  const delayMs = timeline.presentationDelayMs ?? 0;
  assert.closeTo(delayMs, LOCAL_ORIGIN_MS, TOLERANCE_MS, "映像は自分の揺らぎ (0 ms) だけ遅れる");
  buffer.enqueue(0, timestampOf(0));
  const presentationMs = buffer.presentationTimeMs(timestampOf(0)) ?? 0;
  // 表示時刻は performance.now() の軸で返る (基準の遅れは 0 ms、表示の遅れは 0 ms)
  assert.closeTo(presentationMs, LOCAL_ORIGIN_MS, TOLERANCE_MS);
  // 時間軸が決めた表示時刻 (performance.now() の軸) の前は描かず、目標に選ぶと描く
  assert.deepEqual(drawAndDropped(buffer.selectNearest(presentationMs - 1, 0)), {
    draw: null,
    dropped: [],
  });
  const selection = buffer.selectNearest(presentationMs, 0);
  assert.equal(selection.draw, 0);
  assert.closeTo(selection.drawPresentationMs ?? 0, presentationMs, TOLERANCE_MS);
  assert.equal(selection.drawPresentationMs, buffer.presentationTimeMs(timestampOf(0)));
});

// ============================================================================
// キューの上限と clear
// ============================================================================

// キューの上限を超えたら古い方から捨てる
test("enqueue: キューの上限を超えたら古い方から返す", () => {
  const buffer = new PlayoutBuffer<string>(2, createTimeline());
  assert.deepEqual(buffer.enqueue("a", null), []);
  assert.deepEqual(buffer.enqueue("b", null), []);
  assert.deepEqual(buffer.enqueue("c", null), ["a"]);
  assert.equal(buffer.size, 2);
  assert.deepEqual(buffer.clear(), ["b", "c"]);
  assert.equal(buffer.size, 0);
});

// ============================================================================
// 再生遅延
// ============================================================================

// 揺らぎが増えたら直ちに追従する (共有の時間軸の再生遅延を返す)
test("playoutDelayMs: 揺らぎが増えたら直ちに上げる", () => {
  // 音声は観測しない (同期の制御を働かせない)
  const timeline = createTimeline();
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  // 揺らぎ 0 のフレームを 1 秒分観測し、キューは空にする
  for (let index = 0; index < 30; index++) {
    observeFrame(timeline, index * FRAME_MS, 0);
    buffer.clear();
  }
  assert.closeTo(buffer.playoutDelayMs() ?? -1, 0, TOLERANCE_MS);
  // 100 ms 遅れたフレームが 2 枚 (窓の p95 に入る) 届くと直ちに 100 ms にする
  observeFrame(timeline, 30 * FRAME_MS, 100);
  observeFrame(timeline, 31 * FRAME_MS, 100);
  assert.closeTo(buffer.playoutDelayMs() ?? 0, 100, TOLERANCE_MS);
});

// 表示時刻の後に届くフレームを 1 秒に 1 枚までにするため、再生遅延の目標にする揺らぎの
// 百分位を配信 fps から決める (30 fps で約 96.7%、120 fps で約 99.2%、下限は 95%)。
// 2% のフレームが 30 ms 遅れる経路では、30 fps (1 秒に 0.6 枚) は遅れを許して再生遅延を
// 上げず、120 fps (1 秒に 2.4 枚) は遅れを吸収する。音声の下限は外して映像の遅れだけを見る
test("playoutDelayMs: 配信 fps から百分位を決める", () => {
  for (const frameMs of [1_000 / 30, 1_000 / 120]) {
    const timeline = createTimeline();
    const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
    let jitterMs = 0;
    for (let index = 0; index < 1_000; index++) {
      const late = index % 100 === 17 || index % 100 === 67;
      // 復号は順に行うため、復号の出力は前のフレームより早くならない
      jitterMs = Math.max(jitterMs - frameMs, late ? 30 : 0);
      observeFrame(timeline, index * frameMs, jitterMs);
      buffer.clear();
    }
    // 30 fps は 1 秒に 0.6 枚しか遅れないため吸収せず、120 fps は 2.4 枚あるため吸収する
    const expectedMs = frameMs === 1_000 / 30 ? 0 : 30;
    assert.closeTo(buffer.playoutDelayMs() ?? 0, expectedMs, TOLERANCE_MS);
  }
});

// 上限 (500 ms) を超える揺らぎは再生遅延では吸収できないため、再生遅延の目標に使わない。
// 使うと再生遅延が上限に張り付き、常に大きく遅れて表示することになる
test("playoutDelayMs: 上限を超える揺らぎは再生遅延に使わない", () => {
  const timeline = createTimeline();
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  let jitterMs = 0;
  for (let index = 0; index < 60; index++) {
    // 2 枚に 1 枚が 900 ms 遅れる (復号は順に行うため、到着は前のフレームより早くならない)
    jitterMs = Math.max(jitterMs - FRAME_MS, index % 2 === 1 ? 900 : 0);
    observeFrame(timeline, index * FRAME_MS, jitterMs);
    buffer.clear();
  }
  assert.isAtMost(buffer.playoutDelayMs() ?? Infinity, MAX_PLAYOUT_DELAY_MS);
  assert.isBelow(buffer.playoutDelayMs() ?? Infinity, 900);
});

// 表示待ちのキューには上限があるため、フレーム間隔が短いほど長く待てない。
// 再生遅延は (上限 - 余裕) 枚分のフレーム間隔までに抑える
test("playoutDelayMs: キューの上限を超えない長さに抑える", () => {
  const frameMs = 1_000 / 120;
  const timeline = createTimeline();
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  let jitterMs = 0;
  for (let index = 0; index < 240; index++) {
    // 2 枚に 1 枚が 100 ms 遅れる。窓の p95 が 100 ms になるが、キューが吸収できる長さは
    // 8.33 ms × 20 枚 = 166.7 ms であり、遅れは上限に収まる
    // 復号の出力の順を保ち、次の観測で壁時計を巻き戻さない。
    jitterMs = Math.max(jitterMs - frameMs, index % 2 === 0 ? 0 : 100);
    observeFrame(timeline, index * frameMs, jitterMs);
    buffer.clear();
  }
  assert.closeTo(buffer.playoutDelayMs() ?? 0, 100, TOLERANCE_MS);
});

// 購読の開始では relay の cache から古いフレームが実時間より速く届いて live に追いつく。
// これは経路の揺らぎではないため、再生遅延の目標に使わない
test("playoutDelayMs: 購読の開始にまとめて届いた古いフレームを再生遅延に使わない", () => {
  const timeline = createTimeline();
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  // Group の先頭から 20 枚 (約 0.67 秒前から現在まで) が、同じ時刻にまとめて届く
  const burstJitterMs = 20 * FRAME_MS;
  for (let index = 0; index < 20; index++) {
    observeFrame(timeline, index * FRAME_MS, burstJitterMs);
    buffer.enqueue(index, timestampOf(index * FRAME_MS));
  }
  // 表示時刻を過ぎたフレーム (フレーム 18 まで) を捨てて最新を描く。表示時刻は
  // 基準の遅れ (バーストの遅れ) + 再生遅延 0 ms + メディア時刻である
  const lastPresentationMs = buffer.presentationTimeMs(timestampOf(19 * FRAME_MS)) ?? 0;
  const selection = buffer.selectNearest(lastPresentationMs, 0);
  assert.equal(selection.draw, 19);
  assert.equal(selection.dropped.length, 19);
  // 以降は揺らぎ無しで届く
  for (let index = 20; index < 80; index++) {
    observeFrame(timeline, index * FRAME_MS, 0);
    buffer.clear();
  }
  assert.closeTo(buffer.playoutDelayMs() ?? -1, 0, TOLERANCE_MS);
});

/**
 * 購読を始めたときの、復号の出力の時刻と TIMESTAMP の列 (実測)
 *
 * 2026-09-25 に配備 relay (prewarm 有効) で dummy の映像 (30 fps、2 秒の Group) を購読した
 * ときの最初の 90 枚。[最初のフレームからの受信側の経過 (ms), 最初のフレームからのメディア
 * 時刻 (ms)] の組である。relay は cache から Group の先頭以降を送り、最初のフレームは
 * TIMESTAMP から `JOIN_FIRST_OFFSET_MS` 遅れて届いた。以降は実時間の約 2 倍の速さで届き
 * (届く間隔の多くはフレーム間隔の半分以上ある)、55 枚目 (約 0.89 秒後) で live に追いついた
 * (遅れ約 57 ms)。その後は live で、経路の揺らぎは約 20 ms 以内である
 */
const JOIN_CATCH_UP_ARRIVALS: readonly (readonly [number, number])[] = [
  [0, 0],
  [0.8, 16.9],
  [1.5, 47.4],
  [2.1, 80.3],
  [5.1, 112.9],
  [5.1, 147.8],
  [5.1, 187.8],
  [30, 217.2],
  [46.4, 255.3],
  [65.8, 286.3],
  [84, 318.4],
  [102, 347.3],
  [113.9, 383],
  [121.8, 412.9],
  [154.9, 448.5],
  [156.5, 489.4],
  [202, 512.6],
  [203.6, 546.2],
  [233.9, 580.3],
  [240.4, 621.4],
  [276.6, 654.2],
  [279.5, 687.2],
  [304.7, 721.1],
  [323, 748.1],
  [324.6, 788.6],
  [353.6, 819.6],
  [370.7, 854.6],
  [388.7, 886.2],
  [404.9, 918.6],
  [440.2, 954.3],
  [442, 979.1],
  [479.7, 1022.4],
  [484.5, 1054.4],
  [522.4, 1079.5],
  [528.9, 1112.3],
  [561, 1156],
  [563.4, 1185.7],
  [595.8, 1219.6],
  [599.6, 1253.3],
  [640.1, 1287.3],
  [641.9, 1321.4],
  [681.7, 1346.2],
  [683.5, 1387.8],
  [718.9, 1412.8],
  [722.9, 1450.5],
  [734.9, 1487.9],
  [754.7, 1519.5],
  [772.7, 1554.8],
  [790.6, 1581.8],
  [796.4, 1621.5],
  [814.3, 1653],
  [836.6, 1679.5],
  [842.6, 1721.8],
  [856.6, 1746],
  [888.9, 1788.4],
  [918.9, 1812.8],
  [960.1, 1853.5],
  [982.7, 1887.5],
  [1015, 1919.7],
  [1039.9, 1946],
  [1074.2, 1984.7],
  [1121.5, 2012.8],
  [1154.6, 2046.1],
  [1192.6, 2087.8],
  [1222.8, 2119.4],
  [1248.5, 2154.4],
  [1276.3, 2179.6],
  [1309.6, 2219],
  [1340.1, 2246.4],
  [1374.6, 2279.6],
  [1404.8, 2313],
  [1445.3, 2355.2],
  [1473.3, 2379.6],
  [1518.6, 2420.9],
  [1546.5, 2452.8],
  [1582.6, 2487.8],
  [1608.8, 2512.8],
  [1634.7, 2546.1],
  [1675.2, 2582.4],
  [1726.7, 2621.5],
  [1740, 2646.3],
  [1776.5, 2679.6],
  [1818.7, 2718.1],
  [1845.2, 2753.1],
  [1886.9, 2788.1],
  [1905.1, 2814.8],
  [1953.6, 2855.2],
  [1970.2, 2879.7],
  [2018.9, 2920.2],
  [2045.1, 2946.2],
];

/** 実測の列の最初のフレームの、TIMESTAMP から復号の出力までの遅れ (ms) */
const JOIN_FIRST_OFFSET_MS = 957.1;

/** 実測の列を時間軸へ観測させ、キューへ積む。返り値は最後のフレームの観測の時刻と番号 */
function enqueueJoinCatchUp(
  buffer: PlayoutBuffer<number>,
  timeline: PlayoutTimeline,
): { localMs: number; index: number } {
  let last = { localMs: LOCAL_ORIGIN_MS, index: -1 };
  JOIN_CATCH_UP_ARRIVALS.forEach(([arrivalMs, mediaMs], index) => {
    // 最初のフレームは TIMESTAMP から JOIN_FIRST_OFFSET_MS 遅れて復号の出力へ出る
    const localMs = LOCAL_ORIGIN_MS + JOIN_FIRST_OFFSET_MS + arrivalMs;
    observeFrame(timeline, mediaMs, localMs - LOCAL_ORIGIN_MS - mediaMs);
    buffer.enqueue(index, timestampOf(mediaMs));
    buffer.clear();
    last = { localMs, index };
  });
  // 観測の時刻 (localMs) は「復号の出力の時刻 - メディア時刻」を含む
  return last;
}

// 購読の開始では、relay の cache から古いフレームが実時間より速く届いて live に追いつく。
// 追いつく途中のフレームの遅れは経路の揺らぎではない。まとまって届いたとみなせない間隔
// (フレーム間隔の半分以上) で届くものも、再生遅延の目標に使わない。使うと再生遅延が
// 数百 ms になり、本来待つ必要のない live の表示まで遅れる
test("playoutDelayMs: 購読の開始に cache から追いつく途中のフレームの遅れを再生遅延に使わない", () => {
  const timeline = createTimeline();
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  enqueueJoinCatchUp(buffer, timeline);
  // live の揺らぎ (約 20 ms) 程度に収まる。追いつく途中の遅れを学習すると 400 ms を超える
  assert.isBelow(buffer.playoutDelayMs() ?? Infinity, 50);
});

// 別の publisher への切り替えなどで TIMESTAMP が飛ぶと基準を取り直す。取り直した後も、
// cache から追いつく途中のフレームの遅れは再生遅延に使わない
test("playoutDelayMs: 基準を取り直した後も cache から追いつく途中のフレームの遅れを使わない", () => {
  const timeline = createTimeline();
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  // 1 時間前の TIMESTAMP のフレームが、実時間より速く届いて live に追いつく (cache の再生)
  const hourMs = 3_600_000;
  for (let index = 0; index < 60; index++) {
    const mediaMs = index * FRAME_MS;
    const localMs = LOCAL_ORIGIN_MS + mediaMs + 500;
    observeFrame(timeline, mediaMs - hourMs, localMs - LOCAL_ORIGIN_MS - (mediaMs - hourMs));
    buffer.clear();
  }
  assert.isAtLeast(PLAYOUT_DISCONTINUITY_MS, 2_000);
  // TIMESTAMP が 1 時間進んだフレームが届き、基準を取り直す。取り直した後の遅れ (500 ms) を
  // 学習しない (追いつく途中のフレームの遅れは経路の揺らぎではない)
  for (let index = 0; index < 60; index++) {
    const mediaMs = 2_000 + index * FRAME_MS;
    const localMs = LOCAL_ORIGIN_MS + mediaMs + 500;
    observeFrame(timeline, mediaMs, localMs - LOCAL_ORIGIN_MS - mediaMs);
    buffer.clear();
  }
  assert.isBelow(buffer.playoutDelayMs() ?? Infinity, 50);
});

// 追いついた後の経路の遅延の跳ねは、従来どおり再生遅延に使う
test("playoutDelayMs: cache から追いついた後の経路の遅延の跳ねは再生遅延に使う", () => {
  const timeline = createTimeline();
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  const last = enqueueJoinCatchUp(buffer, timeline);
  const lastMediaMs = JOIN_CATCH_UP_ARRIVALS[JOIN_CATCH_UP_ARRIVALS.length - 1]?.[1] ?? 0;
  // 以降は 30 枚に 3 枚が 100 ms 遅れる (復号は順に行うため、出力は前のフレームより早くならない)
  let jitterMs = last.localMs - LOCAL_ORIGIN_MS - lastMediaMs;
  for (let step = 1; step <= 90; step++) {
    const late = step % 30 === 10 || step % 30 === 20 || step % 30 === 25;
    jitterMs = Math.max(jitterMs - FRAME_MS, late ? 100 : 0);
    observeFrame(timeline, lastMediaMs + step * FRAME_MS, jitterMs);
    buffer.clear();
  }
  assert.isAtLeast(buffer.playoutDelayMs() ?? 0, 90);
});

// ============================================================================
// TIMESTAMP の飛び
// ============================================================================

// TIMESTAMP が大きく戻ると (publisher の時計の変更や別の publisher への切り替え)、以降の
// フレームがすべて遅れて見え、再生遅延が上限に張り付く。時間軸が基準を取り直し、積んで
// いたフレームは届いた順に描く
test("enqueue: TIMESTAMP が大きく戻ったら基準を取り直す", () => {
  const timeline = createTimeline();
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  observeFrame(timeline, 0, 0);
  observeFrame(timeline, FRAME_MS, 0);
  buffer.enqueue(0, timestampOf(0));
  buffer.enqueue(1, timestampOf(FRAME_MS));
  // 復号出力の時計は、直前の observeFrame と同じ performance.now() の原点から進める。
  const nowMs = LOCAL_ORIGIN_MS + 2 * FRAME_MS;
  // 1 時間前の TIMESTAMP のフレームが、フレーム 2 の時刻に復号の出力へ出る (基準を取り直す)
  timeline.observe("video", epochOf(nowMs), timestampOf(2 * FRAME_MS - 3_600_000));
  buffer.enqueue(2, timestampOf(2 * FRAME_MS - 3_600_000));
  // 取り直した後の表示時刻は、新しい基準 (観測の時刻 - TIMESTAMP) で決まる。この基準は
  // 飛びの前のフレームの TIMESTAMP を大きく過去にするため、積んでいたフレームの表示時刻は
  // 未来へ進み、新しく届いたフレームの表示時刻 (nowMs) より後になる
  // 取り直した後の表示時刻は、新しい基準 (観測の時刻 - TIMESTAMP) で決まる
  assert.closeTo(
    buffer.presentationTimeMs(timestampOf(2 * FRAME_MS - 3_600_000)) ?? 0,
    nowMs,
    TOLERANCE_MS,
  );
  // 取り直す前に積んでいたフレームは新しい基準では表示時刻を決められないため、
  // 届いた順に 1 枚ずつ描く (取り直し前の PlayoutBuffer の扱いと同じ)
  assert.deepEqual(buffer.selectNearest(nowMs, 0), {
    draw: 0,
    dropped: [],
    drawPresentationMs: null,
    drawLate: false,
  });
  assert.deepEqual(buffer.selectNearest(nowMs, 0), {
    draw: 1,
    dropped: [],
    drawPresentationMs: null,
    drawLate: false,
  });
  // 取り直した後のフレームは、新しい基準の表示時刻を過ぎたら描く
  const jumpedMediaMs = 2 * FRAME_MS - 3_600_000;
  const jumpedPresentationMs = buffer.presentationTimeMs(timestampOf(jumpedMediaMs)) ?? 0;
  const selection = buffer.selectNearest(jumpedPresentationMs, TOLERANCE_MS);
  assert.equal(selection.draw, 2, "表示時刻を過ぎた新しいフレームを描くこと");
  assert.deepEqual(selection.dropped, []);
});

// TIMESTAMP が大きく進むと、フレームが先の時刻で待ち続ける。基準を取り直す
test("enqueue: TIMESTAMP が大きく進んだら基準を取り直す", () => {
  const timeline = createTimeline();
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  observeFrame(timeline, 0, 0);
  buffer.enqueue(0, timestampOf(0));
  const nowMs = LOCAL_ORIGIN_MS + FRAME_MS;
  timeline.observe("video", epochOf(nowMs), timestampOf(FRAME_MS + 3_600_000));
  buffer.enqueue(1, timestampOf(FRAME_MS + 3_600_000));
  // 取り直した後の表示時刻は nowMs 以降になる (飛びの前の値ではない)
  assert.closeTo(
    buffer.presentationTimeMs(timestampOf(FRAME_MS + 3_600_000)) ?? 0,
    nowMs,
    TOLERANCE_MS,
  );
  // 取り直した後の表示時刻 (観測の時刻) を過ぎたら描ける
  const jumpedMediaMs = FRAME_MS + 3_600_000;
  const selection = buffer.selectNearest(
    selectionTimeOf(timeline, jumpedMediaMs) + TOLERANCE_MS,
    0,
  );
  assert.isNotNull(selection.draw, "表示時刻を過ぎたフレームを描くこと");
});

// ============================================================================
// 揺らぎの吸収
// ============================================================================

// 30 fps で 3 枚に 1 枚が 40 ms 遅れて届く。到着のタイミングのまま描くと表示間隔が
// 揺れるが、再生遅延 40 ms で TIMESTAMP の間隔どおりに描く (1 ms の選択の刻みの誤差のみ)
test("selectNearest: 揺らぎのある到着でも表示間隔が半分にならない", () => {
  // 音声の下限を外し、映像の揺らぎ (40 ms) がそのまま再生遅延になるようにする
  const timeline = createTimeline();
  const buffer = new PlayoutBuffer<number>(JITTER_BUFFER_MAX_QUEUED_FRAMES, timeline);
  const frames = 30 * 5;
  const arrivals: { localMs: number; index: number }[] = [];
  let jitterMs = 0;
  for (let index = 0; index < frames; index++) {
    // 復号は順に行うため、復号の出力は前のフレームより早くならない
    jitterMs = Math.max(jitterMs - FRAME_MS, index % 3 === 2 ? 40 : 0);
    arrivals.push({ localMs: LOCAL_ORIGIN_MS + index * FRAME_MS + jitterMs, index });
  }
  const draws: { localMs: number; index: number }[] = [];
  const dropped: number[] = [];
  let next = 0;
  for (let nowMs = 0; nowMs < frames * FRAME_MS + 100; nowMs++) {
    while (next < arrivals.length && (arrivals[next]?.localMs ?? Infinity) <= nowMs) {
      const arrival = arrivals[next];
      if (arrival !== undefined) {
        const mediaMs = arrival.index * FRAME_MS;
        observeFrame(timeline, mediaMs, arrival.localMs - LOCAL_ORIGIN_MS - mediaMs);
        buffer.enqueue(arrival.index, timestampOf(mediaMs));
      }
      next++;
    }
    const selection = buffer.selectNearest(nowMs, FRAME_MS / 4);
    dropped.push(...selection.dropped);
    if (selection.draw !== null) {
      draws.push({ localMs: nowMs, index: selection.draw });
    }
  }
  // 最初の 1 秒 (揺らぎを覚えるまで) を除いて、表示間隔は 1 フレームの近傍で、捨てない。
  // 1 ms ごとの選択と許容幅 (FRAME_MS / 4) により、間隔は前後に揺れ得る
  const steady = draws.filter((draw) => draw.index >= 30);
  assert.isAbove(steady.length, 30 * 3);
  for (let position = 1; position < steady.length; position++) {
    const interval = (steady[position]?.localMs ?? 0) - (steady[position - 1]?.localMs ?? 0);
    // 表示間隔が半分 (FRAME_MS / 2) になっていないこと。1 ms ごとの選択と許容幅
    // (FRAME_MS / 4) により、間隔は前後に揺れ得る
    assert.isAtLeast(interval, FRAME_MS - 9);
    assert.isAtMost(interval, FRAME_MS + 9);
  }
  assert.deepEqual(
    dropped.filter((index) => index >= 30),
    [],
  );
  assert.closeTo(buffer.playoutDelayMs() ?? 0, 40, TOLERANCE_MS);
});
