import { assert, test } from "vite-plus/test";
import type { MoqtObject } from "../dataStream";
import { encodeAudioProperties, LOCPropertyId } from "../loc";
import { ObjectStatus } from "../message/types";
import {
  audioRecoverySuccessor,
  configuredAudioRecovery,
  createLocAudioDecodeOrder,
} from "./audioPlayoutDeadline";

const object: MoqtObject = {
  groupId: 12n,
  objectId: 0n,
  status: ObjectStatus.NORMAL,
  payload: Uint8Array.of(0xf8, 0xff, 0xfe),
  properties: encodeAudioProperties({ timestamp: 480n }),
};
const recovery = configuredAudioRecovery("opus", undefined, false);

test("復号の締切には復号器と同じ媒体時刻を使う", () => {
  // Track の TIMESCALE を上書きしない Object と、壁時計の Object を区別する。
  assert.deepEqual(audioRecoverySuccessor(object, undefined, recovery), {
    kind: "wallClock",
    timestampMicroseconds: 480,
  });
  assert.deepEqual(
    audioRecoverySuccessor(object, [{ id: LOCPropertyId.TIMESCALE, value: 48_000n }], recovery),
    { kind: "mediaTime", timestampMicroseconds: 10_000 },
  );
});

test("明示された非存在や使えない時刻に対して復号を待たない", () => {
  assert.isNull(
    audioRecoverySuccessor(
      { ...object, properties: encodeAudioProperties({ timestamp: 480n, priorGroupIdGap: 1n }) },
      undefined,
      recovery,
    ),
  );
  assert.isNull(
    audioRecoverySuccessor({ ...object, properties: new Uint8Array() }, undefined, recovery),
  );
  assert.isNull(
    audioRecoverySuccessor({ ...object, status: ObjectStatus.END_OF_GROUP }, undefined, recovery),
  );
  assert.isNull(
    audioRecoverySuccessor(object, [{ id: LOCPropertyId.TIMESCALE, value: 0n }], recovery),
  );
});

test("復号形式の対応が分かり、同じ構成のまま続く音声だけ後着を待つ", () => {
  const applied = Uint8Array.of(0x11, 0x88);
  const changed = Uint8Array.of(0x12, 0x10);
  const successor = (config: Uint8Array): MoqtObject => ({
    ...object,
    properties: encodeAudioProperties({ timestamp: 480n, config }),
  });
  assert.isNull(configuredAudioRecovery("mp4a.40.2", undefined, false), "ADTS は待たない");
  assert.isNull(
    configuredAudioRecovery("mp4a.40.2", Uint8Array.of(0x29, 0x88), false),
    "HE-AAC は待たない",
  );
  const described = configuredAudioRecovery("mp4a.40.2", applied, false);
  assert.isNotNull(audioRecoverySuccessor(object, undefined, described));
  assert.isNotNull(audioRecoverySuccessor(successor(applied), undefined, described));
  assert.isNull(audioRecoverySuccessor(successor(changed), undefined, described));
  assert.isNotNull(
    audioRecoverySuccessor(
      successor(changed),
      undefined,
      configuredAudioRecovery("opus", undefined, true),
    ),
  );

  // 再配信で Track の構成を読み直すときだけ、その差を設定の境界として扱う。
  const track = [{ id: LOCPropertyId.AUDIO_CONFIG, data: changed }];
  assert.isNull(
    audioRecoverySuccessor(object, track, configuredAudioRecovery("mp4a.40.2", applied, true)),
  );
  assert.isNotNull(audioRecoverySuccessor(object, track, described));
});

test("パッケージングと宣言された音声形式が対象外なら復号順を変更しない", () => {
  const tracks = [
    { codec: "mp4a.40.5", packaging: "loc" },
    { codec: "mp4a.40.29", packaging: "loc" },
    { codec: "mp4a", packaging: "loc" },
    { codec: "mp4a.40.2", packaging: "mediatimeline" },
    { codec: "mp4a.40.02", packaging: "loc" },
    { codec: "mp4a.40.2", packaging: "loc" },
    { packaging: "loc" },
  ] as const;
  const orderers = tracks.map((track) =>
    createLocAudioDecodeOrder("aac", track, {
      recoveryState: () => null,
      submit: () => assert.fail("Object を渡すまでは復号を開始しないこと"),
    }),
  );
  assert.deepEqual(
    orderers.map((order) => order !== null),
    [false, false, false, false, true, true, true],
  );
});
