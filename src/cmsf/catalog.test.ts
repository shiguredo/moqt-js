/**
 * CMSF catalog エンコード / デコードのテスト
 *
 * CMSF は MSF catalog の packaging 値集合に `cmaf` / `locmaf` を加える。
 * LOCMAF は locmaf track に `packagingMetadata` の version=0.4 と、CMAF Header を
 * 指す `initRef` を要求する (draft-einarsson-moq-locmaf-02 §5)。
 */

import { test, assert } from "vite-plus/test";
import { decodeCatalogMessage, encodeCatalog } from "../msf/catalogCodec";
import { MSF_PACKAGING_VALUES } from "../msf/version";
import type { Catalog } from "../msf/types";
import {
  CMSF_PACKAGING_VALUES,
  decodeCmsfCatalog,
  encodeCmsfCatalog,
  type CmsfCatalog,
  type CmsfCatalogTrack,
} from "./index";

/** エンコード結果の JSON を読むための最小の形 */
interface JsonTrack {
  name?: string;
  packaging?: string;
  packagingMetadata?: string;
  initRef?: string;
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
  // 要求しない (draft-ietf-moq-cmsf-01 §3.1 / §3.5.1)。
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
