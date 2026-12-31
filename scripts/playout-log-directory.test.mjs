/** 計測の保存先が既定のままであることと、PLAYOUT_LOG_DIR で上書きできることを確かめる。 */
import { test, assert } from "vite-plus/test";
import { resolve } from "node:path";
import {
  DEFAULT_PLAYOUT_LOG_DIRECTORY,
  resolvePlayoutLogDirectory,
} from "./playout-log-directory.mjs";

test("PLAYOUT_LOG_DIR が無ければ既存の保存先を使う", () => {
  const cwd = "/work/moqt-js";
  assert.equal(
    resolvePlayoutLogDirectory({ env: {}, cwd }),
    resolve(cwd, DEFAULT_PLAYOUT_LOG_DIRECTORY),
  );
  // 空文字は未指定として扱い、空のディレクトリへ保存しない。
  assert.equal(
    resolvePlayoutLogDirectory({ env: { PLAYOUT_LOG_DIR: "" }, cwd }),
    resolve(cwd, DEFAULT_PLAYOUT_LOG_DIRECTORY),
  );
});

test("PLAYOUT_LOG_DIR で既定の保存先を上書きできる", () => {
  const cwd = "/work/moqt-js";
  // 相対パスは作業ディレクトリ基準で解決する。
  assert.equal(
    resolvePlayoutLogDirectory({ env: { PLAYOUT_LOG_DIR: "tmp/playout-logs" }, cwd }),
    resolve(cwd, "tmp/playout-logs"),
  );
  // 絶対パスはそのまま使う。
  assert.equal(
    resolvePlayoutLogDirectory({ env: { PLAYOUT_LOG_DIR: "/var/log/playout" }, cwd }),
    "/var/log/playout",
  );
});

test("呼び出し側が既定の保存先を指定できる", () => {
  const cwd = "/work/moqt-js";
  assert.equal(
    resolvePlayoutLogDirectory({
      env: {},
      cwd,
      defaultDirectory: "investigation-logs/devtools-audio-latency",
    }),
    resolve(cwd, "investigation-logs/devtools-audio-latency"),
  );
});
