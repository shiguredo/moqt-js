import { assert, test } from "vite-plus/test";
import type { MoqtObject } from "../dataStream";
import { encodeAudioProperties, LOCPropertyId } from "../loc";
import { ObjectStatus } from "../message/types";
import { opusRecoverySuccessor } from "./opusPlayoutDeadline";

const object: MoqtObject = {
  groupId: 12n,
  objectId: 0n,
  status: ObjectStatus.NORMAL,
  payload: Uint8Array.of(0xf8, 0xff, 0xfe),
  properties: encodeAudioProperties({ timestamp: 480n }),
};

test("復号の締切には復号器と同じ媒体時刻を使う", () => {
  // Track の TIMESCALE を上書きしない Object と、壁時計の Object を区別する。
  assert.deepEqual(opusRecoverySuccessor(object, undefined), {
    kind: "wallClock",
    timestampMicroseconds: 480,
  });
  assert.deepEqual(
    opusRecoverySuccessor(object, [{ id: LOCPropertyId.TIMESCALE, value: 48_000n }]),
    { kind: "mediaTime", timestampMicroseconds: 10_000 },
  );
});

test("明示された非存在や使えない時刻に対して復号を待たない", () => {
  assert.isNull(
    opusRecoverySuccessor(
      { ...object, properties: encodeAudioProperties({ timestamp: 480n, priorGroupIdGap: 1n }) },
      undefined,
    ),
  );
  assert.isNull(opusRecoverySuccessor({ ...object, properties: new Uint8Array() }, undefined));
  assert.isNull(opusRecoverySuccessor({ ...object, status: ObjectStatus.END_OF_GROUP }, undefined));
  assert.isNull(opusRecoverySuccessor(object, [{ id: LOCPropertyId.TIMESCALE, value: 0n }]));
});
