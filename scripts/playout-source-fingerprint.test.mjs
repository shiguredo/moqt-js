/** 計測入力のハッシュが、ファイルの内容と相対パスの集合を識別することを確かめる。 */
import { test, assert } from "vite-plus/test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprintFiles, fingerprintTree } from "./playout-source-fingerprint.mjs";

test("ファイルとディレクトリの内容変更を識別する", () => {
  const directory = mkdtempSync(join(tmpdir(), "playout-fingerprint-"));
  try {
    writeFileSync(join(directory, "a.txt"), "one");
    mkdirSync(join(directory, "nested"));
    writeFileSync(join(directory, "nested", "b.txt"), "two");
    const tree = fingerprintTree(directory);
    assert.deepEqual(Object.keys(tree.files), ["a.txt", "nested/b.txt"]);
    assert.equal(tree.sha256, fingerprintTree(directory).sha256);
    // 内容が変われば、同じ相対パス構成でもツリー全体のハッシュが変わる。
    writeFileSync(join(directory, "nested", "b.txt"), "changed");
    assert.notEqual(tree.sha256, fingerprintTree(directory).sha256);
    const files = fingerprintFiles([join(directory, "a.txt")]);
    assert.match(Object.values(files)[0], /^[0-9a-f]{64}$/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
