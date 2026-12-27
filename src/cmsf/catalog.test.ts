/**
 * CMSF catalog エンコード / デコードのテスト
 *
 * CMSF は MSF catalog の packaging 値集合に `cmaf` / `locmaf` を加える。
 * LOCMAF は locmaf track に `packagingMetadata` の version=0.4 と、CMAF Header を
 * 指す `initRef` を要求する (draft-einarsson-moq-locmaf-02 §5)。
 */

import { test, assert } from "vite-plus/test";
import { decodeCatalogMessage, encodeCatalog } from "../msf/catalogCodec";
import { MSF_PACKAGING_VALUES, resolveLocStreamMapping } from "../msf/version";
import type { Catalog } from "../msf/types";
import {
  CMSF_PACKAGING_VALUES,
  CMSF_SAP_EVENT_TYPE,
  decodeCmsfCatalog,
  encodeCmsfCatalog,
  type CmsfCatalog,
  type CmsfCatalogTrack,
  type CmsfContentProtection,
} from "./index";

/** エンコード結果の JSON を読むための最小の形 */
interface JsonTrack {
  name?: string;
  packaging?: string;
  packagingMetadata?: string;
  initRef?: string;
  label?: string;
}

/** エンコード結果の initDataList を読むための最小の形 */
interface JsonInitData {
  id?: string;
  type?: string;
  data?: string;
}

/** エンコード結果の catalog を読むための最小の形 */
interface JsonCatalog {
  version?: string;
  tracks?: JsonTrack[];
  initDataList?: JsonInitData[];
}

/**
 * テスト用の CMSF catalog を作る
 *
 * 映像と音声は locmaf、event timeline は MSF の eventtimeline とする。
 * locmaf/CMAF の初期化ヘッダは initDataList に inline で置き、各 track の initRef が
 * それを参照する。MSF の loc 相当の role 必須 (codec / bitrate など) も満たす。
 */
function makeCatalog(
  overrides?: Partial<CmsfCatalog>,
  videoOverrides?: Partial<CmsfCatalogTrack>,
  audioOverrides?: Partial<CmsfCatalogTrack>,
): CmsfCatalog {
  const video: CmsfCatalogTrack = {
    name: "video",
    packaging: "locmaf",
    isLive: true,
    role: "video",
    codec: "vp09.00.10.08",
    width: 640,
    height: 360,
    framerate: 30,
    bitrate: 1_000_000,
    packagingMetadata: "version=0.4",
    initRef: "init-video",
    ...videoOverrides,
  };
  const audio: CmsfCatalogTrack = {
    name: "audio",
    packaging: "locmaf",
    isLive: true,
    role: "audio",
    codec: "opus",
    bitrate: 64_000,
    samplerate: 48_000,
    channelConfig: "2",
    packagingMetadata: "version=0.4",
    initRef: "init-audio",
    ...audioOverrides,
  };
  const event: CmsfCatalogTrack = {
    name: "events",
    packaging: "eventtimeline",
    isLive: true,
    role: "eventtimeline",
    eventType: "com.example.cmsf.test",
    mimeType: "application/json",
    depends: ["video", "audio"],
  };
  return {
    version: "draft-02",
    tracks: [video, audio, event],
    initDataList: [
      { id: "init-video", type: "inline", data: "AAAA" },
      { id: "init-audio", type: "inline", data: "BBBB" },
    ],
    ...overrides,
  };
}

/**
 * テスト用の cmaf 映像 track を作る
 *
 * role video の必須フィールド (codec / bitrate / framerate / initRef) を満たす。
 */
function makeCmafVideoTrack(overrides?: Partial<CmsfCatalogTrack>): CmsfCatalogTrack {
  return {
    name: "video",
    packaging: "cmaf",
    isLive: true,
    role: "video",
    codec: "avc1.640028",
    width: 1280,
    height: 720,
    framerate: 30,
    bitrate: 1_000_000,
    initRef: "init-video",
    ...overrides,
  };
}

/**
 * テスト用の cmaf 音声 track を作る
 *
 * role audio の必須フィールド (codec / bitrate / samplerate / channelConfig / initRef) を
 * 満たす。
 */
function makeCmafAudioTrack(overrides?: Partial<CmsfCatalogTrack>): CmsfCatalogTrack {
  return {
    name: "audio",
    packaging: "cmaf",
    isLive: true,
    role: "audio",
    codec: "mp4a.40.5",
    bitrate: 64_000,
    samplerate: 48_000,
    channelConfig: "2",
    initRef: "init-audio",
    ...overrides,
  };
}

/**
 * エンコード結果を JSON として読む
 */
function decodeJson(bytes: Uint8Array): JsonCatalog {
  return JSON.parse(new TextDecoder().decode(bytes)) as JsonCatalog;
}

/**
 * 任意の JSON 値を UTF-8 バイト列にする
 *
 * encodeCmsfCatalog は CMSF の MUST 違反を拒否するため、decode 単体の検証には
 * encode を通さない生の JSON を渡す。
 */
function rawJsonBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

/**
 * decode の検証用に、inline の initDataList を持つ生の CMSF bytes を作る
 */
function rawCmsfBytes(tracks: readonly Record<string, unknown>[]): Uint8Array {
  return rawJsonBytes({
    version: "draft-02",
    tracks,
    initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
  });
}

test("CMSF packaging values are additive to MSF", () => {
  // 既存の MSF 値集合に locmaf / cmaf を混ぜない。CMSF 側の集合だけが拡張される。
  assert.isFalse(MSF_PACKAGING_VALUES.has("cmaf"));
  assert.isFalse(MSF_PACKAGING_VALUES.has("locmaf"));
  assert.isTrue(CMSF_PACKAGING_VALUES.has("cmaf"));
  assert.isTrue(CMSF_PACKAGING_VALUES.has("locmaf"));
  assert.isTrue(CMSF_PACKAGING_VALUES.has("loc"));
  assert.isTrue(CMSF_PACKAGING_VALUES.has("eventtimeline"));
});

test("encodeCmsfCatalog serializes locmaf tracks and initDataList", () => {
  const catalog = makeCatalog();
  const bytes = encodeCmsfCatalog(catalog);
  const json = decodeJson(bytes);

  assert.equal(json.version, "draft-02");
  // initDataList は tracks より後に置く (MSF §5.1.7 の順序を維持する)
  assert.deepEqual(Object.keys(json), ["version", "tracks", "initDataList"]);
  const tracks = json.tracks ?? [];
  assert.equal(tracks.length, 3);
  assert.equal(tracks[0]?.name, "video");
  assert.equal(tracks[0]?.packaging, "locmaf");
  assert.equal(tracks[0]?.packagingMetadata, "version=0.4");
  assert.equal(tracks[0]?.initRef, "init-video");
  assert.equal(tracks[1]?.packaging, "locmaf");
  assert.equal(tracks[1]?.packagingMetadata, "version=0.4");
  assert.equal(tracks[1]?.initRef, "init-audio");
  assert.equal(tracks[2]?.packaging, "eventtimeline");
  const initDataList = json.initDataList ?? [];
  assert.equal(initDataList[0]?.id, "init-video");
  assert.equal(initDataList[0]?.type, "inline");
  assert.equal(initDataList[0]?.data, "AAAA");

  // 入力は変更しない
  assert.equal(catalog.tracks[0]?.packaging, "locmaf");
  assert.equal(catalog.tracks[1]?.packaging, "locmaf");
});

test("encodeCmsfCatalog accepts cmaf tracks with initRef", () => {
  // CMSF は cmaf も追加する。cmaf は locmaf と違って version の packagingMetadata を
  // 要求しない (draft-ietf-moq-cmsf-02 §3.1 / §3.7.1)。
  const video: CmsfCatalogTrack = {
    name: "video",
    packaging: "cmaf",
    isLive: true,
    role: "video",
    codec: "vp09.00.10.08",
    framerate: 30,
    bitrate: 1_000_000,
    initRef: "init-video",
  };
  const catalog: CmsfCatalog = {
    version: "draft-02",
    tracks: [video],
    initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
  };
  const json = decodeJson(encodeCmsfCatalog(catalog));
  const tracks = json.tracks ?? [];
  assert.equal(tracks[0]?.packaging, "cmaf");
  assert.equal(tracks[0]?.packagingMetadata, undefined);
  assert.equal(tracks[0]?.initRef, "init-video");
});

/**
 * draft-ietf-moq-cmsf-02 §2 により、MSF §5.4.1 の「変数参照の一部以外に % を置かない」
 * 制約は CMSF にも適用される。known フィールド、未知の入れ子、contentProtections の
 * 入れ子の文字列を、実際に出力する JSON を parse した値で拒否する。
 */
test("encodeCmsfCatalog rejects literal percent outside variable references (§5.4.1)", () => {
  for (const label of ["100%", "%", "abc%def", "%%", "%a% %", "%%a%%"]) {
    assert.throws(
      () => encodeCmsfCatalog(makeCatalog(undefined, { label })),
      /invalid CMSF catalog: literal % at tracks\[0\]\.label='[^']*' is not allowed per §5\.4\.1/,
    );
  }

  const rootExtension = makeCatalog({
    extra: { list: ["ok", { deeper: "50%" }] },
  } as unknown as Partial<CmsfCatalog>);
  assert.throws(() => encodeCmsfCatalog(rootExtension), /literal % at extra\.list\[1\]\.deeper/);

  const trackExtension = makeCatalog(undefined, {
    custom: { list: ["ok", "10%"] },
  } as unknown as Partial<CmsfCatalogTrack>);
  assert.throws(
    () => encodeCmsfCatalog(trackExtension),
    /literal % at tracks\[0\]\.custom\.list\[1\]/,
  );

  // contentProtections は CMSF の既知フィールドで、入れ子に URL の値を持つ
  const contentProtection = {
    refID: "1",
    defaultKID: ["01234567-89ab-cdef-0123-456789abcdef"],
    scheme: "cenc",
    drmSystem: {
      systemID: "01234567-89ab-cdef-0123-456789abcdef",
      laURL: { url: "https://license.example.com/%20" },
    },
  } satisfies CmsfContentProtection;
  assert.throws(
    () => encodeCmsfCatalog(makeCatalog({ contentProtections: [contentProtection] })),
    /literal % at contentProtections\[0\]\.drmSystem\.laURL\.url/,
  );
});

/**
 * draft-ietf-moq-cmsf-02 §2 / draft-ietf-moq-msf-02 §5.4.1:
 * 受信側の decode に新しい拒否条件を加えない。literal `%` を含む値も wire からは読み取れる
 * ままにする。
 */
test("decodeCmsfCatalog does not reject literal percent field values (§5.4.1)", () => {
  const raw = makeCatalog(undefined, { label: "100%" });
  const decoded = decodeCmsfCatalog(new TextEncoder().encode(JSON.stringify(raw)));
  assert.strictEqual(decoded.tracks[0]?.label, "100%");
});

/**
 * draft-ietf-moq-cmsf-02 §2 / draft-ietf-moq-msf-02 §5.4 / §5.4.1:
 * 発行時は参照を解決せず保持し、object のキーと JSON に出力されない値だけにある `%` は
 * 拒否しない。toJSON の結果を含めた出力が検査対象であることを確認する。
 */
test("encodeCmsfCatalog preserves variable references and ignores keys and unoutput values", () => {
  for (const label of ["%name%", "%a%%b%", "plain text"]) {
    const json = decodeJson(encodeCmsfCatalog(makeCatalog(undefined, { label })));
    assert.strictEqual(json.tracks?.[0]?.label, label);
  }

  const keyOnly = makeCatalog(
    { extra: { "100%": "ok" } } as unknown as Partial<CmsfCatalog>,
    { custom: { "50%": "ok" } } as unknown as Partial<CmsfCatalogTrack>,
  );
  const json = JSON.parse(new TextDecoder().decode(encodeCmsfCatalog(keyOnly))) as {
    tracks: { custom: Record<string, unknown> }[];
    extra: Record<string, unknown>;
  };
  assert.isTrue(Object.hasOwn(json.tracks[0].custom, "50%"));
  assert.isTrue(Object.hasOwn(json.extra, "100%"));

  // toJSON が出力する値に % を導入する場合は拒否する
  const introduced = makeCatalog(undefined, {
    label: { toJSON: () => "100%" },
  } as unknown as Partial<CmsfCatalogTrack>);
  assert.throws(
    () => encodeCmsfCatalog(introduced),
    /invalid CMSF catalog: literal % at tracks\[0\]\.label/,
  );

  // toJSON が % を含まない値に変換する場合、変換前の値ではなく出力を検査する
  const transformed = makeCatalog(undefined, {
    label: { value: "100%", toJSON: () => "safe" },
  } as unknown as Partial<CmsfCatalogTrack>);
  const transformedJson = decodeJson(encodeCmsfCatalog(transformed));
  assert.strictEqual(transformedJson.tracks?.[0]?.label, "safe");

  // 列挙不可の own property は JSON に出力されない
  const hiddenCatalog = makeCatalog();
  Object.defineProperty(hiddenCatalog.tracks[0], "hidden", {
    value: "100%",
    enumerable: false,
  });
  assert.doesNotThrow(() => encodeCmsfCatalog(hiddenCatalog));
});

test("encodeCmsfCatalog requires version=0.4 and initRef for locmaf", () => {
  // version の欠落・不一致は、受信側が別の wire 解釈をし得るためエンコードしない。
  const missingMetadata = makeCatalog();
  const missingMetadataTrack = missingMetadata.tracks[0];
  if (missingMetadataTrack === undefined) {
    throw new Error("test setup: video track is missing");
  }
  delete missingMetadataTrack.packagingMetadata;
  assert.throws(
    () => encodeCmsfCatalog(missingMetadata),
    /locmaf track requires packagingMetadata/,
  );
  assert.throws(
    () => encodeCmsfCatalog(makeCatalog(undefined, { packagingMetadata: "version=0.5" })),
    /unsupported locmaf packaging version '0\.5', expected '0\.4'/,
  );
  assert.throws(
    () => encodeCmsfCatalog(makeCatalog(undefined, { packagingMetadata: "version=0.4;broken" })),
    /invalid packagingMetadata/,
  );
  // initRef が無いと、CMAF Header を解決できない
  const missingInitRef = makeCatalog();
  const missingInitRefTrack = missingInitRef.tracks[0];
  if (missingInitRefTrack === undefined) {
    throw new Error("test setup: video track is missing");
  }
  delete missingInitRefTrack.initRef;
  assert.throws(() => encodeCmsfCatalog(missingInitRef), /locmaf track requires initRef/);
  // cmaf も initRef を持つ
  const cmaf: CmsfCatalog = {
    version: "draft-02",
    tracks: [
      {
        name: "video",
        packaging: "cmaf",
        isLive: true,
        role: "video",
        codec: "vp09.00.10.08",
        framerate: 30,
        bitrate: 1_000_000,
      },
    ],
  };
  assert.throws(() => encodeCmsfCatalog(cmaf), /cmaf track requires initRef/);
});

test("encodeCmsfCatalog rejects unresolved initRef and unknown packaging", () => {
  // initRef の参照先が無い catalog は送らない
  assert.throws(
    () =>
      encodeCmsfCatalog(
        makeCatalog({
          initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
        }),
      ),
    /initRef 'init-audio' not present in initDataList/,
  );
  // CMSF の値集合にも MSF の値集合にも無い packaging は拒否する
  assert.throws(
    () =>
      encodeCmsfCatalog(
        makeCatalog(undefined, {
          packaging: "bogus" as unknown as CmsfCatalogTrack["packaging"],
        }),
      ),
    /packaging 'bogus' is not defined in MSF or CMSF/,
  );
  // MSF の値検証は引き続き MSF 側で拒否する
  assert.throws(
    () => encodeCatalog(makeCatalog() as unknown as Catalog),
    /packaging 'locmaf' is not defined in Table 5/,
  );
  // MSF の decoder も locmaf を受理しない (CMSF の decode は decodeCmsfCatalog が扱う)
  assert.throws(
    () => decodeCatalogMessage(encodeCmsfCatalog(makeCatalog())),
    /packaging 'locmaf' is not defined in Table 5/,
  );
});

// =============================================================================
// CMSF catalog デコード
// =============================================================================

test("decodeCmsfCatalog round-trips locmaf audio, video, and event tracks", () => {
  // encodeCmsfCatalog が生成した locmaf / eventtimeline の full catalog を読み戻す。
  // packaging / packagingMetadata / initRef と inline の initDataList がすべて保持される。
  const catalog = makeCatalog();
  const decoded = decodeCmsfCatalog(encodeCmsfCatalog(catalog));

  assert.deepStrictEqual(decoded, catalog);
  assert.equal(decoded.tracks.length, 3);
  assert.equal(decoded.tracks[0]?.packaging, "locmaf");
  assert.equal(decoded.tracks[0]?.packagingMetadata, "version=0.4");
  assert.equal(decoded.tracks[0]?.initRef, "init-video");
  assert.equal(decoded.tracks[1]?.packaging, "locmaf");
  assert.equal(decoded.tracks[1]?.packagingMetadata, "version=0.4");
  assert.equal(decoded.tracks[1]?.initRef, "init-audio");
  assert.equal(decoded.tracks[2]?.packaging, "eventtimeline");
  assert.deepStrictEqual(decoded.initDataList, [
    { id: "init-video", type: "inline", data: "AAAA" },
    { id: "init-audio", type: "inline", data: "BBBB" },
  ]);
});

test("decodeCmsfCatalog round-trips cmaf tracks", () => {
  // cmaf は initRef だけを要求し、packagingMetadata の version は要求しない。
  const cmaf: CmsfCatalog = {
    version: "draft-02",
    tracks: [
      {
        name: "video",
        packaging: "cmaf",
        isLive: true,
        role: "video",
        codec: "vp09.00.10.08",
        framerate: 30,
        bitrate: 1_000_000,
        initRef: "init-video",
      },
    ],
    initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
  };
  const decoded = decodeCmsfCatalog(encodeCmsfCatalog(cmaf));

  assert.deepStrictEqual(decoded, cmaf);
  assert.equal(decoded.tracks[0]?.packaging, "cmaf");
  assert.equal(decoded.tracks[0]?.packagingMetadata, undefined);
  assert.equal(decoded.tracks[0]?.initRef, "init-video");
});

test("decodeCmsfCatalog round-trips audio-only and video-only catalogs", () => {
  // tracks が 1 要素でも、共通検証と CMSF の packaging 検証は同じように働く。
  const base = makeCatalog();
  const cases: ReadonlyArray<readonly [string, CmsfCatalog]> = [
    ["映像のみ", { ...base, tracks: base.tracks.filter((track) => track.name === "video") }],
    ["音声のみ", { ...base, tracks: base.tracks.filter((track) => track.name === "audio") }],
  ];
  for (const [label, catalog] of cases) {
    const decoded = decodeCmsfCatalog(encodeCmsfCatalog(catalog));
    assert.deepStrictEqual(decoded, catalog, `${label} の catalog を往復できること`);
  }
});

test("decodeCmsfCatalog preserves unknown root fields", () => {
  // §5 の parser は未知フィールドを ignore するが、decode 結果では保持する。
  // encode も未知の root field を落とさないため、encode → decode で往復する。
  const catalog = {
    ...makeCatalog(),
    futureField: { nested: [1, 2, 3] },
  } as CmsfCatalog;
  const decoded = decodeCmsfCatalog(encodeCmsfCatalog(catalog));

  assert.deepStrictEqual(decoded, catalog);
  assert.deepStrictEqual((decoded as unknown as Record<string, unknown>).futureField, {
    nested: [1, 2, 3],
  });
});

test("decodeCmsfCatalog rejects BOM, invalid UTF-8, and non-JSON input", () => {
  const encoded = encodeCmsfCatalog(makeCatalog());

  // §11.2.1: BOM で始まる catalog document は受理しない
  const withBom = new Uint8Array(encoded.length + 3);
  withBom.set([0xef, 0xbb, 0xbf], 0);
  withBom.set(encoded, 3);
  assert.throws(
    () => decodeCmsfCatalog(withBom),
    /invalid CMSF catalog: .*must not begin with a byte order mark/,
  );

  // 不正な UTF-8 は U+FFFD に置換せず拒否する
  assert.throws(
    () => decodeCmsfCatalog(new Uint8Array([0x7b, 0xff, 0x7d])),
    /invalid CMSF catalog: .*must be valid UTF-8/,
  );

  // JSON として解釈できない入力を拒否する
  assert.throws(
    () => decodeCmsfCatalog(new TextEncoder().encode("not json")),
    /invalid CMSF catalog: .*JSON/,
  );
});

test("decodeCmsfCatalog rejects non-object JSON roots", () => {
  // catalog の root は JSON object でなければならない。配列は JSON object ではないため、
  // typeof が "object" でも root の型エラーとして拒否する。
  assert.throws(
    () => decodeCmsfCatalog(new TextEncoder().encode("[]")),
    /invalid CMSF catalog: expected object at root, got array/,
  );
  assert.throws(
    () => decodeCmsfCatalog(new TextEncoder().encode("null")),
    /invalid CMSF catalog: expected object at root, got null/,
  );
  assert.throws(
    () => decodeCmsfCatalog(new TextEncoder().encode('"video"')),
    /invalid CMSF catalog: expected object at root, got string/,
  );
});

test("decodeCmsfCatalog rejects invalid version and non-array tracks", () => {
  // version は MSF の既知バージョンでなければならない (§5.1.1)
  assert.throws(
    () => decodeCmsfCatalog(rawJsonBytes({ version: "draft-99", tracks: [] })),
    /invalid catalog: unsupported MSF version 'draft-99'/,
  );
  // version が欠落・型違いの場合も MSF と同じ境界で拒否する
  assert.throws(
    () => decodeCmsfCatalog(rawJsonBytes({ tracks: [] })),
    /invalid catalog: version must be a string/,
  );
  assert.throws(
    () => decodeCmsfCatalog(rawJsonBytes({ version: 1, tracks: [] })),
    /invalid catalog: version must be a string/,
  );
  // tracks は配列 MUST (§5.1.4)
  assert.throws(
    () => decodeCmsfCatalog(rawJsonBytes({ version: "draft-02", tracks: "not an array" })),
    /invalid catalog: tracks must be an array/,
  );
  assert.throws(
    () => decodeCmsfCatalog(rawJsonBytes({ version: "draft-02" })),
    /invalid catalog: tracks must be an array/,
  );
});

test("decodeCmsfCatalog enforces CMSF packaging rules", () => {
  // 未知の packaging は CMSF の値集合にも MSF の値集合にも無いため拒否する
  assert.throws(
    () => decodeCmsfCatalog(rawCmsfBytes([{ name: "video", packaging: "bogus", isLive: true }])),
    /packaging 'bogus' is not defined in MSF or CMSF/,
  );
  // locmaf は packagingMetadata の version=0.4 を MUST とする
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCmsfBytes([{ name: "video", packaging: "locmaf", isLive: true, initRef: "init-video" }]),
      ),
    /locmaf track requires packagingMetadata/,
  );
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCmsfBytes([
          {
            name: "video",
            packaging: "locmaf",
            isLive: true,
            packagingMetadata: "version=0.5",
            initRef: "init-video",
          },
        ]),
      ),
    /unsupported locmaf packaging version '0\.5', expected '0\.4'/,
  );
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCmsfBytes([
          {
            name: "video",
            packaging: "locmaf",
            isLive: true,
            packagingMetadata: "version=0.4;broken",
            initRef: "init-video",
          },
        ]),
      ),
    /invalid packagingMetadata/,
  );
  // locmaf と cmaf は initRef を MUST とする
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCmsfBytes([
          { name: "video", packaging: "locmaf", isLive: true, packagingMetadata: "version=0.4" },
        ]),
      ),
    /locmaf track requires initRef/,
  );
  assert.throws(
    () => decodeCmsfCatalog(rawCmsfBytes([{ name: "video", packaging: "cmaf", isLive: true }])),
    /cmaf track requires initRef/,
  );
});

test("decodeCmsfCatalog delegates initRef resolution and name uniqueness to MSF validation", () => {
  // initRef の参照先が initDataList に無い場合は、MSF の共通検証で拒否される
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCmsfBytes([
          {
            name: "video",
            packaging: "locmaf",
            isLive: true,
            packagingMetadata: "version=0.4",
            initRef: "init-audio",
          },
        ]),
      ),
    /initRef 'init-audio' not present in initDataList/,
  );
  // 同じ name の track を 2 つ含む catalog は、MSF の共通検証で拒否される
  const duplicateTrack = {
    name: "video",
    packaging: "locmaf",
    isLive: true,
    packagingMetadata: "version=0.4",
    initRef: "init-video",
  };
  assert.throws(
    () => decodeCmsfCatalog(rawCmsfBytes([duplicateTrack, { ...duplicateTrack }])),
    /duplicate track name 'video'/,
  );
});

test("decodeCmsfCatalog rejects catalogs with deltaUpdate", () => {
  // deltaUpdate は full catalog ではないため、配列で存在しても拒否する。
  // 将来 delta 対応を追加するときのために、メッセージに field 名を含める。
  assert.throws(
    () => decodeCmsfCatalog(rawJsonBytes({ version: "draft-02", tracks: [], deltaUpdate: [] })),
    /invalid CMSF catalog: deltaUpdate is present, but CMSF delta updates are not supported/,
  );
  // deltaUpdate が配列でない場合も拒否し、field 名と期待する型をメッセージに含める
  assert.throws(
    () => decodeCmsfCatalog(rawJsonBytes({ version: "draft-02", tracks: [], deltaUpdate: true })),
    /invalid CMSF catalog: deltaUpdate must be an array per §5\.1\.6, got boolean; CMSF delta updates are not supported/,
  );
  // delta update の wire 形式 (version / tracks を持たない) でも deltaUpdate を先に判定する
  assert.throws(
    () =>
      decodeCmsfCatalog(rawJsonBytes({ generatedAt: 1, deltaUpdate: [{ op: "add", tracks: [] }] })),
    /CMSF delta updates are not supported/,
  );
});

test("decodeCmsfCatalog enforces cmaf initDataList types", () => {
  // §3.1: cmaf track は inline と track-property を使える。
  // video は VIDEO_CONFIG (0x0D)、audio は AUDIO_CONFIG (0x0F) の track-property を参照する
  const trackPropertyCatalog: CmsfCatalog = {
    version: "draft-02",
    tracks: [makeCmafVideoTrack(), makeCmafAudioTrack()],
    initDataList: [
      { id: "init-video", type: "track-property", data: "0x0D" },
      { id: "init-audio", type: "track-property", data: "0x0F" },
    ],
  };
  assert.deepStrictEqual(
    decodeCmsfCatalog(encodeCmsfCatalog(trackPropertyCatalog)),
    trackPropertyCatalog,
  );

  // §3.1: inline は video / audio 以外の role にも使える
  const subtitleCatalog: CmsfCatalog = {
    version: "draft-02",
    tracks: [
      {
        name: "subtitle",
        packaging: "cmaf",
        isLive: true,
        role: "subtitle",
        initRef: "init-subtitle",
      },
    ],
    initDataList: [{ id: "init-subtitle", type: "inline", data: "AAAA" }],
  };
  assert.deepStrictEqual(decodeCmsfCatalog(encodeCmsfCatalog(subtitleCatalog)), subtitleCatalog);

  // §3.1: cmaf track は object-property を使えない
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [makeCmafVideoTrack()],
          initDataList: [{ id: "init-video", type: "object-property", data: "0x0D" }],
        }),
      ),
    /a cmaf track must not use object-property init data per §3\.1, got initRef 'init-video'/,
  );

  // §3.1: video の track-property は VIDEO_CONFIG (0x0D) だけを指せる
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [makeCmafVideoTrack()],
          initDataList: [{ id: "init-video", type: "track-property", data: "0x0F" }],
        }),
      ),
    /a cmaf video track must reference VIDEO_CONFIG \(0x0D\) in track-property init data per §3\.1, got '0x0F'/,
  );

  // §3.1: audio の track-property は AUDIO_CONFIG (0x0F) だけを指せる
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [makeCmafAudioTrack()],
          initDataList: [{ id: "init-audio", type: "track-property", data: "0x0D" }],
        }),
      ),
    /a cmaf audio track must reference AUDIO_CONFIG \(0x0F\) in track-property init data per §3\.1, got '0x0D'/,
  );

  // §3.1: video / audio 以外の role は track-property を使えない
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [
            {
              name: "subtitle",
              packaging: "cmaf",
              isLive: true,
              role: "subtitle",
              initRef: "init-subtitle",
            },
          ],
          initDataList: [{ id: "init-subtitle", type: "track-property", data: "0x0D" }],
        }),
      ),
    /a cmaf track with role 'subtitle' must use inline init data per §3\.1, got track-property/,
  );

  // §3.1: audiodescription も audio 以外の role なので inline を使う
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [
            {
              name: "audio-description",
              packaging: "cmaf",
              isLive: true,
              role: "audiodescription",
              codec: "opus",
              samplerate: 48_000,
              channelConfig: "2",
              lang: "ja",
              initRef: "init-audio",
            },
          ],
          initDataList: [{ id: "init-audio", type: "track-property", data: "0x0F" }],
        }),
      ),
    /a cmaf track with role 'audiodescription' must use inline init data per §3\.1, got track-property/,
  );

  // initDataList に % を含む id があっても、literal な initRef の cmaf track は検証する
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [makeCmafVideoTrack()],
          initDataList: [
            { id: "init-video", type: "object-property", data: "0x0D" },
            { id: "init-%future%", type: "inline", data: "AAAA" },
          ],
        }),
      ),
    /a cmaf track must not use object-property init data per §3\.1, got initRef 'init-video'/,
  );
});

test("decodeCmsfCatalog validates emsg", () => {
  // §3.7.5.1: value の省略は任意の値に一致し、value が異なれば同じ schemeIdUri を複数持てる
  const valid: CmsfCatalog = {
    version: "draft-02",
    tracks: [
      makeCmafVideoTrack({
        emsg: [
          { schemeIdUri: "urn:scte:scte35:2013:bin" },
          { schemeIdUri: "https://aomedia.org/emsg/ID3", value: "" },
          { schemeIdUri: "urn:example:events", value: "alpha" },
          { schemeIdUri: "urn:example:events", value: "beta" },
        ],
      }),
    ],
    initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
  };
  assert.deepStrictEqual(decodeCmsfCatalog(encodeCmsfCatalog(valid)), valid);

  // §3.7.5.1: emsg は packaging が cmaf の track にだけ付与できる
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [
            {
              name: "video",
              packaging: "loc",
              isLive: true,
              emsg: [{ schemeIdUri: "urn:example:events" }],
            },
          ],
          initDataList: [],
        }),
      ),
    /emsg must not be present unless packaging is 'cmaf' per §3\.7\.5\.1, got packaging 'loc'/,
  );

  // §3.7.5.1: 空配列は不可
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [makeCmafVideoTrack({ emsg: [] })],
          initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
        }),
      ),
    /emsg must contain at least one entry per §3\.7\.5\.1/,
  );

  // §3.7.5.1: schemeIdUri は必須文字列、value は存在すれば文字列
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [makeCmafVideoTrack({ emsg: [{ value: "alpha" } as never] })],
          initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
        }),
      ),
    /emsg\[0\]\.schemeIdUri must be a string per §3\.7\.5\.1, got undefined/,
  );
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [
            makeCmafVideoTrack({
              emsg: [{ schemeIdUri: "urn:example:events", value: 1 } as never],
            }),
          ],
          initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
        }),
      ),
    /emsg\[0\]\.value must be a string per §3\.7\.5\.1, got number/,
  );

  // §3.7.5.1: 同じ schemeIdUri と value の組は重複できない
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [
            makeCmafVideoTrack({
              emsg: [
                { schemeIdUri: "urn:example:events", value: "alpha" },
                { schemeIdUri: "urn:example:events", value: "alpha" },
              ],
            }),
          ],
          initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
        }),
      ),
    /emsg entries must not duplicate schemeIdUri 'urn:example:events' and value 'alpha' per §3\.7\.5\.1/,
  );

  // §3.7.5.1: value の無い要素は同じ schemeIdUri の他の要素と組み合わせられない
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [
            makeCmafVideoTrack({
              emsg: [
                { schemeIdUri: "urn:example:events" },
                { schemeIdUri: "urn:example:events", value: "alpha" },
              ],
            }),
          ],
          initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
        }),
      ),
    /emsg must not combine an entry without value with another entry for schemeIdUri 'urn:example:events' per §3\.7\.5\.1/,
  );
});

test("decodeCmsfCatalog validates max SAP starting types", () => {
  // §3.7.4: 値は任意の Number
  const valid: CmsfCatalog = {
    version: "draft-02",
    tracks: [makeCmafVideoTrack({ maxGrpSapStartingType: 2, maxObjSapStartingType: 3 })],
    initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
  };
  assert.deepStrictEqual(decodeCmsfCatalog(encodeCmsfCatalog(valid)), valid);

  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [makeCmafVideoTrack({ maxGrpSapStartingType: "2" as never })],
          initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
        }),
      ),
    /maxGrpSapStartingType must be a number per §3\.7\.4\.1, got '2'/,
  );
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [makeCmafVideoTrack({ maxObjSapStartingType: null as never })],
          initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
        }),
      ),
    /maxObjSapStartingType must be a number per §3\.7\.4\.2, got null/,
  );
});

test("decodeCmsfCatalog resolves cmaf streamMapping and keeps altGroup consistent", () => {
  // §3.5 / §3.7.3: cmaf の streamMapping は group と object を受理する
  const objectCatalog: CmsfCatalog = {
    version: "draft-02",
    tracks: [makeCmafVideoTrack({ packagingMetadata: "streamMapping=object" })],
    initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
  };
  const decoded = decodeCmsfCatalog(encodeCmsfCatalog(objectCatalog));
  assert.strictEqual(resolveLocStreamMapping(decoded.tracks[0] ?? {}), "object");
  assert.strictEqual(resolveLocStreamMapping({ packaging: "cmaf" }), "group");

  // draft-einarsson-moq-locmaf-02 §5 / MSF §5.2.5: LOCMAF は streamMapping キーを
  // 定義しないため、未知キーとして無視する
  const locmafCatalog: CmsfCatalog = {
    version: "draft-02",
    tracks: [
      {
        name: "video",
        packaging: "locmaf",
        isLive: true,
        role: "video",
        codec: "vp09.00.10.08",
        width: 640,
        height: 360,
        framerate: 30,
        bitrate: 1_000_000,
        packagingMetadata: "version=0.4;streamMapping=x",
        initRef: "init-video",
      },
    ],
    initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
  };
  const locmafDecoded = decodeCmsfCatalog(encodeCmsfCatalog(locmafCatalog));
  assert.strictEqual(resolveLocStreamMapping(locmafDecoded.tracks[0] ?? {}), "group");

  // §3.5: group と object 以外の値は拒否する
  assert.throws(
    () =>
      encodeCmsfCatalog({
        version: "draft-02",
        tracks: [makeCmafVideoTrack({ packagingMetadata: "streamMapping=single" })],
        initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
      }),
    /invalid streamMapping 'single': must be 'group' or 'object' per §3\.5 \/ §3\.7\.3/,
  );

  // §3.5: 同じ altGroup の track は同じ streamMapping を使う
  const consistent: CmsfCatalog = {
    version: "draft-02",
    tracks: [
      makeCmafVideoTrack({
        name: "hd",
        altGroup: 1,
        packagingMetadata: "streamMapping=object",
      }),
      makeCmafVideoTrack({
        name: "sd",
        altGroup: 1,
        packagingMetadata: "streamMapping=object",
      }),
    ],
    initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
  };
  assert.deepStrictEqual(decodeCmsfCatalog(encodeCmsfCatalog(consistent)), consistent);

  const inconsistent: CmsfCatalog = {
    version: "draft-02",
    tracks: [
      makeCmafVideoTrack({
        name: "hd",
        altGroup: 1,
        packagingMetadata: "streamMapping=object",
      }),
      makeCmafVideoTrack({ name: "sd", altGroup: 1 }),
    ],
    initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
  };
  assert.throws(
    () => encodeCmsfCatalog(inconsistent),
    /tracks in altGroup 1 must use the same streamMapping per §3\.5, got 'object' for track 'hd' and 'group' for track 'sd'/,
  );
});

test("decodeCmsfCatalog enforces SAP Type timeline catalog requirements", () => {
  const sapTrack = (depends: unknown): Record<string, unknown> => ({
    name: "video-sap",
    packaging: "eventtimeline",
    isLive: true,
    role: "eventtimeline",
    eventType: CMSF_SAP_EVENT_TYPE,
    mimeType: "application/json",
    ...(depends === undefined ? {} : { depends }),
  });

  // §3.8.2: depends にメディア track 名をちょうど 1 つ持つ
  const valid: CmsfCatalog = {
    version: "draft-02",
    tracks: [makeCmafVideoTrack(), sapTrack(["video"]) as CmsfCatalogTrack],
    initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
  };
  assert.deepStrictEqual(decodeCmsfCatalog(encodeCmsfCatalog(valid)), valid);

  // depends が無い
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [makeCmafVideoTrack(), sapTrack(undefined)],
          initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
        }),
      ),
    /a SAP Type timeline track must have depends with exactly one track name per §3\.8\.2, got undefined/,
  );

  // depends に 2 つの track 名がある
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [makeCmafVideoTrack(), sapTrack(["video", "audio"])],
          initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
        }),
      ),
    /a SAP Type timeline track must have depends with exactly one track name per §3\.8\.2, got array of length 2/,
  );

  // depends の要素が文字列でない
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [makeCmafVideoTrack(), sapTrack([1])],
          initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
        }),
      ),
    /a SAP Type timeline track must have depends with exactly one track name per §3\.8\.2, got array of length 1/,
  );

  // §3.8.2: depends の参照先はメディア track でなければならない
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [
            makeCmafVideoTrack(),
            sapTrack(["other-events"]),
            {
              name: "other-events",
              packaging: "eventtimeline",
              isLive: true,
              role: "eventtimeline",
              eventType: "com.example.other",
            },
          ],
          initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
        }),
      ),
    /a SAP Type timeline track must depend on a media track per §3\.8\.2, got 'other-events' with packaging 'eventtimeline'/,
  );
});

test("decodeCmsfCatalog enforces cmaf role-specific required fields", () => {
  // §3.7.2: audiodescription は lang が必須
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [
            {
              name: "audio-description",
              packaging: "cmaf",
              isLive: true,
              role: "audiodescription",
              codec: "opus",
              samplerate: 48_000,
              channelConfig: "2",
              initRef: "init-audio",
            },
          ],
          initDataList: [{ id: "init-audio", type: "inline", data: "AAAA" }],
        }),
      ),
    /cmaf \+ role 'audiodescription' track must include lang per §3\.7\.2/,
  );

  // §3.7.2: signlanguage は framerate が必須
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [
            {
              name: "sign",
              packaging: "cmaf",
              isLive: true,
              role: "signlanguage",
              codec: "avc1.640028",
              initRef: "init-video",
            },
          ],
          initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
        }),
      ),
    /cmaf \+ role 'signlanguage' track must include framerate per §3\.7\.2/,
  );

  // §3.1: initRef は表に無い role を含むすべての cmaf track で必須
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [{ name: "subtitle", packaging: "cmaf", isLive: true, role: "subtitle" }],
          initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
        }),
      ),
    /cmaf track requires initRef per §3\.1/,
  );
});

/**
 * draft-einarsson-moq-locmaf-02 §5 / draft-ietf-moq-msf-02 §5.2.4.1:
 * locmaf は loc 専用の (packaging, role) 必須表を適用しない。video の framerate、
 * audiodescription の lang、signlanguage の framerate を省いた状態で往復でき、省略が保たれる。
 * 仕様の節番号と要件は将来の版で変わり得る。
 */
test("decodeCmsfCatalog: locmaf は loc 専用の任意項目がなくても受理し、省略を保つ", () => {
  const catalog: CmsfCatalog = {
    version: "draft-02",
    tracks: [
      {
        name: "video",
        packaging: "locmaf",
        isLive: true,
        role: "video",
        codec: "vp09.00.10.08",
        bitrate: 1_000_000,
        packagingMetadata: "version=0.4",
        initRef: "init-video",
      },
      {
        name: "audio-description",
        packaging: "locmaf",
        isLive: true,
        role: "audiodescription",
        codec: "opus",
        bitrate: 64_000,
        samplerate: 48_000,
        channelConfig: "2",
        packagingMetadata: "version=0.4",
        initRef: "init-audio",
      },
      {
        name: "sign-language",
        packaging: "locmaf",
        isLive: true,
        role: "signlanguage",
        codec: "avc1.640028",
        packagingMetadata: "version=0.4",
        initRef: "init-video",
      },
    ],
    initDataList: [
      { id: "init-video", type: "inline", data: "AAAA" },
      { id: "init-audio", type: "inline", data: "BBBB" },
    ],
  };
  const decoded = decodeCmsfCatalog(encodeCmsfCatalog(catalog));
  assert.deepStrictEqual(decoded, catalog);
  assert.isUndefined(decoded.tracks[0]?.framerate);
  assert.isUndefined(decoded.tracks[1]?.lang);
  assert.isUndefined(decoded.tracks[2]?.framerate);

  // publishTracks でも同じ規則で受理し、省略を保つ
  const publishCatalog: CmsfCatalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: catalog.tracks,
    initDataList: catalog.initDataList,
  };
  const decodedPublish = decodeCmsfCatalog(encodeCmsfCatalog(publishCatalog));
  assert.deepStrictEqual(decodedPublish, publishCatalog);
  assert.isUndefined(decodedPublish.publishTracks?.[0]?.framerate);
  assert.isUndefined(decodedPublish.publishTracks?.[1]?.lang);
});

/**
 * draft-ietf-moq-msf-02 §5.2.19 / §5.2.4.1:
 * locmaf は loc 専用表を使わないが、codec は video / audio / audiodescription /
 * signlanguage の 4 種で必須のままとする。tracks と publishTracks の両方で確認する。
 * 仕様の節番号と要件は将来の版で変わり得る。
 */
test("decodeCmsfCatalog: locmaf の 4 種の role で codec の欠落を tracks と publishTracks の両方で拒否する", () => {
  const roles = ["video", "audio", "audiodescription", "signlanguage"] as const;
  const initDataList = [{ id: "init-video", type: "inline", data: "AAAA" }];
  for (const role of roles) {
    const track = {
      name: `missing-codec-${role}`,
      packaging: "locmaf",
      isLive: true,
      role,
      bitrate: 1_000_000,
      packagingMetadata: "version=0.4",
      initRef: "init-video",
    };
    const expected = new RegExp(`${role} track must include codec per §5\\.2\\.19`);
    assert.throws(
      () => decodeCmsfCatalog(rawJsonBytes({ version: "draft-02", tracks: [track], initDataList })),
      expected,
    );
    assert.throws(
      () =>
        decodeCmsfCatalog(
          rawJsonBytes({ version: "draft-02", tracks: [], publishTracks: [track], initDataList }),
        ),
      expected,
    );
  }
});

/**
 * draft-ietf-moq-msf-02 §5.2.4.1 / §5.2.19 / §5.2.21 / §5.2.23 / §5.2.29 / §5.2.30 / §5.2.33:
 * locmaf でも共通の role / audio codec / 型の検証を維持し、loc の必須項目表は緩めない。
 * 仕様の節番号と要件は将来の版で変わり得る。
 */
test("decodeCmsfCatalog: locmaf の共通必須条件と loc の必須項目表を維持する", () => {
  const makeTrack = (overrides: Record<string, unknown>): Record<string, unknown> => ({
    name: "track",
    packaging: "locmaf",
    isLive: true,
    packagingMetadata: "version=0.4",
    initRef: "init-video",
    ...overrides,
  });

  // video / audio の bitrate は role 条件の MUST のまま
  assert.throws(
    () => decodeCmsfCatalog(rawCmsfBytes([makeTrack({ role: "video", codec: "vp09.00.10.08" })])),
    /video track must include bitrate per §5\.2\.23/,
  );
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCmsfBytes([
          makeTrack({
            role: "audio",
            codec: "opus",
            samplerate: 48_000,
            channelConfig: "2",
          }),
        ]),
      ),
    /audio track must include bitrate per §5\.2\.23/,
  );

  // audio codec を持つ track の samplerate / channelConfig は MUST のまま
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCmsfBytes([
          makeTrack({
            role: "audio",
            codec: "opus",
            bitrate: 64_000,
            channelConfig: "2",
          }),
        ]),
      ),
    /audio track must include samplerate per §5\.2\.29/,
  );
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCmsfBytes([
          makeTrack({
            role: "audio",
            codec: "opus",
            bitrate: 64_000,
            samplerate: 48_000,
          }),
        ]),
      ),
    /audio track must include channelConfig per §5\.2\.30/,
  );

  // audiodescription も audio codec を持つなら samplerate / channelConfig が必須
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCmsfBytes([
          makeTrack({
            role: "audiodescription",
            codec: "opus",
            bitrate: 64_000,
            channelConfig: "2",
          }),
        ]),
      ),
    /audio track must include samplerate per §5\.2\.29/,
  );
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCmsfBytes([
          makeTrack({
            role: "audiodescription",
            codec: "opus",
            bitrate: 64_000,
            samplerate: 48_000,
          }),
        ]),
      ),
    /audio track must include channelConfig per §5\.2\.30/,
  );

  // loc 専用表で必要だった任意項目も、指定されたら型を検証する
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCmsfBytes([
          makeTrack({
            role: "video",
            codec: "vp09.00.10.08",
            bitrate: 1_000_000,
            framerate: "30",
          }),
        ]),
      ),
    /framerate must be a number per §5\.2\.21/,
  );
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCmsfBytes([
          makeTrack({
            role: "audiodescription",
            codec: "opus",
            samplerate: 48_000,
            channelConfig: "2",
            lang: 1,
          }),
        ]),
      ),
    /lang must be a string per §5\.2\.33/,
  );

  // loc には従来どおり loc 専用の (packaging, role) 必須表を適用する
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCmsfBytes([
          {
            name: "loc-video",
            packaging: "loc",
            isLive: true,
            role: "video",
            codec: "vp09.00.10.08",
            bitrate: 1_000_000,
          },
        ]),
      ),
    /loc \+ role 'video' track must include framerate per §5\.2\.4\.1/,
  );
});

/**
 * draft-einarsson-moq-locmaf-02 §5 / draft-ietf-moq-msf-02 §5.2.4.1:
 * 同じ catalog に locmaf と loc が混在するとき、index ごとの元の packaging を正しく
 * 使い分ける。locmaf は framerate なしで受理され、loc は loc 専用表で拒否される。
 * tracks と publishTracks の両方で確認する。仕様の節番号と要件は将来の版で変わり得る。
 */
test("decodeCmsfCatalog: locmaf と loc が混在する tracks / publishTracks で元の packaging を index ごとに使い分ける", () => {
  const locmafVideo = {
    name: "locmaf-video",
    packaging: "locmaf",
    isLive: true,
    role: "video",
    codec: "vp09.00.10.08",
    bitrate: 1_000_000,
    packagingMetadata: "version=0.4",
    initRef: "init-video",
  };
  const locVideo = {
    name: "loc-video",
    packaging: "loc",
    isLive: true,
    role: "video",
    codec: "vp09.00.10.08",
    bitrate: 1_000_000,
  };
  const initDataList = [{ id: "init-video", type: "inline", data: "AAAA" }];
  const expected =
    /invalid track 'loc-video': loc \+ role 'video' track must include framerate per §5\.2\.4\.1/;

  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({ version: "draft-02", tracks: [locmafVideo, locVideo], initDataList }),
      ),
    expected,
  );
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawJsonBytes({
          version: "draft-02",
          tracks: [],
          publishTracks: [locmafVideo, locVideo],
          initDataList,
        }),
      ),
    expected,
  );
});
