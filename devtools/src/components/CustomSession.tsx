import { useSignalEffect } from "@preact/signals";
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { formatTrackNamespace } from "../../../src/fullTrackName.ts";
import {
  useCustomReceiver,
  useCustomSession,
  type CustomReceiver,
} from "../hooks/useCustomSession";
import * as settings from "../signals/connectionSettings";
import * as pub from "../signals/publisher";
import { buildPublisherStats, buildSubscriberStats } from "../signals/statsSnapshot";
import { createStatsSignal, startStatsTick } from "../signals/statsTick";
import { createSubscriberInstance } from "../signals/subscriber";
import type { TrackRow } from "../utils/customTracks";
import { formatEventEntryData } from "../utils/eventTimeline";
import { CandidatePicker } from "./CandidatePicker";
import { CatalogTracks } from "./CatalogTracks";
import { TrackOptions } from "./ConnectionSettings";
import { CustomTrackSelection, TrackIcon } from "./CustomTrackSelection";
import { MessageInput } from "./MessageComposer";
import { formatMessageTime } from "./MessageList";
import { PublisherAudioMeter, PublisherStatistics, PublisherVideoCard } from "./PublisherPanel";
import { SubscriberAudioMeter, SubscriberStatistics, SubscriberVideoCard } from "./SubscriberPanel";

type SessionControls = ReturnType<typeof useCustomSession>;
const cardClass = "min-w-0 rounded-xl border border-slate-200 bg-slate-50";
const actionClass =
  "ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-md bg-white border border-slate-300 text-slate-700 text-xs font-medium py-1.5 px-2.5 hover:bg-slate-100 disabled:text-slate-400 disabled:cursor-not-allowed";

function Direction({ publish = false }: { publish?: boolean }) {
  return (
    <span
      class={`inline-flex shrink-0 items-center gap-1 rounded border px-2 py-0.5 text-xs font-medium ${publish ? "text-green-700 bg-green-100/70 border-green-200" : "text-blue-700 bg-blue-50 border-blue-200"}`}
    >
      <TrackIcon name={publish ? "publish" : "subscribe"} size={13} />
      {publish ? "Publish" : "Subscribe"}
    </span>
  );
}

function CardHeader({
  kind,
  publish,
  subscribe,
  name,
  children,
}: {
  kind: "video" | "audio" | "events";
  publish?: boolean;
  subscribe?: boolean;
  name?: string;
  children?: ComponentChildren;
}) {
  return (
    <div class="flex min-h-[51px] items-center flex-wrap gap-2 border-b border-slate-200 px-3 py-2.5 text-slate-600">
      <TrackIcon name={kind} />
      <h3 class="font-semibold text-slate-700">
        {kind === "video" ? "Video" : kind === "audio" ? "Audio" : "Messages"}
      </h3>
      {publish && <Direction publish />}
      {subscribe && <Direction />}
      {name !== undefined && (
        <span class="min-w-0 flex-1 truncate font-mono text-[13px]" title={name}>
          {name || "–"}
        </span>
      )}
      {children}
    </div>
  );
}

function Preview({ controls }: { controls: SessionControls }) {
  if (controls.phase === "Starting" || controls.phase === "Running") return null;
  return (
    <button
      type="button"
      class={actionClass}
      aria-pressed={pub.isPreviewActive.value}
      disabled={controls.tracksDisabled}
      onClick={() => void controls.togglePreview()}
    >
      <TrackIcon name="preview" size={16} />
      {pub.isPreviewActive.value ? "Stop Preview" : "Preview"}
    </button>
  );
}

function VideoPlaceholder({ local = false }: { local?: boolean }) {
  return (
    <div
      class={`absolute inset-0 flex flex-col items-center justify-center gap-2 text-slate-300 ${local ? "bg-slate-900" : "bg-slate-800"}`}
    >
      <span class="text-slate-400">
        <TrackIcon name={local ? "video" : "relay"} size={32} />
      </span>
      {local ? "Local preview" : "Via relay"}
    </div>
  );
}

const publisherStats = createStatsSignal(buildPublisherStats);

function LocalVideo({ controls, name }: { controls: SessionControls; name: string }) {
  const video = useRef<HTMLVideoElement>(null);
  useSignalEffect(() => {
    if (video.current) video.current.srcObject = pub.mediaStream.value;
  });
  return (
    <div class={cardClass}>
      <CardHeader kind="video" publish name={name}>
        <Preview controls={controls} />
      </CardHeader>
      <PublisherVideoCard embedded statsSignal={publisherStats}>
        <video ref={video} autoPlay muted playsInline class="w-full h-full object-contain" />
        {!pub.mediaStream.value && <VideoPlaceholder local />}
      </PublisherVideoCard>
    </div>
  );
}

// 開始前のカードは空の計器を共有する。購読の一覧には登録せず、通信もしない。
function createEmptyMeters() {
  const instance = createSubscriberInstance("empty");
  return {
    instance,
    stats: createStatsSignal(() => buildSubscriberStats(instance)),
    canvasRef: null,
  };
}

function RemoteVideo({
  name,
  receiver,
  empty,
}: {
  name: string;
  receiver: CustomReceiver | undefined;
  empty: ReturnType<typeof createEmptyMeters>;
}) {
  const { instance, stats, canvasRef } = receiver ?? empty;
  const active = instance.subscriber.value !== null;
  return (
    <div class={cardClass}>
      <CardHeader kind="video" subscribe name={name} />
      <SubscriberVideoCard
        embedded
        subscriberId={receiver ? instance.id : `empty-${name}`}
        statsSignal={stats}
        subscriberActive={active}
      >
        {canvasRef && (
          <canvas
            ref={canvasRef}
            width="1280"
            height="720"
            class={`w-full h-full object-contain ${instance.catchUpPending.value ? "invisible" : ""}`}
          />
        )}
        {!active && <VideoPlaceholder />}
        {instance.catchUpPending.value && (
          <span class="absolute top-2 right-2 px-2 py-1 bg-amber-500/80 rounded text-xs text-white">
            Catching up
          </span>
        )}
      </SubscriberVideoCard>
    </div>
  );
}

function RemoteAudio({
  name,
  instance,
  toggle,
}: {
  name: string;
  instance: CustomReceiver["instance"];
  toggle?: () => Promise<void>;
}) {
  return (
    <div class={cardClass}>
      <CardHeader kind="audio" subscribe name={name}>
        <button
          type="button"
          class={actionClass}
          onClick={() => void toggle?.()}
          disabled={!toggle || instance.isStopping.value}
          aria-pressed={instance.audioPlaybackEnabled.value}
        >
          <TrackIcon name="speaker" size={16} />
          {instance.audioPlaybackEnabled.value ? "Stop Audio" : "Play Audio"}
        </button>
      </CardHeader>
      <SubscriberAudioMeter embedded instance={instance} />
    </div>
  );
}

/** 映像や Events だけの受信先にも、名前空間につき 1 回だけ購読フックを割り当てる。 */
function Subscription({ receiver }: { receiver: CustomReceiver }) {
  const toggle = useCustomReceiver(receiver);
  return receiver.group.audio ? (
    <RemoteAudio name={receiver.name} instance={receiver.instance} toggle={toggle} />
  ) : null;
}

function Messages({ controls, row }: { controls: SessionControls; row: TrackRow }) {
  const sources = controls.receivers.filter(({ group }) => group.events);
  const received = sources.reduce(
    (total, { instance }) => total + instance.eventObjectsReceived.value,
    0,
  );
  const messages = sources
    .flatMap(({ name, instance }) => instance.eventMessages.value.map((entry) => ({ name, entry })))
    .sort((a, b) => (b.entry.T ?? 0) - (a.entry.T ?? 0));
  return (
    <div class={`${cardClass} flex flex-col`}>
      <CardHeader kind="events" publish={row.publish} subscribe={row.subscribe}>
        <span class="ml-auto text-xs text-slate-500 tabular-nums">
          Sent: {pub.eventMessagesSent.value} · Received: {received}
        </span>
      </CardHeader>
      <div class="flex-1 flex flex-col gap-2 rounded-b-xl bg-white p-3">
        {messages.length === 0 ? (
          <div class="my-auto text-sm py-4 text-center text-slate-500">No messages yet</div>
        ) : (
          <ol class="flex-1 max-h-40 overflow-auto text-sm space-y-1" aria-live="polite">
            {messages.map(({ name, entry }, i) => (
              <li key={i} class="flex gap-2">
                <span class="shrink-0 text-slate-500">{formatMessageTime(entry.T)}</span>
                <span class="max-w-1/3 shrink-0 truncate font-mono text-blue-700" title={name}>
                  {name}
                </span>
                <span class="break-all">{formatEventEntryData(entry.data)}</span>
              </li>
            ))}
          </ol>
        )}
        {row.publish && (
          <MessageInput
            custom
            disabled={pub.eventPublisher.value === null}
            onSend={(text) => void controls.sendEventMessage(text)}
          />
        )}
      </div>
    </div>
  );
}

/** 購読処理は名前空間ごとにまとめるが、映像は入力順に並べる。 */
function namesFor(row: TrackRow, fixed: string | null): string[] {
  if (!row.subscribe) return [];
  if (fixed !== null) return [fixed];
  return row.subscribeNamespaces.length === 0 ? [""] : [...new Set(row.subscribeNamespaces)];
}

function Media({ controls }: { controls: SessionControls }) {
  const empty = useMemo(createEmptyMeters, []);
  const { tracks, fixedNamespace } = settings.customTrackSelection.value;
  const { audio, video, events } = tracks;
  const { receivers } = controls;
  const videos = namesFor(video, fixedNamespace);
  return (
    <div class="space-y-4 p-5">
      {(video.publish || video.subscribe) && (
        <div class="grid grid-cols-[repeat(auto-fit,minmax(min(100%,360px),1fr))] gap-4">
          {video.publish && (
            <LocalVideo controls={controls} name={fixedNamespace ?? video.publishNamespace} />
          )}
          {videos.map((name) => (
            <RemoteVideo
              key={name}
              name={name}
              receiver={receivers.find((r) => r.name === name)}
              empty={empty}
            />
          ))}
        </div>
      )}
      <div class="grid grid-cols-[repeat(auto-fit,minmax(min(100%,480px),1fr))] gap-4 empty:hidden">
        {audio.publish && (
          <div class={cardClass}>
            <CardHeader kind="audio" publish name={fixedNamespace ?? audio.publishNamespace}>
              {!video.publish && <Preview controls={controls} />}
            </CardHeader>
            <PublisherAudioMeter embedded />
          </div>
        )}
        {receivers.length === 0 &&
          namesFor(audio, fixedNamespace).map((name) => (
            <RemoteAudio key={name} name={name} instance={empty.instance} />
          ))}
        {receivers.map((receiver) => (
          <Subscription key={receiver.id} receiver={receiver} />
        ))}
        {(events.publish || events.subscribe) && <Messages controls={controls} row={events} />}
      </div>
    </div>
  );
}

const sections = ["Track options", "Catalog", "Statistics"] as const;

function SessionDetails({ controls }: { controls: SessionControls }) {
  const { receivers, tracksDisabled } = controls;
  const [open, setOpen] = useState<string | null>(null);
  const publishing = Object.values(settings.customTrackSelection.value.tracks).some(
    (row) => row.publish,
  );
  return (
    <div class="border-t border-slate-200 px-5 py-3.5">
      <div class="flex flex-wrap gap-x-8 gap-y-3">
        {sections.map((title) => (
          <button
            type="button"
            key={title}
            aria-expanded={open === title}
            class="flex items-center gap-2 text-sm text-slate-600 hover:text-blue-700"
            onClick={() => setOpen(open === title ? null : title)}
          >
            <svg
              class={`w-3.5 h-3.5 ${open === title ? "rotate-90" : ""}`}
              fill="none"
              stroke="currentColor"
              viewBox="0 0 16 16"
            >
              <path d="m5 2 6 6-6 6" />
            </svg>
            {title}
          </button>
        ))}
      </div>
      {open === "Track options" && (
        <div class="mt-4 space-y-4">
          <TrackOptions tracksDisabled={tracksDisabled} />
        </div>
      )}
      {open === "Catalog" && (
        <div class="mt-4">
          {pub.customCatalogs.value.length === 0 && receivers.length === 0 && (
            <p class="text-sm text-slate-500">No catalogs yet</p>
          )}
          {pub.customCatalogs.value.map(({ namespace, catalog }) => (
            <div key={formatTrackNamespace(namespace)}>
              <div class="mb-2 break-all">
                <Direction publish /> {formatTrackNamespace(namespace)}
              </div>
              <CatalogTracks
                testId="publisher-catalog"
                tone="green"
                trackNamespace={namespace}
                tracks={catalog.tracks}
              />
            </div>
          ))}
          {receivers.map(({ name, id, group, instance }) => (
            <div key={id}>
              <div class="mb-2 break-all">
                <Direction /> {name}
              </div>
              <CatalogTracks
                testId={`subscriber-catalog-${id}`}
                tone="blue"
                trackNamespace={group.namespace}
                tracks={instance.catalog.value?.tracks ?? []}
              />
            </div>
          ))}
        </div>
      )}
      {open === "Statistics" && (
        <div class="mt-4 grid grid-cols-[repeat(auto-fit,minmax(min(100%,500px),1fr))] gap-4">
          {publishing && (
            <div class="min-w-0">
              <Direction publish />
              <PublisherStatistics statsSignal={publisherStats} />
            </div>
          )}
          {!publishing && receivers.length === 0 && (
            <p class="text-sm text-slate-500">No statistics yet</p>
          )}
          {receivers.map(({ id, name, stats }) => (
            <div key={id} class="min-w-0 break-all">
              <Direction /> {name}
              <SubscriberStatistics statsSignal={stats} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function SessionHeader({ controls }: { controls: SessionControls }) {
  const { phase, tracksDisabled } = controls;
  const ready = phase === "Ready";
  const starting = phase === "Starting" || phase === "Running";
  // 配信に失敗しても同じ接続の購読は続く。要求の片方だけの失敗を正常な実行中と区別する。
  const hasErrors =
    phase === "Running" &&
    (pub.pubStatus.value === "error" ||
      controls.receivers.some(({ instance }) => instance.status.value === "error"));
  const connected = phase === "Connected" || phase === "Running";
  const buttonClass =
    "h-10 px-3 rounded-lg font-medium disabled:opacity-50 disabled:cursor-not-allowed";
  return (
    <div class="flex flex-wrap items-center gap-x-4 gap-y-3 border-b border-slate-200 px-5 py-4">
      <h2 class="inline-flex items-center gap-2 text-lg font-semibold text-slate-700">
        <TrackIcon name="session" size={20} />
        Session
      </h2>
      <span
        role="status"
        class="flex items-center gap-1.5 rounded-full bg-slate-100 px-2.5 py-1 text-[13px] text-slate-600"
      >
        <span
          class={`size-1.5 rounded-full ${ready ? "bg-slate-400" : hasErrors ? "bg-rose-600" : connected ? "bg-green-600" : "bg-amber-500"}`}
        />
        {hasErrors ? "Connected with errors" : phase}
      </span>
      <div class="min-w-40 flex-1 border-l border-slate-200 pl-4">
        <CandidatePicker
          inline
          selection={pub.pubCandidateSelection.value}
          selectedServerUrl={pub.pubSelectedServerUrl.value}
          enabledCandidates={settings.enabledServerUrlCandidateUrls.value}
          poolEnabled={settings.serverUrlPoolEnabled.value}
          directUrl={settings.url.value}
          disabled={!ready}
          testId="custom-candidate"
          panelLabel="Session"
          onChange={(selection) => {
            pub.pubCandidateSelection.value = selection;
          }}
        />
      </div>
      <div class="flex flex-wrap items-center gap-3 ml-auto">
        {ready || phase === "Connecting" ? (
          <button
            type="button"
            class={`${buttonClass} w-27 border border-slate-300 text-slate-700 hover:bg-slate-50`}
            disabled={tracksDisabled}
            onClick={() => void controls.setup()}
          >
            Setup
          </button>
        ) : (
          <button
            type="button"
            class={`${buttonClass} border border-red-300 text-red-700 hover:bg-red-50`}
            disabled={phase === "Disconnecting"}
            onClick={controls.handleDisconnect}
          >
            Disconnect
          </button>
        )}
        {!starting && (
          <button
            type="button"
            class={`${buttonClass} flex w-44 items-center gap-2 justify-center bg-blue-600 text-white hover:bg-blue-700`}
            disabled={tracksDisabled || !controls.selected || Boolean(controls.selectionProblem)}
            onClick={() => void controls.start()}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
              <path d="M4 2v12l10-6z" />
            </svg>
            Start
          </button>
        )}
      </div>
    </div>
  );
}

export function CustomSession() {
  const controls = useCustomSession();
  useEffect(startStatsTick, []);
  return (
    <>
      <CustomTrackSelection
        disabled={controls.tracksDisabled}
        onChange={controls.handleChangeTracks}
      />
      <section class="rounded-xl bg-white shadow-sm" data-testid="custom-session">
        <SessionHeader controls={controls} />
        <div class="px-5 pt-3 space-y-1 text-sm break-all text-rose-700 empty:hidden" role="alert">
          {controls.problem && <p>{controls.problem}</p>}
          {controls.selectionProblem && <p>{controls.selectionProblem}</p>}
          {pub.pubStatus.value === "error" && <p>Publish: {pub.pubStatusMessage.value}</p>}
          {controls.receivers.map(
            ({ id, name, instance }) =>
              instance.status.value === "error" && (
                <p key={id}>
                  Subscribe {name}: {instance.statusMessage.value}
                </p>
              ),
          )}
        </div>
        {controls.selected ? (
          <Media controls={controls} />
        ) : (
          <p class="py-10 px-5 text-center text-sm text-slate-500">
            Select tracks to publish or subscribe to.
          </p>
        )}
        <SessionDetails controls={controls} />
      </section>
    </>
  );
}
