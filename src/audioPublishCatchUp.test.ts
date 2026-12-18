/**
 * AudioPublishCatchUp の単体テスト
 *
 * 「配信側が足した遅れ」の観測と、遅れたときに古いフレームを捨てて live へ追いつく判定を
 * 固定する。値は実装に合わせて書くのではなく、実測 (実リレーへ同じページから配信と購読を
 * 行い、メインスレッドを 1 秒止めると、符号化の遅れが 10 ms から 910 ms へ伸び、負荷を
 * やめて 10 秒たっても戻らなかった) と同じ形の入力列を作って確かめる。
 *
 * 時刻は呼び出し側が渡すため、実時間を使わずに「健全な状態」「キューが伸びた状態」を
 * そのまま作れる。ブラウザ API は使わない。
 *
 * 入力列は、エンコーダーが読まれた順に 1 フレームずつ処理する FIFO として組み立てる。
 * 実測では、遅れが 910 ms になった後も出力の速さは実時間と同じままで、負荷をやめても
 * キューがはけなかった。そのため、キューが伸びたあとは捨てない限り戻らない。
 */

import { test, assert } from "vite-plus/test";
import {
  AUDIO_PUBLISH_CATCH_UP_GROWTH_MS,
  AUDIO_PUBLISH_CATCH_UP_MIN_MS,
  AUDIO_PUBLISH_CATCH_UP_READ_LAG_LIMIT_MS,
  AudioPublishCatchUp,
} from "./audioPublishCatchUp";

/** 音声の 1 フレームの長さ (マイクロ秒)。opus のパケットと同じ 20 ms にする */
const FRAME_MICROS = 20_000;

/** フレームの間隔 (ミリ秒) */
const FRAME_INTERVAL_MS = 20;

/**
 * 健全な状態の「読み出しの遅れ」(マイクロ秒)
 *
 * `AudioTimestampClock` の補正は、読み出した壁時計と `AudioData.timestamp` の差の最小値へ
 * 合わせるため、健全なときの「読み出した壁時計 - (timestamp + 補正)」はほぼ 0 になる。
 * 実測でも 0.7 ms だった
 */
const HEALTHY_READ_DELAY_MICROS = 0;

/** 壁時計の原点 (Unix epoch マイクロ秒)。実時間と同じ桁にする */
const WALL_CLOCK_EPOCH_MICROS = 1_800_000_000_000_000;

/** TIMESTAMP に足す補正 (マイクロ秒)。読み出しの遅れの床であり、音声の時計とのずれ */
const APPLIED_OFFSET_MICROS = 1_000_000_000;

/** 1 フレームの読み出しと符号化の結果 */
interface Step {
  /** 符号化したか */
  readonly encode: boolean;
  /** 読み出した時刻 (ミリ秒) */
  readonly nowMs: number;
  /** 読み出したフレームの timestamp (マイクロ秒) */
  readonly timestampMicros: number;
}

/** 符号化したフレームと捨てたフレームに分ける */
function split(steps: readonly Step[]): { encoded: Step[]; dropped: Step[] } {
  return {
    encoded: steps.filter((step) => step.encode),
    dropped: steps.filter((step) => !step.encode),
  };
}

/** 読み出すフレーム 1 つ分の入力 */
interface FrameInput {
  /** 読み出した時刻 (ミリ秒) */
  readonly readAtMs: number;
  /** 読み出しの遅れ (ミリ秒)。撮ってから読むまでの時間 - 健全時の時間 */
  readonly readDelayMs: number;
}

/**
 * 一定の間隔で読み続ける入力列を作る
 *
 * @param startMs - 最初に読む時刻 (ミリ秒)
 * @param frames - フレーム数
 * @param readDelayMs - 読み出しの遅れ (ミリ秒)。既定は健全な状態 (0)
 */
function steadyFrames(startMs: number, frames: number, readDelayMs = 0): FrameInput[] {
  const inputs: FrameInput[] = [];
  for (let index = 0; index < frames; index++) {
    inputs.push({ readAtMs: startMs + index * FRAME_INTERVAL_MS, readDelayMs });
  }
  return inputs;
}

/**
 * メインスレッドが一定の時間止まり、その間に届いたフレームを止まった後にまとめて読む入力列
 * を作る (実測した形そのもの)
 *
 * 止まっている間は `MediaStreamTrackProcessor` のキューにフレームが溜まり、止まった後に
 * 素早く読み出される。読み出しの遅れは、止まった長さぶんだけ大きくなる。
 */
function stalledFrames(options: {
  startMs: number;
  beforeFrames: number;
  stallMs: number;
  afterFrames: number;
}): FrameInput[] {
  const inputs = steadyFrames(options.startMs, options.beforeFrames);
  const lastReadAtMs = options.startMs + (options.beforeFrames - 1) * FRAME_INTERVAL_MS;
  const stallEndMs = lastReadAtMs + FRAME_INTERVAL_MS + options.stallMs;
  const stalledCount = Math.floor(options.stallMs / FRAME_INTERVAL_MS);
  // 止まった後に、溜まった分を 1 ms ごとに読む (読み出しは符号化より速い)
  for (let index = 0; index < stalledCount; index++) {
    const capturedAtMs = lastReadAtMs + FRAME_INTERVAL_MS + index * FRAME_INTERVAL_MS;
    const readAtMs = stallEndMs + index;
    inputs.push({ readAtMs, readDelayMs: readAtMs - capturedAtMs });
  }
  // 読み出しが追いついたら、また一定の間隔で読む
  const caughtUpAtMs = stallEndMs + stalledCount;
  for (let index = 0; index < options.afterFrames; index++) {
    inputs.push({ readAtMs: caughtUpAtMs + index * FRAME_INTERVAL_MS, readDelayMs: 0 });
  }
  return inputs;
}

/** エンコーダーの速さ。実測した 2 つの状態 (健全・キューが伸びた) を作る */
interface EncoderSpeed {
  /**
   * 読み出してから出力が返るまでの遅れ (ミリ秒)。キューが空でもかかる時間であり、
   * 環境 (runner の速さ) で決まる。実測では 10 ms だった
   */
  readonly latencyMs?: number;
  /**
   * 1 フレームの符号化にかかる時間 (ミリ秒)。フレームの間隔より大きければ、キューが
   * 実時間に追いつかず伸び続ける (実測: 遅れが 910 ms になった後、負荷をやめても
   * 戻らなかった)
   */
  readonly drainMsPerFrame?: number;
}

/**
 * 入力列を流す装置
 *
 * 符号化のキューは位相 (健全・キューが伸びた・はけた) をまたいで続くため、装置として
 * 1 つ持ち、`feed()` を繰り返し呼ぶ。判定するのは本物の `AudioPublishCatchUp` であり、
 * この装置は「いつ読み出し、いつ出力が返るか」という環境の側だけを作る。
 */
class AudioFrameStream {
  // 符号化のキュー。読まれた順に並ぶ
  private readonly queue: { timestampMicros: number; outputAtMs: number }[] = [];
  private lastOutputAtMs = Number.NEGATIVE_INFINITY;

  constructor(private readonly catchUp: AudioPublishCatchUp) {}

  /**
   * @param inputs - 読み出すフレームの入力列
   * @param speed - エンコーダーの速さ (省略すると実時間にちょうど追いつく速さ)
   */
  feed(inputs: readonly FrameInput[], speed: EncoderSpeed = {}): Step[] {
    const latencyMs = speed.latencyMs ?? 0;
    const drainMsPerFrame = speed.drainMsPerFrame ?? FRAME_INTERVAL_MS;
    const steps: Step[] = [];
    for (const input of inputs) {
      // 出力は次のフレームを読む前に返る (FIFO)
      while ((this.queue[0]?.outputAtMs ?? Number.POSITIVE_INFINITY) <= input.readAtMs) {
        const frame = this.queue.shift();
        if (frame === undefined) {
          break;
        }
        this.catchUp.recordEncodedChunk({
          timestampMicros: frame.timestampMicros,
          durationMicros: FRAME_MICROS,
          nowMs: frame.outputAtMs,
        });
      }

      // 読み出した壁時計 (Unix epoch マイクロ秒) は実時間どおりに進む。補正は
      // 「読み出した壁時計 - AudioData.timestamp」の床であり、実測と同じく一定にする
      const readWallClockMicros = WALL_CLOCK_EPOCH_MICROS + Math.round(input.readAtMs * 1_000);
      // フレームの timestamp は、読み出した壁時計から補正・健全時の読み出しの遅れ・
      // このフレームの読み出しの遅れを引いた値になる
      const timestampMicros =
        readWallClockMicros -
        APPLIED_OFFSET_MICROS -
        HEALTHY_READ_DELAY_MICROS -
        Math.round(input.readDelayMs * 1_000);
      const encode = this.catchUp.evaluate({
        timestampMicros,
        generation: 0,
        readWallClockMicros: BigInt(readWallClockMicros),
        appliedOffsetMicros: BigInt(APPLIED_OFFSET_MICROS),
        durationMicros: FRAME_MICROS,
        nowMs: input.readAtMs,
      });
      steps.push({ encode, nowMs: input.readAtMs, timestampMicros });
      if (encode) {
        const outputAtMs = Math.max(
          input.readAtMs + latencyMs,
          this.lastOutputAtMs + drainMsPerFrame,
        );
        this.lastOutputAtMs = outputAtMs;
        this.queue.push({ timestampMicros, outputAtMs });
      }
    }
    return steps;
  }
}

test("AudioPublishCatchUp: 読み出しも符号化も遅れていないフレームは捨てない", () => {
  // 実測した定常状態 (読み出しの遅れ 0.7 ms、符号化は実時間に追いついている) では捨てない
  const catchUp = new AudioPublishCatchUp();
  const stream = new AudioFrameStream(catchUp);
  const steps = stream.feed(steadyFrames(1_000, 50));
  assert.strictEqual(split(steps).dropped.length, 0, "健全な状態でフレームを捨てた");
  const stats = catchUp.snapshot();
  assert.strictEqual(stats.droppedFrames, 0, "健全な状態で捨てた数が 0 でない");
  assert.strictEqual(stats.droppedMs, 0, "健全な状態で捨てた長さが 0 でない");
  assert.isFalse(stats.catchingUp, "健全な状態で追いつき中になっている");
  assert.strictEqual(stats.catchUpStarts, 0, "健全な状態で追いつきを始めている");
  // 最後の 1 フレームはまだ出力が返っていない (次のフレームを読む前に返る)
  assert.isAtMost(stats.pendingFrames, 1, "健全な状態でキューにフレームが溜まっている");
  assert.strictEqual(stats.lagMs, 0, "健全な状態で遅れがある");
  assert.strictEqual(stats.floorMs, 0, "健全時の遅れ (床) が違う");
});

test("AudioPublishCatchUp: 符号化のキューが伸びたら捨て始め、はけてきたらやめる", () => {
  const catchUp = new AudioPublishCatchUp();
  const stream = new AudioFrameStream(catchUp);
  // 健全な状態で床を作る
  stream.feed(steadyFrames(1_000, 20));
  assert.strictEqual(catchUp.snapshot().floorMs, 0, "床が作れていない");

  // 符号化が実時間に追いつかなくなり、キューが伸びる (1 フレーム 30 ms かかる)。
  // キューに溜まった音声が上限 (60 ms) を超えると、1 フレームを符号化した後に捨て始める
  const backlog = stream.feed(steadyFrames(2_000, 60), { drainMsPerFrame: 30 });
  const backlogSplit = split(backlog);
  assert.isAbove(backlogSplit.dropped.length, 0, "キューが伸びているのに捨てていない");
  const during = catchUp.snapshot();
  assert.isAtLeast(during.catchUpStarts, 1, "追いつきを始めていない");
  assert.isAbove(during.droppedFrames, 0, "捨てた数が増えていない");
  assert.isAbove(during.droppedMs, 0, "捨てた長さが増えていない");
  // 遅れは上限 (60 ms) の近くで止まる (実測の 910 ms のように伸び続けない)。キューが
  // 単独で上限を超えた状態が `AUDIO_PUBLISH_CATCH_UP_QUEUE_CONFIRM_FRAMES` (2 フレーム)
  // 続くと始め、その間にキューが伸びた分までで止まる
  assert.isAtMost(
    during.maxLagMs ?? Number.POSITIVE_INFINITY,
    AUDIO_PUBLISH_CATCH_UP_MIN_MS + FRAME_INTERVAL_MS,
    "遅れが上限を超えて伸び続けている",
  );

  // 符号化が実時間より速くなると、キューがはけて遅れが下がり、捨てるのをやめる
  const recovered = stream.feed(steadyFrames(10_000, 30), { drainMsPerFrame: 5 });
  assert.strictEqual(split(recovered.slice(-10)).dropped.length, 0, "はけたのに捨て続けている");
  const after = catchUp.snapshot();
  assert.isFalse(after.catchingUp, "はけたのに追いつき中になっている");
  // 最後の 1 フレームはまだ出力が返っていない (次のフレームを読む前に返る)
  assert.isAtMost(after.pendingFrames, 1, "はけたのにキューにフレームが残っている");
});

test("AudioPublishCatchUp: メインスレッドが止まって溜まったフレームをまとめて読んだときも追いつく", () => {
  // 実測した形そのもの。1 秒止まると、符号化の遅れは 910 ms へ伸びる
  const catchUp = new AudioPublishCatchUp();
  const stream = new AudioFrameStream(catchUp);
  const steps = stream.feed(
    stalledFrames({
      startMs: 1_000,
      beforeFrames: 20,
      stallMs: 1_000,
      afterFrames: 40,
    }),
  );
  const stats = catchUp.snapshot();
  assert.isAbove(stats.droppedFrames, 0, "溜まったフレームを捨てていない");
  assert.isFalse(stats.catchingUp, "停止の後も追いつき中が続いている");
  // 停止の間に溜まった 50 フレームのうち、遅れが上限を超えた分だけを捨て、最後は読み出しに
  // 追いついて符号化を再開している
  const tail = steps.slice(-20);
  assert.strictEqual(split(tail).dropped.length, 0, "追いついた後も捨てている");
  assert.isBelow(stats.pendingMs, 60, "追いついた後にキューへ音声が残っている");
  // 捨てた長さは、止まった長さ (1 秒) を超えない (溜まった分だけを捨てている)
  assert.isAtMost(stats.droppedMs, 1_000, "止まった長さより多く捨てている");
});

test("AudioPublishCatchUp: 追いつきはキューが 1 パケット以下になるまで続く", () => {
  // 上限を少し下回ったところで再開すると、キューに残った分がはけないまま次のフレームが入り、
  // 捨てるかどうかが 1 フレームごとに往復する。実測では、その往復で投入が出力のたびに
  // 1 フレームだけになり、音声がほとんど送られなくなった。1 パケット以下まで捨て続ける
  const catchUp = new AudioPublishCatchUp();
  const readAt = (index: number, nowMs: number): boolean =>
    catchUp.evaluate({
      timestampMicros: WALL_CLOCK_EPOCH_MICROS + index * FRAME_MICROS,
      generation: 0,
      readWallClockMicros: BigInt(WALL_CLOCK_EPOCH_MICROS + index * FRAME_MICROS),
      appliedOffsetMicros: 0n,
      durationMicros: FRAME_MICROS,
      nowMs,
    });
  const outputAt = (index: number, nowMs: number): number | null =>
    catchUp.recordEncodedChunk({
      timestampMicros: WALL_CLOCK_EPOCH_MICROS + index * FRAME_MICROS,
      durationMicros: FRAME_MICROS,
      nowMs,
    }).timestampMicros;

  // 出力が返らないまま読み続ける。上限 (60 ms) をキューが単独で超えた状態が
  // `AUDIO_PUBLISH_CATCH_UP_QUEUE_CONFIRM_FRAMES` (2 フレーム) 続くと追いつきを始める
  for (let index = 0; index < 5; index++) {
    assert.isTrue(
      readAt(index, 1_000 + index * FRAME_INTERVAL_MS),
      `${index + 1} つ目のフレームを捨てた`,
    );
  }
  // キューが上限を超えた 1 フレームでは始めない (単発の超過で状態を往復させない)
  assert.strictEqual(catchUp.snapshot().catchUpStarts, 0, "キューが超えた 1 フレームで始めている");
  assert.isFalse(
    catchUp.snapshot().catchingUp,
    "キューが超えた 1 フレームで追いつき中になっている",
  );
  assert.strictEqual(catchUp.snapshot().pendingMs, 100, "キューの長さが違う");
  // キューが上限を超えた状態が 2 フレーム続いた時点で始める
  assert.isFalse(readAt(5, 1_100), "キューが上限を超えたままなのに捨てていない");
  assert.isTrue(catchUp.snapshot().catchingUp, "追いつき中になっていない");
  assert.strictEqual(catchUp.snapshot().catchUpStarts, 1, "追いつきを始めた回数が 1 回でない");

  // キューが 1 パケット (20 ms) より多く残っている間は捨て続ける
  outputAt(0, 1_101);
  outputAt(1, 1_102);
  assert.strictEqual(catchUp.snapshot().pendingMs, 60, "キューの長さが違う");
  assert.isFalse(readAt(6, 1_120), "キューが残っているのに捨てるのをやめている");
  assert.isTrue(catchUp.snapshot().catchingUp, "キューが残っているのに追いつき中が解けている");

  // 1 パケット以下まで減ると投入を再開し、その後は捨てない
  for (let index = 2; index < 5; index++) {
    outputAt(index, 1_121 + index);
  }
  assert.strictEqual(catchUp.snapshot().pendingMs, 0, "キューの長さが違う");
  assert.isTrue(readAt(7, 1_140), "1 パケット以下まで減ったのに捨てている");
  assert.isFalse(catchUp.snapshot().catchingUp, "減ったのに追いつき中になっている");

  // やめた直後は始めない (続いていた超過をそのまま次の開始の条件に使わない)
  assert.isTrue(readAt(8, 1_160), "再開した後に捨てている");
  assert.strictEqual(catchUp.snapshot().catchUpStarts, 1, "追いつきを始め直している");
});

test("AudioPublishCatchUp: 読み出しの遅れが続いたときは、確認の時間の後で始める", () => {
  // キューが単独で上限を超えない場合でも、遅れが上限を超えた状態が
  // `AUDIO_PUBLISH_CATCH_UP_CONFIRM_MS` (100 ms) 続けば始める。実測 (負荷) のように
  // まとめて読まれた数 ms の超過では始めない
  const catchUp = new AudioPublishCatchUp();
  /** 符号化へ渡したフレームの timestamp (キューを出す順に取り出す) */
  const pendingTimestamps: number[] = [];
  /** 読んだフレームの数 (timestamp を単調に増やす) */
  let readCount = 0;
  /** 読み出す。`readLagMs` は読み出しの遅れ (ミリ秒) */
  const read = (readLagMs: number, nowMs: number): boolean => {
    const timestampMicros = WALL_CLOCK_EPOCH_MICROS + readCount * FRAME_MICROS;
    readCount++;
    pendingTimestamps.push(timestampMicros);
    return catchUp.evaluate({
      timestampMicros,
      generation: 0,
      readWallClockMicros: BigInt(timestampMicros + Math.round(readLagMs * 1_000)),
      appliedOffsetMicros: 0n,
      durationMicros: FRAME_MICROS,
      nowMs,
    });
  };
  /** 符号化した分の出力を返し、キューを 1 フレーム分 (20 ms) に保つ */
  const drainEncoded = (nowMs: number): void => {
    const timestampMicros = pendingTimestamps.shift();
    if (timestampMicros === undefined) {
      throw new Error("出力を返すフレームが無い");
    }
    catchUp.recordEncodedChunk({ timestampMicros, durationMicros: FRAME_MICROS, nowMs });
  };

  // 健全な状態で床 (0 ms) を作る
  assert.isTrue(read(0, 1_000), "健全な状態でフレームを捨てた");
  drainEncoded(1_001);
  assert.isTrue(read(0, 1_020), "健全な状態でフレームを捨てた");
  drainEncoded(1_021);
  assert.strictEqual(catchUp.snapshot().floorMs, 0, "床が作れていない");

  // 読み出しの遅れが 50 ms へ増え、キュー 20 ms との和 (70 ms) が上限 (60 ms) を超え続ける。
  // キューは単独では上限を超えないため、この状態が
  // `AUDIO_PUBLISH_CATCH_UP_CONFIRM_MS` (100 ms) 続くまでは始めない
  assert.isTrue(read(50, 1_040), "上限を超えていないのに捨てている");
  for (const nowMs of [1_060, 1_080, 1_100, 1_120, 1_140]) {
    assert.isTrue(read(50, nowMs), `${nowMs} ms で、確認の時間の前に捨てている`);
    drainEncoded(nowMs + 1);
  }
  assert.strictEqual(catchUp.snapshot().catchUpStarts, 0, "確認の時間の前に始めている");
  assert.strictEqual(catchUp.snapshot().pendingMs, 20, "キューの長さが違う");
  // 1_060 から 100 ms 続いた時点 (1_160) で始める
  assert.isFalse(read(50, 1_160), "上限を超えた状態が 100 ms 続いたのに捨てていない");
  assert.strictEqual(catchUp.snapshot().catchUpStarts, 1, "確認の時間の後に始めていない");
});

test("AudioPublishCatchUp: メインスレッドの短い停止でまとめて読まれたフレームは捨てない", () => {
  // 実測 (実リレー、メインスレッドを 60 ms 占有して 40 ms 明け渡す負荷) では、負荷の間に
  // 届いたフレームが止まった後にまとめて読まれ、1 回の読み出しの中で読み出しの遅れが
  // 61 ms から 3 ms へ減り、符号化のキューが 0 ms から 60 ms へ増えた。和は 53〜71 ms で
  // 上限 (60 ms) をまたぐが、この状態は読み出しが済むまでの数 ms しか続かない (実測の
  // 継続時間は p50 が 1 ms、最長が 18 ms)。ここで 1 つ目のフレームだけを読み出しの遅れで
  // 捨てると、10 ms の穴と符号化器へ渡す音声の不連続ができる。読み出しの遅れが
  // 200 ms 以下なら捨てずに送り、受信側の一括遅着と補間へ渡す。まとめて読まれた分で
  // 追いつきを始めると、遅れが減らないまま開始と再開が負荷の周期 (100 ms) ごとに往復して
  // 捨てた音だけが増える (実測: 開始 69 回、捨てたフレーム 113) ため、確認も始めない
  const catchUp = new AudioPublishCatchUp();
  // フレームの長さは実測と同じ 10 ms (devtools の音声) にする
  const frameMicros = 10_000;
  const frameMs = 10;
  let timestampMicros = WALL_CLOCK_EPOCH_MICROS;
  /** まとめて読まれた 1 回分。100 ms の停止で 10 フレームが溜まり、読み出しの遅れは 101 ms から 10 ms ずつ減る */
  const readBurst = (nowMs: number): boolean[] => {
    const results: boolean[] = [];
    for (let index = 0; index < 10; index++) {
      const readLagMs = 101 - index * 10;
      const readWallClockMicros = timestampMicros + Math.round(readLagMs * 1_000);
      results.push(
        catchUp.evaluate({
          timestampMicros,
          generation: 0,
          readWallClockMicros: BigInt(readWallClockMicros),
          appliedOffsetMicros: 0n,
          durationMicros: frameMicros,
          nowMs: nowMs + index,
        }),
      );
      timestampMicros += frameMicros;
    }
    return results;
  };
  /**
   * 符号化の出力が返る (実時間と同じ速さで 1 フレームずつ)
   *
   * `recordEncodedChunk()` は投入の順 (FIFO) で古い方から消費するため、渡す timestamp は
   * 消費の順に使われない (呼び出し側が観測に使う値である)
   */
  const drain = (nowMs: number, frames: number): void => {
    for (let index = 0; index < frames; index++) {
      catchUp.recordEncodedChunk({
        timestampMicros: WALL_CLOCK_EPOCH_MICROS + index * frameMicros,
        durationMicros: frameMicros,
        nowMs,
      });
    }
  };

  // 健全な状態で床を作る (10 ms ごとに読み、出力も返る)
  for (let index = 0; index < 10; index++) {
    assert.isTrue(
      catchUp.evaluate({
        timestampMicros,
        generation: 0,
        readWallClockMicros: BigInt(timestampMicros),
        appliedOffsetMicros: 0n,
        durationMicros: frameMicros,
        nowMs: 1_000 + index * frameMs,
      }),
      "健全な状態でフレームを捨てた",
    );
    timestampMicros += frameMicros;
    catchUp.recordEncodedChunk({
      timestampMicros,
      durationMicros: frameMicros,
      nowMs: 1_000 + index * frameMs,
    });
  }

  // 負荷の周期 (100 ms) ごとに、まとめて読まれる状態を繰り返す
  for (let cycle = 0; cycle < 5; cycle++) {
    const nowMs = 2_000 + cycle * 100;
    const results = readBurst(nowMs);
    // 1 つ目は読み出しの遅れが上限を超えるが、200 ms 以下なので捨てない。読み出した分で
    // キューが一時的に 100 ms まで増えても、まとめて読んでいる間は符号化の遅れとみなさない
    assert.isTrue(results[0], "まとめて読まれたフレームを読み出しの遅れだけで捨てていない");
    assert.isTrue(results.every(Boolean), "まとめて読まれたフレームの一部を捨てている");
    drain(nowMs + 50, 10);
  }
  const stats = catchUp.snapshot();
  assert.strictEqual(stats.catchUpStarts, 0, "まとめて読まれた分で追いつきを始めている");
  assert.isFalse(stats.catchingUp, "まとめて読まれた分で追いつき中になっている");
  assert.strictEqual(stats.droppedFrames, 0, "まとめて読まれたフレームを捨てている");
  // まとめて読んだ分の読み出しの遅れは、確認を待たずに捨てる上限の内側に収まる
  assert.isAtMost(
    stats.maxLagMs ?? Number.POSITIVE_INFINITY,
    AUDIO_PUBLISH_CATCH_UP_READ_LAG_LIMIT_MS,
    "まとめて読んだ分の遅れが上限を超えている",
  );
});

test("AudioPublishCatchUp: 追いつきをやめた後は、上限を少し超えただけでは始めない", () => {
  // 実測では、開始の間隔は p50 が 100 ms、最長が 807 ms であった。上限をまたぐたびに
  // 始め直すと状態が往復する。やめた後は `AUDIO_PUBLISH_CATCH_UP_COOLDOWN_MS` (1 秒) は
  // 遅れだけを根拠にした開始をしない。ただし符号化のキューが単独で上限を超え続けている
  // 場合 (実時間に追いつかない状態) は、待つと遅れが伸びるため直ちに始める
  const catchUp = new AudioPublishCatchUp({ confirmMs: 0, cooldownMs: 1_000 });
  /** 符号化へ渡したフレームの timestamp (キューを出す順に取り出す) */
  const pendingTimestamps: number[] = [];
  /** 読んだフレームの数 (timestamp を単調に増やす) */
  let readCount = 0;
  const read = (readLagMs: number, nowMs: number): boolean => {
    const timestampMicros = WALL_CLOCK_EPOCH_MICROS + readCount * FRAME_MICROS;
    readCount++;
    pendingTimestamps.push(timestampMicros);
    return catchUp.evaluate({
      timestampMicros,
      generation: 0,
      readWallClockMicros: BigInt(timestampMicros + Math.round(readLagMs * 1_000)),
      appliedOffsetMicros: 0n,
      durationMicros: FRAME_MICROS,
      nowMs,
    });
  };
  /** 出力が返る。`count` を省くと、キューにある分を全部返す */
  const drain = (nowMs: number, count?: number): void => {
    const targets =
      count === undefined ? pendingTimestamps.splice(0) : pendingTimestamps.splice(0, count);
    for (const timestampMicros of targets) {
      catchUp.recordEncodedChunk({ timestampMicros, durationMicros: FRAME_MICROS, nowMs });
    }
  };

  // キューに溜めて遅れを上限 (60 ms) の上へ出し、追いつきを始める
  read(0, 1_000);
  read(0, 1_020);
  read(0, 1_040);
  read(0, 1_060);
  assert.isFalse(read(0, 1_080), "上限を超えたのに捨てていない");
  assert.strictEqual(catchUp.snapshot().catchUpStarts, 1, "追いつきを始めていない");

  // キューがはけて投入を再開する (クールダウンはここから始まる)
  drain(1_081);
  assert.strictEqual(catchUp.snapshot().pendingMs, 0, "キューの長さが違う");
  assert.isTrue(read(0, 1_100), "1 パケット以下まで減ったのに捨てている");
  assert.isFalse(catchUp.snapshot().catchingUp, "減ったのに追いつき中になっている");

  // 上限を 5 ms だけ超える状態 (読み出しの遅れ 45 ms + キュー 20 ms) が続いても、
  // クールダウンの中では始めない。1 フレーム符号化するごとに 1 フレーム出力が返るため、
  // キューは 20 ms のままで、遅れは上限の近くに留まる
  for (const nowMs of [1_140, 1_180, 1_220, 1_260]) {
    assert.isTrue(read(45, nowMs), "上限を超えた状態が続いているのに捨てている");
    drain(nowMs + 1, 1);
  }
  assert.strictEqual(catchUp.snapshot().catchUpStarts, 1, "クールダウン中に始めている");

  // キューが単独で上限を超え続ける場合 (実時間に追いつかない状態) は、クールダウン中でも
  // 始める。読み出しの遅れは 0 であり、上限を超えるのはキューの分だけである
  read(0, 1_300);
  read(0, 1_340);
  read(0, 1_380);
  assert.isTrue(read(0, 1_420), "キューが上限を超えた 1 フレームで捨てている");
  assert.strictEqual(catchUp.snapshot().catchUpStarts, 1, "キューが超えた 1 フレームで始めている");
  assert.isFalse(read(0, 1_460), "キューが上限を超えたままなのに捨てていない");
  assert.strictEqual(catchUp.snapshot().catchUpStarts, 2, "キューが超えても始めていない");
});

test("AudioPublishCatchUp: 読み出しの遅れでも捨てる", () => {
  // 符号化のキューは空でも、読み出しが 1 秒遅れていると、その分は受信側の基準の遅れに
  // なる (実測: メインスレッドを止めると、読み出しは 1 秒分まとめて読まれる)
  const catchUp = new AudioPublishCatchUp();
  const stream = new AudioFrameStream(catchUp);
  stream.feed(steadyFrames(1_000, 20));
  const delayed = stream.feed(steadyFrames(2_000, 30, 1_000));
  assert.strictEqual(split(delayed).dropped.length, 30, "読み出しの遅れが上回ったのに捨てていない");
  const stats = catchUp.snapshot();
  assert.strictEqual(stats.droppedFrames, 30, "捨てた数が違う");
  assert.strictEqual(stats.readLagMs, 1_000, "読み出しの遅れの観測が違う");
  // 遅れは「読み出しの遅れ + キューに溜まっている音声」になる
  assert.isAtLeast(stats.lagMs ?? 0, 1_000, "遅れの観測が読み出しの遅れより小さい");
  // 読み出しだけが遅れている場合、キューは空のままなので追いつきの状態は持ち越さない
  assert.strictEqual(stats.pendingMs, 0, "キューに音声が溜まっている");
  // 読み出しが追いついたら捨てるのをやめる
  const caughtUp = stream.feed(steadyFrames(4_000, 10));
  assert.strictEqual(split(caughtUp).dropped.length, 0, "読み出しが追いついたのに捨てている");
});

test("AudioPublishCatchUp: 補正がまだ決まっていない間は読み出しの遅れを判定しない", () => {
  // TIMESTAMP の補正 (AudioTimestampClock) が決まるまでは、読み出しの遅れを測れない。
  // キューが空なら遅れは 0 とみなすため、捨てない
  const catchUp = new AudioPublishCatchUp();
  const baseWallClockMicros = WALL_CLOCK_EPOCH_MICROS;
  const evaluate = (index: number, appliedOffsetMicros: bigint | null): boolean =>
    catchUp.evaluate({
      timestampMicros: baseWallClockMicros + index * FRAME_MICROS,
      generation: 0,
      readWallClockMicros: BigInt(baseWallClockMicros + index * FRAME_MICROS + 5_000_000),
      appliedOffsetMicros,
      durationMicros: FRAME_MICROS,
      nowMs: 1_000 + index * FRAME_INTERVAL_MS,
    });
  // 補正が未確定のうちは、5 秒遅れて読んでいても捨てない
  assert.isTrue(evaluate(0, null), "補正が決まる前に捨てている");
  assert.strictEqual(catchUp.snapshot().readLagMs, 0, "補正が決まる前に読み出しの遅れを測った");
  assert.strictEqual(catchUp.snapshot().droppedFrames, 0, "補正が決まる前に捨てた");
  // 補正が決まった後は、同じ読み出しの遅れで捨てる
  assert.isFalse(evaluate(1, 0n), "補正が決まった後に読み出しの遅れを捨てていない");
  assert.strictEqual(catchUp.snapshot().readLagMs, 5_000, "読み出しの遅れの観測が違う");
});

test("AudioPublishCatchUp: 方針が keep のときは捨てずに観測だけ続ける", () => {
  // 音楽や効果音のように、間引くと内容が壊れる用途では捨てない
  const catchUp = new AudioPublishCatchUp({ policy: "keep" });
  const stream = new AudioFrameStream(catchUp);
  const steps = stream.feed(steadyFrames(1_000, 20, 2_000), { drainMsPerFrame: 1 });
  assert.strictEqual(split(steps).dropped.length, 0, "方針が keep なのに捨てている");
  const stats = catchUp.snapshot();
  assert.strictEqual(stats.policy, "keep", "方針が違う");
  assert.strictEqual(stats.droppedFrames, 0, "方針が keep なのに捨てた数が 0 でない");
  assert.isFalse(stats.catchingUp, "方針が keep なのに追いつき中になっている");
  // 遅れそのものは観測して統計に出す
  assert.strictEqual(stats.readLagMs, 2_000, "方針が keep のときに読み出しの遅れを観測していない");
  assert.strictEqual(stats.lagMs, 2_000, "方針が keep のときに遅れを観測していない");
  assert.strictEqual(stats.maxLagMs, 2_000, "方針が keep のときに最大の遅れを観測していない");
});

test("AudioPublishCatchUp: 健全時の遅れが大きい環境では、その遅れを上限まで使う", () => {
  // 符号化の出力が返るまで 50 ms かかる環境 (遅い runner) でも、実時間には追いついていれば
  // 健全な状態であり、捨てない。上限は絶対値の下限 (60 ms) と床 + 40 ms の大きい方になる
  const catchUp = new AudioPublishCatchUp();
  const stream = new AudioFrameStream(catchUp);
  // 出力が返るまで 50 ms かかる (遅い runner) が、実時間には追いついている状態
  const healthy = stream.feed(steadyFrames(1_000, 20), { latencyMs: 50 });
  assert.strictEqual(split(healthy).encoded.length, 20, "遅い環境の健全な状態で捨てている");
  assert.isAtLeast(catchUp.snapshot().lagMs ?? 0, 40, "遅い環境の遅れを観測していない");
  // この環境でキューが伸びると、床 + 40 ms を超えた時点で捨て始める
  const backlog = stream.feed(steadyFrames(3_000, 20), { drainMsPerFrame: 60 });
  assert.isAbove(split(backlog).dropped.length, 0, "キューが伸びたのに捨てていない");
  assert.isAtLeast(catchUp.snapshot().catchUpStarts, 1, "追いつきを始めていない");
  assert.isAbove(
    AUDIO_PUBLISH_CATCH_UP_MIN_MS,
    AUDIO_PUBLISH_CATCH_UP_GROWTH_MS,
    "絶対値の下限が床からの増加以下になっている",
  );
  assert.isAbove(
    AUDIO_PUBLISH_CATCH_UP_GROWTH_MS,
    0,
    "健全時の遅れからの増加が 0 以下になっている",
  );
});

test("AudioPublishCatchUp: 出力の timestamp が投入より古くても、投入した timestamp を返す", () => {
  // devtools の音声は 10 ms の `AudioData` を読み、opus の packet は 20 ms になる。出力 1 つで
  // 投入 2 つが消費される。符号化の出力の timestamp は「符号化したサンプル数」から作る連続した
  // 値であり、フレームを捨てると投入より古くなる
  const catchUp = new AudioPublishCatchUp();
  const baseWallClockMicros = WALL_CLOCK_EPOCH_MICROS;
  const first = catchUp.evaluate({
    timestampMicros: baseWallClockMicros,
    generation: 0,
    readWallClockMicros: BigInt(baseWallClockMicros),
    appliedOffsetMicros: 0n,
    durationMicros: 10_000,
    nowMs: 1_000,
  });
  assert.isTrue(first, "1 つ目のフレームを捨てた");
  const second = catchUp.evaluate({
    timestampMicros: baseWallClockMicros + 10_000,
    generation: 0,
    readWallClockMicros: BigInt(baseWallClockMicros + 10_000),
    appliedOffsetMicros: 0n,
    durationMicros: 10_000,
    nowMs: 1_010,
  });
  assert.isTrue(second, "2 つ目のフレームを捨てた");
  assert.strictEqual(catchUp.snapshot().pendingFrames, 2, "投入したフレームが記録されていない");
  assert.strictEqual(catchUp.snapshot().pendingMs, 20, "キューの長さが違う");

  // 出力は投入の順に返る。timestamp は投入より古い (連続した値) が、覆う最初の投入の
  // timestamp を返す
  const result = catchUp.recordEncodedChunk({
    timestampMicros: baseWallClockMicros - 500_000,
    durationMicros: 20_000,
    nowMs: 1_030,
  });
  assert.strictEqual(
    result.timestampMicros,
    baseWallClockMicros,
    "覆う最初の投入の timestamp を返していない",
  );
  assert.strictEqual(catchUp.snapshot().pendingFrames, 0, "出力が覆う投入の記録が残っている");
  assert.strictEqual(catchUp.snapshot().pendingMs, 0, "出力が覆う投入の長さが残っている");
});

test("AudioPublishCatchUp: 投入が 2 つの出力にまたがっても、順番で対応づける", () => {
  // 符号化の出力の長さが投入の長さの倍数でない場合でも、順番で消費する
  const catchUp = new AudioPublishCatchUp();
  const baseWallClockMicros = WALL_CLOCK_EPOCH_MICROS;
  const evaluate = (index: number, durationMicros: number): boolean =>
    catchUp.evaluate({
      timestampMicros: baseWallClockMicros + index * durationMicros,
      generation: 0,
      readWallClockMicros: BigInt(baseWallClockMicros + index * durationMicros),
      appliedOffsetMicros: 0n,
      durationMicros,
      nowMs: 1_000 + index,
    });
  assert.isTrue(evaluate(0, 30_000), "1 つ目のフレームを捨てた");
  // 20 ms の出力は 30 ms の投入を覆いきれない。残りは次に持ち越す
  const first = catchUp.recordEncodedChunk({
    timestampMicros: baseWallClockMicros,
    durationMicros: 20_000,
    nowMs: 1_010,
  });
  assert.strictEqual(first.timestampMicros, baseWallClockMicros, "覆う最初の投入が違う");
  assert.strictEqual(catchUp.snapshot().pendingMs, 10, "覆いきれない分が残っていない");
  // 次の出力は、残り 10 ms と次の投入 30 ms を覆う
  assert.isTrue(evaluate(1, 30_000), "2 つ目のフレームを捨てた");
  const second = catchUp.recordEncodedChunk({
    timestampMicros: baseWallClockMicros + 30_000,
    durationMicros: 40_000,
    nowMs: 1_020,
  });
  assert.strictEqual(second.timestampMicros, baseWallClockMicros, "持ち越した投入の順番が違う");
  assert.strictEqual(catchUp.snapshot().pendingMs, 0, "キューの長さが違う");
});

test("AudioPublishCatchUp: 出力が返らないままの記録は、一定の時間で捨てる", () => {
  // エンコーダーのエラーなどで出力が返らなかったフレームの記録が残り続けると、記録と
  // キューの長さが増え続ける。一定の時間より古い記録は捨てる
  const catchUp = new AudioPublishCatchUp({ pendingTimeoutMs: 1_000 });
  const evaluate = (nowMs: number, index: number): boolean =>
    catchUp.evaluate({
      timestampMicros: WALL_CLOCK_EPOCH_MICROS + index * FRAME_MICROS,
      generation: 0,
      readWallClockMicros: BigInt(WALL_CLOCK_EPOCH_MICROS + index * FRAME_MICROS),
      appliedOffsetMicros: 0n,
      durationMicros: FRAME_MICROS,
      nowMs,
    });
  assert.isTrue(evaluate(10_000, 0), "1 つ目のフレームを捨てた");
  assert.isTrue(evaluate(10_020, 1), "2 つ目のフレームを捨てた");
  assert.strictEqual(catchUp.snapshot().pendingFrames, 2, "投入したフレームが記録されていない");
  // 1 秒より古い記録は捨てられる
  assert.isTrue(evaluate(11_100, 2), "3 つ目のフレームを捨てた");
  assert.strictEqual(catchUp.snapshot().pendingFrames, 1, "古い記録が残っている");
  assert.strictEqual(catchUp.snapshot().pendingMs, 20, "古い記録の長さが残っている");
});

test("AudioPublishCatchUp: 破棄した区間を覆う出力は世代を返さず、区間を越えた分だけ pending を消費する", () => {
  // 時間で捨てた区間の出力が後から届いても、その後ろの記録に当てない。区間を越えた
  // 出力は pending を消費し、消費した範囲を covered として返す (末尾の統計が使う)
  const catchUp = new AudioPublishCatchUp({ policy: "keep", pendingTimeoutMs: 1_000 });
  const baseMicros = WALL_CLOCK_EPOCH_MICROS;
  const evaluate = (index: number, generation: number, nowMs: number): void => {
    assert.isTrue(
      catchUp.evaluate({
        timestampMicros: baseMicros + index * FRAME_MICROS,
        generation,
        readWallClockMicros: BigInt(baseMicros + index * FRAME_MICROS),
        appliedOffsetMicros: 0n,
        durationMicros: FRAME_MICROS,
        nowMs,
      }),
      `${index} 番目のフレームを捨てた`,
    );
  };
  evaluate(0, 0, 0);
  evaluate(1, 0, 10);
  // 1 秒を超えた時刻へ進めると、世代 0 の記録が区間として捨てられる
  evaluate(2, 1, 2_000);

  // 区間の中に収まる出力は、pending を消費せずに対応なしになる
  const inside = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros,
    durationMicros: FRAME_MICROS,
    nowMs: 2_010,
  });
  assert.isNull(inside.timestampMicros, "区間の中なのに timestamp を返している");
  assert.isNull(inside.generation, "区間の中なのに世代を返している");
  assert.isNull(inside.coveredStartMicros, "区間の中なのに covered の開始を返している");
  assert.isNull(inside.coveredEndMicros, "区間の中なのに covered の末尾を返している");
  assert.strictEqual(catchUp.snapshot().pendingFrames, 1, "区間の中で pending を消費している");
  assert.strictEqual(
    catchUp.snapshot().pendingMs,
    FRAME_MICROS / 1_000,
    "区間の中で pending の長さが変わっている",
  );

  // 残りの区間を越える出力は、越えた分だけ pending を消費する
  const crossing = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros,
    durationMicros: FRAME_MICROS * 2,
    nowMs: 2_020,
  });
  assert.isNull(crossing.timestampMicros, "区間を覆ったのに timestamp を返している");
  assert.isNull(crossing.generation, "区間を覆ったのに世代を返している");
  assert.strictEqual(
    crossing.coveredStartMicros,
    baseMicros + 2 * FRAME_MICROS,
    "消費した pending の開始が違う",
  );
  assert.strictEqual(
    crossing.coveredEndMicros,
    baseMicros + 3 * FRAME_MICROS,
    "消費した pending の末尾が違う",
  );
  assert.strictEqual(catchUp.snapshot().pendingFrames, 0, "pending を消費していない");
});

test("AudioPublishCatchUp: 破棄区間を越えて pending の記録を分割しても、次の出力が残りに当たる", () => {
  // 区間を越えた出力が 1 つの記録の途中までを消費したら、残りを次の出力が覆う。
  // timestamp は記録の元の先頭のまま (部分消費では変えない)
  const catchUp = new AudioPublishCatchUp({ policy: "keep", pendingTimeoutMs: 1_000 });
  const baseMicros = WALL_CLOCK_EPOCH_MICROS;
  const evaluate = (
    index: number,
    generation: number,
    nowMs: number,
    durationMicros: number,
  ): void => {
    assert.isTrue(
      catchUp.evaluate({
        timestampMicros: baseMicros + index * FRAME_MICROS,
        generation,
        readWallClockMicros: BigInt(baseMicros + index * FRAME_MICROS),
        appliedOffsetMicros: 0n,
        durationMicros,
        nowMs,
      }),
      `${index} 番目のフレームを捨てた`,
    );
  };
  evaluate(0, 0, 0, FRAME_MICROS);
  evaluate(1, 0, 10, FRAME_MICROS);
  // 世代 1 の記録は 3 フレーム分 (60 ms)
  evaluate(2, 1, 2_000, FRAME_MICROS * 3);

  // 区間 2 フレーム分を越えて 2 フレーム分を pending から消費する (3 フレーム分の記録を分割する)
  const crossing = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros,
    durationMicros: FRAME_MICROS * 4,
    nowMs: 2_010,
  });
  assert.isNull(crossing.generation, "区間を覆ったのに世代を返している");
  assert.strictEqual(
    crossing.coveredStartMicros,
    baseMicros + 2 * FRAME_MICROS,
    "分割した記録の開始が違う",
  );
  assert.strictEqual(
    crossing.coveredEndMicros,
    baseMicros + 4 * FRAME_MICROS,
    "分割した記録の末尾が違う",
  );

  // 残りの 1 フレーム分が次の出力に当たる
  const remaining = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros,
    durationMicros: FRAME_MICROS,
    nowMs: 2_020,
  });
  assert.strictEqual(remaining.timestampMicros, baseMicros + 2 * FRAME_MICROS, "timestamp が違う");
  assert.strictEqual(remaining.generation, 1, "世代が違う");
  assert.strictEqual(
    remaining.coveredStartMicros,
    baseMicros + 4 * FRAME_MICROS,
    "残りの開始が違う",
  );
  assert.strictEqual(remaining.coveredEndMicros, baseMicros + 5 * FRAME_MICROS, "残りの末尾が違う");
});

test("AudioPublishCatchUp: 長さが分からない出力でも、破棄区間と pending に按分する", () => {
  // duration が null の出力は直前のフレームの長さとみなし、区間を先に充てる。
  // 区間を越えた分だけを pending から消費する
  const catchUp = new AudioPublishCatchUp({ policy: "keep", pendingTimeoutMs: 1_000 });
  const baseMicros = WALL_CLOCK_EPOCH_MICROS;
  const evaluate = (
    index: number,
    generation: number,
    nowMs: number,
    durationMicros: number,
  ): void => {
    assert.isTrue(
      catchUp.evaluate({
        timestampMicros: baseMicros + index * FRAME_MICROS,
        generation,
        readWallClockMicros: BigInt(baseMicros + index * FRAME_MICROS),
        appliedOffsetMicros: 0n,
        durationMicros,
        nowMs,
      }),
      `${index} 番目のフレームを捨てた`,
    );
  };
  evaluate(0, 0, 0, FRAME_MICROS);
  evaluate(1, 0, 10, FRAME_MICROS);
  // 世代 1 の記録は 3 フレーム分 (60 ms)。これが直前のフレームの長さになる
  evaluate(2, 1, 2_000, FRAME_MICROS * 3);

  // 区間 2 フレーム分を充て、残りの 1 フレーム分を pending から消費する
  const crossing = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros,
    durationMicros: null,
    nowMs: 2_010,
  });
  assert.isNull(crossing.timestampMicros, "区間を覆ったのに timestamp を返している");
  assert.strictEqual(
    crossing.coveredStartMicros,
    baseMicros + 2 * FRAME_MICROS,
    "按分した開始が違う",
  );
  assert.strictEqual(
    crossing.coveredEndMicros,
    baseMicros + 3 * FRAME_MICROS,
    "按分した末尾が違う",
  );

  // 残りの 2 フレーム分が次の出力に当たる
  const remaining = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros,
    durationMicros: FRAME_MICROS * 2,
    nowMs: 2_020,
  });
  assert.strictEqual(remaining.timestampMicros, baseMicros + 2 * FRAME_MICROS, "timestamp が違う");
  assert.strictEqual(remaining.generation, 1, "世代が違う");
  assert.strictEqual(
    remaining.coveredStartMicros,
    baseMicros + 3 * FRAME_MICROS,
    "残りの開始が違う",
  );
  assert.strictEqual(remaining.coveredEndMicros, baseMicros + 5 * FRAME_MICROS, "残りの末尾が違う");
});

test("AudioPublishCatchUp: reset で破棄した区間の長さも消す", () => {
  // 配信のやり直しで前の配信の破棄区間を持ち越さない。残すと次の配信の先頭の出力が
  // 対応なしになり音声が欠ける
  const catchUp = new AudioPublishCatchUp({ policy: "keep", pendingTimeoutMs: 1_000 });
  const baseMicros = WALL_CLOCK_EPOCH_MICROS;
  const evaluate = (index: number, generation: number, nowMs: number): void => {
    assert.isTrue(
      catchUp.evaluate({
        timestampMicros: baseMicros + index * FRAME_MICROS,
        generation,
        readWallClockMicros: BigInt(baseMicros + index * FRAME_MICROS),
        appliedOffsetMicros: 0n,
        durationMicros: FRAME_MICROS,
        nowMs,
      }),
      `${index} 番目のフレームを捨てた`,
    );
  };
  evaluate(0, 0, 0);
  evaluate(1, 0, 10);
  // 世代 0 の記録を区間として捨てる
  evaluate(2, 1, 2_000);

  catchUp.reset();

  evaluate(3, 2, 3_000);
  const chunk = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros,
    durationMicros: FRAME_MICROS,
    nowMs: 3_010,
  });
  assert.strictEqual(chunk.timestampMicros, baseMicros + 3 * FRAME_MICROS, "timestamp が違う");
  assert.strictEqual(chunk.generation, 2, "世代が違う");
  assert.strictEqual(
    chunk.coveredStartMicros,
    baseMicros + 3 * FRAME_MICROS,
    "破棄区間の長さが残っている",
  );
});

test("AudioPublishCatchUp: 破棄区間をちょうど覆った後の出力を浮動小数の残差で落とさない", () => {
  // ミリ秒の加減算は 2 進で正確ではない。区間をちょうど覆っても微小な正の残差が残ると、
  // 次の本物の出力が区間の先頭を覆うものとして捨てられる。残差は区間として扱わない
  const catchUp = new AudioPublishCatchUp({ policy: "keep", pendingTimeoutMs: 1_000 });
  const baseMicros = WALL_CLOCK_EPOCH_MICROS;
  // 1.024 ms (1024 µs) のフレーム 9 つは、9.216 ms の出力 1 つで覆うと加減算の残差が
  // 正になる組合せである
  const frameMicros = 1_024;
  const prunedFrames = 9;
  const evaluate = (index: number, generation: number, nowMs: number): void => {
    assert.isTrue(
      catchUp.evaluate({
        timestampMicros: baseMicros + index * frameMicros,
        generation,
        readWallClockMicros: BigInt(baseMicros + index * frameMicros),
        appliedOffsetMicros: 0n,
        durationMicros: frameMicros,
        nowMs,
      }),
      `${index} 番目のフレームを捨てた`,
    );
  };
  for (let index = 0; index < prunedFrames; index++) {
    evaluate(index, 0, index);
  }
  // 1 秒を超えた時刻へ進めて 9 フレーム分を破棄し、再開後のフレームを積む
  evaluate(prunedFrames, 1, 2_000);

  // 区間 (9.216000000000001 ms) を 9.216 ms の出力 1 つで覆う
  const covering = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros,
    durationMicros: 9_216,
    nowMs: 2_010,
  });
  assert.isNull(covering.generation, "区間を覆った出力が世代を返している");

  // 次の出力は再開後の記録に当たる (残差を区間として扱って捨てない)
  const next = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros,
    durationMicros: frameMicros,
    nowMs: 2_020,
  });
  assert.strictEqual(next.generation, 1, "残差で本物の出力を捨てている");
  assert.strictEqual(
    next.timestampMicros,
    baseMicros + prunedFrames * frameMicros,
    "timestamp が違う",
  );
});

test("AudioPublishCatchUp: 破棄区間と pending を合わせて覆った出力の後に、長さ 0 の記録を残さない", () => {
  // 区間を越えた分は `出力の長さ - 区間の残り` の引き算で求めるため、pending をちょうど
  // 覆う長さが pending の合計よりわずかに短い値になることがある。部分消費として扱うと
  // 長さが実質 0 の記録が残り、記録が無いのに次の出力が timestamp と世代を返す
  const catchUp = new AudioPublishCatchUp({ policy: "keep", pendingTimeoutMs: 1_000 });
  const baseMicros = WALL_CLOCK_EPOCH_MICROS;
  // 8 ms (8000 µs) のフレーム 4 つは区間の合計が 32 ms であり、39.998 ms の出力で
  // pending の 8 ms を覆うと、引き算の残差が現れる組合せである
  const frameMicros = 8_000;
  const prunedFrames = 4;
  const evaluate = (index: number, generation: number, nowMs: number): void => {
    assert.isTrue(
      catchUp.evaluate({
        timestampMicros: baseMicros + index * frameMicros,
        generation,
        readWallClockMicros: BigInt(baseMicros + index * frameMicros),
        appliedOffsetMicros: 0n,
        durationMicros: frameMicros,
        nowMs,
      }),
      `${index} 番目のフレームを捨てた`,
    );
  };
  for (let index = 0; index < prunedFrames; index++) {
    evaluate(index, 0, index);
  }
  // 1 秒を超えた時刻へ進めると、世代 0 の 4 フレーム (32 ms) が区間として捨てられる
  evaluate(prunedFrames, 1, 2_000);

  // 区間の中だけを覆う出力は、pending に届かない
  const inside = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros,
    durationMicros: 2,
    nowMs: 2_010,
  });
  assert.isNull(inside.timestampMicros, "区間の中なのに timestamp を返している");
  assert.isNull(inside.coveredStartMicros, "区間の中なのに covered の開始を返している");

  // 残りの区間 31.998 ms と pending の 8 ms を、39.998 ms の出力 1 つで覆う。
  // 39.998 - 31.998 は 2 進で正確ではなく、8 ms よりわずかに小さい値になる
  const covering = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros,
    durationMicros: 39_998,
    nowMs: 2_020,
  });
  assert.isNull(covering.timestampMicros, "区間を覆ったのに timestamp を返している");
  assert.isNull(covering.generation, "区間を覆ったのに世代を返している");
  assert.strictEqual(
    covering.coveredStartMicros,
    baseMicros + prunedFrames * frameMicros,
    "消費した範囲の開始が違う",
  );
  assert.strictEqual(
    covering.coveredEndMicros,
    baseMicros + (prunedFrames + 1) * frameMicros,
    "消費した範囲の末尾が違う",
  );
  assert.strictEqual(catchUp.snapshot().pendingFrames, 0, "覆い終えた出力の後に記録が残っている");

  // 記録が残っていないため、次の出力は対応なしになる
  const next = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros,
    durationMicros: 1,
    nowMs: 2_030,
  });
  assert.isNull(next.timestampMicros, "記録が無いのに timestamp を返している");
  assert.isNull(next.generation, "記録が無いのに世代を返している");
  assert.isNull(next.coveredStartMicros, "記録が無いのに covered の開始を返している");
  assert.isNull(next.coveredEndMicros, "記録が無いのに covered の末尾を返している");
});

test("AudioPublishCatchUp: 破棄区間をちょうど覆った出力を、pending の消費として扱わない", () => {
  // フレームの長さをミリ秒に直して足すと、区間の合計が真の値より小さくなることがある。
  // 区間をちょうど覆った出力は pending を覆っていないのに、残りがわずかな正の値になって
  // pending の記録を部分消費し、covered を返してしまう
  const catchUp = new AudioPublishCatchUp({ policy: "keep", pendingTimeoutMs: 1_000 });
  const baseMicros = WALL_CLOCK_EPOCH_MICROS;
  // 1.001 ms (1001 µs) のフレーム 10 個は、ミリ秒に直して足すと 10.01 ms より小さくなる
  const frameMicros = 1_001;
  const prunedFrames = 10;
  const evaluate = (index: number, generation: number, nowMs: number): void => {
    assert.isTrue(
      catchUp.evaluate({
        timestampMicros: baseMicros + index * frameMicros,
        generation,
        readWallClockMicros: BigInt(baseMicros + index * frameMicros),
        appliedOffsetMicros: 0n,
        durationMicros: frameMicros,
        nowMs,
      }),
      `${index} 番目のフレームを捨てた`,
    );
  };
  for (let index = 0; index < prunedFrames; index++) {
    evaluate(index, 0, index);
  }
  // 1 秒を超えた時刻へ進めて 10 フレーム分を破棄し、再開後のフレームを積む
  evaluate(prunedFrames, 1, 2_000);

  // 区間 (10.01 ms) を 1 つの出力でちょうど覆う
  const covering = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros,
    durationMicros: prunedFrames * frameMicros,
    nowMs: 2_010,
  });
  assert.isNull(covering.timestampMicros, "区間を覆ったのに timestamp を返している");
  assert.isNull(covering.generation, "区間を覆ったのに世代を返している");
  assert.isNull(covering.coveredStartMicros, "区間を覆っただけなのに covered の開始を返している");
  assert.isNull(covering.coveredEndMicros, "区間を覆っただけなのに covered の末尾を返している");
  assert.strictEqual(catchUp.snapshot().pendingFrames, 1, "pending の記録を消費している");
  assert.strictEqual(catchUp.snapshot().pendingMs, frameMicros / 1_000, "pending の長さが違う");

  // 次の出力は、再開後の記録を最初から覆う
  const next = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros,
    durationMicros: frameMicros,
    nowMs: 2_020,
  });
  assert.strictEqual(
    next.timestampMicros,
    baseMicros + prunedFrames * frameMicros,
    "timestamp が違う",
  );
  assert.strictEqual(next.generation, 1, "世代が違う");
  assert.strictEqual(
    next.coveredStartMicros,
    baseMicros + prunedFrames * frameMicros,
    "覆った範囲の開始が違う",
  );
  assert.strictEqual(
    next.coveredEndMicros,
    baseMicros + (prunedFrames + 1) * frameMicros,
    "覆った範囲の末尾が違う",
  );
});

test("AudioPublishCatchUp: フレームの長さが分からなくても、直前の長さで捨てた量を数える", () => {
  // 呼び出し側が長さを渡さない場合がある。長さが分からないときは直前のフレームと同じ
  // 長さとみなす (捨てた長さの集計が 0 のままにならないようにする)。ここでは長さの集計だけを
  // 見るため、追いつきの確認の時間は 0 にする (確認そのものは別のテストで固定する)
  const catchUp = new AudioPublishCatchUp({ minMs: 0, growthMs: 0, confirmMs: 0 });
  const readWallClockMicros = WALL_CLOCK_EPOCH_MICROS;
  assert.isTrue(
    catchUp.evaluate({
      timestampMicros: readWallClockMicros,
      generation: 0,
      readWallClockMicros: BigInt(readWallClockMicros),
      appliedOffsetMicros: 0n,
      durationMicros: FRAME_MICROS,
      nowMs: 0,
    }),
    "1 つ目のフレームを捨てた",
  );
  // 出力が返らないまま次のフレームを読むと、キューに溜まっている音声があるため捨てる
  const dropped = catchUp.evaluate({
    timestampMicros: readWallClockMicros + FRAME_MICROS,
    generation: 0,
    readWallClockMicros: BigInt(readWallClockMicros + FRAME_MICROS),
    appliedOffsetMicros: 0n,
    durationMicros: null,
    nowMs: 1,
  });
  assert.isFalse(dropped, "遅れているのに捨てていない");
  assert.strictEqual(catchUp.snapshot().droppedMs, 20, "長さが分からないフレームの長さが違う");
});

test("AudioPublishCatchUp: reset で観測と統計を消す", () => {
  // 配信のやり直しで前の配信の観測を持ち越さない
  const catchUp = new AudioPublishCatchUp();
  const stream = new AudioFrameStream(catchUp);
  stream.feed(steadyFrames(1_000, 20), { drainMsPerFrame: 60 });
  assert.isAbove(catchUp.snapshot().droppedFrames, 0, "捨てた数が増えていない");
  catchUp.reset();
  const stats = catchUp.snapshot();
  assert.strictEqual(stats.droppedFrames, 0, "捨てた数が消えていない");
  assert.strictEqual(stats.droppedMs, 0, "捨てた長さが消えていない");
  assert.strictEqual(stats.lagMs, null, "遅れの観測が消えていない");
  assert.strictEqual(stats.floorMs, null, "床が消えていない");
  assert.strictEqual(stats.maxLagMs, null, "最大の遅れが消えていない");
  assert.strictEqual(stats.pendingFrames, 0, "投入の記録が消えていない");
  assert.strictEqual(stats.pendingMs, 0, "キューの長さが消えていない");
  assert.strictEqual(stats.readLagMs, 0, "読み出しの遅れが消えていない");
  assert.isFalse(stats.catchingUp, "追いつき中の状態が消えていない");
  assert.strictEqual(stats.catchUpStarts, 0, "追いつきを始めた回数が消えていない");
});

/**
 * devtools の音声の 1 フレームの長さ (マイクロ秒)
 *
 * `MediaStreamTrackProcessor` がマイクから読む `AudioData` は 128 フレームであり、要求した
 * 16000 Hz では 8 ms になる (実測)。単体テストの 20 ms とは違うため、この値を使うテストを
 * 分けてある
 */
const DEVTOOLS_FRAME_MICROS = 8_000;

/** devtools の音声のフレームの間隔 (ミリ秒) */
const DEVTOOLS_FRAME_INTERVAL_MS = 8;

/**
 * 入力の 8 ms を opus の 1 パケット (20 ms) へまとめる符号化器を模した装置
 *
 * 投入されたフレームの長さを足し合わせ、1 パケット分 (20 ms) が溜まるたびに出力を返す。
 * `drainMsPerPacket` が 20 ms より大きいと出力が実時間に追いつかず、キューが伸びる
 * (実測した「符号化が実時間に追いつかない状態」)。判定するのは本物の `AudioPublishCatchUp`
 * であり、この装置は環境の側だけを作る
 */
class PacketizingEncoder {
  /** 投入されたが出力が返っていない音声の長さ (マイクロ秒) */
  private handedMicros = 0;
  /** 次に出力が返る時刻 (ミリ秒) */
  private nextOutputAtMs = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly catchUp: AudioPublishCatchUp,
    /** 1 パケット (20 ms の投入) を出力するのにかかる時間 (ミリ秒) */
    public drainMsPerPacket: number,
  ) {}

  /** フレームを投入した */
  encode(nowMs: number): void {
    this.handedMicros += DEVTOOLS_FRAME_MICROS;
    this.nextOutputAtMs = Math.max(this.nextOutputAtMs, nowMs);
  }

  /** `nowMs` までに返る出力を返す */
  drain(nowMs: number): void {
    while (this.handedMicros >= FRAME_MICROS && this.nextOutputAtMs <= nowMs) {
      this.catchUp.recordEncodedChunk({
        timestampMicros: 0,
        durationMicros: FRAME_MICROS,
        nowMs: this.nextOutputAtMs,
      });
      this.handedMicros -= FRAME_MICROS;
      this.nextOutputAtMs += this.drainMsPerPacket;
    }
  }
}

test("AudioPublishCatchUp: 同じ timestamp のフレームが続いても、記録は上書きされない", () => {
  // `AudioData.timestamp` は同じ値が続くことがあり、実測では 16 秒の配信で 4 回現れた。
  // timestamp を鍵にした Map では記録が上書きされ、消えた分の長さが「キューに残っている
  // 長さ」(pendingMs) から引かれないまま残る。記録が無いのに長さだけが残ると、追いつきを
  // やめる条件 (20 ms 以下) に永久に届かなくなる
  const catchUp = new AudioPublishCatchUp();
  const readAt = (index: number, timestampMicros: number): boolean =>
    catchUp.evaluate({
      timestampMicros,
      generation: 0,
      readWallClockMicros: BigInt(WALL_CLOCK_EPOCH_MICROS + index * DEVTOOLS_FRAME_MICROS),
      appliedOffsetMicros: 0n,
      durationMicros: DEVTOOLS_FRAME_MICROS,
      nowMs: 1_000 + index * DEVTOOLS_FRAME_INTERVAL_MS,
    });

  // 同じ timestamp の 3 フレーム。記録は 3 つ残り、長さは 24 ms になる
  assert.isTrue(readAt(0, WALL_CLOCK_EPOCH_MICROS), "1 つ目のフレームを捨てた");
  assert.isTrue(readAt(1, WALL_CLOCK_EPOCH_MICROS), "2 つ目のフレームを捨てた");
  assert.isTrue(readAt(2, WALL_CLOCK_EPOCH_MICROS), "3 つ目のフレームを捨てた");
  assert.strictEqual(
    catchUp.snapshot().pendingFrames,
    3,
    "同じ timestamp のフレームの記録が上書きされている",
  );
  assert.strictEqual(catchUp.snapshot().pendingMs, 24, "キューの長さが違う");

  // 20 ms の出力 (opus の 1 パケット) が 2 つ返れば、24 ms の投入をすべて覆う
  catchUp.recordEncodedChunk({
    timestampMicros: WALL_CLOCK_EPOCH_MICROS,
    durationMicros: FRAME_MICROS,
    nowMs: 2_000,
  });
  catchUp.recordEncodedChunk({
    timestampMicros: WALL_CLOCK_EPOCH_MICROS,
    durationMicros: FRAME_MICROS,
    nowMs: 2_020,
  });
  assert.strictEqual(catchUp.snapshot().pendingFrames, 0, "出力が覆った投入の記録が残っている");
  assert.strictEqual(
    catchUp.snapshot().pendingMs,
    0,
    "出力が覆った投入の長さが残っている (記録と集計がずれている)",
  );
});

test("AudioPublishCatchUp: timestamp が重複しても、キューがはけたら追いつきをやめる", () => {
  // 実測 (devtools の配信、16 秒) では、符号化が実時間に追いつかなくなって追いつきを
  // 始めた後、キューがはけても解除されず、1805 フレーム (14440 ms) を捨てたまま音声が
  // 送られなくなった。観測は `catchingUp: true` のまま `catchUpStarts: 1`、
  // `pendingMs: 32` に対して `pendingFrames: 0`、`readLagMs: 0.1` であり、読み出しも
  // 符号化も遅れていないのに捨て続けていた
  const catchUp = new AudioPublishCatchUp();
  const encoder = new PacketizingEncoder(catchUp, 20);
  let readCount = 0;
  let lastTimestampMicros = WALL_CLOCK_EPOCH_MICROS;
  let nowMs = 1_000;

  /** 1 フレーム読む。20 フレームごとに timestamp を重複させる */
  const read = (): boolean => {
    const wallClockMicros = WALL_CLOCK_EPOCH_MICROS + readCount * DEVTOOLS_FRAME_MICROS;
    const duplicate = readCount > 0 && readCount % 20 === 0;
    const timestampMicros = duplicate ? lastTimestampMicros : wallClockMicros;
    const encode = catchUp.evaluate({
      timestampMicros,
      generation: 0,
      readWallClockMicros: BigInt(wallClockMicros),
      appliedOffsetMicros: 0n,
      durationMicros: DEVTOOLS_FRAME_MICROS,
      nowMs,
    });
    if (encode) {
      encoder.encode(nowMs);
    }
    encoder.drain(nowMs);
    lastTimestampMicros = timestampMicros;
    readCount++;
    nowMs += DEVTOOLS_FRAME_INTERVAL_MS;
    return encode;
  };

  // 健全な状態 (床を作る)
  for (let index = 0; index < 50; index++) {
    read();
  }
  // 符号化が実時間に追いつかなくなる (1 パケット 30 ms)。キューが伸びて追いつきを始める
  encoder.drainMsPerPacket = 30;
  for (let index = 0; index < 100; index++) {
    read();
  }
  assert.isAtLeast(catchUp.snapshot().catchUpStarts, 1, "追いつきを始めていない");

  // 符号化が速くなる (1 パケット 1 ms)。キューがはけたら投入を再開する
  encoder.drainMsPerPacket = 1;
  const recovered: boolean[] = [];
  for (let index = 0; index < 300; index++) {
    recovered.push(read());
  }
  const stats = catchUp.snapshot();
  assert.isFalse(stats.catchingUp, "キューがはけたのに追いつき中が続いている");
  assert.isAtMost(stats.pendingMs, 20, "キューがはけたのに長さが残っている");
  // 回復した後は捨てない (捨て続けると音声が送られなくなる)
  assert.strictEqual(
    recovered.slice(-100).filter((encode) => !encode).length,
    0,
    "回復した後にフレームを捨てている",
  );
});

test("AudioPublishCatchUp: 世代が飛んでも覆った最初の投入の世代を返す", () => {
  // 配信を止めた時点で開いている Subgroup を閉じた後、止める前に依頼した符号化の出力が
  // 届くことがある。呼び出し側はこの世代と現在の世代を比べて送信の可否を決める
  const catchUp = new AudioPublishCatchUp();
  const baseMicros = 1_000_000;
  assert.isTrue(
    catchUp.evaluate({
      timestampMicros: baseMicros,
      generation: 7,
      readWallClockMicros: 0n,
      appliedOffsetMicros: null,
      durationMicros: 20_000,
      nowMs: 0,
    }),
    "1 つ目の投入が捨てられている",
  );
  assert.isTrue(
    catchUp.evaluate({
      timestampMicros: baseMicros + 20_000,
      generation: 9,
      readWallClockMicros: 0n,
      appliedOffsetMicros: null,
      durationMicros: 20_000,
      nowMs: 1,
    }),
    "2 つ目の投入が捨てられている",
  );

  // 1 つの出力が 2 つの投入を覆う場合は、覆った最初の投入の世代を返す
  const chunk = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros,
    durationMicros: 40_000,
    nowMs: 2,
  });
  assert.strictEqual(chunk.timestampMicros, baseMicros, "覆った最初の投入の timestamp でない");
  assert.strictEqual(chunk.generation, 7, "覆った最初の投入の世代でない");

  // 対応する投入が無い出力は、timestamp も世代も返さない
  const unmatched = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros + 40_000,
    durationMicros: 20_000,
    nowMs: 3,
  });
  assert.isNull(unmatched.timestampMicros, "対応が無いのに timestamp を返している");
  assert.isNull(unmatched.generation, "対応が無いのに世代を返している");
});

test("AudioPublishCatchUp: 記録を消した後の出力は世代を返さない", () => {
  // 配信ごとの初期化 (reset) で記録を消した後、前の配信の出力が届いた場合。呼び出し側は
  // 世代が無い出力を送らない (閉じた Subgroup へ送らない)
  const catchUp = new AudioPublishCatchUp();
  assert.isTrue(
    catchUp.evaluate({
      timestampMicros: 5_000,
      generation: 3,
      readWallClockMicros: 0n,
      appliedOffsetMicros: null,
      durationMicros: 20_000,
      nowMs: 0,
    }),
    "投入が捨てられている",
  );

  catchUp.reset();

  const chunk = catchUp.recordEncodedChunk({
    timestampMicros: 5_000,
    durationMicros: 20_000,
    nowMs: 1,
  });
  assert.isNull(chunk.timestampMicros, "記録を消したのに timestamp を返している");
  assert.isNull(chunk.generation, "記録を消したのに世代を返している");
});

test("AudioPublishCatchUp: chunk が覆った範囲の開始と末尾を返す", () => {
  // 1 出力 = 1 投入。長さが分からない chunk は先頭の記録 1 つ分を消費する
  const catchUp = new AudioPublishCatchUp();
  const baseMicros = WALL_CLOCK_EPOCH_MICROS;
  const evaluate = (index: number): boolean =>
    catchUp.evaluate({
      timestampMicros: baseMicros + index * FRAME_MICROS,
      generation: 0,
      readWallClockMicros: BigInt(baseMicros + index * FRAME_MICROS),
      appliedOffsetMicros: 0n,
      durationMicros: FRAME_MICROS,
      nowMs: 1_000 + index,
    });
  assert.isTrue(evaluate(0), "1 つ目のフレームを捨てた");
  const result = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros,
    durationMicros: null,
    nowMs: 1_010,
  });
  assert.strictEqual(result.coveredStartMicros, baseMicros, "覆った範囲の開始が違う");
  assert.strictEqual(result.coveredEndMicros, baseMicros + FRAME_MICROS, "覆った範囲の末尾が違う");
  assert.strictEqual(catchUp.snapshot().pendingFrames, 0, "出力が覆う投入の記録が残っている");
});

test("AudioPublishCatchUp: 部分消費のあとの出力は、残りの先頭から覆った範囲を返す", () => {
  // 30 ms の投入に対して 20 ms の出力を返し、残り 10 ms を次の出力が覆う
  const catchUp = new AudioPublishCatchUp();
  const baseMicros = WALL_CLOCK_EPOCH_MICROS;
  assert.isTrue(
    catchUp.evaluate({
      timestampMicros: baseMicros,
      generation: 0,
      readWallClockMicros: BigInt(baseMicros),
      appliedOffsetMicros: 0n,
      durationMicros: 30_000,
      nowMs: 1_000,
    }),
    "30 ms のフレームを捨てた",
  );
  const first = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros,
    durationMicros: 20_000,
    nowMs: 1_010,
  });
  assert.strictEqual(first.coveredStartMicros, baseMicros, "1 回目の開始が違う");
  assert.strictEqual(first.coveredEndMicros, baseMicros + 20_000, "1 回目の末尾が違う");

  // 2 回目は残りの 10 ms (元の投入の 20〜30 ms) を覆う
  const second = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros,
    durationMicros: null,
    nowMs: 1_020,
  });
  assert.strictEqual(second.timestampMicros, baseMicros, "覆う最初の投入が違う");
  assert.strictEqual(second.coveredStartMicros, baseMicros + 20_000, "2 回目の開始が違う");
  assert.strictEqual(second.coveredEndMicros, baseMicros + 30_000, "2 回目の末尾が違う");
  assert.strictEqual(catchUp.snapshot().pendingFrames, 0, "覆いきれない分が残っている");
});

test("AudioPublishCatchUp: 1 つの出力が複数の投入を覆うときは、全体の範囲を返す", () => {
  // 10 ms の投入 2 つに対して 20 ms の chunk が返る構成
  const catchUp = new AudioPublishCatchUp();
  const baseMicros = WALL_CLOCK_EPOCH_MICROS;
  for (let index = 0; index < 2; index++) {
    assert.isTrue(
      catchUp.evaluate({
        timestampMicros: baseMicros + index * 10_000,
        generation: 0,
        readWallClockMicros: BigInt(baseMicros + index * 10_000),
        appliedOffsetMicros: 0n,
        durationMicros: 10_000,
        nowMs: 1_000 + index,
      }),
      `${index} 番目のフレームを捨てた`,
    );
  }
  const result = catchUp.recordEncodedChunk({
    timestampMicros: baseMicros,
    durationMicros: 20_000,
    nowMs: 1_010,
  });
  assert.strictEqual(result.coveredStartMicros, baseMicros, "覆った範囲の開始が違う");
  assert.strictEqual(result.coveredEndMicros, baseMicros + 20_000, "覆った範囲の末尾が違う");
  assert.strictEqual(catchUp.snapshot().pendingFrames, 0, "出力が覆う投入の記録が残っている");
});
