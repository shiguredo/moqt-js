import { test, assert } from "vite-plus/test";
import { LocmafEncryptionQueue, type LocmafEncryptionTask } from "./locmafEncryptionQueue";

/** 手動で解決できる Promise を作る (非同期処理の完了順を固定するため) */
function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
} {
  let resolve: (value: T) => void = () => {};
  let reject: (reason: unknown) => void = () => {};
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/** Promise の完了を待つ (キューが内部でつなぐ Promise を進めるため) */
async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

// 非同期の暗号化が遅い sample があっても、送信は到着順で行う。後続の sample が
// 先に暗号化を終えても、先の sample の send より前に送らない。
test("LocmafEncryptionQueue: 暗号化の完了順に関わらず send を FIFO で実行する", async () => {
  const queue = new LocmafEncryptionQueue();
  const first = createDeferred<string>();
  const events: string[] = [];
  const addTask = (name: string, pending: Promise<string>): void => {
    queue.enqueue({
      isCurrent: () => true,
      encrypt: async () => {
        events.push(`encrypt-start-${name}`);
        return pending;
      },
      send: (value) => {
        events.push(`send-${value}`);
      },
      onError: (error) => {
        assert.fail(`onError が呼ばれた: ${String(error)}`);
      },
    });
  };
  addTask("first", first.promise);
  addTask("second", Promise.resolve("second"));
  await flushMicrotasks();
  // 先頭の暗号化が終わるまで 2 件目は開始しない
  assert.deepEqual(events, ["encrypt-start-first"]);
  first.resolve("first");
  await flushMicrotasks();
  assert.deepEqual(events, [
    "encrypt-start-first",
    "send-first",
    "encrypt-start-second",
    "send-second",
  ]);
});

// reset 後は、以前の世代に積んだ処理を実行しない。暗号化待ちの処理が後から完了しても
// 送信やエラー報告をしない。
test("LocmafEncryptionQueue: reset した世代の処理は送信もエラー報告も行わない", async () => {
  const queue = new LocmafEncryptionQueue();
  const pending = createDeferred<string>();
  const events: string[] = [];
  queue.enqueue({
    isCurrent: () => true,
    encrypt: () => pending.promise,
    send: () => {
      events.push("send");
    },
    onError: (error) => {
      assert.fail(`onError が呼ばれた: ${String(error)}`);
    },
  });
  await flushMicrotasks();
  queue.reset();
  pending.resolve("old");
  await flushMicrotasks();
  assert.deepEqual(events, []);

  // 新しい世代の処理は実行する
  queue.enqueue({
    isCurrent: () => true,
    encrypt: async () => "new",
    send: (value) => {
      events.push(`send-${value}`);
    },
    onError: () => assert.fail("新しい世代で onError が呼ばれた"),
  });
  await flushMicrotasks();
  assert.deepEqual(events, ["send-new"]);
});

// 暗号化が失敗したら現在の配信として onError へ渡し、次の処理は実行する。
// 未処理の rejection にしない。
test("LocmafEncryptionQueue: 失敗を onError へ渡し、後続の処理を続ける", async () => {
  const queue = new LocmafEncryptionQueue();
  const errors: unknown[] = [];
  const events: string[] = [];
  queue.enqueue({
    isCurrent: () => true,
    encrypt: async () => {
      throw new Error("encryption failed");
    },
    send: () => {
      events.push("send-first");
    },
    onError: (error) => {
      errors.push(error);
    },
  });
  queue.enqueue({
    isCurrent: () => true,
    encrypt: async () => "second",
    send: (value) => {
      events.push(`send-${value}`);
    },
    onError: () => assert.fail("2 件目で onError が呼ばれた"),
  });
  await flushMicrotasks();
  assert.lengthOf(errors, 1);
  assert.instanceOf(errors[0], Error);
  assert.deepEqual(events, ["send-second"]);
});

// 暗号化の待機中に停止・再配信された古い処理の失敗は、新しい配信の状態を
// 上書きしないよう onError を呼ばない。
test("LocmafEncryptionQueue: reset 後の古い失敗は onError を呼ばない", async () => {
  const queue = new LocmafEncryptionQueue();
  const pending = createDeferred<string>();
  let errorReported = false;
  const task: LocmafEncryptionTask<string> = {
    isCurrent: () => true,
    encrypt: () => pending.promise,
    send: () => assert.fail("古い処理の send が呼ばれた"),
    onError: () => {
      errorReported = true;
    },
  };
  queue.enqueue(task);
  await flushMicrotasks();
  queue.reset();
  pending.reject(new Error("stale failure"));
  await flushMicrotasks();
  assert.isFalse(errorReported);
});

// task.isCurrent が暗号化の前に false なら、encrypt 自体を実行しない。
test("LocmafEncryptionQueue: task.isCurrent が false なら encrypt を実行しない", async () => {
  const queue = new LocmafEncryptionQueue();
  const events: string[] = [];
  queue.enqueue({
    isCurrent: () => false,
    encrypt: async () => {
      events.push("encrypt");
      return "value";
    },
    send: () => {
      events.push("send");
    },
    onError: () => {
      events.push("error");
    },
  });
  await flushMicrotasks();
  assert.deepEqual(events, []);
});

// 暗号化の待機中に isCurrent が false (停止・再配信・失敗) になった場合は送信しない。
test("LocmafEncryptionQueue: encrypt 中に isCurrent が false なら send しない", async () => {
  const queue = new LocmafEncryptionQueue();
  const pending = createDeferred<string>();
  let current = true;
  const events: string[] = [];
  queue.enqueue({
    isCurrent: () => current,
    encrypt: () => {
      events.push("encrypt");
      return pending.promise;
    },
    send: () => {
      events.push("send");
    },
    onError: () => {
      events.push("error");
    },
  });
  await flushMicrotasks();
  assert.deepEqual(events, ["encrypt"]);
  current = false;
  pending.resolve("value");
  await flushMicrotasks();
  assert.deepEqual(events, ["encrypt"]);
});

// 失敗した時点で isCurrent が false なら、古い処理のエラーとして報告しない。
test("LocmafEncryptionQueue: 失敗時に isCurrent が false なら onError を呼ばない", async () => {
  const queue = new LocmafEncryptionQueue();
  const pending = createDeferred<string>();
  let current = true;
  const events: string[] = [];
  queue.enqueue({
    isCurrent: () => current,
    encrypt: () => pending.promise,
    send: () => {
      events.push("send");
    },
    onError: () => {
      events.push("error");
    },
  });
  await flushMicrotasks();
  current = false;
  pending.reject(new Error("failure"));
  await flushMicrotasks();
  assert.deepEqual(events, []);
});
