/**
 * ClearKey (cenc) で保護された LOCMAF のテスト用 fixture
 *
 * CMAF Header は ISO/IEC 14496-12 の moov と ISO/IEC 23001-7 の sinf / schm / tenc を
 * 最小構成で組み立てる。LOCMAF の full / delta Object は CENC の per-sample IV を付けて
 * 暗号化した sample から作る。鍵はテスト専用の固定値であり、実環境の鍵ではない。
 */

import { expandCencIv } from "../cenc";
import {
  CMSF_CLEARKEY_SYSTEM_ID,
  encodeInlineInitData,
  type CmsfCatalog,
  type CmsfCatalogTrack,
  type CmsfContentProtection,
} from "../cmsf";
import {
  GroupState,
  buildLocmafChunkFromSample,
  createLocmafSampleTimingState,
  encodeDeltaObject,
  encodeFullObject,
  encodeObject,
  type CmafTrackInfo,
  type LocmafChunk,
} from "../locmaf";
import { parseCmafPlaybackHeader } from "../cmaf";
import { MSF_VERSION } from "../msf";
import {
  LOCMAF_AUDIO_SAMPLE_DURATION,
  LOCMAF_AUDIO_TIMESCALE,
  LOCMAF_VIDEO_SAMPLE_DURATION,
  LOCMAF_VIDEO_TIMESCALE,
  makeLocmafAudioTrack,
  makeLocmafVideoTrack,
} from "./locmafFixtures";

/** テスト用の ClearKey の KID (32 桁の 16 進数) */
export const LOCMAF_CLEARKEY_KEY_ID_HEX = "0123456789abcdef0123456789abcdef";

/** テスト用の ClearKey の KID (UUID 表記) */
export const LOCMAF_CLEARKEY_KEY_ID_UUID = "01234567-89ab-cdef-0123-456789abcdef";

/** テスト用の AES-128 content key */
export const LOCMAF_CLEARKEY_KEY_HEX = "000102030405060708090a0b0c0d0e0f";

/** テスト用の 16 バイトの default_KID */
const KEY_ID_BYTES = hexToBytes(LOCMAF_CLEARKEY_KEY_ID_HEX);

/** テスト用の 16 バイトの content key */
const KEY_BYTES = hexToBytes(LOCMAF_CLEARKEY_KEY_HEX);

/** テスト用の cenc の per-sample IV (8 バイト) */
const FIRST_VIDEO_IV = Uint8Array.of(0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08);
const SECOND_VIDEO_IV = Uint8Array.of(0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18);
const AUDIO_IV = Uint8Array.of(0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28);

/**
 * テスト用の ClearKey マップ
 */
export function makeLocmafClearKeyMap(): Record<string, string> {
  return { [LOCMAF_CLEARKEY_KEY_ID_UUID]: LOCMAF_CLEARKEY_KEY_HEX };
}

/**
 * テスト用の ClearKey の contentProtection を作る
 */
function makeClearKeyContentProtection(): CmsfContentProtection {
  return {
    refID: "1",
    defaultKID: [LOCMAF_CLEARKEY_KEY_ID_UUID],
    scheme: "cenc",
    drmSystem: { systemID: CMSF_CLEARKEY_SYSTEM_ID },
  };
}

/**
 * 保護された映像の fixture
 */
export interface LocmafProtectedVideoFixture {
  readonly catalog: CmsfCatalog;
  readonly track: CmsfCatalogTrack;
  readonly headerBytes: Uint8Array;
  readonly trackInfo: CmafTrackInfo;
  readonly firstPayload: Uint8Array;
  readonly secondPayload: Uint8Array;
  readonly firstPlaintext: Uint8Array;
  readonly secondPlaintext: Uint8Array;
}

/**
 * 保護された音声の fixture
 */
export interface LocmafProtectedAudioFixture {
  readonly catalog: CmsfCatalog;
  readonly track: CmsfCatalogTrack;
  readonly headerBytes: Uint8Array;
  readonly trackInfo: CmafTrackInfo;
  readonly payload: Uint8Array;
  readonly plaintext: Uint8Array;
}

/**
 * 保護された映像と音声をまとめた fixture
 */
export interface LocmafProtectedMediaFixtures {
  readonly catalog: CmsfCatalog;
  readonly video: LocmafProtectedVideoFixture;
  readonly audio: LocmafProtectedAudioFixture;
  readonly clearKeys: Record<string, string>;
}

/**
 * テスト用の AV1 映像を ClearKey で保護した fixture を作る
 */
export async function makeLocmafProtectedVideoFixture(): Promise<LocmafProtectedVideoFixture> {
  const headerBytes = buildProtectedHeader(true, "av01", LOCMAF_VIDEO_TIMESCALE);
  const playback = parseCmafPlaybackHeader(headerBytes);
  const trackInfo = playback.trackInfo;
  const track = makeLocmafVideoTrack({ contentProtectionRefIDs: ["1"] });
  const catalog: CmsfCatalog = {
    version: MSF_VERSION,
    tracks: [track],
    initDataList: [{ id: "init-video", type: "inline", data: encodeInlineInitData(headerBytes) }],
    contentProtections: [makeClearKeyContentProtection()],
  };

  const firstPlaintext = Uint8Array.of(0xaa, 0xbb, 0xcc);
  const secondPlaintext = Uint8Array.of(0xdd, 0xee);
  const firstCiphertext = await encryptCencSample(KEY_BYTES, FIRST_VIDEO_IV, firstPlaintext);
  const secondCiphertext = await encryptCencSample(KEY_BYTES, SECOND_VIDEO_IV, secondPlaintext);
  const firstChunk = buildLocmafChunkFromSample(
    {
      data: firstCiphertext,
      type: "key",
      timestamp: 0,
      duration: LOCMAF_VIDEO_SAMPLE_DURATION,
    },
    createLocmafSampleTimingState(),
    { trackInfo, defaultDuration: LOCMAF_VIDEO_SAMPLE_DURATION },
  );
  const firstEncoded = encodeFullObject(
    addCencMetadata(firstChunk.chunk, FIRST_VIDEO_IV),
    new GroupState(),
    trackInfo,
  );
  const secondChunk = buildLocmafChunkFromSample(
    {
      data: secondCiphertext,
      type: "delta",
      timestamp: LOCMAF_VIDEO_SAMPLE_DURATION,
      duration: LOCMAF_VIDEO_SAMPLE_DURATION,
    },
    firstChunk.nextState,
    { trackInfo, defaultDuration: LOCMAF_VIDEO_SAMPLE_DURATION },
  );
  const secondEncoded = encodeDeltaObject(
    addCencMetadata(secondChunk.chunk, SECOND_VIDEO_IV),
    firstEncoded.nextState,
    trackInfo,
  );
  return {
    catalog,
    track,
    headerBytes,
    trackInfo,
    firstPayload: encodeObject(firstEncoded.object),
    secondPayload: encodeObject(secondEncoded.object),
    firstPlaintext,
    secondPlaintext,
  };
}

/**
 * テスト用の Opus 音声を ClearKey で保護した fixture を作る
 */
export async function makeLocmafProtectedAudioFixture(): Promise<LocmafProtectedAudioFixture> {
  const headerBytes = buildProtectedHeader(false, "Opus", LOCMAF_AUDIO_TIMESCALE);
  const playback = parseCmafPlaybackHeader(headerBytes);
  const trackInfo = playback.trackInfo;
  const track = makeLocmafAudioTrack("opus", { contentProtectionRefIDs: ["1"] });
  const catalog: CmsfCatalog = {
    version: MSF_VERSION,
    tracks: [track],
    initDataList: [{ id: "init-audio", type: "inline", data: encodeInlineInitData(headerBytes) }],
    contentProtections: [makeClearKeyContentProtection()],
  };

  const plaintext = Uint8Array.of(0x11, 0x22, 0x33);
  const ciphertext = await encryptCencSample(KEY_BYTES, AUDIO_IV, plaintext);
  const chunk = buildLocmafChunkFromSample(
    {
      data: ciphertext,
      type: "key",
      timestamp: 0,
      duration: LOCMAF_AUDIO_SAMPLE_DURATION,
    },
    createLocmafSampleTimingState(),
    { trackInfo, defaultDuration: LOCMAF_AUDIO_SAMPLE_DURATION },
  );
  const encoded = encodeFullObject(
    addCencMetadata(chunk.chunk, AUDIO_IV),
    new GroupState(),
    trackInfo,
  );
  return {
    catalog,
    track,
    headerBytes,
    trackInfo,
    payload: encodeObject(encoded.object),
    plaintext,
  };
}

/**
 * 保護された映像と音声を 1 つの CMSF catalog にまとめる
 */
export async function makeLocmafProtectedMediaFixtures(): Promise<LocmafProtectedMediaFixtures> {
  const video = await makeLocmafProtectedVideoFixture();
  const audio = await makeLocmafProtectedAudioFixture();
  const catalog: CmsfCatalog = {
    version: MSF_VERSION,
    tracks: [video.track, audio.track],
    initDataList: [...(video.catalog.initDataList ?? []), ...(audio.catalog.initDataList ?? [])],
    contentProtections: [makeClearKeyContentProtection()],
  };
  return { catalog, video, audio, clearKeys: makeLocmafClearKeyMap() };
}

/**
 * LOCMAF chunk に full-sample 暗号化の CENC metadata を付ける
 */
function addCencMetadata(chunk: LocmafChunk, iv: Uint8Array): LocmafChunk {
  return {
    ...chunk,
    cenc: {
      perSampleIvSize: iv.length,
      initializationVectors: iv,
    },
  };
}

/**
 * AES-128-CTR で sample を暗号化する (テスト fixture の暗号文を作る)
 */
async function encryptCencSample(
  keyBytes: Uint8Array,
  iv: Uint8Array,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  // WebCrypto の BufferSource 型は ArrayBuffer を要求するため、共有バッファを避けて
  // 独立した ArrayBuffer のビューを作る
  const keyMaterial = new Uint8Array(keyBytes);
  const counter = new Uint8Array(expandCencIv(iv));
  const plain = new Uint8Array(plaintext);
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    keyMaterial,
    { name: "AES-CTR" },
    false,
    ["encrypt"],
  );
  const ciphertext = await globalThis.crypto.subtle.encrypt(
    { name: "AES-CTR", counter, length: 64 },
    key,
    plain,
  );
  return new Uint8Array(ciphertext);
}

/**
 * 保護された sample entry を含む最小の CMAF Header を組み立てる
 */
function buildProtectedHeader(isVideo: boolean, innerCodec: string, timescale: number): Uint8Array {
  const tenc = makeFullBox("tenc", 0, 0, Uint8Array.of(0, 0, 1, 8, ...KEY_ID_BYTES));
  const sinf = makeBox(
    "sinf",
    makeBox("frma", fourCC(innerCodec)),
    makeFullBox("schm", 0, 0, fourCC("cenc"), uint32(0x0001_0000)),
    makeBox("schi", tenc),
  );
  const sampleEntry = isVideo
    ? makeBox("encv", new Uint8Array(78), sinf)
    : makeBox("enca", new Uint8Array(28), sinf);
  const stsd = makeFullBox("stsd", 0, 0, uint32(1), sampleEntry);
  const minf = makeBox("minf", makeBox("stbl", stsd));
  const mdia = makeBox(
    "mdia",
    makeFullBox(
      "mdhd",
      0,
      0,
      concatBytes(uint32(0), uint32(0), uint32(timescale), uint32(0), new Uint8Array(4)),
    ),
    makeFullBox(
      "hdlr",
      0,
      0,
      concatBytes(uint32(0), fourCC(isVideo ? "vide" : "soun"), new Uint8Array(12), fourCC("test")),
    ),
    minf,
  );
  const trak = makeBox(
    "trak",
    makeFullBox(
      "tkhd",
      0,
      0x000007,
      concatBytes(uint32(0), uint32(0), uint32(1), uint32(0), uint32(0)),
    ),
    mdia,
  );
  const mvex = makeBox(
    "mvex",
    makeFullBox("trex", 0, 0, concatBytes(uint32(1), uint32(1), uint32(0), uint32(0), uint32(0))),
  );
  const ftyp = makeBox(
    "ftyp",
    fourCC("cmfc"),
    uint32(0),
    fourCC("cmfc"),
    fourCC("iso5"),
    fourCC("iso6"),
    fourCC("mp41"),
  );
  return concatBytes(ftyp, makeBox("moov", trak, mvex));
}

/**
 * 複数の Uint8Array を連結する
 */
function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) {
    total += part.length;
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

/**
 * 4 文字の ASCII を big-endian の 4 バイトにする
 */
function fourCC(text: string): Uint8Array {
  const bytes = new Uint8Array(4);
  for (let index = 0; index < 4; index++) {
    bytes[index] = text.charCodeAt(index);
  }
  return bytes;
}

/**
 * 32 bit の符号なし整数を big-endian の 4 バイトにする
 */
function uint32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}

/**
 * 32-bit size の box を組み立てる
 */
function makeBox(type: string, ...payloads: Uint8Array[]): Uint8Array {
  const payload = concatBytes(...payloads);
  return concatBytes(uint32(8 + payload.length), fourCC(type), payload);
}

/**
 * FullBox (version と flags を持つ box) を組み立てる
 */
function makeFullBox(
  type: string,
  version: number,
  flags: number,
  ...payloads: Uint8Array[]
): Uint8Array {
  const header = concatBytes(
    Uint8Array.of(version),
    Uint8Array.of((flags >>> 16) & 0xff),
    Uint8Array.of((flags >>> 8) & 0xff),
    Uint8Array.of(flags & 0xff),
  );
  return makeBox(type, header, ...payloads);
}

/**
 * 16 進文字列をバイト列へ変換する (固定値のテストデータ用)
 */
function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}
