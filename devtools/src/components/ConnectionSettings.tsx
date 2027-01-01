import type { ComponentChildren } from "preact";
import { signal } from "@preact/signals";
import { useId, useState } from "preact/hooks";
import { isAudioFrameSourceAvailable } from "moqt-js";
import * as settings from "../signals/connectionSettings";
import * as pub from "../signals/publisher";
import * as sub from "../signals/subscriber";
import {
  buildPublisherCatalogOptionsFromSettings,
  buildPublisherTrackDeclarations,
} from "../hooks/usePublisher";
import { isConnectionSettingsOpen, toggleConnectionSettings } from "../signals/layout";
import { TrackDeclaration } from "./TrackDeclaration";
import { CopyButton } from "./CopyButton";
import { ClearKeySettings } from "./ClearKeySettings";
import { ServerUrlCandidatesModal } from "./ServerUrlCandidatesModal";
import {
  resolveAudioAdvertisement,
  resolveDeclarationAudioFormat,
  resolveTrackNameProblem,
  resolveVideoAdvertisement,
  type TrackAdvertisement,
  type TrackNameProblem,
} from "../utils/publishTracks";
import { MESSAGES_EVENT_TYPE, EVENT_TRACK_NAME } from "../utils/eventTimeline";
import { KEYFRAME_INTERVAL_OPTIONS } from "../utils/keyframeInterval";
import type {
  AudioDelivery,
  AudioSourceType,
  CodecType,
  DevtoolsMode,
  PublisherPackaging,
  VideoSourceType,
} from "../types";

const showMoqtHelp = signal(false);
const showMsfHelp = signal(false);
const showLocHelp = signal(false);
const showLocmafHelp = signal(false);
const showC4mHelp = signal(false);
const showServerUrlCandidates = signal(false);

function MoqtHelpModal() {
  if (!showMoqtHelp.value) return null;

  return (
    <div
      class="fixed inset-0 bg-black/50 flex items-center justify-center z-50"
      onClick={() => (showMoqtHelp.value = false)}
    >
      <div
        class="bg-white rounded-xl shadow-xl max-w-lg w-full mx-4 p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div class="flex items-center justify-between mb-4">
          <h3 class="text-lg font-semibold text-slate-700">MOQT (Media over QUIC Transport)</h3>
          <button
            onClick={() => (showMoqtHelp.value = false)}
            aria-label="Close"
            class="text-slate-400 hover:text-slate-600"
          >
            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width="2"
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        </div>
        <div class="space-y-4 text-sm text-slate-600">
          <div>
            <p>
              A protocol for real-time media delivery over QUIC. It provides low-latency and
              reliable media streaming.
            </p>
          </div>
          <div>
            <h4 class="font-medium text-slate-700 mb-1">Key Concepts</h4>
            <ul class="list-disc list-inside space-y-1 text-slate-500">
              <li>Client - Connects to a server to send and receive media</li>
              <li>Server - Relays media between clients</li>
              <li>SUBSCRIBE - Requests a track</li>
              <li>PUBLISH_NAMESPACE - Advertises a namespace</li>
            </ul>
          </div>
          <div>
            <h4 class="font-medium text-slate-700 mb-1">Data Model</h4>
            <ul class="list-disc list-inside space-y-1 text-slate-500">
              <li>Track - A unit of media stream</li>
              <li>Group - A set of related Objects</li>
              <li>Object - The smallest unit of data</li>
            </ul>
          </div>
          <div class="pt-2 border-t border-slate-200">
            <a
              href="https://datatracker.ietf.org/doc/html/draft-ietf-moq-transport-23"
              target="_blank"
              rel="noopener noreferrer"
              class="text-blue-600 hover:text-blue-800 hover:underline"
            >
              draft-ietf-moq-transport-23
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}

function C4mHelpModal() {
  if (!showC4mHelp.value) return null;

  return (
    <div
      class="fixed inset-0 bg-black/50 flex items-center justify-center z-50"
      onClick={() => (showC4mHelp.value = false)}
    >
      <div
        class="bg-white rounded-xl shadow-xl max-w-lg w-full mx-4 p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div class="flex items-center justify-between mb-4">
          <h3 class="text-lg font-semibold text-slate-700">C4M (CAT-4-MOQT)</h3>
          <button
            onClick={() => (showC4mHelp.value = false)}
            aria-label="Close"
            class="text-slate-400 hover:text-slate-600"
          >
            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width="2"
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        </div>
        <div class="space-y-4 text-sm text-slate-600">
          <div>
            <p>
              Token-based authorization for MOQT using Common Access Token (CAT). The token controls
              whether a connection is allowed and which actions it may perform.
            </p>
          </div>
          <div>
            <h4 class="font-medium text-slate-700 mb-1">Sending the Token</h4>
            <ul class="list-disc list-inside space-y-1 text-slate-500">
              <li>SETUP - Sent on connect as AUTHORIZATION_TOKEN (0x03)</li>
              <li>AUTHORIZATION_TOKEN parameter - Sent with SUBSCRIBE, FETCH, etc.</li>
              <li>URL - Base64 in the cat parameter of the MSF fragment</li>
            </ul>
          </div>
          <div>
            <h4 class="font-medium text-slate-700 mb-1">moqt claim</h4>
            <ul class="list-disc list-inside space-y-1 text-slate-500">
              <li>Allowed actions per namespace / track</li>
              <li>Everything is Blocked by default</li>
              <li>moqt-reval - Revalidation interval for ongoing streams (seconds)</li>
            </ul>
          </div>
          <div>
            <p>
              The cat parameter in the URL is applied to the Authorization Token automatically. The
              relay validates the token; the client sends it as is.
            </p>
          </div>
          <div class="pt-2 border-t border-slate-200">
            <a
              href="https://datatracker.ietf.org/doc/html/draft-ietf-moq-c4m-02"
              target="_blank"
              rel="noopener noreferrer"
              class="text-blue-600 hover:text-blue-800 hover:underline"
            >
              draft-ietf-moq-c4m-02
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}

function MsfHelpModal() {
  if (!showMsfHelp.value) return null;

  return (
    <div
      class="fixed inset-0 bg-black/50 flex items-center justify-center z-50"
      onClick={() => (showMsfHelp.value = false)}
    >
      <div
        class="bg-white rounded-xl shadow-xl max-w-lg w-full mx-4 p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div class="flex items-center justify-between mb-4">
          <h3 class="text-lg font-semibold text-slate-700">MSF (MOQT Streaming Format)</h3>
          <button
            onClick={() => (showMsfHelp.value = false)}
            aria-label="Close"
            class="text-slate-400 hover:text-slate-600"
          >
            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width="2"
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        </div>
        <div class="space-y-4 text-sm text-slate-600">
          <div>
            <p>
              A streaming format for delivering media over MOQT. It combines media packaging with
              LOC and metadata description with a Catalog.
            </p>
          </div>
          <div>
            <h4 class="font-medium text-slate-700 mb-1">Components</h4>
            <ul class="list-disc list-inside space-y-1 text-slate-500">
              <li>Catalog - Track metadata in JSON</li>
              <li>LOC - Media packaging</li>
              <li>Media Timeline - Seeking and synchronization</li>
              <li>Event Timeline - Event metadata</li>
            </ul>
          </div>
          <div>
            <h4 class="font-medium text-slate-700 mb-1">Catalog Track</h4>
            <ul class="list-disc list-inside space-y-1 text-slate-500">
              <li>Track name: catalog (fixed)</li>
              <li>Format: JSON (UTF-8, no BOM)</li>
              <li>version: draft-02</li>
              <li>Describes the tracks available</li>
            </ul>
          </div>
          <div>
            <h4 class="font-medium text-slate-700 mb-1">draft-02 additions</h4>
            <ul class="list-disc list-inside space-y-1 text-slate-500">
              <li>publishTracks - Tracks the publisher offers (log / metrics go here)</li>
              <li>depends - Track names or renderGroup numbers</li>
              <li>accessibleWindowTime / keyframeSpacing</li>
              <li>connectionURI - MOQT endpoint for the publish track</li>
              <li>Variable substitution (%name%) and MSF_COMPRESSION (GZIP)</li>
            </ul>
          </div>
          <div class="pt-2 border-t border-slate-200">
            <a
              href="https://datatracker.ietf.org/doc/html/draft-ietf-moq-msf-02"
              target="_blank"
              rel="noopener noreferrer"
              class="text-blue-600 hover:text-blue-800 hover:underline"
            >
              draft-ietf-moq-msf-02
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}

function LocHelpModal() {
  if (!showLocHelp.value) return null;

  return (
    <div
      class="fixed inset-0 bg-black/50 flex items-center justify-center z-50"
      onClick={() => (showLocHelp.value = false)}
    >
      <div
        class="bg-white rounded-xl shadow-xl max-w-lg w-full mx-4 p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div class="flex items-center justify-between mb-4">
          <h3 class="text-lg font-semibold text-slate-700">LOC (Low Overhead Container)</h3>
          <button
            onClick={() => (showLocHelp.value = false)}
            aria-label="Close"
            class="text-slate-400 hover:text-slate-600"
          >
            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width="2"
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        </div>
        <div class="space-y-4 text-sm text-slate-600">
          <div>
            <p>
              A lightweight media container format for MOQT. It fits WebCodecs well and carries
              media data with minimal overhead.
            </p>
          </div>
          <div>
            <h4 class="font-medium text-slate-700 mb-1">Properties</h4>
            <ul class="list-disc list-inside space-y-1 text-slate-500">
              <li>Timestamp - Media timestamp</li>
              <li>Timescale - Unit of Timestamp</li>
              <li>Codec String - WebCodecs codec string</li>
              <li>Video Frame Marking - Keyframe detection</li>
              <li>Video Config - Decoder configuration</li>
              <li>Audio Config - Decoder configuration</li>
              <li>Audio Level - Audio level</li>
            </ul>
          </div>
          <div class="pt-2 border-t border-slate-200">
            <a
              href="https://datatracker.ietf.org/doc/html/draft-ietf-moq-loc-05"
              target="_blank"
              rel="noopener noreferrer"
              class="text-blue-600 hover:text-blue-800 hover:underline"
            >
              draft-ietf-moq-loc-05
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * LOCMAF のヘルプ
 *
 * draft-einarsson-moq-locmaf-02 の概要と、devtools の LOCMAF 配信 / 購読で
 * 関係する要点 (catalog の packaging / version、CMAF Header、Group と delta、DRM) を出す。
 * 仕様は draft であり、改訂で内容が変わる可能性がある。
 */
function LocmafHelpModal() {
  if (!showLocmafHelp.value) return null;

  return (
    <div
      class="fixed inset-0 bg-black/50 flex items-center justify-center z-50"
      onClick={() => (showLocmafHelp.value = false)}
    >
      <div
        class="bg-white rounded-xl shadow-xl max-w-lg w-full mx-4 p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div class="flex items-center justify-between mb-4">
          <h3 class="text-lg font-semibold text-slate-700">
            LOCMAF (Low Overhead CMAF for Media over QUIC)
          </h3>
          <button
            onClick={() => (showLocmafHelp.value = false)}
            aria-label="Close"
            class="text-slate-400 hover:text-slate-600"
          >
            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width="2"
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        </div>
        <div class="space-y-4 text-sm text-slate-600">
          <div>
            <p>
              A compact packaging for low-latency CMAF media over MOQT. The first Object of a Group
              carries a full CMAF chunk header, and later Objects carry only the differences from
              the previous chunk. The mdat payload is passed through unchanged.
            </p>
          </div>
          <div>
            <h4 class="font-medium text-slate-700 mb-1">Key Points</h4>
            <ul class="list-disc list-inside space-y-1 text-slate-500">
              <li>Catalog - packaging &quot;locmaf&quot; in a CMSF catalog</li>
              <li>Version - packagingMetadata &quot;version=0.4&quot; is required</li>
              <li>CMAF Header - carried in initDataList and referenced by initRef</li>
              <li>
                Group - one MOQT Group per CMAF segment, sent on a single subgroup (no Datagram)
              </li>
              <li>
                Delta encoding - full header at the start of each Group, delta headers after it
              </li>
              <li>DRM - CENC metadata travels in the reconstructed CMAF boxes</li>
            </ul>
          </div>
          <div class="pt-2 border-t border-slate-200">
            <a
              href="https://datatracker.ietf.org/doc/html/draft-einarsson-moq-locmaf-02"
              target="_blank"
              rel="noopener noreferrer"
              class="text-blue-600 hover:text-blue-800 hover:underline"
            >
              draft-einarsson-moq-locmaf-02
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}

const AUDIO_DELIVERY_LABELS: Record<AudioDelivery, string> = {
  subgroup: "Subgroup",
  datagram: "Datagram",
};

// Publisher の packaging の表示名。値 (loc / locmaf) は URL のクエリにもそのまま使う
const PUBLISHER_PACKAGING_LABELS: Record<PublisherPackaging, string> = {
  loc: "LOC",
  locmaf: "LOCMAF",
};

// チャンネル数の表示名。許可リストに値を足したときはここにも足す
const AUDIO_CHANNEL_LABELS: Record<number, string> = { 1: "Mono", 2: "Stereo" };

// デバイスの欄 (Camera Device / Audio Device) のボタンと select の大きさ。
// 一覧を取る前は Fetch Devices のボタン (38 px)、取った後は select (37 px) を描くため、高さの違いで
// 行の高さが変わり、下の項目が動く。欄を縦の flex にしてボタンと select を行の高さいっぱいに伸ばし、
// 自身の高さ (flex-basis を 0) は行の高さに加えない。行の高さは同じ行の他の select が決める。
// 行に他の項目が無くなっても潰れないよう、最小の高さを付ける
const DEVICE_CONTROL_SIZE_CLASS = "flex-1 basis-0 min-h-9";

// 映像の入力元の表示名
// 値 "dummy" は URL に残す。画面では生成方法の名前にする
const VIDEO_SOURCE_LABELS: Record<VideoSourceType, string> = {
  none: "None",
  dummy: "Dummy (Canvas)",
  camera: "Camera (gUM)",
};

// 音声の入力元の表示名。Canvas で描く映像と対になるのは、Web Audio で作る音
const AUDIO_SOURCE_LABELS: Record<AudioSourceType, string> = {
  none: "None",
  dummy: "Dummy (WebAudio)",
  microphone: "Microphone (gUM)",
};

/**
 * catalog に載せる予定を Tracks カードの表示にする
 *
 * 配信を始めるまで確定しない要素 (カメラとマイクの許可、AudioEncoder の対応) は
 * 「予定」に含めない。実際に音声を用意できなかった場合は、配信時のログと status message に
 * 理由を出す (utils/publishTracks.ts の resolveAudioAdvertisement)
 */
function formatTrackAdvertisement(advertisement: TrackAdvertisement): string {
  if (advertisement.advertised) {
    return "Yes";
  }
  return advertisement.reason === "source-none"
    ? "No (source is None)"
    : "No (not available in this browser)";
}

// Tracks カードの宣言 (components/TrackDeclaration.tsx) で行にしないキー。上の Track Name の
// 入力欄と Codec の選択欄が既に値を見せているため、同じキーを 2 度出さない。
// catalog の codec 文字列 ("opus" / "vp09.00.10.08" など) は選択した codec と 1 対 1 で、
// 符号化の設定と同一の対応表 (utils/codec.ts) が変換する
const MEDIA_TRACK_CONTROL_KEYS = ["name", "role", "codec"] as const;

// event timeline には codec が無く、代わりに Event Type の入力欄が eventType を見せる
const EVENT_TRACK_CONTROL_KEYS = ["name", "role", "eventType"] as const;

/**
 * `cat` パラメータから取り込んだ C4M トークンのデコード結果
 *
 * 署名の検証はしない (送信するトークンは relay が検証する)。デコードできない場合は
 * 何も描かない。
 */
function C4mTokenDetails() {
  const info = settings.c4mTokenInfo.value;
  if (info === null) {
    return null;
  }
  return (
    <div class="mt-2" data-testid="authorization-token-c4m-details">
      <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 text-xs">
        <dt class="text-slate-500">Format</dt>
        <dd class="font-mono text-slate-800" data-testid="c4m-token-format">
          {info.format}
          {info.algorithm !== undefined ? ` / ${info.algorithm}` : ""}
        </dd>
        {info.issuer !== undefined && (
          <>
            <dt class="text-slate-500">iss</dt>
            <dd class="break-all text-slate-800">{info.issuer}</dd>
          </>
        )}
        {info.audience !== undefined && (
          <>
            <dt class="text-slate-500">aud</dt>
            <dd class="break-all text-slate-800">{info.audience}</dd>
          </>
        )}
        {info.expiration !== undefined && (
          <>
            <dt class="text-slate-500">exp</dt>
            <dd class="font-mono text-slate-800">{info.expiration}</dd>
          </>
        )}
        {info.notBefore !== undefined && (
          <>
            <dt class="text-slate-500">nbf</dt>
            <dd class="font-mono text-slate-800">{info.notBefore}</dd>
          </>
        )}
        {info.issuedAt !== undefined && (
          <>
            <dt class="text-slate-500">iat</dt>
            <dd class="font-mono text-slate-800">{info.issuedAt}</dd>
          </>
        )}
      </dl>
      {info.scopes.length > 0 ? (
        <div class="mt-2">
          <div class="text-xs text-slate-500">
            moqt scopes
            {/* 付録 A の claim label で解釈できず、raw の claim から見つけた場合は key を出す */}
            {info.moqtClaimFromRaw && info.moqtClaimLabel !== undefined && (
              <span class="ml-1" data-testid="c4m-token-claim-label">
                (claim key {info.moqtClaimLabel})
              </span>
            )}
          </div>
          {/* 1 スコープ 1 行。桁を広げないよう w-auto にし、値は左揃えで詰める。
              列名は MOQT / C4M の用語に合わせて Track Name にする */}
          <table class="mt-1 w-auto border-collapse text-left text-xs">
            <thead>
              <tr class="text-slate-500">
                <th class="border-b border-amber-200 py-0.5 pr-4 font-medium">Actions</th>
                <th class="border-b border-amber-200 py-0.5 pr-4 font-medium">Namespace</th>
                <th class="border-b border-amber-200 py-0.5 font-medium">Track Name</th>
              </tr>
            </thead>
            <tbody>
              {info.scopes.map((scope, index) => (
                <tr key={index} class="align-top" data-testid="c4m-token-scope">
                  <td class="py-0.5 pr-4 font-mono text-slate-800">{scope.actions.join(", ")}</td>
                  <td class="py-0.5 pr-4 font-mono text-slate-800">{scope.namespace}</td>
                  <td class="py-0.5 font-mono text-slate-800">{scope.track}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        // moqt クレームが無い理由を出す。claim label が合っていない場合は、解釈しなかった
        // claim の key を出す (C4M 02 の moqt claim key は IANA 未割当で peer ごとに違う)
        <p class="mt-2 text-xs text-slate-500" data-testid="c4m-token-no-moqt-claim">
          no moqt claim for claim key {info.claimLabels.moqt}
          {info.rawClaimKeys.length > 0
            ? ` (unparsed claim keys: ${info.rawClaimKeys.join(", ")})`
            : ""}
        </p>
      )}
    </div>
  );
}

// トラック名の問題の表示。draft-ietf-moq-msf-02 §5.2.3: name は Required で、
// catalog の中で namespace ごとに一意でなければならない MUST
const TRACK_NAME_PROBLEM_LABELS: Record<TrackNameProblem, string> = {
  empty: "Track name must not be empty (draft-ietf-moq-msf-02 §5.2.3)",
  duplicate: "Audio and video track names must differ (draft-ietf-moq-msf-02 §5.2.3)",
};

/** 閉じている接続設定の欄に出す要約の 1 項目 */
interface ConnectionSummaryItem {
  label: string;
  value: string;
}

/**
 * 接続設定の要約を作る (欄を閉じている間に 1 行で出す)
 *
 * 接続先と、配信で送る映像と音声の要点を並べる。映像や音声の入力が None のときは形式を出さない。
 * subscriber モードは Publisher だけが使う設定を隠すため、MOQT URI と Track Namespace だけにする
 */
function buildConnectionSummary(currentMode: DevtoolsMode): ConnectionSummaryItem[] {
  const summary: ConnectionSummaryItem[] = [
    { label: "MOQT URI", value: settings.moqtUriDisplayValue.value || "-" },
    { label: "Track Namespace", value: settings.namespace.value || "-" },
  ];
  if (currentMode === "subscriber") {
    return summary;
  }
  const videoSource = settings.videoSource.value;
  const audioSource = settings.audioSource.value;
  const audioCodecLabel = settings.audioCodec.value === "opus" ? "Opus" : "AAC";
  // 広告するトラックの名前を並べる (Tracks カードと同じく Audio → Video → Event の順)。
  // 入力が None のトラックは catalog に載らないため出さない。event timeline は
  // 名前が固定で、常に catalog に載る
  const advertisedTrackNames: string[] = [];
  if (audioSource !== "none") {
    advertisedTrackNames.push(settings.audioTrackName.value || "-");
  }
  if (videoSource !== "none") {
    advertisedTrackNames.push(settings.videoTrackName.value || "-");
  }
  advertisedTrackNames.push(EVENT_TRACK_NAME);
  summary.push(
    {
      label: "Tracks",
      value: advertisedTrackNames.length > 0 ? advertisedTrackNames.join(", ") : "-",
    },
    {
      label: "Audio",
      value:
        audioSource === "none"
          ? AUDIO_SOURCE_LABELS.none
          : `${AUDIO_SOURCE_LABELS[audioSource]} ${audioCodecLabel}${
              settings.audioDelivery.value === "datagram" ? " Datagram" : ""
            }`,
    },
    {
      label: "Video",
      value:
        videoSource === "none"
          ? VIDEO_SOURCE_LABELS.none
          : `${VIDEO_SOURCE_LABELS[videoSource]} ${settings.codec.value.toUpperCase()} ${settings.resolution.value} @ ${settings.framerate.value}fps`,
    },
  );
  return summary;
}

/**
 * Catalog Timeout の表示名を作る
 *
 * 選択肢 (CATALOG_SUBSCRIPTION_TIMEOUTS) はミリ秒で持つため、1 分以上は分で出す
 */
function formatCatalogSubscriptionTimeout(milliseconds: number): string {
  if (milliseconds >= 60000) {
    return `${milliseconds / 60000} min`;
  }
  return `${milliseconds / 1000} sec`;
}

// マイクの音にかけるブラウザの音声処理の切り替え (getUserMedia の制約の名前で出す)
const AUDIO_PROCESSING_OPTIONS = [
  {
    id: "audio-echo-cancellation",
    label: "echoCancellation",
    signal: settings.audioEchoCancellation,
  },
  {
    id: "audio-noise-suppression",
    label: "noiseSuppression",
    signal: settings.audioNoiseSuppression,
  },
  {
    id: "audio-auto-gain-control",
    label: "autoGainControl",
    signal: settings.audioAutoGainControl,
  },
] as const;

/**
 * Publisher または Subscriber の設定を、パネルと同じ色のまとまりにする
 *
 * Video / Audio は Publisher の中、映像の再生と音声の再生先は Subscriber の中に置く。
 * 役割と無関係な「Video Settings」だけの節にはしない。
 */
function RoleSettings({
  title,
  tone,
  children,
}: {
  title: string;
  tone: "publisher" | "subscriber";
  children: ComponentChildren;
}) {
  const frame =
    tone === "publisher" ? "border-green-200 bg-green-50/70" : "border-blue-200 bg-blue-50/70";
  const heading = tone === "publisher" ? "text-green-800" : "text-blue-800";
  return (
    <section class={`mt-6 rounded-xl border px-4 py-4 ${frame}`} data-testid={`${tone}-settings`}>
      <h3 class={`text-sm font-semibold ${heading} mb-4`}>{title}</h3>
      <div class="space-y-5">{children}</div>
    </section>
  );
}

/** 役割のまとまりの中の小見出し */
function SettingsSubsection({
  title,
  children,
}: {
  title: string;
  /** 見出しの右側に置く操作要素 */
  children?: ComponentChildren;
}) {
  return (
    <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
      <h4 class="text-xs font-semibold uppercase tracking-wide text-slate-500">{title}</h4>
      {children}
    </div>
  );
}

/**
 * 現在の設定に一致する Shaka Player preset を返す
 *
 * select の表示と H.265 の注意表示で同じ判定を使う。
 */
function resolveActiveShakaPlayerPreset(): settings.ShakaPlayerPresetOption | null {
  return settings.matchShakaPlayerPreset({
    packaging: settings.packaging.value,
    videoCodec: settings.codec.value,
    audioCodec: settings.audioCodec.value,
    audioDelivery: settings.audioDelivery.value,
  });
}

/**
 * Tracks 見出しに置く Shaka Player preset の select
 *
 * 現在の設定に一致する preset を表示し、一致しなければ Custom を表示する。preset を
 * 選ぶと packaging / 映像 codec / 音声 codec / 音声配送を一度に適用する。
 */
function ShakaPlayerPresetSelect() {
  const activePreset = resolveActiveShakaPlayerPreset();
  return (
    <div class="flex flex-wrap items-center gap-2">
      <label for="shakaPlayerPreset" class="text-xs text-slate-500">
        Shaka Player preset
      </label>
      <select
        id="shakaPlayerPreset"
        data-testid="shaka-player-preset"
        value={activePreset?.id ?? "custom"}
        aria-describedby="shakaPlayerPresetHelp"
        onChange={(e) => {
          const selectedId = e.currentTarget.value;
          const option = settings.SHAKA_PLAYER_PRESETS.find(
            (candidate) => candidate.id === selectedId,
          );
          if (option !== undefined) {
            settings.applyPublisherPreset(option.preset);
          }
        }}
        disabled={settings.settingsDisabled.value}
        title="Sets packaging, video codec, Opus audio, and Subgroup delivery. Other settings are preserved."
        class="w-48 px-2.5 py-1.5 text-sm border border-slate-300 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed"
      >
        {/* 現在の設定がどの preset とも一致しない状態。個別に変更するとここに戻る。
            選ぶ対象ではないため disabled にする */}
        <option value="custom" disabled>
          Custom
        </option>
        {settings.SHAKA_PLAYER_PRESETS.map((option) => (
          <option key={option.id} value={option.id}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

/**
 * Shaka Player preset の説明と、選択中の preset に応じた注意
 */
function ShakaPlayerPresetHelp() {
  const activePreset = resolveActiveShakaPlayerPreset();
  return (
    <div id="shakaPlayerPresetHelp" class="mb-4 space-y-1 text-xs text-slate-500">
      <p>
        Presets set packaging, video codec, Opus audio, and Subgroup delivery. Other settings are
        preserved.
      </p>
      {activePreset?.id === "locmaf-h265" && (
        <p class="text-amber-600">H.265 requires WebCodecs HEVC encoder support.</p>
      )}
    </div>
  );
}

/** 役割のまとまりの中の 1 節。背景と余白で隣の節と分ける */
function SettingsCard({
  children,
  visible = true,
}: {
  children: ComponentChildren;
  visible?: boolean;
}) {
  if (!visible) return null;
  return <div class="rounded-lg bg-white px-4 py-4">{children}</div>;
}

/**
 * MOQT URI の Copy ボタンがコピーする値。
 *
 * 候補プールを使っていると欄には "Random from N candidates" としか出ないため、
 * 実際に Publisher / Subscriber が接続した relay を優先する。まだ接続していない
 * ときは有効な候補の先頭を選び、候補も無ければ欄の値をそのまま使う。
 */
function copyableMoqtUri(): string {
  const publisherUrl = pub.pubSelectedServerUrl.value;
  if (publisherUrl !== null && publisherUrl !== "") {
    return publisherUrl;
  }
  for (const id of sub.subscriberIds.value) {
    const selected = sub.subscriberInstances.value.get(id)?.selectedServerUrl.value ?? null;
    if (selected !== null && selected !== "") {
      return selected;
    }
  }
  // まだ接続していないときも、候補が複数あればコピー用に 1 つ選ぶ。
  const candidate = settings.enabledServerUrlCandidateUrls.value[0] ?? null;
  if (candidate !== null) {
    return candidate;
  }
  const display = settings.moqtUriDisplayValue.value;
  if (display.startsWith("moqt://") || display.startsWith("https://")) {
    return display;
  }
  return settings.url.value;
}

function SettingsChevron({ open }: { open: boolean }) {
  return (
    <svg
      aria-hidden="true"
      class={`w-4 h-4 text-slate-400 transition-transform ${open ? "rotate-90" : ""}`}
      fill="none"
      stroke="currentColor"
      viewBox="0 0 24 24"
    >
      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" />
    </svg>
  );
}

/** プリセットでは接続と配信の設定をまとめて開閉し、閉じたら要約を表示する。 */
function ConnectionSettingsHeader({ contentId }: { contentId: string }) {
  const open = isConnectionSettingsOpen.value;
  const summaryItems = buildConnectionSummary(settings.mode.value);
  const summaryText = summaryItems.map((item) => `${item.label}: ${item.value}`).join(" | ");

  return (
    <>
      <h2
        class={`text-lg font-semibold text-slate-700 flex flex-wrap items-center gap-2 ${open ? "mb-4" : ""}`}
      >
        {/* 見出しの行を押すと設定の欄を開け閉めする。ヘルプのボタンを除く行いっぱいを押せる */}
        <button
          type="button"
          aria-expanded={open}
          aria-controls={contentId}
          onClick={toggleConnectionSettings}
          data-testid="connection-settings-toggle"
          title={open ? "Hide connection settings" : "Show connection settings"}
          class="flex-1 min-w-0 flex items-center gap-2 text-left hover:text-slate-900"
        >
          <SettingsChevron open={open} />
          <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              stroke-width="2"
              d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
            />
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              stroke-width="2"
              d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
            />
          </svg>
          Connection Settings
        </button>
        <ConnectionHelpButtons />
      </h2>
      {!open && (
        <button
          type="button"
          aria-expanded={false}
          aria-controls={contentId}
          onClick={toggleConnectionSettings}
          data-testid="connection-settings-summary"
          title={summaryText}
          class="mt-3 w-full px-3 py-2 rounded-lg bg-slate-50 hover:bg-slate-100 text-left text-sm text-slate-600 truncate"
        >
          {summaryItems.map((item, index) => (
            <span key={item.label}>
              {index > 0 && <span class="mx-2 text-slate-300">|</span>}
              <span class="text-slate-500">{item.label}:</span>{" "}
              <span class="font-mono text-slate-800">{item.value}</span>
            </span>
          ))}
        </button>
      )}
    </>
  );
}

function ConnectionHelpButtons() {
  return (
    // 狭い画面ではヘルプのボタンを折り返し、見出しの行が横にはみ出さないようにする
    <div class="flex flex-wrap items-center gap-2">
      <button
        onClick={() => (showMoqtHelp.value = true)}
        class="px-2 py-0.5 text-xs font-medium bg-green-100 text-green-700 rounded-full hover:bg-green-200 transition-colors flex items-center gap-1"
      >
        <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width="2"
            d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
          />
        </svg>
        MOQT
      </button>
      <button
        onClick={() => (showLocHelp.value = true)}
        class="px-2 py-0.5 text-xs font-medium bg-blue-100 text-blue-700 rounded-full hover:bg-blue-200 transition-colors flex items-center gap-1"
      >
        <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width="2"
            d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
          />
        </svg>
        LOC
      </button>
      <button
        onClick={() => (showLocmafHelp.value = true)}
        class="px-2 py-0.5 text-xs font-medium bg-teal-100 text-teal-700 rounded-full hover:bg-teal-200 transition-colors flex items-center gap-1"
      >
        <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width="2"
            d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
          />
        </svg>
        LOCMAF
      </button>
      <button
        onClick={() => (showMsfHelp.value = true)}
        class="px-2 py-0.5 text-xs font-medium bg-purple-100 text-purple-700 rounded-full hover:bg-purple-200 transition-colors flex items-center gap-1"
      >
        <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width="2"
            d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
          />
        </svg>
        MSF
      </button>
      <button
        onClick={() => (showC4mHelp.value = true)}
        class="px-2 py-0.5 text-xs font-medium bg-amber-100 text-amber-700 rounded-full hover:bg-amber-200 transition-colors flex items-center gap-1"
      >
        <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width="2"
            d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
          />
        </svg>
        C4M
      </button>
    </div>
  );
}

/** 候補の選択、入力時の fragment の取り込み、コピー時の接続先の解決は全モード共通。 */
function MoqtUriField({ compact = false }: { compact?: boolean }) {
  const candidateCount = settings.serverUrlCandidates.value.length;
  const poolEnabled = settings.serverUrlPoolEnabled.value;
  const moqtUriReadOnly = poolEnabled || settings.settingsDisabled.value;
  const copyMoqtUri = copyableMoqtUri();
  return (
    <div class={compact ? "min-w-0 flex-1 sm:flex sm:items-center sm:gap-6" : "lg:col-span-3"}>
      <label
        for="url"
        class={
          compact
            ? "block shrink-0 font-semibold text-slate-700 mb-1 sm:mb-0"
            : "block text-sm font-medium text-slate-600 mb-1"
        }
      >
        MOQT URI
        {/* 候補プールを接続に使っている間は、欄の値は接続に使われない。行の高さが
            変わらないよう、注記は欄の下ではなく見出しに短く添える */}
        {poolEnabled && (
          <span
            class="ml-1 text-xs font-normal text-slate-400"
            title="The connection target is chosen from the MOQT URI candidates"
            data-testid="moqt-uri-pool-note"
          >
            (from the candidates)
          </span>
        )}
      </label>
      {/* MOQT URI 欄。候補プールを使っていないときは、入力した URI が接続先になる
          (1 回だけ使う経路を最短にするため、登録は要らない)。プールを使っている
          ときは接続のたびに候補から選ぶため、欄は読み取り専用にする */}
      <div class={compact ? "flex min-w-0 flex-1 flex-wrap gap-2 sm:min-h-10" : "flex gap-2"}>
        <input
          type="text"
          id="url"
          data-testid="moqt-uri"
          autocomplete="off"
          spellcheck={false}
          value={settings.moqtUriDisplayValue.value}
          readOnly={moqtUriReadOnly}
          onInput={(e) => {
            // MOQT URI の fragment を URI Fragment 欄へ映し、`cat` パラメータの取り込みと
            // msf fragment の namespace の固定もここで行う
            settings.applyRelayUriInput(e.currentTarget.value);
          }}
          placeholder={
            poolEnabled ? "No MOQT URI candidate registered" : "moqt://relay.example.com/"
          }
          title={
            poolEnabled
              ? "The connection target is chosen from the MOQT URI candidates"
              : "Paste a MOQT URI to use it as the connection target"
          }
          class={`${compact ? "basis-full sm:basis-0 sm:grow" : "flex-1"} min-w-0 px-3 py-2 border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-colors text-sm read-only:bg-slate-100 read-only:text-slate-500`}
        />
        <CopyButton value={copyMoqtUri} testId="copy-moqt-uri" label="MOQT URI" />
        {/* 候補の管理を開くボタン。複数の relay を使い分けるときだけ候補に登録する
            (1 回だけの接続は欄への入力で足りる) */}
        <button
          type="button"
          data-testid="moqt-uri-candidates-open"
          onClick={() => {
            showServerUrlCandidates.value = true;
          }}
          disabled={settings.settingsDisabled.value}
          aria-haspopup="dialog"
          title="Manage the MOQT URI candidates"
          class={`shrink-0 whitespace-nowrap px-3 py-2 text-sm border rounded-lg transition-colors disabled:bg-slate-100 disabled:text-slate-400 disabled:cursor-not-allowed ${
            poolEnabled
              ? "border-blue-300 bg-blue-50 text-blue-700 hover:bg-blue-100"
              : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
          }`}
        >
          Candidates
          {candidateCount > 0 && (
            <span class="ml-1 text-xs text-slate-500">({candidateCount})</span>
          )}
        </button>
      </div>
    </div>
  );
}

export function ConnectionSettings() {
  // Custom は接続先を常に表示し、詳細の開閉をプリセットの保存値から独立させる。
  const custom = settings.mode.value === "custom";
  const [moreSettingsOpen, setMoreSettingsOpen] = useState(false);
  const open = custom ? moreSettingsOpen : isConnectionSettingsOpen.value;
  const contentId = useId();
  const namespaceReadOnly = settings.namespaceLocked.value || settings.settingsDisabled.value;

  return (
    <div class={`bg-white rounded-xl shadow-sm ${custom ? "px-5 py-4 mb-4.5" : "p-5 mb-6"}`}>
      {showServerUrlCandidates.value && (
        <ServerUrlCandidatesModal
          onClose={() => {
            showServerUrlCandidates.value = false;
          }}
        />
      )}
      <MoqtHelpModal />
      <LocHelpModal />
      <LocmafHelpModal />
      <MsfHelpModal />
      <C4mHelpModal />
      {custom ? (
        <div class="flex flex-col gap-3 lg:flex-row lg:items-center lg:gap-5">
          <MoqtUriField compact />
          <button
            type="button"
            aria-expanded={open}
            aria-controls={contentId}
            onClick={() => setMoreSettingsOpen(!open)}
            data-testid="connection-settings-toggle"
            class="flex items-center gap-2 text-sm text-slate-600 hover:text-slate-900 lg:border-l lg:border-slate-200 lg:pl-4"
          >
            <SettingsChevron open={open} />
            More settings
          </button>
        </div>
      ) : (
        <ConnectionSettingsHeader contentId={contentId} />
      )}
      <div id={contentId} hidden={!open} data-testid="connection-settings-content">
        {custom && (
          <div class="my-4">
            <ConnectionHelpButtons />
          </div>
        )}
        <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-4">
          {!custom && <MoqtUriField />}
          <div class="lg:col-span-2">
            <label for="certificateHash" class="block text-sm font-medium text-slate-600 mb-1">
              Certificate Hash (Base64)
              <span class="ml-1 text-xs text-slate-400">for self-signed certs</span>
            </label>
            <input
              type="text"
              id="certificateHash"
              autocomplete="off"
              value={settings.certificateHash.value}
              onInput={(e) => (settings.certificateHash.value = e.currentTarget.value)}
              disabled={settings.settingsDisabled.value}
              placeholder="openssl x509 -in cert.pem -outform DER | openssl dgst -sha256 -binary | base64"
              class="w-full px-3 py-2 border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-colors disabled:bg-slate-100 disabled:cursor-not-allowed text-sm"
            />
          </div>
          {/* Custom は Track Selection で種類と方向ごとに指定するため、共通欄は置かない。 */}
          {!custom && (
            <div class="lg:col-span-2">
              <label for="namespace" class="block text-sm font-medium text-slate-600 mb-1">
                Track Namespace
                <span class="text-xs text-slate-400 ml-1">
                  {settings.namespaceLocked.value
                    ? "(fixed by the msf fragment)"
                    : "(fields joined by -)"}
                </span>
              </label>
              {/* msf fragment が namespace を指定している間は編集できない (認可された
                  namespace から外れないようにする) */}
              <div class="flex gap-2">
                <input
                  type="text"
                  id="namespace"
                  data-testid="namespace"
                  placeholder="e.g. moqt-devtools-a1B2c3D4e5F6g7H8"
                  value={settings.namespace.value}
                  onInput={(e) => (settings.namespace.value = e.currentTarget.value)}
                  readOnly={namespaceReadOnly}
                  class="min-w-0 flex-1 px-3 py-2 border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-colors read-only:bg-slate-100 read-only:text-slate-500"
                />
                <CopyButton
                  value={settings.namespace.value}
                  testId="copy-namespace"
                  label="Track Namespace"
                />
              </div>
              {/* 接続に使えない値は、理由 (読めない位置と文字、予約 namespace、フィールド数) を
                  そのまま出す。配信 / 購読の開始は requireConnectNamespace が同じ理由で拒否する */}
              {settings.namespaceProblem.value !== null && (
                <p class="mt-1 text-xs text-red-600" data-testid="namespace-warning">
                  {settings.namespaceProblem.value}
                </p>
              )}
            </div>
          )}
          <div class="lg:col-span-3">
            <label for="fragment" class="block text-sm font-medium text-slate-600 mb-1">
              URI Fragment
              <span class="ml-1 text-xs text-slate-400">(from the MOQT URI)</span>
            </label>
            {/* MOQT URI の fragment の表示専用。共有リンクの MOQT URI の値と、有効な候補の
                fragment がすべて同一のときの候補の値が入る。候補の fragment が揃っていない
                ときは接続ごとに変わるため、1 つの値を出さない */}
            <input
              type="text"
              id="fragment"
              data-testid="uri-fragment"
              value={settings.uriFragmentDisplayValue.value}
              readOnly
              disabled={settings.settingsDisabled.value}
              placeholder={
                settings.uriFragmentVaries.value ? "varies by the selected candidate" : ""
              }
              title={
                settings.uriFragmentVaries.value
                  ? "Enabled candidates have different URI fragments. Each connection uses the fragment of the candidate it selects."
                  : undefined
              }
              class="w-full px-3 py-2 border border-slate-300 rounded-lg bg-slate-100 text-slate-500 transition-colors disabled:cursor-not-allowed text-sm"
            />
          </div>
        </div>

        {/* Authorization Token Settings */}
        {/* draft-ietf-moq-transport-23 §9.1.4 (AUTHORIZATION TOKEN Setup Option) */}
        <div class="mt-4 pt-4 border-t border-slate-200">
          <h3 class="text-sm font-medium text-slate-600 mb-3">
            Authorization Token
            <span class="ml-2 text-xs text-slate-400">SETUP Option (0x03)</span>
          </h3>
          <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-4">
            <div>
              <label for="authorizationTokenAliasType" class="block text-xs text-slate-500 mb-1">
                Alias Type
              </label>
              <select
                id="authorizationTokenAliasType"
                value={settings.authorizationTokenAliasType.value}
                onChange={(e) => {
                  const v = e.currentTarget.value;
                  if (v === "useValue" || v === "register") {
                    settings.authorizationTokenAliasType.value = v;
                  }
                }}
                disabled={settings.settingsDisabled.value}
                class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed"
              >
                <option value="useValue">USE_VALUE (0x3)</option>
                <option value="register">REGISTER (0x1)</option>
              </select>
            </div>
            {settings.authorizationTokenAliasType.value === "register" && (
              <div>
                <label for="authorizationTokenAlias" class="block text-xs text-slate-500 mb-1">
                  Token Alias
                </label>
                <input
                  type="text"
                  id="authorizationTokenAlias"
                  value={settings.authorizationTokenAlias.value}
                  onInput={(e) => (settings.authorizationTokenAlias.value = e.currentTarget.value)}
                  disabled={settings.settingsDisabled.value}
                  placeholder="0"
                  class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 disabled:bg-slate-100 disabled:cursor-not-allowed"
                />
              </div>
            )}
            <div>
              <label for="authorizationTokenType" class="block text-xs text-slate-500 mb-1">
                Token Type
                <span class="ml-1 text-slate-400">(0 = out-of-band / 1 = CAT)</span>
              </label>
              <input
                type="text"
                id="authorizationTokenType"
                value={settings.authorizationTokenType.value}
                data-testid="authorization-token-type"
                onInput={(e) => {
                  settings.authorizationTokenType.value = e.currentTarget.value;
                  // 手入力した場合は `cat` パラメータから読み込んだ Base64 トークンを解除する
                  // (解除しないと送信内容と UI の表示が食い違う)。
                  // 入力した Token Type はそのまま使う。
                  // moqt-js の connect() が URL の `cat` を SETUP に載せるため、
                  // URL からも `cat` を取り除く
                  settings.discardImportedC4mToken();
                }}
                disabled={settings.settingsDisabled.value}
                placeholder="0"
                class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 disabled:bg-slate-100 disabled:cursor-not-allowed"
              />
            </div>
            <div class="lg:col-span-2">
              <label for="authorizationTokenValue" class="block text-xs text-slate-500 mb-1">
                Token Value
                <span class="ml-1 text-slate-400">(not sent when empty)</span>
              </label>
              <input
                type="text"
                id="authorizationTokenValue"
                data-testid="authorization-token-value"
                autocomplete="off"
                value={settings.authorizationTokenValue.value}
                onInput={(e) => {
                  settings.authorizationTokenValue.value = e.currentTarget.value;
                  // `cat` パラメータから読み込んだトークンがある場合だけ解除する
                  // (取り込んでいないときに手入力した Token Type を壊さない)。
                  // moqt-js の connect() が URL の `cat` を SETUP に載せるため、
                  // URL からも `cat` を取り除く
                  if (settings.authorizationTokenBase64.value) {
                    settings.clearImportedC4mToken();
                  }
                }}
                disabled={settings.settingsDisabled.value}
                placeholder="Any token string (UTF-8)"
                class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 disabled:bg-slate-100 disabled:cursor-not-allowed"
              />
            </div>
          </div>
          {/* `cat` パラメータから取り込んだ C4M トークン。デコード結果をそのまま出し、画面で確認できるようにする。
              幅は内容に合わせる (接続設定の右端まで広げない) */}
          {settings.authorizationTokenBase64.value && (
            <div
              class="mt-3 w-fit max-w-full rounded-lg border border-amber-200 bg-amber-50/60 px-3 py-2"
              data-testid="authorization-token-c4m"
            >
              <div class="flex flex-wrap items-center gap-2 text-xs">
                <span class="px-2 py-0.5 font-medium bg-amber-100 text-amber-700 rounded-full">
                  C4M
                </span>
                <span class="text-slate-600">
                  Sends the token loaded from the cat parameter in the URL with SETUP (Base64)
                </span>
                {/* moqt クレームが exact で許可する track name。取り込みが画面で分かるように出す */}
                {settings.c4mTrackNames.value.length > 0 && (
                  <span class="text-slate-600" data-testid="authorization-token-c4m-tracks">
                    Tracks: {settings.c4mTrackNames.value.join(", ")}
                  </span>
                )}
                <button
                  type="button"
                  data-testid="authorization-token-c4m-clear"
                  onClick={() => settings.clearImportedC4mToken()}
                  class="text-slate-500 hover:text-slate-700 underline"
                >
                  Clear
                </button>
              </div>
              <C4mTokenDetails />
            </div>
          )}
        </div>

        {/* 映像と音声の Encoder / Decoder を Dedicated Worker で動かす。
            Publisher の符号化と Subscriber の復号の両方 */}
        <div class="mt-4">
          <label for="useDedicatedWorker" class="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              id="useDedicatedWorker"
              checked={settings.useDedicatedWorker.value}
              onChange={(e) => (settings.useDedicatedWorker.value = e.currentTarget.checked)}
              disabled={settings.settingsDisabled.value}
              class="rounded border-slate-300 text-blue-600 focus:ring-blue-500 disabled:cursor-not-allowed"
            />
            <span class="text-sm text-slate-600">Use Dedicated Worker</span>
          </label>
          <p class="mt-1 ml-6 text-xs text-slate-500">
            Video and audio, for both the encoder and the decoder
          </p>
        </div>
        {!custom && <TrackOptions />}
      </div>
    </div>
  );
}

/** 共通の名前空間に配信するプリセット向けに、広告予定と catalog の宣言を組み立てる。 */
function buildTrackPreview() {
  // 配信開始まで確定しないカメラとマイクの許可や AudioEncoder の対応は含めない。
  const videoAdvertisement = resolveVideoAdvertisement(settings.videoSource.value);
  const audioAdvertisement = resolveAudioAdvertisement(
    settings.audioSource.value,
    isAudioFrameSourceAvailable(),
  );
  // 配信で送る catalog と同じ関数で組み立てる。音声の形式は実測値があれば優先する。
  const declaredAudioFormat = audioAdvertisement.advertised
    ? resolveDeclarationAudioFormat(pub.audioFormat.value, {
        sampleRate: settings.audioSampleRate.value,
        channels: settings.audioChannels.value,
      })
    : null;
  const trackDeclarations = buildPublisherTrackDeclarations(
    buildPublisherCatalogOptionsFromSettings(declaredAudioFormat),
  );
  // 配信しないトラックの名前は catalog に出ないため、広告する名前だけを検証する。
  const trackNameProblem = resolveTrackNameProblem([
    ...(audioAdvertisement.advertised ? [settings.audioTrackName.value] : []),
    ...(videoAdvertisement.advertised ? [settings.videoTrackName.value] : []),
  ]);
  return {
    videoAdvertisementText: formatTrackAdvertisement(videoAdvertisement),
    audioAdvertisementText: formatTrackAdvertisement(audioAdvertisement),
    trackDeclarations,
    trackNameProblem,
  };
}

/** プリセットでは役割に応じて全種類、Custom では選択した種類の設定だけを表示する。 */
function visibleTracks(direction: "publish" | "subscribe") {
  const mode = settings.mode.value;
  const enabled = direction === "publish" ? mode !== "subscriber" : mode !== "publisher";
  const tracks = mode === "custom" ? settings.customTrackSelection.value.tracks : null;
  const audio = tracks ? tracks.audio[direction] : enabled;
  const video = tracks ? tracks.video[direction] : enabled;
  const events = tracks ? tracks.events[direction] : enabled;
  return { audio, video, events, media: audio || video, any: audio || video || events };
}

/** CAT の制限でチェックできない場合も、既定名以外を入力して再判定できるようにする。 */
function TrackNameInput({
  kind,
  customDisabled,
}: {
  kind: "audio" | "video";
  customDisabled?: boolean;
}) {
  const audio = kind === "audio";
  const name = audio ? settings.audioTrackName : settings.videoTrackName;
  const selection = customDisabled === undefined ? undefined : settings.customTrackSelection.value;
  const choices = selection?.names?.[kind];
  const locked = selection
    ? choices?.length === 1 && choices[0] === name.value
    : audio
      ? settings.audioTrackNameLocked.value
      : settings.videoTrackNameLocked.value;
  const invalid =
    selection && !selection.allowed[kind].publish && !selection.allowed[kind].subscribe;
  const id = `${kind}TrackName`;
  const disabled = customDisabled ?? settings.settingsDisabled.value;
  const inputClass = `w-full px-3 py-2 mb-3 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-colors disabled:bg-slate-100 disabled:cursor-not-allowed ${locked ? "bg-slate-100 text-slate-500" : "bg-white"}`;
  return (
    <>
      <label for={id} class="block text-xs text-slate-500 mb-1">
        {selection && (audio ? "Audio " : "Video ")}Track Name
        {locked && <span class="text-slate-400 ml-1">(fixed by C4M)</span>}
        {invalid && <span class="text-amber-700 ml-1">(not allowed by CAT)</span>}
      </label>
      {choices && !locked ? (
        <select
          id={id}
          data-testid={`${kind}-track-name`}
          class={inputClass}
          disabled={disabled || choices.length === 0}
          value={choices.includes(name.value) ? name.value : ""}
          onChange={(e) => (name.value = e.currentTarget.value)}
        >
          <option value="" disabled>
            {choices.length > 0 ? "Select a track name" : "None"}
          </option>
          {choices.map((choice) => (
            <option key={choice} value={choice}>
              {choice}
            </option>
          ))}
        </select>
      ) : (
        <input
          id={id}
          data-testid={`${kind}-track-name`}
          class={inputClass}
          disabled={disabled}
          type="text"
          value={name.value}
          onInput={(e) => (name.value = e.currentTarget.value)}
          readOnly={locked}
          aria-invalid={invalid}
        />
      )}
    </>
  );
}

/** プリセットでは接続設定、Custom では Session の下に置くトラックの設定。 */
export function TrackOptions({ tracksDisabled = false }: { tracksDisabled?: boolean }) {
  const custom = settings.mode.value === "custom";
  const restricted = custom && settings.customTrackSelection.value.names !== undefined;
  const publish = visibleTracks("publish");
  const subscribe = visibleTracks("subscribe");
  const cameraSelected = settings.videoSource.value === "camera";
  const microphoneSelected = settings.audioSource.value === "microphone";
  // Custom では名前空間ごとに catalog が異なる。共通の宣言や広告予定は表示しない。
  const preview = publish.any && !custom ? buildTrackPreview() : null;

  if (restricted || publish.any || subscribe.any) {
    return (
      <>
        {restricted && (
          <div class="grid gap-x-4 sm:grid-cols-2">
            {(["audio", "video"] as const).map((kind) => (
              <div key={kind}>
                <TrackNameInput kind={kind} customDisabled={tracksDisabled} />
              </div>
            ))}
          </div>
        )}
        {publish.any && (
          <RoleSettings title="Publisher" tone="publisher">
            <div class="space-y-4">
              <SettingsCard>
                <SettingsSubsection title="Tracks">
                  {!custom && <ShakaPlayerPresetSelect />}
                </SettingsSubsection>
                {!custom && <ShakaPlayerPresetHelp />}
                {/* Publisher がメディアトラックを送るときの Object packaging
                    (draft-ietf-moq-msf-02 §5.2.4)。LOCMAF は
                    draft-einarsson-moq-locmaf-02 §5 が CMSF catalog 向けに追加した値。
                    音声と映像の両方に効く設定なので、Tracks カードの先頭に置く */}
                <div class="mb-4 max-w-sm" hidden={!publish.media}>
                  <label for="packaging" class="block text-xs text-slate-500 mb-1">
                    Packaging
                  </label>
                  <select
                    id="packaging"
                    data-testid="packaging"
                    value={settings.packaging.value}
                    onChange={(e) => {
                      const value = e.currentTarget.value;
                      if (settings.isPublisherPackaging(value)) {
                        settings.packaging.value = value;
                      }
                    }}
                    disabled={settings.settingsDisabled.value}
                    class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed"
                  >
                    {settings.PUBLISHER_PACKAGINGS.map((value) => (
                      <option key={value} value={value}>
                        {PUBLISHER_PACKAGING_LABELS[value]}
                      </option>
                    ))}
                  </select>
                  {settings.packaging.value === "locmaf" && (
                    <p class="mt-1 text-xs text-slate-500">
                      Supports VP9, AV1, and H.265 video and Opus / AAC audio. Audio is sent on a
                      subgroup stream.
                    </p>
                  )}
                </div>
                {/* 配信するトラックの一覧。トラック名とコーデックは catalog のトラックの宣言で
                    あり、符号化の設定 (Video / Audio カード) とは分ける。Advertised は catalog に
                    載せる予定を出し、配信を始めるまで確定しない要素は含めない。
                    各トラックの宣言の値 (packaging / isLive / bitrate / samplerate /
                    channelConfig など) は下の Audio / Video / Catalog カードの設定から決まる
                    ため、選択欄の下に行で出す (components/TrackDeclaration.tsx) */}
                <div class="grid grid-cols-1 lg:grid-cols-3 gap-4">
                  {/* 音声トラック。画面の並びは Audio → Video で揃える */}
                  <div class="rounded border border-slate-200 px-3 py-3" hidden={!publish.audio}>
                    <h5 class="text-xs font-semibold text-slate-600 mb-2">Audio</h5>
                    {preview && (
                      <div class="flex gap-2 text-xs mb-1">
                        <span class="w-32 shrink-0 text-slate-500">Advertised</span>
                        <span
                          class="font-medium text-slate-700"
                          data-testid="audio-track-advertised"
                        >
                          {preview.audioAdvertisementText}
                        </span>
                      </div>
                    )}
                    <div class="flex gap-2 text-xs mb-3">
                      <span class="w-32 shrink-0 text-slate-500">Role</span>
                      <span class="font-mono text-slate-700">audio</span>
                    </div>
                    {!restricted && <TrackNameInput kind="audio" />}
                    <label for="audioCodec" class="block text-xs text-slate-500 mb-1">
                      Codec
                    </label>
                    <select
                      id="audioCodec"
                      data-testid="audio-codec"
                      value={settings.audioCodec.value}
                      onChange={(e) => {
                        const value = e.currentTarget.value;
                        if (settings.isAudioCodecType(value)) {
                          settings.audioCodec.value = value;
                          // AAC はブラウザのエンコーダーがビットレートの下限を持つため、
                          // 下限を下回る値のままだと配信が失敗する
                          // (signals/connectionSettings.ts の AAC_MIN_AUDIO_BITRATE)。
                          // 選択したコーデックで実際に符号化できるかは配信開始前に確かめる
                          settings.audioBitrate.value = settings.resolveAudioBitrateForCodec(
                            value,
                            settings.audioBitrate.value,
                          );
                        }
                      }}
                      disabled={settings.settingsDisabled.value}
                      class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed"
                    >
                      {settings.AUDIO_CODECS.map((value) => (
                        <option key={value} value={value}>
                          {value === "opus" ? "Opus" : "AAC"}
                        </option>
                      ))}
                    </select>
                    {/* 下の Audio カードの Bitrate / Sample Rate / Channels から決まる
                        catalog の値。設定を変えるとここが追随する */}
                    {preview && (
                      <TrackDeclaration
                        track={preview.trackDeclarations.audio}
                        controlKeys={MEDIA_TRACK_CONTROL_KEYS}
                        testIdPrefix="audio-track"
                      />
                    )}
                  </div>
                  {/* 映像トラック */}
                  <div class="rounded border border-slate-200 px-3 py-3" hidden={!publish.video}>
                    <h5 class="text-xs font-semibold text-slate-600 mb-2">Video</h5>
                    {preview && (
                      <div class="flex gap-2 text-xs mb-1">
                        <span class="w-32 shrink-0 text-slate-500">Advertised</span>
                        <span
                          class="font-medium text-slate-700"
                          data-testid="video-track-advertised"
                        >
                          {preview.videoAdvertisementText}
                        </span>
                      </div>
                    )}
                    <div class="flex gap-2 text-xs mb-3">
                      <span class="w-32 shrink-0 text-slate-500">Role</span>
                      <span class="font-mono text-slate-700">video</span>
                    </div>
                    {!restricted && <TrackNameInput kind="video" />}
                    <label for="videoCodec" class="block text-xs text-slate-500 mb-1">
                      Codec
                    </label>
                    <select
                      id="videoCodec"
                      data-testid="video-codec"
                      value={settings.codec.value}
                      onChange={(e) => (settings.codec.value = e.currentTarget.value as CodecType)}
                      disabled={settings.settingsDisabled.value}
                      class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed"
                    >
                      <option value="vp8">VP8</option>
                      <option value="vp9">VP9</option>
                      <option value="av1">AV1</option>
                      <option value="h264">H.264</option>
                      <option value="h265">H.265</option>
                    </select>
                    {/* 下の Video カードの Resolution / Frame Rate / Bitrate から決まる
                        catalog の値。設定を変えるとここが追随する */}
                    {preview && (
                      <TrackDeclaration
                        track={preview.trackDeclarations.video}
                        controlKeys={MEDIA_TRACK_CONTROL_KEYS}
                        testIdPrefix="video-track"
                      />
                    )}
                  </div>
                  {/* event timeline トラック。audio / video 以外のデータを流す例で、
                      トラック名と eventType は devtools の取り決めで固定 */}
                  <div class="rounded border border-slate-200 px-3 py-3" hidden={!publish.events}>
                    <h5 class="text-xs font-semibold text-slate-600 mb-2">
                      {custom ? "Events" : "Event"}
                    </h5>
                    {preview && (
                      <div class="flex gap-2 text-xs mb-1">
                        <span class="w-32 shrink-0 text-slate-500">Advertised</span>
                        <span
                          class="font-medium text-slate-700"
                          data-testid="event-track-advertised"
                        >
                          Yes
                        </span>
                      </div>
                    )}
                    <div class="flex gap-2 text-xs mb-3">
                      <span class="w-32 shrink-0 text-slate-500">Role</span>
                      <span class="font-mono text-slate-700">eventtimeline</span>
                    </div>
                    <div class="block text-xs text-slate-500 mb-1">Track Name</div>
                    <input
                      type="text"
                      data-testid="event-track-name"
                      value={EVENT_TRACK_NAME}
                      readOnly
                      class="w-full px-3 py-2 mb-3 text-sm border border-slate-300 rounded-lg bg-slate-100 text-slate-500"
                    />
                    <div class="block text-xs text-slate-500 mb-1">Event Type</div>
                    <input
                      type="text"
                      data-testid="event-track-type"
                      value={MESSAGES_EVENT_TYPE}
                      readOnly
                      class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-slate-100 text-slate-500"
                    />
                    {/* プリセットでは常に広告する。depends は上の audio / video のトラック名で、
                        映像や音声を広告しないときはその名前が消える */}
                    {preview && (
                      <TrackDeclaration
                        track={preview.trackDeclarations.event}
                        controlKeys={EVENT_TRACK_CONTROL_KEYS}
                        testIdPrefix="event-track"
                      />
                    )}
                    {/* 圧縮を外した場合は MSF_COMPRESSION を付けず、無圧縮の JSON を送る */}
                    <label
                      class="mt-3 flex items-center gap-2 cursor-pointer"
                      title="Compress Event Timeline payloads with GZIP. Uncheck to send uncompressed payloads"
                    >
                      <input
                        type="checkbox"
                        data-testid="event-timeline-compression"
                        checked={settings.eventTimelineCompression.value}
                        onChange={(e) =>
                          (settings.eventTimelineCompression.value = e.currentTarget.checked)
                        }
                        disabled={settings.settingsDisabled.value}
                        class="w-4 h-4 text-blue-600 border-slate-300 rounded focus:ring-blue-500 disabled:cursor-not-allowed"
                      />
                      <span class="text-xs text-slate-600">MSF_COMPRESSION (GZIP)</span>
                    </label>
                  </div>
                </div>
                {/* 空名と同名は MSF §5.2.3 に反し、配信の開始時に拒否される。
                    入力の途中で出さず、問題がある間だけ出す */}
                {preview && preview.trackNameProblem !== null && (
                  <p class="mt-3 text-xs text-red-600" data-testid="tracks-name-warning">
                    {TRACK_NAME_PROBLEM_LABELS[preview.trackNameProblem]}
                  </p>
                )}
              </SettingsCard>
              <SettingsCard visible={publish.audio}>
                <SettingsSubsection title="Audio" />
                <div class="grid grid-cols-2 md:grid-cols-5 gap-4">
                  <div>
                    <label for="audioSource" class="block text-xs text-slate-500 mb-1">
                      Audio Source
                    </label>
                    <select
                      id="audioSource"
                      data-testid="audio-source"
                      value={settings.audioSource.value}
                      onChange={(e) => {
                        const value = e.currentTarget.value;
                        if (settings.isAudioSourceType(value)) {
                          settings.audioSource.value = value;
                          if (value === "microphone") {
                            void settings.fetchMicrophoneDevices();
                          }
                        }
                      }}
                      disabled={settings.settingsDisabled.value}
                      class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed"
                    >
                      {/* Custom では Track Selection で配信の有無を決める。 */}
                      {settings.AUDIO_SOURCES.map((value) => (
                        <option key={value} value={value} disabled={custom && value === "none"}>
                          {AUDIO_SOURCE_LABELS[value]}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label for="audioDelivery" class="block text-xs text-slate-500 mb-1">
                      Audio Delivery
                    </label>
                    <select
                      id="audioDelivery"
                      data-testid="audio-delivery"
                      value={settings.audioDelivery.value}
                      onChange={(e) => {
                        const value = e.currentTarget.value;
                        if (settings.isAudioDelivery(value)) {
                          settings.audioDelivery.value = value;
                        }
                      }}
                      disabled={settings.settingsDisabled.value}
                      class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed"
                    >
                      {settings.AUDIO_DELIVERIES.map((value) => (
                        <option key={value} value={value}>
                          {AUDIO_DELIVERY_LABELS[value]}
                        </option>
                      ))}
                    </select>
                  </div>
                  {/* 音声入力デバイス。音声の入力が microphone でない間も描き、操作できなくする
              (設定で項目が出たり消えたりしないようにする)。高さはカメラデバイスと同じ扱い */}
                  <div class="flex flex-col">
                    <label for="microphoneDevice" class="block text-xs text-slate-500 mb-1">
                      Audio Input
                    </label>
                    {settings.microphoneDevices.value.length === 0 ? (
                      <button
                        type="button"
                        data-testid="microphone-fetch-devices"
                        onClick={() => void settings.fetchMicrophoneDevices()}
                        disabled={settings.settingsDisabled.value || !microphoneSelected}
                        class={`${DEVICE_CONTROL_SIZE_CLASS} w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-blue-50 text-blue-700 hover:bg-blue-100 disabled:bg-slate-100 disabled:cursor-not-allowed disabled:text-slate-400`}
                      >
                        Fetch Devices
                      </button>
                    ) : (
                      <select
                        id="microphoneDevice"
                        data-testid="microphone-device"
                        value={settings.selectedMicrophoneDeviceId.value}
                        onChange={(e) =>
                          (settings.selectedMicrophoneDeviceId.value = e.currentTarget.value)
                        }
                        disabled={settings.settingsDisabled.value || !microphoneSelected}
                        class={`${DEVICE_CONTROL_SIZE_CLASS} w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed`}
                      >
                        {settings.microphoneDevices.value.map((device) => (
                          <option key={device.deviceId} value={device.deviceId}>
                            {device.label}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  <div>
                    <label for="audioBitrate" class="block text-xs text-slate-500 mb-1">
                      Audio Bitrate
                    </label>
                    <select
                      id="audioBitrate"
                      data-testid="audio-bitrate"
                      value={settings.audioBitrate.value}
                      onChange={(e) =>
                        (settings.audioBitrate.value = Number(e.currentTarget.value))
                      }
                      disabled={settings.settingsDisabled.value}
                      class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed"
                    >
                      {settings.AUDIO_BITRATES.map((value) => (
                        <option key={value} value={value}>
                          {value / 1000} Kbps
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label for="audioSampleRate" class="block text-xs text-slate-500 mb-1">
                      Sample Rate
                    </label>
                    <select
                      id="audioSampleRate"
                      data-testid="audio-sample-rate"
                      value={settings.audioSampleRate.value}
                      onChange={(e) =>
                        (settings.audioSampleRate.value = Number(e.currentTarget.value))
                      }
                      disabled={settings.settingsDisabled.value}
                      class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed"
                    >
                      {settings.AUDIO_SAMPLE_RATES.map((value) => (
                        <option key={value} value={value}>
                          {value} Hz
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label for="audioChannels" class="block text-xs text-slate-500 mb-1">
                      Channels
                    </label>
                    <select
                      id="audioChannels"
                      data-testid="audio-channels"
                      value={settings.audioChannels.value}
                      onChange={(e) =>
                        (settings.audioChannels.value = Number(e.currentTarget.value))
                      }
                      disabled={settings.settingsDisabled.value}
                      class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed"
                    >
                      {settings.AUDIO_CHANNELS.map((value) => (
                        <option key={value} value={value}>
                          {AUDIO_CHANNEL_LABELS[value] ?? String(value)}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                {/* マイクの音にかけるブラウザの音声処理。音声の入力が microphone でない間も描き、
            操作できなくする */}
                <div class="mt-3 flex flex-wrap items-center gap-6">
                  {AUDIO_PROCESSING_OPTIONS.map((option) => (
                    <label key={option.id} class="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        data-testid={option.id}
                        checked={option.signal.value}
                        onChange={(e) => (option.signal.value = e.currentTarget.checked)}
                        disabled={settings.settingsDisabled.value || !microphoneSelected}
                        class="w-4 h-4 text-blue-600 border-slate-300 rounded focus:ring-blue-500 disabled:cursor-not-allowed"
                      />
                      <span class="text-sm text-slate-600">{option.label}</span>
                    </label>
                  ))}
                </div>
              </SettingsCard>
              <SettingsCard visible={publish.video}>
                <SettingsSubsection title="Video" />
                <div class="grid grid-cols-2 md:grid-cols-5 gap-4">
                  <div>
                    <label for="videoSource" class="block text-xs text-slate-500 mb-1">
                      Video Source
                    </label>
                    <select
                      id="videoSource"
                      data-testid="video-source"
                      value={settings.videoSource.value}
                      onChange={(e) => {
                        const value = e.currentTarget.value;
                        if (settings.isVideoSourceType(value)) {
                          settings.videoSource.value = value;
                          if (value === "camera") {
                            void settings.fetchCameraDevices();
                          }
                        }
                      }}
                      disabled={settings.settingsDisabled.value}
                      class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed"
                    >
                      {settings.VIDEO_SOURCES.map((value) => (
                        <option key={value} value={value} disabled={custom && value === "none"}>
                          {VIDEO_SOURCE_LABELS[value]}
                        </option>
                      ))}
                    </select>
                  </div>
                  {/* カメラデバイス。映像の入力が camera でない間も描き、操作できなくする
              (設定で項目が出たり消えたりしないようにする)。ボタンと select は高さが違うため、
              行の高さいっぱいに伸ばし、自身の高さを行の高さに加えない (DEVICE_CONTROL_SIZE_CLASS) */}
                  <div class="flex flex-col">
                    <label for="cameraDevice" class="block text-xs text-slate-500 mb-1">
                      Camera Device
                    </label>
                    {settings.cameraDevices.value.length === 0 ? (
                      <button
                        type="button"
                        data-testid="camera-fetch-devices"
                        onClick={() => void settings.fetchCameraDevices()}
                        disabled={settings.settingsDisabled.value || !cameraSelected}
                        class={`${DEVICE_CONTROL_SIZE_CLASS} w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-blue-50 text-blue-700 hover:bg-blue-100 disabled:bg-slate-100 disabled:cursor-not-allowed disabled:text-slate-400`}
                      >
                        Fetch Devices
                      </button>
                    ) : (
                      <select
                        id="cameraDevice"
                        data-testid="camera-device"
                        value={settings.selectedCameraDeviceId.value}
                        onChange={(e) =>
                          (settings.selectedCameraDeviceId.value = e.currentTarget.value)
                        }
                        disabled={settings.settingsDisabled.value || !cameraSelected}
                        class={`${DEVICE_CONTROL_SIZE_CLASS} w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed`}
                      >
                        {settings.cameraDevices.value.map((device) => (
                          <option key={device.deviceId} value={device.deviceId}>
                            {device.label}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  <div>
                    <label for="resolution" class="block text-xs text-slate-500 mb-1">
                      Resolution
                    </label>
                    <select
                      id="resolution"
                      data-testid="resolution"
                      value={settings.resolution.value}
                      onChange={(e) => (settings.resolution.value = e.currentTarget.value)}
                      disabled={settings.settingsDisabled.value}
                      class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed"
                    >
                      <option value="1920x1080">1080p (1920x1080)</option>
                      <option value="1280x720">720p (1280x720)</option>
                      <option value="960x540">540p (960x540)</option>
                      <option value="640x480">480p (640x480)</option>
                      <option value="320x240">240p (320x240)</option>
                    </select>
                  </div>
                  <div>
                    <label for="framerate" class="block text-xs text-slate-500 mb-1">
                      Frame Rate
                    </label>
                    <select
                      id="framerate"
                      data-testid="framerate"
                      value={settings.framerate.value}
                      onChange={(e) => (settings.framerate.value = Number(e.currentTarget.value))}
                      disabled={settings.settingsDisabled.value}
                      class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed"
                    >
                      <option value="60">60 fps</option>
                      <option value="30">30 fps</option>
                      <option value="15">15 fps</option>
                    </select>
                  </div>
                  <div>
                    <label for="bitrate" class="block text-xs text-slate-500 mb-1">
                      Bitrate
                    </label>
                    <select
                      id="bitrate"
                      data-testid="video-bitrate"
                      value={settings.bitrate.value}
                      onChange={(e) => (settings.bitrate.value = Number(e.currentTarget.value))}
                      disabled={settings.settingsDisabled.value}
                      class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed"
                    >
                      <option value="16000000">16 Mbps</option>
                      <option value="8000000">8 Mbps</option>
                      <option value="4000000">4 Mbps</option>
                      <option value="2000000">2 Mbps</option>
                      <option value="1000000">1 Mbps</option>
                      <option value="500000">500 Kbps</option>
                    </select>
                  </div>
                  <div>
                    <label for="keyframeInterval" class="block text-xs text-slate-500 mb-1">
                      Keyframe Interval
                    </label>
                    <select
                      id="keyframeInterval"
                      data-testid="keyframe-interval"
                      value={settings.keyframeInterval.value}
                      onChange={(e) =>
                        (settings.keyframeInterval.value = Number(e.currentTarget.value))
                      }
                      disabled={settings.settingsDisabled.value}
                      class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed"
                    >
                      {/* 値もラベルも秒。選択肢は URL の検証と同じ定数から生成する */}
                      {KEYFRAME_INTERVAL_OPTIONS.map((seconds) => (
                        <option key={seconds} value={seconds}>
                          {seconds} sec
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </SettingsCard>
              {/* 音声と映像の両方の track に同じ値を載せる catalog の宣言。トラックごとの
                  設定ではないため、Video / Audio カードとは分ける */}
              <SettingsCard visible={publish.media}>
                <SettingsSubsection title="Catalog" />
                <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {/* draft-ietf-moq-msf-02 §5.2.9 (targetLatency) / §5.2.12 (renderGroup):
                      音声と映像の両方の track に同じ値を載せる catalog の宣言。
                      未指定 (Unset) のときは catalog に載せず、購読側が遅延を選ぶ */}
                  <div>
                    <label for="targetLatency" class="block text-xs text-slate-500 mb-1">
                      Target Latency
                    </label>
                    <select
                      id="targetLatency"
                      data-testid="target-latency"
                      value={settings.targetLatency.value ?? ""}
                      onChange={(e) => {
                        // 空値は「未指定」(null)。Number("") は 0 になるため 0 ms と区別する。
                        // 変換の規則は URL から復元するときと同じ関数に任せる
                        settings.targetLatency.value = settings.resolveOptionNumber(
                          e.currentTarget.value,
                          settings.TARGET_LATENCY_OPTIONS,
                          settings.targetLatency.value,
                        );
                      }}
                      disabled={settings.settingsDisabled.value}
                      class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed"
                    >
                      <option value="">Unset</option>
                      {settings.TARGET_LATENCY_OPTIONS.map((value) => (
                        <option key={value} value={value}>
                          {value} ms
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label for="renderGroup" class="block text-xs text-slate-500 mb-1">
                      Render Group
                    </label>
                    <select
                      id="renderGroup"
                      data-testid="render-group"
                      value={settings.renderGroup.value ?? ""}
                      onChange={(e) => {
                        // 空値は「未指定」(null)。0 は有効なグループである。
                        // 変換の規則は URL から復元するときと同じ関数に任せる
                        settings.renderGroup.value = settings.resolveOptionNumber(
                          e.currentTarget.value,
                          settings.RENDER_GROUP_OPTIONS,
                          settings.renderGroup.value,
                        );
                      }}
                      disabled={settings.settingsDisabled.value}
                      class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed"
                    >
                      <option value="">Unset</option>
                      {settings.RENDER_GROUP_OPTIONS.map((value) => (
                        <option key={value} value={value}>
                          {value}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </SettingsCard>
              {/* MAX_CACHE_DURATION は catalog の宣言ではなく、relay に要求するキャッシュの
                  時間 (session.publish のオプション)。catalog の宣言と混ぜない */}
              <SettingsCard>
                <SettingsSubsection title="Relay Cache" />
                <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label for="maxCacheDuration" class="block text-xs text-slate-500 mb-1">
                      MAX_CACHE_DURATION
                    </label>
                    <select
                      id="maxCacheDuration"
                      value={settings.maxCacheDuration.value}
                      onChange={(e) =>
                        (settings.maxCacheDuration.value = Number(e.currentTarget.value))
                      }
                      disabled={settings.settingsDisabled.value}
                      class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed"
                    >
                      <option value="0">0 (no cache)</option>
                      <option value="10000">10 sec</option>
                      <option value="30000">30 sec</option>
                      <option value="60000">1 min</option>
                      <option value="180000">3 min</option>
                      <option value="300000">5 min</option>
                      <option value="600000">10 min</option>
                    </select>
                  </div>
                </div>
              </SettingsCard>
            </div>
          </RoleSettings>
        )}

        {subscribe.any && (
          <RoleSettings title="Subscriber" tone="subscriber">
            <div class="space-y-4">
              <SettingsCard>
                <SettingsSubsection title="Catalog" />
                <div class="grid grid-cols-2 md:grid-cols-5 gap-4">
                  <div>
                    <label
                      for="catalogSubscriptionTimeout"
                      class="block text-xs text-slate-500 mb-1"
                    >
                      Catalog Timeout
                    </label>
                    <select
                      id="catalogSubscriptionTimeout"
                      value={settings.catalogSubscriptionTimeout.value}
                      onChange={(e) =>
                        (settings.catalogSubscriptionTimeout.value = Number(e.currentTarget.value))
                      }
                      disabled={settings.settingsDisabled.value}
                      class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:cursor-not-allowed"
                    >
                      {settings.CATALOG_SUBSCRIPTION_TIMEOUTS.map((value) => (
                        <option key={value} value={value}>
                          {formatCatalogSubscriptionTimeout(value)}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </SettingsCard>
              <SettingsCard visible={subscribe.audio}>
                <SettingsSubsection title="Audio" />
                <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
                  {/* 再生先。購読中でも切り替えられるように、接続中でも操作できる */}
                  <div class="flex flex-col">
                    <label for="audioOutputDevice" class="block text-xs text-slate-500 mb-1">
                      Audio Output
                    </label>
                    {settings.audioOutputDevices.value.length === 0 ? (
                      <button
                        type="button"
                        data-testid="audio-output-fetch-devices"
                        onClick={() => void settings.fetchAudioOutputDevices()}
                        class={`${DEVICE_CONTROL_SIZE_CLASS} w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-blue-50 text-blue-700 hover:bg-blue-100`}
                      >
                        Fetch Devices
                      </button>
                    ) : (
                      <select
                        id="audioOutputDevice"
                        data-testid="audio-output-device"
                        value={settings.selectedAudioOutputDeviceId.value}
                        onChange={(e) =>
                          (settings.selectedAudioOutputDeviceId.value = e.currentTarget.value)
                        }
                        class={`${DEVICE_CONTROL_SIZE_CLASS} w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white`}
                      >
                        <option value="">Default</option>
                        {settings.audioOutputDevices.value.map((device) => (
                          <option key={device.deviceId} value={device.deviceId}>
                            {device.label}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                </div>
              </SettingsCard>
              <SettingsCard visible={subscribe.media}>
                <SettingsSubsection title={custom ? "Playback" : "Video"} />
                <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
                  {/* 映像の表示時刻。音声の再生先とは別の節にする */}
                  {subscribe.video && (
                    <div class="flex flex-col lg:col-span-2">
                      <span class="block text-xs text-slate-500 mb-2">Jitter Buffer</span>
                      <label
                        for="jitterBufferEnabled"
                        class="flex items-center gap-2 min-h-9 cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          id="jitterBufferEnabled"
                          data-testid="settings-jitter-buffer"
                          checked={settings.jitterBufferEnabled.value}
                          onChange={(e) =>
                            (settings.jitterBufferEnabled.value = e.currentTarget.checked)
                          }
                          disabled={settings.settingsDisabled.value}
                          class="rounded border-slate-300 text-blue-600 focus:ring-blue-500 disabled:cursor-not-allowed"
                        />
                        <span class="text-sm text-slate-600">Play video at LOC TIMESTAMP</span>
                      </label>
                    </div>
                  )}
                  {/* 復号前の再生遅延。接続中も変更できるよう settingsDisabled にしない */}
                  <div class="flex flex-col lg:col-span-2">
                    <label for="preDecodeDelayMs" class="block text-xs text-slate-500 mb-2">
                      {custom ? "Playback Delay" : "Playback Delay (Audio + Video)"}
                    </label>
                    <select
                      id="preDecodeDelayMs"
                      data-testid="settings-pre-decode-delay"
                      value={String(settings.preDecodeDelayMs.value)}
                      onChange={(e) =>
                        (settings.preDecodeDelayMs.value = Number(e.currentTarget.value))
                      }
                      class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white"
                    >
                      {settings.PRE_DECODE_DELAY_OPTIONS.map((value) => (
                        <option key={String(value)} value={String(value)}>
                          {value === 0 ? "Off" : `${value} ms`}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </SettingsCard>
            </div>
          </RoleSettings>
        )}

        {/* ClearKey は Publisher の LOCMAF 暗号化と Subscriber の LOCMAF 復号の両方で使う。
            Publisher / Subscriber の設定の後、接続設定の一番下に置く。設定の実装は
            ClearKeySettings に置く。content key はメモリ上だけで保持し、ログ、エラー、
            共有 URL には載せない */}
        {(publish.media || subscribe.media) && (
          <ClearKeySettings publisherMode={publish.media} subscriberMode={subscribe.media} />
        )}
      </>
    );
  }

  return <p class="mt-4 text-sm text-slate-500">Select a track to see its options.</p>;
}
