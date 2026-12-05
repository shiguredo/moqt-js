import { assert, test } from "vite-plus/test";
import { encodeAudioProperties, LOCPropertyId } from "../loc";
import { audioDecodeInputOf, readLocAudioObject } from "./locAudioObject";

test("音声 Object の時刻と設定を一度に読み、Track の値と明示の値を区別する", () => {
  const initial = Uint8Array.of(0x11, 0x88);
  const update = Uint8Array.of(0x12, 0x08);
  const track = [
    { id: LOCPropertyId.TIMESCALE, value: 48_000n },
    { id: LOCPropertyId.AUDIO_CONFIG, data: initial },
  ];
  const object = encodeAudioProperties({ timestamp: 1024n, config: update });
  assert.deepInclude(readLocAudioObject(track, object, true), {
    mediaTime: { kind: "mediaTime", timestampMicroseconds: 21_333 },
    description: { data: update, origin: "object" },
  });
  assert.deepEqual(readLocAudioObject(track, undefined, true).description, {
    data: initial,
    origin: "track",
  });
  assert.isUndefined(readLocAudioObject(track, undefined, false).description);
  assert.deepEqual(
    readLocAudioObject(track, encodeAudioProperties({ timestamp: 0n, timescale: 1000n }), false)
      .mediaTime,
    { kind: "mediaTime", timestampMicroseconds: 0 },
  );
});

test("再生と復号の時刻を揃え、無時刻や精度を失う時刻を時計に混ぜない", () => {
  const location = { group: 1n, object: 2n };
  const missing = readLocAudioObject(undefined, undefined, false);
  const wallClock = readLocAudioObject(undefined, encodeAudioProperties({ timestamp: 0n }), false);
  const tooLarge = readLocAudioObject(
    undefined,
    encodeAudioProperties({ timestamp: (1n << 53n) + 1n }),
    false,
  );
  assert.isNull(tooLarge.mediaTime);
  assert.deepEqual(audioDecodeInputOf(missing.mediaTime, location, 12, 15), {
    timestamp: null,
    record: { location, timestampKind: "none", inputLagMs: null, intentionalDelayMs: 3 },
  });
  assert.deepEqual(audioDecodeInputOf(wallClock.mediaTime, location, 12, 15), {
    timestamp: 0,
    record: { location, timestampKind: "wallClock", inputLagMs: 12, intentionalDelayMs: 3 },
  });
});
