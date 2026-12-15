/**
 * CMSF catalog の inline 初期化データ解決のテスト
 *
 * draft-einarsson-moq-locmaf-02 §6: LOCMAF の購読側は initRef から initDataList の
 * inline エントリを引き、Base64 をデコードして CMAF Header を得る。
 */

import { test, assert } from "vite-plus/test";
import { encodeInlineInitData, resolveCmsfInlineInitData } from "./index";
import type { CmsfCatalog } from "./index";

/**
 * initDataList だけを持つ最小の CMSF catalog を作る
 */
function makeCatalog(initDataList: CmsfCatalog["initDataList"]): CmsfCatalog {
  return { version: "draft-02", tracks: [], initDataList };
}

test("resolveCmsfInlineInitData decodes the referenced inline entry", () => {
  const header = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
  const catalog = makeCatalog([
    { id: "init-video", type: "inline", data: encodeInlineInitData(header) },
  ]);
  assert.deepEqual(
    Array.from(resolveCmsfInlineInitData(catalog, "init-video")),
    Array.from(header),
  );
});

test("resolveCmsfInlineInitData rejects missing and non-inline init data", () => {
  const catalog = makeCatalog([
    { id: "init-video", type: "inline", data: "AAAA" },
    { id: "init-cmaf", type: "track-property", data: "0x01" },
  ]);
  assert.throws(
    () => resolveCmsfInlineInitData(catalog, "init-missing"),
    /initRef 'init-missing' not present in initDataList/,
  );
  assert.throws(() => resolveCmsfInlineInitData(catalog, ""), /initRef must be a non-empty string/);
  assert.throws(
    () => resolveCmsfInlineInitData(catalog, "init-cmaf"),
    /unsupported init data type 'track-property' for initRef 'init-cmaf': only inline init data is supported/,
  );
  // inline でも Base64 が不正なら拒否する
  const broken = makeCatalog([{ id: "init-broken", type: "inline", data: "!!!!" }]);
  assert.throws(
    () => resolveCmsfInlineInitData(broken, "init-broken"),
    /invalid Base64 character '!'/,
  );
});
