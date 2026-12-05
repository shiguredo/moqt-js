/**
 * オーディオデコーダー用 DedicatedWorker
 */

import { runWorkerInit, workerErrorResponse } from "../workerConfigure";
import { closeCodecQuiet, isCodecConfigured, replaceCodec } from "../codecLifecycle";
import { AudioDecoderTimestamps, audioDecoderTimestampsForConfig } from "../audioDecoderTimestamps";
import {
  ignoreUnknownWorkerRequest,
  type WorkerCloseRequest,
  type AudioDecoderWorkerDecodeRequest,
  type WorkerInitRequest,
} from "../workerMessages";

declare const self: DedicatedWorkerGlobalScope;

type AudioDecoderWorkerRequest =
  | WorkerInitRequest<AudioDecoderConfig>
  | AudioDecoderWorkerDecodeRequest
  | WorkerCloseRequest;

let audioDecoder: AudioDecoder | null = null;
let timestamps = new AudioDecoderTimestamps(false);

self.onmessage = (event: MessageEvent<AudioDecoderWorkerRequest>) => {
  const message = event.data;

  switch (message.type) {
    case "init": {
      // 初期化失敗時は "error" で応答し "configured" を送らない
      // (Wrapper の configure() が reject してハングしない前提)
      const result = runWorkerInit(() => {
        const generationTimestamps = audioDecoderTimestampsForConfig(message.config);
        timestamps = generationTimestamps;
        // 再 init では旧コーデックを閉じてから差し替える (解放漏れを防ぐ)
        audioDecoder = replaceCodec(
          audioDecoder,
          new AudioDecoder({
            output: (audioData: AudioData) => {
              // 波形は複製せず、復号器の timestamp も書き換えない。入力の媒体時刻は
              // 付加値として別に渡す (AudioData は transferable)
              const timestampMicroseconds = generationTimestamps.resolveTimestamp(audioData);
              self.postMessage(
                {
                  type: "decoded",
                  data: audioData,
                  timestampMicroseconds,
                },
                [audioData] as unknown as StructuredSerializeOptions,
              );
            },
            error: (error: DOMException) => {
              self.postMessage(workerErrorResponse(error));
            },
          }),
        );

        audioDecoder.configure(message.config);
      });
      self.postMessage(result);
      break;
    }

    case "decode": {
      if (isCodecConfigured(audioDecoder)) {
        // LOC は再生長を運ばないため duration は載せない (理由は AudioDecoderWrapper.decode)
        const chunk = new EncodedAudioChunk({
          type: message.chunkType,
          timestamp: message.timestamp ?? 0,
          data: message.data,
        });
        try {
          timestamps.submit(message.timestamp);
          audioDecoder.decode(chunk);
        } catch (error) {
          timestamps.rejectLast();
          self.postMessage(workerErrorResponse(error));
        }
      }
      break;
    }

    case "close": {
      closeCodecQuiet(audioDecoder);
      audioDecoder = null;
      break;
    }

    default:
      ignoreUnknownWorkerRequest(message);
  }
};
