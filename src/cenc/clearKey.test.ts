import { assert, test } from "vite-plus/test";
import { clearKeyIdToHex, normalizeClearKeyId, normalizeClearKeyMap } from "./clearKey";

const KEY_ID_UUID = "01234567-89ab-cdef-0123-456789abcdef";
const KEY_ID_HEX = "0123456789abcdef0123456789abcdef";
const KEY_HEX = "000102030405060708090a0b0c0d0e0f";

test("ClearKey のマップを KID hex と 16 バイトの鍵へ正規化する", () => {
  const normalized = normalizeClearKeyMap({
    [KEY_ID_UUID.toUpperCase()]: KEY_HEX.toUpperCase(),
  });
  assert.deepEqual(
    normalized.get(KEY_ID_HEX),
    new Uint8Array(Array.from({ length: 16 }, (_, index) => index)),
  );
  assert.lengthOf(normalized, 1);
});

test("ClearKey の KID は 32 桁の 16 進数または UUID を受理する", () => {
  assert.equal(normalizeClearKeyId(KEY_ID_UUID), KEY_ID_HEX);
  assert.equal(normalizeClearKeyId(KEY_ID_HEX.toUpperCase()), KEY_ID_HEX);
  assert.throws(() => normalizeClearKeyId("not-a-kid"), /invalid ClearKey key ID/);
});

test("ClearKey の KID バイト列を hex へ変換する", () => {
  const bytes = new Uint8Array(16);
  bytes[0] = 0x01;
  bytes[15] = 0xff;
  assert.equal(clearKeyIdToHex(bytes), "010000000000000000000000000000ff");
  assert.throws(() => clearKeyIdToHex(new Uint8Array(15)), /expected 16 bytes, got 15/);
});

test("ClearKey のマップが空なら空の Map を返す", () => {
  assert.equal(normalizeClearKeyMap(undefined).size, 0);
  assert.equal(normalizeClearKeyMap({}).size, 0);
});

test("ClearKey の正規化後に重複する KID を拒否する", () => {
  assert.throws(
    () =>
      normalizeClearKeyMap({
        [KEY_ID_HEX]: KEY_HEX,
        [KEY_ID_UUID]: KEY_HEX,
      }),
    /duplicate ClearKey key ID/,
  );
});

test("ClearKey の鍵の形式が不正なら値を含めずに拒否する", () => {
  const invalidKey = "0011223344556677";
  try {
    normalizeClearKeyMap({ [KEY_ID_HEX]: invalidKey });
    assert.fail("invalid ClearKey key must be rejected");
  } catch (error) {
    assert.instanceOf(error, Error);
    if (error instanceof Error) {
      assert.include(error.message, "invalid ClearKey key: expected 32 hexadecimal digits");
      assert.notInclude(error.message, invalidKey);
    }
  }
});
