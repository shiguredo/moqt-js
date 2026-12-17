/**
 * CMSF catalog の Content Protection のテスト
 *
 * draft-ietf-moq-cmsf-02 §5.2 は root の contentProtections に DRM system ごとの entry を
 * 置き、track の contentProtectionRefIDs から参照する。§5.2.2 は未参照の track を
 * Common Encryption の保護外とする。§5.4 は ClearKey の systemID と pssh の扱いを定める。
 */

import { test, assert } from "vite-plus/test";
import { decodeCatalogMessage, encodeCatalog } from "../msf/catalogCodec";
import type { Catalog } from "../msf/types";
import {
  CMSF_CLEARKEY_SYSTEM_ID,
  decodeCmsfCatalog,
  encodeCmsfCatalog,
  resolveCmsfTrackContentProtections,
  type CmsfCatalog,
  type CmsfCatalogTrack,
  type CmsfContentProtection,
} from "./index";

/**
 * テスト用の映像 track (cmaf) を作る
 *
 * cmaf は initRef を MUST とする (draft-ietf-moq-cmsf-02 §3.1)。role video の必須
 * フィールド (codec / bitrate / framerate) も満たす。
 */
function makeVideoTrack(overrides?: Partial<CmsfCatalogTrack>): CmsfCatalogTrack {
  return {
    name: "video",
    packaging: "cmaf",
    isLive: true,
    role: "video",
    codec: "avc1.640028",
    width: 1280,
    height: 720,
    framerate: 25,
    bitrate: 581_905,
    initRef: "init-video",
    ...overrides,
  };
}

/**
 * テスト用の音声 track (cmaf) を作る
 *
 * audio track は samplerate / channelConfig を MUST とする
 * (draft-ietf-moq-msf-02 §5.2.29 / §5.2.30)。
 */
function makeAudioTrack(overrides?: Partial<CmsfCatalogTrack>): CmsfCatalogTrack {
  return {
    name: "audio",
    packaging: "cmaf",
    isLive: true,
    role: "audio",
    codec: "mp4a.40.5",
    bitrate: 67_071,
    samplerate: 48_000,
    channelConfig: "2",
    initRef: "init-audio",
    ...overrides,
  };
}

/**
 * テスト用の initDataList を作る
 *
 * protected track の初期化データは sinf / schm / schi / tenc を含む (draft-ietf-moq-cmsf-02
 * §5.3)。ここでは catalog の JSON 参照だけを扱うため、inline のダミー payload を置く。
 */
function makeInitDataList(): NonNullable<CmsfCatalog["initDataList"]> {
  return [
    { id: "init-video", type: "inline", data: "AAAA" },
    { id: "init-audio", type: "inline", data: "BBBB" },
  ];
}

/**
 * §6.5 の ClearKey catalog に対応する Content Protection entry
 *
 * §5.4: ClearKey は systemID に DASH-IF の Clear Key system ID を使い、laURL と pssh を
 * 任意で持つ。
 */
const CLEAR_KEY_PROTECTION: CmsfContentProtection = {
  refID: "1",
  defaultKID: ["01234567-89ab-cdef-0123-456789abcdef"],
  scheme: "cenc",
  drmSystem: {
    systemID: CMSF_CLEARKEY_SYSTEM_ID,
    laURL: {
      url: "https://clearkey-server.example.com/clearkey",
      type: "EME-1.0",
    },
    pssh: "cHNzaCBib3g=",
  },
};

/**
 * 任意の JSON 値を UTF-8 バイト列にする
 */
function rawJsonBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

/**
 * エンコード結果の JSON object を読む
 */
function decodeJsonObject(bytes: Uint8Array): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
}

/**
 * decode 検証用の生の contentProtection を作る
 *
 * JSON.stringify は値が undefined のフィールドを落とすため、undefined を渡すと必須
 * フィールドを欠落させた入力を簡潔に作れる。
 */
function rawProtection(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    refID: "1",
    defaultKID: ["01234567-89ab-cdef-0123-456789abcdef"],
    scheme: "cenc",
    drmSystem: {
      systemID: CMSF_CLEARKEY_SYSTEM_ID,
      laURL: {
        url: "https://clearkey-server.example.com/clearkey",
        type: "EME-1.0",
      },
      pssh: "cHNzaCBib3g=",
    },
    ...overrides,
  };
}

/**
 * decode 検証用の生の映像 track を作る
 */
function rawVideoTrack(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    name: "video",
    packaging: "cmaf",
    isLive: true,
    role: "video",
    codec: "avc1.640028",
    width: 1280,
    height: 720,
    framerate: 25,
    bitrate: 581_905,
    initRef: "init-video",
    ...overrides,
  };
}

/**
 * decode 検証用の生の CMSF catalog bytes を作る
 */
function rawCatalogBytes(
  contentProtections: unknown,
  tracks: readonly Record<string, unknown>[] = [rawVideoTrack()],
  publishTracks?: readonly Record<string, unknown>[],
): Uint8Array {
  const catalog: Record<string, unknown> = {
    version: "draft-02",
    tracks,
    initDataList: makeInitDataList(),
  };
  if (contentProtections !== undefined) {
    catalog.contentProtections = contentProtections;
  }
  if (publishTracks !== undefined) {
    catalog.publishTracks = publishTracks;
  }
  return rawJsonBytes(catalog);
}

test("ClearKey の contentProtection と track 参照を encode / decode で往復できる", () => {
  // §5.2.1 / §5.2.2 / §5.4: ClearKey の contentProtection を root に置き、track の
  // contentProtectionRefIDs から参照する catalog を encode → decode で往復する。
  const catalog: CmsfCatalog = {
    version: "draft-02",
    generatedAt: 1746104606044,
    contentProtections: [CLEAR_KEY_PROTECTION],
    tracks: [makeVideoTrack({ contentProtectionRefIDs: ["1"] })],
    initDataList: makeInitDataList(),
  };

  const bytes = encodeCmsfCatalog(catalog);
  const json = decodeJsonObject(bytes);
  // §6.5 の例と同じく contentProtections は tracks より前に出力する
  assert.deepStrictEqual(Object.keys(json), [
    "version",
    "generatedAt",
    "contentProtections",
    "tracks",
    "initDataList",
  ]);
  assert.deepStrictEqual(json.contentProtections, [CLEAR_KEY_PROTECTION]);
  const encodedTracks = json.tracks as Record<string, unknown>[];
  assert.deepStrictEqual(encodedTracks[0]?.contentProtectionRefIDs, ["1"]);

  const decoded = decodeCmsfCatalog(bytes);
  assert.deepStrictEqual(decoded, catalog);
  assert.deepStrictEqual(decoded.contentProtections, [CLEAR_KEY_PROTECTION]);
  assert.deepStrictEqual(decoded.tracks[0]?.contentProtectionRefIDs, ["1"]);
  const decodedTrack = decoded.tracks[0];
  if (decodedTrack === undefined) {
    throw new Error("test setup: video track is missing");
  }
  assert.deepStrictEqual(resolveCmsfTrackContentProtections(decoded, decodedTrack), [
    CLEAR_KEY_PROTECTION,
  ]);
  // §5.2.1.4.1 Table 12 / §5.4: ClearKey の systemID は DASH-IF の Clear Key system ID と一致する
  assert.equal(CMSF_CLEARKEY_SYSTEM_ID, "e2719d58-a985-b3c9-781a-b030af78d30e");
});

test("複数の contentProtections と tracks / publishTracks からの参照を解決する", () => {
  // §5.2.1: Widevine / PlayReady / FairPlay の 3 entry を root に置く。複数の defaultKID と
  // 大文字の UUID を受理する (§5.2.1.2)。
  const widevine: CmsfContentProtection = {
    refID: "widevine",
    defaultKID: ["01234567-89ab-cdef-0123-456789ABCDEF", "FEDCBA98-7654-3210-FEDC-BA9876543210"],
    scheme: "cbcs",
    drmSystem: {
      systemID: "edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",
      laURL: { url: "https://widevine-license.example.com/proxy" },
      pssh: "cHNzaCBib3g=",
      robustness: "SW_SECURE_CRYPTO",
    },
  };
  const playready: CmsfContentProtection = {
    refID: "playready",
    defaultKID: ["01234567-89ab-cdef-0123-456789abcdef"],
    scheme: "cbcs",
    drmSystem: {
      systemID: "9a04f079-9840-4286-ab92-e65be0885f95",
      laURL: { url: "https://playready-license.example.com/auth", type: "custom" },
      authzURL: { url: "https://playready-auth.example.com/token", type: "oauth" },
      pssh: "cHNzaCBib3g=",
    },
  };
  const fairplay: CmsfContentProtection = {
    refID: "fairplay",
    defaultKID: ["01234567-89ab-cdef-0123-456789abcdef"],
    scheme: "cbcs",
    drmSystem: {
      systemID: "94ce86fb-07ff-4f43-adb8-93d2fa968ca2",
      laURL: { url: "https://fps-license.example.com/api/licenses" },
      certURL: {
        url: "https://fps-license.example.com/cert",
        type: "application/pkcs7-mime",
      },
    },
  };
  const video = makeVideoTrack({
    name: "video-protected",
    contentProtectionRefIDs: ["fairplay", "widevine"],
  });
  const audio = makeAudioTrack({ contentProtectionRefIDs: ["playready"] });
  const publishVideo = makeVideoTrack({
    name: "publish-video",
    contentProtectionRefIDs: ["widevine", "playready"],
  });
  const catalog: CmsfCatalog = {
    version: "draft-02",
    contentProtections: [widevine, playready, fairplay],
    tracks: [video, audio],
    publishTracks: [publishVideo],
    initDataList: makeInitDataList(),
  };

  const decoded = decodeCmsfCatalog(encodeCmsfCatalog(catalog));
  assert.deepStrictEqual(decoded, catalog);
  // §5.2.2: 参照は root の宣言順ではなく contentProtectionRefIDs の順に解決する
  assert.deepStrictEqual(resolveCmsfTrackContentProtections(decoded, video), [fairplay, widevine]);
  assert.deepStrictEqual(resolveCmsfTrackContentProtections(decoded, audio), [playready]);
  // §5.2.2: publishTracks の track も root の contentProtections を参照できる
  assert.deepStrictEqual(resolveCmsfTrackContentProtections(decoded, publishVideo), [
    widevine,
    playready,
  ]);
  assert.deepStrictEqual(decoded.publishTracks?.[0]?.contentProtectionRefIDs, [
    "widevine",
    "playready",
  ]);
});

test("contentProtection の未知フィールドを保持して往復できる", () => {
  // §5: parser は未知フィールドを ignore するが、本実装は検証せず保持する。
  // §5.2.1: contentProtection / drmSystem / URL オブジェクトの未知フィールドも拒否しない。
  const catalog = {
    version: "draft-02",
    contentProtections: [
      {
        refID: "1",
        defaultKID: ["01234567-89ab-cdef-0123-456789abcdef"],
        scheme: "cenc",
        drmSystem: {
          systemID: CMSF_CLEARKEY_SYSTEM_ID,
          laURL: {
            url: "https://clearkey-server.example.com/clearkey",
            futureUrlField: true,
          },
          futureDrmSystemField: { nested: [1, 2] },
        },
        futureProtectionField: "keep",
      },
    ],
    tracks: [
      {
        ...makeVideoTrack({ contentProtectionRefIDs: ["1"] }),
        futureTrackField: { keep: true },
      },
    ],
    initDataList: makeInitDataList(),
    futureRootField: { keep: 1 },
  } as unknown as CmsfCatalog;

  const decoded = decodeCmsfCatalog(encodeCmsfCatalog(catalog));
  assert.deepStrictEqual(decoded, catalog);
  const decodedRecord = decoded as unknown as Record<string, unknown>;
  assert.deepStrictEqual(decodedRecord.futureRootField, { keep: 1 });
  const decodedProtection = decoded.contentProtections?.[0] as unknown as
    | Record<string, unknown>
    | undefined;
  if (decodedProtection === undefined) {
    throw new Error("test setup: contentProtection is missing");
  }
  assert.equal(decodedProtection.futureProtectionField, "keep");
  const decodedDrmSystem = decodedProtection.drmSystem as Record<string, unknown>;
  assert.deepStrictEqual(decodedDrmSystem.futureDrmSystemField, { nested: [1, 2] });
  const decodedLaURL = decodedDrmSystem.laURL as Record<string, unknown>;
  assert.equal(decodedLaURL.futureUrlField, true);
});

test("contentProtection の必須フィールド欠落と型不正を拒否する", () => {
  // §5.2.1: contentProtections は配列、各 entry は object でなければならない
  assert.throws(
    () => decodeCmsfCatalog(rawCatalogBytes({ refID: "1" })),
    /contentProtections must be an array per §5\.2\.1, got object/,
  );
  assert.throws(
    () => decodeCmsfCatalog(rawCatalogBytes([null])),
    /contentProtection at index 0: expected object per §5\.2\.1, got null/,
  );

  // §5.2.1.1 refID: 空でない文字列で、配列内で一意
  assert.throws(
    () => decodeCmsfCatalog(rawCatalogBytes([rawProtection({ refID: undefined })])),
    /contentProtection at index 0: refID must be a non-empty string per §5\.2\.1\.1, got undefined/,
  );
  assert.throws(
    () => decodeCmsfCatalog(rawCatalogBytes([rawProtection({ refID: "" })])),
    /contentProtection at index 0: refID must not be empty per §5\.2\.1\.1/,
  );
  assert.throws(
    () => decodeCmsfCatalog(rawCatalogBytes([rawProtection({ refID: 1 })])),
    /contentProtection at index 0: refID must be a non-empty string per §5\.2\.1\.1, got number/,
  );
  assert.throws(
    () => decodeCmsfCatalog(rawCatalogBytes([rawProtection(), rawProtection()])),
    /duplicate contentProtection refID '1' per §5\.2\.1\.1/,
  );

  // §5.2.1.2 defaultKID: 1 件以上の UUID 文字列で、重複しない
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCatalogBytes([rawProtection({ defaultKID: "01234567-89ab-cdef-0123-456789abcdef" })]),
      ),
    /defaultKID must be an array of UUID strings per §5\.2\.1\.2, got '01234567-89ab-cdef-0123-456789abcdef'/,
  );
  assert.throws(
    () => decodeCmsfCatalog(rawCatalogBytes([rawProtection({ defaultKID: [] })])),
    /defaultKID must contain at least one UUID per §5\.2\.1\.2/,
  );
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCatalogBytes([
          rawProtection({
            defaultKID: ["01234567-89ab-cdef-0123-456789abcdef", 123],
          }),
        ]),
      ),
    /defaultKID\[1\] must be a UUID string \(8-4-4-4-12\) per §5\.2\.1\.2, got number/,
  );
  assert.throws(
    () => decodeCmsfCatalog(rawCatalogBytes([rawProtection({ defaultKID: ["not-a-uuid"] })])),
    /defaultKID\[0\] must be a UUID string \(8-4-4-4-12\) per §5\.2\.1\.2, got 'not-a-uuid'/,
  );
  // UUID は大文字小文字を区別しないため、表記違いも重複として拒否する
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCatalogBytes([
          rawProtection({
            defaultKID: [
              "01234567-89ab-cdef-0123-456789abcdef",
              "01234567-89AB-CDEF-0123-456789ABCDEF",
            ],
          }),
        ]),
      ),
    /duplicate defaultKID '01234567-89AB-CDEF-0123-456789ABCDEF' per §5\.2\.1\.2/,
  );

  // §5.2.1.3 scheme: cenc / cbcs のみ
  assert.throws(
    () => decodeCmsfCatalog(rawCatalogBytes([rawProtection({ scheme: "aes" })])),
    /scheme must be 'cenc' or 'cbcs' per §5\.2\.1\.3, got 'aes'/,
  );
  assert.throws(
    () => decodeCmsfCatalog(rawCatalogBytes([rawProtection({ scheme: undefined })])),
    /scheme must be 'cenc' or 'cbcs' per §5\.2\.1\.3, got undefined/,
  );

  // §5.2.1.4 drmSystem と §5.2.1.4.1 systemID
  assert.throws(
    () => decodeCmsfCatalog(rawCatalogBytes([rawProtection({ drmSystem: undefined })])),
    /drmSystem must be an object per §5\.2\.1\.4, got undefined/,
  );
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCatalogBytes([rawProtection({ drmSystem: { systemID: "not-a-uuid" } })]),
      ),
    /drmSystem\.systemID must be a UUID string \(8-4-4-4-12\) per §5\.2\.1\.4\.1, got 'not-a-uuid'/,
  );
  assert.throws(
    () => decodeCmsfCatalog(rawCatalogBytes([rawProtection({ drmSystem: {} })])),
    /drmSystem\.systemID must be a UUID string \(8-4-4-4-12\) per §5\.2\.1\.4\.1, got undefined/,
  );

  // §5.2.1.4.2 - §5.2.1.4.4 URL オブジェクト: object で url は必須文字列、type は任意文字列
  const invalidUrlCases: ReadonlyArray<readonly [Record<string, unknown>, RegExp]> = [
    [
      { laURL: "https://clearkey-server.example.com/clearkey" },
      /drmSystem\.laURL must be an object per §5\.2\.1\.4\.2, got 'https:\/\/clearkey-server\.example\.com\/clearkey'/,
    ],
    [{ laURL: {} }, /drmSystem\.laURL\.url must be a string per §5\.2\.1\.4\.2, got undefined/],
    [
      { laURL: { url: "https://clearkey-server.example.com/clearkey", type: 1 } },
      /drmSystem\.laURL\.type must be a string per §5\.2\.1\.4\.2, got number/,
    ],
    [{ certURL: null }, /drmSystem\.certURL must be an object per §5\.2\.1\.4\.3, got null/],
    [
      { certURL: { url: 1 } },
      /drmSystem\.certURL\.url must be a string per §5\.2\.1\.4\.3, got number/,
    ],
    [{ authzURL: [] }, /drmSystem\.authzURL must be an object per §5\.2\.1\.4\.4, got array/],
    [
      { authzURL: { url: "https://playready-auth.example.com/token", type: false } },
      /drmSystem\.authzURL\.type must be a string per §5\.2\.1\.4\.4, got boolean/,
    ],
  ];
  for (const [urlOverride, pattern] of invalidUrlCases) {
    assert.throws(
      () =>
        decodeCmsfCatalog(
          rawCatalogBytes([
            rawProtection({
              drmSystem: { systemID: CMSF_CLEARKEY_SYSTEM_ID, ...urlOverride },
            }),
          ]),
        ),
      pattern,
    );
  }

  // §5.2.1.4.5 pssh / §5.2.1.4.6 robustness: 存在すれば文字列
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCatalogBytes([
          rawProtection({
            drmSystem: { systemID: CMSF_CLEARKEY_SYSTEM_ID, pssh: 123 },
          }),
        ]),
      ),
    /drmSystem\.pssh must be a string per §5\.2\.1\.4\.5, got number/,
  );
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCatalogBytes([
          rawProtection({
            drmSystem: { systemID: CMSF_CLEARKEY_SYSTEM_ID, robustness: true },
          }),
        ]),
      ),
    /drmSystem\.robustness must be a string per §5\.2\.1\.4\.6, got boolean/,
  );
});

test("track と publishTracks の contentProtectionRefIDs を検証する", () => {
  // §5.2.2: contentProtectionRefIDs は文字列配列でなければならない
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCatalogBytes([rawProtection()], [rawVideoTrack({ contentProtectionRefIDs: "1" })]),
      ),
    /invalid CMSF track 'video': contentProtectionRefIDs must be an array of strings per §5\.2\.2, got '1'/,
  );
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCatalogBytes([rawProtection()], [rawVideoTrack({ contentProtectionRefIDs: [1] })]),
      ),
    /invalid CMSF track 'video': contentProtectionRefIDs\[0\] must be a string per §5\.2\.2, got number/,
  );
  // §5.2.2: 同じ refID を重複して含められない
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCatalogBytes(
          [rawProtection()],
          [rawVideoTrack({ contentProtectionRefIDs: ["1", "1"] })],
        ),
      ),
    /invalid CMSF track 'video': contentProtectionRefIDs must not contain duplicate refID '1' per §5\.2\.2/,
  );
  // §5.2.2: 存在しない refID は拒否する
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCatalogBytes(
          [rawProtection()],
          [rawVideoTrack({ contentProtectionRefIDs: ["missing"] })],
        ),
      ),
    /invalid CMSF track 'video': contentProtectionRefIDs\[0\] 'missing' not present in contentProtections per §5\.2\.2/,
  );
  // §5.2.2: root に contentProtections が無いのに refIDs がある track は拒否する
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCatalogBytes(undefined, [rawVideoTrack({ contentProtectionRefIDs: ["1"] })]),
      ),
    /invalid CMSF track 'video': contentProtectionRefIDs requires root contentProtections per §5\.2\.2/,
  );
  // §5.2.2: publishTracks の track も root の contentProtections と照合する
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCatalogBytes(
          [rawProtection()],
          [rawVideoTrack()],
          [rawVideoTrack({ name: "publish-video", contentProtectionRefIDs: ["missing"] })],
        ),
      ),
    /invalid CMSF publish track 'publish-video': contentProtectionRefIDs\[0\] 'missing' not present in contentProtections per §5\.2\.2/,
  );
});

test("encodeCmsfCatalog も decode と同じ Content Protection 検証を適用する", () => {
  // §5.2.1 / §5.2.2: encode は JSON 化した後に decode と同じ検証を通すため、不正な
  // contentProtections や参照切れの catalog を送信しない。
  const nonArrayCatalog = {
    version: "draft-02",
    contentProtections: { refID: "1" },
    tracks: [makeVideoTrack()],
    initDataList: makeInitDataList(),
  } as unknown as CmsfCatalog;
  assert.throws(
    () => encodeCmsfCatalog(nonArrayCatalog),
    /contentProtections must be an array per §5\.2\.1, got object/,
  );
  const invalidSchemeCatalog = {
    version: "draft-02",
    contentProtections: [{ ...CLEAR_KEY_PROTECTION, scheme: "aes" }],
    tracks: [makeVideoTrack({ contentProtectionRefIDs: ["1"] })],
    initDataList: makeInitDataList(),
  } as unknown as CmsfCatalog;
  assert.throws(
    () => encodeCmsfCatalog(invalidSchemeCatalog),
    /scheme must be 'cenc' or 'cbcs' per §5\.2\.1\.3/,
  );
  const duplicateRefIDCatalog: CmsfCatalog = {
    version: "draft-02",
    contentProtections: [CLEAR_KEY_PROTECTION, { ...CLEAR_KEY_PROTECTION }],
    tracks: [makeVideoTrack({ contentProtectionRefIDs: ["1"] })],
    initDataList: makeInitDataList(),
  };
  assert.throws(
    () => encodeCmsfCatalog(duplicateRefIDCatalog),
    /duplicate contentProtection refID '1' per §5\.2\.1\.1/,
  );
  const missingRefCatalog: CmsfCatalog = {
    version: "draft-02",
    contentProtections: [CLEAR_KEY_PROTECTION],
    tracks: [makeVideoTrack({ contentProtectionRefIDs: ["missing"] })],
    initDataList: makeInitDataList(),
  };
  assert.throws(
    () => encodeCmsfCatalog(missingRefCatalog),
    /contentProtectionRefIDs\[0\] 'missing' not present in contentProtections per §5\.2\.2/,
  );
  // §5.2.2: root に contentProtections が無いのに refIDs がある catalog も encode しない
  const missingRootCatalog: CmsfCatalog = {
    version: "draft-02",
    tracks: [makeVideoTrack({ contentProtectionRefIDs: ["1"] })],
    initDataList: makeInitDataList(),
  };
  assert.throws(
    () => encodeCmsfCatalog(missingRootCatalog),
    /contentProtectionRefIDs requires root contentProtections per §5\.2\.2/,
  );
});

test("resolveCmsfTrackContentProtections は未保護 track に空配列を返し不正な参照で Error にする", () => {
  // §5.2.2: contentProtectionRefIDs が無い track は Common Encryption の保護を受けない
  const unprotectedTrack = makeVideoTrack();
  const catalog: CmsfCatalog = {
    version: "draft-02",
    contentProtections: [CLEAR_KEY_PROTECTION],
    tracks: [unprotectedTrack],
    initDataList: makeInitDataList(),
  };
  assert.deepStrictEqual(resolveCmsfTrackContentProtections(catalog, unprotectedTrack), []);
  // §5.2.2: decode を経ていない catalog の参照切れは Error
  const missingRefTrack = makeVideoTrack({ contentProtectionRefIDs: ["missing"] });
  assert.throws(
    () => resolveCmsfTrackContentProtections(catalog, missingRefTrack),
    /contentProtectionRefIDs\[0\] 'missing' not present in contentProtections per §5\.2\.2/,
  );
  // §5.2.2: root に contentProtections が無いのに refIDs がある場合も Error
  const catalogWithoutProtections: CmsfCatalog = {
    version: "draft-02",
    tracks: [missingRefTrack],
    initDataList: makeInitDataList(),
  };
  assert.throws(
    () => resolveCmsfTrackContentProtections(catalogWithoutProtections, missingRefTrack),
    /contentProtectionRefIDs requires root contentProtections per §5\.2\.2/,
  );
  // §5.2.2: refIDs の重複も Error
  const duplicateRefTrack = makeVideoTrack({ contentProtectionRefIDs: ["1", "1"] });
  assert.throws(
    () => resolveCmsfTrackContentProtections(catalog, duplicateRefTrack),
    /contentProtectionRefIDs must not contain duplicate refID '1' per §5\.2\.2/,
  );
  // §5.2.1: root の entry が不正な catalog も Error
  const invalidRootCatalog = {
    version: "draft-02",
    contentProtections: [{ ...CLEAR_KEY_PROTECTION, scheme: "aes" }],
    tracks: [],
    initDataList: makeInitDataList(),
  } as unknown as CmsfCatalog;
  assert.throws(
    () => resolveCmsfTrackContentProtections(invalidRootCatalog, unprotectedTrack),
    /scheme must be 'cenc' or 'cbcs' per §5\.2\.1\.3/,
  );
});

test("Content Protection を持たない既存の MSF catalog を引き続き decode できる", () => {
  // contentProtection が無い catalog は MSF / CMSF のどちらの decoder でも受理される。
  // 既存の MSF catalog の検証境界を CMSF の拡張が変えないことを確認する (§5.2)。
  const msfCatalog: Catalog = {
    version: "draft-02",
    tracks: [
      {
        name: "video",
        packaging: "loc",
        isLive: true,
        role: "video",
        codec: "vp09.00.10.08",
        width: 640,
        height: 360,
        framerate: 30,
        bitrate: 1_000_000,
        initRef: "init-video",
      },
    ],
    initDataList: [{ id: "init-video", type: "inline", data: "AAAA" }],
  };
  const bytes = encodeCatalog(msfCatalog);
  assert.deepStrictEqual(decodeCatalogMessage(bytes), msfCatalog);
  assert.deepStrictEqual(decodeCmsfCatalog(bytes), msfCatalog);
});

test("切り替えセットの content protection scheme の一致を検証する", () => {
  const cbcsProtection: CmsfContentProtection = {
    ...CLEAR_KEY_PROTECTION,
    refID: "cbcs",
    scheme: "cbcs",
  };

  // §5.2.1.3: 1 つの track が参照する contentProtection は同じ scheme でなければならない
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCatalogBytes(
          [CLEAR_KEY_PROTECTION, cbcsProtection],
          [rawVideoTrack({ contentProtectionRefIDs: ["1", "cbcs"] })],
        ),
      ),
    /invalid CMSF track 'video': contentProtectionRefIDs must reference entries with the same scheme per §5\.2\.1\.3, got 'cenc' and 'cbcs'/,
  );

  // §5.2.1.3: altGroup を共有する track は同じ scheme を使わなければならない
  assert.throws(
    () =>
      decodeCmsfCatalog(
        rawCatalogBytes(
          [CLEAR_KEY_PROTECTION, cbcsProtection],
          [
            rawVideoTrack({ name: "hd", altGroup: 1, contentProtectionRefIDs: ["1"] }),
            rawVideoTrack({ name: "sd", altGroup: 1, contentProtectionRefIDs: ["cbcs"] }),
          ],
        ),
      ),
    /tracks in altGroup 1 must use the same content protection scheme per §5\.2\.1\.3/,
  );

  // 同じ scheme どうしなら altGroup を共有できる
  const consistent: CmsfCatalog = {
    version: "draft-02",
    contentProtections: [CLEAR_KEY_PROTECTION, cbcsProtection],
    tracks: [
      makeVideoTrack({ name: "hd", altGroup: 1, contentProtectionRefIDs: ["1"] }),
      makeVideoTrack({ name: "sd", altGroup: 1, contentProtectionRefIDs: ["1"] }),
    ],
    initDataList: makeInitDataList(),
  };
  assert.deepStrictEqual(decodeCmsfCatalog(encodeCmsfCatalog(consistent)), consistent);
});

test("cmaf track は contentProtectionRefIDs と object-level の encryptionScheme を併用できる", () => {
  // §5.1: CENC は contentProtectionRefIDs で、object-level の暗号化は encryptionScheme で通知し、
  // 両者は同じ track に併用できる
  const catalog: CmsfCatalog = {
    version: "draft-02",
    contentProtections: [CLEAR_KEY_PROTECTION],
    tracks: [
      makeVideoTrack({
        contentProtectionRefIDs: ["1"],
        encryptionScheme: "moq-secure-objects",
        cipherSuite: "aes-128-gcm-sha256",
        keyId: "01234567-89ab-cdef-0123-456789abcdef",
        trackBaseKey: "AAAA",
      }),
    ],
    initDataList: makeInitDataList(),
  };
  assert.deepStrictEqual(decodeCmsfCatalog(encodeCmsfCatalog(catalog)), catalog);

  // §5.1: encryptionScheme で Common Encryption を通知してはならない
  for (const scheme of ["cenc", "cbcs"]) {
    assert.throws(
      () =>
        decodeCmsfCatalog(
          rawCatalogBytes(undefined, [rawVideoTrack({ encryptionScheme: scheme })]),
        ),
      new RegExp(
        `a cmaf track must not use encryptionScheme to signal Common Encryption per §5\\.1, got '${scheme}'`,
      ),
    );
  }
});
