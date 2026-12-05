import { assert, test } from "vite-plus/test";
import { RecentObjectLocations } from "./recentObjectLocations";

test("最近の Object だけを位置で識別し、重複の到着では保持を延長しない", () => {
  const recent = new RecentObjectLocations(2);
  const first = { group: (1n << 62n) - 1n, object: 0n };
  const second = { ...first, object: 1n };
  const third = { group: 0n, object: 0n };
  assert.isFalse(recent.remember(first));
  assert.isFalse(recent.remember(second));
  assert.isTrue(recent.remember({ ...first }));
  assert.isFalse(recent.remember(third));
  assert.isFalse(recent.has(first));
  assert.isTrue(recent.has(second));
  assert.isTrue(recent.has(third));
  recent.clear();
  assert.isFalse(recent.has(second));
  assert.isFalse(recent.has(third));
});
