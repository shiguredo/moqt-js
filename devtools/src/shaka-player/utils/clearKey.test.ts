import { assert, test } from "vite-plus/test";
import { parseClearKeys } from "./clearKey";

// Shaka Player の drm.clearKeys は KID と content key を 16 バイトの値として扱う。
// CMSF の defaultKID と同じ UUID 表記の KID も入力として受け付け、Shaka Player へは
// 16 進数の文字列で渡す。鍵自体は画面の入力欄から渡し、エラーには含めない。
const KEY_ID_UUID = "01234567-89ab-cdef-0123-456789abcdef";
const KEY_ID_HEX = "0123456789abcdef0123456789abcdef";
const KEY_HEX = "00112233445566778899aabbccddeeff";

test("ClearKey の KID:KEY を Shaka Player の drm.clearKeys 形式へ変換する", () => {
  // UUID の区切りを除いた KID と、小文字へ揃えた鍵の組になること。
  const parsed = parseClearKeys(`${KEY_ID_UUID}:${KEY_HEX}`);
  assert.deepEqual(parsed, { [KEY_ID_HEX]: KEY_HEX });
});

test("ClearKey の KID の 16 進数と大文字を正規化する", () => {
  const parsed = parseClearKeys(`  ${KEY_ID_UUID.toUpperCase()}:${KEY_HEX.toUpperCase()}  `);
  assert.deepEqual(parsed, { [KEY_ID_HEX]: KEY_HEX });
});

test("ClearKey の複数行と空行を受理する", () => {
  const otherKeyId = "fedcba98-7654-3210-fedc-ba9876543210";
  const otherKey = "ffeeddccbbaa99887766554433221100";
  const parsed = parseClearKeys(`\n${KEY_ID_HEX}:${KEY_HEX}\r\n\r\n${otherKeyId}:${otherKey}\n`);
  assert.deepEqual(parsed, {
    [KEY_ID_HEX]: KEY_HEX,
    fedcba9876543210fedcba9876543210: otherKey,
  });
});

test("ClearKey の入力が空なら空のマップを返す", () => {
  assert.deepEqual(parseClearKeys(""), {});
  assert.deepEqual(parseClearKeys("  \n\n\t"), {});
});

test("ClearKey の KID や鍵の形式が不正なら行番号付きで拒否する", () => {
  const cases: { readonly input: string; readonly expected: RegExp }[] = [
    // 区切りが無い
    { input: KEY_ID_HEX, expected: /invalid ClearKey entry on line 1: expected KID:KEY/ },
    // 区切りが 2 つ以上ある
    {
      input: `${KEY_ID_HEX}:${KEY_HEX}:${KEY_HEX}`,
      expected: /invalid ClearKey entry on line 1: expected KID:KEY/,
    },
    // KID が 16 バイトではない
    { input: `0123456789abcdef:${KEY_HEX}`, expected: /invalid ClearKey key ID on line 1/ },
    // UUID の区切りが正しくない
    { input: `01234567-89ab-cdef-0123:${KEY_HEX}`, expected: /invalid ClearKey key ID on line 1/ },
    // 鍵が 16 バイトではない
    { input: `${KEY_ID_HEX}:0011223344556677`, expected: /invalid ClearKey key on line 1/ },
    // 2 行目の誤りは 2 行目として報告する
    { input: `\nnot-a-kid:${KEY_HEX}`, expected: /invalid ClearKey key ID on line 2/ },
  ];
  for (const testCase of cases) {
    assert.throws(() => parseClearKeys(testCase.input), testCase.expected);
  }
});

test("ClearKey の同じ KID が複数あれば重複として拒否する", () => {
  // UUID 表記と 16 進数表記は同じ KID であるため、正規化後の値で重複を判定する。
  const parsed = `${KEY_ID_UUID}:${KEY_HEX}\n${KEY_ID_HEX.toUpperCase()}:${KEY_HEX}`;
  assert.throws(() => parseClearKeys(parsed), /duplicate ClearKey key ID on line 2/);
});

test("ClearKey の鍵の値をエラーメッセージに含めない", () => {
  const invalidKey = "not-a-valid-secret-key";
  let message = "";
  try {
    parseClearKeys(`${KEY_ID_HEX}:${invalidKey}`);
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  assert.equal(message, "invalid ClearKey key on line 1: expected 32 hexadecimal digits");
});
