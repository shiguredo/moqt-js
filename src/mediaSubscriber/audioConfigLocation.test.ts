import { assert, test } from "vite-plus/test";
import { AudioConfigLocation } from "./audioConfigLocation";

test("音声の設定は欠落の後で届いても、すでに受け取った設定より新しければ適用できる", () => {
  const configuration = new AudioConfigLocation();
  assert.isTrue(configuration.accept({ groupId: 10n, objectId: 0n }));
  // 位置 13 の PCM を復号済みでも、設定の直近は位置 10 なので位置 12 の設定を拾える。
  assert.isTrue(configuration.accept({ groupId: 12n, objectId: 0n }));
  assert.isFalse(configuration.accept({ groupId: 11n, objectId: 4n }));
  assert.isFalse(configuration.accept({ groupId: 12n, objectId: 0n }));
  assert.isTrue(configuration.accept({ groupId: 12n, objectId: 1n }));
  configuration.reset();
  assert.isTrue(configuration.accept({ groupId: 0n, objectId: 0n }));
});
