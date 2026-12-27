/**
 * MediaSubscriber のカタログ・購読要求の組み立ての単体テスト
 *
 * processCatalogPayload / isVideoKeyFrameObject /
 * resolveNewGroupRequestValue / resolveAuthorizationToken を検証する。
 * 共通の fixture とヘルパーは src/testSupport/mediaSubscriberTestSupport.ts が持つ。
 */
import { test, assert } from "vite-plus/test";

import { MediaSubscriberImpl } from "./createMediaSubscriber";

import type { Session, SubscribeOptions } from "./session";

import type { Subscriber } from "./subscriber";

import type { AudioDelivery, MediaSubscriberCatalog } from "./codec/types";

import {
  catalogAuthInfoForSetupToken,
  catalogVariablesFromFragment,
  compressGzip,
  encodeCatalog,
  encodeCatalogDelta,
  type Catalog,
  type CatalogDelta,
  type CatalogTrack,
} from "./msf";
import { encodeCmsfCatalog, isCmsfCatalog, type CmsfCatalog, type CmsfCatalogTrack } from "./cmsf";

import {
  isVideoKeyFrameObject,
  processCatalogPayload,
  resolveNewGroupRequestValue,
  resolveAuthorizationToken,
} from "./createMediaSubscriber";

import * as LOC from "./loc";
import { MSFPropertyId, encodeProperties } from "./properties";
import { type MoqtObject } from "./dataStream";

import type { AuthorizationToken, Location } from "./message";
import { AuthorizationTokenAliasType } from "./message/authorizationToken";

import { useValueToken } from "./testSupport/helpers";
import { makeLocmafMediaFixtures, makeLocmafVideoFixture } from "./testSupport/locmafFixtures";

import {
  createTestSubscriber,
  makeCatalog,
  makeCatalogObject,
  keyFrameMarking,
  deltaFrameMarking,
  type SubscriberInitialConfigControl,
  makeIdentifiedObject,
  makeAudioTrackInfo,
  makeVideoTrackInfo,
  installRecordingAudioDecoder,
  firstBytesOf,
  type RecordedDecodeCall,
} from "./testSupport/mediaSubscriberTestSupport";

/** 任意の object を JSON バイト列にする (テスト入力の組み立て用) */
function encodeRaw(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

/** CMSF の full カタログを LOCMAF 映像 1 本で作る */
function cmsfVideoCatalog(isLive: boolean, namespace?: string): CmsfCatalog {
  const fixture = makeLocmafVideoFixture();
  const track: CmsfCatalogTrack = { ...fixture.track, isLive };
  if (namespace !== undefined) track.namespace = namespace;
  return { ...fixture.catalog, tracks: [track] };
}

/** CMSF の full カタログに、同じ LOCMAF 映像と新しい LOCMAF 音声を含める */
function cmsfVideoWithNewAudio(videoIsLive: boolean): CmsfCatalog {
  const media = makeLocmafMediaFixtures();
  return {
    ...media.catalog,
    tracks: [{ ...media.video.track, isLive: videoIsLive }, media.audio.track],
  };
}

/** full 更新の isLive 遷移拒否と、直前のカタログの維持を確認する */
function assertFullUpdateLiveTransitionRejected(
  current: MediaSubscriberCatalog,
  payload: Uint8Array,
  options?: Parameters<typeof processCatalogPayload>[2],
): void {
  const result = processCatalogPayload(current, payload, options);
  assert.equal(result.kind, "error");
  assert.strictEqual(result.catalog, current, "直前のカタログを保つ");
  if (result.kind === "error") {
    assert.match(result.error.message, /must not change isLive from false to true per §5\.2\.8/);
  }
}

/** MSF の最小トラックを作る */
function msfTrack(name: string, isLive: boolean, namespace?: string): CatalogTrack {
  return {
    name,
    packaging: "loc",
    isLive,
    ...(namespace === undefined ? {} : { namespace }),
  };
}

test("processCatalogPayload: フルカタログは current を置換する", () => {
  // 既存カタログがある状態で独立フルを受け取ると置換する
  const current = makeCatalog([{ name: "old", packaging: "loc", isLive: true }]);
  const next = makeCatalog([{ name: "video", packaging: "loc", isLive: true }]);
  const result = processCatalogPayload(current, encodeCatalog(next));

  assert.equal(result.kind, "full");
  assert.deepStrictEqual(result.catalog, next);
});

test("processCatalogPayload: 独立カタログで isComplete の宣言を取り消せない (§5.1.3)", () => {
  const next = makeCatalog([{ name: "video", packaging: "loc", isLive: false }]);
  const complete: Catalog = { ...next, isComplete: true };

  // 独立カタログに切り替わっても完了済みの配信は再開できない。
  const rejected = processCatalogPayload(complete, encodeCatalog(next));
  assert.equal(rejected.kind, "error");
  assert.strictEqual(rejected.catalog, complete);

  // 同じ配信の次の独立カタログも、完了を宣言していれば受理できる。
  const accepted = processCatalogPayload(complete, encodeCatalog(complete));
  assert.equal(accepted.kind, "full");
  assert.deepEqual(accepted.catalog, complete);
});

test("processCatalogPayload: null からのフルカタログは置換する", () => {
  // 初回受信は current=null からのフル置換
  const next = makeCatalog([{ name: "audio", packaging: "loc", isLive: true }]);
  const result = processCatalogPayload(null, encodeCatalog(next));

  assert.equal(result.kind, "full");
  assert.deepStrictEqual(result.catalog, next);
});

/**
 * draft-ietf-moq-msf-02 §5.2.8 / draft-ietf-moq-cmsf-02 §2:
 * full カタログ更新で同じ Full Track Name の isLive が false から true に戻る更新を、
 * MSF 同士、CMSF 同士、形式の切り替えのすべてで拒否し、直前のカタログを保つ。
 */
test("processCatalogPayload: full 更新で isLive の false → true を MSF / CMSF と切り替えで拒否する", () => {
  const msfFalse = makeCatalog([msfTrack("video", false)]);
  const msfTrue = makeCatalog([msfTrack("video", true)]);
  const cmsfFalse = cmsfVideoCatalog(false);
  const cmsfTrue = cmsfVideoCatalog(true);
  const cases: { current: MediaSubscriberCatalog; payload: Uint8Array }[] = [
    { current: msfFalse, payload: encodeCatalog(msfTrue) },
    { current: cmsfFalse, payload: encodeCmsfCatalog(cmsfTrue) },
    { current: msfFalse, payload: encodeCmsfCatalog(cmsfTrue) },
    { current: cmsfFalse, payload: encodeCatalog(msfTrue) },
  ];
  for (const { current, payload } of cases) {
    assertFullUpdateLiveTransitionRejected(current, payload);
  }
  // 対象トラックが配列の 2 件目以降にある場合も検出する
  const multipleFalse = makeCatalog([msfTrack("audio", true), msfTrack("video", false)]);
  const multipleTrue = makeCatalog([msfTrack("audio", true), msfTrack("video", true)]);
  assertFullUpdateLiveTransitionRejected(multipleFalse, encodeCatalog(multipleTrue));
});

/**
 * draft-ietf-moq-msf-02 §5.2.8 / §5.2.2 / §5.4 / draft-ietf-moq-cmsf-02 §2:
 * isLive 遷移の判定は名前空間の継承と変数置換後の Full Track Name で行う。
 * 置換後に別の Full Track Name になる場合は拒否しない。
 */
test("processCatalogPayload: full 更新の isLive 遷移は名前空間の継承と変数置換後の Full Track Name で判定する", () => {
  const omittedFalse = makeCatalog([msfTrack("video", false)]);
  const explicitTrue = makeCatalog([msfTrack("video", true, "live")]);
  assertFullUpdateLiveTransitionRejected(omittedFalse, encodeCatalog(explicitTrue), {
    catalogNamespace: "live",
  });

  const explicitFalse = makeCatalog([msfTrack("video", false, "live")]);
  const omittedTrue = makeCatalog([msfTrack("video", true)]);
  assertFullUpdateLiveTransitionRejected(explicitFalse, encodeCatalog(omittedTrue), {
    catalogNamespace: "live",
  });

  const variableNext = makeCatalog([msfTrack("%track%", true, "%ns%")]);
  assertFullUpdateLiveTransitionRejected(omittedFalse, encodeCatalog(variableNext), {
    catalogNamespace: "live",
    variables: { track: "video", ns: "live" },
  });

  const other = processCatalogPayload(omittedFalse, encodeCatalog(variableNext), {
    catalogNamespace: "live",
    variables: { track: "audio", ns: "live" },
  });
  assert.equal(other.kind, "full");

  // CMSF でも名前空間の省略 / 明示と継承の一致を判定する
  assertFullUpdateLiveTransitionRejected(
    cmsfVideoCatalog(false),
    encodeCmsfCatalog(cmsfVideoCatalog(true, "live")),
    { catalogNamespace: "live" },
  );
  assertFullUpdateLiveTransitionRejected(
    cmsfVideoCatalog(false, "live"),
    encodeCmsfCatalog(cmsfVideoCatalog(true)),
    { catalogNamespace: "live" },
  );

  // 複数フィールドの名前空間でも継承が一致する
  assertFullUpdateLiveTransitionRejected(
    makeCatalog([msfTrack("video", false)]),
    encodeCatalog(makeCatalog([msfTrack("video", true, "live/room1")])),
    { catalogNamespace: "live/room1" },
  );

  // 名前と名前空間の境界がずれる文字列は別の Full Track Name として扱う
  const separatorDistinct = processCatalogPayload(
    makeCatalog([msfTrack("b/c", false, "a")]),
    encodeCatalog(makeCatalog([msfTrack("c", true, "a/b")])),
  );
  assert.equal(separatorDistinct.kind, "full");
});

/**
 * draft-ietf-moq-msf-02 §5.2.8 / draft-ietf-moq-cmsf-02 §2:
 * 直前と今回の tracks / publishTracks をすべて照合対象に含める。
 */
test("processCatalogPayload: full 更新の isLive 遷移は tracks と publishTracks をまとめて照合する", () => {
  const publishFalse: Catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [msfTrack("video", false)],
  };
  assertFullUpdateLiveTransitionRejected(
    publishFalse,
    encodeCatalog(makeCatalog([msfTrack("video", true)])),
  );

  const trackFalse = makeCatalog([msfTrack("video", false)]);
  const publishTrue: Catalog = {
    version: "draft-02",
    tracks: [],
    publishTracks: [msfTrack("video", true)],
  };
  assertFullUpdateLiveTransitionRejected(trackFalse, encodeCatalog(publishTrue));

  // CMSF でも publishTracks の非 live を照合対象に含める
  const cmsfFalseCatalog = cmsfVideoCatalog(false);
  const cmsfTrack = cmsfFalseCatalog.tracks[0];
  if (cmsfTrack === undefined) {
    throw new Error("CMSF の映像トラックが見つからない");
  }
  const cmsfPublishFalse: CmsfCatalog = {
    ...cmsfFalseCatalog,
    tracks: [],
    publishTracks: [{ ...cmsfTrack, isLive: false }],
  };
  assertFullUpdateLiveTransitionRejected(
    cmsfPublishFalse,
    encodeCmsfCatalog(cmsfVideoCatalog(true)),
  );
});

/**
 * draft-ietf-moq-msf-02 §5.2.8 / draft-ietf-moq-cmsf-02 §2:
 * true から false、同じ値の継続、新規トラック、別名前空間の同名トラック、並び替えは
 * 許容する。直前のカタログに該当トラックがなければ履歴をさかのぼらない。
 */
test("processCatalogPayload: full 更新で isLive の許容される遷移を MSF / CMSF と切り替えで受理する", () => {
  // MSF 同士: true → false
  const live = makeCatalog([msfTrack("video", true), msfTrack("audio", true)]);
  const vod = makeCatalog([msfTrack("video", false), msfTrack("audio", true)]);
  assert.equal(processCatalogPayload(live, encodeCatalog(vod)).kind, "full");
  // 同値の継続と並び替え
  const reordered = makeCatalog([msfTrack("audio", true), msfTrack("video", false)]);
  assert.equal(processCatalogPayload(vod, encodeCatalog(reordered)).kind, "full");
  // publishTracks の live 同士も同値の継続として許容する
  const publishLive: Catalog = {
    version: "draft-02",
    tracks: [msfTrack("audio", true)],
    publishTracks: [msfTrack("video", true)],
  };
  assert.equal(processCatalogPayload(publishLive, encodeCatalog(publishLive)).kind, "full");
  // 別名前空間の同名トラック
  assert.equal(
    processCatalogPayload(
      makeCatalog([msfTrack("video", false, "ns1")]),
      encodeCatalog(makeCatalog([msfTrack("video", true, "ns2")])),
    ).kind,
    "full",
  );
  // 直前のカタログに無いトラックは許容し、削除を挟んだ過去の状態は追跡しない
  const removed = processCatalogPayload(
    makeCatalog([msfTrack("video", false)]),
    encodeCatalog(makeCatalog([msfTrack("audio", true)])),
  );
  assert.equal(removed.kind, "full");
  if (removed.kind === "full") {
    const reappeared = processCatalogPayload(
      removed.catalog,
      encodeCatalog(makeCatalog([msfTrack("video", true), msfTrack("audio", true)])),
    );
    assert.equal(reappeared.kind, "full");
  }
  // CMSF 同士: true → false、同値、新規トラック、別名前空間
  assert.equal(
    processCatalogPayload(cmsfVideoCatalog(true), encodeCmsfCatalog(cmsfVideoCatalog(false))).kind,
    "full",
  );
  assert.equal(
    processCatalogPayload(cmsfVideoCatalog(false), encodeCmsfCatalog(cmsfVideoCatalog(false))).kind,
    "full",
  );
  assert.equal(
    processCatalogPayload(cmsfVideoCatalog(true), encodeCmsfCatalog(cmsfVideoWithNewAudio(true)))
      .kind,
    "full",
  );
  assert.equal(
    processCatalogPayload(
      cmsfVideoCatalog(false, "ns1"),
      encodeCmsfCatalog(cmsfVideoCatalog(true, "ns2")),
    ).kind,
    "full",
  );
  // MSF → CMSF と CMSF → MSF の true → false
  assert.equal(
    processCatalogPayload(
      makeCatalog([msfTrack("video", true)]),
      encodeCmsfCatalog(cmsfVideoCatalog(false)),
    ).kind,
    "full",
  );
  assert.equal(
    processCatalogPayload(
      cmsfVideoCatalog(true),
      encodeCatalog(makeCatalog([msfTrack("video", false)])),
    ).kind,
    "full",
  );
});

test("processCatalogPayload: 変数を置換してから適用する (§5.4 / §11.5.2)", () => {
  const payload = encodeRaw({
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, label: "%token%" }],
  });
  const result = processCatalogPayload(null, payload, { variables: { token: "abc" } });
  assert.equal(result.kind, "full");
  assert.strictEqual(result.catalog?.tracks[0].label, "abc");
  // 変数参照ではない literal の % が残る値は拒否する (§5.4.1)
  const literal = encodeRaw({
    version: "draft-02",
    tracks: [{ name: "v", packaging: "loc", isLive: true, label: "100%" }],
  });
  const invalid = processCatalogPayload(null, literal, { variables: { token: "abc" } });
  assert.equal(invalid.kind, "error");
});

test("processCatalogPayload: full catalog も namespace 継承後に重複すれば拒否する (§5.2.3)", () => {
  // decoder は購読先の namespace を知らないため、購読側の入口で継承後の Full Track Name を
  // 検証する。delta 適用時と同じ規則になる
  const payload = encodeRaw({
    version: "draft-02",
    tracks: [
      { name: "a", packaging: "loc", isLive: true, namespace: "ns" },
      { name: "a", packaging: "loc", isLive: true },
    ],
  });
  const duplicate = processCatalogPayload(null, payload, { catalogNamespace: "ns" });
  assert.equal(duplicate.kind, "error");

  // 継承元と異なる namespace なら別の Full Track Name なので受理する
  const distinctPayload = encodeRaw({
    version: "draft-02",
    tracks: [
      { name: "a", packaging: "loc", isLive: true, namespace: "other" },
      { name: "a", packaging: "loc", isLive: true },
    ],
  });
  const distinct = processCatalogPayload(null, distinctPayload, { catalogNamespace: "ns" });
  assert.equal(distinct.kind, "full");
});

test("processCatalogPayload: delta を applyCatalogDelta で適用する", () => {
  // 既存フルに add operation の delta を適用する
  const current = makeCatalog([{ name: "video", packaging: "loc", isLive: true }]);
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "add", tracks: [{ name: "audio", packaging: "loc", isLive: true }] }],
  };
  const result = processCatalogPayload(current, encodeCatalogDelta(delta));

  assert.equal(result.kind, "delta");
  assert.deepStrictEqual(result.catalog, {
    version: "draft-02",
    // §5.3 で delta update の generatedAt は必須であり、適用後の catalog の generatedAt になる
    generatedAt: 1720367991000,
    tracks: [
      { name: "video", packaging: "loc", isLive: true },
      { name: "audio", packaging: "loc", isLive: true },
    ],
  });
});

/**
 * draft-ietf-moq-msf-02 §5.2.9 / §5.2.10:
 * delta 適用後のグループ内の targetLatency / buffers の不一致を、変数指定なしの
 * 購読側でも拒否し、直前のカタログを保つ。
 */
test("processCatalogPayload: グループ内の遅延 / バッファ不一致の delta を拒否し current を保つ", () => {
  interface GroupConflictCase {
    current: MediaSubscriberCatalog;
    delta: CatalogDelta;
    pattern: RegExp;
  }
  const cases: GroupConflictCase[] = [
    {
      current: makeCatalog([
        { name: "v1", packaging: "loc", isLive: true, renderGroup: 1, targetLatency: 100 },
        { name: "v2", packaging: "loc", isLive: true, renderGroup: 1, targetLatency: 100 },
      ]),
      delta: {
        deltaUpdate: true,
        generatedAt: 1,
        operations: [{ type: "update", tracks: [{ parentName: "v1", targetLatency: 200 }] }],
      },
      pattern: /tracks in renderGroup 1 must have identical targetLatency per §5\.2\.9/,
    },
    {
      current: makeCatalog([
        { name: "a1", packaging: "loc", isLive: true, altGroup: 2, buffers: { target: 100 } },
        { name: "a2", packaging: "loc", isLive: true, altGroup: 2, buffers: { target: 100 } },
      ]),
      delta: {
        deltaUpdate: true,
        generatedAt: 1,
        operations: [{ type: "update", tracks: [{ parentName: "a1", buffers: { target: 200 } }] }],
      },
      pattern: /tracks in altGroup 2 must have identical buffers per §5\.2\.10/,
    },
  ];
  for (const { current, delta, pattern } of cases) {
    const result = processCatalogPayload(current, encodeCatalogDelta(delta));

    assert.equal(result.kind, "error");
    assert.strictEqual(result.catalog, current, "直前のカタログを保つ");
    assert.isTrue(result.kind === "error" && result.error instanceof Error);
    if (result.kind === "error") {
      assert.match(result.error.message, pattern);
    }
  }
});

test("processCatalogPayload: current=null の delta は ignored になる", () => {
  // フル未受信時の delta はサイレント無視（error にしない）
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "add", tracks: [{ name: "audio", packaging: "loc", isLive: true }] }],
  };
  const result = processCatalogPayload(null, encodeCatalogDelta(delta));

  assert.equal(result.kind, "ignored");
  assert.equal(result.catalog, null);
});

test("processCatalogPayload: apply 失敗時は current を維持して error を返す", () => {
  // isComplete=true 確定後の add は §5.1.3 で reject される
  const current: Catalog = {
    version: "draft-02",
    tracks: [{ name: "video", packaging: "loc", isLive: true }],
    isComplete: true,
  };
  const delta: CatalogDelta = {
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "add", tracks: [{ name: "audio", packaging: "loc", isLive: true }] }],
  };
  const result = processCatalogPayload(current, encodeCatalogDelta(delta));

  assert.equal(result.kind, "error");
  assert.deepStrictEqual(result.catalog, current);
  assert.ok(result.kind === "error" && result.error instanceof Error);
  if (result.kind === "error") {
    assert.match(result.error.message, /cannot add tracks after isComplete=true/);
  }
});

test("processCatalogPayload: decode 失敗時は current を維持して error を返す", () => {
  // 不正 JSON は decode 失敗として error になる
  const current = makeCatalog([{ name: "video", packaging: "loc", isLive: true }]);
  const result = processCatalogPayload(current, new TextEncoder().encode("not-json"));

  assert.equal(result.kind, "error");
  assert.deepStrictEqual(result.catalog, current);
  assert.ok(result.kind === "error" && result.error instanceof Error);
  if (result.kind === "error") {
    // JSON.parse 由来の SyntaxError が伝播する
    assert.ok(result.error instanceof SyntaxError || /JSON|Unexpected/i.test(result.error.message));
  }
});

test("processCatalogPayload: current=null の decode 失敗も error を返す", () => {
  // catalog 未受信時の不正 payload も error（catalog は null 維持）
  const result = processCatalogPayload(null, new TextEncoder().encode("not-json"));

  assert.equal(result.kind, "error");
  assert.equal(result.catalog, null);
  assert.ok(result.kind === "error" && result.error instanceof Error);
});

test("processCatalogPayload: catalogNamespace の継承で重複する delta は error になる", () => {
  // draft-ietf-moq-msf-02 §5.2.2: track が namespace を宣言しない場合は catalog track の
  // namespace を継承する。継承後の重複 (§5.2.3) を検出するには呼び出し元が namespace を渡す
  const current = makeCatalog([
    { name: "v", packaging: "loc", isLive: true, namespace: "live/room1" },
  ]);
  const delta = encodeCatalogDelta({
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [{ type: "add", tracks: [{ name: "v", packaging: "loc", isLive: true }] }],
  });

  // 継承を渡さないと、namespace 未宣言 (undefined) と "live/room1" は別物とみなされる
  assert.equal(processCatalogPayload(current, delta).kind, "delta");

  const result = processCatalogPayload(current, delta, { catalogNamespace: "live/room1" });
  assert.equal(result.kind, "error");
  if (result.kind === "error") {
    // §5.3 の illogical operation 検査により、重複は add の適用時点で検出される
    assert.match(result.error.message, /add track 'v' already exists in the catalog per §5\.3/);
  }
});

test("processCatalogPayload: 変数と継承を解決した add 重複は後続の remove があっても拒否する (§5.2.2 / §5.2.3 / §5.3 / §5.4)", () => {
  // 名前空間を省略した既存 track は catalogNamespace を継承する。add の %ns% を解決した後は
  // 同じ Full Track Name になるため、後続の remove が重複を解消するとしても add 時点で拒否する
  const current = makeCatalog([{ name: "v", packaging: "loc", isLive: true }]);
  const payload = encodeCatalogDelta({
    deltaUpdate: true,
    generatedAt: 1720367991000,
    operations: [
      {
        type: "add",
        tracks: [{ name: "v", packaging: "loc", isLive: true, namespace: "%ns%" }],
      },
      { type: "remove", tracks: [{ name: "%prefix%" }] },
    ],
  });
  const result = processCatalogPayload(current, payload, {
    catalogNamespace: "ns",
    variables: { prefix: "v", ns: "ns" },
  });

  assert.equal(result.kind, "error");
  assert.strictEqual(result.catalog, current);
  if (result.kind === "error") {
    assert.match(result.error.message, /add track 'v' already exists in the catalog per §5\.3/);
  }
});

test("processCatalogPayload: delta の remove は変数参照でも解決済みの名前でも対象を見つける", () => {
  const initial = processCatalogPayload(
    null,
    encodeCatalog(makeCatalog([{ name: "%prefix%", packaging: "loc", isLive: true }])),
    { catalogNamespace: "ns", variables: { prefix: "v", ns: "ns" } },
  );
  assert.equal(initial.kind, "full");
  if (initial.kind !== "full" || initial.catalog === null) {
    throw new Error("変数を含む full catalog が受理されなかった");
  }
  assert.equal(initial.catalog.tracks[0]?.name, "v");

  // 受け取り時に %prefix% から解決した名前を、後続の delta でも変数参照と解決済みの
  // 名前の両方で照合できる。名前空間も変数参照で指定し、catalogNamespace の継承と照合する
  for (const name of ["%prefix%", "v"]) {
    const result = processCatalogPayload(
      initial.catalog,
      encodeCatalogDelta({
        deltaUpdate: true,
        generatedAt: 1720367991000,
        operations: [{ type: "remove", tracks: [{ name, namespace: "%ns%" }] }],
      }),
      { catalogNamespace: "ns", variables: { prefix: "v", ns: "ns" } },
    );
    assert.equal(result.kind, "delta");
    if (result.kind !== "delta" || result.catalog === null) {
      throw new Error("変数参照の remove が適用されなかった");
    }
    assert.lengthOf(result.catalog.tracks, 0);
  }
});

test("processCatalogPayload: delta の update は変数で親と改名先を照合し、同じ delta の remove で改名後を消せる", () => {
  const current = makeCatalog([{ name: "v", packaging: "loc", isLive: true }]);
  const result = processCatalogPayload(
    current,
    encodeCatalogDelta({
      deltaUpdate: true,
      generatedAt: 1720367991000,
      operations: [
        {
          type: "update",
          tracks: [
            {
              parentName: "%parent%",
              parentNamespace: "%ns%",
              name: "%next%",
              bitrate: 2000,
            },
          ],
        },
        { type: "remove", tracks: [{ name: "w" }] },
      ],
    }),
    {
      catalogNamespace: "ns",
      variables: { parent: "v", next: "w", ns: "ns" },
    },
  );

  assert.equal(result.kind, "delta");
  if (result.kind !== "delta" || result.catalog === null) {
    throw new Error("変数を含む update と remove が適用されなかった");
  }
  assert.lengthOf(result.catalog.tracks, 0);
});

test("processCatalogPayload: delta の clone は変数で親を照合し、追加する値も置換する", () => {
  const current = makeCatalog([{ name: "v", packaging: "loc", isLive: true, namespace: "ns" }]);
  const result = processCatalogPayload(
    current,
    encodeCatalogDelta({
      deltaUpdate: true,
      generatedAt: 1720367991000,
      operations: [
        {
          type: "clone",
          tracks: [
            {
              name: "copy",
              parentName: "%parent%",
              parentNamespace: "%ns%",
              label: "%label%",
            } as unknown as CatalogTrack,
          ],
        },
      ],
    }),
    { variables: { parent: "v", ns: "ns", label: "copy-label" } },
  );

  assert.equal(result.kind, "delta");
  assert.equal(result.catalog?.tracks.length, 2);
  assert.equal(result.catalog?.tracks[1]?.name, "copy");
  assert.equal(result.catalog?.tracks[1]?.label, "copy-label");
  // clone は packaging を親から継承する
  assert.equal(result.catalog?.tracks[1]?.packaging, "loc");
});

test("processCatalogPayload: 変数を指定しない update は明示した name で改名し、name 省略時や変数参照は置換しない", () => {
  const current = makeCatalog([{ name: "v", packaging: "loc", isLive: true, bitrate: 1000 }]);
  const renamed = processCatalogPayload(
    current,
    encodeCatalogDelta({
      deltaUpdate: true,
      generatedAt: 1720367991000,
      operations: [{ type: "update", tracks: [{ parentName: "v", name: "w", bitrate: 2000 }] }],
    }),
  );
  assert.equal(renamed.kind, "delta");
  if (renamed.kind !== "delta" || renamed.catalog === null) {
    throw new Error("明示した name の update が適用されなかった");
  }
  assert.equal(renamed.catalog.tracks[0]?.name, "w");
  assert.equal(renamed.catalog.tracks[0]?.bitrate, 2000);

  const kept = processCatalogPayload(
    renamed.catalog,
    encodeCatalogDelta({
      deltaUpdate: true,
      generatedAt: 1720367991000,
      operations: [{ type: "update", tracks: [{ parentName: "w", bitrate: 3000 }] }],
    }),
  );
  assert.equal(kept.kind, "delta");
  if (kept.kind !== "delta" || kept.catalog === null) {
    throw new Error("name を省略した update が適用されなかった");
  }
  assert.equal(kept.catalog.tracks[0]?.name, "w");
  assert.equal(kept.catalog.tracks[0]?.bitrate, 3000);

  // 変数を指定しない場合は、明示した %next% を置換せずにそのまま保持する
  const unresolved = processCatalogPayload(
    kept.catalog,
    encodeCatalogDelta({
      deltaUpdate: true,
      generatedAt: 1720367991000,
      operations: [{ type: "update", tracks: [{ parentName: "w", name: "%next%" }] }],
    }),
  );
  assert.equal(unresolved.kind, "delta");
  assert.equal(unresolved.catalog?.tracks[0]?.name, "%next%");
});

test("processCatalogPayload: update の変数で解決した改名先が既存トラックと重複すれば後続の remove があっても拒否する", () => {
  const current = makeCatalog([
    { name: "v", packaging: "loc", isLive: true },
    { name: "w", packaging: "loc", isLive: true },
  ]);
  const result = processCatalogPayload(
    current,
    encodeCatalogDelta({
      deltaUpdate: true,
      generatedAt: 1720367991000,
      operations: [
        { type: "update", tracks: [{ parentName: "v", name: "%next%" }] },
        { type: "remove", tracks: [{ name: "w" }] },
      ],
    }),
    { variables: { next: "w" } },
  );

  assert.equal(result.kind, "error");
  assert.strictEqual(result.catalog, current);
  if (result.kind === "error") {
    assert.match(result.error.message, /update track 'w' already exists in the catalog per §5\.3/);
  }
});

test("processCatalogPayload: 変数で解決した add が publishTracks と重複すれば後続の remove があっても拒否する", () => {
  const current: Catalog = {
    ...makeCatalog([{ name: "keep", packaging: "loc", isLive: true }]),
    publishTracks: [{ name: "v", packaging: "loc", isLive: true, namespace: "ns" }],
  };
  const result = processCatalogPayload(
    current,
    encodeCatalogDelta({
      deltaUpdate: true,
      generatedAt: 1720367991000,
      operations: [
        {
          type: "add",
          tracks: [{ name: "%prefix%", packaging: "loc", isLive: true }],
        },
        { type: "remove", tracks: [{ name: "v" }] },
      ],
    }),
    { catalogNamespace: "ns", variables: { prefix: "v" } },
  );

  assert.equal(result.kind, "error");
  assert.strictEqual(result.catalog, current);
  if (result.kind === "error") {
    assert.match(result.error.message, /add track 'v' already exists in the catalog per §5\.3/);
  }
});

test("processCatalogPayload: 契約外の未置換 current でも置換後の継承 namespace 重複を最終検査で拒否する", () => {
  // 通常 current は同じ変数で置換済みだが、直接呼び出しで未置換の current が渡された場合の
  // 防御として、置換後は名前空間を継承して同じ Full Track Name になる add を受理しない
  const current = makeCatalog([{ name: "%prefix%", packaging: "loc", isLive: true }]);
  const result = processCatalogPayload(
    current,
    encodeCatalogDelta({
      deltaUpdate: true,
      generatedAt: 1720367991000,
      operations: [
        {
          type: "add",
          tracks: [{ name: "v", packaging: "loc", isLive: true, namespace: "ns" }],
        },
      ],
    }),
    { catalogNamespace: "ns", variables: { prefix: "v" } },
  );

  assert.equal(result.kind, "error");
  assert.strictEqual(result.catalog, current);
  if (result.kind === "error") {
    assert.match(result.error.message, /duplicate track name 'v' under namespace 'ns'/);
  }
});

test("processCatalogPayload: 契約外の未置換 current でも置換後の publishTracks との継承 namespace 重複を最終検査で拒否する", () => {
  // 未置換の current を渡す契約外の入力でも、置換前は名前が異なり名前空間も継承前なので
  // 重複として見えない。置換後に catalogNamespace を継承して同じ Full Track Name になる
  const current: Catalog = {
    ...makeCatalog([{ name: "%prefix%", packaging: "loc", isLive: true }]),
    publishTracks: [{ name: "v", packaging: "loc", isLive: true, namespace: "ns" }],
  };
  const result = processCatalogPayload(
    current,
    encodeCatalogDelta({
      deltaUpdate: true,
      generatedAt: 1720367991000,
      operations: [{ type: "add", tracks: [{ name: "keep", packaging: "loc", isLive: true }] }],
    }),
    { catalogNamespace: "ns", variables: { prefix: "v" } },
  );

  assert.equal(result.kind, "error");
  assert.strictEqual(result.catalog, current);
  if (result.kind === "error") {
    assert.match(
      result.error.message,
      /duplicate track name 'v' under namespace 'ns' in publishTracks/,
    );
  }
});

test("processCatalogPayload: depends と accessibility の変数も置換する (§5.4)", () => {
  const payload = encodeRaw({
    version: "draft-02",
    tracks: [
      {
        name: "video",
        packaging: "loc",
        isLive: true,
        depends: ["%dep%"],
        accessibility: [{ scheme: "urn:scte:dash:cc:cea-608:2015", value: "%caption%" }],
      },
      { name: "%dep%", packaging: "loc", isLive: true },
    ],
  });
  const result = processCatalogPayload(null, payload, {
    variables: { dep: "audio", caption: "cc1" },
  });

  assert.equal(result.kind, "full");
  if (result.kind !== "full" || result.catalog === null) {
    throw new Error("変数を含む full catalog が受理されなかった");
  }
  const video = result.catalog.tracks[0];
  assert.deepEqual(video?.depends, ["audio"]);
  assert.equal(video?.accessibility?.[0]?.value, "cc1");
});

test("catalog の delta 適用: catalog namespace を継承して重複を検出し、onError へ通知する", () => {
  // MediaSubscriberOptions.namespace を "/" で連結した値を継承に使う (実装固有の規約)
  const { control, catalogs, errors } = createDeltaTestSubscriber(["live", "room1"]);

  // フル: namespace を明示した track
  void control.handleCatalogObject({
    ...makeCatalogObject(0n, 0n),
    payload: encodeCatalog(
      makeCatalog([{ name: "v", packaging: "loc", isLive: true, namespace: "live/room1" }]),
    ),
  });
  assert.equal(catalogs.length, 1);
  const applied = control.receivedCatalog;

  // delta: 同じ名前の track を namespace を宣言せずに add する (継承後の重複)
  void control.handleCatalogObject({
    ...makeCatalogObject(0n, 1n),
    payload: encodeCatalogDelta({
      deltaUpdate: true,
      generatedAt: 1720367991000,
      operations: [{ type: "add", tracks: [{ name: "v", packaging: "loc", isLive: true }] }],
    }),
  });

  assert.equal(errors.length, 1);
  // §5.3 の illogical operation 検査により、重複は add の適用時点で検出される
  assert.match(errors[0].message, /add track 'v' already exists in the catalog per §5\.3/);
  // 適用しない (receivedCatalog も onCatalog も動かない)
  assert.strictEqual(control.receivedCatalog, applied);
  assert.equal(catalogs.length, 1);
});

test("catalog の delta 適用: 継承して重複しない delta は適用する", () => {
  // 既存 track の namespace が catalog のものと違えば、継承しても重複しない (過剰な拒否のガード)
  const { control, catalogs, errors } = createDeltaTestSubscriber(["live", "room1"]);

  void control.handleCatalogObject({
    ...makeCatalogObject(0n, 0n),
    payload: encodeCatalog(
      makeCatalog([{ name: "v", packaging: "loc", isLive: true, namespace: "live/room2" }]),
    ),
  });
  void control.handleCatalogObject({
    ...makeCatalogObject(0n, 1n),
    payload: encodeCatalogDelta({
      deltaUpdate: true,
      generatedAt: 1720367991000,
      operations: [{ type: "add", tracks: [{ name: "v", packaging: "loc", isLive: true }] }],
    }),
  });

  assert.deepEqual(errors, []);
  assert.equal(catalogs.length, 2);
  assert.equal(control.receivedCatalog?.tracks.length, 2);
});

test("catalog の delta 適用: 空文字の namespace は invalid になる (§5.2.2)", () => {
  // §5.2.2: The string MUST yield between 1 and 32 fields, and every field MUST be non-empty.
  // draft-01 は空文字の namespace を「未宣言とは別の値」として受理していたが、draft-02 では
  // catalog を invalid にする
  const { control, catalogs, errors } = createDeltaTestSubscriber([]);

  void control.handleCatalogObject({
    ...makeCatalogObject(0n, 0n),
    payload: encodeCatalog(makeCatalog([{ name: "v", packaging: "loc", isLive: true }])),
  });
  void control.handleCatalogObject({
    ...makeCatalogObject(0n, 1n),
    payload: encodeCatalogDelta({
      deltaUpdate: true,
      generatedAt: 1720367991000,
      operations: [
        {
          type: "add",
          tracks: [{ name: "v", packaging: "loc", isLive: true, namespace: "live/room1" }],
        },
      ],
    }),
  });

  assert.deepEqual(errors, []);
  assert.equal(catalogs.length, 2);
  assert.equal(control.receivedCatalog?.tracks.length, 2);

  // 空文字の namespace を持つ track は invalid であり、catalog として受理しない
  // (encodeCatalog が自己 decode で拒否するため、wire に載せた時点でエラーになる)
  assert.throws(() =>
    encodeCatalog(makeCatalog([{ name: "w", packaging: "loc", isLive: true, namespace: "" }])),
  );
  assert.deepEqual(errors, []);
});

/**
 * delta 適用の検証用の制御口
 *
 * `handleCatalogObject` は private であるため、この形にキャストして呼ぶ。
 */
interface SubscriberCatalogDeltaControl {
  receivedCatalog: MediaSubscriberCatalog | null;
  handleCatalogObject(obj: MoqtObject): Promise<void>;
}

/**
 * delta 適用のテスト用に購読者を作る
 *
 * `catalogs` と `errors` は利用者へ通知された内容の確認に使う。
 *
 * @param namespace 購読する Track Namespace のフィールド列
 * @returns 制御口と、通知された catalog / error
 */
function createDeltaTestSubscriber(namespace: string[]): {
  control: SubscriberCatalogDeltaControl;
  catalogs: MediaSubscriberCatalog[];
  errors: Error[];
} {
  const { subscriber, catalogs, errors } = createTestSubscriber({ namespace });
  return {
    control: subscriber as unknown as SubscriberCatalogDeltaControl,
    catalogs,
    errors,
  };
}

test("processCatalogPayload: CMSF のフル catalog を decode して置換する", () => {
  const fixture = makeLocmafVideoFixture();
  const bytes = encodeCmsfCatalog(fixture.catalog);
  const result = processCatalogPayload(null, bytes);

  assert.equal(result.kind, "full");
  if (result.kind === "full" && isCmsfCatalog(result.catalog)) {
    assert.equal(result.catalog.tracks.length, 1);
    assert.equal(result.catalog.tracks[0]?.packaging, "locmaf");
    assert.equal(result.catalog.initDataList?.length, 1);
  } else {
    assert.fail("expected a CMSF full catalog");
  }
});

test("processCatalogPayload: CMSF catalog の delta update と catalogVariables は未対応として拒否する", () => {
  const fixture = makeLocmafVideoFixture();
  const bytes = encodeCmsfCatalog(fixture.catalog);

  // CMSF の delta は packaging の検証より前に CMSF の未対応 delta として拒否する
  const cmsfDelta = processCatalogPayload(
    null,
    new TextEncoder().encode(
      JSON.stringify({
        deltaUpdate: [{ type: "add", tracks: [fixture.track] }],
      }),
    ),
  );
  assert.equal(cmsfDelta.kind, "error");
  if (cmsfDelta.kind === "error") {
    assert.match(cmsfDelta.error.message, /CMSF catalog delta/);
  }

  // CMSF の delta update は CMSF decoder が扱わないため、適用せずエラーにする
  const delta = processCatalogPayload(
    fixture.catalog,
    encodeCatalogDelta({
      deltaUpdate: true,
      generatedAt: 1720367991000,
      operations: [
        {
          type: "add",
          tracks: [{ name: "extra", packaging: "loc", isLive: true }],
        },
      ],
    }),
  );
  assert.equal(delta.kind, "error");
  if (delta.kind === "error") {
    assert.match(delta.error.message, /CMSF catalog delta/);
  }

  // CMSF の変数置換は未対応であり、未置換のまま適用しない
  const variables = processCatalogPayload(null, bytes, {
    variables: { token: "abc" },
  });
  assert.equal(variables.kind, "error");
  if (variables.kind === "error") {
    assert.match(variables.error.message, /catalogVariables is not supported for CMSF/);
  }
});

test("handleCatalogObject: CMSF フル catalog を保存して onCatalog に渡す", async () => {
  const fixture = makeLocmafVideoFixture();
  const { control, catalogs, errors } = createDeltaTestSubscriber([]);
  await control.handleCatalogObject({
    ...makeCatalogObject(0n, 0n),
    payload: encodeCmsfCatalog(fixture.catalog),
  });
  assert.deepEqual(errors, []);
  assert.equal(catalogs.length, 1);
  const catalog = catalogs[0];
  assert.isDefined(catalog);
  if (catalog !== undefined) {
    assert.isTrue(isCmsfCatalog(catalog));
  }
});

/**
 * draft-einarsson-moq-locmaf-02 §5 / draft-ietf-moq-msf-02 §5.2.4.1:
 * locmaf は loc 専用の (packaging, role) 必須表を適用しない。framerate のない video と
 * lang のない audiodescription を、CMSF のカタログ検証と購読時の処理で受理し、
 * 省略した項目が省略されたままになることを確認する。
 * 仕様の節番号と要件は将来の版で変わり得る。
 */
test("processCatalogPayload: locmaf は framerate と lang を省略したまま受理する", () => {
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
    ],
    initDataList: [
      { id: "init-video", type: "inline", data: "AAAA" },
      { id: "init-audio", type: "inline", data: "BBBB" },
    ],
  };

  const result = processCatalogPayload(null, encodeCmsfCatalog(catalog));
  assert.equal(result.kind, "full");
  if (result.kind !== "full" || result.catalog === null) {
    throw new Error("locmaf の CMSF catalog が受理されなかった");
  }
  assert.isTrue(isCmsfCatalog(result.catalog));
  assert.isUndefined(result.catalog.tracks[0]?.framerate);
  assert.isUndefined(result.catalog.tracks[1]?.lang);
});

/**
 * draft-ietf-moq-msf-02 §5.4.2 / §11.1.1:
 * fragment の `cat` は予約パラメータだが変数としても使える。`catalogAuthInfoForSetupToken`
 * が生成した `%cat%` を、`catalogVariablesFromFragment` の結果で authInfo と他のフィールドの
 * 両方から置換できることを高レベル購読で確認する。
 * 仕様の節番号と要件は将来の版で変わり得る。
 */
test("handleCatalogObject: fragment 由来の変数で authInfo の %cat% と他のフィールドを置換する", async () => {
  const authInfo = catalogAuthInfoForSetupToken({
    aliasType: AuthorizationTokenAliasType.USE_VALUE,
    tokenType: 1n,
    tokenValue: new Uint8Array([0x01, 0x02, 0x03]),
  });
  if (authInfo === undefined) {
    throw new Error("CAT の authInfo が得られなかった");
  }
  const variables = catalogVariablesFromFragment({
    type: "msf",
    value: "live--catalog&cat=0oRD-_ab",
  });
  const { subscriber, catalogs, errors } = createTestSubscriber({
    namespace: [],
    catalogVariables: variables,
  });
  const control = subscriber as unknown as SubscriberCatalogDeltaControl;
  await control.handleCatalogObject({
    ...makeCatalogObject(0n, 0n),
    payload: encodeCatalog(
      makeCatalog([
        {
          name: "video",
          packaging: "loc",
          isLive: true,
          label: "%cat%",
          authInfo,
        },
      ]),
    ),
  });

  assert.deepEqual(errors, []);
  assert.equal(catalogs.length, 1);
  const track = catalogs[0]?.tracks[0];
  assert.equal(track?.label, "0oRD-_ab");
  assert.deepEqual(track?.authInfo, { cat: "0oRD-_ab" });
});

/**
 * draft-ietf-moq-msf-02 §5.4.1 / §5.4.2:
 * fragment 由来の変数値が許可されない文字を含む場合は購読側で拒否し、値そのものを
 * エラーに含めない。
 * 仕様の節番号と要件は将来の版で変わり得る。
 */
test("handleCatalogObject: 不正な変数値は拒否し、値をエラーに含めない", async () => {
  const variables = catalogVariablesFromFragment({
    type: "msf",
    value: "live--catalog&cat=ali;ce",
  });
  const { subscriber, catalogs, errors } = createTestSubscriber({
    namespace: [],
    catalogVariables: variables,
  });
  const control = subscriber as unknown as SubscriberCatalogDeltaControl;
  await control.handleCatalogObject({
    ...makeCatalogObject(0n, 0n),
    payload: encodeCatalog(
      makeCatalog([{ name: "video", packaging: "loc", isLive: true, label: "%cat%" }]),
    ),
  });

  assert.equal(catalogs.length, 0);
  assert.equal(errors.length, 1);
  const error = errors[0];
  if (error === undefined) {
    throw new Error("変数値のエラーが通知されなかった");
  }
  assert.include(error.message, "invalid variable value for 'cat'");
  assert.include(error.message, "contains disallowed characters per §5.4.1");
  assert.notInclude(error.message, "ali;ce");
});

// ============================================================================
// isVideoKeyFrameObject（draft-ietf-moq-loc-05 §2.2 / §2.3.2.2 / §4.2）
// ============================================================================

/**
 * draft-ietf-moq-loc-05 §2.2 / §2.3.2.2 と draft-ietf-moq-msf-02 §6.2 / §4.1:
 * VIDEO_FRAME_MARKING は任意の Property であり、draft-ietf-moq-msf-02 も要求しない。無い場合は
 * Group 先頭の Object ID 0 (Group ID は IDR 境界で +1 され、Object ID は Group
 * 先頭で 0 に戻る) をキーフレームとして扱い、それ以外はデルタにする。
 */
test("isVideoKeyFrameObject: Frame Marking が無ければ Object ID 0 をキーフレームにする", () => {
  assert.isTrue(isVideoKeyFrameObject(0n, undefined));
  assert.isFalse(isVideoKeyFrameObject(1n, undefined));
  assert.isFalse(isVideoKeyFrameObject(30n, undefined));
});

/**
 * Frame Marking がある場合はその isIndependent を優先する
 * (Object ID 0 でも delta と言えば delta、Object ID 0 以外でも key と言えば key)。
 */
test("isVideoKeyFrameObject: Frame Marking がある場合は isIndependent を優先する", () => {
  assert.isTrue(isVideoKeyFrameObject(0n, keyFrameMarking));
  assert.isFalse(isVideoKeyFrameObject(0n, deltaFrameMarking));
  assert.isTrue(isVideoKeyFrameObject(3n, keyFrameMarking));
  assert.isFalse(isVideoKeyFrameObject(3n, deltaFrameMarking));
});

// ============================================================================
// resolveNewGroupRequestValue（draft-ietf-moq-transport-23 §9.19.19）
// ============================================================================

/**
 * §9.19.19 (NEW GROUP REQUEST Parameter):
 * "It represents the largest Group ID in the Track known by the subscriber, plus 1.
 *  A value of 0 indicates that the subscriber has no Group information for the Track."
 *
 * 購読者が知る最大 Group ID は、購読で受信した Object の最大 Location (§3.1.4) と
 * LARGEST_OBJECT で報告された最大 Location (§9.19.17) の大きい方である。
 */
test("resolveNewGroupRequestValue: 受信と LARGEST_OBJECT の大きい方の次の Group になる", () => {
  // 受信した Object の方が進んでいる場合
  assert.equal(
    resolveNewGroupRequestValue({ group: 41n, object: 3n }, { group: 40n, object: 9n }),
    42n,
  );
  // LARGEST_OBJECT の方が進んでいる場合 (購読直後はこちら)
  assert.equal(
    resolveNewGroupRequestValue({ group: 40n, object: 0n }, { group: 41n, object: 3n }),
    42n,
  );
  // Group ID が同じときは Object ID の大小で値が変わらない (Group ID + 1 を作るため)
  assert.equal(
    resolveNewGroupRequestValue({ group: 41n, object: 0n }, { group: 41n, object: 7n }),
    42n,
  );
});

/**
 * 片方だけ分かっていればその値を使い、Group 情報がまったく無ければ 0 を送る
 * (§9.19.19 の「購読者は Group 情報を持たない」)。
 */
test("resolveNewGroupRequestValue: 片方だけでも使う", () => {
  assert.equal(resolveNewGroupRequestValue({ group: 7n, object: 0n }, null), 8n);
  assert.equal(resolveNewGroupRequestValue(null, { group: 7n, object: 0n }), 8n);
  assert.equal(resolveNewGroupRequestValue(null, null), 0n);
});

// ============================================================================
// resolveAuthorizationToken（draft-ietf-moq-msf-02 §5.2.42 / §11.5.2 / §11.5.4）
// ============================================================================

test("resolveAuthorizationToken: authInfo 未指定は認可不要で undefined", async () => {
  assert.equal(await resolveAuthorizationToken(undefined), undefined);
});

test("resolveAuthorizationToken: 空の authInfo は認可不要で undefined", async () => {
  assert.equal(await resolveAuthorizationToken({}), undefined);
});

test("resolveAuthorizationToken: authInfo あり・コールバック未提供は throw（§11.5.4）", async () => {
  // トークン欠落時のエラーが呼び出し元に伝わることを検証する
  let error: unknown;
  try {
    await resolveAuthorizationToken({ "privacy-pass": {} });
  } catch (e) {
    error = e;
  }
  assert.ok(error instanceof Error);
  assert.ok(error.message.includes("no getAuthorizationToken callback was provided"));
});

test("resolveAuthorizationToken: コールバックが undefined を返すと throw（§11.5.4）", async () => {
  let error: unknown;
  try {
    await resolveAuthorizationToken({ cat: {} }, () => undefined);
  } catch (e) {
    error = e;
  }
  assert.ok(error instanceof Error);
  assert.ok(error.message.includes("getAuthorizationToken returned no token"));
});

test("resolveAuthorizationToken: コールバックが返したトークンを解決する", async () => {
  const token = useValueToken();
  const resolved = await resolveAuthorizationToken({ "privacy-pass": {} }, () => token);
  assert.equal(resolved, token);
});

test("resolveAuthorizationToken: 非同期コールバックにも対応する", async () => {
  const token = useValueToken();
  const resolved = await resolveAuthorizationToken({ cat: {} }, async () => token);
  assert.equal(resolved, token);
});

// draft-ietf-moq-msf-02 §11.5.3: コールバックが無い場合は、SETUP Option (0x03) として
// 送ったトークン (MOQT URI の msf fragment の `cat` など) を既定のトークンとして使う
test("resolveAuthorizationToken: コールバックが無ければ SETUP のトークンを使う", async () => {
  const token = useValueToken();
  const resolved = await resolveAuthorizationToken({ cat: {} }, undefined, token);
  assert.equal(resolved, token);
});

// 明示のコールバックは SETUP のトークンより優先する (§11.5.2: 取得方法は呼び出し側が決める)
test("resolveAuthorizationToken: コールバックは SETUP のトークンより優先する", async () => {
  const callbackToken = useValueToken();
  const setupToken = useValueToken();
  const resolved = await resolveAuthorizationToken({ cat: {} }, () => callbackToken, setupToken);
  assert.equal(resolved, callbackToken);
});

// コールバックが undefined を返した場合は、SETUP のトークンがあってもエラーにする
// (§11.5.4: トークンを取得できない場合の失敗を握らない)
test("resolveAuthorizationToken: コールバックが undefined を返したら SETUP のトークンでも throw", async () => {
  let error: unknown;
  try {
    await resolveAuthorizationToken({ cat: {} }, () => undefined, useValueToken());
  } catch (e) {
    error = e;
  }
  assert.ok(error instanceof Error);
  assert.ok(error.message.includes("getAuthorizationToken returned no token"));
});

// authInfo が無ければ認可は不要であり、SETUP のトークンも付与しない (§5.2.42)
test("resolveAuthorizationToken: authInfo が無ければ SETUP のトークンを使わない", async () => {
  assert.equal(await resolveAuthorizationToken(undefined, undefined, useValueToken()), undefined);
  assert.equal(await resolveAuthorizationToken({}, undefined, useValueToken()), undefined);
});

/**
 * 音声の cache 境界の検証用の制御口
 *
 * `subscribeMediaTracks` を実際に駆動し、SUBSCRIBE_OK の LARGEST_OBJECT を境界として
 * 設定させる。Session は購読の確立と Object のコールバックの捕捉だけを持つ最小の代役で
 * ある (モジュール置換は行わない)。
 */
interface SubscriberAudioCatchUpControl extends SubscriberInitialConfigControl {
  session: Session | null;
  audioTrackInfo: CatalogTrack | null;
  sessionGeneration: number;
  subscribeMediaTracks(startGeneration: number): Promise<void>;
}

/** 音声の cache 境界を検証するための組 */
interface AudioCatchUpHarness {
  readonly subscriber: MediaSubscriberImpl;
  readonly control: SubscriberAudioCatchUpControl;
  /** 購読の Object コールバックへ Object を流す */
  readonly deliver: (obj: MoqtObject, delivery?: AudioDelivery) => void;
  /** 復号へ渡った Object の payload の先頭バイトと引数の個数 (到着順) */
  readonly decoded: RecordedDecodeCall[];
}

/**
 * 音声の cache 境界を検証する組を作る
 *
 * 購読のたびに `boundaries` の次の要素を SUBSCRIBE_OK の LARGEST_OBJECT として返す。
 * `onSubscribe` は購読の確立中 (SUBSCRIBE_OK を返す前) に呼ばれ、前の購読の境界が
 * 残っていないかを確かめるために Object を届ける。
 */
function createAudioCatchUpHarness(options: {
  boundaries: readonly (Location | null)[];
  onSubscribe?: (deliver: (obj: MoqtObject) => void, subscriptionIndex: number) => void;
}): AudioCatchUpHarness {
  const subscriber = createTestSubscriber({
    audio: { codec: "opus" },
  }).subscriber;
  const control = subscriber as unknown as SubscriberAudioCatchUpControl;
  const decoded = installRecordingAudioDecoder(control);
  control.audioTrackInfo = { name: "audio", packaging: "loc", isLive: true, codec: "opus" };
  let objectCallback: ((obj: MoqtObject) => void) | null = null;
  let datagramCallback: ((obj: MoqtObject) => void) | null = null;
  let subscriptionIndex = 0;
  control.session = {
    subscribe: async (...args: Parameters<Session["subscribe"]>): Promise<Subscriber> => {
      objectCallback = args[2].object;
      datagramCallback = args[2].datagram ?? null;
      const largestLocation = options.boundaries[subscriptionIndex] ?? null;
      // 購読の確立中に届く Object を、前の購読の境界が残っていない状態で受け取れるか
      options.onSubscribe?.((obj) => objectCallback?.(obj), subscriptionIndex);
      subscriptionIndex++;
      return {
        state: "active",
        largestLocation,
        trackProperties: [],
        unsubscribe: async () => {},
      } as unknown as Subscriber;
    },
  } as unknown as Session;
  return {
    subscriber,
    control,
    deliver: (obj, delivery = "datagram") => {
      if (delivery === "datagram") {
        datagramCallback?.(obj);
        return;
      }
      objectCallback?.(obj);
    },
    decoded,
  };
}

/**
 * draft-ietf-moq-loc-05 Table 1 / §2.3.2.1:
 * VIDEO_CONFIG は Track Property でも届く。SUBSCRIBE_OK の Track Property を初期 configure に
 * 反映し、その完了までに届いた Object を保留して復号に渡す (最初の Object を捨てない)。
 */
test("applyInitialVideoConfig: Track Property の VIDEO_CONFIG が初期 configure に渡り保留中の Object が復号される", async () => {
  const subscriber = createTestSubscriber({
    video: {},
  }).subscriber;
  const control = subscriber as unknown as SubscriberInitialConfigControl;
  const configured: Uint8Array[] = [];
  const decoded: number[] = [];
  control.videoDecoder = {
    configure: async (_codec, _width, _height, description) => {
      configured.push(description === undefined ? new Uint8Array(0) : new Uint8Array(description));
    },
    decode: (payload) => {
      decoded.push(payload[0] ?? -1);
    },
  };
  control.videoDecoderConfigured = true;
  control.videoTrackInfo = makeVideoTrackInfo({ codec: "av01.0.04M.08" });
  // subscribeMediaTracks が購読要求より前に有効化する状態を再現する
  // (有効化の配線は subscribeMediaTracks のテストで固定し、ここでは保留キューと
  //  解放の挙動だけを検証する)
  control.videoInitialConfigPending = true;
  control.trackSubscriptions.video = {
    trackProperties: [
      {
        id: LOC.LOCPropertyId.VIDEO_CONFIG,
        data: new Uint8Array([1, 2, 3]),
      },
    ],
  };

  // 保留中に届いた Object は decode に渡らず、到着順で保持される
  control.handleVideoObject(makeIdentifiedObject(0n, 0x11));
  control.handleVideoObject(makeIdentifiedObject(1n, 0x22));
  assert.deepEqual(decoded, []);

  await control.applyInitialVideoConfig();

  // 初期 configure に Track Property の config が渡る
  assert.equal(configured.length, 1);
  assert.deepEqual(Array.from(configured[0] ?? []), [1, 2, 3]);
  // 保留していた Object が到着順に復号される (再構成で捨てられない)
  assert.deepEqual(decoded, [0x11, 0x22]);
});

/**
 * draft-ietf-moq-loc-05 Table 1 / §2.3.2.1:
 * subscribeMediaTracks は購読確立直後 (SUBSCRIBE_OK の trackProperties 取得後) に
 * 初期 configure を適用する。最小の Session 代役で subscribe の戻り値を与え、
 * 配線 (setupDecoders が有効化した保留 → 購読直後の適用 → 解放) を固定する。
 */
test("subscribeMediaTracks: SUBSCRIBE_OK の Track Property を購読直後に初期 configure へ適用する", async () => {
  const subscriber = createTestSubscriber({
    video: { codec: "av1" },
  }).subscriber;
  const control = subscriber as unknown as SubscriberInitialConfigControl & {
    session: {
      subscribe(
        namespace: string[],
        trackName: string,
        callbacks: { object: (obj: MoqtObject) => void },
      ): Promise<{ trackProperties: { id: bigint; data?: Uint8Array }[] }>;
    } | null;
    videoTrackInfo: CatalogTrack | null;
    sessionGeneration: number;
    subscribeMediaTracks(startGeneration: number): Promise<void>;
  };
  const configured: Uint8Array[] = [];
  const decoded: number[] = [];
  control.videoDecoder = {
    configure: async (_codec, _width, _height, description) => {
      configured.push(description === undefined ? new Uint8Array(0) : new Uint8Array(description));
    },
    decode: (payload) => {
      decoded.push(payload[0] ?? -1);
    },
  };
  control.videoDecoderConfigured = true;
  control.videoTrackInfo = makeVideoTrackInfo({ codec: "av01.0.04M.08" });
  // 購読確立前に配送された Object を購読直後に流す (保留に積まれることを確認する)
  control.session = {
    subscribe: async (_namespace, _trackName, callbacks) => {
      // 購読要求より前に保留が有効化されている (購読確立前の配送も取りこぼさない)
      assert.isTrue(control.videoInitialConfigPending);
      callbacks.object(makeIdentifiedObject(0n, 0x77));
      return {
        trackProperties: [{ id: LOC.LOCPropertyId.VIDEO_CONFIG, data: new Uint8Array([3, 3]) }],
      } as unknown as { trackProperties: { id: bigint; data?: Uint8Array }[] };
    },
  };

  await control.subscribeMediaTracks(control.sessionGeneration);

  // 購読直後に Track Property の config が適用され、保留していた Object が復号される
  assert.equal(configured.length, 1);
  assert.deepEqual(Array.from(configured[0] ?? []), [3, 3]);
  assert.deepEqual(decoded, [0x77]);
  assert.isFalse(control.videoInitialConfigPending);
});

/**
 * draft-ietf-moq-loc-05 Table 1 / §2.3.3.1:
 * subscribeMediaTracks は音声でも購読確立直後に初期 configure を適用する。
 * 映像側と同じ配線 (購読要求前の保留有効化 → 購読直後の適用 → 到着順の解放) を固定する。
 */
test("subscribeMediaTracks: 音声も SUBSCRIBE_OK の Track Property を購読直後に適用する", async () => {
  const subscriber = createTestSubscriber({
    audio: { codec: "opus" },
  }).subscriber;
  const control = subscriber as unknown as SubscriberInitialConfigControl & {
    session: {
      subscribe(
        namespace: string[],
        trackName: string,
        callbacks: { object: (obj: MoqtObject) => void },
      ): Promise<{ trackProperties: { id: bigint; data?: Uint8Array }[] }>;
    } | null;
    audioTrackInfo: CatalogTrack | null;
    sessionGeneration: number;
    subscribeMediaTracks(startGeneration: number): Promise<void>;
  };
  const configured: Uint8Array[] = [];
  const decoded: number[] = [];
  control.audioDecoder = {
    configure: async (_codec, _sampleRate, _channels, description) => {
      configured.push(description === undefined ? new Uint8Array(0) : new Uint8Array(description));
    },
    decode: (payload) => {
      decoded.push(payload[0] ?? -1);
    },
  };
  control.audioDecoderConfigured = true;
  control.audioTrackInfo = makeAudioTrackInfo({
    codec: "opus",
    samplerate: 48000,
    channelConfig: "2",
  });
  control.session = {
    subscribe: async (_namespace, _trackName, callbacks) => {
      // 購読要求より前に保留が有効化されている
      assert.isTrue(control.audioInitialConfigPending);
      callbacks.object(makeIdentifiedObject(0n, 0x88));
      return {
        largestLocation: null,
        trackProperties: [{ id: LOC.LOCPropertyId.AUDIO_CONFIG, data: new Uint8Array([6, 6]) }],
      } as unknown as {
        largestLocation: Location | null;
        trackProperties: { id: bigint; data?: Uint8Array }[];
      };
    },
  };

  await control.subscribeMediaTracks(control.sessionGeneration);

  assert.equal(configured.length, 1);
  assert.deepEqual(Array.from(configured[0] ?? []), [6, 6]);
  assert.deepEqual(decoded, [0x88]);
  assert.isFalse(control.audioInitialConfigPending);
});

/**
 * subscribeMediaTracks の購読オプションを捕捉する制御口
 *
 * 音声または映像のトラックを 1 本だけ購読し、`session.subscribe` に渡された
 * options と購読したトラック名を記録する。`authInfo` を渡すと認可が必要な track に
 * なる (§5.2.42)。
 */
function createMediaTrackSubscribeCapture(
  track: "audio" | "video",
  options: { authInfo?: CatalogTrack["authInfo"]; rendezvousTimeout?: number } = {},
): {
  control: SubscriberInitialConfigControl & {
    session: Session | null;
    sessionGeneration: number;
    subscribeMediaTracks(startGeneration: number): Promise<void>;
  };
  captured: Array<SubscribeOptions | undefined>;
  capturedTracks: string[];
} {
  const { authInfo, rendezvousTimeout } = options;
  // exactOptionalPropertyTypes では optional な値に undefined を渡せないため、
  // 値がある場合だけ載せる
  const timeoutOptions = rendezvousTimeout === undefined ? {} : { rendezvousTimeout };
  const subscriber =
    track === "audio"
      ? createTestSubscriber({ audio: { codec: "opus" }, ...timeoutOptions }).subscriber
      : createTestSubscriber({ video: { codec: "av1" }, ...timeoutOptions }).subscriber;
  const control = subscriber as unknown as SubscriberInitialConfigControl & {
    session: Session | null;
    sessionGeneration: number;
    subscribeMediaTracks(startGeneration: number): Promise<void>;
  };
  if (track === "audio") {
    control.audioDecoder = { configure: async () => {}, decode: () => {} };
    control.audioDecoderConfigured = true;
    control.audioTrackInfo = {
      name: "audio",
      packaging: "loc",
      isLive: true,
      codec: "opus",
      samplerate: 48000,
      channelConfig: "2",
      ...(authInfo === undefined ? {} : { authInfo }),
    };
  } else {
    control.videoDecoder = { configure: async () => {}, decode: () => {} };
    control.videoDecoderConfigured = true;
    control.videoTrackInfo = makeVideoTrackInfo({
      codec: "av01.0.04M.08",
      ...(authInfo === undefined ? {} : { authInfo }),
    });
  }
  const captured: Array<SubscribeOptions | undefined> = [];
  const capturedTracks: string[] = [];
  control.session = {
    subscribe: async (...args: Parameters<Session["subscribe"]>): Promise<Subscriber> => {
      capturedTracks.push(args[1]);
      captured.push(args[3]);
      return { largestLocation: null, trackProperties: [] } as unknown as Subscriber;
    },
  } as unknown as Session;
  return { control, captured, capturedTracks };
}

/**
 * draft-ietf-moq-msf-02 §5.2.42 / §11.5.3:
 * authInfo を持つ track の SUBSCRIBE には、SETUP Option (0x03) として送ったトークンを付与する。
 * getAuthorizationToken コールバックが無い場合の既定のトークンになる。
 */
test("subscribeMediaTracks: authInfo を持つ track に SETUP のトークンを付与する", async () => {
  const { control, captured } = createMediaTrackSubscribeCapture("audio", {
    authInfo: { cat: {} },
  });
  const token = useValueToken();
  (
    control.session as unknown as { setupAuthorizationToken: AuthorizationToken | undefined }
  ).setupAuthorizationToken = token;

  await control.subscribeMediaTracks(control.sessionGeneration);

  assert.equal(captured.length, 1);
  assert.equal(captured[0]?.authorizationToken, token);
});

// authInfo を持たない track は認可が不要なため、SETUP のトークンを付与しない (§5.2.42)
test("subscribeMediaTracks: authInfo を持たない track には SETUP のトークンを付与しない", async () => {
  const { control, captured } = createMediaTrackSubscribeCapture("audio");
  (
    control.session as unknown as { setupAuthorizationToken: AuthorizationToken | undefined }
  ).setupAuthorizationToken = useValueToken();

  await control.subscribeMediaTracks(control.sessionGeneration);

  assert.equal(captured.length, 1);
  assert.isUndefined(captured[0]?.authorizationToken);
});

// authInfo があり SETUP にもトークンが無い場合は、購読前にエラーにする (§11.5.4)
test("subscribeMediaTracks: authInfo があり SETUP にもトークンが無ければ throw する", async () => {
  const { control } = createMediaTrackSubscribeCapture("audio", { authInfo: { cat: {} } });

  let error: unknown;
  try {
    await control.subscribeMediaTracks(control.sessionGeneration);
  } catch (e) {
    error = e;
  }

  assert.ok(error instanceof Error);
  assert.ok(error.message.includes("no getAuthorizationToken callback was provided"));
});

/**
 * draft-ietf-moq-transport-23 §9.19.6:
 * rendezvousTimeout を指定すると音声の SUBSCRIBE に RENDEZVOUS_TIMEOUT が載る。
 * 0 の明示も 0 として載せる。
 */
test("subscribeMediaTracks: rendezvousTimeout を音声の SUBSCRIBE に載せる", async () => {
  const cases: Array<{ given: number; expected: bigint }> = [
    { given: 1500, expected: 1500n },
    { given: 0, expected: 0n },
  ];
  for (const { given, expected } of cases) {
    const { control, captured, capturedTracks } = createMediaTrackSubscribeCapture("audio", {
      rendezvousTimeout: given,
    });
    await control.subscribeMediaTracks(control.sessionGeneration);
    assert.equal(captured.length, 1);
    // ヘルパーの分岐が壊れて映像を購読しても通らないよう、トラック名も確認する
    assert.equal(capturedTracks[0], "audio");
    assert.equal(captured[0]?.rendezvousTimeout, expected);
  }
});

// 未指定の場合はパラメータを載せない (relay の既定も 0 だが、明示と省略を区別する)
test("subscribeMediaTracks: rendezvousTimeout 未指定は SUBSCRIBE に載せない", async () => {
  const { control, captured } = createMediaTrackSubscribeCapture("audio");
  await control.subscribeMediaTracks(control.sessionGeneration);

  assert.equal(captured.length, 1);
  assert.isUndefined(captured[0]?.rendezvousTimeout);
});

/**
 * draft-ietf-moq-transport-23 §9.19.6:
 * 映像の SUBSCRIBE にも RENDEZVOUS_TIMEOUT を載せる (音声と同じ経路を使う)。
 */
test("subscribeMediaTracks: rendezvousTimeout を映像の SUBSCRIBE に載せる", async () => {
  const { control, captured, capturedTracks } = createMediaTrackSubscribeCapture("video", {
    rendezvousTimeout: 250,
  });

  await control.subscribeMediaTracks(control.sessionGeneration);

  assert.equal(captured.length, 1);
  // ヘルパーの track 分岐が壊れて音声を購読しても通らないよう、トラック名も確認する
  assert.equal(capturedTracks[0], "video");
  assert.equal(captured[0]?.rendezvousTimeout, 250n);
});

/**
 * draft-ietf-moq-loc-05 §2.3.2.1:
 * 初期 configure で適用済みの config と同じ config を持つ Object では再構成しない。
 */
test("applyInitialVideoConfig: 適用後に同じ config の Object では再構成しない", async () => {
  const subscriber = createTestSubscriber({
    video: {},
  }).subscriber;
  const control = subscriber as unknown as SubscriberInitialConfigControl;
  let configureCount = 0;
  const decoded: number[] = [];
  control.videoDecoder = {
    configure: async () => {
      configureCount++;
    },
    decode: (payload) => {
      decoded.push(payload[0] ?? -1);
    },
  };
  control.videoDecoderConfigured = true;
  control.videoTrackInfo = makeVideoTrackInfo({ codec: "av01.0.04M.08" });
  control.videoInitialConfigPending = true;
  const config = new Uint8Array([9, 9]);
  control.trackSubscriptions.video = {
    trackProperties: [{ id: LOC.LOCPropertyId.VIDEO_CONFIG, data: config }],
  };

  await control.applyInitialVideoConfig();
  assert.equal(configureCount, 1);

  // Object Property に config が無い Object は Track Property の config を使うため再構成しない
  control.handleVideoObject(makeIdentifiedObject(0n, 0x33));
  assert.equal(configureCount, 1);
  assert.deepEqual(decoded, [0x33]);
});

/**
 * draft-ietf-moq-loc-05 Table 1 / §2.3.3.1:
 * 音声側も Track Property の AUDIO_CONFIG を初期 configure に反映し、保留中の Object を復号する。
 */
test("applyInitialAudioConfig: Track Property の AUDIO_CONFIG が初期 configure に渡り保留中の Object が復号される", async () => {
  const subscriber = createTestSubscriber({
    audio: {},
  }).subscriber;
  const control = subscriber as unknown as SubscriberInitialConfigControl;
  const configured: Uint8Array[] = [];
  const decoded: number[] = [];
  control.audioDecoder = {
    configure: async (_codec, _sampleRate, _channels, description) => {
      configured.push(description === undefined ? new Uint8Array(0) : new Uint8Array(description));
    },
    decode: (payload) => {
      decoded.push(payload[0] ?? -1);
    },
  };
  control.audioDecoderConfigured = true;
  control.audioTrackInfo = { name: "audio", packaging: "loc", isLive: true, codec: "opus" };
  control.audioInitialConfigPending = true;
  control.trackSubscriptions.audio = {
    trackProperties: [{ id: LOC.LOCPropertyId.AUDIO_CONFIG, data: new Uint8Array([4, 5]) }],
  };

  control.handleAudioObject(makeIdentifiedObject(0n, 0x66));
  await control.applyInitialAudioConfig();

  assert.equal(configured.length, 1);
  assert.deepEqual(Array.from(configured[0] ?? []), [4, 5]);
  assert.deepEqual(decoded, [0x66]);
});

/**
 * 完了条件: SUBSCRIBE_OK の LARGEST_OBJECT 以前の音声 Object は relay の cache から
 * 届いた分として復号へ渡さず、捨てた数を統計に出す。境界より後の Object は live として
 * 復号する。
 */
test("receiveAudioObject: SUBSCRIBE_OK の LARGEST_OBJECT 以前の音声 Object を復号へ渡さない", async () => {
  const harness = createAudioCatchUpHarness({
    boundaries: [{ group: 1n, object: 1n }],
    onSubscribe: (deliver, subscriptionIndex) => {
      if (subscriptionIndex === 0) {
        // 購読の確立前 (境界を設定する前) に届いて保留された Object も、境界が決まった後の
        // 解放で cache と判定して捨てる
        deliver({ ...makeIdentifiedObject(0n, 0x99), groupId: 1n });
      }
    },
  });
  await harness.control.subscribeMediaTracks(harness.control.sessionGeneration);

  // 境界そのもの、境界より前の位置、前の Group の位置は cache の音声である
  harness.deliver({ ...makeIdentifiedObject(1n, 0x11), groupId: 1n });
  harness.deliver({ ...makeIdentifiedObject(0n, 0x22), groupId: 1n });
  harness.deliver({ ...makeIdentifiedObject(9n, 0x33), groupId: 0n });
  // 境界より後の位置は live である
  harness.deliver({ ...makeIdentifiedObject(2n, 0x44), groupId: 1n });
  harness.deliver({ ...makeIdentifiedObject(0n, 0x55), groupId: 2n });

  assert.deepEqual(
    firstBytesOf(harness.decoded),
    [0x44, 0x55],
    "境界以前の音声だけを復号しないこと",
  );
  const stats = harness.subscriber.getStats().audio;
  assert.equal(stats?.catchUpObjectsSkipped, 4, "保留から解放した分も含めて捨てた数を数えること");
  assert.equal(stats?.framesReceived, 2, "捨てた分を受信数に含めないこと");
});

/**
 * 完了条件: LARGEST_OBJECT が省略された (null の) 購読では、位置によらず全 Object を
 * live として復号する。
 */
test("receiveAudioObject: LARGEST_OBJECT が無い購読では全 Object を live として復号する", async () => {
  const harness = createAudioCatchUpHarness({ boundaries: [null] });
  await harness.control.subscribeMediaTracks(harness.control.sessionGeneration);

  harness.deliver({ ...makeIdentifiedObject(1n, 0x11), groupId: 0n });
  harness.deliver({ ...makeIdentifiedObject(2n, 0x22), groupId: 1n });

  assert.deepEqual(firstBytesOf(harness.decoded), [0x11, 0x22]);
  assert.equal(harness.subscriber.getStats().audio?.catchUpObjectsSkipped, 0);
});

/**
 * 完了条件: 購読を始め直すと前の購読の境界が消える。2 回目の購読の確立中に、前の購読の
 * 境界以前だった位置の Object を届けても捨てず、live として復号する。
 */
test("receiveAudioObject: 購読のやり直しで cache の境界をリセットする", async () => {
  const harness = createAudioCatchUpHarness({
    boundaries: [{ group: 1n, object: 1n }, null],
    onSubscribe: (deliver, subscriptionIndex) => {
      if (subscriptionIndex === 1) {
        // 2 回目の購読の確立中 (SUBSCRIBE_OK を受け取る前) に、前の購読の境界以前だった
        // 位置の Object を届ける。購読の開始で境界を消していなければ捨てられる
        deliver({ ...makeIdentifiedObject(0n, 0x77), groupId: 1n });
      }
    },
  });
  // 1 回目の購読: 境界が設定され、境界以前の Object は捨てる
  await harness.control.subscribeMediaTracks(harness.control.sessionGeneration);
  harness.deliver({ ...makeIdentifiedObject(1n, 0x11), groupId: 1n });
  assert.deepEqual(firstBytesOf(harness.decoded), []);

  // 2 回目の購読: 開始時に境界を消しているため、確立中に届いた Object は live になる
  await harness.control.subscribeMediaTracks(harness.control.sessionGeneration);
  // 2 回目は LARGEST_OBJECT が無いため、確立後の Object も live である
  harness.deliver({ ...makeIdentifiedObject(2n, 0x88), groupId: 2n });

  assert.deepEqual(firstBytesOf(harness.decoded), [0x77, 0x88], "前の購読の境界で捨てないこと");
  assert.equal(harness.subscriber.getStats().audio?.catchUpObjectsSkipped, 1);
});

test("catalog の gzip 圧縮: Object property の MSF_COMPRESSION に従って展開して適用する (§12.1)", async () => {
  const { control, catalogs, errors } = createDeltaTestSubscriber(["live"]);

  const catalog = makeCatalog([{ name: "v", packaging: "loc", isLive: true }]);
  const compressed = await compressGzip(encodeCatalog(catalog));
  await control.handleCatalogObject({
    ...makeCatalogObject(0n, 0n),
    payload: compressed,
    properties: encodeProperties([{ id: MSFPropertyId.MSF_COMPRESSION, value: 1n }]),
  });

  assert.equal(errors.length, 0);
  assert.equal(catalogs.length, 1);
  assert.equal(control.receivedCatalog?.tracks[0]?.name, "v");
});

test("catalog の gzip 圧縮: 未知の値は payload を処理せず onError へ通知する (§12.1)", async () => {
  const { control, catalogs, errors } = createDeltaTestSubscriber(["live"]);

  await control.handleCatalogObject({
    ...makeCatalogObject(0n, 0n),
    payload: new Uint8Array([0xff]),
    properties: encodeProperties([{ id: MSFPropertyId.MSF_COMPRESSION, value: 9n }]),
  });

  assert.equal(catalogs.length, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /unsupported MSF_COMPRESSION algorithm/);
});
