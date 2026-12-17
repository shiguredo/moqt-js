/**
 * CMSF track の CMAF Header 解決のテスト
 *
 * draft-einarsson-moq-locmaf-02 §6 と draft-ietf-moq-cmsf-02 §3.1: 購読側は initRef から
 * inline または track-property の CMAF Header を取り出し、track_ID / timescale / trex / tenc
 * を解析して LOCMAF の再構成に使う。
 */

import { test, assert } from "vite-plus/test";
import { buildCmafHeader } from "../cmaf";
import {
  decodeCmsfCatalog,
  encodeCmsfCatalog,
  encodeInlineInitData,
  resolveCmsfTrackHeader,
  type CmsfCatalog,
  type CmsfCatalogTrack,
} from "./index";

/**
 * テスト用の locmaf video track を作る
 */
function makeVideoTrack(overrides?: Partial<CmsfCatalogTrack>): CmsfCatalogTrack {
  return {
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
    ...overrides,
  };
}

test("resolveCmsfTrackHeader returns the CMAF Header and parsed track info", () => {
  const built = buildCmafHeader({
    trackId: 7,
    timescale: 1_000_000,
    track: { kind: "video", codec: "vp09.00.10.08", width: 640, height: 360 },
  });
  const catalog = encodeCmsfCatalog({
    version: "draft-02",
    tracks: [makeVideoTrack()],
    initDataList: [{ id: "init-video", type: "inline", data: encodeInlineInitData(built.bytes) }],
  });
  const decoded = decodeCmsfCatalog(catalog);
  const track = decoded.tracks.find((candidate) => candidate.name === "video");
  assert.isDefined(track);
  if (track === undefined) return;
  const resolved = resolveCmsfTrackHeader(decoded, track);
  assert.deepEqual(Array.from(resolved.header), Array.from(built.bytes));
  assert.deepEqual(resolved.trackInfo, built.trackInfo);
});

test("resolveCmsfTrackHeader resolves a track-property CMAF Header", () => {
  const built = buildCmafHeader({
    trackId: 7,
    timescale: 1_000_000,
    track: { kind: "video", codec: "vp09.00.10.08", width: 640, height: 360 },
  });
  const track: CmsfCatalogTrack = {
    name: "video",
    packaging: "cmaf",
    isLive: true,
    role: "video",
    codec: "vp09.00.10.08",
    width: 640,
    height: 360,
    framerate: 30,
    bitrate: 1_000_000,
    initRef: "init-video",
  };
  const catalog: CmsfCatalog = {
    version: "draft-02",
    tracks: [track],
    initDataList: [{ id: "init-video", type: "track-property", data: "0x0D" }],
  };

  const resolved = resolveCmsfTrackHeader(catalog, track, [{ id: 0x0dn, data: built.bytes }]);
  assert.deepEqual(Array.from(resolved.header), Array.from(built.bytes));
  assert.deepEqual(resolved.trackInfo, built.trackInfo);

  // track-property の値が Track Properties に無ければ解決できない
  assert.throws(
    () => resolveCmsfTrackHeader(catalog, track),
    /initRef 'init-video' refers to track property 0x0D, but the track properties do not contain it/,
  );
});

test("resolveCmsfTrackHeader rejects tracks that are not cmaf or locmaf", () => {
  const catalog: CmsfCatalog = {
    version: "draft-02",
    tracks: [
      {
        name: "events",
        packaging: "eventtimeline",
        isLive: true,
        role: "eventtimeline",
        eventType: "com.example.cmsf.test",
        mimeType: "application/json",
      },
    ],
  };
  const track = catalog.tracks[0];
  assert.isDefined(track);
  if (track === undefined) return;
  assert.throws(
    () => resolveCmsfTrackHeader(catalog, track),
    /expected packaging cmaf or locmaf, got 'eventtimeline'/,
  );
});

test("resolveCmsfTrackHeader rejects a cmaf track without initRef", () => {
  const catalog: CmsfCatalog = { version: "draft-02", tracks: [] };
  assert.throws(
    () =>
      resolveCmsfTrackHeader(catalog, {
        name: "video",
        packaging: "cmaf",
        isLive: true,
        role: "video",
        codec: "vp09.00.10.08",
        width: 640,
        height: 360,
        framerate: 30,
        bitrate: 1_000_000,
      }),
    /a cmaf track requires initRef/,
  );
});
