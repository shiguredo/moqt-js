/**
 * MSF (MOQT Streaming Format) の単体テスト (draft-ietf-moq-msf-02 追従)
 */

import { test, assert } from "vite-plus/test";
import {
  MSF_VERSION,
  MSF_KNOWN_VERSIONS,
  CATALOG_TRACK_NAME,
  type Catalog,
  type CatalogTrack,
  type CatalogDelta,
  type EventTimelineEntry,
  type InitDataEntry,
  type MediaTimelineEntry,
  decodeCatalogMessage,
  encodeCatalog,
  encodeCatalogDelta,
  encodeMediaTimeline,
  decodeMediaTimeline,
  encodeEventTimeline,
  decodeEventTimeline,
  decodeEventTimelineObject,
  resolveEventTimelineHeader,
  calculateTrackSwitchPoint,
  planTrackSwitch,
  RESERVED_TRACK_ROLES,
  filterMediaTimelineByRanges,
  resolveAccessibleStart,
  assertCatalogReferenceAcyclic,
  createPublishTracks,
  getPublishTracks,
  resolveSubscribeEndpoint,
  assertEventTimelineDepends,
  compressGzip,
  decompressGzip,
  resolveTrackCompression,
  resolveObjectCompression,
  assertCompressionScope,
  catalogVariablesFromFragment,
  catalogNamespaceFields,
  filterMediaTimelineByAccessibleWindow,
  getReferencedCatalogs,
  parsePackagingMetadata,
  resolveLocStreamMapping,
  resolveCatalogTrackNamespace,
  resolveInitDataEntry,
  createCatalog,
  createCompleteCatalog,
  getVideoTracks,
  getAudioTracks,
  getTrackByName,
  getTracksByAltGroup,
  getTracksByRenderGroup,
  applyCatalogDelta,
  createInitialGroupId,
  selectTrackByMaxBitrate,
  selectTrackByMaxResolution,
  selectHighestBitrateTrack,
  selectLowestBitrateTrack,
  resolveCatalogVariables,
  resolveCatalogDeltaVariables,
  resolveInitData,
  parseMsfFragmentValue,
  getConnectionParameter,
  assertMsfConnectionSupported,
  getWallclockRanges,
  getMediatimeRanges,
  getLocationRanges,
  getCatParameter,
  createC4mAuthorizationToken,
  resolveMsfAuthorizationToken,
  validateCatalog,
  validateCatalogTrack,
  catalogAuthInfoForSetupToken,
  isAudioCodec,
} from "./msf";
import { AuthorizationTokenAliasType } from "./message/authorizationToken";
import { effectiveTargetLatencyMs, resolveSharedTargetLatencyMs } from "./msf/tracks";
import {
  MSFPropertyId,
  MsfCompressionAlgorithm,
  decodeProperties,
  encodeProperties,
} from "./properties";

// =============================================================================
// テスト用ヘルパー
// =============================================================================

/**
 * 任意のオブジェクトを JSON バイト列にエンコードする
 */
function encodeRaw(obj: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(obj));
}

/** JSON 文字列をそのままバイト列にする (`__proto__` を own property として持つ入力の組み立てに使う) */
function encodeRawJson(json: string): Uint8Array {
  return new TextEncoder().encode(json);
}

/** `__proto__` が own data property として保持され、`[[Prototype]]` が差し替わっていないことを検証する */
function assertOwnProtoField(value: object, expected: unknown): void {
  assert.strictEqual(Object.getPrototypeOf(value), Object.prototype);
  assert.isTrue(Object.hasOwn(value, "__proto__"));
  assert.deepEqual(Object.getOwnPropertyDescriptor(value, "__proto__"), {
    value: expected,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

// =============================================================================
// 定数 / バージョン
// =============================================================================

test("MSF_VERSION: encode 時は draft-02 を出力する (§5.1.1)", () => {
  assert.strictEqual(MSF_VERSION, "draft-02");
});

test("MSF_KNOWN_VERSIONS: draft-02 だけを受理する (§5.1.1)", () => {
  // draft-01 との互換性は維持しない。draft-01 の "draft-01" と、draft-01 の例が使っていた "1" は
  // 受理しない
  assert.deepStrictEqual([...MSF_KNOWN_VERSIONS], ["draft-02"]);
});

// =============================================================================
// Catalog エンコード/デコード
// =============================================================================

test("Catalog: フルカタログの round-trip (draft-02)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "video", packaging: "loc", isLive: true }],
  };
  const encoded = encodeCatalog(catalog);
  const decoded = decodeCatalogMessage(encoded);
  assert.deepStrictEqual(decoded, catalog);
});

test("Catalog: 文字列 1 は reject する (§5.1.1)", () => {
  // draft-01 の例が使っていた "1" は、draft-02 の規約では未知の version である
  const raw = { version: "1", tracks: [{ name: "video", packaging: "loc", isLive: true }] };
  assert.throws(() => decodeCatalogMessage(encodeRaw(raw)), /unsupported MSF version '1'/);
});

test("Catalog: draft-01 は reject する (§5.1.1)", () => {
  // draft-01 との互換性は維持しない
  const raw = { version: "draft-01", tracks: [{ name: "video", packaging: "loc", isLive: true }] };
  assert.throws(() => decodeCatalogMessage(encodeRaw(raw)), /unsupported MSF version 'draft-01'/);
});

test("Catalog: draft-00 形式 (number 1) は unsupported version で reject", () => {
  const raw = { version: 1, tracks: [] };
  assert.throws(() => decodeCatalogMessage(encodeRaw(raw)), /version must be a string/);
});

test("Catalog: 未知 version 文字列は unsupported version で reject (§5.1.1)", () => {
  const raw = { version: "draft-99", tracks: [] };
  assert.throws(() => decodeCatalogMessage(encodeRaw(raw)), /unsupported MSF version 'draft-99'/);
});

test("Catalog: draft-00 は unsupported version で reject (§5.1.1)", () => {
  const raw = { version: "draft-00", tracks: [] };
  assert.throws(() => decodeCatalogMessage(encodeRaw(raw)), /unsupported MSF version 'draft-00'/);
});

test("Catalog: tracks が配列でない場合は reject (§5.1.4)", () => {
  const raw = { version: "draft-02", tracks: "not an array" };
  assert.throws(() => decodeCatalogMessage(encodeRaw(raw)), /tracks must be an array/);
});

test("Catalog: トラック必須フィールド (name/packaging/isLive) 欠落で reject", () => {
  // name only
  assert.throws(
    () => decodeCatalogMessage(encodeRaw({ version: "draft-02", tracks: [{ name: "v" }] })),
    /packaging must be a string/,
  );
});

test("Catalog: isComplete=false を含む場合は reject (§5.1.3)", () => {
  // §5.1.3: This field MUST NOT be included if it is FALSE.
  const raw = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true }],
    isComplete: false,
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(raw)),
    /isComplete must not be included if false/,
  );
});

test("Catalog: encode 時に isComplete=false が指定されたら reject (§5.1.3)", () => {
  // 内部的に呼び出すケース: isComplete: false の手書き Catalog を encode に渡した場合
  const catalog = {
    version: "draft-02",
    tracks: [],
    isComplete: false,
  } as unknown as Catalog;
  assert.throws(
    () => encodeCatalog(catalog),
    /isComplete must not be included if false per §5\.1\.3, got false/,
  );
});

test("Catalog: encode 時に isComplete が boolean でない値なら reject (§5.1.3)", () => {
  // §5.1.3 は JSON Type: Boolean。非 boolean を黙って落とすと §5.1.3 の型違反を黙認することに
  // なるため、wire に載せたうえで自己 decode (decode と同じ文言) に拒否させる。
  const catalog = {
    version: "draft-02",
    tracks: [],
    isComplete: "yes",
  } as unknown as Catalog;
  assert.throws(
    () => encodeCatalog(catalog),
    /isComplete must not be included if false per §5\.1\.3, got yes/,
  );
});

// §5.1.3 の isComplete は wire に出る形で判定する。値が undefined の own property は
// JSON.stringify が出力せず、継承した値は JSON.stringify が読まない。
test("Catalog: encode は isComplete の own property だけを wire に載せる (§5.1.3)", () => {
  const undefinedIsComplete = {
    version: "draft-02",
    tracks: [],
    isComplete: undefined,
  } as unknown as Catalog;
  const decoded = decodeCatalogMessage(encodeCatalog(undefinedIsComplete)) as Catalog;
  assert.isFalse(Object.hasOwn(decoded, "isComplete"));

  const inheritedIsComplete = Object.create({ isComplete: true }) as Record<string, unknown>;
  inheritedIsComplete.version = "draft-02";
  inheritedIsComplete.tracks = [];
  const inheritedDecoded = decodeCatalogMessage(
    encodeCatalog(inheritedIsComplete as unknown as Catalog),
  ) as Catalog;
  assert.isFalse(Object.hasOwn(inheritedDecoded, "isComplete"));
});

// root の未知フィールド `deltaUpdate` は decode を delta update の経路に落とす。full catalog を
// 名乗る関数が delta のバイト列を返さないことを固定する (§5.1.6)。
test("Catalog: encode は E2E 暗号化を宣言しない限り trackBaseKey を拒否する (§13.2)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, trackBaseKey: "AAAA" }],
  };
  // 既定は「E2E 暗号化されていない」として扱う
  assert.throws(
    () => encodeCatalog(catalog),
    /must not include trackBaseKey unless the catalog is encrypted end-to-end per §13\.2/,
  );
  // 明示したときだけ出力する
  assert.doesNotThrow(() => encodeCatalog(catalog, { e2eEncrypted: true }));
  // decode は受け入れる (受信側に MUST NOT は無い)
  assert.doesNotThrow(() =>
    decodeCatalogMessage(
      encodeRaw({
        version: "draft-02",
        tracks: [{ name: "v", packaging: "loc", isLive: true, trackBaseKey: "AAAA" }],
      }),
    ),
  );

  // delta の add にも適用する
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1,
    operations: [
      {
        type: "add",
        tracks: [{ name: "v", packaging: "loc", isLive: true, trackBaseKey: "AAAA" }],
      },
    ],
  };
  assert.throws(
    () => encodeCatalogDelta(delta),
    /must not include trackBaseKey unless the catalog is encrypted end-to-end per §13\.2/,
  );
  assert.doesNotThrow(() => encodeCatalogDelta(delta, { e2eEncrypted: true }));
});

test("applyCatalogDelta: 未知の operation type を拒否する (§5.1.6)", () => {
  const current: Catalog = { version: "draft-02", tracks: [] };
  const delta = {
    deltaUpdate: true,
    generatedAt: 1,
    operations: [{ type: "foo", tracks: [] }],
  } as unknown as CatalogDelta;
  assert.throws(
    () => applyCatalogDelta(current, delta),
    /unknown operation type 'foo' per §5\.1\.6/,
  );
});

test("encodeEventTimeline: index が 1 つでない / data が無い入力を拒否する (§8.2)", () => {
  const index = { T: 1 };
  const cases: { entries: EventTimelineEntry[]; pattern: RegExp }[] = [
    {
      // index が 0 個
      entries: [{ data: 1 } as unknown as EventTimelineEntry],
      pattern: /exactly one of T, L, M must be present per §8\.2/,
    },
    {
      // index が 2 個
      entries: [{ data: 1, T: 1, M: 2 } as unknown as EventTimelineEntry],
      pattern: /exactly one of T, L, M must be present per §8\.2/,
    },
    {
      // data が無い
      entries: [index as unknown as EventTimelineEntry],
      pattern: /data is required per §8\.2/,
    },
    {
      // 非有限数
      entries: [{ data: 1, T: Number.POSITIVE_INFINITY } as unknown as EventTimelineEntry],
      pattern: /T must be a finite number per §8\.2/,
    },
  ];
  for (const testCase of cases) {
    assert.throws(() => encodeEventTimeline(testCase.entries), testCase.pattern);
  }
  // 正しい入力は通り、自分の decode で読み戻せる
  const entries: EventTimelineEntry[] = [{ data: 1, T: 1000 }];
  assert.deepStrictEqual(decodeEventTimeline(encodeEventTimeline(entries)), entries);
});

test("Catalog: encodeCatalog は root に deltaUpdate を持つ Catalog を delta として返さない", () => {
  // version と tracks が wire に無いと、decode は delta update として読む
  const withoutVersion = {
    tracks: undefined as unknown as CatalogTrack[],
    generatedAt: 1720367991000,
    deltaUpdate: [{ op: "remove", tracks: [{ name: "x" }] }],
  } as unknown as Catalog;
  assert.throws(() => encodeCatalog(withoutVersion), /read as a delta update per §5\.1\.6/);

  // version がある場合は delta に含めてはならないフィールドとして拒否される (§5.3)
  const withVersion = {
    version: "draft-02",
    tracks: [],
    deltaUpdate: [],
  } as unknown as Catalog;
  assert.throws(
    () => encodeCatalog(withVersion),
    /invalid catalog delta: unexpected root field 'version' per §5\.3/,
  );
});

// JSON.parse は桁あふれした数値リテラル (1e999) を Infinity にする。生成日時も有限数でなければ
// 再 encode で null になり自分で decode できなくなるため、decode の時点で拒否する (§5.1.2)。
test("Catalog: decode は桁あふれした generatedAt を非有限数として reject する (§5.1.2)", () => {
  assert.throws(
    () =>
      decodeCatalogMessage(encodeRawJson('{"version":"draft-02","tracks":[],"generatedAt":1e999}')),
    /generatedAt must be a finite number per §5\.1\.2, got Infinity/,
  );
});

// 実行時には JavaScript から組み立てた delta で配列や object の型が崩れ得る。`length` や `type` を
// 無条件に読むと TypeError になり、「検証違反は plain Error」という契約から外れるため拒否する
// (operations が配列でない場合は §5.3 の「at least one operation」の文言にまとめ、operation が
// object でない場合は decode と同じ文言にする)。
test("CatalogDelta: operations が配列でない / operation が object でない場合は plain Error で reject する", () => {
  const nullOperations = { deltaUpdate: true, operations: null } as unknown as CatalogDelta;
  assert.throws(
    () => encodeCatalogDelta(nullOperations),
    /deltaUpdate must contain at least one operation per §5\.3/,
  );

  const nullOperation = { deltaUpdate: true, operations: [null] } as unknown as CatalogDelta;
  assert.throws(
    () => encodeCatalogDelta(nullOperation),
    /invalid catalog delta operation at index 0: expected object, got null/,
  );
});

test("CatalogDelta: 非有限数の generatedAt は encode / decode とも reject する (§5.1.2)", () => {
  const delta: CatalogDelta = {
    deltaUpdate: true,
    operations: [{ type: "remove", tracks: [{ name: "x" }] }],
    generatedAt: Number.POSITIVE_INFINITY,
  };
  assert.throws(
    () => encodeCatalogDelta(delta),
    /generatedAt must be a finite number per §5\.1\.2, got Infinity/,
  );

  assert.throws(
    () =>
      decodeCatalogMessage(
        encodeRawJson(
          '{"deltaUpdate":[{"op":"remove","tracks":[{"name":"x"}]}],"generatedAt":1e999}',
        ),
      ),
    /generatedAt must be a finite number per §5\.1\.2, got Infinity/,
  );
});

// =============================================================================
// encode / 生成時の track 単位 MUST 検証
// =============================================================================
// §5.2 の track 単位 MUST は decode 側 (validateCatalog) だけでなく、Catalog の生成
// (createCatalog) と送信 (encodeCatalog) の時点でも検証する。仕様違反の Catalog を
// ライブラリ自身が送り、相互接続の相手に拒否されたり自分の decodeCatalogMessage で
// 読めなくなったりする経路を塞ぐためである。検証は decode と同じ関数を通すため、
// エラー文言も受信側と一致する。

// §5.2.3: Within the catalog, track names MUST be unique per namespace.
// 「Within the catalog」は tracks と publishTracks の両方を含む。
test("Catalog: encodeCatalog は tracks と publishTracks をまたぐ重複を reject する (§5.2.3)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "log", packaging: "loc", isLive: true }],
    publishTracks: [{ name: "log", packaging: "moqlog", role: "log", isLive: true }],
  };
  assert.throws(
    () => encodeCatalog(catalog),
    /duplicate track name 'log' under namespace \(no namespace\) in publishTracks per §5\.2\.3/,
  );
});

// §5.2.14: initRef は initDataList (§5.1.7) のエントリを指す。参照切れの Catalog は
// 復号器の初期化データが無いまま configure へ進むため、encode の時点で拒否する。
test("Catalog: encodeCatalog は initRef の参照切れを reject する (§5.2.14)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "video", packaging: "loc", isLive: true, initRef: "missing" }],
    initDataList: [{ id: "v-init", type: "inline", data: "AQID" }],
  };
  assert.throws(
    () => encodeCatalog(catalog),
    /track 'video' has initRef 'missing' not present in initDataList per §5\.2\.14/,
  );
});

test("Catalog: encodeCatalog は packaging 別 MUST を reject する (§5.2.6 / §9.4 / §10.4)", () => {
  // §9.4: packaging="moqlog" の track は role="log" が MUST
  const moqlog: Catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [{ name: "log", packaging: "moqlog", isLive: true }],
  };
  assert.throws(
    () => encodeCatalog(moqlog),
    /moqlog track must have role='log' per §9\.4, got '\(absent\)'/,
  );

  // §10.4: packaging="moqmetrics" の track は role="metrics" が MUST
  const moqmetrics: Catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [{ name: "metrics", packaging: "moqmetrics", isLive: true }],
  };
  assert.throws(
    () => encodeCatalog(moqmetrics),
    /moqmetrics track must have role='metrics' per §10\.4, got '\(absent\)'/,
  );

  // §5.2.6: eventType は packaging="eventtimeline" のときだけ使える
  const eventType: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, eventType: "com.example.chat" }],
  };
  assert.throws(
    () => encodeCatalog(eventType),
    /eventType must not be used unless packaging is 'eventtimeline' per §5\.2\.6/,
  );
});

test("Catalog: encodeCatalog は role=video / audio の必須フィールド欠落を reject する (§5.2.19 / §5.2.23)", () => {
  // §5.2.19: role=video は codec が MUST
  assert.throws(
    () =>
      encodeCatalog({
        version: "draft-02",
        tracks: [{ name: "v", packaging: "loc", isLive: true, role: "video", bitrate: 1_000_000 }],
      }),
    /video track must include codec per §5\.2\.19/,
  );

  // §5.2.23: role=video は bitrate が MUST
  assert.throws(
    () =>
      encodeCatalog({
        version: "draft-02",
        tracks: [{ name: "v", packaging: "loc", isLive: true, role: "video", codec: "vp8" }],
      }),
    /video track must include bitrate per §5\.2\.23/,
  );

  // §5.2.19: role=audio も codec が MUST
  assert.throws(
    () =>
      encodeCatalog({
        version: "draft-02",
        tracks: [{ name: "a", packaging: "loc", isLive: true, role: "audio", bitrate: 128_000 }],
      }),
    /audio track must include codec per §5\.2\.19/,
  );

  // §5.2.23: role=audio も bitrate が MUST
  assert.throws(
    () =>
      encodeCatalog({
        version: "draft-02",
        tracks: [{ name: "a", packaging: "loc", isLive: true, role: "audio", codec: "opus" }],
      }),
    /audio track must include bitrate per §5\.2\.23/,
  );
});

// role は optional であり custom role も許されるため、role を持たない最小形の track には
// §5.2.19 / §5.2.23 を課さない (従来どおり encode できる)。§5.2.29 / §5.2.30 は codec 条件で
// あり、codec を持たないこの track には課さない。role が video の必須フィールドは publishTracks
// 経由の既存テストが固定しているため、ここでは role を持たない track と、role=audio で必要な
// フィールドが揃った track だけを確かめる。
test("Catalog: encodeCatalog は role を持たない track と必須フィールドを満たす audio track を encode する", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [
      { name: "raw", packaging: "loc", isLive: true },
      {
        name: "audio",
        packaging: "loc",
        isLive: true,
        role: "audio",
        codec: "opus",
        bitrate: 128_000,
        samplerate: 48_000,
        channelConfig: "2",
      },
    ],
  };
  const decoded = decodeCatalogMessage(encodeCatalog(catalog)) as Catalog;
  assert.deepStrictEqual(
    decoded.tracks.map((track) => track.name),
    ["raw", "audio"],
  );
});

// JSON.stringify は値が undefined のプロパティを出力しないため、そのようなフィールドは
// wire に現れない (受け手からは未指定に見える)。送っても問題のない Catalog を encode 時に
// 拒否しないことを固定する (exactOptionalPropertyTypes の型では書けないが、JavaScript から
// 組み立てた object には現れる)。
test("Catalog: encodeCatalog は JSON に出ない undefined の値のフィールドを未指定として扱う", () => {
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, displayHeight: undefined }],
  } as unknown as Catalog;
  const decoded = decodeCatalogMessage(encodeCatalog(catalog)) as Catalog;
  assert.isUndefined(decoded.tracks[0].displayHeight);
});

// JSON.stringify は関数値とシンボル値のプロパティも出力しない。
test("Catalog: encodeCatalog は JSON に出ない関数値のフィールドを未指定として扱う", () => {
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, displayHeight: () => 1 }],
  } as unknown as Catalog;
  const decoded = decodeCatalogMessage(encodeCatalog(catalog)) as Catalog;
  assert.isUndefined(decoded.tracks[0].displayHeight);
});

test("Catalog: encodeCatalog は JSON に出ないシンボル値のフィールドを未指定として扱う", () => {
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, displayHeight: Symbol("height") }],
  } as unknown as Catalog;
  const decoded = decodeCatalogMessage(encodeCatalog(catalog)) as Catalog;
  assert.isUndefined(decoded.tracks[0].displayHeight);
});

// JSON.stringify は疎配列の穴を null にする。encode は送る JSON を decode で検証するため、
// 穴を読み飛ばす検証 (every) に頼らず wire の null として拒否できる。
test("Catalog: depends は Track Name と renderGroup の両方を受け、解決 MUST を満たす (§5.2.15)", () => {
  // String は Track Name、Number は renderGroup を参照する
  const valid = decodeCatalogMessage(
    encodeRaw({
      version: "draft-02",
      tracks: [
        {
          name: "tl",
          packaging: "mediatimeline",
          isLive: true,
          // §7.2: 同じ renderGroup を group 参照と個別参照の両方で指せないため、
          // Track Name は別 group の track を指す
          depends: ["vid", 2],
        },
        { name: "vid", packaging: "loc", isLive: true },
        { name: "aud", packaging: "loc", isLive: true, renderGroup: 2 },
      ],
    }),
  ) as Catalog;
  assert.deepStrictEqual(valid.tracks[0].depends, ["vid", 2]);
});

test("Catalog: depends の参照先が無いと reject する (§5.2.15)", () => {
  // 存在しない Track Name
  assert.throws(
    () =>
      decodeCatalogMessage(
        encodeRaw({
          version: "draft-02",
          tracks: [
            { name: "tl", packaging: "mediatimeline", isLive: true, depends: ["missing"] },
            { name: "vid", packaging: "loc", isLive: true, renderGroup: 1 },
          ],
        }),
      ),
    /depends/,
  );
  // 存在しない renderGroup
  assert.throws(
    () =>
      decodeCatalogMessage(
        encodeRaw({
          version: "draft-02",
          tracks: [
            { name: "tl", packaging: "mediatimeline", isLive: true, depends: [9] },
            { name: "vid", packaging: "loc", isLive: true, renderGroup: 1 },
          ],
        }),
      ),
    /depends/,
  );
});

test("Catalog: encodeCatalog は depends の穴を wire と同じ null として reject する", () => {
  const depends: string[] = [];
  depends[1] = "video";
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, depends }],
  } as unknown as Catalog;
  assert.throws(
    () => encodeCatalog(catalog),
    /depends must be an array of strings and numbers per §5\.2\.15/,
  );
});

// JSON は非有限数 (NaN / ±Infinity) を null にするため、wire では §5.2 の number でなくなる。
// encode は送る JSON を decode で検証するため、decode と同じ文言で拒否される。
test("Catalog: encodeCatalog は非有限数のフィールドを reject する", () => {
  assert.throws(
    () =>
      encodeCatalog({
        version: "draft-02",
        tracks: [{ name: "v", packaging: "loc", isLive: true, bitrate: Number.NaN }],
      }),
    /bitrate must be a finite number per §5\.2\.23, got NaN/,
  );

  assert.throws(
    () =>
      encodeCatalog({
        version: "draft-02",
        tracks: [{ name: "v", packaging: "loc", isLive: true, width: Number.POSITIVE_INFINITY }],
      }),
    /width must be a finite number per §5\.2\.27, got Infinity/,
  );

  // template の number 要素 (§7.4.1) は変換の前の検証で拒否される
  assert.throws(
    () =>
      encodeCatalog({
        version: "draft-02",
        tracks: [
          {
            name: "vod",
            packaging: "loc",
            isLive: false,
            template: [Number.NaN, 0, [0n, 0n], [0n, 0n], 0, 0],
          },
        ],
      }),
    /template startMediaTime must be a finite number per §7\.4\.1, got NaN/,
  );
});

// JSON.parse は桁あふれした数値リテラル (1e999) を Infinity にする。wire では number だが
// 有限でなく、再 encode すると null になって自分で decode できなくなるため、decode の時点で
// 拒否する (`JSON.stringify` は非有限数を null にする。ECMA-262 の SerializeJSONProperty)。
test("Catalog: decode は桁あふれした数値リテラルを非有限数として reject する (§5.2.23)", () => {
  const raw =
    '{"version":"draft-02","tracks":[{"name":"v","packaging":"loc","isLive":true,"bitrate":1e999}]}';
  assert.throws(
    () => decodeCatalogMessage(encodeRawJson(raw)),
    /bitrate must be a finite number per §5\.2\.23, got Infinity/,
  );
});

// §5.1.7: initDataList のエントリと id の uniqueness。decode と同じ関数を通すため、壊れた
// entry は TypeError ではなく decode と同じ文言の plain Error になる。
test("Catalog: encodeCatalog と createCatalog は initDataList の構造違反を reject する", () => {
  const notAnObject = {
    version: "draft-02",
    tracks: [],
    initDataList: [null],
  } as unknown as Catalog;
  assert.throws(
    () => encodeCatalog(notAnObject),
    /invalid initDataList entry at index 0: expected object, got null/,
  );
  assert.throws(
    () => createCatalog([], { initDataList: [null] as unknown as InitDataEntry[] }),
    /invalid initDataList entry at index 0: expected object, got null/,
  );

  const duplicatedIds: Catalog = {
    version: "draft-02",
    tracks: [],
    initDataList: [
      { id: "init-1", type: "inline", data: "AQID" },
      { id: "init-1", type: "inline", data: "AQID" },
    ],
  };
  assert.throws(
    () => encodeCatalog(duplicatedIds),
    /duplicate initDataList id 'init-1', ids must be unique within the catalog per §5\.1\.7/,
  );
});

// JavaScript から組み立てた Catalog では、配列であるべきフィールドが何でもあり得る。`map` や
// `template` を無条件に読むと TypeError になり、「検証違反は plain Error」という契約から外れる
// ため、decode と同じ文言の plain Error で拒否する。
test("Catalog: encodeCatalog と createCatalog は配列でない tracks / publishTracks を reject する", () => {
  const missingTracks = { version: "draft-02" } as unknown as Catalog;
  assert.throws(
    () => encodeCatalog(missingTracks),
    /invalid catalog: tracks must be an array per §5\.1\.4, got undefined/,
  );

  const nullTracks = { version: "draft-02", tracks: null } as unknown as Catalog;
  assert.throws(
    () => encodeCatalog(nullTracks),
    /invalid catalog: tracks must be an array per §5\.1\.4, got object/,
  );

  const stringPublishTracks = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true }],
    publishTracks: "abc",
  } as unknown as Catalog;
  assert.throws(
    () => encodeCatalog(stringPublishTracks),
    /invalid catalog: publishTracks must be an array per §5\.1\.5, got string/,
  );

  assert.throws(
    () => createCatalog(null as unknown as CatalogTrack[]),
    /invalid catalog: tracks must be an array per §5\.1\.4, got object/,
  );
});

test("Catalog: encodeCatalog は配列内の object でない要素と配列でない template を reject する", () => {
  // object でない要素は decode 側の検証 (expected object) に委ねる
  const nullElement = {
    version: "draft-02",
    tracks: [null],
  } as unknown as Catalog;
  assert.throws(() => encodeCatalog(nullElement), /invalid track: expected object, got null/);

  // template が配列でない場合は 6 要素の検証で拒否する (要素数を読んで TypeError にしない)
  const notArrayTemplate = {
    version: "draft-02",
    tracks: [{ name: "vod", packaging: "loc", isLive: false, template: "abc" }],
  } as unknown as Catalog;
  assert.throws(
    () => encodeCatalog(notArrayTemplate),
    /template must be a 6-element array per §7\.4\.1, got string/,
  );

  // 配列だが 6 要素未満の場合も、要素を読む前に decode と同じ文言で拒否する
  const shortTemplate = {
    version: "draft-02",
    tracks: [{ name: "vod", packaging: "loc", isLive: false, template: [0, 0] }],
  } as unknown as Catalog;
  assert.throws(
    () => encodeCatalog(shortTemplate),
    /template must be a 6-element array per §7\.4\.1, got array of length 2/,
  );

  // Location が 2 要素配列でない場合も同じ
  const badLocationTemplate = {
    version: "draft-02",
    tracks: [{ name: "vod", packaging: "loc", isLive: false, template: [0, 0, null, null, 0, 0] }],
  } as unknown as Catalog;
  assert.throws(
    () => encodeCatalog(badLocationTemplate),
    /template startLocation must be a 2-element array per §7\.4\.1, got object/,
  );
});

// §7.2 / §8.3 の packaging 別 MUST (depends / mimeType) も encode の時点で拒否する。
test("Catalog: encodeCatalog は §7.2 の depends MUST を reject し、§8.3 の eventType MUST を reject する", () => {
  // §7.2: mediatimeline は depends MUST。mimeType の MUST は draft-02 で撤廃された
  assert.throws(
    () =>
      encodeCatalog({
        version: "draft-02",
        tracks: [
          { name: "t", packaging: "mediatimeline", isLive: true, mimeType: "application/json" },
        ],
      }),
    /mediatimeline track must include depends per §7\.2/,
  );

  // §8.3: eventtimeline は eventType MUST。depends と mimeType の MUST は draft-02 で撤廃された
  assert.throws(
    () =>
      encodeCatalog({
        version: "draft-02",
        tracks: [
          {
            name: "t",
            packaging: "eventtimeline",
            isLive: true,
            depends: [],
          },
        ],
      }),
    /eventtimeline track must include eventType per §5\.2\.6 \/ §8\.3/,
  );

  // draft-02 の正しい組み合わせ (eventType のみ) は受理される
  assert.doesNotThrow(() =>
    encodeCatalog({
      version: "draft-02",
      tracks: [
        { name: "t", packaging: "eventtimeline", isLive: true, eventType: "com.example.chat" },
      ],
    }),
  );
});

test("Catalog: encodeCatalog の JSON フィールド順序は version→...→tracks→publishTracks→initDataList (§5.1.7)", () => {
  // §5.1.7: The Initialization Data List, if present, MUST be located after the tracks array.
  // publishTracks の moqlog track は §9.4 が role="log" を MUST とするため付ける
  // (encode 時にも track 単位の MUST を検証する)。
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "video", packaging: "loc", isLive: true }],
    initDataList: [{ id: "v-init", type: "inline", data: "AQID" }],
    publishTracks: [{ name: "log", packaging: "moqlog", role: "log", isLive: true }],
  };
  const json = new TextDecoder().decode(encodeCatalog(catalog));
  const tracksAt = json.indexOf('"tracks"');
  const publishTracksAt = json.indexOf('"publishTracks"');
  const initDataListAt = json.indexOf('"initDataList"');
  assert.isTrue(tracksAt < publishTracksAt);
  assert.isTrue(publishTracksAt < initDataListAt);
});

test("Catalog: tracks 配列内 (name, namespace) タプル重複は reject (§5.2.3)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [
      { name: "video", packaging: "loc", isLive: true, namespace: "room1" },
      { name: "video", packaging: "loc", isLive: true, namespace: "room1" },
    ],
  };
  assert.throws(() => decodeCatalogMessage(encodeRaw(catalog)), /duplicate track name 'video'/);
});

test("Catalog: tracks と publishTracks をまたぐ (name, namespace) 重複は reject (§5.2.3)", () => {
  // §5.2.3: "Within the catalog, track names MUST be unique per namespace."
  // 「Within the catalog」は両配列を含むため、subscribe 用と publish 用の同名共存は拒否する。
  // 違反した track の由来 (publishTracks) がエラー文言に含まれる。
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "log", packaging: "loc", isLive: true }],
    publishTracks: [{ name: "log", packaging: "moqlog", role: "log", isLive: true }],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /duplicate track name 'log' under namespace \(no namespace\) in publishTracks per §5\.2\.3/,
  );
});

test("Catalog: tracks と publishTracks で namespace が異なれば同名でも受理される (§5.2.3)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "video", packaging: "loc", isLive: true, namespace: "room1" }],
    publishTracks: [
      {
        name: "video",
        packaging: "loc",
        isLive: true,
        namespace: "room2",
        role: "video",
        codec: "av01",
        bitrate: 1,
        framerate: 30,
      },
    ],
  };
  const decoded = decodeCatalogMessage(encodeCatalog(catalog)) as Catalog;
  assert.strictEqual(decoded.tracks[0].name, "video");
  assert.strictEqual(decoded.publishTracks?.[0].name, "video");
});

// isAudioCodec は WebCodecs Codec Registry §3 Audio Codec Registry の codec string を受理し、
// 高レベル API の parseAudioCodec が扱う opus / mp4a を含む (判定が狭まると §5.2.29 / §5.2.30
// の MUST が抜けるため、登録済みの audio codec を網羅する)。
test("isAudioCodec: Audio Codec Registry の codec string を受理する (§5.2.29 / §5.2.30)", () => {
  for (const codec of [
    "alaw",
    "flac",
    "mp3",
    "mp4a.40.2",
    "mp4a.69",
    "opus",
    "pcm-s16",
    "pcm-f32",
    "ulaw",
    "vorbis",
  ]) {
    assert.isTrue(isAudioCodec(codec), codec);
  }
});

test("isAudioCodec: video codec と未知の codec は audio codec と判定しない", () => {
  for (const codec of [
    "av01.0.04M.08",
    "avc1.42001f",
    "hvc1.1.6.L93.B0",
    "vp8",
    "vp09.00.10.08",
    "com.example.custom",
  ]) {
    assert.isFalse(isAudioCodec(codec), codec);
  }
});

test("Catalog: role=video で codec が無いと reject (§5.2.19)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, role: "video", bitrate: 1000 }],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /invalid track 'v': video track must include codec per §5\.2\.19/,
  );
});

test("Catalog: role=video で bitrate が無いと reject (§5.2.23)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, role: "video", codec: "av01" }],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /invalid track 'v': video track must include bitrate per §5\.2\.23/,
  );
});

test("Catalog: role=audio で codec が無いと reject (§5.2.19。role 条件)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "a",
        packaging: "loc",
        isLive: true,
        role: "audio",
        bitrate: 128000,
        samplerate: 48000,
        channelConfig: "2",
      },
    ],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /invalid track 'a': audio track must include codec per §5\.2\.19/,
  );
});

test("Catalog: role=audio で bitrate が無いと reject (§5.2.23。role 条件)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "a",
        packaging: "loc",
        isLive: true,
        role: "audio",
        codec: "opus",
        samplerate: 48000,
        channelConfig: "2",
      },
    ],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /invalid track 'a': audio track must include bitrate per §5\.2\.23/,
  );
});

// §5.2.29 / §5.2.30 は packaging にも依存しない。moqlog / moqmetrics の track は codec を
// 要求されない (§9.4 / §10.4) が、audio codec を持つなら samplerate / channelConfig が MUST。
test("Catalog: moqlog の track でも audio codec を持てば samplerate が MUST (§5.2.29)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [{ name: "log", packaging: "moqlog", role: "log", isLive: true, codec: "opus" }],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /invalid track 'log': audio track must include samplerate per §5\.2\.29/,
  );
});

// §5.2.29 / §5.2.30 の条件は「audio codecs are specified」であり role ではない
// (draft-ietf-moq-msf-02 §5.2.7 Table 7 の audio 系 role は audio と audiodescription で、
// custom role も許される)。audio codec を持つ track には role によらず必須にする。
test("Catalog: role=audiodescription で audio codec を持ち samplerate が無いと reject (§5.2.29)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "a",
        packaging: "loc",
        isLive: true,
        role: "audiodescription",
        codec: "opus",
        bitrate: 128000,
        channelConfig: "2",
      },
    ],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /invalid track 'a': audio track must include samplerate per §5\.2\.29/,
  );
});

test("Catalog: role 未指定で audio codec を持ち channelConfig が無いと reject (§5.2.30)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "a",
        packaging: "loc",
        isLive: true,
        codec: "opus",
        samplerate: 48000,
      },
    ],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /invalid track 'a': audio track must include channelConfig per §5\.2\.30/,
  );
});

test("Catalog: custom role で audio codec を持ち samplerate が無いと reject (§5.2.29)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "a",
        packaging: "loc",
        isLive: true,
        role: "com.example.commentary",
        codec: "mp4a.40.2",
        bitrate: 128000,
        channelConfig: "2",
      },
    ],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /invalid track 'a': audio track must include samplerate per §5\.2\.29/,
  );
});

// §5.2.29 / §5.2.30 は audio codec が条件であるため、role=audio でも codec が audio codec で
// なければ課さない (codec / bitrate の必須は §5.2.19 / §5.2.23 として残る)。
test("Catalog: role=audio でも audio codec でなければ samplerate / channelConfig を課さない", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "a",
        packaging: "loc",
        isLive: true,
        role: "audio",
        codec: "com.example.custom",
        bitrate: 128000,
        // §5.2.4.1 Table 6 は loc + role audio に samplerate / channelConfig を MUST とする。
        // §5.2.29 / §5.2.30 の条件 (audio codec を持つ) とは別の要求である
        samplerate: 48000,
        channelConfig: "2",
      },
    ],
  };
  const decoded = decodeCatalogMessage(encodeCatalog(catalog)) as Catalog;
  assert.strictEqual(decoded.tracks[0].codec, "com.example.custom");
});

test("Catalog: encodeCatalog も role 未指定で audio codec の samplerate 欠落を reject する (§5.2.29)", () => {
  assert.throws(
    () =>
      encodeCatalog({
        version: "draft-02",
        tracks: [{ name: "a", packaging: "loc", isLive: true, codec: "opus", channelConfig: "2" }],
      }),
    /audio track must include samplerate per §5\.2\.29/,
  );
});

test("Catalog: encodeCatalog も role 未指定で audio codec の channelConfig 欠落を reject する (§5.2.30)", () => {
  assert.throws(
    () =>
      encodeCatalog({
        version: "draft-02",
        tracks: [{ name: "a", packaging: "loc", isLive: true, codec: "opus", samplerate: 48000 }],
      }),
    /audio track must include channelConfig per §5\.2\.30/,
  );
});

// 検証順は packaging 別 MUST → role 条件 (codec → bitrate) → codec 条件 (samplerate →
// channelConfig)。role=audio の代表ケースで、どのエラーが先に報告されるかを固定する
// (入力は既存テストと同じ組み合わせを使い、報告されるエラーの優先順位だけを確かめる)。
test("Catalog: role=audio の欠落は codec / bitrate (§5.2.19 / §5.2.23) が samplerate より先に報告される", () => {
  // bitrate と samplerate の両方が無いときは role 条件の bitrate が先
  assert.throws(
    () =>
      decodeCatalogMessage(
        encodeRaw({
          version: "draft-02",
          tracks: [{ name: "a", packaging: "loc", isLive: true, role: "audio", codec: "opus" }],
        }),
      ),
    /audio track must include bitrate per §5\.2\.23/,
  );

  // bitrate があり samplerate と channelConfig が無いときは samplerate が先
  assert.throws(
    () =>
      decodeCatalogMessage(
        encodeRaw({
          version: "draft-02",
          tracks: [
            {
              name: "a",
              packaging: "loc",
              isLive: true,
              role: "audio",
              codec: "opus",
              bitrate: 128000,
            },
          ],
        }),
      ),
    /audio track must include samplerate per §5\.2\.29/,
  );
});

test("Catalog: audio codec を持ち role=audio の track で samplerate が無いと reject (§5.2.29)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "a",
        packaging: "loc",
        isLive: true,
        role: "audio",
        codec: "opus",
        bitrate: 128000,
        channelConfig: "2",
      },
    ],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /invalid track 'a': audio track must include samplerate per §5\.2\.29/,
  );
});

test("Catalog: audio codec を持ち role=audio の track で channelConfig が無いと reject (§5.2.30)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "a",
        packaging: "loc",
        isLive: true,
        role: "audio",
        codec: "opus",
        bitrate: 128000,
        samplerate: 48000,
      },
    ],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /invalid track 'a': audio track must include channelConfig per §5\.2\.30/,
  );
});

test("Catalog: tracks の initRef の参照切れも reject (§5.2.14)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, initRef: "missing" }],
    initDataList: [],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /invalid catalog: track 'v' has initRef 'missing' not present in initDataList per §5\.2\.14/,
  );
});

test("Catalog: initDataList の id 自体が変数を含む場合は initRef を検証しない (§5.4)", () => {
  // 置換後の id は判定できないため、参照切れを確定できない
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, initRef: "init1" }],
    initDataList: [{ id: "%init%", type: "inline", data: "AAAA" }],
  };
  const decoded = decodeCatalogMessage(encodeRaw(catalog)) as Catalog;
  assert.strictEqual(decoded.tracks[0].initRef, "init1");
});

test("Catalog: publishTracks の initRef の参照切れも reject (§5.2.14)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [{ name: "v", packaging: "loc", isLive: true, initRef: "missing" }],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /invalid catalog: track 'v' has initRef 'missing' not present in initDataList per §5\.2\.14/,
  );
});

test("Catalog: initDataList の type は Table 3 の 3 値だけを受理する (§5.1.7)", () => {
  for (const type of ["uri", "INLINE", ""]) {
    assert.throws(
      () =>
        decodeCatalogMessage(
          encodeRaw({
            version: "draft-02",
            tracks: [{ name: "v", packaging: "loc", isLive: true, initRef: "init" }],
            initDataList: [{ id: "init", type, data: "AAAA" }],
          }),
        ),
      /is not defined in Table 3 per §5\.1\.7/,
    );
  }
  // property 型の data は hex 表記
  assert.throws(
    () =>
      decodeCatalogMessage(
        encodeRaw({
          version: "draft-02",
          tracks: [{ name: "v", packaging: "loc", isLive: true, initRef: "init" }],
          initDataList: [{ id: "init", type: "object-property", data: "not-hex" }],
        }),
      ),
    /must be a property type in hex notation per §5\.1\.7/,
  );
  // 空の id は拒否する
  assert.throws(
    () =>
      decodeCatalogMessage(
        encodeRaw({
          version: "draft-02",
          tracks: [{ name: "v", packaging: "loc", isLive: true }],
          initDataList: [{ id: "", type: "inline", data: "AAAA" }],
        }),
      ),
    /id must not be empty per §5\.1\.7/,
  );
});

test("resolveInitDataEntry: type ごとに data の意味を返す (§5.1.7)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [
      { name: "v", packaging: "loc", isLive: true, initRef: "inline-ref" },
      { name: "a", packaging: "loc", isLive: true, initRef: "property-ref" },
      { name: "b", packaging: "loc", isLive: true },
    ],
    initDataList: [
      { id: "inline-ref", type: "inline", data: "AAAA" },
      { id: "property-ref", type: "object-property", data: "0x0d" },
    ],
  };
  assert.deepStrictEqual(resolveInitDataEntry(catalog, catalog.tracks[0]), {
    id: "inline-ref",
    type: "inline",
    data: "AAAA",
  });
  assert.deepStrictEqual(resolveInitDataEntry(catalog, catalog.tracks[1]), {
    id: "property-ref",
    type: "object-property",
    data: "0x0d",
  });
  // initRef を持たない track は undefined
  assert.isUndefined(resolveInitDataEntry(catalog, catalog.tracks[2]));
});

test("Catalog: initRef は type を問わず initDataList のエントリを指せば受理される (§5.2.14)", () => {
  // 参照先の有無だけを見て type は問わない (inline と property 型の両方)
  const catalog = {
    version: "draft-02",
    tracks: [
      { name: "v", packaging: "loc", isLive: true, initRef: "init1" },
      { name: "a", packaging: "loc", isLive: true, initRef: "init2" },
    ],
    initDataList: [
      { id: "init1", type: "inline", data: "AAAA" },
      { id: "init2", type: "object-property", data: "0x0d" },
    ],
  };
  const decoded = decodeCatalogMessage(encodeRaw(catalog)) as Catalog;
  assert.strictEqual(decoded.tracks[0].initRef, "init1");
  assert.strictEqual(decoded.tracks[1].initRef, "init2");
});

test("Catalog: initRef の §5.4 変数の判定は値の途中に % がある場合も対象外になる (§5.4)", () => {
  // §5.4.1 は %name% が値の任意位置に現れ得るため、前方一致ではなく部分一致で判定する
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, initRef: "prefix-%init%" }],
  };
  const decoded = decodeCatalogMessage(encodeRaw(catalog)) as Catalog;
  assert.strictEqual(decoded.tracks[0].initRef, "prefix-%init%");
});

test("Catalog: initDataList の id の途中に % がある場合も initRef を検証しない (§5.4)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, initRef: "init1" }],
    initDataList: [{ id: "init-%x%", type: "inline", data: "AAAA" }],
  };
  const decoded = decodeCatalogMessage(encodeRaw(catalog)) as Catalog;
  assert.strictEqual(decoded.tracks[0].initRef, "init1");
});

test("Catalog: initRef の参照切れ判定は §5.4 の変数を含む値を対象外にする (§5.4)", () => {
  // 置換前の値は参照先を判定できないため、未解決の %name% は拒否しない
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, initRef: "%init%" }],
  };
  const decoded = decodeCatalogMessage(encodeRaw(catalog)) as Catalog;
  assert.strictEqual(decoded.tracks[0].initRef, "%init%");
});

test("Catalog: publishTracks 配列内の name uniqueness 違反は reject (§5.2.3)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [
      { name: "log", packaging: "moqlog", role: "log", isLive: true },
      { name: "log", packaging: "moqlog", role: "log", isLive: true },
    ],
  };
  assert.throws(() => decodeCatalogMessage(encodeRaw(catalog)), /duplicate track name 'log'/);
});

test("Catalog: targetLatency と buffers の併存は reject (§5.2.9/§5.2.10)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "v",
        packaging: "loc",
        isLive: true,
        targetLatency: 2000,
        buffers: { target: 1500 },
      },
    ],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /targetLatency and buffers must not coexist/,
  );
});

test("Catalog: packaging=eventtimeline で eventType 欠落は reject (§5.2.6/§8.3)", () => {
  // depends と mimeType は揃えて、eventType 欠落のみを検出させる
  const catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "e",
        packaging: "eventtimeline",
        isLive: true,
        depends: ["v"],
        mimeType: "application/json",
      },
    ],
  };
  assert.throws(() => decodeCatalogMessage(encodeRaw(catalog)), /must include eventType/);
});

test("Catalog: packaging が eventtimeline 以外で eventType 含有は reject (§5.2.6)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, eventType: "x" }],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /eventType must not be used unless packaging is 'eventtimeline'/,
  );
});

test("Catalog: packaging=mediatimeline で depends 欠落は reject (§7.2)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "t", packaging: "mediatimeline", isLive: true, mimeType: "application/json" }],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /mediatimeline track must include depends/,
  );
});

test("Catalog: packaging=mediatimeline の mimeType は任意になった (§7.2)", () => {
  // draft-02 は §7.2 から mimeType="application/json" の MUST を撤廃した
  const catalog = {
    version: "draft-02",
    tracks: [
      { name: "v", packaging: "loc", isLive: true },
      {
        name: "t",
        packaging: "mediatimeline",
        isLive: true,
        depends: ["v"],
        mimeType: "text/plain",
      },
    ],
  };
  const decoded = decodeCatalogMessage(encodeRaw(catalog)) as Catalog;
  assert.strictEqual(decoded.tracks[1].mimeType, "text/plain");
});

test("Catalog: packaging=eventtimeline の depends / mimeType は任意になった (§8.3)", () => {
  // draft-02 は §8.3 から depends と mimeType の MUST を撤廃し、eventType だけを MUST にした
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "e", packaging: "eventtimeline", isLive: true, eventType: "x" }],
  };
  const decoded = decodeCatalogMessage(encodeRaw(catalog)) as Catalog;
  assert.strictEqual(decoded.tracks[0].eventType, "x");
  assert.isUndefined(decoded.tracks[0].depends);
});

test("Catalog: moq-secure-objects で cipherSuite 欠落は reject (§5.2.39)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "v",
        packaging: "loc",
        isLive: true,
        encryptionScheme: "moq-secure-objects",
      },
    ],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /cipherSuite must be present when encryptionScheme is 'moq-secure-objects' per §5\.2\.39/,
  );

  // custom scheme は cipherSuite を要求しない
  const custom = {
    version: "draft-02",
    tracks: [
      {
        name: "v",
        packaging: "loc",
        isLive: true,
        encryptionScheme: "com.example.custom-encryption",
      },
    ],
  };
  assert.doesNotThrow(() => decodeCatalogMessage(encodeRaw(custom)));

  // moq-secure-objects は cipherSuite / keyId / trackBaseKey の 3 つが揃って初めて受理する
  const withSuite = {
    version: "draft-02",
    tracks: [
      {
        name: "v",
        packaging: "loc",
        isLive: true,
        encryptionScheme: "moq-secure-objects",
        cipherSuite: "aes-128-gcm-sha256",
      },
    ],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(withSuite)),
    /keyId must be present when encryptionScheme is 'moq-secure-objects' per §4\.4\.3/,
  );
  const withKeys = {
    version: "draft-02",
    tracks: [
      {
        name: "v",
        packaging: "loc",
        isLive: true,
        encryptionScheme: "moq-secure-objects",
        cipherSuite: "aes-128-gcm-sha256",
        keyId: "key-1",
      },
    ],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(withKeys)),
    /trackBaseKey must be present when encryptionScheme is 'moq-secure-objects' per §4\.4\.3/,
  );
  const complete = {
    version: "draft-02",
    tracks: [
      {
        name: "v",
        packaging: "loc",
        isLive: true,
        encryptionScheme: "moq-secure-objects",
        cipherSuite: "aes-128-gcm-sha256",
        keyId: "key-1",
        trackBaseKey: "AAAAAAAAAAAAAAAAAAAAAA",
      },
    ],
  };
  assert.doesNotThrow(() => decodeCatalogMessage(encodeRaw(complete)));
});

test("Catalog: 小文字の mimetype は未知フィールドとして扱い、受理して保持する (§5)", () => {
  // §5: Implementations MUST ignore any fields they do not understand. Table 4 の JSON 名は
  // `mimeType` なので `mimetype` は未知フィールドであり、catalog を invalid にしない
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, mimetype: "video/mp4" }],
  };
  const decoded = decodeCatalogMessage(encodeRaw(catalog)) as Catalog;
  assert.strictEqual(
    (decoded.tracks[0] as unknown as Record<string, unknown>).mimetype,
    "video/mp4",
  );
  // 既知の mimeType は型付きフィールドとして読む
  const withCanonical = decodeCatalogMessage(
    encodeRaw({
      version: "draft-02",
      tracks: [{ name: "v", packaging: "loc", isLive: true, mimeType: "video/mp4" }],
    }),
  ) as Catalog;
  assert.strictEqual(withCanonical.tracks[0].mimeType, "video/mp4");
});

test("Catalog: parentName を delta 外で含めると reject (§5.2.34)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, parentName: "base" }],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /parentName must only be included inside a clone operation/,
  );
});

test("Catalog: draft-01 の connectionUri は connectionURI として読まない (§5.2.37)", () => {
  // draft-02 の JSON 名は connectionURI。`connectionUri` は未知フィールドとして保持され、
  // 型付きフィールドには入らない (§5 の未知フィールド無視を、本実装は保持として解釈する)
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, connectionUri: "moqt://example.com" }],
  };
  const decoded = decodeCatalogMessage(encodeRaw(catalog)) as Catalog;
  assert.isUndefined(decoded.tracks[0].connectionURI);
});

test("Catalog: connectionURI を publishTracks で受理し、moqt URI として検証する (§5.2.37)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [
      {
        name: "log",
        packaging: "moqlog",
        role: "log",
        isLive: true,
        connectionURI: "moqt://logs.example.com:4443",
      },
    ],
  };
  const decoded = decodeCatalogMessage(encodeCatalog(catalog)) as Catalog;
  assert.strictEqual(decoded.publishTracks?.[0].connectionURI, "moqt://logs.example.com:4443");

  // §5.2.37: The URI MUST be a valid MOQT endpoint URI
  const invalid = {
    version: "draft-02",
    tracks: [],
    publishTracks: [
      {
        name: "log",
        packaging: "moqlog",
        role: "log",
        isLive: true,
        connectionURI: "https://logs.example.com/moqt",
      },
    ],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(invalid)),
    /connectionURI must be a valid MOQT endpoint URI/,
  );
});

// draft-ietf-moq-msf-02 §9.4: packaging="moqlog" の Log track は role="log" が MUST。
test("Catalog: packaging=moqlog で role=log は許可 (§9.4)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [{ name: "log", packaging: "moqlog", role: "log", isLive: true }],
  };
  const decoded = decodeCatalogMessage(encodeCatalog(catalog)) as Catalog;
  assert.strictEqual(decoded.publishTracks?.[0].role, "log");
});

test("Catalog: packaging=moqlog で role 欠落は reject (§9.4)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [{ name: "log", packaging: "moqlog", isLive: true }],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /moqlog track must have role='log' per §9.4/,
  );
});

test("Catalog: packaging=moqlog で role=log 以外は reject (§9.4)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [{ name: "log", packaging: "moqlog", role: "video", isLive: true }],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /moqlog track must have role='log' per §9.4/,
  );
});

// draft-ietf-moq-msf-02 §10.4: packaging="moqmetrics" の Metrics track は role="metrics" が MUST。
test("Catalog: packaging=moqmetrics で role=metrics は許可 (§10.4)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [{ name: "metrics", packaging: "moqmetrics", role: "metrics", isLive: true }],
  };
  const decoded = decodeCatalogMessage(encodeCatalog(catalog)) as Catalog;
  assert.strictEqual(decoded.publishTracks?.[0].role, "metrics");
});

test("Catalog: packaging=moqmetrics で role 欠落は reject (§10.4)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [{ name: "metrics", packaging: "moqmetrics", isLive: true }],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /moqmetrics track must have role='metrics' per §10.4/,
  );
});

test("Catalog: packaging=moqmetrics で role=metrics 以外は reject (§10.4)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [{ name: "metrics", packaging: "moqmetrics", role: "video", isLive: true }],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /moqmetrics track must have role='metrics' per §10.4/,
  );
});

test("Catalog: trackDuration を isLive=true で含めると reject (§5.2.36)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, trackDuration: 1000 }],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(catalog)),
    /trackDuration must not be included when isLive is true/,
  );
});

test("Catalog: 未知ルートフィールドは検証しないが保持する (§5)", () => {
  // §5: A parser MUST ignore fields it does not understand.
  // 本実装では「ignore」を「検証はしないが保持」と解釈する（§5.4 Variable Substitution の対象になり得るため）。
  const raw = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true }],
    customRootField: { foo: "bar" },
  };
  const decoded = decodeCatalogMessage(encodeRaw(raw)) as Catalog;
  assert.strictEqual(decoded.tracks[0].name, "v");
  assert.deepEqual((decoded as unknown as Record<string, unknown>).customRootField, {
    foo: "bar",
  });
});

// __proto__ の取り扱い（§5 の未知フィールド保持）
//
// JSON.parse は "__proto__" を own data property として作るため Object.keys に現れる。
// 通常の代入で別のオブジェクトへ写すと Object.prototype の __proto__ setter が呼ばれ
// [[Prototype]] が差し替わる。保持・再出力・置換の各経路がそれを踏まないことを固定する。
// 入力は生の JSON 文字列にする (オブジェクトリテラルの "__proto__" は own property に
// ならないため、リテラルで書くと検証にならない)。

test("Catalog: __proto__ を含む未知ルートフィールドを decode してもプロトタイプが差し替わらない (§5)", () => {
  const json =
    '{"version":"draft-02","tracks":[{"name":"v","packaging":"loc","isLive":true}],"__proto__":{"polluted":true}}';
  const decoded = decodeCatalogMessage(encodeRawJson(json)) as Catalog;
  assertOwnProtoField(decoded, { polluted: true });
  // encode → 再 decode でも own property として保持される (round-trip)
  assertOwnProtoField(decodeCatalogMessage(encodeCatalog(decoded)), { polluted: true });
});

test("Catalog: 未知ルートフィールドの __proto__ が null でもプロトタイプが差し替わらない (§5)", () => {
  // 通常の代入では null プロトタイプになり、Object.prototype のメソッドを継承経由で
  // 呼べないオブジェクトができていた
  const json =
    '{"version":"draft-02","tracks":[{"name":"v","packaging":"loc","isLive":true}],"__proto__":null}';
  const decoded = decodeCatalogMessage(encodeRawJson(json)) as Catalog;
  assertOwnProtoField(decoded, null);
});

test("Catalog: 未知ルートフィールドの __proto__ に偽の既知フィールドを入れても encode に漏れない (§5)", () => {
  // 通常の代入では差し替えたプロトタイプ経由で generatedAt / isComplete が見え、
  // 再 encode の JSON に載っていた
  const json =
    '{"version":"draft-02","tracks":[{"name":"v","packaging":"loc","isLive":true}],"__proto__":{"generatedAt":"evil","isComplete":true}}';
  const decoded = decodeCatalogMessage(encodeRawJson(json)) as Catalog;
  assert.isUndefined(decoded.generatedAt);
  assert.isUndefined(decoded.isComplete);
  const redecoded = decodeCatalogMessage(encodeCatalog(decoded)) as Catalog;
  assert.isFalse(Object.hasOwn(redecoded, "generatedAt"));
  assert.isFalse(Object.hasOwn(redecoded, "isComplete"));
});

test("Catalog: __proto__ を含む未知 track フィールドを decode してもプロトタイプが差し替わらない (§5)", () => {
  const json =
    '{"version":"draft-02","tracks":[{"name":"v","packaging":"loc","isLive":true,"__proto__":{"polluted":true}}]}';
  const decoded = decodeCatalogMessage(encodeRawJson(json)) as Catalog;
  assertOwnProtoField(decoded.tracks[0], { polluted: true });
  // encode の wire にも own property として現れる
  const wire = JSON.parse(new TextDecoder().decode(encodeCatalog(decoded))) as {
    tracks: Record<string, unknown>[];
  };
  assert.isTrue(Object.hasOwn(wire.tracks[0], "__proto__"));
});

test("Catalog: 未知ルートフィールドの __proto__ が配列でもプロトタイプが差し替わらない (§5)", () => {
  // 通常の代入では配列インスタンスがプロトタイプになり、継承経由で length と添字が見えていた
  const json =
    '{"version":"draft-02","tracks":[{"name":"v","packaging":"loc","isLive":true}],"__proto__":[1,2]}';
  const decoded = decodeCatalogMessage(encodeRawJson(json)) as Catalog;
  assertOwnProtoField(decoded, [1, 2]);
  assert.isUndefined((decoded as unknown as { length?: number }).length);
});

test("Catalog: template を持つ track でも __proto__ が encode で保持される (§5 / §7.4.1)", () => {
  // template を持つ track だけが serializeTrackForJson のコピー経路を通る。このコピーが
  // Object.assign だと own `__proto__` が wire から消え、プロトタイプが差し替わる
  // §5.2.15: depends の String はちょうど 1 つの他 track の Track Name を指す必要がある
  const json =
    '{"version":"draft-02","tracks":[{"name":"v","packaging":"loc","isLive":true},{"name":"vod","packaging":"mediatimeline","isLive":false,"depends":["v"],"mimeType":"application/json","template":[0,1000,[0,0],[0,0],0,0],"__proto__":{"polluted":true}}]}';
  const decoded = decodeCatalogMessage(encodeRawJson(json)) as Catalog;
  const redecoded = decodeCatalogMessage(encodeCatalog(decoded)) as Catalog;
  // 1 件目は depends の参照先、2 件目が template を持つ track
  assertOwnProtoField(redecoded.tracks[1], { polluted: true });
  // template の bigint 変換を含めて round-trip する
  assert.deepStrictEqual(redecoded.tracks[1].template, [0, 1000, [0n, 0n], [0n, 0n], 0, 0]);
});

test("CatalogDelta: __proto__ を含む Root フィールドは reject する (§5.3)", () => {
  // §5.3 は generatedAt 以外の Root Catalog fields を MUST NOT とする。未知フィールドを保持
  // しないため、`__proto__` がオブジェクトへ取り込まれる経路自体が無い
  const json =
    '{"generatedAt":1,"deltaUpdate":[{"op":"add","tracks":[{"name":"v","packaging":"loc","isLive":true}]}],"__proto__":{"polluted":true}}';
  assert.throws(
    () => decodeCatalogMessage(encodeRawJson(json)),
    /unexpected root field '__proto__' per §5\.3/,
  );
});

test("applyCatalogDelta: 引き継いだ __proto__ でもプロトタイプが差し替わらない (§5)", () => {
  const json =
    '{"version":"draft-02","tracks":[{"name":"v","packaging":"loc","isLive":true}],"__proto__":{"polluted":true}}';
  const current = decodeCatalogMessage(encodeRawJson(json)) as Catalog;
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "add", tracks: [{ name: "audio", packaging: "loc", isLive: true }] }],
  };
  const result = applyCatalogDelta(current, delta);
  assertOwnProtoField(result, { polluted: true });
  assert.strictEqual(result.tracks.length, 2);
});

test("resolveCatalogVariables: 未知 root field の __proto__ を置換してもプロトタイプが差し替わらない (§5.4)", () => {
  // string 値の __proto__ は decode の代入で無視されてフィールドごと消えていた
  // (この関数自身の代入先は spread 済みのため挙動は変わらない)
  const json =
    '{"version":"draft-02","tracks":[{"name":"v","packaging":"loc","isLive":true}],"__proto__":"%id%"}';
  const decoded = decodeCatalogMessage(encodeRawJson(json)) as Catalog;
  const resolved = resolveCatalogVariables(decoded, { id: "42" });
  assertOwnProtoField(resolved, "42");
});

test("resolveCatalogVariables: 未知 track フィールドの __proto__ を置換してもプロトタイプが差し替わらない (§5.4)", () => {
  const json =
    '{"version":"draft-02","tracks":[{"name":"v","packaging":"loc","isLive":true,"__proto__":"%id%"}]}';
  const decoded = decodeCatalogMessage(encodeRawJson(json)) as Catalog;
  const resolved = resolveCatalogVariables(decoded, { id: "42" });
  assertOwnProtoField(resolved.tracks[0], "42");
});

test("resolveCatalogVariables: ネストした未知フィールドの __proto__ でもプロトタイプが差し替わらない (§5.4)", () => {
  const json =
    '{"version":"draft-02","tracks":[{"name":"v","packaging":"loc","isLive":true,"vendorExt":{"__proto__":{"polluted":true},"url":"https://log.example/%id%"}}]}';
  const decoded = decodeCatalogMessage(encodeRawJson(json)) as Catalog;
  const resolved = resolveCatalogVariables(decoded, { id: "42" });
  const vendorExt = (resolved.tracks[0] as unknown as Record<string, unknown>).vendorExt as {
    url: string;
  };
  assertOwnProtoField(vendorExt, { polluted: true });
  // ネスト内の string も従来どおり置換される
  assert.strictEqual(vendorExt.url, "https://log.example/42");
});

test("resolveCatalogVariables: authInfo の __proto__ が object 値でもプロトタイプが差し替わらない (§5.2.42)", () => {
  // authInfo の値は scheme-specific の configuration object であり (§5.2.42)、
  // object を代入すると通常の代入ではプロトタイプが差し替わっていた
  const json =
    '{"version":"draft-02","tracks":[{"name":"v","packaging":"loc","isLive":true,"authInfo":{"__proto__":{"cat":true},"scheme":"%id%"}}]}';
  const decoded = decodeCatalogMessage(encodeRawJson(json)) as Catalog;
  const resolved = resolveCatalogVariables(decoded, { id: "42" });
  const authInfo = resolved.tracks[0].authInfo;
  assert.isDefined(authInfo);
  assertOwnProtoField(authInfo as object, { cat: true });
  assert.strictEqual((authInfo as Record<string, unknown>).scheme, "42");
});

test("Catalog: template の round-trip と precision loss reject (§7.4.1)", () => {
  // §7.4.1: 6 要素配列 [startMediaTime, deltaMediaTime, startLocation, deltaLocation, startWallclock, deltaWallclock]
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "vod",
        packaging: "loc",
        isLive: false,
        template: [0, 2002, [0n, 0n], [1n, 0n], 1759924158381, 2002],
      },
    ],
  };
  const encoded = encodeCatalog(catalog);
  const decoded = decodeCatalogMessage(encoded) as Catalog;
  // bigint → number で再変換され、validate 側で bigint に戻る
  assert.deepStrictEqual(decoded.tracks[0].template, [
    0,
    2002,
    [0n, 0n],
    [1n, 0n],
    1759924158381,
    2002,
  ]);
});

test("Catalog: encodeCatalog 時に template Location が precision loss する値は reject (§7.4.1)", () => {
  // encode 経路でも (decode 経路と同様に) Number.MAX_SAFE_INTEGER 超の bigint を弾く。
  // 自分の出力を自分で decode できないペアを生まないため。
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "v",
        packaging: "loc",
        isLive: false,
        template: [0, 2002, [BigInt(Number.MAX_SAFE_INTEGER) + 1n, 0n], [1n, 0n], 0, 0],
      },
    ],
  };
  assert.throws(
    () => encodeCatalog(catalog),
    /template startLocation\[0\] exceeds JSON safe integer range/,
  );
});

test("applyCatalogDelta: 引き継いだ publishTracks と重複する add は操作時点で reject (§5.2.3 / §5.3)", () => {
  const current: Catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [{ name: "v", packaging: "loc", isLive: true, namespace: "room1" }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      {
        type: "add",
        tracks: [{ name: "v", packaging: "loc", isLive: true, namespace: "room1" }],
      },
    ],
  };
  // publishTracks も catalog に含まれるため、add の時点で既存名として拒否する
  assert.throws(
    () => applyCatalogDelta(current, delta),
    /add track 'v' already exists in the catalog per §5\.3/,
  );
});

// codec の型検証は decode 側 (§5.2.19) の責務であり、clone 合成後の検証は型が崩れた値を
// 素通りさせる。ここで TypeError を出すと「検証違反は plain Error」という契約から外れるため、
// 手組み delta の clone で非文字列 codec を渡しても throw しないことを固定する。
test("applyCatalogDelta: clone 合成後に codec が文字列でなくても TypeError にしない", () => {
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, codec: "vp8", bitrate: 1_000_000 }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      {
        type: "clone",
        tracks: [{ name: "a", parentName: "v", codec: 123 } as unknown as CatalogTrack],
      },
    ],
  };
  assert.doesNotThrow(() => applyCatalogDelta(current, delta));
});

// §5.2.29 / §5.2.30: clone で codec を上書きした結果も合成後に再検証する (clone 単体では
// 合成後の属性が決まらないため、decode 側の検証では捕捉できない)。親が audio codec を持つ場合は
// 親の時点で samplerate / channelConfig が揃っているため、上書きで新たに audio codec になる
// ケースを固定する。
test("applyCatalogDelta: clone 合成後の track が audio codec を持つなら samplerate が MUST (§5.2.29)", () => {
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, codec: "vp8", bitrate: 1_000_000 }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      { type: "clone", tracks: [{ name: "a", parentName: "v", codec: "opus" } as CatalogTrack] },
    ],
  };
  assert.throws(
    () => applyCatalogDelta(current, delta),
    /invalid track 'a': audio track must include samplerate per §5\.2\.29/,
  );
});

test("applyCatalogDelta: add の initRef 参照切れは合成後に reject される (§5.2.14)", () => {
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, initRef: "init1" }],
    initDataList: [{ id: "init1", type: "inline", data: "AAAA" }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      { type: "add", tracks: [{ name: "a", packaging: "loc", isLive: true, initRef: "missing" }] },
    ],
  };
  assert.throws(
    () => applyCatalogDelta(current, delta),
    /invalid catalog: track 'a' has initRef 'missing' not present in initDataList per §5\.2\.14/,
  );
});

test("applyCatalogDelta: clone で initRef を参照切れに上書きすると reject される (§5.2.14)", () => {
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, initRef: "init1" }],
    initDataList: [{ id: "init1", type: "inline", data: "AAAA" }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      {
        type: "clone",
        tracks: [{ name: "v2", parentName: "v", initRef: "missing" } as CatalogTrack],
      },
    ],
  };
  assert.throws(
    () => applyCatalogDelta(current, delta),
    /invalid catalog: track 'v2' has initRef 'missing' not present in initDataList per §5\.2\.14/,
  );
});

test("applyCatalogDelta: 引き継いだ publishTracks の initRef 参照切れも reject される (§5.2.14)", () => {
  // delta が tracks だけを変更する場合でも、引き継いだ publishTracks の参照切れは検出する
  const current: Catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [{ name: "v", packaging: "loc", isLive: true, initRef: "missing" }],
    initDataList: [{ id: "init1", type: "inline", data: "AAAA" }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "add", tracks: [{ name: "a", packaging: "loc", isLive: true }] }],
  };
  assert.throws(
    () => applyCatalogDelta(current, delta),
    /invalid catalog: track 'v' has initRef 'missing' not present in initDataList per §5\.2\.14/,
  );
});

test("applyCatalogDelta: catalogNamespace 解決後に publishTracks と重複する add は操作時点で reject される (§5.2.2 / §5.2.3 / §5.3)", () => {
  // publishTracks の track は namespace 未指定で options.catalogNamespace="room1" に解決され、
  // delta で追加する tracks の namespace="room1" と同一になる
  const current: Catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [{ name: "v", packaging: "loc", isLive: true }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      { type: "add", tracks: [{ name: "v", packaging: "loc", isLive: true, namespace: "room1" }] },
    ],
  };
  assert.throws(
    () => applyCatalogDelta(current, delta, { catalogNamespace: "room1" }),
    /add track 'v' already exists in the catalog per §5\.3/,
  );
});

test("applyCatalogDelta: clone 合成後は packaging 別 MUST が role 条件付き MUST より先に reject する", () => {
  // base は role=video で codec を欠き、clone で packaging を moqmetrics に上書きする。
  // 合成後は packaging 別 MUST (§10.4 の role='metrics') が先に検証される
  // (role 条件付き MUST §5.2.19 の違反も同時に成立するが、検証順は packaging が先)
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, role: "video", bitrate: 1000 }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      {
        type: "clone",
        tracks: [{ name: "v2", parentName: "v", packaging: "moqmetrics" } as CatalogTrack],
      },
    ],
  };
  assert.throws(
    () => applyCatalogDelta(current, delta),
    /moqmetrics track must have role='metrics' per §10\.4/,
  );
});

test("applyCatalogDelta: clone 合成後の Table 6 の必須フィールドが再検証される (§5.2.4.1)", () => {
  // base から role=video を継承した clone が codec を持たない場合は、合成後に reject する。
  // Table 6 の loc + video は codec / bitrate / framerate を必須にするため、その検査が先に
  // 発火する (role 条件付き MUST も同じ組み合わせを拒否するため結果は同じ)
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, role: "video", bitrate: 1000 }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "clone", tracks: [{ name: "v2", parentName: "v" } as CatalogTrack] }],
  };
  assert.throws(
    () => applyCatalogDelta(current, delta),
    /invalid track 'v2': loc \+ role 'video' track must include codec per §5\.2\.4\.1/,
  );
});

test("applyCatalogDelta: clone / update で Table 5 に無い packaging を作れない (§5.2.4)", () => {
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "a", packaging: "loc", isLive: true }],
  };
  // 表に無い packaging を通す経路を作るため、CatalogDelta の型を経由せずに組み立てる
  const cloneDelta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      {
        type: "clone",
        tracks: [{ name: "b", parentName: "a", packaging: "bogus" } as unknown as CatalogTrack],
      },
    ],
  };
  const updateDelta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      {
        type: "update",
        tracks: [{ parentName: "a", packaging: "bogus" as unknown as CatalogTrack["packaging"] }],
      },
    ],
  };
  for (const delta of [cloneDelta, updateDelta]) {
    assert.throws(
      () => applyCatalogDelta(current, delta),
      /packaging 'bogus' not defined in Table 5 per §5\.2\.4/,
    );
  }
});

test("applyCatalogDelta: update で Table 6 の必須フィールドを落とせない (§5.2.4.1)", () => {
  // loc + audio の track から samplerate を消す update は、合成後の Table 6 検査で拒否する
  const current: Catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "a",
        packaging: "loc",
        isLive: true,
        role: "audio",
        codec: "opus",
        bitrate: 64000,
        samplerate: 48000,
        channelConfig: "2",
      },
    ],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      {
        type: "update",
        // update は省略フィールドを消せないため、null で落とす経路が無いことを確かめる。
        // ここでは role を audiodescription に変えて必須の lang を欠かせる
        tracks: [{ parentName: "a", role: "audiodescription" }],
      },
    ],
  };
  assert.throws(
    () => applyCatalogDelta(current, delta),
    /loc \+ role 'audiodescription' track must include lang per §5\.2\.4\.1/,
  );
});

test("applyCatalogDelta: isLive の false → true 遷移を拒否する (§5.2.8)", () => {
  // §5.2.8: A True value MUST NOT follow a False value in a catalog update.
  // 仕様の節番号と要件は将来の版で変わり得る。
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "a", packaging: "loc", isLive: false, trackDuration: 1000 }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      {
        type: "update",
        // true にすると同時に trackDuration も外さないと §5.2.36 が先に発火するため、
        // ここでは isLive だけを変える (trackDuration は残ったまま true になる想定)
        tracks: [{ parentName: "a", isLive: true, trackDuration: undefined }],
      },
    ],
  };
  assert.throws(
    () => applyCatalogDelta(current, delta),
    /must not change isLive from false to true per §5\.2\.8/,
  );
  // 同じ値への遷移は許す
  const same: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "update", tracks: [{ parentName: "a", isLive: false }] }],
  };
  assert.doesNotThrow(() => applyCatalogDelta(current, same));
});

/**
 * draft-ietf-moq-msf-02 §5.2.9 / §5.2.10:
 * 同じ renderGroup / altGroup に属する live トラックの targetLatency と buffers の
 * 一致を、delta 適用後の最終結果でも検証する。
 */
test("applyCatalogDelta: グループ内の targetLatency と buffers の不一致を拒否する (§5.2.9 / §5.2.10)", () => {
  const latencyCurrent: Catalog = {
    version: "draft-02",
    tracks: [
      { name: "v1", packaging: "loc", isLive: true, renderGroup: 1, targetLatency: 100 },
      { name: "v2", packaging: "loc", isLive: true, renderGroup: 1, targetLatency: 100 },
    ],
  };
  assert.throws(
    () =>
      applyCatalogDelta(latencyCurrent, {
        deltaUpdate: true,
        generatedAt: 1,
        operations: [{ type: "update", tracks: [{ parentName: "v1", targetLatency: 200 }] }],
      }),
    /tracks in renderGroup 1 must have identical targetLatency per §5\.2\.9/,
  );

  // buffers の target / min / max のいずれの違いも、任意キーの省略との違いも拒否する
  for (const changed of [
    { target: 200, min: 10, max: 20 },
    { target: 100, min: 11, max: 20 },
    { target: 100, min: 10, max: 21 },
    { target: 100, max: 20 },
  ]) {
    const buffersCurrent: Catalog = {
      version: "draft-02",
      tracks: [
        {
          name: "v1",
          packaging: "loc",
          isLive: true,
          altGroup: 2,
          buffers: { target: 100, min: 10, max: 20 },
        },
        {
          name: "v2",
          packaging: "loc",
          isLive: true,
          altGroup: 2,
          buffers: { target: 100, min: 10, max: 20 },
        },
      ],
    };
    assert.throws(
      () =>
        applyCatalogDelta(buffersCurrent, {
          deltaUpdate: true,
          generatedAt: 1,
          operations: [{ type: "update", tracks: [{ parentName: "v1", buffers: changed }] }],
        }),
      /tracks in altGroup 2 must have identical buffers per §5\.2\.10/,
    );
  }

  // renderGroup の buffers と altGroup の targetLatency も同じく検証する
  const renderBuffersCurrent: Catalog = {
    version: "draft-02",
    tracks: [
      { name: "v1", packaging: "loc", isLive: true, renderGroup: 5, buffers: { target: 100 } },
      { name: "v2", packaging: "loc", isLive: true, renderGroup: 5, buffers: { target: 100 } },
    ],
  };
  assert.throws(
    () =>
      applyCatalogDelta(renderBuffersCurrent, {
        deltaUpdate: true,
        generatedAt: 1,
        operations: [{ type: "update", tracks: [{ parentName: "v1", buffers: { target: 200 } }] }],
      }),
    /tracks in renderGroup 5 must have identical buffers per §5\.2\.10/,
  );
  const altLatencyCurrent: Catalog = {
    version: "draft-02",
    tracks: [
      { name: "v1", packaging: "loc", isLive: true, altGroup: 6, targetLatency: 100 },
      { name: "v2", packaging: "loc", isLive: true, altGroup: 6, targetLatency: 100 },
    ],
  };
  assert.throws(
    () =>
      applyCatalogDelta(altLatencyCurrent, {
        deltaUpdate: true,
        generatedAt: 1,
        operations: [{ type: "update", tracks: [{ parentName: "v1", targetLatency: 200 }] }],
      }),
    /tracks in altGroup 6 must have identical targetLatency per §5\.2\.9/,
  );
});

/**
 * draft-ietf-moq-msf-02 §5.2.9 / §5.2.10:
 * delta は publishTracks を維持するため、合成した tracks だけでなく
 * publishTracks との間のグループ整合性も検証する。
 */
test("applyCatalogDelta: publishTracks を含むグループの不一致も拒否する (§5.2.9 / §5.2.10)", () => {
  const latencyCurrent: Catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [
      { name: "pub", packaging: "loc", isLive: true, renderGroup: 1, targetLatency: 100 },
    ],
  };
  assert.throws(
    () =>
      applyCatalogDelta(latencyCurrent, {
        deltaUpdate: true,
        generatedAt: 1,
        operations: [
          {
            type: "add",
            tracks: [
              { name: "v", packaging: "loc", isLive: true, renderGroup: 1, targetLatency: 200 },
            ],
          },
        ],
      }),
    /tracks in renderGroup 1 must have identical targetLatency per §5\.2\.9/,
  );

  const buffersCurrent: Catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [
      { name: "pub", packaging: "loc", isLive: true, altGroup: 2, buffers: { target: 100 } },
    ],
  };
  assert.throws(
    () =>
      applyCatalogDelta(buffersCurrent, {
        deltaUpdate: true,
        generatedAt: 1,
        operations: [
          {
            type: "add",
            tracks: [
              { name: "v", packaging: "loc", isLive: true, altGroup: 2, buffers: { target: 200 } },
            ],
          },
        ],
      }),
    /tracks in altGroup 2 must have identical buffers per §5\.2\.10/,
  );
});

/**
 * draft-ietf-moq-msf-02 §5.2.9 / §5.2.10:
 * 途中の操作で一時的に不一致になっても、全操作を適用した最終結果がそろっていれば
 * 受理する。別グループ、非 live、targetLatency / buffers フィールドの省略は
 * full と同じく判定の対象外とする。
 */
test("applyCatalogDelta: グループ整合は最終結果で判定し、別グループ・非 live・省略を拒否しない", () => {
  const current: Catalog = {
    version: "draft-02",
    tracks: [
      { name: "a1", packaging: "loc", isLive: true, renderGroup: 1, targetLatency: 100 },
      { name: "a2", packaging: "loc", isLive: true, renderGroup: 1, targetLatency: 100 },
      {
        name: "b1",
        packaging: "loc",
        isLive: true,
        altGroup: 2,
        buffers: { target: 100, min: 10, max: 20 },
      },
      {
        name: "b2",
        packaging: "loc",
        isLive: true,
        altGroup: 2,
        buffers: { target: 100, min: 10, max: 20 },
      },
      { name: "g2", packaging: "loc", isLive: true, renderGroup: 3, targetLatency: 300 },
      { name: "nonlive", packaging: "loc", isLive: false, renderGroup: 1, targetLatency: 300 },
      { name: "omitted", packaging: "loc", isLive: true, renderGroup: 1 },
      { name: "altOmitted", packaging: "loc", isLive: true, altGroup: 2 },
      {
        name: "altNonlive",
        packaging: "loc",
        isLive: false,
        altGroup: 2,
        buffers: { target: 999 },
      },
      { name: "altMin", packaging: "loc", isLive: true, altGroup: 4, buffers: { target: 100 } },
      { name: "altMin2", packaging: "loc", isLive: true, altGroup: 4, buffers: { target: 100 } },
    ],
  };
  const result = applyCatalogDelta(current, {
    deltaUpdate: true,
    generatedAt: 1,
    operations: [
      { type: "update", tracks: [{ parentName: "a1", targetLatency: 200 }] },
      { type: "update", tracks: [{ parentName: "a2", targetLatency: 200 }] },
      {
        type: "update",
        tracks: [
          { parentName: "b1", buffers: { target: 200, min: 10, max: 20 } },
          { parentName: "b2", buffers: { target: 200, min: 10, max: 20 } },
        ],
      },
    ],
  });
  assert.deepStrictEqual(
    result.tracks.map((track) => [
      track.name,
      track.targetLatency,
      track.buffers?.target,
      track.buffers?.min,
      track.buffers?.max,
    ]),
    [
      ["a1", 200, undefined, undefined, undefined],
      ["a2", 200, undefined, undefined, undefined],
      ["b1", undefined, 200, 10, 20],
      ["b2", undefined, 200, 10, 20],
      ["g2", 300, undefined, undefined, undefined],
      ["nonlive", 300, undefined, undefined, undefined],
      ["omitted", undefined, undefined, undefined, undefined],
      ["altOmitted", undefined, undefined, undefined, undefined],
      ["altNonlive", undefined, 999, undefined, undefined],
      ["altMin", undefined, 100, undefined, undefined],
      ["altMin2", undefined, 100, undefined, undefined],
    ],
  );
});

/**
 * draft-ietf-moq-msf-02 §5.2.9 / §5.2.10:
 * グループ整合は同じカタログ内の tracks / publishTracks を比較する検査であり、
 * 現カタログを持たない delta 単体の符号化と復号では判定しない。
 */
test("Catalog delta: 現カタログ無しの符号化と復号ではグループを判定しない", () => {
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1,
    operations: [
      {
        type: "add",
        tracks: [
          { name: "v1", packaging: "loc", isLive: true, renderGroup: 1, targetLatency: 100 },
          { name: "v2", packaging: "loc", isLive: true, renderGroup: 1, targetLatency: 200 },
        ],
      },
    ],
  };
  const encoded = encodeCatalogDelta(delta);
  const decoded = decodeCatalogMessage(encoded);
  assert.isTrue("deltaUpdate" in decoded);
  if ("deltaUpdate" in decoded) {
    const operation = decoded.operations[0];
    assert.equal(operation?.type, "add");
    if (operation?.type === "add") {
      assert.deepStrictEqual(
        operation.tracks.map((track) => [track.name, track.renderGroup, track.targetLatency]),
        [
          ["v1", 1, 100],
          ["v2", 1, 200],
        ],
      );
    }
  }
});

test("applyCatalogDelta: add 既存名 / clone 既存名 / update 未知 track を拒否する (§5.3)", () => {
  const current: Catalog = {
    version: "draft-02",
    tracks: [
      { name: "a", packaging: "loc", isLive: true },
      { name: "b", packaging: "loc", isLive: true },
    ],
  };
  const cases: { delta: CatalogDelta; pattern: RegExp }[] = [
    {
      delta: {
        deltaUpdate: true,
        generatedAt: 1,
        operations: [{ type: "add", tracks: [{ name: "a", packaging: "loc", isLive: true }] }],
      },
      pattern: /already exists in the catalog per §5\.3/,
    },
    {
      delta: {
        deltaUpdate: true,
        generatedAt: 1,
        operations: [
          { type: "clone", tracks: [{ name: "a", parentName: "b" } as unknown as CatalogTrack] },
        ],
      },
      // 親とは異なる名前でも、既存 track と同じ名前の clone は §5.3 の検査で拒否する
      pattern: /clone track 'a' already exists in the catalog per §5\.3/,
    },
    {
      delta: {
        deltaUpdate: true,
        generatedAt: 1,
        operations: [{ type: "update", tracks: [{ parentName: "zzz" }] }],
      },
      pattern: /update track not found/,
    },
  ];
  for (const testCase of cases) {
    assert.throws(() => applyCatalogDelta(current, testCase.delta), testCase.pattern);
  }
});

test("applyCatalogDelta: 親と同じ Full Track Name への clone を拒否する (§5.1.6)", () => {
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "a", packaging: "loc", isLive: true }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1,
    operations: [
      { type: "clone", tracks: [{ name: "a", parentName: "a" } as unknown as CatalogTrack] },
    ],
  };
  // §5.3 の既存名検査より先に、§5.1.6 の親と同じ名前の clone を拒否する
  assert.throws(
    () => applyCatalogDelta(current, delta),
    /clone track name 'a' must differ from parent name per §5\.1\.6/,
  );
});

test("applyCatalogDelta: clone と update の publishTracks 衝突を操作時点で拒否する (§5.2.3 / §5.3)", () => {
  const cloneCurrent: Catalog = {
    version: "draft-02",
    tracks: [{ name: "parent", packaging: "loc", isLive: true }],
    publishTracks: [{ name: "copy", packaging: "loc", isLive: true }],
  };
  assert.throws(
    () =>
      applyCatalogDelta(cloneCurrent, {
        deltaUpdate: true,
        generatedAt: 1,
        operations: [
          {
            type: "clone",
            tracks: [{ name: "copy", parentName: "parent" } as unknown as CatalogTrack],
          },
        ],
      }),
    /clone track 'copy' already exists in the catalog per §5\.3/,
  );

  const renameCurrent: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, namespace: "ns" }],
    publishTracks: [{ name: "w", packaging: "loc", isLive: true, namespace: "ns" }],
  };
  assert.throws(
    () =>
      applyCatalogDelta(renameCurrent, {
        deltaUpdate: true,
        generatedAt: 1,
        operations: [
          {
            type: "update",
            tracks: [{ parentName: "v", parentNamespace: "ns", name: "w" }],
          },
        ],
      }),
    /update track 'w' already exists in the catalog per §5\.3/,
  );

  const namespaceCurrent: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, namespace: "room1" }],
    publishTracks: [{ name: "v", packaging: "loc", isLive: true, namespace: "room2" }],
  };
  assert.throws(
    () =>
      applyCatalogDelta(namespaceCurrent, {
        deltaUpdate: true,
        generatedAt: 1,
        operations: [
          {
            type: "update",
            tracks: [{ parentName: "v", parentNamespace: "room1", namespace: "room2" }],
          },
        ],
      }),
    /update track 'v' already exists in the catalog per §5\.3/,
  );
});

test("applyCatalogDelta: update は宣言したフィールドだけを上書きし name を改名する (§5.1.6)", () => {
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "a", packaging: "loc", isLive: true, bitrate: 1000 }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1,
    operations: [{ type: "update", tracks: [{ parentName: "a", name: "b", bitrate: 2000 }] }],
  };
  const applied = applyCatalogDelta(current, delta);
  assert.deepStrictEqual(
    applied.tracks.map((track) => [track.name, track.bitrate]),
    [["b", 2000]],
  );
});

test("decodeCatalogMessage: update の明示 name を保持し、省略時は name を持たない", () => {
  // update の name は親の名前ではなく、宣言した値 (変数参照を含む) をそのまま保持する
  for (const name of ["%next%", "w"]) {
    const decoded = decodeCatalogMessage(
      encodeCatalogDelta({
        deltaUpdate: true,
        generatedAt: 1720367991000,
        operations: [{ type: "update", tracks: [{ parentName: "v", name }] }],
      }),
    ) as CatalogDelta;
    const operation = decoded.operations[0];
    if (operation?.type !== "update") {
      throw new Error("update operation が decode されなかった");
    }
    assert.equal(operation.tracks[0]?.name, name);
    assert.equal(operation.tracks[0]?.parentName, "v");
  }

  // name を省略した update は親から継承するため、decode 結果に name を持たせない
  const omitted = decodeCatalogMessage(
    encodeCatalogDelta({
      deltaUpdate: true,
      generatedAt: 1720367991000,
      operations: [{ type: "update", tracks: [{ parentName: "v", bitrate: 2000 }] }],
    }),
  ) as CatalogDelta;
  const operation = omitted.operations[0];
  if (operation?.type !== "update") {
    throw new Error("update operation が decode されなかった");
  }
  assert.isFalse("name" in (operation.tracks[0] ?? {}));
});

test("applyCatalogDelta: isComplete=true 確定後の add operation は reject (§5.1.3)", () => {
  // §5.1.3: isComplete は new track 追加禁止のコミットメント。確定後の add は MUST 違反。
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true }],
    isComplete: true,
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "add", tracks: [{ name: "audio", packaging: "loc", isLive: true }] }],
  };
  assert.throws(() => applyCatalogDelta(current, delta), /cannot add tracks after isComplete=true/);
});

test("applyCatalogDelta: isComplete=true 確定後の clone operation は reject (§5.1.3)", () => {
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true }],
    isComplete: true,
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      {
        type: "clone",
        tracks: [{ name: "v2", parentName: "v" } as CatalogTrack],
      },
    ],
  };
  assert.throws(
    () => applyCatalogDelta(current, delta),
    /cannot clone tracks after isComplete=true/,
  );
});

test("applyCatalogDelta: clone で base.eventType を継承し packaging を loc に override すると reject (§5.2.6)", () => {
  // §5.2.6: eventType MUST NOT be used unless packaging is 'eventtimeline'.
  // base から eventType を継承したまま packaging を別の値に override すると、合成結果が MUST NOT 違反になる。
  const current: Catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "ev",
        packaging: "eventtimeline",
        isLive: true,
        eventType: "x",
        depends: ["v"],
        mimeType: "application/json",
      },
    ],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      {
        type: "clone",
        tracks: [{ name: "ev-clone", parentName: "ev", packaging: "loc" } as CatalogTrack],
      },
    ],
  };
  assert.throws(
    () => applyCatalogDelta(current, delta),
    /eventType must not be used unless packaging is 'eventtimeline'/,
  );
});

test("applyCatalogDelta: clone で packaging を mediatimeline に上書き + depends 欠落は reject (§7.2)", () => {
  // clone で base.packaging=loc を mediatimeline に override したが depends/mimeType が無い場合、
  // 適用後に §7.2 MUST 違反として reject される。
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      {
        type: "clone",
        tracks: [{ name: "timeline", parentName: "v", packaging: "mediatimeline" } as CatalogTrack],
      },
    ],
  };
  assert.throws(
    () => applyCatalogDelta(current, delta),
    /mediatimeline track must include depends/,
  );
});

test("applyCatalogDelta: clone で packaging を moqlog に上書き + role 欠落は reject (§9.4)", () => {
  // clone で base.packaging=loc を moqlog に override したが role="log" が無い場合、
  // 適用後に §9.4 MUST 違反として reject される。
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      {
        type: "clone",
        tracks: [{ name: "log", parentName: "v", packaging: "moqlog" } as CatalogTrack],
      },
    ],
  };
  assert.throws(
    () => applyCatalogDelta(current, delta),
    /moqlog track must have role='log' per §9.4/,
  );
});

test("applyCatalogDelta: clone で packaging を moqmetrics に上書き + role 欠落は reject (§10.4)", () => {
  // clone で base.packaging=loc を moqmetrics に override したが role="metrics" が無い場合、
  // 適用後に §10.4 MUST 違反として reject される。
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      {
        type: "clone",
        tracks: [{ name: "metrics", parentName: "v", packaging: "moqmetrics" } as CatalogTrack],
      },
    ],
  };
  assert.throws(
    () => applyCatalogDelta(current, delta),
    /moqmetrics track must have role='metrics' per §10.4/,
  );
});

test("Catalog: template の Location が precision loss する値は reject (§7.4.1)", () => {
  // 2^53 + 1 = 9007199254740993 は number で表現できず 9007199254740992 に丸められる。
  // BigInt(9007199254740992) → 9007199254740992n → Number(...) === 9007199254740992 となる一方、
  // 後段で別の整数を渡したつもりが丸めにより一致するため、ここでは JSON literal で精度欠落値を埋め込む。
  const json =
    '{"version":"draft-02","tracks":[{"name":"v","packaging":"loc","isLive":false,"template":[0,2002,[9007199254740993,0],[1,0],0,0]}]}';
  assert.throws(() => decodeCatalogMessage(new TextEncoder().encode(json)), /precision loss/);
});

// =============================================================================
// CatalogDelta wire format (draft-02)
// =============================================================================

test("CatalogDelta: encode は deltaUpdate 配列形式で op キーを出力する (§5.1.6)", () => {
  // draft-02 wire: { "deltaUpdate": [ {"op":"add","tracks":[...]} ] }
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "add", tracks: [{ name: "audio", packaging: "loc", isLive: true }] }],
  };
  const encoded = encodeCatalogDelta(delta);
  const parsed = JSON.parse(new TextDecoder().decode(encoded)) as { deltaUpdate: unknown[] };
  assert.isTrue(Array.isArray(parsed.deltaUpdate));
  const op = parsed.deltaUpdate[0] as Record<string, unknown>;
  assert.strictEqual(op.op, "add");
  assert.isFalse("type" in op);
});

test("CatalogDelta: add の round-trip (draft-02)", () => {
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "add", tracks: [{ name: "audio", packaging: "loc", isLive: true }] }],
  };
  const encoded = encodeCatalogDelta(delta);
  const decoded = decodeCatalogMessage(encoded);
  assert.deepStrictEqual(decoded, delta);
});

test("CatalogDelta: remove の round-trip (namespace 付き)", () => {
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "remove", tracks: [{ name: "video", namespace: "room1" }] }],
  };
  const encoded = encodeCatalogDelta(delta);
  const decoded = decodeCatalogMessage(encoded) as CatalogDelta;
  const removeOp = decoded.operations[0];
  assert.strictEqual(removeOp.type, "remove");
  if (removeOp.type === "remove") {
    assert.strictEqual(removeOp.tracks[0].namespace, "room1");
  }
});

test("CatalogDelta: clone の round-trip (parentName + parentNamespace)", () => {
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      {
        type: "clone",
        tracks: [
          {
            name: "v-720",
            packaging: "loc",
            isLive: true,
            parentName: "v-1080",
            parentNamespace: "room1",
            width: 1280,
            height: 720,
          },
        ],
      },
    ],
  };
  const encoded = encodeCatalogDelta(delta);
  const decoded = decodeCatalogMessage(encoded);
  assert.deepStrictEqual(decoded, delta);
});

test("CatalogDelta: 未知ルートフィールドは reject する (§5.3)", () => {
  // draft-01 は未知の Root フィールドを保持したが、draft-02 §5.3 は generatedAt 以外の
  // Root Catalog fields を MUST NOT とする。保持も round-trip もしない
  const raw = {
    deltaUpdate: [{ op: "add", tracks: [{ name: "v", packaging: "loc", isLive: true }] }],
    generatedAt: 1720367991000,
    customRootField: { foo: "bar" },
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(raw)),
    /unexpected root field 'customRootField' per §5\.3/,
  );

  // 内部表現 `operations` は wire に漏れない。generatedAt は wire に載る
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "add", tracks: [{ name: "v", packaging: "loc", isLive: true }] }],
  };
  const wire = JSON.parse(new TextDecoder().decode(encodeCatalogDelta(delta))) as Record<
    string,
    unknown
  >;
  assert.isFalse("operations" in wire);
  assert.strictEqual(wire.generatedAt, 1720367991000);
  assert.strictEqual(wire.deltaUpdate !== undefined, true);
});

test("CatalogDelta: 同一 op の複数出現を許可する (draft-02 §5.1.6)", () => {
  // draft-00 では JSON キー重複制約で禁止されていたが、draft-02 では配列形式のため許可。
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      { type: "add", tracks: [{ name: "a", packaging: "loc", isLive: true }] },
      { type: "add", tracks: [{ name: "b", packaging: "loc", isLive: true }] },
    ],
  };
  const encoded = encodeCatalogDelta(delta);
  const decoded = decodeCatalogMessage(encoded) as CatalogDelta;
  assert.strictEqual(decoded.operations.length, 2);
  assert.strictEqual(decoded.operations[0].type, "add");
  assert.strictEqual(decoded.operations[1].type, "add");
});

test("CatalogDelta: version を含む場合は reject (§5.3)", () => {
  const raw = {
    version: "draft-02",
    generatedAt: 1720367991000,
    deltaUpdate: [{ op: "add", tracks: [] }],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(raw)),
    /unexpected root field 'version' per §5\.3/,
  );
});

test("CatalogDelta: tracks を含む場合は reject (§5.3)", () => {
  const raw = { tracks: [], generatedAt: 1720367991000, deltaUpdate: [{ op: "add", tracks: [] }] };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(raw)),
    /unexpected root field 'tracks' per §5\.3/,
  );
});

test("CatalogDelta: generatedAt の無い delta update は reject (§5.3)", () => {
  // §5.3 は generatedAt を delta update の MUST とする
  const raw = { deltaUpdate: [{ op: "add", tracks: [] }] };
  assert.throws(() => decodeCatalogMessage(encodeRaw(raw)), /generatedAt is required/);
});

test("CatalogDelta: publishTracks を含む delta update は reject (§5.3)", () => {
  // §5.3 は generatedAt 以外の Root Catalog fields を MUST NOT とする (draft-01 の緩い規則を撤廃)
  const raw = {
    generatedAt: 1720367991000,
    deltaUpdate: [{ op: "add", tracks: [] }],
    publishTracks: [],
  };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(raw)),
    /unexpected root field 'publishTracks' per §5\.3/,
  );
});

test("CatalogDelta: deltaUpdate が空配列は reject (§5.3)", () => {
  const raw = { deltaUpdate: [] };
  assert.throws(() => decodeCatalogMessage(encodeRaw(raw)), /must contain at least one operation/);
});

test("CatalogDelta: deltaUpdate=true (draft-00 boolean 形式) は reject", () => {
  const raw = { deltaUpdate: true, addTracks: [{ name: "a", packaging: "loc", isLive: true }] };
  assert.throws(() => decodeCatalogMessage(encodeRaw(raw)), /deltaUpdate must be an array/);
});

test("CatalogDelta: addTracks / removeTracks / cloneTracks を Root に持つ JSON は full catalog として reject される", () => {
  // draft-01 以前との互換は維持しないため、旧形式の専用検出は持たない。version と tracks を
  // 持たない object は full catalog として検証され、version の欠落で reject される
  const raw = { addTracks: [{ name: "a", packaging: "loc", isLive: true }] };
  assert.throws(() => decodeCatalogMessage(encodeRaw(raw)), /version must be a string/);
});

test("CatalogDelta: 未知 op 値は reject (§5.1.6)", () => {
  const raw = { generatedAt: 1720367991000, deltaUpdate: [{ op: "patch", tracks: [] }] };
  assert.throws(
    () => decodeCatalogMessage(encodeRaw(raw)),
    /unknown op 'patch', expected one of \[add, remove, clone, update\]/,
  );
});

test("CatalogDelta: tracks 欠落の operation は reject (§5.1.6)", () => {
  const raw = { generatedAt: 1720367991000, deltaUpdate: [{ op: "add" }] };
  assert.throws(() => decodeCatalogMessage(encodeRaw(raw)), /tracks must be an array/);
});

test("CatalogDelta: remove operation で追加フィールドは reject (§5.1.6)", () => {
  const raw = {
    generatedAt: 1720367991000,
    deltaUpdate: [{ op: "remove", tracks: [{ name: "v", packaging: "loc" }] }],
  };
  assert.throws(() => decodeCatalogMessage(encodeRaw(raw)), /unexpected field 'packaging'/);
});

test("CatalogDelta: clone operation で parentName 欠落は reject (§5.2.34)", () => {
  const raw = {
    generatedAt: 1720367991000,
    deltaUpdate: [{ op: "clone", tracks: [{ name: "v-clone" }] }],
  };
  assert.throws(() => decodeCatalogMessage(encodeRaw(raw)), /parentName must be a string/);
});

test("CatalogDelta: encodeCatalogDelta で operations が空は reject (§5.3)", () => {
  // §5.3 の generatedAt 必須を満たしたうえで operations の要素数だけを検証する
  const delta = { deltaUpdate: true, operations: [], generatedAt: 1720367991000 } as CatalogDelta;
  assert.throws(() => encodeCatalogDelta(delta), /at least one operation/);
});

// =============================================================================
// applyCatalogDelta (namespace 正規化)
// =============================================================================

test("applyCatalogDelta: add でトラック追加", () => {
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "video", packaging: "loc", isLive: true }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "add", tracks: [{ name: "audio", packaging: "loc", isLive: true }] }],
  };
  const result = applyCatalogDelta(current, delta);
  assert.strictEqual(result.tracks.length, 2);
  assert.strictEqual(result.tracks[1].name, "audio");
});

test("applyCatalogDelta: remove で namespace を考慮して削除", () => {
  const current: Catalog = {
    version: "draft-02",
    tracks: [
      { name: "video", packaging: "loc", isLive: true, namespace: "room1" },
      { name: "video", packaging: "loc", isLive: true, namespace: "room2" },
    ],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "remove", tracks: [{ name: "video", namespace: "room1" }] }],
  };
  const result = applyCatalogDelta(current, delta);
  assert.strictEqual(result.tracks.length, 1);
  assert.strictEqual(result.tracks[0].namespace, "room2");
});

test("applyCatalogDelta: clone で parentName による複製", () => {
  const current: Catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "video-1080",
        packaging: "loc",
        isLive: true,
        codec: "av1",
        width: 1920,
        height: 1080,
      },
    ],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      {
        type: "clone",
        tracks: [
          {
            name: "video-720",
            packaging: "loc",
            isLive: true,
            parentName: "video-1080",
            width: 1280,
            height: 720,
          },
        ],
      },
    ],
  };
  const result = applyCatalogDelta(current, delta);
  const v720 = result.tracks.find((t) => t.name === "video-720");
  assert.isDefined(v720);
  assert.strictEqual(v720?.codec, "av1");
  assert.strictEqual(v720?.width, 1280);
  assert.isUndefined(v720?.parentName);
});

test("applyCatalogDelta: parentNamespace 省略 + options.catalogNamespace で親を解決 (§5.2.2)", () => {
  // §5.2.2: namespace 未指定なら catalog track の namespace を inherit
  // parentNamespace 未指定 + options.catalogNamespace="room1" → parent も namespace="room1" として解決
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "parent", packaging: "loc", isLive: true, namespace: "room1" }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      {
        type: "clone",
        tracks: [{ name: "child", parentName: "parent" } as CatalogTrack],
      },
    ],
  };
  const result = applyCatalogDelta(current, delta, { catalogNamespace: "room1" });
  // namespace は parent から継承される
  const child = result.tracks.find((t) => t.name === "child");
  assert.isDefined(child);
  assert.strictEqual(child?.namespace, "room1");
});

test("applyCatalogDelta: clone の parentName が見つからないと throw", () => {
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "video", packaging: "loc", isLive: true }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      {
        type: "clone",
        tracks: [{ name: "v-clone", parentName: "nonexistent" } as CatalogTrack],
      },
    ],
  };
  assert.throws(() => applyCatalogDelta(current, delta), /clone track parent not found/);
});

test("applyCatalogDelta: 存在しない remove は throw する", () => {
  // add 重複・clone 親不存在と同一契約 (plain Error)。typo を検出する
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "remove", tracks: [{ name: "typo" }] }],
  };
  assert.throws(() => applyCatalogDelta(current, delta), /remove track not found/);
});

test("applyCatalogDelta: namespace 不一致の remove は throw する", () => {
  // 正規化比較のため、名前一致でも namespace 不一致は不存在になる
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, namespace: "room1" }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "remove", tracks: [{ name: "v", namespace: "wrong" }] }],
  };
  assert.throws(() => applyCatalogDelta(current, delta), /remove track not found/);
});

test("applyCatalogDelta: 同名異 namespace は catalogNamespace 解決で削除する", () => {
  // 既存の明示 namespace 削除と異なり、省略 namespace の解決経路を検証する
  const current: Catalog = {
    version: "draft-02",
    tracks: [
      { name: "v", packaging: "loc", isLive: true, namespace: "room1" },
      { name: "v", packaging: "loc", isLive: true, namespace: "room2" },
    ],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "remove", tracks: [{ name: "v" }] }],
  };
  const result = applyCatalogDelta(current, delta, { catalogNamespace: "room1" });
  assert.strictEqual(result.tracks.length, 1);
  assert.strictEqual(result.tracks[0].namespace, "room2");
});

test("applyCatalogDelta: 同一 op 内の二重 remove は 2 回目で throw する", () => {
  // 逐次適用のため、1 回目で消えた track の 2 回目は不存在になる
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "remove", tracks: [{ name: "v" }, { name: "v" }] }],
  };
  assert.throws(() => applyCatalogDelta(current, delta), /remove track not found/);
});

test("applyCatalogDelta: isComplete を引き継ぐ (§5.1.3 remove のみ許容)", () => {
  // §5.1.3: isComplete=true 確定後の add/clone は MUST 違反 (別テストで reject 確認済)。
  // remove は確定後も許容され、isComplete=true は結果に引き継がれる。
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "audio", packaging: "loc", isLive: true }],
    isComplete: true,
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "remove", tracks: [{ name: "audio" }] }],
  };
  const result = applyCatalogDelta(current, delta);
  assert.strictEqual(result.isComplete, true);
  assert.strictEqual(result.tracks.length, 0);
});

test("applyCatalogDelta: generatedAt を更新する", () => {
  const current: Catalog = {
    version: "draft-02",
    tracks: [],
    generatedAt: 100,
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 200,
    operations: [{ type: "add", tracks: [{ name: "v", packaging: "loc", isLive: true }] }],
  };
  const result = applyCatalogDelta(current, delta);
  assert.strictEqual(result.generatedAt, 200);
});

// =============================================================================
// Initialization Data List / initRef
// =============================================================================

test("resolveInitData: initDataList と initRef で initData を解決する (§5.1.7/§5.2.14)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, initRef: "v-init" }],
    initDataList: [{ id: "v-init", type: "inline", data: "AQIDBA==" }],
  };
  assert.strictEqual(resolveInitData(catalog, catalog.tracks[0]), "AQIDBA==");
});

test("resolveInitData: initDataList に無い initRef なら undefined", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, initRef: "missing" }],
    initDataList: [{ id: "init1", type: "inline", data: "AAAA" }],
  };
  // 参照切れで throw せず undefined を返す挙動は公開 API の互換のため変えない
  assert.isUndefined(resolveInitData(catalog, catalog.tracks[0]));
});

test("resolveInitData: initRef 未指定なら undefined", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true }],
  };
  assert.isUndefined(resolveInitData(catalog, catalog.tracks[0]));
});

test("Catalog: initDataList の id 重複は reject (§5.1.7)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [],
    initDataList: [
      { id: "a", type: "inline", data: "AQ==" },
      { id: "a", type: "inline", data: "AQ==" },
    ],
  };
  assert.throws(() => decodeCatalogMessage(encodeRaw(catalog)), /duplicate initDataList id 'a'/);
});

// =============================================================================
// Variable Substitution (§5.4)
// =============================================================================

/**
 * draft-ietf-moq-msf-02 §5.4.1:
 * The percent character (%) MUST NOT appear in catalog field values except as part of a
 * variable reference. 発行時に、参照の構文を満たさない `%` を拒否する。
 */
test("Catalog: encodeCatalog は変数参照以外の % を拒否する (§5.4.1)", () => {
  for (const label of ["100%", "%", "abc%def", "%%", "%a% %", "%%a%%"]) {
    const catalog: Catalog = {
      version: "draft-02",
      tracks: [{ name: "v", packaging: "loc", isLive: true, label }],
    };
    assert.throws(
      () => encodeCatalog(catalog),
      /invalid catalog: literal % at tracks\[0\]\.label='[^']*' is not allowed per §5\.4\.1/,
    );
  }
});

/**
 * draft-ietf-moq-msf-02 §5.4.1:
 * 受信側の decode に新しい拒否条件を加えない。変数参照の解決は購読側の明示的な処理に
 * 任せ、literal `%` を含む値も wire からは読み取れるままにする。
 */
test("Catalog: decodeCatalogMessage は literal % を含む値を受信時に拒否しない (§5.4.1)", () => {
  const raw = {
    version: "draft-02",
    tracks: [
      {
        name: "v",
        packaging: "loc",
        isLive: true,
        label: "100%",
        custom: { list: ["50%"] },
      },
    ],
  };
  const decoded = decodeCatalogMessage(encodeRaw(raw)) as Catalog;
  assert.strictEqual(decoded.tracks[0]?.label, "100%");
  assert.deepEqual((decoded.tracks[0] as unknown as Record<string, unknown>).custom, {
    list: ["50%"],
  });

  const rawDelta = {
    generatedAt: 1,
    deltaUpdate: [
      {
        op: "add",
        tracks: [{ name: "v", packaging: "loc", isLive: true, label: "100%" }],
      },
    ],
  };
  const decodedDelta = decodeCatalogMessage(encodeRaw(rawDelta)) as CatalogDelta;
  const operation = decodedDelta.operations[0];
  if (operation?.type !== "add") {
    throw new Error("decode した delta の operation が add でない");
  }
  assert.strictEqual(operation.tracks[0]?.label, "100%");
});

/**
 * draft-ietf-moq-msf-02 §5.4.1:
 * delta の add / clone / update / remove と、`createCatalog` が呼ぶ事前検査でも、
 * 同じ構文検査を通す。
 */
test("Catalog: encodeCatalogDelta と createCatalog は変数参照以外の % を拒否する (§5.4.1)", () => {
  const invalidValues = ["100%", "%", "abc%def", "%%", "%a% %", "%%a%%"];
  // delta の add は、値のパターンをすべて検査する
  for (const label of invalidValues) {
    const delta: CatalogDelta = {
      deltaUpdate: true,
      generatedAt: 1,
      operations: [
        {
          type: "add",
          tracks: [{ name: "v", packaging: "loc", isLive: true, label }],
        },
      ],
    };
    assert.throws(
      () => encodeCatalogDelta(delta),
      /invalid catalog delta: literal % at deltaUpdate\[0\]\.tracks\[0\]\.label='[^']*' is not allowed per §5\.4\.1/,
    );
  }

  // clone / update / remove の track も検査対象になる
  const otherOperationDeltas: CatalogDelta[] = [
    {
      deltaUpdate: true,
      generatedAt: 1,
      operations: [
        {
          type: "clone",
          tracks: [
            { name: "v2", packaging: "loc", isLive: true, parentName: "v", label: "abc%def" },
          ],
        },
      ],
    },
    {
      deltaUpdate: true,
      generatedAt: 1,
      operations: [{ type: "update", tracks: [{ parentName: "v", label: "%%" }] }],
    },
    {
      deltaUpdate: true,
      generatedAt: 1,
      operations: [{ type: "remove", tracks: [{ name: "%a% %" }] }],
    },
  ];
  const otherPatterns = [
    /invalid catalog delta: literal % at deltaUpdate\[0\]\.tracks\[0\]\.label='[^']*' is not allowed per §5\.4\.1/,
    /invalid catalog delta: literal % at deltaUpdate\[0\]\.tracks\[0\]\.label='[^']*' is not allowed per §5\.4\.1/,
    /invalid catalog delta: literal % at deltaUpdate\[0\]\.tracks\[0\]\.name='[^']*' is not allowed per §5\.4\.1/,
  ];
  for (let index = 0; index < otherOperationDeltas.length; index++) {
    const delta = otherOperationDeltas[index];
    const pattern = otherPatterns[index];
    if (delta === undefined || pattern === undefined) {
      throw new Error("準備した delta と pattern が定義されていない");
    }
    assert.throws(() => encodeCatalogDelta(delta), pattern);
  }

  // createCatalog が呼ぶ assertCatalogEncodable も、full と同じ検査経路を通る
  for (const label of invalidValues) {
    assert.throws(
      () => createCatalog([{ name: "v", packaging: "loc", isLive: true, label }]),
      /invalid catalog: literal % at tracks\[0\]\.label='[^']*' is not allowed per §5\.4\.1/,
    );
  }
});

/**
 * draft-ietf-moq-msf-02 §5.4.1:
 * 検査対象は実際に出力する JSON を parse した値であり、未知フィールドやネストした
 * 文字列も対象になる。object のキーと、JSON に出力されない値だけにある `%` は拒否しない。
 */
test("Catalog: encodeCatalog は出力に残る未知の入れ子を検査し、キーと出力されない値は対象外とする", () => {
  const rootExtension = {
    version: "draft-02",
    tracks: [],
    extra: { list: ["ok", { deeper: "50%" }] },
  } as unknown as Catalog;
  assert.throws(() => encodeCatalog(rootExtension), /literal % at extra\.list\[1\]\.deeper/);

  const trackExtension = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, custom: { list: ["ok", "10%"] } }],
  } as unknown as Catalog;
  assert.throws(() => encodeCatalog(trackExtension), /literal % at tracks\[0\]\.custom\.list\[1\]/);

  // decode の正規化で落ちる未知フィールドも、送る JSON では残るため検査対象になる
  const initDataExtra = {
    version: "draft-02",
    tracks: [],
    initDataList: [{ id: "init", type: "inline", data: "AAAA", extra: "100%" }],
  } as unknown as Catalog;
  assert.throws(() => encodeCatalog(initDataExtra), /literal % at initDataList\[0\]\.extra/);
  const accessibilityExtra = {
    version: "draft-02",
    tracks: [
      {
        name: "v",
        packaging: "loc",
        isLive: true,
        accessibility: [{ scheme: "x", value: "y", extra: "50%" }],
      },
    ],
  } as unknown as Catalog;
  assert.throws(
    () => encodeCatalog(accessibilityExtra),
    /literal % at tracks\[0\]\.accessibility\[0\]\.extra/,
  );

  // キーはフィールド値ではないため、% を含むキーだけでは拒否しない
  const keyOnly = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, custom: { "50%": "ok" } }],
    extra: { "100%": "ok" },
  } as unknown as Catalog;
  const json = JSON.parse(new TextDecoder().decode(encodeCatalog(keyOnly))) as {
    tracks: { custom: Record<string, unknown> }[];
    extra: Record<string, unknown>;
  };
  assert.isTrue(Object.hasOwn(json.tracks[0].custom, "50%"));
  assert.isTrue(Object.hasOwn(json.extra, "100%"));

  // toJSON の結果が実際の出力になる。変換前の値に % があっても、出力に無ければ拒否しない
  const transformed = {
    version: "draft-02",
    tracks: [
      {
        name: "v",
        packaging: "loc",
        isLive: true,
        custom: { value: "100%", toJSON: () => "safe" },
      },
    ],
  } as unknown as Catalog;
  const transformedJson = JSON.parse(new TextDecoder().decode(encodeCatalog(transformed))) as {
    tracks: { custom: unknown }[];
  };
  assert.strictEqual(transformedJson.tracks[0].custom, "safe");

  // toJSON が undefined を返す値は出力されないため、内部の % は対象外
  const omitted = {
    version: "draft-02",
    tracks: [
      {
        name: "v",
        packaging: "loc",
        isLive: true,
        custom: { value: "100%", toJSON: () => undefined },
      },
    ],
  } as unknown as Catalog;
  assert.doesNotThrow(() => encodeCatalog(omitted));

  // 列挙不可の own property も JSON に出力されない
  const hiddenTrack = Object.defineProperty(
    { name: "v", packaging: "loc", isLive: true },
    "hidden",
    { value: "100%", enumerable: false },
  );
  assert.doesNotThrow(() =>
    encodeCatalog({ version: "draft-02", tracks: [hiddenTrack] } as Catalog),
  );

  // 逆に、toJSON が出力する側で % を導入する場合は拒否する
  const introduced = {
    version: "draft-02",
    tracks: [
      {
        name: "v",
        packaging: "loc",
        isLive: true,
        custom: { toJSON: () => "100%" },
      },
    ],
  } as unknown as Catalog;
  assert.throws(() => encodeCatalog(introduced), /literal % at tracks\[0\]\.custom/);

  // delta でも、キーと JSON に出力されない値だけの % は拒否しない
  const keyOnlyDelta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1,
    operations: [
      {
        type: "add",
        tracks: [
          {
            name: "v",
            packaging: "loc",
            isLive: true,
            custom: { "50%": "ok" },
          } as unknown as CatalogTrack,
        ],
      },
    ],
  };
  const keyOnlyDeltaJson = JSON.parse(
    new TextDecoder().decode(encodeCatalogDelta(keyOnlyDelta)),
  ) as { deltaUpdate: { tracks: { custom: Record<string, unknown> }[] }[] };
  assert.isTrue(Object.hasOwn(keyOnlyDeltaJson.deltaUpdate[0].tracks[0].custom, "50%"));

  const hiddenDeltaTrack = Object.defineProperty(
    { name: "v", packaging: "loc", isLive: true },
    "hidden",
    { value: "100%", enumerable: false },
  );
  const hiddenDelta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1,
    operations: [{ type: "add", tracks: [hiddenDeltaTrack as unknown as CatalogTrack] }],
  };
  assert.doesNotThrow(() => encodeCatalogDelta(hiddenDelta));

  // delta でも toJSON の結果を検査する
  const transformedDelta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1,
    operations: [
      {
        type: "add",
        tracks: [
          {
            name: "v",
            packaging: "loc",
            isLive: true,
            custom: { value: "100%", toJSON: () => "safe" },
          } as unknown as CatalogTrack,
        ],
      },
    ],
  };
  const transformedDeltaJson = JSON.parse(
    new TextDecoder().decode(encodeCatalogDelta(transformedDelta)),
  ) as { deltaUpdate: { tracks: { custom: unknown }[] }[] };
  assert.strictEqual(transformedDeltaJson.deltaUpdate[0].tracks[0].custom, "safe");
});

/**
 * draft-ietf-moq-msf-02 §5.4:
 * 発行時は変数参照を置換せず、送る JSON に参照をそのまま保持する。full、delta、
 * `createCatalog` の事前検査のいずれでも同じ文字列を保つ。
 */
test("Catalog: encodeCatalog / encodeCatalogDelta / createCatalog は変数参照を解決せず保持する", () => {
  for (const label of ["%name%", "%a%%b%", "plain text"]) {
    const created = createCatalog([{ name: "v", packaging: "loc", isLive: true, label }]);
    assert.strictEqual(created.tracks[0]?.label, label);

    const decoded = decodeCatalogMessage(encodeCatalog(created)) as Catalog;
    assert.strictEqual(decoded.tracks[0]?.label, label);

    const delta: CatalogDelta = {
      deltaUpdate: true,
      generatedAt: 1,
      operations: [{ type: "add", tracks: [{ name: "v", packaging: "loc", isLive: true, label }] }],
    };
    const decodedDelta = decodeCatalogMessage(encodeCatalogDelta(delta)) as CatalogDelta;
    const operation = decodedDelta.operations[0];
    if (operation?.type !== "add") {
      throw new Error("decode した operation が add でない");
    }
    assert.strictEqual(operation.tracks[0]?.label, label);
  }
});

/**
 * draft-ietf-moq-msf-02 §5.4.1:
 * Variable names are case-sensitive. 置換時は大文字小文字を区別し、未定義の参照だけを
 * 空文字にする。
 */
test("resolveCatalogVariables: 変数名の大文字小文字を区別する (§5.4.1)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, label: "%Name%-%name%" }],
  };
  assert.strictEqual(
    resolveCatalogVariables(catalog, { Name: "upper", name: "lower" }).tracks[0]?.label,
    "upper-lower",
  );
  assert.strictEqual(
    resolveCatalogVariables(catalog, { name: "lower" }).tracks[0]?.label,
    "-lower",
  );
});

test("resolveCatalogVariables: 正常置換の round-trip", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, label: "watermark-%user%" }],
  };
  const resolved = resolveCatalogVariables(catalog, { user: "alice" });
  assert.strictEqual(resolved.tracks[0].label, "watermark-alice");
});

test("resolveCatalogVariables: 変数値の文字種違反は reject し、値をエラーに含めない (§5.4.1)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, label: "x" }],
  };
  // ; は禁止文字 (§5.4.1)
  let thrown: unknown;
  try {
    resolveCatalogVariables(catalog, { user: "ali;ce" });
  } catch (error) {
    thrown = error;
  }
  assert.instanceOf(thrown, Error);
  if (thrown instanceof Error) {
    assert.include(thrown.message, "invalid variable value for 'user'");
    assert.include(thrown.message, "contains disallowed characters per §5.4.1");
    assert.notInclude(thrown.message, "ali;ce");
  }
});

test("resolveCatalogVariables: 変数名の文字集合は draft-02 で制限されない (§5.4.1)", () => {
  // draft-02 は変数名の文字集合を定めていない。名前は参照として現れたときだけ使われる
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, label: "%resource.id%" }],
  };
  const resolved = resolveCatalogVariables(catalog, { "resource.id": "abc" });
  assert.strictEqual(resolved.tracks[0].label, "abc");
});

test("resolveCatalogVariables: draft-02 で追加された値の文字を受理する (§5.4.1)", () => {
  for (const value of ["a.b", "a+b", "a/b", "a=b", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig"]) {
    const catalog: Catalog = {
      version: "draft-02",
      tracks: [{ name: "v", packaging: "loc", isLive: true, label: "%token%" }],
    };
    assert.doesNotThrow(() => resolveCatalogVariables(catalog, { token: value }));
  }
  // draft-02 でも , ; " & は禁止
  for (const value of ["a,b", "a;b", 'a"b', "a&b"]) {
    const catalog: Catalog = {
      version: "draft-02",
      tracks: [{ name: "v", packaging: "loc", isLive: true, label: "%token%" }],
    };
    assert.throws(
      () => resolveCatalogVariables(catalog, { token: value }),
      /contains disallowed characters per §5\.4\.1/,
    );
  }
});

test("resolveCatalogVariables: 空の変数参照は literal の % として reject する (§5.4.1)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, label: "%%" }],
  };
  assert.throws(() => resolveCatalogVariables(catalog, {}), /literal %/);
});

/**
 * draft-ietf-moq-msf-02 §5.4.1:
 * 置換前の literal `%` を、変数値と結合した後の文字列で参照と誤認しない。置換後の値で
 * 参照の除去をやり直すと、`%%a%%` が変数値 x により `%x%` となって受理される退行が起きる。
 */
test("resolveCatalogVariables: 置換前の literal % は変数値と結合して新しい参照になっても拒否する (§5.4.1)", () => {
  const cases: { label: string; variables: Record<string, string> }[] = [
    { label: "%%a%%", variables: { a: "x" } },
    { label: "50%%a%%", variables: { a: "x" } },
    { label: "%%a%%b%%", variables: { a: "x", b: "y" } },
    { label: "%%a%x%", variables: { a: "A" } },
  ];
  for (const { label, variables } of cases) {
    const catalog: Catalog = {
      version: "draft-02",
      tracks: [{ name: "v", packaging: "loc", isLive: true, label }],
    };
    assert.throws(
      () => resolveCatalogVariables(catalog, variables),
      /invalid catalog: literal % at tracks\[\]\.label='[^']*' is not allowed per §5\.4\.1/,
    );
  }

  // エラーには置換前の値を表示し、変数値は含めない
  const secretCatalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, label: "100%%secret%" }],
  };
  let thrown: unknown;
  try {
    resolveCatalogVariables(secretCatalog, { secret: "SECRET" });
  } catch (error) {
    thrown = error;
  }
  assert.instanceOf(thrown, Error);
  if (thrown instanceof Error) {
    assert.include(thrown.message, "tracks[].label='100%%secret%'");
    assert.notInclude(thrown.message, "SECRET");
  }

  // delta の置換も同じ substituteString を使う
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1,
    operations: [
      {
        type: "add",
        tracks: [{ name: "v", packaging: "loc", isLive: true, label: "%%a%%" }],
      },
    ],
  };
  assert.throws(
    () => resolveCatalogDeltaVariables(delta, { a: "x" }),
    /invalid catalog: literal % at tracks\[\]\.label='%%a%%' is not allowed per §5\.4\.1/,
  );
});

// §5.2.14 / §5.1.7: 置換前は validateCatalog が % を含む initRef の参照先を判定できないため
// 検証を skip する。置換を行う resolveCatalogVariables が置換後に参照切れを検出する。
test("resolveCatalogVariables: 置換後に initRef の参照先が無ければ reject (§5.2.14)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, initRef: "%init%" }],
    initDataList: [{ id: "other", type: "inline", data: "AAAA" }],
  };
  // メッセージには track 名と置換後の initRef が入る
  assert.throws(
    () => resolveCatalogVariables(catalog, { init: "unknown" }),
    /invalid catalog: track 'v' has initRef 'unknown' not present in initDataList per §5\.2\.14/,
  );
});

test("resolveCatalogVariables: 未定義変数で initRef が空文字になり参照先が無ければ reject (§5.4)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, initRef: "%missing%" }],
    initDataList: [{ id: "init1", type: "inline", data: "AAAA" }],
  };
  // 未定義変数は空文字になる (§5.4 は未定義変数の扱いを定めていない)
  assert.throws(
    () => resolveCatalogVariables(catalog, {}),
    /invalid catalog: track 'v' has initRef '' not present in initDataList per §5\.2\.14/,
  );
});

test("resolveCatalogVariables: initDataList の id 側も置換して一致すれば受理する (§5.4)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, initRef: "%init%" }],
    initDataList: [{ id: "%init%", type: "inline", data: "AAAA" }],
  };
  const resolved = resolveCatalogVariables(catalog, { init: "init1" });
  assert.strictEqual(resolved.tracks[0].initRef, "init1");
  assert.strictEqual(resolved.initDataList?.[0].id, "init1");
});

test("resolveCatalogVariables: 置換後に一致する initRef と initRef を持たない track は受理する (§5.2.14)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [
      { name: "v", packaging: "loc", isLive: true, initRef: "%init%" },
      { name: "a", packaging: "loc", isLive: true },
    ],
    publishTracks: [{ name: "p", packaging: "loc", isLive: true, initRef: "init1" }],
    initDataList: [{ id: "init1", type: "inline", data: "AAAA" }],
  };
  const resolved = resolveCatalogVariables(catalog, { init: "init1" });
  assert.strictEqual(resolved.tracks[0].initRef, "init1");
  assert.isUndefined(resolved.tracks[1].initRef);
  // 一致する publishTracks の initRef も置換後の値で検証を通る
  assert.strictEqual(resolved.publishTracks?.[0].initRef, "init1");
});

// id 側の変数は置換後に解決するため、置換前の id (`%id%`) では一致せず、置換後の id (`other`) と
// 一致しない initRef は参照切れになる (置換前の initDataList で判定していたら早期 return で
// 素通りしてしまう)。
test("resolveCatalogVariables: 置換後の id と一致しない initRef は reject (§5.2.14)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, initRef: "init1" }],
    initDataList: [{ id: "%id%", type: "inline", data: "AAAA" }],
  };
  assert.throws(
    () => resolveCatalogVariables(catalog, { id: "other" }),
    /invalid catalog: track 'v' has initRef 'init1' not present in initDataList per §5\.2\.14/,
  );
});

// publishTracks の initRef も同じ検証の対象である。
test("resolveCatalogVariables: publishTracks の initRef も置換後に検証する (§5.2.14)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [{ name: "p", packaging: "loc", isLive: true, initRef: "%init%" }],
    initDataList: [{ id: "other", type: "inline", data: "AAAA" }],
  };
  assert.throws(
    () => resolveCatalogVariables(catalog, { init: "unknown" }),
    /invalid catalog: track 'p' has initRef 'unknown' not present in initDataList per §5\.2\.14/,
  );
});

// 手組みの Catalog で型が崩れていても TypeError ではなく、plain Error で拒否する
// (MSF モジュールの契約: 検証違反は plain Error)。
test("resolveCatalogVariables: initRef が文字列でなければ plain Error で拒否する (§5.2.14)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, initRef: 123 }],
    initDataList: [{ id: "init1", type: "inline", data: "AAAA" }],
  } as unknown as Catalog;
  assert.throws(
    () => resolveCatalogVariables(catalog, {}),
    /invalid track 'v': initRef must be a string per §5\.2\.14, got number/,
  );
});

// 置換後の initRef が initDataList の id と一致する場合は解決できる。
test("resolveCatalogVariables: 置換後の initRef は resolveInitData で解決できる", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, initRef: "%init%" }],
    initDataList: [{ id: "%init%", type: "inline", data: "AAAA" }],
  };
  const resolved = resolveCatalogVariables(catalog, { init: "init1" });
  assert.strictEqual(resolveInitData(resolved, resolved.tracks[0]), "AAAA");
});

// 非 string の initRef は型の検証を decode 側に委ね、置換経路では TypeError にしない
// (公開 API の applyCatalogDelta も同じ検証を共有するため、受理集合は TypeError から素通りに
// 変わる。手組みの delta でのみ到達し、wire の decode は型を検証して拒否する)。
test("applyCatalogDelta: add の initRef が文字列でなくても TypeError にしない (§5.2.14)", () => {
  const current: Catalog = { version: "draft-02", tracks: [] };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      {
        type: "add",
        tracks: [
          { name: "v", packaging: "loc", isLive: true, initRef: 123 } as unknown as CatalogTrack,
        ],
      },
    ],
  };
  assert.doesNotThrow(() => applyCatalogDelta(current, delta));
});

test("resolveCatalogVariables: % リテラル単独は reject (§5.4.1)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, label: "100% off" }],
  };
  assert.throws(() => resolveCatalogVariables(catalog, {}), /literal %/);
});

// 未知フィールドの Variable Substitution（§5.4）
// decodeCatalogMessage → validateCatalog → resolveCatalogVariables の end-to-end 経路で、
// 未知 string field 内の %var% が置換されることを検証する。

test("resolveCatalogVariables: 未知 track field の %var% を end-to-end で置換する", () => {
  // 未知 field "vendorField" の "%token%" が置換される
  const raw = {
    version: "draft-02",
    tracks: [
      {
        name: "cmcdv2-%id%",
        namespace: "advertising-decisions/live-sports/%event%",
        packaging: "eventtimeline",
        isLive: true,
        eventType: "com.example.iab.vast",
        mimeType: "application/json",
        vendorField: "%token%",
      },
    ],
  };
  // decode 経路で未知 field vendorField が保持される
  const decoded = decodeCatalogMessage(encodeRaw(raw)) as Catalog;
  assert.strictEqual(
    (decoded.tracks[0] as unknown as Record<string, unknown>).vendorField,
    "%token%",
  );

  // resolve 経路で既知 field と未知 field の両方が置換される
  const resolved = resolveCatalogVariables(decoded, { token: "1234", id: "bob", event: "xyz" });
  assert.strictEqual(resolved.tracks[0].name, "cmcdv2-bob");
  assert.strictEqual(resolved.tracks[0].namespace, "advertising-decisions/live-sports/xyz");
  assert.strictEqual(
    (resolved.tracks[0] as unknown as Record<string, unknown>).vendorField,
    "1234",
  );
});

test("resolveCatalogVariables: 未知 root field の %var% を置換する", () => {
  const raw = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true }],
    customEndpoint: "https://log.example.com/%id%",
  };
  const decoded = decodeCatalogMessage(encodeRaw(raw)) as Catalog;
  const resolved = resolveCatalogVariables(decoded, { id: "viewer1" });
  assert.strictEqual(
    (resolved as unknown as Record<string, unknown>).customEndpoint,
    "https://log.example.com/viewer1",
  );
});

test("resolveCatalogVariables: ネスト object / array 内の未知 field 文字列も置換する", () => {
  // §5.4 にネスト再帰規則は無いが、本実装の方針としてネスト内も走査する
  const raw = {
    version: "draft-02",
    tracks: [
      {
        name: "v",
        packaging: "loc",
        isLive: true,
        vendorExt: { url: "https://x.example/%id%", list: ["a-%id%", "static"] },
      },
    ],
  };
  const decoded = decodeCatalogMessage(encodeRaw(raw)) as Catalog;
  const resolved = resolveCatalogVariables(decoded, { id: "42" });
  const vendorExt = (resolved.tracks[0] as unknown as Record<string, unknown>).vendorExt as {
    url: string;
    list: string[];
  };
  assert.strictEqual(vendorExt.url, "https://x.example/42");
  assert.deepEqual(vendorExt.list, ["a-42", "static"]);
});

test("Catalog: 未知 track field は decode で保持され encode で再出力される", () => {
  const raw = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, vendorField: "abc" }],
  };
  const decoded = decodeCatalogMessage(encodeRaw(raw)) as Catalog;
  assert.strictEqual((decoded.tracks[0] as unknown as Record<string, unknown>).vendorField, "abc");
  // encode → decode で未知 field が round-trip する
  const redecoded = decodeCatalogMessage(encodeCatalog(decoded)) as Catalog;
  assert.strictEqual(
    (redecoded.tracks[0] as unknown as Record<string, unknown>).vendorField,
    "abc",
  );
});

test("resolveCatalogVariables: 未知 publishTracks field の %var% を置換する", () => {
  const raw = {
    version: "draft-02",
    tracks: [],
    publishTracks: [
      { name: "log", packaging: "moqlog", role: "log", isLive: true, vendorField: "%token%" },
    ],
  };
  const decoded = decodeCatalogMessage(encodeRaw(raw)) as Catalog;
  const resolved = resolveCatalogVariables(decoded, { token: "abc" });
  const publishTrack = resolved.publishTracks?.[0];
  assert.isDefined(publishTrack);
  assert.strictEqual((publishTrack as unknown as Record<string, unknown>).vendorField, "abc");
});

test("applyCatalogDelta: 未知 root field をベース catalog から引き継ぐ", () => {
  const raw = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true }],
    customRootField: "kept",
  };
  const current = decodeCatalogMessage(encodeRaw(raw)) as Catalog;
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "add", tracks: [{ name: "audio", packaging: "loc", isLive: true }] }],
  };
  const result = applyCatalogDelta(current, delta);
  assert.strictEqual((result as unknown as Record<string, unknown>).customRootField, "kept");
  assert.strictEqual(result.tracks.length, 2);
});

test("applyCatalogDelta: delta 側の未知 root field は結果にマージしない", () => {
  // ベース側の未知のみ引き継ぎ、delta 側の未知は decode → encode でのみ保持する
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true }],
  };
  const delta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "add", tracks: [{ name: "audio", packaging: "loc", isLive: true }] }],
    customRootField: { foo: "bar" },
  } as unknown as CatalogDelta;
  const result = applyCatalogDelta(current, delta);
  assert.isFalse("customRootField" in result);
  assert.strictEqual(result.tracks.length, 2);
});

// =============================================================================
// MSF URI Fragment Parsing (§11.1)
// =============================================================================

test("parseMsfFragmentValue: 仕様例の round-trip (§11.1.3)", () => {
  // 例: customer-livestream-123--catalog
  const result = parseMsfFragmentValue("customer-livestream-123--catalog");
  assert.deepStrictEqual(result.trackNamespace, ["customer", "livestream", "123"]);
  assert.strictEqual(result.trackName, "catalog");
  assert.deepStrictEqual(result.parameters, []);
});

test("parseMsfFragmentValue: connection=q parameter を解析", () => {
  const result = parseMsfFragmentValue("ns--track&connection=q");
  assert.deepStrictEqual(result.parameters, [["connection", "q"]]);
  assert.strictEqual(getConnectionParameter(result.parameters), "q");
});

// assertMsfConnectionSupported（§11.1.1 connection による transport 選択の適用）
test("assertMsfConnectionSupported: connection=q は Native QUIC 未実装で throw", () => {
  assert.throws(
    () => assertMsfConnectionSupported({ type: "msf", value: "ns--track&connection=q" }),
    /connection='q' requires Native QUIC/,
  );
});

test("assertMsfConnectionSupported: connection=wt は WebTransport を許可（throw しない）", () => {
  assertMsfConnectionSupported({ type: "msf", value: "ns--track&connection=wt" });
});

test("assertMsfConnectionSupported: connection 欠如は現行 WebTransport（throw しない）", () => {
  assertMsfConnectionSupported({ type: "msf", value: "ns--track" });
});

test("assertMsfConnectionSupported: connection 不正値は silent ignore（throw しない）", () => {
  // getConnectionParameter が undefined を返すため connection 欠如と同じ扱い
  assertMsfConnectionSupported({ type: "msf", value: "ns--track&connection=xyz" });
});

test("assertMsfConnectionSupported: msf 以外の fragment / null は対象外（throw しない）", () => {
  assertMsfConnectionSupported({ type: "other", value: "anything" });
  assertMsfConnectionSupported(null);
});

test("parseMsfFragmentValue: 複数 wallclock-range を順序保持で返す (§11.1.1)", () => {
  // §11.1.1: union of those ranges → 順序保持 + 重複許容
  const result = parseMsfFragmentValue("ns--track&wallclock-range=100-200&wallclock-range=300-400");
  assert.deepStrictEqual(result.parameters, [
    ["wallclock-range", "100-200"],
    ["wallclock-range", "300-400"],
  ]);
});

test("parseMsfFragmentValue: 大文字 hex (.2D) は reject (§11.1.2)", () => {
  assert.throws(
    () => parseMsfFragmentValue("ns.2D--track"),
    /"\." must be followed by two lowercase hexadecimal digits in msf fragment namespace field at index 0, got "\.2D"/,
  );
});

test("parseMsfFragmentValue: ~ リテラルは reject (§11.1.2 unreserved 文字集合違反)", () => {
  // §11.1.2: literal は [A-Za-z0-9_] のみ。`~` は MUST 非 literal なので一般 reject 経路で弾かれる。
  assert.throws(
    () => parseMsfFragmentValue("ns~name--track"),
    /character "~" in msf fragment namespace field at index 0 is not in \[A-Za-z0-9_\]/,
  );
});

test("parseMsfFragmentValue: literal で書ける byte の hex 表現は reject (§8.8 MUST reject)", () => {
  // §8.8 は「a byte that could have been represented literally but was hex-encoded」を
  // MUST reject とする。§11.1.2 はこの規則を normatively 採用する
  assert.throws(
    () => parseMsfFragmentValue("n.61--track"),
    /byte "\.61" must be written literally in msf fragment namespace field at index 0/,
  );
  assert.throws(
    () => parseMsfFragmentValue("ns--tr.61ck"),
    /byte "\.61" must be written literally in msf fragment track name/,
  );
});

test("parseMsfFragmentValue: 空の Track Namespace Field は reject (§8.7 MUST 1 バイト以上)", () => {
  // 区切りと区別できないため、§8.8 の表記にも書く方法が無い
  assert.throws(
    () => parseMsfFragmentValue("-x--track"),
    /invalid msf fragment value: track namespace field at index 0 must not be empty/,
  );
  // 先頭以外に空のフィールドは表記できない (先頭の `--` が区切りとして読まれる)。
  // 末尾の区切りは track name の literal 違反として拒否される
  assert.throws(
    () => parseMsfFragmentValue("x---track"),
    /character "-" in msf fragment track name is not in \[A-Za-z0-9_\]/,
  );
  // namespace 部が空 (0 フィールド) の `--track` は §2.4.1 が許すため受理する
  assert.deepStrictEqual(parseMsfFragmentValue("--track").trackNamespace, []);
});

test("parseMsfFragmentValue: ? 含有は reject (§11.1)", () => {
  assert.throws(() => parseMsfFragmentValue("ns--track?foo=bar"), /'\?' must be percent-encoded/);
});

test("parseMsfFragmentValue: -- 区切りが無い入力は reject (§11.1.2)", () => {
  assert.throws(() => parseMsfFragmentValue("no-delim-here"), /missing '--' delimiter/);
});

test("parseMsfFragmentValue: percent-decoded byte の round-trip", () => {
  // 'a' = 0x61, '-' = 0x2d
  const result = parseMsfFragmentValue("a.2da--catalog");
  assert.strictEqual(result.trackNamespace[0], "a-a");
});

// =============================================================================
// MsfCompressionAlgorithm
// =============================================================================

test("MsfCompressionAlgorithm: NONE=0n と GZIP=1n を定数として export している (§12.1 Table 14 / §14.4)", () => {
  assert.strictEqual(MsfCompressionAlgorithm.NONE, 0n);
  assert.strictEqual(MsfCompressionAlgorithm.GZIP, 1n);
});

// =============================================================================
// validateCatalog / validateCatalogTrack の export 確認
// =============================================================================

test("validateCatalog: 有効な catalog をそのまま返す", () => {
  const obj = { version: "draft-02", tracks: [{ name: "v", packaging: "loc", isLive: true }] };
  const catalog = validateCatalog(obj);
  assert.strictEqual(catalog.version, "draft-02");
});

test("validateCatalogTrack: root source で必須欠落を reject", () => {
  assert.throws(
    () => validateCatalogTrack({ name: "v" }, { source: "root" }),
    /packaging must be a string/,
  );
});

// =============================================================================
// Track Namespace と名前マッピング (draft-02 §5.2.2 / §11.2)
// =============================================================================

test("Catalog: namespace を / 区切りのフィールド列として解釈する (§5.2.2)", () => {
  assert.deepStrictEqual(catalogNamespaceFields("conference.example.com/conference123/alice"), [
    "conference.example.com",
    "conference123",
    "alice",
  ]);
  assert.deepStrictEqual(catalogNamespaceFields("a"), ["a"]);
});

test("Catalog: 不正な namespace は reject する (§5.2.2)", () => {
  const namespaces = ["", "/a", "a/", "a//b", Array.from({ length: 33 }, () => "a").join("/")];
  for (const namespace of namespaces) {
    assert.throws(
      () =>
        decodeCatalogMessage(
          encodeRaw({
            version: "draft-02",
            tracks: [{ name: "v", packaging: "loc", isLive: true, namespace }],
          }),
        ),
      /namespace/,
    );
  }
  // 32 フィールドは上限内なので受理する
  const ok = Array.from({ length: 32 }, () => "a").join("/");
  assert.doesNotThrow(() =>
    decodeCatalogMessage(
      encodeRaw({
        version: "draft-02",
        tracks: [{ name: "v", packaging: "loc", isLive: true, namespace: ok }],
      }),
    ),
  );
});

test("Catalog: 空文字の name は reject する (§5.2.3)", () => {
  assert.throws(
    () =>
      decodeCatalogMessage(
        encodeRaw({ version: "draft-02", tracks: [{ name: "", packaging: "loc", isLive: true }] }),
      ),
    /name must not be empty per §5\.2\.3/,
  );
});

test("Catalog: 孤立サロゲートと NUL を名前フィールドで reject する (§11.2.1)", () => {
  const invalid = ["a\uDEADb", "a\u0000b"];
  for (const name of invalid) {
    assert.throws(
      () =>
        decodeCatalogMessage(
          encodeRaw({ version: "draft-02", tracks: [{ name, packaging: "loc", isLive: true }] }),
        ),
      /unpaired surrogate or NUL per §11\.2\.1/,
    );
  }
  // namespace のフィールドにも適用する
  assert.throws(
    () =>
      decodeCatalogMessage(
        encodeRaw({
          version: "draft-02",
          tracks: [{ name: "v", packaging: "loc", isLive: true, namespace: "a/\uDEAD" }],
        }),
      ),
    /unpaired surrogate or NUL per §11\.2\.1/,
  );
});

test("Catalog: BOM で始まる catalog document は reject する (§11.2.1)", () => {
  const json = encodeRawJson('{"version":"draft-02","tracks":[]}');
  const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...json]);
  assert.throws(() => decodeCatalogMessage(withBom), /byte order mark per §11\.2\.1/);
});

test("Catalog: 不正な UTF-8 バイト列を含む catalog document は reject する (§11.2.1)", () => {
  const prefix = new TextEncoder().encode('{"version":"draft-02","tracks":[{"name":"');
  const suffix = new TextEncoder().encode('","packaging":"loc","isLive":true}]}');
  const bytes = new Uint8Array([...prefix, 0xff, ...suffix]);
  assert.throws(() => decodeCatalogMessage(bytes), /must be valid UTF-8 per §11\.2\.1/);
});

test("resolveCatalogTrackNamespace: namespace 未宣言なら catalog の namespace を継承する (§5.2.2)", () => {
  assert.deepStrictEqual(resolveCatalogTrackNamespace({}, ["live", "room1"]), ["live", "room1"]);
  // 宣言した namespace は継承値を置換する (extends しない)
  assert.deepStrictEqual(
    resolveCatalogTrackNamespace({ namespace: "example.com/x" }, ["live", "room1"]),
    ["example.com", "x"],
  );
});

test("Catalog: accessibleWindowTime と keyframeSpacing を検証する (§5.2.45 / §5.2.46)", () => {
  const ok = {
    version: "draft-02",
    tracks: [
      {
        name: "v",
        packaging: "loc",
        isLive: true,
        accessibleWindowTime: 60000,
        keyframeSpacing: 30,
      },
    ],
  };
  const decoded = decodeCatalogMessage(encodeRaw(ok)) as Catalog;
  assert.strictEqual(decoded.tracks[0].accessibleWindowTime, 60000);
  assert.strictEqual(decoded.tracks[0].keyframeSpacing, 30);

  for (const accessibleWindowTime of [-1, Number.POSITIVE_INFINITY]) {
    assert.throws(() =>
      decodeCatalogMessage(
        encodeRaw({
          version: "draft-02",
          tracks: [{ name: "v", packaging: "loc", isLive: true, accessibleWindowTime }],
        }),
      ),
    );
  }
  for (const keyframeSpacing of [0, -1, 1.5]) {
    assert.throws(() =>
      decodeCatalogMessage(
        encodeRaw({
          version: "draft-02",
          tracks: [{ name: "v", packaging: "loc", isLive: true, keyframeSpacing }],
        }),
      ),
    );
  }
});

test("Catalog: 同じ altGroup の accessibleWindowTime が違うと reject する (§5.2.45)", () => {
  assert.throws(
    () =>
      decodeCatalogMessage(
        encodeRaw({
          version: "draft-02",
          tracks: [
            {
              name: "v1",
              packaging: "loc",
              isLive: true,
              altGroup: 1,
              accessibleWindowTime: 60000,
            },
            {
              name: "v2",
              packaging: "loc",
              isLive: true,
              altGroup: 1,
              accessibleWindowTime: 30000,
            },
          ],
        }),
      ),
    /must carry the same accessibleWindowTime per §5\.2\.45/,
  );
  // 同じ値なら受理する
  assert.doesNotThrow(() =>
    decodeCatalogMessage(
      encodeRaw({
        version: "draft-02",
        tracks: [
          { name: "v1", packaging: "loc", isLive: true, altGroup: 1, accessibleWindowTime: 60000 },
          { name: "v2", packaging: "loc", isLive: true, altGroup: 1, accessibleWindowTime: 60000 },
        ],
      }),
    ),
  );
});

test("filterMediaTimelineByAccessibleWindow: 閾値以下のエントリを落とす (§5.2.45)", () => {
  const entries: [number, [bigint, bigint], number][] = [
    [0, [0n, 0n], 1_000],
    [1000, [1n, 0n], 2_000],
    [2000, [2n, 0n], 3_000],
    // wallclock 0 は VOD などで判定できないため残す
    [3000, [3n, 0n], 0],
  ];
  // now = 3500、窓 = 1500 → 閾値 2000。閾値より大きい 3000 と、不明な 0 だけが残る。
  const filtered = filterMediaTimelineByAccessibleWindow(entries, 1500, 3_500);
  assert.deepStrictEqual(
    filtered.map((entry) => entry[2]),
    [3_000, 0],
  );
});

test("Catalog: packaging の catalog を受理し、Table 5 に無い値は拒否する (§5.2.4)", () => {
  const withCatalog = {
    version: "draft-02",
    tracks: [{ name: "premium-catalog", packaging: "catalog", isLive: true }],
  };
  const decoded = decodeCatalogMessage(encodeRaw(withCatalog)) as Catalog;
  assert.strictEqual(decoded.tracks[0].packaging, "catalog");

  for (const packaging of ["bogus", "data", ""]) {
    assert.throws(
      () =>
        decodeCatalogMessage(
          encodeRaw({ version: "draft-02", tracks: [{ name: "v", packaging, isLive: true }] }),
        ),
      /is not defined in Table 5 per §5\.2\.4/,
    );
  }
});

test("getReferencedCatalogs: packaging が catalog の track を返す (§5)", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [
      { name: "premium-catalog", packaging: "catalog", isLive: true },
      { name: "video", packaging: "loc", isLive: true },
      { name: "camera33-catalog", packaging: "catalog", isLive: true, namespace: "example.com/x" },
    ],
  };
  assert.deepStrictEqual(
    getReferencedCatalogs(catalog).map((track) => track.name),
    ["premium-catalog", "camera33-catalog"],
  );
});

test("Catalog: packagingMetadata の key=value を解釈する (§5.2.5)", () => {
  assert.deepStrictEqual(
    [...parsePackagingMetadata("streamMapping=object;other=abc")],
    [
      ["streamMapping", "object"],
      ["other", "abc"],
    ],
  );
  // 同じ key は最初の出現を使う
  assert.strictEqual(parsePackagingMetadata("a=1;a=2").get("a"), "1");
  // 形式違反は reject (§5.2.5: key と value は空白、=、; を含まない)
  for (const metadata of ["a", "=1", "a=", "a=1 2", "a=1;;b=2", "a=1=2"]) {
    assert.throws(() => parsePackagingMetadata(metadata));
  }
});

test("Catalog: streamMapping を解決する (§4.1.1 / CMSF §3.5)", () => {
  assert.strictEqual(resolveLocStreamMapping({ packaging: "loc" }), "group");
  assert.strictEqual(
    resolveLocStreamMapping({ packaging: "loc", packagingMetadata: "streamMapping=group" }),
    "group",
  );
  assert.strictEqual(
    resolveLocStreamMapping({ packaging: "loc", packagingMetadata: "streamMapping=object" }),
    "object",
  );
  assert.strictEqual(
    resolveLocStreamMapping({ packaging: "cmaf", packagingMetadata: "streamMapping=object" }),
    "object",
  );
  assert.strictEqual(resolveLocStreamMapping({ packaging: "cmaf" }), "group");
  // 未定義の key は無視する
  assert.strictEqual(
    resolveLocStreamMapping({ packaging: "loc", packagingMetadata: "unknown=1" }),
    "group",
  );
  // loc と cmaf 以外では streamMapping を解釈しない
  assert.strictEqual(
    resolveLocStreamMapping({ packaging: "moqlog", packagingMetadata: "streamMapping=object" }),
    "group",
  );
  // 値は group か object だけ
  assert.throws(
    () => resolveLocStreamMapping({ packaging: "loc", packagingMetadata: "streamMapping=x" }),
    /must be 'group' or 'object' per §4\.1\.1/,
  );
  assert.throws(
    () => resolveLocStreamMapping({ packaging: "cmaf", packagingMetadata: "streamMapping=x" }),
    /must be 'group' or 'object' per §3\.5 \/ §3\.7\.3/,
  );
});

test("Catalog: 不正な streamMapping を持つ track を reject する (§4.1.1)", () => {
  assert.throws(
    () =>
      decodeCatalogMessage(
        encodeRaw({
          version: "draft-02",
          tracks: [
            {
              name: "v",
              packaging: "loc",
              isLive: true,
              packagingMetadata: "streamMapping=bogus",
            },
          ],
        }),
      ),
    /streamMapping 'bogus' must be 'group' or 'object'/,
  );
  // 正しい値は受理し、型付きフィールドに入る
  const decoded = decodeCatalogMessage(
    encodeRaw({
      version: "draft-02",
      tracks: [
        { name: "v", packaging: "loc", isLive: true, packagingMetadata: "streamMapping=object" },
      ],
    }),
  ) as Catalog;
  assert.strictEqual(decoded.tracks[0].packagingMetadata, "streamMapping=object");
});

test("calculateTrackSwitchPoint: §6.3.2 の式で切替点を求める (§6.3)", () => {
  // S=30、T=15、位置 (10, 0) → (10*30 + 0) / 15 = 20。切替先は Group 20 の Object 0 から
  assert.deepStrictEqual(calculateTrackSwitchPoint(30, 15, { groupId: 10n, objectId: 0n }), {
    valid: true,
    startGroupId: 20n,
  });
  // 位置 (10, 7) → (300 + 7) / 15 = 20.47 なので切替不可
  assert.deepStrictEqual(calculateTrackSwitchPoint(30, 15, { groupId: 10n, objectId: 7n }), {
    valid: false,
  });
  // 同じ間隔どうしでも、Object ID が 0 でなければ (G*S + N) は T で割り切れない
  assert.deepStrictEqual(calculateTrackSwitchPoint(30, 30, { groupId: 3n, objectId: 0n }), {
    valid: true,
    startGroupId: 3n,
  });
  assert.deepStrictEqual(calculateTrackSwitchPoint(30, 30, { groupId: 3n, objectId: 4n }), {
    valid: false,
  });
  // 切替先の間隔が切替元より大きい場合も式どおりに計算する
  assert.deepStrictEqual(calculateTrackSwitchPoint(15, 30, { groupId: 4n, objectId: 0n }), {
    valid: true,
    startGroupId: 2n,
  });
});

test("calculateTrackSwitchPoint: keyframeSpacing が正の整数でないと reject する (§5.2.46)", () => {
  for (const [source, target] of [
    [0, 15],
    [30, 0],
    [-1, 15],
    [30, 1.5],
  ] as const) {
    assert.throws(() => calculateTrackSwitchPoint(source, target, { groupId: 0n, objectId: 0n }));
  }
});

test("Catalog: 同じ render group で targetLatency が違う track を拒否する (§5.2.9)", () => {
  assert.throws(
    () =>
      decodeCatalogMessage(
        encodeRaw({
          version: "draft-02",
          tracks: [
            { name: "v1", packaging: "loc", isLive: true, renderGroup: 1, targetLatency: 100 },
            { name: "v2", packaging: "loc", isLive: true, renderGroup: 1, targetLatency: 200 },
          ],
        }),
      ),
    /tracks in renderGroup 1 must have identical targetLatency per §5\.2\.9/,
  );
  // 同じ値なら受理する
  assert.doesNotThrow(() =>
    decodeCatalogMessage(
      encodeRaw({
        version: "draft-02",
        tracks: [
          { name: "v1", packaging: "loc", isLive: true, renderGroup: 1, targetLatency: 100 },
          { name: "v2", packaging: "loc", isLive: true, renderGroup: 1, targetLatency: 100 },
        ],
      }),
    ),
  );
});

test("Catalog: 同じ alternate group で buffers が違う track を拒否する (§5.2.10)", () => {
  assert.throws(
    () =>
      decodeCatalogMessage(
        encodeRaw({
          version: "draft-02",
          tracks: [
            { name: "v1", packaging: "loc", isLive: true, altGroup: 2, buffers: { target: 100 } },
            { name: "v2", packaging: "loc", isLive: true, altGroup: 2, buffers: { target: 200 } },
          ],
        }),
      ),
    /tracks in altGroup 2 must have identical buffers per §5\.2\.10/,
  );
});

test("Catalog: isLive が false の track は group 内の一致検証の対象外になる (§5.2.9)", () => {
  // §5.2.9 / §5.2.10: isLive が false のとき、フィールドは無視する MUST
  assert.doesNotThrow(() =>
    decodeCatalogMessage(
      encodeRaw({
        version: "draft-02",
        tracks: [
          { name: "v1", packaging: "loc", isLive: false, renderGroup: 1, targetLatency: 100 },
          { name: "v2", packaging: "loc", isLive: true, renderGroup: 1, targetLatency: 200 },
        ],
      }),
    ),
  );
});

test("applyCatalogDelta: 不正な remove の name / namespace を拒否する (§5.1.6 / §5.2.2)", () => {
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "a", packaging: "loc", isLive: true }],
  };
  const cases: { track: unknown; pattern: RegExp }[] = [
    { track: { name: "" }, pattern: /name must not be empty per §5\.2\.3/ },
    {
      track: { name: "a", namespace: "a//b" },
      pattern: /namespace field at index 1 must not be empty/,
    },
    {
      track: { name: "a", namespace: "/a" },
      pattern: /namespace field at index 0 must not be empty/,
    },
  ];
  for (const testCase of cases) {
    const delta = {
      deltaUpdate: true,
      generatedAt: 1,
      operations: [{ type: "remove", tracks: [testCase.track] }],
    } as unknown as CatalogDelta;
    assert.throws(() => applyCatalogDelta(current, delta), testCase.pattern);
  }
});

test("data role は Table 7 の予約 role として扱う (§5.2.7)", () => {
  assert.isTrue(RESERVED_TRACK_ROLES.has("data"));
});

test("decodeEventTimelineObject: Track Properties の header を解決してエントリを返す (§8.1)", () => {
  const entries: EventTimelineEntry[] = [{ data: { score: 1 }, M: 1000 }];
  const payload = encodeEventTimeline(entries);
  const header = new Uint8Array([0x01]);

  // 0x7B は Track scope の property であり、購読ハンドルの Track Properties で届く
  const wire = encodeProperties([{ id: MSFPropertyId.MSF_EVENT_TIMELINE_HEADER, data: header }]);
  const trackProperties = decodeProperties(wire, "track");
  const decoded = decodeEventTimelineObject(trackProperties, payload);
  assert.deepStrictEqual(decoded.entries, entries);
  assert.deepStrictEqual(decoded.header, header);
});

test("decodeEventTimelineObject: header が無くてもヘッダデータなしとして decode する (§8.1)", () => {
  // §8.1: Usage of this track property is optional. Absence ... indicates that no header data
  // is provided. header の不在は不正ではない
  const entries: EventTimelineEntry[] = [{ data: { score: 2 }, M: 2000 }];
  const decoded = decodeEventTimelineObject([], encodeEventTimeline(entries));
  assert.deepStrictEqual(decoded.entries, entries);
  assert.isUndefined(decoded.header);
});

test("filterMediaTimelineByRanges: 3 種類の range で絞り、union と AND で解釈する (§11.1.1)", () => {
  const entries: [number, [bigint, bigint], number][] = [
    [0, [0n, 0n], 1_000],
    [1000, [1n, 0n], 2_000],
    [2000, [2n, 0n], 3_000],
  ];
  // wallclock の union: 1000 だけ、2000 は含めない
  assert.deepStrictEqual(
    filterMediaTimelineByRanges(entries, { wallclock: [{ start: 900, end: 1_500 }] }).map(
      (e) => e[0],
    ),
    [0],
  );
  assert.deepStrictEqual(
    filterMediaTimelineByRanges(entries, {
      wallclock: [{ start: 900, end: 1_500 }, { start: 2_500 }],
    }).map((e) => e[0]),
    [0, 2000],
  );
  // 種類をまたぐと AND
  assert.deepStrictEqual(
    filterMediaTimelineByRanges(entries, {
      wallclock: [{ start: 1_500 }],
      location: [{ start: { groupId: 1n } }],
    }).map((e) => e[0]),
    [1000, 2000],
  );
  // 指定なしは全件
  assert.deepStrictEqual(filterMediaTimelineByRanges(entries, {}).length, 3);
});

test("resolveAccessibleStart: 窓を適用した最初の Group を返す (§5.2.45 / §7)", () => {
  const entries: [number, [bigint, bigint], number][] = [
    [0, [0n, 0n], 1_000],
    [1000, [1n, 0n], 2_000],
    [2000, [2n, 0n], 3_000],
  ];
  assert.deepStrictEqual(resolveAccessibleStart(entries, { accessibleWindowTime: 1_500 }, 3_500), {
    mediaTime: 2000,
    location: [2n, 0n],
  });
  // 窓の指定が無ければ先頭
  assert.deepStrictEqual(resolveAccessibleStart(entries, {}, 3_500), {
    mediaTime: 0,
    location: [0n, 0n],
  });
  // 窓内にエントリが無ければ undefined
  assert.isUndefined(resolveAccessibleStart(entries, { accessibleWindowTime: 1 }, 10_000));
});

test("assertCatalogReferenceAcyclic: 循環と深さ超過を拒否する (§13.7)", () => {
  const root: Catalog = {
    version: "draft-02",
    tracks: [{ name: "a", packaging: "catalog", isLive: true }],
  };
  const child: Catalog = {
    version: "draft-02",
    tracks: [{ name: "b", packaging: "catalog", isLive: true }],
  };
  assert.strictEqual(
    assertCatalogReferenceAcyclic(root, (track) => (track.name === "a" ? child : undefined)),
    2,
  );
  // 循環
  assert.throws(
    () => assertCatalogReferenceAcyclic(root, (track) => (track.name === "b" ? root : child)),
    /cycle detected per §13\.7/,
  );
  // 深さ超過
  assert.throws(
    () =>
      assertCatalogReferenceAcyclic(root, (track) => (track.name === "a" ? child : undefined), {
        maxDepth: 0,
      }),
    /depth exceeds 0 per §13\.7/,
  );
});

test("createPublishTracks / getPublishTracks: log と metrics の配置を組み立てて role で絞る (§5.1.5)", () => {
  const tracks = createPublishTracks([
    { name: "6", namespace: "logs.moq.arpa/v1/r", packaging: "moqlog", role: "log" },
    { name: "4", namespace: "metrics.moq.arpa/v1/r", packaging: "moqmetrics", role: "metrics" },
  ]);
  assert.deepStrictEqual(
    tracks.map((track) => [track.name, track.packaging, track.isLive]),
    [
      ["6", "moqlog", true],
      ["4", "moqmetrics", true],
    ],
  );
  const catalog = createCatalog([], { publishTracks: tracks });
  assert.deepStrictEqual(getPublishTracks(catalog).length, 2);
  assert.deepStrictEqual(
    getPublishTracks(catalog, "log").map((track) => track.name),
    ["6"],
  );
});

test("resolveSubscribeEndpoint: connectionURI があればそちらを優先する (§5.2.37)", () => {
  assert.strictEqual(
    resolveSubscribeEndpoint(
      { connectionURI: "moqt://other.example/moqt" },
      "moqt://default.example/moqt",
    ),
    "moqt://other.example/moqt",
  );
  assert.strictEqual(
    resolveSubscribeEndpoint({}, "moqt://default.example/moqt"),
    "moqt://default.example/moqt",
  );
});

test("assertEventTimelineDepends: Location index を持つ eventtimeline に depends を要求する (§8.3)", () => {
  const track: CatalogTrack = {
    name: "ev",
    packaging: "eventtimeline",
    isLive: true,
    eventType: "x",
  };
  assert.throws(
    () => assertEventTimelineDepends(track, [{ L: [0n, 0n] }]),
    /eventtimeline with location index must include depends per §8\.3/,
  );
  // depends があれば通る
  assert.doesNotThrow(() =>
    assertEventTimelineDepends({ ...track, depends: ["tl"] }, [{ L: [0n, 0n] }]),
  );
  // index が Location でなければ依存しない
  assert.doesNotThrow(() => assertEventTimelineDepends(track, [{ M: 1 }]));
  // eventtimeline 以外は対象外
  assert.doesNotThrow(() =>
    assertEventTimelineDepends({ name: "v", packaging: "loc", isLive: true }, [{ L: [0n, 0n] }]),
  );
});

test("Catalog: 同じ renderGroup を group 参照と個別参照で併記すると reject する (§7.2)", () => {
  assert.throws(
    () =>
      decodeCatalogMessage(
        encodeRaw({
          version: "draft-02",
          tracks: [
            {
              name: "tl",
              packaging: "mediatimeline",
              isLive: true,
              depends: [1, "v"],
            },
            { name: "v", packaging: "loc", isLive: true, renderGroup: 1 },
          ],
        }),
      ),
    /must not depend on both renderGroup 1 and its member track 'v' per §7\.2/,
  );
});

test("compressGzip / decompressGzip: 往復できる (§12.1)", async () => {
  const data = new TextEncoder().encode('{"version":"draft-02","tracks":[]}');
  const compressed = await compressGzip(data);
  assert.notStrictEqual(compressed.length, data.length);
  assert.deepStrictEqual(await decompressGzip(compressed), data);
  // 壊れた圧縮データは拒否する
  let failed = false;
  try {
    await decompressGzip(new Uint8Array([0xff, 0xff, 0xff]));
  } catch {
    failed = true;
  }
  assert.isTrue(failed);
});

test("resolveTrackCompression / resolveObjectCompression: 0x78 を解決する (§12.1)", () => {
  const none = encodeProperties([{ id: MSFPropertyId.MSF_COMPRESSION, value: 0n }]);
  const gzip = encodeProperties([{ id: MSFPropertyId.MSF_COMPRESSION, value: 1n }]);
  assert.strictEqual(resolveTrackCompression(decodeProperties(none, "track")), "none");
  assert.strictEqual(resolveTrackCompression(decodeProperties(gzip, "track")), "gzip");
  // property が無ければ無圧縮
  assert.strictEqual(resolveTrackCompression([]), "none");
  // 未知の値は未対応
  const unknown = encodeProperties([{ id: MSFPropertyId.MSF_COMPRESSION, value: 9n }]);
  assert.isUndefined(resolveObjectCompression(decodeProperties(unknown, "object")));
});

test("assertCompressionScope: Track と Object の併用を拒否する (§12.1)", () => {
  const gzip = encodeProperties([{ id: MSFPropertyId.MSF_COMPRESSION, value: 1n }]);
  const trackProps = decodeProperties(gzip, "track");
  const objectProps = decodeProperties(gzip, "object");
  assert.throws(
    () => assertCompressionScope(trackProps, objectProps),
    /must not be present on both Track and Object properties per §12\.1/,
  );
  assert.doesNotThrow(() => assertCompressionScope(trackProps, []));
});

/**
 * draft-ietf-moq-msf-02 §5.4.2 / §11.1.1:
 * fragment の各 parameter の key を変数名として扱い、予約名も変数解決から除外しない。
 * 同じ key が複数ある場合は最初の値を使う。
 * 仕様の節番号と要件は将来の版で変わり得る。
 */
test("catalogVariablesFromFragment: 予約名を含む fragment の全 parameter を変数にする (§5.4.2)", () => {
  const fragment = {
    type: "msf",
    value:
      "room--catalog&token=abc&token=def&cat=AQID&connection=wt&wallclock-range=1-2&mediatime-range=3-4&location-range=5.0-6.1&foo-range=a",
  };
  assert.deepStrictEqual(catalogVariablesFromFragment(fragment), {
    token: "abc",
    cat: "AQID",
    connection: "wt",
    "wallclock-range": "1-2",
    "mediatime-range": "3-4",
    "location-range": "5.0-6.1",
    "foo-range": "a",
  });

  // 予約名 5 個と予約名以外の -range を、それぞれの変数として置換できる
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "v",
        packaging: "loc",
        isLive: true,
        label:
          "%cat%/%connection%/%wallclock-range%/%mediatime-range%/%location-range%/%foo-range%",
      },
    ],
  };
  const resolved = resolveCatalogVariables(catalog, catalogVariablesFromFragment(fragment));
  assert.strictEqual(resolved.tracks[0].label, "AQID/wt/1-2/3-4/5.0-6.1/a");
});

/**
 * draft-ietf-moq-msf-02 §5.4.2 / §11.1.1:
 * 予約名だけでなく、`Object.prototype` と同名の key も指定時だけ変数になる。
 * key は大文字小文字を区別し、`__proto__` は own property として保持する。
 * 仕様の節番号と要件は将来の版で変わり得る。
 */
test("catalogVariablesFromFragment: toString と __proto__ も指定時だけ変数になり、大文字小文字を区別する", () => {
  const fragment = {
    type: "msf",
    value:
      "ns--catalog&user=alice&foo-range=a&constructor=b&toString=t&__proto__=p&cat=lower&Cat=upper&CAT=upper2",
  };
  const variables = catalogVariablesFromFragment(fragment);
  // __proto__ を own property として持っても prototype は書き換わらない
  assertOwnProtoField(variables, "p");
  assert.strictEqual(Object.getOwnPropertyDescriptor(variables, "toString")?.value, "t");
  assert.strictEqual(Object.getOwnPropertyDescriptor(variables, "constructor")?.value, "b");
  // 予約名と大文字小文字だけ違う名前を別々に置換できる
  assert.strictEqual(Object.getOwnPropertyDescriptor(variables, "cat")?.value, "lower");
  assert.strictEqual(Object.getOwnPropertyDescriptor(variables, "Cat")?.value, "upper");
  assert.strictEqual(Object.getOwnPropertyDescriptor(variables, "CAT")?.value, "upper2");

  // 予約名以外の -range と constructor を同時に置換する
  const exampleCatalog: Catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "v",
        packaging: "loc",
        isLive: true,
        label: "%user%/%foo-range%/%constructor%",
      },
    ],
  };
  assert.strictEqual(
    resolveCatalogVariables(
      exampleCatalog,
      catalogVariablesFromFragment({
        type: "msf",
        value: "ns--catalog&user=alice&foo-range=a&constructor=b",
      }),
    ).tracks[0].label,
    "alice/a/b",
  );

  const allCatalog: Catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "v",
        packaging: "loc",
        isLive: true,
        label: "%user%/%toString%/%constructor%/%__proto__%/%cat%/%Cat%/%CAT%",
      },
    ],
  };
  assert.strictEqual(
    resolveCatalogVariables(allCatalog, variables).tracks[0].label,
    "alice/t/b/p/lower/upper/upper2",
  );
});

/**
 * draft-ietf-moq-msf-02 §5.4.2:
 * 継承された値と query parameter は変数として使わない。msf 以外の fragment では空の
 * 変数 map を返す。
 * 仕様の節番号と要件は将来の版で変わり得る。
 */
test("catalogVariablesFromFragment: 継承された値と query を使わず、msf 以外は空を返す", () => {
  const variables = catalogVariablesFromFragment({
    type: "msf",
    value: "ns--catalog&user=alice",
  });
  assert.isFalse(Object.hasOwn(variables, "toString"));
  assert.isFalse(Object.hasOwn(variables, "constructor"));
  assert.isFalse(Object.hasOwn(variables, "__proto__"));

  // 未指定の Object.prototype 由来の名前は置換で空文字になる
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "v",
        packaging: "loc",
        isLive: true,
        label: "%user%/%toString%/%constructor%/%__proto__%",
      },
    ],
  };
  assert.strictEqual(resolveCatalogVariables(catalog, variables).tracks[0].label, "alice///");

  // query parameter は fragment に含められず、変数にもならない
  // (parseMsfFragmentValue の既存テストと同じ契約を抽出経路でも確認する)
  assert.throws(
    () =>
      catalogVariablesFromFragment({
        type: "msf",
        value: "room--catalog?a=1",
      }),
    /'\?' must be percent-encoded/,
  );
  // msf 以外は空
  assert.deepStrictEqual(catalogVariablesFromFragment({ type: "loc", value: "room--v&a=b" }), {});
});

test("planTrackSwitch: keyframeSpacing から切替先の開始 Group を決める (§6.3.2)", () => {
  // S=30、T=15、位置 (10, 0) → 切替先は Group 20
  assert.deepStrictEqual(
    planTrackSwitch(
      { name: "low", keyframeSpacing: 30 },
      { name: "high", keyframeSpacing: 15 },
      {
        groupId: 10n,
        objectId: 0n,
      },
    ),
    { startGroupId: 20n },
  );
  // keyframeSpacing が無ければ切替できない
  assert.throws(
    () =>
      planTrackSwitch(
        { name: "low" },
        { name: "high", keyframeSpacing: 15 },
        { groupId: 0n, objectId: 0n },
      ),
    /keyframeSpacing is required on both tracks per §4\.3/,
  );
  // 切替点でない位置
  assert.throws(
    () =>
      planTrackSwitch(
        { name: "low", keyframeSpacing: 30 },
        { name: "high", keyframeSpacing: 15 },
        { groupId: 10n, objectId: 7n },
      ),
    /not a valid switch point per §6\.3\.2/,
  );
});

// =============================================================================
// Media Timeline
// =============================================================================

test("Media Timeline: 空配列の round-trip", () => {
  const entries: MediaTimelineEntry[] = [];
  const encoded = encodeMediaTimeline(entries);
  const decoded = decodeMediaTimeline(encoded);
  assert.deepStrictEqual(decoded, entries);
});

test("Media Timeline: 通常の round-trip (gzip 撤廃後)", () => {
  // draft-02 では options.gzip は撤廃され、無圧縮 JSON のみ
  const entries: MediaTimelineEntry[] = [
    [0, [0n, 0n], 1759924158381],
    [2002, [1n, 0n], 1759924160383],
  ];
  const encoded = encodeMediaTimeline(entries);
  const decoded = decodeMediaTimeline(encoded);
  // 先頭バイトが gzip magic (0x1f 0x8b) ではなく JSON `[` (0x5b) であることを確認
  assert.strictEqual(encoded[0], 0x5b);
  assert.deepStrictEqual(decoded, entries);
});

test("Media Timeline: 不正な形式は throw", () => {
  const invalid = new TextEncoder().encode('{"not": "an array"}');
  assert.throws(() => decodeMediaTimeline(invalid), /invalid media timeline format/);
});

// =============================================================================
// Event Timeline
// =============================================================================

test("Event Timeline は不正な UTF-8 を置換文字として受理しない (RFC 8259 §8.1)", () => {
  const utf8 = new TextEncoder();
  const prefix = utf8.encode('[{"T":0,"data":"');
  const suffix = utf8.encode('"}]');
  const invalid = new Uint8Array([...prefix, 0xff, ...suffix]);
  const valid = new Uint8Array([...prefix, 0xef, 0xbf, 0xbd, ...suffix]);

  // 無効なバイトを U+FFFD に置き換えると、送信側が明示した文字と区別できなくなる。
  assert.throws(() => decodeEventTimeline(invalid), /UTF-8/);
  assert.deepEqual(decodeEventTimeline(valid), [{ T: 0, data: "\uFFFD" }]);
});

test("Event Timeline: 空配列の round-trip", () => {
  const entries: EventTimelineEntry[] = [];
  const encoded = encodeEventTimeline(entries);
  const decoded = decodeEventTimeline(encoded);
  assert.deepStrictEqual(decoded, entries);
});

test("Event Timeline: data 欠落は throw (§8.2)", () => {
  const invalid = new TextEncoder().encode('[{"T": 123}]');
  assert.throws(() => decodeEventTimeline(invalid), /invalid event timeline entry/);
});

test("Event Timeline: T/L/M の複数指定は throw (§8.2)", () => {
  const invalid = new TextEncoder().encode('[{"T": 1, "M": 2, "data": "x"}]');
  assert.throws(() => decodeEventTimeline(invalid), /invalid event timeline entry/);
});

test("Event Timeline: 大文字 T/L/M の payload を encode / decode する (§8.2)", () => {
  const entries: EventTimelineEntry[] = [
    { T: 1720367991000, data: { text: "hello" } },
    { L: [12n, 3n], data: { text: "linked" } },
    { M: 2002, data: { text: "media" } },
  ];
  const decoded = decodeEventTimeline(encodeEventTimeline(entries));
  assert.deepStrictEqual(decoded, entries);
});

test("Event Timeline: draft-01 の小文字 t/l/m は reject する (§8.2)", () => {
  // draft-01 との互換性は維持しない
  for (const json of [
    '[{"t": 1, "data": "x"}]',
    '[{"l": [0, 0], "data": "x"}]',
    '[{"m": 1, "data": "x"}]',
  ]) {
    assert.throws(
      () => decodeEventTimeline(new TextEncoder().encode(json)),
      /invalid event timeline entry/,
    );
  }
});

test("Event Timeline: MSF_EVENT_TIMELINE_HEADER を Track property から解決する (§8.1 / §12.3.1)", () => {
  const header = new TextEncoder().encode('{"crs":"WGS84"}');
  const wire = encodeProperties([{ id: MSFPropertyId.MSF_EVENT_TIMELINE_HEADER, data: header }]);
  // 0x7B は Track scope のみなので、Track Properties として decode する
  const trackProperties = decodeProperties(wire, "track");
  assert.deepStrictEqual(resolveEventTimelineHeader(trackProperties), header);
});

test("Event Timeline: MSF_EVENT_TIMELINE_HEADER が無ければ undefined を返す (§8.1)", () => {
  assert.isUndefined(resolveEventTimelineHeader([]));
});

test("Event Timeline: MSF_EVENT_TIMELINE_HEADER を Object property で受けると scope 違反で reject する (§8.1)", () => {
  const wire = encodeProperties([
    { id: MSFPropertyId.MSF_EVENT_TIMELINE_HEADER, data: new Uint8Array([1]) },
  ]);
  assert.throws(() => decodeProperties(wire, "object"));
});

// =============================================================================
// createCatalog / createCompleteCatalog / helper
// =============================================================================

test("createCatalog: version は draft-02 になる", () => {
  const catalog = createCatalog([{ name: "v", packaging: "loc", isLive: true }]);
  assert.strictEqual(catalog.version, "draft-02");
});

test("createCatalog: isComplete=false は無視する (§5.1.3)", () => {
  const catalog = createCatalog([], { isComplete: false as unknown as true });
  assert.isUndefined(catalog.isComplete);
});

// 生成の時点で track 単位の MUST を検証する。encode と同じ関数を使うため、組み立てた
// Catalog を送るまでの間に不正な状態を持ち回らない。
test("createCatalog: track 単位の MUST 違反を reject する", () => {
  // §5.2.19: role=video は codec が MUST
  assert.throws(
    () =>
      createCatalog([
        { name: "v", packaging: "loc", isLive: true, role: "video", bitrate: 1_000_000 },
      ]),
    /video track must include codec per §5\.2\.19/,
  );

  // §5.2.3: tracks と options.publishTracks をまたぐ (name, namespace) の重複
  assert.throws(
    () =>
      createCatalog([{ name: "log", packaging: "loc", isLive: true }], {
        publishTracks: [{ name: "log", packaging: "moqlog", role: "log", isLive: true }],
      }),
    /duplicate track name 'log' under namespace \(no namespace\) in publishTracks per §5\.2\.3/,
  );

  // §5.2.14: initRef の参照切れ
  assert.throws(
    () =>
      createCatalog([{ name: "v", packaging: "loc", isLive: true, initRef: "missing" }], {
        initDataList: [{ id: "init-1", type: "inline", data: "AQID" }],
      }),
    /track 'v' has initRef 'missing' not present in initDataList per §5\.2\.14/,
  );
});

// 検証は track を組み替えず、渡された配列をそのまま Catalog に載せる (呼び出し側が保持して
// いる配列と identity が変わると思わぬ共有のずれを生む)。
test("createCatalog: 検証を通った tracks をそのまま保持する", () => {
  const tracks: CatalogTrack[] = [
    { name: "raw", packaging: "loc", isLive: true },
    {
      name: "v",
      packaging: "loc",
      isLive: true,
      role: "video",
      codec: "vp8",
      bitrate: 1_000_000,
      // §5.2.4.1 Table 6: loc + role video は framerate も MUST
      framerate: 30,
    },
  ];
  const catalog = createCatalog(tracks);
  assert.strictEqual(catalog.tracks, tracks);
});

// 非有限数は wire では null になり §5.2 の number MUST を満たさないため、生成の時点でも
// decode と同じ文言で拒否する。
test("createCatalog: 非有限数のフィールドを reject する", () => {
  assert.throws(
    () => createCatalog([{ name: "v", packaging: "loc", isLive: true, bitrate: Number.NaN }]),
    /bitrate must be a finite number per §5\.2\.23, got NaN/,
  );
});

// template の Location は内部表現で bigint を持つ。JSON 安全範囲外の値は encode 時に
// number へ落とせず「自分の出力を自分で decode できない」ペアになるため、生成の時点で拒否する。
test("createCatalog: template の Location が JSON 安全範囲外なら reject する (§7.4.1)", () => {
  assert.throws(
    () =>
      createCatalog([
        {
          name: "vod",
          packaging: "loc",
          isLive: false,
          template: [0, 2002, [BigInt(Number.MAX_SAFE_INTEGER) + 1n, 0n], [0n, 0n], 0, 0],
        },
      ]),
    /template startLocation\[0\] exceeds JSON safe integer range/,
  );

  assert.throws(
    () =>
      createCatalog([
        {
          name: "vod",
          packaging: "loc",
          isLive: false,
          template: [0, 2002, [-1n, 0n], [0n, 0n], 0, 0],
        },
      ]),
    /template startLocation\[0\] must be non-negative/,
  );
});

test("createCompleteCatalog: isComplete=true の Catalog を生成する", () => {
  const catalog = createCompleteCatalog();
  assert.strictEqual(catalog.version, "draft-02");
  assert.deepStrictEqual(catalog.tracks, []);
  assert.strictEqual(catalog.isComplete, true);
});

test("CATALOG_TRACK_NAME: 定数が catalog", () => {
  assert.strictEqual(CATALOG_TRACK_NAME, "catalog");
});

test("getVideoTracks/getAudioTracks: role でフィルタする", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [
      { name: "v1", packaging: "loc", isLive: true, role: "video" },
      { name: "a1", packaging: "loc", isLive: true, role: "audio" },
      { name: "v2", packaging: "loc", isLive: true, role: "video" },
    ],
  };
  assert.strictEqual(getVideoTracks(catalog).length, 2);
  assert.strictEqual(getAudioTracks(catalog).length, 1);
});

test("getTrackByName: 名前一致で返す", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true }],
  };
  assert.strictEqual(getTrackByName(catalog, "v")?.name, "v");
  assert.isUndefined(getTrackByName(catalog, "x"));
});

test("getTracksByAltGroup / getTracksByRenderGroup: グループ番号でフィルタする", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [
      { name: "hd", packaging: "loc", isLive: true, altGroup: 1, renderGroup: 10 },
      { name: "sd", packaging: "loc", isLive: true, altGroup: 1, renderGroup: 10 },
      { name: "audio", packaging: "loc", isLive: true, altGroup: 2, renderGroup: 10 },
    ],
  };
  assert.strictEqual(getTracksByAltGroup(catalog, 1).length, 2);
  assert.strictEqual(getTracksByRenderGroup(catalog, 10).length, 3);
});

// =============================================================================
// targetLatency の解決 (§5.2.9)
// =============================================================================

/** targetLatency の解決のテストで使うライブのトラックを作る */
function targetLatencyTrack(
  options: {
    targetLatency?: number;
    renderGroup?: number;
    altGroup?: number;
    isLive?: boolean;
  } = {},
): CatalogTrack {
  const track: CatalogTrack = { name: "track", packaging: "loc", isLive: options.isLive ?? true };
  if (options.targetLatency !== undefined) track.targetLatency = options.targetLatency;
  if (options.renderGroup !== undefined) track.renderGroup = options.renderGroup;
  if (options.altGroup !== undefined) track.altGroup = options.altGroup;
  return track;
}

test("effectiveTargetLatencyMs: isLive が false のトラックの宣言は無視する (§5.2.9 の MUST)", () => {
  // §5.2.9: isLive が false の track の targetLatency は無視する MUST
  assert.isNull(
    effectiveTargetLatencyMs(targetLatencyTrack({ targetLatency: 100, isLive: false })),
  );
  // 未解決 (トラックが無い) ときも使える値は無い
  assert.isNull(effectiveTargetLatencyMs(null));
  // ライブのトラックは宣言した値をそのまま使う
  assert.strictEqual(effectiveTargetLatencyMs(targetLatencyTrack({ targetLatency: 100 })), 100);
  // 宣言が無いときは null を返し、購読側が遅延を選ぶ (§5.2.9 の MAY)
  assert.isNull(effectiveTargetLatencyMs(targetLatencyTrack()));
});

test("resolveSharedTargetLatencyMs: 両方に無いときは null を返し、共有する値を作らない (§5.2.9)", () => {
  // どちらも宣言していないときは、揺らぎから求めた再生の遅れだけを使うフォールバックになる
  assert.deepEqual(resolveSharedTargetLatencyMs(targetLatencyTrack(), targetLatencyTrack()), {
    value: null,
    conflict: false,
  });
  // どちらも解決できていない (購読していない、catalog から引けない) ときも同じ
  assert.deepEqual(resolveSharedTargetLatencyMs(null, null), { value: null, conflict: false });
});

test("resolveSharedTargetLatencyMs: 片方にだけあるときはその値を使い、通知しない (§5.2.9)", () => {
  const audio = targetLatencyTrack({ targetLatency: 100, renderGroup: 1 });
  const video = targetLatencyTrack({ renderGroup: 1 });
  // 宣言が無い側は遅延を選んでよい (MAY) ため、宣言がある側の値に揃える
  assert.deepEqual(resolveSharedTargetLatencyMs(audio, video), { value: 100, conflict: false });
  assert.deepEqual(resolveSharedTargetLatencyMs(video, audio), { value: 100, conflict: false });
  // 解決できていないトラック (null) を渡したときも同じ
  assert.deepEqual(resolveSharedTargetLatencyMs(audio, null), { value: 100, conflict: false });
  assert.deepEqual(resolveSharedTargetLatencyMs(null, audio), { value: 100, conflict: false });
});

test("resolveSharedTargetLatencyMs: 両方にあって同じときはその値を使い、通知しない (§5.2.9)", () => {
  const audio = targetLatencyTrack({ targetLatency: 100, renderGroup: 1 });
  const video = targetLatencyTrack({ targetLatency: 100, renderGroup: 1 });
  assert.deepEqual(resolveSharedTargetLatencyMs(audio, video), { value: 100, conflict: false });
  // 0 ms は未指定ではなく有効な値であり、同じ値として扱う
  assert.deepEqual(
    resolveSharedTargetLatencyMs(
      targetLatencyTrack({ targetLatency: 0 }),
      targetLatencyTrack({ targetLatency: 0 }),
    ),
    { value: 0, conflict: false },
  );
});

test("resolveSharedTargetLatencyMs: 同じ render group で値が異なるときは大きい方を使い、通知する (§5.2.9 の MUST)", () => {
  // §5.2.9: 同じ render group の track は同じ targetLatency でなければならない MUST
  const audio = targetLatencyTrack({ targetLatency: 100, renderGroup: 1 });
  const video = targetLatencyTrack({ targetLatency: 200, renderGroup: 1 });
  assert.deepEqual(resolveSharedTargetLatencyMs(audio, video), { value: 200, conflict: true });
  // 音声と映像を入れ替えても大きい方を使う (小さい方の要求より早く出さない)
  assert.deepEqual(resolveSharedTargetLatencyMs(video, audio), { value: 200, conflict: true });
});

test("resolveSharedTargetLatencyMs: 同じ alternate group で値が異なるときは大きい方を使い、通知する (§5.2.9 の MUST)", () => {
  // §5.2.9 の MUST は同じ alternate group の track にも掛かる (ABR の切り替え先)
  const audio = targetLatencyTrack({ targetLatency: 150, altGroup: 2 });
  const video = targetLatencyTrack({ targetLatency: 50, altGroup: 2 });
  assert.deepEqual(resolveSharedTargetLatencyMs(audio, video), { value: 150, conflict: true });
  assert.deepEqual(resolveSharedTargetLatencyMs(video, audio), { value: 150, conflict: true });
});

test("resolveSharedTargetLatencyMs: group が無いか異なるときは大きい方を使い、通知しない (§5.2.9)", () => {
  // group が無い track 同士は仕様に反しないため通知しない
  assert.deepEqual(
    resolveSharedTargetLatencyMs(
      targetLatencyTrack({ targetLatency: 100 }),
      targetLatencyTrack({ targetLatency: 300 }),
    ),
    { value: 300, conflict: false },
  );
  // render group も alternate group も異なるときも通知しない
  assert.deepEqual(
    resolveSharedTargetLatencyMs(
      targetLatencyTrack({ targetLatency: 100, renderGroup: 1, altGroup: 1 }),
      targetLatencyTrack({ targetLatency: 300, renderGroup: 2, altGroup: 2 }),
    ),
    { value: 300, conflict: false },
  );
  // 片方だけが group を持つときも仕様に反しないため通知しない
  assert.deepEqual(
    resolveSharedTargetLatencyMs(
      targetLatencyTrack({ targetLatency: 100, renderGroup: 1 }),
      targetLatencyTrack({ targetLatency: 300 }),
    ),
    { value: 300, conflict: false },
  );
});

test("resolveSharedTargetLatencyMs: isLive が false のトラックの値は無視する (§5.2.9 の MUST)", () => {
  const live = targetLatencyTrack({ targetLatency: 200, renderGroup: 1 });
  const notLive = targetLatencyTrack({ targetLatency: 100, renderGroup: 1, isLive: false });
  // isLive が false の側の値は使わないため、値の差は無く通知も要らない
  assert.deepEqual(resolveSharedTargetLatencyMs(notLive, live), { value: 200, conflict: false });
  assert.deepEqual(resolveSharedTargetLatencyMs(live, notLive), { value: 200, conflict: false });
  // どちらも isLive が false のときは共有する値が無く、フォールバックになる
  assert.deepEqual(resolveSharedTargetLatencyMs(notLive, notLive), {
    value: null,
    conflict: false,
  });
});

// =============================================================================
// Group 番号付け
// =============================================================================

test("createInitialGroupId: Unix ms ベースの bigint を返す (§6.1)", () => {
  const before = BigInt(Date.now());
  const id = createInitialGroupId();
  const after = BigInt(Date.now());
  assert.isTrue(id >= before);
  assert.isTrue(id <= after);
});

// =============================================================================
// ABR トラック選択
// =============================================================================

test("selectTrackByMaxBitrate: 最大ビットレートを選択", () => {
  const tracks: CatalogTrack[] = [
    { name: "hd", packaging: "loc", isLive: true, bitrate: 5_000_000 },
    { name: "sd", packaging: "loc", isLive: true, bitrate: 1_000_000 },
  ];
  assert.strictEqual(selectTrackByMaxBitrate(tracks, 2_000_000)?.name, "sd");
});

test("selectTrackByMaxResolution: 指定解像度以下で最大を選択", () => {
  const tracks: CatalogTrack[] = [
    { name: "4k", packaging: "loc", isLive: true, width: 3840, height: 2160 },
    { name: "hd", packaging: "loc", isLive: true, width: 1920, height: 1080 },
  ];
  assert.strictEqual(selectTrackByMaxResolution(tracks, 1920, 1080)?.name, "hd");
});

test("selectHighestBitrateTrack / selectLowestBitrateTrack: altGroup 内で選択", () => {
  const catalog: Catalog = {
    version: "draft-02",
    tracks: [
      { name: "hd", packaging: "loc", isLive: true, altGroup: 1, bitrate: 5_000_000 },
      { name: "sd", packaging: "loc", isLive: true, altGroup: 1, bitrate: 1_000_000 },
    ],
  };
  assert.strictEqual(selectHighestBitrateTrack(catalog, 1)?.name, "hd");
  assert.strictEqual(selectLowestBitrateTrack(catalog, 1)?.name, "sd");
});

// =============================================================================
// MSF URI Fragment reserved key helpers (§11.1.1)
// =============================================================================

// --- getWallclockRanges ---

test("getWallclockRanges: 仕様例 start-end", () => {
  const params: Array<readonly [string, string]> = [["wallclock-range", "100-200"]];
  const result = getWallclockRanges(params);
  assert.deepEqual(result, [{ start: 100, end: 200 }]);
});

test("getWallclockRanges: start のみ（open range）", () => {
  const params: Array<readonly [string, string]> = [["wallclock-range", "500"]];
  const result = getWallclockRanges(params);
  assert.deepEqual(result, [{ start: 500 }]);
});

test("getWallclockRanges: 複数エントリは union", () => {
  const params: Array<readonly [string, string]> = [
    ["wallclock-range", "100-200"],
    ["wallclock-range", "300-400"],
  ];
  const result = getWallclockRanges(params);
  assert.deepEqual(result, [
    { start: 100, end: 200 },
    { start: 300, end: 400 },
  ]);
});

test("getWallclockRanges: 不正値はスキップ", () => {
  const params: Array<readonly [string, string]> = [
    ["wallclock-range", "abc"],
    ["wallclock-range", "-200"],
    ["wallclock-range", ""],
    ["wallclock-range", "100-200"],
  ];
  const result = getWallclockRanges(params);
  assert.deepEqual(result, [{ start: 100, end: 200 }]);
});

test("getWallclockRanges: 該当なしは空配列", () => {
  const params: Array<readonly [string, string]> = [["connection", "wt"]];
  assert.deepEqual(getWallclockRanges(params), []);
});

// --- getMediatimeRanges ---

test("getMediatimeRanges: 仕様例 start-end", () => {
  const params: Array<readonly [string, string]> = [["mediatime-range", "0-5000"]];
  const result = getMediatimeRanges(params);
  assert.deepEqual(result, [{ start: 0, end: 5000 }]);
});

test("getMediatimeRanges: 不正値はスキップ", () => {
  const params: Array<readonly [string, string]> = [
    ["mediatime-range", "-100"],
    ["mediatime-range", "1000"],
  ];
  const result = getMediatimeRanges(params);
  assert.deepEqual(result, [{ start: 1000 }]);
});

// --- getLocationRanges ---

test("getLocationRanges: 仕様例 Group.Object-Group.Object", () => {
  const params: Array<readonly [string, string]> = [["location-range", "34.0-2145.16"]];
  const result = getLocationRanges(params);
  assert.deepEqual(result, [
    { start: { groupId: 34n, objectId: 0n }, end: { groupId: 2145n, objectId: 16n } },
  ]);
});

test("getLocationRanges: 仕様例 Group.Object（end なし）", () => {
  const params: Array<readonly [string, string]> = [["location-range", "16.24"]];
  const result = getLocationRanges(params);
  assert.deepEqual(result, [{ start: { groupId: 16n, objectId: 24n } }]);
});

test("getLocationRanges: 仕様例 Group-Group（objectId なし）", () => {
  const params: Array<readonly [string, string]> = [["location-range", "16-24"]];
  const result = getLocationRanges(params);
  assert.deepEqual(result, [{ start: { groupId: 16n }, end: { groupId: 24n } }]);
});

test("getLocationRanges: ドット過多はスキップ", () => {
  const params: Array<readonly [string, string]> = [["location-range", "1.2.3"]];
  assert.deepEqual(getLocationRanges(params), []);
});

test("getLocationRanges: 末尾ドットはスキップ", () => {
  const params: Array<readonly [string, string]> = [["location-range", "1."]];
  assert.deepEqual(getLocationRanges(params), []);
});

test("getLocationRanges: 有効/不正混在で有効分だけ返る", () => {
  const params: Array<readonly [string, string]> = [
    ["location-range", "1.2.3"],
    ["location-range", "10.5-20.8"],
    ["location-range", ""],
  ];
  const result = getLocationRanges(params);
  assert.deepEqual(result, [
    { start: { groupId: 10n, objectId: 5n }, end: { groupId: 20n, objectId: 8n } },
  ]);
});

test("getLocationRanges: start 省略形はスキップ", () => {
  const params: Array<readonly [string, string]> = [["location-range", "-100.5"]];
  assert.deepEqual(getLocationRanges(params), []);
});

// --- getCatParameter ---

test("getCatParameter: 最初の cat を返す (§11.1.1)", () => {
  const params: Array<readonly [string, string]> = [
    ["cat", "dG9rZW4x"],
    ["cat", "dG9rZW4y"],
  ];
  assert.strictEqual(getCatParameter(params), "dG9rZW4x");
});

test("getCatParameter: 該当なしは undefined", () => {
  const params: Array<readonly [string, string]> = [["connection", "wt"]];
  assert.isUndefined(getCatParameter(params));
});

test("getCatParameter: draft-01 の c4m は返さない (§11.1.1)", () => {
  // draft-02 で予約パラメータは cat に改名され、draft-01 との互換性は維持しない
  const params: Array<readonly [string, string]> = [["c4m", "dG9rZW4x"]];
  assert.isUndefined(getCatParameter(params));
});

test("getCatParameter: 空文字列もそのまま返す（検証しない）", () => {
  const params: Array<readonly [string, string]> = [["cat", ""]];
  assert.strictEqual(getCatParameter(params), "");
});

// =============================================================================
// catalog の track に載せる Authorization Info (draft-ietf-moq-msf-02 §5.2.42)
// =============================================================================

// CAT の Token Type (draft-ietf-moq-c4m-02 §8.2 Table 4)
const CAT_TOKEN_TYPE = 1n;
const TOKEN_VALUE = new Uint8Array([0xd2, 0x84, 0x43]);

/**
 * §5.2.42: authInfo は track の認可が必要なことを視聴側に示す。SETUP の Authorization Token が
 * C4M のトークン (CAT) のときだけ、CAT のスキーム名 `cat` と、§11.1.1 の予約パラメータ `cat` を
 * 指す変数参照を返す。トークンそのものは返さない (catalog はすべての視聴者に届くため)
 */
test("catalogAuthInfoForSetupToken: CAT の USE_VALUE と REGISTER だけが authInfo を持つ", () => {
  const useValue = catalogAuthInfoForSetupToken({
    aliasType: AuthorizationTokenAliasType.USE_VALUE,
    tokenType: CAT_TOKEN_TYPE,
    tokenValue: TOKEN_VALUE,
  });
  assert.deepEqual(useValue, { cat: "%cat%" });

  const register = catalogAuthInfoForSetupToken({
    aliasType: AuthorizationTokenAliasType.REGISTER,
    tokenAlias: 0n,
    tokenType: CAT_TOKEN_TYPE,
    tokenValue: TOKEN_VALUE,
  });
  assert.deepEqual(register, { cat: "%cat%" });

  // CAT 以外の Token Type (0 は out-of-band) は authInfo を持たない
  assert.isUndefined(
    catalogAuthInfoForSetupToken({
      aliasType: AuthorizationTokenAliasType.USE_VALUE,
      tokenType: 0n,
      tokenValue: TOKEN_VALUE,
    }),
  );
  // DELETE / USE_ALIAS は Token Type を持たないため判定できない
  assert.isUndefined(
    catalogAuthInfoForSetupToken({ aliasType: AuthorizationTokenAliasType.DELETE, tokenAlias: 0n }),
  );
  assert.isUndefined(
    catalogAuthInfoForSetupToken({
      aliasType: AuthorizationTokenAliasType.USE_ALIAS,
      tokenAlias: 0n,
    }),
  );
  // トークンが無ければ authInfo を持たない
  assert.isUndefined(catalogAuthInfoForSetupToken(undefined));
});

/**
 * 配信が書いた authInfo が視聴側で読め、fragment の `cat` で置換できることを確かめる。
 *
 * - §5.2.42: authInfo は Track Object の Object であり、decodeCatalogMessage が保持する
 * - §5.4 / §5.2.43: 変数参照 `%cat%` は、catalog を得た URI の fragment の `cat` の値で
 *   置換できる。§5.4.1 は変数の値に英数字 / `-` / `_` / `+` / `/` / `=` / `.` / `@` を
 *   許すため、`-` と `_` を含むパディング無しの base64url の値でも置換できる
 * - 仕様の節番号と要件は将来の版で変わり得る
 */
test("catalogAuthInfoForSetupToken: 書いた authInfo が読め、fragment の cat で置換できる", () => {
  const authInfo = catalogAuthInfoForSetupToken({
    aliasType: AuthorizationTokenAliasType.USE_VALUE,
    tokenType: CAT_TOKEN_TYPE,
    tokenValue: TOKEN_VALUE,
  });
  if (authInfo === undefined) {
    throw new Error("CAT の authInfo が得られなかった");
  }
  const catalog = createCatalog([
    {
      name: "video",
      packaging: "loc",
      isLive: true,
      role: "video",
      codec: "vp8",
      bitrate: 1000,
      // §5.2.4.1 Table 6: loc + role video は framerate も MUST
      framerate: 30,
      authInfo,
    },
  ]);

  const decoded = decodeCatalogMessage(encodeCatalog(catalog));
  if (!("version" in decoded)) {
    throw new Error("full catalog を期待したが delta update だった");
  }
  assert.deepEqual(decoded.tracks[0].authInfo, { cat: "%cat%" });

  // パディング無しの base64url は - と _ を含みうる
  const cat = "0oRD-_ab";
  const variables = catalogVariablesFromFragment({
    type: "msf",
    value: `room--catalog&cat=${cat}`,
  });
  assert.deepStrictEqual(variables, { cat });
  const resolved = resolveCatalogVariables(decoded, variables);
  assert.deepEqual(resolved.tracks[0].authInfo, { cat });
});

// --- createC4mAuthorizationToken / resolveMsfAuthorizationToken ---
// draft-ietf-moq-msf-02 §11.1.1 (cat) / §11.5.3 (Presenting Authorization)
// draft-ietf-moq-c4m-02 §8.2 Table 4 (Token Type 0x01 = CAT)
// draft-ietf-moq-transport-23 §9.1.4 (AUTHORIZATION TOKEN Setup Option) / §8.9 (Token 構造)

test("createC4mAuthorizationToken: 標準 Base64 を USE_VALUE / Token Type 1 (CAT) にする", () => {
  // "AQID" は [0x01, 0x02, 0x03] の標準 Base64 (パディング不要)
  const token = createC4mAuthorizationToken("AQID");

  assert.isDefined(token);
  // draft-ietf-moq-transport-23 §8.9: SETUP では DELETE / USE_ALIAS を送れないため USE_VALUE
  assert.strictEqual(token?.aliasType, AuthorizationTokenAliasType.USE_VALUE);
  // draft-ietf-moq-c4m-02 §8.2 Table 4: 0x01 は CAT
  assert.strictEqual(token?.tokenType, 1n);
  assert.deepEqual(token?.tokenValue, new Uint8Array([0x01, 0x02, 0x03]));
});

test("createC4mAuthorizationToken: base64url (パディング無し) を復号する", () => {
  // "3q2-7w" は [0xde, 0xad, 0xbe, 0xef] の base64url
  // (C4M 02 付録 A.3 の cose_b64 と同じパディング無しの形式)
  const token = createC4mAuthorizationToken("3q2-7w");

  assert.isDefined(token);
  assert.deepEqual(token?.tokenValue, new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
});

test("createC4mAuthorizationToken: base64url の - と _ を復号する", () => {
  // "----" は [0xfb, 0xef, 0xbe]、"__8" は [0xff, 0xff] の base64url
  assert.deepEqual(
    createC4mAuthorizationToken("----")?.tokenValue,
    new Uint8Array([0xfb, 0xef, 0xbe]),
  );
  assert.deepEqual(createC4mAuthorizationToken("__8")?.tokenValue, new Uint8Array([0xff, 0xff]));
});

test("createC4mAuthorizationToken: 標準 Base64 の + / とパディングを復号する", () => {
  // "//8=" は [0xff, 0xff] の標準 Base64 (パディング付き)
  assert.deepEqual(createC4mAuthorizationToken("//8=")?.tokenValue, new Uint8Array([0xff, 0xff]));
});

test("createC4mAuthorizationToken: Base64 として復号できない値は undefined", () => {
  // 値が空の cat= はトークンを運んでいない
  assert.isUndefined(createC4mAuthorizationToken(""));
  assert.isUndefined(createC4mAuthorizationToken("not base64!!"));
  // 端数のビットが 0 でない非正規な Base64 も拒否する (RFC 4648 Section 3.5)
  assert.isUndefined(createC4mAuthorizationToken("QUF="));
});

test("resolveMsfAuthorizationToken: msf fragment の cat を Authorization Token にする", () => {
  const token = resolveMsfAuthorizationToken({
    type: "msf",
    value: "room-123--catalog&cat=AQID",
  });

  assert.isDefined(token);
  assert.strictEqual(token?.aliasType, AuthorizationTokenAliasType.USE_VALUE);
  assert.strictEqual(token?.tokenType, 1n);
  assert.deepEqual(token?.tokenValue, new Uint8Array([0x01, 0x02, 0x03]));
});

test("resolveMsfAuthorizationToken: cat 以外のパラメータが並んでいても cat を使う", () => {
  // connection=wt は transport 選択、location-range は subclip の指定であり、cat と共存する
  const token = resolveMsfAuthorizationToken({
    type: "msf",
    value: "room-123--catalog&connection=wt&cat=AQID&location-range=34-64",
  });

  assert.deepEqual(token?.tokenValue, new Uint8Array([0x01, 0x02, 0x03]));
});

test("resolveMsfAuthorizationToken: 複数の cat は最初の値を使う", () => {
  // msf は cat の複数指定を規定していないため、最初の値を使う
  const token = resolveMsfAuthorizationToken({
    type: "msf",
    value: "room-123--catalog&cat=AQID&cat=BAUG",
  });

  assert.deepEqual(token?.tokenValue, new Uint8Array([0x01, 0x02, 0x03]));
});

test("resolveMsfAuthorizationToken: fragment なし / msf 以外 / cat なしは undefined", () => {
  assert.isUndefined(resolveMsfAuthorizationToken(null));
  // fragment type identifier が msf でない場合は cat を探さない
  assert.isUndefined(resolveMsfAuthorizationToken({ type: "loc", value: "room--video&cat=AQID" }));
  assert.isUndefined(resolveMsfAuthorizationToken({ type: "msf", value: "room-123--catalog" }));
  assert.isUndefined(
    resolveMsfAuthorizationToken({ type: "msf", value: "room-123--catalog&connection=wt" }),
  );
});

test("resolveMsfAuthorizationToken: 復号できない cat は throw し、値とメッセージに残さない", () => {
  let thrown: Error | undefined;
  try {
    // 空白と ! を含む値は Base64 として復号できない
    resolveMsfAuthorizationToken({
      type: "msf",
      value: "room-123--catalog&cat=not base64!!",
    });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
  assert.strictEqual(
    thrown?.message,
    "msf fragment cat must be a Base64 encoded C4M token (draft-ietf-moq-msf-02 Section 11.1.1)",
  );
  // 認可トークンの値はエラーメッセージへ出さない
  assert.isFalse(thrown?.message.includes("not base64!!"));
});

test("resolveMsfAuthorizationToken: 値が空の cat= は throw する", () => {
  // cat= はトークンを運んでいないため、空の Token Value を送らずに接続前でエラーにする
  let thrown: Error | undefined;
  try {
    resolveMsfAuthorizationToken({ type: "msf", value: "room-123--catalog&cat=" });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  }

  assert.isDefined(thrown);
});

// §13.5: 置換後の catalog は置換後の値で検証する MUST。role / codec を条件にする
// 条件付き MUST は、置換前は変数のままで判定できないため decode を素通りする。
test("resolveCatalogVariables: 置換で role=video になった track に codec / bitrate を要求する (§13.5)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, role: "%r%" }],
  } as unknown as Catalog;
  assert.throws(
    () => resolveCatalogVariables(catalog, { r: "video" }),
    /invalid track 'v': video track must include codec per §5\.2\.19/,
  );
});

test("resolveCatalogVariables: 置換で audio codec になった track に samplerate / channelConfig を要求する (§13.5)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "a", packaging: "loc", isLive: true, codec: "%c%" }],
  } as unknown as Catalog;
  assert.throws(
    () => resolveCatalogVariables(catalog, { c: "opus" }),
    /invalid track 'a': audio track must include samplerate per §5\.2\.29/,
  );
});

test("resolveCatalogVariables: 置換で生じる Full Track Name の重複を拒否する (§13.5 / §5.2.3)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [
      { name: "%n%", packaging: "loc", isLive: true },
      { name: "same", packaging: "loc", isLive: true },
    ],
  } as unknown as Catalog;
  assert.throws(
    () => resolveCatalogVariables(catalog, { n: "same" }),
    /duplicate track name 'same' under namespace \(no namespace\) in tracks per §5\.2\.3/,
  );
});

test("resolveCatalogVariables: 置換で生じる initDataList の id 重複を拒否する (§13.5 / §5.1.7)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true }],
    initDataList: [
      { id: "%a%", type: "inline", data: "AAAA" },
      { id: "x", type: "inline", data: "BBBB" },
    ],
  } as unknown as Catalog;
  assert.throws(
    () => resolveCatalogVariables(catalog, { a: "x" }),
    /duplicate initDataList id 'x', ids must be unique within the catalog per §5\.1\.7/,
  );
});

// 0857: 型を迂回した入力でも TypeError ではなく plain Error で拒否する。
test("resolveCatalogVariables: initDataList の id が数値でも plain Error で拒否する (§5.1.7)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true }],
    initDataList: [{ id: 123, type: "inline", data: "AAAA" }],
  } as unknown as Catalog;
  assert.throws(
    () => resolveCatalogVariables(catalog, {}),
    /invalid initDataList entry at index 0: id must be a string per §5\.1\.7, got number/,
  );
});

test("resolveCatalogVariables: tracks の要素が null でも plain Error で拒否する (§5.1.4)", () => {
  const catalog = { version: "draft-02", tracks: [null] } as unknown as Catalog;
  assert.throws(
    () => resolveCatalogVariables(catalog, {}),
    /invalid track: expected object, got null/,
  );
});

// 0856: applyCatalogDelta は変数置換を行わない。delta が %init% を持ち込んでも合成後の
// Catalog に残り、resolveCatalogVariables を通した時点で参照切れが検出される (§13.5)。
test("applyCatalogDelta: delta の %init% は解決せず、resolveCatalogVariables が参照切れを検出する (§5.3 / §13.5)", () => {
  const base: Catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true }],
    initDataList: [{ id: "init1", type: "inline", data: "AAAA" }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1,
    operations: [
      {
        type: "add",
        tracks: [{ name: "a", packaging: "loc", isLive: true, initRef: "%init%" }],
      },
    ],
  };
  const merged = applyCatalogDelta(base, delta);
  // delta 適用だけでは未解決のまま残る
  assert.strictEqual(merged.tracks[1]?.initRef, "%init%");
  // 置換すると参照切れとして拒否される
  assert.throws(
    () => resolveCatalogVariables(merged, { init: "missing" }),
    /initRef 'missing' not present in initDataList per §5\.2\.14/,
  );
  // 有効な値なら解決できる
  const resolved = resolveCatalogVariables(merged, { init: "init1" });
  assert.strictEqual(resolved.tracks[1]?.initRef, "init1");
});

// §13.7: 展開後のサイズを制限する MUST。上限を超える payload は展開結果を返さない。
test("decompressGzip: 展開後のサイズ上限を超えたら拒否する (§13.7)", async () => {
  const data = new Uint8Array(4096);
  const compressed = await compressGzip(data);
  let failed = false;
  try {
    await decompressGzip(compressed, 1024);
  } catch (error) {
    failed = true;
    assert.match(String(error), /exceeds the limit of 1024 bytes per §13\.7/);
  }
  assert.isTrue(failed);
  // 上限以内なら展開できる
  assert.deepStrictEqual(await decompressGzip(compressed, 4096), data);
});

test("Catalog: renderGroup / altGroup の小数を拒否する (§5.2.12 / §5.2.13)", () => {
  const catalog = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, renderGroup: 1.5 }],
  } as unknown as Catalog;
  assert.throws(
    () => createCatalog(catalog.tracks),
    /invalid track 'v': renderGroup must be an integer per §5\.2\.12, got 1\.5/,
  );
  const alt = {
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, altGroup: -2.5 }],
  } as unknown as Catalog;
  assert.throws(
    () => createCatalog(alt.tracks),
    /invalid track 'v': altGroup must be an integer per §5\.2\.13, got -2\.5/,
  );
  // 0 と負の整数は受理する
  const ok = createCatalog([
    { name: "v", packaging: "loc", isLive: true, renderGroup: -3, altGroup: 0 },
  ]);
  assert.equal(ok.tracks[0]?.renderGroup, -3);
  assert.equal(ok.tracks[0]?.altGroup, 0);
});

// 0852: 非有限数のエラーは、値が非有限数であることと節を示す (§5.1.2 / §5.2.10)。
test("createCatalog: generatedAt / buffers の非有限数を値つきで拒否する (§5.1.2 / §5.2.10)", () => {
  assert.throws(
    () =>
      createCatalog([{ name: "v", packaging: "loc", isLive: true }], {
        generatedAt: Number.NaN,
      }),
    /invalid catalog: generatedAt must be a finite number per §5\.1\.2, got NaN/,
  );
  assert.throws(
    () =>
      createCatalog([
        {
          name: "v",
          packaging: "loc",
          isLive: true,
          buffers: { target: Number.POSITIVE_INFINITY },
        },
      ]),
    /buffers\.target must be a finite number per §5\.2\.10, got Infinity/,
  );
});

// 0850: §9.4 / §10.4 は log / metrics track を catalog の publishTracks に宣言する MUST。
test("Catalog: moqlog / moqmetrics の track は tracks 配列で拒否する (§9.4 / §10.4)", () => {
  const logTrack = { name: "log", packaging: "moqlog", role: "log", isLive: true } as const;
  assert.throws(
    () => createCatalog([logTrack]),
    /invalid track 'log': moqlog track must be declared in the publishTracks array per §9\.4/,
  );
  assert.throws(
    () => encodeCatalog({ version: "draft-02", tracks: [logTrack] } as Catalog),
    /moqlog track must be declared in the publishTracks array per §9\.4/,
  );
  const metricsTrack = {
    name: "metrics",
    packaging: "moqmetrics",
    role: "metrics",
    isLive: true,
  } as const;
  assert.throws(
    () => createCatalog([metricsTrack]),
    /invalid track 'metrics': moqmetrics track must be declared in the publishTracks array per §10\.4/,
  );
  // publishTracks に置けば受理する
  const ok = createCatalog([], { publishTracks: [logTrack] });
  assert.equal(ok.publishTracks?.[0]?.packaging, "moqlog");
});

test("Catalog delta: add に moqlog を置くと decode が拒否する (§9.4)", () => {
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1,
    operations: [
      {
        type: "add",
        tracks: [{ name: "log", packaging: "moqlog", role: "log", isLive: true }],
      },
    ],
  };
  const encoded = encodeCatalogDelta(delta);
  assert.throws(
    () => decodeCatalogMessage(encoded),
    /invalid track 'log': moqlog track must be declared in the publishTracks array per §9\.4/,
  );
});

test("Catalog delta: clone の合成結果が moqlog なら applyCatalogDelta が拒否する (§9.4)", () => {
  const base: Catalog = {
    version: "draft-02",
    tracks: [{ name: "src", packaging: "loc", isLive: true, codec: "av01.0.04M.08", bitrate: 1 }],
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1,
    operations: [
      {
        type: "clone",
        tracks: [
          { name: "log", parentName: "src", packaging: "moqlog", role: "log", isLive: true },
        ],
      },
    ],
  };
  assert.throws(
    () => applyCatalogDelta(base, delta),
    /invalid track 'log': moqlog track must be declared in the publishTracks array per §9\.4/,
  );
});
