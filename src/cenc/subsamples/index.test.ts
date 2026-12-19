import { test, assert } from "vite-plus/test";
import { Av1SubsampleMapper } from "./av1";
import { createVideoCencSubsampleMapper } from "./index";
import { Vp9SubsampleMapper } from "./vp9";

// factory は codec ごとの具象 mapper を返し、設定をその mapper へ渡す。H.265 の
// 有効な hvcC を使う経路は hevc.test.ts で検証するため、ここでは dispatch と
// description の受け渡しをエラー経路も含めて確認する。
test("createVideoCencSubsampleMapper: codec ごとの mapper と設定を渡す", () => {
  assert.instanceOf(createVideoCencSubsampleMapper("vp9"), Vp9SubsampleMapper);
  assert.instanceOf(createVideoCencSubsampleMapper("av1"), Av1SubsampleMapper);
  assert.instanceOf(
    createVideoCencSubsampleMapper("av1", {
      description: new Uint8Array([0x81, 0x00, 0x00, 0x00]),
    }),
    Av1SubsampleMapper,
  );

  // AV1 の description が mapper に渡らないと、短い av1C の拒否にならない
  assert.throws(
    () => createVideoCencSubsampleMapper("av1", { description: new Uint8Array([0]) }),
    /expected at least 4 bytes/,
  );

  // H.265 は description 必須であり、渡した場合は hvcC として解析される
  assert.throws(
    () => createVideoCencSubsampleMapper("h265"),
    /description is required for HEVC subsample mapping/,
  );
  assert.throws(
    () =>
      createVideoCencSubsampleMapper("h265", {
        description: new Uint8Array([0]),
      }),
    /expected at least 23 bytes/,
  );
  assert.throws(
    () =>
      createVideoCencSubsampleMapper("h265", {
        description: new Uint8Array(23),
      }),
    /configurationVersion 0 is not supported/,
  );
});
