import { MediaSubscriberImpl } from "../../src/createMediaSubscriber";
import type { MoqtObject } from "../../src/dataStream";
import { encodeAudioProperties } from "../../src/loc";
import type { CatalogTrack } from "../../src/msf";
import {
  closeSilentAudioOutput,
  createSilentAudioOutput,
  waitFor,
  wallClockNowMicros,
} from "./playoutBrowserHarness";

// FFmpeg 7.0.2 の AAC-LC (48 kHz、モノラル、48 kbps、ADTS ヘッダーを除去)。
// 入力は 1024 サンプル × 2 の無音の後に、5 ms で立ち上げた 187 Hz とその倍音を置いた。
// Chromium の Linux 版は AAC エンコーダーを持たなくても、実 AAC デコーダーでこの入力を読める。
const packets = [
  "3ABMYXZjNjEuMy4xMDAAAjBADg==",
  "ARhABw==",
  "AQKZjD2+Ggm+0V9in4/Vd7+3tl1//Z+/6p+C8/S//j8fh+tSU/Oh4/+QtE3xRFcMkg5EI//LOoP13/H9d9R7Wtmep5gzs7YY4Yuzs7Ozs7O38xWQ/++VgcaklsIkLnYH4H892qShxCL3klsIoSSMYiQhIQiIAf/3+X9d+d/zfrfz3536l2rmLMOYrZtq2QkJCQkJCQkjnMJLdMlptba0wjp8nwsuiS7ev6qKBFosCHIUNFM/e/FLSUAIzopKM/sLNIoxFiCSSkTCJDDTUVgzpFGFMIjDj4OAg/jQZ0tTSaAB/Z/bfZfyTU0rSUAAOyeLti6OzDiyZKmOjCgAAAWzbVMz1PMWGFGFGFAAAA/n/P+YH8/5/z/mAcA=",
  "ARiObtpLwG7RE3aIl/7cXLn/9z//z78f9/7f/8v/yX/Pf7f/2v/yX/1/P5BLUa3hZdWqyqe0MDAxuVRHUZHhZZGDDycJ2sTtYiMOSSbCaWJKmJanWcLLI6rH8LKJarWcLKlVW0vuNPTKriqQXE7WKqXE4VphTOFaqUHg3nPG1Sg9KxtajY6RbNWWNrUbHQEBHV4zhZJLV6vhZJHWYrhZP3GbplVxV9dm52sVUuJ2sTCmcK0wpiJlkhnIyFEoJiJVkhGssk1bbbjrDHTsk1ZXfz1XcA==",
].map((base64) => Uint8Array.from(atob(base64), (character) => character.charCodeAt(0)));

export async function measureLocAacSubscription(useWorker: boolean) {
  const rate = 48_000;
  const firstConfig = Uint8Array.of(0x11, 0x88);
  // 同じ AAC-LC で SBR を明示的に無効化する AudioSpecificConfig。形式を変えずに復号器を切り替える。
  const secondConfig = Uint8Array.of(0x11, 0x88, 0x56, 0xe5, 0x00);
  const output = await createSilentAudioOutput({ sampleRate: rate, latencyHint: "interactive" });
  const errors: string[] = [];
  const subscriber = new MediaSubscriberImpl(
    "https://localhost.invalid",
    {
      namespace: ["aac-order"],
      useWorker,
      audio: {
        minDelayMs: 100,
        output: { context: output.context, destination: output.destination },
      },
    },
    { onError: (error) => errors.push(error.message) },
  );
  const control = subscriber as unknown as {
    audioTrackInfo: CatalogTrack;
    lastAppliedAudioConfig: Uint8Array | null;
    createOutputStream(): Promise<void>;
    setupDecoders(generation: number): Promise<void>;
    receiveAudioObject(object: MoqtObject, delivery: "datagram" | "subgroup"): void;
    handleAudioDecodedData(frame: import("../../src/codec/types").DecodedAudioOutput): void;
  };
  try {
    control.audioTrackInfo = {
      name: "audio",
      packaging: "loc",
      codec: "mp4a.40.2",
      isLive: true,
      samplerate: rate,
      channelConfig: "mono",
    };
    await control.createOutputStream();
    await control.setupDecoders(0);
    const relativeMicros = (group: number) => Math.round((group * 1024 * 1_000_000) / rate);
    const start = wallClockNowMicros();
    const receivedOutputs: number[] = [];
    const passAudio = control.handleAudioDecodedData.bind(subscriber);
    control.handleAudioDecodedData = (frame) => {
      receivedOutputs.push(frame.timestampMicroseconds - start);
      passAudio(frame);
    };
    const receive = (group: number, config?: Uint8Array) => {
      const payload = packets[group % packets.length];
      if (payload === undefined) throw new Error("AAC のアクセスユニットが無い");
      control.receiveAudioObject(
        {
          groupId: BigInt(group),
          objectId: 0n,
          status: 0,
          payload,
          properties: encodeAudioProperties({
            timestamp: BigInt(start + relativeMicros(group)),
            config,
          }),
        },
        group % 2 === 0 ? "datagram" : "subgroup",
      );
    };

    // 最初の構成を運ぶ Object と、構成中に届く次の Object の両方を復号する。
    receive(0, firstConfig);
    receive(1);
    await waitFor(
      () => subscriber.getStats().audio?.playoutTiming.playedFrames === 2,
      1500,
      "AAC の最初の再生予約",
    );
    receive(3);
    const whileHolding = subscriber.getStats().audio?.framesReceived;
    receive(2);
    const afterRecovery = subscriber.getStats().audio?.framesReceived;

    // 4 が欠落したまま 5 を出す。後着した 4 は PCM を復号せず、新しい構成だけを適用する。
    receive(5);
    await waitFor(() => receivedOutputs.length === 5, 1500, "欠落後の AAC");
    receive(4, secondConfig);
    receive(6);
    await waitFor(() => receivedOutputs.length === 6, 1500, "遅着した構成の適用後の AAC");
    const configAfterLate = Array.from(control.lastAppliedAudioConfig ?? []);

    // 8 が新しい構成を運ぶため、7 は待たない。古い設定を運ぶ 7 は後続を巻き戻せない。
    receive(8, firstConfig);
    receive(7, secondConfig);
    receive(9);
    await waitFor(() => receivedOutputs.length === 8, 1500, "構成を変更した AAC とその後続");
    const groups = receivedOutputs.map((time) => Math.round((time * rate) / (1024 * 1_000_000)));
    const maxTimestampError = Math.max(
      ...receivedOutputs.map((time, index) => Math.abs(time - relativeMicros(groups[index] ?? -1))),
    );
    return {
      groups,
      maxTimestampError,
      whileHolding,
      afterRecovery,
      configAfterLate,
      finalConfig: Array.from(control.lastAppliedAudioConfig ?? []),
      late: subscriber.getStats().audio?.lateAudioObjectsDropped,
      errors,
    };
  } finally {
    await subscriber.close();
    await closeSilentAudioOutput(output);
  }
}
