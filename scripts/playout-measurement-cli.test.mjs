import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, test } from "vite-plus/test";

test("再生計測のヘルプは現行のモードだけを案内する", () => {
  // 音源や relay を用意していなくても、ヘルプだけならブラウザーを起動しない。
  const result = spawnSync(process.execPath, ["scripts/investigate-playout-audio.mjs", "--help"], {
    encoding: "utf8",
    timeout: 5_000,
  });
  assert.equal(result.status, 0, result.stderr);
  for (const mode of ["dsp", "render", "speech", "datagram", "replay", "av", "webrtc"])
    assert.match(result.stdout, new RegExp(`\\b${mode}\\b`));
  assert.notInclude(result.stdout, "deadlines");
  // 波形の回帰は E2E が担うため、削除したモードを案内しない。
  assert.notInclude(result.stdout, "waveform");
});

test("再生計測は使えないモードをブラウザーの起動前に拒否する", () => {
  // 旧実装に依存するモードは、旧ソースを用意しても実行できる入口を残さない。
  const result = spawnSync(
    process.execPath,
    ["scripts/investigate-playout-audio.mjs", "deadlines"],
    {
      encoding: "utf8",
      timeout: 5_000,
    },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.include(result.stderr, "Invalid investigation mode: deadlines");
});

test("波形の回帰は E2E へ移し、計測スクリプトのモードから外す", () => {
  // 波形比較は E2E の resampling と low-pitch が回帰ゲートであり、重複計測を復活させない。
  const result = spawnSync(
    process.execPath,
    ["scripts/investigate-playout-audio.mjs", "waveform"],
    { encoding: "utf8", timeout: 5_000 },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.include(result.stderr, "Invalid investigation mode: waveform");
});

test("WebRTC 集計は現行の 4 系統と保存した伸長の実績を読む", () => {
  const directory = mkdtempSync(join(tmpdir(), "playout-summary-"));
  try {
    // 集計器へ実ファイルを渡す。波形照合の精度は専用のテストで確認する。
    const caseName = "webrtc|julius|clean|48000";
    const branchNames = ["input", "webrtc", "current", "decoded"];
    writeFileSync(
      join(directory, "environment.json"),
      JSON.stringify({
        browser: "Chromium",
        selectedCases: [{ caseName, stage: "webrtc" }],
        sourceTree: { sha256: "source" },
        speechInputs: { sha256: "speech" },
      }),
    );
    const packets = [0, 1].map((sequence) => ({
      sequence,
      timestamp: sequence * 960,
      releasedAtMs: sequence * 20,
      bytes: 3,
      payload: [0xf8, 0xff, 0xfe],
    }));
    const caseFile = join(directory, `${caseName}.json`);
    const recording = {
      valid: true,
      sourcesUnchanged: true,
      arrivalStage: "receiver-transform",
      encodedReplay: { maximumError: 0, mismatchedFrames: 0, decodedCount: 2, errors: [] },
      packets,
      sentPackets: packets,
      decodedFrames: [{ timestamp: 0 }, { timestamp: 20_000 }],
      branchNames,
      captureSamples: 1920,
      contextRate: 48_000,
      preemptiveExpansionMs: 2,
      contextPlayback: { supported: false },
    };
    writeFileSync(caseFile, JSON.stringify(recording));
    const pcm = Buffer.alloc(recording.captureSamples * 4);
    for (let index = 0; index < recording.captureSamples; index++)
      pcm.writeFloatLE(Math.sin(index / 17) * 0.15, index * 4);
    for (const branch of branchNames)
      writeFileSync(join(directory, `${caseName}-${branch}.f32`), pcm);
    const summarize = () =>
      spawnSync(process.execPath, ["scripts/summarize-webrtc-playout.mjs", directory], {
        encoding: "utf8",
        timeout: 5_000,
      });
    const result = summarize();
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.cases, 1);
    assert.deepEqual(Object.keys(summary.rows[0].rawHashes), branchNames);
    assert.equal(summary.rows[0].preemptiveExpansionMs, 2);
    assert.notProperty(summary.rows[0], "commonClockReplay");

    // 旧 SDK の出力を第 5 系統に持つ記録は、現在の収録として集計しない。
    writeFileSync(join(directory, `${caseName}-comparison.f32`), pcm);
    writeFileSync(
      caseFile,
      JSON.stringify({ ...recording, branchNames: [...branchNames, "comparison"] }),
    );
    const old = summarize();
    assert.equal(old.status, 1);
    assert.include(old.stderr, "現在の 4 系統がそろっていること");
  } finally {
    rmSync(directory, { recursive: true });
  }
});
