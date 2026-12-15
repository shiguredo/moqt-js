import { test, assert } from "vite-plus/test";
import { deriveHevcCodecString, parseCmafHeader } from "../cmaf";
import { resolveCmsfInlineInitData, type CmsfCatalogTrack } from "../cmsf";
import { assertLocmafMediaCodecSupport, createLocmafCatalog, isLocmafVideoCodec } from "./locmaf";
import { resolveVideoPublishSettings } from "./settings";

/**
 * テスト用の AV1 の LOCMAF 映像トラックを作る
 *
 * catalog の track 宣言と、CMAF Header を作る resolvedVideo の codec 文字列を
 * 一致させる。AV1 の codec 文字列は devtools / 高レベル API の av1 設定と同じ
 * av01.0.04M.08 を使う。
 */
function makeAv1VideoTrack(): CmsfCatalogTrack {
  return {
    name: "video",
    packaging: "locmaf",
    isLive: true,
    role: "video",
    codec: "av01.0.04M.08",
    width: 640,
    height: 480,
    framerate: 30,
    bitrate: 1_000_000,
    packagingMetadata: "version=0.4",
    initRef: "init-video",
  };
}

/**
 * テスト用の H.265 の LOCMAF 映像トラックを作る
 *
 * track 宣言の codec は hvcC から導出する値とあえて変えておく。createLocmafCatalog が
 * videoInit の codec 文字列で track 宣言を上書きすることを確かめるためである。
 */
function makeH265VideoTrack(): CmsfCatalogTrack {
  return {
    name: "video",
    packaging: "locmaf",
    isLive: true,
    role: "video",
    codec: "hvc1.1.6.L120.B0",
    width: 640,
    height: 480,
    framerate: 30,
    bitrate: 1_000_000,
    packagingMetadata: "version=0.4",
    initRef: "init-video",
  };
}

/**
 * テスト用の HEVCDecoderConfigurationRecord (hvcC) を作る
 *
 * profile 1 / level 3.1 / Main tier / constraint B0 で、VPS / SPS / PPS を 1 つずつ
 * 持つ。NAL unit 自体はヘッダーだけの小さな値であり、デコードには使わない。
 */
function makeHevcHvcC(): Uint8Array {
  const arrays = [
    { type: 32, nal: [0x40, 0x01, 0x0c, 0x01] },
    { type: 33, nal: [0x42, 0x01, 0x01, 0x01] },
    { type: 34, nal: [0x44, 0x01, 0xc1, 0x72] },
  ];
  const bytes: number[] = [
    0x01,
    0x01,
    0x60,
    0x00,
    0x00,
    0x00,
    0xb0,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    93,
    0xf0,
    0x00,
    0xfc,
    0xfd,
    0xf8,
    0xf8,
    0x00,
    0x00,
    0x03,
    arrays.length,
  ];
  for (const array of arrays) {
    bytes.push(0x80 | array.type, 0x00, 0x01, 0x00, array.nal.length, ...array.nal);
  }
  return Uint8Array.from(bytes);
}

test("LOCMAF の映像 codec は VP9 / AV1 / H.265 を受理する", () => {
  assert.isTrue(isLocmafVideoCodec("vp9"));
  assert.isTrue(isLocmafVideoCodec("av1"));
  assert.isTrue(isLocmafVideoCodec("h265"));
  assert.isFalse(isLocmafVideoCodec("vp8"));
  assert.isFalse(isLocmafVideoCodec("h264"));
  // 音声は Opus / AAC-LC のままである
  assert.doesNotThrow(() => {
    assertLocmafMediaCodecSupport({ videoCodec: "av1", audioCodec: "opus" });
  });
  assert.throws(() => {
    assertLocmafMediaCodecSupport({ videoCodec: "h264", audioCodec: "opus" });
  }, /LOCMAF publishing supports VP9, AV1, and H\.265 video, got codec 'h264'/);
});

test("createLocmafCatalog: AV1 の CMAF Header を inline で catalog に載せる", () => {
  const video = resolveVideoPublishSettings(
    { codec: "av1", bitrate: 1_000_000, framerate: 30 },
    undefined,
  );
  assert.equal(video.codecString, "av01.0.04M.08");
  const built = createLocmafCatalog({
    tracks: [makeAv1VideoTrack()],
    audio: null,
    video,
    generatedAt: 123,
  });
  assert.isNotNull(built.state.video, "AV1 の映像 track 状態が作られること");
  const videoTrack = built.catalog.tracks.find((track) => track.role === "video");
  assert.isDefined(videoTrack);
  assert.equal(videoTrack?.codec, "av01.0.04M.08");
  assert.equal(videoTrack?.initRef, "init-video");

  const header = resolveCmsfInlineInitData(built.catalog, "init-video");
  const trackInfo = parseCmafHeader(header);
  assert.equal(trackInfo.trackId, 1, "CMAF Header の track_ID が 1 であること");
  assert.equal(trackInfo.timescale, 1_000_000, "CMAF Header の timescale が 1,000,000 であること");
  assert.isTrue(trackInfo.isVideo, "CMAF Header が映像 track であること");
});

test("createLocmafCatalog: H.265 の CMAF Header と hvcC 由来の codec を catalog に載せる", () => {
  const description = makeHevcHvcC();
  const codecString = deriveHevcCodecString(description, "hvc1");
  assert.equal(codecString, "hvc1.1.6.L93.B0");
  const video = resolveVideoPublishSettings(
    { codec: "h265", bitrate: 1_000_000, framerate: 30 },
    undefined,
  );
  const built = createLocmafCatalog({
    tracks: [makeH265VideoTrack()],
    audio: null,
    video,
    videoInit: { codecString, description },
    generatedAt: 123,
  });
  assert.isNotNull(built.state.video, "H.265 の映像 track 状態が作られること");
  const videoTrack = built.catalog.tracks.find((track) => track.role === "video");
  assert.isDefined(videoTrack);
  assert.equal(videoTrack?.codec, codecString, "catalog の codec が hvcC 由来の値であること");
  assert.equal(videoTrack?.initRef, "init-video");
  const header = resolveCmsfInlineInitData(built.catalog, "init-video");
  const trackInfo = parseCmafHeader(header);
  assert.equal(trackInfo.trackId, 1, "CMAF Header の track_ID が 1 であること");
  assert.isTrue(trackInfo.isVideo, "CMAF Header が映像 track であること");
});
