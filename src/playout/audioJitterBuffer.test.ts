/** パケットレベル jitter buffer の受け入れ条件。実クラスと差し替え可能な時計だけで検証する。 */
import { test, assert } from "vite-plus/test";
import { AudioJitterBuffer, type AudioJitterPacket } from "./audioJitterBuffer";

/** テスト用の決定的な時計とタイマー。jitter buffer の時計・タイマー境界へ注入する */
class ManualClock {
  nowMs = 0;
  private readonly timers: { atMs: number; callback: () => void; id: number }[] = [];
  private nextId = 1;
  now = (): number => this.nowMs;
  setTimer = (callback: () => void, delayMs: number): unknown => {
    const id = this.nextId++;
    this.timers.push({ atMs: this.nowMs + Math.max(0, delayMs), callback, id });
    return id;
  };
  clearTimer = (timer: unknown): void => {
    const index = this.timers.findIndex((timerEntry) => timerEntry.id === timer);
    if (index !== -1) this.timers.splice(index, 1);
  };
  advanceBy(deltaMs: number): void {
    this.nowMs += deltaMs;
  }
  /** 期限の来たタイマーを時刻順に実行する */
  runDueTimers(): void {
    for (;;) {
      const due = this.timers
        .filter((timer) => timer.atMs <= this.nowMs)
        .sort((left, right) => left.atMs - right.atMs)[0];
      if (due === undefined) return;
      this.timers.splice(this.timers.indexOf(due), 1);
      due.callback();
    }
  }
}

interface PacketValue {
  readonly name: string;
  readonly flushed?: boolean;
}

/** 目標再生時刻をタイムスタンプに 50 ms を足した値にする設定 */
function createBuffer(
  clock: ManualClock,
  max?: Partial<{
    maxInFlight: number;
    maxQueuedPackets: number;
    maxQueuedBytes: number;
    maxLateMs: number;
  }>,
) {
  const decodedPackets: { packet: AudioJitterPacket<PacketValue>; atMs: number }[] = [];
  let accept = true;
  const buffer = new AudioJitterBuffer<PacketValue>({
    targetPerformanceMs: (timestampMicros) => timestampMicros / 1_000 + 50,
    decode: (packet) => {
      if (!accept) return false;
      decodedPackets.push({ packet, atMs: clock.nowMs });
      return true;
    },
    nowMs: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    decodeLeadMs: 25,
    ...max,
  });
  return {
    buffer,
    decodedPackets,
    setAccept: (value: boolean) => {
      accept = value;
    },
  };
}

function packet(timestampMicros: number, name: string, bytes = 100, flushed = false) {
  return { timestampMicros, arrivalWallClockMs: 0, bytes, flushed, value: { name, flushed } };
}

test("パケットはタイムスタンプ順に並び、目標時刻の decodeLead 前に復号へ渡る", () => {
  const clock = new ManualClock();
  const { buffer, decodedPackets } = createBuffer(clock);
  // 受信順は前後していても、媒体時刻の順に復号へ渡す
  buffer.insert(packet(20_000, "second"));
  buffer.insert(packet(0, "first"));
  assert.deepEqual(decodedPackets, [], "最初のパケットも目標時刻まで待つこと");
  clock.advanceBy(25);
  clock.runDueTimers();
  assert.deepEqual(
    decodedPackets.map((entry) => entry.packet.value.name),
    ["first"],
  );
  clock.advanceBy(50);
  clock.runDueTimers();
  assert.deepEqual(
    decodedPackets.map((entry) => entry.packet.value.name),
    ["first", "second"],
  );
  assert.equal(buffer.snapshot().submitted, 2);
  buffer.noteDecoded();
  buffer.noteDecoded();
  assert.equal(buffer.snapshot().decoded, 2);
  assert.equal(buffer.snapshot().inFlight, 0);
});

test("同時に復号へ渡す件数に上限を設け、出力が届くと次を渡す", () => {
  const clock = new ManualClock();
  const { buffer, decodedPackets } = createBuffer(clock, { maxInFlight: 1 });
  for (let index = 0; index < 3; index++) {
    buffer.insert(packet(index * 1_000, `frame${index}`));
  }
  clock.advanceBy(100);
  clock.runDueTimers();
  assert.deepEqual(
    decodedPackets.map((entry) => entry.packet.value.name),
    ["frame0"],
  );
  assert.equal(buffer.snapshot().inFlight, 1, "出力を待つ間は次のパケットを復号へ渡さないこと");
  buffer.noteDecoded();
  assert.deepEqual(
    decodedPackets.map((entry) => entry.packet.value.name),
    ["frame0", "frame1"],
  );
});

test("既に復号へ渡した時刻より古いパケットと、再生時刻を過ぎたパケットを捨てる", () => {
  const clock = new ManualClock();
  const { buffer, decodedPackets } = createBuffer(clock, { maxLateMs: 100 });
  buffer.insert(packet(20_000, "first"));
  clock.advanceBy(45);
  clock.runDueTimers();
  // 復号済みの時刻より古いパケットは、復号器の順序を壊さないよう捨てる
  buffer.insert(packet(10_000, "older"));
  assert.equal(buffer.snapshot().droppedLate, 1);
  assert.deepEqual(
    decodedPackets.map((entry) => entry.packet.value.name),
    ["first"],
  );
  // 目標時刻 + 許容を過ぎたパケットは、今復号しても間に合わないため捨てる
  clock.advanceBy(1_000);
  buffer.insert(packet(100_000, "stale"));
  assert.equal(buffer.snapshot().droppedLate, 2);
  assert.deepEqual(
    decodedPackets.map((entry) => entry.packet.value.name),
    ["first"],
  );
});

test("件数とバイト数の上限を超えたら古いパケットから捨てる", () => {
  const clock = new ManualClock();
  const { buffer, decodedPackets } = createBuffer(clock, {
    maxQueuedPackets: 2,
    maxQueuedBytes: 150,
  });
  buffer.insert(packet(0, "first", 100));
  buffer.insert(packet(20_000, "second", 100));
  assert.equal(buffer.snapshot().queuedPackets, 1, "バイト上限を超えた古いパケットを捨てること");
  buffer.insert(packet(40_000, "third", 10));
  buffer.insert(packet(60_000, "fourth", 10));
  assert.equal(buffer.snapshot().queuedPackets, 2);
  assert.equal(buffer.snapshot().droppedOverflow, 2);
  clock.advanceBy(100);
  clock.runDueTimers();
  assert.deepEqual(
    decodedPackets.map((entry) => entry.packet.value.name),
    ["third", "fourth"],
  );
});

test("flush は再生時刻を待たず、保持しているパケットをすべて順に復号へ渡す", () => {
  const clock = new ManualClock();
  const { buffer, decodedPackets } = createBuffer(clock);
  buffer.insert(packet(0, "first", 100, true));
  buffer.insert(packet(20_000, "second"));
  assert.deepEqual(decodedPackets, []);
  assert.equal(buffer.flush(), 2);
  assert.deepEqual(
    decodedPackets.map((entry) => ({
      name: entry.packet.value.name,
      flushed: entry.packet.flushed,
    })),
    [
      { name: "first", flushed: true },
      { name: "second", flushed: false },
    ],
  );
  assert.equal(buffer.snapshot().queuedPackets, 0);
  assert.equal(buffer.snapshot().submitted, 2);
});

test("復号器が受け付けない間はパケットを保持し、次の機会に再試行する", () => {
  const clock = new ManualClock();
  const { buffer, decodedPackets, setAccept } = createBuffer(clock);
  setAccept(false);
  buffer.insert(packet(0, "first"));
  clock.advanceBy(25);
  clock.runDueTimers();
  assert.deepEqual(decodedPackets, []);
  assert.equal(buffer.snapshot().queuedPackets, 1, "受け付けなかったパケットを失わないこと");
  setAccept(true);
  clock.advanceBy(5);
  clock.runDueTimers();
  assert.deepEqual(
    decodedPackets.map((entry) => entry.packet.value.name),
    ["first"],
  );
});

test("clear は保持と復号待ちを捨て、次の購読に持ち越さない", () => {
  const clock = new ManualClock();
  const { buffer, decodedPackets } = createBuffer(clock);
  buffer.insert(packet(0, "first"));
  clock.advanceBy(25);
  clock.runDueTimers();
  buffer.insert(packet(60_000, "second"));
  buffer.clear();
  assert.deepEqual(buffer.snapshot(), {
    queuedPackets: 0,
    queuedBytes: 0,
    inFlight: 0,
    submitted: 1,
    decoded: 0,
    droppedLate: 0,
    droppedOverflow: 0,
  });
  clock.advanceBy(1_000);
  clock.runDueTimers();
  assert.deepEqual(
    decodedPackets.map((entry) => entry.packet.value.name),
    ["first"],
  );
});

test("refresh は目標時刻の変化に合わせてタイマーを張り直す", () => {
  const clock = new ManualClock();
  let targetMs = 100;
  const decoded: string[] = [];
  const buffer = new AudioJitterBuffer<PacketValue>({
    targetPerformanceMs: () => targetMs,
    decode: (entry) => {
      decoded.push(entry.value.name);
      return true;
    },
    nowMs: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    decodeLeadMs: 25,
  });
  buffer.insert(packet(1_000, "first"));
  clock.advanceBy(20);
  clock.runDueTimers();
  assert.deepEqual(decoded, [], "当初の目標時刻までは待つこと");
  targetMs = 30;
  buffer.refresh();
  clock.runDueTimers();
  assert.deepEqual(decoded, ["first"], "目標が早まったら待たずに復号すること");
});
