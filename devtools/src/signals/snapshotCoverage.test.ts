import { test, assert } from "vite-plus/test";
import * as connectionSettings from "./connectionSettings";
import * as publisherSignals from "./publisher";
import { buildConnectionSettingsSnapshot } from "./connectionSettingsSnapshot";
import { buildPublisherStats, buildSubscriberStats } from "./statsSnapshot";
import { createSubscriberInstance } from "./subscriber";

/**
 * スナップショットの網羅
 *
 * 統計や設定の signal を足したのにスナップショットへ足し忘れると、画面には出るのに
 * 「Copy for LLM」のテキストには出ない、という食い違いが起きる (実際に音声の統計、
 * 同期の推定、Target Latency で起きた)。signal とスナップショットの対応をここで
 * 固定し、signal を足したら「出す」か「出さない理由」のどちらかを書くことを強制する。
 *
 * 対応は名前で見る。名前が違うものは `mapped` に書き、出さないものは `excluded` に
 * 理由を書く。`excluded` に書いた signal が消えたら、この表も直す必要がある。
 */

interface CoverageExpectation {
  /** signal 名 → スナップショットのキー (入れ子は "audio.lastLevel" の形) */
  mapped: Record<string, string>;
  /** スナップショットに入れない signal と、その理由 */
  excluded: Record<string, string>;
}

/** signal かどうか (computed も含む) */
function isSignal(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "value" in value &&
    "peek" in value &&
    "subscribe" in value
  );
}

/** スナップショットのキーを集める。入れ子のオブジェクトは "audio.lastLevel" の形にする */
function collectSnapshotPaths(value: unknown, prefix: string, paths: Set<string>): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    paths.add(path);
    collectSnapshotPaths(child, path, paths);
  }
}

/** スナップショットへ出ていない signal を返す */
function findUncoveredSignals(
  source: Record<string, unknown>,
  snapshot: object,
  expectation: CoverageExpectation,
): string[] {
  const paths = new Set<string>();
  collectSnapshotPaths(snapshot, "", paths);

  const uncovered: string[] = [];
  for (const [name, value] of Object.entries(source)) {
    if (!isSignal(value)) {
      continue;
    }
    const mapped = expectation.mapped[name] ?? name;
    if (!paths.has(mapped) && expectation.excluded[name] === undefined) {
      uncovered.push(name);
    }
  }
  return uncovered;
}

/**
 * 除外した signal がスナップショットへ出ていないかを返す
 *
 * 除外リストに書いたままスナップショットへも出していると、除外の理由と実装が食い違う。
 */
function findUnexpectedInclusions(
  source: Record<string, unknown>,
  snapshot: object,
  expectation: CoverageExpectation,
): string[] {
  const paths = new Set<string>();
  collectSnapshotPaths(snapshot, "", paths);
  // 実在する signal だけを見る (消えた signal は findStaleExclusions が見る)
  return Object.keys(expectation.excluded).filter(
    (name) => paths.has(name) && isSignal(source[name]),
  );
}

/** 消えた signal を除外したままにしていないか (理由を書いた signal が実在するか) を返す */
function findStaleExclusions(
  source: Record<string, unknown>,
  expectation: CoverageExpectation,
): string[] {
  return Object.keys(expectation.excluded).filter(
    (name) => !(name in source) || !isSignal(source[name]),
  );
}

// 接続設定の signal の対応。値の signal は出さず、設定の有無だけを出す
const CONNECTION_SETTINGS_COVERAGE: CoverageExpectation = {
  mapped: {
    customTracks: "namespace",
    selectedCameraDeviceId: "cameraDeviceId",
    framerate: "framerateFps",
    bitrate: "bitrateBps",
    keyframeInterval: "keyframeIntervalSeconds",
    maxCacheDuration: "maxCacheDurationMs",
    audioBitrate: "audioBitrateBps",
    audioSampleRate: "audioSampleRateHz",
    selectedMicrophoneDeviceId: "microphoneDeviceId",
    selectedAudioOutputDeviceId: "audioOutputDeviceId",
    targetLatency: "targetLatencyMs",
    catalogSubscriptionTimeout: "catalogSubscriptionTimeoutMs",
    // トークンの値は出さず、送るかどうかだけを出す
    authorizationTokenValue: "authorizationTokenConfigured",
    authorizationTokenBase64: "authorizationTokenFromC4m",
  },
  excluded: {
    clearKeyEntries:
      "接続設定で入力した ClearKey の KID と content key の組。content key をログ・エラー・コピー本文に含めない (メモリ上だけで扱う)",
    publisherClearKeyKid:
      "Publisher の暗号化に使う ClearKey の KID。KID は catalog と CMAF Header に載るが、ClearKey 設定の一部としてスナップショットには含めない",
    serverUrlCandidates:
      "接続先の候補一覧。実際に使った接続先は PublisherStats / SubscriberStats の serverUrl と各パネルに出る",
    enabledServerUrlCandidateUrls:
      "接続先の候補のうち有効なもの。一覧は serverUrlCandidates、実際に使った接続先は serverUrl として出す",
    hasEnabledServerUrlCandidates:
      "有効な接続先の候補があるかどうかの入力の状態で、設定の値ではない",
    serverUrlPoolEnabled: "接続先を候補プールから選ぶかどうかの入力の状態で、設定の値ではない",
    moqtUriDisplayValue:
      "MOQT URI 欄と折りたたみ時の要約に出す表示で、候補一覧と url から求まる computed。値の元は serverUrlCandidates と url に出す",
    uriFragmentDisplayValue:
      "URI Fragment 欄に出す表示値で、有効な候補の fragment がすべて同一ならその値、揃っていなければ空。値の元は fragment と serverUrlCandidates に出す",
    uriFragmentVaries:
      "有効な候補の fragment が揃っていないかどうかの表示用の状態で、設定の値ではない",
    serverUrlCandidatesSaveError:
      "候補一覧を OPFS に保存できなかったかどうかの表示用の状態で、設定の値ではない",
    cameraDevices: "選べるカメラの一覧で、選んだ値は cameraDeviceId として出す",
    microphoneDevices: "選べる音声入力の一覧で、選んだ値は microphoneDeviceId として出す",
    audioOutputDevices: "選べる音声出力の一覧で、選んだ値は audioOutputDeviceId として出す",
    settingsDisabled: "他の接続が設定を使っている間の入力の状態で、設定の値ではない",
    activeCustomTarget: "接続時に確定した Custom の名前空間と CAT。トークン情報は出力しない",
    customTrackSelection:
      "CAT による選択制限と有効な設定の導出値。選択した名前空間は namespace に出す",
    publishStop:
      "Stop Publish の止め方 (操作の仕方) で、購読の状態を表す統計ではない。送るメッセージは Debug パネルのログに出る",
    namespaceLocked:
      "msf fragment が namespace を固定しているかどうかの入力の状態で、設定の値ではない",
    audioTrackNameLocked:
      "C4M トークンが音声トラック名を固定しているかどうかの入力の状態で、設定の値ではない",
    videoTrackNameLocked:
      "C4M トークンが映像トラック名を固定しているかどうかの入力の状態で、設定の値ではない",
    c4mTrackNames:
      "`cat` パラメータの取り込みを画面に出すための導出値で、設定の値ではない (値は authorizationTokenFromC4m で分かる)",
    c4mTokenInfo:
      "`cat` パラメータの取り込みを画面に出すための導出値で、設定の値ではない (値は authorizationTokenFromC4m で分かる)",
    namespaceArray:
      "namespace を Track Namespace のフィールドへ分解した computed。値は namespace に出す",
    namespaceProblem:
      "namespace を接続に使えない理由 (解析失敗・§8.7 の構造の制約・予約 namespace) を示す入力の状態で、設定の値ではない",
  },
};

// Publisher の signal の対応
const PUBLISHER_COVERAGE: CoverageExpectation = {
  mapped: {
    customCatalogs: "catalog",
    pubStatus: "status",
    pubStatusMessage: "statusMessage",
    pubSelectedServerUrl: "serverUrl",
    pubCodec: "codec",
    pubCurrentGroup: "currentGroup",
    newGroupRequestsReceived: "newGroupRequests",
    publishTimingStats: "publishTiming",
    audioPublisher: "audio.publishing",
    audioChunksEncoded: "audio.chunksEncoded",
    audioEncodeErrors: "audio.encodeErrors",
    audioObjectsSent: "audio.objectsSent",
    audioDatagramObjectsSent: "audio.datagramObjectsSent",
    audioBytesSent: "audio.bytesSent",
    audioMeterPeakDbfsLeft: "audio.meterPeakDbfs",
    audioMeterRmsDbfsLeft: "audio.meterRmsDbfs",
    audioMeterPeakDbfsRight: "audio.meterPeakDbfsRight",
    audioMeterRmsDbfsRight: "audio.meterRmsDbfsRight",
    audioMeterLevel: "audio.lastSentLevel",
    audioTimestampClock: "audio.timestampOffset",
    audioCatchUp: "audio.catchUp",
    preconditionWarnings: "warnings",
    eventPublisher: "event.publishing",
    eventMessagesSent: "event.messagesSent",
  },
  excluded: {
    pubCandidateSelection:
      "パネルごとの接続先の選び方の UI 状態で、実際に使った接続先は serverUrl として出す",
    pubConnectedNamespace:
      "接続に使った Track Namespace のフィールド列。候補の msf fragment が決める場合は接続設定の namespace と異なるため、配信中のログに出す値として保持する",
    pubSession:
      "Session の実体 (制御ストリームとデータストリームの統計は sessionStatistics に出す)",
    publisher: "Publisher の実体。統計は objectsSent / bytesSent / currentGroup に出す",
    catalogPublisher: "Catalog 用の Publisher の実体。送った Catalog は catalog に出す",
    catalogGroup:
      "Catalog を送る Group ID。配信ごとに単調ガードから払い出し直す値で、診断に使わない",
    encoder: "エンコーダの実体。状態は encoderState、統計は framesEncoded / chunksEncoded に出す",
    mediaStream: "映像の MediaStream の実体 (統計ではない)",
    isPreviewActive: "画面のプレビューを出しているかどうか",
    isStopping: "停止処理の途中かどうか (一時的な状態)",
    sendingStopped:
      "配信だけを止めたかどうか (操作の途中の状態)。止めた後の Status は statusMessage に出す",
    isStarting: "開始処理の途中かどうか (一時的な状態)",
    isSettingUp: "SETUP 単独の接続処理の途中かどうか (一時的な状態)",
    hasActivePublisher: "pubSession と isStarting と isSettingUp から求まる computed",
    isPublishing: "publisher と audioPublisher から求まる computed",
    frameReader: "映像の読み取りの実体 (統計ではない)",
    videoWallClock: "LOC TIMESTAMP の時刻換算の実体 (統計ではない)",
    publishTimingUpdatedAtMs: "画面へ反映する間隔を測るための値",
    lastKeyFrameTimestampUs: "キーフレームの間隔を数える途中の値",
    newGroupRequested: "NEW_GROUP_REQUEST を処理している途中かどうか",
    videoStreamCleanup: "映像の後始末の実体 (統計ではない)",
    keyframeInterval:
      "配信の開始時に接続設定の keyframeIntervalSeconds から写した値で、配信側だけの設定ではない",
    pubCurrentObjectId: "Object ID の採番の途中の値",
    audioEncoder: "音声のエンコーダの実体。音声の送信状態は audio に出す",
    audioStream: "音声の MediaStream の実体 (統計ではない)",
    audioFormat:
      "実際に取れた音の形式。要求値は audioSampleRateHz / audioChannels に、送った catalog の値は catalog に出る",
    audioStreamCleanup: "音声の後始末の実体 (統計ではない)",
    audioFrameSource:
      "AudioData の取り出し経路の実体。Web Audio 経路では AudioContext を持つ (統計ではない)",
    audioFrameReader: "音声の読み取りの実体 (統計ではない)",
    audioLevelTimeline: "LOC Audio Level の算出の実体。直近の値は audio.lastSentLevel に出す",
    audioMeterWaveformLeft: "波形の配列は大きく、コピーする統計ではない",
    audioMeterWaveformRight: "波形の配列は大きく、コピーする統計ではない",
    pubCurrentAudioGroup: "音声の Group ID。時刻由来の値で、診断に使わない",
    pubAudioGroupStarted: "音声の Group の採番の途中の状態",
    lastSentAudioConfig: "Audio Config のバイナリ",
    audioConfigResendRequested: "Audio Config の送り直しの要求の状態",
    eventGroup: "event timeline の Group ID。時刻由来の値で、診断に使わない",
  },
};

// Subscriber インスタンスの signal の対応
const SUBSCRIBER_COVERAGE: CoverageExpectation = {
  mapped: {
    selectedServerUrl: "serverUrl",
    audioLastLevel: "audio.lastLevel",
    audioObjectsReceived: "audio.objectsReceived",
    audioDatagramObjectsReceived: "audio.datagramObjectsReceived",
    audioChunksDecoded: "audio.chunksDecoded",
    audioReceiveDelayMs: "audio.receiveDelayMs",
    audioMaxReceiveDelayMs: "audio.maxReceiveDelayMs",
    audioCatchUpObjectsSkipped: "audio.catchUpObjectsSkipped",
    duplicateObjectsDropped: "audio.duplicateObjectsDropped",
    outOfOrderObjectsReceived: "audio.outOfOrderObjectsReceived",
    maxOutOfOrderGroupDistance: "audio.maxOutOfOrderGroupDistance",
    lateAudioObjectsDropped: "audio.lateAudioObjectsDropped",
    audioDecoderConfigured: "audio.decoderConfigured",
    audioPlaybackEnabled: "audio.playbackEnabled",
    // 音声出力 (AudioContext と実出力機器) の診断
    audioContextState: "audioOutput.contextState",
    audioContextStateChanges: "audioOutput.contextStateChanges",
    audioContextSampleRate: "audioOutput.contextSampleRate",
    audioContextBaseLatencyMs: "audioOutput.baseLatencyMs",
    audioContextOutputLatencyMs: "audioOutput.outputLatencyMs",
    audioPeakDbfsLeft: "audio.peakDbfs",
    audioRmsDbfsLeft: "audio.rmsDbfs",
    audioPeakDbfsRight: "audio.peakDbfsRight",
    audioRmsDbfsRight: "audio.rmsDbfsRight",
    audioPlayoutRebases: "audio.playoutRebases",
    audioPlayoutDrops: "audio.playoutDrops",
    audioPlayoutCompressedMs: "audio.playoutCompressedMs",
    audioPlayoutConcealedMs: "audio.playoutConcealedMs",
    audioPlayoutConcealments: "audio.playoutConcealments",
    audioPlayoutTiming: "audio.playoutTiming",
    audioPlayoutCatchUp: "audio.playoutCatchUp",
    audioHostDelay: "audio.hostDelay",
    audioDelay: "audio.audioDelay",
    preconditionWarnings: "warnings",
    eventObjectsReceived: "event.objectsReceived",
    subscribeTracksEnabled: "subscribeTracksEnabled",
  },
  excluded: {
    candidateSelection:
      "購読ごとの接続先の選び方の UI 状態で、実際に使った接続先は serverUrl として出す",
    session: "Session の実体。制御ストリームとデータストリームの統計は sessionStatistics に出す",
    subscriber: "映像の Subscriber の実体。状態は status / codec に出す",
    catalogSubscriber: "Catalog 用の Subscriber の実体。受けた Catalog は catalog に出す",
    decoder: "映像のデコーダの実体。状態は decoderState / decoderConfigured に出す",
    isStopping: "停止処理の途中かどうか (一時的な状態)",
    isStarting: "開始処理の途中かどうか (一時的な状態)",
    isSettingUp: "SETUP 単独の接続処理の途中かどうか (一時的な状態)",
    connectedNamespace: "SETUP 時に確定した Track Namespace。後から購読を始めるときも使う",
    isSetupOnly: "SETUP 単独で確立し、まだ購読を始めていない接続かどうか",
    videoTrackEnd: "映像トラックの終了状態。終了したトラックと理由は statusMessage に出す",
    audioTrackEnd: "音声トラックの終了状態。終了したトラックと理由は statusMessage に出す",
    audioSubscriber: "音声の Subscriber の実体。状態は audio.decoderConfigured などに出す",
    audioDecoder: "音声のデコーダの実体。状態は audio.decoderConfigured に出す",
    audioWaveformLeft: "波形の配列は大きく、コピーする統計ではない",
    audioWaveformRight: "波形の配列は大きく、コピーする統計ではない",
    eventSubscriber:
      "event timeline の Subscriber の実体。受信したメッセージは eventMessages に出す",
    tracksSubscription:
      "SUBSCRIBE_TRACKS の購読の実体。統計としては出さない (停止時に解除するだけ)",
    publishedSubscriptions:
      "PUBLISH から確立した購読の一覧。Subscriber の実体を含むため統計へコピーしない",
    publishedObjectsReceived:
      "PUBLISH から受理した Object の累計。復号しないため映像・音声の統計には含めない",
  },
};

test("ConnectionSettingsSnapshot: 接続設定の signal を網羅する", () => {
  // 以前、Target Latency / Render Group と音声の設定がコピー本文から抜けていた。
  // 設定を足したら、このスナップショットへ足すか、出さない理由を書く
  assert.deepEqual(
    findUncoveredSignals(
      connectionSettings,
      buildConnectionSettingsSnapshot(),
      CONNECTION_SETTINGS_COVERAGE,
    ),
    [],
  );
  assert.deepEqual(findStaleExclusions(connectionSettings, CONNECTION_SETTINGS_COVERAGE), []);
  assert.deepEqual(
    findUnexpectedInclusions(
      connectionSettings,
      buildConnectionSettingsSnapshot(),
      CONNECTION_SETTINGS_COVERAGE,
    ),
    [],
  );
});

test("PublisherStats: publisher の signal を網羅する", () => {
  assert.deepEqual(
    findUncoveredSignals(publisherSignals, buildPublisherStats(), PUBLISHER_COVERAGE),
    [],
  );
  assert.deepEqual(findStaleExclusions(publisherSignals, PUBLISHER_COVERAGE), []);
  assert.deepEqual(
    findUnexpectedInclusions(publisherSignals, buildPublisherStats(), PUBLISHER_COVERAGE),
    [],
  );
});

test("SubscriberStats: Subscriber インスタンスの signal を網羅する", () => {
  // 以前、同期の推定と音声の統計がコピー本文から抜けていた
  const instance = createSubscriberInstance("coverage");
  assert.deepEqual(
    findUncoveredSignals(
      instance as unknown as Record<string, unknown>,
      buildSubscriberStats(instance),
      SUBSCRIBER_COVERAGE,
    ),
    [],
  );
  assert.deepEqual(
    findStaleExclusions(instance as unknown as Record<string, unknown>, SUBSCRIBER_COVERAGE),
    [],
  );
  assert.deepEqual(
    findUnexpectedInclusions(
      instance as unknown as Record<string, unknown>,
      buildSubscriberStats(instance),
      SUBSCRIBER_COVERAGE,
    ),
    [],
  );
});
