import { assert, test } from "vite-plus/test";
import {
  applySampleClearKeyEntry,
  isPublisherClearKeyKidPresent,
  listPublisherClearKeyKeyIdOptions,
  normalizeClearKeyKeyId,
  parseClearKeyEntries,
  resolvePublisherClearKey,
  SAMPLE_CLEAR_KEY_ENTRY,
  SAMPLE_CLEAR_KEY_KID,
  SAMPLE_CLEAR_KEY_KID_HEX,
  SAMPLE_CLEAR_KEY_KEY,
  type ClearKeyEntry,
} from "./clearKey";

// ClearKey の KID と content key はともに 16 バイトの値である。CMSF の defaultKID と
// 同じ UUID 表記の KID も入力として受け付け、画面の行から KID を 32 桁の 16 進数、
// 鍵を 32 桁の 16 進数へ正規化したマップを作る。鍵自体はエラーに含めない。
const KEY_ID_UUID = "01234567-89ab-cdef-0123-456789abcdef";
const KEY_ID_HEX = "0123456789abcdef0123456789abcdef";
const KEY_HEX = "00112233445566778899aabbccddeeff";

test("ClearKey の行入力を Shaka Player の drm.clearKeys 形式へ変換する", () => {
  // UUID の区切りを除いた KID と、小文字へ揃えた鍵の組になること。
  const parsed = parseClearKeyEntries([{ kid: KEY_ID_UUID, key: KEY_HEX }]);
  assert.deepEqual(parsed, { [KEY_ID_HEX]: KEY_HEX });
});

test("ClearKey の KID と鍵の 16 進数と大文字を正規化する", () => {
  const parsed = parseClearKeyEntries([
    { kid: `  ${KEY_ID_UUID.toUpperCase()}  `, key: `  ${KEY_HEX.toUpperCase()}  ` },
  ]);
  assert.deepEqual(parsed, { [KEY_ID_HEX]: KEY_HEX });
});

test("ClearKey の複数の行と空の行を受理する", () => {
  const otherKeyId = "fedcba98-7654-3210-fedc-ba9876543210";
  const otherKey = "ffeeddccbbaa99887766554433221100";
  const parsed = parseClearKeyEntries([
    { kid: "", key: "" },
    { kid: KEY_ID_HEX, key: KEY_HEX },
    { kid: "  ", key: "  " },
    { kid: otherKeyId, key: otherKey },
  ]);
  assert.deepEqual(parsed, {
    [KEY_ID_HEX]: KEY_HEX,
    fedcba9876543210fedcba9876543210: otherKey,
  });
});

// 画面のサンプルボタンで入れる値は、実際に parseClearKeyEntries が受理する有効な
// KID と鍵の組でなければならない。KID の正規化結果と Publisher KID の選択値が
// ずれないことも固定する。
test("ClearKey のサンプル値は有効な KID と鍵の組である", () => {
  assert.equal(normalizeClearKeyKeyId(SAMPLE_CLEAR_KEY_KID), SAMPLE_CLEAR_KEY_KID_HEX);
  assert.equal(SAMPLE_CLEAR_KEY_ENTRY.kid, SAMPLE_CLEAR_KEY_KID);
  assert.equal(SAMPLE_CLEAR_KEY_ENTRY.key, SAMPLE_CLEAR_KEY_KEY);
  assert.deepEqual(parseClearKeyEntries([SAMPLE_CLEAR_KEY_ENTRY]), {
    [SAMPLE_CLEAR_KEY_KID_HEX]: SAMPLE_CLEAR_KEY_KEY,
  });
});

// サンプルは空き行を埋め、空き行が無ければ末尾へ足す。既に同じ KID の行があれば
// 重複させず、鍵だけが空のときは補う。
test("applySampleClearKeyEntry: 空き行を埋め、無ければ追加し、同じ KID を重複させない", () => {
  const other: ClearKeyEntry = {
    kid: "fedcba98-7654-3210-fedc-ba9876543210",
    key: "ffeeddccbbaa99887766554433221100",
  };
  assert.deepEqual(applySampleClearKeyEntry([]), [SAMPLE_CLEAR_KEY_ENTRY]);
  assert.deepEqual(applySampleClearKeyEntry([{ kid: "", key: "" }]), [SAMPLE_CLEAR_KEY_ENTRY]);
  assert.deepEqual(applySampleClearKeyEntry([{ kid: " ", key: " " }, other]), [
    SAMPLE_CLEAR_KEY_ENTRY,
    other,
  ]);
  assert.deepEqual(applySampleClearKeyEntry([other, { kid: "", key: "" }]), [
    other,
    SAMPLE_CLEAR_KEY_ENTRY,
  ]);
  assert.deepEqual(applySampleClearKeyEntry([other]), [other, SAMPLE_CLEAR_KEY_ENTRY]);

  const existingSample = [{ kid: SAMPLE_CLEAR_KEY_KID, key: SAMPLE_CLEAR_KEY_KEY }];
  assert.strictEqual(applySampleClearKeyEntry(existingSample), existingSample);
  const existingSampleHex = [{ kid: SAMPLE_CLEAR_KEY_KID_HEX, key: SAMPLE_CLEAR_KEY_KEY }];
  assert.strictEqual(applySampleClearKeyEntry(existingSampleHex), existingSampleHex);
  assert.deepEqual(applySampleClearKeyEntry([{ kid: SAMPLE_CLEAR_KEY_KID, key: "" }]), [
    SAMPLE_CLEAR_KEY_ENTRY,
  ]);
});

test("ClearKey の入力が空なら空のマップを返す", () => {
  assert.deepEqual(parseClearKeyEntries([]), {});
  assert.deepEqual(parseClearKeyEntries([{ kid: "", key: "" }]), {});
  assert.deepEqual(
    parseClearKeyEntries([
      { kid: "  ", key: "" },
      { kid: "", key: "\t" },
    ]),
    {},
  );
});

test("ClearKey の KID や鍵の形式が不正なら行番号付きで拒否する", () => {
  const cases: { readonly entries: readonly ClearKeyEntry[]; readonly expected: RegExp }[] = [
    // KID が 16 バイトではない
    {
      entries: [{ kid: "0123456789abcdef", key: KEY_HEX }],
      expected: /invalid ClearKey key ID on row 1/,
    },
    // UUID の区切りが正しくない
    {
      entries: [{ kid: "01234567-89ab-cdef-0123", key: KEY_HEX }],
      expected: /invalid ClearKey key ID on row 1/,
    },
    // 鍵が 16 バイトではない
    {
      entries: [{ kid: KEY_ID_HEX, key: "0011223344556677" }],
      expected: /invalid ClearKey key on row 1/,
    },
    // KID だけが入力された行
    {
      entries: [{ kid: KEY_ID_HEX, key: "" }],
      expected: /invalid ClearKey key on row 1/,
    },
    // 鍵だけが入力された行
    {
      entries: [{ kid: "", key: KEY_HEX }],
      expected: /invalid ClearKey key ID on row 1/,
    },
    // 2 行目の誤りは 2 行目として報告する
    {
      entries: [
        { kid: "", key: "" },
        { kid: "not-a-kid", key: KEY_HEX },
      ],
      expected: /invalid ClearKey key ID on row 2/,
    },
  ];
  for (const testCase of cases) {
    assert.throws(() => parseClearKeyEntries(testCase.entries), testCase.expected);
  }
});

test("ClearKey の同じ KID が複数あれば重複として拒否する", () => {
  // UUID 表記と 16 進数表記は同じ KID であるため、正規化後の値で重複を判定する。
  const entries: ClearKeyEntry[] = [
    { kid: KEY_ID_UUID, key: KEY_HEX },
    { kid: KEY_ID_HEX.toUpperCase(), key: KEY_HEX },
  ];
  assert.throws(() => parseClearKeyEntries(entries), /duplicate ClearKey key ID on row 2/);
});

test("ClearKey の鍵の値をエラーメッセージに含めない", () => {
  const invalidKey = "not-a-valid-secret-key";
  let message = "";
  try {
    parseClearKeyEntries([{ kid: KEY_ID_HEX, key: invalidKey }]);
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  assert.equal(message, "invalid ClearKey key on row 1: expected 32 hexadecimal digits");
});

test("resolvePublisherClearKey: 選んだ KID から暗号化用の KID と鍵を解決する", () => {
  const entries: ClearKeyEntry[] = [{ kid: KEY_ID_UUID, key: KEY_HEX }];

  // 選択が空なら暗号化しない
  assert.deepEqual(resolvePublisherClearKey(entries, ""), { ok: true, clearKey: null });

  // UUID 表記の KID は 32 桁の 16 進数と UUID 表記の両方を受ける
  const resolved = resolvePublisherClearKey(entries, KEY_ID_UUID);
  if (!resolved.ok || resolved.clearKey === null) {
    assert.fail("ClearKey の解決に失敗した");
  }
  assert.deepEqual(
    Array.from(resolved.clearKey.defaultKID),
    [
      0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd,
      0xef,
    ],
  );
  assert.equal(resolved.clearKey.defaultKIDUuid, KEY_ID_UUID);
  assert.deepEqual(Array.from(resolved.clearKey.contentKey), Array.from(parseHexBytes(KEY_HEX)));

  // 正規化前の 16 進数 KID でも同じ組が解決できる
  const hexResolved = resolvePublisherClearKey(entries, KEY_ID_HEX.toUpperCase());
  if (!hexResolved.ok || hexResolved.clearKey === null) {
    assert.fail("16 進数 KID の ClearKey 解決に失敗した");
  }
  assert.equal(hexResolved.clearKey.defaultKIDUuid, KEY_ID_UUID);
});

test("resolvePublisherClearKey: 未登録の KID と不正な行を鍵の値を含まずに拒否する", () => {
  const entries: ClearKeyEntry[] = [{ kid: KEY_ID_UUID, key: KEY_HEX }];
  const missing = resolvePublisherClearKey(entries, "fedcba98-7654-3210-fedc-ba9876543210");
  assert.isFalse(missing.ok);
  if (!missing.ok) {
    assert.match(missing.message, /selected publisher ClearKey KID is not configured/);
    assert.notInclude(missing.message, KEY_HEX);
    assert.notInclude(missing.message, "fedcba98-7654-3210-fedc-ba9876543210");
  }

  const invalidKey = "not-a-valid-key";
  const invalidRow = resolvePublisherClearKey([{ kid: KEY_ID_UUID, key: invalidKey }], KEY_ID_HEX);
  assert.isFalse(invalidRow.ok);
  if (!invalidRow.ok) {
    assert.match(invalidRow.message, /invalid ClearKey key on row 1/);
    assert.notInclude(invalidRow.message, invalidKey);
  }

  const invalidSelection = resolvePublisherClearKey(entries, "not-a-kid");
  assert.isFalse(invalidSelection.ok);
  if (!invalidSelection.ok) {
    assert.match(invalidSelection.message, /invalid ClearKey key ID/);
  }
});

test("listPublisherClearKeyKeyIdOptions: 形式を満たす KID だけを重複なく候補にする", () => {
  const otherKeyId = "fedcba98-7654-3210-fedc-ba9876543210";
  const options = listPublisherClearKeyKeyIdOptions([
    { kid: KEY_ID_UUID, key: KEY_HEX },
    { kid: "", key: "" },
    { kid: "not-a-kid", key: KEY_HEX },
    { kid: KEY_ID_HEX.toUpperCase(), key: KEY_HEX },
    { kid: otherKeyId, key: KEY_HEX },
  ]);
  assert.deepEqual(options, [
    { keyId: KEY_ID_HEX, label: KEY_ID_UUID },
    { keyId: "fedcba9876543210fedcba9876543210", label: otherKeyId },
  ]);
});

// 行の削除後に Publisher KID の選択を解除してよいかは、削除された行の KID ではなく
// 残りの行に選択中の KID が存在するかで決める。KID を編集した行を削除する場合や、
// 同じ KID の行が残る場合もこの判定で扱う。
test("isPublisherClearKeyKidPresent: 選択中 KID が残りの行に存在するか判定する", () => {
  assert.isTrue(isPublisherClearKeyKidPresent("", []));
  assert.isTrue(isPublisherClearKeyKidPresent(KEY_ID_HEX, [{ kid: KEY_ID_UUID, key: KEY_HEX }]));
  assert.isTrue(isPublisherClearKeyKidPresent(KEY_ID_UUID, [{ kid: KEY_ID_HEX, key: KEY_HEX }]));
  assert.isTrue(
    isPublisherClearKeyKidPresent(KEY_ID_HEX, [
      { kid: KEY_ID_UUID, key: KEY_HEX },
      { kid: KEY_ID_HEX, key: KEY_HEX },
    ]),
  );
  assert.isFalse(isPublisherClearKeyKidPresent(KEY_ID_HEX, [{ kid: "not-a-kid", key: KEY_HEX }]));
  assert.isFalse(isPublisherClearKeyKidPresent(KEY_ID_HEX, []));
});

// 入力途中の KID を画面側で判定するためのヘルパー。空文字や形式の不正な値は
// 例外にせず null を返し、正規化できる値だけを 32 桁の小文字 16 進数にする。
test("normalizeClearKeyKeyId: 空文字と不正な値を null にし、有効な KID を正規化する", () => {
  assert.isNull(normalizeClearKeyKeyId(""));
  assert.isNull(normalizeClearKeyKeyId("   "));
  assert.isNull(normalizeClearKeyKeyId("not-a-kid"));
  assert.equal(normalizeClearKeyKeyId(`  ${KEY_ID_UUID.toUpperCase()}  `), KEY_ID_HEX);
  assert.equal(normalizeClearKeyKeyId(KEY_ID_HEX.toUpperCase()), KEY_ID_HEX);
});

/** 16 進文字列をバイト列へ変換する (期待値の固定用) */
function parseHexBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}
