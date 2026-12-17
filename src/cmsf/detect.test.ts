import { assert, test } from "vite-plus/test";
import { encodeCatalog, type Catalog } from "../msf";
import { makeLocmafVideoFixture } from "../testSupport/locmafFixtures";
import { encodeCmsfCatalog } from "./catalog";
import {
  decodeCmsfCatalogIfPresent,
  isCmsfCatalog,
  isCmsfCatalogDeltaPayload,
  isCmsfCatalogTrack,
} from "./detect";

/**
 * テスト用の最小 MSF catalog
 */
function makeMsfCatalog(): Catalog {
  return {
    version: "draft-02",
    tracks: [{ name: "video", packaging: "loc", isLive: true }],
  };
}

test("decodeCmsfCatalogIfPresent: CMSF のフル catalog だけを CMSF としてデコードする", () => {
  const fixture = makeLocmafVideoFixture();
  const decoded = decodeCmsfCatalogIfPresent(encodeCmsfCatalog(fixture.catalog));
  assert.isDefined(decoded);
  assert.equal(decoded?.tracks[0]?.packaging, "locmaf");

  // MSF catalog は undefined を返し、既存の MSF decoder に読ませる
  assert.isUndefined(decodeCmsfCatalogIfPresent(encodeCatalog(makeMsfCatalog())));
});

test("decodeCmsfCatalogIfPresent: delta update、不正な JSON、CMSF でない payload は undefined を返す", () => {
  const encoder = new TextEncoder();
  assert.isUndefined(
    decodeCmsfCatalogIfPresent(
      encoder.encode(
        JSON.stringify({
          deltaUpdate: [],
          generatedAt: 1,
        }),
      ),
    ),
  );
  assert.isUndefined(decodeCmsfCatalogIfPresent(encoder.encode("not-json")));
  assert.isUndefined(
    decodeCmsfCatalogIfPresent(
      encoder.encode(
        JSON.stringify({
          version: "draft-02",
          tracks: [{ name: "video", packaging: "loc", isLive: true }],
          initDataList: [],
        }),
      ),
    ),
  );
});

test("decodeCmsfCatalogIfPresent: CMSF の目印がある不正な catalog は CMSF の検証エラーにする", () => {
  const encoder = new TextEncoder();
  assert.throws(
    () =>
      decodeCmsfCatalogIfPresent(
        encoder.encode(
          JSON.stringify({
            version: "draft-02",
            tracks: [{ name: "video", packaging: "locmaf", isLive: true }],
          }),
        ),
      ),
    /invalid CMSF/,
  );
});

test("isCmsfCatalog と isCmsfCatalogTrack: CMSF の拡張を持つ catalog と track を判定する", () => {
  const fixture = makeLocmafVideoFixture();
  assert.isTrue(isCmsfCatalog(fixture.catalog));
  assert.isTrue(isCmsfCatalogTrack(fixture.track));

  const msf = makeMsfCatalog();
  assert.isFalse(isCmsfCatalog(msf));
  const track = msf.tracks[0];
  assert.isDefined(track);
  if (track !== undefined) {
    assert.isFalse(isCmsfCatalogTrack(track));
  }
});

test("isCmsfCatalogDeltaPayload: CMSF の delta update を判定し、MSF の delta と full catalog は false にする", () => {
  const fixture = makeLocmafVideoFixture();
  const encoder = new TextEncoder();
  const cmsfDelta = encoder.encode(
    JSON.stringify({
      deltaUpdate: [{ type: "add", tracks: [fixture.track] }],
    }),
  );
  assert.isTrue(isCmsfCatalogDeltaPayload(cmsfDelta));
  assert.isTrue(
    isCmsfCatalogDeltaPayload(
      encoder.encode(
        JSON.stringify({
          deltaUpdate: [],
          contentProtections: [],
        }),
      ),
    ),
  );
  assert.isFalse(
    isCmsfCatalogDeltaPayload(
      encoder.encode(
        JSON.stringify({
          deltaUpdate: [
            {
              type: "add",
              tracks: [{ name: "video", packaging: "loc", isLive: true }],
            },
          ],
        }),
      ),
    ),
  );
  assert.isFalse(isCmsfCatalogDeltaPayload(encodeCmsfCatalog(fixture.catalog)));
  // BOM 付きは CMSF として扱わない
  const withBom = new Uint8Array(3 + cmsfDelta.length);
  withBom.set([0xef, 0xbb, 0xbf]);
  withBom.set(cmsfDelta, 3);
  assert.isFalse(isCmsfCatalogDeltaPayload(withBom));
});

test("decodeCmsfCatalogIfPresent: CMSF 独自の track フィールドと SAP Type timeline を目印として判定する", () => {
  const encoder = new TextEncoder();

  // MSF の loc track でも CMSF の max SAP フィールドを持てば CMSF として検証する
  const maxSapCatalog = encoder.encode(
    JSON.stringify({
      version: "draft-02",
      tracks: [
        {
          name: "video",
          packaging: "loc",
          isLive: true,
          maxGrpSapStartingType: 2,
        },
      ],
    }),
  );
  const maxSapDecoded = decodeCmsfCatalogIfPresent(maxSapCatalog);
  assert.isDefined(maxSapDecoded);
  assert.equal(maxSapDecoded?.tracks[0]?.maxGrpSapStartingType, 2);
  if (maxSapDecoded !== undefined) {
    assert.isTrue(isCmsfCatalog(maxSapDecoded));
  }

  // SAP Type timeline の eventType だけでも CMSF の目印になる
  const sapTimelineCatalog = encoder.encode(
    JSON.stringify({
      version: "draft-02",
      tracks: [
        {
          name: "video",
          packaging: "loc",
          isLive: true,
          role: "video",
          codec: "vp09.00.10.08",
          bitrate: 1_000_000,
          framerate: 30,
        },
        {
          name: "video-sap",
          packaging: "eventtimeline",
          isLive: true,
          role: "eventtimeline",
          eventType: "org.ietf.moq.cmsf.sap",
          depends: ["video"],
        },
      ],
    }),
  );
  assert.isDefined(decodeCmsfCatalogIfPresent(sapTimelineCatalog));

  // delta update の track が CMSF の emsg を持てば CMSF の delta として判定する
  assert.isTrue(
    isCmsfCatalogDeltaPayload(
      encoder.encode(
        JSON.stringify({
          generatedAt: 1,
          deltaUpdate: [
            {
              op: "add",
              tracks: [
                {
                  name: "video",
                  packaging: "cmaf",
                  isLive: true,
                  emsg: [{ schemeIdUri: "urn:example:events" }],
                },
              ],
            },
          ],
        }),
      ),
    ),
  );
});
