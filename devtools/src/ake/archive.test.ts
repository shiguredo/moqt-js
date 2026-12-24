import { assert, test } from "vite-plus/test";
import { formatArchiveTimestamp, sessionIcebergArchiveFileName } from "./archive";

/**
 * Iceberg tar のファイル名のテスト
 *
 * ダウンロードのファイル名は、同じセッションでもダウンロードするたびに重ならないよう
 * UTC の秒までを含める。ブラウザのタイムゾーンで変わらないことも確かめる。
 */

test("Iceberg tar のファイル名はセッション ID の先頭 8 文字と UTC の時刻から作る", () => {
  const now = new Date(Date.UTC(2026, 11, 24, 1, 2, 3));
  assert.equal(formatArchiveTimestamp(now), "20261224T010203Z");
  assert.equal(
    sessionIcebergArchiveFileName("0f3c2a1b-4d5e-4f60-8a7b-9c8d7e6f5a4b", now),
    "moqt-devtools-0f3c2a1b-20261224T010203Z.tar",
  );
});
