import { useSignal } from "@preact/signals";
import { connect, type Session } from "moqt-js";
import { createRef } from "preact";
import { useEffect } from "preact/hooks";
import { formatTrackNamespace } from "../../../src/fullTrackName.ts";
import * as settings from "../signals/connectionSettings";
import { addLog } from "../signals/debugLog";
import * as pub from "../signals/publisher";
import * as sub from "../signals/subscriber";
import { buildSubscriberStats } from "../signals/statsSnapshot";
import { createStatsSignal } from "../signals/statsTick";
import { buildCustomPlan, type CustomTrackGroup } from "../utils/customTracks";
import { parseMsfFragmentFromInput } from "../utils/msfFragment";
import { logDebugMessage } from "./debugMessageLog";
import { usePublisher } from "./usePublisher";
import { useSubscriber } from "./useSubscriber";

type Phase = "Ready" | "Connecting" | "Connected" | "Starting" | "Running" | "Disconnecting";

// 接続試行ごとに作る。SETUP 中に届く終了通知も、古い接続からの通知も区別する。
interface Connection {
  session: Session | null;
  controller: AbortController;
  fixedNamespace: string | null;
}

function fixedNamespaceOf(url: string): string | null {
  const msf = parseMsfFragmentFromInput(url);
  return msf ? formatTrackNamespace(msf.trackNamespace) : null;
}

/** 候補を固定している場合は、その候補の MSF の指定を接続前から表示する。 */
function configuredNamespace(): string | null {
  const selection = pub.pubCandidateSelection.value;
  if (
    settings.serverUrlPoolEnabled.value &&
    settings.enabledServerUrlCandidateUrls.value.length > 1 &&
    selection.mode === "fixed"
  ) {
    return fixedNamespaceOf(selection.url);
  }
  return settings.namespaceLocked.value ? settings.namespace.value : null;
}

function createReceiver(session: Session, group: CustomTrackGroup, signal: AbortSignal) {
  const id = sub.addSubscriber({ sharedSession: true });
  const instance = sub.getSubscriber(id);
  if (!instance) throw new Error("Could not create a subscriber.");
  return {
    id,
    group,
    session,
    signal,
    instance,
    name: formatTrackNamespace(group.namespace),
    canvasRef: createRef<HTMLCanvasElement>(),
    stats: createStatsSignal(() => buildSubscriberStats(instance)),
  };
}
export type CustomReceiver = ReturnType<typeof createReceiver>;

/** 種類ごとに表示を分けても、同じ名前空間の購読処理と再生の時間軸は 1 つだけにする。 */
export function useCustomReceiver(receiver: CustomReceiver) {
  const { startCustomSubscribing, cleanupCustomSubscriber, toggleAudioPlayback } = useSubscriber(
    receiver.id,
    receiver.canvasRef,
  );
  useEffect(() => {
    const { signal, session, group, instance } = receiver;
    if (signal.aborted) return undefined;
    signal.addEventListener("abort", cleanupCustomSubscriber, { once: true });
    void startCustomSubscribing(session, group).catch((error: unknown) => {
      if (signal.aborted) return;
      instance.status.value = "error";
      instance.statusMessage.value = error instanceof Error ? error.message : String(error);
    });
    return () => {
      signal.removeEventListener("abort", cleanupCustomSubscriber);
      if (!signal.aborted) cleanupCustomSubscriber();
    };
  }, [receiver]);
  return toggleAudioPlayback;
}

/** SETUP と切断の所有者はこのフックだけ。配信・購読には確立済みの Session を渡す。 */
export function useCustomSession() {
  const publisher = usePublisher();
  const phase = useSignal<Phase>("Ready");
  const connection = useSignal<Connection | null>(null);
  const receivers = useSignal<CustomReceiver[]>([]);
  const problem = useSignal("");
  const previewPending = useSignal(false);

  async function disconnect(current: Connection, reason = ""): Promise<void> {
    if (current !== connection.value || current.controller.signal.aborted) return;
    phase.value = "Disconnecting";
    problem.value = reason;
    // abort リスナーが各購読の処理を止めてから、対応する表示用の状態を取り除く。
    current.controller.abort();
    for (const receiver of receivers.value) sub.removeSubscriber(receiver.id);
    receivers.value = [];
    // プレビュー未開始でも、直前の配信やデバイス取得のエラーを次の接続に残さない。
    publisher.stopPreview();
    try {
      await current.session?.close();
    } catch (error) {
      addLog("warn", "[custom] failed to close session", { message: String(error) });
    } finally {
      connection.value = null;
      settings.settingsDisabled.value = false;
      phase.value = "Ready";
    }
  }

  useEffect(
    () => () => {
      if (connection.value) void disconnect(connection.value);
      else publisher.stopPreview();
    },
    [],
  );

  function prepareConnection(startTracks: boolean) {
    const selection = pub.pubCandidateSelection.value;
    const target = settings.resolveConnectTarget(selection);
    const error = settings.connectTargetProblem(target.connectUrl, selection);
    if (error) throw new Error(error);
    const options = settings.buildConnectOptions(settings.resolveConnectAuthorizationToken(target));
    const fixedNamespace = fixedNamespaceOf(target.connectUrl) ?? configuredNamespace();
    // 自動選択で、入力時には見えなかった名前空間に黙って配信しない。
    if (startTracks && fixedNamespace !== configuredNamespace()) {
      throw new Error(
        "The selected candidate specifies a different namespace. Use Setup first to confirm it.",
      );
    }
    const current: Connection = {
      session: null,
      controller: new AbortController(),
      fixedNamespace,
    };
    connection.value = current;
    pub.pubSelectedServerUrl.value = target.selectedServerUrl;
    settings.settingsDisabled.value = true;
    phase.value = "Connecting";
    return { current, connectUrl: target.connectUrl, options };
  }

  async function setup({
    current,
    connectUrl,
    options,
  }: ReturnType<typeof prepareConnection>): Promise<void> {
    const session = await connect(
      connectUrl,
      {
        close: (info) => {
          void disconnect(
            current,
            `Disconnected: ${info.closeCode} ${(info.reason ?? "").slice(0, 1024)}`,
          );
        },
        error: (cause) => {
          void disconnect(current, `Connection error: ${cause.message}`);
        },
        debug: (message) => logDebugMessage("[custom]", message),
      },
      options,
    );
    if (current.controller.signal.aborted) {
      await session.close().catch(() => {});
      return;
    }
    current.session = session;
    phase.value = "Connected";
  }

  const fixedNamespace = connection.value ? connection.value.fixedNamespace : configuredNamespace();
  const tracks = settings.customTracks.value;
  const selected = Object.values(tracks).some((row) => row.publish || row.subscribe);
  let selectionProblem = "";
  let plan: ReturnType<typeof buildCustomPlan> | undefined;
  try {
    if (tracks.audio.publish && settings.audioSource.value === "none") {
      throw new Error("Select an audio source in Track options.");
    }
    if (tracks.video.publish && settings.videoSource.value === "none") {
      throw new Error("Select a video source in Track options.");
    }
    plan = buildCustomPlan(tracks, fixedNamespace);
  } catch (error) {
    selectionProblem = error instanceof Error ? error.message : String(error);
  }

  async function start(startTracks: boolean): Promise<void> {
    if (previewPending.value || (phase.value !== "Ready" && phase.value !== "Connected")) return;
    if (startTracks && (!selected || !plan)) return;
    problem.value = "";
    let current = connection.value;
    try {
      if (!current) {
        const attempt = prepareConnection(startTracks);
        current = attempt.current;
        await setup(attempt);
      }
      if (!current.session || !startTracks || !plan || current.controller.signal.aborted) return;
      const { session, controller } = current;
      phase.value = "Starting";
      // 自分の配信を購読するとき、Catalog が出る前に購読を開始しない。
      // 配信が失敗しても他の名前空間を含む購読は独立に試す。
      if (plan.publish.length > 0) {
        await publisher.startCustomPublishing(session, plan.publish, controller.signal);
      }
      if (controller.signal.aborted) return;
      receivers.value = plan.subscribe.map((group) =>
        createReceiver(session, group, controller.signal),
      );
      phase.value = "Running";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // すでに終了通知を受けた古い接続の失敗では、新しい接続に触れない。
      if (current) await disconnect(current, message);
      else problem.value = message;
    }
  }

  async function togglePreview(): Promise<void> {
    if (previewPending.value) return;
    if (pub.isPreviewActive.value) {
      publisher.stopPreview();
      return;
    }
    previewPending.value = true;
    try {
      await publisher.startPreview({ audio: tracks.audio.publish, video: tracks.video.publish });
    } finally {
      previewPending.value = false;
    }
  }

  return {
    phase: phase.value,
    receivers: receivers.value,
    problem: problem.value,
    fixedNamespace,
    selected,
    selectionProblem,
    tracksDisabled:
      previewPending.value || (phase.value !== "Ready" && phase.value !== "Connected"),
    setup: () => start(false),
    start: () => start(true),
    handleDisconnect: () => {
      if (connection.value) void disconnect(connection.value);
    },
    togglePreview,
    sendEventMessage: publisher.sendEventMessage,
    handleChangeTracks: (next: typeof tracks) => {
      if (
        pub.isPreviewActive.value &&
        (tracks.audio.publish !== next.audio.publish || tracks.video.publish !== next.video.publish)
      ) {
        publisher.stopPreview();
      }
      problem.value = "";
      settings.customTracks.value = next;
    },
  };
}
